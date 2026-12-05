# tools/audio-transcription/test/test_transcribe_mlx.py
# Run: python3 -m unittest tools/audio-transcription/test/test_transcribe_mlx.py
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest import mock
import json

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "do-work"))
sys.path.insert(0, os.path.join(HERE, "..", "hearing", "lib"))
sys.modules.setdefault("whisper_here", types.SimpleNamespace(transcribe=lambda *a, **k: {}))

import transcribe_mlx  # noqa: E402
from hearing import common, lazy  # noqa: E402


class Shape(unittest.TestCase):
    def test_untimed_words_and_segments_are_dropped(self):
        heard = {
            "text": " Hi there ",
            "language": "en",
            "engine": "mlx_whisper",
            "segments": [
                {"start": 0.0, "end": 1.0, "text": " Hi there ", "words": [
                    {"word": " Hi", "start": 0.0, "end": 0.4},
                    {"word": " there", "start": None, "end": 0.9},
                    {"word": " there", "start": 0.5, "end": float("inf")},
                ]},
                {"start": "0", "end": 2.0, "text": "lost", "words": []},
            ],
        }
        answer = transcribe_mlx.shape(heard)
        self.assertEqual(answer["full_text"], "Hi there")
        self.assertEqual(answer["engine"], "mlx_whisper")
        self.assertEqual(len(answer["segments"]), 1)
        self.assertEqual([w["word"] for w in answer["segments"][0]["words"]], ["Hi"])


