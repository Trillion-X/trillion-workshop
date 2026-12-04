"""How each given video did against its own channel's usual: its views over the median views of the channel's latest
videos of the same kind (long videos against long videos, shorts against shorts).

stdin: {"videos": ["<link or 11-character id>", ...],
        "latest": 15,            how many of the channel's newest videos make the usual (the video itself is left out)
        "least": 3,              the fewest videos a usual may count; fewer gives no multiple, with the reason
        "short_seconds": 180,    a video this long or shorter is a short, compared with the channel's shorts
        "width": 6,              how many site requests run at once
        "fresh_days": 30,        a multiple kept within this many days is used as it is, not measured again
        "retry_days": 1,         a video that gave no multiple (gone, private, no count) is tried again after this many days
        "store": {"sql": [command], "database": "...", "table": "...", "id_column": "video_id",
                  "views_column": "views", "facts_column": "extra", "fact_key": "views_over_usual"}}
The store is optional. With it, kept multiples are read first, and each new one is written onto the video's own row
(views and facts_column.fact_key); a video with no row there is answered but not kept (not_kept names it). The store's
command runs one SQL statement from {"database", "sql", "params"} on stdin and answers {"exit_code", "result"}.

stdout, one line: {"result": {"multiples": {"<id>": {"ratio", "views", "median", "n", "kind", "channel", "channel_url",
"title", "usual_from", "measured_at", "measured_by"} | {"ratio": null, "why": "..."}}, "measured", "reused",
"not_kept", "seconds"}} or {"error": "what to change"}.

Only links the site's metadata reader opens are measured (YouTube today); any other link is answered with ratio null
and why. Nothing is downloaded: the reader asks for metadata and the channel listing only.
"""
import json
import re
import statistics
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

VIDEO_ID = re.compile(r"(?:v=|/shorts/|youtu\.be/|/live/|/embed/)([A-Za-z0-9_-]{11})")
BARE_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
NAME = re.compile(r"^[a-z_][a-z0-9_]*$")
READER = ["yt-dlp", "--no-warnings", "--skip-download", "-J"]


class Refusal(Exception):
    pass


def video_id(text):
    """The 11-character id of a YouTube link or bare id, else None."""
    text = (text or "").strip()
    if BARE_ID.match(text):
        return text
    m = VIDEO_ID.search(text)
    return m.group(1) if m else None


def read_json(argv, timeout=120):
    r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError((r.stderr.strip().splitlines() or ["no answer"])[-1][:300])
    return json.loads(r.stdout)


def usual(listing, leave_out, latest):
    """(median, n, views counted) of the listing's newest `latest` view counts, the left-out video not counted."""
    views = [e.get("view_count") for e in listing if e.get("id") != leave_out]
    views = [v for v in views if isinstance(v, int)][:latest]
    return (statistics.median(views) if views else None), len(views), views


def multiple(meta, listing, latest, least, kind, tab_url):
    views = meta.get("view_count")
    if not isinstance(views, int):
        return {"ratio": None, "why": "the site gives no view count for this video"}
    median, n, _ = usual(listing, meta.get("id"), latest)
    base = {"views": views, "kind": kind, "channel": meta.get("channel") or meta.get("uploader"),
            "channel_url": meta.get("channel_url"), "title": meta.get("title"), "n": n,
            "usual_from": f"median views of the {n} newest {kind}s at {tab_url}, this video left out"}
    if n < least or not median:
        return {**base, "ratio": None, "median": median, "why": f"only {n} {kind}s with a view count (needs {least})"}
    return {**base, "ratio": round(views / median, 2), "median": median}


