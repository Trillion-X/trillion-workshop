"""Read the fate of removed landing requests without changing the queue or its refs.

A removed ticket is not a landed change. Only an exact request's result can settle
it; a later request under the same lane name is a lead to follow, not a receipt.
Results are ordinary JSON, suitable for a task's evidence column.
"""
import argparse
import collections
import json
import os
from pathlib import Path
import re
import subprocess
import sys

# The control plane's own libraries and rows are read from its checkout: CONTROL_PLANE names that folder (default: the
# ai-command-center checkout beside this one).
CONTROL_PLANE = os.environ.get("CONTROL_PLANE") or os.path.expanduser("~/dev/ai-command-center")
sys.path.insert(0, os.path.join(CONTROL_PLANE, ".claude", "hooks", "lib"))
import control_data  # noqa: E402


def removed_requests(path):
    """One removal per (repository, request), retaining repeated log line numbers."""
    found = {}
    with open(path, encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict) or event.get("event") != "removed-dead-request":
                continue
            name = event.get("file")
            if not isinstance(name, str) or Path(name).name != name or not name.endswith(".json") or not event.get("repo"):
                raise ValueError(f"removal at {path}:{number} has no safe request identity")
            request = name[:-5]
            key = (event["repo"], request)
            if key not in found:
                found[key] = {**event, "request": request, "log": str(path), "log_lines": []}
            found[key]["log_lines"].append(number)
    return list(found.values())


def overlaps(one, other):
    one, other = one.rstrip("/"), other.rstrip("/")
    return one == other or one.startswith(other + "/") or other.startswith(one + "/")


def reconcile(removal, results, ancestry, read_errors=()):
    """Classify using exact receipts; ancestry(repo, commit) returns a proof or None.

    Missing outcome proof and conflicting receipts remain unresolved. Unread
    sources qualify a direct proof. The caller supplies observed ancestry, not an
    assertion derived from a status word; an already/base tip proves no original content.
    """
    repo, request = removal["repo"], removal["request"]
    exact = [row for row in results if row.get("repo") == repo and row.get("request") == request]
    proofs, unverified = [], []
    for row in exact:
        source = row.get("source", "landing_results:" + request)
        if row.get("status") == "refused":
            proofs.append({"status": "refused", "source": source, "words": row.get("words") or ""})
        elif row.get("status") == "already-on-origin":
            unverified.append({"source": source, "why": "an already/base receipt does not prove the original requested content"})
        elif row.get("status") == "landed":
            commit = row.get("landed")
            proof = ancestry(repo, commit) if commit else None
            if proof:
                proofs.append({"status": "landed", "source": source, "commit": commit, "ancestry": proof})
            else:
                unverified.append({"source": source, "why": "the result has no commit with verified ancestry"})
    statuses = {proof["status"] for proof in proofs}
    claimed_commits = {row["landed"] for row in exact if row.get("status") == "landed"
                       and isinstance(row.get("landed"), str) and row["landed"]}
    identity_conflict = len(claimed_commits) > 1
    conflict = identity_conflict or len(statuses) > 1 or bool(unverified and statuses == {"refused"})
    status = next(iter(statuses)) if len(statuses) == 1 and not conflict else "unresolved"
    if identity_conflict:
        why = "exact result sources conflict about landed commit identities; preserve every receipt until the owner resolves them"
    elif conflict:
        why = "exact result sources conflict; preserve both until the owner resolves them"
    elif statuses:
        why = "an exact request result supplies the outcome" + (" and its commit has verified ancestry" if status == "landed" else "")
    else:
        why = "no exact, verifiable outcome receipt survives; removal and later lane-name reuse do not prove delivery"
    if read_errors:
        why += "; receipt-source coverage is incomplete (see read_errors)"
    candidates = [{key: row.get(key) for key in ("request", "status", "landed", "session", "source", "paths")}
                  for row in results if row.get("repo") == repo and row.get("lane") == removal.get("lane")
                  and str(row.get("request") or "") > request
                  and any(overlaps(one, other) for one in (removal.get("paths") or []) for other in (row.get("paths") or []))]
    return {"request": request, "repo": repo, "lane": removal.get("lane"), "session": removal.get("session"),
            "paths": removal.get("paths", []), "removed_at": removal.get("at"), "status": status, "why": why,
            "source": {"log": removal["log"], "lines": removal["log_lines"]}, "exact_results": exact,
            "proofs": proofs, "unverified": unverified, "candidate_successors": candidates,
            "read_errors": list(read_errors)}


