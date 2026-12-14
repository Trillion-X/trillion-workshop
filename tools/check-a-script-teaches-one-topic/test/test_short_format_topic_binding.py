import copy
import json
import pathlib
import subprocess
import sys
import unittest

PROGRAM = pathlib.Path(__file__).resolve().parents[1] / 'do-work/check_a_script_teaches_one_topic.py'


def run(request):
    result = subprocess.run([sys.executable, '-I', str(PROGRAM)], input=json.dumps(request), text=True, capture_output=True)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def short_request():
    # Synthetic source identity. Actual private owner readbacks are reviewed
    # separately; this fixture never claims to be a database observation.
    return {'answer': {'topic': 'one-cue', 'beats': [{'id': 'b1', 'topic': 'one-cue'}]},
            'format': {'format_reference': 'test_for_who_runs_it.format_references:format:test-short'},
            'idea': {'chosen': 'one-cue', 'ideas': [{'id': 'one-cue'}]},
            'format_evidence': {'database': 'test_for_who_runs_it', 'table': 'format_references',
                                'format_id': 'format:test-short', 'source_reference': 'test_for_who_runs_it.format_references:format:test-short',
                                'from_medium': 'short-form content format', 'row_md5': 'a' * 32}}


class ShortBinding(unittest.TestCase):
    def test_absent_topics_bind_to_one_chosen_idea_without_inventing_format_topics(self):
        request = short_request()
        before = copy.deepcopy(request)
        result = run(request)
        self.assertEqual(result['problems'], [])
        self.assertEqual(result['topics'], 0)
        self.assertEqual(result['topic_binding']['source'], 'idea#answer.chosen')
        self.assertEqual(result['topic_binding']['expected_topic'], 'one-cue')
        self.assertEqual(request, before)

    def test_every_source_identity_part_and_the_medium_are_required(self):
        attacks = [('database', 'other_for_who_runs_it'), ('table', 'things'),
                   ('format_id', 'format:other'), ('source_reference', 'other_for_who_runs_it.format_references:format:test-short'),
                   ('row_md5', 'not-a-hash'), ('from_medium', 'long-form content format'),
                   ('from_medium', None), ('from_medium', ['short-form content format'])]
        for field, value in attacks:
            with self.subTest(field=field, value=value):
                request = short_request(); request['format_evidence'][field] = value
                self.assertTrue(run(request)['problems'])
        for missing in ['idea', 'format_evidence']:
            with self.subTest(missing=missing):
                request = short_request(); del request[missing]
                self.assertTrue(run(request)['problems'])

    def test_an_explicit_topics_field_cannot_use_the_fallback(self):
        for value in [None, [], {}, 'one-cue']:
            with self.subTest(value=value):
                request = short_request(); request['format']['topics'] = value
                self.assertTrue(run(request)['problems'])
        request = short_request()
        request['format']['topics'] = [{'topic': 'one-cue', 'piece': 'this'}, {'topic': 'other-cue', 'piece': 'this'}]
        self.assertTrue(run(request)['problems'])

    def test_an_explicit_format_topic_remains_authoritative(self):
        request = short_request()
        request['format']['topics'] = [{'topic': 'the format topic', 'piece': 'this'}]
        self.assertTrue(run(request)['problems'])
        request['answer']['topic'] = request['answer']['beats'][0]['topic'] = 'the format topic'
        result = run(request)
        self.assertEqual(result['problems'], [])
        self.assertEqual(result['topic_binding']['source'], 'format#answer.topics')

    def test_the_accepted_chosen_id_must_resolve_once(self):
        attacks = [None, {}, {'chosen': '', 'ideas': [{'id': ''}]},
                   {'chosen': 'one-cue', 'ideas': []},
                   {'chosen': 'one-cue', 'ideas': [{'id': 'other-cue'}]},
                   {'chosen': 'one-cue', 'ideas': [{'id': 'one-cue'}, {'id': 'one-cue'}]}]
        for value in attacks:
            with self.subTest(value=value):
                request = short_request(); request['idea'] = value
                self.assertTrue(run(request)['problems'])

    def test_script_and_every_beat_keep_the_bound_topic(self):
        for field in ['script', 'beat']:
            for value in ['other-cue', '', None, {'topic': 'one-cue'}]:
                with self.subTest(field=field, value=value):
                    request = short_request()
                    if field == 'script': request['answer']['topic'] = value
                    else: request['answer']['beats'][0]['topic'] = value
                    self.assertTrue(run(request)['problems'])

    def test_a_bare_reference_needs_its_actual_owner_database(self):
        request = short_request(); request['format']['format_reference'] = 'format:test-short'
        self.assertTrue(run(request)['problems'])
        request['database'] = 'test_for_who_runs_it'
        self.assertEqual(run(request)['problems'], [])
        request['database'] = 'other_for_who_runs_it'
        self.assertTrue(run(request)['problems'])


if __name__ == '__main__':
    unittest.main()
