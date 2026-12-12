"""final-words-match-the-outline: the words heard in a cut's final mix are diffed against its script, word by word. Run: python3 test/run_tests.py test_final_words.py

The heard words are real: fixtures/final-words/v30-heard-words.json is the word timer's output (tool:time-words-in-a-recording, Parakeet) on
the v30 cut of an Ethos forehand short, which said "the racket tip drag." where the script line is "...the racket tip drags" (Brian, Dec 9 2026,
9:12 PM CST). The other cases change that one list by one word each."""
import contextlib
import copy
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'do-work'))
from rendercheck import cli, config  # noqa: E402
from words_against_script import compare  # noqa: E402

FIXTURES = os.path.join(HERE, 'fixtures', 'final-words')
LIMITS = os.path.join(HERE, 'fixtures', 'limits-for-generated-videos.json')
SCRIPT = os.path.join(FIXTURES, 'forehand-part-1-script.json')
CHECK = 'final-words-match-the-outline'


def v30_words():
    with open(os.path.join(FIXTURES, 'v30-heard-words.json')) as f:
        return json.load(f)['words']


def said_as_meant():
    """v30's heard words with its one difference put right: "drag." heard as "drags."."""
    words = v30_words()
    k = next(i for i, w in enumerate(words) if w['text'] == 'drag.')
    words[k] = {**words[k], 'text': 'drags.'}
    return words


def with_word(words, after, text):
    """words with `text` said right after the first word whose text is `after` (timed in the gap after it)"""
    k = next(i for i, w in enumerate(words) if w['text'] == after)
    out = copy.deepcopy(words)
    out.insert(k + 1, {'text': text, 'start': words[k]['end'], 'end': round(words[k]['end'] + 0.2, 3)})
    return out


class Compare(unittest.TestCase):
    """The comparison the check runs, on the script and the words heard."""

    def setUp(self):
        with open(SCRIPT) as f:
            self.lines = json.load(f)['lines']
        self.spoken = config.load(LIMITS)['final_words']['spoken_forms']

    def diff(self, words):
        return compare(self.lines, words, self.spoken)['differences']

    def test_v30_fails_on_drags_said_as_drag(self):
        d = self.diff(v30_words())
        self.assertEqual(len(d), 1, d)
        self.assertEqual((d[0]['kind'], d[0]['script_word'], d[0]['heard_word']), ('changed', 'drags', 'drag'))
        self.assertAlmostEqual(d[0]['start'], 15.965, places=3)
        self.assertEqual(d[0]['line_text'], 'hips tug, the arm, the arm tugs, the racket tip, and the racket tip drags')

    def test_the_words_as_meant_pass(self):
        self.assertEqual(self.diff(said_as_meant()), [])

    def test_a_dropped_word_fails(self):
        words = [w for w in said_as_meant() if w['text'] != 'super']
        d = self.diff(words)
        self.assertEqual([(x['kind'], x['script_word']) for x in d], [('missing', 'super')])
        self.assertEqual(d[0]['line'], 0)

    def test_an_added_so_fails(self):
        d = self.diff(with_word(said_as_meant(), 'forehands.', 'So'))
        self.assertEqual([(x['kind'], x['heard_word']) for x in d], [('added', 'so')])

    def test_an_okay_tic_fails(self):
        d = self.diff(with_word(said_as_meant(), 'power?', 'okay?'))
        self.assertEqual([(x['kind'], x['heard_word'], x['line']) for x in d], [('added', 'okay', 0)])

    def test_case_punctuation_numbers_and_spoken_forms_are_the_only_things_made_equal(self):
        heard = [{'text': t, 'start': i, 'end': i + 0.5} for i, t in enumerate('PART one, gonna'.split())]
        self.assertEqual(compare(['Part 1. going to'], heard, {'going to': 'gonna'})['differences'], [])
        self.assertEqual(len(compare(['Part 1. going to'], heard, {})['differences']), 2, 'without the spoken form, gonna is two differences')


class TheRenderCheck(unittest.TestCase):
    """The check as every render runs it: check-a-rendered-video check --script --words."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix='final-words-')
        cls.video = os.path.join(cls.tmp.name, 'cut.mp4')
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:r=24:d=1', '-f', 'lavfi', '-i',
                        'sine=frequency=220:duration=1', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', cls.video], check=True)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def run_check(self, words, *extra):
        """(exit code, the findings of this check, the printed report)"""
        path = os.path.join(self.tmp.name, 'words.json')
        with open(path, 'w') as f:
            json.dump({'words': words}, f)
        out, printed = os.path.join(self.tmp.name, 'findings.json'), io.StringIO()
        with contextlib.redirect_stdout(printed):
            code = cli.main(['check', self.video, '--limits', LIMITS, '--only', CHECK, '--words', path, '--json', out, *extra])
        with open(out) as f:
            return code, json.load(f)[self.video].get(CHECK, []), printed.getvalue()

    def test_v30_fails_with_the_word_its_time_and_its_line(self):
        code, found, _ = self.run_check(v30_words(), '--script', SCRIPT)
        self.assertNotEqual(code, 0)
        self.assertEqual([f['status'] for f in found], ['FAIL', 'FAIL'])
        self.assertEqual(found[0]['message'], '"drags" said as "drag" (script line 4: "hips tug, the arm, the arm tugs, the racket tip, and the racket tip drags")')
        self.assertEqual(found[0]['t'], 15.965)

    def test_the_words_as_meant_pass(self):
        code, found, printed = self.run_check(said_as_meant(), '--script', SCRIPT)
        self.assertEqual(code, 0, printed)
        self.assertEqual([f['status'] for f in found], ['INFO'])

    def test_without_a_script_the_check_is_not_measured_and_never_passes(self):
        _, found, printed = self.run_check(said_as_meant())
        self.assertEqual(found, [])
        self.assertIn(f'SKIP  {CHECK}', printed)
        self.assertIn('no script', printed)

if __name__ == '__main__':
    unittest.main()
