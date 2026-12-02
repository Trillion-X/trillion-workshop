"""do-work/grade_and_repair_speech.py level_to_target: a remaster is finished with one gain, so the signal to noise the repair
reached is the signal to noise of the finished file, its loudness is the target and its true peak is under the ceiling; and the
compressor's make-up is given in dB."""
import json, os, subprocess, sys, tempfile, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
sys.path.insert(0, os.path.join(HERE, '..', 'read-data'))
import grade_and_repair_speech as g  # noqa: E402
import measure  # noqa: E402
import synthetic_speech  # noqa: E402

T = json.load(open(os.path.join(HERE, 'settings-for-synthetic-speech.json')))


class OneGainFinish(unittest.TestCase):
    def test_the_finish_keeps_the_signal_to_noise_and_meets_the_target(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get('TMPDIR')) as d:
            quiet = os.path.join(d, 'quiet.wav')
            words = synthetic_speech.write(quiet, noise_db=-62.0)
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', quiet, '-af', 'volume=-14dB', '-c:a', 'pcm_f32le',
                            os.path.join(d, 'quieter.wav')], check=True)
            src = os.path.join(d, 'quieter.wav')
            before = measure.measure(src, words)
            out = os.path.join(d, 'finished.wav')
            g.level_to_target(src, out, T)
            after = measure.measure(out, words)
            self.assertLess(abs(after['snr_db'] - before['snr_db']), 0.5, (before['snr_db'], after['snr_db']))
            self.assertLess(abs(after['lufs'] - T['remaster_target_lufs']), 0.5, after['lufs'])
            self.assertLessEqual(after['true_peak_db'], T['remaster_true_peak_db'] + 0.1)

    def test_the_compressor_make_up_is_read_as_db(self):
        self.assertIn('makeup=1.4125', g.shape_filter(dict(T, compressor_makeup_db=3)))
        self.assertIn('makeup=1.0000', g.shape_filter(dict(T, compressor_makeup_db=0)))


if __name__ == '__main__':
    unittest.main()
