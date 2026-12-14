"""The model-free pieces of animate_a_character.py: every source frame is made exactly once, segments are 4k+1 and
fit the model, the crop stays inside the frame on the model's grid, and COCO-17 joints become the OpenPose drawing.

Run: <tool env>/bin/python -m unittest discover -s tools/animate-a-character-from-a-reference-video/test   (no model, no torch needed)
"""
import os
import sys

import tempfile
import hashlib
import json
from unittest.mock import patch
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "do-work"))

import animate_a_character as a  # noqa: E402


class CharacterTransformTests(unittest.TestCase):
    def test_model_loaders_require_local_directories_and_offline_weights(self):
        from unittest.mock import Mock
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            weights = root / "weights"
            shared = root / "shared"
            weights.mkdir()
            shared.mkdir()
            for part in ("vae", "text_encoder", "tokenizer"):
                (shared / part).mkdir()
            with self.assertRaisesRegex(a.Refusal, "existing local directory"):
                a.local_model_folder(root / "missing", "model_dir")
            with self.assertRaisesRegex(a.Refusal, "existing local directory"):
                a.depth_pictures([], root / "missing", "cpu")
            vae, pipeline, encoder, tokenizer = Mock(), Mock(), Mock(), Mock()
            processor, depth = Mock(), Mock()
            modules = {
                "torch": SimpleNamespace(float32="float32", bfloat16="bf16"),
                "diffusers": SimpleNamespace(AutoencoderKLWan=vae, WanVACEPipeline=pipeline),
                "transformers": SimpleNamespace(UMT5EncoderModel=encoder, AutoTokenizer=tokenizer,
                                                AutoImageProcessor=processor,
                                                AutoModelForDepthEstimation=depth),
                "numpy": Mock(),
            }
            with patch.dict(sys.modules, modules):
                a.load_pipeline(weights, "cpu", shared)
                a.depth_pictures([], weights, "cpu")
            for loader in (vae, pipeline, encoder, tokenizer, processor, depth):
                loader.from_pretrained.assert_called_once()
                self.assertIs(loader.from_pretrained.call_args.kwargs["local_files_only"], True)
                self.assertTrue(Path(loader.from_pretrained.call_args.args[0]).is_dir())

    def test_missing_local_depth_model_refuses_before_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            weights = root / "weights"
            weights.mkdir()
            work = root / "work"
            with self.assertRaisesRegex(a.Refusal, "depth_model_dir must be an existing local directory"):
                a.run({"source_video": str(root / "missing.mp4"), "work": str(work),
                       "out": str(root / "out.mp4"), "model_dir": str(weights),
                       "depth_model_dir": str(root / "absent"), "settings": {"control": "depth"}})
            self.assertFalse(work.exists())

    def test_person_mask_must_match_source_frame_dimensions(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            Image.new("L", (20, 30), 255).save(folder / "person-00000.png")
            self.assertEqual(a.read_person_mask(folder, 0, (20, 30)).size, (20, 30))
            with self.assertRaisesRegex(a.Refusal, "has size"):
                a.read_person_mask(folder, 0, (30, 20))

    def test_person_mask_missing_or_corrupt_frame_refuses(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            with self.assertRaisesRegex(a.Refusal, "frame 1 is missing or unreadable"):
                a.read_person_mask(folder, 1, (20, 30))
            (folder / "person-00001.png").write_bytes(b"not a PNG")
            with self.assertRaisesRegex(a.Refusal, "frame 1 is missing or unreadable"):
                a.read_person_mask(folder, 1, (20, 30))

    def test_crop_includes_foreground_beyond_pose_box_in_both_modes(self):
        from PIL import Image, ImageDraw
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            size = (100, 100)
            pose_boxes = [(35, 35, 60, 60)] * 2
            for i, rect in enumerate([(2, 8, 53, 90), (44, 10, 98, 94)]):
                mask = Image.new("L", size)
                ImageDraw.Draw(mask).rectangle(rect, fill=255)
                mask.save(root / f"person-{i:05d}.png")
            self.assertEqual(a.mask_crop_boxes(pose_boxes, None, size), pose_boxes)
            enlarged = a.mask_crop_boxes(pose_boxes, root, size)
            self.assertEqual(enlarged, [(2, 8, 60, 91), (35, 10, 99, 95)])
            for mode in ("fixed", "follow"):
                windows = a.crop_windows(enlarged, *size, 480 * 480, mode)
                for i, window in enumerate(windows):
                    mask = a.read_person_mask(root, i, size)
                    a.check_mask_inside_window(mask, i, window)
                    with self.assertRaisesRegex(a.Refusal, "extends outside"):
                        a.check_mask_inside_window(mask, i, (35, 35, 25, 25))

    def test_empty_foreground_mask_refuses_before_crop_or_model(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for value in (0, 127):
                Image.new("L", (20, 30), value).save(root / "person-00000.png")
                with self.assertRaisesRegex(a.Refusal, "no foreground pixels"):
                    a.mask_crop_boxes([(1, 2, 15, 20)], root, (20, 30))

    def test_neutral_background_composite_is_independent_of_source_pixels(self):
        from PIL import Image
        first = Image.new("RGB", (20, 20), (255, 0, 0))
        second = Image.new("RGB", (20, 20), (0, 255, 0))
        generated = Image.new("RGB", (8, 8), (0, 0, 255))
        mask = Image.new("L", (8, 8), 127)
        window = (4, 4, 8, 8)
        left = a.composite_character(first, generated, mask, window, 2, "neutral")
        right = a.composite_character(second, generated, mask, window, 2, "neutral")
        self.assertEqual(left.tobytes(), right.tobytes())
        self.assertEqual(left.size, first.size)
        self.assertEqual(left.getpixel((0, 0)), a.NEUTRAL_BACKGROUND)
        self.assertNotEqual(left.getpixel((8, 8)), a.NEUTRAL_BACKGROUND)
        self.assertEqual(a.background_canvas(first, "neutral").tobytes(),
                         a.background_canvas(second, "neutral").tobytes())

    def test_default_background_keeps_existing_compositor_behavior(self):
        from PIL import Image
        first = Image.new("RGB", (20, 20), (255, 0, 0))
        generated = Image.new("RGB", (8, 8), (0, 0, 255))
        mask = Image.new("L", (8, 8), 255)
        self.assertEqual(a.DEFAULTS["background_mode"], "source")
        output = a.composite_character(first, generated, mask, (4, 4, 8, 8), 0, "source")
        self.assertEqual(output.getpixel((0, 0)), (255, 0, 0))
        self.assertEqual(output.getpixel((8, 8)), (0, 0, 255))
        self.assertEqual(first.getpixel((8, 8)), (255, 0, 0))

    def test_original_foreground_remains_opaque_despite_resizing_and_feather(self):
        from PIL import Image, ImageDraw
        # A narrow foreground feature can disappear entirely on the model grid.
        red = Image.new("RGB", (40, 40), (255, 0, 0))
        green = Image.new("RGB", (40, 40), (0, 255, 0))
        generated = Image.new("RGB", (2, 2), (0, 0, 255))
        model_mask = Image.new("L", (2, 2), 0)
        foreground = Image.new("L", (20, 20), 0)
        ImageDraw.Draw(foreground).line((5, 2, 5, 17), fill=255)
        window = (10, 10, 20, 20)
        for feather in (0, 4):
            first = a.composite_character(red, generated, model_mask, window, feather, "source", foreground)
            second = a.composite_character(green, generated, model_mask, window, feather, "source", foreground)
            for y in range(12, 28):
                self.assertEqual(first.getpixel((15, y)), (0, 0, 255))
                self.assertEqual(second.getpixel((15, y)), (0, 0, 255))
            self.assertEqual(first.getpixel((16, 20)), (255, 0, 0))
            self.assertEqual(second.getpixel((16, 20)), (0, 255, 0))

    def test_pose_control_cannot_resample_measured_foreground_rgb(self):
        from PIL import Image, ImageDraw
        mask = Image.new("L", (60, 40), 0)
        ImageDraw.Draw(mask).line((19, 2, 19, 37), fill=255)
        first = Image.new("RGB", mask.size, (60, 80, 100))
        second = first.copy()
        first.paste((255, 0, 0), mask=mask)
        second.paste((0, 255, 0), mask=mask)
        for size in ((7, 5), (60, 40), (120, 80)):
            with self.subTest(size=size):
                self.assertNotEqual(first.resize(size, Image.LANCZOS).tobytes(),
                                    second.resize(size, Image.LANCZOS).tobytes())
                left = a.prepare_control_crop(first, size, mask, "source", "pose")
                right = a.prepare_control_crop(second, size, mask, "source", "pose")
                self.assertEqual(left.tobytes(), right.tobytes())
                self.assertEqual(left.size, size)
                self.assertEqual(a.prepare_control_crop(first, size, None, "source", "pose").tobytes(),
                                 first.resize(size, Image.LANCZOS).tobytes())
                self.assertEqual(a.prepare_control_crop(first, size, mask, "source", "depth").tobytes(),
                                 first.resize(size, Image.LANCZOS).tobytes())
        self.assertEqual(first.getpixel((19, 3)), (255, 0, 0))

    def test_neutral_control_crop_and_mismatched_mask(self):
        from PIL import Image
        crop = Image.new("RGB", (20, 20), (255, 0, 0))
        self.assertEqual(a.prepare_control_crop(crop, (8, 8), None, "neutral", "pose").getpixel((0, 0)),
                         a.NEUTRAL_BACKGROUND)
        with self.assertRaisesRegex(a.Refusal, "does not match the control crop"):
            a.prepare_control_crop(crop, (8, 8), Image.new("L", (19, 20)), "source", "pose")

    def test_original_foreground_must_match_composite_crop(self):
        from PIL import Image
        with self.assertRaisesRegex(a.Refusal, "does not match"):
            a.composite_character(Image.new("RGB", (40, 40)), Image.new("RGB", (2, 2)),
                                  Image.new("L", (2, 2)), (10, 10, 20, 20), 4, "source",
                                  Image.new("L", (19, 20)))

    def test_invalid_or_depth_based_neutral_background_refuses_before_work(self):
        for settings, why in [
            ({"background_mode": "unknown"}, "background_mode must be"),
            ({"background_mode": "neutral", "control": "depth"}, "requires pose-only"),
            ({"background_mode": "neutral", "control": "depth_pose"}, "requires pose-only"),
        ]:
            request = {"source_video": "missing.mp4", "work": "missing", "out": "missing.mp4", "settings": settings}
            with self.subTest(settings=settings), self.assertRaisesRegex(a.Refusal, why):
                a.run(request)

    def test_every_frame_made_once_in_model_sized_segments(self):
        for frames, length, overlap in [(96, 81, 8), (96, 97, 8), (81, 81, 8), (21, 21, 4), (200, 81, 8), (5, 81, 2), (82, 81, 8), (150, 49, 12)]:
            with self.subTest(frames=frames, length=length, overlap=overlap):
                plan = a.segment_plan(frames, length, overlap)
                made = []
                for start, seg, keep in plan:
                    assert (seg - 1) % 4 == 0 and 5 <= seg <= length
                    assert start >= 0 and start + seg <= frames
                    assert 0 <= keep < seg
                    assert made == [] or keep >= 1  # a later segment always carries made frames into its start
                    assert made[start:start + keep] == list(range(start, start + keep))
                    made.extend(range(start + keep, start + seg))
                assert made == list(range(frames))

    def test_short_clip_with_large_overlap_still_makes_progress(self):
        self.assertEqual(a.segment_plan(6, 21, 8), [(0, 5, 0), (1, 5, 4)])
        self.assertEqual(a.segment_plan(10, 21, 12), [(0, 9, 0), (1, 9, 8)])

    def test_segment_progress_and_coverage_for_short_and_long_clips(self):
        for frames in range(5, 121):
            for length in range(9, 50, 4):
                for overlap in range(1, length - 4):
                    made = 0
                    for start, count, keep in a.segment_plan(frames, length, overlap):
                        self.assertGreaterEqual(start, 0)
                        self.assertLessEqual(start + count, frames)
                        self.assertEqual((count - 1) % 4, 0)
                        self.assertTrue(5 <= count <= length)
                        self.assertTrue(0 <= keep < count)
                        self.assertEqual(start + keep, made)
                        if made:
                            self.assertGreaterEqual(keep, 1)
                        made = start + count
                    self.assertEqual(made, frames)

    def test_the_forehand_clip_is_two_segments(self):
        assert a.segment_plan(96, 81, 8) == [(0, 81, 0), (71, 25, 10)]

    def test_bad_segment_sizes_are_refused(self):
        for length in (80, 3):
            with self.assertRaises(a.Refusal):
                a.segment_plan(96, length, 4)
        with self.assertRaises(a.Refusal):
            a.segment_plan(4, 81, 2)

    def test_model_grid_keeps_shape_on_multiples_of_16(self):
        w, h = a.model_grid(700, 820, 480 * 480)
        assert w % 16 == 0 and h % 16 == 0
        assert abs(w / h - 700 / 820) < 0.05
        assert abs(w * h - 480 * 480) / (480 * 480) < 0.1

    def test_crop_window_holds_the_box_and_stays_in_frame(self):
        x, y, w, h = a.crop_window((900, 1500, 1200, 2100), 1080, 1920, 0.85)
        assert x >= 0 and y >= 0 and x + w <= 1080 and y + h <= 1920
        assert abs(w / h - 0.85) < 0.01
        x, y, w, h = a.crop_window((300, 700, 900, 1450), 1080, 1920, 0.8)
        assert x <= 300 and y <= 700 and x + w >= 900 and y + h >= 1450

    def test_fixed_crop_rounds_outward_and_holds_all_visible_pixels(self):
        import math
        cases = [
            [(10.6, 20.6, 50.4, 60.4)],
            [(-10.4, 90.5, 285.3, 590.8), (780.2, 1300.4, 1090.4, 1930.3)],
            [(3.9, 100.2, 1079.7, 1700.1)],
            [(100.9, 100.9, 401.1, 401.1), (110.4, 120.6, 410.6, 420.4)],
        ]
        for boxes in cases:
            with self.subTest(boxes=boxes):
                windows = a.crop_windows(boxes, 1080, 1920, 480 * 480, "fixed")
                self.assertEqual(len(set(windows)), 1)
                for (x, y, w, h), box in zip(windows, boxes):
                    self.assertTrue(0 <= x < x + w <= 1080)
                    self.assertTrue(0 <= y < y + h <= 1920)
                    self.assertLessEqual(x, max(0, math.floor(box[0])))
                    self.assertLessEqual(y, max(0, math.floor(box[1])))
                    self.assertGreaterEqual(x + w, min(1080, math.ceil(box[2])))
                    self.assertGreaterEqual(y + h, min(1920, math.ceil(box[3])))

    def test_openpose_points_neck_and_unseen_joints(self):
        kp = [[10.0 * i, 20.0 * i, 0.9] for i in range(17)]
        kp[0][2] = 0.1  # the nose unseen
        pts = a.openpose_points(kp, 0.3)
        assert pts[0] is None
        assert pts[1] == ((kp[5][0] + kp[6][0]) / 2, (kp[5][1] + kp[6][1]) / 2)
        assert pts[2] == (kp[6][0], kp[6][1]) and pts[5] == (kp[5][0], kp[5][1])  # right shoulder, left shoulder
        assert len(pts) == 18

    def test_person_box_grows_by_body_heights(self):
        kp = [[100.0, 100.0 + 10 * i, 0.9] for i in range(17)]
        x0, y0, x1, y1 = a.person_box(kp, 0.3, 0.5)
        assert (y0, y1) == (100 - 80, 260 + 80)
        assert a.person_box([[0, 0, 0.0]] * 17, 0.3, 0.5) is None

    def test_follow_windows_are_one_size_inside_the_frame_and_hold_each_box(self):
        boxes = [(100 + 20 * i, 700, 400 + 20 * i, 1400) for i in range(30)]
        wins = a.crop_windows(boxes, 1080, 1920, 480 * 480, "follow", 3)
        assert len({(w, h) for _, _, w, h in wins}) == 1
        for (x, y, w, h), b in zip(wins, boxes):
            assert 0 <= x and 0 <= y and x + w <= 1080 and y + h <= 1920
            assert x <= b[0] and x + w >= b[2]
            assert y <= b[1] and y + h >= b[3]
        fixed = a.crop_windows(boxes, 1080, 1920, 480 * 480, "fixed")
        assert len(set(fixed)) == 1 and fixed[0][2] > wins[0][2]

    def test_parts_missing_from_the_model_folder_are_read_from_components_dir(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            big, small = tmp_path / "14B", tmp_path / "1.3B"
            (big / "transformer").mkdir(parents=True)
            for name in ("vae", "text_encoder", "tokenizer"):
                (small / name).mkdir(parents=True)
            assert a.component_folder(big, small, "transformer") == (big, "transformer")
            assert a.component_folder(big, small, "vae") == (small, "vae")
            assert a.component_folder(small, None, "vae") == (small, "vae")
            with self.assertRaises(a.Refusal):
                a.component_folder(big, tmp_path / "empty", "vae")

    def test_control_is_checked_before_any_work(self):
        for settings, request_extra, why in [({'control': 'edges'}, {}, 'control must be'), ({'control': 'depth'}, {}, 'needs depth_model_dir'), ({'control': 'depth_pose'}, {}, 'needs depth_model_dir')]:
            with self.subTest(settings=settings), tempfile.TemporaryDirectory() as directory:
                tmp_path = Path(directory)
                request = {"source_video": str(tmp_path / "missing.mp4"), "pose_track": "x", "reference_image": "x",
                           "model_dir": "x", "work": str(tmp_path), "out": str(tmp_path / "o.mp4"), "settings": settings,
                           **request_extra}
                with self.assertRaisesRegex(a.Refusal, why):
                    a.run(request)

    def test_the_jointed_mannequin_is_darker_at_each_joint(self):
        import make_a_mannequin_picture as m
        plain, jointed = m.draw(256, 416, 150), m.draw(256, 416, 150, joints=True)
        x, y = m.JOINTS["l_knee"]
        side = min(256, 416 * 0.62)
        at = (int((256 - side) / 2 + x * side), int(y * 416))
        assert sum(jointed.getpixel(at)) < sum(plain.getpixel(at)) - 60

    def test_follow_crop_never_clips_visible_region_when_smoothing_lags(self):
        for boxes in [[(100, 100, 400, 600), (650, 300, 950, 800), (100, 100, 400, 600)], [(-10.4, 90.5, 285.3, 590.8), (780.2, 1300.4, 1090.4, 1930.3)]]:
            with self.subTest(boxes=boxes):
                wins = a.crop_windows(boxes, 1080, 1920, 480 * 480, "follow", 6)
                assert len({(w, h) for _, _, w, h in wins}) == 1
                for (x, y, w, h), b in zip(wins, boxes):
                    assert 0 <= x and 0 <= y and x + w <= 1080 and y + h <= 1920
                    assert x <= max(0, b[0]) and x + w >= min(1080, b[2])
                    assert y <= max(0, b[1]) and y + h >= min(1920, b[3])

    def test_the_face_gives_the_head_a_front_and_the_side_cue_darkens_only_the_left_limbs(self):
        import make_a_mannequin_picture as m
        w, h = 256, 416
        side = min(w, h * 0.62)

        def at(name):
            return int((w - side) / 2 + m.JOINTS[name][0] * side), int(m.JOINTS[name][1] * h)

        def mid(a_, b_):
            return tuple((p + q) // 2 for p, q in zip(at(a_), at(b_)))

        plain, faced = m.draw(w, h, 150), m.draw(w, h, 150, face=True)
        eye = (at("head")[0] - int(0.028 * side), at("head")[1])
        assert sum(faced.getpixel(eye)) < sum(plain.getpixel(eye)) - 60      # an eye socket
        cued = m.draw(w, h, 150, side_cue=True)
        assert sum(cued.getpixel(mid("r_hip", "r_knee"))) < sum(plain.getpixel(mid("r_hip", "r_knee"))) - 60
        assert cued.getpixel(mid("l_hip", "l_knee")) == plain.getpixel(mid("l_hip", "l_knee"))

    def test_pose_opacity_blends_the_skeleton_over_the_depth(self):
        from PIL import Image
        grey = Image.new("RGB", (64, 64), (100, 100, 100))
        kp = [[0, 0, 0]] * 17
        kp[5], kp[7] = [10, 32, 1], [54, 32, 1]  # left shoulder to left elbow, a horizontal limb
        pts = a.openpose_points(kp, 0.3)
        full, faint = a.pose_over(grey, pts, (0, 0), (1, 1), 4, 1.0), a.pose_over(grey, pts, (0, 0), (1, 1), 4, 0.4)
        assert full.getpixel((32, 32)) != (100, 100, 100)
        for f, g in zip(full.getpixel((32, 32)), faint.getpixel((32, 32))):
            assert abs(g - (100 + 0.4 * (f - 100))) <= 1
        assert a.pose_over(grey, pts, (0, 0), (1, 1), 4, 0.0).getpixel((32, 32)) == (100, 100, 100)

    def test_source_pose_binding_and_no_overwrite_before_decoding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, pose, reference, model, out = (root / name for name in
                ("source.mp4", "pose.json", "reference.png", "model", "result.mp4"))
            source.write_bytes(b"source video fixture")
            reference.write_bytes(b"reference fixture")
            model.mkdir()
            request = {"source_video": str(source), "pose_track": str(pose),
                       "reference_image": str(reference), "model_dir": str(model),
                       "work": str(root / "work"), "out": str(out)}
            digest = "blake2b:" + hashlib.blake2b(source.read_bytes(), digest_size=32).hexdigest()
            good = {"schema": "pose.keypoints.v1", "video": {"content_digest": digest},
                    "persons": [{"track_id": 1, "frames": []}]}
            for invalid in ({}, {**good, "schema": "wrong"}, {**good, "video": {}},
                            {**good, "video": {"content_digest": "blake2b:" + "0" * 64}}):
                with self.subTest(invalid=invalid), patch.object(a, "probe") as probe:
                    pose.write_text(json.dumps(invalid))
                    with self.assertRaisesRegex(a.Refusal, "not bound"):
                        a.run(request)
                    probe.assert_not_called()
            pose.write_text(json.dumps(good))
            self.assertEqual(a.read_bound_pose(source, pose), good)
            with patch.object(a, "probe", side_effect=RuntimeError("reached probe")):
                with self.assertRaisesRegex(RuntimeError, "reached probe"):
                    a.run(request)
            out.write_bytes(b"existing derivative")
            with patch.object(a, "probe") as probe:
                with self.assertRaisesRegex(a.Refusal, "output already exists"):
                    a.run(request)
                with self.assertRaisesRegex(a.Refusal, "output already exists"):
                    a.run({**request, "out": str(source)})
                probe.assert_not_called()
            self.assertEqual(out.read_bytes(), b"existing derivative")
            self.assertEqual(source.read_bytes(), b"source video fixture")
            self.assertFalse((root / "work").exists())

    def test_encode_never_overwrites_an_output_that_appears_during_generation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out = root / "result.mp4"

            def encode_fixture(argv, **kwargs):
                self.assertNotEqual(Path(argv[-1]), out)
                Path(argv[-1]).write_bytes(b"new derivative")
                a.made_from_of(argv[-1]).write_text("encoder receipt")
                out.write_bytes(b"concurrent derivative")

            with patch.object(a.subprocess, "run", side_effect=encode_fixture):
                with self.assertRaisesRegex(a.Refusal, "output already exists"):
                    a.encode(root, "24/1", out)
            self.assertEqual(out.read_bytes(), b"concurrent derivative")
            self.assertEqual(list(root.glob(".character-*")), [])
            out.unlink()
            def successful_encode(argv, **kw):
                Path(argv[-1]).write_bytes(b"new derivative")
                a.made_from_of(argv[-1]).write_text("encoder receipt")
            with patch.object(a.subprocess, "run", side_effect=successful_encode):
                a.encode(root, "24/1", out)
            self.assertEqual(out.read_bytes(), b"new derivative")
            self.assertEqual(a.made_from_of(out).read_text(), "encoder receipt")
            self.assertEqual(list(root.glob(".character-*")), [])

    def test_actual_encoded_frame_grid_and_variable_rate_refusal(self):
        import subprocess
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, variable, shifted = (root / name for name in
                                         ("source.mp4", "variable.mp4", "shifted.mp4"))
            common = ["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                      "testsrc2=size=64x48:rate=24:duration=0.5"]
            subprocess.run(common + ["-c:v", "libx264", "-pix_fmt", "yuv420p",
                                     str(source)], check=True)
            source_meta = a.probe(source)
            grid = a.checked_frame_grid(source, source_meta)
            self.assertEqual(grid["frames"], 12)
            self.assertEqual(a.check_encoded_grid(source, grid, source_meta),
                             (source_meta, 0.0))
            # Drop an interior frame without resetting the timestamp grid.
            subprocess.run(common + ["-vf", "select=not(eq(n\\,3))",
                                      "-fps_mode", "vfr", "-c:v", "libx264",
                                      "-pix_fmt", "yuv420p", str(variable)], check=True)
            with self.assertRaisesRegex(a.Refusal, "frame timing|frame grid"):
                a.checked_frame_grid(variable, a.probe(variable))
            # A different rate is never accepted merely because frame counts agree.
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                            "testsrc2=size=64x48:rate=25", "-frames:v", "12",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(shifted)],
                           check=True)
            self.assertEqual(a.probe(shifted)[3], source_meta[3])
            with self.assertRaisesRegex(a.Refusal, "output metadata"):
                a.check_encoded_grid(shifted, grid, source_meta)

    def test_source_stream_inventory_refuses_ambiguous_video_but_accepts_audio(self):
        import subprocess
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            multi, single = root / "multiple.mp4", root / "single.mp4"
            first = ["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                     "testsrc2=size=64x48:rate=24:duration=0.5"]
            subprocess.run(first + ["-f", "lavfi", "-i",
                                    "testsrc2=size=128x96:rate=24:duration=0.5",
                                    "-map", "0:v", "-map", "1:v", "-c:v", "libx264",
                                    "-pix_fmt", "yuv420p", str(multi)], check=True)
            with self.assertRaisesRegex(a.Refusal, "exactly one video stream"):
                a.require_single_source_video(multi)
            subprocess.run(first + ["-f", "lavfi", "-i", "sine=frequency=440:duration=0.5",
                                    "-c:v", "libx264", "-c:a", "aac", "-shortest",
                                    "-pix_fmt", "yuv420p", str(single)], check=True)
            a.require_single_source_video(single)
            # Even the lower-level decoder explicitly selects the probed first video.
            frames = a.decode(multi, root / "decoded")
            a.check_decoded_frames(frames, (64, 48), 12)

    def test_existing_generated_workspace_is_never_erased(self):
        for name in ("source-frames", "control", "out-frames"):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                work = Path(directory) / "work"
                existing = work / name
                existing.mkdir(parents=True)
                proof = existing / "00001.png"
                proof.write_bytes(b"prior evidence")
                with self.assertRaisesRegex(a.Refusal, "choose a fresh work folder"):
                    a.reserve_output_frame_folders(work)
                self.assertEqual(proof.read_bytes(), b"prior evidence")
                self.assertEqual(list(work.iterdir()), [existing])
                with patch.object(a.subprocess, "run") as runner:
                    with self.assertRaisesRegex(a.Refusal, "choose a fresh work folder"):
                        a.decode("source.mp4", existing)
                    runner.assert_not_called()
                self.assertEqual(proof.read_bytes(), b"prior evidence")

    def test_fresh_workspace_reservation_refuses_reuse_and_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            work = root / "work"
            a.reserve_output_frame_folders(work)
            self.assertTrue((work / "control").is_dir())
            self.assertTrue((work / "out-frames").is_dir())
            a.fresh_frame_folder(work / "source-frames")
            with self.assertRaisesRegex(a.Refusal, "choose a fresh work folder"):
                a.reserve_output_frame_folders(work)
            other = root / "other"
            other.mkdir()
            (other / "control").symlink_to(root / "missing", target_is_directory=True)
            with self.assertRaisesRegex(a.Refusal, "choose a fresh work folder"):
                a.reserve_output_frame_folders(other)
            self.assertTrue((other / "control").is_symlink())
            self.assertFalse((other / "out-frames").exists())

    def test_model_segment_requires_the_exact_picture_grid(self):
        from PIL import Image
        pictures = [Image.new("RGB", (64, 48)) for _ in range(5)]
        a.check_model_segment(pictures, 2, 5, (64, 48))
        with self.assertRaisesRegex(a.Refusal, "segment 2 returned 4 frames"):
            a.check_model_segment(pictures[:-1], 2, 5, (64, 48))
        for bad in (None, Image.new("RGB", (48, 64)), Image.new("L", (64, 48)),
                    Image.new("RGBA", (64, 48))):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(a.Refusal, "segment 2 frame 3 must be an RGB picture"):
                    a.check_model_segment(pictures[:3] + [bad] + pictures[4:], 2, 5, (64, 48))

    def test_decoded_frame_grid_refuses_wrong_size_count_and_unreadable(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as directory:
            first, second = (Path(directory) / name for name in ("1.png", "2.png"))
            Image.new("RGB", (64, 48)).save(first)
            Image.new("RGB", (64, 48)).save(second)
            a.check_decoded_frames([first, second], (64, 48), 2)
            with self.assertRaisesRegex(a.Refusal, "decoded 1 frames"):
                a.check_decoded_frames([first], (64, 48), 2)
            Image.new("RGB", (48, 64)).save(second)
            with self.assertRaisesRegex(a.Refusal, "frame 1 has size"):
                a.check_decoded_frames([first, second], (64, 48), 2)
            second.write_bytes(b"not a picture")
            with self.assertRaisesRegex(a.Refusal, "frame 1 is unreadable"):
                a.check_decoded_frames([first, second], (64, 48), 2)

    def test_character_output_rejects_audio_even_on_exact_frame_grid(self):
        import subprocess
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory) / "candidate.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                            "testsrc2=size=64x48:rate=24:duration=0.5",
                            "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                            "-shortest", str(candidate)], check=True)
            meta = a.probe(candidate)
            grid = a.checked_frame_grid(candidate, meta)
            self.assertEqual(grid["frames"], 12)
            with self.assertRaisesRegex(a.Refusal, "no audio or other streams"):
                a.check_encoded_grid(candidate, grid, meta)

    def test_character_output_refuses_unreadable_stream_inventory(self):
        with patch.object(a.subprocess, "run") as runner:
            runner.return_value.stdout = "{}"
            with self.assertRaisesRegex(a.Refusal, "cannot verify output stream inventory"):
                a.check_encoded_grid("candidate.mp4", {}, (64, 48, "24/1", 5))

    def test_source_pose_grid_refuses_missing_duplicate_and_retimed_frames(self):
        from copy import deepcopy
        sys.path.insert(0, str(Path(a.__file__).resolve().parent.parent.parent /
                               "track-and-compare-movement" / "read-data"))
        from pose_schema import COCO

        grid = {"frames": 5, "fps": 24000 / 1001, "width": 64, "height": 48}
        track = {"schema": "pose.keypoints.v1", "keypoint_names": COCO,
                 "video": {"frames": 5, "fps": 23.976, "width": 64, "height": 48},
                 "persons": [{"track_id": 1, "frames": [
                     {"i": i, "t": round(i / grid["fps"], 4), "kp": [[1, 2, 1]] * 17}
                     for i in range(5)]}]}
        self.assertEqual(a.checked_pose_frames(track, track["persons"][0], grid),
                         track["persons"][0]["frames"])
        for defect in ("missing", "duplicate", "shifted", "wrong_size", "wrong_names", "duplicate_subject"):
            with self.subTest(defect=defect):
                bad = deepcopy(track)
                frames = bad["persons"][0]["frames"]
                if defect == "missing":
                    frames.pop(2)
                elif defect == "duplicate":
                    frames[2]["i"] = 1
                elif defect == "shifted":
                    frames[2]["t"] += .01
                elif defect == "wrong_size":
                    bad["video"]["width"] = 65
                elif defect == "wrong_names":
                    bad["keypoint_names"] = list(reversed(COCO))
                elif defect == "duplicate_subject":
                    bad["persons"].append(deepcopy(bad["persons"][0]))
                with self.assertRaisesRegex(a.Refusal, "source pose grid is invalid"):
                    a.checked_pose_frames(bad, bad["persons"][0], grid)

    def test_failed_private_candidate_check_never_retains_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out = root / "result.mp4"
            def fail(candidate):
                self.assertNotEqual(candidate, out)
                self.assertTrue(candidate.exists())
                self.assertFalse(out.exists())
                raise a.Refusal("timing mismatch")
            def encode_fixture(argv, **kw):
                Path(argv[-1]).write_bytes(b"candidate")
                a.made_from_of(argv[-1]).write_text("encoder receipt")
            with patch.object(a.subprocess, "run", side_effect=encode_fixture):
                with self.assertRaisesRegex(a.Refusal, "timing mismatch"):
                    a.encode(root, "24/1", out, verify=fail)
            self.assertFalse(out.exists())
            self.assertEqual(list(root.glob(".character-*")), [])

    def test_missing_or_colliding_receipt_never_retains_candidate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            out = root / "result.mp4"
            sidecar = a.made_from_of(out)
            def missing(argv, **kw):
                Path(argv[-1]).write_bytes(b"candidate")
            with patch.object(a.subprocess, "run", side_effect=missing):
                with self.assertRaisesRegex(a.Refusal, "no made-from receipt"):
                    a.encode(root, "24/1", out)
            self.assertFalse(out.exists())
            self.assertFalse(sidecar.exists())
            self.assertEqual(list(root.glob(".character-*")), [])
            def collision(argv, **kw):
                missing(argv, **kw)
                a.made_from_of(argv[-1]).write_text("candidate receipt")
                sidecar.write_text("other receipt")
            with patch.object(a.subprocess, "run", side_effect=collision):
                with self.assertRaisesRegex(a.Refusal, "could not retain output provenance"):
                    a.encode(root, "24/1", out)
            self.assertFalse(out.exists())
            self.assertEqual(sidecar.read_text(), "other receipt")
            self.assertEqual(list(root.glob(".character-*")), [])
            with patch.object(a.subprocess, "run") as runner:
                with self.assertRaisesRegex(a.Refusal, "output provenance already exists"):
                    a.encode(root, "24/1", out)
                runner.assert_not_called()

    def test_actual_encoder_retains_exact_frame_input_receipt(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for i in range(1, 6):
                Image.new("RGB", (64, 48), (i * 20, 30, 40)).save(root / f"{i:05d}.png")
            out = root / "result.mp4"
            a.encode(root, "24/1", out)
            receipt = json.loads(a.made_from_of(out).read_text())
            self.assertEqual(receipt["bytes"], out.stat().st_size)
            self.assertRegex(receipt["output"], r"^1f:[0-9a-f]{64}$")
            self.assertEqual([Path(item["path"]).name for item in receipt["inputs"]],
                             [f"{i:05d}.png" for i in range(1, 6)])
            self.assertEqual(a.probe(out), (64, 48, "24/1", 5))
            self.assertEqual(list(root.glob(".character-*")), [])
