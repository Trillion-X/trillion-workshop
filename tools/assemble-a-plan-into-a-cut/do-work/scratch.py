"""Edit-step runs write only inside their own run scratch, and keep the cut they make (what can be made again is recorded, not kept).

The request names `scratch`, a folder made for this run (the person's tooling makes it and reclaims it when the run ends). Every
folder or file the tool writes (folders.work, folders.seen, folders.specs, folders.holds_log, a reel's work, out and index) must lie
inside it; anything else is refused before a process starts, naming the field. The request's `keep` row ({"argv": [...]}, filled with
{"fill": "path"}, {"fill": "role"} and {"fill": "slug"}) keeps one file in the person's own file store: the tool runs it for the
finished cut (role deliverable) and refuses the cut when a keep fails. A video the run left in the work folder that is not the cut (the
overlay) is an intermediate: it is not sent to Files. The cut's row records it as facts.made_from {recipe, run, step, tool, inputs,
intermediates} (Dec 8 2026, space-and-editing T12: a byte that can be made again from held inputs is never uploaded), and each such file
gets a `<name>.made-from.json` beside it naming the recipe and the identity of every source recording, which the scratch road
(ai-command-center lib/made_from.py) reads to drain it without an upload; a file with no such record is an original and is kept first.

The keep row is also filled with {"fill": "run"}, {"fill": "recipe"} and {"fill": "step"}: the workflow run, recipe and step that
asked for the build, from the request's `made_by_run` ({run, recipe, step}), else the environment's WF_RUN, WF_RECIPE and WF_STEP,
so the store records which run made each video (keep_first.py --run RUN --recipe RECIPE --step STEP writes facts.made_by_run). A keep
row that names one of them when neither gives it is refused before anything is kept, naming the field.
"""
import json
import os
import re
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fill import Refused, fill

VIDEO = {'.mp4', '.mov', '.m4v', '.mkv', '.webm'}


def root_of(req):
    if not req.get('scratch'):
        raise Refused('the request needs scratch: the folder made for this run, which every folder it writes lies in')
    return Path(req['scratch']).resolve()


def inside(req, **places):
    """refuse a written place that is not inside the run scratch, naming the request field"""
    root = root_of(req)
    for field, place in places.items():
        if place and not Path(place).resolve().is_relative_to(root):
            raise Refused(f'{field} ({place}) is outside the run scratch ({root}); an edit run writes only inside its run scratch, '
                          'and keeps what it made through its keep row')


def require_keep(req):
    if not (req.get('keep') or {}).get('argv'):
        raise Refused('the request needs keep.argv: the command that keeps one file of this run in the file store, so no video is lost when the scratch drains')
    # a keep row naming the run, recipe or step that neither the request nor the environment gives is refused now, before a build
    fill(req['keep']['argv'], {'path': '', 'role': '', 'slug': '', **made_by_run(req)})


OWNER_NAME = re.compile(r'^[a-z][a-z0-9_]*$')
RUNS_DATABASE_SUFFIX = '_for_who_runs_it'


def run_database(run):
    """the database the workflow run named `run` was started on (its input.json `database`), or None: the run's folder is
    <runs>/<run>-... under WF_RUNS_DIR, else ~/.local/state/wf/runs"""
    if not run:
        return None
    runs = Path(os.environ.get('WF_RUNS_DIR') or Path.home() / '.local' / 'state' / 'wf' / 'runs')
    for folder in sorted(runs.glob(f'{run}*')) if runs.is_dir() else ():
        try:
            database = json.loads((folder / 'input.json').read_text()).get('database')
        except (OSError, ValueError):
            continue
        if isinstance(database, str) and database:
            return database
    return None


