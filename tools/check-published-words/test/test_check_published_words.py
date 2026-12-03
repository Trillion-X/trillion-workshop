"""Tests of do-work/check_published_words.py on made-up pieces and rules."""
import json
import os
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import check_published_words as C  # noqa: E402

RULES = [{'id': 'no-the-footage', 'pattern': r'\mthe footage\M', 'says': 'a line never talks about the footage'},
         {'id': 'only-long', 'pattern': r'\bsecond video\b', 'says': 'no batch talk', 'only_channels': ['video']},
         {'id': 'not-for-shorts', 'pattern': r'\bpart two\b', 'says': 'x', 'skip_channels': ['video']}]
BEATS = [{'id': 'b1', 'words': 'Keep your wrist loose.', 'source': 'voice'}, {'id': 'b2', 'words': 'This is the second video you asked about.', 'source': 'voice'}]


def laws(given):
    """the laws mode with the judge row left out on purpose: these tests are of the laws alone"""
    return C.run({'mode': 'laws', 'without_judge': True, **given})


class Laws(unittest.TestCase):
    def test_a_match_fails_the_piece_naming_the_line_and_the_rule(self):
        out = laws({'rules': RULES, 'beats': BEATS})
        self.assertFalse(out['passed'])
        self.assertEqual([(f['where'], f['rule'], f['match']) for f in out['failures']], [('beat b2', 'only-long', 'second video')])
        self.assertEqual(out['rules'], ['no-the-footage', 'only-long'])

    def test_clean_words_pass_and_every_rule_applying_to_the_channel_is_named(self):
        out = laws({'rules': RULES, 'beats': BEATS[:1], 'hooks': [{'id': 'h1', 'words': 'Loose wrists win.'}],
                     'titles': [{'id': 't1', 'text': 'The loose wrist', 'pikzels': {'title_text': 'LOOSE'}}]})
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['rules'], ['no-the-footage', 'only-long'])
        self.assertEqual([l['id'] for l in out['lines']], ['beat b1', 'hook h1', 'title t1', 'cover t1'])

    def test_the_cover_picture_description_is_a_published_line_too(self):
        out = laws({'rules': RULES, 'titles': [{'id': 't1', 'text': 'The loose wrist', 'cover': 'Me at the baseline, text: the second video you asked about'}]})
        self.assertEqual([(f['where'], f['rule']) for f in out['failures']], [('cover picture t1', 'only-long')])

    def test_a_rewrite_replaces_the_line_it_names(self):
        out = laws({'rules': RULES, 'beats': BEATS, 'rewrites': [{'id': 'b2', 'after': 'Here is what to feel in your wrist.'}]})
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['lines'][1]['text'], 'Here is what to feel in your wrist.')

    def test_channel_filters_rules(self):
        out = laws({'channel': 'shorts', 'rules': RULES, 'beats': [{'id': 'b1', 'words': 'part two is here'}]})
        self.assertEqual([f['rule'] for f in out['failures']], ['not-for-shorts'])

    def test_nothing_passes_on_silence(self):
        self.assertFalse(laws({'rules': [], 'beats': BEATS})['passed'])
        self.assertFalse(laws({'rules': RULES})['passed'])
        bad = laws({'rules': [{'id': 'broken', 'pattern': '(', 'says': 's'}], 'beats': BEATS})
        self.assertFalse(bad['passed'])
        self.assertIn('broken', bad['problems'][0])

    def test_a_new_line_without_viewer_gets_is_refused(self):
        beat = {'id': 'b3', 'words': 'Watch the next swing.', 'new_in_piece': True, 'viewer_gets': 'a cue'}
        self.assertEqual([f['rule'] for f in laws({'rules': RULES, 'beats': [beat]})['failures']], ['new-line-states-what-the-viewer-gets'])
        beat['viewer_gets'] = 'a cue for where to look in the swing'
        self.assertTrue(laws({'rules': RULES, 'beats': [beat]})['passed'])

    def test_without_the_judge_row_nothing_passes_unless_the_laws_alone_are_asked_for(self):
        out = C.run({'mode': 'laws', 'rules': RULES, 'beats': BEATS[:1]})
        self.assertEqual([f['rule'] for f in out['failures']], ['judge-row'])
        self.assertTrue(C.run({'mode': 'laws', 'rules': RULES, 'beats': BEATS[:1], 'without_judge': True})['passed'])

    def test_judge_input_carries_the_exact_lines_checked(self):
        out = C.run({'mode': 'laws', 'rules': RULES, 'beats': BEATS[:1], 'judge': {'rubric': 'r', 'examples': ['e']}})
        self.assertEqual(out['judge_input'], {'rubric': 'r', 'examples': ['e'], 'lines': [{'id': 'beat b1', 'kind': 'voice line', 'text': 'Keep your wrist loose.'}]})
        self.assertIsNone(laws({'rules': RULES, 'beats': BEATS[:1]})['judge_input'])


def model(verdicts):
    return {'choices': [{'message': {'content': 'ok ' + json.dumps({'verdicts': verdicts})}}]}


class Judge(unittest.TestCase):
    LINES = [{'id': 'beat b1', 'text': 'a'}, {'id': 'beat b2', 'text': 'b'}]

    def test_every_line_teaches_passes(self):
        out = C.run({'mode': 'judge', 'lines': self.LINES, 'model': model([{'id': 'beat b1', 'verdict': 'teaches'}, {'id': 'beat b2', 'verdict': 'teaches'}])})
        self.assertTrue(out['passed'])
        self.assertEqual(out['judged'], 2)

    def test_a_maker_note_and_a_missing_verdict_each_fail_by_name(self):
        out = C.run({'mode': 'judge', 'lines': self.LINES, 'model': model([{'id': 'beat b1', 'verdict': 'maker_note', 'why': 'talks about the clip'}])})
        self.assertEqual([f['where'] for f in out['failures']], ['beat b1', 'beat b2'])
        self.assertIn('talks about the clip', out['failures'][0]['why'])

    def test_unreadable_model_answer_or_no_lines_never_passes(self):
        self.assertFalse(C.run({'mode': 'judge', 'lines': self.LINES, 'model': {'choices': [{'message': {'content': 'no json'}}]}})['passed'])
        self.assertFalse(C.run({'mode': 'judge', 'lines': [], 'model': model([])})['passed'])


class Command(unittest.TestCase):
    def test_request_file_and_stdin_give_the_same_answer_and_no_mode_exits_2(self):
        script = os.path.join(HERE, '..', 'do-work', 'check_published_words.py')
        req = {'mode': 'laws', 'rules': RULES, 'beats': BEATS[:1], 'without_judge': True}
        r = subprocess.run([sys.executable, '-I', script], input=json.dumps(req), capture_output=True, text=True)
        self.assertEqual((r.returncode, json.loads(r.stdout)['passed']), (0, True))
        bad = subprocess.run([sys.executable, '-I', script], input='{}', capture_output=True, text=True)
        self.assertEqual(bad.returncode, 2)


if __name__ == '__main__':
    unittest.main()