def run_sql(store, sql, params):
    r = subprocess.run(list(store["sql"]), input=json.dumps({"database": store["database"], "sql": sql, "params": params}),
                       capture_output=True, text=True)
    try:
        answer = json.loads(r.stdout[r.stdout.index("{"):])
    except ValueError:
        raise RuntimeError(f"store: no answer ({(r.stderr.strip().splitlines() or ['empty'])[-1][:200]})")
    # the engine answers {exit_code, result}; a store that reads Postgres directly (run-sql's sql_here.py --answer) answers {result} or {error}
    if answer.get("exit_code", 0) != 0 or answer.get("error") or "result" not in answer:
        raise RuntimeError(f"store: {str(answer.get('error') or answer)[:300]}")
    return answer["result"].get("rows") or []


def store_names(store):
    names = {k: store.get(k, d) for k, d in (("table", None), ("id_column", "video_id"), ("views_column", "views"),
                                              ("facts_column", "extra"), ("fact_key", "views_over_usual"))}
    for k, v in names.items():
        if not isinstance(v, str) or not (NAME.match(v) or (k == "fact_key" and re.match(r"^[A-Za-z0-9_]+$", v))):
            raise Refusal(f"store.{k} must be a plain name, got {v!r}")
    return names


def column_types(store, n):
    """{column: its type name} for the store's views and facts columns (text and jsonb are both read and written)."""
    rows = run_sql(store, "select column_name as c, data_type as t from information_schema.columns "
                          "where table_schema = current_schema() and table_name = $1 and column_name in ($2, $3)",
                   [n["table"], n["views_column"], n["facts_column"]])
    types = {r["c"]: r["t"] for r in rows}
    if n["facts_column"] not in types:
        raise Refusal(f"store: {n['table']}.{n['facts_column']} is not a column there")
    return types


def kept(store, ids, fresh_days, retry_days):
    """{id: multiple} kept within fresh_days (a video that gave no multiple: within retry_days)."""
    if not store or not ids:
        return {}
    n = store_names(store)
    facts = f"nullif({n['facts_column']}::text, '')::jsonb"
    rows = run_sql(store, f"select {n['id_column']} as id, ({facts})->'{n['fact_key']}' as m from {n['table']} "
                          f"where {n['id_column']} in (select jsonb_array_elements_text($1::jsonb)) "
                          f"and ({facts}) ? '{n['fact_key']}'", [json.dumps(sorted(ids))])
    now = datetime.now(timezone.utc)
    out = {}
    for r in rows:
        m = r.get("m") if isinstance(r.get("m"), dict) else json.loads(r.get("m") or "null")
        try:
            at = datetime.fromisoformat(m["measured_at"].replace("Z", "+00:00"))
        except (TypeError, KeyError, ValueError, AttributeError):
            continue
        if m.get("ratio") is not None and "duration_s" not in m:
            continue  # kept before lengths were kept beside multiples: measured once more, so every reference has its length
        if at >= now - timedelta(days=fresh_days if m.get("ratio") is not None else retry_days):
            out[r["id"]] = m
    return out


def keep(store, found):
    """Write each multiple onto its video's row; the ids with no row."""
    if not store or not found:
        return []
    n = store_names(store)
    types = column_types(store, n)
    facts_type = "jsonb" if types[n["facts_column"]] == "jsonb" else "text"
    views_type = "bigint" if types.get(n["views_column"]) in ("bigint", "integer", "numeric") else "text"
    rows = [{"id": k, "views": v.get("views"), "m": v} for k, v in found.items()]
    got = run_sql(store, f"update {n['table']} t set "
                         f"{n['views_column']} = coalesce((r->>'views')::{views_type}, t.{n['views_column']}), "
                         f"{n['facts_column']} = (coalesce(nullif(t.{n['facts_column']}::text, '')::jsonb, '{{}}'::jsonb) "
                         f"|| jsonb_build_object('{n['fact_key']}', r->'m'))::{facts_type} "
                         f"from jsonb_array_elements($1::jsonb) r where t.{n['id_column']} = r->>'id' returning t.{n['id_column']} as id",
                  [json.dumps(rows)])
    done = {r["id"] for r in got}
    return sorted(set(found) - done)


