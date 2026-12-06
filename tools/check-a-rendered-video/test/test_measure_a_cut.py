"""Tests for measure_a_cut.py on a made-up cut: 1 s of tone, 1.5 s of silence, 1 s of tone, at 1080x1920 and 30 fps, with given word
times, a two-segment timeline and an overlay spec. Run: python3 -m unittest test_measure_a_cut"""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))

import measure_a_cut  # noqa: E402

STAND_IN = HERE / 'fixtures' / 'stand_in_word_timer.py'
WORDS = {'bounds': {'by': 'sound', 'floor_db': -50}, 'words': [{'text': 'alpha', 'start': 0.1, 'end': 0.5}, {'text': 'bravo', 'start': 0.5, 'end': 0.9},
                   {'text': 'going', 'start': 2.6, 'end': 2.8}, {'text': 'to', 'start': 2.8, 'end': 3.0}, {'text': 'charlie', 'start': 3.0, 'end': 3.4}]}
TIMELINE = [{'seg': 0, 'kind': 'a', 'text': 'alpha bravo', 'start': 0.0, 'dur': 2.5}, {'seg': 1, 'kind': 'b', 'text': 'gonna charlie', 'start': 2.5, 'dur': 1.0}]
SPEC = {'events': [
    {'type': 'pill', 'id': 'chip', 'pos': [65, 300], 'height': 78, 'at': 0.15, 'out': 3.0},
    {'type': 'boxed_words', 'id': 'cap', 'text': 'alpha bravo, going to charlie', 'times': [0.1, 0.5, 2.6, 2.8, 3.0],
     'group': {'max_words': 4, 'break_after': '.,?'}, 'out': 3.5, 'bottom': 1232, 'height': 104}]}
ROWS = {'loudness': {'integrated_lufs': -16, 'tolerance_lu': 1, 'true_peak_max_db': -1, 'silence_below_db': -50, 'max_silence_s': 1},
        'piece': {'breath': {'min_value': '0.3'}, 'stretch': {'max_value': None}},
        'zone': {'safe': {'rect_px': {'x0': 65, 'x1': 888, 'y0': 288, 'y1': 1248}}}}
BOXES = {'pill': {'left': 'pos_x', 'top': 'pos_y - height / 2', 'bottom': 'pos_y + height / 2'},
         'boxed_words': {'top': 'bottom - height', 'bottom': 'bottom'}}


def made_cut(folder):
    cut = folder / 'cut.mp4'
    subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=3.5',
                    '-f', 'lavfi', '-i', 'sine=f=440:d=1,apad=pad_dur=1.5[a];sine=f=660:d=1[b];[a][b]concat=n=2:v=0:a=1',
                    '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', str(cut)], check=True)
    return cut


def run(req, work):
    """the program's exit code and result, its word timer a stand-in that writes WORDS (the real one is audio-transcription's)"""
    out = io.StringIO()
    words = Path(work).parent / 'stand-in-words.json'
    words.write_text(json.dumps(WORDS))
    os.environ['STAND_IN_WORDS'] = str(words)
    saved = measure_a_cut.WORDTIME
    measure_a_cut.WORDTIME = STAND_IN
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = measure_a_cut.main(['--request', str(req), '--work', str(work)])
    finally:
        measure_a_cut.WORDTIME = saved
    return code, json.loads(out.getvalue().strip().splitlines()[-1])['result']


