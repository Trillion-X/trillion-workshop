"""Tests of do-work/lip_sync.py on real SyncNet embeddings kept in fixtures.npz (no picture and no sound is kept; the network is
run only by the last test, when the weights are at hand).

fixtures.npz (Dec 2 2026, from a person's own recordings, their embeddings only):
  pos_V, pos_A    4 s of a person speaking on camera with their own voice (picture embeddings per picture; sound embeddings per
                  10 ms, from 1 s before the stretch to 1 s after it)
  other_A         the sound of a different stretch of the same person's recordings
  rend_b2_*, rend_b12_*  two stretches of a rendered piece where a converted voice is laid over the recording (picture and sound)
"""
import os
import sys
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import lip_sync as L  # noqa: E402
import piece_lip_sync as P  # noqa: E402
from mfcc import mfcc  # noqa: E402

F = np.load(os.path.join(HERE, 'fixtures.npz'))
RULE = {'max_offset_ms': 120, 'min_confidence': 3.0}
PAD_STEPS = 100        # the fixture sound starts 1 s (100 steps of 10 ms) before the stretch


def sound_at(shift_ms):
    """The sound embeddings as a stretch read `shift_ms` later (+) or earlier (-) than the picture."""
    return F['pos_A'].astype('float32')[PAD_STEPS - shift_ms // 10:]


def measure(V, A):
    return L.score(V.astype('float32'), A.astype('float32'))


class Positive(unittest.TestCase):
    def test_own_voice_passes(self):
        m = measure(F['pos_V'], sound_at(0))
        self.assertGreater(m['confidence'], 4.0)
        self.assertLessEqual(abs(m['offset_ms']), 60)
        self.assertEqual(L.judge(m, RULE, 1.0, 4.0)[0], 'pass')

    def test_delay_is_recovered_with_its_sign(self):
        base = measure(F['pos_V'], sound_at(0))['offset_ms']
        for ms in (200, 500, -200):
            m = measure(F['pos_V'], sound_at(ms))
            self.assertEqual(m['offset_ms'] - base, ms, ms)


class Negative(unittest.TestCase):
    def test_sound_200_and_500_ms_late_fail(self):
        for ms in (200, 500):
            m = measure(F['pos_V'], sound_at(ms))
            verdict, reasons = L.judge(m, RULE, 1.0, 4.0)
            self.assertEqual(verdict, 'fail', ms)
            self.assertIn('ms from the picture', reasons[0])

    def test_another_stretchs_sound_fails_on_confidence(self):
        m = measure(F['pos_V'][:60], F['other_A'])
        self.assertLess(m['confidence'], RULE['min_confidence'])
        self.assertEqual(L.judge(m, RULE, 1.0, 2.4)[0], 'fail')

    def test_converted_voice_stretches_fail(self):
        for name in ('rend_b2', 'rend_b12'):
            m = measure(F[name + '_V'], F[name + '_A'])
            self.assertEqual(L.judge(m, RULE, 1.0, 2.4)[0], 'fail', name)
            self.assertLess(m['confidence'], 2.5, name)


class Judge(unittest.TestCase):
    def test_no_face_cannot_be_measured_and_never_passes(self):
        self.assertEqual(L.judge(None, RULE, 0.3, 4.0)[0], 'cannot_measure')

    def test_too_short_cannot_be_measured(self):
        self.assertEqual(L.judge(None, RULE, 1.0, 1.0)[0], 'cannot_measure')

    def test_the_rule_is_required(self):
        with self.assertRaises(L.Refusal):
            L.measure({'video': {'file': 'x', 'start': 0, 'end': 5}, 'rule': {}})

    def test_per_second_follows_the_pictures(self):
        m = measure(F['pos_V'], sound_at(0))
        seconds = L.per_second(m['frame_confidence'])
        self.assertEqual(len(seconds), 4)
        self.assertTrue(all(s['confidence'] > 2 for s in seconds))


class Mfcc(unittest.TestCase):
    def test_matches_python_speech_features(self):
        try:
            import python_speech_features as p
        except ImportError:
            self.skipTest('python_speech_features is not installed')
        x = (np.random.default_rng(1).standard_normal(48000) * 3000).astype(np.int16)
        self.assertLess(np.abs(p.mfcc(x, 16000) - mfcc(x)).max(), 1e-9)

    def test_shape(self):
        self.assertEqual(mfcc(np.ones(16000, dtype=np.int16) * 100).shape, (99, 13))


EDIT = {'encode': {'fps': '24000/1001'}, 'spine': {'segments': [{'frames': 720}, {'frames': 720}]}, 'audio_graph': {'narration': [
    {'artifact': 'a.wav', 'start': 0.0, 'in': 0.0, 'out': 3.0},
    {'artifact': 'plans/audio/C1_1.00_4.00.wav', 'start': 2.98, 'in': 0.11, 'out': 2.6, 'converted_voice': True},
    {'artifact': 'voice/line.wav', 'start': 8.0},
    {'artifact': 'plans/audio/C2_9.00_12.00.wav', 'start': 20.0, 'in': 0.0, 'out': 4.0, 'converted_voice': True}]}}


class Spans(unittest.TestCase):
    def test_tail_window_uses_the_declared_30_fps_clock(self):
        edit = {'encode': {'fps': '30/1'}, 'spine': {'segments': [{'frames': 1311}]}}
        self.assertEqual(P.piece_seconds(edit), 43.7)
        self.assertEqual(P.window({'start': 43.1, 'end': 43.6}, P.piece_seconds(edit)), (41.7, 43.7, True))

    def test_fractional_and_integer_clock_forms_preserve_their_duration(self):
        for rate, frames, seconds in [('30000/1001', 30000, 1001), ([24000, 1001], 24000, 1001), (25, 250, 10)]:
            edit = {'encode': {'fps': rate}, 'spine': {'segments': [{'frames': frames}]}}
            self.assertEqual(P.piece_seconds(edit), seconds)

    def test_missing_or_invalid_cut_clock_never_guesses_a_frame_rate(self):
        for rate in [None, 0, -30, '0/0', 'not-a-rate', True, [30, 0], [True, 1]]:
            with self.assertRaisesRegex(L.Refusal, 'positive encode.fps'):
                P.piece_seconds({'encode': {'fps': rate}, 'spine': {'segments': [{'frames': 30}]}})
        for frames in [0, -1, 1.5, True]:
            with self.assertRaisesRegex(L.Refusal, 'positive whole frame count'):
                P.piece_seconds({'encode': {'fps': '30/1'}, 'spine': {'segments': [{'frames': frames}]}})

    def test_only_marked_placements_are_spans_and_the_name_is_never_read(self):
        spans = P.converted_spans(EDIT)
        self.assertEqual([(s['start'], round(s['end'], 2)) for s in spans], [(2.98, 5.47), (20.0, 24.0)])

    def test_unmarked_edit_has_none(self):
        self.assertEqual(P.converted_spans({'audio_graph': {'narration': [{'artifact': 'plans/audio/C1.wav', 'start': 1, 'in': 0, 'out': 2}]}}), [])

    def test_marked_placement_without_in_out_is_refused(self):
        with self.assertRaises(L.Refusal):
            P.converted_spans({'audio_graph': {'narration': [{'artifact': 'x.wav', 'start': 1, 'converted_voice': True}]}})

    def test_short_span_is_widened_inside_the_piece(self):
        self.assertEqual(P.window({'start': 5.0, 'end': 5.5}, 60.0), (4.25, 6.25, True))
        self.assertEqual(P.window({'start': 0.1, 'end': 0.6}, 60.0), (0.0, 2.0, True))
        self.assertEqual(P.window({'start': 59.5, 'end': 60.0}, 60.0), (58.0, 60.0, True))
        self.assertEqual(P.window({'start': 5.0, 'end': 8.0}, 60.0), (5.0, 8.0, False))

    def test_no_converted_span_passes_without_loading_a_model(self):
        import json, tempfile
        with tempfile.NamedTemporaryFile('w', suffix='.json') as f:
            json.dump({'audio_graph': {'narration': []}}, f)
            f.flush()
            out = P.run({'edit': f.name, 'piece': {'file': 'x'}, 'rule': {}})
        self.assertEqual((out['verdict'], out['converted_spans'], out['spans']), ('pass', 0, []))


    def test_a_span_that_cannot_be_read_fails_by_name_and_the_others_are_still_measured(self):
        import json, tempfile
        edit = {'encode': {'fps': '24000/1001'}, 'spine': {'segments': [{'frames': 720}]}, 'audio_graph': {'narration': [
            {'artifact': 'a.wav', 'start': 1.0, 'in': 0.0, 'out': 3.0, 'converted_voice': True},
            {'artifact': 'b.wav', 'start': 10.0, 'in': 0.0, 'out': 3.0, 'converted_voice': True}]}}
        calls = []

        def measure(request, **_):
            calls.append(request['video']['start'])
            if request['video']['start'] == 1.0:
                raise L.Refusal('no sound was read')
            return {'verdict': 'pass', 'reasons': []}
        real = (L.measure, L.load_model, L.detector)
        L.measure, L.load_model, L.detector = measure, lambda d: None, lambda: None
        try:
            with tempfile.NamedTemporaryFile('w', suffix='.json') as f:
                json.dump(edit, f)
                f.flush()
                out = P.run({'edit': f.name, 'piece': {'file': 'x'}, 'rule': {}})
        finally:
            L.measure, L.load_model, L.detector = real
        self.assertEqual((out['verdict'], out['failed'], calls), ('fail', [0], [1.0, 10.0]))
        self.assertEqual(out['spans'][0]['verdict'], 'cannot_measure')
        self.assertIn('no sound was read', out['spans'][0]['reasons'][0])


class NoTalkingFace(unittest.TestCase):
    RULE = {'max_offset_ms': 120, 'min_confidence': 3.0, 'min_face_fraction': 0.8}

    def run_with(self, answers):
        import json, tempfile
        edit = {'encode': {'fps': '24000/1001'}, 'spine': {'segments': [{'frames': 720}]}, 'audio_graph': {'narration': [
            {'artifact': 'a.wav', 'start': 1.0 + 5 * i, 'in': 0.0, 'out': 3.0, 'converted_voice': True} for i in range(len(answers))]}}
        queue = list(answers)
        real = (L.measure, L.load_model, L.detector)
        L.measure, L.load_model, L.detector = (lambda request, **_: dict(queue.pop(0))), (lambda d: None), (lambda: None)
        try:
            with tempfile.NamedTemporaryFile('w', suffix='.json') as f:
                json.dump(edit, f)
                f.flush()
                return P.run({'edit': f.name, 'piece': {'file': 'x'}, 'rule': self.RULE})
        finally:
            L.measure, L.load_model, L.detector = real

    def test_a_converted_span_with_no_talking_face_passes_with_its_state(self):
        out = self.run_with([{'verdict': 'cannot_measure', 'reasons': ['a face was found in 36% of the pictures (needs 80%)'], 'faces_found_fraction': 0.359}])
        self.assertEqual((out['verdict'], out['failed']), ('pass', []))
        self.assertEqual((out['spans'][0]['state'], out['spans'][0]['absolute_verdict']), ('no talking face shown', 'cannot_measure'))

    def test_a_span_that_cannot_be_measured_for_any_other_reason_still_fails(self):
        out = self.run_with([{'verdict': 'cannot_measure', 'reasons': ['too short'], 'faces_found_fraction': None}])
        self.assertEqual((out['verdict'], out['failed']), ('fail', [0]))

    def test_a_face_that_was_there_and_failed_is_not_excused(self):
        out = self.run_with([{'verdict': 'fail', 'reasons': ['0.5'], 'faces_found_fraction': 1.0, 'offset_ms': -130},
                             {'verdict': 'cannot_measure', 'reasons': ['x'], 'faces_found_fraction': 0.1}])
        self.assertEqual((out['verdict'], out['failed']), ('fail', [0]))
        self.assertEqual(out['spans'][1]['state'], 'no talking face shown')


class NotApplicable(unittest.TestCase):
    """The measure applies only where the recording's kept word times say someone speaks, and the face is big enough to judge."""
    REC = '1f:' + 'ab' * 32
    WORDS = [{'text': 'backswing.', 'start': 100.5, 'end': 101.88}, {'text': 'So', 'start': 108.06, 'end': 108.3}, {'text': 'now', 'start': 108.3, 'end': 108.6}]

    def run_piece(self, spans, rule=None, measure=None):
        import json, tempfile, os
        edit = {'encode': {'fps': '24000/1001'}, 'spine': {'segments': [{'frames': 2400}]}, 'audio_graph': {'narration': [
            {'artifact': 'a.wav', 'start': s, 'in': 0.0, 'out': e - s, 'converted_voice': True, 'original': {'recording': self.REC, 'identity': self.REC, 'in': o}}
            for s, e, o in spans]}}
        calls = []
        real = (L.measure, L.load_model, L.detector)
        L.measure = lambda request, **_: calls.append(request) or (measure or (lambda: {'verdict': 'pass', 'reasons': [], 'offset_ms': 40, 'confidence': 5.0}))()
        L.load_model, L.detector = (lambda d: None), (lambda: None)
        with tempfile.TemporaryDirectory() as d:
            json.dump({'source': self.REC, 'words': self.WORDS}, open(os.path.join(d, 'C6824.words.json'), 'w'))
            json.dump(edit, open(os.path.join(d, 'edit.json'), 'w'))
            try:
                out = P.run({'edit': os.path.join(d, 'edit.json'), 'piece': {'file': 'x'}, 'words': {'folder': d},
                             'rule': rule or {'max_offset_ms': 120, 'min_confidence': 3.0}})
            finally:
                L.measure, L.load_model, L.detector = real
        return out, calls

    def test_b28_nobody_speaks_in_the_source_so_it_is_not_applicable_and_nothing_is_measured(self):
        out, calls = self.run_piece([(10.0, 14.75, 103.25)])
        self.assertEqual((out['verdict'], out['failed'], calls), ('pass', [], []))
        s = out['spans'][0]
        self.assertEqual((s['verdict'], s['spoken_seconds']), ('not_applicable', 0.0))
        self.assertIn('no one is speaking', s['reasons'][0])

    def test_a_talking_span_is_measured_and_a_failure_still_fails(self):
        out, calls = self.run_piece([(10.0, 12.0, 100.0)], measure=lambda: {'verdict': 'fail', 'reasons': ['x'], 'offset_ms': 300, 'confidence': 1.0})
        self.assertEqual((out['verdict'], out['failed'], len(calls)), ('fail', [0], 1))
        self.assertGreater(out['spans'][0]['spoken_seconds'], 0.5)

    def test_the_least_speech_is_a_rule_number(self):
        out, _ = self.run_piece([(10.0, 12.0, 107.0)], rule={'max_offset_ms': 120, 'min_confidence': 3.0, 'min_speech_s': 0.6})
        self.assertEqual((out['spans'][0]['verdict'], round(out['spans'][0]['spoken_seconds'], 2)), ('not_applicable', 0.54))
        out, _ = self.run_piece([(10.0, 12.0, 107.0)], rule={'max_offset_ms': 120, 'min_confidence': 3.0, 'min_speech_s': 0.3})
        self.assertEqual(out['spans'][0]['verdict'], 'pass')

    def test_a_face_too_small_to_judge_is_not_applicable(self):
        import numpy as np
        real = (L.read_frames, L.face_crops, L.crop_all, L.embed_video)
        L.read_frames = lambda *a, **k: iter([np.zeros((4, 4, 3), dtype=np.uint8)] * 100)
        L.face_crops = lambda frames, app: (np.array([[0.0, 0.0, 12.0, 20.0]] * 100), 1.0, 100)
        L.crop_all = lambda *a: (_ for _ in ()).throw(AssertionError('a face too small is never embedded'))
        real_models = (L.load_model, L.detector, L.read_sound)
        L.read_sound = lambda *a: np.ones(32000, dtype=np.int16)
        L.load_model, L.detector = (lambda d: None), (lambda: None)
        try:
            out = L.measure({'video': {'file': 'x', 'start': 0, 'end': 4}, 'rule': {'max_offset_ms': 120, 'min_confidence': 3.0, 'min_face_px': 40}})
            # a rule with no min_face_px does not exclude (the face is then measured: crop_all is reached)
            with self.assertRaises(AssertionError):
                L.measure({'video': {'file': 'x', 'start': 0, 'end': 4}, 'rule': {'max_offset_ms': 120, 'min_confidence': 3.0}})
        finally:
            L.read_frames, L.face_crops, L.crop_all, L.embed_video = real
            L.load_model, L.detector, L.read_sound = real_models
        self.assertEqual((out['verdict'], out['face_height_px']), ('not_applicable', 20.0))
        self.assertIn('20 px tall in the picture (at least 40 px', out['reasons'][0])


class EverySpan(unittest.TestCase):
    """Every placement that names its recording is looked at: converted or own voice, with the same speech and face rules."""
    REC = NotApplicable.REC
    RULE = {'max_offset_ms': 120, 'min_confidence': 3.0, 'min_face_fraction': 0.8}

    def run_edit(self, narration, measure, words=None):
        import json, tempfile, os
        edit = {'encode': {'fps': '24000/1001'}, 'spine': {'segments': [{'frames': 2400}]}, 'audio_graph': {'narration': narration}}
        real = (L.measure, L.load_model, L.detector)
        calls = []
        L.measure = lambda request, **_: calls.append(request['video']) or dict(measure)
        L.load_model, L.detector = (lambda d: None), (lambda: None)
        with tempfile.TemporaryDirectory() as d:
            json.dump({'source': self.REC, 'words': words or [{'text': 'talk', 'start': 0.0, 'end': 500.0}]}, open(os.path.join(d, 'a.words.json'), 'w'))
            json.dump(edit, open(os.path.join(d, 'edit.json'), 'w'))
            try:
                out = P.run({'edit': os.path.join(d, 'edit.json'), 'piece': {'file': 'x'}, 'words': {'folder': d}, 'rule': self.RULE})
            finally:
                L.measure, L.load_model, L.detector = real
        return out, calls

    def own(self, start=10.0, **more):
        return {'artifact': 'src', 'start': start, 'in': 0.0, 'out': 3.0, 'recording': {'identity': self.REC, 'in': 100.0}, **more}

    def test_an_own_voice_span_is_measured_and_a_low_confidence_inside_the_offset_limit_passes(self):
        out, calls = self.run_edit([self.own()], {'verdict': 'fail', 'reasons': ['low'], 'offset_ms': -70, 'confidence': 2.04})
        self.assertEqual((out['verdict'], out['own_voice_spans'], out['converted_spans'], len(calls)), ('pass', 1, 0, 1))
        self.assertEqual(out['spans'][0]['judged_by'], 'own voice: offset only')

    def test_an_own_voice_span_off_by_more_than_the_limit_fails(self):
        out, _ = self.run_edit([self.own()], {'verdict': 'fail', 'reasons': ['off'], 'offset_ms': 300, 'confidence': 5.0})
        self.assertEqual((out['verdict'], out['failed']), ('fail', [0]))

    def test_an_own_voice_span_with_no_face_is_not_applicable_not_a_failure(self):
        out, _ = self.run_edit([self.own()], {'verdict': 'cannot_measure', 'reasons': ['no face'], 'faces_found_fraction': 0.1})
        self.assertEqual((out['verdict'], out['spans'][0]['verdict']), ('pass', 'not_applicable'))

    def test_a_placement_with_neither_mark_is_never_looked_at(self):
        out, calls = self.run_edit([{'artifact': 'music', 'start': 0, 'in': 0, 'out': 5}], {'verdict': 'fail'})
        self.assertEqual((out['verdict'], calls), ('pass', []))

    def test_seconds_with_no_mouth_on_screen_are_left_out_and_a_span_with_too_little_left_is_not_applicable(self):
        out, calls = self.run_edit([self.own(out=9.0, no_mouth_on_screen=[[12.0, 14.0]])], {'verdict': 'pass', 'reasons': [], 'offset_ms': 10, 'confidence': 5.0})
        self.assertEqual(calls[0]['start'], 14.0, 'the longest stretch with a mouth: 14 to 19')
        self.assertEqual(calls[0]['end'], 19.0)
        out, calls = self.run_edit([self.own(no_mouth_on_screen=[[9.0, 12.0]])], {'verdict': 'pass'})
        self.assertEqual((out['spans'][0]['verdict'], calls), ('not_applicable', []))

    def test_a_voiced_line_over_a_silent_picture_is_not_applicable_and_over_speech_is_measured(self):
        line = {'artifact': 'take.wav', 'start': 100.0, 'picture_over': [
            {'recording': {'identity': self.REC, 'in': 1000.0}, 'at': 0.0, 'secs': 4.0},
            {'recording': {'identity': self.REC, 'in': 10.0}, 'at': 4.0, 'secs': 3.0}]}
        words = [{'text': 'hello', 'start': 10.0, 'end': 13.0}]
        out, calls = self.run_edit([line], {'verdict': 'pass', 'reasons': [], 'offset_ms': 20, 'confidence': 5.0}, words=words)
        self.assertEqual([x['verdict'] for x in out['spans']], ['not_applicable', 'pass'])
        self.assertEqual((out['converted_spans'], len(calls)), (2, 1))
        self.assertEqual((calls[0]['start'], calls[0]['end']), (104.0, 107.0))

    def test_mouth_window_keeps_the_longest_stretch(self):
        self.assertEqual(P.mouth_window({'no_mouth_on_screen': [[4.0, 5.0]]}, 0.0, 10.0), (5.0, 10.0))
        self.assertEqual(P.mouth_window({'no_mouth_on_screen': [[0.0, 9.0]]}, 0.0, 10.0), None)
        self.assertEqual(P.mouth_window({'no_mouth_on_screen': []}, 2.0, 6.0), (2.0, 6.0))


class VoiceOver(unittest.TestCase):
    """With no kept word times handed in, the picture's own recording is heard over the stretch: a voice laid over a picture where nobody speaks
    is not_applicable (voice-over); a stretch where the visible speaker talks is measured with the same limits (Dec 9 2026, a short tennis
    lesson, cut 1f:a4f6a8bc: the hook and title voice lines over swing footage of C2979 69.4-72.68 s and 112.2-114.46 s, where the
    recording's kept words hold 0.00 s of speech, failed at -340 ms and +500 ms because the request named no words)."""
    REC = NotApplicable.REC
    RULE = {'max_offset_ms': 120, 'min_confidence': 3.0, 'min_face_fraction': 0.8, 'max_confidence_drop': 2.0, 'max_offset_change_ms': 80}
    SPEECH = [(12.265, 16.38)]          # source seconds of C2979 where the person talks on camera (heard: 2.47 s of words in 12.055-16.8)

    class Hearing:
        def __init__(self, speech, fails=None):
            self.speech, self.fails, self.asked = speech, fails, []

        def __call__(self, request):
            import json
            self.asked.append((request['source'], request['from'], request['to']))
            if self.fails:
                raise self.fails
            words = [{'text': 'w', 'start': max(a, request['from']), 'end': min(b, request['to'])} for a, b in self.speech if b > request['from'] and a < request['to']]
            with open(request['out'], 'w') as f:
                json.dump({'source': request['source'], 'timing': 'word', 'words': words}, f)
            return {'out': request['out'], 'words': len(words)}

    def run_edit(self, narration, measure, hearing, words=None, stream=None):
        import json, tempfile, os
        edit = {'encode': {'fps': [30, 1]}, 'spine': {'segments': [{'frames': 1056}]}, 'audio_graph': {'narration': narration}}
        real = (L.measure, L.load_model, L.detector, P.hearing)
        calls = []

        def measured(request, **_):
            calls.append(request)
            return dict(measure(request))
        L.measure, L.load_model, L.detector, P.hearing = measured, (lambda d: None), (lambda: None), (lambda: hearing)
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, 'edit.json'), 'w') as f:
                json.dump(edit, f)
            request = {'edit': os.path.join(d, 'edit.json'), 'piece': {'file': 'x'}, 'rule': self.RULE, 'stream': stream or {'base': 'http://127.0.0.1:1/r/'}}
            if words is not None:
                with open(os.path.join(d, 'c.words.json'), 'w') as f:
                    json.dump({'source': self.REC, 'words': words}, f)
                request['words'] = {'folder': d}
            try:
                out = P.run(request)
            finally:
                L.measure, L.load_model, L.detector, P.hearing = real
        return out, calls

    def hook(self, start=0.0, recording_in=69.4, secs=3.28):
        return {'artifact': 'voice/hook.wav', 'start': start, 'picture_over': [{'at': 0, 'secs': secs, 'recording': {'identity': self.REC, 'in': recording_in}}]}

    def test_a_voice_over_laid_on_swing_footage_is_not_applicable_and_nothing_is_measured(self):
        hearing = self.Hearing(self.SPEECH)
        out, calls = self.run_edit([self.hook(), self.hook(3.3, 112.2, 2.26)], lambda r: {'verdict': 'fail', 'reasons': ['x'], 'offset_ms': -340, 'confidence': 0.46}, hearing)
        self.assertEqual((out['verdict'], out['failed'], calls), ('pass', [], []))
        for span in out['spans']:
            self.assertEqual((span['verdict'], span['state'], span['speech_from'], span['spoken_seconds']), ('not_applicable', 'voice-over', 'heard', 0.0))
            self.assertIn('the voice is a voice-over', span['reasons'][0])
        self.assertEqual(hearing.asked[0], ('http://127.0.0.1:1/r/' + self.REC + '/audio', 69.4, 72.68), 'the recording\'s own sound, its sound-only address, over the stretch')
        self.assertEqual(out['spans'][0]['recording'], {'identity': self.REC, 'from': 69.4})

    def test_own_speech_on_camera_is_heard_and_measured_as_before(self):
        own = {'artifact': 'src.wav', 'start': 11.8333, 'in': 0.005, 'out': 4.75, 'recording': {'identity': self.REC, 'in': 12.055}}
        out, calls = self.run_edit([own], lambda r: {'verdict': 'fail', 'reasons': ['low'], 'offset_ms': 30, 'confidence': 2.0}, self.Hearing(self.SPEECH))
        self.assertEqual((out['verdict'], len(calls), out['spans'][0]['judged_by'], out['spans'][0]['speech_from']), ('pass', 1, 'own voice: offset only', 'heard'))
        self.assertGreater(out['spans'][0]['spoken_seconds'], 0.5)
        out, _ = self.run_edit([own], lambda r: {'verdict': 'fail', 'reasons': ['off'], 'offset_ms': 300, 'confidence': 5.0}, self.Hearing(self.SPEECH))
        self.assertEqual((out['verdict'], out['failed']), ('fail', [0]), 'an own-voice span off by more than max_offset_ms still fails')

    def test_a_converted_voice_over_the_speakers_own_talking_picture_is_still_measured_with_the_same_limits(self):
        def measure(request):
            if request.get('audio'):          # the same picture with the recording's own sound
                return {'verdict': 'pass', 'reasons': [], 'offset_ms': 40, 'confidence': 5.9}
            return {'verdict': 'fail', 'reasons': ['absolute'], 'offset_ms': -140, 'confidence': 1.7}
        out, calls = self.run_edit([self.hook(0.0, 12.055, 4.7)], measure, self.Hearing(self.SPEECH))
        span = out['spans'][0]
        self.assertEqual((out['verdict'], out['failed'], len(calls)), ('fail', [0], 2))
        self.assertEqual((span['converted'], span['judged_by'], span['offset_change_ms'], span['speech_from']), (True, 'original', -180, 'heard'))
        self.assertTrue(any('at most 80 ms' in r for r in span['reasons']))

    def test_a_piece_read_from_its_local_file_still_hears_its_recordings_through_a_stream_started_for_them(self):
        # Dec 9 2026, cut 1f:a4f6a8bc: the checks gather handed the piece as its verified local copy with the caller's label and no
        # stream address, so no stream was started and all six spans were "neither read nor heard (give stream.base)"
        import contextlib
        started = []

        @contextlib.contextmanager
        def files_stream(identities, options):
            started.append((list(identities), dict(options)))
            yield {'base': 'http://127.0.0.1:2/s/'}
        real = (L.files_stream, L.stream_total)
        L.files_stream, L.stream_total = files_stream, (lambda stream: 7)
        try:
            hearing = self.Hearing(self.SPEECH)
            out, calls = self.run_edit([self.hook()], lambda r: {'verdict': 'pass', 'reasons': [], 'offset_ms': 0, 'confidence': 9.0}, hearing,
                                       stream={'caller': 'checks-run-c5', 'run': 'run-1'})
        finally:
            L.files_stream, L.stream_total = real
        self.assertEqual(started, [([self.REC], {'caller': 'checks-run-c5', 'run': 'run-1', 'read_cap_bytes': 5_000_000 + 15_000_000 + 30_000_000})],
                         'only what is read by identity: the recording heard and its original sound, never the piece read from its file')
        self.assertEqual(hearing.asked[0][0], 'http://127.0.0.1:2/s/' + self.REC + '/audio')
        self.assertEqual((out['verdict'], out['spans'][0]['state'], out['spans'][0]['speech_from'], out['files']), ('pass', 'voice-over', 'heard',
                                                                                                                 {'read_bytes': 7, 'read_cap_bytes': 50_000_000}))

    def test_a_piece_read_from_its_file_with_nothing_read_by_identity_starts_no_stream(self):
        own = {'artifact': 'src.wav', 'start': 11.8333, 'in': 0.005, 'out': 4.75, 'recording': {'identity': self.REC, 'in': 12.055}}
        real = L.files_stream
        L.files_stream = lambda *a: self.fail('nothing is read by identity: no stream is started')
        try:
            out, calls = self.run_edit([own], lambda r: {'verdict': 'pass', 'reasons': [], 'offset_ms': 30, 'confidence': 6.0}, self.Hearing([]),
                                       words=[{'text': 'Hips', 'start': 12.3, 'end': 14.9}], stream={'caller': 'checks-run-c5'})
        finally:
            L.files_stream = real
        self.assertEqual((out['verdict'], len(calls), out['spans'][0]['speech_from']), ('pass', 1, 'kept word times'))

    def test_a_recording_that_cannot_be_heard_fails_by_name_and_is_never_measured(self):
        hearing = self.Hearing(self.SPEECH, fails=L.Refusal('ffmpeg: 403 Forbidden'))
        out, calls = self.run_edit([self.hook()], lambda r: {'verdict': 'pass', 'reasons': [], 'offset_ms': 0, 'confidence': 9.0}, hearing)
        self.assertEqual((out['verdict'], out['failed'], calls, out['spans'][0]['verdict']), ('fail', [0], [], 'cannot_measure'))
        self.assertIn('neither read from its kept word times nor heard (ffmpeg: 403 Forbidden)', out['spans'][0]['reasons'][0])

    def test_kept_word_times_are_read_first_and_nothing_is_heard(self):
        hearing = self.Hearing([], fails=AssertionError('kept words were handed in: nothing is heard'))
        out, calls = self.run_edit([self.hook()], lambda r: {'verdict': 'pass'}, hearing, words=[{'text': 'Watch,', 'start': 6.41, 'end': 6.515}])
        self.assertEqual((out['spans'][0]['verdict'], out['spans'][0]['speech_from'], hearing.asked, calls), ('not_applicable', 'kept word times', [], []))

    def test_the_word_timer_runs_as_its_own_program_and_a_sound_it_cannot_read_is_refused_by_name(self):
        import tempfile, os
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaisesRegex(L.Refusal, 'the word timer: '):
                P.hearing()({'source': os.path.join(d, 'no-such-sound.wav'), 'out': os.path.join(d, 'w.json'), 'from': 0.0, 'to': 2.0})

    def test_only_recordings_without_kept_words_are_heard_and_each_once(self):
        other = '1f:' + 'ef' * 32
        spans = [{'recording': {'identity': self.REC, 'in': 1}}, {'original': {'identity': self.REC, 'in': 5}}, {'recording': {'identity': other, 'in': 1}},
                 {'original': {'file': '/kept/a.wav', 'in': 0}}, {}]
        self.assertEqual(P.to_hear(spans, {other: []}), [self.REC])


