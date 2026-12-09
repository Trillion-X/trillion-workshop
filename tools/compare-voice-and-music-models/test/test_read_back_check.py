"""Tests of do-work/read_back_check.py: the read-back rule on made-up heard words, with no model."""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import read_back_check  # noqa: E402


def run(script, heard_rows):
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, 'heard.json')
        with open(path, 'w', encoding='utf8') as f:
            json.dump(heard_rows, f)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = read_back_check.main([script, path])
    return code, json.loads(out.getvalue())


def heard(text):
    return [{'text': text, 'source': 'microphone', 'start_ms': 0, 'end_ms': 1000, 'me': True}]


class ReadBackRule(unittest.TestCase):
    def test_exact_read_back_passes(self):
        code, out = run('the racket is the last link in the chain.', heard('The racket is the last link in the chain.'))
        self.assertEqual(code, 0)
        self.assertEqual(out, {'result': {'ok': True, 'script_words': 9, 'missing': []}})

    def test_extra_heard_words_pass(self):
        code, out = run('watch it slowed down.', heard('Okay, watch it slowed down, right?'))
        self.assertEqual(code, 0)
        self.assertTrue(out['result']['ok'])

    def test_a_dropped_word_fails_and_is_named(self):
        code, out = run('watch it slowed down.', heard('watch it slow down'))
        self.assertEqual(code, 1)
        self.assertEqual(out['result'], {'ok': False, 'script_words': 4, 'missing': ['slowed']})

    def test_a_swapped_word_fails(self):
        code, out = run('the racket whips through', heard('the whips racket through'))
        self.assertEqual(code, 1)
        self.assertEqual(out['result']['missing'], ['whips'])

    def test_digits_and_words_match_either_way(self):
        code, _ = run('4 hands', heard('four hands'))
        self.assertEqual(code, 0)
        code, _ = run('twenty one', heard('21'))
        self.assertEqual(code, 0)

    def test_case_and_punctuation_are_ignored(self):
        code, _ = run("Federer's forehand!", heard('federers   FOREHAND'))
        self.assertEqual(code, 0)

    def test_refused_inputs(self):
        code, out = run('   ', heard('anything'))
        self.assertEqual(code, 2)
        self.assertIn('error', out)
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'heard.json')
            with open(path, 'w', encoding='utf8') as f:
                json.dump([{'no_text': 1}], f)
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = read_back_check.main(['hello', path])
        self.assertEqual(code, 2)
        self.assertIn('error', json.loads(out.getvalue()))

    def test_a_misheard_word_costs_only_itself(self):
        # Dec 2 2026: "start it" heard as "start at"; the later "it" of "film it" must not swallow the words between.
        code, out = run('Some coaches say the shoulders start it. So check your own swing. Film it, pause it.',
                        heard('Some coaches say the shoulders start at so check your own swing film it pause it'))
        self.assertEqual(code, 1)
        self.assertEqual(out['result']['missing'], ['it'])

    def test_an_accent_is_folded_not_split(self):
        # Dec 9 2026: an accented letter split a word in two, so the word was never heard back.
        code, out = run('I opened Möbius Clinic.', heard('I opened Mobius Clinic.'))
        self.assertEqual((code, out['result']['missing']), (0, []))

    def test_a_dropped_final_letter_is_the_recogniser_not_the_line(self):
        code, _ = run('the method you used to get there', heard('the method you use to get there'))
        self.assertEqual(code, 0)
        code, _ = run('give players the understanding', heard('give player the understanding'))
        self.assertEqual(code, 0)

    def test_an_address_heard_joined_matches_the_address_written(self):
        code, _ = run('Go to passingshotclinic.com and explore.', heard('Go to pasingshotclinic.com and explore.'))
        self.assertEqual(code, 0)
        code, _ = run('Go to passingshotclinic.com and explore.', heard('Go to passingshotclinic.com and explore.'))
        self.assertEqual(code, 0)

    def test_a_different_word_or_a_missing_word_still_fails(self):
        code, out = run('the method you started', heard('the method you start it'))
        self.assertEqual((code, out['result']['missing']), (1, ['started']))
        code, out = run('go to passingshotclinic.com', heard('go to passingshotclinik.com'))
        self.assertEqual((code, out['result']['missing']), (1, ['passingshotclinic']))
        code, out = run('give players the understanding', heard('give the understanding'))
        self.assertEqual((code, out['result']['missing']), (1, ['players']))
        code, out = run('it is here', heard('its here'))
        self.assertEqual(code, 1)

    def test_money_is_read_back_whichever_way_it_is_written_or_said(self):
        # Dec 9 2026: V2 line 3 reads "$N"; the take says "N dollars".
        for said in ('Pay forty dollars today.', 'Pay 40 dollars today.', 'Pay $40 today.'):
            code, out = run('Pay $40 today.', heard(said))
            self.assertEqual((code, out['result']['missing']), (0, []), said)
        code, _ = run('Pay $40 today.', heard('Pay fifty dollars today.'))
        self.assertEqual(code, 1)

    def test_a_homophone_in_the_table_is_the_same_word_and_a_near_word_is_not(self):
        # Dec 9 2026: V2 line 29 reads "cue"; the transcriber wrote "queue".
        code, _ = run('Wait for the cue.', heard('Wait for the queue.'))
        self.assertEqual(code, 0)
        code, out = run('Wait for the cue.', heard('Wait for the cute.'))
        self.assertEqual((code, out['result']['missing']), (1, ['cue']))


if __name__ == '__main__':
    unittest.main()
