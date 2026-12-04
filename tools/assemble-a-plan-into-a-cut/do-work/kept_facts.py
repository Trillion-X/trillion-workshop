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
kind) gives the database and table. The computer's run-sql settings name its local SQL reader (local_reader) (never the request: a program
in a request is refused, run-sql-in-my-database/do-work/sql_reader.py); else the account command (`files_stream.shell`).
With neither, nothing is read or kept and every window is measured."""
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'track-and-compare-movement', 'do-work'))
import measured_facts  # noqa: E402
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'read-data'))
from fill import Refused  # noqa: E402
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'run-sql-in-my-database', 'do-work'))
import sql_reader  # noqa: E402

COMMIT = None


def _commit():
    global COMMIT
    if COMMIT is None:
        here = os.path.dirname(os.path.abspath(__file__))
        r = subprocess.run(['git', '-C', here, 'rev-parse', 'HEAD'], capture_output=True, text=True)
        COMMIT = r.stdout.strip() or 'unknown'
    return COMMIT


FOUND = {}


def sql_ask(req, database):
    """The owner's SQL request road: this computer's local reader (local_reader in its run-sql settings) where the
    connection is held, reads and writes alike, else the account command."""
    try:
        sql_reader.refuse_a_program_in_the_input(req)
        argv = sql_reader.sql_reader()
    except ValueError as error:
        raise Refused(str(error)) from None
    cli = (req.get('files_stream') or {}).get('shell')
    account = [cli, 'run-a-tool', 'tool:run-sql-in-my-database', '-'] if cli else None
    if argv:
        return {'sql': argv, 'database': database, 'direct': True, 'lines': sql_reader.reader_lines()}
    if account:
        return {'sql': account, 'database': database}
    return None


def facts_of(req, plan=None):
    """the facts store of this request: its `facts` (an override), else the owner's recording_facts source from their map"""
    if req.get('facts'):
        return req['facts']
    owner = req.get('owner') or (plan or {}).get('owner')
    if not owner or not str(owner).replace('_', '').isalnum():
        return None
    ask = sql_ask(req, f'{owner}_for_who_runs_it')
    if not ask:
        return None
    key = (owner, tuple(ask['sql']), ask.get('direct'), ask.get('lines'))
    if key in FOUND:
        return FOUND[key]
    try:
        rows = measured_facts.run_sql(ask, "select s->>'database' as database, s->>'table' as tbl from public.where_each_kind_lives, "
                                           "jsonb_array_elements(sources) s where s->>'table' = 'recording_facts' limit 1", [])
    except RuntimeError as e:
        print(f'kept facts: the map of {owner} could not be read ({e}); every window is measured', file=sys.stderr)
        return None
    FOUND[key] = {**ask, 'database': rows[0]['database'] or ask['database'], 'table': rows[0]['tbl']} if rows else None
    return FOUND[key]


def run_answer(folder, step):
    """`step`'s kept answer in the wf run folder `folder`, read as wf keeps answers (trillion-x tools/workflow-host/src/answers.rs):
    one record per line of answers.jsonl, the last record of a step its state; a run wf has not opened since keeps answers.json"""
    try:
        handle = open(os.path.join(folder, 'answers.jsonl'))
    except FileNotFoundError:
        with open(os.path.join(folder, 'answers.json')) as before:
            return json.load(before).get(step)
    answer = None
    with handle:
        for line in handle:
            if f'"step":{json.dumps(step)}' not in line:
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if record.get('step') == step:
                answer = None if record.get('removed') else record.get('answer')
    return answer


def chosen_format(req):
    """the format row the asking make-one-piece run chose (its format answer's chosen_format, the part after the last ':' of a
    '<database>.<table>:' prefix kept whole), or None: the run's folder is found as scratch.run_database finds it"""
    import glob
    run = (req.get('made_by_run') or {}).get('run') or os.environ.get('WF_RUN')
    if not run:
        return None
    runs = os.environ.get('WF_RUNS_DIR') or os.path.join(os.path.expanduser('~'), '.local', 'state', 'wf', 'runs')
    for folder in sorted(glob.glob(os.path.join(runs, f'{run}*'))):
        try:
            answer = (run_answer(folder, 'format') or {}).get('chosen_format')
        except (OSError, ValueError):
            continue
        if isinstance(answer, str) and answer:
            table_prefix = answer.split(':', 1)
            return table_prefix[1] if '.' in table_prefix[0] and len(table_prefix) == 2 else answer
    return None


