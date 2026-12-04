#!/usr/bin/env python3
"""Preflight and compare rowwise versus batched local-classifier inference."""
import argparse
import gc
import importlib.util
import json
import os
from pathlib import Path
import stat
import sys
from types import SimpleNamespace

from local_classifier_diagnostics import (
    MAX_ROW_TOKENS, blake3_bytes, compare_rowwise_and_batch, plan_request,
    prepare_request_token_ids, read_request_data, request_field_identities,
)
from local_classifier_runtime import adapter_artifacts, load_local_classifier, load_peft_dependency
from served_model_identity import served_artifact_digests


def diagnostic_source_identity():
    source_root = Path(__file__).resolve().parent
    names = ["diagnose-local-classifier.py", "local_classifier_diagnostics.py",
             "local_classifier_runtime.py", "requirements-local-classifier-adapter.txt",
             "serve_a_local_classifier.py", "served_model_identity.py"]
    sources = []
    for name in names:
        content = (source_root / name).read_bytes()
        sources.append({"path": name, "identity": blake3_bytes(content)})
    material = b"".join(source["path"].encode("utf-8") + b"\0" + source["identity"].encode("ascii") + b"\n"
                        for source in sources)
    return {"identity": blake3_bytes(material), "sources": sources}


def decider_source_reference(model_path):
    """Resolve the decider package from the pinned snapshot before importing it."""
    snapshot = Path(model_path).resolve()
    expected = (snapshot / "decider" / "infer.py").resolve()
    if not expected.is_file():
        raise ValueError("pinned model snapshot has no decider/infer.py source")
    if "decider" in sys.modules:
        raise ValueError("decider was already imported before pinned-snapshot resolution")
    root = str(snapshot)
    if root in sys.path:
        sys.path.remove(root)
    sys.path.insert(0, root)
    package = importlib.util.find_spec("decider")
    if package is None or package.submodule_search_locations is None:
        raise ValueError("pinned snapshot does not resolve a decider package")
    package_roots = [Path(path).resolve() for path in package.submodule_search_locations]
    if package_roots != [(snapshot / "decider").resolve()]:
        raise ValueError("decider package resolution escaped the pinned model snapshot")
    infer = importlib.util.find_spec("decider.infer")
    if infer is None or Path(infer.origin).resolve() != expected:
        raise ValueError("decider.infer did not resolve to the pinned model snapshot")
    return {"path": str(expected), "identity": blake3_bytes(expected.read_bytes()),
            "python": str(Path(sys.executable).resolve()), "resolution": "pinned-snapshot-first"}


def tokenizer_only(data):
    model_path = Path(data["model_path"]).expanduser().resolve()
    runtime_source = decider_source_reference(model_path)
    from transformers import AutoTokenizer
    tokenizer = AutoTokenizer.from_pretrained(str(model_path), local_files_only=True)
    names = {"config.json", "decider_config.json", "tokenizer.json", "tokenizer_config.json",
             "special_tokens_map.json", "added_tokens.json", "vocab.json", "merges.txt",
             "spiece.model", "sentencepiece.bpe.model", "tokenizer.model"}
    tokenizer_files = [model_path / name for name in sorted(names)
                       if (model_path / name).is_file() and (model_path / name).stat().st_size]
    if not tokenizer_files:
        raise ValueError("pinned snapshot has no readable tokenizer identity files")
    tokenizer_identity = {"class": type(tokenizer).__name__,
                          "name_or_path": str(getattr(tokenizer, "name_or_path", model_path)),
                          "files": served_artifact_digests(tokenizer_files),
                          "local_files_only": True}
    config_path = model_path / "decider_config.json"
    config = json.loads(config_path.read_text()) if config_path.is_file() else {}
    decider = SimpleNamespace(
        m=SimpleNamespace(tok=tokenizer),
        neutralize_none=bool(config.get("neutralize_none", True)),
        isolated_levels=bool(config.get("isolated_levels", False)),
        T=float(config.get("temperature", 1.0)),
    )
    return decider, runtime_source, tokenizer_identity


