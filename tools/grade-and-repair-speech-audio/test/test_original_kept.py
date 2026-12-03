"""Tests of grade_and_repair_speech.write_result: a span graded clone keeps its own sound beside its clone, and no other span does."""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'do-work'), os.path.join(HERE, '..', 'read-data')]
import grade_and_repair_speech as G  # noqa: E402
import spans as spans_file  # noqa: E402

SETTINGS = {'handle_seconds': 0.15}


def state(grade, **more):
    return {'grade': grade, 'reasons': [], 'treatment': None, 'audio_from': 9.85, 'audio_to': 12.15, 'final_wav': None, **more}


class Original(unittest.TestCase):
    def write(self, states, raws):
        with tempfile.TemporaryDirectory() as out:
            for sid in raws:
                os.makedirs(os.path.join(G.work_dir(out), 'raw'), exist_ok=True)
                with open(os.path.join(G.work_dir(out), 'raw', sid + '.wav'), 'wb') as f:
                    f.write(b'RIFF-' + sid.encode())
            for sid, st in states.items():
                for key in ('final_wav', 'cloned_wav', 'fallback_wav'):
                    if st.get(key) == 'make':
                        st[key] = os.path.join(out, sid + '-' + key + '.wav')
                        open(st[key], 'wb').write(b'x')
            with contextlib.redirect_stdout(io.StringIO()):
                G.write_result(out, list(states), states, SETTINGS)
            rows = json.load(open(os.path.join(out, 'grades.json')))['spans']
            kept = {sid: open(os.path.join(out, r['original_audio']), 'rb').read() for sid, r in rows.items() if 'original_audio' in r}
            return rows, kept

    def test_a_cloned_span_keeps_its_raw_cut_and_says_where_it_starts(self):
        rows, kept = self.write({'a': state('clone', cloned_wav='make'), 'b': state('good', final_wav='make')}, ['a', 'b'])
        self.assertEqual(rows['a']['original_audio'], 'audio/original/a.wav')
        self.assertEqual(rows['a']['original_audio_from'], 9.85)
        self.assertEqual(kept, {'a': b'RIFF-a'}, 'the original is the raw cut, and a good span keeps none')
        self.assertNotIn('original_audio', rows['b'])

    def test_a_clone_that_was_refused_still_keeps_its_original(self):
        rows, kept = self.write({'a': state('clone', fallback_wav='make')}, ['a'])
        self.assertFalse(rows['a']['cloned'])
        self.assertEqual(list(kept), ['a'])

    def test_a_span_with_no_raw_cut_names_no_original(self):
        rows, _ = self.write({'a': state('clone', cloned_wav='make')}, [])
        self.assertNotIn('original_audio', rows['a'])

    def test_the_name_is_one_function(self):
        self.assertEqual(spans_file.original_audio_name('C1_1.00_2.00'), 'audio/original/C1_1.00_2.00.wav')


if __name__ == '__main__':
    unittest.main()
