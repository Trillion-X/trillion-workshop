"""Tests of do-work/plan_disclosure_and_end_screen.py on two real pieces' numbers (Dec 2 2026) and made-up place rows."""
import json
import os
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import plan_disclosure_and_end_screen as P  # noqa: E402

ES = {'min_seconds': 5, 'max_seconds': 20, 'elements': {'next_in_series': 'video', 'best_for_viewer': 'video', 'channel': 'subscribe', 'site_link': 'link'}}
PLACES = [
    {'id': 'post-place:youtube', 'platform': 'youtube', 'end_screen': ES,
     'synthetic_disclosure': {'setting': 'containsSyntheticMedia', 'value': True, 'the_sender_sets_it': True}},
    {'id': 'post-place:tiktok', 'platform': 'tiktok', 'synthetic_disclosure': {'setting': 'aiGenerated', 'value': True, 'the_sender_sets_it': True}},
    {'id': 'post-place:x', 'platform': 'x'},
]
SENDER_GAP = [dict(PLACES[0], synthetic_disclosure={'setting': 'containsSyntheticMedia', 'value': True, 'the_sender_sets_it': False})] + PLACES[1:]

# part 2: 123.1 s, call to action block 118.067 to 123.1 s; the claim (teaching) ends at 117.967 s
TEACH_2 = [{'id': 'b29', 'from_s': 111.6, 'to_s': 117.9667}]
CTAS_2 = [
    {'id': 'best', 'target': {'kind': 'best_for_viewer', 'ref': 'video:best'}, 'placements': [{'surface': 'end_screen', 'from_s': 121.41, 'to_s': 121.85}]},
    {'id': 'school', 'target': {'kind': 'site_link', 'ref': 'https://school.example'}, 'placements': [{'surface': 'card', 'from_s': 119.0}]},
    {'id': 'chan', 'target': {'kind': 'channel'}, 'placements': [{'surface': 'end_screen', 'from_s': 120.0}]},
]
# part 1: 87.5 s; cards from 80.5 s, next video at 86.41 s, site link at 87.09 s
CTAS_1 = [
    {'id': 'next', 'target': {'kind': 'next_in_series', 'ref': 'part-2'}, 'placements': [{'surface': 'card', 'from_s': 80.5}, {'surface': 'end_screen', 'from_s': 86.41}]},
    {'id': 'site', 'target': {'kind': 'site_link', 'ref': 'https://school.example'}, 'placements': [{'surface': 'end_screen', 'from_s': 87.09}]},
]
LIVE = {'part-2': {'url': 'https://video.example/part-2', 'seen_live': True}}
VOICED = [{'id': 'voiced line 1', 'from_s': 5.2667, 'to_s': 9.8}]


def run(**kw):
    base = {'places': PLACES, 'destinations': ['youtube', 'tiktok'], 'duration_s': 123.1, 'teaching_spans': TEACH_2, 'voiced_spans': [],
            'ctas': CTAS_2, 'cta_block': {'from_s': 118.067, 'to_s': 123.1}, 'live': {}}
    return P.plan({**base, **kw})


class Disclosure(unittest.TestCase):
    def test_a_generated_voice_sets_each_places_setting(self):
        out = run(voiced_spans=VOICED)
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['settings_by_platform'], {'youtube': {'containsSyntheticMedia': True}, 'tiktok': {'aiGenerated': True}})
        self.assertTrue(out['disclosure']['needed'])

    def test_no_generated_voice_adds_nothing(self):
        out = run()
        self.assertEqual((out['passed'], out['settings_by_platform'], out['disclosure']['needed']), (True, {}, False))

    def test_a_place_with_no_setting_refuses_a_generated_voice_and_is_fine_without_one(self):
        out = run(voiced_spans=VOICED, destinations=['youtube', 'x'])
        self.assertEqual([(r['rule'], r['where']) for r in out['refusals']], [('disclosure', 'x')])
        self.assertTrue(run(destinations=['youtube', 'x'])['passed'])

    def test_a_sender_that_does_not_send_the_setting_refuses_rather_than_post_undisclosed(self):
        out = run(voiced_spans=VOICED, places=SENDER_GAP)
        self.assertEqual([(r['rule'], r['where']) for r in out['refusals']], [('disclosure', 'youtube')])
        self.assertEqual(out['settings_by_platform'], {'tiktok': {'aiGenerated': True}})


class EndScreen(unittest.TestCase):
    def test_part_2_window_is_5_033_s_clear_of_the_teaching_line(self):
        out = run()
        self.assertTrue(out['passed'], out['problems'])
        es = out['end_screen']['youtube']
        self.assertEqual((es['from_s'], es['to_s'], es['window_s']), (118.067, 123.1, 5.033))
        self.assertEqual([(e['cta'], e['element'], e['from_s']) for e in es['elements']], [('best', 'video', 121.41), ('chan', 'subscribe', 120.0)])
        self.assertEqual([(c['cta'], c['from_s']) for c in out['cards']], [('school', 119.0)])
        self.assertNotIn('tiktok', out['end_screen'])

    def test_a_window_under_5_s_names_its_shortfall(self):
        out = run(cta_block={'from_s': 119.0, 'to_s': 123.1})
        self.assertEqual([r['rule'] for r in out['refusals']], ['end-screen-window'])
        self.assertIn('4.1 s', out['refusals'][0]['says'])
        self.assertIn('0.9 s short', out['refusals'][0]['says'])

    def test_a_window_over_a_teaching_line_names_it_and_where_to_start(self):
        out = run(cta_block={'from_s': 116.0, 'to_s': 123.1})
        self.assertEqual([r['rule'] for r in out['refusals']], ['end-screen-over-teaching'])
        self.assertIn('b29', out['refusals'][0]['says'])
        self.assertIn('1.9667 s', out['refusals'][0]['says'])
        self.assertIn('at or after 117.9667 s', out['refusals'][0]['says'])

    def test_the_window_is_held_to_the_places_longest_end_screen(self):
        out = run(cta_block={'from_s': 90.0, 'to_s': 123.1}, teaching_spans=[])
        self.assertEqual(out['end_screen']['youtube']['from_s'], 103.1)
        self.assertEqual(out['end_screen']['youtube']['window_s'], 20.0)

    def test_an_element_outside_the_window_or_with_no_element_kind_refuses(self):
        early = [{'id': 'early', 'target': {'kind': 'channel'}, 'placements': [{'surface': 'end_screen', 'from_s': 100.0}]}]
        self.assertEqual([r['rule'] for r in run(ctas=early)['refusals']], ['end-screen-element'])
        row = [dict(PLACES[0], end_screen=dict(ES, elements={'channel': 'subscribe'}))] + PLACES[1:]
        self.assertEqual([r['rule'] for r in run(places=row)['refusals']], ['end-screen-element'])

    def test_end_screen_elements_with_no_cta_block_refuse(self):
        self.assertEqual([r['rule'] for r in run(cta_block={})['refusals']], ['end-screen-window'])


