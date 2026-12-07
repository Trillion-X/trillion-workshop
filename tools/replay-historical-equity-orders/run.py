"""Run the offline replay from the exact verified vendored upstream source.
No network, package installation, credential use, or broker API calls.
"""
import hashlib
import importlib.metadata
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENDOR = ROOT / "upstream"
def checked_source():
    manifest_path = ROOT / "source-manifest.json"
    manifest_bytes = manifest_path.read_bytes()
    if hashlib.sha256(manifest_bytes).hexdigest() != "5cb5b56278e0c7f1b3bfffb5bd8a68c3af60ea5e096b248651a8f8595838b670":
        raise ValueError("Upstream manifest identity mismatch")
    manifest = json.loads(manifest_bytes)
    expected = set()
    for row in manifest:
        relative = row["path"]
        path = VENDOR / relative
        if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(VENDOR.resolve()):
            raise ValueError("Missing or invalid pinned upstream file: " + relative)
        data = path.read_bytes()
        git_blob = hashlib.sha1(("blob " + str(len(data)) + chr(0)).encode("ascii") + data).hexdigest()
        if git_blob != row["sha"] or len(data) != row["size"]:
            raise ValueError("Pinned upstream file identity mismatch: " + relative)
        expected.add(relative)
    if len(expected) != 84:
        raise ValueError("Unexpected upstream manifest coverage")
    actual = {p.relative_to(VENDOR).as_posix() for p in VENDOR.rglob("*") if p.is_file()}
    if actual != expected:
        raise ValueError("Unexpected files in the vendored source")
    return len(expected)

def checked_environment():
    if sys.version_info[:2] != (3, 13):
        raise ValueError("The replay requires the declared CPython 3.13 dependency environment")
    profile = json.loads((ROOT / "python-environment.json").read_text(encoding="utf8"))
    for row in profile["packages"]:
        try:
            actual = importlib.metadata.version(row["name"])
        except importlib.metadata.PackageNotFoundError:
            raise ValueError("Missing pinned Python dependency: " + row["name"]) from None
        if actual != row["version"]:
            raise ValueError("Wrong Python dependency version: " + row["name"])
    return {r["name"]: r["version"] for r in profile["packages"]}

def main():
    try:
        checked_source()
        checked_environment()
        sys.dont_write_bytecode = True
        if "qstrader" in sys.modules:
            raise ValueError("QSTrader already imported from an unchecked source")
        sys.path[:0] = [str(VENDOR), str(ROOT)]
        from guarded_backtest import main as replay
        return replay()
    except (OSError, ValueError, ImportError, KeyError) as error:
        print(json.dumps({"ok": False, "error": str(error)}))
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
