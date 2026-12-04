#!/usr/bin/env python3
"""Read-only, source-bound metadata inspection for a local classifier fit checkpoint."""
import argparse
import json
import math
import os
from pathlib import Path
import stat
import subprocess
import sys

from local_classifier_diagnostics import blake3_bytes
from local_classifier_training_core import _read_checkpoint, training_order_indices
from train_local_classifier_fit import read_fit_data, runtime_source_identities


def _file_identity(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def inspect(torch, data_path, checkpoint_path):
    data, raw = read_fit_data(data_path)
    expected_identity = blake3_bytes(raw)
    # Mirror the fit loader's selected snapshot import root. The shared identity
    # helper then proves each resolved module is from this exact revision.
    snapshot = str(Path(data["model_path"]).expanduser().resolve())
    if snapshot not in sys.path:
        sys.path.insert(0, snapshot)
    expected_sources = runtime_source_identities(data["model_path"])
    target = Path(checkpoint_path).absolute()
    before = os.lstat(target)
    if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid()
            or stat.S_IMODE(before.st_mode) != 0o600):
        raise ValueError("checkpoint custody is not a user-owned regular mode-0600 file")
    custody_before = {"device": before.st_dev, "inode": before.st_ino, "size_bytes": before.st_size,
                      "mtime_ns": before.st_mtime_ns, "ctime_ns": before.st_ctime_ns}
    try:
        saved = _read_checkpoint(torch, target)
    except ValueError as exc:
        after = os.lstat(target)
        if _file_identity(before) != _file_identity(after):
            raise RuntimeError("checkpoint atomically changed during read; retry") from exc
        raise
    after = os.lstat(target)
    if _file_identity(before) != _file_identity(after):
        raise RuntimeError("checkpoint atomically changed during read; retry")
    if set(saved) != {"schema", "identity", "cursor", "parameters", "initial_params", "initial_rows",
                      "optimizer", "rng", "telemetry"} or saved.get("schema") != "local-classifier-fit-checkpoint-v1":
        raise ValueError("checkpoint schema/fields are unsupported")
    ident = saved["identity"]
    checks = {"input_identity": ident.get("input_identity") == expected_identity,
              "runtime_sources": ident.get("runtime_sources") == expected_sources,
              "base_revision": ident.get("base_revision") == data["base_revision"],
              "row_order": ident.get("row_order") == data["row_order"],
              "seed": ident.get("seed") == data["seed"],
              "optimizer_config": ident.get("optimizer") == data["optimizer"],
              "lora_config": ident.get("lora") == data["lora"],
              "device_supported": isinstance(ident.get("device"), str)
                  and ident["device"].startswith(("cpu", "mps"))}
    expected_ids = [row["id"] for row in data["requests"]]
    checks["row_ids"] = ident.get("row_ids") == expected_ids
    expected_order = training_order_indices(len(expected_ids), data["optimizer"]["max_steps"],
                                            data["row_order"], data["seed"])
    checks["training_order"] = ident.get("order") == expected_order
    if not all(checks.values()):
        raise ValueError("checkpoint source, DATA, base, device, row or order identity mismatch")
    cursor = saved["cursor"]
    if type(cursor) is not int or not 0 < cursor <= len(expected_order):
        raise ValueError("checkpoint cursor is invalid")
    params, initial = saved["parameters"], saved["initial_params"]
    if not isinstance(params, list) or not isinstance(initial, list) or len(params) != len(initial) or not params:
        raise ValueError("parameter baseline/count mismatch")
    shapes, parameter_count = {}, 0
    for current, base in zip(params, initial):
        if (not torch.is_tensor(current) or not torch.is_tensor(base) or current.dtype != torch.float32
                or base.dtype != torch.float32 or current.shape != base.shape
                or not torch.isfinite(current).all().item() or not torch.isfinite(base).all().item()):
            raise ValueError("parameter tensors are malformed, nonfinite or differ from saved initial parameters")
        shape = "x".join(str(size) for size in current.shape)
        shapes[shape] = shapes.get(shape, 0) + 1
        parameter_count += current.numel()
    rows = saved["initial_rows"]
    if not isinstance(rows, list) or len(rows) != len(expected_ids):
        raise ValueError("initial row baseline incomplete")
    for row, expected_id, source_row in zip(rows, expected_ids, data["requests"]):
        if (not isinstance(row, dict) or row.get("row_id") != expected_id
                or row.get("gold_index") != source_row["gold"]["index"]
                or not isinstance(row.get("logits"), list) or not 2 <= len(row["logits"]) <= 10
                or not 0 <= row.get("gold_index", -1) < len(row["logits"])
                or any(not isinstance(x, (int, float)) or not math.isfinite(x) for x in row["logits"])
                or not math.isfinite(row.get("mean_cross_entropy", math.nan))
                or row.get("mean_cross_entropy", -1) < 0):
            raise ValueError("initial row/gold baseline malformed")
    opt = saved["optimizer"]
    groups = opt.get("param_groups") if isinstance(opt, dict) else None
    state = opt.get("state") if isinstance(opt, dict) else None
    if not isinstance(groups, list) or len(groups) != 1 or not isinstance(state, dict):
        raise ValueError("optimizer group/state shape invalid")
    pids = groups[0].get("params")
    if (not isinstance(pids, list) or len(pids) != len(params) or len(set(pids)) != len(pids)
            or set(state) != set(pids)):
        raise ValueError("optimizer parameter count mismatch")
    group = groups[0]
    required_group = {"lr", "weight_decay", "betas", "eps", "amsgrad", "maximize"}
    if (not required_group.issubset(group) or group["lr"] != data["optimizer"]["learning_rate"]
            or group["weight_decay"] != data["optimizer"]["weight_decay"]
            or tuple(group["betas"]) != (0.9, 0.999) or group["eps"] != 1e-8
            or group["amsgrad"] is not False or group["maximize"] is not False):
        raise ValueError("optimizer parameter group does not match fit configuration")
    for param, pid in zip(params, pids):
        moment = state[pid]
        if (not isinstance(moment, dict) or set(moment) != {"step", "exp_avg", "exp_avg_sq"}
                or not torch.is_tensor(moment["exp_avg"]) or not torch.is_tensor(moment["exp_avg_sq"])
                or moment["exp_avg"].shape != param.shape or moment["exp_avg_sq"].shape != param.shape
                or moment["exp_avg"].dtype != torch.float32 or moment["exp_avg_sq"].dtype != torch.float32
                or not torch.isfinite(moment["exp_avg"]).all().item()
                or not torch.isfinite(moment["exp_avg_sq"]).all().item()):
            raise ValueError("optimizer moment malformed")
        step = moment["step"]
        step = float(step.detach().cpu()) if torch.is_tensor(step) and step.numel() == 1 else step
        if (step != cursor or isinstance(step, bool) or not isinstance(step, (int, float))
                or not math.isfinite(step)):
            raise ValueError("optimizer step differs from checkpoint cursor")
    telemetry = saved["telemetry"]
    if not isinstance(telemetry, list) or len(telemetry) != cursor:
        raise ValueError("telemetry length differs from cursor")
    for index, event in enumerate(telemetry):
        epoch, position, row_index = expected_order[index]
        if (not isinstance(event, dict) or event.get("step") != index + 1
                or event.get("epoch") != epoch or event.get("epoch_position") != position
                or event.get("row_index") != row_index or event.get("row_id") != expected_ids[row_index]
                or type(event.get("argmax_before_step")) is not int
                or not 0 <= event["argmax_before_step"] < len(rows[row_index]["logits"])
                or any(not math.isfinite(event.get(k, math.nan)) for k in
                       ("cross_entropy", "gold_logit_before_step", "pre_clip_gradient_norm", "post_clip_gradient_norm"))):
            raise ValueError("telemetry is not a finite complete ordered prefix")
        if any(event[k] < 0 for k in ("cross_entropy", "pre_clip_gradient_norm", "post_clip_gradient_norm")):
            raise ValueError("telemetry contains negative loss or gradient norm")
    rng = saved["rng"]
    is_mps = ident["device"].startswith("mps")
    if (not isinstance(rng, dict) or not torch.is_tensor(rng.get("cpu"))
            or (is_mps and not torch.is_tensor(rng.get("mps")))):
        raise ValueError("checkpoint RNG tensor set is incomplete for its device")
    # Hash through a stable descriptor without keeping a 2 GiB checkpoint in RAM.
    fd = os.open(target, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        st = os.fstat(fd)
        if _file_identity(st) != _file_identity(before):
            raise RuntimeError("checkpoint atomically changed before digest; retry")
        with os.fdopen(os.dup(fd), "rb") as stream:
            hashed = subprocess.run(["b3sum", "--no-names"], stdin=stream,
                                    capture_output=True, check=True, timeout=120)
        if _file_identity(os.fstat(fd)) != _file_identity(before):
            raise RuntimeError("checkpoint changed while hashing; retry")
        path_after = os.lstat(target)
        if _file_identity(path_after) != _file_identity(before):
            raise RuntimeError("checkpoint atomically changed while hashing; retry")
        digest = "blake3:" + hashed.stdout.decode("ascii").strip()
    finally:
        os.close(fd)
    return {"state": "verified", "checkpoint_schema": saved["schema"], "cursor": cursor,
            "max_steps": len(expected_order), "device": ident["device"],
            "mps_rng_present": torch.is_tensor(rng.get("mps")),
            "cpu_rng_present": torch.is_tensor(rng.get("cpu")), "row_count": len(expected_ids), "trainable_tensor_count": len(params),
            "trainable_parameter_count": parameter_count, "parameter_shape_counts": shapes,
            "optimizer_group_count": len(groups), "optimizer_state_count": len(state),
            "telemetry_count": len(telemetry), "input_identity": expected_identity,
            "checkpoint_blake3": digest, "checkpoint_custody": custody_before,
            "runtime_source_identities": expected_sources, "base_model_weights_loaded": False,
            "checkpoint_tensors_loaded": True,
            "inference_performed": False, "training_resumed": False,
            "resume_equivalence_claimed": False, "limitations": ["metadata integrity only; no base model loaded",
            "MPS RNG tensor presence verified; exact resume was not exercised"]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True)
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--report", required=True, help="new private report path")
    args = parser.parse_args(argv)
    import torch
    report_path = Path(args.report)
    report_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    parent_stat = os.lstat(report_path.parent)
    if (not stat.S_ISDIR(parent_stat.st_mode) or stat.S_ISLNK(parent_stat.st_mode)
            or parent_stat.st_uid != os.getuid() or parent_stat.st_mode & 0o077):
        raise ValueError("report directory must be user-owned and private")
    try:
        result = inspect(torch, args.data, args.checkpoint)
    except Exception as exc:
        result = {"state": "retry" if "retry" in str(exc) else "failed",
                  "error_type": type(exc).__name__, "reason": str(exc)[:240],
                  "base_model_weights_loaded": False, "training_resumed": False}
    encoded = (json.dumps(result, indent=2) + "\n").encode()
    from local_classifier_training_core import write_json_exclusive
    write_json_exclusive(report_path, result)
    print(json.dumps({"state": result["state"], "report": str(report_path),
                      "cursor": result.get("cursor"), "error_type": result.get("error_type")}))
    return 0 if result["state"] == "verified" else 1


if __name__ == "__main__":
    sys.exit(main())
