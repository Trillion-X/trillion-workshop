import copy, json, os, subprocess, sys, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
PROG = os.path.join(HERE, "..", "do-work", "check_a_script_teaches_one_topic.py")

def run(req):
    p = subprocess.run([sys.executable, "-I", PROG], input=json.dumps(req), capture_output=True, text=True)
    assert p.returncode == 0, p.stderr
    return json.loads(p.stdout)

def fixture(name):
    with open(os.path.join(HERE, "fixtures", name)) as f:
        return json.load(f)

class T(unittest.TestCase):
    def test_a_script_on_the_this_topic_passes(self):
        out = run(fixture("one-topic-script.json"))
        self.assertEqual(out["problems"], [])
        self.assertEqual((out["topics"], out["beats"]), (6, 7))

    def test_a_script_with_no_topic_and_beats_without_topics_is_refused(self):
        out = run(fixture("codex-24-beat-script.json"))
        self.assertEqual(out["beats"], 24)
        self.assertEqual(len(out["problems"]), 25)
        self.assertIn("the script names no topic: hand in topic, the one thing this piece teaches", out["problems"])
        self.assertTrue(all(": no topic" in p for p in out["problems"][1:]))

    def test_a_beat_on_another_topic_is_refused(self):
        req = fixture("one-topic-script.json")
        req["answer"]["beats"][2]["topic"] = "Firing the hips"
        out = run(req)
        self.assertEqual(len(out["problems"]), 1)
        self.assertIn("another topic", out["problems"][0])
        self.assertIn(req["answer"]["beats"][2]["id"], out["problems"][0])

    def test_the_topic_compares_without_case_or_punctuation(self):
        req = fixture("one-topic-script.json")
        req["answer"]["topic"] = req["answer"]["topic"].upper().replace(":", " -")
        for b in req["answer"]["beats"]:
            b["topic"] = req["answer"]["topic"]
        self.assertEqual(run(req)["problems"], [])

    def test_a_script_topic_that_is_not_the_this_topic_is_refused(self):
        req = fixture("one-topic-script.json")
        req["format"]["topics"][0]["piece"], req["format"]["topics"][1]["piece"] = "later episode", "this"
        out = run(req)
        self.assertTrue(any("is not the format's 'this' topic" in p for p in out["problems"]))

    def test_a_format_without_exactly_one_this_topic_is_refused(self):
        req = fixture("one-topic-script.json")
        none = copy.deepcopy(req); none["format"]["topics"][0]["piece"] = "later episode"
        two = copy.deepcopy(req); two["format"]["topics"][1]["piece"] = "this"
        missing = {"answer": req["answer"], "format": {}}
        self.assertIn("marks 0 topics", run(none)["problems"][0])
        self.assertIn("marks 2 topics", run(two)["problems"][0])
        self.assertIn("has no topics", run(missing)["problems"][0])

    def test_an_empty_request_answers_instead_of_failing(self):
        out = run({})
        self.assertEqual(out["beats"], 0)
        self.assertEqual(len(out["problems"]), 2)

if __name__ == "__main__":
    unittest.main()
