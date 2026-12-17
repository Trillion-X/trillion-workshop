"""Execute the real video and still-picture decisions with explicit detector/embedding doubles.

Real NumPy geometry and the real Pillow blur exercise pixel outcomes. This does not
load YuNet/SFace, establish recognition accuracy, or replace person-mask coverage.
The baseline override is for keeping the demonstrated old failure, never for a pass.
"""
import ast
import contextlib
import io
import itertools
import json
import os
from pathlib import Path
import sys
import tempfile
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
    helpers = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ('iou', 'blur', 'nms', 'people_to_blur')]
    constants = [node for node in tree.body if isinstance(node, ast.Assign) and
                 any(isinstance(target, ast.Name) and target.id in ('KEEP_BLURRED_FRAMES', 'RECOGNIZE_EVERY', 'NMS_IOU', 'SAME_FACE_IOU')
                     for target in node.targets)]
    namespace = {'np': np, 'Image': Image, 'ImageFilter': ImageFilter}
    exec(compile(ast.Module(helpers + constants, []), str(source), 'exec'), namespace)
    return compile(ast.Module(loop.body[first:last], []), str(source), 'exec'), namespace


class SeenPeople:
    """The person detector double: the people the test says the frame holds."""
    def __init__(self, owner):
        self.owner = owner

    def find(self, frame):
        return self.owner.seen_people


class FaceDecisions:
    def __init__(self, agreed=True, detection_dtype=float):
        self.code, self.namespace = real_decisions()
        self.detection_dtype = detection_dtype
        self.calls = []
        self.detections = []
        self.seen_people = np.zeros((0, 5))
        self.namespace.update(people=SeenPeople(self), ghosts=[], people_blurred=0)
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


def real_finder(source=SOURCE):
    """Use the production whole-frame/tile finder, with only raw detector output replaced."""
    tree = ast.parse(source.read_text())
    helpers = [node for node in tree.body if
               (isinstance(node, ast.ClassDef) and node.name == 'Faces') or
               (isinstance(node, ast.FunctionDef) and node.name in ('starts', 'nms', 'similarity'))]
    constants = [node for node in tree.body if isinstance(node, ast.Assign) and
                 any(isinstance(target, ast.Name) and target.id in ('NMS_IOU', 'SAME_FACE_IOU', 'TEMPLATE') for target in node.targets)]
    namespace = {'np': np, 'Image': Image}
    exec(compile(ast.Module(helpers + constants, []), str(source), 'exec'), namespace)
    found = namespace['Faces'].__new__(namespace['Faces'])
    found.tile, found.stride = 128, 96
    return found


def face_row(box, score, landmarks=None):
    if landmarks is None:
        x1, y1, x2, y2 = box
        landmarks = np.array([[.3, .35], [.7, .35], [.5, .55], [.35, .75], [.65, .75]])
        landmarks = landmarks * [x2 - x1, y2 - y1] + [x1, y1]
    return np.array([*box, score, *np.asarray(landmarks).reshape(-1)], dtype=np.float32)


