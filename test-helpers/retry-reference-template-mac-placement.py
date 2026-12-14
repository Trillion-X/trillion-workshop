"""One explicit Mac-only retry through the unchanged normal placement controller.

The controller's documented SHA argument retries a selected target while retaining
its ancestry, marks, locks, live-tree, process, readback and rollback checks.
No controller source, receipt, process, remote host or guard is changed here.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

sys.dont_write_bytecode = True
TARGET = "cdbd9cdbc5312ec043f7e7339ce23e8cc7a659ec"
BEFORE = "d8140f3a96cbd649bbd16926149ce83251873df0"
REFUSED_ROW = 7090
WORKFLOW = "workflow:move-places-after-a-workshop-landing"
ASKED_BY = "record:calendar-task:reference-template-repair-20261214"
CONTROLLER_SHA256 = "3024e47f9e36b9625415a4164cb939d25658341fa371a17b5bb333364d1147b5"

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
    raise SystemExit("The native controller source changed after its review; inspect it before retrying.")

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
current, _ = owner.home_now(computer)
if current != BEFORE:
    raise SystemExit(f"The local installed source changed from the reviewed starting commit: {current}")
previous = owner.read("""select id, outcome, ended_at, cause from place_moves
    where computer = $1 and sha = $2 and not dry_run order by started_at desc limit 1""",
    [computer["name"], TARGET])
if len(previous) != 1 or int(previous[0]["id"]) != REFUSED_ROW \
        or previous[0]["outcome"] != "refused-before-swap" \
        or previous[0]["ended_at"] is None \
        or "process_reader_failed" not in previous[0]["cause"] \
        or "ETIMEDOUT" not in previous[0]["cause"]:
    raise SystemExit("The known completed process-reader refusal is no longer the latest attempt; reconcile it first.")

# The same source file is invoked in its normal isolated CLI form. No source, environment,
# program, check function or process snapshot is supplied as a replacement.
if hashlib.sha256(controller.read_bytes()).hexdigest() != CONTROLLER_SHA256:
    raise SystemExit("The native controller source changed while preparing its invocation.")
ran = subprocess.run([
    sys.executable, "-I", str(controller), json.dumps(computer), "false", TARGET, ASKED_BY,
], capture_output=True, text=True)
receipt = None
try:
    receipt = json.loads(ran.stdout.strip())
except (TypeError, ValueError):
    pass
report = {
    "target_commit": TARGET, "from_commit": BEFORE, "prior_refusal_row": REFUSED_ROW,
    "controller_sha256": CONTROLLER_SHA256, "exit_code": ran.returncode,
    "receipt": receipt, "stdout_tail": ran.stdout[-32768:], "stderr_tail": ran.stderr[-32768:],
}
report_path = out / "reference-template-explicit-mac-retry.json"
with report_path.open("x", encoding="utf-8") as saved:
    json.dump(report, saved, indent=2, default=str)
    saved.write("\n")
print(json.dumps({"report": str(report_path), "exit_code": ran.returncode,
                  "outcome": receipt.get("outcome") if isinstance(receipt, dict) else None}))
if ran.returncode != 0 or not isinstance(receipt, dict) or receipt.get("outcome") != "moved" \
        or receipt.get("sha") != TARGET or not receipt.get("readbacks") \
        or not all(check.get("ok") is True for check in receipt["readbacks"]):
    raise SystemExit(1)
