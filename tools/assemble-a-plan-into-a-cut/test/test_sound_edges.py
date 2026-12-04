"""The cutter's word edges come from the sound, by the functions the measure step uses: a join the cutter holds for breath measures
at least the breath by the measure's own code, and a caption's first word starts within a frame of its sound.
Run: python3 -m unittest test_sound_edges"""
import json
import math
import random
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))
sys.path.insert(0, str(HERE.parent / 'read-data'))
sys.path.insert(0, str(HERE.parents[1] / 'check-a-rendered-video' / 'do-work'))
import cut  # noqa: E402
import measure_a_cut  # noqa: E402

RATE = 48000
# where each word really sounds; the word timer's times below are off the way whisper's are (ends early, a start late)
SOUND = [(0.50, 1.00), (1.00, 1.62), (2.20, 2.60), (2.60, 3.00)]
HEARD = [{'text': 'one', 'start': 0.5, 'end': 1.0}, {'text': 'two.', 'start': 1.0, 'end': 1.40},
         {'text': 'Three', 'start': 2.45, 'end': 2.6}, {'text': 'four.', 'start': 2.6, 'end': 3.0}]
SPANS = [{'clip': 'rec', 'from': 0.5, 'to': 1.40}, {'clip': 'rec', 'from': 2.45, 'to': 3.0}]


def write(path, room_db=-62):
    rng = random.Random(5)
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        frames = bytearray()
        for i in range(int(3.6 * RATE)):
            t = i / RATE
            loud = any(a <= t < b for a, b in SOUND)
            x = 0.2 * math.sin(2 * math.pi * 220 * t) if loud else 10 ** (room_db / 20) * rng.gauss(0, 1)
            frames += int(max(-1, min(1, x)) * 32767).to_bytes(2, 'little', signed=True)
        w.writeframes(bytes(frames))


class Plan(cut.Plan):
    def __init__(self):  # noqa: D107 (a plan over one made-up recording, no plan file)
        self.req, self.slug = {}, 'edges'
        self._words, self._heard, self._grades, self._sound = {'rec': [dict(w) for w in HEARD]}, {}, None, {}


def joined_breath(src, rules, srcs, folder):
    """the breath the measure step reads at the join of the two spans, as the cutter lays them out (edges, then its pause)"""
    p, e, fr = Plan(), rules['edges'], cut.media.frame_s(rules)
    tail, head = cut.free_room(p, SPANS[0], rules, srcs)[1], cut.free_room(p, SPANS[1], rules, srcs)[0]
    edge = {0: (0, tail, 0, tail), 1: (head, 0, head, 0)}
    pause = cut.breath_pauses(p, SPANS, ['clip', 'clip'], edge, rules, srcs).get(1, 0) * fr
    a = folder / 'a.wav'
    b = folder / 'b.wav'
    gap = folder / 'gap.wav'
    out = folder / 'joined.wav'
    lead = 0.45  # the cut opens on the room before the first span, so the measure has room to read
    subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', str(SPANS[0]['from'] - lead), '-t', str(SPANS[0]['to'] + tail - SPANS[0]['from'] + lead),
                    '-i', str(src), '-c:a', 'pcm_s16le', str(a)], check=True)
    subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-ss', str(SPANS[1]['from'] - head), '-t', str(SPANS[1]['to'] - SPANS[1]['from'] + head),
                    '-i', str(src), '-c:a', 'pcm_s16le', str(b)], check=True)
    parts = [str(a)]
    if pause:
        subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', f'anullsrc=r={RATE}:cl=mono', '-t', str(pause),
                        '-c:a', 'pcm_s16le', str(gap)], check=True)
        parts.append(str(gap))
    parts.append(str(b))
    subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', *sum((['-i', x] for x in parts), []), '-filter_complex',
                    f'concat=n={len(parts)}:v=0:a=1', str(out)], check=True)
    joint = SPANS[0]['to'] + tail - SPANS[0]['from'] + lead + pause
    m = measure_a_cut.Cut({'cut': str(out)}, folder)
    # the words as the joined sound holds them (each span's own sound, moved to the join's seconds): the measure reads the room
    # from the levels outside them, as it does from its word timer on a real cut
    placed = []
    for (lo, hi), shift in (((SPANS[0]['from'] - lead, SPANS[0]['to'] + tail), lead - SPANS[0]['from']),
                            ((SPANS[1]['from'] - head, SPANS[1]['to']), joint - (SPANS[1]['from'] - head))):
        placed += [{'text': 'w', 'start': round(max(a0, lo) + shift, 3), 'end': round(min(b0, hi) + shift, 3)}
                   for a0, b0 in SOUND if b0 > lo and a0 < hi]
    value, detail = measure_a_cut.measure({'measure': 'breath_s'}, m,
                                          {'timeline': [{'seg': 0, 'start': 0.0}, {'seg': 1, 'start': round(joint, 3)}],
                                           'cut_words': placed})
    detail['cutter_read'] = cut.join_breath(p, SPANS, ['clip', 'clip'], edge, rules, srcs, 1, pause) if rules['edges'].get('sound_floor_db') is not None else None
    return value, detail


