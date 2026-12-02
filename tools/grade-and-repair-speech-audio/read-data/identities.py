"""The content identity of each span's recording, from the footage rows of the owners whose footage the piece uses.

  resolve(spans, owners, sql)   spans: the spans file's list; owners: ["owner_a", "owner_b", ...]; sql: the command that runs
                                one SQL statement from {"database", "sql", "params"} on stdin (measured_facts.run_sql's road)

Each owner's map (<owner>_for_who_runs_it.where_each_kind_lives, kind footage) names the database and table of its footage
rows; a row's facts.file_name is the recording's own name (C0001.MP4) and its identity column the recording's identity. A span
that names its identity keeps it. A span whose clip matches no owner's row, or rows of more than one recording, stops the run
naming the clip: a recording is never guessed.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'track-and-compare-movement', 'do-work'))
import measured_facts  # noqa: E402


def footage_tables(owner, sql):
    rows = measured_facts.run_sql({'sql': sql, 'database': f'{owner}_for_who_runs_it'},
                                  "select s->>'database' as database, s->>'table' as tbl from public.where_each_kind_lives, "
                                  "jsonb_array_elements(sources) s where kind = 'footage'", [])
    return [(r['database'] or f'{owner}_for_who_runs_it', r['tbl'] or 'things') for r in rows]


def stem(name):
    return os.path.splitext(os.path.basename(str(name)))[0].lower()


def resolve(spans, owners, sql):
    """Sets each span's identity in place; answers {clip: identity}."""
    clips = sorted({s['clip'] for s in spans if not s.get('identity')})
    if not clips:
        return {}
    found = {}
    for owner in owners:
        for database, table in footage_tables(owner, sql):
            if not table.replace('_', '').isalnum():
                raise SystemExit(f'{owner}: the footage table {table!r} is not a plain name')
            rows = measured_facts.run_sql({'sql': sql, 'database': database},
                                          f"select identity, facts->>'file_name' as file_name from public.{table} where kind = 'footage' "
                                          "and lower(split_part(facts->>'file_name', '.', 1)) in (select lower(jsonb_array_elements_text($1::jsonb)))",
                                          [__import__('json').dumps(clips)])
            for r in rows:
                if r.get('identity'):
                    found.setdefault(stem(r['file_name']), set()).add(r['identity'])
    out, problems = {}, []
    for clip in clips:
        ids = found.get(clip.lower(), set())
        if len(ids) == 1:
            out[clip] = next(iter(ids))
        elif not ids:
            problems.append(f'{clip}: no footage row of {", ".join(owners)} names it')
        else:
            problems.append(f'{clip}: footage rows name {len(ids)} recordings ({", ".join(sorted(ids))}); give the span its identity')
    if problems:
        raise SystemExit('the recordings of these spans are not known:\n  ' + '\n  '.join(problems))
    for s in spans:
        if not s.get('identity'):
            s['identity'] = out[s['clip']]
    return out
