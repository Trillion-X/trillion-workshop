"""The layout check (do-work/layout_dry_check.py): each fault refused with its item and number, a clean layout passed, the
plan's graphics moved to the cut's seconds. The stills come from the fixture's stand-in renderer (fixtures/fake_renderer.py: an
event with "box" is an opaque rectangle while it is up)."""
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data')]

import cut  # noqa: E402
import fixture_world  # noqa: E402
import graphics  # noqa: E402
import kept_facts  # noqa: E402
import layout_dry_check as ldc  # noqa: E402
from fill import Devices, Refused  # noqa: E402

FPS = (30, 1)
ZONE = {'x0': 32, 'x1': 608, 'y0': 18, 'y1': 342}


def lay_of(frames, pauses=None):
    """a laid-out cut of segments of these frame counts (30 fps), with breath pauses {segment: frames}"""
    pauses, fr, t, timeline = pauses or {}, FPS[1] / FPS[0], 0.0, []
    for i, n in enumerate(frames):
        t += pauses.get(i, 0) * fr
        timeline.append({'seg': i, 'kind': 'said', 'text': f'segment {i}', 'start': round(t, 4), 'dur': round(n * fr, 4)})
        t += n * fr
    return {'segs': [{'kind': 'said', 'clip': 'c', 'from': 10.0, 'to': 10.0 + n * fr} for n in frames], 'piece': ['clip'] * len(frames),
            'edge': {i: (0.0, 0.0, 0.5, 0.0) for i in range(len(frames))}, 'frames': dict(enumerate(frames)), 'pause': pauses,
            'timeline': timeline, 'seconds': t}


