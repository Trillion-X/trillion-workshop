"""colour.of_cut reads the colour target and the graded recordings from the owner's rows; a request needs neither."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'do-work'))

import colour  # noqa: E402

TARGET = {'target': {'median_L': 60, 'cast': [0, 0]}, 'tolerance': {'median_L': 6, 'cast': 3}, 'clipped_share_max': 0.02}
PLAN = {'slug': 'ep', 'format': {'option': 'short-form', 'medium': 'vertical'}}
IDS = {'C2979': '1f:' + 'a' * 64, 'sep10-compare': '1f:' + 'b' * 64, 'kept-look': '1f:' + 'c' * 64}
REQ = {'files_stream': {'shell': 'the-account-shell'}, 'owner': 'acme'}


def rows(asked):
    def run_sql(ask, sql, params):
        asked.append((ask['database'], sql, params))
        if 'coach_settings' in sql:
            return [{'s': TARGET}] if params == ['record:setting:colour-target~format~acme-short-form'] else []
        return [{'identity': IDS['C2979'], 'kind': 'footage', 'look': False, 'graded': ''},
                {'identity': IDS['sep10-compare'], 'kind': 'render', 'look': False, 'graded': ''},
                {'identity': IDS['kept-look'], 'kind': 'footage', 'look': True, 'graded': ''}]
    return run_sql


class OfCut(unittest.TestCase):
    def test_a_request_with_neither_key_reads_both_from_the_owners_rows(self):
        asked = []
        tone, graded, why = colour.of_cut(REQ, PLAN, IDS, rows(asked))
        self.assertEqual(tone, TARGET)
        self.assertEqual(graded, {'sep10-compare', 'kept-look'}, 'a finished export and a row with a colour look are graded; footage is not')
        self.assertEqual(why['owner'], 'acme')
        self.assertEqual(why['colour'], 'record:setting:colour-target~format~acme-short-form')
        self.assertTrue(all(db == 'acme_for_who_runs_it' for db, _, _ in asked))

    def test_a_request_may_override_never_must(self):
        tone, graded, why = colour.of_cut({**REQ, 'colour': {'target': {'median_L': 50}}, 'looks': {'graded': ['C2979']}}, PLAN, IDS, rows([]))
        self.assertEqual(tone, {'target': {'median_L': 50}})
        self.assertEqual(graded, {'C2979'})
        self.assertEqual(why['colour'], 'the request')

    def test_no_row_for_the_format_moves_toward_the_pooled_look_and_says_so(self):
        tone, _, why = colour.of_cut(REQ, {**PLAN, 'format': {'option': 'long-form'}}, IDS, rows([]))
        self.assertIsNone(tone)
        self.assertIn('pooled look', why['colour'])

    def test_with_no_owner_nothing_is_read(self):
        asked = []
        tone, graded, why = colour.of_cut({'files_stream': {'shell': 'the-account-shell'}}, PLAN, IDS, rows(asked))
        self.assertEqual((tone, graded, asked), (None, set(), []))
        self.assertIsNone(why['owner'])

    def test_an_unreadable_store_grades_nothing_as_graded_and_says_why(self):
        def broken(ask, sql, params):
            raise RuntimeError('facts store: no answer')
        tone, graded, why = colour.of_cut(REQ, PLAN, IDS, broken)
        self.assertIsNone(tone)
        self.assertEqual(graded, set())
        self.assertIn('could not be read', why['colour'])


if __name__ == '__main__':
    unittest.main()


class Encodings(unittest.TestCase):
    def test_each_recordings_colour_fact_reaches_its_clip_and_a_recording_without_one_is_left_to_its_code_values(self):
        asked = []

        def run_sql(ask, sql, params):
            asked.append((ask['database'], sql, params))
            return [{'identity': IDS['C2979'], 'colour': {'transfer': 's-log3', 'gamut': 's-gamut3', 'matrix': 'bt709', 'range': None,
                                                          'from': 'camera metadata', 'confidence': 'high'}},
                    {'identity': IDS['kept-look'], 'colour': '{"transfer": null, "from": "none", "confidence": "none"}'}]
        found, why = colour.encodings_of(REQ, IDS, run_sql)
        self.assertEqual(found, {'C2979': {'transfer': 's-log3', 'gamut': 's-gamut3', 'matrix': 'bt709'}})
        self.assertEqual(asked[0][0], 'acme_for_who_runs_it')
        self.assertIn('1 of 3', why)

    def test_with_no_command_nothing_is_asked(self):
        found, why = colour.encodings_of({}, IDS, lambda *a: self.fail('asked'))
        self.assertEqual(found, {})
        self.assertIn('code values', why)