class ScopedModels(unittest.TestCase):
    def test_the_granted_models_are_read_and_caches_are_run_local(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            models, work = base / "granted-models", base / "run"
            models.mkdir()
            work.mkdir()
            (models / "existing-model").write_bytes(b"unchanged")
            before = dict(os.environ)
            before_tmp = tempfile.tempdir
            with transcribe_mlx.scoped_models(str(models), str(work)) as selected:
                self.assertEqual(selected, models.resolve())
                home = common.home()
                self.assertEqual(home.parent, work)
                self.assertEqual(common.paths()["models"].resolve(), models)
                self.assertEqual((home / "models" / "existing-model").read_bytes(), b"unchanged")
                cache = common.paths()["cache"]
                cache.mkdir()
                (cache / "heard.json").write_text("{}")
                self.assertTrue(common.models_read_only())
                self.assertTrue(lazy.offline())
                self.assertEqual(tempfile.gettempdir(), str(home))
            self.assertFalse(home.exists())
            self.assertEqual(dict(os.environ), before)
            self.assertEqual(tempfile.tempdir, before_tmp)
            self.assertEqual(sorted(p.name for p in models.iterdir()), ["existing-model"])
            self.assertEqual((models / "existing-model").read_bytes(), b"unchanged")

    def test_both_scope_arguments_are_required_and_missing_roots_are_not_created(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                with transcribe_mlx.scoped_models(tmp, None):
                    self.fail("the incomplete scope must fail")
            absent = Path(tmp) / "missing-models"
            with self.assertRaises(FileNotFoundError):
                with transcribe_mlx.scoped_models(str(absent), tmp):
                    self.fail("a missing grant must fail")
            self.assertFalse(absent.exists())

    def test_cli_passes_the_explicit_model_and_language_and_keeps_word_times(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            models, work, out = base / "models", base / "run", base / "result.json"
            models.mkdir()
            work.mkdir()
            words = [{"word": "hello", "start": 0.12, "end": 0.54}]
            seen = []
            def hear(audio, **options):
                seen.append(options)
                self.assertEqual(common.paths()["models"].resolve(), models)
                self.assertEqual(common.home().parent, work)
                return {"text": "hello", "language": "en", "engine": "hearing:sherpa-onnx",
                        "segments": [{"start": 0.12, "end": 0.54, "text": "hello", "words": words}]}
            with mock.patch.object(transcribe_mlx.whisper_here, "engine", return_value="hearing", create=True), \
                 mock.patch.object(transcribe_mlx.whisper_here, "transcribe", side_effect=hear):
                self.assertEqual(transcribe_mlx.main(["transcribe", "--audio", "placed.MP4", "--out", str(out),
                    "--model-path", "parakeet-v3", "--models-dir", str(models), "--work-dir", str(work), "--language", "en"]), 0)
            self.assertEqual(seen, [{"path_or_hf_repo": "parakeet-v3", "word_timestamps": True, "language": "en"}])
            self.assertEqual(json.loads(out.read_text())["segments"][0]["words"], words)
            self.assertEqual(list(work.iterdir()), [])

    def test_mlx_resolves_only_the_granted_cached_snapshot(self):
        snapshot = mock.Mock(return_value="/granted/hub/snapshots/existing")
        with mock.patch.object(transcribe_mlx.whisper_here, "engine", return_value="mlx", create=True), \
             mock.patch.dict(sys.modules, {"huggingface_hub": types.SimpleNamespace(snapshot_download=snapshot)}):
            self.assertEqual(transcribe_mlx.scoped_model_path("mlx-community/whisper-small-mlx", Path("/granted")),
                             "/granted/hub/snapshots/existing")
        snapshot.assert_called_once_with(repo_id="mlx-community/whisper-small-mlx", cache_dir="/granted/hub", local_files_only=True)
        snapshot.reset_mock()
        with mock.patch.object(transcribe_mlx.whisper_here, "engine", return_value="mlx", create=True), \
             mock.patch.dict(sys.modules, {"huggingface_hub": types.SimpleNamespace(snapshot_download=snapshot)}):
            transcribe_mlx.scoped_model_path("auto", Path("/granted"))
        snapshot.assert_called_once_with(repo_id="mlx-community/whisper-large-v3-turbo", cache_dir="/granted/hub", local_files_only=True)

    def test_an_installed_dependency_uses_the_granted_current_python_without_a_run_home_venv(self):
        manifest = {"lazy_pip": {"test-engine": {"description": "An engine", "import": "json"}}}
        with tempfile.TemporaryDirectory() as tmp, \
             mock.patch.dict(os.environ, {"SHOWTIME_READONLY_MODELS": "1", "SHOWTIME_HOME": tmp}), \
             mock.patch.object(lazy, "manifest", return_value=manifest), mock.patch.object(lazy, "_in_venv", return_value=False), \
             mock.patch.object(lazy.plat, "find_tool") as find, mock.patch.object(lazy.subprocess, "run") as run:
            self.assertFalse((Path(tmp) / "venv").exists())
            self.assertTrue(lazy.pip_ready("test-engine"))
            lazy.ensure_pip("test-engine", "transcription")
        find.assert_not_called()
        run.assert_not_called()

    def test_read_only_models_refuse_local_seed_installs_before_any_write(self):
        setup = mock.Mock()
        setup.item_status.return_value = ("missing", "not installed")
        setup.item_files.return_value = [{"size": 1}]
        setup.item_size.return_value = 1
        manifest = {"items": [{"id": "test-model", "description": "A model"}]}
        with mock.patch.dict(os.environ, {"SHOWTIME_READONLY_MODELS": "1"}), \
             mock.patch.object(lazy, "_setup", return_value=setup), mock.patch.object(lazy, "manifest", return_value=manifest):
            with self.assertRaises(common.ShowtimeError) as refused:
                lazy.ensure_item("test-model", "transcription")
        self.assertIn("read-only", str(refused.exception))
        setup.Seeds.assert_not_called()
        setup.install_files.assert_not_called()

    def test_read_only_models_refuse_missing_python_packages_before_install(self):
        manifest = {"lazy_pip": {"test-engine": {"description": "An engine", "download_bytes": {}}}}
        with mock.patch.dict(os.environ, {"SHOWTIME_READONLY_MODELS": "1"}), \
             mock.patch.object(lazy, "manifest", return_value=manifest), mock.patch.object(lazy, "pip_ready", return_value=False), \
             mock.patch.object(lazy.plat, "find_tool") as find, mock.patch.object(lazy.subprocess, "run") as run:
            with self.assertRaises(common.ShowtimeError):
                lazy.ensure_pip("test-engine", "transcription")
        find.assert_not_called()
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
