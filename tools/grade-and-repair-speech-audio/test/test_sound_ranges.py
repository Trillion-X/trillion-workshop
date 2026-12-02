"""read-data/sound_ranges.py: a span cut from the read parts of a recording's sound (served from memory) is the same, sample
for sample, as the same cut from the whole file, while only a small part of the file is read."""
import hashlib, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'read-data'))
import sound_ranges  # noqa: E402


class SoundRanges(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        d = cls.tmp.name
        tone = ['-f', 'lavfi', '-i', 'sine=f=330:d=90:sample_rate=48000']
        cls.files = {'aac': os.path.join(d, 'aac.m4a'), 'pcm': os.path.join(d, 'pcm.mov'), 'late': os.path.join(d, 'late.m4a')}
        run = lambda *a: subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', *a], check=True)
        run(*tone, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', cls.files['aac'])
        run(*tone, '-c:a', 'pcm_s16le', '-ac', '2', '-movflags', '+faststart', cls.files['pcm'])
        run(*tone, '-c:a', 'aac', cls.files['late'])  # its index after the sound

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def setUp(self):
        self.read_bytes = 0

    def read(self, url, first, last):
        with open(url, 'rb') as f:
            f.seek(first)
            data = f.read(last - first + 1)
        self.read_bytes += len(data)
        return data, os.path.getsize(url)

    def cut(self, src):
        out = os.path.join(self.tmp.name, 'cut.wav')
        subprocess.run(['ffmpeg', '-nostdin', '-y', '-loglevel', 'error', '-ss', '41.3', '-t', '6.2', '-i', src, '-vn', '-ac', '1', '-ar', '48000',
                        '-c:a', 'pcm_s24le', out], check=True, capture_output=True)
        return hashlib.sha256(open(out, 'rb').read()).hexdigest()

    def test_the_cut_from_read_parts_is_the_cut_from_the_whole_file(self):
        held = sound_ranges.Held()
        for kind in ('aac', 'pcm'):
            self.read_bytes = 0
            size, parts = sound_ranges.parts_of(self.files[kind], 41.3, 47.5, self.read)
            url = held.add(kind, size, parts)
            self.assertEqual(self.cut(url), self.cut(self.files[kind]), kind)
            self.assertLess(self.read_bytes, size / 5, f'{kind}: only the span is read')

    def test_a_file_with_its_index_after_the_sound_is_refused(self):
        with self.assertRaises(sound_ranges.NotIndexed):
            sound_ranges.parts_of(self.files['late'], 41.3, 47.5, self.read)

    def test_an_unknown_name_is_not_served(self):
        import urllib.request, urllib.error
        held = sound_ranges.Held()
        with self.assertRaises(urllib.error.HTTPError):
            urllib.request.urlopen(held.base + 'nothing', timeout=10)


if __name__ == '__main__':
    unittest.main()
