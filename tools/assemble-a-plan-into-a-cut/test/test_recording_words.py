"""spans.recording_words: one reader of each recording's saved words, by its Files identity, for the room rule here and for the cut
continuation's word edges (tools/continue-an-existing-cut runs `spans.py recording-words`). Run: python3 -m pytest test/test_recording_words.py"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
READER = HERE.parent / 'read-data' / 'spans.py'
sys.path.insert(0, str(READER.parent))
import spans  # noqa: E402

TAKE, OTHER = '1f:' + 'a' * 64, '1f:' + 'b' * 64


class RecordingWords(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        root = Path(self.folder.name)
        (root / 'C1.words.json').write_text(json.dumps({'source': TAKE, 'words': [{'text': 'drags,', 'start': 16.08, 'end': 16.58}, {'text': 'hips', 'start': 12.24, 'end': 12.4}]}))
        (root / 'C2.words.json').write_text(json.dumps({'source': OTHER, 'words': [{'text': 'so', 'start': 1, 'end': 1.2}]}))
        (root / 'made-voice.words.json').write_text(json.dumps({'words': [{'text': 'part', 'start': 0, 'end': 0.3}]}))

    def tearDown(self):
        self.folder.cleanup()

    def test_each_recording_s_words_by_its_identity_in_time_order(self):
        got = spans.recording_words(self.folder.name)
        self.assertEqual(sorted(got), [TAKE, OTHER], 'a words file naming no recording holds no recording\'s words')
        self.assertEqual([w['text'] for w in got[TAKE]], ['hips', 'drags,'])

    def test_the_program_answers_the_same_for_another_language(self):
        ran = subprocess.run([sys.executable, '-I', str(READER), 'recording-words'], input=json.dumps({'words_folder': self.folder.name}),
                             capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(ran.stdout), spans.recording_words(self.folder.name))

    def test_no_folder_is_no_words(self):
        self.assertEqual(spans.recording_words(None), {})


if __name__ == '__main__':
    unittest.main()