class MeasureACut(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        cls.cut = made_cut(cls.folder)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def request(self, checks, **extra):
        req = self.folder / 'request.json'
        req.write_text(json.dumps({'cut': str(self.cut), 'timeline': TIMELINE, 'spec': SPEC, 'rows': ROWS,
                                   'spoken_forms': {'going to': 'gonna'}, 'checks': checks, **extra}))
        return req

    def test_every_measure_is_answered_with_its_number_and_its_limit_from_the_rows(self):
        checks = [
            {'id': 'peak', 'measure': 'true_peak_db', 'at_most': {'row': 'loudness.true_peak_max_db'}},
            {'id': 'silence', 'measure': 'longest_silence_s', 'below_db': {'row': 'loudness.silence_below_db'}, 'at_most': {'row': 'loudness.max_silence_s'}},
            {'id': 'breath', 'measure': 'breath_s', 'at_least': {'row': 'piece.breath.min_value'}},
            {'id': 'breath-words', 'measure': 'breath_s', 'by': 'words', 'at_least': {'row': 'piece.breath.min_value'}},
            {'id': 'stretch', 'measure': 'longest_pause_s', 'at_most': {'row': 'piece.stretch.max_value'}},
            {'id': 'words', 'measure': 'words_vs_script', 'at_most': 0},
            {'id': 'overlays', 'measure': 'overlay_seconds', 'at_least': 1.0},
            {'id': 'read-overlays', 'measure': 'overlay_seconds', 'follows_speech': False, 'at_least': 1.0},
            {'id': 'captions', 'measure': 'caption_sync', 'at_most': 0},
            {'id': 'zone', 'measure': 'inside_zone', 'zone': {'row': 'zone.safe.rect_px'}, 'boxes': BOXES, 'at_most': 0},
            {'id': 'height', 'measure': 'probe', 'field': 'height', 'equals': 1920},
            {'id': 'fps', 'measure': 'probe', 'field': 'fps', 'equals': 30},
            {'id': 'gaps', 'measure': 'frame_gaps', 'at_most': 0},
        ]
        code, r = run(self.request(checks), self.folder / 'w1')
        got = {c['id']: c for c in r['checks']}
        self.assertEqual(code, 0, 'it measured, so it exits 0 though checks failed')
        self.assertFalse(r['passed'])
        self.assertEqual(got['breath-words']['detail']['edges'], {'by': 'sound', 'floor_db': -50})
        self.assertGreater(got['peak']['value'], -25)
        self.assertAlmostEqual(got['silence']['value'], 1.5, delta=0.1)
        self.assertFalse(got['silence']['passed'])
        self.assertAlmostEqual(got['breath']['value'], 1.5, delta=0.05, msg='by sound: the quiet run that holds the join')
        self.assertEqual((got['breath']['limit'], got['breath']['passed'], got['breath']['detail']['by']), (0.3, True, 'sound'))
        self.assertEqual(got['breath']['detail']['room_tone']['from'], 'levels outside the words heard')
        self.assertLess(got['breath']['detail']['below_db'], -60, 'the threshold is the cut\'s own room tone plus a margin')
        self.assertEqual((got['breath-words']['value'], got['breath-words']['detail']['by']), (1.7, 'words (fallback)'))
        self.assertIsNone(got['stretch']['passed'])
        self.assertIn('no limit set', got['stretch']['not_run'])
        self.assertEqual((got['words']['value'], got['words']['passed']), (0, True))
        self.assertEqual(got['overlays']['value'], 0.9)
        self.assertEqual(got['overlays']['detail']['overlays'], 3)
        self.assertEqual(got['overlays']['detail']['unmarked'], ['cap'])
        self.assertEqual((got['read-overlays']['value'], got['read-overlays']['detail']['overlays']), (2.85, 1), 'the pill only')
        self.assertEqual((got['captions']['value'], got['captions']['passed'], got['captions']['detail']['groups']), (0, True, 2))
        self.assertEqual(r['not_run'], ['stretch'])
        self.assertEqual(got['words']['detail']['model'], measure_a_cut.DEFAULT_MODEL)
        self.assertEqual(got['zone']['value'], 1)
        self.assertEqual(got['zone']['detail']['outside'][0]['id'], 'chip')
        self.assertEqual(got['zone']['detail']['outside'][0]['sides'], ['top'])
        self.assertTrue(got['height']['passed'] and got['fps']['passed'])
        self.assertEqual((got['gaps']['value'], got['gaps']['detail']['frames'], got['gaps']['passed']), (0, 105, True))

    def test_a_missing_word_is_counted_and_named(self):
        code, r = run(self.request([{'id': 'words', 'measure': 'words_vs_script', 'at_most': 0}], timeline=None,
                                   script=['alpha bravo delta gonna charlie']), self.folder / 'w2')
        c = r['checks'][0]
        self.assertEqual((code, c['value'], c['detail']['missing'], c['passed'], c['detail']['script_from']), (0, 1, ['delta'], False, 'script'))

    def test_every_failed_check_names_where_it_is(self):
        checks = [
            {'id': 'stretch', 'measure': 'longest_pause_s', 'at_most': 1.0},
            {'id': 'words', 'measure': 'words_vs_script', 'at_most': 0},
            {'id': 'overlays', 'measure': 'overlay_seconds', 'at_least': 1.0},
            {'id': 'zone', 'measure': 'inside_zone', 'zone': {'row': 'zone.safe.rect_px'}, 'boxes': BOXES, 'at_most': 0},
            {'id': 'peak', 'measure': 'true_peak_db', 'at_most': -60},
            {'id': 'width', 'measure': 'probe', 'field': 'width', 'equals': 1920},
            {'id': 'silence', 'measure': 'longest_silence_s', 'below_db': -50, 'at_most': 1},
        ]
        code, r = run(self.request(checks, timeline=None, script=['alpha bravo delta gonna charlie']), self.folder / 'w9')
        got = {c['id']: c for c in r['checks']}
        self.assertTrue(all(c['passed'] is False for c in got.values()), {k: c.get('not_run') for k, c in got.items()})
        for c in got.values():
            self.assertTrue(c['where'] and all(isinstance(w['start_s'], float) and w['end_s'] is not None for w in c['where']), c)
        self.assertEqual((got['stretch']['value'], got['stretch']['where'][0]['start_s'], got['stretch']['where'][0]['end_s']), (1.7, 0.9, 2.6))
        self.assertIn("between 'bravo' and 'going'", got['stretch']['where'][0]['what'])
        self.assertEqual([(w['start_s'], w['end_s']) for w in got['words']['where']], [(2.6, 2.8)], 'the missing word falls before "going"')
        self.assertEqual([(w['start_s'], w['end_s']) for w in got['overlays']['where']], [(2.6, 3.5)])
        self.assertEqual([(w['start_s'], w['end_s']) for w in got['zone']['where']], [(0.15, 3.0)])
        self.assertEqual([(w['what'], w['start_s'], w['end_s']) for w in got['peak']['where']], [('the whole cut', 0.0, 3.5)])
        self.assertEqual(got['width']['where'][0]['what'], 'the whole cut')
        self.assertAlmostEqual(got['silence']['where'][0]['start_s'], 1.0, delta=0.1)
        report = measure_a_cut.checker_report({'cut': 'cut.mp4'}, r, {})['cut.mp4']
        self.assertEqual((report['stretch'][0]['t'], report['stretch'][0]['t_end']), (0.9, 2.6), 'the checker report carries it too')

    def test_numbers_are_compared_as_digits_on_both_sides(self):
        said = lambda t: measure_a_cut.norm_words(t, {})  # noqa: E731
        self.assertEqual(measure_a_cut.word_diff(said('This is part one of three'), said('This is part 1 of 3'))[0], 0)
        for year in ('in 2026', 'in twenty twenty-six', 'in two thousand twenty six', 'in two thousand and twenty six'):
            self.assertEqual(said(year), ['in', '2026'], f'a year said any way is its digits: {year!r}')
        self.assertEqual(said('nineteen oh five, nineteen ninety nine'), ['1905', '1999'])
        written, spoken = said('1,000 balls, 3.5 hours, 50% on the 22nd for $20'), said(
            'one thousand balls, three point five hours, fifty percent on the twenty second for twenty dollars')
        self.assertEqual(written, spoken)
        self.assertEqual(written, '1000 balls 3 point 5 hours 50 percent on the 22 for 20 dollars'.split())
        self.assertEqual(said('one two three, three hundred and five'), ['1', '2', '3', '305'], 'numbers side by side stay apart')
        self.assertEqual(said('v6 in an mp4'), ['v6', 'in', 'an', 'mp4'], 'a number inside a word is part of the word')
        code, r = run(self.request([{'id': 'words', 'measure': 'words_vs_script', 'at_most': 0}], timeline=None,
                                   script=['alpha bravo going to charlie'], spoken_forms={'going to': 'gonna', 'alpha': '1'}), self.folder / 'w10')
        self.assertEqual((code, r['checks'][0]['value']), (0, 0), 'a spoken form that gives a number is said the same way')

    def test_only_spoken_beats_are_compared_and_a_plan_script_beside_a_timeline_is_not_used(self):
        pill = [*TIMELINE, {'seg': 2, 'kind': 'pill', 'text': 'Federer 2019 practice', 'start': 3.4, 'dur': 0.1, 'spoken': False}]
        code, r = run(self.request([{'id': 'words', 'measure': 'words_vs_script', 'at_most': 0}], timeline=pill,
                                   script=['alpha bravo Federer 2019 practice gonna charlie']), self.folder / 'w8')
        c = r['checks'][0]
        self.assertEqual((code, c['value'], c['passed'], c['detail']['script_from']), (0, 0, True, 'timeline'))

    def test_loudness_within_a_target_and_tolerance(self):
        code, r = run(self.request([{'id': 'lufs', 'measure': 'loudness_lufs', 'within': [{'row': 'loudness.integrated_lufs'}, 40]}]), self.folder / 'w3')
        self.assertEqual((code, r['checks'][0]['limit'], r['checks'][0]['passed']), (0, [-16, 40], True))

    def test_the_word_timer_is_always_its_own_and_is_told_the_rows_floor(self):
        code, r = run(self.request([{'id': 'w', 'measure': 'words_vs_script', 'at_most': 0}],
                                   word_timer={'sound_floor_db': {'row': 'loudness.silence_below_db'}}), self.folder / 'w5')
        asked = json.loads((self.folder / 'w5' / 'cut-words.json').read_text())['asked']
        self.assertEqual((code, asked['sound_floor_db'], asked['model']), (0, -50, measure_a_cut.DEFAULT_MODEL))
        code, r = run(self.request([{'id': 'w', 'measure': 'words_vs_script', 'at_most': 0}], words=WORDS), self.folder / 'w6')
        self.assertEqual(code, 2)
        self.assertIn('hands in words', r['error'])
        code, r = run(self.request([{'id': 'w', 'measure': 'words_vs_script', 'at_most': 0}], word_timer={'argv': ['cat']}), self.folder / 'w6')
        self.assertEqual((code, r['not_run']), (0, ['w']))
        self.assertIn('word_timer takes model, sound_floor_db and python', r['checks'][0]['not_run'])

    def test_a_cut_it_cannot_open_exits_2(self):
        req = self.folder / 'missing.json'
        req.write_text(json.dumps({'cut': str(self.folder / 'no-such.mp4'), 'checks': [{'id': 'p', 'measure': 'true_peak_db', 'at_most': -1}]}))
        code, r = run(req, self.folder / 'w7')
        self.assertEqual(code, 2)
        self.assertIn('is not a file', r['error'])

    def test_a_check_it_cannot_measure_is_not_run_by_name_and_the_others_still_are(self):
        peak = {'id': 'peak', 'measure': 'true_peak_db', 'at_most': {'row': 'loudness.true_peak_max_db'}}
        for bad, says in (({'id': 'x', 'measure': 'colour', 'at_most': 1}, "measure 'colour'"),
                          ({'id': 'x', 'measure': 'true_peak_db'}, 'exactly one of'),
                          ({'id': 'x', 'measure': 'true_peak_db', 'at_most': {'row': 'loudness.nope'}}, 'rows has no loudness.nope'),
                          ({'id': 'x', 'measure': 'breath_s', 'below_db': -50, 'at_least': 0.3}, 'room tone'),
                          ({'id': 'x', 'measure': 'breath_s', 'silence_below_db': -50, 'at_least': 0.3}, 'breath_s does not read silence_below_db'),
                          ({'id': 'x', 'measure': 'longest_silence_s', 'at_most': 1}, 'longest_silence_s needs below_db'),
                          ({'id': 'x', 'measure': 'longest_pause_s', 'at_most': None}, 'no limit set')):
            code, r = run(self.request([bad, peak]), self.folder / 'w4')
            got = {c['id']: c for c in r['checks']}
            self.assertEqual(code, 0)
            self.assertIsNone(got['x']['passed'])
            self.assertIn(says, got['x']['not_run'])
            self.assertEqual((r['not_run'], r['passed']), (['x'], False), 'a check not run never lets the cut pass')
            self.assertIsInstance(got['peak']['value'], float)

    def test_saved_word_times_measure_breath_from_the_render_without_rerunning_the_timer(self):
        check = {'id': 'breath', 'measure': 'breath_s', 'at_least': 0.3}
        short_join = [dict(TIMELINE[0], dur=0.45), dict(TIMELINE[1], start=0.45)]
        for timeline, expected in ((TIMELINE, True), (short_join, False)):
            with self.subTest(passed=expected):
                req = self.request([check], cut_words=WORDS, timeline=timeline)
                code, result = run(req, self.folder / f'breath-saved-{expected}')
                self.assertEqual((code, result['checks'][0]['passed']), (0, expected))
                self.assertNotIn('word_timer', result, 'the saved words are used without re-hearing')

    def test_a_caption_out_of_step_with_the_speech_is_found_with_its_time(self):
        late = {'events': [dict(SPEC['events'][1], times=[0.4, 0.6, 2.6, 2.8, 3.0])]}
        code, r = run(self.request([{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}], spec=late), self.folder / 'w9')
        c = r['checks'][0]
        self.assertEqual((code, c['passed']), (0, False))
        self.assertEqual(c['detail']['problems'][0]['at'], 0.4)
        self.assertIn("'alpha'", c['detail']['problems'][0]['problem'])

    def test_a_word_is_heard_where_the_edit_read_its_edges_over_its_own_line(self):
        # Dec 3 2026: the measure held every word to the cut-wide room line while the cutter read each word's edges over its span's
        # own line, so a soft onset the cutter had found was "not heard" once room was laid under the pauses
        checks = [{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}]
        for line, expected in ((-200.0, True), (-3.0, False)):
            with self.subTest(line_db=line):
                words = [dict(w, line_db=line) for w in WORDS['words']]
                code, r = run(self.request(checks, cut_words=words), self.folder / f'wl-{expected}')
                c = r['checks'][0]
                self.assertEqual((code, c['passed']), (0, expected), c['detail'])
                if not expected:
                    self.assertIn('is not heard there', c['detail']['problems'][0]['problem'])

    def test_captions_are_held_to_the_edits_own_word_times_and_two_reads_give_one_verdict(self):
        edit_words = WORDS['words']
        checks = [{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}]
        drifting = {**WORDS, 'words': [dict(w, start=w['start'] + 0.3) for w in WORDS['words']]}  # a timer that drifts on this read
        saved = WORDS['words']
        verdicts = []
        try:
            for k, timer_words in enumerate((saved, drifting['words'])):
                WORDS['words'] = timer_words
                code, r = run(self.request(checks, cut_words=edit_words), self.folder / f'w11-{k}')
                c = r['checks'][0]
                verdicts.append({key: c[key] for key in ('value', 'passed', 'detail')})
        finally:
            WORDS['words'] = saved
        self.assertEqual(verdicts[0], verdicts[1], 'the same cut and edit give the same verdict, whatever the timer hears')
        self.assertEqual((verdicts[0]['passed'], verdicts[0]['detail']['words_from']), (True, 'the edit'))
        # a word the edit places where the cut is silent is named: its sound is not there
        quiet = [dict(edit_words[0], start=1.5, end=1.8), *edit_words[1:]]
        spec = {'events': [dict(SPEC['events'][1], times=[1.5, 1.8, 2.6, 2.8, 3.0])]}
        code, r = run(self.request(checks, cut_words=quiet, spec=spec), self.folder / 'w12')
        problems = r['checks'][0]['detail']['problems']
        self.assertTrue(any('no sound' in x['problem'] and x['at'] == 1.5 for x in problems), problems)

    def test_the_script_is_held_to_the_edits_own_words_found_in_the_sound_and_two_reads_agree(self):
        edit_words = WORDS['words']
        checks = [{'id': 'words', 'measure': 'words_vs_script', 'at_most': 0, 'tics': ['okay?', 'right?']}]
        saved, verdicts = WORDS['words'], []
        try:
            for k, timer_words in enumerate((saved, [dict(w, text='pulled') for w in saved])):  # a timer that hears other words
                WORDS['words'] = timer_words
                code, r = run(self.request(checks, cut_words=edit_words, timeline=None, script=['alpha bravo gonna charlie']), self.folder / f'w14-{k}')
                verdicts.append({key: r['checks'][0][key] for key in ('value', 'passed', 'detail')})
        finally:
            WORDS['words'] = saved
        self.assertEqual(verdicts[0], verdicts[1])
        self.assertEqual((verdicts[0]['value'], verdicts[0]['detail']['words_from']), (0, 'the edit'))
        # a script word the edit does not say, a word the edit says over silence, and a line-end tic it keeps: each counted, with times
        said = [dict(edit_words[0]), dict(edit_words[1], text='bravo,'), {'text': 'okay.', 'start': 0.9, 'end': 0.98},
                {'text': 'echo', 'start': 1.5, 'end': 1.8}, *edit_words[2:]]
        code, r = run(self.request(checks, cut_words=said, timeline=None, script=['alpha bravo delta echo gonna charlie']), self.folder / 'w15')
        d = r['checks'][0]['detail']
        self.assertEqual(d['missing'], ['delta'])
        self.assertEqual([x['word'] for x in d['unheard']], ['echo'])
        self.assertEqual([x['tic'] for x in d['tics']], ['okay'])
        self.assertEqual(r['checks'][0]['value'], 3)
        self.assertEqual(d['said_not_in_script'], ['okay'], 'a word said beyond the script is listed, and fails only as a tic')

    def test_word_timed_text_is_a_caption_whatever_its_mark(self):
        marked_read = {'events': [SPEC['events'][0], dict(SPEC['events'][1], follows_speech=False)]}
        code, r = run(self.request([{'id': 'read', 'measure': 'overlay_seconds', 'follows_speech': False, 'at_least': 1.0}], spec=marked_read),
                      self.folder / 'w13')
        c = r['checks'][0]
        self.assertEqual((c['value'], c['detail']['overlays'], c['passed']), (2.85, 1, True), 'only the pill is read text; captions never count')

    def test_breath_reads_the_rooms_own_tone_not_a_fixed_line(self):
        # a pink-noise room between the tones: a -50 line would call it sound and read no breath at all
        cut = self.folder / 'room.mp4'
        subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=320x240:r=30:d=3.5',
                        '-f', 'lavfi', '-i', 'anoisesrc=a=0.007:c=pink:d=3.5:seed=1[n];sine=f=440:d=1,apad=pad_dur=1.5[a];sine=f=660:d=1[b];'
                        '[a][b]concat=n=2:v=0:a=1[t];[t][n]amix=inputs=2:normalize=0',
                        '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', str(cut)], check=True)
        req = self.folder / 'room.json'
        req.write_text(json.dumps({'cut': str(cut), 'timeline': TIMELINE, 'rows': ROWS,
                                   'checks': [{'id': 'breath', 'measure': 'breath_s', 'at_least': 0.3},
                                              {'id': 'silence-line', 'measure': 'longest_silence_s', 'below_db': -50, 'at_most': 1}]}))
        code, r = run(req, self.folder / 'w10')
        got = {c['id']: c for c in r['checks']}
        self.assertEqual(code, 0)
        self.assertEqual(got['silence-line']['value'], 0.0, 'under a -50 line the room never falls silent')
        self.assertAlmostEqual(got['breath']['value'], 1.5, delta=0.1)
        self.assertGreater(got['breath']['detail']['room_tone']['room_tone_db'], -70, 'the room is read, not digital silence')



    def test_picture_cut_under_continuous_speech_uses_only_actual_audio_joins_for_breath(self):
        # The 0.45 s picture cut is inside the first continuous tone/utterance.
        # The actual narration has only its existing quiet join at 2.5 s.
        pictures = [
            {'seg': '00', 'kind': 'clip', 'text': 'alpha', 'start': 0.0, 'dur': 0.45},
            {'seg': '01', 'kind': 'clip', 'text': 'bravo', 'start': 0.45, 'dur': 2.05},
            {'seg': '02', 'kind': 'clip', 'text': 'gonna charlie', 'start': 2.5, 'dur': 1.0},
        ]
        geometry = {'frame': {'width': 1080, 'height': 1920}, 'clips': [
            {'id': '00', 'output': {'x': 0, 'y': 0, 'w': 1080, 'h': 1920}},
            {'id': '01', 'output': {'x': 0, 'y': 656.25, 'w': 1080, 'h': 607.5}},
            {'id': '02', 'output': {'x': 0, 'y': 0, 'w': 1080, 'h': 1920}},
        ]}
        framing = {'clips': [{'id': '01', 'frames_measured': 24, 'candidates': [
            {'layout': 'fill-the-frame', 'window': [600, 0, 607.5, 1080], 'zoom': 1.778, 'out_of_view_frames': 0},
        ]}]}
        timeline = self.folder / 'picture-and-audio-timeline.json'
        timeline.write_text(json.dumps({'segments': pictures, 'audio_segments': TIMELINE}))
        checks = [
            {'id': 'breath', 'measure': 'breath_s', 'at_least': 0.3},
            {'id': 'breath-words', 'measure': 'breath_s', 'by': 'words', 'at_least': 0.3},
            {'id': 'words', 'measure': 'words_vs_script', 'at_most': 0},
            {'id': 'bars', 'measure': 'bars_where_fill_fits', 'at_most': 0},
        ]
        code, result = run(self.request(checks, timeline=str(timeline), cut_words=WORDS,
                                       geometry=geometry, framing=framing), self.folder / 'audio-joins-picture-cut')
        got = {c['id']: c for c in result['checks']}
        self.assertEqual(code, 0)
        for name in ('breath', 'breath-words'):
            self.assertTrue(got[name]['passed'], got[name])
            self.assertEqual([g[0] for g in got[name]['detail']['gaps']], [1])
        self.assertTrue(got['words']['passed'], got['words'])
        self.assertEqual(got['words']['detail']['script_from'], 'timeline')
        self.assertFalse(got['bars']['passed'], 'the middle picture must still be checked')
        self.assertEqual(got['bars']['value'], 1)
        self.assertEqual(got['bars']['detail']['clips'][0]['id'], '01')
        self.assertEqual((got['bars']['detail']['clips'][0]['start_s'],
                          got['bars']['detail']['clips'][0]['end_s']), (0.45, 2.5))

    def test_actual_audio_join_with_no_breath_still_fails_in_both_measure_modes(self):
        # Picture joins are good, but the real audio join is inside continuous sound.
        audio = [dict(TIMELINE[0], dur=0.45), dict(TIMELINE[1], start=0.45, dur=3.05)]
        checks = [{'id': mode, 'measure': 'breath_s', 'by': mode, 'at_least': 0.3}
                  for mode in ('sound', 'words')]
        code, result = run(self.request(checks, timeline={'segments': TIMELINE, 'audio_segments': audio},
                                       cut_words=WORDS), self.folder / 'audio-joins-real-failure')
        self.assertEqual(code, 0)
        for check in result['checks']:
            self.assertFalse(check['passed'], check)
            self.assertLess(check['value'], 0.3)
            self.assertEqual([g[0] for g in check['detail']['gaps']], [1])

    def test_absent_audio_segments_preserves_legacy_picture_join_behavior(self):
        checks = [{'id': mode, 'measure': 'breath_s', 'by': mode, 'at_least': 0.3}
                  for mode in ('sound', 'words')]
        short = [dict(TIMELINE[0], dur=0.45), dict(TIMELINE[1], start=0.45, dur=3.05)]
        for index, picture in enumerate((TIMELINE, short)):
            observed = []
            for form, timeline in (('list', picture), ('object', {'segments': picture})):
                code, result = run(self.request(checks, timeline=timeline, cut_words=WORDS),
                                   self.folder / f'audio-joins-legacy-{index}-{form}')
                self.assertEqual(code, 0)
                observed.append([{k: c[k] for k in ('id', 'value', 'limit', 'passed', 'detail')}
                                 for c in result['checks']])
            self.assertEqual(observed[0], observed[1])
            self.assertEqual([c['passed'] for c in observed[1]], [index == 0, index == 0])

    def test_invalid_audio_segments_is_refused_and_empty_audio_cannot_pass_breath(self):
        check = {'id': 'breath', 'measure': 'breath_s', 'at_least': 0.3}
        for index, audio in enumerate((None, {}, 'not-a-list', [0])):
            code, result = run(self.request([check], timeline={'segments': TIMELINE, 'audio_segments': audio}),
                               self.folder / f'audio-joins-invalid-{index}')
            self.assertEqual(code, 2)
            self.assertIn('audio_segments', result['error'])
        code, result = run(self.request([check], timeline={'segments': TIMELINE, 'audio_segments': []},
                                       cut_words=WORDS), self.folder / 'audio-joins-empty')
        self.assertEqual(code, 0)
        self.assertFalse(result['passed'])
        self.assertIsNone(result['checks'][0]['passed'])
        self.assertIn('timeline', result['checks'][0]['not_run'])


    def caption_projection_fixture(self, first=0.1):
        # A real cut has alpha at .1 and bravo at .5. Its one two-word caption changes position
        # at .3 while alpha is already lit. The independent fixture's visible frames are 3..29.
        import copy
        import hashlib
        import blake3
        source = {'id': 'spoken-pair', 'type': 'boxed_words', 'text': 'alpha bravo',
                  'times': [first, 0.5], 'ends': [0.5, 0.9], 'out': 1.0,
                  'group': {'max_words': 2, 'break_after': '.,?!', 'hold_s': 0.25},
                  'center_x': 300, 'bottom': 510, 'height': 104, 'size': 56, 'follows_speech': True}
        left = {**source, 'id': 'left-view', 'times': [first, 0.3], 'ends': [0.3, 0.3], 'out': 0.3,
                'display_projection': {'source_stream': 'spoken-pair', 'visible_before_s': 0.3}}
        right = {**source, 'id': 'right-view', 'times': [0.3, 0.5], 'bottom': 970,
                 'display_projection': {'source_stream': 'spoken-pair', 'source_word_indices': [0, 1],
                                        'visible_from_s': 0.3, 'carry_already_lit_words': [0]}}
        manifest = {'source_stream': source, 'display_fragments': [left, right]}
        proof = {'source_stream': copy.deepcopy(source), 'source_word_count': 2, 'frames_compared': 105,
                 'all_progression_states_equal': True, 'different_progression_frames': [],
                 'visible_frames': [{'frame': n, 'time': n / 30, 'original_box': [100, 406, 500, 510],
                                     'continued_box': [100, 406, 500, 510] if n < 9 else [100, 866, 500, 970],
                                     'same_word_progress_rgba': True}
                                    for n in range(3 if first == 0.1 else 6, 30)]}
        raw = self.cut.read_bytes()
        return {'spec': {'events': copy.deepcopy([left, right])}, 'manifest': manifest, 'proof': proof,
                'binding': {'cut_identity': '1f:' + blake3.blake3(raw).hexdigest(),
                            'cut_sha256': hashlib.sha256(raw).hexdigest(), 'cut_frames': 105}}

    def write_caption_projection_fixture(self, case):
        import hashlib
        paths = {}
        for name, value in [('spec', case['spec']), ('projection', case['manifest']), ('progression', case['proof'])]:
            path = self.folder / ('caption-projection-' + name + '.json')
            path.write_text(json.dumps(value))
            paths[name] = str(path)
            paths[name + '_sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
        binding = {**case['binding'], **{k: v for k, v in paths.items() if k != 'spec'}}
        return paths['spec'], {'segments': TIMELINE, 'audio_segments': TIMELINE,
                               'caption_stream_projections': [binding]}

    def test_a_position_change_carries_the_same_spoken_caption_without_a_second_onset(self):
        case = self.caption_projection_fixture()
        spec, timeline = self.write_caption_projection_fixture(case)
        before = Path(spec).read_bytes()
        code, result = run(self.request([{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}],
                                       spec=spec, timeline=timeline, cut_words=WORDS), self.folder / 'projection-good')
        check = result['checks'][0]
        self.assertEqual((code, check['passed'], check['value']), (0, True, 0), check)
        self.assertEqual((check['detail']['captions'], check['detail']['groups']), (1, 1))
        self.assertAlmostEqual(check['detail']['tolerance_s'], 1 / 30, places=4)
        proof = check['detail']['display_projections'][0]
        self.assertEqual((proof['frames_checked'], proof['visible_frames_checked']), (105, 27))
        self.assertEqual(proof['display_events'], ['left-view', 'right-view'])
        self.assertEqual(proof['projection_sha256'], timeline['caption_stream_projections'][0]['projection_sha256'])
        self.assertEqual(Path(spec).read_bytes(), before, 'checking must not rewrite the rendered spec')

    def test_projected_caption_keeps_the_real_source_onset_and_sound_requirements(self):
        for first, line, problem in [(0.2, -200, 'shows 0.1 s'), (0.1, -3, 'no sound')]:
            with self.subTest(first=first, line=line):
                case = self.caption_projection_fixture(first)
                spec, timeline = self.write_caption_projection_fixture(case)
                words = [dict(w, line_db=line) for w in WORDS['words']]
                _, result = run(self.request([{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}],
                                             spec=spec, timeline=timeline, cut_words=words), self.folder / f'projection-onset-{first}-{line}')
                check = result['checks'][0]
                self.assertFalse(check['passed'], check)
                self.assertIn(problem, json.dumps(check['detail']['problems']))

    def test_projected_caption_does_not_replace_raw_position_or_reading_duration_events(self):
        case = self.caption_projection_fixture()
        for view in [case['spec']['events'][1], case['manifest']['display_fragments'][1]]:
            view['bottom'] = 1500
        for row in case['proof']['visible_frames']:
            if row['frame'] >= 9:
                row['continued_box'] = [100, 1396, 500, 1500]
        case['spec']['events'].append({'type': 'pill', 'id': 'short-card', 'pos': [65, 300],
                                      'height': 78, 'at': 0.1, 'out': 0.3, 'follows_speech': False})
        spec, timeline = self.write_caption_projection_fixture(case)
        checks = [{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0},
                  {'id': 'zone', 'measure': 'inside_zone', 'at_most': 0, 'zone': ROWS['zone']['safe']['rect_px'], 'boxes': BOXES},
                  {'id': 'cards', 'measure': 'overlay_seconds', 'at_least': 1, 'follows_speech': False}]
        _, result = run(self.request(checks, spec=spec, timeline=timeline, cut_words=WORDS), self.folder / 'projection-raw-events')
        got = {c['id']: c for c in result['checks']}
        self.assertTrue(got['captions']['passed'], got)
        self.assertFalse(got['zone']['passed'], got)
        self.assertEqual(got['zone']['detail']['outside'][0]['id'], 'right-view')
        self.assertFalse(got['cards']['passed'], got)
        self.assertAlmostEqual(got['cards']['value'], 0.2)

    def test_unproved_or_mismatched_display_projection_cannot_pass(self):
        import copy
        cases = []
        c = self.caption_projection_fixture(); c['manifest']['display_fragments'][1]['text'] = 'alpha wrong'; cases.append(('changed actual fragment', c, 'different from the actual spec'))
        c = self.caption_projection_fixture(); c['manifest']['display_fragments'].pop(); cases.append(('missing view', c, 'cover the source interval'))
        c = self.caption_projection_fixture(); c['manifest']['display_fragments'].append(copy.deepcopy(c['manifest']['display_fragments'][0])); cases.append(('duplicate view', c, 'duplicated'))
        c = self.caption_projection_fixture()
        for e in [c['manifest']['display_fragments'][1], c['spec']['events'][1]]: e['display_projection']['carry_already_lit_words'] = []
        cases.append(('incorrect carry', c, 'carried-word mapping'))
        c = self.caption_projection_fixture()
        for e in [c['manifest']['display_fragments'][1], c['spec']['events'][1]]: e['display_projection']['source_word_indices'] = [1, 0]
        cases.append(('reordered words', c, 'source word mapping'))
        c = self.caption_projection_fixture()
        for e in [c['manifest']['display_fragments'][1], c['spec']['events'][1]]:
            e['display_projection']['visible_from_s'] = 0.35; e['times'][0] = 0.35
        cases.append(('display gap', c, 'gap or overlap'))
        c = self.caption_projection_fixture(); c['proof']['visible_frames'].pop(6); cases.append(('missing measured boundary', c, 'unproved at frame'))
        c = self.caption_projection_fixture(); c['proof']['visible_frames'].append(copy.deepcopy(c['proof']['visible_frames'][0])); cases.append(('duplicate measured frame', c, 'duplicate visible frames'))
        c = self.caption_projection_fixture(); c['proof']['visible_frames'][6]['same_word_progress_rgba'] = False; cases.append(('unequal measured state', c, 'unproved at frame'))
        c = self.caption_projection_fixture(); c['proof']['visible_frames'][6]['continued_box'][2] += 1; cases.append(('not position only', c, 'changes more than position'))
        c = self.caption_projection_fixture(); c['proof']['source_stream']['times'][0] = 0.2; cases.append(('different source proof', c, 'complete source stream'))
        c = self.caption_projection_fixture(); c['binding']['cut_sha256'] = '0' * 64; cases.append(('different cut', c, 'different local cut bytes'))
        c = self.caption_projection_fixture(); c['binding']['cut_frames'] = 104; cases.append(('wrong frame count', c, 'actual spec, cut identity and frame count'))
        for n, (label, case, why) in enumerate(cases):
            with self.subTest(case=label):
                spec, timeline = self.write_caption_projection_fixture(case)
                _, result = run(self.request([{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}],
                                             spec=spec, timeline=timeline, cut_words=WORDS), self.folder / f'projection-refused-{n}')
                check = result['checks'][0]
                self.assertFalse(result['passed'], check)
                self.assertIsNone(check['passed'], check)
                self.assertIn(why, check['not_run'])

    def test_projection_missing_file_missing_metadata_and_bad_hash_are_named(self):
        for kind in ('no-evidence', 'no-proof-file', 'bad-proof-hash', 'different-spec'):
            with self.subTest(kind=kind):
                spec, timeline = self.write_caption_projection_fixture(self.caption_projection_fixture())
                item = timeline['caption_stream_projections'][0]
                if kind == 'no-evidence': del timeline['caption_stream_projections']
                elif kind == 'no-proof-file': item['progression'] = str(self.folder / 'absent-proof.json')
                elif kind == 'bad-proof-hash': item['progression_sha256'] = '0' * 64
                else: item['spec_sha256'] = '0' * 64
                _, result = run(self.request([{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}],
                                             spec=spec, timeline=timeline, cut_words=WORDS), self.folder / ('projection-missing-' + kind))
                self.assertFalse(result['passed'])
                self.assertIsNone(result['checks'][0]['passed'])
                self.assertTrue(result['checks'][0].get('not_run'))

    def test_caption_projection_evidence_is_part_of_its_check_pin(self):
        import hashlib
        spec, timeline = self.write_caption_projection_fixture(self.caption_projection_fixture())
        req = {'spec': spec, 'timeline': timeline, 'checks': [{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}]}
        before = measure_a_cut.check_pins(req)['captions']
        item = timeline['caption_stream_projections'][0]
        path = Path(item['progression'])
        proof = json.loads(path.read_text()); proof['visible_frames'][6]['same_word_progress_rgba'] = False
        path.write_text(json.dumps(proof)); item['progression_sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
        self.assertNotEqual(before, measure_a_cut.check_pins(req)['captions'],
                            'different progression evidence must not reuse a prior check pin')


    def test_caption_projection_paths_survive_a_fresh_relative_layout(self):
        import shutil
        spec, timeline = self.write_caption_projection_fixture(self.caption_projection_fixture())
        portable = self.folder / 'portable-caption-input'
        portable.mkdir(exist_ok=True)
        for name in ('projection', 'progression'):
            source = Path(timeline['caption_stream_projections'][0][name])
            shutil.copyfile(source, portable / source.name)
            timeline['caption_stream_projections'][0][name] = source.name
        shutil.copyfile(spec, portable / 'spec.json')
        path = portable / 'timeline.json'; path.write_text(json.dumps(timeline))
        _, result = run(self.request([{'id': 'captions', 'measure': 'caption_sync', 'at_most': 0}],
                                     spec=str(portable / 'spec.json'), timeline=str(path), cut_words=WORDS),
                        self.folder / 'projection-portable')
        self.assertTrue(result['checks'][0]['passed'], result)

def framing_of(fill_out_of_view, fill_zoom):
    """a cutter's geometry and framing for a two-clip cut: clip 00 shown with bars, clip 01 cropped to fill"""
    geometry = {'frame': {'width': 1080, 'height': 1920}, 'clips': [
        {'id': '00', 'output': {'x': 0.0, 'y': 656.25, 'w': 1080.0, 'h': 607.5}},
        {'id': '01', 'output': {'x': 0.0, 'y': 0.0, 'w': 1080.0, 'h': 1920.0}}]}
    candidates = [{'layout': 'fill-the-frame', 'window': [600, 0, 607.5, 1080], 'zoom': fill_zoom, 'out_of_view_frames': fill_out_of_view}]
    framing = {'clips': [{'id': '00', 'start_s': 12.0, 'end_s': 16.0, 'frames_measured': 24, 'candidates': candidates},
                         {'id': '01', 'start_s': 20.0, 'end_s': 21.0, 'frames_measured': 6, 'candidates': candidates}]}
    return geometry, framing


class BarsWhereFillFits(unittest.TestCase):
    def test_bars_where_the_fill_holds_the_whole_movement_is_counted_with_its_time_in_the_cut(self):
        value, detail = measure_a_cut.bars_where_fill_fits(*framing_of(0, 1.778), TIMELINE)
        self.assertEqual(value, 1)
        self.assertEqual((detail['clips'][0]['id'], detail['clips'][0]['start_s'], detail['clips'][0]['end_s']), ('00', 0.0, 2.5))
        self.assertEqual(measure_a_cut.places_of('bars_where_fill_fits', detail)[0][1:], (0.0, 2.5))

    def test_a_fill_that_loses_part_of_the_swing_is_not_counted(self):
        self.assertEqual(measure_a_cut.bars_where_fill_fits(*framing_of(3, 1.778), TIMELINE)[0], 0)

    def test_a_fill_over_the_scale_cap_is_not_counted_when_the_check_gives_the_cap(self):
        self.assertEqual(measure_a_cut.bars_where_fill_fits(*framing_of(0, 1.778), TIMELINE, max_scale=1.25)[0], 0)
        self.assertEqual(measure_a_cut.bars_where_fill_fits(*framing_of(0, 0.889), TIMELINE, max_scale=1.25)[0], 1)

    def test_a_crop_softer_than_the_detail_floor_does_not_count_against_the_bars(self):
        geometry, framing = framing_of(0, 1.778)
        for row in framing['clips']:
            row['candidates'] = [{**row['candidates'][0], 'detail': {'tries': [{'sharpen': 0, 'passes': False}]}}]
        self.assertEqual(measure_a_cut.bars_where_fill_fits(geometry, framing, TIMELINE)[0], 0)
        framing['clips'][0]['candidates'].append({'layout': 'crop-at-1.25x', 'window': [500, 0, 864, 1080], 'zoom': 1.25, 'out_of_view_frames': 0,
                                                  'detail': {'tries': [{'sharpen': 0.3, 'passes': True}]}})
        value, detail = measure_a_cut.bars_where_fill_fits(geometry, framing, TIMELINE)
        self.assertEqual((value, detail['clips'][0]['fill_layout']), (1, 'crop-at-1.25x'))

    def test_without_the_cutters_files_the_check_is_not_run_and_says_why(self):
        with self.assertRaises(measure_a_cut.Refused) as err:
            measure_a_cut.measure({'measure': 'bars_where_fill_fits'}, None, {'geometry': None, 'framing': None, 'timeline': []})
        self.assertIn('geometry and framing', str(err.exception))


class PictureDetail(unittest.TestCase):
    def test_a_cropped_clip_softer_than_the_floor_is_named_with_its_time_in_the_cut(self):
        import numpy as np
        rng = np.random.default_rng(1)
        sharp = rng.normal(128, 40, (1920, 1080))
        soft = np.kron(rng.normal(128, 40, (960, 540)), np.ones((2, 2)))   # every pixel made twice, then smoothed: a 2x enlargement
        for axis in (0, 1):
            soft = (np.roll(soft, 1, axis) + 2 * soft + np.roll(soft, -1, axis)) / 4
        framing = {'clips': [{'id': '00', 'layout': 'native', 'samples': [{'at_in_clip': 0.5, 'box': [300, 600, 700, 1200]}]},
                             {'id': '01', 'layout': 'fill', 'samples': [{'at_in_clip': 0.25, 'box': [300, 600, 700, 1200]}]},
                             {'id': '01b', 'layout': 'fill', 'samples': [{'at_in_clip': 0.1, 'box': [0, 0, 100, 100]}]}]}
        read = lambda t, w, h: sharp if t < 2.5 else soft
        value, detail = measure_a_cut.cut_picture_detail({'floor': 0.1}, None, framing, TIMELINE, (1080, 1920), read)
        self.assertEqual(value, 1)
        failed = next(x for x in detail['clips'] if not x['passes'])
        self.assertEqual((failed['id'], failed['start_s']), ('01', 2.75))
        self.assertEqual(detail['not_measured'], ['01b'])
        self.assertTrue(measure_a_cut.places_of('picture_detail', detail)[0][0].startswith('01 (fill) looks soft'))


class BarFill(unittest.TestCase):
    def test_bars_that_are_not_the_fill_are_named_with_their_time(self):
        import numpy as np
        rng = np.random.default_rng(2)
        geometry = {'frame': {'width': 1080, 'height': 1920}, 'clips': [
            {'id': '00', 'output': {'x': 0.0, 'y': 656.0, 'w': 1080.0, 'h': 608.0}},
            {'id': '01', 'output': {'x': 0.0, 'y': 0.0, 'w': 1080.0, 'h': 1920.0}}]}
        brown = np.zeros((1920, 1080, 3)) + [32, 23, 17]
        blurred = rng.normal(110, 30, (1920, 1080, 3)).clip(0, 255)
        value, detail = measure_a_cut.bar_fill({'fill': {'fill_mode': 'blur', 'fill_blur': 40}}, None, geometry, TIMELINE, read=lambda t: brown)
        self.assertEqual((value, detail['clips'][0]['id'], detail['clips'][0]['start_s']), (1, '00', 0.0))
        self.assertIn("00's bars are not the fill", measure_a_cut.places_of('bar_fill', detail)[0][0])
        self.assertEqual(measure_a_cut.bar_fill({'fill': {'fill_mode': 'blur'}}, None, geometry, TIMELINE, read=lambda t: blurred)[0], 0)
        self.assertEqual(measure_a_cut.bar_fill({'fill': 'black'}, None, geometry, TIMELINE, read=lambda t: brown)[0], 1, 'brown is not black')
        self.assertEqual(measure_a_cut.bar_fill({'fill': '#20170f'}, None, geometry, TIMELINE, read=lambda t: brown)[0], 0)


if __name__ == '__main__':
    unittest.main()


class SpanPicture(unittest.TestCase):
    """span_picture on a made-up cut: 2.5 s of a mid-grey 16:9 picture fitted into 1080x1920 with black bars, a white pill
    drawn over the top bar and a white caption box over the picture; then 1 s of a near-white picture filling the frame."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        folder = Path(cls.tmp.name)
        cls.cut = folder / 'picture.mp4'
        grey = ('color=c=0x939393:s=1080x608:r=30:d=2.5,pad=1080:1920:0:656:black,'
                'drawbox=x=65:y=261:w=400:h=78:color=white:t=fill,drawbox=x=200:y=1128:w=600:h=104:color=white:t=fill,format=yuv420p')
        subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', grey, '-f', 'lavfi', '-i', 'color=c=0xe8e8e8:s=1080x1920:r=30:d=1,format=yuv420p',
                        '-filter_complex', '[0][1]concat=n=2:v=1:a=0', '-c:v', 'libx264', '-preset', 'ultrafast', str(cls.cut)], check=True)
        cls.folder = folder

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def measured(self, check):
        req = self.folder / 'picture-request.json'
        req.write_text(json.dumps({'cut': str(self.cut), 'timeline': TIMELINE, 'spec': SPEC, 'checks': [check],
                                   'rows': {'colour': {'limits': {'median_L': [48, 72], 'clipped_share_max': 0.03, 'cast_max': 5}}}}))
        work = self.folder / 'picture-work'
        work.mkdir(exist_ok=True)
        return run(req, work)

    def test_a_span_outside_the_limits_is_named_with_its_times(self):
        code, result = self.measured({'id': 'picture', 'measure': 'span_picture', 'at_most': 0, 'limits': {'row': 'colour.limits'}, 'boxes': BOXES})
        self.assertEqual(code, 0)
        c = result['checks'][0]
        self.assertEqual(c['value'], 1, c)
        self.assertFalse(c['passed'])
        first, second = c['detail']['spans']
        self.assertEqual(first['outside'], [], f'the grey picture is inside the limits with its bars and graphics left out: {first}')
        self.assertTrue(55 <= first['median_L'] <= 66, first)
        self.assertLess(first['clipped_share'], 0.01, 'the white graphics are masked, not counted as clipped picture')
        self.assertTrue(second['outside'] and second['outside'][0].startswith('median L*'), second)
        self.assertEqual(c['where'][0]['start_s'], 2.5)
        self.assertEqual(c['where'][0]['end_s'], 3.5)

    def test_without_boxes_the_graphics_count_as_picture(self):
        _, result = self.measured({'id': 'picture', 'measure': 'span_picture', 'at_most': 0, 'limits': {'row': 'colour.limits'}})
        first = result['checks'][0]['detail']['spans'][0]
        self.assertGreater(first['clipped_share'], 0.03, first)

    def test_limits_missing_a_number_is_not_run(self):
        _, result = self.measured({'id': 'picture', 'measure': 'span_picture', 'at_most': 0, 'limits': {'median_L': [48, 72]}})
        self.assertIn('limits needs clipped_share_max', result['checks'][0]['not_run'])


class SpanPictureFill(unittest.TestCase):
    """span_picture on a cut whose picture sits over a dark, textured fill (a dimmed blur copy is not a bar): with the cut's geometry
    (each clip's box and its place on the spine) only the picture is measured; without it the fill pulls the median down"""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        folder = Path(cls.tmp.name)
        cls.cut = folder / 'fill.mp4'
        graph = ('nullsrc=s=1080x1920:r=30:d=2.5,geq=lum=\'18+14*sin(X/9)*sin(Y/7)\':cb=128:cr=128[bg];'
                 'color=c=0x939393:s=1080x608:r=30:d=2.5[pic];[bg][pic]overlay=0:656,format=yuv420p')
        subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-filter_complex', graph, '-c:v', 'libx264', '-preset', 'ultrafast',
                        str(cls.cut)], check=True)
        cls.folder = folder
        cls.geometry = {'frame': {'width': 1080, 'height': 1920},
                        'clips': [{'id': '00', 'output': {'x': 0, 'y': 656, 'w': 1080, 'h': 608}, 'at': 0.0, 'secs': 2.5}]}

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def measured(self, geometry):
        req = self.folder / 'fill-request.json'
        req.write_text(json.dumps({'cut': str(self.cut), 'timeline': [{'seg': 0, 'kind': 'teach', 'start': 0.0, 'dur': 2.5}], 'spec': SPEC,
                                   'checks': [{'id': 'picture', 'measure': 'span_picture', 'at_most': 0, 'limits': {'row': 'colour.limits'}}],
                                   'rows': {'colour': {'limits': {'median_L': [48, 72], 'clipped_share_max': 0.03, 'cast_max': 5}}},
                                   **({'geometry': geometry} if geometry else {})}))
        work = self.folder / ('with' if geometry else 'without')
        work.mkdir(exist_ok=True)
        return run(req, work)[1]['checks'][0]['detail']['spans'][0]

    def test_the_picture_box_is_measured_not_its_fill(self):
        alone = self.measured(self.geometry)
        self.assertTrue(55 <= alone['median_L'] <= 66 and alone['outside'] == [], alone)
        with_fill = self.measured(None)
        self.assertLess(with_fill['median_L'], 40, f'without the geometry the fill counts as picture: {with_fill}')


class SpanPictureFlat(SpanPicture):
    """the same cut held to the flat-picture limits: a flat grey has no spread and no colour, so both are named"""

    def test_a_flat_grey_picture_fails_spread_and_chroma(self):
        req = self.folder / 'flat-request.json'
        req.write_text(json.dumps({'cut': str(self.cut), 'timeline': TIMELINE, 'spec': SPEC, 'checks': [
            {'id': 'picture', 'measure': 'span_picture', 'at_most': 0, 'boxes': BOXES,
             'limits': {'median_L': [48, 72], 'clipped_share_max': 0.03, 'cast_max': 5, 'black_L_max': 30, 'std_L_min': 14, 'chroma_min': 10}}]}))
        work = self.folder / 'flat-work'
        work.mkdir(exist_ok=True)
        _, result = run(req, work)
        first = result['checks'][0]['detail']['spans'][0]
        self.assertTrue(any('flat' in x for x in first['outside']), first)
        self.assertTrue(any('washed out' in x for x in first['outside']), first)
        self.assertTrue(any('lifted blacks' in x for x in first['outside']), first)


class RoomJoin(unittest.TestCase):
    """room_join on a made-up cut: 1.75 s of quiet room noise, then 1.75 s of noise four times as loud (12 dB), the join at 1.75 s"""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        cls.cut = cls.folder / 'cut.mp4'
        subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=1080x1920:r=30:d=3.5',
                        '-f', 'lavfi', '-i', 'anoisesrc=a=0.002:d=1.75:c=white:seed=1[a];anoisesrc=a=0.008:d=1.75:c=white:seed=2[b];[a][b]concat=n=2:v=0:a=1',
                        '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '256k', str(cls.cut)], check=True)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def request(self, check, timeline):
        req = self.folder / 'request.json'
        req.write_text(json.dumps({'cut': str(self.cut), 'timeline': timeline, 'rows': ROWS, 'checks': [check]}))
        return req

    def test_a_room_that_steps_12_db_at_the_join_reads_12_db_and_names_the_join(self):
        timeline = [{'seg': 0, 'kind': 'a', 'text': 'alpha', 'start': 0.0, 'dur': 1.75}, {'seg': 1, 'kind': 'b', 'text': 'bravo', 'start': 1.75, 'dur': 1.75}]
        check = {'id': 'room-join', 'measure': 'room_join', 'at_most': 3, 'reach_s': 0.5, 'room_tone': {'margin_db': 30}}
        code, r = run(self.request(check, timeline), self.folder / 'w1')
        c = r['checks'][0]
        self.assertEqual(code, 0)
        self.assertAlmostEqual(c['value'], 12.0, delta=1.5)
        self.assertFalse(c['passed'])
        self.assertEqual(c['detail']['joins'][0][0], 1)
        self.assertIn('across the join of segment 1', c['where'][0]['what'])

    def test_a_steady_room_passes_and_a_join_with_no_quiet_to_read_is_listed_not_measured(self):
        steady = [{'seg': 0, 'kind': 'a', 'text': 'alpha', 'start': 0.0, 'dur': 0.9}, {'seg': 1, 'kind': 'b', 'text': 'bravo', 'start': 0.9, 'dur': 0.8}]
        check = {'id': 'room-join', 'measure': 'room_join', 'at_most': 3, 'reach_s': 0.5, 'room_tone': {'margin_db': 30}}
        code, r = run(self.request(check, steady), self.folder / 'w2')
        self.assertTrue(r['checks'][0]['passed'], r['checks'][0])
        self.assertLess(r['checks'][0]['value'], 1.0)
        none = run(self.request(dict(check, min_quiet_s=9), steady), self.folder / 'w3')[1]['checks'][0]
        self.assertIsNone(none['value'])
        self.assertIn('not enough quiet', json.dumps(none['detail']['joins']))

    def test_room_join_needs_the_timeline(self):
        check = {'id': 'room-join', 'measure': 'room_join', 'at_most': 3}
        code, r = run(self.request(check, None), self.folder / 'w4')
        self.assertIn('timeline', json.dumps(r['checks'][0]))
