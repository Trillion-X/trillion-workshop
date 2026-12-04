"""Serve a locally downloaded classifier over the shared decision contract.

Why this exists rather than the runtime's own server
    The downloaded runtime ships a server whose engine takes `device="cuda"` as
    a default and never offers the choice, so on a machine with no NVIDIA card
    it fails at startup with "Torch not compiled with CUDA enabled" before it
    binds a port. The underlying class already supports other devices and even
    turns off the CUDA-only graph path by itself when the device is not a CUDA
    one. Only the server hardcodes it.

    So the fix is not to edit the runtime. That lives in a cache directory and
    the next download would silently undo it, which is the worst kind of repair:
    one that works until it vanishes. This is a small server of our own that
    asks the same class for the same answers and passes the device through.

What it speaks
    POST /v1/systemone with {"state": ..., "questions": {...}}, the same shape
    the hosted service takes, so the one adapter drives either and which one
    answers is decided by calibration rather than by a branch in the code.
"""

import os
import sys
import time
from collections import Counter, deque

from hold_the_port_first import hold_port, serve
from served_model_identity import served_model_identity
from local_classifier_runtime import load_local_classifier
from local_classifier_diagnostics import InputTooLong, _probabilities, plan_request

# Before anything is loaded: a second copy stops here in milliseconds instead
# of loading the model onto the GPU and dying at bind afterwards.
HELD = hold_port(int(os.environ.get("SERVE_PORT", "8099")))

# The runtime lives beside its weights, so its own package directory has to be
# importable before anything from it can be asked for.
MODEL_PATH = os.environ.get("SERVE_MODEL_PATH", "")
ADAPTER_PATH = os.environ.get("SERVE_ADAPTER_PATH", "")
MODEL_NAME_OVERRIDE = os.environ.get("SERVE_MODEL_NAME", "").strip()
if MODEL_PATH and MODEL_PATH not in sys.path:
    sys.path.insert(0, MODEL_PATH)

import torch  # noqa: E402
from decider.infer import Decider  # noqa: E402
from hand_back_gpu_memory import hand_back_gpu_memory  # noqa: E402


def load():
    started = time.time()
    try:
        decider, device, dtype = load_local_classifier(
            MODEL_PATH, ADAPTER_PATH, MODEL_NAME_OVERRIDE,
            os.environ.get("DECIDER_DEVICE", ""), torch, Decider)
        print(f"[classifier] ready on {device} as {dtype} in {time.time() - started:.1f}s", flush=True)
        return decider
    except Exception as error:  # noqa: BLE001
        raise SystemExit(str(error)) from error


DECIDER = load()
SERVING_MODEL_NAME = MODEL_NAME_OVERRIDE or DECIDER.name
SERVING_IDENTITY = served_model_identity(MODEL_PATH, SERVING_MODEL_NAME,
                                         artifact_paths=getattr(DECIDER, "_serving_artifacts", ()))

import asyncio  # noqa: E402

from fastapi import FastAPI, HTTPException, Request  # noqa: E402

from decider.model import collate  # noqa: E402
from decider.systemone import assemble, unique_tokens  # noqa: E402

app = FastAPI()

# A request that has waited longer than its caller said it would wait (the
# `x-answer-within-seconds` header, else this default) is answered with a
# refusal instead of a verdict. Every caller here is a hook with a deadline of
# a few seconds; computing answers nobody is waiting for is what turned a busy
# minute into a queue that never drained (about twelve agents, each asking on
# every tool call).
STALE_SECONDS = float(os.environ.get("SERVE_STALE_SECONDS", "4"))
# Most tokens in one forward pass. Measured on Apple's GPU without the fast
# attention kernels: eight long requests together took 19.3 s, slower than the
# same eight one at a time, so only short requests share a pass.
MAX_FORWARD_TOKENS = int(os.environ.get("SERVE_MAX_FORWARD_TOKENS", "4096"))


class _Keep:
    def shuffle(self, x):
        pass

    def sample(self, xs, k):
        return xs[:k]


def planned(state, questions):
    """Use the shared request/tokenization contract for serving and diagnostics."""
    try:
        return plan_request(state, questions, DECIDER, MAX_FORWARD_TOKENS)
    except InputTooLong as error:
        raise HTTPException(status_code=413, detail={
            "reason": "classifier_input_too_long",
            "max_row_tokens": MAX_FORWARD_TOKENS,
            "includes": "complete state, question, options and answer framing",
            "classified": False,
        }) from error


