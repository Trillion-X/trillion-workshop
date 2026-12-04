"""Tests of do-work/check_published_words.py on made-up pieces and rules."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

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
                     'titles': [{'id': 't1', 'text': 'The loose wrist', 'cover_words': 'LOOSE', 'pikzels': {'title_text': 'The loose wrist'}}]})
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['rules'], ['no-the-footage', 'only-long'])
        self.assertEqual([l['id'] for l in out['lines']], ['beat b1', 'hook h1', 'title t1', 'cover t1'])

    def test_only_explicit_cover_words_are_public_copy(self):
        title = {'id': 't1', 'text': 'The loose wrist', 'cover': 'The footage supplies a frame of the person at the baseline.',
                 'cover_words': 'the second video', 'pikzels': {'title_text': 'The loose wrist'}}
        out = laws({'rules': RULES, 'titles': [title]})
        self.assertEqual([(f['where'], f['rule']) for f in out['failures']], [('cover t1', 'only-long')])
        self.assertEqual([line['id'] for line in out['lines']], ['title t1', 'cover t1'])
        title['cover_words'] = ''
        self.assertTrue(laws({'rules': RULES, 'titles': [title]})['passed'])
        del title['cover_words']
        self.assertEqual([f['rule'] for f in laws({'rules': RULES, 'titles': [title]})['failures']], ['cover-words-explicit'])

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
        self.assertIn('shared word judge could not run', bad['problems'][0])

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

    def test_unicode_properties_and_legacy_word_boundaries_use_the_shared_judge(self):
        rules = [{'id': 'capital', 'pattern': r'\p{Lu}', 'flags': '', 'says': 'A made-up capital check.'},
                 {'id': 'legacy', 'pattern': r'\mzirble\M', 'says': 'A made-up legacy-boundary check.'}]
        out = laws({'rules': rules, 'beats': [{'id': 'unicode', 'words': 'Élan zirble.'}]})
        self.assertFalse(out['passed'])
        self.assertEqual([(f['rule'], f['match']) for f in out['failures']], [('capital', 'É'), ('legacy', 'zirble')])

    def test_postgresql_classes_preserve_the_current_colon_rule(self):
        rule = {'id': 'colon', 'pattern': r"""(^|[.!?]\s+|\n)\s*([^\s:.!?]+\s+){0,5}[^\s:.!?]+:\s+(?![\d[:upper:]][^.!?]*$)[^\s"“']""",
                'says': 'A made-up colon label rule.'}
        for text, passes in [('Tip: Relax', True), ('Tip: relax', True), ('Title: 3', True),
                             ('Tip: Élan', True), ('Tip: Relax.', False), ('Tip: relax.', False)]:
            with self.subTest(text=text):
                self.assertEqual(laws({'rules': [rule], 'beats': [{'id': 'b', 'words': text}]})['passed'], passes)

    def test_postgresql_class_conversion_respects_case_brackets_and_escaped_literals(self):
        cases = [(r'^[[:upper:]]$', '', 'É', False), (r'^[[:upper:]]$', '', 'é', True),
                 (r'^[[:lower:]]$', '', 'é', False), (r'^[[:lower:]]$', '', 'É', True),
                 (r'^[[:upper:]]$', '', 'ǅ', False), (r'^[[:lower:]]$', '', 'ǅ', False),
                 (r'^[^[:upper:]]$', '', 'é', False), (r'^[[:xdigit:][:digit:]]+$', '', '9Fa', False),
                 (r'^\[\[:upper:\]\]$', '', '[[:upper:]]', False),
                 (r'^[[:ascii:]]$', '', 'é', True), (r'^[[:digit:]]$', '', '٣', True)]
        for pattern, flags, text, passes in cases:
            with self.subTest(pattern=pattern, text=text):
                out = laws({'rules': [{'id': 'class', 'pattern': pattern, 'flags': flags, 'says': 'Class test.'}],
                            'beats': [{'id': 'b', 'words': text}]})
                self.assertEqual(out['passed'], passes, out)

    def test_unsupported_postgresql_classes_are_not_silently_read_as_literal_letters(self):
        for pattern in [r'[[:unknown:]]', r'[[=o=]]', r'[[.ch.]]']:
            with self.subTest(pattern=pattern):
                out = laws({'rules': [{'id': 'class', 'pattern': pattern, 'says': 'Class test.'}],
                            'beats': [{'id': 'b', 'words': 'A sentence.'}]})
                self.assertFalse(out['passed'])
                self.assertIn('shared word judge could not run', out['problems'][0])

    def test_recording_origin_is_literal_proof_and_rules_decide_applicability(self):
        rules = [{'id': 'added-only', 'pattern': r'\bzirble\b', 'says': 'A made-up added-copy rule.',
                  'when': {'path': 'origin', 'where': ['added-words', 'unverified-speaker']}},
                 {'id': 'mechanical', 'pattern': r'\bclipped-\s', 'says': 'A made-up mechanical rule.'}]
        beat = {'id': 'own', 'words': 'I zirble these notes.', 'facts': {'origin': 'own-words'}}
        span = {'clip': 'source-one', 'from': 1, 'to': 5, 'text': 'I zirble these notes.', 'speaker_verified': True}
        given = {'rules': rules, 'beats': [beat], 'spoken_spans': [span], 'spoken_fold': {'collapse_space': True}}
        out = laws(given)
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['origins'][0]['origin'], 'own-words')
        self.assertEqual(out['origins'][0]['span']['clip'], 'source-one')
        # The same unit without the cited words cannot self-assert an origin and evade the rule.
        self.assertFalse(laws({**given, 'spoken_spans': []})['passed'])
        self.assertFalse(laws({**given, 'spoken_spans': [{**span, 'speaker_verified': False}]})['passed'])
        self.assertFalse(laws({**given, 'beats': [{**beat, 'words': 'I zirble these invented notes.'}]})['passed'])
        self.assertFalse(laws({**given, 'rewrites': [{'id': 'own', 'after': 'I zirble these invented notes.'}]})['passed'])
        mechanical = 'I zirble these clipped- notes.'
        out = laws({**given, 'beats': [{**beat, 'words': mechanical}], 'spoken_spans': [{**span, 'text': mechanical}]})
        self.assertEqual([f['rule'] for f in out['failures']], ['mechanical'])

    def test_a_held_finding_stays_held_and_missing_provenance_never_passes(self):
        rule = {'id': 'held-copy', 'pattern': r'\bzirble\b', 'says': 'A made-up held rule.',
                'held_when': {'path': 'origin', 'where': 'own-words'}}
        span = {'clip': 'source-one', 'from': 1, 'to': 5, 'text': 'I zirble these notes.', 'speaker_verified': True}
        given = {'rules': [rule], 'beats': [{'id': 'own', 'words': span['text']}], 'spoken_spans': [span], 'spoken_fold': {}}
        out = laws(given)
        self.assertFalse(out['passed'])
        self.assertEqual(out['status'], 'held')
        self.assertEqual(out['failures'], [])
        self.assertEqual([f['rule'] for f in out['held']], ['held-copy'])
        self.assertFalse(laws({**given, 'spoken_fold': None})['passed'])
        incomplete = dict(span)
        del incomplete['speaker_verified']
        self.assertFalse(laws({**given, 'spoken_spans': [incomplete]})['passed'])

    def test_an_unavailable_shared_runtime_does_not_pass_unchecked_words(self):
        with patch.object(C.subprocess, 'run', side_effect=FileNotFoundError('node is unavailable')):
            out = laws({'rules': RULES, 'beats': BEATS[:1]})
        self.assertFalse(out['passed'])
        self.assertEqual(out['failures'][0]['rule'], 'word-rule-engine')
        self.assertIn('node is unavailable', out['problems'][0])

    def test_a_tool_checkout_reached_through_a_symlink_still_runs_its_shared_adapter(self):
        checkout = Path(C.__file__).resolve().parents[3]
        with tempfile.TemporaryDirectory() as folder:
            linked = Path(folder) / 'workshop'
            linked.symlink_to(checkout, target_is_directory=True)
            program = linked / 'tools/check-published-words/do-work/check_published_words.py'
            got = subprocess.run([sys.executable, '-I', str(program)],
                                 input=json.dumps({'mode': 'laws', 'without_judge': True, 'rules': RULES, 'beats': BEATS[:1]}),
                                 capture_output=True, text=True, check=True)
            self.assertTrue(json.loads(got.stdout)['passed'], got.stdout)

    def test_exclusion_requires_literal_verified_words_with_owner_origin_names(self):
        rules = [{'id': 'writing-only', 'pattern': r'\bzirble\b', 'says': 'A made-up writing rule.',
                  'unless': {'path': 'origin', 'where': 'his-words'}},
                 {'id': 'mechanical', 'pattern': r'\bclipped-\s', 'says': 'A made-up mechanical rule.'}]
        span = {'clip': 'source-one', 'from': 1, 'to': 5, 'text': 'I zirble these notes.', 'speaker_verified': True}
        given = {'rules': rules, 'beats': [{'id': 'own', 'words': span['text']}],
                 'spoken_spans': [span], 'spoken_fold': {},
                 'origin_words': {'own': 'his-words', 'added': 'added-words', 'unverified': 'unverified-speaker'}}
        out = laws(given)
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['origins'][0]['origin'], 'his-words')
        for change in ({'spoken_spans': []},
                       {'spoken_spans': [{**span, 'speaker_verified': False}]},
                       {'beats': [{'id': 'own', 'words': 'I zirble invented notes.', 'facts': {'origin': 'his-words'}}]}):
            with self.subTest(change=change):
                bad = laws({**given, **change})
                self.assertFalse(bad['passed'])
                self.assertIn('writing-only', [finding['rule'] for finding in bad['failures']])
        mechanical = 'I zirble these clipped- notes.'
        out = laws({**given, 'beats': [{'id': 'own', 'words': mechanical}],
                    'spoken_spans': [{**span, 'text': mechanical}]})
        self.assertEqual([finding['rule'] for finding in out['failures']], ['mechanical'])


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
