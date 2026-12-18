"""tool:capture-an-enrolment-sample on made-up requests: the consent refusal comes before any capture, the capture
command is built from the request's own bounds, the sample is enrolled through enrol-a-print.py, and the captured
file is removed whatever the enrolment answers. ffmpeg and the enrol script are replaced by stand-ins; no microphone,
camera or model is used."""

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(TOOL, "read-data"))

import importlib.util  # noqa: E402
import who_is_in  # noqa: E402

_spec = importlib.util.spec_from_file_location("capture_an_enrolment_sample", os.path.join(TOOL, "do-work", "capture-an-enrolment-sample.py"))
cap = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cap)

CONSENT = "She agreed on the call to be known by her voice here."


class Recorder:
    """Stands in for ffmpeg: records each argv and writes the output file it names."""

    def __init__(self, fail=False):
        self.calls = []
        self.fail = fail

    def __call__(self, argv):
        self.calls.append(list(argv))
        if self.fail:
            return subprocess.CompletedProcess(argv, 1, "", "device busy")
        out = argv[-1]
        with open(out, "wb") as f:
            f.write(b"made-up sample bytes")
        return subprocess.CompletedProcess(argv, 0, "", "")


def stand_in_enrol(directory, answer):
    """A stand-in enrol-a-print.py that prints `answer` and records the request it was given."""
    path = os.path.join(directory, "enrol-stand-in.py")
    log = os.path.join(directory, "enrol-request.json")
    with open(path, "w") as f:
        f.write("import json, sys\n"
                "request = json.load(sys.stdin)\n"
                f"open({log!r}, 'w').write(json.dumps(request))\n"
                f"print(json.dumps({answer!r}))\n")
    return path, log


class Refusals(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.recorder = Recorder()

    def run_request(self, request):
        return cap.capture_and_enrol(request, runner=self.recorder, enrol_script=os.path.join(self.dir, "unused.py"))

    def test_no_capture_without_consent_words(self):
        for consent in ("", "   ", None):
            with self.assertRaises(who_is_in.Refused):
                self.run_request({"kind": "voice", "name": "Ann", "consent": consent, "out_dir": self.dir})
        self.assertEqual(self.recorder.calls, [])

    def test_no_capture_for_an_unknown_kind(self):
        with self.assertRaises(who_is_in.Refused):
            self.run_request({"kind": "smell", "name": "Ann", "consent": CONSENT, "out_dir": self.dir})
        self.assertEqual(self.recorder.calls, [])

    def test_seconds_are_bounded_before_capture(self):
        for seconds in (0, 2, 61, 9999):
            with self.assertRaises(who_is_in.Refused):
                self.run_request({"kind": "voice", "name": "Ann", "consent": CONSENT, "out_dir": self.dir, "seconds": seconds})
        self.assertEqual(self.recorder.calls, [])

    def test_out_dir_is_required(self):
        with self.assertRaises(who_is_in.Refused):
            self.run_request({"kind": "face", "name": "Ann", "consent": CONSENT})
        self.assertEqual(self.recorder.calls, [])


class CommandLine(unittest.TestCase):
    def test_voice_is_a_bounded_mono_16k_wav_from_the_chosen_microphone(self):
        argv = cap.capture_argv("voice", "/tmp/x/sample.wav", seconds=8, device=":2")
        self.assertIn("avfoundation", argv)
        self.assertEqual(argv[argv.index("-i") + 1], ":2")
        self.assertEqual(argv[argv.index("-t") + 1], "8")
        self.assertEqual(argv[argv.index("-ar") + 1], "16000")
        self.assertEqual(argv[argv.index("-ac") + 1], "1")
        self.assertEqual(argv[-1], "/tmp/x/sample.wav")

    def test_face_is_one_still_from_the_camera(self):
        argv = cap.capture_argv("face", "/tmp/x/sample.jpg", device="0")
        self.assertEqual(argv[argv.index("-i") + 1], "0")
        self.assertEqual(argv[argv.index("-frames:v") + 1], "1")
        self.assertEqual(argv[argv.index("-pixel_format") + 1], "nv12")
        self.assertEqual(argv[-1], "/tmp/x/sample.jpg")

    def test_default_devices_are_the_system_defaults(self):
        self.assertEqual(cap.capture_argv("voice", "/tmp/x/a.wav", seconds=5)[cap.capture_argv("voice", "/tmp/x/a.wav", seconds=5).index("-i") + 1], ":default")
        self.assertEqual(cap.capture_argv("face", "/tmp/x/a.jpg")[cap.capture_argv("face", "/tmp/x/a.jpg").index("-i") + 1], "0")


class EndToEnd(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.out = os.path.join(self.dir, "samples")

    def test_a_voice_sample_is_enrolled_and_the_capture_is_removed(self):
        recorder = Recorder()
        enrol, log = stand_in_enrol(self.dir, {"person": "ann", "kind": "voice", "samples": 1, "records": []})
        answer = cap.capture_and_enrol({"kind": "voice", "name": "Ann", "consent": CONSENT, "out_dir": self.out, "seconds": 6},
                                       runner=recorder, enrol_script=enrol)
        self.assertEqual(answer["samples"], 1)
        with open(log) as f:
            sent = json.load(f)
        self.assertEqual(sent["kind"], "voice")
        self.assertEqual(sent["consent"], CONSENT)
        self.assertTrue(sent["file"].startswith(self.out))
        self.assertFalse(os.path.exists(sent["file"]), "the captured sound is removed after enrolment")
        self.assertEqual(oct(stat.S_IMODE(os.stat(self.out).st_mode)), "0o700")

    def test_the_capture_is_removed_even_when_enrolment_refuses(self):
        recorder = Recorder()
        enrol = os.path.join(self.dir, "refuses.py")
        with open(enrol, "w") as f:
            f.write("import sys\nsys.stdin.read()\nprint('{\"error\": \"No face was found in that picture.\"}')\nsys.exit(3)\n")
        with self.assertRaises(who_is_in.Refused):
            cap.capture_and_enrol({"kind": "face", "name": "Ann", "consent": CONSENT, "out_dir": self.out},
                                  runner=recorder, enrol_script=enrol)
        self.assertEqual(os.listdir(self.out), [])

    def test_a_failed_capture_says_why_and_enrols_nothing(self):
        enrol = os.path.join(self.dir, "never.py")
        with open(enrol, "w") as f:
            f.write("raise SystemExit('must not run')\n")
        with self.assertRaises(who_is_in.Refused) as caught:
            cap.capture_and_enrol({"kind": "voice", "name": "Ann", "consent": CONSENT, "out_dir": self.out},
                                  runner=Recorder(fail=True), enrol_script=enrol)
        self.assertIn("device busy", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
