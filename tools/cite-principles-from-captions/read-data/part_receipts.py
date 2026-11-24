"""Private, durable extraction receipts. Callers hold extraction_phase.run's directory lock.

Hashes detect damaged/mismatched local evidence, not who supplied it. A recovered
receipt is source-qualified input; it is never independent proof of source truth.
"""
import json
import os
from pathlib import Path
import stat
import tempfile
import urllib.error

import extraction_phase as ep
import model_replies as mr


class UnresolvedPart(ValueError):
    """An original dispatch may have happened. Do not send a replacement request."""


def private_directory(path):
    path = Path(path)
    if path.exists() or path.is_symlink():
        if not stat.S_ISDIR(path.lstat().st_mode):
            raise ValueError("Part state directory must be a real directory, without symlinks.")
    else:
        path.mkdir(mode=0o700)
    return path


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def read(path):
    ep.validate_targets([path], [])
    envelope = mr.strict_json(Path(path).read_bytes())
    if (not isinstance(envelope, dict) or set(envelope) != {"value", "identity"}
            or envelope["identity"] != ep.identity(envelope["value"])):
        raise ValueError("Damaged part receipt or publication journal.")
    return envelope["value"]


def write(path, value):
    path = Path(path)
    ep.validate_targets([path], [])
    data = json.dumps({"value": value, "identity": ep.identity(value)}, ensure_ascii=False, allow_nan=False)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=".pending-")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        ep.validate_targets([path], [])
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def text_identity(text):
    from blake3 import blake3
    return "blake3:" + blake3(text.encode("utf-8")).hexdigest()


def json_lines(path):
    """Physical JSONL lines; Unicode separators are ordinary JSON string data."""
    with Path(path).open(encoding="utf-8") as handle:
        for line in handle:
            if line.strip():
                yield mr.strict_json(line)


def workshop_answer(text, request):
    """Use the same strict receipt/schema admission as the live Model consumer."""
    wrapper = mr.strict_json(text)
    if (not isinstance(wrapper, dict) or wrapper.get("error") is not None
            or ("isError" in wrapper and wrapper["isError"] is not False)
            or type(wrapper.get("exit_code")) is not int or wrapper["exit_code"] != 0
            or wrapper.get("tool") != "tool:ask-a-model" or "result" not in wrapper or "choices" in wrapper
            or ("replayed" in wrapper and type(wrapper["replayed"]) is not bool)):
        raise ValueError("Recovery requires a successful whole tool:ask-a-model receipt.")
    content, used, provenance = mr.admit(wrapper["result"], "workshop")
    schema = request["schema"]
    value = mr.value_of(content, mr.prepare_schema(schema), require_object=True)
    if not isinstance(value.get(request["rows_key"]), list):
        raise ValueError("Recovered reply needs the configured extraction rows array.")
    profile = request["profile"]
    evidence = {"transport": "workshop", "tool": "tool:ask-a-model", "cli": profile["site_cli"],
                "job": profile["job"], "max_tokens_requested": profile["max_tokens"], "cli_exit_code": 0,
                "owner_receipt": mr.owner_observed(wrapper), **mr.reply_observed(wrapper["result"]), **provenance,
                "schema_enforcement": "local-jsonschema" if schema is not None else "none"}
    answer = mr.Answer(content, used, evidence, value)
    answer.response_text = text
    return answer


