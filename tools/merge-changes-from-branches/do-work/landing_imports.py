# trillion-x/tools/merge-changes-from-branches/do-work/landing_imports.py
"""A landing may not ship a hooks file that imports a module the landing does not hold.

Purpose
    lane-land runs the committed bytes of the hooks (lib/committed_hooks.py). A hooks file that imports a sibling module which exists
    only on disk, never in a commit, imports fine for its author and fails for everyone once it lands: 1b59f617fc imported an uncommitted
    module and blocked every landing from 7:46 to 7:56 AM CST on 2026-11-14 (b452dfd145 had the same shape).

Rule
    For each changed Python file under a .claude/hooks folder, each module it imports by name (`import x`, `from x import y`) or loads from
    lib/ by path (`os.path.join(..., "lib", "x.py")`) that resolves to a file beside it or in its lib/ folder, on disk but not in the
    landed tree, is a refusal naming the file and the module. A name that resolves to no file on disk (the standard library, an installed
    package) is not this check's business.
"""
import ast
import os
import re

LIB_LOAD = re.compile(r"""["']lib["']\s*,\s*["']([A-Za-z_][A-Za-z0-9_]*)\.py["']""")


def imported_names(source):
    """The module names a Python source imports at any depth, and the modules it loads from lib/ by path."""
    names = set(LIB_LOAD.findall(source))
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return names
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names.add(node.module.split(".")[0])
    return names


def refusal(changed, source_of, tree_has, disk_has):
    """The refusal text, or None. `changed` are the landing's changed paths; source_of(path) is a changed file's landed text;
    tree_has(path) whether the landed tree holds a path; disk_has(path) whether the lane's export or the checkout holds it."""
    problems = []
    for path in changed:
        if not path.endswith(".py") or ".claude/hooks/" not in "/" + path:
            continue
        folder = os.path.dirname(path)
        for name in sorted(imported_names(source_of(path))):
            for candidate in (f"{folder}/{name}.py", f"{folder}/lib/{name}.py", f"{os.path.dirname(folder)}/lib/{name}.py"):
                if disk_has(candidate) and not tree_has(candidate):
                    problems.append(f"{path} imports {name}, but {candidate} is in no commit of this landing; add it to the landing's paths")
                    break
    return "\n".join(problems) or None