class FoundFaceDecisions(FaceDecisions):
    """Real find/NMS/track/blur, explicit raw detection and recognition doubles; no neural accuracy claim."""
    def __init__(self, agreed=True):
        super().__init__(agreed=agreed)
        self.finder = real_finder()
        self.finder.detect = lambda rgb: np.array([row for row, _ in self.detections],
                                                  dtype=np.float32).reshape(-1, 15)
        self.found = []
        y, x = np.indices((84, 96))
        self.original = np.stack([(x + y) % 2 * 255, (x // 2 + y) % 2 * 255,
                                  (x + y // 2) % 2 * 255], axis=2).astype(np.uint8)

    def find(self, frame):
        found = self.finder.find(frame)
        self.found.append(found.copy())
        return found

    def print_of(self, frame, face):
        # The real recognizer uses the alignment landmarks, not the detection's score or box.
        matches = [(i, embedding) for i, (row, embedding) in enumerate(self.detections)
                   if np.array_equal(row[5:15], face[5:15], equal_nan=True)]
        if not matches:
            raise AssertionError('the finder changed the recognition input')
        first, embedding = matches[0]
        for _, duplicate in matches[1:]:
            np.testing.assert_array_equal(embedding, duplicate)
        np.testing.assert_array_equal(frame, self.original)
        self.calls.append((self.namespace['frames'], first))
        return np.array(embedding, dtype=float)


class PreRecognitionFaceOverlap(unittest.TestCase):
    approved_box, unknown_box = [16, 16, 56, 56], [28, 16, 68, 56]

    def assert_unknown_covered(self, run, image):
        changed = np.any(image != run.original, axis=2)
        self.assertEqual(int(changed[16:56, 28:68].sum()), 1600)
        self.assertEqual(int(changed[16:56, 56:68].sum()), 480)
        # Existing blur padding does not reach this part of the agreed face.
        np.testing.assert_array_equal(image[16:56, 16:20], run.original[16:56, 16:20])

    def test_distinct_overlap_survives_both_score_orders_ties_and_detection_orders(self):
        images = []
        for scores in ((.95, .85), (.85, .95), (.9, .9)):
            rows = [(face_row(self.approved_box, scores[0]), [1., 0.]),
                    (face_row(self.unknown_box, scores[1]), [0., 1.])]
            for ordered in (rows, list(reversed(rows))):
                with self.subTest(scores=scores, reversed=ordered is not rows):
                    run = FoundFaceDecisions()
                    image = run.frame(ordered)
                    self.assert_unknown_covered(run, image)
                    self.assertEqual(len(run.found[-1]), 2)
                    self.assertEqual(len(run.calls), 2)
                    self.assertEqual(len(run.namespace['tracks']), 2)
                    self.assertEqual(sum(t['kept'] for t in run.namespace['tracks']), 1)
                    images.append(image)
        for image in images[1:]:
            np.testing.assert_array_equal(image, images[0])

    def test_one_face_found_twice_with_slightly_different_alignment_gets_one_decision(self):
        # YuNet's neighbouring candidates and its whole-frame and tile passes never agree to the last bit: the same face
        # with its landmarks a pixel apart, or its box a few pixels larger, is still one face and one recognition. Two
        # decisions for it would blur it on the frames where the weaker duplicate failed to match an agreed face.
        for name, change in (('landmark', lambda row: row.__setitem__(5, row[5] + 1)),
                             ('box and landmarks', lambda row: (row.__setitem__(slice(0, 4), [15, 15, 57, 57]),
                                                                row.__setitem__(slice(5, 15), row[5:15] + 2)))):
            with self.subTest(duplicate=name):
                approved = face_row(self.approved_box, .95)
                duplicate = face_row(self.approved_box, .85)
                change(duplicate)
                run = FoundFaceDecisions()
                image = run.frame([(approved, [1., 0.]), (duplicate, [0., 1.])])
                self.assertEqual(len(run.found[-1]), 1)
                self.assertEqual(len(run.calls), 1)
                np.testing.assert_array_equal(image, run.original)

    def test_exact_duplicate_is_filtered_for_agreed_and_unknown_faces(self):
        for embedding in ([1., 0.], [0., 1.]):
            rows = [(face_row(self.approved_box, score), embedding) for score in (.95, .85, .7)]
            with self.subTest(embedding=embedding):
                run = FoundFaceDecisions()
                image = run.frame(rows)
                control = FoundFaceDecisions()
                expected = control.frame(rows[:1])
                np.testing.assert_array_equal(image, expected)
                self.assertEqual(len(run.found[-1]), 1)
                self.assertEqual(len(run.calls), 1)
                self.assertEqual(len(run.namespace['tracks']), 1)

    def test_same_alignment_gives_the_real_recognizer_identical_picture_bytes(self):
        first = face_row([12, 12, 64, 64], .95)
        second = face_row([16, 16, 56, 56], .85, first[5:15])
        finder = real_finder()
        pictures = []
        class Recognizer:
            def run(self, names, inputs):
                pictures.append(inputs['data'].copy())
                return [np.array([[1., 0.]], dtype=np.float32)]
        finder.recognizer = Recognizer()
        image = FoundFaceDecisions().original
        finder.print_of(image, first)
        finder.print_of(image, second)
        self.assertEqual(pictures[0].shape, (1, 3, 112, 112))
        np.testing.assert_array_equal(*pictures)

    def test_same_alignment_only_discards_a_box_whose_blur_is_fully_covered(self):
        outer = face_row([12, 12, 64, 64], .95)
        inner = face_row([16, 16, 56, 56], .85, outer[5:15])
        for scores, expected_count in (((.95, .85), 1), ((.85, .95), 2)):
            with self.subTest(scores=scores):
                outer[4], inner[4] = scores
                run = FoundFaceDecisions()
                image = run.frame([(outer, [0., 1.]), (inner, [0., 1.])])
                control = FoundFaceDecisions()
                expected = control.frame([(outer, [0., 1.])])
                # Even when the smaller high-score box is retained first, none of the larger mask can be lost.
                changed = np.any(image != run.original, axis=2)
                expected_changed = np.any(expected != control.original, axis=2)
                self.assertTrue(np.all(changed[expected_changed]))
                self.assertEqual(len(run.found[-1]), expected_count)

    def test_the_same_box_with_any_other_alignment_is_one_face_not_two(self):
        # The box says it is one face however the landmarks differ, down to the last float32 bit; no landmark distance is judged.
        first = face_row(self.approved_box, .95)
        for delta in (np.float32(1), np.spacing(first[5])):
            with self.subTest(delta=float(delta)):
                second = first.copy()
                second[4] = .85
                second[5] += delta
                finder = real_finder()
                finder.detect = lambda rgb: np.array([first, second])
                found = finder.find(np.zeros((84, 96, 3), dtype=np.uint8))
                np.testing.assert_array_equal(found, [first])

    def test_nonfinite_alignment_is_never_evidence_to_discard_another_candidate(self):
        for value in (float('nan'), float('inf'), -float('inf')):
            with self.subTest(value=value):
                first = face_row(self.approved_box, .95)
                first[5] = value
                second = first.copy()
                second[4] = .85
                finder = real_finder()
                finder.detect = lambda rgb: np.array([first, second])
                self.assertEqual(len(finder.find(np.zeros((84, 96, 3), dtype=np.uint8))), 2)

    def test_tiled_and_whole_frame_duplicates_share_global_alignment_without_losing_a_person(self):
        approved = face_row(self.approved_box, .95)
        unknown = face_row(self.unknown_box, .85)
        outputs = [np.array([approved, unknown]), np.array([approved]), np.empty((0, 15)),
                   np.empty((0, 15)), np.array([unknown])]
        # The last tile starts at x=32,y=20; detector coordinates are local to it.
        outputs[-1][:, [0, 2] + list(range(5, 15, 2))] -= 32
        outputs[-1][:, [1, 3] + list(range(6, 15, 2))] -= 20
        finder = real_finder()
        finder.tile, finder.stride = 64, 48
        calls = []
        def detect(rgb):
            calls.append(rgb.shape)
            return outputs[len(calls) - 1].copy()
        finder.detect = detect
        found = finder.find(np.zeros((84, 96, 3), dtype=np.uint8))
        self.assertEqual(len(calls), 5)
        self.assertEqual(len(found), 2)
        np.testing.assert_array_equal(found, [approved, unknown])

    def test_duplicate_batches_still_filter_to_each_distinct_alignment(self):
        first = face_row(self.approved_box, .95)
        second = face_row(self.unknown_box, .85)
        raw = np.repeat(np.array([first, second]), 60, axis=0)
        finder = real_finder()
        finder.detect = lambda rgb: raw.copy()
        found = finder.find(np.zeros((84, 96, 3), dtype=np.uint8))
        self.assertEqual(len(found), 2)
        np.testing.assert_array_equal(found, [first, second])

    def test_held_track_and_new_overlapping_candidate_keep_independent_current_decisions(self):
        approved = (face_row(self.approved_box, .95), [1., 0.])
        unknown = (face_row(self.unknown_box, .85), [0., 1.])
        for misses in (0, 1, 6):
            for order in ((approved, unknown), (unknown, approved)):
                with self.subTest(misses=misses, order=order):
                    run = FoundFaceDecisions()
                    run.frame([approved])
                    for _ in range(misses):
                        run.frame([])
                    image = run.frame(order)
                    self.assert_unknown_covered(run, image)
                    current = [t for t in run.namespace['tracks'] if t['seen'] == run.namespace['frames'] - 1]
                    self.assertEqual(len(current), 2)
                    self.assertEqual(sum(t['kept'] for t in current), 1)
                    image = run.frame(list(reversed(order)))
                    self.assert_unknown_covered(run, image)

    def test_greedy_overlap_chains_keep_all_distinct_faces_in_every_order(self):
        for scores in ((.95, .85, .75), (.75, .95, .85), (.85, .75, .95), (.9, .9, .9)):
            rows = [(face_row(self.approved_box, scores[0]), [1., 0.]),
                    (face_row(self.unknown_box, scores[1]), [0., 1.]),
                    (face_row([40, 16, 80, 56], scores[2]), [0., 1.])]
            for ordered in itertools.permutations(rows):
                with self.subTest(scores=scores, order=[row[0][0] for row in ordered]):
                    run = FoundFaceDecisions()
                    image = run.frame(ordered)
                    self.assertEqual(len(run.found[-1]), 3)
                    self.assertEqual(len(run.namespace['tracks']), 3)
                    self.assertEqual(sum(t['kept'] for t in run.namespace['tracks']), 1)
                    for box in (self.unknown_box, [40, 16, 80, 56]):
                        x1, y1, x2, y2 = box
                        self.assertTrue(np.all(np.any(image[y1:y2, x1:x2] != run.original[y1:y2, x1:x2], axis=2)))

    def test_empty_frames_and_no_agreed_references_keep_existing_behavior(self):
        run = FoundFaceDecisions(agreed=False)
        np.testing.assert_array_equal(run.frame([]), run.original)
        image = run.frame([(face_row(self.approved_box, .95), [1., 0.]),
                           (face_row(self.unknown_box, .85), [0., 1.])])
        self.assertEqual(len(run.found[-1]), 2)
        self.assertEqual(run.calls, [])
        for box in (self.approved_box, self.unknown_box):
            x1, y1, x2, y2 = box
            self.assertTrue(np.all(np.any(image[y1:y2, x1:x2] != run.original[y1:y2, x1:x2], axis=2)))


class PictureDecisions:
    """Actual still caller, finder, alignment, blur and PNG I/O; only neural outputs/references are doubles."""
    def __init__(self, detections, agreed=True, altered_embedding=(1., 0.)):
        tree = ast.parse(SOURCE.read_text())
        nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef)
                 and node.name in ('blur', 'blur_one_picture', 'main_picture', 'people_to_blur')]
        self.namespace = {'np': np, 'Image': Image, 'ImageFilter': ImageFilter,
                          'os': os, 'json': json, 'sys': sys}
        exec(compile(ast.Module(nodes, []), str(SOURCE), 'exec'), self.namespace)
        self.original = np.random.default_rng(9).integers(0, 256, (84, 96, 3), dtype=np.uint8)
        self.seen_people = np.zeros((0, 5))  # no person box: these still tests are about faces
        self.finder = real_finder()
        rows = np.array([row for row, _ in detections], dtype=np.float32).reshape(-1, 15)
        self.finder.detect = lambda rgb: rows.copy()
        self.found = self.finder.find(self.original)
        aligned = []

        class Capture:
            def run(self, names, inputs):
                aligned.append(inputs['data'].copy())
                return [np.array([[1., 0.]], dtype=np.float32)]

        self.finder.recognizer = Capture()
        pristine = {}
        for row, embedding in detections:
            self.finder.print_of(self.original, row)
            key = aligned[-1].tobytes()
            if key in pristine:
                np.testing.assert_array_equal(pristine[key], embedding)
            pristine[key] = embedding
        self.calls = []
        calls = self.calls

        class ByteDependentRecognizer:
            def run(self, names, inputs):
                # Deliberately different output on mutated alignment bytes exposes the caller's data boundary.
                # This is not a prediction of SFace's real response to a blurred face.
                key = inputs['data'].tobytes()
                calls.append({'pristine': key in pristine, 'input': inputs['data'].copy()})
                return [np.array([pristine.get(key, altered_embedding)], dtype=np.float32)]

        self.finder.recognizer = ByteDependentRecognizer()
        self.namespace.update(Faces=lambda *_: self.finder, People=lambda *_: SeenPeople(self),
                              MODELS={'detector': 'explicit-double', 'recognizer': 'explicit-double', 'people': 'explicit-double'},
                              agreed_prints=lambda *_: (np.array([[1., 0.]]) if agreed else np.zeros((0, 2)), []))
        self.agreed = agreed

    def run(self, **asked):
        with tempfile.TemporaryDirectory(prefix='still-face-source-') as folder:
            source, output = Path(folder) / 'source.png', Path(folder) / 'output.png'
            Image.fromarray(self.original).save(source)
            source_bytes = source.read_bytes()
            request = {'picture': str(source), 'out': str(output),
                       'agreed': ['explicit-reference'] if self.agreed else [], **asked}
            previous = sys.stdin
            printed = io.StringIO()
            try:
                sys.stdin = io.StringIO(json.dumps(request))
                with contextlib.redirect_stdout(printed):
                    self.namespace['main_picture']()
            finally:
                sys.stdin = previous
            self.result = json.loads(printed.getvalue())['result']
            self.source_unchanged = source.read_bytes() == source_bytes
            self.output = np.asarray(Image.open(output).convert('RGB')).copy()
        return self.output

    def expected(self, unknown_boxes=(), whole=False):
        image = self.original.copy()
        for box in unknown_boxes:
            self.namespace['blur'](image, box)
        if whole:
            self.namespace['blur'](image, [0, 0, image.shape[1], image.shape[0]])
        return image


class PristineStillFaceRecognition(unittest.TestCase):
    first_box = [16, 16, 56, 56]

    def assert_pristine(self, run, count):
        self.assertEqual(len(run.calls), count)
        self.assertTrue(all(call['pristine'] for call in run.calls),
                        'a face was recognized from pixels changed by an earlier blur')
        self.assertTrue(run.source_unchanged)
        self.assertEqual((run.result['width'], run.result['height']), (96, 84))

    def test_every_overlapping_unknown_face_uses_pristine_aligned_pixels(self):
        for gap in (26, 12):
            with self.subTest(gap=gap):
                second = [16 + gap, 16, 56 + gap, 56]
                run = PictureDecisions([(face_row(self.first_box, .95), [0., 1.]),
                                        (face_row(second, .85), [0., 1.])])
                image = run.run()
                self.assert_pristine(run, 2)
                self.assertEqual((run.result['faces'], run.result['kept'], run.result['blurred']), (2, 0, 2))
                np.testing.assert_array_equal(image, run.expected([self.first_box, second]))
                # This tail is outside the first padded mask. It cannot remain exposed after a false match.
                self.assertTrue(np.all(np.any(image[16:56, 64:56 + gap] !=
                                               run.original[16:56, 64:56 + gap], axis=2)))

    def test_mixed_faces_keep_current_decisions_in_both_detection_and_score_orders(self):
        for gap in (26, 12):
            unknown_box = [16 + gap, 16, 56 + gap, 56]
            for scores in ((.95, .85), (.85, .95), (.9, .9)):
                rows = [(face_row(self.first_box, scores[0]), [1., 0.]),
                        (face_row(unknown_box, scores[1]), [0., 1.])]
                for ordered in (rows, list(reversed(rows))):
                    with self.subTest(gap=gap, scores=scores, reversed=ordered is not rows):
                        run = PictureDecisions(ordered)
                        image = run.run()
                        self.assert_pristine(run, 2)
                        self.assertEqual((run.result['kept'], run.result['blurred']), (1, 1))
                        np.testing.assert_array_equal(image, run.expected([unknown_box]))
                        np.testing.assert_array_equal(image[16:56, 16:20], run.original[16:56, 16:20])

    def test_an_earlier_blur_cannot_replace_a_later_positive_match_with_unknown(self):
        for gap in (26, 12):
            with self.subTest(gap=gap):
                second = [16 + gap, 16, 56 + gap, 56]
                run = PictureDecisions([(face_row(self.first_box, .95), [0., 1.]),
                                        (face_row(second, .85), [1., 0.])], altered_embedding=(0., 1.))
                image = run.run()
                self.assert_pristine(run, 2)
                self.assertEqual((run.result['kept'], run.result['blurred']), (1, 1))
                np.testing.assert_array_equal(image, run.expected([self.first_box]))
                np.testing.assert_array_equal(image[16:56, 64:56 + gap], run.original[16:56, 64:56 + gap])

    def test_three_overlapping_faces_use_pristine_inputs_in_every_recognition_order(self):
        faces = [(self.first_box, [0., 1.]), ([28, 16, 68, 56], [1., 0.]),
                 ([40, 16, 80, 56], [0., 1.])]
        for ordered in itertools.permutations(faces):
            with self.subTest(order=[box for box, _ in ordered]):
                detections = [(face_row(box, score), embedding)
                              for (box, embedding), score in zip(ordered, (.95, .85, .75))]
                run = PictureDecisions(detections)
                image = run.run()
                self.assert_pristine(run, 3)
                self.assertEqual((run.result['faces'], run.result['kept'], run.result['blurred']), (3, 1, 2))
                np.testing.assert_array_equal(image, run.expected([box for box, embedding in ordered
                                                                   if embedding == [0., 1.]]))

    def test_no_agreed_references_still_blurs_all_faces_without_recognition_calls(self):
        boxes = [self.first_box, [28, 16, 68, 56]]
        run = PictureDecisions([(face_row(box, score), [1., 0.])
                                for box, score in zip(boxes, (.95, .85))], agreed=False)
        image = run.run()
        self.assert_pristine(run, 0)
        self.assertEqual((run.result['agreed_faces'], run.result['kept'], run.result['blurred']), (0, 0, 2))
        np.testing.assert_array_equal(image, run.expected(boxes))

    def test_empty_and_all_agreed_pictures_keep_exact_pixels(self):
        rows = [(face_row(self.first_box, .95), [1., 0.]),
                (face_row([28, 16, 68, 56], .85), [1., 0.])]
        for detections in ([], rows):
            with self.subTest(faces=len(detections)):
                run = PictureDecisions(detections)
                image = run.run()
                self.assert_pristine(run, len(detections))
                self.assertEqual((run.result['kept'], run.result['blurred']), (len(detections), 0))
                self.assertEqual(run.result['blurred_spans'], [])
                np.testing.assert_array_equal(image, run.original)

    def test_unknown_person_span_is_applied_after_fresh_face_decisions(self):
        run = PictureDecisions([(face_row(self.first_box, .95), [1., 0.]),
                                (face_row([28, 16, 68, 56], .85), [1., 0.])])
        image = run.run(unknown_spans=[[0, 0]])
        self.assert_pristine(run, 2)
        self.assertEqual((run.result['kept'], run.result['blurred']), (2, 0))
        self.assertEqual(run.result['unknown_spans'], [[0, 0]])
        self.assertEqual(run.result['blurred_spans'], [[0, 0]])
        np.testing.assert_array_equal(image, run.expected(whole=True))

    def test_exact_duplicate_filter_keeps_existing_still_mask_and_agreement(self):
        for embedding in ([1., 0.], [0., 1.]):
            with self.subTest(embedding=embedding):
                run = PictureDecisions([(face_row(self.first_box, score), embedding)
                                        for score in (.95, .85, .7)])
                image = run.run()
                self.assert_pristine(run, 1)
                self.assertEqual(run.result['faces'], 1)
                expected_blurred = int(embedding == [0., 1.])
                self.assertEqual((run.result['kept'], run.result['blurred']),
                                 (1 - expected_blurred, expected_blurred))
                np.testing.assert_array_equal(image, run.expected([self.first_box] if expected_blurred else []))

    def test_below_threshold_and_nonfinite_matches_remain_unknown_in_stills(self):
        for embedding, match in (([.362, .932], .363), ([float('nan'), 0.], .363),
                                 ([.7, .7141428], .8)):
            with self.subTest(embedding=embedding, match=match):
                run = PictureDecisions([(face_row(self.first_box, .95), embedding),
                                        (face_row([28, 16, 68, 56], .85), embedding)])
                image = run.run(match=match)
                self.assert_pristine(run, 2)
                self.assertEqual((run.result['kept'], run.result['blurred']), (0, 2))
                np.testing.assert_array_equal(image, run.expected([self.first_box, [28, 16, 68, 56]]))


if __name__ == '__main__':
    unittest.main()
