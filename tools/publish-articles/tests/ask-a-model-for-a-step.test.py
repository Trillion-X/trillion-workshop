"""tests/ask-a-model-for-a-step.test.py: python3 -I tests/ask-a-model-for-a-step.test.py (a stub runner stands in for the model)."""
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parent.parent / "do-work" / "ask-a-model-for-a-step.py"


class Step(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.reader = self.script("reader.sh", "#!/bin/sh\necho held-key\n")

    def script(self, name, body):
        path = os.path.join(self.dir, name)
        Path(path).write_text(body)
        os.chmod(path, os.stat(path).st_mode | stat.S_IEXEC)
        return path

    def run_with(self, reply, finish="stop", extra=None, data=None, submit=None):
        answer = json.dumps({"choices": [{"message": {"content": reply}, "finish_reason": finish}], "usage": {"completion_tokens": 7}})
        runner = self.script("runner.sh", "#!/bin/sh\ncat <<'EOF'\n" + answer + "\nEOF\n")
        config = {"vault_reader": self.reader, "secret": "s", "ports": {}, "job": "j", "runner": [runner], "data_names": ["library"], **(extra or {})}
        submit = submit or {"required": ["slug", "picture"]}
        done = subprocess.run([sys.executable, "-I", str(TOOL), json.dumps(config), "do it", json.dumps(submit), json.dumps(data or {"passages": [{"id": "p@1"}]})],
                              capture_output=True, text=True)
        return done.returncode, done.stdout.strip(), done.stderr.strip()

    def test_a_whole_shaped_answer_is_printed(self):
        code, out, _ = self.run_with('```json\n{"slug": "a", "picture": "x"}\n```')
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"slug": "a", "picture": "x"})

    def test_a_cut_answer_is_refused_by_name(self):
        code, _, err = self.run_with('{"slug": "a", "picture": "x"}', finish="length")
        self.assertEqual(code, 1)
        self.assertIn("was cut (length", err)

    def test_not_json_and_missing_fields_are_refused(self):
        self.assertEqual(self.run_with("here you go")[0], 1)
        code, _, err = self.run_with('{"slug": "a"}')
        self.assertEqual(code, 1)
        self.assertIn("picture", err)

    def test_a_value_not_copied_from_the_data_is_refused_and_a_copied_one_passes(self):
        rule = {"must_be_copied_from": [{"field": "sources.*.passage", "from": "library.passages.*.id"}]}
        data = {"passages": [{"id": "p@1"}, {"id": "p@2"}]}
        ok = self.run_with('{"slug": "a", "picture": "x", "sources": [{"passage": "p@2"}]}', extra=rule, data=data)
        self.assertEqual(ok[0], 0)
        bad = self.run_with('{"slug": "a", "picture": "x", "sources": [{"passage": "p@9"}]}', extra=rule, data=data)
        self.assertEqual(bad[0], 1)
        self.assertIn("not copied from the data", bad[2])

    ARTICLE = {"type": "object", "required": ["sections", "short_version", "sources"], "properties": {
        "sections": {"type": "array", "items": {"type": "object", "required": ["heading", "paragraphs"], "properties": {"heading": {"type": "string"}, "paragraphs": {"type": "array", "minItems": 1}}}},
        "short_version": {"type": "array", "minItems": 3, "maxItems": 3, "items": {"type": "object", "required": ["text"]}},
        "sources": {"type": "array", "items": {"type": "object", "required": ["n", "title", "label", "href", "passage"]}}}}

    def test_a_nested_shape_the_step_declares_is_held_and_refused_by_path(self):
        wrong = {"short_version": [], "sections": [{"heading": "h", "level": 2, "body": "words"}], "sources": [{"passage": "p@1"}]}
        code, _, err = self.run_with(json.dumps(wrong), submit=self.ARTICLE)
        self.assertEqual(code, 1)
        self.assertIn("does not fit the declared shape", err)
        self.assertIn("sections/0", err)
        right = {"sections": [{"heading": "h", "paragraphs": [{"text": "words"}]}], "short_version": [{"text": "a"}, {"text": "b"}, {"text": "c"}],
                 "sources": [{"n": 1, "title": "t", "label": "l", "href": "/h", "passage": "p@1"}]}
        self.assertEqual(self.run_with(json.dumps(right), submit=self.ARTICLE)[0], 0)
        short = dict(right, short_version=[{"text": "a"}])
        self.assertEqual(self.run_with(json.dumps(short), submit=self.ARTICLE)[0], 1)

    def test_a_null_for_a_nullable_field_passes_the_copy_check(self):
        rule = {"must_be_copied_from": [{"field": "course_slug", "from": "library.passages.*.id"}]}
        self.assertEqual(self.run_with('{"slug": "a", "picture": "x", "course_slug": null}', extra=rule, data={"passages": [{"id": "p"}]})[0], 0)


if __name__ == "__main__":
    unittest.main()