class SmallFace(unittest.TestCase):
    RULE = {'max_offset_ms': 120, 'min_confidence': 3.0}

    def test_a_small_face_with_low_confidence_is_judged_by_its_offset_alone(self):
        m = {'offset_ms': 60, 'confidence': 1.7}
        self.assertEqual(L.judge(m, {**self.RULE, 'min_face_px_for_confidence': 55}, 1.0, 5.0, 46.0)[0], 'pass')
        self.assertEqual(L.judge(m, {**self.RULE, 'min_face_px_for_confidence': 55}, 1.0, 5.0, 60.0)[0], 'fail')
        self.assertEqual(L.judge(m, self.RULE, 1.0, 5.0, 46.0)[0], 'fail', 'without the rule number nothing changes')

    def test_a_small_face_whose_sound_is_shifted_still_fails(self):
        m = {'offset_ms': 260, 'confidence': 1.8}
        verdict, reasons = L.judge(m, {**self.RULE, 'min_face_px_for_confidence': 55}, 1.0, 5.0, 46.0)
        self.assertEqual(verdict, 'fail')
        self.assertIn('+260 ms', reasons[0])


class Relative(unittest.TestCase):
    """A span is judged by what the conversion changed when the original sound is known."""
    RULE = {'max_offset_ms': 120, 'min_confidence': 3.0, 'max_confidence_drop': 2.0, 'max_offset_change_ms': 80}

    def judged(self, converted, reference, original=None, rule=None):
        asked = []

        def measure(request, **_):
            asked.append(request['audio'])
            if isinstance(reference, Exception):
                raise reference
            return {'verdict': 'x', **reference}
        real = L.measure
        L.measure = measure
        try:
            answer = {'verdict': 'fail', 'reasons': ['absolute'], **converted}
            span = {'start': 3.0, 'original': original or {'identity': '1f:' + 'cd' * 32, 'in': 100.0}}
            P.judge_against_original({'piece': {'file': 'x'}, 'rule': rule or self.RULE}, span, (2.5, 5.0), None, answer, None, None, 'cpu')
        finally:
            L.measure = real
        return answer, asked

    def test_the_measured_pair_from_the_austin_piece_fails_on_both_changes(self):
        a, asked = self.judged({'offset_ms': -130, 'confidence': 1.692}, {'offset_ms': 50, 'confidence': 5.912})
        self.assertEqual((a['verdict'], a['judged_by'], a['confidence_drop'], a['offset_change_ms']), ('fail', 'original', 4.22, -180))
        self.assertEqual(len(a['reasons']), 3, a['reasons'])
        self.assertIn('lost 4.22 of confidence (5.91 with the original sound, 1.69 converted; at most 2.00)', a['reasons'][0])
        self.assertEqual(asked, [{'identity': '1f:' + 'cd' * 32, 'start': 99.5}], 'the original at piece time 2.5 is in + (2.5 - span start 3.0)')

    def test_action_footage_that_scores_low_with_its_own_voice_passes_when_the_conversion_changed_nothing(self):
        a, _ = self.judged({'offset_ms': -60, 'confidence': 1.9}, {'offset_ms': -70, 'confidence': 2.04})
        self.assertEqual((a['verdict'], a['reasons'], a['absolute_verdict']), ('pass', [], 'fail'))

    def test_a_kept_original_file_is_read_by_its_file(self):
        a, asked = self.judged({'offset_ms': 40, 'confidence': 5.0}, {'offset_ms': 50, 'confidence': 5.2}, {'file': '/kept/c.wav', 'in': 1.0})
        self.assertEqual((a['verdict'], a['reference']['source']), ('pass', 'file'))
        self.assertEqual(asked, [{'file': '/kept/c.wav', 'start': 0.5}])

    def test_an_original_that_cannot_be_read_leaves_the_absolute_verdict(self):
        a, _ = self.judged({'offset_ms': -130, 'confidence': 1.7}, L.Refusal('no sound was read'))
        self.assertEqual((a['verdict'], a['reasons'], a['reference']['verdict']), ('fail', ['absolute'], 'cannot_measure'))

    def test_without_the_two_limits_no_original_is_read(self):
        self.assertFalse(P.relative({'rule': {'max_offset_ms': 120, 'min_confidence': 3.0}}))
        self.assertTrue(P.relative({'rule': self.RULE}))


