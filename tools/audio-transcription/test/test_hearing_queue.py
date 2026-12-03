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
