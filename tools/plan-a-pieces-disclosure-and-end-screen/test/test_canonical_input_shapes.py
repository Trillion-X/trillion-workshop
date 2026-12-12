"""Regression coverage for canonical timeline/EDL containers without changing planner rules."""
import copy
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import plan_disclosure_and_end_screen as P  # noqa: E402

PLACES = [{
    'id': 'post-place:youtube', 'platform': 'youtube',
    'synthetic_disclosure': {'setting': 'containsSyntheticMedia', 'value': True, 'the_sender_sets_it': True},
    'end_screen': {'min_seconds': 3, 'max_seconds': 20, 'elements': {'channel': 'subscribe'}},
}]
TIMELINE = [
    {'seg': '01', 'render_segment_id': 'intro', 'start': 0, 'dur': 4},
    {'seg': '02', 'render_segment_id': 'teach', 'start': 4, 'dur': 4},
    {'seg': '03', 'render_segment_id': 'cta', 'start': 8, 'dur': 4},
]
SEGMENTS = [
    {'id': 'intro', 'beat': 'b1'},
    {'id': 'teach', 'beat': 'b2'},
    {'id': 'cta', 'beat': 'b3'},
]
BEATS = [{'id': 'b1', 'teach': False}, {'id': 'b2', 'teach': True}, {'id': 'b3', 'teach': False}]
EDIT = {'audio_graph': {'narration': [{'name': 'voiced line 1: lesson', 'start': 4}, {'name': 'recorded speech', 'start': 0}]}}
CTAS = [{'id': 'channel', 'target': {'kind': 'channel'}, 'placements': [{'surface': 'end_screen', 'from_s': 8}]}]


def request():
    return copy.deepcopy({
        'places': PLACES, 'destinations': ['youtube'], 'timeline': TIMELINE,
        'plan': {'segments': SEGMENTS}, 'edit': EDIT, 'beats': BEATS,
        'ctas': CTAS, 'cta_block': {'from_s': 8, 'to_s': 12},
    })


def canonical(given, mapped=True):
    given = copy.deepcopy(given)
    given['timeline'] = {'segments': given['timeline'], 'audio_segments': [], 'caption_stream_projections': []}
    rows = copy.deepcopy(SEGMENTS)
    if not mapped:
        for row in rows:
            row.pop('beat')
    given['plan'] = {'encode': {'fps': 30}, 'spine': {'segments': rows}}
    return given


class CanonicalContainers(unittest.TestCase):
    def test_timeline_object_preserves_legacy_complete_result_and_voice_spans(self):
        legacy = request()
        wrapped = copy.deepcopy(legacy)
        wrapped['timeline'] = {'segments': wrapped['timeline'], 'audio_segments': [], 'caption_stream_projections': []}
        self.assertEqual(P.plan(wrapped), P.plan(legacy))
        self.assertEqual(P.voiced_spans(wrapped), P.voiced_spans(legacy))
        self.assertEqual(P.teaching_spans(wrapped), P.teaching_spans(legacy))

    def test_mapped_edl_spine_preserves_all_legacy_end_screen_and_disclosure_values(self):
        legacy = request()
        self.assertEqual(P.plan(canonical(legacy)), P.plan(legacy))

    def test_legacy_plan_list_matches_legacy_segments_object(self):
        given = request()
        expected = P.plan(given)
        given['plan'] = copy.deepcopy(SEGMENTS)
        self.assertEqual(P.plan(given), expected)

    def test_current_object_shape_without_interactive_ctas_needs_no_invented_beat_map(self):
        given = canonical(request(), mapped=False)
        given['ctas'] = []
        before = copy.deepcopy(given)
        out = P.plan(given)
        self.assertTrue(out['passed'], out['problems'])
        self.assertTrue(out['disclosure']['needed'])
        self.assertEqual(out['settings_by_platform'], {'youtube': {'containsSyntheticMedia': True}})
        self.assertEqual((out['cards'], out['end_screen']), ([], {}))
        self.assertEqual(set(out), {'passed', 'refusals', 'problems', 'disclosure', 'end_screen', 'cards', 'settings_by_platform'})
        self.assertEqual(given, before)

    def test_applicable_end_screen_refuses_an_edl_with_no_beat_mapping(self):
        out = P.plan(canonical(request(), mapped=False))
        self.assertFalse(out['passed'])
        self.assertEqual([r['rule'] for r in out['refusals']], ['teaching-spans'])
        self.assertIn('explicit teaching_spans', out['problems'][0])
        self.assertFalse(out['end_screen']['youtube']['ok'])

    def test_partial_unknown_and_misaligned_edl_maps_do_not_certify_no_teaching(self):
        for failure in ('partial', 'empty', 'unknown', 'misaligned', 'missing-beats', 'empty-beats'):
            with self.subTest(failure=failure):
                given = canonical(request())
                if failure == 'partial':
                    given['plan']['spine']['segments'].pop()
                elif failure == 'empty':
                    given['plan']['spine']['segments'].clear()
                elif failure == 'unknown':
                    given['plan']['spine']['segments'][1]['beat'] = 'not-a-script-beat'
                elif failure == 'misaligned':
                    given['plan']['spine']['segments'][1]['id'] = 'another-picture'
                elif failure == 'missing-beats':
                    given.pop('beats')
                else:
                    given['beats'] = []
                out = P.plan(given)
                self.assertFalse(out['passed'])
                self.assertIn('teaching-spans', [r['rule'] for r in out['refusals']])

        known_no_teaching = canonical(request(), mapped=False)
        for beat in known_no_teaching['beats']:
            beat['teach'] = False
        self.assertTrue(P.plan(known_no_teaching)['passed'])

    def test_explicit_teaching_spans_keep_the_existing_overlap_refusal(self):
        given = canonical(request(), mapped=False)
        given['teaching_spans'] = [{'id': 'actual-measured-lesson', 'from_s': 4, 'to_s': 9}]
        out = P.plan(given)
        self.assertEqual([r['rule'] for r in out['refusals']], ['end-screen-over-teaching'])
        self.assertIn('by 1.0 s', out['problems'][0])
        self.assertFalse(out['end_screen']['youtube']['ok'])

    def test_place_without_end_screen_does_not_request_an_irrelevant_teaching_map(self):
        given = canonical(request(), mapped=False)
        given['places'][0].pop('end_screen')
        out = P.plan(given)
        self.assertTrue(out['passed'], out['problems'])
        self.assertEqual(out['end_screen'], {})

    def test_malformed_timeline_container_is_not_silently_an_empty_timeline(self):
        given = request()
        given['timeline'] = {'segments': 'not-a-segment-list'}
        with self.assertRaisesRegex(ValueError, 'timeline must contain a segment list'):
            P.plan(given)

    def test_object_timeline_preserves_the_existing_sender_disclosure_refusal(self):
        legacy = request()
        legacy['places'][0]['synthetic_disclosure']['the_sender_sets_it'] = False
        wrapped = copy.deepcopy(legacy)
        wrapped['timeline'] = {'segments': wrapped['timeline']}
        self.assertEqual(P.plan(wrapped), P.plan(legacy))
        self.assertEqual([r['rule'] for r in P.plan(wrapped)['refusals']], ['disclosure'])


if __name__ == '__main__':
    unittest.main()
