"""Media probe guards used before a clip can be classified as sound-only."""
import json
import sys
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / 'do-work'), str(HERE.parent / 'read-data')]

import media  # noqa: E402
from fill import Refused  # noqa: E402


class MediaProbe(unittest.TestCase):
    def test_failed_ffprobe_with_partial_audio_json_refuses_instead_of_looking_sound_only(self):
        partial = json.dumps({'streams': [{'codec_type': 'audio'}]})
        failed = CompletedProcess(['ffprobe'], 1, partial, 'missing input')
        with patch('media.subprocess.run', return_value=failed):
            with self.assertRaisesRegex(Refused, r'ffprobe failed for missing-source\.mp4 \(1\): missing input'):
                media.has_picture('missing-source.mp4')

    def test_successful_audio_only_probe_still_allows_sound_only_media(self):
        audio = CompletedProcess(['ffprobe'], 0, json.dumps({'streams': [{'codec_type': 'audio'}]}), '')
        with patch('media.subprocess.run', return_value=audio):
            self.assertFalse(media.has_picture('voice-only.wav'))

    def test_successful_video_probe_still_reports_picture(self):
        video = CompletedProcess(['ffprobe'], 0, json.dumps({'streams': [
            {'codec_type': 'video', 'disposition': {'attached_pic': 0}},
        ]}), '')
        with patch('media.subprocess.run', return_value=video):
            self.assertTrue(media.has_picture('source-video.mp4'))


def file_span(path, reads):
    def read(offset, length):
        reads.append((offset, length))
        with open(path, 'rb') as f:
            f.seek(offset)
            return f.read(length), path.stat().st_size
    return read


class IndexFacts(unittest.TestCase):
    """A recording's length, pictures and sound read from its moov index by exact ranges agree with ffprobe."""
    @classmethod
    def setUpClass(cls):
        import tempfile
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)
        make = lambda name, graph, extra: media.run([*sum((['-f', 'lavfi', '-i', g] for g in graph), []), *extra, str(cls.folder / name)])  # noqa: E731
        make('both.mp4', ['testsrc2=size=64x36:rate=25:duration=2.4', 'sine=f=440:d=2.4'], ['-c:v', 'libx264', '-c:a', 'aac', '-shortest'])
        make('front.mp4', ['testsrc2=size=64x36:rate=25:duration=1.6'], ['-c:v', 'libx264', '-movflags', '+faststart'])
        make('sound.m4a', ['sine=f=330:d=3.1'], ['-c:a', 'aac'])
        make('sound.wav', ['sine=f=330:d=1'], [])

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_the_index_agrees_with_ffprobe_wherever_moov_sits(self):
        for name in ('both.mp4', 'front.mp4', 'sound.m4a'):
            path, reads = self.folder / name, []
            got = media.moov_facts(file_span(path, reads))
            kinds = {s['codec_type'] for s in media.stream_kinds(path)['streams']}
            self.assertEqual((got['picture'], got['sound']), ('video' in kinds, 'audio' in kinds), name)
            self.assertAlmostEqual(got['seconds'], float(media.stream_kinds(path)['format']['duration']), delta=0.05, msg=name)
            self.assertLess(got['read_bytes'], path.stat().st_size, f'{name}: only box heads and moov are read')
            self.assertTrue(all(n > 0 for _, n in reads), 'every range has an end')

    def test_a_file_that_is_not_mp4_is_left_to_ffprobe(self):
        self.assertIsNone(media.moov_facts(file_span(self.folder / 'sound.wav', [])))
        self.assertIsNone(media.index_facts(self.folder / 'sound.wav'), 'a path is probed with ffprobe')



class Wholeness(unittest.TestCase):
    """A render is judged stream by stream; sound that alone runs past the picture is mended by a remux, never refused."""
    RULES = {'frame': {'fps': [30, 1]}, 'complete': {'picture_frames': 1, 'sound_frames': 1}}

    @classmethod
    def setUpClass(cls):
        import tempfile
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def made(self, name, picture_s, sound_s):
        out = self.folder / name
        media.run(['-f', 'lavfi', '-i', f'testsrc2=size=64x36:rate=30:duration={picture_s}', '-f', 'lavfi', '-i', f'sine=f=440:d={sound_s}',
                   '-c:v', 'libx264', '-c:a', 'aac', '-ar', '48000', str(out)])
        return out

    def test_sound_108_ms_past_the_picture_is_mended_by_a_remux(self):
        cut = self.made('padded.mp4', 3.0, 3.108)
        before = media.wholeness(cut, 3.0, self.RULES)
        self.assertFalse(before['whole'])
        self.assertIn('the sound lasts', before['why'])
        self.assertAlmostEqual(before['picture_s'], 3.0, delta=0.001)
        after = media.end_sound_with_picture(cut, 3.0, self.RULES)
        self.assertTrue(after['whole'] and after['mended'], after)
        self.assertLessEqual(abs(after['sound_s'] - after['picture_s']), 1024 / 48000)
        self.assertTrue(media.complete(cut, 3.0, self.RULES))

    def test_a_short_picture_is_not_mended_and_says_why(self):
        cut = self.made('short.mp4', 2.5, 3.0)
        after = media.end_sound_with_picture(cut, 3.0, self.RULES)
        self.assertFalse(after['whole'] or after['mended'])
        self.assertIn('the picture lasts 2.500 s', after['why'])

    def test_frames_dropped_inside_the_cut_are_found_with_their_times(self):
        out = self.folder / 'dropped.mp4'
        media.run(['-f', 'lavfi', '-i', 'testsrc2=size=64x36:rate=30:duration=3', '-f', 'lavfi', '-i', 'sine=f=440:d=3',
                   '-vf', "select='not(between(n\\,30\\,34))'", '-fps_mode', 'passthrough', '-c:v', 'libx264', '-c:a', 'aac', '-ar', '48000', str(out)])
        w = media.wholeness(out, 3.0, self.RULES)
        self.assertFalse(w['whole'])
        self.assertEqual(len(w['frame_gaps']), 1)
        self.assertAlmostEqual(w['frame_gaps'][0][0], 29 / 30, delta=0.01)
        self.assertAlmostEqual(w['frame_gaps'][0][1], 6 / 30, delta=0.01)
        self.assertIn('skips frames at 0.967 s', w['why'])
        self.assertFalse(media.end_sound_with_picture(out, 3.0, self.RULES)['mended'], 'a dropped frame is not a remux-sized fault')

    def test_a_whole_cut_is_left_alone(self):
        cut = self.made('whole.mp4', 2.0, 2.0)
        self.assertEqual((media.end_sound_with_picture(cut, 2.0, self.RULES)['mended'], media.complete(cut, 2.0, self.RULES)), (False, True))


if __name__ == '__main__':
    unittest.main()
