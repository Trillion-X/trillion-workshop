"""The road's installer (hearing/setup/setup.py) loads through lazy._setup, and a Whisper model named by the road is a manifest item the
installer can plan, with no download. Run: python3 -m unittest discover -s tools/audio-transcription/test -p 'test_setup_installer.py'"""
import sys
import tempfile
import unittest
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "hearing" / "lib"))


class Installer(unittest.TestCase):
    def test_the_installer_loads_and_plans_a_whisper_model_without_downloading(self):
        with tempfile.TemporaryDirectory() as home:
            os.environ["SHOWTIME_HOME"] = home
            try:
                from hearing import lazy, platform as plat
                items = {i["id"]: i for i in lazy.manifest()["items"]}
                self.assertIn("whisper-large-v3-turbo", items)
                su = lazy._setup()
                key = plat.platform_key()
                self.assertGreater(su.item_size(items["whisper-large-v3-turbo"], key), 0)
                self.assertNotEqual(su.item_status(items["whisper-large-v3-turbo"], Path(home), key)[0], "ok")
                self.assertTrue(lazy.asr_components("whisper", "large-v3-turbo"))
            finally:
                os.environ.pop("SHOWTIME_HOME", None)

    def test_a_lock_left_by_a_process_that_is_gone_is_taken_over_at_once(self):
        import time
        from hearing import common
        with tempfile.TemporaryDirectory() as d:
            Path(d, "x.lock").write_text("2999999\n")     # no such process
            t0 = time.time()
            with common.cache_lock(os.path.join(d, "x"), timeout=20, stale=3600) as got:
                self.assertTrue(got)
            self.assertLess(time.time() - t0, 5)


if __name__ == "__main__":
    unittest.main()
