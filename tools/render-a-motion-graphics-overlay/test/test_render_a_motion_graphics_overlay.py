#!/usr/bin/env python3
"""tools/render-a-motion-graphics-overlay on made-up specs and the made-up example look (read-data/example-look).

Run: python3 test/test_render_a_motion_graphics_overlay.py   (needs Pillow, numpy, OpenCV and ffmpeg)
Ported checks: the render lock (old test_rounds.py: reentrant for children and nested calls, excludes a stranger, nice 20,
waits while a flag file says so and gives up after max_s) and the still slide (old test_slide_card.py: a canvas spec renders
one PNG of that size, fit_with sets one size for a carousel, words that do not fit stop the render by name)."""
import fcntl
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.dirname(HERE)
DO_WORK = os.path.join(TOOL, 'do-work')
PROGRAM = os.path.join(DO_WORK, 'render_a_motion_graphics_overlay.py')
EXAMPLE = os.path.join(TOOL, 'read-data', 'example-look')
LOOK = json.load(open(os.path.join(EXAMPLE, 'look.json')))
sys.path.insert(0, DO_WORK)


def run(request):
    p = subprocess.run([sys.executable, PROGRAM], input=json.dumps(request), capture_output=True, text=True, timeout=600)
    last = p.stdout.strip().split('\n')[-1] if p.stdout.strip() else ''
    return p.returncode, (json.loads(last) if last.startswith('{') else None), p


def full_frame(duration_s, canvas):
    """the geometry of a made-up cut of one clip that fills the frame (clip_geometry.py's shape)"""
    w, h = canvas
    return {'frame': {'width': w, 'height': h}, 'clips': [{'id': 'whole', 'at': 0, 'secs': duration_s, 'output': {'x': 0, 'y': 0, 'w': w, 'h': h}}]}


def request(out, events, duration_s=2.0, canvas=(640, 360), **extra):
    spec = {'id': 'made-up', 'duration_s': duration_s, 'canvas': list(canvas), 'events': events,
            'geometry': full_frame(duration_s, canvas), **extra.pop('spec_extra', {})}
    if spec['geometry'] is None:
        del spec['geometry']
    return {'settings': LOOK, 'spec': spec, 'assets': EXAMPLE, 'out': out, **extra}


STRIP = {'type': 'strip', 'id': 'line', 'text': 'made-up words', 'font': 'typewriter', 'size': 34, 'paper': 'white', 'pos': [160, 150], 'at': 0.2}


