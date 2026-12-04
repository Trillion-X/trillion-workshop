"""Identify the loaded local server contract and named model without exposing source bytes."""
import json
from pathlib import Path
import re
import subprocess
import secrets

PROCESS_GENERATION = secrets.token_hex(16)
SOURCE_ROOT = Path(__file__).resolve().parent
INITIAL_SOURCES = [[path.name, path.read_text()] for path in sorted(SOURCE_ROOT.glob("*.py"))]


def served_artifact_digests(artifact_paths):
    """Return stable BLAKE3 content digests for required local identity files."""
    artifacts = []
    for raw_path in artifact_paths:
        path = Path(raw_path)
        if not path.is_file() or not path.stat().st_size:
            raise RuntimeError(f"identity artifact is missing or empty: {path}")
        result = subprocess.run(["b3sum", "--no-names", str(path)], capture_output=True,
                                check=True, timeout=30)
        digest = result.stdout.decode().strip()
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise RuntimeError("the BLAKE3 owner returned no usable artifact identity")
        artifacts.append([str(path.resolve()), digest])
    return artifacts


def served_model_identity(model_path, model_name, source_root=None, artifact_paths=()):
    # Capture source at process initialization, not from a later health request.
    # Snapshot path/name identify the downloaded model; this does not hash all
    # weight bytes or attest to third-party runtime libraries.
    sources = INITIAL_SOURCES if source_root is None else [
        [path.name, path.read_text()] for path in sorted(Path(source_root).glob("*.py"))]
    if not sources or not str(model_path) or not str(model_name):
        raise RuntimeError("source and model references are required for a served model identity")
    # Optional local artifacts (for example a PEFT adapter) are content-bound,
    # so replacing their config or weights changes the identity even when the
    # base model path stays the same. Hash bytes with the declared BLAKE3 owner.
    artifacts = served_artifact_digests(artifact_paths)
    material = json.dumps([PROCESS_GENERATION, str(model_path), str(model_name), sources, artifacts], ensure_ascii=False).encode()
    result = subprocess.run(["b3sum", "--no-names"], input=material, capture_output=True, check=True, timeout=3)
    digest = result.stdout.decode().strip()
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise RuntimeError("the BLAKE3 owner returned no usable served model identity")
    return "blake3:" + digest