@torch.no_grad()
def answer_together(plans):
    """Every waiting request in as few forward passes as fit, instead of one pass each.

    Rows from different requests never see each other: each row is its own
    sequence, padded behind, exactly as the runtime already batches the several
    questions of one request. So an answer is the same whichever requests it
    happened to share a pass with.
    """
    rows = [(plan_number, item) for plan_number, plan in enumerate(plans) for item in plan[2]]
    # Similar lengths together, so little of each pass is padding.
    order = sorted(range(len(rows)), key=lambda at: len(rows[at][1]["ids"]))
    found = [None] * len(rows)
    at = 0
    while at < len(order):
        longest = len(rows[order[at]][1]["ids"])
        take = [order[at]]
        while at + len(take) < len(order):
            nxt = order[at + len(take)]
            longest = max(longest, len(rows[nxt][1]["ids"]))
            if longest * (len(take) + 1) > MAX_FORWARD_TOKENS:
                break
            take.append(nxt)
        items = [rows[index][1] for index in take]
        _, probs, _ = _probabilities(DECIDER, collate, items, torch)
        cursor = 0
        for index, item in zip(take, items):
            found[index] = probs[cursor:cursor + len(item["slots"])]
            cursor += len(item["slots"])
        at += len(take)
    hand_back_gpu_memory(DECIDER.dev)
    answers, cursor = [], 0
    for rqs, index, items in plans:
        mine = found[cursor:cursor + len(items)]
        cursor += len(items)
        flat = [p.tolist() for ps in mine for p in ps]
        answers.append({"model": SERVING_MODEL_NAME, "served_identity": SERVING_IDENTITY, "answers": assemble(rqs, index, flat),
                        "usage": {"input_tokens": unique_tokens(items), "output_tokens": 0}})
    return answers


WAITING = []
ARRIVED = None
ACTIVE = 0
RECENT = deque(maxlen=400)
# Bound the work admitted to the one GPU. Under a large hook burst, callers
# beyond this limit get a prompt, explicit refusal instead of timing out behind
# a batch that was already too large to finish inside their deadline.
MAX_IN_FLIGHT = max(1, int(os.environ.get("SERVE_MAX_IN_FLIGHT", "32")))
MAX_BATCH_REQUESTS = max(1, int(os.environ.get("SERVE_MAX_BATCH_REQUESTS", "4")))


def recent_health():
    outcomes = Counter(row["outcome"] for row in RECENT)
    answered = sorted(row["seconds"] for row in RECENT if row["outcome"] == "answered")
    p95 = answered[min(len(answered) - 1, int(len(answered) * 0.95))] if answered else None
    return {"window": len(RECENT), "answers": outcomes["answered"],
            "deadlines": outcomes["deadline"], "overloaded": outcomes["overloaded"],
            "errors": outcomes["error"], "p95_answer_seconds": round(p95, 3) if p95 is not None else None,
            "waiting": len(WAITING), "active": ACTIVE, "max_in_flight": MAX_IN_FLIGHT}


def settle(reply, result=None, error=None):
    """Answer a waiting request unless its caller already left.

    A caller that gives up cancels its own wait, and answering a cancelled
    wait raises. Before this check, the first caller to give up while its
    answer was being computed killed the loop that answers everyone, and the
    server went on accepting requests it would never answer.
    """
    if reply.done():
        return
    if error is not None:
        reply.set_exception(error)
    else:
        reply.set_result(result)


