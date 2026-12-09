"""room_fill: a stretch of a cut is filled from recorded room as long as it, or from distinct stretches each played once, or left
silent; never a sample looped (Dec 9 2026: a 0.31 s room sample looped for 11.87 s under speech read as 'hh hh hh hh')."""
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))
import room_fill  # noqa: E402

PROGRAM = HERE.parent / 'do-work' / 'room_fill.py'
RULES = json.loads((HERE.parent / 'read-data' / 'cut-rules.json').read_text())


def ffmpeg(*args):
    subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', *args], check=True)


def played(rows):
    """[(from, to)] of the recording each row plays"""
    return [(r['in'], r['out']) for r in rows]


class Fill(unittest.TestCase):
    def test_one_stretch_as_long_as_the_span_is_cut_to_it_and_the_quietest_is_taken(self):
        found = [(0.0, 0.31, -60.0), (2.0, 14.0, -55.0), (20.0, 33.0, -58.0)]
        self.assertEqual(room_fill.fill(found, 11.87, 0.08), [(0.0, 20.0, 31.87, -58.0)])

    def test_short_stretches_are_chained_each_played_once_and_overlapping_by_a_join(self):
        found = [(0.0, 0.31, -60.0), (1.0, 1.45, -60.0), (3.0, 3.39, -60.0), (5.0, 7.0, -60.0), (9.0, 10.5, -60.0)]
        pieces = room_fill.fill(found, 3.0, 0.08)
        self.assertTrue(pieces)
        sources = [(a, b) for _, a, b, _ in pieces]
        self.assertEqual(len(sources), len(set(sources)), 'no stretch twice')
        for _, a, b, _ in pieces:
            self.assertTrue(any(lo <= a and b <= hi + 1e-9 for lo, hi, _ in found), 'each piece is inside one stretch')
        self.assertEqual(pieces[0][0], 0.0)
        end = max(at + b - a for at, a, b, _ in pieces)
        self.assertAlmostEqual(end, 3.0, places=3, msg='the pieces add up to the span, no more')
        for (at, a, b, _), (nxt, _, _, _) in zip(pieces, pieces[1:]):
            self.assertGreaterEqual(at + b - a - nxt, 0.08 - 1e-6, 'each join overlaps by at least join_s')
        self.assertEqual(sources[0], (5.0, 7.0), 'longest first')

    def test_room_that_cannot_cover_the_span_leaves_it_silent(self):
        self.assertEqual(room_fill.fill([(0.0, 0.31, -60.0)], 11.87, 0.08), [], "the case that was heard: one 0.31 s sample for 11.87 s")
        self.assertEqual(room_fill.fill([(0.0, 0.31, -60.0), (1.0, 1.3, -60.0)], 2.0, 0.08), [])
        self.assertEqual(room_fill.fill([], 1.0, 0.08), [])
        self.assertEqual(room_fill.fill([(0.0, 0.1, -60.0)], 0.5, 0.08), [], 'a stretch shorter than two joins is never a piece')

    def test_a_short_remainder_never_reaches_back_into_the_join_before_it(self):
        found = [(0.0, 1.0, -60.0), (2.0, 2.5, -60.0), (3.0, 3.5, -60.0)]
        pieces = room_fill.fill(found, 1.48, 0.08)
        self.assertEqual(len(pieces), 3)
        self.assertAlmostEqual(pieces[2][2] - pieces[2][1], 0.16, places=3, msg='the last piece is two joins long, not the 0.14 s left')
        for k in range(2, len(pieces)):
            self.assertGreaterEqual(pieces[k][0], pieces[k - 2][0] + pieces[k - 2][2] - pieces[k - 2][1] - 1e-6, 'no three pieces at once')
        self.assertAlmostEqual(max(at + b - a for at, a, b, _ in pieces), 1.48, places=3)


class Stretches(unittest.TestCase):
    def test_room_is_clear_of_the_words_and_never_digital_silence(self):
        levels = [-60.0] * 100 + [-20.0] * 50 + [-60.0] * 100 + [-120.0] * 100
        found = room_fill.stretches(levels, 0.01, [(1.0, 1.5)], min_s=0.25, clear_s=0.05)
        self.assertEqual([(a, b) for a, b, _ in found], [(0.0, 0.95), (1.55, 2.5)])
        self.assertTrue(all(db == -60.0 for _, _, db in found))

    def test_within_keeps_the_room_inside_a_placed_span(self):
        found = room_fill.stretches([-60.0] * 300, 0.01, [], offset=10.0, min_s=0.25, within=(10.5, 11.5))
        self.assertEqual([(a, b) for a, b, _ in found], [(10.5, 11.5)])


