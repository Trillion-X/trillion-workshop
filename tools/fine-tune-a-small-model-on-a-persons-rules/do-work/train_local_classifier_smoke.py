#!/usr/bin/env python3
"""Bounded TRAIN-only adapter overfit smoke for the declared local Decider owner.

This measures whether a fresh LoRA adapter can optimize a tiny captured request
set. It is not model qualification and does not use the shared classifier port.
"""
import argparse
import json
import math
import os
from pathlib import Path
import re
import stat
import importlib

from local_classifier_diagnostics import MAX_ROW_TOKENS, blake3_bytes, plan_request, token_ids_identity
from local_classifier_runtime import load_local_classifier, load_peft_dependency
from local_classifier_training_core import run_classifier_adapter_fit

SCHEMA = "local-classifier-train-smoke-v1"
MAX_ROWS = 8
MIN_ROWS = 4
MAX_STEPS = 128
MAX_RANK = 64
MAX_LR = 1e-3
SMOKE_SEED = 20261027
ALLOWED_TARGETS = {"q_proj", "k_proj", "v_proj", "o_proj", "in_proj_qkv", "in_proj_z",
                   "out_proj", "gate_proj", "up_proj", "down_proj"}


def _finite_number(value, label, *, low, high, low_inclusive=True):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{label} must be a finite number")
    if (value < low if low_inclusive else value <= low) or value > high:
        comparator = "at least" if low_inclusive else "greater than"
        raise ValueError(f"{label} must be {comparator} {low} and at most {high}")
    return float(value)


def _contains_gold_key(value):
    if isinstance(value, dict):
        return any(isinstance(key, str) and key.lower() in {"gold", "gold_label", "label"}
                   or _contains_gold_key(child) for key, child in value.items())
    if isinstance(value, list):
        return any(_contains_gold_key(child) for child in value)
    return False