class Stream(unittest.TestCase):
    RUNNER = os.path.join(HERE, 'fixtures', 'fake_files_stream.mjs')

    def test_a_stream_is_started_with_the_callers_budget_and_ended(self):
        ident = '1f:' + 'ab' * 32
        with L.files_stream([ident, ident], {'runner': self.RUNNER, 'caller': 'lane', 'read_cap_bytes': 5}) as stream:
            self.assertEqual(stream['base'], 'http://127.0.0.1:1/test-1-lane-5/', 'one identity once, the caller and the budget as asked')
            process_ids = subprocess_children()
        self.assertTrue(process_ids)
        self.assertEqual([p for p in subprocess_children() if p in process_ids], [], 'the stream process ended with the block')

    def test_a_call_that_names_no_label_is_refused_by_name(self):
        with self.assertRaisesRegex(L.Refusal, 'caller_not_named'):
            with L.files_stream([], {'runner': os.path.join(HERE, 'fixtures', 'silent.mjs')}):
                pass

    def test_the_explicit_run_binding_reaches_the_stream_unchanged(self):
        from unittest.mock import patch
        ident = '1f:' + 'ab' * 32
        with patch.dict(os.environ, {'WF_RUN': 'different-inherited-run'}):
            with L.files_stream([ident], {'runner': self.RUNNER, 'caller': 'lane', 'read_cap_bytes': 170000000,
                                         'run': '1796400558-45470421690000'}) as stream:
                self.assertEqual(stream['base'], 'http://127.0.0.1:1/test-1-lane-170000000-run-1796400558-45470421690000/')
            self.assertEqual(os.environ['WF_RUN'], 'different-inherited-run')

    def test_a_stream_that_gives_no_address_is_refused(self):
        with self.assertRaises(L.Refusal):
            with L.files_stream([], {'runner': os.path.join(HERE, 'fixtures', 'silent.mjs'), 'caller': 'lane'}):
                pass


