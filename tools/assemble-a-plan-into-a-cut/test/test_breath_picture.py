"""A breath is more frames of the picture just shown, never an edit clip of its own, and no edit clip is shown for fewer frames
than rules.shown.min_s unless its plan entry marks it a flash.

a correction, Dec 9 2026, about a short-form cut, version 20b: "there are several frames in here that are blips from another
frame that shouldnt have been there". Its breaths were edit clips of 5 to 10 frames (03p, 04p, 05p, 06p) that a later edit
filled from other footage. Made-up data; the cutter's pictures() and framing are the production code.
"""
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data')]

import cut  # noqa: E402
import framing  # noqa: E402


class Plan:
    slug = 'breath-picture'
    req = {}

    @staticmethod
    def look_fields(clip):
        return {'grade': 'eq=contrast=1.1'}


FRAME = {'width': 1080, 'height': 1920, 'fps': [30, 1]}


def pictures(work, split=False, over=None, reply=None, pause=6):
    over = over or ({'clip': 'a', 'from': 0.3, 'to': 1.3, 'then': [{'clip': 'a', 'from': 7.4, 'to': 9.4}]}
                    if split else {'clip': 'a', 'from': 0.3, 'to': 3.3})
    segs = [{'kind': 'ask', 'text': 'A made-up line.', 'over': over},
            {'kind': 'reply', 'clip': 'a', 'from': 12.0, 'to': 14.0, **(reply or {})}]
    lay = {'segs': segs, 'piece': ['voiced_line', 'clip'], 'is_clip': [False, True],
           'srcs': {'a': 'fixture.mp4'}, 'sound_only': set(), 'edge': {1: (0, 0, 0, 0)},
           'frames': {0: 90, 1: 60}, 'over': {0: over}, 'pause': {1: pause}}
    rules = cut.rules_of({'rules': {'frame': FRAME}})
    clips, transitions, holds, stills = cut.pictures(Plan(), lay, None, work, rules)
    return framing.with_fit(clips, rules), transitions


class BreathPicture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)

    def test_a_breath_is_more_frames_of_the_clip_before_it(self):
        clips, _ = pictures(self.work)
        self.assertEqual([c['id'] for c in clips], ['00', '01'])
        before, later = clips
        # the clip still ends its source at the same out: the renderer holds its last composed frame for the breath
        self.assertEqual((before['in'], before['out'], before['frames']), (0.3, 3.3, 96))
        self.assertEqual(later['frames'], 60)
        self.assertEqual(sum(c['frames'] for c in clips), 156)

    def test_a_breath_after_several_over_parts_lengthens_the_last_part_shown(self):
        clips, _ = pictures(self.work, split=True)
        self.assertEqual([c['id'] for c in clips], ['00', '00b', '01'])
        self.assertEqual([c['frames'] for c in clips], [30, 66, 60])
        self.assertEqual(clips[1]['out'], round(7.4 + 60 / 30, 4))

    def test_no_edit_clip_is_a_breath_of_its_own_at_any_pause(self):
        for pause in (1, 5, 10, 13):
            clips, _ = pictures(self.work, pause=pause)
            self.assertFalse([c['id'] for c in clips if not c['id'][:2].isdigit() or c['id'][2:] not in ('', 'b', 'c')], pause)
            self.assertEqual(sum(c['frames'] for c in clips), 150 + pause)

    def test_a_brief_over_part_is_refused_by_name(self):
        over = {'clip': 'a', 'from': 0.3, 'to': 2.9, 'then': [{'clip': 'a', 'from': 7.4, 'to': 9.4}]}
        with self.assertRaises(cut.Refused) as caught:
            pictures(self.work, over=over, pause=0)
        self.assertIn('00b is shown for 12 frames, under seen.shot 0.5 s (15 frames)', str(caught.exception))
        self.assertIn('"flash": true', str(caught.exception))

    def test_a_brief_part_the_plan_marks_a_flash_is_kept_and_carries_the_mark(self):
        over = {'clip': 'a', 'from': 0.3, 'to': 2.9, 'then': [{'clip': 'a', 'from': 7.4, 'to': 9.4, 'flash': True}]}
        clips, _ = pictures(self.work, over=over, pause=0)
        self.assertEqual([(c['id'], c['frames'], c.get('flash')) for c in clips], [('00', 78, None), ('00b', 12, True), ('01', 60, None)])

    def test_the_minimums_are_the_rules_numbers(self):
        rules = cut.rules_of({'rules': {'frame': FRAME, 'seen': {'shot': 0.2, 'insert': 0.5}}})
        self.assertEqual((rules['seen']['shot'], rules['seen']['insert']), (0.2, 0.5))
        cut.refuse_misplaced_cuts(Plan(), [{'id': '00', 'frames': 6}], rules)
        with self.assertRaises(cut.Refused):
            cut.refuse_misplaced_cuts(Plan(), [{'id': '00', 'frames': 5}], rules)

    def test_a_short_insert_between_two_clips_of_one_source_is_refused_unless_marked(self):
        rules = cut.rules_of({'rules': {'frame': FRAME}})
        a1 = {'id': '00', 'source': 'a.mp4', 'in': 0.0, 'frames': 60}
        a2 = {'id': '00c', 'source': 'a.mp4', 'in': 2.6, 'frames': 60}
        insert = {'id': '00b', 'source': 'b.mp4', 'in': 5.0, 'frames': 18}
        with self.assertRaises(cut.Refused) as caught:
            cut.refuse_misplaced_cuts(Plan(), [a1, insert, a2], rules)
        self.assertIn('00b is an insert of 18 frames between 00 and 00c of one source, under seen.insert 1.0 s (30 frames)', str(caught.exception))
        cut.refuse_misplaced_cuts(Plan(), [a1, {**insert, 'flash': True}, a2], rules)
        cut.refuse_misplaced_cuts(Plan(), [a1, {**insert, 'frames': 30}, a2], rules)
        cut.refuse_misplaced_cuts(Plan(), [a1, insert, {**a2, 'source': 'c.mp4'}], rules)

    def test_a_clip_that_replays_seconds_the_clip_before_showed_is_refused(self):
        rules = cut.rules_of({'rules': {'frame': FRAME}})
        a = {'id': '00', 'source': 'a.mp4', 'in': 10.0, 'frames': 60}
        with self.assertRaises(cut.Refused) as caught:
            cut.refuse_misplaced_cuts(Plan(), [a, {'id': '01', 'source': 'a.mp4', 'in': 11.0, 'frames': 60}], rules)
        self.assertIn('01 shows again 11.000 s onward of its source, which 00 showed just before it', str(caught.exception))
        cut.refuse_misplaced_cuts(Plan(), [a, {'id': '01', 'source': 'a.mp4', 'in': 12.0, 'frames': 60}], rules)      # the next frame
        cut.refuse_misplaced_cuts(Plan(), [a, {'id': '01', 'source': 'a.mp4', 'in': 30.0, 'frames': 60}], rules)


if __name__ == '__main__':
    unittest.main()
