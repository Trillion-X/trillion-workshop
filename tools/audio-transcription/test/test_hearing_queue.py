"""batch/hearing_queue.py: the hearing road's words become the batch's segments (split at pauses, fillers kept and marked,
spacing tokens dropped); the one word-edge snapper lands on known edges; the queue answers one line per job, an error too."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'batch'))
sys.path.insert(0, os.path.join(HERE, '..', 'hearing', 'lib'))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import hearing_queue  # noqa: E402
import whisper_here  # noqa: E402
from unittest import mock  # noqa: E402


class HearingQueue(unittest.TestCase):
    def test_words_become_segments_split_at_pauses_with_fillers_marked(self):
        words = [{'text': 'so', 'start': 0.1, 'end': 0.3, 'type': 'word'}, {'text': ' ', 'start': 0.3, 'end': 0.35, 'type': 'spacing'},
                 {'text': 'uh', 'start': 0.4, 'end': 0.6, 'type': 'filler'}, {'text': 'then', 'start': 2.0, 'end': 2.3, 'type': 'word'}]
        segs = hearing_queue.segments_of(words)
        self.assertEqual([s['text'] for s in segs], ['so uh', 'then'])
        self.assertEqual([w['type'] for w in segs[0]['words']], ['word', 'filler'])
        self.assertTrue(all(w['bounded'] for s in segs for w in s['words']))
        self.assertEqual((segs[0]['start'], segs[0]['end']), (0.1, 0.6))

    def test_measured_confidence_survives_the_hearing_adapter(self):
        words = [{'text': 'one', 'start': 0.1, 'end': 0.2, 'conf': 0.83},
                 {'text': 'uh', 'start': 0.3, 'end': 0.4, 'type': 'filler', 'conf': 0.0},
                 {'text': 'two', 'start': 0.5, 'end': 0.6},
                 {'text': 'three', 'start': 0.7, 'end': 0.8, 'confidence': 0.42},
                 {'text': 'four', 'start': 0.9, 'end': 1.0, 'conf': 0.72, 'confidence': 0.12}]
        saved = hearing_queue.segments_of(words)[0]['words']
        self.assertEqual([w['probability'] for w in saved], [0.83, 0.0, None, 0.42, 0.72])
        self.assertEqual([(w['word'], w['start'], w['end']) for w in saved],
                         [(w['text'], w['start'], w['end']) for w in words])
        self.assertEqual(saved[1]['type'], 'filler')

    def test_overlapping_words_keep_exact_bounds(self):
        words = [{'text':'first','start':100.0,'end':101.5}, {'text':'second','start':101.0,'end':101.25}]
        s = hearing_queue.segments_of(words)
        self.assertEqual(len(s),1)
        self.assertEqual((s[0]['start'],s[0]['end']),(100.0,101.5))
        self.assertEqual([(w['start'],w['end']) for w in s[0]['words']],[(100.0,101.5),(101.0,101.25)])

    def test_pause_uses_full_envelope(self):
        words = [{'text':'first','start':0.0,'end':2.0}, {'text':'second','start':1.0,'end':1.1}, {'text':'third','start':2.5,'end':2.6}, {'text':'last','start':4.0,'end':4.1}]
        s = hearing_queue.segments_of(words)
        self.assertEqual([(a['start'],a['end']) for a in s],[(0.0,2.6),(4.0,4.1)])
        self.assertEqual([a['text'] for a in s],['first second third','last'])

    def test_out_of_order_start_retains_envelope(self):
        words = [{'text':'first','start':10.0,'end':11.0}, {'text':'second','start':9.9,'end':10.5}]
        s = hearing_queue.segments_of(words)
        self.assertEqual((s[0]['start'],s[0]['end']),(9.9,11.0))
        self.assertEqual([w['start'] for w in s[0]['words']],[10.0,9.9])

    def test_whisper_here_takes_the_hearing_road_first_and_maps_a_callers_model(self):
        have = {'sherpa_onnx': object(), 'mlx_whisper': object(), 'faster_whisper': object()}
        with mock.patch.dict(os.environ, {}, clear=False), mock.patch('importlib.util.find_spec', side_effect=lambda n: have.get(n)):
            os.environ.pop('WHISPER_BACKEND', None)
            self.assertEqual(whisper_here.engine(), 'hearing')
        self.assertEqual(whisper_here.hearing_model('mlx-community/whisper-large-v3-turbo'), 'large-v3-turbo')
        self.assertEqual(whisper_here.hearing_model('auto'), 'auto')
        self.assertEqual(whisper_here.hearing_model('someone/unknown-model'), 'auto')
        seen = {}
        def heard(audio, model, language=None, work_dir=None):
            seen.update(audio=audio, model=model, language=language)
            return {'engine': 'hearing:parakeet', 'segments': []}
        with mock.patch.dict(os.environ, {'WHISPER_BACKEND': 'hearing'}), mock.patch.object(whisper_here, 'hear', side_effect=heard):
            r = whisper_here.transcribe('a.wav', path_or_hf_repo='mlx-community/whisper-large-v3-turbo', language='en', word_timestamps=True)
        self.assertEqual((seen['model'], seen['language'], r['engine']), ('large-v3-turbo', 'en', 'hearing:parakeet'))

    def test_a_silent_track_is_an_empty_read_only_when_the_caller_allows_it(self):
        from hearing.footage import transcribe
        with mock.patch.object(transcribe, 'transcribe', side_effect=transcribe.SilentTrackError('silent track')):
            with self.assertRaises(transcribe.SilentTrackError):
                whisper_here.hear('silent.wav')
            heard = whisper_here.hear('silent.wav', language='en', allow_silence=True)
        self.assertEqual((heard['text'], heard['segments'], heard['engine']), ('', [], 'hearing:silence'))

    def test_hear_preserves_source_coverage_fields_without_inventing_them(self):
        from types import SimpleNamespace
        source = {'text':'yes', 'words':[{'text':'yes','start':0.1,'end':0.2}], 'duration':0.5,
                  'range':[0.0,0.5], 'heard_whole':False}
        fake = SimpleNamespace(transcribe=lambda *a, **k: (source, None))
        with mock.patch.dict(sys.modules, {'hearing':SimpleNamespace(), 'hearing.footage':SimpleNamespace(transcribe=fake)}):
            result = whisper_here.hear('a.wav')
            self.assertEqual((result['duration'], result['range'], result['heard_whole']), (0.5,[0.0,0.5],False))
            del source['range'], source['heard_whole']
            result = whisper_here.hear('a.wav')
            self.assertEqual(result['duration'],0.5)
            self.assertNotIn('range', result)
            self.assertNotIn('heard_whole', result)

    def test_queue_preserves_source_coverage_fields_without_inventing_them(self):
        import io
        from contextlib import redirect_stdout
        with tempfile.TemporaryDirectory() as d:
            first, second = os.path.join(d,'first.json'), os.path.join(d,'second.json')
            jobs = ''.join(json.dumps({'wav':'a.wav','out':p})+'\n' for p in (first,second))
            with mock.patch.object(sys,'stdin',io.StringIO(jobs)), redirect_stdout(io.StringIO()), \
                 mock.patch.object(whisper_here,'hear',side_effect=[{'duration':0.5,'range':[0,0.5],'heard_whole':False,'segments':[]}, {'segments':[]}]):
                hearing_queue.main()
            with open(first) as f:
                saved = json.load(f)
            self.assertEqual((saved['duration'], saved['range'], saved['heard_whole']), (0.5,[0,0.5],False))
            with open(second) as f:
                saved = json.load(f)
            for field in ('duration','range','heard_whole'):
                self.assertNotIn(field,saved)

    def test_the_one_snapper_lands_on_known_edges(self):
        import numpy as np
        from hearing.footage.refine import snap_on_levels
        db = np.full(300, -70.0)
        db[50:100] = -20.0          # a word from 0.50 s to 1.00 s in 10 ms frames
        words = [{'text': 'w', 'start': 0.42, 'end': 1.25}]
        snap_on_levels(words, db, 0.01, -40.0)
        self.assertAlmostEqual(words[0]['start'], 0.50, delta=0.011)
        self.assertAlmostEqual(words[0]['end'], 1.00, delta=0.011)
        shifted = [{'text': 'w', 'start': 10.42, 'end': 11.25}]
        snap_on_levels(shifted, db, 0.01, -40.0, offset=10.0)
        self.assertAlmostEqual(shifted[0]['end'], 11.00, delta=0.011, msg='levels start at the offset')

    def test_a_job_that_cannot_be_heard_answers_an_error_line_and_the_queue_goes_on(self):
        with tempfile.TemporaryDirectory() as d:
            jobs = ''.join(json.dumps({'wav': os.path.join(d, f'missing{i}.wav'), 'out': os.path.join(d, f'{i}.json')}) + '\n' for i in range(2))
            r = subprocess.run([sys.executable, '-I', os.path.join(HERE, '..', 'batch', 'hearing_queue.py')], input=jobs, capture_output=True,
                               text=True, timeout=120)
            lines = [json.loads(x) for x in r.stdout.splitlines() if x.startswith('{')]
            self.assertEqual(len(lines), 2, r.stderr[-400:])
            self.assertTrue(all('error' in x for x in lines))


if __name__ == '__main__':
    unittest.main()
