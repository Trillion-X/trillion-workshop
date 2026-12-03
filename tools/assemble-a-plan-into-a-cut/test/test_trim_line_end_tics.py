"""Tests for do-work/trim_line_end_tics.py on a made-up recording whose sound is known to the frame: tones for words over a quiet room,
word times off the way a word timer's are. Run: python3 -m unittest test_trim_line_end_tics"""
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
import trim_line_end_tics as tics  # noqa: E402

RATE = 48000
# (start, end, level dB) of each stretch of sound; the room is at -65 dB
SOUND = [(0.20, 0.80, -20), (0.80, 1.40, -18),            # "golf" "swing,"
         (1.55, 1.63, -48),                                # a breath in the pause: no word
         (1.85, 2.10, -16),                                # "right?" (heard by the timer 0.25 s early)
         (2.60, 3.00, -20),                                # "You're", the next line
         (3.50, 3.80, -18), (3.80, 3.83, -36), (3.83, 4.10, -16),   # "here," running into "right?" with a dip at 3.80
         (4.40, 4.80, -20),                                # "So"
         (5.20, 5.80, -20)]                                # "plain" (a span with no tic)


def level_at(t):
    for a, b, db in SOUND:
        if a <= t < b:
            return db
    return -65


def write(path):
    rng = random.Random(7)
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        frames = bytearray()
        for i in range(int(6.2 * RATE)):
            t = i / RATE
            amp = 10 ** (level_at(t) / 20) * math.sqrt(2)
            x = amp * math.sin(2 * math.pi * 220 * t) if level_at(t) > -60 else 10 ** (-65 / 20) * rng.gauss(0, 1)
            frames += int(max(-1, min(1, x)) * 32767).to_bytes(2, 'little', signed=True)
        w.writeframes(bytes(frames))


def words(*items):
    return [{'text': t, 'start': a, 'end': b} for t, a, b in items]


SPANS = {'spans': [
    {'beat': 'b1', 'clip': 'rec', 'from': 0.2, 'to': 1.9, 'text': 'Golf swing, right?',
     'words': words(('Golf', 0.2, 0.8), ('swing,', 0.8, 1.6), ('right?', 1.6, 1.9))},
    {'beat': 'b2', 'clip': 'rec', 'from': 3.5, 'to': 4.8, 'text': 'Up here, right? So',
     'words': words(('here,', 3.45, 3.95), ('right?', 3.95, 4.3), ('So', 4.35, 4.8))},
    {'beat': 'b3', 'clip': 'rec', 'from': 5.2, 'to': 5.8, 'text': 'Plain.', 'words': words(('Plain.', 5.2, 5.8))},
]}
TICS = ['okay?', 'okay', 'right?', 'you know']