class SpansReuseTheirKeptAnswers(unittest.TestCase):
    """measure_spans keeps each span's answer under its recipe key and reuses it while the key is unchanged (Dec 9 2026: a
    correction of run 1796769923 measured all 128.9 s of lip sync again although its captions were what changed)."""

    def setUp(self):
        import tempfile
        from unittest import mock
        self.folder = tempfile.mkdtemp()
        self.measured = []

        def measure(request, **_):
            self.measured.append(request['video']['start'])
            return {'verdict': 'pass', 'offset_ms': 0, 'confidence': 6.0, 'reasons': []}
        self.drawn = {}
        patches = [mock.patch.object(L, 'measure', measure), mock.patch.object(L, 'device_for', lambda: 'cpu'),
                   mock.patch.object(L, 'load_model', lambda device: None), mock.patch.object(L, 'detector', lambda: None),
                   mock.patch.object(P, 'drawn_identity', lambda edit, start, end: [self.drawn.get(start, 'same')])]
        for one in patches:
            one.start()
            self.addCleanup(one.stop)

    def edit(self):
        return {'audio_graph': {'narration': [
            {'start': 0.0, 'in': 0.0, 'out': 3.0, 'artifact': 'a', 'converted_voice': True},
            {'start': 5.0, 'in': 0.0, 'out': 3.0, 'artifact': 'b', 'converted_voice': True}]}}

    def run_spans(self, edit, request=None):
        request = request or {'rule': RULE, 'piece': {'file': '/x/piece.mp4'}, 'reuse': {'folder': self.folder}}
        return P.measure_spans(request, P.measured_spans(edit), None, edit)

    def test_a_second_measure_of_the_same_cut_measures_nothing(self):
        first = self.run_spans(self.edit())
        self.assertEqual((len(self.measured), first['reused']), (2, 0))
        second = self.run_spans(self.edit())
        self.assertEqual((len(self.measured), second['reused']), (2, 2))
        self.assertEqual([s['verdict'] for s in second['spans']], ['pass', 'pass'])
        self.assertTrue(all(s['reused_from'].startswith('1f:') for s in second['spans']))

    def test_only_the_span_whose_drawn_captions_changed_is_measured_again(self):
        self.run_spans(self.edit())
        self.drawn[5.0] = 'a caption moved over the second span'
        again = self.run_spans(self.edit())
        self.assertEqual((self.measured, again['reused']), ([0.0, 5.0, 5.0], 1))

    def test_a_change_to_the_sound_placements_measures_every_span_again(self):
        self.run_spans(self.edit())
        changed = self.edit()
        changed['audio_graph']['narration'][0]['level'] = 0.8
        again = self.run_spans(changed)
        self.assertEqual((len(self.measured), again['reused']), (4, 0))

    def test_a_failed_span_is_kept_as_failed(self):
        self.run_spans(self.edit())
        for name in os.listdir(self.folder):
            path = os.path.join(self.folder, name)
            with open(path) as f:
                kept = __import__('json').load(f)
            kept['answer']['verdict'], kept['failed'] = 'fail', True
            with open(path, 'w') as f:
                __import__('json').dump(kept, f)
        again = self.run_spans(self.edit())
        self.assertEqual((again['verdict'], again['failed']), ('fail', [0, 1]))

    def test_no_folder_keeps_and_reuses_nothing(self):
        from unittest import mock
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('WF_WORK_PLACE', None)
            request = {'rule': RULE, 'piece': {'file': '/x/piece.mp4'}}
            self.run_spans(self.edit(), request)
            again = self.run_spans(self.edit(), request)
        self.assertEqual((len(self.measured), again['reused']), (4, 0))