def validate_smoke_data(data):
    """Validate caller TRAIN DATA without loading a model or changing labels."""
    if not isinstance(data, dict) or data.get("schema") != SCHEMA:
        raise ValueError(f"DATA schema must be {SCHEMA}")
    if "adapter_path" in data:
        raise ValueError("smoke DATA must describe a fresh base only; adapter_path is forbidden")
    if set(data) != {"schema", "model_path", "base_revision", "model_name", "requests", "optimizer", "lora"}:
        raise ValueError("smoke DATA has unsupported or missing top-level fields")
    for key in ("model_path", "base_revision", "model_name"):
        if not isinstance(data.get(key), str) or not data[key].strip():
            raise ValueError(f"DATA needs nonempty {key}")
    if not re.fullmatch(r"[0-9a-f]{40,64}", data["base_revision"]):
        raise ValueError("base_revision must be a pinned lowercase hexadecimal snapshot revision")
    if Path(data["model_path"]).expanduser().resolve().name != data["base_revision"]:
        raise ValueError("model_path must resolve to the declared pinned base_revision")
    requests = data.get("requests")
    if not isinstance(requests, list) or not MIN_ROWS <= len(requests) <= MAX_ROWS:
        raise ValueError(f"requests must contain {MIN_ROWS} to {MAX_ROWS} TRAIN rows")
    ids = set()
    for row in requests:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"].strip():
            raise ValueError("each TRAIN row needs a nonempty id")
        if set(row) != {"id", "split", "adapter_input", "input_token_ids", "gold"}:
            raise ValueError("TRAIN row has unsupported or missing fields")
        if row["id"] in ids:
            raise ValueError("TRAIN row ids must be unique")
        ids.add(row["id"])
        if row.get("split") != "train":
            raise ValueError("TRAIN-only smoke refuses rows without split=train")
        adapter_input = row.get("adapter_input")
        if not isinstance(adapter_input, dict) or not isinstance(adapter_input.get("state"), str) or not adapter_input["state"]:
            raise ValueError("each TRAIN row needs complete adapter_input with nonempty state")
        if _contains_gold_key(adapter_input):
            raise ValueError("offwire gold labels must not appear in adapter_input/model wire")
        questions = adapter_input.get("questions")
        if not isinstance(questions, dict) or len(questions) != 1:
            raise ValueError("each TRAIN row needs exactly one choice question")
        qid, question = next(iter(questions.items()))
        if not isinstance(qid, str) or not qid or not isinstance(question, dict):
            raise ValueError("each TRAIN row needs one named choice question")
        if question.get("type", "choice") != "choice" or not isinstance(question.get("instructions"), str) or not question["instructions"]:
            raise ValueError("each TRAIN question needs exact choice instructions")
        options = question.get("criteria", question.get("options"))
        if isinstance(options, list):
            option_names = options
        elif isinstance(options, dict):
            option_names = list(options)
        else:
            option_names = None
        if (not isinstance(option_names, list) or not 2 <= len(option_names) <= 10
                or any(not isinstance(name, str) or not name for name in option_names)):
            raise ValueError("TRAIN question must provide 2 to 10 named options")
        tokens = row.get("input_token_ids")
        if (not isinstance(tokens, list) or not tokens or len(tokens) > MAX_ROW_TOKENS
                or any(type(token) is not int or token < 0 for token in tokens)):
            raise ValueError("each TRAIN row needs 1 to 4096 captured nonnegative input_token_ids")
        gold = row.get("gold")
        if not isinstance(gold, dict) or type(gold.get("index")) is not int or not isinstance(gold.get("name"), str):
            raise ValueError("each row needs offwire gold {index: integer, name: option name}")
        if not gold["name"] or gold["index"] < 0:
            raise ValueError("gold name must be nonempty and index nonnegative")
        if gold["index"] >= len(option_names) or option_names[gold["index"]] != gold["name"]:
            raise ValueError("offwire gold index/name must match the supplied current option order")
    optimizer = data.get("optimizer")
    if not isinstance(optimizer, dict):
        raise ValueError("DATA needs bounded optimizer config")
    if set(optimizer) != {"max_steps", "learning_rate", "weight_decay", "gradient_clip_norm"}:
        raise ValueError("optimizer config has unsupported or missing fields")
    if type(optimizer["max_steps"]) is not int or not 1 <= optimizer["max_steps"] <= MAX_STEPS:
        raise ValueError(f"max_steps must be an integer from 1 to {MAX_STEPS}")
    _finite_number(optimizer["learning_rate"], "learning_rate", low=0, high=MAX_LR, low_inclusive=False)
    _finite_number(optimizer["weight_decay"], "weight_decay", low=0, high=1)
    _finite_number(optimizer["gradient_clip_norm"], "gradient_clip_norm", low=0, high=100,
                   low_inclusive=False)
    lora = data.get("lora")
    if not isinstance(lora, dict) or set(lora) != {"rank", "alpha", "dropout", "target_modules"}:
        raise ValueError("DATA needs exact lora rank, alpha, dropout and target_modules config")
    if type(lora["rank"]) is not int or not 1 <= lora["rank"] <= MAX_RANK:
        raise ValueError(f"LoRA rank must be an integer from 1 to {MAX_RANK}")
    if type(lora["alpha"]) is not int or not 1 <= lora["alpha"] <= 2 * MAX_RANK:
        raise ValueError("LoRA alpha must be a bounded positive integer")
    _finite_number(lora["dropout"], "LoRA dropout", low=0, high=0.5)
    targets = lora["target_modules"]
    if not isinstance(targets, list) or not targets or len(set(targets)) != len(targets) or any(
            not isinstance(target, str) or target not in ALLOWED_TARGETS for target in targets):
        raise ValueError("target_modules must be a nonempty unique subset of declared Decider LoRA targets")
    return data


def validate_gold_mapping(row, rendered, question_id):
    """Bind caller integer/name gold to the effective option names in the live planner."""
    names = rendered[question_id].get("names")
    gold = row["gold"]
    if not isinstance(names, list) or not 2 <= len(names) <= 10:
        raise ValueError(f"rendered TRAIN question {question_id} has no bounded option-name list")
    if gold["index"] >= len(names) or names[gold["index"]] != gold["name"]:
        raise ValueError(f"TRAIN gold index/name do not match current rendered question options for {row['id']}")
    return gold["index"]