async def answer_what_is_waiting():
    """One loop owns the model: take everything waiting, drop what nobody waits for, answer the rest together."""
    global ACTIVE
    while True:
        await ARRIVED.wait()
        ARRIVED.clear()
        # A large burst must not become one huge GPU pass. Keep the remainder
        # queued, and answer the requests with the nearest caller deadlines first.
        WAITING.sort(key=lambda one: one["arrived"] + one["patience"])
        taken = WAITING[:MAX_BATCH_REQUESTS]
        del WAITING[:MAX_BATCH_REQUESTS]
        if WAITING:
            ARRIVED.set()
        try:
            live = []
            for one in taken:
                waited = time.monotonic() - one["arrived"]
                if one["reply"].done():
                    continue
                if waited > one["patience"] or await one["request"].is_disconnected():
                    settle(one["reply"], error=HTTPException(status_code=503, detail=f"not answered: it waited {waited:.1f} s behind other requests, and its caller had already stopped waiting"))
                else:
                    live.append(one)
            if not live:
                continue
            ACTIVE = len(live)
            try:
                started = time.monotonic()
                results = await asyncio.to_thread(answer_together, [one["plan"] for one in live])
                print(f"[classifier] answered {len(live)} together in {time.monotonic() - started:.2f} s; dropped {len(taken) - len(live)}", flush=True)
                for one, result in zip(live, results):
                    settle(one["reply"], result)
            except Exception:  # noqa: BLE001
                # One malformed request must not sink the others: answer each alone.
                for one in live:
                    try:
                        settle(one["reply"], (await asyncio.to_thread(answer_together, [one["plan"]]))[0])
                    except Exception as error:  # noqa: BLE001
                        settle(one["reply"], error=HTTPException(status_code=422, detail=str(error)))
            finally:
                ACTIVE = 0
        except Exception as error:  # noqa: BLE001
            # Whatever went wrong, the loop that answers everyone keeps going.
            print(f"[classifier] answering loop recovered from: {error!r}", flush=True)
            for one in taken:
                settle(one["reply"], error=HTTPException(status_code=500, detail="the classifier failed while answering"))


@app.on_event("startup")
async def start_answering():
    global ARRIVED
    # Made inside the server's own loop, so waiting on it can never belong to another one.
    ARRIVED = asyncio.Event()
    asyncio.get_running_loop().create_task(answer_what_is_waiting())


@app.post("/v1/systemone")
async def system_one(body: dict, request: Request):
    arrived = time.monotonic()
    state = body.get("state")
    questions = body.get("questions")
    if state is None or not isinstance(questions, dict) or not questions:
        # Saying which half is missing beats a generic rejection, because the
        # two have different causes and the caller can only fix the one it made.
        raise HTTPException(
            status_code=422,
            detail="a request needs a `state` to read and a non-empty `questions` map to answer",
        )
    try:
        patience = float(request.headers.get("x-answer-within-seconds", STALE_SECONDS))
    except ValueError:
        patience = STALE_SECONDS
    if not 0 < patience <= 300:
        raise HTTPException(status_code=422, detail="x-answer-within-seconds must be between 0 and 300")
    # Finished callers no longer occupy queue capacity while a batch runs.
    WAITING[:] = [one for one in WAITING if not one["reply"].done()]
    if ACTIVE + len(WAITING) >= MAX_IN_FLIGHT:
        RECENT.append({"outcome": "overloaded", "seconds": 0})
        raise HTTPException(status_code=503, detail=f"decision queue is full ({ACTIVE} active, {len(WAITING)} waiting); try again after this batch")
    # Validate once, before queueing: an oversized request cannot consume GPU
    # time, trigger the sibling fallback, or obtain a verdict about its prefix.
    try:
        plan = planned(state, questions)
    except HTTPException:
        raise
    except Exception as error:  # noqa: BLE001
        # Preserve the existing malformed-input response before queueing too.
        raise HTTPException(status_code=422, detail=str(error)) from error
    reply = asyncio.get_running_loop().create_future()
    WAITING.append({"plan": plan, "arrived": arrived, "patience": patience, "request": request, "reply": reply})
    ARRIVED.set()
    outcome = "error"
    try:
        result = await asyncio.wait_for(reply, timeout=patience)
        outcome = "answered"
        return result
    except asyncio.TimeoutError as error:
        outcome = "deadline"
        raise HTTPException(status_code=503, detail=f"decision did not answer within {patience:g} s") from error
    finally:
        RECENT.append({"outcome": outcome, "seconds": time.monotonic() - arrived})


@app.get("/health")
async def health():
    return {"model": SERVING_MODEL_NAME, "serving": SERVING_IDENTITY, "device": DECIDER.dev, "decisions": recent_health(),
            "input_policy": {"oversized": "refused_before_queue", "max_row_tokens": MAX_FORWARD_TOKENS,
                             "includes": "complete state, question, options and answer framing"}}


if __name__ == "__main__":
    serve(app, HELD)