class Placements(unittest.TestCase):
    def test_rows_are_plain_slices_crossfaded_over_their_overlap(self):
        pieces = [(0.0, 5.0, 7.0, -60.0), (1.92, 9.0, 10.16, -54.0)]
        rows = room_fill.placements('room.wav', pieces, 16.52, 0.06, 0.04, 'room bridge at 16.520 s', target_db=-50.0,
                                    gain_db=(-12.0, 14.0), ambient=('1f:rec', 100.0))
        self.assertEqual(played(rows), [(5.0, 7.0), (9.0, 10.16)])
        self.assertEqual([r['start'] for r in rows], [16.52, 18.44])
        for r in rows:
            self.assertNotIn('aloop', r['audio_filters'])
            self.assertNotIn('atrim', r['audio_filters'])
        self.assertEqual(rows[0]['audio_filters'], 'volume=10.0dB,afade=t=in:d=0.06:curve=qsin,afade=t=out:st=1.92:d=0.08:curve=qsin')
        self.assertEqual(rows[1]['audio_filters'], 'volume=4.0dB,afade=t=in:d=0.08:curve=qsin,afade=t=out:st=1.12:d=0.04:curve=qsin')
        self.assertEqual(rows[1]['ambient_from'], {'identity': '1f:rec', 'in': 109.0, 'out': 110.16})
        self.assertEqual([r['name'] for r in rows], ['room bridge at 16.520 s, piece 1 of 2', 'room bridge at 16.520 s, piece 2 of 2'])

    def test_a_level_like_its_span_and_a_file_per_piece(self):
        rows = room_fill.placements(lambda a, b: f'served {a}-{b}', [(0.0, 1.0, 2.0, -60.0)], 3.0, 0.04, 0.06, 'room under voiced line 1',
                                    curve='tri', level={'lufs': -16, 'like': {'in': 0, 'out': 4}})
        self.assertEqual(rows, [{'artifact': 'served 1.0-2.0', 'start': 3.0, 'in': 1.0, 'out': 2.0, 'name': 'room under voiced line 1',
                                 'level': {'lufs': -16, 'like': {'in': 0, 'out': 4}},
                                 'audio_filters': 'afade=t=in:d=0.04:curve=tri,afade=t=out:st=0.94:d=0.06:curve=tri'}])