def measure(ids, latest, least, short_seconds, width, reader=None):
    """{id: multiple}: each video's metadata, then each (channel, kind) listing once."""
    reader = reader or READER
    def meta_of(i):
        try:
            return i, read_json(reader + ["--no-playlist", f"https://www.youtube.com/watch?v={i}"])
        except Exception as e:  # noqa: BLE001 - the reason is the answer
            return i, {"error": str(e)}
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with ThreadPoolExecutor(max_workers=width) as pool:
        metas = dict(pool.map(meta_of, ids))
    def kind_of(m):
        return "short" if isinstance(m.get("duration"), (int, float)) and m["duration"] <= short_seconds else "video"
    tabs = {}
    for i, m in metas.items():
        if "error" not in m and m.get("channel_url"):
            tabs.setdefault((m["channel_url"], kind_of(m)), []).append(i)
    def listing_of(key):
        url = f"{key[0]}/{'shorts' if key[1] == 'short' else 'videos'}"
        try:
            return key, url, read_json(reader + ["--flat-playlist", "--playlist-end", str(latest + 1), url]).get("entries") or []
        except Exception as e:  # noqa: BLE001
            return key, url, {"error": str(e)}
    with ThreadPoolExecutor(max_workers=width) as pool:
        listings = {key: (url, entries) for key, url, entries in pool.map(listing_of, list(tabs))}
    out = {}
    for i, m in metas.items():
        if "error" in m:
            out[i] = {"ratio": None, "why": f"metadata not read: {m['error']}", "measured_at": now}
            continue
        key = (m.get("channel_url"), kind_of(m))
        if key not in listings:
            out[i] = {"ratio": None, "why": "the site names no channel for this video", "measured_at": now}
            continue
        url, entries = listings[key]
        if isinstance(entries, dict):
            out[i] = {"ratio": None, "why": f"channel listing not read: {entries['error']}", "measured_at": now}
            continue
        out[i] = {**multiple(m, entries, latest, least, key[1], url), "measured_at": now,
                  "measured_by": {"tool": "find-outlier-videos-against-their-channel-median/reference_multiples"}}
    # the reference's own length and kind ride on its row from the same metadata read, so a format's length is measured, not guessed
    for i, m in metas.items():
        if "error" not in m:
            out[i] = {**out[i], "kind": kind_of(m), "duration_s": m["duration"] if isinstance(m.get("duration"), (int, float)) else None}
    return out


def main(stdin):
    started = time.time()
    try:
        job = json.loads(stdin or "{}")
        videos = job.get("videos")
        if not isinstance(videos, list):
            raise Refusal('give "videos": a list of video links or ids')
        latest, least = int(job.get("latest", 15)), int(job.get("least", 3))
        width, fresh_days = max(1, int(job.get("width", 6))), float(job.get("fresh_days", 30))
        short_seconds = float(job.get("short_seconds", 180))
        retry_days = float(job.get("retry_days", 1))
        store = job.get("store")
        if store:
            store_names(store)
        answer, ids = {}, []
        for v in videos:
            i = video_id(v)
            if i:
                ids.append(i)
            else:
                answer[str(v)] = {"ratio": None, "why": "not a link the metadata reader measures (YouTube only today)"}
        ids = sorted(set(ids))
        reused = kept(store, ids, fresh_days, retry_days)
        todo = [i for i in ids if i not in reused]
        found = measure(todo, latest, least, short_seconds, width) if todo else {}
        not_kept = keep(store, {k: v for k, v in found.items() if "measured_at" in v})
    except Refusal as e:
        print(json.dumps({"error": str(e)}))
        return 2
    except RuntimeError as e:
        print(json.dumps({"error": str(e)}))
        return 1
    answer.update(reused)
    answer.update(found)
    print(json.dumps({"result": {"multiples": answer, "measured": len(found), "reused": len(reused), "not_kept": not_kept,
                                 "seconds": round(time.time() - started, 1)}}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.stdin.read()))