def attach_trainable_peft(decider, config, get_peft_model):
    """Wrap the causal LM for training while retaining Decider's original `.model/.lm_head` API."""
    causal_lm = decider.m.lm
    wrapper = get_peft_model(causal_lm, config)
    if not hasattr(causal_lm, "model") or not hasattr(causal_lm, "lm_head"):
        raise RuntimeError("Decider causal-LM interface lacks .model/.lm_head")
    if not hasattr(wrapper, "save_pretrained"):
        raise RuntimeError("PEFT trainable wrapper lacks save_pretrained")
    # Decider.slot_logits calls through the original causal-LM object. PEFT
    # installs low-rank modules into that object; its wrapper is not compatible
    # with the separate Decider interface and must never replace m.lm.
    decider.m.lm = causal_lm
    return wrapper


def load_saved_peft_preserving_interface(decider, training_wrapper, adapter_dir, peft_model_type):
    """Unload without merge, then inject the saved adapter into the clean causal LM in place."""
    clean_base = training_wrapper.unload()
    if not hasattr(clean_base, "model") or not hasattr(clean_base, "lm_head"):
        raise RuntimeError("unloaded base no longer satisfies Decider causal-LM interface")
    decider.m.lm = clean_base
    loaded_wrapper = peft_model_type.from_pretrained(
        clean_base, str(adapter_dir), is_trainable=False, local_files_only=True)
    clean_base.eval()
    return loaded_wrapper


def _finite_gradient_norm(parameters, torch):
    norms = [parameter.grad.detach().float().norm(2) for parameter in parameters if parameter.grad is not None]
    if not norms:
        raise RuntimeError("no trainable LoRA gradients were produced")
    total = torch.stack(norms).norm(2)
    value = float(total.detach().cpu())
    if not math.isfinite(value):
        raise RuntimeError("nonfinite gradient norm")
    return value


def _write_json_exclusive(path, value):
    path = Path(path)
    encoded = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        view = memoryview(encoded)
        while view:
            count = os.write(fd, view)
            view = view[count:]
        os.fsync(fd)
        if stat.S_IMODE(os.fstat(fd).st_mode) != 0o600:
            raise PermissionError("diagnostic output must remain mode 0600")
    finally:
        os.close(fd)
    if path.read_bytes() != encoded:
        raise IOError("diagnostic output readback mismatch")


