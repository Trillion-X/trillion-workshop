"""Execute the real video face-decision block with explicit detector/embedding doubles.

Real NumPy geometry and the real Pillow blur exercise pixel outcomes. This does not
load YuNet/SFace, establish recognition accuracy, or replace person-mask coverage.
The baseline override is for keeping the demonstrated old failure, never for a pass.
"""
import ast
import os
from pathlib import Path
import unittest

import numpy as np
from PIL import Image, ImageFilter


SOURCE = Path(os.environ.get('MASK_FACE_SOURCE', Path(__file__).resolve().parent.parent /
                             'do-work/blur-faces-not-agreed.py'))
BOX = [16, 16, 48, 48]


def real_decisions(source=SOURCE):
    tree = ast.parse(source.read_text())
    main = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'main')
    loop = next(node for node in ast.walk(main) if isinstance(node, ast.While) and
                any(isinstance(child, ast.For) and ast.unparse(child.iter) == 'faces.find(frame)'
                    for child in node.body))
    first = next(i for i, node in enumerate(loop.body) if isinstance(node, ast.For)
                 and ast.unparse(node.iter) == 'faces.find(frame)')
    last = next(i for i, node in enumerate(loop.body) if isinstance(node, ast.Assign)
                and any(isinstance(target, ast.Name) and target.id == 'masked_people'
                        for target in node.targets))
    helpers = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ('iou', 'blur')]
    constants = [node for node in tree.body if isinstance(node, ast.Assign) and
                 any(isinstance(target, ast.Name) and target.id in ('KEEP_BLURRED_FRAMES', 'RECOGNIZE_EVERY')
                     for target in node.targets)]
    namespace = {'np': np, 'Image': Image, 'ImageFilter': ImageFilter}
    exec(compile(ast.Module(helpers + constants, []), str(source), 'exec'), namespace)
    return compile(ast.Module(loop.body[first:last], []), str(source), 'exec'), namespace


class FaceDecisions:
    def __init__(self, agreed=True):
        self.code, self.namespace = real_decisions()
        self.calls = []
        self.detections = []
        self.namespace.update(faces=self, tracks=[], frames=0, next_id=0, seen_ids=set(),
                              blurred_ids=set(), kept_ids=set(), match=.363,
                              agreed=np.array([[1., 0.]]) if agreed else np.zeros((0, 2)))
        y, x = np.indices((64, 64))
        checker = np.where((x + y) % 2, 240, 12).astype(np.uint8)
        self.original = np.repeat(checker[:, :, None], 3, axis=2)

    def find(self, frame):
        return np.array([box + [index] for index, (box, embedding) in enumerate(self.detections)], dtype=float)

    def print_of(self, frame, face):
        index = int(face[4])
        self.calls.append((self.namespace['frames'], index))
        return np.array(self.detections[index][1], dtype=float)

    def frame(self, detections):
        self.detections = detections
        image = self.original.copy()
        self.namespace['frame'] = image
        exec(self.code, self.namespace)
        self.namespace['frames'] += 1
        return image

    def is_hidden(self, image, box=BOX):
        x1, y1, x2, y2 = box
        return not np.array_equal(image[y1:y2, x1:x2], self.original[y1:y2, x1:x2])


class FreshFaceAgreement(unittest.TestCase):
    def test_unknown_person_never_inherits_the_prior_person_at_the_same_position(self):
        run = FaceDecisions()
        self.assertFalse(run.is_hidden(run.frame([(BOX, [1., 0.])])))
        visible = [not run.is_hidden(run.frame([(BOX, [0., 1.])])) for _ in range(15)]
        self.assertEqual(sum(visible), 0, 'a prior face match exposed unknown replacement frames')
        self.assertEqual(run.calls, [(i, 0) for i in range(16)])

    def test_a_freshly_matching_person_remains_visible_on_every_frame(self):
        run = FaceDecisions()
        for index in range(16):
            with self.subTest(frame=index):
                np.testing.assert_array_equal(run.frame([(BOX, [1., 0.])]), run.original)

    def test_a_new_positive_match_is_used_immediately_after_an_unknown_face(self):
        run = FaceDecisions()
        self.assertTrue(run.is_hidden(run.frame([(BOX, [0., 1.])])))
        self.assertFalse(run.is_hidden(run.frame([(BOX, [1., 0.])])))
        self.assertTrue(run.is_hidden(run.frame([(BOX, [0., 1.])])))

    def test_missing_detection_cannot_extend_an_old_positive_match(self):
        run = FaceDecisions()
        self.assertFalse(run.is_hidden(run.frame([(BOX, [1., 0.])])))
        hold = run.namespace['KEEP_BLURRED_FRAMES']
        for index in range(1, hold + 1):
            with self.subTest(frame=index):
                self.assertTrue(run.is_hidden(run.frame([])), 'a missed frame retained old agreement')
        self.assertEqual(run.calls, [(0, 0)])
        # Preserve the existing bounded stale-box lifetime, not a claim of full undetected-person coverage.
        run.frame([])
        self.assertEqual(run.namespace['tracks'], [])

    def test_fresh_detection_after_a_miss_can_restore_the_actual_positive_match(self):
        run = FaceDecisions()
        self.assertFalse(run.is_hidden(run.frame([(BOX, [1., 0.])])))
        self.assertTrue(run.is_hidden(run.frame([])))
        self.assertFalse(run.is_hidden(run.frame([(BOX, [1., 0.])])))

    def test_no_agreed_references_blurs_without_recognition_calls(self):
        run = FaceDecisions(agreed=False)
        for _ in range(4):
            self.assertTrue(run.is_hidden(run.frame([(BOX, [1., 0.])])))
        self.assertEqual(run.calls, [])

    def test_below_threshold_and_nonfinite_evidence_cannot_keep_an_old_match(self):
        for embedding in ([.362, .932], [float('nan'), 0.]):
            with self.subTest(embedding=embedding):
                run = FaceDecisions()
                self.assertFalse(run.is_hidden(run.frame([(BOX, [1., 0.])])))
                self.assertTrue(run.is_hidden(run.frame([(BOX, embedding)])))

    def test_two_separate_faces_keep_separate_current_decisions(self):
        first, second = [4, 16, 24, 48], [40, 16, 60, 48]
        run = FaceDecisions()
        image = run.frame([(first, [1., 0.]), (second, [0., 1.])])
        self.assertFalse(run.is_hidden(image, first))
        self.assertTrue(run.is_hidden(image, second))
        image = run.frame([(first, [0., 1.]), (second, [1., 0.])])
        self.assertTrue(run.is_hidden(image, first))
        self.assertFalse(run.is_hidden(image, second))

    def test_pixels_outside_the_existing_padded_blur_remain_exact(self):
        run = FaceDecisions()
        image = run.frame([(BOX, [0., 1.])])
        changed = np.any(image != run.original, axis=2)
        self.assertTrue(changed.any())
        allowed = np.zeros((64, 64), dtype=bool)
        allowed[9:54, 9:54] = True
        self.assertFalse(np.any(changed & ~allowed))


if __name__ == '__main__':
    unittest.main()
