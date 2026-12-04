#!/usr/bin/env python3
"""Run a bounded full TRAIN-only adapter fit on current captured Decider requests."""
import argparse
import json
import math
import os
from pathlib import Path
import re
import stat

from local_classifier_diagnostics import MAX_ROW_TOKENS, blake3_bytes
from local_classifier_runtime import load_local_classifier, load_peft_dependency
from local_classifier_training_core import run_classifier_adapter_fit
from train_local_classifier_smoke import (ALLOWED_TARGETS, _contains_gold_key,
                                          _runtime_source_identities)

SCHEMA = "local-classifier-train-fit-v1"
MAX_ROWS = 256
MAX_STEPS = 4096
MAX_RANK = 64
MAX_LR = 1e-3


def validate_fit_data(data):
    if not isinstance(data, dict) or data.get("schema") != SCHEMA:
        raise ValueError(f"DATA schema must be {SCHEMA}")
    fields = {"schema", "dataset_role", "model_path", "base_revision", "model_name",
              "seed", "row_order", "requests", "optimizer", "lora"}
    if set(data) != fields:
        raise ValueError("fit DATA has unsupported or missing top-level fields")
    if data["dataset_role"] != "train-only":
        raise ValueError("fit DATA dataset_role must be train-only")
    for key in ("model_path", "base_revision", "model_name"):
        if not isinstance(data[key], str) or not data[key].strip():
            raise ValueError(f"fit DATA needs nonempty {key}")
    if not re.fullmatch(r"[0-9a-f]{40,64}", data["base_revision"]):
        raise ValueError("base_revision must be pinned lowercase hexadecimal")
    if Path(data["model_path"]).expanduser().resolve().name != data["base_revision"]:
        raise ValueError("model_path must resolve to the declared fresh base revision")
    if type(data["seed"]) is not int or not 0 <= data["seed"] <= 0xFFFFFFFF:
        raise ValueError("seed must be an integer from 0 to 2^32-1")
    if data["row_order"] not in {"round_robin", "shuffle-each-epoch"}:
        raise ValueError("row_order must be deterministic round_robin or shuffle-each-epoch")
    requests = data["requests"]
    if not isinstance(requests, list) or not 1 <= len(requests) <= MAX_ROWS:
        raise ValueError(f"requests must contain 1 to {MAX_ROWS} training rows")
    seen = set()
    for row in requests:
        if not isinstance(row, dict) or set(row) != {"id", "split", "adapter_input", "input_token_ids", "gold"}:
            raise ValueError("each fit row must contain only id, split, adapter_input, input_token_ids and gold")
        if not isinstance(row["id"], str) or not row["id"].strip() or row["id"] in seen:
            raise ValueError("fit row ids must be unique nonempty strings")
        seen.add(row["id"])
        if row["split"] != "train":
            raise ValueError("full fit refuses any row without split=train")
        adapter_input = row["adapter_input"]
        if (not isinstance(adapter_input, dict) or not isinstance(adapter_input.get("state"), str)
                or not adapter_input["state"] or _contains_gold_key(adapter_input)):
            raise ValueError("fit adapter_input must be complete and contain no gold/label fields")
        questions = adapter_input.get("questions")
        if not isinstance(questions, dict) or len(questions) != 1:
            raise ValueError("each fit row requires exactly one choice question")
        qid, question = next(iter(questions.items()))
        if (not isinstance(qid, str) or not qid or not isinstance(question, dict)
                or question.get("type", "choice") != "choice"
                or not isinstance(question.get("instructions"), str) or not question["instructions"]):
            raise ValueError("fit question requires a named choice and exact instruction text")
        options = question.get("criteria", question.get("options"))
        names = list(options) if isinstance(options, dict) else options
        if (not isinstance(names, list) or not 2 <= len(names) <= 10
                or any(not isinstance(name, str) or not name for name in names)):
            raise ValueError("fit question must contain 2 to 10 named options")
        tokens = row["input_token_ids"]
        if (not isinstance(tokens, list) or not 1 <= len(tokens) <= MAX_ROW_TOKENS
                or any(type(token) is not int or token < 0 for token in tokens)):
            raise ValueError("each fit row requires 1 to 4096 captured token ids")
        gold = row["gold"]
        if (not isinstance(gold, dict) or set(gold) != {"index", "name"}
                or type(gold["index"]) is not int or not isinstance(gold["name"], str)
                or not 0 <= gold["index"] < len(names) or names[gold["index"]] != gold["name"]):
            raise ValueError("offwire gold index/name must bind exactly to the current question option order")
    optimizer = data["optimizer"]
    if not isinstance(optimizer, dict) or set(optimizer) != {
            "max_steps", "learning_rate", "weight_decay", "gradient_clip_norm", "learning_rate_schedule"}:
        raise ValueError("optimizer must declare max_steps, learning_rate, weight_decay, gradient_clip_norm and learning_rate_schedule")
    if type(optimizer["max_steps"]) is not int or not 1 <= optimizer["max_steps"] <= MAX_STEPS:
        raise ValueError(f"max_steps must be an integer from 1 to {MAX_STEPS}")
    if optimizer["learning_rate_schedule"] != "constant":
        raise ValueError("only the explicit constant learning-rate schedule is supported")
    _finite(optimizer["learning_rate"], "learning_rate", 0, MAX_LR, low_exclusive=True)
    _finite(optimizer["weight_decay"], "weight_decay", 0, 1)
    _finite(optimizer["gradient_clip_norm"], "gradient_clip_norm", 0, 100, low_exclusive=True)
    lora = data["lora"]
    if not isinstance(lora, dict) or set(lora) != {"rank", "alpha", "dropout", "target_modules"}:
        raise ValueError("fit DATA needs exact LoRA rank, alpha, dropout and target_modules")
    if type(lora["rank"]) is not int or not 1 <= lora["rank"] <= MAX_RANK:
        raise ValueError(f"LoRA rank must be an integer from 1 to {MAX_RANK}")
    if type(lora["alpha"]) is not int or not 1 <= lora["alpha"] <= 2 * MAX_RANK:
        raise ValueError("LoRA alpha must be a bounded positive integer")
    _finite(lora["dropout"], "dropout", 0, 0.5)
    targets = lora["target_modules"]
    if (not isinstance(targets, list) or not targets or len(set(targets)) != len(targets)
            or any(not isinstance(target, str) or target not in ALLOWED_TARGETS for target in targets)):
        raise ValueError("target_modules must be a nonempty unique subset of declared Decider LoRA targets")
    return data


