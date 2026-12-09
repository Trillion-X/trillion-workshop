"""Tests for measure_a_cut.py's checker report (--checker-report) and its check pins (pins): the shape a gate takes, a failed check as a FAIL with its
value, limit and time, a check that did not run as data.not_measured, and a pin that holds still until a check's definition, its rows or the measure changes.
These make no word timer run (loudness, true peak and probe need none). Run: python3 -m unittest test_measure_checker_report"""
import contextlib
import copy
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))

import measure_a_cut  # noqa: E402
from test_measure_a_cut import made_cut  # noqa: E402

ROWS = {'loudness': {'integrated_lufs': -16, 'tolerance_lu': 1, 'true_peak_max_db': -1}, 'words': {'max': 3}}
CHECKS = [
    {'id': 'loudness', 'measure': 'loudness_lufs', 'within': [{'row': 'loudness.integrated_lufs'}, {'row': 'loudness.tolerance_lu'}]},
    {'id': 'true-peak', 'measure': 'true_peak_db', 'at_most': {'row': 'loudness.true_peak_max_db'}},
    {'id': 'height', 'measure': 'probe', 'field': 'height', 'equals': 1920},
    {'id': 'width', 'measure': 'probe', 'field': 'width', 'equals': 1},
    {'id': 'no-limit', 'measure': 'probe', 'field': 'fps', 'at_least': {'row': 'loudness.nope'}},
    {'id': 'words', 'measure': 'words_vs_script', 'at_most': {'row': 'words.max'}},
]


