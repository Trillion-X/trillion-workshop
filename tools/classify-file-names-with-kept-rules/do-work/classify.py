"""Classify a page of name metadata using the reviewed classifier kept by its owner."""

import datetime
import json
import sys
from pathlib import Path


MAX_MESSAGE_BYTES = 1024 * 1024
MAX_NAMES = 1000
SAVED_RULES_READ = 'json.load(open(os.path.join(HERE, "rules.json")))'
FACT_FIELDS = ("group", "role", "rule", "why", "group_from", "kind_seen")


class RequestError(ValueError):
    """A validation message safe to return without including private input."""


def classify_page(bundle, approved_identity, content_hash):
    if not isinstance(bundle, dict) or set(bundle) != {"code", "rules", "rows"}:
        raise RequestError("Expected the kept classifier, its rules, and a page of name metadata.")
    source, rules, rows = (bundle[key] for key in ("code", "rules", "rows"))
    if not isinstance(source, str) or not isinstance(rules, str):
        raise RequestError("The kept classifier and rules must be text.")
    if not isinstance(rows, list) or len(rows) > MAX_NAMES:
        raise RequestError("The page must contain at most 1000 name records.")
    if content_hash(source.encode("utf-8")) != approved_identity:
        raise RequestError("The classifier source does not match the reviewed content identity.")

    # Only the exact reviewed program reaches compile. The rules remain the caller's DATA.
    source = source.replace(SAVED_RULES_READ, "json.loads(__RULES_TEXT__)")
    scope = {"__name__": "classify_rules", "__file__": "classify.py", "__RULES_TEXT__": rules}
    exec(compile(source, "classify.py", "exec"), scope)

    items, held = [], []
    for row in rows:
        name, identity = row["name"], row["identity"]
        classified = scope["classify"](row)
        base = name.rsplit("/", 1)[-1]
        facts = dict(classified.get("facts") or {})
        facts.update({key: classified[key] for key in FACT_FIELDS if classified.get(key)})
        facts.update(file_name=base, former_name=name, identity=identity,
                     media_type=row.get("media_type"), bytes=row.get("byte_length"))
        modified = row.get("modified_at_ms")
        if modified not in (None, "", "null"):
            facts["made_at"] = datetime.datetime.fromtimestamp(
                int(modified) / 1000, datetime.timezone.utc
            ).isoformat()
        owner, kind = classified["owner"], classified["kind"]
        hold = kind == "unsorted" or bool(facts.get("hold"))
        items.append({
            "owner": owner,
            "kind": kind,
            "id": f"thing:{owner}:{kind}:{identity}",
            "title": base,
            "name": None if hold else name,
            "identity": identity,
            "facts": {key: value for key, value in facts.items() if value is not None},
            "state": "working",
            "made_by": "workflow:place-new-names-in-files",
        })
        if hold:
            held.append({"name": name, "identity": identity, "why": classified.get("why")})
    return {"items": items, "held": held, "count": len(items)}


def main():
    approved_identity, identity_module = sys.argv[1:]
    # The card mounts only the shared content identity module at this trusted path.
    sys.path[:0] = [identity_module, str(Path(__file__).parent)]
    from content_identity import content_hash

    raw = sys.stdin.buffer.read(MAX_MESSAGE_BYTES + 1)
    if len(raw) > MAX_MESSAGE_BYTES:
        raise SystemExit("The classifier request exceeded 1 MiB.")
    try:
        answer = classify_page(json.loads(raw), approved_identity, content_hash)
    except RequestError as error:
        raise SystemExit(str(error))
    except (LookupError, ValueError, TypeError, OverflowError, OSError) as error:
        raise SystemExit(f"The kept classifier could not handle the name metadata ({type(error).__name__}).")
    encoded = json.dumps(answer, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_MESSAGE_BYTES:
        raise SystemExit("The classifier result exceeded 1 MiB.")
    sys.stdout.buffer.write(encoded + b"\n")


if __name__ == "__main__":
    main()