def _finite(value, label, low, high, low_exclusive=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{label} must be finite")
    if (value <= low if low_exclusive else value < low) or value > high:
        raise ValueError(f"{label} must be {'greater than' if low_exclusive else 'at least'} {low} and at most {high}")


def read_fit_data(path):
    target = Path(path)
    fd = os.open(target, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= 16 * 1024 * 1024:
            raise ValueError("fit DATA must be a nonempty regular file no larger than 16 MiB")
        chunks, total = [], 0
        while True:
            part = os.read(fd, min(1024 * 1024, 16 * 1024 * 1024 + 1 - total))
            if not part:
                break
            chunks.append(part)
            total += len(part)
            if total > 16 * 1024 * 1024:
                raise ValueError("fit DATA exceeds 16 MiB")
        raw = b"".join(chunks)
        after, path_after = os.fstat(fd), os.lstat(target)
        ident = lambda item: (item.st_dev, item.st_ino, item.st_mode, item.st_size,
                              item.st_mtime_ns, item.st_ctime_ns)
        if ident(before) != ident(after) or ident(before) != ident(path_after) or len(raw) != before.st_size:
            raise ValueError("fit DATA changed while it was read")
    finally:
        os.close(fd)
    data = json.loads(raw)
    validate_fit_data(data)
    return data, raw


def runtime_source_identities(model_path):
    from train_local_classifier_smoke import _runtime_source_identities as common_sources
    sources = common_sources(model_path)
    root = Path(__file__).resolve().parent
    for filename in ("local_classifier_training_core.py", "train_local_classifier_fit.py",
                     "train_local_classifier_smoke.py"):
        source = root / filename
        sources[filename] = {"path": str(source), "identity": blake3_bytes(source.read_bytes())}
    return sources


def execute_loaded_fit(data, *, decider, torch, lora_config_type, get_peft_model,
                       peft_model_type, collate, output_dir, input_identity, runtime_sources,
                       checkpoint_path=None, resume_checkpoint=None):
    return run_classifier_adapter_fit(data, decider=decider, torch=torch,
        lora_config_type=lora_config_type, get_peft_model=get_peft_model,
        peft_model_type=peft_model_type, collate=collate, output_dir=output_dir,
        input_identity=input_identity, runtime_sources=runtime_sources, run_kind="full-fit",
        scope="current pinned base fit on explicitly TRAIN-only caller DATA; not qualification",
        row_order=data["row_order"], seed=data["seed"], report_filename="TRAIN-FIT.json",
        output_precreated=True, checkpoint_path=checkpoint_path, resume_checkpoint=resume_checkpoint)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, help="private local-classifier-train-fit-v1 DATA")
    parser.add_argument("--output-dir", help="new private output directory; never overwritten")
    parser.add_argument("--device", default="", help="optional torch device")
    parser.add_argument("--checkpoint", action="store_true", help="atomically save private resumable state after each optimizer step")
    parser.add_argument("--resume-from", help="resume from a private checkpoint into a new output directory")
    parser.add_argument("--validate-only", action="store_true", help="validate TRAIN DATA without loading weights")
    args = parser.parse_args(argv)
    data, raw = read_fit_data(args.data)
    input_identity = blake3_bytes(raw)
    if args.validate_only:
        print(json.dumps({"state": "validated", "schema": SCHEMA,
                          "dataset_role": data["dataset_role"], "split_policy": "every row split=train",
                          "base_revision": data["base_revision"], "rows": len(data["requests"]),
                          "max_steps": data["optimizer"]["max_steps"],
                          "row_order": data["row_order"], "input_identity": input_identity,
                          "model_weights_loaded": False, "training_started": False}, indent=2))
        return
    if not args.output_dir:
        parser.error("--output-dir is required unless --validate-only is selected")
    output_dir = Path(args.output_dir).expanduser()
    parent = output_dir.parent.resolve()
    parent_stat = parent.stat()
    if not stat.S_ISDIR(parent_stat.st_mode) or parent_stat.st_uid != os.getuid() or parent_stat.st_mode & 0o077:
        raise ValueError("output parent must be user-owned and private (0700 or stricter)")
    output_dir = parent / output_dir.name
    output_dir.mkdir(mode=0o700, exist_ok=False)
    os.chmod(output_dir, 0o700)
    report_path = output_dir / "TRAIN-FIT.json"
    try:
        load_peft_dependency()
        import torch
        decider, _, _ = load_local_classifier(data["model_path"], model_name=data["model_name"],
                                              device=args.device, torch_module=torch)
        sources = runtime_source_identities(data["model_path"])
        from peft import LoraConfig, PeftModel, get_peft_model
        from decider.model import collate
        checkpoint_path = output_dir / "fit-checkpoint.pt" if args.checkpoint or args.resume_from else None
        execute_loaded_fit(data, decider=decider, torch=torch, lora_config_type=LoraConfig,
            get_peft_model=get_peft_model, peft_model_type=PeftModel, collate=collate,
            output_dir=output_dir, input_identity=input_identity, runtime_sources=sources,
            checkpoint_path=checkpoint_path, resume_checkpoint=args.resume_from)
    except Exception as error:
        if not report_path.exists():
            from local_classifier_training_core import secure_output_tree, write_json_exclusive
            write_json_exclusive(report_path, {"state": "failed", "run_kind": "full-fit",
                "scope": "current pinned base fit on explicitly TRAIN-only caller DATA; not qualification",
                "error_type": type(error).__name__, "error": str(error),
                "input_identity": input_identity, "train_only": True, "shared_service_used": False})
            secure_output_tree(output_dir)
        raise


if __name__ == "__main__":
    main()
