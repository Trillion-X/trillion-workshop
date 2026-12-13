"""Execute the real video face-decision block with explicit detector/embedding doubles.

Real NumPy geometry and the real Pillow blur exercise pixel outcomes. This does not
load YuNet/SFace, establish recognition accuracy, or replace person-mask coverage.
The baseline override is for keeping the demonstrated old failure, never for a pass.
"""
import ast
import itertools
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
    helpers = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ('iou', 'blur', 'nms')]
    constants = [node for node in tree.body if isinstance(node, ast.Assign) and
                 any(isinstance(target, ast.Name) and target.id in ('KEEP_BLURRED_FRAMES', 'RECOGNIZE_EVERY', 'NMS_IOU')
                     for target in node.targets)]
    namespace = {'np': np, 'Image': Image, 'ImageFilter': ImageFilter}
    exec(compile(ast.Module(helpers + constants, []), str(source), 'exec'), namespace)
    return compile(ast.Module(loop.body[first:last], []), str(source), 'exec'), namespace


class FaceDecisions:
    def __init__(self, agreed=True, detection_dtype=float):
        self.code, self.namespace = real_decisions()
        self.detection_dtype = detection_dtype
        self.calls = []
        self.detections = []
        self.namespace.update(faces=self, tracks=[], frames=0, next_id=0, seen_ids=set(),
                              blurred_ids=set(), kept_ids=set(), match=.363,
                              agreed=np.array([[1., 0.]]) if agreed else np.zeros((0, 2)))
        y, x = np.indices((64, 64))
        checker = np.where((x + y) % 2, 240, 12).astype(np.uint8)
        self.original = np.repeat(checker[:, :, None], 3, axis=2)

    def find(self, frame):
        return np.array([box + [index] for index, (box, embedding) in enumerate(self.detections)],
                        dtype=self.detection_dtype)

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


class NmsFaceDecisions(FaceDecisions):
    """Explicit detection/embedding doubles using the real float32 NMS postprocessor."""
    def __init__(self):
        super().__init__(detection_dtype=np.float32)

    def find(self, frame):
        found = super().find(frame)
        if not len(found):
            return found
        # Keep input order through score ordering, like the actual detector's NMS call.
        scores = np.linspace(.95, .85, len(found), dtype=np.float32)
        return found[self.namespace['nms'](found[:, :4], scores, self.namespace['NMS_IOU'])]