def owner_of(req):
    """The pursuit whose rows this build reads and whose store keeps its videos: the request's owner, else the keep row's
    --owner, else the pursuit of the database the asking workflow run was started on (<owner>_for_who_runs_it); None when none
    names one."""
    if req.get('owner'):
        return str(req['owner'])
    argv = (req.get('keep') or {}).get('argv') or []
    for k, word in enumerate(argv[:-1]):
        if word == '--owner' and isinstance(argv[k + 1], str):
            given = argv[k + 1]
            return given[:-len(RUNS_DATABASE_SUFFIX)] if given.endswith(RUNS_DATABASE_SUFFIX) else given
    database = run_database(made_by_run(req).get('run'))
    if database and database.endswith(RUNS_DATABASE_SUFFIX):
        return database[:-len(RUNS_DATABASE_SUFFIX)]
    return None


def with_owner(req, make=True):
    """The request with its owner settled before anything is laid out (Dec 2 2026: a 6-minute build lost at its first keep to
    "keep needs --owner"; and a request with no owner reads and keeps no measured facts and reuses no rendered piece, so every
    build re-read every recording): `owner` set, and --owner added to a keep row that names none. A build (make) whose owner
    nothing names is refused here, naming where it is looked for."""
    owner = owner_of(req)
    if owner is None:
        if make:
            raise Refused('no owner for this build: give the request owner, or --owner in keep.argv, or run it from a workflow run '
                          'whose input names its database (<owner>_for_who_runs_it); the owner keeps the videos and holds the measured facts')
        return req
    if not OWNER_NAME.match(owner):
        raise Refused(f'owner {owner!r} is not a plain pursuit name (lower case letters, digits and _)')
    out = {**req, 'owner': owner}
    argv = (req.get('keep') or {}).get('argv')
    if argv and '--owner' not in argv:
        out['keep'] = {**req['keep'], 'argv': [*argv, '--owner', owner]}
    return out


def made_by_run(req):
    """{run, recipe, step} of the workflow step that asked for this build, from the request's made_by_run, else WF_RUN, WF_RECIPE
    and WF_STEP; a value neither gives is left out, so a keep row that names it is refused by fill"""
    given = req.get('made_by_run') or {}
    if not isinstance(given, dict):
        raise Refused('made_by_run is {run, recipe, step}: the workflow run, recipe and step that asked for this build')
    out = {k: given.get(k) or os.environ.get(f'WF_{k.upper()}') for k in ('run', 'recipe', 'step')}
    return {k: str(v) for k, v in out.items() if v}


