"""backfill-who-is-in-this.py reads Files under the label its request names, and is refused by name when it names none."""
import json, os, subprocess, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PROGRAM = os.path.join(HERE, '..', 'do-work', 'backfill-who-is-in-this.py')


class BackfillNamesItsCaller(unittest.TestCase):
    def test_a_request_with_no_caller_is_refused_by_name_before_any_read(self):
        ran = subprocess.run([sys.executable, '-I', PROGRAM], input=json.dumps({"database": "none"}), capture_output=True, text=True)
        self.assertNotEqual(ran.returncode, 0)
        self.assertIn('caller_not_named', ran.stderr)


if __name__ == '__main__':
    unittest.main()
