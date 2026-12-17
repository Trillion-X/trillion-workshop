"""blur-faces-not-agreed.py: every person who is not an agreed face is blurred, found by body and not by face.

The person detector's raw output and the face finder are doubles (this does not establish detection accuracy; the
before/after stills of real recordings do). The real box arithmetic, the real person decision, the real Pillow blur and the
real picture protocol run. Checks: a model box in the 640 letterbox maps back to the picture's own pixels; a person with no
face found (turned away, hooded) is blurred whole; a person with an agreed face inside is left shown; an agreed face stays
shown even where another person's box covers it; nothing outside a blurred box changes.
"""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np
from PIL import Image

SOURCE = Path(__file__).resolve().parent.parent / 'do-work' / 'blur-faces-not-agreed.py'


def load():
    spec = importlib.util.spec_from_file_location('blur_faces_not_agreed', SOURCE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class RawSession:
    """The model's output for one picture: 84 rows (4 box rows, 80 class scores) by 8400 cells, with the given persons in it."""
    def __init__(self, persons):
        self.persons = persons

    def get_inputs(self):
        return [type('Input', (), {'name': 'images'})()]

    def run(self, names, feed):
        assert feed['images'].shape == (1, 3, 640, 640)
        out = np.zeros((84, 8400), dtype=np.float32)
        for cell, (cx, cy, w, h, score) in enumerate(self.persons):
            out[:5, cell] = [cx, cy, w, h, score]
        return [out[None]]


class PeopleDoubles:
    def __init__(self, boxes):
        self.boxes = np.array(boxes, dtype=np.float32).reshape(-1, 5)

    def find(self, rgb):
        return self.boxes


class FaceDoubles:
    def __init__(self, rows, agreed_face_rows):
        self.rows = np.array(rows, dtype=np.float32).reshape(-1, 15)
        self.agreed = {tuple(row[:4]) for row in agreed_face_rows}

    def find(self, rgb):
        return self.rows

    def print_of(self, rgb, face):
        return np.array([1.0, 0.0]) if tuple(face[:4]) in self.agreed else np.array([0.0, 1.0])


class BlurPeople(unittest.TestCase):
    def test_a_model_box_maps_back_to_the_pictures_own_pixels(self):
        module = load()
        people = module.People.__new__(module.People)
        people.session, people.input, people.score = RawSession([(160, 160, 40, 80, 0.9), (400, 400, 40, 40, 0.1)]), 'images', 0.2
        found = people.detect(np.zeros((320, 1280, 3), dtype=np.uint8))  # 1280 wide: the model sees it at half size
        self.assertEqual(found.shape, (1, 5))  # the 0.1 score is below person_score
        np.testing.assert_allclose(found[0], [280, 240, 360, 320, 0.9], atol=1e-3)

    def test_only_a_person_with_no_agreed_face_inside_is_blurred(self):
        module = load()
        boxes = [[10, 10, 60, 100, .9], [100, 10, 150, 100, .9]]
        agreed = [[20, 12, 40, 30]]
        self.assertEqual([list(b) for b in module.people_to_blur(np.array(boxes, dtype=np.float32), agreed)], [[100, 10, 150, 100]])
        self.assertEqual(len(module.people_to_blur(np.array(boxes, dtype=np.float32), [])), 2)

    def picture(self, folder):
        rng = np.random.default_rng(7)
        picture = rng.integers(0, 255, (200, 300, 3), dtype=np.uint8)
        source = Path(folder) / 'in.png'
        Image.fromarray(picture).save(source)
        return picture, source

    def run_picture(self, module, source, folder, faces, people):
        out = Path(folder) / 'out.png'
        result = module.blur_one_picture(faces, people, np.array([[1.0, 0.0]]), [], 0.363,
                                         {'picture': str(source)}, str(out))
        return result, np.asarray(Image.open(out).convert('RGB'))

    def test_a_turned_away_person_with_no_face_found_is_blurred_whole_and_the_rest_is_unchanged(self):
        module = load()
        with tempfile.TemporaryDirectory() as folder:
            picture, source = self.picture(folder)
            result, written = self.run_picture(module, source, folder, FaceDoubles([], []), PeopleDoubles([[200, 20, 260, 180, .8]]))
            self.assertEqual((result['faces'], result['people'], result['people_blurred']), (0, 1, 1))
            self.assertEqual(result['blurred_spans'], [[0, 0]])
            self.assertGreater(np.abs(written[20:180, 200:260].astype(int) - picture[20:180, 200:260]).mean(), 20)
            np.testing.assert_array_equal(written[:, :170], picture[:, :170])  # the blur reaches a fifth past the box, no further

    def test_an_agreed_person_stays_shown_and_so_does_an_agreed_face_inside_another_persons_box(self):
        module = load()
        with tempfile.TemporaryDirectory() as folder:
            picture, source = self.picture(folder)
            face = [30, 20, 60, 50]
            row = face + [.9] + [0.0] * 10
            # the agreed person (face inside) and an unknown person whose box also covers the agreed face
            people = PeopleDoubles([[20, 15, 90, 190, .9], [10, 10, 120, 195, .8]])
            result, written = self.run_picture(module, source, folder, FaceDoubles([row], [row]), people)
            self.assertEqual((result['faces'], result['kept'], result['blurred']), (1, 1, 0))
            self.assertEqual(result['people'], 2)
            self.assertEqual(result['people_blurred'], 0)  # both boxes hold the agreed face's centre
            np.testing.assert_array_equal(written, picture)

    def test_an_unknown_person_overlapping_an_agreed_face_is_blurred_but_the_agreed_face_is_not(self):
        module = load()
        with tempfile.TemporaryDirectory() as folder:
            picture, source = self.picture(folder)
            face = [30, 20, 60, 50]
            row = face + [.9] + [0.0] * 10
            people = PeopleDoubles([[25, 80, 130, 195, .8]])  # does not hold the face's centre, but its blur reaches the face's row band
            result, written = self.run_picture(module, source, folder, FaceDoubles([row], [row]), people)
            self.assertEqual((result['people'], result['people_blurred']), (1, 1))
            np.testing.assert_array_equal(written[20:50, 30:60], picture[20:50, 30:60])
            self.assertGreater(np.abs(written[100:190, 30:120].astype(int) - picture[100:190, 30:120]).mean(), 20)


class HoldPeopleInTheVideoLoop(unittest.TestCase):
    """The real video loop's decisions (extracted from main by test_blur_fresh_face_agreement.real_decisions) with a person
    double: a person with no face is blurred, one missed for a frame stays blurred for the same few frames a face does, and a
    person who is then seen with an agreed face is shown at once."""
    BOX = [16, 16, 48, 48]
    PERSON = [10, 8, 54, 60, .9]

    def run_loop(self):
        from test_blur_fresh_face_agreement import FaceDecisions
        return FaceDecisions()

    def hidden(self, run, box=PERSON[:4]):
        x1, y1, x2, y2 = box
        return not np.array_equal(run.last[y1:y2, x1:x2], run.original[y1:y2, x1:x2])

    def step(self, run, people, detections=()):
        run.seen_people = np.array(people, dtype=np.float32).reshape(-1, 5)
        run.last = run.frame(list(detections))
        return run.last

    def test_a_person_with_no_face_is_blurred_and_held_through_missed_frames_then_released(self):
        run = self.run_loop()
        self.step(run, [self.PERSON])
        self.assertTrue(self.hidden(run))
        hold = run.namespace['KEEP_BLURRED_FRAMES']
        for _ in range(hold):
            self.step(run, [])
            self.assertTrue(self.hidden(run), 'a person missed for one frame was shown')
        self.step(run, [])
        self.assertFalse(self.hidden(run))
        self.assertEqual(run.namespace['ghosts'], [])

    def test_a_person_seen_with_an_agreed_face_is_shown_at_once_and_the_held_box_is_dropped(self):
        run = self.run_loop()
        self.step(run, [self.PERSON])
        self.assertTrue(self.hidden(run))
        self.step(run, [self.PERSON], [(self.BOX, [1., 0.])])
        np.testing.assert_array_equal(run.last, run.original)
        self.assertEqual(run.namespace['ghosts'], [])

    def test_the_agreed_face_stays_shown_and_the_rest_of_an_overlapping_unknown_person_is_blurred(self):
        run = self.run_loop()
        unknown = [34, 0, 64, 64, .8]  # its centre is not in the agreed face, its blur margin reaches it
        self.step(run, [unknown], [(self.BOX, [1., 0.])])
        x1, y1, x2, y2 = self.BOX
        np.testing.assert_array_equal(run.last[y1:y2, x1:x2], run.original[y1:y2, x1:x2])
        self.assertTrue(self.hidden(run, [52, 10, 64, 60]))


if __name__ == '__main__':
    unittest.main()