def write_prepared_output(path, original_path, prepared):
    destination = Path(path).expanduser()
    parent = destination.parent.resolve()
    if destination.resolve() == Path(original_path).resolve():
        raise ValueError("prepared output must be separate from the caller DATA")
    parent_stat = parent.stat()
    if not stat.S_ISDIR(parent_stat.st_mode) or parent_stat.st_uid != os.getuid() or parent_stat.st_mode & 0o077:
        raise ValueError("prepared output directory must be user-owned and private (0700 or stricter)")
    destination = parent / destination.name
    if destination.exists():
        raise FileExistsError("prepared output already exists; refusing to overwrite it")
    content = (json.dumps(prepared, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    previous_umask = os.umask(0o077)
    try:
        fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            remaining = memoryview(content)
            while remaining:
                written = os.write(fd, remaining)
                remaining = remaining[written:]
            os.fsync(fd)
            written_stat = os.fstat(fd)
            if stat.S_IMODE(written_stat.st_mode) != 0o600:
                raise PermissionError("prepared DATA did not retain mode 0600")
        finally:
            os.close(fd)
    finally:
        os.umask(previous_umask)
    read_fd = os.open(destination, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        read_stat = os.fstat(read_fd)
        if not stat.S_ISREG(read_stat.st_mode) or stat.S_IMODE(read_stat.st_mode) != 0o600:
            raise PermissionError("prepared DATA readback is not a private regular file")
        chunks = []
        while True:
            block = os.read(read_fd, 1024 * 1024)
            if not block:
                break
            chunks.append(block)
        readback = b"".join(chunks)
    finally:
        os.close(read_fd)
    if readback != content:
        raise IOError("prepared DATA bytes differ from the serialized output")
    return {"path": str(destination), "identity": blake3_bytes(readback), "mode": "0600",
            "bytes": len(readback)}


def prepare(data, raw, output_path, input_path):
    decider, runtime_source, tokenizer_identity = tokenizer_only(data)
    source_identity = diagnostic_source_identity()
    prepared = prepare_request_token_ids(data, decider, source_identity, tokenizer_identity)
    prepared["preparation"]["decider_runtime_source"] = runtime_source
    prepared["preparation"]["input_identity"] = blake3_bytes(raw)
    output = write_prepared_output(output_path, input_path, prepared)
    return {"state": "prepared", "output": output, "request_count": len(prepared["requests"]),
            "model_weights_loaded": False, "inference_performed": False,
            "source_identity": source_identity, "decider_runtime_source": runtime_source}


def preflight(data, raw):
    model_path = Path(data["model_path"]).expanduser().resolve()
    if not model_path.is_dir():
        raise ValueError("model_path is not a local snapshot directory")
    if data["adapter_path"]:
        adapter_path = Path(data["adapter_path"]).expanduser().resolve()
        artifacts = adapter_artifacts(str(adapter_path))
        digests = served_artifact_digests(artifacts)
        if not digests:
            raise ValueError("adapter identity has no readable weight artifacts")
        _, _, adapter_runtime = load_peft_dependency()
        adapter_identity = {"kind": "selected-local-peft-adapter", "files": digests}
    else:
        adapter_runtime = None
        adapter_identity = {"kind": "base-only", "files": []}
    for request in data["requests"]:
        if request["adapter_input"].get("model") not in (None, data["model_name"]):
            raise ValueError("adapter_input model field differs from selected DATA model_name")
    source_identity = diagnostic_source_identity()
    runtime_source = decider_source_reference(model_path)
    return {
        "state": "preflight-ready",
        "input_identity": blake3_bytes(raw),
        "source_identity": source_identity,
        "decider_runtime_source": runtime_source,
        "base_identity": {"kind": "pinned-snapshot-reference", "revision": data["base_revision"],
                          "path": str(model_path), "weight_bytes_hashed": False},
        "adapter_identity": adapter_identity,
        "adapter_runtime": adapter_runtime,
        "model_name": data["model_name"],
        "request_count": len(data["requests"]),
        "question_count": sum(len(request["adapter_input"]["questions"]) for request in data["requests"]),
        "request_fields": {request["id"]: request_field_identities(request) for request in data["requests"]},
        "inference_performed": False,
    }


def run(data, raw, base_record, device=""):
    import torch
    model_path = str(Path(data["model_path"]).expanduser().resolve())
    adapter_path = str(Path(data["adapter_path"]).expanduser().resolve()) if data["adapter_path"] else ""
    # Match the server's loader and use exactly one eval-mode base+adapter instance.
    decider, selected_device, dtype = load_local_classifier(
        model_path, adapter_path, data["model_name"], device, torch)
    decider.m.lm.eval()
    plans = []
    for request in data["requests"]:
        adapter_input = request["adapter_input"]
        if adapter_input.get("model") not in (None, data["model_name"]):
            raise ValueError("adapter_input model field differs from the selected DATA model_name")
        _, index, items = plan_request(adapter_input["state"], adapter_input["questions"], decider)
        if len(index) != 1 or index[0][3] != 1 or len(items) != 1:
            raise ValueError(f"captured token row expanded into multiple inference rows for {request['id']}")
        if len(items[0]["ids"]) > MAX_ROW_TOKENS:
            raise ValueError(f"current tokenizer row exceeds {MAX_ROW_TOKENS} tokens for {request['id']}")
        for question_id, _kind, start, count in index:
            for offset in range(count):
                item = items[start + offset]
                if len(adapter_input["questions"]) == 1 and item["ids"] != request["input_token_ids"]:
                    raise ValueError(f"captured input_token_ids do not match the current tokenizer for {request['id']}")
                plans.append((request["id"], None, question_id, item))
    captured_token_identities = {
        request["id"]: base_record["request_fields"][request["id"]]["captured_input_token_ids"]
        for request in data["requests"]
    }
    rows = compare_rowwise_and_batch(plans, decider,
                                     token_identities_by_request=captured_token_identities)
    runtime = {"device": selected_device, "dtype": str(dtype), "model_instances": 1,
               "eval_mode": not decider.m.lm.training}
    # Drop the only loaded model before subprocess-backed custody checks.
    del plans
    del decider
    gc.collect()
    if str(selected_device).startswith("mps") and hasattr(torch, "mps"):
        torch.mps.empty_cache()
    # Re-read the selected DATA and adapter identities after inference. A changed
    # input epoch invalidates the entire run instead of being reported as parity.
    current, current_raw = read_request_data(data["_input_path"])
    if current_raw != raw or current != {key: value for key, value in data.items() if key != "_input_path"}:
        raise RuntimeError("diagnostic DATA changed during inference")
    if adapter_path:
        current_artifacts = adapter_artifacts(adapter_path)
        if served_artifact_digests(current_artifacts) != base_record["adapter_identity"]["files"]:
            raise RuntimeError("adapter artifacts changed during inference")
    if diagnostic_source_identity() != base_record["source_identity"]:
        raise RuntimeError("diagnostic source changed during inference")
    return {**base_record, "state": "complete", "inference_performed": True,
            "runtime": runtime,
            "rows": rows,
            "summary": {"row_count": len(rows),
                        "decision_changes": sum(row["decision_changed"] for row in rows),
                        "maximum_probability_delta": max((row["max_absolute_probability_delta"] for row in rows), default=0.0)}}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, help="caller-owned local-classifier-diagnostic-v1 JSON DATA")
    parser.add_argument("--device", default="", help="optional torch device; default uses the shared local loader")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--run-model", action="store_true", help="perform inference after successful no-model preflight")
    mode.add_argument("--prepare-token-ids", action="store_true", help="use only the pinned tokenizer to prepare captured request rows")
    parser.add_argument("--output", help="new private output path; required with --prepare-token-ids")
    args = parser.parse_args(argv)
    if args.prepare_token_ids and not args.output:
        parser.error("--output is required with --prepare-token-ids")
    if args.output and not args.prepare_token_ids:
        parser.error("--output is only valid with --prepare-token-ids")
    data, raw = read_request_data(args.data, require_tokens=not args.prepare_token_ids)
    if args.prepare_token_ids:
        record = prepare(data, raw, args.output, args.data)
        print(json.dumps(record, ensure_ascii=False, separators=(",", ":")))
        return 0
    data["_input_path"] = str(Path(args.data).expanduser().resolve())
    record = preflight(data, raw)
    if args.run_model:
        record = run(data, raw, record, args.device)
    print(json.dumps(record, ensure_ascii=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