class DrawnPicturesAreTheWindowIdentity(unittest.TestCase):
    def test_the_drawn_pictures_of_an_overlay_are_its_window_identity(self):
        import shutil
        import subprocess
        import tempfile
        if not shutil.which('ffmpeg'):
            self.skipTest('ffmpeg is not on PATH')
        folder = tempfile.mkdtemp()
        overlay = os.path.join(folder, 'overlay.mov')
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=32x32:d=2,format=rgba', '-f', 'lavfi', '-i',
                        'color=c=blue:s=32x32:d=2,format=rgba', '-filter_complex', '[0][1]concat=n=2:v=1', '-c:v', 'png', overlay], check=True)
        edit = {'video_overlays': [{'source_path': overlay, 'start': 0}]}
        red, red_again, blue = P.drawn_identity(edit, 0.0, 1.0), P.drawn_identity(edit, 0.5, 1.5), P.drawn_identity(edit, 2.5, 3.5)
        self.assertEqual(red, red_again)
        self.assertNotEqual(red, blue)
        self.assertIsNone(P.drawn_identity({'video_overlays': [{'source_path': os.path.join(folder, 'gone.mov')}]}, 0, 1))


def subprocess_children():
    import subprocess
    out = subprocess.run(['pgrep', '-P', str(os.getpid())], capture_output=True, text=True).stdout.split()
    return [int(x) for x in out]


if __name__ == '__main__':
    unittest.main()
