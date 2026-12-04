"""Shared bounded local Decider LoRA training core for TRAIN-only diagnostics."""
import json
import math
import os
from pathlib import Path
import random
import stat

from local_classifier_diagnostics import MAX_ROW_TOKENS, blake3_bytes, plan_request, token_ids_identity


def validate_gold_mapping(row, rendered, question_id):
    names = rendered[question_id].get("names")
    gold = row["gold"]
    if not isinstance(names, list) or not 2 <= len(names) <= 10:
        raise ValueError(f"rendered TRAIN question {question_id} has no bounded option-name list")
    if gold["index"] >= len(names) or names[gold["index"]] != gold["name"]:
        raise ValueError(f"TRAIN gold index/name do not match current rendered question options for {row['id']}")
    return gold["index"]


def attach_trainable_peft(decider, config, get_peft_model):
    causal_lm = decider.m.lm
    wrapper = get_peft_model(causal_lm, config)
    if not hasattr(causal_lm, "model") or not hasattr(causal_lm, "lm_head"):
        raise RuntimeError("Decider causal-LM interface lacks .model/.lm_head")
    if not hasattr(wrapper, "save_pretrained"):
        raise RuntimeError("PEFT trainable wrapper lacks save_pretrained")
    decider.m.lm = causal_lm
    return wrapper


def load_saved_peft_preserving_interface(decider, training_wrapper, adapter_dir, peft_model_type):
    clean_base = training_wrapper.unload()
    if not hasattr(clean_base, "model") or not hasattr(clean_base, "lm_head"):
        raise RuntimeError("unloaded base no longer satisfies Decider causal-LM interface")
    decider.m.lm = clean_base
    loaded_wrapper = peft_model_type.from_pretrained(
        clean_base, str(adapter_dir), is_trainable=False, local_files_only=True)
    clean_base.eval()
    return loaded_wrapper


def finite_gradient_norm(parameters, torch):
    norms = [parameter.grad.detach().float().norm(2) for parameter in parameters if parameter.grad is not None]
    if not norms:
        raise RuntimeError("no trainable LoRA gradients were produced")
    value = float(torch.stack(norms).norm(2).detach().cpu())
    if not math.isfinite(value):
        raise RuntimeError("nonfinite gradient norm")
    return value


def _parameter_layout(parameters):
    """Count observed parameter tensors by precision and placement without copying data."""
    dtype_counts, device_counts = {}, {}
    for parameter in parameters:
        dtype, device = str(parameter.dtype), str(parameter.device)
        dtype_counts[dtype] = dtype_counts.get(dtype, 0) + 1
        device_counts[device] = device_counts.get(device, 0) + 1
    return {"dtype_counts": dict(sorted(dtype_counts.items())),
            "device_counts": dict(sorted(device_counts.items()))}


def write_json_exclusive(path, value):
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