def run_cli(*argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = measure_a_cut.main(list(argv))
    return code, out.getvalue(), err.getvalue()


class CheckerReport(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        cls.cut = made_cut(cls.folder)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def request(self, checks=None, rows=None, name='request.json', **extra):
        req = self.folder / name
        req.write_text(json.dumps({'cut': str(self.cut), 'rows': rows or ROWS, 'checks': checks or CHECKS, **extra}))
        return req

    def pins(self, req):
        code, out, err = run_cli('pins', '--request', str(req))
        self.assertEqual((code, err), (0, ''))
        self.assertEqual(len(out.strip().splitlines()), 1, 'one JSON line')
        return json.loads(out)

    def test_the_report_has_the_shape_a_gate_takes(self):
        req = self.request()
        report = self.folder / 'report.json'
        code, out, _ = run_cli('--request', str(req), '--checker-report', str(report), '--work', str(self.folder / 'w1'))
        self.assertEqual(code, 0)
        self.assertIn('"result"', out.strip().splitlines()[-1], 'the result line is still printed')
        body = json.loads(report.read_text())
        meta = body.pop('_check')
        self.assertFalse(meta['config_overridden'])
        self.assertEqual(set(body), {str(self.cut.resolve())}, 'the report is keyed by the real path of the cut')
        results = body[str(self.cut.resolve())]
        self.assertEqual(set(results), {c['id'] for c in CHECKS}, 'one entry per check')
        self.assertEqual(meta['check_pins'], self.pins(req), 'the pins in the report are the pins command\'s')
        for findings in results.values():
            for f in findings:
                self.assertIn(f['status'], ('FAIL', 'WARN', 'INFO'))
                self.assertIsInstance(f['message'], str)

    def test_a_failed_check_is_a_fail_with_its_value_and_limit_a_passed_one_a_note_a_check_not_run_not_measured(self):
        req = self.request()
        report = self.folder / 'report2.json'
        run_cli('--request', str(req), '--checker-report', str(report), '--work', str(self.folder / 'w2'))
        results = json.loads(report.read_text())[str(self.cut.resolve())]
        self.assertEqual([f['status'] for f in results['height']], ['INFO'], 'a passed check is a note')
        self.assertEqual(results['height'][0]['data']['value'], 1920)
        fail = results['width'][0]
        self.assertEqual(fail['status'], 'FAIL')
        self.assertEqual((fail['data']['value'], fail['data']['limit'], fail['data']['relation']), (1080, 1, 'equals'))
        self.assertIn('1080', fail['message'])
        self.assertIn('equal to 1', fail['message'])
        gone = results['no-limit'][0]
        self.assertEqual(gone['status'], 'WARN')
        self.assertTrue(gone['data']['not_measured'])
        self.assertIn('rows has no loudness.nope', gone['data']['why'])
        self.assertNotIn('FAIL', [f['status'] for f in results['no-limit']], 'a check that did not run is never a pass or a fail')
        self.assertTrue(results['words'][0]['data']['not_measured'], 'words never timed (no script) are not measured, not passed')

    def test_a_failed_check_carries_where_in_the_cut_it_failed(self):
        result = {'checks': [
            {'id': 'captions', 'measure': 'caption_sync', 'value': 2, 'relation': 'at_most', 'limit': 0, 'passed': False,
             'detail': {'problems': [{'group': 'cap#0', 'at': 0.4, 'problem': 'shows 0.3 s late'}, {'group': 'cap#1', 'at': 2.6, 'problem': 'no caption'}]}},
            {'id': 'gaps', 'measure': 'frame_gaps', 'value': 1, 'relation': 'at_most', 'limit': 0, 'passed': False, 'detail': {'gaps': [[3.5, 0.2]]}},
            {'id': 'silence', 'measure': 'longest_silence_s', 'value': 1.5, 'relation': 'at_most', 'limit': 1, 'passed': False,
             'detail': {'runs': [[1.0, 1.5], [0.1, 0.2]]}},
            {'id': 'breath', 'measure': 'breath_s', 'value': 0.1, 'relation': 'at_least', 'limit': 0.3, 'passed': False,
             'detail': {'gaps': [[1, 0.5, [1.0, 1.5]], [2, 0.1, [2.0, 2.1]]]}},
            {'id': 'overlay', 'measure': 'overlay_seconds', 'value': None, 'relation': 'at_least', 'limit': 1, 'passed': True,
             'empty_set': 'nothing of this kind in the cut: met, with nothing to measure'},
            {'id': 'unread', 'measure': 'caption_sync', 'value': None, 'relation': 'at_most', 'limit': 0, 'passed': None,
             'not_run': 'no overlay spec was handed, so what the cut holds on screen was not read'}]}
        body = measure_a_cut.checker_report({'cut': 'https://example.test/cut.mp4'}, result, {c['id']: 'p-' + c['id'] for c in result['checks']})
        found = body['https://example.test/cut.mp4']
        self.assertEqual([(f['status'], f.get('t')) for f in found['captions']], [('FAIL', 0.4), ('FAIL', 0.4), ('FAIL', 2.6)])
        self.assertEqual((found['gaps'][0]['t'], found['gaps'][0]['t_end']), (3.5, 3.7))
        self.assertEqual((found['silence'][0]['t'], found['silence'][0]['t_end']), (1.0, 2.5))
        self.assertEqual((found['breath'][0]['t'], found['breath'][0]['t_end']), (2.0, 2.1), 'the shortest breath is where it is')
        self.assertEqual((found['overlay'][0]['status'], found['overlay'][0]['data'].get('empty_set')), ('INFO', True),
                         'an empty set is met, as the gate reads data.empty_set')
        self.assertEqual((found['unread'][0]['status'], found['unread'][0]['data']['not_measured']), ('WARN', True))
        self.assertEqual(body['_check']['check_pins']['breath'], 'p-breath')

    def test_a_pin_is_stable_and_one_per_check(self):
        a, b = self.pins(self.request()), self.pins(self.request(name='again.json'))
        self.assertEqual(a, b)
        self.assertEqual(set(a), {c['id'] for c in CHECKS})
        self.assertEqual(len(set(a.values())), len(a), 'each check has its own pin')
        for pin in a.values():
            self.assertRegex(pin, r'^[0-9a-f]{64}$')

    def test_a_pin_does_not_depend_on_the_cut_or_the_key_order(self):
        base = self.pins(self.request())
        reordered = [dict(reversed(list(c.items()))) for c in CHECKS]
        self.assertEqual(self.pins(self.request(checks=reordered, name='reordered.json', cut='another.mp4')), base)

    def test_a_changed_limit_changes_that_checks_pin_only(self):
        base = self.pins(self.request())
        rows = copy.deepcopy(ROWS)
        rows['loudness']['true_peak_max_db'] = -2          # the limit lives in a row
        by_row = self.pins(self.request(rows=rows, name='row.json'))
        self.assertEqual({k for k in base if base[k] != by_row[k]}, {'true-peak'})
        checks = copy.deepcopy(CHECKS)
        checks[2]['equals'] = 1921                          # the limit is written in the check
        by_check = self.pins(self.request(checks=checks, name='check.json'))
        self.assertEqual({k for k in base if base[k] != by_check[k]}, {'height'})

    def test_a_check_that_hears_the_cut_changes_with_the_word_timer_and_one_that_does_not_does_not(self):
        base = self.pins(self.request())
        timed = self.pins(self.request(word_timer={'model': 'other-model'}, name='timer.json'))
        self.assertEqual({k for k in base if base[k] != timed[k]}, {'words'})

    def test_a_changed_measure_changes_every_pin(self):
        base = self.pins(self.request())
        real = Path(measure_a_cut.__file__)
        fake = self.folder / 'measure_a_cut.py'
        fake.write_bytes(real.read_bytes() + b'\n# a changed measure\n')
        saved = measure_a_cut.__file__
        measure_a_cut.__file__ = str(fake)
        try:
            changed = self.pins(self.request(name='measure.json'))
        finally:
            measure_a_cut.__file__ = saved
        self.assertTrue(all(base[k] != changed[k] for k in base))

    def test_pins_measure_nothing_and_refuse_a_request_it_cannot_pin(self):
        gone = self.folder / 'gone.json'
        gone.write_text(json.dumps({'cut': str(self.folder / 'no-such.mp4'), 'checks': [CHECKS[1]], 'rows': ROWS}))
        self.assertEqual(self.pins(gone).keys(), {'true-peak'}, 'no cut is opened')
        both = self.request(checks=[CHECKS[1], CHECKS[1]], name='twice.json')
        code, out, err = run_cli('pins', '--request', str(both))
        self.assertEqual((code, out), (2, ''))
        self.assertIn('two checks are named', err)
        none = self.folder / 'none.json'
        none.write_text(json.dumps({'checks': []}))
        self.assertEqual(run_cli('pins', '--request', str(none))[0], 2)

    def test_a_cut_it_cannot_open_writes_no_report(self):
        req = self.folder / 'missing-cut.json'
        req.write_text(json.dumps({'cut': str(self.folder / 'no-such.mp4'), 'rows': ROWS, 'checks': [CHECKS[1]]}))
        report = self.folder / 'none.json'
        code, out, _ = run_cli('--request', str(req), '--checker-report', str(report))
        self.assertEqual(code, 2)
        self.assertFalse(report.exists())


if __name__ == '__main__':
    unittest.main()
