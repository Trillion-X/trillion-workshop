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


if __name__ == '__main__':
    unittest.main()