class Relay(unittest.TestCase):
    """A row an older cutter laid with ffmpeg aloop is laid again from its own file by the same rule."""

    def looped_row(self, artifact, seconds, sample=(0.895, 1.205)):
        size = round((sample[1] - sample[0]) * 48000)
        return {'artifact': artifact, 'start': 16.5183, 'in': sample[0], 'out': sample[1], 'name': 'room bridge at 18.818 s, from C2979',
                'level': {'lufs': -16, 'gain_db': [-12, 14], 'like': {'in': 0.005, 'out': 4.75}},
                'audio_filters': f'aloop=loop=-1:size={size},atrim=0:{seconds},asetpts=PTS-STARTPTS,afade=t=in:d=0.06:curve=qsin,'
                                 f'afade=t=out:st={round(seconds - 0.04, 4)}:d=0.04:curve=qsin',
                'ambient_from': {'identity': '1f:rec', 'in': 12.945, 'out': 13.255}}

    def relay(self, rows, root):
        reply = subprocess.run([sys.executable, '-I', str(PROGRAM), 'relay'], input=json.dumps({'rows': rows, 'root': root}),
                               capture_output=True, text=True)
        self.assertEqual(reply.returncode, 0, reply.stderr)
        return json.loads(reply.stdout.strip().splitlines()[-1])

    def test_a_looped_row_is_laid_again_from_room_as_long_as_its_span(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 1 s of speech-loud tone, then 4 s of steady room, then speech again: the room covers a 2.07 s span
            ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=300:duration=1:sample_rate=48000', '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=4:a=0.0005:s=7',
                   '-f', 'lavfi', '-i', 'sine=frequency=300:duration=1:sample_rate=48000',
                   '-filter_complex', '[0:a]volume=0.3[a];[2:a]volume=0.3[c];[a][1:a][c]concat=n=3:v=0:a=1', str(Path(tmp) / 'span.wav'))
            kept = {'artifact': 'span.wav', 'start': 0, 'in': 0, 'out': 6, 'name': 'recorded span'}
            out = self.relay([kept, self.looped_row('span.wav', 2.0742)], tmp)
            self.assertIsNone(out['rows'][0], 'a row with no loop is left as it is')
            rows = out['rows'][1]
            self.assertEqual(len(rows), 1)
            row = rows[0]
            self.assertNotIn('aloop', row['audio_filters'])
            self.assertAlmostEqual(row['out'] - row['in'], 2.0742, places=3, msg='one stretch of room as long as the span')
            self.assertGreaterEqual(row['in'], 1.0)
            self.assertLessEqual(row['out'], 5.0 + 1e-6, 'inside the room, never in the tone')
            self.assertEqual(row['start'], 16.5183)
            self.assertEqual(row['level'], self.looped_row('span.wav', 2.0742)['level'], 'the same file at the same level')
            self.assertEqual(row['ambient_from']['in'], round(row['in'] + 12.945 - 0.895, 3))
            self.assertEqual(out['relaid'], [{'row': 1, 'seconds': 2.0742, 'sample_s': 0.31, 'pieces': 1, 'silent': False}])

    def test_a_looped_row_whose_file_has_too_little_room_becomes_silent(self):
        with tempfile.TemporaryDirectory() as tmp:
            ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=0.6:a=0.0005:s=7', str(Path(tmp) / 'short.wav'))
            out = self.relay([self.looped_row('short.wav', 11.8733, (0.1, 0.41))], tmp)
            self.assertEqual(out['rows'], [[]])
            self.assertTrue(out['relaid'][0]['silent'])

    def test_a_gain_row_keeps_its_room_level_on_each_piece(self):
        with tempfile.TemporaryDirectory() as tmp:
            ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=8:a=0.0005:s=7', str(Path(tmp) / 'rec.wav'))
            row = self.looped_row('rec.wav', 5.2, (2.0, 2.3))
            row.pop('level')
            row['audio_filters'] = 'volume=1.635dB,' + row['audio_filters']
            laid = self.relay([row], tmp)['rows'][0]
            self.assertTrue(laid)
            for r in laid:
                gain = float(r['audio_filters'].split('volume=')[1].split('dB')[0])
                self.assertAlmostEqual(gain, 1.635, delta=1.0, msg='steady room: about the gain it had')

    def test_a_span_file_with_too_little_room_is_laid_from_its_whole_recording_at_the_room_it_was_heard_at(self):
        with tempfile.TemporaryDirectory() as tmp:
            # the recording: 12 s of steady room; the span file cut from it at 3.0 s: 0.6 s of that room 20 dB louder, then speech
            ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=12:a=0.0005:s=7', str(Path(tmp) / 'recording.wav'))
            ffmpeg('-ss', '3.0', '-t', '0.6', '-i', str(Path(tmp) / 'recording.wav'), '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2:sample_rate=48000',
                   '-filter_complex', '[0:a]volume=20dB[r];[1:a]volume=0.3[s];[r][s]concat=n=2:v=0:a=1', str(Path(tmp) / 'span.wav'))
            donor = {'artifact': 'recording.wav', 'start': 30.0, 'in': 9.0, 'out': 9.3, 'name': 'room bridge from the recording',
                     'audio_filters': 'volume=2dB,aloop=loop=-1:size=14400,atrim=0:5.2,asetpts=PTS-STARTPTS',
                     'ambient_from': {'identity': '1f:rec', 'in': 9.0, 'out': 9.3}}
            row = self.looped_row('span.wav', 2.0742, (0.1, 0.41))
            row['level'] = {'lufs': -16, 'gain_db': [-12, 14], 'like': {'in': 0.6, 'out': 2.6}}
            row['ambient_from'] = {'identity': '1f:rec', 'in': 3.1, 'out': 3.41}
            out = self.relay([donor, row], tmp)
            laid = out['rows'][1]
            self.assertEqual([r['artifact'] for r in laid], ['recording.wav'], 'one stretch of the recording, as long as the span')
            self.assertAlmostEqual(laid[0]['out'] - laid[0]['in'], 2.0742, places=3)
            self.assertNotIn('level', laid[0], 'its own gain, not its span file\'s level')
            self.assertEqual(laid[0]['ambient_from']['identity'], '1f:rec')
            span_gain = -16 - room_fill.media.lufs(str(Path(tmp) / 'span.wav'), 0.6, 2.0, channels=2)
            gain = float(laid[0]['audio_filters'].split('volume=')[1].split('dB')[0])
            self.assertAlmostEqual(gain, 20 + max(-12, min(14, span_gain)), delta=1.5, msg='the recording\'s room brought to the span file\'s room as heard')
            self.assertEqual(len(out['rows'][0]), 1, 'the recording row itself is laid again from its own room')

    def test_main_refuses_other_commands(self):
        with patch.object(sys, 'stdin', io.StringIO('{}')):
            self.assertEqual(room_fill.main(['loop']), 2)


if __name__ == '__main__':
    unittest.main()
