"""Tests for said_words.py and words_vs_script against what the person said: a cut that keeps his words as he said them changes nothing,
whatever the outline wrote. Run: python3 -m unittest test_said_words"""
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'do-work'))
sys.path.insert(0, str(HERE))

import said_words  # noqa: E402
from words_against_script import norm_words, word_diff  # noqa: E402

REC = '1f:' + 'e' * 64
# Dec 15 2026, the racket-throw short 1f:28ccd04b: one uncut take of C0240 played from 59.9 s to 74.1 s; the outline left out words he
# said and held one he did not, and final-words-match-the-outline counted 8 differences for an edit that changed none of his words
OUTLINE = 'yeah throw the racket behind you schluggy'
SAID = [('throw', 60.2), ('the', 60.5), ('racket', 60.7), ('behind', 61.0), ('you', 61.3), ('i', 62.0), ('have', 62.2), ('to', 62.4),
        ('throw', 62.6), ('it', 62.9), ('here', 63.1), ('sluggy', 64.0), ('okay', 71.9)]
RECORDING = [{'text': t, 'start': s, 'end': s + 0.18} for t, s in [('before', 59.3)] + SAID + [('after', 74.6)]]


def hear_recording(identity, start, end):
    assert identity == REC
    return [w for w in RECORDING if start <= w['start'] and w['end'] <= end]


def cut_of(rows_played):
    """the words heard in the cut when it plays the recording's seconds [a, b] from each start"""
    words = []
    for start, a, b in rows_played:
        words += [{'text': w['text'], 'start': start + w['start'] - a, 'end': start + w['end'] - a}
                  for w in RECORDING if a <= (w['start'] + w['end']) / 2 <= b]
    return words


def take(start, a, b, **more):
    return {'artifact': 'sources/C0240.MP4', 'artifact_identity': REC, 'role': 'voice', 'start': start, 'in': a, 'out': b, **more}


def edit(*rows):
    return {'audio_graph': {'narration': [*rows, {'artifact': 'assets/bed.mp3', 'artifact_identity': '1f:' + 'b' * 64, 'role': 'music',
                                                  'start': 0, 'in': 0, 'out': 20}]}}


def differences(cut_words, the_edit):
    said, detail = said_words.said_in_rows(cut_words, the_edit, lambda p: [], lambda a: None, hear_recording)
    assert said is not None, detail
    return word_diff(norm_words(' '.join(w['text'] for w in said), {}), norm_words(' '.join(w['text'] for w in cut_words), {}))


class SaidWords(unittest.TestCase):
    def test_the_uncut_take_that_failed_8_against_its_outline_changes_none_of_his_words(self):
        cut = cut_of([(0, 59.9, 74.1)])
        outline = word_diff(norm_words(OUTLINE, {}), norm_words(' '.join(w['text'] for w in cut), {}))
        self.assertGreater(outline[0], 0, 'the outline differs from his speech')
        self.assertEqual(differences(cut, edit(take(0, 59.9, 74.1))), (0, [], []))

    def test_a_word_the_edit_drops_between_two_stretches_is_still_a_difference(self):
        # the row plays to just before "okay": the cut ends one word short of the take it plays to 74.1 s in the edit
        cut = [w for w in cut_of([(0, 59.9, 74.1)]) if w['text'] != 'okay']
        self.assertEqual(differences(cut, edit(take(0, 59.9, 74.1))), (1, ['okay'], []))

    def test_a_word_the_edit_clips_at_its_out_is_heard_whole_in_the_recording(self):
        # Dec 9 2026: "the racket tip drags" played as "drag"; the recording is heard PAD_S past the out, so the whole word is there
        cut = cut_of([(0, 59.9, 74.1)])
        cut[-1] = dict(cut[-1], text='oka')
        self.assertEqual(differences(cut, edit(take(0, 59.9, 74.1))), (1, ['okay'], ['oka']))

    def test_two_stretches_of_one_recording_are_held_to_what_was_said_in_each(self):
        cut = cut_of([(0, 59.9, 61.5), (1.6, 71.8, 72.2)])
        self.assertEqual(differences(cut, edit(take(0, 59.9, 61.5), take(1.6, 71.8, 72.2))), (0, [], []))

    def test_a_row_cut_from_a_recording_names_the_recording_second_its_file_plays(self):
        row = {'artifact': 'take-3.wav', 'start': 0, 'in': 0.2, 'out': 14.4, 'recording': {'identity': REC, 'in': 60.1}}
        cut = cut_of([(0, 60.1, 74.3)])
        self.assertEqual(differences(cut, edit(row)), (0, [], []))

    def test_a_word_outside_every_row_of_his_voice_leaves_the_cut_to_its_script(self):
        cut = cut_of([(0, 59.9, 74.1)]) + [{'text': 'subscribe', 'start': 16.0, 'end': 16.4}]
        said, detail = said_words.said_in_rows(cut, edit(take(0, 59.9, 74.1)), lambda p: [], lambda a: None, hear_recording)
        self.assertIsNone(said)
        self.assertIn('subscribe', detail['why'])

    def test_a_made_voice_or_a_sped_row_is_not_his_recorded_voice(self):
        made = {'artifact': 'voice/line-1.wav', 'artifact_identity': '1f:' + 'c' * 64, 'start': 0, 'in': 0, 'out': 14.2}
        sped = take(0, 59.9, 74.1, speed=0.5)
        for row in (made, sped):
            with self.subTest(row=row['artifact']):
                said, detail = said_words.said_in_rows(cut_of([(0, 59.9, 74.1)]), edit(row), lambda p: [], lambda a: None, hear_recording)
                self.assertIsNone(said)

    def test_a_word_heard_differently_inside_a_stretch_is_the_timer_and_one_at_a_cut_is_the_edit(self):
        # Dec 15 2026, after PR 1148: the uncut throw take measured 2, "yeah" at 4.1 s and "schluggy" heard "sluggy" at 7.1 s, both
        # inside the one stretch it plays (0 to 14.2 s), where the cut's samples are the recording's own
        said, detail = said_words.said_in_rows(cut_of([(0, 59.9, 61.5), (1.6, 71.8, 72.2)]),
                                               edit(take(0, 59.9, 61.5), take(1.6, 71.8, 72.2)), lambda p: [], lambda a: None, hear_recording)
        self.assertEqual(detail['edges'], [0.0, 1.6, 2.0])
        whole = said_words.said_in_rows(cut_of([(0, 59.9, 74.1)]), edit(take(0, 59.9, 74.1)), lambda p: [], lambda a: None, hear_recording)[1]
        self.assertEqual(whole['edges'], [0.0, 14.2])
        self.assertFalse(said_words.at_an_edge([4.085, 4.12], whole['edges']))
        self.assertFalse(said_words.at_an_edge([7.125, 7.675], whole['edges']))
        self.assertTrue(said_words.at_an_edge([13.6, 14.2], whole['edges']), 'a word the edit clips at its out')
        self.assertTrue(said_words.at_an_edge([1.4, 1.62], detail['edges']), 'a word at a join of two stretches')
        self.assertTrue(said_words.at_an_edge(None, whole['edges']), 'a difference with no heard word is never waved through')

    def test_a_file_not_found_with_no_recording_to_hear_is_named(self):
        said, detail = said_words.said_in_rows(cut_of([(0, 59.9, 74.1)]), edit(take(0, 59.9, 74.1)), lambda p: [], lambda a: None, None)
        self.assertIsNone(said)
        self.assertIn('not found', detail['why'])


if __name__ == '__main__':
    unittest.main()
