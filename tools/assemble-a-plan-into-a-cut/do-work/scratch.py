"""Edit-step runs write only inside their own run scratch, and keep every video they make before it drains.

The request names `scratch`, a folder made for this run (the person's tooling makes it and reclaims it when the run ends). Every
folder or file the tool writes (folders.work, folders.seen, folders.specs, folders.holds_log, a reel's work, out and index) must lie
inside it; anything else is refused before a process starts, naming the field. The request's `keep` row ({"argv": [...]}, filled with
{"fill": "path"}, {"fill": "role"} and {"fill": "slug"}) keeps one file in the person's own file store: the tool runs it for the
finished cut (role deliverable) and for every other video the run left in the work folder (role intermediate) and refuses the cut when
a keep fails, so nothing a run made is lost when the scratch drains.
"""
import subprocess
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


def keep_videos(req, slug, work, final):
    """keep the deliverable and every other video left in work; [{path, role, kept}]; a failed keep refuses the cut"""
    found = sorted({p.resolve() for p in Path(work).rglob('*') if p.is_file() and p.suffix.lower() in VIDEO} - {Path(final).resolve()})
    kept = []
    for path, role in [*[(p, 'intermediate') for p in found], (Path(final).resolve(), 'deliverable')]:
        argv = [str(a) for a in fill(req['keep']['argv'], {'path': str(path), 'role': role, 'slug': slug})]
        r = subprocess.run(argv, capture_output=True, text=True)
        if r.returncode:
            raise Refused(f'{slug}: keeping {path} ({role}) failed ({r.returncode}): {(r.stdout + r.stderr).strip()[-400:]}')
        kept.append({'path': str(path), 'role': role, 'kept': r.stdout.strip().splitlines()[-1] if r.stdout.strip() else ''})
    return kept
