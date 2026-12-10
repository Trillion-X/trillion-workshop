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
        self.assertEqual(rows, [{'artifact': 'served 1.0-2.0', 'start': 3.0, 'in': 1.0, 'out': 2.0, 'name': 'room under voiced line 1', 'role': 'quiet-background-between-lines',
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

    def relay(self, rows, root, length_s=60.0, refused=False):
        reply = subprocess.run([sys.executable, '-I', str(PROGRAM), 'relay'], input=json.dumps({'rows': rows, 'root': root, 'length_s': length_s}),
                               capture_output=True, text=True)
        self.assertEqual(reply.returncode, 1 if refused else 0, reply.stderr)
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
            self.assertEqual(out['relaid'], [{'row': 1, 'why': 'loops a sample', 'seconds': 2.0742, 'pieces': 1}])

    def test_a_looped_row_whose_file_has_too_little_room_is_refused_naming_the_shortfall(self):
        with tempfile.TemporaryDirectory() as tmp:
            ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=0.6:a=0.0005:s=7', str(Path(tmp) / 'short.wav'))
            out = self.relay([self.looped_row('short.wav', 11.8733, (0.1, 0.41))], tmp, refused=True)
            self.assertIn("the quiet background between lines 'room bridge at 18.818 s, from C2979' at 16.5183 s needs 11.873 s", out['error'])
            self.assertNotRegex(out['error'].replace("'room bridge at 18.818 s, from C2979'", ''), r'\broom\b', 'the refusal says what the sound is')
            self.assertIn('short.wav', out['error'], 'names the file whose room is short')

    def test_relay_needs_the_cuts_length(self):
        reply = subprocess.run([sys.executable, '-I', str(PROGRAM), 'relay'], input=json.dumps({'rows': [], 'root': '.'}),
                               capture_output=True, text=True)
        self.assertEqual(reply.returncode, 2)
        self.assertIn('length_s', reply.stderr)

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


class Pool(unittest.TestCase):
    """One pool per cut: a recorded second of room is played at most once in the whole cut."""

    def test_a_pool_exactly_enough_fills_and_then_holds_nothing(self):
        pool = room_fill.Pool()
        found = [(0.0, 1.2, -60.0), (2.0, 3.2, -60.0)]
        pieces = pool.fill('1f:rec', found, 2.32, 0.08)
        self.assertEqual(sorted((a, b) for _, a, b, _ in pieces), [(0.0, 1.2), (2.0, 3.2)], 'both stretches, whole, joined once')
        self.assertAlmostEqual(max(at + b - a for at, a, b, _ in pieces), 2.32, places=3)
        self.assertEqual(pool.left('1f:rec', found), [])
        self.assertEqual(pool.fill('1f:rec', found, 0.2, 0.08), [], 'nothing is played twice')

    def test_what_is_left_is_on_the_files_clock_and_a_cut_stretch_keeps_its_unplayed_rest(self):
        pool = room_fill.Pool()
        pool.take('1f:rec', 10.0, 11.0)
        # a file placed 9 s into the recording: its 1.0-2.0 is the recording's 10.0-11.0
        self.assertEqual(pool.left('1f:rec', [(0.5, 3.0, -60.0)], offset=9.0), [(0.5, 1.0, -60.0), (2.0, 3.0, -60.0)])
        self.assertTrue(pool.plays('1f:rec', 1.5, 1.6, offset=9.0))
        self.assertFalse(pool.plays('1f:rec', 2.0, 2.5, offset=9.0), 'touching is not playing again')
        self.assertFalse(pool.plays('other', 1.5, 1.6, offset=9.0), 'another recording is another pool')


def room_levels(stretches, seconds):
    """10 ms levels: room (-60 dB) inside each (from, to), speech (-20 dB) everywhere else"""
    return tuple(-60.0 if any(a <= (i + 0.5) * 0.01 < b for a, b in stretches) else -20.0 for i in range(round(seconds / 0.01)))


# the v30 shape: one recording with 11 stretches of room 1.2 s long, 0.5 s of speech between them
V30_STRETCHES = [(round(0.5 + 1.7 * k, 2), round(1.7 * (k + 1), 2)) for k in range(11)]


class RelayCut(unittest.TestCase):
    """relay_cut lays a cut's room rows from one pool: no recorded second twice, nothing past the cut's end."""

    def plain(self, start, a, b, name):
        """a room row already laid from the recording (one piece), as a relay or the cutter writes it"""
        return {'artifact': 'rec.wav', 'start': start, 'in': a, 'out': b, 'name': name,
                'audio_filters': f'volume=2.0dB,afade=t=in:d=0.08:curve=qsin,afade=t=out:st={round(b - a - 0.08, 4)}:d=0.08:curve=qsin',
                'ambient_from': {'identity': '1f:rec', 'in': a, 'out': b}}

    def looped(self, start, seconds, sample=(0.6, 0.91)):
        return {'artifact': 'rec.wav', 'start': start, 'in': sample[0], 'out': sample[1], 'name': f'room bridge at {start} s',
                'audio_filters': f'volume=2.0dB,aloop=loop=-1:size=14880,atrim=0:{seconds},asetpts=PTS-STARTPTS,afade=t=in:d=0.06:curve=qsin,'
                                 f'afade=t=out:st={round(seconds - 0.04, 4)}:d=0.04:curve=qsin',
                'ambient_from': {'identity': '1f:rec', 'in': sample[0], 'out': sample[1]}}

    def laid(self, rows, length_s, stretches=V30_STRETCHES, seconds=19.2):
        with patch.object(room_fill, '_levels', lambda path: room_levels(stretches, seconds)):
            replaced, relaid = room_fill.relay_cut(rows, '.', RULES, length_s)
        return [r for row, new in zip(rows, replaced) for r in (new if new is not None else [row])], relaid

    def assert_played_once_and_inside(self, rows, length_s, stretches=V30_STRETCHES):
        played = sorted((r['ambient_from']['in'], r['ambient_from']['out']) for r in rows if r.get('ambient_from'))
        for (a, b), (c, d) in zip(played, played[1:]):
            self.assertLessEqual(b, c + 1e-6, f'room {a}-{b} and {c}-{d} of the recording are both played')
        for r in rows:
            self.assertLessEqual(r['start'] + r['out'] - r['in'], length_s + 1e-6, f'{r["name"]} runs past the cut end')
            self.assertTrue(any(lo - 1e-6 <= r['in'] and r['out'] <= hi + 1e-6 for lo, hi in stretches), f'{r["name"]} plays only room')
            self.assertNotIn('aloop', r['audio_filters'])

    def test_the_v30_shape_three_rows_from_the_same_stretches_never_repeat_and_end_at_the_cut(self):
        # what v30 held: three relaid rows each laid from the same ranked stretches (0, 1, 2, ...), at 0.00, 23.79 and 28.93 s, the
        # last running to 34.11 s of a 33.5 s cut
        rows = []
        for start, count, length in ((0.0, 3, 1.0), (23.79, 3, 1.0), (28.93, 5, 1.1)):
            for k in range(count):
                a = V30_STRETCHES[k][0]
                rows.append(self.plain(round(start + k * (length - 0.08), 4), a, round(a + length, 3), f'room bridge at {start} s, piece {k + 1} of {count}'))
        self.assertGreater(max(r['start'] + r['out'] - r['in'] for r in rows), 33.5, 'the case runs past the end as v30 did')
        laid, relaid = self.laid(rows, 33.5)
        self.assert_played_once_and_inside(laid, 33.5)
        self.assertEqual(laid[:3], rows[:3], 'the first row to play a stretch keeps it, the same bytes')
        # rows 3-5 and 6-8 play stretches 0-2 again and are laid again; row 9 plays stretch 3 first and keeps it; row 10 (stretch 4)
        # keeps its room, cut to the end
        self.assertEqual([(item['row'], item['why']) for item in relaid],
                         [(k, 'plays background the cut already plays') for k in range(3, 9)] + [(10, 'runs past the cut end')])
        self.assertEqual(laid[-2:], [rows[9], room_fill.clipped(rows[10], 0.49, RULES['audio']['edge_fade_s']['tail'])])
        self.assertAlmostEqual(max(r['start'] + r['out'] - r['in'] for r in laid), 33.5, places=3, msg='the last piece ends at the cut end')
        last = max(laid, key=lambda r: r['start'])
        self.assertIn('afade=t=out:st=', last['audio_filters'])
        self.assertTrue(last['audio_filters'].endswith(f':d={RULES["audio"]["edge_fade_s"]["tail"]}:curve=qsin'), 'it fades out over the edge')

    def test_one_looped_row_is_laid_from_distinct_room(self):
        laid, relaid = self.laid([self.looped(2.0, 3.0)], 33.5)
        self.assert_played_once_and_inside(laid, 33.5)
        self.assertGreater(len(laid), 1, 'no stretch is 3 s long: distinct stretches, crossfaded')
        self.assertEqual(relaid, [{'row': 0, 'why': 'loops a sample', 'seconds': 3.0, 'pieces': len(laid)}])
        self.assertAlmostEqual(max(r['start'] + r['out'] - r['in'] for r in laid), 5.0, places=3)

    def test_a_pool_exactly_enough_fills_every_row(self):
        two = [(1.0, 2.2), (3.0, 4.2)]
        laid, _ = self.laid([self.looped(0.0, 1.2, (1.1, 1.3)), self.looped(5.0, 1.2, (3.1, 3.3))], 33.5, two, 5.0)
        self.assert_played_once_and_inside(laid, 33.5, two)
        self.assertEqual(sorted((r['in'], r['out']) for r in laid), [(1.0, 2.2), (3.0, 4.2)], 'each whole stretch, once')

    def test_a_pool_too_small_is_refused_naming_the_shortfall(self):
        two = [(1.0, 2.2), (3.0, 4.2)]
        rows = [self.looped(0.0, 1.2, (1.1, 1.3)), self.looped(5.0, 1.2, (3.1, 3.3)), self.looped(9.0, 0.5, (1.1, 1.3))]
        with self.assertRaises(room_fill.Short) as refused:
            self.laid(rows, 33.5, two, 5.0)
        self.assertIn("room bridge at 9.0 s' at 9.0 s needs 0.5 s of its recording's quiet background", str(refused.exception))
        self.assertIn('rec.wav 0.0 s', str(refused.exception), 'what the room left holds')

    def test_a_row_wholly_past_the_end_is_dropped_and_one_across_it_is_cut_to_it(self):
        rows = [self.plain(32.8, 0.5, 1.7, 'room across the end'), self.plain(34.0, 2.2, 3.4, 'room past the end'), self.looped(33.5, 2.0)]
        laid, relaid = self.laid(rows, 33.5)
        self.assert_played_once_and_inside(laid, 33.5)
        self.assertEqual(len(laid), 1)
        self.assertEqual((laid[0]['in'], laid[0]['out'], laid[0]['ambient_from']['out']), (0.5, 1.2, 1.2), 'cut to 0.7 s, its recording span with it')
        self.assertEqual(laid[0]['audio_filters'], 'volume=2.0dB,afade=t=in:d=0.08:curve=qsin,afade=t=out:st=0.64:d=0.06:curve=qsin')
        self.assertEqual([(item['row'], item['why']) for item in relaid],
                         [(0, 'runs past the cut end'), (1, 'starts at or past the cut end'), (2, 'starts at or past the cut end')])

    def test_untouched_rows_keep_their_bytes_and_hold_what_they_play_unless_the_cut_now_ends_before_them(self):
        a = V30_STRETCHES[0][0]
        approved = self.plain(0.0, a, a + 1.0, 'approved, untouched')
        again = self.plain(5.0, a, a + 1.0, 'approved, untouched, plays the same seconds')
        moved = self.plain(10.0, a, a + 1.0, 'moved by an operation')
        orphaned = self.plain(31.0, V30_STRETCHES[5][0], V30_STRETCHES[5][0] + 1.0, 'untouched, but the cut now ends before it')
        with patch.object(room_fill, '_levels', lambda path: room_levels(V30_STRETCHES, 19.2)):
            replaced, relaid = room_fill.relay_cut([approved, again, moved, orphaned], '.', RULES, 31.5, None, {0, 1, 3}, 33.5)
        self.assertEqual(replaced[:2], [None, None], 'untouched rows keep their bytes, even one that plays the same seconds')
        self.assertTrue(replaced[2] and all(r['ambient_from']['in'] >= a + 1.0 - 1e-6 or r['ambient_from']['out'] <= a + 1e-6 for r in replaced[2]),
                        'the moved row is laid from seconds the untouched rows do not play')
        self.assertEqual([(item['row'], item['why']) for item in relaid],
                         [(2, 'plays background the cut already plays'), (3, 'runs past the cut end')])
        with patch.object(room_fill, '_levels', lambda path: room_levels(V30_STRETCHES, 19.2)):
            kept, none = room_fill.relay_cut([orphaned], '.', RULES, 31.5, None, {0}, 31.5)
        self.assertEqual((kept, none), ([None], []), 'a row past the end that was past it before too is left as approved')

    def test_a_row_marked_role_room_with_no_recording_is_room_too(self):
        row = {'artifact': 'rec.wav', 'start': 32.8, 'in': 0.5, 'out': 1.7, 'name': 'room under voiced line 2', 'role': 'room',
               'audio_filters': 'afade=t=in:d=0.04:curve=tri,afade=t=out:st=1.14:d=0.06:curve=tri'}
        laid, relaid = self.laid([row], 33.5)
        self.assertEqual((laid[0]['out'], relaid[0]['why']), (1.2, 'runs past the cut end'))

    def test_a_recording_whose_words_are_known_gives_room_clear_of_them_and_of_what_is_loud(self):
        # 6 s: room at -76 dB, words at 1.0-2.0 and 3.0-4.0 (-30 dB, their tails 0.1 s past the saved end), a 20 ms hit at 5.0 s
        levels = [-76.0] * 600
        for a, b in ((1.0, 2.1), (3.0, 4.1), (5.0, 5.02)):
            levels[round(a / 0.01):round(b / 0.01)] = [-30.0] * round((b - a) / 0.01)
        said = {'1f:rec': [(1.0, 2.0), (3.0, 4.0)]}
        row = self.looped(0.0, 1.5, (0.1, 0.4))
        with patch.object(room_fill, '_levels', lambda path: tuple(levels)):
            replaced, _ = room_fill.relay_cut([row], '.', RULES, 33.5, said)
            with_words = room_fill._room('rec.wav', RULES['audio']['room_bed'], said['1f:rec'])
        loud = [(1.0, 2.1), (3.0, 4.1), (5.0, 5.02)]
        for a, b, _ in with_words:
            self.assertFalse(any(lo < b - 1e-6 and a < hi - 1e-6 for lo, hi in loud), f'{a}-{b} holds a word, its tail or the hit')
        self.assertTrue(replaced[0], 'the row is laid from room clear of the words')
        for r in replaced[0]:
            self.assertTrue(any(a - 1e-6 <= r['in'] and r['out'] <= b + 1e-6 for a, b, _ in with_words), 'each piece is that room')

    def test_rows_that_are_not_room_are_left_as_they_are(self):
        speech = {'artifact': 'line.wav', 'start': 0.0, 'in': 0.0, 'out': 40.0, 'name': 'a spoken line', 'audio_filters': 'alimiter=limit=0.79'}
        replaced, relaid = room_fill.relay_cut([speech], '.', RULES, 33.5)
        self.assertEqual((replaced, relaid), ([None], []))


CARRIED = HERE / 'fixtures' / 'carried-room'


class CarriedRoom(unittest.TestCase):
    """Two carried edits of one short, measured (Dec 9 2026): their room rows, the 10 ms levels (0.1 dB) of the files the relay reads, and
    the saved word times (no words' text) of the recording they were cut from. v30 held three relaid rows drawing on the same ranked
    stretches of C2979, repeating at 0.00, 23.79 and 28.93 s and running to 36.3 s of a 33.5 s cut; v31 was built on it."""

    @classmethod
    def setUpClass(cls):
        cls.levels = {path: tuple(x / 10 for x in held) for path, held in json.loads((CARRIED / 'levels.json').read_text()).items()}
        cls.words = {identity: [tuple(w) for w in said] for identity, said in json.loads((CARRIED / 'saved-words.json').read_text()).items()}

    def relaid(self, name, words):
        cut = json.loads((CARRIED / f'{name}-room-rows.json').read_text())
        with patch.object(room_fill, '_levels', lambda path: self.levels[path]):
            replaced, relaid = room_fill.relay_cut(cut['rows'], '.', RULES, cut['length_s'], words)
        return cut, [r for row, new in zip(cut['rows'], replaced) for r in (new if new is not None else [row])], relaid

    def assert_room_once_inside_and_clear_of_words(self, cut, rows):
        played = sorted((r['ambient_from']['identity'], r['ambient_from']['in'], r['ambient_from']['out']) for r in rows)
        for a, b in zip(played, played[1:]):
            self.assertFalse(a[0] == b[0] and a[2] > b[1] + 1e-6, f'room {a[1]}-{a[2]} and {b[1]}-{b[2]} of {a[0][:12]} are both played')
        for r in rows:
            self.assertLessEqual(r['start'] + r['out'] - r['in'], cut['length_s'] + 1e-6, f'{r["name"]} runs past the cut end')
        laid = [r for r in rows if r.get('role') == room_fill.QUIET_BACKGROUND]
        clear = RULES['audio']['room_bed']['clear_s']
        for r in laid:
            said = self.words[r['ambient_from']['identity']]
            self.assertFalse(any(a < r['ambient_from']['out'] + clear - 1e-6 and b > r['ambient_from']['in'] - clear + 1e-6 for a, b in said),
                             f'{r["name"]} plays a saved word')

    def test_v30_fills_with_no_room_twice_nothing_past_its_end_and_no_word(self):
        cut, rows, relaid = self.relaid('v30', self.words)
        self.assert_room_once_inside_and_clear_of_words(cut, rows)
        self.assertTrue(any(item['why'] == 'plays background the cut already plays' for item in relaid))

    def test_v31_whose_room_rows_carry_no_role_fills_too(self):
        cut, rows, _ = self.relaid('v31', self.words)
        self.assertFalse(any(r.get('role') for r in cut['rows']), 'the case: rows laid before the role mark')
        self.assert_room_once_inside_and_clear_of_words(cut, rows)

    def test_v31_rows_no_operation_touched_keep_their_bytes(self):
        # Brian approved v31 but for three named things: an edit of them must not lay its approved background again (Dec 9 2026)
        cut = json.loads((CARRIED / 'v31-room-rows.json').read_text())
        with patch.object(room_fill, '_levels', lambda path: self.levels[path]):
            replaced, relaid = room_fill.relay_cut(cut['rows'], '.', RULES, cut['length_s'], self.words, set(range(len(cut['rows']))), cut['length_s'])
        self.assertEqual((replaced, relaid), ([None] * len(cut['rows']), []))

    def test_without_the_saved_words_v30_is_refused_naming_the_shortfall(self):
        with self.assertRaises(room_fill.Short) as refused:
            self.relaid('v30', {})
        self.assertIn('needs', str(refused.exception))

    def test_words_of_folder_reads_each_recordings_saved_words_with_the_cutters_reader(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'C1.words.json').write_text(json.dumps({'source': '1f:one', 'words': [{'text': 'a', 'start': 2.0, 'end': 2.5}, {'text': 'b', 'start': 1.0, 'end': 1.4}]}))
            (Path(tmp) / 'voice.words.json').write_text(json.dumps({'words': [{'text': 'made', 'start': 0.0, 'end': 0.3}]}))
            self.assertEqual(room_fill.words_of_folder(tmp), {'1f:one': [(1.0, 1.4), (2.0, 2.5)]}, 'a words file naming no recording is skipped')
        self.assertEqual(room_fill.words_of_folder(None), {})


if __name__ == '__main__':
    unittest.main()
