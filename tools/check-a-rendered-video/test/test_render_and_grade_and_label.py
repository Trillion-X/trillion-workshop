"""Four rules of the owner's, measured by measure_a_cut.py from what a run and an edit kept:
  grade_rule:a-short-renders-in-minutes            render_seconds_per_second  (a run's timings.jsonl against the piece's length)
  grade_rule:the-grade-is-an-operation-of-the-recipe  grade_files_not_held_by_identity  (the edit's grade files)
  grade_rule:an-edit-opens-in-any-editor-as-its-tracks  edit_opens_as_tracks  (its OpenTimelineIO export read back; test_edit_tracks.py)
  grade_rule:a-series-label-is-a-few-words         text_on_screen label  (the label's words, with the row's `must` expression)
Each has its known bad case (the owner's own, with its date) and a good one. Run: python3 test/run_tests.py test_render_and_grade_and_label.py"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))

import on_screen_text  # noqa: E402
import render_and_grade  # noqa: E402

LUT = '1f:' + 'd' * 64
IDENTITY = r'1f:[0-9a-f]{64}'
RENDER = r'tool-step tool:render-an-edit'
# the row's expression: a label naming a part number is at most four words besides "Part N" (six words in all)
FEW_WORDS = {'when': r'\bpart\s+(\d+|[xn])\b', 'must': r'(?!(?:\S+\s+){6})\S.*'}


def phase(what, ms):
    return {'at': '2026-12-09T20:00:00.000Z', 'kind': 'phase', 'ms': ms, 'what': what}


class RenderTime(unittest.TestCase):
    """the forehand short of Dec 9 2026: 32 s of 4k that took far beyond three minutes; 160 s for 32 s (5 for each) is in minutes"""
    def test_the_known_bad_render_is_over_the_limit(self):
        rows = [phase('load', 1500), phase(RENDER, 410_000), phase('keep-run-row', 160)]
        value, detail = render_and_grade.render_seconds_per_second({'phase': RENDER}, rows, 32.0)
        self.assertEqual(value, 12.812)
        self.assertGreater(value, 6)
        self.assertEqual(detail['render_s'], 410.0)

    def test_two_minutes_forty_for_thirty_two_seconds_is_within_it(self):
        value, _ = render_and_grade.render_seconds_per_second({'phase': RENDER}, [phase(RENDER, 160_000)], 32.0)
        self.assertEqual(value, 5.0)

    def test_every_matching_phase_of_the_run_is_the_render(self):
        rows = [phase(RENDER, 90_000), phase('approval', 1), phase(RENDER, 70_000)]
        self.assertEqual(render_and_grade.render_seconds_per_second({'phase': RENDER}, rows, 32.0)[0], 5.0)

    def test_a_run_that_timed_no_render_is_refused_never_read_as_zero(self):
        with self.assertRaises(render_and_grade.Unmeasurable) as caught:
            render_and_grade.render_seconds_per_second({'phase': RENDER}, [phase('load', 1500)], 32.0)
        self.assertIn('no phase matching', str(caught.exception))

    def test_a_piece_with_no_length_is_refused(self):
        with self.assertRaises(render_and_grade.Unmeasurable):
            render_and_grade.render_seconds_per_second({'phase': RENDER}, [phase(RENDER, 1000)], 0)

    def test_a_step_that_keeps_its_own_timing_is_read_by_its_id_and_the_engine_phase_line_is_not(self):
        """workflow:make-one-piece-checks checks#version-preview writes {kind: program, step, timing_ms} (Dec 12 2026)"""
        rows = [{'kind': 'program', 'step': 'checks#version-preview', 'timing_ms': 16_000}, phase('tool-step python3', 99_000), {'kind': 'program', 'step': 'edit#keep', 'timing_ms': 5}]
        value, detail = render_and_grade.render_seconds_per_second({'step': 'checks#version-preview'}, rows, 32.0)
        self.assertEqual((value, detail['lines']), (0.5, 1))
        with self.assertRaises(render_and_grade.Unmeasurable) as caught:
            render_and_grade.render_seconds_per_second({'step': 'checks#version-preview'}, [phase('tool-step python3', 99_000)], 32.0)
        self.assertIn('writes none', str(caught.exception))
        with self.assertRaises(render_and_grade.Unmeasurable):
            render_and_grade.render_seconds_per_second({'step': 'a', 'phase': 'b'}, rows, 32.0)
        with self.assertRaises(render_and_grade.Unmeasurable):
            render_and_grade.render_seconds_per_second({}, rows, 32.0)

    def test_the_run_file_is_read_line_by_line_and_a_broken_line_is_named(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'timings.jsonl'
            path.write_text('\n'.join(json.dumps(r) for r in [phase('load', 5), phase(RENDER, 8000)]) + '\n')
            self.assertEqual(len(render_and_grade.timing_rows(str(path))), 2)
            path.write_text('{"kind":"phase"}\nnot json\n')
            with self.assertRaises(render_and_grade.Unmeasurable) as caught:
                render_and_grade.timing_rows(str(path))
            self.assertIn('line 2', str(caught.exception))


class GradeFiles(unittest.TestCase):
    """the forehand export of Dec 9 2026 that stopped: could not find the colour-grade file"""
    def test_the_known_bad_edit_opens_a_grade_file_by_a_path(self):
        edit = {'spine': {'segments': [{'id': '01', 'grade': 'format=gbrp16le,lut3d=file=/Users/someone/grades/forehand.cube'}]}}
        count, detail = render_and_grade.grade_files({'identity': IDENTITY}, edit)
        self.assertEqual(count, 1)
        self.assertEqual(detail['not_held_by_identity'][0]['at'], 'spine.segments[0].grade')
        self.assertEqual(detail['not_held_by_identity'][0]['opens'], '/Users/someone/grades/forehand.cube')

    def test_a_placeholder_with_a_reference_by_identity_is_held(self):
        edit = {'spine': {'segments': [{'id': '01', 'grade': 'lut3d=file=${LUT}', 'grade_lut_ref': LUT}]}}
        self.assertEqual(render_and_grade.grade_files({'identity': IDENTITY}, edit)[0], 0)

    def test_a_grade_operation_names_its_lut_by_identity(self):
        good = {'grade': {'lut': LUT, 'intensity': 0.8, 'spans': [[0, 12]]}}
        bad = {'grade': {'lut': 'forehand.cube', 'intensity': 0.8}}
        self.assertEqual(render_and_grade.grade_files({'identity': IDENTITY}, good)[0], 0)
        self.assertEqual(render_and_grade.grade_files({'identity': IDENTITY}, bad)[0], 1)

    def test_a_placeholder_with_no_reference_or_a_reference_that_is_a_path_is_not_held(self):
        for node in ({'grade': 'lut3d=file=${LUT}'}, {'grade': 'lut3d=file=${LUT}', 'grade_lut_ref': '/tmp/x.cube'}):
            self.assertEqual(render_and_grade.grade_files({'identity': IDENTITY}, {'spine': {'segments': [node]}})[0], 1)

    def test_a_grade_without_a_file_and_a_cell_grade_inside_a_split_are_read(self):
        edit = {'spine': {'segments': [{'id': '01', 'grade': 'eq=contrast=1.1'},
                                       {'id': '02', 'kind': 'split', 'sources': [{'transform': {'grade': 'lut3d=file=/tmp/cell.cube'}}]}]}}
        count, detail = render_and_grade.grade_files({'identity': IDENTITY}, edit)
        self.assertEqual((count, detail['grade_files']), (1, 1))
        self.assertIn('transform.grade', detail['not_held_by_identity'][0]['at'])

    def test_quoted_paths_and_a_lut_given_without_file_equals_are_found(self):
        for chain in ("lut3d='/a b/c.cube'", 'lut3d="/a b/c.cube":interp=tetrahedral', 'lut3d=/a/b.cube'):
            self.assertEqual(render_and_grade.grade_files({'identity': IDENTITY}, {'grade': chain})[0], 1, chain)

    def test_a_grade_named_by_a_name_the_version_file_map_holds_is_held(self):
        """the accepted Part 3 head (Dec 12 2026): eight relative cube names, each held by identity in its file map"""
        chain = 'format=gbrp16le,lut3d=file=sony-slog3-to-709.cube,lut3d=file=grade/jibran-base-stack/01-basic.cube'
        edit = {'spine': {'segments': [{'id': 'a', 'grade': chain}]}}
        files = {'sony-slog3-to-709.cube': '1f:' + '1' * 64, 'grade/jibran-base-stack/01-basic.cube': '1f:' + '2' * 64}
        self.assertEqual(render_and_grade.grade_files({'identity': IDENTITY}, edit, files)[0], 0)
        self.assertEqual(render_and_grade.grade_files({'identity': IDENTITY}, edit)[0], 2)
        count, detail = render_and_grade.grade_files({'identity': IDENTITY}, edit, {'sony-slog3-to-709.cube': '1f:' + '1' * 64})
        self.assertEqual((count, detail['not_held_by_identity'][0]['opens']), (1, 'grade/jibran-base-stack/01-basic.cube'))


class SeriesLabel(unittest.TestCase):
    """the forehand short of Dec 4 2026: the "Part x" series title ran to a full sentence"""
    def judged(self, text):
        return on_screen_text.judge({'label': FEW_WORDS}, [{'from': 'spec', 'text': text, 'at': 0, 'out': 9, 'speech': False}])

    def test_the_known_bad_label_that_tells_the_whole_piece_is_refused(self):
        self.assertEqual(len(self.judged('How To Hit The Most Effortless Forehand Of Your Life Part 3')), 1)

    def test_a_few_words_and_the_part_number_pass(self):
        for text in ('Effortless Forehands, Part 3', 'Part 3', 'Effortless Forehands Part 12', 'One Two Three Four Part 3'):
            self.assertEqual(self.judged(text), [], text)

    def test_five_words_besides_the_part_number_are_refused(self):
        self.assertEqual(len(self.judged('One Two Three Four Five Part 3')), 1)

    def test_a_line_that_is_not_a_label_is_not_judged(self):
        self.assertEqual(self.judged('The best part of a forehand is how little you do at contact'), [])


class ThroughMeasureACut(unittest.TestCase):
    """the two measures as measure_a_cut.py runs them from a request: its timings and its edit"""
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(HERE))
        import test_measure_a_cut  # noqa: E402 (its made cut, 3.5 s, and its runner with the stand-in word timer)
        cls.helpers = test_measure_a_cut
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        cls.cut = test_measure_a_cut.made_cut(cls.folder)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def measured(self, name, checks, **extra):
        req = self.folder / f'{name}.json'
        req.write_text(json.dumps({'cut': str(self.cut), 'checks': checks, **extra}))
        code, result = self.helpers.run(req, self.folder / name)
        return {c['id']: c for c in result['checks']}

    def test_render_time_is_the_run_s_render_over_the_cut_s_length(self):
        checks = [{'id': 'render', 'measure': 'render_seconds_per_second', 'phase': RENDER, 'at_most': 6}]
        good = self.measured('good-render', checks, timings=[phase(RENDER, 17_500)])['render']
        bad = self.measured('bad-render', checks, timings=[phase(RENDER, 42_000)])['render']
        self.assertEqual((good['value'], good['passed']), (5.0, True))
        self.assertEqual((bad['value'], bad['passed']), (12.0, False))

    def test_a_request_with_no_timings_or_no_render_phase_is_not_run_naming_why(self):
        checks = [{'id': 'render', 'measure': 'render_seconds_per_second', 'phase': RENDER, 'at_most': 6}]
        none = self.measured('no-timings', checks)['render']
        self.assertIsNone(none['passed'])
        self.assertIn('timings', none['not_run'])
        other = self.measured('no-phase', checks, timings=[phase('load', 100)])['render']
        self.assertIsNone(other['passed'])
        self.assertIn('no phase matching', other['not_run'])

    def test_the_edit_s_grade_files_are_counted(self):
        checks = [{'id': 'grade', 'measure': 'grade_files_not_held_by_identity', 'identity': IDENTITY, 'at_most': 0}]
        bad = {'spine': {'segments': [{'id': '01', 'grade': 'lut3d=file=/Users/someone/forehand.cube'}]}}
        good = {'spine': {'segments': [{'id': '01', 'grade': 'lut3d=file=${LUT}', 'grade_lut_ref': LUT}]}}
        named = {'spine': {'segments': [{'id': '01', 'grade': 'lut3d=file=grade/look.cube'}]}}
        self.assertEqual(self.measured('named-grade', checks, edit=named)['grade']['passed'], False)
        self.assertEqual(self.measured('mapped-grade', checks, edit=named, files={'grade/look.cube': LUT})['grade']['passed'], True)
        self.assertEqual(self.measured('bad-grade', checks, edit=bad)['grade']['passed'], False)
        self.assertEqual(self.measured('good-grade', checks, edit=good)['grade']['passed'], True)
        self.assertIsNone(self.measured('no-edit', checks)['grade']['passed'])

    def test_the_file_map_the_player_wrote_beside_the_edit_is_read_when_the_request_gives_none(self):
        """the player writes <preview>.edit.json and <preview>.files.json together; the check's request names the edit path only"""
        edit = self.folder / 'v.mp4.edit.json'
        edit.write_text(json.dumps({'spine': {'segments': [{'id': '01', 'grade': 'lut3d=file=grade/look.cube'}]}}))
        checks = [{'id': 'grade', 'measure': 'grade_files_not_held_by_identity', 'identity': IDENTITY, 'at_most': 0}]
        self.assertEqual(self.measured('no-files', checks, edit=str(edit))['grade']['passed'], False)
        (self.folder / 'v.mp4.files.json').write_text(json.dumps({'grade/look.cube': str(self.folder / 'cache' / 'look.cube')}))
        self.assertEqual(self.measured('beside-files', checks, edit=str(edit))['grade']['passed'], True)

    def test_an_edit_that_exports_to_its_tracks_is_met_and_a_missing_export_is_not(self):
        import test_edit_tracks
        checks = [{'id': 'tracks', 'measure': 'edit_opens_as_tracks', 'at_most': 0}]
        self.assertEqual(self.measured('tracks-good', checks, edit=test_edit_tracks.edit())['tracks']['passed'], True)
        missing = [{'id': 'tracks', 'measure': 'edit_opens_as_tracks', 'export': str(self.folder / 'none.otio'), 'at_most': 0}]
        bad = self.measured('tracks-bad', missing, edit=test_edit_tracks.edit())['tracks']
        self.assertEqual((bad['value'], bad['passed']), (1, False))
        self.assertIsNone(self.measured('tracks-none', checks)['tracks']['passed'])


if __name__ == '__main__':
    unittest.main()
