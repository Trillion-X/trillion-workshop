#!/usr/bin/env python3
"""Check one hash-pinned private fixture in a registered, isolated local clone.

The committed manifest pins the fixture and source. A separate authenticated
file owner stages the fixture after ready.json appears. This program has no
Files client, credential reader, URL input, production writer or commit path.
"""
from __future__ import annotations

import argparse
import ast
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import signal
import stat
import subprocess
import sys
import time


class Refused(RuntimeError):
    def __init__(self, reason, details=None):
        super().__init__(reason)
        self.details = details


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def blob(data):
    return hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()


def regular_bytes(path, limit=2_000_000):
    """Never follow a staged-file symlink or read an unbounded fixture."""
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= limit,
                "an expected bounded regular file is missing")
        data = stream.read(limit + 1)
        require(len(data) <= limit, "a file grew beyond its declared limit")
        return data


def inside(root, relative):
    parts = PurePosixPath(relative).parts
    require(parts and not PurePosixPath(relative).is_absolute()
            and all(part not in (".", "..") for part in parts), "unsafe fixture path")
    result = root.joinpath(*parts)
    for path in [result, *result.parents]:
        if path == root:
            break
        require(not path.is_symlink(), "a selected path is a symlink")
    require(result.resolve().is_relative_to(root.resolve()), "a selected path escaped its root")
    return result


def run(argv, cwd, seconds=90, stdin=None):
    try:
        done = subprocess.run(argv, cwd=cwd, input=stdin, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=seconds, check=False)
    except subprocess.TimeoutExpired as error:
        raise Refused("a bounded native command timed out") from error
    return done


def git(root, *args, seconds=90, stdin=None):
    done = run(["git", "--no-optional-locks", "-C", str(root), *args], root,
               seconds=seconds, stdin=stdin)
    if done.returncode != 0:
        raise Refused("the selected Git operation refused", {
            "operation": args[0], "exit": done.returncode,
            "stdout_tail": done.stdout[-4000:].decode("utf-8", "replace"),
            "stderr_tail": done.stderr[-4000:].decode("utf-8", "replace")})
    return done.stdout


def write_json(path, value):
    with open(path, "x", encoding="utf-8") as stream:
        os.chmod(path, 0o600)
        json.dump(value, stream, sort_keys=True, indent=2)
        stream.write("\n")


