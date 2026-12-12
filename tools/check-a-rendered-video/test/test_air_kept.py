"""Tests for air_kept.py: the person's pauses between words keep their recorded length. Run: python3 -m unittest test_air_kept"""
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))

import air_kept  # noqa: E402

REC = '1f:' + '7' * 64
# one narration file, heard on its own: "so" ends 0.559 s, a breath, "then" starts 2.489 s, "in" follows
FILE_WORDS = [{'text': 'So,', 'start': 0.268, 'end': 0.559}, {'text': 'then', 'start': 2.489, 'end': 2.68}, {'text': 'in', 'start': 2.68, 'end': 2.96}]
HEARD = {'/take.wav': FILE_WORDS}


def row(start, a, b, **more):
    return {'artifact': '/take.wav', 'artifact_identity': '1f:' + 'a' * 64, 'start': start, 'in': a, 'out': b, 'recording': {'identity': REC, 'in': 19.3 + a}, **more}


def cut_words(gap_after_so):
    """the cut's words when the edit plays "So" from 15.533 s and "then" gap_after_so seconds after it ends"""
    so_end = 15.533 + (0.559 - 0.3)
    then = so_end + gap_after_so
    return [{'text': 'So', 'start': 15.501, 'end': so_end}, {'text': 'then', 'start': then, 'end': then + 0.19}, {'text': 'in', 'start': then + 0.19, 'end': then + 0.47}]


def measure(words, rows, **kw):
    return air_kept.shortened_pauses(words, {'audio_graph': {'narration': rows}}, HEARD.get, lambda a: a if a in HEARD else None, **kw)


class AirKept(unittest.TestCase):
    def test_the_pause_after_so_cut_from_1_93_s_to_0_43_s_is_shortened_by_1_5_s(self):
        # the known bad: one file played 0.30-0.733 s, then from 2.233 s, the second row starting where the first ends
        rows = [row(15.533, 0.3, 0.733), row(15.966, 2.233, 7.8)]
        value, detail = measure(cut_words(0.43), rows)
        self.assertAlmostEqual(value, 1.5, places=2)
        self.assertEqual(detail['joins'][0]['recorded_s'], 1.93)

    def test_the_same_pause_at_its_recorded_length_is_kept(self):
        rows = [row(15.533, 0.3, 0.733), row(15.533 + 1.933, 2.233, 7.8)]
        value, _ = measure(cut_words(1.93), rows)
        self.assertAlmostEqual(value, 0.0, places=3)

    def test_a_pause_played_longer_than_recorded_is_kept(self):
        rows = [row(15.533, 0.3, 0.733), row(15.533 + 3.0, 2.233, 7.8)]
        value, _ = measure(cut_words(3.0), rows)
        self.assertEqual(value, 0.0)

    def test_a_join_the_persons_words_name_is_not_counted(self):
        rows = [row(15.533, 0.3, 0.733), row(15.966, 2.233, 7.8)]
        words = cut_words(0.43)
        value, detail = measure(words, rows, named=[words[0]['end']])
        self.assertIsNone(value)
        self.assertTrue(detail['joins'][0]['named'])

    def test_a_join_that_takes_out_a_word_is_removed_speech_not_air(self):
        heard = FILE_WORDS[:1] + [{'text': 'um', 'start': 1.2, 'end': 1.5}] + FILE_WORDS[1:]
        rows = [row(15.533, 0.3, 0.733), row(15.966, 2.233, 7.8)]
        value, detail = air_kept.shortened_pauses(cut_words(0.43), {'audio_graph': {'narration': rows}}, lambda p: heard, lambda a: a)
        self.assertIsNone(value)
        self.assertEqual(detail['removed_speech'][0]['removed'], 'um')

    def test_a_made_voice_or_room_row_carries_no_air_of_the_person(self):
        rows = [{**row(15.533, 0.3, 0.733), 'recording': None}, {**row(15.966, 2.233, 7.8), 'recording': None}]
        value, detail = measure(cut_words(0.43), rows)
        self.assertIsNone(value)
        self.assertEqual(detail['joins'], [])

    def test_two_files_of_one_recording_are_heard_in_the_recording_itself(self):
        # "drags." ends 16.5 s of the recording, "So" starts 19.57 s; the cut plays them 0.2 s apart
        rows = [{'artifact': '/a.wav', 'start': 10.0, 'in': 0.0, 'out': 4.5, 'recording': {'identity': REC, 'in': 12.0}},
                {'artifact': '/b.wav', 'start': 14.7, 'in': 0.2, 'out': 3.0, 'recording': {'identity': REC, 'in': 19.5}}]
        words = [{'text': 'drags.', 'start': 14.2, 'end': 14.5}, {'text': 'So', 'start': 14.77, 'end': 15.0}]
        pause_only = lambda identity, a, b: [{'text': 'drags.', 'start': 16.2, 'end': 16.5}, {'text': 'So', 'start': 19.57, 'end': 19.8}]  # noqa: E731
        value, detail = air_kept.shortened_pauses(words, {'audio_graph': {'narration': rows}}, lambda p: [], lambda a: a, heard_in_recording=pause_only)
        self.assertAlmostEqual(value, 3.07 - 0.27, places=2)
        with_words = lambda identity, a, b: pause_only(identity, a, b) + [{'text': 'and', 'start': 17.0, 'end': 17.2}]  # noqa: E731
        value, detail = air_kept.shortened_pauses(words, {'audio_graph': {'narration': rows}}, lambda p: [], lambda a: a, heard_in_recording=with_words)
        self.assertIsNone(value)
        self.assertEqual(detail['removed_speech'][0]['removed'], 'and')

    def test_two_files_with_no_recording_to_hear_and_a_stretch_outside_both_are_not_measured(self):
        rows = [{'artifact': '/a.wav', 'start': 10.0, 'in': 0.0, 'out': 4.5, 'recording': {'identity': REC, 'in': 12.0}},
                {'artifact': '/b.wav', 'start': 14.7, 'in': 0.2, 'out': 3.0, 'recording': {'identity': REC, 'in': 19.5}}]
        words = [{'text': 'drags.', 'start': 14.2, 'end': 14.5}, {'text': 'So', 'start': 14.77, 'end': 15.0}]
        value, detail = air_kept.shortened_pauses(words, {'audio_graph': {'narration': rows}}, lambda p: [], lambda a: a)
        self.assertIsNone(value)
        self.assertIn('outside the files', detail['not_measured'][0]['why'])

    def test_a_sped_row_plays_its_pauses_at_another_length_by_design(self):
        rows = [row(15.533, 0.3, 0.733), row(15.966, 2.233, 7.8, speed=1.5)]
        value, _ = measure(cut_words(0.43), rows)
        self.assertIsNone(value)


if __name__ == '__main__':
    unittest.main()