def read_rows(removals, rules):
    """Read exact results and later results for the removed lanes in one bounded query."""
    import agency_database
    from psycopg2 import sql
    connection = agency_database.sql_here().connect(agency_database.resolve(rules["results_connection"]), options="-c statement_timeout=5000 -c default_transaction_read_only=on")
    try:
        repos = sorted({row["repo"] for row in removals})
        requests = [row["request"] for row in removals]
        lanes = sorted({row["lane"] for row in removals if row.get("lane")})
        if not requests:
            return []
        with connection.cursor() as cursor:
            cursor.execute(sql.SQL("select request, repo, lane, session, paths, status, landed, words from {} "
                                   "where repo = any(%s) and (request = any(%s) or (lane = any(%s) and request > %s)) "
                                   "order by request").format(sql.Identifier(rules["results_table"])),
                           (repos, requests, lanes, min(requests)))
            names = [column.name for column in cursor.description]
            return [{**dict(zip(names, row)), "source": rules["results_table"] + ":" + row[0]} for row in cursor.fetchall()]
    finally:
        connection.rollback()
        connection.close()


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, timeout=15,
                          env={**{key: value for key, value in os.environ.items() if key != "GIT_INDEX_FILE"}, "GIT_OPTIONAL_LOCKS": "0"})


def file_results(removals):
    """Read only exact result filenames. Never create a directory, withdraw or requeue."""
    rows, errors, common = [], [], {}
    for removal in removals:
        repo, request = removal["repo"], removal["request"]
        try:
            if repo not in common:
                read = git(repo, "rev-parse", "--git-common-dir")
                if read.returncode:
                    raise ValueError("the repository's common git directory could not be read")
                folder = Path(read.stdout.strip())
                common[repo] = folder if folder.is_absolute() else Path(repo) / folder
            folder = common[repo] / "landing-queue" / "requests"
            for path in (folder / (request + ".result"), folder / "ended" / (request + ".result")):
                if not path.exists():
                    continue
                result = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(result, dict):
                    raise ValueError("the result is not an object")
                rows.append({"request": request, "repo": repo, "lane": removal.get("lane"), "source": str(path),
                             "status": "landed" if result.get("landed") else "already-on-origin" if result.get("already") else "refused" if result.get("refused") else "unresolved",
                             "landed": result.get("landed"), "already": result.get("already"), "words": result.get("refused") or ""})
        except (OSError, ValueError, subprocess.TimeoutExpired) as error:
            errors.append({"request": request, "where": "result files", "error": type(error).__name__})
    return rows, errors


def ancestor(repo, commit):
    """The observed origin tip and successful ancestry check; never fetch or change refs."""
    if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40,64}", commit):
        return None
    tip = git(repo, "rev-parse", "--verify", "refs/remotes/origin/main")
    if tip.returncode:
        return None
    observed = tip.stdout.strip()
    return {"origin_main": observed, "check": "merge-base --is-ancestor"} if git(repo, "merge-base", "--is-ancestor", commit, observed).returncode == 0 else None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--log", default=os.path.expanduser("~/.claude/logs/landing-lease.jsonl"))
    args = parser.parse_args(argv)
    removals = removed_requests(args.log)
    rules = control_data.read_json(".ai-orchestra/data/landing-queue.json")
    errors = []
    try:
        rows = read_rows(removals, rules)
    except Exception as error:
        rows = []
        errors.append({"where": rules["results_table"], "error": type(error).__name__})
    files, file_errors = file_results(removals)
    rows.extend(files)
    cached = {}

    def ancestry(repo, commit):
        key = (repo, commit)
        if key not in cached:
            try:
                cached[key] = ancestor(repo, commit)
            except (OSError, subprocess.TimeoutExpired):
                cached[key] = None
        return cached[key]

    receipts = [reconcile(row, rows, ancestry, errors + [e for e in file_errors if e["request"] == row["request"]]) for row in removals]
    print(json.dumps({"counts": dict(collections.Counter(row["status"] for row in receipts)), "requests": receipts}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