def decode_fixture(envelope_bytes, pin):
    envelope = json.loads(envelope_bytes)
    require(isinstance(envelope, dict) and set(envelope) == {
        "schema", "files_identity", "gzip_bytes", "gzip_sha256", "content_base64"
    }, "unexpected private fixture envelope")
    require(envelope["schema"] == "private-native-fixture/1"
            and envelope["files_identity"] == pin["files_identity"]
            and envelope["gzip_bytes"] == pin["gzip_bytes"]
            and envelope["gzip_sha256"] == pin["gzip_sha256"], "wrong private fixture identity")
    require(isinstance(envelope["content_base64"], str)
            and len(envelope["content_base64"]) == 4 * ((pin["gzip_bytes"] + 2) // 3),
            "wrong private fixture encoded length")
    packed = base64.b64decode(envelope["content_base64"], validate=True)
    require(len(packed) == pin["gzip_bytes"] and sha256(packed) == pin["gzip_sha256"],
            "private fixture bytes do not match the frozen packet")
    with gzip.GzipFile(fileobj=io.BytesIO(packed)) as stream:
        decoded = stream.read(pin["json_bytes"] + 1)
    require(len(decoded) == pin["json_bytes"] and sha256(decoded) == pin["json_sha256"],
            "private fixture expansion does not match the frozen packet")
    return json.loads(decoded)


def validate_bundle(bundle, pin):
    require(bundle.get("schema") == pin["bundle_schema"], "unexpected private bundle schema")
    require(bundle.get("owner", {}).get("observed_head") == pin["base_commit"],
            "the private bundle names another base commit")
    patch = bundle.get("full_delta_from_original", "").encode()
    require(sha256(patch) == pin["patch_sha256"], "the private patch hash changed")
    rows = bundle.get("candidate_files")
    require(isinstance(rows, list) and len(rows) == len(pin["selected"]),
            "the private bundle selected another file population")
    expected = {row["path"]: row for row in pin["selected"]}
    require(len({row.get("path") for row in rows}) == len(rows)
            and {row.get("path") for row in rows} == set(expected),
            "duplicate or unexpected selected files")
    for row in rows:
        wanted = expected[row["path"]]
        data = row.get("content", "").encode()
        require(all(row.get(key) == wanted[key] for key in ("base_blob", "git_blob", "sha256", "bytes"))
                and len(data) == wanted["bytes"] and sha256(data) == wanted["sha256"]
                and blob(data) == wanted["git_blob"], "a selected source hash changed")
    return patch


def selected_tests(bundle, pin):
    """Count the fixed unittest classes without importing or executing them twice."""
    files = {row["path"]: row["content"] for row in bundle["candidate_files"]}
    recorded = {row["path"]: row for row in bundle["manifest"]["tests"]["suites"]}
    answer = []
    for selected in pin["suites"]:
        path, count = selected["path"], selected["cases"]
        tree = ast.parse(files[path], filename=path)
        cases = []
        for cls in tree.body:
            if not isinstance(cls, ast.ClassDef):
                continue
            if not any(isinstance(base, ast.Attribute) and isinstance(base.value, ast.Name)
                       and base.value.id == "unittest" and base.attr == "TestCase" for base in cls.bases):
                continue
            require(not cls.decorator_list, "a selected test class has an unexpected decorator")
            for method in cls.body:
                if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef)) and method.name.startswith("test_"):
                    require(not method.decorator_list, "a selected test has an unexpected decorator")
                    cases.append(cls.name + "." + method.name)
        mains = [node for node in ast.walk(tree) if isinstance(node, ast.Call)
                 and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name)
                 and node.func.value.id == "unittest" and node.func.attr == "main"]
        entry = tree.body[-1]
        ordinary_main = (isinstance(entry, ast.If) and isinstance(entry.test, ast.Compare)
                         and isinstance(entry.test.left, ast.Name) and entry.test.left.id == "__name__"
                         and len(entry.test.ops) == 1 and isinstance(entry.test.ops[0], ast.Eq)
                         and len(entry.test.comparators) == 1
                         and isinstance(entry.test.comparators[0], ast.Constant)
                         and entry.test.comparators[0].value == "__main__" and not entry.orelse
                         and len(entry.body) == 1 and isinstance(entry.body[0], ast.Expr)
                         and len(mains) == 1 and entry.body[0].value is mains[0])
        require(ordinary_main and not mains[0].args and not mains[0].keywords
                and not any(isinstance(node, ast.FunctionDef) and node.name == "load_tests"
                            for node in tree.body), "unexpected unittest selection override")
        require(len(cases) == count and sorted(cases) == sorted(recorded[path]["cases"]),
                "the frozen test population is incomplete")
        answer.append({"path": path, "cases": count, "case_names": sorted(cases)})
    require(sum(row["cases"] for row in answer) == pin["total_cases"], "wrong total selected tests")
    return answer


def owner_passed(done, path):
    lines = done.stdout.decode("utf-8", "replace").splitlines()
    passes = [line.strip() for line in lines if line.strip().startswith("PASS  ")]
    summary = "1 passed, 0 failed, 0 with no declared runner, over 1 test file(s) under .claude/hooks"
    return done.returncode == 0 and passes == ["PASS  " + path] and lines.count(summary) == 1


def registration_matches(value, entry, actor):
    return (isinstance(value, dict) and value.get("path") == str(entry)
            and value.get("owner") == actor
            and isinstance(value.get("registered_at"), (int, float))
            and isinstance(value.get("expires_at"), (int, float))
            and value["expires_at"] > value["registered_at"])


def cleanup_passed(done, work, actor):
    try:
        rows = [json.loads(line) for line in done.stdout.splitlines() if line.strip()]
    except ValueError:
        return False
    return (done.returncode == 0 and not work.exists() and not work.is_symlink()
            and any(row.get("deleted") is True and row.get("owner") == actor
                    and row.get("verdict", {}).get("path") == str(work) for row in rows)
            and not any(row.get("refused") for row in rows))


