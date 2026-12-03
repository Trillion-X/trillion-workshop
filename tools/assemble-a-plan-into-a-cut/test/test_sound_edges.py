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


def write(path):
    rng = random.Random(5)
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        frames = bytearray()
        for i in range(int(3.6 * RATE)):
            t = i / RATE
            loud = any(a <= t < b for a, b in SOUND)
            x = 0.2 * math.sin(2 * math.pi * 220 * t) if loud else 10 ** (-62 / 20) * rng.gauss(0, 1)
            frames += int(max(-1, min(1, x)) * 32767).to_bytes(2, 'little', signed=True)
        w.writeframes(bytes(frames))


class Plan(cut.Plan):
    def __init__(self):  # noqa: D107 (a plan over one made-up recording, no plan file)
        self.req, self.slug = {}, 'edges'
        self._words, self._heard, self._grades = {'rec': [dict(w) for w in HEARD]}, {}, None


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
    m._words = placed
    value, detail = measure_a_cut.measure({'measure': 'breath_s'}, m, {'timeline': [{'seg': 0, 'start': 0.0}, {'seg': 1, 'start': round(joint, 3)}]})
    return value, detail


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

    def test_a_join_the_cutter_holds_for_breath_measures_the_breath_by_the_measures_code(self):
        rules = self.rules(sound_floor_db=-50)
        d = self.folder / 'sound'
        d.mkdir()
        value, detail = joined_breath(self.src, rules, {'rec': str(self.src)}, d)
        self.assertGreaterEqual(value, 0.3, detail)

    def test_with_the_word_timers_own_edges_the_same_join_measures_short(self):
        d = self.folder / 'whisper'
        d.mkdir()
        value, _ = joined_breath(self.src, self.rules(), {'rec': str(self.src)}, d)
        self.assertLess(value, 0.3, 'the word timer ended "two." 0.22 s before its sound: the cutter thought the join had room')

    def test_a_captions_words_start_within_a_frame_of_their_sound(self):
        rules = self.rules(sound_floor_db=-50)
        words = cut.edged_words(Plan(), SPANS[1], rules, {'rec': str(self.src)}, 'captions')
        three = next(w for w in words if w['text'] == 'Three')
        self.assertLessEqual(abs(three['start'] - 2.20), cut.media.frame_s(rules), three)
        self.assertEqual(three['start_heard'], 2.45, 'the word timer\'s own time is kept beside it')


if __name__ == '__main__':
    unittest.main()
