"""A landing whose resulting tree lists two Workshop rows under one id is refused, read from the landing's own tree.

Nov 13 2026: workflow:hand-to-an-agent was listed in two files and the engine's tool catalog (catalog.rs DuplicateTool) refused every tool
on Brian's door for about 20 minutes. The git push gate that counts ids (push-time-workshop-row-ids-are-unique.py) does not run while the
git hooks are off (commit-checks.json gates_off), so lane-land calls the same counting here, at the one road every landing takes.
This file only loads that gate's `judge` and hands it the landing's commit and the tip it lands on; the rule lives in that gate.
"""
import importlib.util
import os

# The gate it judges with is a hook of the control plane: CONTROL_PLANE names its checkout (default: the ai-command-center checkout).
GATE = os.path.join(os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center"), ".claude", "hooks", "push-time-workshop-row-ids-are-unique.py")


def _gate():
    spec = importlib.util.spec_from_file_location("push_time_workshop_row_ids_are_unique", GATE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def refusal(repo, commit, tip):
    """The refusal text for the commit built on `tip`, or None when every row id is held once, the tree is not the Workshop, or
    the gate cannot run (it names why, never passes silently: the refusal says the check could not run)."""
    gate = _gate()
    try:
        if not gate.has_path(repo, commit, "package.json"):
            return None
        import json
        if json.loads(gate.shown(repo, f"{commit}:package.json")).get("name") != gate.WORKSHOP_NAME:
            return None
        found = gate.judge(repo, commit, tip)
    except Exception as error:  # a check that cannot run refuses; it never passes
        return f"the Workshop row id check could not run: {error}"
    if not found:
        return None
    return ("two Workshop rows share an id, and the engine's catalog refuses every tool when they do (catalog.rs DuplicateTool): "
            + "; ".join(found) + ". Keep one row per id; a recipe is its workflow_recipes row, rendered into its one file recipes/<slug>.json by tool:render-a-workflow-file-from-its-row.")