def export_fingerprint(root):
    """Hash the current export itself; links name targets and are never followed."""
    digest = hashlib.sha256()
    files, byte_count = 0, 0
    for folder, directories, names in os.walk(root, followlinks=False):
        directories.sort()
        names.sort()
        for name in sorted([*directories, *names]):
            path = Path(folder) / name
            info = path.lstat()
            relative = path.relative_to(root).as_posix()
            if path.is_symlink():
                content = os.readlink(path).encode()
                kind = "link"
            elif stat.S_ISDIR(info.st_mode):
                content, kind = b"", "directory"
            else:
                require(stat.S_ISREG(info.st_mode), "the committed export holds an unexpected file kind")
                content, kind = regular_bytes(path, 16_000_000), "file"
            files += 1
            byte_count += len(content)
            require(files <= 20_000 and byte_count <= 128_000_000, "the committed export exceeds the bounded check")
            row = [relative, kind, stat.S_IMODE(info.st_mode), sha256(content)]
            digest.update(json.dumps(row, separators=(",", ":")).encode() + b"\n")
    return {"sha256": digest.hexdigest(), "entries": files, "bytes": byte_count}


def canonical_snapshot(root, pin):
    require(root.is_dir() and not root.is_symlink() and (root / ".git").is_dir()
            and not (root / ".git").is_symlink(), "the canonical checkout is not the observed primary checkout")
    head = git(root, "rev-parse", "HEAD").decode().strip()
    gitdir = Path(git(root, "rev-parse", "--path-format=absolute", "--git-dir").decode().strip())
    require(gitdir == root / ".git", "the canonical Git directory changed")
    current = gitdir / "committed-claude-hooks/current"
    require(current.is_symlink(), "the canonical committed export has no current link")
    export = current.resolve(strict=True)
    require(export == gitdir / "committed-claude-hooks" / pin["hooks_tree"],
            "the canonical export is not the observed hook tree")
    source = {}
    for row in [*pin["selected"], *pin["support"]]:
        path = inside(root, row["path"])
        source[row["path"]] = sha256(regular_bytes(path)) if path.exists() else None
    export_hashes = {}
    for row in pin["export_owners"]:
        export_hashes[row["path"]] = sha256(regular_bytes(inside(export, row["path"])))
    index = Path(git(root, "rev-parse", "--path-format=absolute", "--git-path", "index").decode().strip())
    require(index == gitdir / "index", "the canonical index is not its own index")
    staged = git(root, "diff", "--cached", "--name-only", "-z")
    return {"head": head, "branch": git(root, "symbolic-ref", "--short", "HEAD").decode().strip(),
            "index_sha256": sha256(regular_bytes(index, 64_000_000)),
            "config_sha256": sha256(regular_bytes(gitdir / "config")),
            "origin_present": "origin" in git(root, "remote").decode().splitlines(),
            "staged_paths_sha256": sha256(staged),
            "staged_paths": staged.decode().rstrip("\0").split("\0") if staged else [],
            "source": source, "current_link": os.readlink(current), "export": str(export),
            "export_sources": export_hashes, "current_export_fingerprint": export_fingerprint(export)}


def validate_canonical(root, pin, snapshot):
    require(snapshot["head"] == pin["base_commit"] and snapshot["branch"] == pin["branch"]
            and not snapshot["origin_present"],
            "the canonical source moved; regenerate from fresh records")
    require(git(root, "rev-parse", pin["base_commit"] + ":.claude/hooks").decode().strip()
            == pin["hooks_tree"], "wrong committed hooks tree")
    for row in pin["selected"]:
        path = inside(root, row["path"])
        if row["base_blob"] is None:
            require(not path.exists(), "a proposed new canonical path already exists")
        else:
            require(blob(regular_bytes(path)) == row["base_blob"]
                    and blob(git(root, "show", pin["base_commit"] + ":" + row["path"])) == row["base_blob"],
                    "a selected canonical base file changed")
    for row in pin["support"]:
        require(blob(git(root, "show", pin["base_commit"] + ":" + row["path"])) == row["git_blob"],
                "a committed support dependency changed")
    require(snapshot["source"][pin["loader"]] == pin["loader_sha256"],
            "the canonical loader on disk is not the reviewed loader")
    for row in pin["export_owners"]:
        require(snapshot["export_sources"][row["path"]] == row["sha256"],
                "an existing committed owner changed")


