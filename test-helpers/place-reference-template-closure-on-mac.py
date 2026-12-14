"""Place one reviewed merged repair through the unchanged normal Mac controller.

The literal target is filled with the reviewed main merge before committing this
diagnostic helper. An already installed target is read back, without another
move. An explicit move uses the normal documented SHA argument and retains all
of the controller's locks, ancestry, marks, process, switch and rollback checks.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys

sys.dont_write_bytecode = True
TARGET = "342e7aa07b24fea87af4127a3bf56e62a5f2e54b"
BEFORE = "77f2cee01914e0ee807f01d8c2e57e3d96289087"
PRIOR_SUCCESS_ROW = 7101
WORKFLOW = "workflow:move-places-after-a-workshop-landing"
PRIOR_RUN = "workflow:move-places-after-a-workshop-landing"
ASKED_BY = "record:calendar-task:reference-template-repair-20261214"
CONTROLLER_SHA256 = "3024e47f9e36b9625415a4164cb939d25658341fa371a17b5bb333364d1147b5"
MOVE_CHECKS = {"place", "keyed tools:list", "Files search", "standing switches"}
LIVE_CHECKS = {"place", "keyed tools:list", "Files search"}

if not re.fullmatch(r"[0-9a-f]{40}", TARGET) or TARGET == BEFORE:
    raise SystemExit("Fill the committed reviewed main merge SHA before running this helper.")
if len(sys.argv) != 2 or not os.path.isabs(sys.argv[1]):
    raise SystemExit("Supply only the native checker's absolute output folder.")
out = Path(sys.argv[1]).resolve(strict=True)
home = Path.home().resolve(strict=True)
allowed_output = home / "dev/reference-template-repair-checks"
if not out.is_dir() or allowed_output not in out.parents:
    raise SystemExit("The output must be this repair's native check output folder.")
controller = home / "dev/ai-command-center/.claude/hooks/lib/move_places_after_a_landing.py"
if controller.is_symlink() or not controller.is_file():
    raise SystemExit("The declared native controller must be a regular source file.")
if hashlib.sha256(controller.read_bytes()).hexdigest() != CONTROLLER_SHA256:
    raise SystemExit("The native controller source changed after its review; inspect it before moving.")

spec = importlib.util.spec_from_file_location("reference_template_normal_placement_owner", controller)
owner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(owner)
computers = [computer for computer in owner.computers_of(WORKFLOW)
             if computer.get("way") == "installed"
             and Path(computer.get("repo", "")).resolve() == home / "dev/trillion-workshop"
             and computer.get("store") == ".trillion/installed/workshop"
             and str(computer.get("kept_entry", "")).startswith(str(home) + os.sep)
             and str(computer.get("kept_entry", "")).endswith("/tool-places/workshop.json")]
if len(computers) != 1:
    raise SystemExit("The current normal workflow must name exactly one local installed Mac place.")
computer = computers[0]


def checks_pass(checks, expected):
    return isinstance(checks, list) and len(checks) == len(expected) \
        and all(isinstance(check, dict) and check.get("ok") is True for check in checks) \
        and {check.get("what") for check in checks} == expected


prior = owner.read("""select id, computer, sha, outcome, dry_run, ended_at, readbacks, run, made_by
    from place_moves where id = $1""", [PRIOR_SUCCESS_ROW])
if len(prior) != 1 or prior[0]["computer"] != computer["name"] \
        or prior[0]["sha"] != BEFORE or prior[0]["outcome"] != "moved" \
        or prior[0]["dry_run"] is not False or prior[0]["ended_at"] is None \
        or prior[0]["run"] != PRIOR_RUN or prior[0]["made_by"] != WORKFLOW \
        or not checks_pass(prior[0]["readbacks"], MOVE_CHECKS):
    raise SystemExit("The exact previous normal placement success and run receipt no longer match.")

current, _ = owner.home_now(computer)
if current not in (BEFORE, TARGET):
    raise SystemExit(f"The local installed source is neither the reviewed prior nor target commit: {current}")
report = {
    "target_commit": TARGET, "expected_prior_commit": BEFORE, "source_commit_before": current,
    "prior_success_row": PRIOR_SUCCESS_ROW, "prior_success_run": PRIOR_RUN, "task_id": ASKED_BY,
    "controller_sha256": CONTROLLER_SHA256, "controller_invoked": False,
}


def read_installed_target():
    before_checks, _ = owner.home_now(computer)
    if before_checks != TARGET:
        raise RuntimeError("The reviewed target is not currently installed.")
    moved = owner.read("""select id, computer, sha, from_sha, outcome, dry_run, started_at, ended_at,
        cause, readbacks, run, made_by from place_moves
        where computer = $1 and sha = $2 and not dry_run and outcome = 'moved'
        order by started_at desc limit 1""", [computer["name"], TARGET])
    if len(moved) != 1 or moved[0]["ended_at"] is None or moved[0]["made_by"] != WORKFLOW \
            or not checks_pass(moved[0]["readbacks"], MOVE_CHECKS):
        raise RuntimeError("No completed normal placement receipt proves all four target readbacks.")
    live_checks = owner.readbacks(computer, TARGET, owner.place_commit_after(computer))
    after_checks, _ = owner.home_now(computer)
    report.update(completed_placement=moved[0], live_readbacks=live_checks,
                  source_commit_after=after_checks)
    if not checks_pass(live_checks, LIVE_CHECKS) or after_checks != TARGET:
        raise RuntimeError("The installed target did not retain all current normal readbacks.")


try:
    if current == TARGET:
        read_installed_target()
        report.update(outcome="already-installed-and-read-back", passed=True)
    else:
        if hashlib.sha256(controller.read_bytes()).hexdigest() != CONTROLLER_SHA256:
            raise RuntimeError("The native controller source changed while preparing its invocation.")
        # Invoke the original CLI unchanged. A concurrent mover is handled by its
        # own existing lock and snapshot guards; no lock or process is changed here.
        report["controller_invoked"] = True
        ran = subprocess.run([
            sys.executable, "-I", str(controller), json.dumps(computer), "false", TARGET, ASKED_BY,
        ], capture_output=True, text=True)
        receipt = None
        try:
            receipt = json.loads(ran.stdout.strip())
        except (TypeError, ValueError):
            pass
        report.update(exit_code=ran.returncode, receipt=receipt,
                      stdout_tail=ran.stdout[-32768:], stderr_tail=ran.stderr[-32768:])
        if ran.returncode != 0 or not isinstance(receipt, dict) or receipt.get("sha") != TARGET:
            raise RuntimeError("The normal placement owner did not return the reviewed target receipt.")
        if receipt.get("outcome") == "moved":
            if receipt.get("from_sha") != BEFORE or receipt.get("run") != ASKED_BY \
                    or not checks_pass(receipt.get("readbacks"), MOVE_CHECKS):
                raise RuntimeError("The normal move did not prove the exact prior source, task and four readbacks.")
            read_installed_target()
            report.update(outcome="moved-and-read-back", passed=True)
        elif receipt.get("outcome") == "nothing-to-move":
            # The minute owner may have completed between our initial read and
            # this invocation. Verify that completed placement without retrying.
            read_installed_target()
            report.update(outcome="completed-concurrently-and-read-back", passed=True)
        else:
            report["outcome"] = receipt.get("outcome")
            raise RuntimeError("The unchanged normal placement owner refused or put the place back.")
except Exception as error:
    report.update(passed=False, error=f"{type(error).__name__}: {error}")

report_path = out / "reference-template-closure-mac-placement.json"
with report_path.open("x", encoding="utf-8") as saved:
    json.dump(report, saved, indent=2, default=str)
    saved.write("\n")
print(json.dumps({"report": str(report_path), "passed": report.get("passed", False),
                  "outcome": report.get("outcome"), "controller_invoked": report["controller_invoked"]}))
if report.get("passed") is not True:
    raise SystemExit(1)
