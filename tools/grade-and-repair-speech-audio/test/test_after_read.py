"""read-data/grade_rules.py after_read: a remaster that changes a word is never used."""
import os, sys, unittest
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'read-data'))
import grade_rules  # noqa: E402


class AfterRead(unittest.TestCase):
    def test_every_word_kept_uses_the_remaster(self):
        self.assertEqual(grade_rules.after_read('remaster', 0, 2, False), ('remaster', True, None))

    def test_one_lost_word_goes_to_clone(self):
        grade, use, why = grade_rules.after_read('remaster', 1, 1, False)
        self.assertEqual((grade, use), ('clone', False))
        self.assertIn('1 word', why)

    def test_words_in_doubt_keep_the_untouched_recording(self):
        grade, use, why = grade_rules.after_read('remaster', 2, 3, True)
        self.assertEqual((grade, use), ('remaster', False))
        self.assertIn('untouched', why)


if __name__ == '__main__':
    unittest.main()