class Keeper:
    """Keeps a build's videos as they are made: start(path, role) begins a keep in the background (keep.at_once at a time,
    default 4), so an intermediate (the overlay) uploads while the edit renders and the checks run; finish(work, final) keeps the
    deliverable and what is left and waits for all. Each file's start, end, bytes and MB/s are in `files`. Why (Dec 2 2026): keep
    took 107 s after the checks for a 74 s cut, 78% of its bytes the overlay, which nothing after the cut reads."""

    def __init__(self, req, slug):
        self.req, self.slug, self.run = req, slug, made_by_run(req)
        self.pool = ThreadPoolExecutor(max_workers=max(1, int(req['keep'].get('at_once', 4))))
        self.started, self.files, self.t0 = {}, [], time.monotonic()

    def _one(self, path, role, facts=None):
        argv = [str(a) for a in fill(self.req['keep']['argv'], {'path': str(path), 'role': role, 'slug': self.slug, **self.run})]
        a = time.monotonic()
        # facts the keep command merges into the thing's row (keep_first.py reads KEEP_FIRST_FACTS): how the cut's made_from gets there
        env = {**os.environ, 'KEEP_FIRST_FACTS': json.dumps(facts)} if facts else None
        r = subprocess.run(argv, capture_output=True, text=True, env=env)
        b = time.monotonic()
        size = path.stat().st_size if path.exists() else 0
        self.files.append({'file': path.name, 'role': role, 'bytes': size, 'start_s': round(a - self.t0, 2), 'end_s': round(b - self.t0, 2),
                           'seconds': round(b - a, 2), 'mb_s': round(size / 1e6 / max(b - a, 1e-6), 2), 'exit': r.returncode})
        return path, role, r

    def start(self, path, role='intermediate', facts=None):
        path = Path(path).resolve()
        if path.is_file() and path not in self.started:
            self.started[path] = self.pool.submit(self._one, path, role, facts)

    def _many(self, items, work):
        """keep.many_argv run once for every file left ({list}: a JSON-lines file of {path, role, facts}): one send for all of
        them; returns [(path, role, completed)] with each file's own answer line as its stdout"""
        listing = Path(work) / 'keep-list.jsonl'
        listing.write_text(''.join(json.dumps({'path': str(path), 'role': role, **({'facts': facts} if facts else {})}) + '\n'
                                   for path, role, facts in items))
        argv = [str(a) for a in fill(self.req['keep']['many_argv'], {'list': str(listing), 'slug': self.slug, **self.run})]
        a = time.monotonic()
        r = subprocess.run(argv, capture_output=True, text=True)
        b = time.monotonic()
        answers = {}
        for line in r.stdout.splitlines():
            try:
                got = json.loads(line)
            except ValueError:
                continue
            if isinstance(got, dict) and got.get('path'):
                answers[str(Path(got['path']).resolve())] = got
        out = []
        for path, role, _ in items:
            size = path.stat().st_size if path.exists() else 0
            got = answers.get(str(path))
            self.files.append({'file': path.name, 'role': role, 'bytes': size, 'start_s': round(a - self.t0, 2), 'end_s': round(b - self.t0, 2),
                               'seconds': round(b - a, 2), 'mb_s': round(size / 1e6 / max(b - a, 1e-6), 2), 'exit': r.returncode, 'together': len(items)})
            ok = bool(got and got.get('kept'))
            line = json.dumps(got) if got else (r.stdout + r.stderr).strip()[-400:] or 'no answer for this file'
            out.append((path, role, subprocess.CompletedProcess(argv, 0 if ok else (r.returncode or 1), line + '\n', '')))
        return out

    def made_from(self, work, final, inputs):
        """The made-from fact of this build: its recipe, run and step, tool, the identity of every source recording, and each video the
        run left beside the cut (the intermediates). Each intermediate gets its `.made-from.json` record when the build names its
        recipe and at least one input; one without it stays an original for the scratch road."""
        intermediates = sorted({p.resolve() for p in Path(work).rglob('*') if p.is_file() and p.suffix.lower() in VIDEO} - {Path(final).resolve()})
        fact = {**self.run, 'tool': 'tool:assemble-a-plan-into-a-cut', 'inputs': sorted(set(inputs)),
                'intermediates': [{'file': str(p.relative_to(Path(work).resolve())), 'bytes': p.stat().st_size} for p in intermediates]}
        if fact['inputs'] and self.run.get('recipe'):
            owner = owner_of(self.req)
            for p in intermediates:
                record_made_from(p, self.run['recipe'], [{'identity': i, **({'owner': owner} if owner else {})} for i in fact['inputs']],
                                 fact['tool'], self.run.get('run', ''))
        return fact

    def finish(self, work, final, facts=None, inputs=()):
        """keep the deliverable (with `facts` and its made_from on its row); the other videos left in work are intermediates, recorded in
        made_from and left in the run scratch to drain, not kept; [{path, role, kept}]; a failed keep refuses the cut."""
        final = Path(final).resolve()
        facts = {**(facts or {}), 'made_from': self.made_from(work, final, inputs)}
        left = [(final, 'deliverable')]
        if self.req['keep'].get('many_argv'):
            items = [(p, role, facts if role == 'deliverable' else None) for p, role in left if p.is_file()]
            many = self.pool.submit(self._many, items, work) if items else None
            done = [f.result() for f in self.started.values()] + (many.result() if many else [])
        else:
            for p, role in left:
                self.start(p, role, facts if role == 'deliverable' else None)
            done = [f.result() for f in self.started.values()]
        self.pool.shutdown()
        failed = [(path, role, r) for path, role, r in done if r.returncode]
        if failed:
            raise Refused('; '.join(f'{self.slug}: keeping {path} ({role}) failed ({r.returncode}): {(r.stdout + r.stderr).strip()[-400:]}'
                                    for path, role, r in failed))
        return [{'path': str(path), 'role': role, 'kept': r.stdout.strip().splitlines()[-1] if r.stdout.strip() else ''} for path, role, r in done]


