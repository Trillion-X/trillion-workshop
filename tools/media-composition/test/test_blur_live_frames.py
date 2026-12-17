"""blur-faces-not-agreed.py --frames: live frames, one per line, with the face models loaded once.

The detector and recognizer are doubles (this does not establish recognition accuracy); the real picture decisions, the
real Pillow blur and the real line protocol run. Checks: the models load once for every frame, the agreed prints are made
once per set of agreed pictures, a frame that fails answers its own error and the next frame is still answered, and a
face not agreed is blurred in the written frame while the rest of it is unchanged.
"""
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np
from PIL import Image

SOURCE = Path(__file__).resolve().parent.parent / 'do-work' / 'blur-faces-not-agreed.py'
FACE = [40, 40, 104, 104]


def load():
    spec = importlib.util.spec_from_file_location('blur_faces_not_agreed', SOURCE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Doubles:
    made = 0

    def __init__(self, detector, recognizer):
        Doubles.made += 1

    def find(self, rgb):
        return np.array([FACE + [0.9] + [0.0] * 10], dtype=np.float32)

    def print_of(self, rgb, face):
        return np.ones(128) / np.sqrt(128)


class PeopleDoubles:
    def __init__(self, model):
        pass

    def find(self, rgb):
        return np.array([[160.0, 20.0, 230.0, 150.0, 0.9]], dtype=np.float32)


class LiveFrames(unittest.TestCase):
    def test_models_load_once_a_failed_frame_answers_alone_and_faces_are_blurred(self):
        module = load()
        Doubles.made = 0
        with tempfile.TemporaryDirectory() as folder:
            frame = Path(folder) / 'frame.png'
            picture = np.zeros((160, 240, 3), dtype=np.uint8)
            picture[:, :, 0] = np.arange(240, dtype=np.uint8)[None, :]  # a gradient, so a blur changes it
            picture[60:80, 60:80] = 255
            picture[90:110, 180:200] = 255  # inside the person double, away from the face
            Image.fromarray(picture).save(frame)
            asks = [{'picture': str(frame), 'out': str(Path(folder) / f'out-{at}.png')} for at in range(3)]
            asks[1]['picture'] = str(Path(folder) / 'missing.png')
            lines = io.StringIO(''.join(json.dumps(ask) + '\n' for ask in asks))
            said = io.StringIO()
            prints = mock.Mock(wraps=lambda faces, paths: (np.zeros((0, 128)), []))
            with mock.patch.object(module, "Faces", Doubles), mock.patch.object(module, "People", PeopleDoubles), mock.patch.object(module, 'agreed_prints', prints), \
                    mock.patch.object(sys, 'stdin', lines), mock.patch.object(sys, 'stdout', said):
                module.main_frames()
            answers = [json.loads(line) for line in said.getvalue().splitlines()]
            self.assertEqual(Doubles.made, 1)
            self.assertEqual(prints.call_count, 1)
            self.assertEqual(len(answers), 3)
            self.assertIn('error', answers[1])
            for answer in (answers[0], answers[2]):
                self.assertEqual((answer['result']['faces'], answer['result']['blurred'], answer['result']['kept']), (1, 1, 0))
                self.assertGreaterEqual(answer['result']['ms'], 0)
                self.assertEqual((answer['result']['people'], answer['result']['people_blurred']), (1, 1))
            written = np.asarray(Image.open(Path(folder) / 'out-2.png').convert('RGB'))
            self.assertFalse(np.array_equal(written[60:80, 60:80], picture[60:80, 60:80]))
            self.assertFalse(np.array_equal(written[90:110, 180:200], picture[90:110, 180:200]))
            self.assertTrue(np.array_equal(written[:, 126:140], picture[:, 126:140]))


if __name__ == '__main__':
    unittest.main()