class ChipsAndBoxedWords(unittest.TestCase):
    """pill and boxed_words: a chip in its fill colour, and caption words in a box, said words in ink, words to come dimmer"""

    def still(self, out, events, t, look=None):
        code, answer, p = run({**request(out, events, duration_s=2.0, stills=[t], spec_extra={'still_bg': 'none', 'still_format': 'png', 'subtitles': False}),
                               **({'settings': {**LOOK, **look}} if look else {})})
        self.assertEqual(code, 0, p.stderr[-800:] + p.stdout[-400:])
        return np.asarray(Image.open(answer['result']['stills'][0]).convert('RGBA')).astype(int)

    def test_a_pill_is_drawn_in_its_fill_from_at_until_out(self):
        chip = {'type': 'pill', 'id': 'chip', 'text': 'made-up', 'size': 20, 'fill': '#008000', 'ink': 'white', 'height': 36, 'pad_x': 14,
                'pos': [320, 100], 'anchor': 'center', 'at': 0.3, 'out': 1.2, 'fade_s': 0.1}
        with tempfile.TemporaryDirectory() as out:
            before, during, after = (self.still(os.path.join(out, str(t)), [chip], t) for t in (0.1, 0.8, 1.6))
        self.assertEqual(during[118, 290][:3].tolist(), [0, 128, 0], 'the fill colour inside the pill')
        self.assertEqual((before[..., 3].max(), after[..., 3].max()), (0, 0), 'nothing before at or after out and its fade')
        cols = np.where(during[..., 3].max(axis=0) > 0)[0]
        self.assertAlmostEqual((cols.min() + cols.max()) / 2, 320, delta=1.5, msg='anchored at its centre')

    def test_boxed_words_light_the_said_words_and_group_by_the_rule(self):
        cap = {'type': 'boxed_words', 'id': 'cap', 'text': 'one two three four five', 'times': [0.2, 0.5, 0.8, 1.1, 1.4], 'out': 1.8,
               'size': 22, 'fill': 'white', 'ink': '#000000', 'upcoming': '#ff0000', 'height': 40, 'pad_x': 12, 'radius': 10,
               'bottom': 300, 'group': {'max_words': 3, 'break_after': '.', 'hold_s': 0.25}}
        with tempfile.TemporaryDirectory() as out:
            first = self.still(os.path.join(out, 'a'), [cap], 0.6)
            second = self.still(os.path.join(out, 'b'), [cap], 1.2)
        def inks(im):
            box = im[260:300]
            rgb = box[..., :3][box[..., 3] > 200]
            black = int(((rgb < 60).all(axis=1)).sum())
            red = int(((rgb[:, 0] > 180) & (rgb[:, 1] < 80) & (rgb[:, 2] < 80)).sum())
            return black, red
        b1, r1 = inks(first)
        self.assertGreater(b1, 20, 'said words in ink')
        self.assertGreater(r1, 20, 'the word still to come in the upcoming colour')
        b2, r2 = inks(second)
        self.assertGreater(r2, 20, 'the second group opens with five still to come')
        self.assertEqual(second[299, 320][3], 255, 'the box sits on its bottom line')

    def test_with_word_ends_each_group_leaves_after_its_last_word_ends_and_its_hold(self):
        cap = {'type': 'boxed_words', 'id': 'cap', 'text': 'one two.', 'times': [0.2, 0.4], 'ends': [0.35, 0.6], 'out': 1.9,
               'size': 22, 'fill': 'white', 'ink': '#000000', 'upcoming': '#ff0000', 'height': 40, 'pad_x': 12, 'radius': 10,
               'bottom': 300, 'group': {'max_words': 3, 'break_after': '.', 'hold_s': 0.25}}
        with tempfile.TemporaryDirectory() as out:
            up = self.still(os.path.join(out, 'a'), [cap], 0.8)
            gone = self.still(os.path.join(out, 'b'), [cap], 1.0)
        self.assertGreater(up[..., 3].max(), 0, 'up until 0.6 + 0.25')
        self.assertEqual(gone[..., 3].max(), 0, 'gone after its last word and hold, long before out')

    def test_the_last_caption_stays_to_the_end_when_the_picture_runs_on_by_no_more_than_the_looks_caption_tail(self):
        def cap(name, text, times, ends):
            return {'type': 'boxed_words', 'id': name, 'text': text, 'times': times, 'ends': ends, 'out': 2.0, 'size': 22, 'fill': 'white',
                    'ink': '#000000', 'upcoming': '#ff0000', 'height': 40, 'pad_x': 12, 'radius': 10, 'bottom': 300,
                    'group': {'max_words': 3, 'break_after': '.', 'hold_s': 0.25}}
        closing = cap('cap', 'one two.', [0.2, 0.4], [0.35, 0.6])
        with tempfile.TemporaryDirectory() as out:
            kept = self.still(os.path.join(out, 'a'), [closing], 1.9, {'caption_tail': {'hold_to_end_s': 2}})
            ends = self.still(os.path.join(out, 'b'), [closing], 1.9, {'caption_tail': {'hold_to_end_s': 1}})
            none = self.still(os.path.join(out, 'c'), [closing], 1.9)
            first = {**cap('first', 'zero.', [0.1], [0.2]), 'bottom': 100}
            two = self.still(os.path.join(out, 'd'), [first, {**closing, 'id': 'last'}], 1.9, {'caption_tail': {'hold_to_end_s': 2}})
        self.assertGreater(kept[..., 3].max(), 0, 'the picture runs on 1.4 s after the last word, within 2 s: the caption is still up at 1.9 s')
        self.assertEqual(ends[..., 3].max(), 0, 'it runs on 1.4 s, more than the 1 s given: the caption ended with its words')
        self.assertEqual(none[..., 3].max(), 0, 'a look without caption_tail holds nothing to the end')
        self.assertGreater(two[260:300, ..., 3].max(), 0, 'the last of two captions is the one held to the end')
        self.assertEqual(two[60:100, ..., 3].max(), 0, 'a caption that is not the last of the cut ends where its words end')

    def test_a_caption_held_to_the_end_is_on_the_last_frame_without_the_last_frame_check_refusing_it(self):
        cap = {'type': 'boxed_words', 'id': 'cap', 'text': 'one two.', 'times': [0.2, 0.4], 'ends': [0.35, 0.6], 'out': 2.0, 'size': 22,
               'fill': 'white', 'ink': '#000000', 'upcoming': '#ff0000', 'height': 40, 'pad_x': 12, 'radius': 10, 'bottom': 300,
               'group': {'max_words': 3, 'break_after': '.', 'hold_s': 0.25}}
        with tempfile.TemporaryDirectory() as out:
            held = run({**request(out, [cap], duration_s=2.0, spec_extra={'subtitles': False}), 'settings': {**LOOK, 'caption_tail': {'hold_to_end_s': 2}}})
            self.assertEqual(held[0], 0, held[2].stdout[-400:] + held[2].stderr[-400:])
            code, _, p = run(request(os.path.join(out, 'plain'), [{**cap, 'ends': [0.35, 2.0], 'times': [0.2, 1.9], 'group': {'max_words': 3, 'break_after': '.', 'hold_s': 5}}], duration_s=2.0, spec_extra={'subtitles': False}))
            self.assertNotEqual(code, 0, 'a caption still up on the last frame without the hold is still refused')
            self.assertIn('last overlay frame', p.stdout + p.stderr)

    def test_a_caption_with_a_time_short_or_wider_than_the_safe_area_stops_by_name(self):
        cap = {'type': 'boxed_words', 'id': 'cap', 'text': 'one two', 'times': [0.2], 'out': 1.0, 'size': 22, 'bottom': 300}
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = run(request(out, [cap], stills=[0.5], spec_extra={'still_bg': 'none', 'still_format': 'png'}))
            self.assertNotEqual(code, 0)
            self.assertIn('one time per word', p.stdout + p.stderr)
            wide = {**cap, 'text': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'times': [0.2]}
            code, answer, p = run(request(out, [wide], stills=[0.5], spec_extra={'still_bg': 'none', 'still_format': 'png'}))
            self.assertNotEqual(code, 0)
            self.assertIn('"aaaaaaaa', p.stdout + p.stderr)
            self.assertIn('wider than the', p.stdout + p.stderr)


