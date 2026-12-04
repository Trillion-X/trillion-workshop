"""Request planning and batch-parity diagnostics for the existing Decider owner."""
import json
import math
import os
import re
import subprocess
import stat as stat_module
from copy import deepcopy
from contextlib import nullcontext
from pathlib import Path


MAX_DATA_BYTES = 16 * 1024 * 1024
MAX_REQUESTS = 256
MAX_QUESTIONS = 1024
MAX_ROW_TOKENS = 4096


class InputTooLong(ValueError):
    pass


def blake3_bytes(value):
    reply = subprocess.run(["b3sum", "--no-names"], input=value, capture_output=True, check=True, timeout=30)
    digest = reply.stdout.decode("ascii").strip()
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise RuntimeError("the BLAKE3 owner returned no usable input identity")
    return "blake3:" + digest


def token_ids_identity(token_ids):
    """Hash token IDs as a canonical integer array, without byte truncation."""
    return blake3_bytes(json.dumps(token_ids, separators=(",", ":")).encode("ascii"))


def read_request_data(path, require_tokens=True):
    """Bounded, no-follow read and structural validation; performs no model work."""
    target = Path(path)
    fd = os.open(target, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        stat = os.fstat(fd)
        if not stat_module.S_ISREG(stat.st_mode) or stat.st_size <= 0 or stat.st_size > MAX_DATA_BYTES:
            raise ValueError("input DATA must be a nonempty regular file no larger than 16 MiB")
        chunks = []
        remaining = MAX_DATA_BYTES + 1
        while remaining:
            block = os.read(fd, min(1024 * 1024, remaining))
            if not block:
                break
            chunks.append(block)
            remaining -= len(block)
        raw = b"".join(chunks)
    finally:
        os.close(fd)
    if len(raw) > MAX_DATA_BYTES:
        raise ValueError("input DATA exceeds 16 MiB")
    data = json.loads(raw)
    if not isinstance(data, dict) or data.get("schema") != "local-classifier-diagnostic-v1":
        raise ValueError("DATA schema must be local-classifier-diagnostic-v1")
    model_path = data.get("model_path")
    adapter_path = data.get("adapter_path")
    revision = data.get("base_revision")
    name = data.get("model_name")
    requests = data.get("requests")
    if not all(isinstance(value, str) and value.strip() for value in (model_path, revision, name)):
        raise ValueError("DATA needs model_path, base_revision and model_name")
    if adapter_path is not None and (not isinstance(adapter_path, str) or not adapter_path.strip()):
        raise ValueError("adapter_path must be null or a nonempty local path string")
    data["adapter_path"] = adapter_path
    if not re.fullmatch(r"[0-9a-f]{40,64}", revision):
        raise ValueError("base_revision must be a pinned lowercase hexadecimal snapshot revision")
    if Path(model_path).expanduser().resolve().name != revision:
        raise ValueError("model_path must resolve to the declared base_revision directory")
    if not isinstance(requests, list) or not requests or len(requests) > MAX_REQUESTS:
        raise ValueError("requests must contain 1 to 256 request records")
    ids, count = set(), 0
    for request in requests:
        if not isinstance(request, dict) or not isinstance(request.get("id"), str) or not request["id"].strip():
            raise ValueError("each request needs a nonempty id")
        if request["id"] in ids:
            raise ValueError("request ids must be unique")
        ids.add(request["id"])
        adapter_input = request.get("adapter_input")
        if not isinstance(adapter_input, dict) or not isinstance(adapter_input.get("state"), str) or not adapter_input["state"]:
            raise ValueError("each request needs its complete adapter_input with a nonempty state string")
        questions = adapter_input.get("questions")
        if not isinstance(questions, dict) or len(questions) != 1:
            raise ValueError("captured token rows require exactly one choice question per request")
        question = next(iter(questions.values()))
        if not isinstance(question, dict) or question.get("type", "choice") != "choice":
            raise ValueError("captured token rows currently admit one choice question per request")
        token_rows = request.get("input_token_ids")
        if token_rows is None and not require_tokens:
            continue
        if (not isinstance(token_rows, list) or not token_rows or len(token_rows) > MAX_ROW_TOKENS
                or any(type(token) is not int or token < 0 for token in token_rows)):
            raise ValueError("each request needs 1 to 4096 captured nonnegative input_token_ids")
        for key, question in questions.items():
            count += 1
            if not isinstance(key, str) or not key or not isinstance(question, dict):
                raise ValueError("question keys and values must be strings and records")
            if not isinstance(question.get("instructions"), str) or not question["instructions"]:
                raise ValueError("each question needs exact instruction text")
            options = question.get("criteria", question.get("options"))
            if isinstance(options, list):
                valid_options = len(options) >= 2 and all(isinstance(x, str) and x for x in options)
            elif isinstance(options, dict):
                valid_options = len(options) >= 2 and all(isinstance(key, str) and key
                    and (value is None or isinstance(value, str)) for key, value in options.items())
            else:
                valid_options = False
            if not valid_options:
                raise ValueError("each question needs at least two exact string options")
    if count > MAX_QUESTIONS:
        raise ValueError("DATA exceeds 1024 total questions")
    return data, raw


def request_field_identities(request):
    """Fingerprints exact UTF-8 field bytes without returning caller content."""
    return {
        "request_record": blake3_bytes(json.dumps(request, ensure_ascii=False,
                                                   separators=(",", ":")).encode("utf-8")),
        "adapter_input": blake3_bytes(json.dumps(request["adapter_input"], ensure_ascii=False,
                                                  separators=(",", ":")).encode("utf-8")),
        "state": blake3_bytes(request["adapter_input"]["state"].encode("utf-8")),
        "questions": {
            key: {"instructions": blake3_bytes(value["instructions"].encode("utf-8")),
                  "options": ([blake3_bytes(option.encode("utf-8")) for option in value.get("criteria", value.get("options", []))]
                              if isinstance(value.get("criteria", value.get("options")), list) else
                              [[blake3_bytes(option.encode("utf-8")),
                                blake3_bytes((description or "").encode("utf-8"))]
                               for option, description in value.get("criteria", value.get("options", {})).items()])}
            for key, value in request["adapter_input"]["questions"].items()
        },
        "captured_input_token_ids": token_ids_identity(request["input_token_ids"]),
    }


def plan_request(state, questions, decider, max_tokens=MAX_ROW_TOKENS):
    """Use the exact decider request builder used by the local HTTP server."""
    from decider.infer import Example, Q, neutralize_options
    from decider.prompt import MAX_OPTIONS, build
    from decider.systemone import plan_rows, render_question, render_state

    class KeepOrder:
        def shuffle(self, values):
            return None

        def sample(self, values, size):
            return values[:size]

    context = render_state(state)
    rendered = {key: render_question(value) for key, value in questions.items()}
    options = ((lambda row: neutralize_options(row["options"])[0]) if decider.neutralize_none
               else (lambda row: list(row["options"])))
    flat, index = plan_rows(rendered, decider.isolated_levels)
    items = [build(Example(context, [Q(row["question"], options(row), 0)]), decider.m.tok, KeepOrder(),
                   max_options=MAX_OPTIONS, max_ctx_tokens=max_tokens + 1, layout="state_first")
             for row in flat]
    if any(len(item["ids"]) > max_tokens for item in items):
        raise InputTooLong("complete request row exceeds the local classifier token budget")
    return rendered, index, items


def prepare_request_token_ids(data, decider, source_identity, tokenizer_identity, planner=plan_request):
    """Prepare captured token arrays with the shared prompt builder, without model weights."""
    prepared = deepcopy(data)
    wire_fingerprints, token_fingerprints = {}, {}
    for request in prepared["requests"]:
        adapter_input = request["adapter_input"]
        if adapter_input.get("model") not in (None, prepared["model_name"]):
            raise ValueError("adapter_input model field differs from selected DATA model_name")
        if "input_token_ids" in request:
            raise ValueError("prepare mode requires requests without prior input_token_ids")
        _, index, items = planner(adapter_input["state"], adapter_input["questions"], decider)
        if len(index) != 1 or index[0][3] != 1 or len(items) != 1:
            raise ValueError(f"request expands into more than one captured token row: {request['id']}")
        token_ids = items[0]["ids"]
        if not token_ids or len(token_ids) > MAX_ROW_TOKENS:
            raise ValueError(f"prepared row must contain 1 to {MAX_ROW_TOKENS} token IDs")
        request["input_token_ids"] = token_ids
        wire_fingerprints[request["id"]] = blake3_bytes(json.dumps(
            adapter_input, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        token_fingerprints[request["id"]] = token_ids_identity(token_ids)
    prepared["preparation"] = {
        "kind": "local-tokenizer-only",
        "model_weights_loaded": False,
        "source_identity": source_identity,
        "base_identity": {"revision": prepared["base_revision"], "path": prepared["model_path"],
                          "kind": "pinned-snapshot-reference", "weight_bytes_hashed": False},
        "tokenizer_identity": tokenizer_identity,
        "request_wire_fingerprints": wire_fingerprints,
        "token_id_fingerprints": token_fingerprints,
        "plan_flags": {"layout": "state_first", "max_row_tokens": MAX_ROW_TOKENS,
                       "neutralize_none": bool(decider.neutralize_none),
                       "isolated_levels": bool(decider.isolated_levels),
                       "temperature": getattr(decider, "T", None)},
    }
    return prepared


def _validate_active_scores(scores, option_counts):
    """Refuse invalid model output before it can become a diagnostic choice.

    Masked padding may be -inf; only real options must be finite. A missing
    option/slot is not a shorter successful result.
    """
    rows = scores.tolist()
    if not isinstance(rows, list) or len(rows) != len(option_counts):
        raise RuntimeError("classifier slot/active option shape differs from the request")
    for row, count in zip(rows, option_counts):
        if not isinstance(row, list) or len(row) < count:
            raise RuntimeError("classifier active option shape differs from the request")
        if any(not math.isfinite(value) for value in row[:count]):
            raise RuntimeError("classifier returned nonfinite active option scores")


def _probabilities(decider, collate, items, torch_module=None):
    if torch_module is None:
        import torch as torch_module
    no_grad = torch_module.no_grad() if hasattr(torch_module, "no_grad") else nullcontext()
    temperature = float(getattr(decider, "T", 1.0))
    if not math.isfinite(temperature) or temperature <= 0:
        raise ValueError("selected classifier temperature must be finite and positive")
    option_counts = [int(count) for item in items for count in item["nopts"]]
    with no_grad:
        batch = collate(items, decider.m.tok.pad_token_id)
        logits = decider.m.slot_logits(*[
            batch[key].to(decider.dev) for key in ("input_ids", "attention_mask", "slot_idx", "slot_batch", "nopts")
        ])
        raw_logits = logits.detach().cpu()
        _validate_active_scores(raw_logits, option_counts)
        probabilities = torch_module.softmax(logits / temperature, -1).detach().cpu()
        _validate_active_scores(probabilities, option_counts)
        return raw_logits, probabilities, temperature


def compare_rowwise_and_batch(plans, decider, max_tokens=MAX_ROW_TOKENS, collate_fn=None, torch_module=None,
                              token_identities_by_request=None):
    """Compare each request row alone with the same row in budgeted batch passes."""
    if collate_fn is None:
        from decider.model import collate as collate_fn
    rows = [(request_id, question_id, item) for request_id, _, question_id, item in plans]
    # The CLI supplies identities computed before weight loading after it has
    # verified the live tokenizer IDs against the captured IDs. Other callers
    # hash here, before numerical inference can increase memory pressure.
    token_identities = []
    for request_id, _, item in rows:
        identity = (token_ids_identity(item["ids"]) if token_identities_by_request is None else
                    token_identities_by_request.get(request_id))
        if not isinstance(identity, str) or not re.fullmatch(r"blake3:[0-9a-f]{64}", identity):
            raise ValueError(f"no captured BLAKE3 token identity for request {request_id}")
        token_identities.append(identity)
    single = []
    for _, _, item in rows:
        logits, probabilities, temperature = _probabilities(decider, collate_fn, [item], torch_module)
        option_count = int(item["nopts"][0])
        raw = [vector[:option_count] for vector in logits[:len(item["slots"])].tolist()]
        scored = [vector[:option_count] for vector in probabilities[:len(item["slots"])].tolist()]
        single.append((raw[0] if len(raw) == 1 else raw,
                       scored[0] if len(scored) == 1 else scored, temperature))
    batched = [None] * len(rows)
    order = sorted(range(len(rows)), key=lambda at: len(rows[at][2]["ids"]))
    cursor = 0
    while cursor < len(order):
        take = [order[cursor]]
        longest = len(rows[take[0]][2]["ids"])
        while cursor + len(take) < len(order):
            nxt = order[cursor + len(take)]
            proposed = max(longest, len(rows[nxt][2]["ids"]))
            if proposed * (len(take) + 1) > max_tokens:
                break
            longest = proposed
            take.append(nxt)
        logits, probabilities, temperature = _probabilities(
            decider, collate_fn, [rows[index][2] for index in take], torch_module)
        offset = 0
        for index in take:
            item = rows[index][2]
            width = len(item["slots"])
            option_count = int(item["nopts"][0])
            raw = [vector[:option_count] for vector in logits[offset:offset + width].tolist()]
            scored = [vector[:option_count] for vector in probabilities[offset:offset + width].tolist()]
            batched[index] = (raw[0] if len(raw) == 1 else raw,
                              scored[0] if len(scored) == 1 else scored, temperature)
            offset += width
        cursor += len(take)
    result = []
    for index, (request_id, question_id, item) in enumerate(rows):
        raw_alone, alone, temperature_alone = single[index]
        raw_together, together, temperature_together = batched[index]
        if temperature_alone != temperature_together:
            raise RuntimeError("rowwise and batched inference used different temperatures")
        left_values = [value for group in alone for value in group] if alone and isinstance(alone[0], list) else alone
        right_values = [value for group in together for value in group] if together and isinstance(together[0], list) else together
        delta = max(abs(left - right) for left, right in zip(left_values, right_values))
        left_choices = ([max(range(len(group)), key=group.__getitem__) for group in alone]
                        if alone and isinstance(alone[0], list) else max(range(len(alone)), key=alone.__getitem__))
        right_choices = ([max(range(len(group)), key=group.__getitem__) for group in together]
                         if together and isinstance(together[0], list) else max(range(len(together)), key=together.__getitem__))
        result.append({"request_id": request_id, "question_id": question_id,
                       "token_count": len(item["ids"]), "token_ids_identity": token_identities[index],
                       "temperature": temperature_alone,
                       "rowwise_raw_logits": raw_alone, "batch_raw_logits": raw_together,
                       "rowwise_probabilities": alone, "batch_probabilities": together,
                       "max_absolute_probability_delta": delta,
                       "rowwise_choice": left_choices, "batch_choice": right_choices,
                       "decision_changed": left_choices != right_choices})
    return result