class Parts:
    def __init__(self, folder, phase, chunks):
        if phase is None:
            raise ValueError("Durable parts require a bound extraction phase.")
        self.folder = Path(folder) / ".part-state"
        # Preflight the complete existing state before creating or changing anything.
        if self.folder.exists() or self.folder.is_symlink():
            private_directory(self.folder)
            for item in self.folder.iterdir():
                if item.name == "publications":
                    private_directory(item)
                    for publication in item.iterdir():
                        read(publication)
                else:
                    read(item)
        self.slots = [ep.identity({"phase": phase, "index": i, "chunk": chunk}) for i, chunk in enumerate(chunks)]
        self.plan = {"version": 1, "phase": phase, "parts": [
            {"slot": slot, "index": i, "chunk": chunk} for i, (slot, chunk) in enumerate(zip(self.slots, chunks))]}
        if self.folder.exists() and (self.folder / "plan.json").exists():
            if read(self.folder / "plan.json") != self.plan:
                raise ValueError("Retained chunk plan differs from the full phase selection.")
        self.states = {}
        self.publication_rows, self.publication_checkpoints = {}, None
        if self.folder.exists():
            allowed = {self.path(slot).name for slot in self.slots} | {"plan.json", "publications"}
            if any(p.name not in allowed for p in self.folder.iterdir()):
                raise ValueError("Unknown retained part-state file; reconcile it before dispatch.")
            for slot in self.slots:
                if self.path(slot).exists():
                    self.states[slot] = read(self.path(slot))

    def initialize(self):
        private_directory(self.folder)
        if not (self.folder / "plan.json").exists():
            write(self.folder / "plan.json", self.plan)
        private_directory(self.folder / "publications")

    def path(self, slot):
        return self.folder / (slot.removeprefix("blake3:") + ".json")

    def bind(self, slot, request, allow_unresolved=False):
        state = self.states.get(slot)
        if state is not None:
            if (not isinstance(state, dict) or state.get("slot") != slot or state.get("request") != request
                    or state.get("request_identity") != ep.identity(request) or not isinstance(state.get("attempts"), list)):
                raise ValueError("Retained part request differs or is damaged.")
            for number, attempt in enumerate(state["attempts"], 1):
                if (not isinstance(attempt, dict) or attempt.get("number") != number
                        or not isinstance(attempt.get("request_key"), str) or not attempt["request_key"]
                        or attempt.get("status") not in ("accepted", "received", "rejected", "pending", "unknown")):
                    raise ValueError("Unknown part attempt state.")
                if attempt["status"] in ("accepted", "received", "pending", "unknown") and number != len(state["attempts"]):
                    raise ValueError("A completed or unresolved dispatch cannot have replacement attempts.")
            if not allow_unresolved and any(a["status"] in ("pending", "unknown") for a in state["attempts"]):
                raise UnresolvedPart("A retained part dispatch has unknown outcome; recover its exact receipt before resuming.")
        return state

    def save(self, slot, state):
        write(self.path(slot), state)
        self.states[slot] = state

    def begin(self, slot, request):
        state = self.states.get(slot) or {"version": 1, "slot": slot, "request": request,
                                            "request_identity": ep.identity(request), "attempts": []}
        if state["request"] != request or any(a["status"] != "rejected" for a in state["attempts"]):
            raise UnresolvedPart("A received or unresolved part cannot dispatch a replacement request.")
        number = len(state["attempts"]) + 1
        key = "caption-part:" + ep.identity({"slot": slot, "request": request}).removeprefix("blake3:") + ":" + str(number)
        state["attempts"].append({"number": number, "request_key": key, "status": "pending"})
        self.save(slot, state)  # Durable before the request can leave the process.
        return key

    def accept(self, slot, answer):
        state = self.states[slot]
        if state["attempts"][-1]["status"] != "pending":
            raise ValueError("Only a pending dispatch can receive its provider answer.")
        state["attempts"][-1].update(status="received", answer={"content": answer[0], "usage": answer[1],
            "provenance": answer[2], "response_text": answer.response_text})
        self.save(slot, state)  # Before quote placement or whole-video publication.

    def consumed(self, slot):
        state = self.states[slot]
        if state["attempts"][-1]["status"] not in ("received", "accepted"):
            raise ValueError("Only a received part can complete local consumption.")
        state["attempts"][-1]["status"] = "accepted"
        self.save(slot, state)

    def reject(self, slot, error):
        state = self.states[slot]
        if state["attempts"][-1]["status"] != "pending":
            raise UnresolvedPart("A received payload cannot be downgraded by a local consumer failure.")
        unknown = getattr(error, "outcome_unknown", False) or isinstance(error, OSError) and not isinstance(error, urllib.error.HTTPError)
        state["attempts"][-1].update(status="unknown" if unknown else "rejected",
            error=str(error), content=getattr(error, "content", None), evidence=getattr(error, "evidence", {}),
            response_text=getattr(error, "response_text", None))
        self.save(slot, state)

    def cached(self, slot):
        for attempt in self.states.get(slot, {}).get("attempts", []):
            if attempt["status"] in ("accepted", "received"):
                saved = attempt["answer"]
                request = self.states[slot]["request"]
                if request["profile"].get("transport", "http") == "workshop":
                    answer = workshop_answer(saved["response_text"], request)
                    if (answer[0], answer[1], answer[2]) != (saved["content"], saved["usage"], saved["provenance"]):
                        raise ValueError("Retained accepted output differs from its owner receipt.")
                else:
                    profile = request["profile"]
                    reply = mr.strict_json(saved["response_text"])
                    content, used, _ = mr.admit(reply, "http", (profile.get("body") or {}).get("model", profile["model"]))
                    value = mr.value_of(content, mr.prepare_schema(request["schema"]))
                    if (content, used) != (saved["content"], saved["usage"]):
                        raise ValueError("Retained accepted HTTP output differs from its receipt.")
                    answer = mr.Answer(content, used, saved["provenance"], value)
                return answer
        return None

    def recover(self, bundle, requests, done):
        """Validate the entire explicit bundle before writes. This method never dispatches."""
        if (not isinstance(bundle, dict) or bundle.get("version") != 1 or bundle.get("phase") != self.plan["phase"]
                or not isinstance(bundle.get("qualification"), dict) or not bundle["qualification"]
                or not isinstance(bundle.get("parts"), list)):
            raise ValueError("Recovery bundle needs version, exact phase, qualification and parts.")
        staged = dict(self.states)
        for slot in self.states:
            self.bind(slot, requests[slot], allow_unresolved=True)
            self.cached(slot)
        seen = set()
        for item in bundle["parts"]:
            slot = item["slot"]
            if slot in seen or slot not in requests or item["request"] != requests[slot]:
                raise ValueError("Duplicate, foreign or changed recovery slot/request.")
            seen.add(slot)
            request, key, text = item["request"], item["request_key"], item["delivered_answer_text"]
            if request["profile"].get("transport") != "workshop":
                raise ValueError("Recovered native answers require the Workshop profile.")
            if (not isinstance(key, str) or not key or len(key.encode()) > 200
                    or item["native_record_id"] != "tool:" + text_identity(key).removeprefix("blake3:")
                    or item["delivered_answer_blake3"] != text_identity(text)):
                raise ValueError("Recovery native key or delivered-answer hash differs.")
            answer = workshop_answer(text, request)
            if answer[2] != item["provenance"]:
                raise ValueError("Recovery would change the original accepted provenance.")
            accepted = {"number": 1, "request_key": key, "status": "accepted", "answer": {
                "content": answer[0], "usage": answer[1], "provenance": answer[2], "response_text": text},
                "recovery": {"qualification": bundle["qualification"], "native_record_id": item["native_record_id"],
                             "delivered_answer_blake3": item["delivered_answer_blake3"]}}
            prior = staged.get(slot)
            if prior:
                existing = [a for a in prior["attempts"] if a["status"] == "accepted"]
                if existing:
                    if existing[0]["answer"] != accepted["answer"] or existing[0]["request_key"] != key:
                        raise ValueError("Recovery conflicts with a retained accepted part.")
                    continue
                # Only the exact pending key can be reconciled; no rejected dispatch is upgraded.
                if not prior["attempts"] or prior["attempts"][-1]["request_key"] != key or prior["attempts"][-1]["status"] not in ("pending", "unknown"):
                    raise ValueError("Recovery cannot replace a rejected or different dispatch.")
                prior = {**prior, "attempts": [*prior["attempts"][:-1], {**accepted, "number": prior["attempts"][-1]["number"]}]}
            else:
                prior = {"version": 1, "slot": slot, "request": request,
                         "request_identity": ep.identity(request), "attempts": [accepted]}
            staged[slot] = prior
        self.legacy_guard(done, states=staged, importing=True)
        self.initialize()
        for slot in seen:
            self.save(slot, staged[slot])
        return {"recovered_parts": len(seen), "dispatches": 0, "qualification": bundle["qualification"]}

    def legacy_guard(self, done, states=None, importing=False):
        states = self.states if states is None else states
        for video, checkpoint in done.items():
            if not checkpoint.get("failed_parts"):
                continue
            accepted = []
            for part in self.plan["parts"]:
                if any(p["video"] == video for p in part["chunk"]):
                    accepted.extend(a["answer"]["provenance"] for a in states.get(part["slot"], {}).get("attempts", [])
                                    if a["status"] == "accepted")
            # On later resumes retained successes can exceed a prior failed checkpoint.
            original = checkpoint.get("model_replies", [])
            existing_receipts = any(part["slot"] in self.states for part in self.plan["parts"]
                                    if any(p["video"] == video for p in part["chunk"]))
            if importing and not existing_receipts and accepted != original:
                raise ValueError("Legacy recovery must exactly account for every historical accepted part, without extra success credit.")
            position = 0
            for provenance in accepted:
                if position < len(original) and original[position] == provenance:
                    position += 1
            if position != len(original):
                raise ValueError("Failed checkpoint has accepted replies without bound part receipts; recover all of them before dispatch.")

    def reconcile_publications(self, out):
        directory = self.folder / "publications"
        if directory.exists():
            for path in sorted(directory.iterdir()):
                value = read(path)
                if not value.get("committed"):
                    self.publish(out, value, path=path)

    def publish(self, out, value, path=None):
        """Journal before appends; replay only absent identical rows/checkpoint after a crash."""
        if (set(value) != {"channel_file", "rows", "checkpoint", "committed"}
                or Path(value["channel_file"]).name != value["channel_file"]
                or not value["channel_file"].endswith(".jsonl") or value["channel_file"] in ("done.jsonl", "failed.jsonl", "dropped.jsonl")
                or value["checkpoint"].get("extraction_phase") != self.plan["phase"]):
            raise ValueError("Invalid publication journal binding.")
        path = path or self.folder / "publications" / (ep.identity(value["checkpoint"]).removeprefix("blake3:") + ".json")
        targets = [Path(out) / value["channel_file"], Path(out) / "done.jsonl"]
        ep.validate_targets(targets, [])
        if targets[0] not in self.publication_rows:
            rows = {}
            if targets[0].exists():
                for row in json_lines(targets[0]):
                    if row["id"] in rows:
                        raise ValueError("Duplicate stored output row; reconcile before publication.")
                    rows[row["id"]] = row
            self.publication_rows[targets[0]] = rows
        rows = self.publication_rows[targets[0]]
        pending = []
        for row in value["rows"]:
            if row["id"] in rows:
                if rows[row["id"]] != row:
                    raise ValueError("Stored output row conflicts with prepared publication.")
            else:
                pending.append(row)
        if self.publication_checkpoints is None:
            self.publication_checkpoints = {ep.identity(checkpoint) for checkpoint in json_lines(targets[1])} if targets[1].exists() else set()
        checkpoint_id = ep.identity(value["checkpoint"])
        write(path, value)
        for target, additions in zip(targets, [pending, [] if checkpoint_id in self.publication_checkpoints else [value["checkpoint"]]]):
            if additions:
                with target.open("a", encoding="utf-8") as handle:
                    handle.write("".join(json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n" for row in additions))
                    handle.flush()
                    os.fsync(handle.fileno())
                if target == targets[0]:
                    rows.update((row["id"], row) for row in additions)
                else:
                    self.publication_checkpoints.add(checkpoint_id)
        write(path, {**value, "committed": True})
