"""Tests of do-work/speak-with-mlx.py `chunks`: a long line is said in runs of whole sentences, never cut mid-sentence."""
import importlib.util
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.argv = [sys.argv[0]]
spec = importlib.util.spec_from_file_location('speak_with_mlx', os.path.join(HERE, '..', 'do-work', 'speak-with-mlx.py'))
speak = importlib.util.module_from_spec(spec)
spec.loader.exec_module(speak)


class Chunks(unittest.TestCase):
    def test_whole_sentences_up_to_the_most(self):
        line = ('Some coaches say the shoulders start it. So check your own swing. Film it, pause it where you turn forward, '
                'and look: do your hips open before your chest, or does your hand go first? If your hand goes first, you are arming it.')
        runs = speak.chunks(line, 160)
        self.assertEqual(' '.join(runs), line)
        self.assertTrue(all(run[-1] in '.!?' for run in runs))
        self.assertEqual(len(runs), 2)

    def test_no_most_says_it_whole_and_a_long_sentence_is_its_own_run(self):
        self.assertEqual(speak.chunks('One. Two.', None), ['One. Two.'])
        self.assertEqual(speak.chunks('A' * 200 + '. Short.', 160), ['A' * 200 + '.', 'Short.'])

    def test_a_model_that_says_one_sentence_a_call_gets_one_sentence_a_run(self):
        # Ming Tiny ends a call at its first sentence end (Dec 8 2026): the two sentences fit 160 characters but go one a call
        line = ('Testing my Shure SM7B voice clone running locally at full precision on Apple Silicon. '
                'The clarity and pacing should match my natural voice.')
        self.assertEqual(len(speak.chunks(line, 160)), 1)
        runs = speak.chunks(line, 160, 1)
        self.assertEqual(runs, ['Testing my Shure SM7B voice clone running locally at full precision on Apple Silicon.',
                                'The clarity and pacing should match my natural voice.'])
        self.assertEqual(speak.chunks('One. Two. Three.', 160, 2), ['One. Two.', 'Three.'])


if __name__ == '__main__':
    unittest.main()
