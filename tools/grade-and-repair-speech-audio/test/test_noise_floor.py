"""The measure does not depend on word times: the same audio measures the same with any word times or none, and the floor
is the room's, in five hard cases (no gaps, a music bed, wind, a clone line with digital silence, a very short span)."""
import os
import sys
import tempfile
import unittest

import numpy as np
import soundfile as sf

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'read-data'))
import measure  # noqa: E402

SR = 48000
RNG = np.random.default_rng(7)


def speechlike(seconds, on=0.25, off=0.15, level=0.2):
    """bursts of shaped noise, `on` seconds each with `off` seconds between: a stand-in for syllables and pauses"""
    t = np.arange(int(seconds * SR)) / SR
    gate = ((t % (on + off)) < on).astype(np.float32) if off else np.ones_like(t, dtype=np.float32)
    voice = RNG.standard_normal(len(t)).astype(np.float32) * (0.6 + 0.4 * np.sin(2 * np.pi * 140 * t)).astype(np.float32)
    return level * gate * voice, gate


def words_of(gate, shift=0.0, smear=0.0):
    """word times from the gate: each burst a word, moved by shift and stretched over the pause after it by smear"""
    edges = np.flatnonzero(np.diff(np.concatenate([[0], gate, [0]])))
    pairs = edges.reshape(-1, 2) / SR
    return [{'text': 'w', 'start': round(a + shift, 3), 'end': round(b + shift + smear, 3)} for a, b in pairs]


class NoiseFloor(unittest.TestCase):
    def check(self, x, gate, expect=None):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'x.wav')
            sf.write(path, x, SR, subtype='PCM_24')
            seen = [measure.measure(path, w) for w in (words_of(gate), words_of(gate, shift=0.04, smear=0.12), [])]
            for m in seen[1:]:
                self.assertEqual(m, seen[0], 'the same audio measures the same with any word times or none')
            if expect:
                expect(seen[0], path)
            return seen[0]

    def test_room_noise_under_pauses(self):
        v, gate = speechlike(4.0)
        room = 0.002 * RNG.standard_normal(len(v)).astype(np.float32)
        m = self.check(v + room, gate)
        self.assertAlmostEqual(m['noise_floor_dbfs'], 20 * np.log10(0.002), delta=2.0)

    def test_no_gaps(self):
        v, gate = speechlike(3.0, off=0.0)
        m = self.check(v + 0.002 * RNG.standard_normal(len(v)).astype(np.float32), gate)
        self.assertTrue(np.isfinite(m['snr_db']))

    def test_music_bed(self):
        v, gate = speechlike(4.0)
        t = np.arange(len(v)) / SR
        bed = (0.05 * (np.sin(2 * np.pi * 220 * t) + np.sin(2 * np.pi * 330 * t))).astype(np.float32)
        m = self.check(v + bed, gate)
        self.assertLess(m['snr_db'], 20, 'a bed under every pause is the floor')

    def test_wind(self):
        v, gate = speechlike(4.0)
        rumble = np.convolve(RNG.standard_normal(len(v)), np.ones(400) / 400, mode='same').astype(np.float32) * 0.3
        m = self.check(v + rumble, gate)
        self.assertGreater(m['lf_noise_share'], 0.5, 'the floor is the wind, low in frequency')

    def test_clone_line_with_digital_silence(self):
        v, gate = speechlike(3.0)
        m = self.check(v, gate)
        self.assertGreater(m['snr_db'], 60)

    def test_very_short_span(self):
        v, gate = speechlike(0.4, on=0.2, off=0.1)
        self.check(v + 0.002 * RNG.standard_normal(len(v)).astype(np.float32), gate)

    def test_speech_runs_are_found_from_the_sound(self):
        v, gate = speechlike(2.0)
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'x.wav')
            sf.write(path, v + 0.002 * RNG.standard_normal(len(v)).astype(np.float32), SR, subtype='PCM_24')
            runs = measure.speech_runs(path)
        self.assertEqual(len(runs), 5)
        self.assertAlmostEqual(runs[1]['start'], 0.4, delta=0.03)
        self.assertAlmostEqual(runs[1]['end'], 0.65, delta=0.03)


if __name__ == '__main__':
    unittest.main()
