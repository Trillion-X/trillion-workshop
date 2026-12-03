"""What a cut measures about a window of a recording, measured once and kept as rows keyed by the recording's content
identity, so the next build of any cut reads it instead of reading the recording's bytes again (Dec 2 2026: a 78 s long-form
cut spent 335 s matching shots and 155 s finding people in windows earlier builds had already measured).

The rows are the person's measured-facts table (the request's `facts`: {sql, database, table}, the shape and rules of
tools/track-and-compare-movement/do-work/measured_facts.py, whose code reads and writes them): identity, fact, part,
fingerprint, value, measured_by. Here
  fact         shot_look   a window's L*a*b* mean and spread as the shot match measures it (media-composition match-shots.mjs)
               people      {heads, legs}: the head boxes and the legs-and-feet boxes the request's person reader finds on a
                           window's sample pictures (the older fact heads, boxes of heads alone, is no longer read)
  part         the window: '<from>+<seconds>' in seconds, 3 decimals
  fingerprint  the BLAKE3 identity of everything else the value depends on (the look chain, picture size, sample rules,
               the reader's command)
Where the rows are: the request's `facts` when it gives one (an override); else the person's own map: the request's (or
the plan's) `owner` names the pursuit, and the source of its where_each_kind_lives map whose table is recording_facts (of any
kind) gives the database and table, read through the person's installed command (the request's files_stream.shell) with
tool:run-sql-in-my-database. With neither, nothing is read or kept and every window is measured."""
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'track-and-compare-movement', 'do-work'))
import measured_facts  # noqa: E402

COMMIT = None


def _commit():
    global COMMIT
    if COMMIT is None:
        here = os.path.dirname(os.path.abspath(__file__))
        r = subprocess.run(['git', '-C', here, 'rev-parse', 'HEAD'], capture_output=True, text=True)
        COMMIT = r.stdout.strip() or 'unknown'
    return COMMIT


FOUND = {}


def facts_of(req, plan=None):
    """the facts store of this request: its `facts` (an override), else the owner's recording_facts source from their map"""
    if req.get('facts'):
        return req['facts']
    owner = req.get('owner') or (plan or {}).get('owner')
    if not owner or not str(owner).replace('_', '').isalnum():
        return None
    if owner in FOUND:
        return FOUND[owner]
    cli = (req.get('files_stream') or {}).get('shell')
    if not cli:
        return None
    ask = {'sql': [cli, 'run-a-tool', 'tool:run-sql-in-my-database', '-'], 'database': f'{owner}_for_who_runs_it'}
    try:
        rows = measured_facts.run_sql(ask, "select s->>'database' as database, s->>'table' as tbl from public.where_each_kind_lives, "
                                           "jsonb_array_elements(sources) s where s->>'table' = 'recording_facts' limit 1", [])
    except RuntimeError as e:
        print(f'kept facts: the map of {owner} could not be read ({e}); every window is measured', file=sys.stderr)
        rows = []
    FOUND[owner] = {**ask, 'database': rows[0]['database'] or ask['database'], 'table': rows[0]['tbl']} if rows else None
    return FOUND[owner]


def part_of(t0, secs):
    return f'{float(t0):.3f}+{float(secs):.3f}'


class Kept:
    """The kept values of one fact for a set of recordings: get(identity, part) -> value or None; put() remembers new ones and
    keep() writes them, insert-only."""

    def __init__(self, facts, fact, settings, identities):
        self.facts, self.fact = facts, fact
        self.fp = measured_facts.fingerprint(settings)
        self.have, self.new = {}, []
        if facts and identities:
            try:
                rows = measured_facts.read_rows(facts, sorted(set(identities)))
            except RuntimeError as e:
                print(f'kept facts: not read ({e}); every window is measured', file=sys.stderr)
                rows = []
            for r in rows:
                if r.get('fact') == fact and r.get('fingerprint') == self.fp:
                    v = r.get('value')
                    self.have[(r['identity'], r['part'])] = json.loads(v) if isinstance(v, str) else v

    @staticmethod
    def short(value):
        """the first 16 hex of the BLAKE3 identity of a value's canonical JSON: a window's own settings in its part"""
        return measured_facts.fingerprint(value)[3:19]

    def get(self, identity, part):
        return self.have.get((identity, part)) if identity else None

    def put(self, identity, part, value):
        if identity and self.facts and (identity, part) not in self.have:
            self.have[(identity, part)] = value
            self.new.append({'identity': identity, 'fact': self.fact, 'part': part, 'fingerprint': self.fp, 'value': value,
                             'measured_by': {'tool': 'tool:assemble-a-plan-into-a-cut', 'commit': _commit()}})

    def keep(self):
        if not self.new:
            return 0
        try:
            return measured_facts.write_rows(self.facts, self.new)
        except RuntimeError as e:
            print(f'kept facts: {len(self.new)} {self.fact} rows not kept ({e})', file=sys.stderr)
            return 0
