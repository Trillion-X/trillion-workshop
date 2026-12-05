import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import types
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1] / "do-work"
spec = importlib.util.spec_from_file_location("compiled_checkpoint", HERE / "compiled_checkpoint.py")
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
RAW, UPSCALED, OLD, CLEAN = ("1f:" + x * 64 for x in "abcd")


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.root = self.home / "original"
        self.work = self.root / "work" / "piece"
        self.work.mkdir(parents=True)
        (self.root / "voice").mkdir()
        self.out = self.home / "receipt"
        self.out.mkdir()
        self.voice = self.root / "voice" / "take.wav"
        self.voice.write_bytes(b"exact already recorded sound")
        self.lut = self.work / "grade" / "first.cube"
        self.lut.parent.mkdir()
        self.lut.write_bytes(b"TITLE preserved\nLUT_3D_SIZE 1\n0 0 0\n")
        grade = "format=gbrp16le,lut3d=file=" + str(self.lut)
        anchor = {"id": "00", "kind": "clip", "source": "http://127.0.0.1:1234/held/" + RAW,
                  "in": 0.0, "out": 1.0, "frames": 30, "muted": True,
                  "grade": grade, "transfer": "log", "matrix": "bt709", "bits": 8,
                  "reframe": {"fill_mode": "blur", "fill_blur": 40, "fill_dim": 0.45}}
        second = {"id": "01b", "kind": "clip", "source": UPSCALED,
                  "in": 0, "out": 1, "frames": 30, "muted": True,
                  "framing": {"upscaled": {"identity": UPSCALED, "from": [12.0, 13.0]}}, "grade": ""}
        hold = {"id": "02p", "kind": "clip", "source": RAW, "still": {"at": 12.967},
                "frames": 3, "crop_rect": {"x": .2, "y": 0, "w": .5, "h": 1}}
        comparison = {"id": "02", "kind": "clip", "source": OLD, "in": 0, "out": 1,
                      "frames": 30, "muted": True, "grade": ""}
        overlay = str(self.work / "gfx/out/overlay/overlay.mov")
        sound = str(Path(overlay).with_name("sound.wav"))
        self.edit = {"encode": {"fps": "30/1", "width": 1080, "height": 1920},
                     "spine": {"segments": [anchor, second, hold, comparison]},
                     "audio_graph": {"narration": [
                         {"artifact": str(self.voice), "start": .1, "in": .2, "out": .9, "fade_in": .04,
                          "level": {"lufs": -16}, "audio_filters": "volume=0.5",
                          "picture_over": [{"recording": {"identity": RAW, "in": 12.0}, "at": 0, "secs": 1}]},
                         {"artifact": "http://127.0.0.1:1234/held/" + OLD, "start": 2.1, "in": 0, "out": 1},
                         {"artifact": "http://127.0.0.1:1235/span-3/" + RAW + "/audio", "start": 0,
                          "in": 20, "out": 20.3, "audio_filters": "aloop=loop=-1:size=14400,atrim=0:3.1"},
                         {"artifact": sound, "start": 0}]},
                     "video_overlays": [{"source_path": overlay, "start": 0}], "master_loudnorm": -16}
        self.framing = {"frame": {"width": 1080, "height": 1920}, "clips": [
            {"id": "00", "source": RAW, "frames_measured": 5, "start_s": 0, "end_s": 1,
             "candidates": [{"layout": "fill", "fits": False, "extent": [0, 0, 100, 100], "window": [0, 0, 60, 100]}]},
            {"id": "01b", "source": RAW, "frames_measured": 5, "start_s": 12.0, "end_s": 13.0}]}
        self.plan = {"slug": "piece", "sources": {"main": RAW, "comparison": OLD}, "segments": [{}, {}, {}]}
        self.rule = {"fill": {"fill_mode": "blur"}, "layouts": [{"name": "fill"}]}
        self.req = {"scratch": str(self.root), "plans": {"folder": str(self.root / "plans")},
                    "voice": {"folder": str(self.root / "voice")}, "folders": {k: str(self.root / k) for k in ["work", "seen", "specs"]},
                    "rows": {"format": {"framing": self.rule}}, "made_by_run": {"run": "original-run", "recipe": "recipe", "step": "edit"},
                    "clips": {"words_folder": str(self.home / "lost" / "words")}}
        self.job = {"version": 1, "run": self.req["made_by_run"], "slug": "piece", "runtime": {}, "supporting_json": []}
        for name, data in [("request", self.req), ("plan", self.plan)]:
            path = self.root / ("request.json" if name == "request" else "plans/piece.json")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(c.encoded(data))
            self.job[name] = {"path": str(path), "json_sha256": c.json_sha(data)}
        layout = {"edit": self.edit, "framing": self.framing,
                  "timeline": [{"seg": 0, "start": 0, "dur": 1}, {"seg": 1, "start": 1, "dur": 1}, {"seg": 2, "start": 2.1, "dur": 1}],
                  "words": {"words": [{"text": "preserved", "start": .1, "end": .8}]},
                  "spec": {"duration_s": 3.1, "events": [{"id": "caption", "times": [.1], "ends": [.8]}]}}
        self.settings = {"version": 1, "source_job": self.job, "revision_root": str(self.root / "revisions" / "compiled"),
                         "framing_rule": {**self.rule, "scope": "recording", "scope_why": "One recording uses one geometry"},
                         "layout": {}, "dependencies": [c.evidence(self.voice), c.evidence(self.lut)],
                         "full_fit_recordings": [{"recording": RAW, "anchor_clip": "00"}],
                         "picture_replacements": [{"key": "comparison", "from": OLD, "to": CLEAN, "why": "Same saved pictures with labels removed"}],
                         "missing_inputs": [{"path": str(self.home / "lost/words/main.words.json"), "bytes": 8378,
                                             "sha256": "e" * 64, "why": "The earlier declared source dependency disappeared"}]}
        for key, data in layout.items():
            path = self.work / (key + ".json") if key != "spec" else self.root / "specs/piece.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(c.encoded(data))
            self.settings["layout"][key] = c.evidence(path)

    def prepare(self):
        return c.prepare_checkpoint(self.settings, self.out)

    def test_completed_checkpoint_preserves_timing_audio_and_originals(self):
        original = {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        result = self.prepare()
        self.assertTrue(result["original_inputs_unchanged"])
        self.assertFalse(result["missing_inputs"][0]["recovered"])
        job = result["job"]
        manifest = c.verify_job(job)
        root = Path(self.settings["revision_root"])
        edit = json.loads((root / "work/piece/edit.json").read_text())
        self.assertEqual([x["frames"] for x in edit["spine"]["segments"]], [30, 30, 3, 30])
        restored = edit["spine"]["segments"][1]
        self.assertEqual((restored["source"], restored["in"], restored["out"]), (RAW, 12.0, 13.0))
        self.assertEqual(edit["spine"]["segments"][2]["grade"], restored["grade"])
        self.assertNotIn("crop_rect", edit["spine"]["segments"][2])
        self.assertEqual(edit["spine"]["segments"][3]["source"], CLEAN)
        self.assertEqual(edit["audio_graph"]["narration"][1]["artifact"], OLD)
        self.assertEqual(edit["audio_graph"]["narration"][2]["artifact"], RAW + "/audio")
        for row in edit["audio_graph"]["narration"]:
            if row["artifact"].startswith("/") and not row["artifact"].endswith("sound.wav"):
                self.assertTrue(Path(row["artifact"]).is_relative_to(root))
        for key in ("timeline", "words", "spec"):
            dst = root / "specs/piece.json" if key == "spec" else root / "work/piece" / (key + ".json")
            self.assertEqual(dst.read_bytes(), Path(self.settings["layout"][key]["path"]).read_bytes())
        for path, data in original.items():
            self.assertEqual(path.read_bytes(), data)
        self.assertEqual(result["frames"], 93)
        self.assertTrue((self.out / "prepared-checkpoint.json").is_file())
        self.assertTrue(any(x["path"].endswith("continuation-job.json") for x in result["capture"]))
        self.assertTrue(manifest["audio_preserved"])

    def test_wrong_source_window_is_refused_before_any_child_write(self):
        doc = self.settings["layout"]["framing"]
        value = json.loads(Path(doc["path"]).read_text())
        value["clips"][1]["end_s"] = 13.1
        Path(doc["path"]).write_bytes(c.encoded(value))
        self.settings["layout"]["framing"] = c.evidence(doc["path"])
        with self.assertRaisesRegex(ValueError, "exact original-source window"):
            self.prepare()
        self.assertFalse(Path(self.settings["revision_root"]).exists())

    def test_narration_window_is_independent_mapping_evidence(self):
        edit = copy.deepcopy(self.edit)
        edit["audio_graph"]["narration"][0]["picture_over"][0]["secs"] = .9
        with self.assertRaisesRegex(ValueError, "corroborate"):
            c.picture_corrections(edit, self.framing, self.plan, self.settings["full_fit_recordings"], [], {str(self.lut): self.lut.read_bytes()}, 30)

    def test_different_raw_encoding_is_not_silently_regraded(self):
        edit = copy.deepcopy(self.edit)
        edit["spine"]["segments"][1] = {**edit["spine"]["segments"][0], "id": "01b", "in": 12, "out": 13, "transfer": "different-log"}
        with self.assertRaisesRegex(ValueError, "colour encodings"):
            c.picture_corrections(edit, self.framing, self.plan, self.settings["full_fit_recordings"], [], {str(self.lut): self.lut.read_bytes()}, 30)

    def test_crop_can_fit_measured_extent_requires_new_review(self):
        framing = copy.deepcopy(self.framing)
        framing["clips"][0]["candidates"][0]["window"][2] = 110
        with self.assertRaisesRegex(ValueError, "complete extent"):
            c.picture_corrections(self.edit, framing, self.plan, self.settings["full_fit_recordings"], [], {str(self.lut): self.lut.read_bytes()}, 30)

    def test_wrong_dependency_bytes_refuse_without_mutation(self):
        self.voice.write_bytes(b"changed take")
        with self.assertRaisesRegex(ValueError, "Pinned input changed"):
            self.prepare()
        self.assertFalse(Path(self.settings["revision_root"]).exists())

    def test_undeclared_dependency_refuses(self):
        self.settings["dependencies"].pop()
        with self.assertRaisesRegex(ValueError, "exactly the audio and LUT"):
            self.prepare()

    def test_symlink_destination_refuses(self):
        escaped = self.home / "elsewhere"
        escaped.mkdir()
        (self.root / "revisions").symlink_to(escaped, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symlink"):
            self.prepare()
        self.assertEqual(list(escaped.iterdir()), [])

    def test_rational_fps_is_required_without_default(self):
        self.assertEqual(c.frame_rate("30/1"), 30)
        self.assertAlmostEqual(c.frame_rate("30000/1001"), 29.9700299700)
        for value in (None, "0/1", "30/0", "guess", True):
            with self.assertRaises(ValueError):
                c.frame_rate(value)

    def test_sound_route_is_preserved_and_external_urls_refuse(self):
        self.assertEqual(c.file_source("http://127.0.0.1:20/span-22/" + RAW + "/audio"), (RAW, "/audio"))
        for value in ("https://example.org/" + RAW, "http://127.0.0.1/" + RAW + "?token=x", "/tmp/movie.mp4"):
            with self.assertRaises(ValueError):
                c.file_source(value)

    def test_lost_source_is_not_recovered_or_substituted(self):
        target = Path(self.settings["missing_inputs"][0]["path"])
        target.parent.mkdir(parents=True)
        target.write_bytes(b"different bytes")
        with self.assertRaisesRegex(ValueError, "Missing-input evidence"):
            self.prepare()

    def actual_edit_fixture(self):
        self.prepare()
        path = Path(self.settings["revision_root"]) / "work/piece/edit.json"
        planned = json.loads(path.read_text())
        stream = types.SimpleNamespace(urls_for=lambda req, ids: {key: "http://127.0.0.1:4321/new-road/" + key for key in ids})
        return planned, c.bind_streams(planned, self.req, stream)

    def test_actual_edit_reopens_only_proven_sources_and_preserves_audio_suffix(self):
        planned, rendered = self.actual_edit_fixture()
        before = copy.deepcopy(rendered)
        actual, proof = c.durable_actual_edit(planned, rendered, [], [])
        self.assertEqual(actual, planned)
        self.assertEqual(rendered, before)
        self.assertEqual(actual["audio_graph"]["narration"][2]["artifact"], RAW + "/audio")
        self.assertEqual(proof["removed_optional_sound"], [])
        self.assertTrue(proof["all_other_fields_preserved"])

    def test_saved_actual_edit_refuses_a_different_road_even_for_the_same_identity(self):
        planned, bound = self.actual_edit_fixture()
        path = self.out / "render-edit.json"
        path.write_bytes(c.encoded(bound))
        self.assertEqual(c.saved_renderer_edit(path, bound), bound)
        changed = copy.deepcopy(bound)
        changed["spine"]["segments"][0]["source"] = "http://127.0.0.1:9876/other-road/" + RAW
        self.assertEqual(c.durable_actual_edit(planned, changed, [], [])[0], planned)
        path.write_bytes(c.encoded(changed))
        with self.assertRaisesRegex(ValueError, "exact input sent to media.render"):
            c.saved_renderer_edit(path, bound)

    def test_actual_edit_records_only_the_genuinely_omitted_optional_sound(self):
        planned, rendered = self.actual_edit_fixture()
        original = copy.deepcopy(planned)
        omitted = rendered["audio_graph"]["narration"].pop()
        actual, proof = c.durable_actual_edit(planned, rendered, [omitted["artifact"]], [omitted["artifact"]])
        self.assertEqual(proof["removed_optional_sound"], [{"index": 3, "placement": omitted}])
        self.assertEqual(actual["audio_graph"]["narration"], planned["audio_graph"]["narration"][:-1])
        self.assertEqual(actual["spine"], planned["spine"])
        self.assertEqual(planned, original)
        with self.assertRaisesRegex(ValueError, "outside the declared"):
            c.durable_actual_edit(planned, rendered, [], [omitted["artifact"]])

    def test_actual_edit_refuses_audio_clock_treatment_or_source_drift(self):
        planned, rendered = self.actual_edit_fixture()
        cases = [(["encode", "fps"], "24/1"), (["spine", "segments", 0, "frames"], 31),
                 (["spine", "segments", 0, "grade"], ""),
                 (["spine", "segments", 0, "source"], "http://127.0.0.1:4321/new-road/" + OLD),
                 (["audio_graph", "narration", 0, "start"], .2),
                 (["audio_graph", "narration", 0, "audio_filters"], "volume=1"),
                 (["audio_graph", "narration", 2, "artifact"], "http://127.0.0.1:4321/new-road/" + RAW)]
        for path, value in cases:
            with self.subTest(path=path):
                changed = copy.deepcopy(rendered)
                parent = changed
                for key in path[:-1]:
                    parent = parent[key]
                parent[path[-1]] = value
                with self.assertRaisesRegex(ValueError, "changed more than"):
                    c.durable_actual_edit(planned, changed, [], [])

    def test_render_only_stops_at_receipt_then_keeps_exact_bytes_without_rendering(self):
        self.job["runtime"]["workshop"] = str(self.home / "unused-runtime")
        job = self.prepare()["job"]
        root = Path(self.settings["revision_root"])
        video = root / "work/piece/piece.mp4"
        video.write_bytes(b"already rendered exact video at the completion boundary")
        before = video.read_bytes()
        receipt_path = self.home / "render-receipt.json"
        receipt = {"protocol": "compiled-cut-render/1", "run": job["run"], "slug": "piece",
                   "checkpoint": job["checkpoint"]["manifest"], "unfinished": str(video),
                   "final": str(root / "seen/piece.mp4"), "wholeness": {"whole": True}, "checks": [],
                   "files": [c.evidence(video)], "result": {"slug": "piece", "requires_original_downstream_checks": True},
                   "receipt_file": str(receipt_path)}
        with patch.object(c, "keep_checkpoint", side_effect=AssertionError("render-only must not start a keeper")):
            stopped = c.finish_render(job, self.home / "render", receipt, render_only=True)
        self.assertTrue(stopped["rendered"])
        self.assertIs(stopped["kept"], False)
        self.assertIs(stopped["approved"], False)
        self.assertEqual(stopped["next_phase"], "keep-checkpoint")
        self.assertNotIn("cut", stopped)
        self.assertEqual(json.loads(receipt_path.read_text()), receipt)
        self.assertEqual(video.read_bytes(), before)
        self.assertFalse((root / "seen/piece.mp4").exists())
        job["checkpoint"]["render_receipt"] = c.evidence(receipt_path)
        calls = []
        def keeper(req, slug, items, out, scratch):
            calls.append(items)
            return [{"path": path, "role": role, "identity": RAW} for path, role in items]
        modules = {"assemble": types.SimpleNamespace(read_request=lambda argv: (self.req, None)),
                   "media": types.SimpleNamespace(probe_dur=lambda path: 3.1),
                   "scratch": types.SimpleNamespace(), "storyboard": types.SimpleNamespace(keep_files=keeper)}
        with patch.dict("sys.modules", modules):
            kept = c.keep_checkpoint(job, self.home / "later-keep")
        self.assertFalse(kept["rerendered"])
        self.assertEqual((root / "seen/piece.mp4").read_bytes(), before)
        self.assertEqual(calls, [[(str(video), "deliverable"), (str(receipt_path), "intermediate")]])
        self.assertTrue(kept["requires_original_downstream_checks"])

    def test_default_render_completion_still_calls_keeper_after_saving_receipt(self):
        receipt_path = self.home / "default-render-receipt.json"
        receipt = {"receipt_file": str(receipt_path), "result": {"slug": "piece"}}
        def keeper(job, out, actual):
            self.assertEqual(json.loads(receipt_path.read_text()), receipt)
            self.assertIs(actual, receipt)
            return {"actual_existing_keeper": True}
        with patch.object(c, "keep_checkpoint", side_effect=keeper) as called:
            self.assertEqual(c.finish_render(self.job, self.out, receipt), {"actual_existing_keeper": True})
        called.assert_called_once_with(self.job, self.out, receipt)

    def test_keep_only_refuses_changed_render_before_any_renderer_or_keeper(self):
        result = self.prepare()
        job = result["job"]
        root = Path(self.settings["revision_root"])
        unfinished = root / "work/piece/piece.mp4"
        unfinished.write_bytes(b"original decoded video fixture")
        receipt = {"protocol": "compiled-cut-render/1", "run": job["run"], "slug": "piece",
                   "checkpoint": job["checkpoint"]["manifest"], "unfinished": str(unfinished),
                   "final": str(root / "seen/piece.mp4"), "wholeness": {"whole": True}, "checks": [],
                   "files": [c.evidence(unfinished)]}
        unfinished.write_bytes(b"different video")
        with self.assertRaisesRegex(ValueError, "rendered artifact changed"):
            c.keep_checkpoint(job, self.home / "keep-only", receipt)
        self.assertFalse((root / "seen/piece.mp4").exists())

    def test_keep_only_retry_preserves_render_and_keeps_its_receipt(self):
        self.job["runtime"]["workshop"] = str(self.home / "unused-runtime")
        prepared = self.prepare()
        job = prepared["job"]
        root = Path(self.settings["revision_root"])
        video = root / "work/piece/piece.mp4"
        video.write_bytes(b"the producer's already rendered exact video")
        receipt_path = self.home / "produced-render-receipt.json"
        receipt = {"protocol": "compiled-cut-render/1", "run": job["run"], "slug": "piece",
                   "checkpoint": job["checkpoint"]["manifest"], "unfinished": str(video),
                   "final": str(root / "seen/piece.mp4"), "wholeness": {"whole": True}, "checks": [],
                   "files": [c.evidence(video)], "result": {"slug": "piece", "requires_original_downstream_checks": True},
                   "receipt_file": str(receipt_path)}
        receipt_path.write_bytes(c.encoded(receipt))
        calls = []
        def keeper(req, slug, items, out, scratch):
            calls.append(items)
            if len(calls) == 1:
                raise ValueError("observed keeper failure")
            return [{"path": str(path), "role": role, "identity": RAW} for path, role in items]
        modules = {"assemble": types.SimpleNamespace(read_request=lambda argv: (self.req, None)),
                   "media": types.SimpleNamespace(probe_dur=lambda path: 3.1),
                   "scratch": types.SimpleNamespace(), "storyboard": types.SimpleNamespace(keep_files=keeper)}
        with patch.dict("sys.modules", modules):
            with self.assertRaisesRegex(ValueError, "keeper failure"):
                c.keep_checkpoint(job, self.home / "failed-keep", receipt)
            self.assertEqual(video.read_bytes(), b"the producer's already rendered exact video")
            result = c.keep_checkpoint(job, self.home / "resumed-keep", receipt)
        self.assertFalse(result["rerendered"])
        self.assertEqual((root / "seen/piece.mp4").read_bytes(), b"the producer's already rendered exact video")
        self.assertIn((str(receipt_path), "intermediate"), calls[1])
        self.assertTrue(result["requires_original_downstream_checks"])

    def runtime_successor(self):
        """Use two real commits, then bind their source delta to an actual prepared checkpoint."""
        old, new = self.home / "old-runtime", self.home / "new-runtime"
        old.mkdir()
        def git(root, *args):
            ran = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=True)
            return ran.stdout.strip()
        git(old, "init", "--quiet")
        git(old, "config", "user.name", "Continuation fixture")
        git(old, "config", "user.email", "continuation-fixture@example.invalid")
        relative = "tools/composition/do-work/renderer.mjs"
        source = old / relative
        source.parent.mkdir(parents=True)
        source.write_text("export const fixed = false;\n")
        git(old, "add", ".")
        git(old, "commit", "--quiet", "-m", "Original fixture renderer")
        base = git(old, "rev-parse", "HEAD")
        subprocess.run(["git", "clone", "--quiet", "--no-hardlinks", str(old), str(new)], check=True)
        git(new, "config", "user.name", "Continuation fixture")
        git(new, "config", "user.email", "continuation-fixture@example.invalid")
        (new / relative).write_text("export const fixed = true;\n")
        git(new, "add", relative)
        git(new, "commit", "--quiet", "-m", "Reviewed fixture correction")
        commit = git(new, "rev-parse", "HEAD")
        self.job["runtime"] = {"workshop": str(old), "python": "/fixture/python", "path_prefix": ["/fixture/bin"]}
        prepared = self.prepare()
        job = copy.deepcopy(prepared["job"])
        job["runtime"]["workshop"] = str(new)
        root = Path(self.settings["revision_root"])
        receipt = {"protocol": "minimal-cut-runtime-source/1", "phase": "verify", "base_commit": base, "commit": commit,
                   "original_runtime": prepared["job"]["runtime"], "runtime": copy.deepcopy(job["runtime"]),
                   "no_other_production_changes": True, "sources_timing_and_filters_unchanged": True,
                   "checkpoint": job["checkpoint"]["manifest"], "captured_job": c.evidence(root / "continuation-job.json"),
                   "captured_inputs": prepared["capture"], "edit": c.evidence(root / "work/piece/edit.json"),
                   "frames": prepared["frames"], "all_repository_changes": [relative],
                   "production_changes": [{"path": relative, "before": c.evidence(old / relative), "after": c.evidence(new / relative)}]}
        receipt_path = self.home / "reviewed-runtime.json"
        receipt_path.write_bytes(c.encoded(receipt))
        job["runtime_revision"] = c.evidence(receipt_path)
        return job, receipt, receipt_path, git

    def test_reviewed_runtime_successor_preserves_all_captured_inputs(self):
        job, receipt, _, _ = self.runtime_successor()
        c.verify_job(job)
        inputs = c.checkpoint_inputs(job)
        self.assertEqual(inputs[:-3], receipt["captured_inputs"])
        self.assertEqual(inputs[-3:], [job["runtime_revision"], *[receipt["production_changes"][0][key] for key in ("before", "after")]])
        self.assertEqual(json.loads(Path(receipt["captured_job"]["path"]).read_text())["runtime"], receipt["original_runtime"])

    def test_changed_runtime_without_receipt_refuses(self):
        job, _, _, _ = self.runtime_successor()
        job.pop("runtime_revision")
        with self.assertRaisesRegex(ValueError, "reviewed source-revision receipt"):
            c.verify_job(job)

    def test_runtime_receipt_cannot_change_environment_or_cut_clock(self):
        job, receipt, path, _ = self.runtime_successor()
        for mutation, message in (("python", "interpreter or environment"), ("frames", "preserved cut clock")):
            changed, candidate = copy.deepcopy(receipt), copy.deepcopy(job)
            if mutation == "python":
                changed["runtime"]["python"] = candidate["runtime"]["python"] = "/other/python"
            else:
                changed["frames"] += 1
            path.write_bytes(c.encoded(changed))
            candidate["runtime_revision"] = c.evidence(path)
            with self.assertRaisesRegex(ValueError, message):
                c.verify_job(candidate)

    def test_runtime_source_drift_refuses_before_render(self):
        job, receipt, _, _ = self.runtime_successor()
        Path(receipt["production_changes"][0]["after"]["path"]).write_text("unreviewed source\n")
        with self.assertRaisesRegex(ValueError, "uncommitted source"):
            c.verify_job(job)

    def test_runtime_hidden_index_flag_cannot_hide_changed_source(self):
        job, receipt, _, git = self.runtime_successor()
        root = Path(job["runtime"]["workshop"])
        change = receipt["production_changes"][0]
        git(root, "update-index", "--assume-unchanged", change["path"])
        Path(change["after"]["path"]).write_text("hidden source drift\n")
        self.assertEqual(git(root, "diff", "--name-only", "HEAD", "--"), "")
        with self.assertRaisesRegex(ValueError, "Git index flags"):
            c.verify_job(job)

    def test_runtime_receipt_cannot_hide_another_production_change(self):
        job, receipt, path, git = self.runtime_successor()
        root = Path(job["runtime"]["workshop"])
        other = root / "tools/composition/do-work/other.mjs"
        other.write_text("unreviewed renderer input\n")
        git(root, "add", str(other))
        git(root, "commit", "--quiet", "-m", "Undeclared fixture change")
        receipt["commit"] = git(root, "rev-parse", "HEAD")
        receipt["all_repository_changes"].append(str(other.relative_to(root)))
        path.write_bytes(c.encoded(receipt))
        job["runtime_revision"] = c.evidence(path)
        with self.assertRaisesRegex(ValueError, "undeclared production-source"):
            c.verify_job(job)

    def test_storyboard_keep_accepts_only_exact_declared_external_inputs(self):
        result = self.prepare()
        pins = c.checkpoint_inputs(result["job"])
        self.assertTrue(any(pin["path"].endswith("continuation-job.json") for pin in pins))
        kspec = importlib.util.spec_from_file_location("keep_storyboard", HERE / "keep-storyboard.py")
        keep = importlib.util.module_from_spec(kspec)
        kspec.loader.exec_module(keep)
        storyboard_root = self.home / "storyboard"
        storyboard_root.mkdir()
        external = pins[0]
        identity = "1f:" + "f" * 64
        pin = {"path": external["path"], "bytes": external["bytes"], "identity": identity}
        answer = types.SimpleNamespace(returncode=0, stdout="f" * 64 + " file\n", stderr="")
        with patch.object(keep.subprocess, "run", return_value=answer):
            got = keep.artifact_evidence(pin, storyboard_root, {external["path"]: external})
            self.assertEqual(got["identity"], identity)
        with self.assertRaisesRegex(ValueError, "leaves its reviewed folder"):
            keep.artifact_evidence(pin, storyboard_root, {})
        changed = {**external, "sha256": "0" * 64}
        with self.assertRaisesRegex(ValueError, "checkpoint dependency changed"):
            keep.artifact_evidence(pin, storyboard_root, {external["path"]: changed})

    def test_final_inputs_include_the_exact_prior_storyboard_producer_receipt(self):
        prepared = self.prepare()
        job = prepared["job"]
        original = c.checkpoint_inputs(job)
        receipt = self.out / "kept-storyboard.json"
        receipt.write_bytes(c.encoded({"protocol": "existing-cut-storyboard-keep/1", "run": job["run"], "kept": []}))
        job["checkpoint"]["storyboard"] = c.evidence(receipt)
        self.assertEqual(c.checkpoint_inputs(job), [*original, c.evidence(receipt)])
        receipt.write_bytes(b'{"changed":true}\n')
        with self.assertRaisesRegex(ValueError, "Pinned input changed"):
            c.checkpoint_inputs(job)


if __name__ == "__main__":
    unittest.main()
