"""mix-repeats: a short stretch of sound looped under speech fails with its times; real room, a steady hum and speech alone pass.
Why (Dec 9 2026): a 0.31 s room sample looped for 11.87 s under speech read as 'hh hh hh hh' and no check heard it. Run: python3 test/run_tests.py"""
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'do-work'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_checks import Base, FPS, add_audio, ctx_for, write_video  # noqa: E402
from rendercheck.checks import mix_repeats  # noqa: E402
from rendercheck.report import verdict  # noqa: E402

SR = 16000
SECONDS = 10.0


def speech(rng):
    """syllable-like bursts: noise shaped by a vowel-like hum, 0.08-0.3 s each with short gaps, never the same twice"""
    x = np.zeros(int(SR * SECONDS))
    t = 0.2
    while t < SECONDS - 0.4:
        n = int(SR * rng.uniform(0.08, 0.3))
        f0 = rng.uniform(100, 220)
        k = np.arange(n) / SR
        syllable = (0.6 * np.sin(2 * np.pi * f0 * k) + 0.4 * rng.standard_normal(n)) * np.hanning(n) * rng.uniform(0.1, 0.3)
        a = int(t * SR)
        x[a:a + n] += syllable
        t += n / SR + rng.uniform(0.03, 0.25)
    return x


class MixRepeats(Base):
    def video(self, name, samples):
        path = self.path(name)
        write_video(path, [np.full((90, 160, 3), 40, np.uint8)] * int(FPS * SECONDS))
        add_audio(path, samples, SR)
        return ctx_for(self.tmp, path, {})

    def test_a_short_room_sample_looped_under_speech_fails_with_its_times(self):
        rng = np.random.default_rng(3)
        sample = rng.standard_normal(int(0.31 * SR)) * 0.01
        room = np.zeros(int(SR * SECONDS))
        a, b = int(2.0 * SR), int(8.0 * SR)
        room[a:b] = np.tile(sample, (b - a) // len(sample) + 1)[:b - a]
        found = mix_repeats.run(self.video('looped.mp4', speech(rng) + room))
        self.assertEqual(verdict(found), 'FAIL', [f.message for f in found])
        failed = [f for f in found if f.status == 'FAIL']
        self.assertEqual(len(failed), 1, [f.message for f in failed])
        self.assertAlmostEqual(failed[0].data['period_s'], 0.31, delta=0.002)
        self.assertGreaterEqual(failed[0].t, 1.5)
        self.assertLessEqual(failed[0].t, 3.0)
        self.assertGreaterEqual(failed[0].t_end, 7.0)
        self.assertLessEqual(failed[0].t_end, 8.6)

    def test_real_room_a_steady_hum_and_speech_alone_pass(self):
        rng = np.random.default_rng(4)
        k = np.arange(int(SR * SECONDS)) / SR
        for name, sound in (('room.mp4', speech(rng) + rng.standard_normal(len(k)) * 0.01),
                            ('hum.mp4', speech(rng) + 0.02 * np.sin(2 * np.pi * 60 * k) + 0.01 * np.sin(2 * np.pi * 1800 * k) + 0.005 * np.sin(2 * np.pi * 3600 * k)),
                            ('speech.mp4', speech(rng))):
            found = mix_repeats.run(self.video(name, sound))
            self.assertEqual(verdict(found), 'PASS', (name, [f.message for f in found]))

    def test_a_video_with_no_sound_is_an_empty_set(self):
        path = self.path('mute.mp4')
        write_video(path, [np.full((90, 160, 3), 40, np.uint8)] * FPS)
        self.assertTrue(mix_repeats.needs(ctx_for(self.tmp, path, {})).startswith(mix_repeats.EMPTY_SET))


if __name__ == '__main__':
    unittest.main()