def record_made_from(path, recipe, inputs, tool, run):
    """Write `<name>.made-from.json` beside a video made from recordings Files holds: {recipe, inputs: [{identity, owner?}], tool, run,
    bytes}. The scratch road reads it (ai-command-center .claude/hooks/lib/made_from.py) and drains the file without an upload when
    every input is held; `bytes` ties the record to this file's size, so a replaced file proves nothing."""
    Path(f'{path}.made-from.json').write_text(json.dumps({'recipe': recipe, 'inputs': inputs, 'tool': tool, 'run': run,
                                                           'bytes': Path(path).stat().st_size}, indent=1) + '\n')


def keep_videos(req, slug, work, final):
    """keep the deliverable and every other video left in work, keep.at_once (default 4) at a time, since each keep waits mostly on the
    file store; [{path, role, kept}] in that order; a failed keep refuses the cut"""
    run = made_by_run(req)
    found = sorted({p.resolve() for p in Path(work).rglob('*') if p.is_file() and p.suffix.lower() in VIDEO} - {Path(final).resolve()})
    todo = [*[(p, 'intermediate') for p in found], (Path(final).resolve(), 'deliverable')]

    def one(item):
        path, role = item
        argv = [str(a) for a in fill(req['keep']['argv'], {'path': str(path), 'role': role, 'slug': slug, **run})]
        return path, role, subprocess.run(argv, capture_output=True, text=True)
    with ThreadPoolExecutor(max_workers=max(1, int(req['keep'].get('at_once', 4)))) as pool:
        done = list(pool.map(one, todo))
    failed = [(path, role, r) for path, role, r in done if r.returncode]
    if failed:
        raise Refused('; '.join(f'{slug}: keeping {path} ({role}) failed ({r.returncode}): {(r.stdout + r.stderr).strip()[-400:]}'
                                for path, role, r in failed))
    # a keep that exited 0 must also say what Files now holds: an identity, bare or as {"kept": true, "identity": ...}. One that says
    # nothing, or says kept false, did not read back, and the cut stops by the file's name (Dec 2 2026: a step passing on exit code alone).
    identities, unread = [], []
    for path, role, r in done:
        identity = identity_kept(r.stdout)
        (identities if identity else unread).append(identity or f'{path} ({role}): {(r.stdout + r.stderr).strip()[-200:] or "no output"}')
    if unread:
        raise Refused(f'{slug}: the keep of {len(unread)} video(s) exited 0 but named no identity Files read back: ' + '; '.join(unread))
    return [{'path': str(path), 'role': role, 'kept': identity} for (path, role, _), identity in zip(done, identities)]


def identity_kept(output):
    """the identity a keep command's last line names (bare, or the JSON line keep_first.py prints with kept true), else None"""
    import json
    import re
    lines = (output or '').strip().splitlines()
    if not lines:
        return None
    last = lines[-1].strip()
    if re.fullmatch(r'1f:[0-9a-f]{64}', last):
        return last
    try:
        answer = json.loads(last)
    except ValueError:
        return None
    ident = answer.get('identity') if isinstance(answer, dict) and answer.get('kept') is True else None
    return ident if isinstance(ident, str) and re.fullmatch(r'1f:[0-9a-f]{64}', ident) else None
