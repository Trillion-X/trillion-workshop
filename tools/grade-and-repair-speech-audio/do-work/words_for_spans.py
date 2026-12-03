"""Give every span of a spans file its word times: read from its recording's kept transcript rows, and heard only for the
recordings that have none kept, once per recording, never once per span.

  words_for_spans.py --spans IN.json --words WORDS.json --out OUT.json

WORDS.json (DATA):
  sql      the command that runs one statement from {"database", "sql", "params"} on stdin (tool:run-sql-in-my-database)
  keep     the transcription batch's shape per owner database (read-data/kept_words.py; its column names are the owner's own),
           with segment.words naming the column the words are kept in
  batch    {argv: [node, .../audio-transcription/batch/transcribe-an-owners-recordings.mjs], cli, computer?, state,
           read_budget_bytes?, caller?, keep_sound?, videos_at_once?}: the one owner that hears an owner's recordings through
           the Files stream's sound-only file and keeps their segments with their words
  pad      seconds of words kept either side of a span (default 0.5)
  names_from  the databases whose things rows name the recordings (facts.files_name), in order (default: the databases of keep);
           a piece's recordings can belong to more than one owner while their transcripts are kept in one

A span that already has words keeps them. The recordings with no kept words are heard by the batch in one run (each recording
once, through its sound only), then read again from the rows; a recording that still has no words stops the run by name.
The Files name the batch is given is the recording's own name from the things rows of names_from (facts.files_name); a
recording with no such row stops the run by name. Prints one JSON line: spans, filled from rows, recordings heard, Files bytes read.
Why (Dec 2 2026): word times for a long piece's 16 kept ranges were heard range by range from byte-range cuts and took 24 min,
while every recording had been heard before and only the words had not been kept.
"""
import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "read-data"))

import kept_words  # noqa: E402
import measured_facts  # noqa: E402  (put on the path by kept_words)


def files_names(identities, databases, sql):
    """{identity: its Files name} from each database's things rows (facts.files_name), the first that has one"""
    out = {}
    for database in databases:
        want = sorted(set(identities) - set(out))
        if not want:
            break
        for r in measured_facts.run_sql({"sql": sql, "database": database},
                                        "select identity, facts->>'files_name' as name from public.things "
                                        "where identity = any(string_to_array($1, ',')) and facts ? 'files_name'", [",".join(want)]):
            if r.get("name"):
                out.setdefault(r["identity"], r["name"])
    return out


def owner_of(identities, keep, sql):
    """{identity: the owner database whose transcript rows already hold it}, else the first database of keep"""
    out = {}
    for database, shape in keep.items():
        rows = measured_facts.run_sql({"sql": sql, "database": database}, kept_words.segments_sql(shape) + " limit 100000",
                                      [",".join(sorted(identities))])
        for r in rows:
            out.setdefault(r["identity"], database)
    first = next(iter(keep))
    return {i: out.get(i, first) for i in identities}


def hear(identities, words, keep):
    """one run of the transcription batch for these recordings; its answer (counts, files_bytes_read, seconds)"""
    names = files_names(identities, words.get("names_from") or list(keep), words["sql"])
    unnamed = [i for i in identities if i not in names]
    if unnamed:
        raise SystemExit("these recordings have no Files name in their owner's things rows, so they cannot be heard:\n  " + "\n  ".join(unnamed))
    owners = owner_of(identities, keep, words["sql"])
    b = words["batch"]
    request = {k: v for k, v in b.items() if k != "argv"}
    request.update({"jobs": [{"identity": i, "name": names[i], "owner_db": owners[i]} for i in identities], "keep": keep})
    r = subprocess.run([str(a) for a in b["argv"]], input=json.dumps(request), capture_output=True, text=True)
    if r.returncode or not r.stdout.strip():
        raise SystemExit(f"the transcription batch failed ({r.returncode}, {'no answer' if not r.stdout.strip() else 'exit'}): "
                         f"{(r.stderr or r.stdout).strip()[-600:]}")
    return json.loads(r.stdout.strip().splitlines()[-1])


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument("--spans", required=True)
    ap.add_argument("--words", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    t0 = time.monotonic()
    given = json.load(open(a.spans))
    spans = given["spans"]
    words = json.load(open(a.words))
    keep, pad = words["keep"], float(words.get("pad", 0.5))
    no_identity = sorted({s.get("clip", "?") for s in spans if not s.get("words") and not s.get("identity")})
    if no_identity:
        raise SystemExit(f"spans with no words and no identity: {', '.join(no_identity)} (give --owners to the grader first, or the identity)")
    want = kept_words.missing(spans)
    kept = kept_words.read(want, keep, words["sql"])
    filled = kept_words.fill(spans, kept, pad)
    still = kept_words.missing(spans)
    heard = None
    if still:
        heard = hear(still, words, keep)
        filled += kept_words.fill(spans, kept_words.read(still, keep, words["sql"]), pad)
        left = kept_words.missing(spans)
        if left:
            raise SystemExit("these recordings were heard but their rows still hold no words:\n  " + "\n  ".join(left)
                             + f"\n(batch answer: {json.dumps(heard)[:600]})")
    with open(a.out, "w") as f:
        json.dump(given, f, indent=1)
    print(json.dumps({"spans": len(spans), "filled": filled, "from_rows": len(kept), "heard": len(still),
                      "files_bytes_read": (heard or {}).get("files_bytes_read", 0), "batch": heard, "seconds": round(time.monotonic() - t0, 2)}))


if __name__ == "__main__":
    main(sys.argv[1:])