def append_jsonl(fd, value):
    encoded = (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    view = memoryview(encoded)
    while view:
        written = os.write(fd, view)
        view = view[written:]
    os.fsync(fd)


def secure_output_tree(root):
    root = Path(root)
    for path in root.rglob("*"):
        if path.is_symlink():
            raise RuntimeError("diagnostic output unexpectedly contains a symbolic link")
        os.chmod(path, 0o700 if path.is_dir() else 0o600)
    os.chmod(root, 0o700)


def _checkpoint_rng(torch, require_mps=False):
    state = {"cpu": torch.get_rng_state()}
    if hasattr(torch, "mps") and hasattr(torch.mps, "get_rng_state"):
        try:
            state["mps"] = torch.mps.get_rng_state()
        except (RuntimeError, NotImplementedError):
            pass
    if require_mps and "mps" not in state:
        raise RuntimeError("MPS RNG cannot be captured; exact MPS resume is unavailable")
    return state


def _atomic_checkpoint(torch, path, value, expected_previous=None):
    """Write only tensor/primitive state to a private atomic torch checkpoint."""
    import tempfile
    path = Path(path)
    fd, name = tempfile.mkstemp(prefix="checkpoint-tmp-", suffix=".pt", dir=path.parent)
    os.fchmod(fd, 0o600)
    os.close(fd)
    try:
        torch.save(value, name)
        with open(name, "rb") as stream:
            os.fsync(stream.fileno())
        if expected_previous is None:
            # First publication is exclusive: an unknown pre-existing file is never clobbered.
            os.link(name, path, follow_symlinks=False)
            os.unlink(name)
        else:
            current = os.lstat(path)
            current_identity = (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns)
            if (stat.S_ISLNK(current.st_mode) or not stat.S_ISREG(current.st_mode)
                    or current.st_uid != os.getuid() or stat.S_IMODE(current.st_mode) != 0o600
                    or current_identity != expected_previous):
                raise ValueError("owned checkpoint changed before atomic update")
            os.replace(name, path)
        dirfd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dirfd)
        finally:
            os.close(dirfd)
        final = os.lstat(path)
        if (not stat.S_ISREG(final.st_mode) or final.st_uid != os.getuid()
                or stat.S_IMODE(final.st_mode) != 0o600):
            raise PermissionError("published checkpoint must remain mode 0600")
        return (final.st_dev, final.st_ino, final.st_size, final.st_mtime_ns)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def _read_checkpoint(torch, path):
    path = Path(path).absolute()
    if path != path.resolve(strict=True):
        raise ValueError("resume checkpoint path must not use symlink aliases")
    current = Path(path.anchor)
    for part in path.parts[1:-1]:
        current = current / part
        info = os.lstat(current)
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            raise ValueError("resume checkpoint path contains a symlink or non-directory")
    parent = os.lstat(path.parent)
    if (stat.S_ISLNK(parent.st_mode) or parent.st_uid != os.getuid()
            or not stat.S_ISDIR(parent.st_mode) or parent.st_mode & 0o077):
        raise ValueError("resume checkpoint must be a regular private file")
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid()
                or stat.S_IMODE(st.st_mode) != 0o600 or not 0 < st.st_size <= 2 * 1024**3):
            raise ValueError("resume checkpoint must be user-owned mode 0600")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            value = torch.load(stream, map_location="cpu", weights_only=True)
        after = os.fstat(fd)
        path_after = os.lstat(path)
        identity = lambda item: (item.st_ino, item.st_dev, item.st_mode, item.st_size,
                                 item.st_mtime_ns, item.st_ctime_ns)
        if identity(st) != identity(after) or identity(st) != identity(path_after):
            raise ValueError("resume checkpoint changed while it was read")
    except Exception as exc:
        if isinstance(exc, ValueError) and str(exc).startswith("resume checkpoint"):
            raise
        raise ValueError("resume checkpoint is corrupt or not restricted tensor state") from exc
    finally:
        os.close(fd)
    return value


def build_training_plans(data, decider, planner=plan_request):
    plans = []
    for row in data["requests"]:
        adapter_input = row["adapter_input"]
        if adapter_input.get("model") not in (None, data["model_name"]):
            raise ValueError("adapter_input model differs from pinned training model_name")
        questions, index, items = planner(adapter_input["state"], adapter_input["questions"], decider)
        if len(index) != 1 or index[0][3] != 1 or len(items) != 1:
            raise ValueError(f"request expands into more than one slot row: {row['id']}")
        question_id = index[0][0]
        gold_index = validate_gold_mapping(row, questions, question_id)
        if items[0]["ids"] != row["input_token_ids"]:
            raise ValueError(f"captured token ids differ from current prompt plan for {row['id']}")
        if not items[0]["ids"] or len(items[0]["ids"]) > MAX_ROW_TOKENS:
            raise ValueError("complete request must contain 1 to 4096 tokens")
        plans.append((row, items[0], gold_index))
    return plans


def training_order_indices(row_count, max_steps, row_order, seed):
    """Return deterministic epoch/position/index tuples for the bounded optimizer run."""
    if type(row_count) is not int or row_count < 1 or type(max_steps) is not int or max_steps < 1:
        raise ValueError("training order requires positive integer row_count and max_steps")
    if row_order not in {"round_robin", "shuffle-each-epoch"}:
        raise ValueError("unsupported training row order")
    rng = random.Random(seed)
    result, epoch = [], 0
    while len(result) < max_steps:
        indices = list(range(row_count))
        if row_order == "shuffle-each-epoch":
            rng.shuffle(indices)
        for position, index in enumerate(indices):
            if len(result) >= max_steps:
                break
            result.append((epoch + 1, position, index))
        epoch += 1
    return result


