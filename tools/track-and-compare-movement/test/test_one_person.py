"""fast_pose.OnePerson follows one body across frames handed in a few at a time, in source pixels, with each frame's own second."""
import os
import sys
import types
import unittest


class _Arr:
    def __init__(self, rows, shape):
        self.rows = rows
        self.shape = shape

    def cpu(self):
        return self

    def numpy(self):
        return self.rows


class _Result:
    def __init__(self, people):
        """people: list of (box (x1, y1, x2, y2), keypoint rows)."""
        self.keypoints = types.SimpleNamespace(data=_Arr([p[1] for p in people], (len(people), 17, 3)))
        self.boxes = types.SimpleNamespace(xyxy=_Arr([p[0] for p in people], (len(people), 4)))


def _person(x, height):
    return ((x, 0, x + 50, height), [[x + 1.0, 10.0, 0.9]] * 17)


class _Model:
    script = []

    def __init__(self, checkpoint):
        self.checkpoint = checkpoint

    def predict(self, images, **_):
        return [_Result(self.script.pop(0)) for _ in images]


sys.modules["ultralytics"] = types.SimpleNamespace(YOLO=_Model)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))
import fast_pose  # noqa: E402


class OnePersonTracks(unittest.TestCase):
    def test_largest_body_first_then_nearest_to_it_in_source_pixels(self):
        _Model.script = [[_person(0, 80), _person(300, 200)], [_person(10, 80), _person(305, 200)]]
        reader = fast_pose.OnePerson("w.pt", "cpu", 640, 10.0, sx=2.0, sy=2.0)
        frames = reader.read(["a", "b"], 5)
        self.assertEqual([f["i"] for f in frames], [5, 6])
        self.assertEqual([f["t"] for f in frames], [0.5, 0.6])
        self.assertEqual(frames[0]["kp"][0][0], 602.0)
        self.assertEqual(frames[1]["kp"][0][0], 612.0)

    def test_a_frame_with_nobody_is_left_out_and_the_next_keeps_the_same_body(self):
        _Model.script = [[_person(300, 200)], [], [_person(0, 90), _person(302, 200)]]
        reader = fast_pose.OnePerson("w.pt", "cpu", 640, 10.0)
        first = reader.read(["a", "b"], 0)
        second = reader.read(["c"], 2)
        self.assertEqual([f["i"] for f in first], [0])
        self.assertEqual(second[0]["kp"][0][0], 303.0)


if __name__ == "__main__":
    unittest.main()
