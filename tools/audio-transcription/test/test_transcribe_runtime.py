"""Exercise the existing hearing decoder resolver with isolated companion programs, without a model or network."""
import json
import os
import shutil
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "hearing" / "lib"))
from hearing import ff  # noqa: E402


class DecoderCompanions(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "the native Mac companion fixture uses executable scripts")
    def test_the_run_path_companions_probe_and_decode_without_a_private_install(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            companions = root / "companions"
            companions.mkdir()
            for name in ("ffmpeg", "ffprobe"):
                exe = companions / name
                exe.write_text("#!" + sys.executable + "\n" +
                    "import json, pathlib, sys\n"
                    "name = pathlib.Path(sys.argv[0]).name\n"
                    "if '-version' in sys.argv: print(name + ' version fixture')\n"
                    "elif name == 'ffprobe': print(json.dumps({'format': {'duration': '1'}, 'streams': [{'codec_type': 'audio', 'sample_rate': '16000', 'channels': 1}]}))\n"
                    "else: pathlib.Path(sys.argv[-1]).write_bytes(b'fixture PCM')\n")
                exe.chmod(0o755)
            # ffmpeg runs through content-identity's made-from runner, a node program: node is on the run path beside them
            (companions / "node").symlink_to(shutil.which("node"))
            source = root / "staged.MP4"
            source.write_bytes(b"staged source")
            output = root / "decoded.wav"
            with mock.patch.dict(os.environ, {"SHOWTIME_HOME": str(root / "run-home"), "PATH": str(companions)}), \
                 mock.patch.object(ff, "_cached", None):
                os.environ.pop("SHOWTIME_FFMPEG", None)
                os.environ.pop("SHOWTIME_FFPROBE", None)
                selected = ff.resolve(refresh=True)
                self.assertEqual(selected.ffmpeg, str(companions / "ffmpeg"))
                self.assertEqual(selected.ffprobe, str(companions / "ffprobe"))
                self.assertEqual(selected.source, "system")
                info = ff.probe(source)
                self.assertTrue(info["has_audio"])
                self.assertEqual(info["duration"], 1.0)
                ff.run_ffmpeg(["-i", str(source), "-f", "wav", str(output)])
                self.assertEqual(output.read_bytes(), b"fixture PCM")
            self.assertEqual(source.read_bytes(), b"staged source")


if __name__ == "__main__":
    unittest.main()
