"""grade_and_repair_speech.cut: the part of a handle over a neighbouring word is silent, never inside the span itself."""
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'do-work'), os.path.join(HERE, '..', 'read-data')]
import grade_and_repair_speech as grader  # noqa: E402


def level_db(wav, a, b):
    out = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-ss', str(a), '-t', str(b - a), '-i', wav, '-af', 'volumedetect', '-f', 'null', '-'],
                         capture_output=True, text=True).stderr
    found = [line for line in out.splitlines() if 'max_volume' in line]
    return float(found[-1].split('max_volume:')[1].split('dB')[0]) if found else -120.0


class HandleQuiet(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.source = os.path.join(self.tmp.name, 'tone.wav')
        subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=2:sample_rate=48000', self.source], check=True)

    def cut(self, **edges):
        span = {'clip': 'c', 'source': self.source, 'from': 0.5, 'to': 1.5, 'text': 'x', **edges}
        return grader.cut(span, f"c_{len(edges)}_{'_'.join(sorted(edges))}", self.tmp.name, {'handle_seconds': 0.15})

    def test_the_handles_over_the_neighbouring_words_are_silent(self):
        wav = self.cut(before_end=0.45, after_start=1.6)
        self.assertLess(level_db(wav, 0.0, 0.09), -80, 'before the word before ends (0.35-0.45 s of the source)')
        self.assertGreater(level_db(wav, 0.12, 1.2), -20, 'the span and the quiet part of the handles keep their sound')
        self.assertLess(level_db(wav, 1.26, 1.3), -80, 'from the word after starts (1.6 s)')

    def test_an_edge_inside_the_span_silences_nothing_of_the_span(self):
        wav = self.cut(before_end=0.7, after_start=1.3)
        self.assertGreater(level_db(wav, 0.16, 1.14), -20)

    def test_no_edges_keep_the_handles_as_they_were(self):
        self.assertGreater(level_db(self.cut(), 0.0, 1.3), -20)
        self.assertEqual(grader.handle_quiet({'from': 1, 'to': 2}, 0.85), [])


if __name__ == '__main__':
    unittest.main()
