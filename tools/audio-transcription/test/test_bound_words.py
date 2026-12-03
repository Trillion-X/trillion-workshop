"""batch/bound_words.py: a word smeared over a pause ends where its sound does; a word outside the audio is left as it was;
rebound writes the bounded words of kept segments back and names the ones no local audio covers."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'batch'))
import bound_words  # noqa: E402

ID = '1f:' + 'a' * 64


def tones(path, parts, seconds=3.0):
    """a 48 kHz wav that is silent except a loud tone over each (start, end)"""
    expr = '+'.join(f'between(t,{a},{b})' for a, b in parts)
    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'sine=f=440:r=48000:d={seconds}', '-af',
                    f"volume='if({expr},1,0)':eval=frame", path], check=True)


STORE = r'''
import json, sys
q = json.load(sys.stdin); path = sys.argv[1]; db = json.load(open(path))
if q['sql'].startswith('update'):
    for i, w in zip(*q['params']):
        for r in db:
            if r['id'] == i: r['words'] = w
    json.dump(db, open(path, 'w')); print(json.dumps({'exit_code': 0, 'result': {'rows': []}}))
else:
    want = q['params'][0].split(',')
    print(json.dumps({'exit_code': 0, 'result': {'rows': [r for r in db if r['identity'] in want]}}))
'''


class BoundWords(unittest.TestCase):
    def test_a_smeared_word_ends_where_its_sound_does_and_one_outside_is_left(self):
        with tempfile.TemporaryDirectory() as d:
            wav = os.path.join(d, 'a.wav')
            tones(wav, [(0.5, 1.0), (1.5, 2.0)])
            words = [{'text': 'a', 'start': 0.45, 'end': 1.45}, {'text': 'b', 'start': 1.45, 'end': 2.1}, {'text': 'c', 'start': 9.0, 'end': 9.5}]
            out = bound_words.bound(words, wav)
            self.assertAlmostEqual(out[0]['end'], 1.0, delta=0.03)
            self.assertAlmostEqual(out[1]['start'], 1.5, delta=0.03)
            self.assertTrue(out[0]['bounded'] and out[1]['bounded'])
            self.assertEqual(out[2], words[2], 'a word the audio does not cover is left as it was')
            moved = bound_words.bound([{'text': 'a', 'start': 10.45, 'end': 11.45}], wav, offset=10.0)
            self.assertAlmostEqual(moved[0]['end'], 11.0, delta=0.03, msg='the audio starts at source second offset')

    def test_rebound_writes_the_bounded_words_back_and_names_the_rest(self):
        with tempfile.TemporaryDirectory() as d:
            cut = os.path.join(d, 'cut.wav')
            tones(cut, [(0.5, 1.0), (1.5, 2.0)])
            rows = os.path.join(d, 'rows.json')
            json.dump([{'id': 's1', 'identity': ID, 'words': json.dumps([{'text': 'a', 'start': 100.45, 'end': 101.45},
                                                                         {'text': 'b', 'start': 101.45, 'end': 102.1}])},
                       {'id': 's2', 'identity': ID, 'words': json.dumps([{'text': 'far', 'start': 300.0, 'end': 300.4}])}], open(rows, 'w'))
            store = os.path.join(d, 'store.py')
            open(store, 'w').write(STORE)
            keep = {'owner_db': {'segment': {'table': 'lines', 'id': 'id', 'media': 'media', 'words': 'words', 'start': 's', 'end': 'e'}}}
            answer = bound_words.rebound({'sql': [sys.executable, '-I', store, rows], 'keep': keep, 'audio': [{'identity': ID, 'path': cut, 'start_s': 100.0}]})
            self.assertEqual((answer['segments_written'], answer['words_bounded'], answer['words_left_unbounded']), (1, 2, 1))
            self.assertIn('far', answer['left'][0])
            kept = {r['id']: json.loads(r['words']) for r in json.load(open(rows))}
            self.assertAlmostEqual(kept['s1'][0]['end'], 101.0, delta=0.03)
            self.assertTrue(all(w['bounded'] for w in kept['s1']))
            self.assertNotIn('bounded', kept['s2'][0])
            again = bound_words.rebound({'sql': [sys.executable, '-I', store, rows], 'keep': keep, 'audio': [{'identity': ID, 'path': cut, 'start_s': 100.0}]})
            self.assertEqual(again['segments_written'], 0, 'bounded words are not bounded twice')


if __name__ == '__main__':
    unittest.main()