class SameFrameFaceAgreement(unittest.TestCase):
    unknown = ([10, 10, 50, 50], [0., 1.])
    agreed = ([25, 10, 65, 50], [1., 0.])

    def run_faces(self, agreed=True):
        run = FaceDecisions(agreed=agreed)
        run.original = np.random.default_rng(9).integers(0, 256, (80, 128, 3), dtype=np.uint8)
        return run

    def assert_hidden(self, run, image, box):
        x1, y1, x2, y2 = box
        # Check the whole unknown box, not merely whether a neighboring blur touched some pixels.
        self.assertTrue(np.all(np.any(image[y1:y2, x1:x2] != run.original[y1:y2, x1:x2], axis=2)))

    def assert_current_tracks(self, run, count, kept):
        current = [track for track in run.namespace['tracks']
                   if track['seen'] == run.namespace['frames'] - 1]
        self.assertEqual(len(current), count)
        self.assertEqual(len({track['id'] for track in current}), count)
        self.assertEqual(sum(track['kept'] for track in current), kept)

    def test_unknown_and_agreed_overlap_keep_distinct_decisions_in_either_order(self):
        results = []
        for detections in ([self.unknown, self.agreed], [self.agreed, self.unknown]):
            with self.subTest(order=detections):
                run = self.run_faces()
                image = run.frame(detections)
                results.append(image)
                self.assert_hidden(run, image, self.unknown[0])
                self.assert_current_tracks(run, 2, 1)
                self.assertEqual(run.calls, [(0, 0), (0, 1)])
                # A matching face may be obscured where the unknown face's existing padded mask overlaps it.
                np.testing.assert_array_equal(image[10:50, 59:65], run.original[10:50, 59:65])
        np.testing.assert_array_equal(*results)

    def test_float32_faces_surviving_actual_nms_cannot_share_a_track(self):
        unknown = ([10, 10, 23, 50], [0., 1.])
        agreed = ([17, 10, 30, 50], [1., 0.])
        for detections in ([unknown, agreed], [agreed, unknown]):
            with self.subTest(order=detections):
                run = NmsFaceDecisions()
                boxes = np.array([face[0] for face in detections], dtype=np.float32)
                self.assertGreaterEqual(run.namespace['iou'](*boxes), .3)
                self.assertEqual(len(run.namespace['nms'](boxes, np.array([.95, .85], dtype=np.float32),
                                                         run.namespace['NMS_IOU'])), 2)
                image = run.frame(detections)
                self.assert_hidden(run, image, unknown[0])
                self.assert_current_tracks(run, 2, 1)
                self.assertEqual(run.calls, [(0, 0), (0, 1)])

    def test_existing_or_held_track_can_receive_only_one_current_detection(self):
        for misses in (0, 1, 6):
            for detections in ([self.unknown, self.agreed], [self.agreed, self.unknown]):
                with self.subTest(misses=misses, order=detections):
                    run = self.run_faces()
                    run.frame([self.agreed])
                    initial_id = run.namespace['tracks'][0]['id']
                    for _ in range(misses):
                        run.frame([])
                    image = run.frame(detections)
                    self.assert_hidden(run, image, self.unknown[0])
                    self.assert_current_tracks(run, 2, 1)
                    self.assertIn(initial_id, [track['id'] for track in run.namespace['tracks']])
                    ids = {track['id'] for track in run.namespace['tracks']}
                    image = run.frame(list(reversed(detections)))
                    self.assert_hidden(run, image, self.unknown[0])
                    self.assert_current_tracks(run, 2, 1)
                    self.assertEqual({track['id'] for track in run.namespace['tracks']}, ids)

    def test_three_overlapping_detections_keep_every_unknown_box_in_all_orders(self):
        second_unknown = ([40, 10, 80, 50], [0., 1.])
        for detections in itertools.permutations([self.unknown, self.agreed, second_unknown]):
            with self.subTest(order=detections):
                run = self.run_faces()
                image = run.frame(list(detections))
                self.assert_hidden(run, image, self.unknown[0])
                self.assert_hidden(run, image, second_unknown[0])
                self.assert_current_tracks(run, 3, 1)
                self.assertEqual(run.calls, [(0, 0), (0, 1), (0, 2)])

    def test_no_agreed_references_preserve_both_overlapping_masks_without_recognition(self):
        for detections in ([self.unknown, self.agreed], [self.agreed, self.unknown]):
            with self.subTest(order=detections):
                run = self.run_faces(agreed=False)
                image = run.frame(detections)
                self.assert_hidden(run, image, self.unknown[0])
                self.assert_hidden(run, image, self.agreed[0])
                self.assert_current_tracks(run, 2, 0)
                self.assertEqual(run.calls, [])

    def test_distinct_overlapping_tracks_keep_the_existing_bounded_missed_frame_masks(self):
        run = self.run_faces()
        run.frame([self.unknown, self.agreed])
        ids = {track['id'] for track in run.namespace['tracks']}
        self.assertEqual(len(ids), 2)
        for index in range(1, run.namespace['KEEP_BLURRED_FRAMES'] + 1):
            with self.subTest(missed_frame=index):
                image = run.frame([])
                self.assert_hidden(run, image, self.unknown[0])
                self.assert_hidden(run, image, self.agreed[0])
                self.assertEqual({track['id'] for track in run.namespace['tracks']}, ids)
                self.assertTrue(all(not track['kept'] for track in run.namespace['tracks']))
        self.assertEqual(run.calls, [(0, 0), (0, 1)])
        np.testing.assert_array_equal(run.frame([]), run.original)
        self.assertEqual(run.namespace['tracks'], [])
        run.frame([self.agreed, self.unknown])
        self.assert_current_tracks(run, 2, 1)
        self.assertTrue(ids.isdisjoint({track['id'] for track in run.namespace['tracks']}))


if __name__ == '__main__':
    unittest.main()