# a line's last word whose last sound is a quiet hiss ("hips": the voiced "hip" then its "s"), which the word timer leaves out:
# it ended the word where the voice ended, and a cut at its end clipped the "s" (C2979 at 107-109 s, Dec 2 2026: the cut was heard
# as "hip." while the source window is heard as "hips")
HIP, HISS = (0.40, 0.80), (0.80, 1.02)  # an "s" longer than the edge handle (0.15 s)
HIPS_HEARD = [{'text': 'my', 'start': 0.15, 'end': 0.38}, {'text': 'hips.', 'start': 0.40, 'end': 0.80}]


def write_hips(path):
    rng = random.Random(7)
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        frames = bytearray()
        for i in range(int(1.6 * RATE)):
            t = i / RATE
            if 0.15 <= t < HIP[1]:
                x = 0.2 * math.sin(2 * math.pi * 180 * t)
            elif HISS[0] <= t < HISS[1]:
                x = 10 ** (-32 / 20) * rng.gauss(0, 1)  # the "s": noise, far under the voice, well over the room
            else:
                x = 10 ** (-62 / 20) * rng.gauss(0, 1)
            frames += int(max(-1, min(1, x)) * 32767).to_bytes(2, 'little', signed=True)
        w.writeframes(bytes(frames))


class Hips(cut.Plan):
    def __init__(self):  # noqa: D107
        self.req, self.slug = {}, 'hips'
        self._words, self._heard, self._grades, self._sound = {'rec': [dict(w) for w in HIPS_HEARD]}, {}, None, {}