class Targets(unittest.TestCase):
    def part1(self, **kw):
        return run(duration_s=87.5, cta_block={'from_s': 80.5, 'to_s': 87.5}, teaching_spans=[{'id': 'b20', 'from_s': 70.0, 'to_s': 80.0}], ctas=CTAS_1, **kw)

    def test_next_in_series_is_refused_until_its_target_is_live(self):
        self.assertEqual([r['rule'] for r in self.part1()['refusals']], ['next-in-series-live'])
        out = self.part1(live=LIVE)
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['end_screen']['youtube']['window_s'], 7.0)
        self.assertEqual([(e['kind'], e['from_s']) for e in out['end_screen']['youtube']['elements']], [('next_in_series', 86.41), ('site_link', 87.09)])
        self.assertEqual([(c['cta'], c['from_s']) for c in out['cards']], [('next', 80.5)])

    def test_a_live_target_not_seen_live_still_refuses(self):
        self.assertEqual([r['rule'] for r in self.part1(live={'part-2': {'url': 'x', 'seen_live': False}})['refusals']], ['next-in-series-live'])

    def test_unknown_kind_missing_ref_and_time_outside_the_cut_refuse(self):
        bad = [{'id': 'a', 'target': {'kind': 'ad'}, 'placements': []}, {'id': 'b', 'target': {'kind': 'site_link'}, 'placements': []},
               {'id': 'c', 'target': {'kind': 'channel'}, 'placements': [{'surface': 'card', 'from_s': 130.0}]}]
        self.assertEqual([r['rule'] for r in run(ctas=bad)['refusals']], ['cta-target', 'cta-target', 'cta-time'])

    def test_nothing_named_or_no_length_refuses(self):
        self.assertEqual([r['rule'] for r in run(destinations=[])['refusals']], ['destinations'])
        self.assertIn('duration', [r['rule'] for r in run(duration_s=0)['refusals']])
        self.assertEqual([r['rule'] for r in run(destinations=['nowhere'])['refusals']], ['place'])


class FromTheEdit(unittest.TestCase):
    TIMELINE = [{'seg': '00', 'kind': 'said', 'text': 'a', 'start': '0', 'dur': '5.2667'}, {'seg': '01', 'kind': 'said-over', 'text': 'b', 'start': '5.2667', 'dur': '4.5'},
                {'seg': '02', 'kind': 'said', 'text': 'c', 'start': '9.7667', 'dur': '3'}]
    PLAN = {'segments': [{'beat': 'b1'}, {'beat': 'b2'}, {'beat': 'b3'}]}
    EDIT = {'audio_graph': {'narration': [{'name': 'voiced line 1: b', 'start': 5.2667, 'artifact': 'x.wav'}, {'name': 'C8574_9.62', 'start': 0.0}]}}

    def test_voiced_and_teaching_spans_come_from_the_edits_own_data(self):
        given = {'edit': self.EDIT, 'timeline': self.TIMELINE, 'plan': self.PLAN, 'beats': [{'id': 'b1', 'teach': False}, {'id': 'b2', 'teach': True}, {'id': 'b3'}]}
        self.assertEqual(P.voiced_spans(given), [{'id': 'voiced line 1', 'from_s': 5.2667, 'to_s': 9.7667}])
        self.assertEqual(P.teaching_spans(given), [{'id': 'b2', 'from_s': 5.2667, 'to_s': 9.7667}])

    def test_duration_is_the_end_of_the_timeline_when_not_given(self):
        out = P.plan({'places': PLACES, 'destinations': ['tiktok'], 'edit': self.EDIT, 'timeline': self.TIMELINE, 'plan': self.PLAN, 'beats': []})
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['settings_by_platform'], {'tiktok': {'aiGenerated': True}})


class Command(unittest.TestCase):
    def test_request_on_stdin_and_a_request_that_is_not_json(self):
        script = os.path.join(HERE, '..', 'do-work', 'plan_disclosure_and_end_screen.py')
        req = {'places': PLACES, 'destinations': ['tiktok'], 'duration_s': 10, 'voiced_spans': VOICED}
        r = subprocess.run([sys.executable, '-I', script], input=json.dumps(req), capture_output=True, text=True)
        self.assertEqual((r.returncode, json.loads(r.stdout)['settings_by_platform']), (0, {'tiktok': {'aiGenerated': True}}))
        self.assertEqual(subprocess.run([sys.executable, '-I', script], input='nope', capture_output=True, text=True).returncode, 2)


if __name__ == '__main__':
    unittest.main()
