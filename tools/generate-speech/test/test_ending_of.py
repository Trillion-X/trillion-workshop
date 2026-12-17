"""Tests of do-work/speak-with-mlx.py `ending_of`: what is said ends with the text's own last word (invariant 6). A voice
that goes on after its words (Dec 17 2026: "ready" heard as "Ready and now.") is cut where the last word's sound ends."""
import importlib.util
import os
import sys
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.argv = [sys.argv[0]]
spec = importlib.util.spec_from_file_location('speak_with_mlx', os.path.join(HERE, '..', 'do-work', 'speak-with-mlx.py'))
speak = importlib.util.module_from_spec(spec)
spec.loader.exec_module(speak)

RATE = 16000
ENDS = {'floor_db': -45, 'window_seconds': 0.005, 'fade_seconds': 0.01}


def sound(*spans, length=1.84):
    """A tone where each (start, end) span is, silence elsewhere."""
    audio = np.zeros(int(length * RATE), dtype=np.float32)
    for start, end in spans:
        at = np.arange(int(start * RATE), int(end * RATE))
        audio[at] = 0.3 * np.sin(2 * np.pi * 220 * at / RATE)
    return audio


class EndingOf(unittest.TestCase):
    def test_a_trailing_word_the_text_does_not_say_is_cut_off_at_the_last_words_sound(self):
        # "ready" sounds 0.13-0.585 s; the voice then adds "and now" at 0.985-1.495 s. Whisper ends "Ready" early, at 0.44 s.
        audio = sound((0.13, 0.585), (0.985, 1.495))
        heard = [{'word': ' Ready', 'start': 0.0, 'end': 0.44}, {'word': ' and', 'start': 0.44, 'end': 1.1}, {'word': ' now.', 'start': 1.1, 'end': 1.36}]
        at, why = speak.ending_of(audio, RATE, 'ready', heard, ENDS)
        self.assertIsNone(why)
        self.assertAlmostEqual(at, 0.585, delta=0.006, msg='the cut follows the word\'s own sound past Whisper\'s early end')
        self.assertLess(at, 0.985, 'no sound of the trailing words is kept')

    def test_every_word_of_the_text_is_kept_and_only_what_follows_its_last_word_goes(self):
        audio = sound((0.1, 0.4), (0.5, 0.9), (1.2, 1.6))
        heard = [{'word': ' Ready', 'start': 0.1, 'end': 0.35}, {'word': ' now.', 'start': 0.5, 'end': 0.85}, {'word': ' Okay', 'start': 1.2, 'end': 1.55}]
        at, why = speak.ending_of(audio, RATE, 'Ready now.', heard, ENDS)
        self.assertIsNone(why)
        self.assertAlmostEqual(at, 0.9, delta=0.006)

    def test_a_text_whose_last_word_is_not_heard_is_never_cut_on_a_guess(self):
        audio = sound((0.1, 0.5))
        at, why = speak.ending_of(audio, RATE, 'ready', [{'word': ' Steady.', 'start': 0.1, 'end': 0.45}], ENDS)
        self.assertIsNone(at)
        self.assertIn('ready', why)

    def test_the_cut_never_runs_into_the_next_heard_word(self):
        # The last word's sound runs straight into a trailing word with no pause: the cut stops at the next word's start.
        audio = sound((0.1, 1.2))
        heard = [{'word': ' Ready', 'start': 0.1, 'end': 0.5}, {'word': ' and', 'start': 0.6, 'end': 1.2}]
        at, _ = speak.ending_of(audio, RATE, 'ready', heard, ENDS)
        self.assertLessEqual(at, 0.6)

    def test_words_are_compared_as_heard_words(self):
        self.assertEqual(speak.plain_words(" Don't, stop."), ["don't", 'stop'])


if __name__ == '__main__':
    unittest.main()