class SoundEdges(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        cls.src = cls.folder / 'rec.wav'
        write(cls.src)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def rules(self, **edges):
        return cut.rules_of({'rules': {'edges': {'breath_s': 0.3, **edges}}}, (640, 360))

    def word_timer_edges(self):
        """the road a cut was laid out by before the word timer's floor became the default (Dec 3 2026): no sound floor, the timer's edges"""
        rules = self.rules()
        rules['edges']['sound_floor_db'] = None
        return rules

    def test_a_join_the_cutter_holds_for_breath_measures_the_breath_by_the_measures_code(self):
        rules = self.rules(sound_floor_db=-50)
        d = self.folder / 'sound'
        d.mkdir()
        value, detail = joined_breath(self.src, rules, {'rec': str(self.src)}, d)
        self.assertGreaterEqual(value, 0.3, detail)
        self.assertAlmostEqual(detail['cutter_read'], value, delta=0.035, msg='the cutter reads the join as the measure does')

    def test_on_a_noisy_take_the_cutter_reads_the_join_as_the_measure_does(self):
        # a take whose room sits near -47 dBFS (about 30 dB under its words): over a fixed -50 dB floor the room is all sound, so
        # only the room tone line says where the quiet is (Dec 2 2026: joins the cutter counted at 0.3 s measured 0.15-0.26 s)
        noisy = self.folder / 'noisy.wav'
        write(noisy, room_db=-47)
        d = self.folder / 'noisy'
        d.mkdir()
        value, detail = joined_breath(noisy, self.rules(sound_floor_db=-50), {'rec': str(noisy)}, d)
        self.assertGreaterEqual(value, 0.3, detail)
        self.assertAlmostEqual(detail['cutter_read'], value, delta=0.035, msg=f'the cutter read the join as {detail["cutter_read"]}, the measure {value}')

    def test_a_join_is_judged_against_the_whole_cuts_room_line_not_its_own_two_spans(self):
        # Dec 3 2026, a rotation cut: the join's two spans had a room that read quieter than the cut's own room tone, so the cutter
        # saw quiet where the measure (one room tone over the whole cut) saw none and the join measured 0
        noisy = self.folder / 'noisy3.wav'
        write(noisy, room_db=-47)
        p = Plan()
        p._words['rec2'] = [dict(w) for w in HEARD]
        rules = self.rules(sound_floor_db=-50)
        srcs = {'rec': str(self.src), 'rec2': str(noisy)}
        quiet_only = cut.cut_room_line(p, [SPANS[0]], ['clip'], rules, srcs)
        whole = [SPANS[0], {**SPANS[0], 'clip': 'rec2'}, {**SPANS[1], 'clip': 'rec2'}]
        line = cut.cut_room_line(p, whole, ['clip'] * 3, rules, srcs)
        self.assertGreater(line, quiet_only + 3, 'the cut\'s room line follows every span the cut plays')
        edge = {0: (0, 0.1, 0, 0.1), 1: (0.1, 0, 0.1, 0), 2: (0.1, 0, 0.1, 0)}
        again = cut.join_breath(p, whole, ['clip'] * 3, edge, rules, srcs, 1, 0.0)
        self.assertEqual(p.__dict__['_cut_room_lines'][tuple((s['clip'], s['from'], s['to']) for s in whole)], line, 'read once, kept')
        self.assertGreaterEqual(again, 0.0)

    def test_a_word_the_span_plays_most_of_is_the_spans_word_and_one_it_plays_a_sliver_of_is_not(self):
        # Dec 3 2026: the plan's from was 0.04 s into "and" (4.58 to 4.80): the cut played 0.18 s of it and its word list left it out
        word = {'text': 'and', 'start': 4.58, 'end': 4.80}
        self.assertTrue(cut.plays_word(word, {'from': 4.62, 'to': 7.9}), 'most of the word is played')
        self.assertFalse(cut.plays_word(word, {'from': 4.72, 'to': 7.9}), 'a sliver of the word is not a word the cut says')
        self.assertTrue(cut.plays_word(word, {'from': 3.0, 'to': 4.70}), 'the front half played at the span\'s end counts')
        self.assertFalse(cut.plays_word(word, {'from': 3.0, 'to': 4.62}), 'a sliver at the span\'s end does not')
        self.assertTrue(cut.plays_word({**word, 'start_heard': 4.55, 'end_heard': 4.80}, {'from': 4.55, 'to': 5.0}), 'a word wholly inside is played')
        self.assertFalse(cut.plays_word(word, {'from': 5.0, 'to': 6.0}), 'a word outside is not')

    def test_with_the_word_timers_own_edges_the_same_join_measures_short(self):
        d = self.folder / 'whisper'
        d.mkdir()
        value, _ = joined_breath(self.src, self.word_timer_edges(), {'rec': str(self.src)}, d)
        self.assertLess(value, 0.3, 'the word timer ended "two." 0.22 s before its sound: the cutter thought the join had room')

    def test_a_line_ending_on_a_quiet_s_is_cut_after_the_s(self):
        src = self.folder / 'hips.wav'
        write_hips(src)
        span = {'clip': 'rec', 'from': 0.15, 'to': 0.80}  # the plan's to: the word timer's end of "hips."
        rules = self.rules(sound_floor_db=-50)
        tail = cut.free_room(Hips(), span, rules, {'rec': str(src)})[1]
        self.assertGreaterEqual(span['to'] + tail, HISS[1] - cut.media.frame_s(rules), f'the cut ends at {span["to"] + tail}, before the "s" ends')
        whisper = cut.free_room(Hips(), span, self.word_timer_edges(), {'rec': str(src)})[1]
        self.assertLess(span['to'] + whisper, HISS[1], 'with the word timer\'s edges alone the "s" is cut off (the case this guards)')

    def test_word_edges_read_the_recorded_sound_window_once(self):
        rules = self.rules(sound_floor_db=-50)
        span = SPANS[1]
        source = 'http://127.0.0.1:1/recording'
        plan = Plan()
        with mock.patch.object(cut.streams, 'exact_sound', return_value=str(self.src)) as exact_sound:
            captions = plan.heard_words(span, rules, source, 'captions')
            self.assertEqual(plan.heard_words(span, rules, source, 'breath'), captions)
            exact_sound.assert_called_once_with(source, span['from'] - rules['edges']['handle_s'] - 0.5,
                                               span['to'] + rules['edges']['handle_s'] + 0.5)
        self.assertEqual(captions, Plan().heard_words(span, rules, str(self.src), 'captions'))

    def test_word_edges_keep_a_repaired_take_on_its_own_source_clock(self):
        rules = self.rules(sound_floor_db=-50)
        plan = Plan()
        first = 2.0
        with mock.patch.object(plan, 'span_audio', return_value=(self.src, first)), \
                mock.patch.object(cut.streams, 'exact_sound') as exact_sound:
            sound = plan.span_sound(SPANS[1], rules, 'http://127.0.0.1:1/recording')
        exact_sound.assert_not_called()
        self.assertEqual(sound['a'], first)
        self.assertGreater(len(sound['l5']), 0)

    def test_a_captions_words_start_within_a_frame_of_their_sound(self):
        rules = self.rules(sound_floor_db=-50)
        words = cut.edged_words(Plan(), SPANS[1], rules, {'rec': str(self.src)}, 'captions')
        three = next(w for w in words if w['text'] == 'Three')
        self.assertLessEqual(abs(three['start'] - 2.20), cut.media.frame_s(rules), three)
        self.assertEqual(three['start_heard'], 2.45, 'the word timer\'s own time is kept beside it')


class EveryTakeKind(unittest.TestCase):
    """one sound-edge rule for every take kind: a recorded span's words (above), a voiced take's words, and a voiced line said over
    a moving clip whose own sound plays (its join has no quiet room of its own)"""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_a_voiced_takes_words_are_edged_by_its_own_sound(self):
        take = self.folder / 'take.wav'
        rng = random.Random(3)
        with wave.open(str(take), 'wb') as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            frames = bytearray()
            for i in range(int(1.2 * RATE)):
                t = i / RATE
                x = 0.2 * math.sin(2 * math.pi * 200 * t) if 0.30 <= t < 0.80 else 10 ** (-65 / 20) * rng.gauss(0, 1)
                frames += int(max(-1, min(1, x)) * 32767).to_bytes(2, 'little', signed=True)
            w.writeframes(bytes(frames))
        words = [{'text': 'One.', 'start': 0.45, 'end': 0.70}]  # the timer's: late start, early end
        rules = cut.rules_of({'rules': {'edges': {'sound_floor_db': -50}}}, (640, 360))
        (one,) = cut.take_by_sound(take, words, rules)
        self.assertAlmostEqual(one['start'], 0.30, delta=0.011)
        self.assertAlmostEqual(one['end'], 0.80, delta=0.011)
        self.assertEqual(one['start_heard'], 0.45)
        timer_only = cut.rules_of({}, (640, 360))
        timer_only['edges']['sound_floor_db'] = None
        self.assertEqual(cut.take_by_sound(take, words, timer_only), words, 'no sound floor, the timer\'s own times')
        self.assertEqual(cut.rules_of({}, (640, 360))['edges']['sound_floor_db'], cut.wordtime.SOUND_FLOOR_DB, 'a request that names none gets the timer\'s floor')

    def test_a_line_said_over_a_clip_whose_sound_plays_has_no_quiet_room_at_its_join(self):
        src = self.folder / 'rec.wav'
        write(src)
        rules = cut.rules_of({'rules': {'edges': {'breath_s': 0.3, 'sound_floor_db': -50}}}, (640, 360))
        p = Plan()
        segs = [{'kind': 'ask', 'text': 'a made-up line'}, SPANS[1]]
        edge = {1: (0.15, 0, 0.15, 0)}
        p.over_sound = {}
        quiet_room = cut.join_breath(p, segs, ['voiced_line', 'clip'], edge, rules, {'rec': str(src)}, 1, 0.0)
        p.over_sound = {0: True}
        clip_sound = cut.join_breath(p, segs, ['voiced_line', 'clip'], edge, rules, {'rec': str(src)}, 1, 0.0)
        self.assertGreater(quiet_room, clip_sound + 0.1, (quiet_room, clip_sound))
        self.assertLess(clip_sound, 0.3, 'the cutter holds a pause here: the clip\'s own sound fills the line\'s room')

if __name__ == '__main__':
    unittest.main()