class LayoutCheck(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.work = Path(self.tmp.name)
        self.rules = cut.rules_of({'rules': {'frame': {'fps': list(FPS)}}}, (640, 360))
        self.renderer = graphics.Renderer(fixture_world.fake_renderer_row(), self.rules)
        self.req = {'safe_zone': ZONE, 'person_reader': {'samples': 4},
                    'devices': {'voiced_line': {'default_style': 'lit', 'styles': {'lit': {'place': {'head_rise': 0.5, 'head_max_px': 120}}}}}}
        self.devices = Devices(self.req['devices'])

    def tearDown(self):
        self.tmp.cleanup()

    def check(self, events, lay, **kw):
        return ldc.check(self.req, self.renderer, self.rules, lay, events, self.work, moment='plan', devices=self.devices, **kw)

    def refused(self, events, lay, **kw):
        with self.assertRaises(Refused) as caught:
            self.check(events, lay, **kw)
        return str(caught.exception)

    def test_a_clean_layout_passes_and_says_what_it_looked_at(self):
        got = self.check([{'id': 'chip', 'box': [40, 30, 300, 70], 'at': 0.5, 'out': 1.5}], lay_of([60, 30]))
        self.assertTrue(got['passed'])
        self.assertEqual(got['faults'], [])
        self.assertEqual(got['events'], 1)
        self.assertGreaterEqual(got['stills'], 3, 'the event, the last frame and the end')

    def test_a_graphic_wider_than_the_safe_zone_is_refused_with_its_id_and_reach(self):
        said = self.refused([{'id': 's03-b6', 'box': [40, 30, 700, 70], 'at': 0.5, 'out': 1.5}], lay_of([90]))
        self.assertIn('title-safe', said)
        self.assertIn('s03-b6', said)
        self.assertIn('span [40,30,640,71] (600 px wide', said, 'what the frame holds of it: from x 40 to the frame edge')
        self.assertIn('at [608,30,640,71], outside the safe zone', said)
        self.assertIn('x 32..608', said)

    def test_the_renderers_own_margin_refusal_is_passed_on_with_the_width(self):
        def refusing(folder, spec, ident, stills=()):
            raise Refused(f'{ident}: overlay render failed\nlayout-t-plan: s03-b6 at [96,78,2440,156] leaves the title-safe area (40px margin)\n')
        self.renderer.render = refusing
        said = self.refused([{'id': 's03-b6', 'box': [40, 30, 300, 70], 'at': 0.5, 'out': 1.5}], lay_of([90]))
        self.assertIn('s03-b6 is laid out at [96,78,2440,156], 2344 px wide', said)
        self.assertIn("40 px title-safe margin", said)

    def test_anything_on_the_last_frame_is_refused_naming_what_is_up(self):
        lay = lay_of([60, 30])
        said = self.refused([{'id': 's01-b26b', 'text': 'and to the school', 'box': [40, 30, 300, 70], 'at': 2.2, 'out': 3.0}], lay)
        self.assertIn('final frame', said)
        self.assertIn('s01-b26b "and to the school" (timed 2.20..3.00 s)', said)
        self.assertIn('2.97', said, 'the last frame of a 3 s cut at 30 fps')
        self.check([{'id': 's01-b26b', 'box': [40, 30, 300, 70], 'at': 1.2, 'out': 1.9}], lay)

    def test_every_graphic_ends_the_end_room_before_the_cut_and_the_margin_comes_from_the_rules(self):
        lay = lay_of([60, 30])
        pill = [{'id': 's01-b26b', 'box': [40, 30, 300, 70], 'at': 2.3, 'out': 2.8}]
        self.check(pill, lay)
        self.rules = cut.rules_of({'rules': {'frame': {'fps': list(FPS)}, 'layout_check': {'end_margin_s': 0.35}}}, (640, 360))
        said = self.refused(pill, lay)
        self.assertIn('end margin: s01-b26b ends at 2.800 s', said)
        self.assertIn('it must end by 2.650 s', said)
        self.assertIn('rule: layout_check.end_margin_s 0.35 s before the end', said)

    def test_a_graphic_over_a_head_is_refused_and_a_head_taller_than_the_rule_is_not_a_head(self):
        lay = lay_of([60, 60])
        over = [{'id': 'pill', 'box': [200, 100, 400, 160], 'at': 2.0, 'out': 2.9}]
        said = self.refused(over, lay, heads={1: [(250, 120, 80, 100)]})
        self.assertIn('face: at', said)
        self.assertIn('(segment 1)', said)
        self.assertIn('[250,70,330,220]', said, 'the head grown up by head_rise 0.5 of its height')
        self.check(over, lay, heads={1: [(250, 120, 80, 200)]})
        self.check(over, lay, heads={0: [(250, 120, 80, 100)]})

    def test_a_caption_over_legs_or_feet_is_refused_and_one_over_the_torso_or_a_chip_over_legs_is_not(self):
        lay = lay_of([60, 60])
        legs = {1: [(200, 250, 120, 100)]}  # hips at y 250, feet to y 350
        caption = {'id': 's01-cap', 'text': 'natural hip shoulder separation', 'box': [100, 280, 540, 330], 'at': 2.0, 'out': 3.5}
        said = self.refused([caption], lay, legs=legs, captions=[caption])
        self.assertIn('legs: at', said)
        self.assertIn('(segment 1)', said)
        self.assertIn('[200,250,320,350]', said, 'the legs box as the person reader found it')
        self.assertIn('s01-cap "natural hip shoulder separation"', said)
        self.assertIn('covers the torso only', said)
        torso = dict(caption, box=[100, 170, 540, 220])
        self.check([torso], lay, legs=legs, captions=[torso])
        chip = {'id': 's01-chip', 'box': [100, 280, 540, 330], 'at': 2.0, 'out': 3.5}
        self.check([chip], lay, legs=legs, captions=[])
        self.check([caption], lay, legs={0: legs[1]}, captions=[caption])

    def test_a_caption_is_placed_over_the_torso_clear_of_the_head_and_the_legs(self):
        band, height, clear = (20, 340), 50, 10
        head, legs = [(250, 40, 80, 100)], [(220, 250, 140, 100)]
        self.assertEqual(cut.faces.clear_bottom(head, band, height, clear, 0), 340, 'without legs it sits at the band bottom, over the shins')
        self.assertEqual(cut.faces.clear_bottom(head, band, height, clear, 0, leg_boxes=legs), 240, 'moved up to just above the hips')
        self.assertEqual(cut.faces.clear_bottom([(250, 40, 80, 170)], band, height, clear, 0, leg_boxes=legs), 270,
                         'no torso room: the head-clear line over the fewest rows of legs (30 rows of the hips, not 50 of the shins)')
        self.assertEqual(cut.faces.clear_bottom([(250, 40, 80, 170)], band, height, clear, 0, leg_boxes=[(220, 230, 140, 60)]), 340,
                         'below the feet when the torso has no room')

    def test_a_replaced_person_reader_remeasures_windows_even_at_the_same_path(self):
        reader = self.work / 'read-people'
        req = {'person_reader': {'argv': [str(reader)], 'samples': 1}, 'facts': {'database': 'fixture'}}
        lay = {**lay_of([60]), 'srcs': {'c': 'source'}, 'sound_only': [], 'over': {}}
        devices = {'recorded': {'captions': {'style': 'lit'}}}
        identity = '1f:fixture'
        part = cut.part_of(9.5, 2.0) + '|' + cut.Kept.short({'chain': 'fit'})
        legacy = cut.Kept(None, 'people', {'samples': 1, 'reader': [str(reader)]}, [])
        rows = [{'identity': identity, 'part': part, 'fact': 'people', 'fingerprint': legacy.fp,
                 'value': {'heads': [(1.0, 1.0, 1.0, 1.0)], 'legs': []}}]

        def examine():
            return cut.people_of_all(req, lay, {'c': 'fit'}, devices, 1 / 30, self.work, {'source': identity})[0]

        reader.write_text("#!/bin/sh\nprintf 'frame\\n'\n")
        reader.chmod(0o755)
        with (
            patch.object(kept_facts.measured_facts, 'read_rows', return_value=rows),
            patch.object(kept_facts.measured_facts, 'write_rows', side_effect=lambda _facts, added: rows.extend(added)),
            patch.object(cut.faces, 'frames_of', return_value=[self.work / 'frame.png']) as frames,
        ):
            self.assertEqual(examine(), {'heads': [], 'legs': []})
            self.assertEqual(examine(), {'heads': [], 'legs': []})
            self.assertEqual(frames.call_count, 1, 'a valid empty result is reused for the same reader')

            reader.write_text("#!/bin/sh\nprintf 'frame legs 200 250 120 100\\n'\n")
            expected = {'heads': [], 'legs': [(200.0, 250.0, 120.0, 100.0)]}
            self.assertEqual(examine(), expected)
            self.assertEqual(examine(), expected)
            self.assertEqual(frames.call_count, 2, 'new executable bytes refresh the window once')
        self.assertEqual(len(rows), 3, 'both prior answers are still kept')

    def test_captions_measure_only_the_picture_the_edit_shows(self):
        lay = {**lay_of([180, 120]), 'srcs': {'c': 'original', 'demo': 'insert'}, 'is_clip': [True, True],
               'sound_only': [], 'over': {},
               'shown_over': {0: {'clip': 'demo', 'from': 30.0, 'to': 32.0, 'at': 11.5},
                              1: {'clip': 'demo', 'from': 40.0, 'to': 44.0, 'at': 9.5}}}
        clips, _, _, _ = cut.pictures(SimpleNamespace(look_fields=lambda _: {}), lay, None, self.work, self.rules)
        insert = next(c for c in clips if c['id'] == '00b')
        insert['crop_rect'] = {'x': 0.25, 'y': 0, 'w': 0.5, 'h': 1}
        windows = cut.shown_picture_windows(clips, {'insert': (1280, 360)}, self.rules, lay['shown_over'])
        fit = cut.media.fitted(None, self.rules)
        crop = windows[0]['00b'][1]
        self.assertTrue(crop.startswith('crop=640:360:320:0,'))
        self.assertEqual(windows, {
            0: {'00': ('original', fit, 9.5, 2.0), '00b': ('insert', crop, 30.0, 2.0),
                '00c': ('original', fit, 13.5, 2.0)},
            1: {'01b': ('insert', fit, 40.0, 4.0)},
        })

        def measure(_req, _source, _chain, start, _secs, _work, _name, **_):
            top = {9.5: 250, 13.5: 250, 30.0: 220, 40.0: 280}[start]
            return {'heads': [(200, 40, 80, 40)], 'legs': [(220, top, 140, 80)]}

        devices = {'recorded': {'captions': {'style': 'lit'}}}
        with patch.object(cut, 'people_over', side_effect=measure) as read_people:
            people = cut.people_of_all(self.req, lay, {'c': fit}, devices, 1 / 30, self.work, shown_windows=windows)
        self.assertEqual(read_people.call_count, 4)
        self.assertEqual([box[1] for box in people[0]['legs']], [250, 220, 250])
        self.assertEqual([box[1] for box in people[1]['legs']], [280])
        for i, bottom in ((0, 210), (1, 270)):
            self.assertEqual(cut.faces.clear_bottom(people[i]['heads'], (20, 340), 50, 10, 0, leg_boxes=people[i]['legs']), bottom)

    def test_frames_that_do_not_add_up_and_events_outside_the_cut_are_refused(self):
        lay = lay_of([60, 30], pauses={1: 3})
        lay['timeline'][1]['start'] = 2.0
        said = self.refused([], lay)
        self.assertIn('segment 1 starts at 2.000 s but the frames and pauses before it end at 2.100 s', said)
        said = self.refused([{'id': 'late', 'box': [40, 30, 100, 60], 'at': 2.5, 'out': 3.4}], lay_of([60, 30]))
        self.assertIn('late is timed 2.500..3.400 s, outside the cut (0..3.000 s)', said)
        said = self.refused([], lay_of([60, 30]), seconds=3.5)
        self.assertIn('the cut is made 3.500 s long but its timeline is 3.000 s', said)

    def test_plan_graphics_move_from_source_seconds_to_the_cut(self):
        lay = lay_of([60, 60])
        lay['segs'][1]['graphics'] = [{'id': 'b8', 'type': 'pill', 'at': 10.6, 'out': 11.4, 'times_in': 'source', 'why': 'a note'}]
        devices = Devices({'plan_graphics': {'times': {'key': 'times_in', 'value': 'source'}, 'notes': ['times_in', 'why']}})
        got = ldc.plan_events(lay, self.renderer, devices)
        self.assertEqual(got, [{'id': 's01-b8', 'type': 'pill', 'at': 3.1, 'out': 3.9}],
                         'the segment starts at 2 s and its span at source 9.5 s (10 s less a 0.5 s head)')


if __name__ == '__main__':
    unittest.main()