class TrimLineEndTics(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        cls.wav = cls.folder / 'rec.wav'
        write(cls.wav)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def run_on(self, name, spans, **extra):
        d = self.folder / name
        (d / 'graded' / 'audio').mkdir(parents=True)
        (d / 'spans.json').write_text(json.dumps(spans))
        grades = {'handle_seconds': 0.15, 'spans': {}}
        for s in spans['spans']:
            key = tics.span_key(s)
            a, b = round(s['from'] - 0.15, 3), round(s['to'] + 0.15, 3)
            subprocess.run(['ffmpeg', '-nostdin', '-y', '-loglevel', 'error', '-ss', str(a), '-t', str(b - a), '-i', str(self.wav),
                            '-c:a', 'pcm_s24le', str(d / 'graded' / 'audio' / f'{key}.wav')], check=True)
            grades['spans'][key] = {'grade': 'good', 'audio': f'audio/{key}.wav', 'audio_from': a, 'audio_to': b}
        (d / 'graded' / 'grades.json').write_text(json.dumps(grades))
        (d / 'rec.words.json').write_text(json.dumps({'words': [w for s in spans['spans'] for w in s['words']]}))
        req = {'spans': str(d / 'spans.json'), 'grades': str(d / 'graded' / 'grades.json'), 'words': {'rec': str(d / 'rec.words.json')},
               'tics': {'row': 'checks.no-verbal-tics-kept.bar.tics'}, 'floor_db': {'row': 'loudness.silence_below_db'},
               'rows': {'checks': {'no-verbal-tics-kept': {'bar': {'tics': TICS}}}, 'loudness': {'silence_below_db': '-50'}},
               'sound': {'rec': {'path': str(self.wav), 'starts_at': 0.0}}, **extra}
        return d, tics.run(req)

    def test_a_line_end_tic_after_a_pause_is_cut_where_the_sound_falls_quiet(self):
        d, r = self.run_on('pause', {'spans': SPANS['spans'][:1]})
        t = r['tics'][0]
        self.assertEqual((t['tic'], t['by']), ('right?', 'quiet run'))
        self.assertAlmostEqual(t['kept_end'], 1.40, delta=0.01, msg='the kept part ends where "swing," falls under the floor')
        self.assertAlmostEqual(t['tic_start'], 1.85, delta=0.01, msg='the breath in the pause is no word')
        self.assertAlmostEqual(t['tic_end'], 2.10, delta=0.01)
        span = json.loads((d / 'spans.json').read_text())['spans'][0]
        self.assertEqual((span['to'], span['text'], [w['text'] for w in span['words']]), (t['kept_end'], 'Golf swing.', ['Golf', 'swing,']))
        heard = json.loads((d / 'rec.words.json').read_text())['words'][-1]
        self.assertEqual((heard['start'], heard['end'], heard['start_heard']), (t['tic_start'], t['tic_end'], 1.6))
        grades = json.loads((d / 'graded' / 'grades.json').read_text())['spans']
        row = grades[tics.span_key(span)]
        self.assertEqual(row['derived_from']['row'], 'rec_0.20_1.90')
        self.assertEqual((row['audio_from'], row['audio_to']), (0.05, round(span['to'] + 0.15, 3)))
        self.assertTrue((d / 'spans.before-tics.json').is_file() and (d / 'graded' / 'grades.before-tics.json').is_file())

    def test_a_tic_run_into_the_word_before_is_cut_at_their_dip_and_the_span_split(self):
        d, r = self.run_on('dip', {'spans': SPANS['spans'][1:2]})
        t = r['tics'][0]
        self.assertEqual(t['by'], 'level minimum')
        self.assertTrue(3.80 <= t['kept_end'] <= 3.83, f"the cut {t['kept_end']} is in the dip between \"here,\" and \"right?\" (3.80-3.83)")
        self.assertAlmostEqual(t['tic_end'], 4.10, delta=0.01)
        parts = json.loads((d / 'spans.json').read_text())['spans']
        self.assertEqual([p['beat'] for p in parts], ['b2a', 'b2b'])
        self.assertEqual((parts[0]['text'], parts[1]['text']), ('Up here.', 'So'))
        self.assertAlmostEqual(parts[1]['from'], 4.40, delta=0.01, msg='the second part starts where the next word\'s sound starts')
        grades = json.loads((d / 'graded' / 'grades.json').read_text())['spans']
        self.assertEqual(sorted(k for k, v in grades.items() if 'derived_from' in v), sorted(tics.span_key(p) for p in parts))

    def test_a_span_with_no_tic_comes_back_unchanged_and_nothing_is_written(self):
        d, r = self.run_on('plain', {'spans': SPANS['spans'][2:]})
        self.assertEqual((r['tics'], r['changed']), ([], []))
        self.assertEqual(json.loads((d / 'spans.json').read_text()), {'spans': SPANS['spans'][2:]})
        self.assertFalse((d / 'spans.before-tics.json').exists())

    def test_a_tic_is_found_whatever_its_case_punctuation_or_spelling(self):
        def said(*texts):
            return [{'text': t, 'start': k * 0.3, 'end': k * 0.3 + 0.25} for k, t in enumerate(texts)]
        row = ['okay?', 'right?', 'you know']
        self.assertEqual(tics.find_tics(said('the', 'pole,', 'ok?'), row), [(2, 2)], 'the row says "okay?", the transcript "ok?"')
        self.assertEqual(tics.find_tics(said('the', 'pole,', 'OK.', 'Then'), row), [(2, 2)])
        self.assertEqual(tics.find_tics(said('the', 'pole,', 'Okay'), row), [(2, 2)])
        self.assertEqual(tics.find_tics(said('the', 'pole,', "y'know."), row), [(2, 2)], 'one word that is two tokens')
        self.assertEqual(tics.find_tics(said('the', 'pole,', 'you', 'know.'), row), [(2, 3)])
        self.assertEqual(tics.find_tics(said('the', 'pole,', 'ok?'), row, {}), [], 'a request\'s own spellings replace the defaults')
        self.assertEqual(tics.find_tics(said('So', 'the', 'pole.'), row), [], '"so" is not a tic and never on the list')

    def test_the_tic_words_are_read_from_the_row_never_a_list_in_code(self):
        with self.assertRaises(tics.Refused) as no_row:
            self.run_on('norow', {'spans': SPANS['spans'][:1]}, rows={'loudness': {'silence_below_db': -50}})
        self.assertIn('checks.no-verbal-tics-kept.bar.tics', str(no_row.exception))
        _, r = self.run_on('other', {'spans': SPANS['spans'][:1]}, tics=['you know'])
        self.assertEqual(r['tics'], [], 'a phrase the row does not name is kept')

    def test_a_plan_in_a_loud_room_trims_a_tag_closed_by_its_own_comma(self):
        # a room at -44 dB: under the row's -50 floor every pause would be sound; the floor rises to the room plus its margin
        loud = self.folder / 'loud.wav'
        rng = random.Random(3)
        with wave.open(str(loud), 'wb') as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            frames = bytearray()
            for i in range(int(3.5 * RATE)):
                t = i / RATE
                db = next((d for a, b, d in [(0.2, 0.9, -18), (1.3, 1.55, -16), (2.0, 2.8, -20)] if a <= t < b), None)
                x = 10 ** (db / 20) * math.sqrt(2) * math.sin(2 * math.pi * 220 * t) if db else 10 ** (-44 / 20) * rng.gauss(0, 1)
                frames += int(max(-1, min(1, x)) * 32767).to_bytes(2, 'little', signed=True)
            w.writeframes(bytes(frames))
        d = self.folder / 'plan'
        d.mkdir()
        said = words(('to', 0.2, 0.5), ('the', 0.5, 0.6), ('pole,', 0.6, 1.1), ('okay,', 1.1, 1.5), ('because', 1.9, 2.4), ('typically', 2.4, 2.8))
        (d / 'plan.json').write_text(json.dumps({'segments': [{'kind': 'said', 'beat': 'b1', 'clip': 'loud', 'from': 0.2, 'to': 2.8,
                                                              'text': 'to the pole because typically'}]}))
        (d / 'loud.words.json').write_text(json.dumps({'words': said}))
        r = tics.run({'spans': str(d / 'plan.json'), 'words': {'loud': str(d / 'loud.words.json')}, 'tics': TICS, 'floor_db': -50,
                      'sound': {'loud': {'path': str(loud), 'starts_at': 0.0}}})
        t = r['tics'][0]
        self.assertGreater(t['floor_db'], -50, 'the floor rose to the room')
        self.assertAlmostEqual(t['kept_end'], 0.90, delta=0.02)
        self.assertAlmostEqual(t['tic_start'], 1.30, delta=0.02)
        self.assertAlmostEqual(t['tic_end'], 1.55, delta=0.02)
        parts = json.loads((d / 'plan.json').read_text())['segments']
        self.assertEqual([(p['beat'], p['text']) for p in parts], [('b1a', 'to the pole.'), ('b1b', 'because typically')])
        self.assertAlmostEqual(parts[1]['from'], 2.0, delta=0.02)
        self.assertTrue(all('words' not in p for p in parts), 'a plan segment gets no words it did not have')


if __name__ == '__main__':
    unittest.main()
