"""Shared local Decider/PEFT loading primitives for the server and diagnostics."""
import json
import importlib
from importlib import metadata
import os
from pathlib import Path


PEFT_REQUIREMENT = "peft==0.21.2"


def load_peft_dependency():
    """Load the declared optional PEFT runtime before admitting a model."""
    try:
        distribution = metadata.distribution("peft")
        package = importlib.import_module("peft")
        peft_config_type = package.PeftConfig
        peft_model_type = package.PeftModel
    except (ImportError, metadata.PackageNotFoundError, AttributeError) as error:
        raise RuntimeError(
            f"selected local adapter requires {PEFT_REQUIREMENT} in the classifier Python runtime; "
            "install the declared do-work/requirements-local-classifier-adapter.txt dependency"
        ) from error

    if distribution.version != "0.21.2":
        raise RuntimeError(
            f"selected local adapter requires {PEFT_REQUIREMENT}; "
            f"classifier runtime has peft=={distribution.version}"
        )

    distribution_root = Path(distribution.locate_file("")).resolve()
    module_path = Path(package.__file__).resolve()
    try:
        module_path.relative_to(distribution_root)
    except ValueError as error:
        raise RuntimeError(
            "imported PEFT module is outside the installed peft distribution; refusing adapter loading"
        ) from error
    return peft_config_type, peft_model_type, {
        "distribution": "peft",
        "version": distribution.version,
        "module_path": str(module_path),
        "distribution_root": str(distribution_root),
    }


def adapter_artifacts(adapter_path):
    """Validate a local PEFT adapter before model loading; return identity files."""
    root = Path(adapter_path).expanduser()
    config = root / "adapter_config.json"
    if not root.is_dir() or not config.is_file() or not os.access(config, os.R_OK):
        raise SystemExit("adapter path must contain a readable adapter_config.json")
    try:
        parsed = json.loads(config.read_text())
    except (OSError, ValueError) as error:
        raise SystemExit(f"adapter config is unreadable or invalid: {error}") from error
    if not isinstance(parsed, dict) or not parsed:
        raise SystemExit("adapter_config.json must contain a non-empty JSON object")
    weights = [root / name for name in ("adapter_model.safetensors", "adapter_model.bin")
               if (root / name).is_file()]
    if not weights or not any(os.access(path, os.R_OK) and path.stat().st_size for path in weights):
        raise SystemExit("adapter must contain readable, non-empty adapter_model.safetensors or adapter_model.bin")
    return [config, *[path for path in weights if os.access(path, os.R_OK) and path.stat().st_size]]


def inject_adapter(decider, adapter_path, peft_config_type, peft_model_type, model_name_override=""):
    """Attach PEFT to the backbone, preserving the causal-LM output head and API."""
    config = peft_config_type.from_pretrained(adapter_path, local_files_only=True)
    original_lm = decider.m.lm
    peft_model_type.from_pretrained(
        original_lm, adapter_path, config=config, is_trainable=False, local_files_only=True)
    original_lm.eval()
    decider.name = model_name_override or f"{decider.name}+peft-adapter"
    return decider


def pick_device(asked, torch_module):
    """The device the caller asked for, or the best one this machine has."""
    if asked:
        return asked
    if torch_module.cuda.is_available():
        return "cuda"
    if getattr(torch_module.backends, "mps", None) and torch_module.backends.mps.is_available():
        return "mps"
    return "cpu"


def load_local_classifier(model_path, adapter_path="", model_name="", device="", torch_module=None,
                          decider_type=None, peft_config_type=None, peft_model_type=None):
    """Load one eval-mode base plus optional local adapter using server semantics."""
    validated_artifacts = adapter_artifacts(adapter_path) if adapter_path else []
    if adapter_path and (peft_config_type is None or peft_model_type is None):
        peft_config_type, peft_model_type, _ = load_peft_dependency()
    if torch_module is None:
        import torch as torch_module
    if model_path and model_path not in __import__("sys").path:
        __import__("sys").path.insert(0, model_path)
    if decider_type is None:
        from decider.infer import Decider as decider_type
    selected_device = pick_device(device, torch_module)
    from served_model_identity import served_artifact_digests
    before = served_artifact_digests(validated_artifacts) if validated_artifacts else []
    last_error = None
    for dtype in (torch_module.bfloat16, torch_module.float32):
        try:
            decider = decider_type(model_path, device=selected_device, dtype=dtype)
            if adapter_path:
                inject_adapter(decider, adapter_path, peft_config_type, peft_model_type, model_name)
                if served_artifact_digests(validated_artifacts) != before:
                    raise RuntimeError("adapter files changed while the model was loading; refusing identity")
            elif model_name:
                decider.name = model_name
            # The serving and diagnostic paths must see one deterministic eval-mode instance.
            decider.m.lm.eval()
            decider._serving_artifacts = validated_artifacts
            return decider, selected_device, dtype
        except Exception as error:  # noqa: BLE001
            last_error = error
    raise RuntimeError(f"the classifier could not be loaded on {selected_device}: {last_error}") from last_error
