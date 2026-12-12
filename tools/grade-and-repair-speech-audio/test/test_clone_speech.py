"""do-work/clone_speech.py with stand-in models: the sample rate is read from sr or sample_rate, what generate takes besides the recording is
the settings' clone_generate (one model takes the reference's words, the other does not, with no branch on a model's name), a line with no
graded recording is cloned from its words alone, and the likeness is measured on the clone over its speech."""
import json, os, sys, tempfile, unittest
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'do-work'), os.path.join(HERE, '..', 'read-data')]
import numpy as np  # noqa: E402
import clone_speech  # noqa: E402
import reading  # noqa: E402
import settings as settings_file  # noqa: E402
import speaker_check  # noqa: E402

BASE = json.load(open(os.path.join(HERE, 'settings-for-synthetic-speech.json')))


def stand_in(rate_name, rate, seen):
    class Model:
        def generate(self, text, ref_audio=None, temperature=0.8, **more):
            seen.append({'text': text, 'ref_audio': ref_audio, **more})
            t = np.arange(int(rate * 1.0)) / rate
            yield SimpleNamespace(audio=(0.3 * np.sin(2 * np.pi * 220 * t)).astype(np.float32))
    m = Model()
    setattr(m, rate_name, rate)
    return m


class CloneSpeech(unittest.TestCase):
    def test_the_rate_is_read_from_sr_or_sample_rate_and_a_model_with_neither_is_refused(self):
        self.assertEqual(clone_speech.model_rate(stand_in('sr', 24000, [])), 24000)
        self.assertEqual(clone_speech.model_rate(stand_in('sample_rate', 24000, [])), 24000)
        with self.assertRaises(SystemExit):
            clone_speech.model_rate(object())

    def test_clone_generate_is_the_rows_and_clone_generate_is_optional(self):
        without = {k: v for k, v in BASE.items() if k != 'clone_generate'}
        self.assertNotIn('clone_generate', settings_file.load(None, given=without))
        given = settings_file.load(None, given={**without, 'clone_generate': {'ref_text': '{reference_text}', 'steps': 4}})
        self.assertEqual(clone_speech.generate_args(given, 'ref.wav', 'words of the reference'),
                         {'ref_audio': 'ref.wav', 'ref_text': 'words of the reference', 'steps': 4})
        self.assertEqual(clone_speech.generate_args(settings_file.load(None, given=without), 'ref.wav', 'x'), {'ref_audio': 'ref.wav'})
        with self.assertRaises(SystemExit):
            settings_file.load(None, given={**without, 'clone_generate': 'ref_text'})

    def run_lines(self, rate_name, rate, extra):
        seen = []
        t = settings_file.load(None, given={**BASE, **extra})
        folder = tempfile.mkdtemp(prefix='clone-lines-', dir=os.environ.get('TMPDIR'))
        request = {'lines': [{'id': 'b2', 'text': 'Some coaches say the shoulders start it.'}], 'reference': 'ref.wav',
                   'reference_text': 'The words of the reference.', 'output': folder, 'tries': 2}
        saved = (clone_speech.load_model, reading.read, reading.errors, speaker_check.similarity, clone_speech.finished)
        clone_speech.load_model = lambda name: stand_in(rate_name, rate, seen)
        reading.read = lambda *a, **k: 'heard'
        reading.errors = lambda *a, **k: 0
        speaker_check.similarity = lambda *a, **k: 0.8
        clone_speech.finished = lambda x, tmp, out, t: open(out, 'wb').write(b'RIFF')
        try:
            answered = clone_speech.clone_lines(request, t)
        finally:
            clone_speech.load_model, reading.read, reading.errors, speaker_check.similarity, clone_speech.finished = saved
        return answered, seen, folder

    def test_a_line_with_no_graded_recording_is_cloned_from_its_words_by_either_kind_of_model(self):
        # Ming Tiny kind: sample_rate, and the row asks for the reference's words, the language and the token bound
        ming = {'clone_model': 'mlx-community/Ming-3.0-tts-tiny-bf16',
                'clone_generate': {'ref_text': '{reference_text}', 'lang_code': 'en', 'max_tokens': 500}}
        answered, seen, folder = self.run_lines('sample_rate', 44100, ming)
        self.assertEqual(seen[0]['ref_text'], 'The words of the reference.')
        self.assertEqual(seen[0]['ref_audio'], 'ref.wav')
        self.assertEqual((seen[0]['lang_code'], seen[0]['max_tokens']), ('en', 500))
        self.assertEqual(answered['b2']['model'], 'mlx-community/Ming-3.0-tts-tiny-bf16')
        self.assertEqual(answered['b2']['speaker_similarity'], 0.8)
        self.assertTrue(os.path.isfile(answered['b2']['file']))
        self.assertTrue(os.path.isfile(os.path.join(folder, 'lines', 'lines.json')))
        # chatterbox-turbo kind: sr, and the row asks for nothing more
        answered, seen, _ = self.run_lines('sr', 24000, {})
        self.assertEqual(sorted(seen[0]), ['ref_audio', 'text'])
        self.assertIn('file', answered['b2'])

    def test_each_sentence_is_one_generate_call_joined_by_a_pause(self):
        # Ming Tiny ends a call at its first sentence end, so two sentences are two calls and the sound holds both with a pause
        seen = []
        x, rate = clone_speech.synth(stand_in('sample_rate', 44100, seen), 'First one here.  Second one?  Third!', {'ref_audio': 'r.wav'}, 0)
        self.assertEqual([s['text'] for s in seen], ['First one here.', 'Second one?', 'Third!'])
        self.assertEqual(rate, 44100)
        self.assertEqual(len(x), 3 * 44100 + 2 * int(clone_speech.PAUSE * 44100))
        seen.clear()
        clone_speech.synth(stand_in('sr', 24000, seen), 'No sentence end', {'ref_audio': 'r.wav'}, 1)
        self.assertEqual([s['text'] for s in seen], ['No sentence end'])

    def test_a_clone_that_does_not_sound_like_the_reference_is_refused_by_name(self):
        saved = speaker_check.similarity
        try:
            seen = []
            t = settings_file.load(None, given=BASE)
            folder = tempfile.mkdtemp(prefix='clone-lines-', dir=os.environ.get('TMPDIR'))
            clone_speech.load_model, orig = (lambda name: stand_in('sr', 24000, seen)), clone_speech.load_model
            reading.read, reading_read = (lambda *a, **k: 'heard'), reading.read
            reading.errors, reading_errors = (lambda *a, **k: 0), reading.errors
            speaker_check.similarity = lambda *a, **k: 0.1
            fin = clone_speech.finished
            clone_speech.finished = lambda x, tmp, out, t: open(out, 'wb').write(b'RIFF')
            answered = clone_speech.clone_lines({'lines': [{'id': 'b2', 'text': 'Hello there.'}], 'reference': 'r.wav', 'reference_text': 'x', 'output': folder}, t)
        finally:
            clone_speech.load_model, reading.read, reading.errors, speaker_check.similarity, clone_speech.finished = orig, reading_read, reading_errors, saved, fin
        self.assertIn('voice not verified', answered['b2']['refused'])
        self.assertNotIn('file', answered['b2'])


if __name__ == '__main__':
    unittest.main()
