"""Check the declared motion runtime and its one existing SAM2 cache. Never load a model.

The shared-cache layout is owned by huggingface_hub 2.4.0 utils/_shared_blobs.py.
Use its read-only functions; do not adopt arbitrary symlink targets or mutate the cache.
Official checkpoint metadata: facebook/sam2.1-hiera-tiny at de431c4043854a71d8101e17995dfe596bf101a5.
"""
import hashlib
import importlib.metadata
import inspect
import json
import os
from pathlib import Path
import resource
import stat
import sys


EXPECTED = {
    "repo_id": "facebook/sam2.1-hiera-tiny",
    "revision": "de431c4043854a71d8101e17995dfe596bf101a5",
    "sha256": "48c14467e5cf9e51870511feb72c89688e82dd74523142c0538b663e193ac2a7",
    "xet_hash": "232fd988e4deafeb039cf6aa245c8fa361fb8d19c131a5e575f092601fe8f343",
    "bytes": 155908064,
    "configs": {
        "config.json": "860aff9751b139d83a4ad7df1e5535416fded533e0ead02625edbefcb9953cce",
        "processor_config.json": "f8a68e865cfad115c1c2763f3d93eca7b1c622da06da2a9273eb437fb2389b6d",
        "preprocessor_config.json": "6ebf229ee259368ce4a8d4f2fe893a72b053023710853e257253939e601f583d",
        "video_preprocessor_config.json": "9fccfe5f464ec38c2f236d0e6a68e95511c80c22132fc2fa4b9f7b65f24fad95",
    },
}


def require_directory(path):
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError(f"Expected an ordinary directory, not a symlink: {path}")


def regular_bytes(path, maximum):
    before = path.lstat()
    if not stat.S_ISREG(before.st_mode) or before.st_size > maximum:
        raise ValueError(f"Expected a bounded regular file: {path}")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino, opened.st_size) != (before.st_dev, before.st_ino, before.st_size):
            raise ValueError("File changed before bounded read")
        data = os.read(fd, maximum + 1)
        after = os.fstat(fd)
    finally:
        os.close(fd)
    if len(data) != before.st_size or len(data) > maximum or after.st_mtime_ns != before.st_mtime_ns:
        raise ValueError("File changed during bounded read")
    return data


def repo_blob_for(snapshot_entry, repo):
    if not stat.S_ISLNK(snapshot_entry.lstat().st_mode):
        raise ValueError(f"Expected the existing snapshot symlink: {snapshot_entry.name}")
    target = os.readlink(snapshot_entry)
    if len(target) > 4096:
        raise ValueError("Snapshot link is too long")
    blob = Path(os.path.abspath(snapshot_entry.parent / target))
    if blob.parent != repo / "blobs" or len(blob.name) not in (40, 64) or any(c not in "0123456789abcdef" for c in blob.name):
        raise ValueError("Snapshot link is not an exact repository blob")
    return blob


