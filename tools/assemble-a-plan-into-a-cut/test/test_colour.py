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

    def test_a_log_encoded_original_kept_also_as_a_render_is_not_graded(self):
        # Dec 9 2026: a scratch keeper kept an S-Log3 camera original's bytes as kind 'render'; it was left undecoded as graded
        def run_sql(ask, sql, params):
            if 'coach_settings' in sql:
                return []
            return [{'identity': IDS['C2979'], 'kind': 'footage', 'look': False, 'graded': '', 'transfer': 's-log3'},
                    {'identity': IDS['C2979'], 'kind': 'render', 'look': False, 'graded': '', 'transfer': ''},
                    {'identity': IDS['sep10-compare'], 'kind': 'render', 'look': False, 'graded': '', 'transfer': ''}]
        _, graded, why = colour.of_cut(REQ, PLAN, IDS, run_sql)
        self.assertEqual(graded, {'sep10-compare'})
        self.assertIn('s-log3', why['not_graded'][IDS['C2979']])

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


def rule(rule_id, look, codec_path, bits):
    return {'id': rule_id, 'look': look, 'fires_when': {'condition': {
        'tree': {'kind': 'group', 'combinator': 'and', 'negate': False, 'rules': [
            {'kind': 'rule', 'field': 'codec', 'operator': 'equals', 'params': {'value': 'h264'}},
            {'kind': 'rule', 'field': 'bits', 'operator': 'equals', 'params': {'value': bits}}]},
        'fields': [{'id': 'codec', 'kind': 'fact', 'path': codec_path}, {'id': 'bits', 'kind': 'fact', 'path': ['colour', 'bits']}]}}}


def rule_rows(rules, facts, chains):
    def run_sql(ask, sql, params):
        if "kind = 'grade_rule'" in sql:
            return rules
        if "kind = \n'colour_look'" in sql or "'colour_look'" in sql:
            return [{'id': i, 'c': c} for i, c in chains.items()]
        return [{'identity': i, 'facts': f} for i, f in facts.items()]
    return run_sql


LOG = {'colour': {'bits': 10, 'transfer': 's-log3', 'raw': {'stream': {'codec': 'h264'}}}}
DISPLAY = {'colour': {'bits': 8, 'transfer': 'display', 'raw': {'stream': {'codec': 'h264'}}}}


class LooksOf(unittest.TestCase):
    def test_the_first_rule_that_holds_for_a_recordings_facts_gives_its_look_and_a_recording_none_holds_for_keeps_none(self):
        rules = [rule('a-ten-bit', 'colour_look:ten', ['colour', 'raw', 'stream', 'codec'], 10),
                 rule('b-also-ten-bit', 'colour_look:other', ['colour', 'raw', 'stream', 'codec'], 10)]
        found, why = colour.looks_of(REQ, {'log': IDS['C2979'], 'display': IDS['kept-look']},
                                     rule_rows(rules, {IDS['C2979']: LOG, IDS['kept-look']: DISPLAY},
                                               {'colour_look:ten': 'eq=contrast=1.2', 'colour_look:other': 'eq=gamma=2'}))
        self.assertEqual(found, {'log': {'look': 'colour_look:ten', 'rule': 'a-ten-bit', 'grade': 'eq=contrast=1.2'}})
        self.assertIn('1 of 2', why)

    def test_a_rule_whose_fields_no_recording_carries_fires_for_none_and_says_which_are_missing(self):
        found, why = colour.looks_of(REQ, {'log': IDS['C2979']},
                                     rule_rows([rule('a', 'colour_look:ten', ['codec'], 10)], {IDS['C2979']: LOG}, {'colour_look:ten': 'eq'}))
        self.assertEqual(found, {})
        self.assertIn("['codec']", why)

    def test_a_recording_with_more_rows_than_its_own_is_read_by_its_own_facts(self):
        def run_sql(ask, sql, params):
            if "kind = 'grade_rule'" in sql:
                return [rule('a', 'colour_look:ten', ['colour', 'raw', 'stream', 'codec'], 10)]
            if "'colour_look'" in sql:
                return [{'id': 'colour_look:ten', 'c': 'eq'}]
            return [{'identity': IDS['C2979'], 'facts': LOG}, {'identity': IDS['C2979'], 'facts': {'passage': 'p3'}}]
        found, _ = colour.looks_of(REQ, {'log': IDS['C2979']}, run_sql)
        self.assertEqual(found['log']['look'], 'colour_look:ten')

    def test_a_request_with_its_own_looks_or_no_owner_reads_nothing(self):
        def never(*_):
            raise AssertionError('nothing is read')
        self.assertEqual(colour.looks_of({**REQ, 'looks': {'default': 'x'}}, {'log': IDS['C2979']}, never)[0], {})
        self.assertEqual(colour.looks_of({'files_stream': {'shell': 'x'}}, {'log': IDS['C2979']}, never)[0], {})



class CutterLooks(unittest.TestCase):
    """a cut whose request names no looks gives each recording the look of the owner's rules; a request's looks stay its own"""
    def plan(self, req):
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'read-data'))
        import cut
        p = object.__new__(cut.Plan)
        p.req, p.rule_looks = req, {}
        p.source = lambda clip: {'log': IDS['C2979'], 'display': IDS['kept-look']}[clip]
        return p

    def test_no_looks_in_the_request_reads_the_rule_look_once_per_recording(self):
        asked = []

        def looks_of(req, ids, run_sql=None):
            asked.append(dict(ids))
            return ({c: {'look': 'colour_look:ten', 'rule': 'a', 'grade': 'eq=contrast=1.2'} for c, i in ids.items() if i == IDS['C2979']}, '')
        real, colour.looks_of = colour.looks_of, looks_of
        try:
            p = self.plan(REQ)
            self.assertEqual(p.look_fields('log'), {'grade': 'eq=contrast=1.2'})
            self.assertEqual(p.look_fields('log'), {'grade': 'eq=contrast=1.2'})
            self.assertEqual(p.look_fields('display'), {})
            self.assertEqual(len(asked), 2)
            p = self.plan({**REQ, 'looks': {'chains': {'x': [{'filter': 'eq', 'options': {'gamma': 1.1}}]}, 'by_clip': {'display': 'x'}}})
            self.assertEqual(p.look_fields('log'), {})
            self.assertEqual(len(asked), 2)
        finally:
            colour.looks_of = real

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