def scratch_owner(root, pin, *args, seconds=90):
    # The existing committed loader selects the owner's committed bytes.
    return run(["python3", "-I", "-B", str(root / pin["loader"]),
                str(root / pin["scratch_owner"]), *args], root, seconds=seconds)


def wait_for_fixture(work, pin, seconds):
    expected_directory = work.stat().st_ino
    target = work / "private-fixture.json"
    deadline = time.monotonic() + seconds
    while not target.exists() and not target.is_symlink():
        require(work.is_dir() and not work.is_symlink() and work.stat().st_ino == expected_directory,
                "the registered fixture directory changed")
        require(time.monotonic() < deadline, "the private fixture was not staged before its deadline")
        time.sleep(1)
    require(work.stat().st_ino == expected_directory, "the registered fixture directory changed")
    return decode_fixture(regular_bytes(target, pin["envelope_limit"]), pin)


def prepare_fixture_execution(clone, owned_work, pin):
    """The original test invokes these pinned fake programs directly.

    Add only owner execution permission in the disposable clone. Inspect every
    committed mode and byte identity first; never edit canonical fixtures or
    change the helper/test content to make a native result pass.
    """
    require(clone.name == "candidate" and clone.parent.resolve() == owned_work.resolve()
            and clone.is_dir() and not clone.is_symlink(), "fixture setup is outside its isolated clone")
    require(pin.get("fixture_execution_setup") == "add-owner-execute-in-isolated-clone",
            "the manifest did not declare this fixture setup")
    support = {row["path"]: row for row in pin["support"]}
    opened, receipt = [], []
    try:
        for relative in pin["executable_fixtures"]:
            require(relative in support, "an executable fixture has no pinned source")
            wanted = support[relative]["git_blob"]
            records = git(clone, "ls-tree", "-z", pin["base_commit"], "--", relative).rstrip(b"\0").split(b"\0")
            require(len(records) == 1 and b"\t" in records[0], "the committed fixture mode is not known")
            header, name = records[0].split(b"\t", 1)
            require(name.decode() == relative and header.split()[1:] == [b"blob", wanted.encode()]
                    and header.split()[0] in (b"100644", b"100755"), "the committed fixture is not its pinned regular source")
            path = inside(clone, relative)
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            opened.append(fd)
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                    and not stat.S_IMODE(info.st_mode) & 0o7000, "the isolated fixture ownership or mode is unexpected")
            data = os.read(fd, 1_000_001)
            require(len(data) <= 1_000_000 and blob(data) == wanted, "an executable fixture's bytes changed")
            receipt.append({"path": relative, "committed_mode": header.split()[0].decode(),
                            "mode_before": oct(stat.S_IMODE(info.st_mode)), "blob_before": wanted,
                            "owner_execute_added": not bool(info.st_mode & stat.S_IXUSR)})
        # All declared bytes/modes have passed before the first permission change.
        for fd, row in zip(opened, receipt):
            mode = stat.S_IMODE(os.fstat(fd).st_mode)
            if not mode & stat.S_IXUSR:
                os.fchmod(fd, mode | stat.S_IXUSR)
            os.lseek(fd, 0, os.SEEK_SET)
            row.update(mode_after=oct(stat.S_IMODE(os.fstat(fd).st_mode)), blob_after=blob(os.read(fd, 1_000_001)))
            require(row["blob_after"] == row["blob_before"]
                    and os.access(inside(clone, row["path"]), os.X_OK), "the isolated fixture is still not executable with unchanged bytes")
        return receipt
    finally:
        for fd in opened:
            os.close(fd)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--checkout", required=True)
    args = parser.parse_args()
    report = {"schema": "private-keeper-native-check/1", "ok": False, "tests_passed": False,
              "canonical_unchanged": False, "cleanup": {"attempted": False},
              "native_actor_review": False, "live_verification": False}
    root = Path(pwd.getpwuid(os.getuid()).pw_dir) / "dev/ai-command-center"
    out, checkout = Path(args.out).resolve(), Path(args.checkout).resolve()
    work, before, pin = None, None, None
    try:
        require(sys.platform == "darwin", "this manifest is for the existing target Mac")
        require(Path.home().resolve() == Path(pwd.getpwuid(os.getuid()).pw_dir).resolve(),
                "the native owner did not receive its real user home")
        require(re.fullmatch(r"[0-9a-f]{40}", args.commit) is not None, "invalid public test commit")
        require(Path(__file__).resolve() == checkout / "tools/workflows/test/run-private-keeper-fixture.py",
                "the preparer is not in the selected public checkout")
        require(git(checkout, "rev-parse", "HEAD").decode().strip() == args.commit,
                "the public check commit changed")
        require(out.is_dir() and not out.is_relative_to(root), "native results must be outside the canonical checkout")
        require(not any(os.environ.get(key) for key in
                        ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "HOOKS_FROM_WORKING_TREE",
                         "CANDIDATE_GIT_CONTEXT", "QUALIFIED_COMMITTED_LIBRARY", "QUALIFIED_COMMITTED_READER_PROBE")),
                "an inherited source or Git override is present")
        manifest = json.loads(regular_bytes(checkout / "tools/workflows/checks/private-keeper-fixture.json"))
        pin = manifest["private_fixture"]
        require(os.environ.get("COMMITTED_GENERATION") in (None, pin["base_commit"]),
                "the inherited committed generation is not the selected source")
        report.update(fixture_identity=pin["files_identity"], fixture_sha256=pin["gzip_sha256"],
                      public_commit=args.commit, registration_owner=pin["actor"])
        before = canonical_snapshot(root, pin)
        validate_canonical(root, pin, before)
        report["before"] = before
        entry = root / ".git/scratch" / ("ws9-private-keeper-" + args.commit[:12])
        require(not entry.exists() and not entry.is_symlink(), "the requested scratch entry already exists")
        report["scratch_entry"] = str(entry)
        registration = scratch_owner(root, pin, "new", entry.name, "--owner", pin["actor"],
                                     "--in", str(root / ".git/scratch"))
        with open(out / "private-keeper-registration.txt", "xb") as stream:
            os.chmod(out / "private-keeper-registration.txt", 0o600)
            stream.write(registration.stdout + b"\n" + registration.stderr)
        require(registration.returncode == 0, "the existing scratch owner refused registration")
        registered = json.loads(registration.stdout)
        require(registration_matches(registered, entry, pin["actor"]), "scratch ownership was not confirmed")
        require(entry.is_dir() and not entry.is_symlink(), "the registered scratch entry is not a directory")
        os.chmod(entry, 0o700)
        work = entry / "check"
        work.mkdir(mode=0o700)
        report["registration"] = registered
        ready = {"schema": "private-keeper-fixture-ready/1", "public_commit": args.commit,
                 "registration": registered, "canonical_before": before,
                 "fixture_path": str(work / "private-fixture.json"), "expected_absent": True,
                 "files_identity": pin["files_identity"], "gzip_sha256": pin["gzip_sha256"],
                 "gzip_bytes": pin["gzip_bytes"], "deadline_unix": time.time() + pin["wait_seconds"]}
        write_json(work / "ready.json", ready)
        print(json.dumps({"ready": str(work / "ready.json"), "fixture": ready["fixture_path"]}), flush=True)
        bundle = wait_for_fixture(work, pin, pin["wait_seconds"])
        patch = validate_bundle(bundle, pin)
        selection = selected_tests(bundle, pin)
        require(canonical_snapshot(root, pin) == before, "canonical state changed while waiting for the fixture")
        clone = work / "candidate"
        git(root, "clone", "--quiet", "--shared", "--no-checkout", "--", str(root), str(clone), seconds=120)
        roots = sorted({"/" + "/".join(PurePosixPath(row["path"]).parts[:2]) + "/"
                        for row in [*pin["selected"], *pin["support"]]})
        git(clone, "sparse-checkout", "set", "--no-cone", "--", *roots)
        git(clone, "checkout", "--quiet", "--detach", pin["base_commit"])
        require(git(clone, "rev-parse", "HEAD").decode().strip() == pin["base_commit"], "wrong local clone base")
        require(Path(git(clone, "rev-parse", "--path-format=absolute", "--git-dir").decode().strip())
                == clone / ".git", "the test clone does not have its own Git directory")
        git(clone, "apply", "--check", "-", stdin=patch)
        git(clone, "apply", "-", stdin=patch)
        for row in pin["selected"]:
            require(blob(regular_bytes(inside(clone, row["path"]))) == row["git_blob"],
                    "the isolated candidate source is not the frozen source")
        changed = set(git(clone, "diff", "--name-only", "-z").decode().strip("\0").split("\0"))
        changed |= set(git(clone, "ls-files", "--others", "--exclude-standard", "-z").decode().strip("\0").split("\0"))
        changed.discard("")
        require(changed == {row["path"] for row in pin["selected"]}, "the private patch changed unexpected files")
        for row in pin["support"]:
            require(blob(regular_bytes(inside(clone, row["path"]))) == row["git_blob"],
                    "the isolated test dependency closure changed")
        report["fixture_execution_setup"] = prepare_fixture_execution(clone, work, pin)
        require(run(["b3sum", "--version"], clone).returncode == 0, "the original suite's b3sum is unavailable")
        report["selection"] = selection
        report["declared_cases"] = sum(row["cases"] for row in selection)
        report["suite_results"] = []
        for number, selected in enumerate(selection):
            done = run(["python3", "-I", "-B", str(clone / pin["test_owner"]),
                        Path(selected["path"]).name], clone, seconds=90)
            log = out / ("private-keeper-suite-" + str(number + 1) + ".txt")
            with open(log, "xb") as stream:
                os.chmod(log, 0o600)
                stream.write(done.stdout + b"\n" + done.stderr)
            passed = owner_passed(done, selected["path"])
            report["suite_results"].append({"path": selected["path"], "declared_cases": selected["cases"],
                                             "exit": done.returncode, "passed": passed, "log": str(log)})
            require(passed, "an existing-owner selected test suite failed or selected the wrong population")
        report["tests_passed"] = len(report["suite_results"]) == len(pin["suites"])
    except (Exception, KeyboardInterrupt) as error:
        # Source/fixture content is never printed in the public check's short status.
        report["error"] = str(error) if isinstance(error, Refused) else type(error).__name__
        if isinstance(error, Refused) and error.details is not None:
            report["command_failure"] = error.details
    finally:
        if work is not None and pin is not None:
            report["cleanup"] = {"attempted": True, "path": str(work), "ok": False,
                                 "empty_registered_entry_retained_until_expiry": str(work.parent)}
            try:
                # Refuse unknown replacement code; never force cleanup or edit a ledger.
                validate_canonical(root, pin, canonical_snapshot(root, pin))
                done = scratch_owner(root, pin, "reclaim", str(work), "--owner", pin["actor"], seconds=330)
                report["cleanup"].update(exit=done.returncode, ok=cleanup_passed(done, work, pin["actor"]))
                with open(out / "private-keeper-cleanup.txt", "xb") as stream:
                    os.chmod(out / "private-keeper-cleanup.txt", 0o600)
                    stream.write(done.stdout + b"\n" + done.stderr)
            except (Exception, KeyboardInterrupt) as error:
                report["cleanup"]["error"] = str(error) if isinstance(error, Refused) else type(error).__name__
        if before is not None and pin is not None:
            try:
                after = canonical_snapshot(root, pin)
                report["after"] = after
                report["canonical_unchanged"] = before == after
            except Exception as error:
                report["canonical_after_error"] = str(error) if isinstance(error, Refused) else type(error).__name__
        report["ok"] = bool(report["tests_passed"] and report["canonical_unchanged"]
                            and report["cleanup"].get("ok"))
        if out.is_dir() and not out.is_relative_to(root):
            write_json(out / "private-keeper-result.json", report)
        print(json.dumps({key: report[key] for key in
                          ("ok", "tests_passed", "canonical_unchanged", "cleanup")}), flush=True)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    def interrupted(_signal, _frame):
        raise Refused("the admitted native check was interrupted")
    signal.signal(signal.SIGTERM, interrupted)
    sys.exit(main())
