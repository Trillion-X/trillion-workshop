"""The checks stamp of one video: which bytes were measured, by which checks run, and whether every check passed.

A stamp names the video by its Files identity (1f:<BLAKE3 of its bytes>, read before the checks and again after them) and the
run by `checks_run`, the BLAKE3 identity of the run's canonical record: the video identity, the limits' identity, every check's
pin and every finding. `passed` is true only when the run was complete (every check of the person's limits was selected, no
--only), the bytes did not change while they were measured, and the verdict is PASS (no FAIL and no WARN: a check that could
not measure is not a pass). A video is shown to a person only with a passing stamp whose `of` is that video's own identity
(standing_rule:only-a-checked-cut-is-shown): a file made or changed any other way has another identity, and no stamp.
Whoever keeps the stamp records it on the video's own row; this tool only makes it (it writes to no database)."""
import json

from . import config, pins

VERSION = 'checks-stamp/1'


def identity_of(path):
    """1f:<BLAKE3 hex> of the file's bytes, read in 8 MiB pieces."""
    try:
        import blake3
    except ImportError:
        import subprocess
        out = subprocess.run(['b3sum', '--no-names', path], capture_output=True, text=True, check=True).stdout.split()
        return '1f:' + out[0]
    h = blake3.blake3()
    with open(path, 'rb') as handle:
        for piece in iter(lambda: handle.read(8 << 20), b''):
            h.update(piece)
    return '1f:' + h.hexdigest()


def make(before, after, cfg, results, skipped, verdicts, complete, stage=None):
    """The stamp of one checks run: before/after are the video's identity read before and after the checks; stage is the --stage the
    run was limited to (preview: the checks a preview is measured by; final: the delivered cut's), None for every check."""
    record = {'version': VERSION, 'video': before, 'stage': stage, 'limits_blake3': config.fingerprint(cfg), 'check_pins': pins.check_pins(cfg),
              'findings': {k: [f.__dict__ for f in v] for k, v in sorted(results.items())}, 'not_measured': skipped}
    run = '1f:' + config.blake3_hex(json.dumps(record, sort_keys=True, separators=(',', ':'), ensure_ascii=False, default=str).encode())
    verdict = 'FAIL' if 'FAIL' in verdicts.values() else 'WARN' if 'WARN' in verdicts.values() else 'PASS' if verdicts else 'NOT_MEASURED'
    unchanged = before == after
    return {'version': VERSION, 'of': before, 'checks_run': run, 'limits_blake3': record['limits_blake3'], 'checks': sorted(results), 'stage': stage,
            'complete': complete, 'bytes_unchanged': unchanged, 'verdict': verdict, 'passed': complete and unchanged and verdict == 'PASS',
            'failed': sorted(k for k, v in verdicts.items() if v == 'FAIL'), 'warned': sorted(k for k, v in verdicts.items() if v == 'WARN'),
            'not_measured': skipped}