def with_overlay_encode(req, frame):
    """The request with the overlay's encode settled (Dec 2 2026: the codec is the person's choice, kept once as an encode_profile
    thing and linked from their format rows, not carried by each editor's request; a qtrle overlay was 27% of ProRes' size).
    A request whose overlay_renderer.specs.cut names `encode` keeps it. Else the encode_profile thing is, in turn:
      1. the request's `encode_profile` (an id, encode_profile:<name> or things.encode_profile:<name>);
      2. the reference.encode_profile.row of the format_references row the asking run's format answer chose;
      3. that of the owner's one format_references row whose reference.frame is this cut's frame (how the measure pairs a cut
         with its format row);
      4. none: the build is refused by name.
    Rows are read from <owner>_for_who_runs_it using the request's SQL road. Without an owner or reader the renderer's
    default (ProRes 4444) stays. frame is (width, height)."""
    cut = ((req.get('overlay_renderer') or {}).get('specs') or {}).get('cut')
    owner = req.get('owner')
    if not isinstance(cut, dict) or 'encode' in cut or not owner or not str(owner).replace('_', '').isalnum():
        return req
    ask = sql_ask(req, f'{owner}_for_who_runs_it')
    if not ask:
        return req

    def rows(sql, params):
        try:
            return measured_facts.run_sql(ask, sql, params)
        except RuntimeError as e:
            raise Refused(f'overlay encode: the rows of {owner} could not be read ({e})') from e
    profile, how = req.get('encode_profile'), 'the request names it'
    if not profile:
        chosen = chosen_format(req)
        if chosen:
            got = rows("select reference->'encode_profile'->>'row' as row from public.format_references where format_id = $1", [chosen])
            if got and got[0].get('row'):
                profile, how = got[0]['row'], f'format {chosen} (the run chose it)'
    if not profile:
        got = rows("select format_id, reference->'encode_profile'->>'row' as row from public.format_references where "
                   "reference ? 'encode_profile' and (reference->'frame'->>'width')::int = $1 and (reference->'frame'->>'height')::int = $2",
                   [int(frame[0]), int(frame[1])])
        if len(got) > 1:
            raise Refused(f"{owner} has {len(got)} format rows of a {frame[0]}x{frame[1]} frame with an encode profile "
                          f"({', '.join(r['format_id'] for r in got)}): name one as encode_profile")
        if got:
            profile, how = got[0]['row'], f"format {got[0]['format_id']} (its frame is the cut's)"
    if not profile:
        raise Refused(f'no overlay encode for this {frame[0]}x{frame[1]} cut of {owner}: give the request encode_profile, or link '
                      'reference.encode_profile {"row": "things.encode_profile:<id>"} on the format row the run chose or on the one '
                      'format_references row of this frame')
    thing = str(profile).split('things.', 1)[-1]
    got = rows("select id, facts->'encode' as encode from public.things where kind = 'encode_profile' and id = $1", [thing])
    if not got:
        raise Refused(f'{thing} ({how}) is not an encode_profile thing of {owner}')
    encode = got[0]['encode']
    encode = json.loads(encode) if isinstance(encode, str) else encode
    if not isinstance(encode, list) or '-c:v' not in encode:
        raise Refused(f"{thing}: facts.encode must be a list of ffmpeg output words naming -c:v")
    renderer = req['overlay_renderer']
    return {**req, 'overlay_encode_profile': {'id': thing, 'from': how},
            'overlay_renderer': {**renderer, 'specs': {**renderer['specs'], 'cut': {**cut, 'encode': encode}}}}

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