def run_classifier_adapter_fit(data, *, decider, torch, lora_config_type, get_peft_model,
                               peft_model_type, collate, output_dir, input_identity,
                               runtime_sources, run_kind, scope, row_order, seed,
                               report_filename, output_precreated=False, planner=plan_request,
                               checkpoint_path=None, resume_checkpoint=None,
                               checkpoint_interval=32):
    """Optimize caller-validated TRAIN rows and verify serialization on every same row."""
    output_dir = Path(output_dir)
    if type(checkpoint_interval) is not int or checkpoint_interval < 1:
        raise ValueError("checkpoint_interval must be a positive integer")
    if checkpoint_path is not None:
        checkpoint_path = Path(checkpoint_path).absolute()
        if checkpoint_path.parent != output_dir.absolute() or checkpoint_path.exists() or checkpoint_path.is_symlink():
            raise ValueError("checkpoint must be a new child of the fresh private output directory")
    if (checkpoint_path is not None or resume_checkpoint is not None) and not str(decider.dev).startswith(("cpu", "mps")):
        raise ValueError("checkpoint resume currently supports CPU and MPS RNG state only")
    if not output_precreated:
        output_dir.mkdir(mode=0o700, parents=False, exist_ok=False)
        os.chmod(output_dir, 0o700)
    report_path = output_dir / report_filename
    telemetry, initial_rows, final_rows, saved_rows, reloaded_rows = [], [], [], [], []
    trace_fd = None
    training_runtime = None
    try:
        training_runtime = {"device": str(decider.dev),
                            "base_parameters": _parameter_layout(decider.m.lm.parameters())}
        plans = build_training_plans(data, decider, planner)
        order = training_order_indices(len(plans), data["optimizer"]["max_steps"], row_order, seed)
        torch.manual_seed(seed)
        training_wrapper = attach_trainable_peft(decider, lora_config_type(
            r=data["lora"]["rank"], lora_alpha=data["lora"]["alpha"],
            lora_dropout=data["lora"]["dropout"], target_modules=data["lora"]["target_modules"]), get_peft_model)
        parameters = [parameter for parameter in training_wrapper.parameters() if parameter.requires_grad]
        if not parameters:
            raise RuntimeError("PEFT produced no trainable parameters")
        for parameter in parameters:
            parameter.data = parameter.data.float()
        if any(parameter.dtype != torch.float32 for parameter in parameters):
            raise RuntimeError("trainable LoRA parameters must be FP32")
        training_runtime["trainable_parameters"] = _parameter_layout(parameters)
        optimizer = torch.optim.AdamW(parameters, lr=data["optimizer"]["learning_rate"],
                                      weight_decay=data["optimizer"]["weight_decay"])
        initial_params = [parameter.detach().cpu().clone() for parameter in parameters]
        checkpoint_identity = {"input_identity": input_identity, "runtime_sources": runtime_sources,
            "base_revision": data["base_revision"], "row_order": row_order, "seed": seed,
            "device": str(decider.dev),
            "training_runtime": training_runtime,
            "optimizer": data["optimizer"], "lora": data["lora"],
            "row_ids": [row["id"] for row, _, _ in plans], "order": order}
        trace_fd = os.open(output_dir / "steps.jsonl", os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                           getattr(os, "O_NOFOLLOW", 0), 0o600)

        def all_row_logits():
            rows = []
            with torch.no_grad():
                for row, item, gold_index in plans:
                    batch = collate([item], decider.m.tok.pad_token_id)
                    tensors = {key: value.to(decider.dev) if hasattr(value, "to") else value for key, value in batch.items()}
                    logits = decider.m.slot_logits(*[tensors[key] for key in
                        ("input_ids", "attention_mask", "slot_idx", "slot_batch", "nopts")]).detach().float().cpu()
                    nopts = int(tensors["nopts"][0])
                    if not torch.isfinite(logits[0, :nopts]).all().item():
                        raise RuntimeError("eval logits contain nonfinite option values")
                    rows.append({"row_id": row["id"], "gold_index": gold_index,
                                 "gold_logit": float(logits[0, gold_index]),
                                 "argmax": int(logits[0, :nopts].argmax()),
                                 "logits": logits[0, :nopts].tolist()})
            return rows

        training_wrapper.eval()
        initial_rows = all_row_logits()
        initial_losses = {row["row_id"]: float(torch.nn.functional.cross_entropy(
            torch.tensor([row["logits"]], dtype=torch.float32),
            torch.tensor([row["gold_index"]])).item()) for row in initial_rows}
        training_wrapper.train()
        start_step = 0
        requires_mps_rng = str(decider.dev).startswith("mps")
        checkpoint_token = None
        if resume_checkpoint is not None:
            saved = _read_checkpoint(torch, resume_checkpoint)
            expected_keys = {"schema", "identity", "cursor", "parameters", "initial_params",
                             "initial_rows", "optimizer", "rng", "telemetry"}
            if (not isinstance(saved, dict) or set(saved) != expected_keys
                    or saved.get("schema") != "local-classifier-fit-checkpoint-v1"):
                raise ValueError("unsupported or incomplete fit checkpoint")
            if saved.get("identity") != checkpoint_identity:
                raise ValueError("checkpoint DATA/source/base/parameter/order identity mismatch")
            start_step = saved.get("cursor")
            if type(start_step) is not int or not 0 < start_step <= len(order):
                raise ValueError("checkpoint cursor is outside resumable training range")
            if len(saved.get("parameters", [])) != len(parameters):
                raise ValueError("checkpoint trainable parameter shape is incomplete")
            if len(saved.get("initial_params", [])) != len(parameters):
                raise ValueError("checkpoint initial parameter baseline is incomplete")
            if not isinstance(saved.get("initial_rows"), list) or len(saved["initial_rows"]) != len(plans):
                raise ValueError("checkpoint initial TRAIN rows are incomplete")
            initial_params = saved["initial_params"]
            for parameter, value in zip(parameters, initial_params):
                if (not torch.is_tensor(value) or value.dtype != torch.float32
                        or value.shape != parameter.shape or not torch.isfinite(value).all().item()):
                    raise ValueError("checkpoint initial parameter tensor is malformed")
            initial_rows = saved["initial_rows"]
            initial_losses = {row["row_id"]: row["mean_cross_entropy"] for row in initial_rows}
            for expected, row in zip(plans, initial_rows):
                if (not isinstance(row, dict) or row.get("row_id") != expected[0]["id"]
                        or row.get("gold_index") != expected[2]
                        or not math.isfinite(row.get("mean_cross_entropy", math.nan))
                        or not isinstance(row.get("logits"), list)
                        or not 2 <= len(row["logits"]) <= 10 or expected[2] >= len(row["logits"])
                        or any(not isinstance(x, (int, float)) or not math.isfinite(x) for x in row["logits"])):
                    raise ValueError("checkpoint initial row baseline is malformed")
            if not all(isinstance(value, torch.Tensor) for value in saved["parameters"]):
                raise ValueError("checkpoint trainable state contains a non-tensor value")
            with torch.no_grad():
                for parameter, value in zip(parameters, saved["parameters"]):
                    if not torch.is_tensor(value) or value.shape != parameter.shape or value.dtype != torch.float32:
                        raise ValueError("checkpoint trainable tensor shape/dtype mismatch")
                    if not torch.isfinite(value).all().item():
                        raise ValueError("checkpoint trainable tensor is nonfinite")
                    parameter.copy_(value.to(parameter.device))
            opt_state = saved.get("optimizer")
            if not isinstance(opt_state, dict) or set(opt_state) != {"state", "param_groups"}:
                raise ValueError("checkpoint optimizer state is incomplete")
            if (not isinstance(opt_state["param_groups"], list) or len(opt_state["param_groups"]) != 1
                    or not isinstance(opt_state["state"], dict)):
                raise ValueError("checkpoint optimizer group/state shape is invalid")
            param_ids = opt_state["param_groups"][0].get("params")
            if (not isinstance(param_ids, list) or len(param_ids) != len(parameters)
                    or len(set(param_ids)) != len(param_ids) or set(opt_state["state"]) != set(param_ids)):
                raise ValueError("checkpoint optimizer parameter order is incomplete")
            group = opt_state["param_groups"][0]
            for name in ("lr", "weight_decay", "betas", "eps", "amsgrad", "maximize"):
                if name not in group:
                    raise ValueError("checkpoint optimizer hyperparameters are incomplete")
            if (group["lr"] != data["optimizer"]["learning_rate"]
                    or group["weight_decay"] != data["optimizer"]["weight_decay"]
                    or tuple(group["betas"]) != (0.9, 0.999) or group["eps"] != 1e-8
                    or group["amsgrad"] or group["maximize"]):
                raise ValueError("checkpoint optimizer hyperparameters mismatch DATA")
            for param, pid in zip(parameters, param_ids):
                state = opt_state["state"].get(pid)
                step_value = state.get("step") if isinstance(state, dict) else None
                if torch.is_tensor(step_value):
                    step_value = float(step_value.detach().cpu()) if step_value.numel() == 1 else math.nan
                if (not isinstance(state, dict) or set(state) != {"step", "exp_avg", "exp_avg_sq"}
                        or not torch.is_tensor(state["exp_avg"]) or not torch.is_tensor(state["exp_avg_sq"])
                        or state["exp_avg"].shape != param.shape or state["exp_avg_sq"].shape != param.shape
                        or not torch.isfinite(state["exp_avg"]).all().item()
                        or not torch.isfinite(state["exp_avg_sq"]).all().item()
                        or state["exp_avg"].dtype != torch.float32 or state["exp_avg_sq"].dtype != torch.float32
                        or not isinstance(step_value, (int, float)) or step_value != start_step):
                    raise ValueError("checkpoint AdamW tensor state is malformed")
            optimizer.load_state_dict(opt_state)
            telemetry = saved.get("telemetry")
            if not isinstance(telemetry, list) or len(telemetry) != start_step:
                raise ValueError("checkpoint telemetry does not match cursor")
            option_counts = {row["row_id"]: len(row["logits"]) for row in initial_rows}
            for index, event in enumerate(telemetry):
                expected_epoch, expected_position, expected_row_index = order[index]
                if (not isinstance(event, dict) or event.get("step") != index + 1
                        or event.get("epoch") != expected_epoch or event.get("epoch_position") != expected_position
                        or event.get("row_index") != expected_row_index
                        or event.get("row_id") != plans[expected_row_index][0]["id"]
                        or type(event.get("argmax_before_step")) is not int
                        or not 0 <= event["argmax_before_step"] < option_counts.get(event.get("row_id"), 0)
                        or any(not math.isfinite(event.get(key, math.nan)) for key in
                               ("cross_entropy", "gold_logit_before_step", "pre_clip_gradient_norm", "post_clip_gradient_norm"))):
                    raise ValueError("checkpoint telemetry does not match exact ordered cursor")
                append_jsonl(trace_fd, event)
            rng = saved.get("rng")
            if not isinstance(rng, dict) or "cpu" not in rng:
                raise ValueError("checkpoint lacks CPU RNG state")
            torch.set_rng_state(rng["cpu"])
            if "mps" in rng and hasattr(torch, "mps") and hasattr(torch.mps, "set_rng_state"):
                torch.mps.set_rng_state(rng["mps"])
            elif requires_mps_rng:
                raise ValueError("MPS checkpoint lacks a restorable MPS RNG state")
        for step in range(start_step, len(order)):
            epoch, epoch_position, row_index = order[step]
            row, item, gold_index = plans[row_index]
            batch = collate([item], decider.m.tok.pad_token_id)
            tensors = {key: value.to(decider.dev) if hasattr(value, "to") else value for key, value in batch.items()}
            logits = decider.m.slot_logits(*[tensors[key] for key in
                ("input_ids", "attention_mask", "slot_idx", "slot_batch", "nopts")])
            if logits.ndim != 2 or logits.shape[0] != 1 or gold_index >= logits.shape[1]:
                raise RuntimeError("slot-logit shape does not match one TRAIN question/gold index")
            if not torch.isfinite(logits[0, :int(tensors["nopts"][0])]).all().item():
                raise RuntimeError("TRAIN slot logits contain nonfinite values")
            loss = torch.nn.functional.cross_entropy(logits, torch.tensor([gold_index], device=decider.dev))
            if not torch.isfinite(loss).item():
                raise RuntimeError("TRAIN cross-entropy is nonfinite")
            gold_logit = float(logits[0, gold_index].detach().float().cpu())
            argmax = int(logits[0, :int(tensors["nopts"][0])].argmax().detach().cpu())
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            pre_clip = finite_gradient_norm(parameters, torch)
            torch.nn.utils.clip_grad_norm_(parameters, data["optimizer"]["gradient_clip_norm"])
            post_clip = finite_gradient_norm(parameters, torch)
            if post_clip > data["optimizer"]["gradient_clip_norm"] * (1 + 1e-5):
                raise RuntimeError("gradient norm remains above configured clipping bound")
            optimizer.step()
            event = {"step": step + 1, "epoch": epoch, "epoch_position": epoch_position,
                     "row_index": row_index, "row_id": row["id"], "cross_entropy": float(loss.detach().cpu()),
                     "gold_logit_before_step": gold_logit, "argmax_before_step": argmax,
                     "pre_clip_gradient_norm": pre_clip, "post_clip_gradient_norm": post_clip}
            telemetry.append(event)
            append_jsonl(trace_fd, event)
            if checkpoint_path is not None and (
                    step + 1 == len(order) or (step + 1) % checkpoint_interval == 0
                    or (step + 1 < len(order) and order[step + 1][0] != epoch)):
                checkpoint_token = _atomic_checkpoint(torch, checkpoint_path, {"schema": "local-classifier-fit-checkpoint-v1",
                    "identity": checkpoint_identity, "cursor": step + 1,
                    "parameters": [p.detach().cpu().float().clone() for p in parameters],
                    "initial_params": initial_params,
                    "initial_rows": [{**row, "mean_cross_entropy": initial_losses[row["row_id"]]}
                                     for row in initial_rows],
                    "optimizer": optimizer.state_dict(), "rng": _checkpoint_rng(torch, requires_mps_rng),
                    "telemetry": telemetry}, expected_previous=checkpoint_token)

        for parameter in parameters:
            parameter.grad = None
        training_wrapper.eval()
        changed = sum(not torch.equal(before, after.detach().cpu())
                      for before, after in zip(initial_params, parameters))
        if changed == 0:
            raise RuntimeError("TRAIN fit completed without changing any trainable tensor")
        final_rows = all_row_logits()
        final_losses = {row["row_id"]: float(torch.nn.functional.cross_entropy(
            torch.tensor([row["logits"]], dtype=torch.float32),
            torch.tensor([row["gold_index"]])).item()) for row in final_rows}
        adapter_dir = output_dir / "adapter"
        training_wrapper.save_pretrained(str(adapter_dir))
        secure_output_tree(output_dir)
        saved_rows = all_row_logits()
        _loaded_wrapper = load_saved_peft_preserving_interface(
            decider, training_wrapper, adapter_dir, peft_model_type)
        reloaded_rows = all_row_logits()
        for expected, actual in zip(saved_rows, reloaded_rows):
            if (expected["row_id"] != actual["row_id"] or len(expected["logits"]) != len(actual["logits"])
                    or any(not math.isclose(left, right, rel_tol=1e-4, abs_tol=1e-5)
                           for left, right in zip(expected["logits"], actual["logits"]))):
                raise RuntimeError("saved/reloaded adapter logits differ on a TRAIN row")
        summary = {"state": "complete", "run_kind": run_kind, "scope": scope,
                   "dataset_role": data.get("dataset_role", "train-only"),
                   "training_core_identity": {"path": str(Path(__file__).resolve()),
                                               "identity": blake3_bytes(Path(__file__).read_bytes())},
                   "base_revision": data["base_revision"], "input_identity": input_identity,
                   "runtime_source_identities": runtime_sources,
                   "training_runtime": training_runtime,
                   "row_count": len(plans), "steps": data["optimizer"]["max_steps"],
                   "resumed_from_step": start_step if resume_checkpoint is not None else 0,
                   "checkpoint_schema": "local-classifier-fit-checkpoint-v1" if checkpoint_path else None,
                   "seed": seed, "row_order": row_order, "optimizer": data["optimizer"], "lora": data["lora"],
                   "trainable_tensor_count": len(parameters), "changed_trainable_tensor_count": changed,
                   "train_only": True, "shared_service_used": False,
                   "input_token_id_identities": {row["id"]: token_ids_identity(item["ids"])
                                                  for row, item, _ in plans},
                   "initial_train_rows": [{**row, "mean_cross_entropy": initial_losses[row["row_id"]]}
                                          for row in initial_rows],
                   "final_train_rows": [{**row, "mean_cross_entropy": final_losses[row["row_id"]]}
                                        for row in final_rows],
                   "steps_telemetry": telemetry, "saved_pre_reload_rows": saved_rows,
                   "reloaded_rows": reloaded_rows,
                   "reload_tolerance": {"relative": 1e-4, "absolute": 1e-5}}
        write_json_exclusive(report_path, summary)
        secure_output_tree(output_dir)
        return summary
    except Exception as error:
        failed = {"state": "failed", "run_kind": run_kind, "scope": scope,
                  "error_type": type(error).__name__, "error": str(error), "input_identity": input_identity,
                  "training_runtime": training_runtime,
                  "train_only": True, "shared_service_used": False, "completed_steps": telemetry,
                  "initial_train_rows": initial_rows, "final_train_rows": final_rows,
                  "saved_pre_reload_rows": saved_rows, "reloaded_rows": reloaded_rows}
        write_json_exclusive(report_path, failed)
        secure_output_tree(output_dir)
        raise
    finally:
        if trace_fd is not None:
            os.close(trace_fd)