def _append_jsonl(fd, value):
    encoded = (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    view = memoryview(encoded)
    while view:
        written = os.write(fd, view)
        view = view[written:]
    os.fsync(fd)


def _secure_output_tree(root):
    root = Path(root)
    for path in root.rglob("*"):
        if path.is_symlink():
            raise RuntimeError("diagnostic output unexpectedly contains a symbolic link")
        os.chmod(path, 0o700 if path.is_dir() else 0o600)
    os.chmod(root, 0o700)


def resolve_snapshot_module_source(snapshot, module_name, module_path):
    """Require the imported module's target to match its exact pinned snapshot alias."""
    snapshot = Path(snapshot).expanduser().resolve()
    logical = snapshot / "decider" / (module_name.split(".", 1)[1] + ".py")
    expected_target = logical.resolve(strict=True)
    actual_target = Path(module_path).resolve(strict=True)
    if actual_target != expected_target:
        raise RuntimeError(f"{module_name} source did not resolve from the selected pinned snapshot")
    return {"selected_snapshot_path": str(logical), "resolved_source_path": str(actual_target),
            "identity": blake3_bytes(actual_target.read_bytes())}


def _runtime_source_identities(model_path):
    snapshot = Path(model_path).expanduser().resolve()
    sources = {}
    for name in ("decider.infer", "decider.model", "decider.prompt", "decider.systemone"):
        module = importlib.import_module(name)
        sources[name] = resolve_snapshot_module_source(snapshot, name, module.__file__)
    source_root = Path(__file__).resolve().parent
    for filename in ("local_classifier_diagnostics.py", "local_classifier_runtime.py",
                     "local_classifier_training_core.py", "served_model_identity.py"):
        path = source_root / filename
        sources[filename] = {"path": str(path), "identity": blake3_bytes(path.read_bytes())}
    return sources


def execute_loaded_smoke(data, *, decider, torch, peft_config_type, get_peft_model, peft_model_type, collate,
                         output_dir, input_identity, runtime_sources):
    """Narrow CLI seam: invoke the smoke with the captured caller identities."""
    return run_smoke(data, decider=decider, torch=torch, peft_config_type=peft_config_type,
                     get_peft_model=get_peft_model, peft_model_type=peft_model_type,
                     collate=collate, output_dir=output_dir, input_identity=input_identity,
                     runtime_sources=runtime_sources, output_precreated=True)


def _read_data(path):
    target = Path(path)
    fd = os.open(target, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= 16 * 1024 * 1024:
            raise ValueError("smoke DATA must be a nonempty regular file no larger than 16 MiB")
        chunks, total = [], 0
        while True:
            block = os.read(fd, min(1024 * 1024, 16 * 1024 * 1024 + 1 - total))
            if not block:
                break
            chunks.append(block)
            total += len(block)
            if total > 16 * 1024 * 1024:
                raise ValueError("smoke DATA exceeds 16 MiB")
        raw = b"".join(chunks)
        after_fd, after_path = os.fstat(fd), os.lstat(target)
        identity = lambda info: (info.st_dev, info.st_ino, info.st_mode, info.st_size,
                                 info.st_mtime_ns, info.st_ctime_ns)
        if (identity(before) != identity(after_fd) or identity(before) != identity(after_path)
                or len(raw) != before.st_size):
            raise ValueError("smoke DATA changed while it was read")
    finally:
        os.close(fd)
    data = json.loads(raw)
    validate_smoke_data(data)
    return data, raw


def run_smoke(data, *, decider, torch, peft_config_type, get_peft_model, peft_model_type, collate, output_dir,
              input_identity, runtime_sources, planner=plan_request, output_precreated=False):
    """Run the shared optimizer core under the strict tiny-smoke schema and bounds."""
    validate_smoke_data(data)
    output_dir = Path(output_dir)
    if not output_precreated:
        output_dir.mkdir(mode=0o700, parents=False, exist_ok=False)
        os.chmod(output_dir, 0o700)
    return run_classifier_adapter_fit(data, decider=decider, torch=torch,
        lora_config_type=peft_config_type, get_peft_model=get_peft_model,
        peft_model_type=peft_model_type, collate=collate, output_dir=output_dir,
        input_identity=input_identity, runtime_sources=runtime_sources, run_kind="smoke",
        scope="bounded TRAIN-only optimizer smoke; not qualification", row_order="round_robin",
        seed=SMOKE_SEED, report_filename="TRAIN-SMOKE.json", output_precreated=True, planner=planner)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, help="private local-classifier-train-smoke-v1 JSON DATA")
    parser.add_argument("--output-dir", required=True, help="new private output directory; never overwritten")
    parser.add_argument("--device", default="", help="optional torch device")
    args = parser.parse_args(argv)
    data, raw = _read_data(args.data)
    input_identity = blake3_bytes(raw)
    output_dir = Path(args.output_dir).expanduser()
    parent = output_dir.parent.resolve()
    parent_info = parent.stat()
    if not stat.S_ISDIR(parent_info.st_mode) or parent_info.st_uid != os.getuid() or parent_info.st_mode & 0o077:
        raise ValueError("output parent must be user-owned and private (0700 or stricter)")
    output_dir = parent / output_dir.name
    output_dir.mkdir(mode=0o700, exist_ok=False)
    os.chmod(output_dir, 0o700)
    report_path = output_dir / "TRAIN-SMOKE.json"
    try:
        load_peft_dependency()
        import torch
        decider, _, _ = load_local_classifier(data["model_path"], model_name=data["model_name"],
                                              device=args.device, torch_module=torch)
        runtime_sources = _runtime_source_identities(data["model_path"])
        from peft import LoraConfig, PeftModel, get_peft_model
        from decider.model import collate
        execute_loaded_smoke(data, decider=decider, torch=torch, peft_config_type=LoraConfig,
                             get_peft_model=get_peft_model, peft_model_type=PeftModel,
                             collate=collate, output_dir=output_dir,
                             input_identity=input_identity, runtime_sources=runtime_sources)
    except Exception as error:
        if not report_path.exists():
            _write_json_exclusive(report_path, {"state": "failed", "scope": "bounded TRAIN-only optimizer smoke; not qualification",
                "error_type": type(error).__name__, "error": str(error), "train_only": True, "shared_service_used": False})
        _secure_output_tree(output_dir)
        raise


if __name__ == "__main__":
    main()