def check_cache(owner, cache_root, expected=EXPECTED):
    """Read only the fixed model entries and the shared target validated by its owner."""
    cache_root = Path(cache_root)
    require_directory(cache_root)
    if cache_root.resolve() != cache_root.absolute():
        raise ValueError("The canonical cache root unexpectedly resolves elsewhere")
    repo = cache_root / ("models--" + expected["repo_id"].replace("/", "--"))
    for path in [repo, repo / "refs", repo / "snapshots", repo / "blobs"]:
        require_directory(path)
    revision = regular_bytes(repo / "refs" / "main", 128).decode().strip()
    if revision != expected["revision"]:
        raise ValueError("Cached model revision changed; inspect the new canonical state before use")
    snapshot = repo / "snapshots" / revision
    require_directory(snapshot)
    configs = []
    for name, digest in expected["configs"].items():
        blob = repo_blob_for(snapshot / name, repo)
        data = regular_bytes(blob, 1024 * 1024)
        actual = hashlib.sha256(data).hexdigest()
        if actual != digest:
            raise ValueError(f"Previously inspected model configuration changed: {name}")
        json.loads(data)
        configs.append({"name": name, "bytes": len(data), "sha256": actual})
    model_link = snapshot / "model.safetensors"
    blob = repo_blob_for(model_link, repo)
    if blob.name != expected["sha256"]:
        raise ValueError("The repository model blob does not match official checkpoint SHA256")
    first_link = os.readlink(model_link)
    target = blob
    shared = stat.S_ISLNK(blob.lstat().st_mode)
    second_link = os.readlink(blob) if shared else None
    if shared:
        store = owner.shared_blobs_dir(cache_root)
        require_directory(store)
        if regular_bytes(store / owner.SHARED_BLOBS_MARKER_NAME, 2) != b"1\n" or not owner.is_shared_blobs_dir(store):
            raise ValueError("The existing Hugging Face shared store has no supported ownership marker")
        prefix = store / expected["xet_hash"][:2]
        require_directory(prefix)
        target = owner.shared_blob_target(blob, cache_root)
        wanted = owner.shared_blob_path(cache_root, expected["xet_hash"])
        if target != wanted or target.resolve() != wanted.absolute():
            raise ValueError("The model link is not the exact official Xet target in the owned shared store")
        if not owner.has_shared_blob(xet_hash=expected["xet_hash"], cache_dir=cache_root, expected_size=expected["bytes"]):
            raise ValueError("The shared-cache owner did not validate the exact model payload and size")
    before = target.lstat()
    if not stat.S_ISREG(before.st_mode) or before.st_size != expected["bytes"] or before.st_size > 256 * 1024 * 1024:
        raise ValueError("The model payload is not a regular file of the exact official bounded size")
    digest = hashlib.sha256()
    total = 0
    fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino, opened.st_size) != (before.st_dev, before.st_ino, before.st_size):
            raise ValueError("Model payload changed before hashing")
        while True:
            chunk = os.read(fd, 64 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > expected["bytes"]:
                raise ValueError("Model payload grew during hashing")
            digest.update(chunk)
        after = os.fstat(fd)
    finally:
        os.close(fd)
    if total != expected["bytes"] or (after.st_size, after.st_mtime_ns) != (before.st_size, before.st_mtime_ns):
        raise ValueError("Model payload changed during hashing")
    if digest.hexdigest() != expected["sha256"]:
        raise ValueError("Cached model bytes do not match the official checkpoint SHA256")
    if os.readlink(model_link) != first_link or (shared and os.readlink(blob) != second_link):
        raise ValueError("Model cache links changed during inspection")
    if regular_bytes(repo / "refs" / "main", 128).decode().strip() != revision:
        raise ValueError("The model ref changed during inspection")
    return {"repo_id": expected["repo_id"], "revision": revision, "snapshot": str(snapshot),
            "configs": configs, "repository_blob": str(blob), "shared": shared, "physical_path": str(target),
            "bytes": total, "sha256": digest.hexdigest(), "official_checkpoint_matches": True,
            "model_loaded": False, "inference_run": False}


def inspect_runtime():
    import torch
    import torchvision
    from torchvision.ops import batched_nms
    from transformers import Sam2VideoModel, Sam2VideoProcessor
    from huggingface_hub.utils import _shared_blobs

    torch.set_num_threads(1)
    required = {"Sam2VideoModel": ["propagate_in_video_iterator"],
                "Sam2VideoProcessor": ["init_video_session", "add_inputs_to_inference_session", "post_process_masks"]}
    for name, methods in required.items():
        cls = {"Sam2VideoModel": Sam2VideoModel, "Sam2VideoProcessor": Sam2VideoProcessor}[name]
        if any(not callable(getattr(cls, method, None)) for method in methods):
            raise ValueError(f"The installed SAM2 API lacks a method used by the existing tracker: {name}")
    boxes = torch.tensor([[0., 0., 10., 10.], [1., 1., 9., 9.], [20., 20., 30., 30.]])
    kept = batched_nms(boxes, torch.tensor([0.9, 0.8, 0.7]), torch.tensor([0, 0, 0]), 0.5).tolist()
    if kept != [0, 2]:
        raise ValueError("The three-box CPU torchvision operator check failed")
    owner_path = Path(inspect.getfile(_shared_blobs))
    answer = {"python": sys.version.split()[0], "executable": sys.executable,
              "packages": {name: importlib.metadata.version(name) for name in
                           ["torch", "torchvision", "transformers", "huggingface-hub", "pillow", "numpy", "safetensors", "blake3"]},
              "sam2_symbols_importable": True, "synthetic_cpu_nms_kept": kept,
              "shared_cache_owner": {"module": str(owner_path), "sha256": hashlib.sha256(owner_path.read_bytes()).hexdigest()},
              "model_loaded": False, "inference_run": False}
    return answer, _shared_blobs


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Pass the check receipt path in the checker's new output directory")
    output = Path(sys.argv[1])
    if output.exists():
        raise SystemExit("The check receipt already exists; preserve it")
    result = {"ok": False, "model_loaded": False, "inference_run": False}
    try:
        runtime, owner = inspect_runtime()
        result.update(runtime)
        result["cache"] = check_cache(owner, Path.home() / ".cache" / "huggingface" / "hub")
        result["ok"] = True
    except Exception as error:
        result["error"] = f"{type(error).__name__}: {error}"
    maximum_rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    result["resource_usage"] = {"api": "resource.getrusage(resource.RUSAGE_SELF).ru_maxrss",
                                "scope": "inspection Python child process",
                                "raw_ru_maxrss": maximum_rss,
                                "raw_unit": "bytes" if sys.platform == "darwin" else "KiB",
                                "peak_rss_bytes": maximum_rss if sys.platform == "darwin" else maximum_rss * 1024,
                                "platform": sys.platform}
    with output.open("x", encoding="utf8") as stream:
        json.dump(result, stream, indent=2)
        stream.write("\n")
    print(json.dumps(result))
    raise SystemExit(0 if result["ok"] else 1)