V30 = json.load(open(os.path.join(HERE, 'fixtures', 'v30-forehand-captions.json')))
ZONE = V30['safe_zone']
CAP = {'type': 'boxed_words', 'id': 'cap', 'size': 56, 'fill': 'white', 'ink': '#000000', 'upcoming': '#ff0000', 'height': 104, 'pad_x': 32,
       'radius': 26, 'bottom': 1050, 'group': {'max_words': 4, 'break_after': '.,?', 'hold_s': 0.25}}


class CaptionsInsideTheSafeZone(unittest.TestCase):
    """Every caption box and graphic over a vertical video stays inside the spec's safe_zone (the edit's): a wide group is broken
    into boxes shown one after another, a box asked past the zone is moved inside it, a word that cannot fit stops the render by name,
    and the comma ending a box is left off when the caption asks (drop_ending_comma)."""

    def video(self, out, events, zone=ZONE, duration_s=2.0, canvas=(1080, 1920), geometry=False):
        extra = {'subtitles': False, 'encode': ['-c:v', 'qtrle', '-pix_fmt', 'argb']}
        if zone is not None:
            extra['safe_zone'] = zone
        if geometry is not False:
            extra['geometry'] = geometry
        return run(request(out, events, duration_s=duration_s, canvas=canvas, spec_extra=extra))

    def boxes(self, answer):
        return json.load(open(answer['result']['timeline']))['boxes']

    def assertInside(self, boxes):
        for box in boxes:
            x0, y0, x1, y1 = box['box']
            self.assertTrue(ZONE['x0'] <= x0 and x1 <= ZONE['x1'] and ZONE['y0'] <= y0 and y1 <= ZONE['y1'], f"{box['id']} at {box['box']} leaves the zone")

    def test_the_v30_captions_all_sit_inside_the_edits_safe_zone(self):
        with tempfile.TemporaryDirectory() as out:
            # the v30 look names its colours; the made-up example look is given them as plain colours
            events = [{**e, 'fill': 'white', 'ink': '#000000', 'upcoming': '#969696'} for e in V30['events']]
            code, answer, p = self.video(out, events, duration_s=V30['duration_s'])
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            boxes = self.boxes(answer)
        self.assertGreaterEqual(len(boxes), 105, 'every lit step of every v30 caption is a placed box')
        self.assertInside(boxes)

    def test_every_box_is_centred_on_the_canvas_whatever_centre_a_request_still_carries(self):
        # Jibran, Dec 11 2026: "the captsion are shfited toteh left AGin THE SAME AMOUTN". Ethos's caption style typed center_x 476, and
        # the renderer drew every box at it: 64 px (5.9% of 1080) left of centre on every video. The centre is the canvas's, never an input.
        text = 'I am gonna literally try to feel like this at contact'
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = self.video(out, [{**CAP, 'center_x': 476, 'text': text, 'times': [0.1 * k for k in range(1, 12)], 'out': 1.8}])
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            boxes = self.boxes(answer)
        self.assertGreaterEqual(len(boxes), 11)
        for box in boxes:
            x0, _, x1, _ = box['box']
            self.assertLessEqual(abs((x0 + x1) / 2 - 540), 1, f"{box['id']} at {box['box']} is centred at {(x0 + x1) / 2}, not 540")

    def test_a_box_wider_than_the_room_right_of_centre_is_broken_never_pushed_left(self):
        # the zone is 120..780: 420 px left of centre, 240 px right; a box 500 px wide centred at 540 would reach 790 and be pushed left
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = self.video(out, [{**CAP, 'text': 'most effortless forehands', 'times': [0.2, 0.5, 0.8], 'ends': [0.5, 0.8, 1.1], 'out': 1.5}])
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            boxes = self.boxes(answer)
        self.assertInside(boxes)
        for box in boxes:
            x0, _, x1, _ = box['box']
            self.assertLessEqual(x1 - x0, 2 * (780 - 540) + 1, f"{box['id']} is wider than a centred box may be")
            self.assertLessEqual(abs((x0 + x1) / 2 - 540), 1, f"{box['id']} at {box['box']} was pushed off centre")

    def test_on_a_shot_fitted_with_bars_the_caption_goes_into_a_bar_and_on_a_filled_shot_it_stays(self):
        # Jibran, Dec 11 2026: "once u p ut i thoriital and had thhose bars and had teh space to mvoe the captiosn there then do it
        # otherwise its blocksings whas the viewing area". Part 3's wide shot: the picture lands at y 656..1264 of 1920.
        def cut(band):
            return {'frame': {'width': 1080, 'height': 1920}, 'clips': [
                {'id': 'filled', 'at': 0, 'secs': 1.0, 'output': {'x': 0, 'y': 0, 'w': 1080, 'h': 1920}},
                {'id': 'fitted', 'at': 1.0, 'secs': 1.0, 'output': {'x': 0, 'y': band[0], 'w': 1080, 'h': band[1] - band[0]}}]}
        caps = [{**CAP, 'id': 'a', 'text': 'on the fill.', 'times': [0.1, 0.3, 0.5], 'ends': [0.3, 0.5, 0.7], 'out': 0.9},
                {**CAP, 'id': 'b', 'text': 'over the bars.', 'times': [1.1, 1.3, 1.5], 'ends': [1.3, 1.5, 1.7], 'out': 1.9}]
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = self.video(os.path.join(out, 'wide'), caps, geometry=cut((656.3, 1263.7)))
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            wide = self.boxes(answer)
            code, answer, p = self.video(os.path.join(out, 'high'), caps, geometry=cut((288, 700)))
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            high = self.boxes(answer)
        for boxes in (wide, high):
            self.assertInside(boxes)
            filled = [b['box'] for b in boxes if b['id'].startswith('a-')]
            self.assertTrue(filled and all(b[3] == CAP['bottom'] for b in filled), f'on the filled shot the caption keeps its bottom: {filled}')
        upper = [b['box'] for b in wide if b['id'].startswith('b-')]
        self.assertTrue(upper and all(b[3] <= 656.3 and b[1] >= ZONE['y0'] for b in upper), f'the lower bar is below the zone, so the upper bar: {upper}')
        self.assertTrue(all(abs((b[1] + b[3]) / 2 - (ZONE['y0'] + 656.3) / 2) <= 1 for b in upper), 'centred in the bar inside the zone')
        lower = [b['box'] for b in high if b['id'].startswith('b-')]
        self.assertTrue(lower and all(b[1] >= 700 and b[3] <= ZONE['y1'] for b in lower), f'the lower bar has room: {lower}')

    def test_stills_of_a_caption_need_no_geometry_being_over_no_cuts_picture(self):
        # the cutter measures a caption's own box as stills drawn alone (graphics.Renderer.opaque_columns)
        cap = {**CAP, 'text': 'the ball', 'times': [0.2, 0.4], 'out': 1.0}
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = run(request(out, [cap], duration_s=2.0, canvas=(1080, 1920), stills=[0.5],
                                          spec_extra={'still_bg': 'none', 'still_format': 'png', 'safe_zone': ZONE, 'geometry': None}))
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            cols = np.where(np.asarray(Image.open(answer['result']['stills'][0]).convert('RGBA'))[..., 3].max(axis=0) > 200)[0]
        self.assertLessEqual(abs((cols.min() + cols.max() + 1) / 2 - 540), 1, 'centred on the canvas')

    def test_a_caption_without_the_cuts_geometry_stops_by_name(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, _ = self.video(out, [{**CAP, 'text': 'the ball', 'times': [0.2, 0.4], 'out': 1.0}], geometry=None)
        self.assertNotEqual(code, 0)
        self.assertIn('needs spec.geometry', answer['error'])

    def test_a_box_asked_past_the_zone_is_moved_just_inside_it(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = self.video(out, [{**CAP, 'text': 'powerful forehands.', 'times': [0.2, 0.5], 'ends': [0.5, 0.8], 'out': 1.5, 'bottom': 1400}])
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            boxes = self.boxes(answer)
        self.assertInside(boxes)
        self.assertEqual(boxes[0]['box'][3], ZONE['y1'], 'asked below the zone, it sits on the zone bottom')

    def test_a_group_too_wide_for_the_zone_becomes_two_boxes_each_inside_from_its_first_words_time(self):
        text = 'whippy looking effect everywhere'
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = self.video(out, [{**CAP, 'size': 70, 'height': 120, 'text': text, 'times': [0.2, 0.5, 0.8, 1.1], 'ends': [0.5, 0.8, 1.1, 1.4], 'out': 1.8}])
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            boxes = self.boxes(answer)
        self.assertInside(boxes)
        firsts = {b['id'].rsplit('-', 1)[0]: b['t0'] for b in reversed(boxes)}
        self.assertGreaterEqual(len(firsts), 2, f'one group of four words at size 70 is broken into boxes: {sorted(firsts)}')
        self.assertIn(firsts['cap-1'], (0.5, 0.8, 1.1), 'the second box opens at its own first word')

    def test_a_long_word_or_a_zone_narrower_than_one_word_stops_by_name(self):
        narrow = {**ZONE, 'x0': 500, 'x1': 580}
        with tempfile.TemporaryDirectory() as out:
            code, answer, _ = self.video(os.path.join(out, 'a'), [{**CAP, 'text': 'supercalifragilisticexpialidocious', 'times': [0.2], 'out': 1.0}])
            self.assertNotEqual(code, 0)
            self.assertIn('"supercalifragilisticexpialidocious"', answer['error'])
            code, answer, _ = self.video(os.path.join(out, 'b'), [{**CAP, 'text': 'the ball', 'times': [0.2, 0.4], 'out': 1.0}], zone=narrow)
            self.assertNotEqual(code, 0)
            self.assertIn('"the"', answer['error'])
            self.assertIn('[500..580]', answer['error'])

    def test_the_comma_ending_a_box_is_left_off_only_when_the_caption_asks(self):
        def width(out, text, **ask):
            words = text.split()  # breaking only after a full stop, so 'up, top' is one box with its comma inside
            code, answer, p = self.video(out, [{**CAP, 'text': text, 'times': [0.2 + 0.2 * k for k in range(len(words))], 'out': 1.5,
                                                'group': {'max_words': 4, 'break_after': '.', 'hold_s': 0.25}, **ask}])
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            box = next(b['box'] for b in self.boxes(answer) if b['id'] == 'cap-0-1')
            return box[2] - box[0]
        with tempfile.TemporaryDirectory() as out:
            ending = width(os.path.join(out, 'a'), 'up top,', drop_ending_comma=True)
            plain = width(os.path.join(out, 'b'), 'up top')
            inside = width(os.path.join(out, 'c'), 'up, top', drop_ending_comma=True)
            kept = width(os.path.join(out, 'd'), 'up top,')
        self.assertEqual(ending, plain, 'asked, the comma that ends a box is left off it')
        self.assertGreater(inside, plain, 'a comma inside a box stays')
        self.assertGreater(kept, plain, 'not asked, the words are shown as given')

    def test_a_graphic_outside_the_zone_stops_the_render_by_name(self):
        chip = {'type': 'pill', 'id': 'chip', 'text': 'made-up', 'size': 40, 'fill': '#008000', 'ink': 'white', 'height': 70, 'pad_x': 20,
                'pos': [100, 200], 'anchor': 'center', 'at': 0.3, 'out': 1.2, 'fade_s': 0.1}
        with tempfile.TemporaryDirectory() as out:
            code, _, p = self.video(out, [chip])
        self.assertNotEqual(code, 0)
        self.assertIn('leaves the safe zone [120,288,780,1130]', p.stdout)

    def test_a_vertical_overlay_with_no_zone_places_nothing_and_a_zone_outside_its_frame_is_refused(self):
        cap = {**CAP, 'text': 'the ball', 'times': [0.2, 0.4], 'out': 1.0}
        with tempfile.TemporaryDirectory() as out:
            code, _, p = self.video(os.path.join(out, 'a'), [cap], zone=None)
            self.assertNotEqual(code, 0)
            self.assertIn('names no safe_zone', p.stdout)
            code, _, p = self.video(os.path.join(out, 'b'), [cap], zone={**ZONE, 'x1': 2000})
            self.assertNotEqual(code, 0)
            self.assertIn('is not a rectangle inside its 1080x1920 frame', p.stdout)

    def test_a_zone_in_another_frame_is_scaled_to_the_canvas(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = self.video(out, [{**CAP, 'size': 28, 'height': 52, 'pad_x': 16, 'bottom': 700, 'text': 'powerful forehands.',
                                                'times': [0.2, 0.5], 'out': 1.5}], canvas=(540, 960))
            self.assertEqual(code, 0, p.stdout[-600:] + p.stderr[-600:])
            box = self.boxes(answer)[0]['box']
        self.assertLessEqual(box[3], ZONE['y1'] / 2, 'the 1080x1920 zone bottom 1130 is 565 on a 540x960 canvas')
        self.assertLessEqual(box[2], ZONE['x1'] / 2)


class Render(unittest.TestCase):
    def test_a_spec_renders_an_overlay_with_alpha_its_sound_and_timeline(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = run(request(out, [STRIP, {'type': 'exit', 'at': 1.2}]))
            self.assertEqual(code, 0, p.stderr[-800:])
            got = answer['result']
            self.assertEqual((got['id'], got['frames']), ('made-up', 48))
            probe = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt,width,height',
                                    '-of', 'json', got['overlay']], capture_output=True, text=True).stdout
            stream = json.loads(probe)['streams'][0]
            self.assertEqual((stream['codec_name'], stream['pix_fmt'], stream['width'], stream['height']), ('prores', 'yuva444p12le', 640, 360))
            timeline = json.load(open(got['timeline']))
            self.assertEqual([e['id'] for e in timeline['elements']], ['line'])
            self.assertIn('whoosh', [s['kind'] for s in timeline['sounds']])
            self.assertTrue(all(s['file'] == os.path.join(EXAMPLE, 'tick.wav') for s in timeline['sound_events']), 'sound files are read from assets')
            self.assertTrue(os.path.getsize(got['sound']) > 1000)
            # what drew each file is recorded beside it by the renderer itself: no actor declares it
            sent = json.dumps(request(out, [STRIP, {'type': 'exit', 'at': 1.2}])).encode()
            for made in (got['overlay'], got['sound']):
                record = json.load(open(made + '.made-from.json'))
                self.assertEqual((record['tool'], record['bytes']), ('tool:render-a-motion-graphics-overlay', os.path.getsize(made)))
                self.assertEqual(record['recipe'], '1f:' + subprocess.run(['b3sum', '--no-names'], input=sent, capture_output=True).stdout.decode().split()[0])

    def test_the_spec_can_choose_the_overlay_codec_and_keeps_its_alpha(self):
        qtrle = ['-c:v', 'qtrle', '-pix_fmt', 'argb']
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = run(request(out, [STRIP, {'type': 'exit', 'at': 1.2}], spec_extra={'encode': qtrle}))
            self.assertEqual(code, 0, p.stderr[-800:])
            ov = answer['result']['overlay']
            probe = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt',
                                    '-of', 'json', ov], capture_output=True, text=True).stdout
            stream = json.loads(probe)['streams'][0]
            self.assertEqual((stream['codec_name'], stream['pix_fmt']), ('qtrle', 'argb'))
            frame = subprocess.run(['ffmpeg', '-v', 'error', '-ss', '0.6', '-i', ov, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
                                   capture_output=True).stdout
            alpha = np.frombuffer(frame, dtype=np.uint8).reshape(360, 640, 4)[:, :, 3]
            self.assertTrue((alpha > 200).any() and (alpha == 0).any(), 'the strip is opaque and the rest of the frame clear')
        with tempfile.TemporaryDirectory() as out:
            code, _, p = run(request(out, [STRIP, {'type': 'exit', 'at': 1.2}], spec_extra={'encode': 'qtrle'}))
            self.assertNotEqual(code, 0)
            self.assertIn('encode must be a list of ffmpeg output words', p.stderr + p.stdout)

    def test_stills_draw_frames_over_the_spec_background(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, p = run(request(out, [STRIP, {'type': 'exit', 'at': 1.2}], stills=[0.1, 0.8], spec_extra={'still_bg': 'none'}))
            self.assertEqual(code, 0, p.stderr[-800:])
            first, second = [Image.open(s) for s in answer['result']['stills']]
            self.assertIsNone(first.getchannel('A').getbbox(), 'nothing is on the overlay before the strip lands')
            self.assertIsNotNone(second.getchannel('A').getbbox(), 'the strip is on the overlay once it has landed')

    def test_an_element_left_on_the_last_frame_stops_the_render_by_name(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, _ = run(request(out, [STRIP]))
            self.assertEqual(code, 1)
            self.assertIn('the last overlay frame still shows something', answer['error'])

    def test_an_element_outside_the_title_safe_area_stops_the_render(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, _ = run(request(out, [dict(STRIP, pos=[560, 150])]))
            self.assertEqual(code, 1)
            self.assertIn('leaves the title-safe area', answer['error'])

    def test_a_relative_spec_file_is_read_against_root(self):
        with tempfile.TemporaryDirectory() as out:
            Image.new('RGB', (640, 360), (10, 120, 200)).save(os.path.join(out, 'bg.png'))
            code, answer, p = run(request(out, [{'type': 'exit', 'at': 0.2}], stills=[0.0], root=out, spec_extra={'still_bg': 'bg.png', 'still_format': 'png'}))
            self.assertEqual(code, 0, p.stderr[-800:])
            px = Image.open(answer['result']['stills'][0]).convert('RGB').getpixel((5, 5))
            self.assertEqual(px, (10, 120, 200))


class Refusals(unittest.TestCase):
    def test_a_request_without_what_it_needs_is_refused_in_words(self):
        code, answer, _ = run({'spec': {'id': 'x', 'duration_s': 1, 'events': []}})
        self.assertEqual(code, 1)
        self.assertIn('lacks', answer['error'])

    def test_settings_without_the_look_are_refused(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, _ = run({'settings': {'frame': [640, 360]}, 'spec': {'id': 'x', 'duration_s': 1, 'events': []}, 'assets': EXAMPLE, 'out': out})
            self.assertEqual(code, 1)
            self.assertIn('recipe', answer['error'])

    def test_an_unknown_event_type_is_refused_before_drawing(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, _ = run(request(out, [{'type': 'no_such_type', 'at': 0}]))
            self.assertEqual(code, 1)
            self.assertIn("no event type ['no_such_type']", answer['error'])

    def test_a_sound_the_settings_do_not_hold_is_refused(self):
        look = json.loads(json.dumps(LOOK))
        del look['recipe']['sound']['events']['whoosh']
        with tempfile.TemporaryDirectory() as out:
            req = request(out, [STRIP, {'type': 'exit', 'at': 1.2}])
            req['settings'] = look
            code, answer, _ = run(req)
            self.assertEqual(code, 1)
            self.assertIn('`whoosh`', answer['error'])

    def test_settings_files_are_laid_under_settings(self):
        with tempfile.TemporaryDirectory() as out:
            req = request(out, [STRIP, {'type': 'exit', 'at': 1.2}])
            req.pop('settings')
            req['settings_files'] = [os.path.join(EXAMPLE, 'look.json')]
            req['settings'] = {'look3': {'safe_margin_px': 400}}
            code, answer, _ = run(req)
            self.assertEqual(code, 1)
            self.assertIn('400px margin', answer['error'], 'the request\'s own settings win over the file')


class Units(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from overlay import look
        look.install([LOOK], EXAMPLE, EXAMPLE, tempfile.mkdtemp())

    def test_every_event_module_binds_and_no_type_is_defined_twice(self):
        from overlay import events
        types = events.types()
        self.assertGreater(len(types), 110)
        for t in ('strip', 'exit', 'narrator_label', 'narrator_footnote', 'narrator_endcard', 'stapled_note', 'note', 'power_cut', 'causes'):
            self.assertIn(t, types)

    def test_spec_file_names_are_read_against_root_and_absolute_ones_kept(self):
        import render_a_motion_graphics_overlay as entry
        got = entry.resolve_files({'voice': {'wav': 'v.wav', 'words': 'w.json'}, 'events': [{'image': '/abs/p.png', 'words': 'said words', 'src': 'c.mp4'}],
                                   'still_bg': 'none'}, '/root')
        self.assertEqual(got['voice'], {'wav': '/root/v.wav', 'words': '/root/w.json'})
        self.assertEqual(got['events'][0], {'image': '/abs/p.png', 'words': 'said words', 'src': '/root/c.mp4'})
        self.assertEqual(got['still_bg'], 'none')

    def test_a_copy_of_a_recording_too_close_to_another_is_moved_later_and_trims_apply(self):
        from overlay import look
        from overlay.render import sound_events
        lib = {'pop': [{'file': 'a.wav', 'gain_db': -10}], 'roll-1': [{'file': 'b.wav', 'gain_db': -6}]}
        got = sound_events([('pop', 1.0), ('pop', 1.0), ('roll-1', 2.0)], lib, {'pop': 2, 'roll': -3})
        gap = look.LOOK3['sound_overlap']
        self.assertEqual(got[1]['t'], round(1.0 + gap['stagger_s'] * -(-gap['within_s'] // gap['stagger_s']), 3))
        self.assertEqual([g['gain_db'] for g in got], [-8, -8, -9])
        self.assertEqual(got[0]['file'], os.path.join(EXAMPLE, 'a.wav'))


class Lock(unittest.TestCase):
    """The render lock (ported from the old test_rounds.py render_lock checks)."""

    def test_reentrant_for_children_and_nested_calls_excludes_a_stranger_and_lowers_priority(self):
        from overlay.lock import render_lock
        child = ('import sys; sys.path.insert(0, {d!r}); from overlay.lock import render_lock\n'
                 'with render_lock({{"file": {f!r}}}):\n    print("rendered")')
        stranger = ('import fcntl\nf = open({f!r}, "a")\ntry:\n    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB); print("got it")\n'
                    'except BlockingIOError:\n    print("excluded")')
        with tempfile.TemporaryDirectory() as d:
            lock = os.path.join(d, '.render.lock')
            with render_lock({'file': lock}):
                held = os.environ.get('OVERLAY_RENDER_LOCK_HELD')
                self.assertEqual(held, os.path.realpath(lock))
                self.assertGreaterEqual(os.getpriority(os.PRIO_PROCESS, 0), 19, 'the lowest priority (20 on macOS, 19 on Linux)')
                with render_lock({'file': lock}):
                    pass
                self.assertEqual(os.environ.get('OVERLAY_RENDER_LOCK_HELD'), held, 'the inner exit keeps the outer hold')
                out = subprocess.run([sys.executable, '-c', child.format(d=DO_WORK, f=lock)], capture_output=True, text=True, timeout=20).stdout.strip()
                self.assertEqual(out, 'rendered', 'a child of the holder runs')
                env = {k: v for k, v in os.environ.items() if k != 'OVERLAY_RENDER_LOCK_HELD'}
                out = subprocess.run([sys.executable, '-c', stranger.format(f=lock)], capture_output=True, text=True, env=env, timeout=20).stdout.strip()
                self.assertEqual(out, 'excluded', 'a process outside the holder waits')
            self.assertNotIn('OVERLAY_RENDER_LOCK_HELD', os.environ)
            with open(lock, 'a') as f:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)  # released on exit

    def test_waits_while_the_flag_says_so_and_gives_up_after_max_s(self):
        from overlay.lock import wait_while
        with tempfile.TemporaryDirectory() as d:
            flag = os.path.join(d, 'class')
            t = time.monotonic(); wait_while(flag, 'urgent', poll_s=0.05, max_s=0.3)
            self.assertLess(time.monotonic() - t, 0.1, 'no flag file: no wait')
            open(flag, 'w').write('normal\n')
            t = time.monotonic(); wait_while(flag, 'urgent', poll_s=0.05, max_s=0.3)
            self.assertLess(time.monotonic() - t, 0.1, 'another word: no wait')
            open(flag, 'w').write('urgent\n')
            t = time.monotonic(); wait_while(flag, 'urgent', poll_s=0.05, max_s=0.3)
            self.assertGreaterEqual(time.monotonic() - t, 0.3, 'the word: waits until max_s')


class SlideCard(unittest.TestCase):
    """A still slide (ported from the old test_slide_card.py)."""

    def render(self, out, text, cover=False, sizes=None, fit_with=None):
        event = {'type': 'slide_card', 'id': 'slide', 'text': text, 'label': 'A. Fixture', 'cover': cover, 'backdrop': 'kraft', 'rot': -1.0}
        if sizes:
            event['sizes'] = sizes
        if fit_with:
            event['fit_with'] = fit_with
        return run(request(out, [event], duration_s=0.05, canvas=(1080, 1350), stills=[0], spec_extra={'still_format': 'png', 'subtitles': False}))

    def test_a_canvas_spec_renders_one_png_of_that_size(self):
        for cover in (False, True):
            with tempfile.TemporaryDirectory() as out:
                code, answer, p = self.render(out, 'A fixture line of words that wraps onto a few lines of the card.', cover)
                self.assertEqual(code, 0, p.stderr[-800:])
                im = Image.open(answer['result']['stills'][0])
                self.assertEqual((im.format, im.size), ('PNG', (1080, 1350)))
                a = np.asarray(im.convert('RGB'), dtype=np.float32)
                corner, middle = np.median(a[:40, :40], axis=(0, 1)), np.median(a[600:750, 400:680], axis=(0, 1))
                self.assertGreater(corner[0] - corner[2], 40, 'the page edge is kraft (warm), not the grey still base')
                self.assertGreater(middle.min(), 200, 'the card in the middle is white paper')

    def test_fit_with_sets_the_carousels_one_size(self):
        def ink_height(fit_with):
            with tempfile.TemporaryDirectory() as out:
                code, answer, p = self.render(out, 'A short fixture line.', fit_with=fit_with)
                self.assertEqual(code, 0, p.stderr[-800:])
                a = np.asarray(Image.open(answer['result']['stills'][0]).convert('L'), dtype=np.float32)
            dark = np.nonzero((a < 70).sum(axis=1) > 3)[0]
            return dark.max() - dark.min()
        self.assertLess(ink_height([' '.join(['fixture words'] * 22)]), ink_height(None) * 0.9)

    def test_words_that_do_not_fit_stop_the_render(self):
        with tempfile.TemporaryDirectory() as out:
            code, answer, _ = self.render(out, ' '.join(['fixture'] * 400), sizes=[46])
            self.assertEqual(code, 1)
            self.assertIn('slide_card: "fixture fixture', answer['error'])


if __name__ == '__main__':
    unittest.main()
