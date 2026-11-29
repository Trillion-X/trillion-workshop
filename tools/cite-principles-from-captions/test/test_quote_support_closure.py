"""A kept requote must retain every required token, while punctuation keeps ordinary word boundaries."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "read-data"))
import extraction as x  # noqa: E402

RULE = {"words": r"\$?\d[\d,.]*(?:\s?(?:million|billion|thousand|bn|%|x|k|m|b))?|\b[A-Z][a-z][A-Za-z'’-]*",
        "neighbour_lines": 1, "least_words": 4, "most_words": 25, "also_in": ["title"]}


class QuoteSupportClosureTest(unittest.TestCase):
    def carry(self, statement, segs, quote=None, rule=None, within=None, title=""):
        captions = x.Captions(segs, duration=30)
        placed = x.place_quote(captions, quote or segs[0][1], most_words=25)
        self.assertIsNotNone(placed)
        rule = rule or RULE
        kept, missing = x.carried(rule, statement, captions, placed,
                                  within or (0, len(captions.words)), {"title": title})
        if kept:
            supplied = x._support_tokens(kept["quote"]) | x._support_tokens(title)
            self.assertTrue(set(x.content_words(rule, statement)) <= supplied)
            self.assertIn(kept["quote"], captions.text)
            self.assertLessEqual(len(x.quote_words(kept["quote"])), rule.get("most_words", 25))
        return kept, missing

    def test_actual_make_com_name_is_supported_without_shortening_the_brand(self):
        # Original399: 4mWr6lMzFe4, slot 561d8091..., raw row 3.
        statement = "Start with Make.com if you have zero technical experience to ease into building no-code flows."
        quote = "I would start with make.com that's that purple platform that we were looking at earlier"
        kept, missing = self.carry(statement, [[0, quote]])
        self.assertIsNotNone(kept)
        self.assertEqual(missing, [])
        self.assertIn("make.com", kept["quote"])

    def test_nonnumeric_internal_punctuation_follows_caption_word_boundaries(self):
        for spelling in ("Porto,Ana", "Porto.Ana", "Porto-Ana", "Porto. Ana"):
            with self.subTest(spelling=spelling):
                kept, missing = self.carry("Move to Porto for the work.", [[0, "we moved to " + spelling + " for the work"]])
                self.assertIsNotNone(kept)
                self.assertEqual(missing, [])
        self.assertEqual(x._support_tokens("O’Neil,Porto"), {"o'neil", "porto"})

    def test_nonnumeric_neighbour_tokens_can_requote_without_crossing_the_part(self):
        quote = "we chose a place for the work"
        segs = [[0, quote], [10, "it was Porto,Ana suggested it"]]
        kept, missing = self.carry("Move to Porto for the work.", segs, quote)
        self.assertIsNotNone(kept)
        self.assertEqual(missing, [])
        self.assertTrue(kept["requoted"])
        c = x.Captions(segs, 30)
        kept, missing = self.carry("Move to Porto for the work.", segs, quote, within=c.word_range(0, 1))
        self.assertEqual((kept, missing), (None, ["porto"]))

    def test_no_prefix_support_is_invented_for_joined_words_or_numeric_lexemes(self):
        for wanted, source in (("Porto", "Portoana"), ("Make", "Makecom"), ("100", "100k"),
                               ("20%", "20"), ("12x", "12"), ("100", "100kg")):
            with self.subTest(wanted=wanted, source=source):
                kept, missing = self.carry("Keep " + wanted + " for later.", [[0, "we kept " + source + " for later work"]])
                self.assertEqual((kept, missing), (None, [wanted.lower()]))

    def test_requote_keeps_name_that_was_already_in_the_original_quote(self):
        quote = "we moved the factory to Porto after looking at a lot of places nearby"
        segs = [[0, quote], [10, "eventually the gross margin climbed to 62% after that"]]
        kept, missing = self.carry("Moving to Porto lifted the margin to 62%.", segs, quote)
        self.assertEqual(missing, [])
        self.assertIsNotNone(kept)
        self.assertTrue(kept["requoted"])
        self.assertIn("Porto", kept["quote"])
        self.assertIn("62%", kept["quote"])

    def test_all_tokens_present_separately_but_not_in_one_capped_quote_is_held(self):
        quote = "we moved the factory to Porto after looking at a lot of places nearby"
        segs = [[0, quote], [10, "eventually the gross margin climbed to 62% after that"]]
        kept, _ = self.carry("Moving to Porto lifted the margin to 62%.", segs, quote,
                             rule={**RULE, "most_words": 4})
        self.assertIsNone(kept)

    def test_only_explicitly_allowed_metadata_can_supply_a_token_outside_the_requote(self):
        quote = "we moved the factory to Porto after looking at a lot of places nearby"
        segs = [[0, quote], [10, "eventually the gross margin climbed to 62% after that"]]
        kept, missing = self.carry("Moving to Porto lifted the margin to 62%.", segs, quote,
                                   rule={**RULE, "most_words": 4}, title="Porto")
        self.assertIsNotNone(kept)
        self.assertEqual(missing, [])
        kept, _ = self.carry("Moving to Porto lifted the margin to 62%.", segs, quote,
                             rule={**RULE, "most_words": 4, "also_in": []}, title="Porto")
        self.assertIsNone(kept)

    def test_original_quote_support_is_not_retained_when_its_other_token_is_outside_the_part(self):
        quote = "we moved the factory to Porto after looking at a lot of places nearby"
        segs = [[0, quote], [10, "eventually the gross margin climbed to 62% after that"]]
        c = x.Captions(segs, 30)
        kept, missing = self.carry("Moving to Porto lifted the margin to 62%.", segs, quote,
                                   within=c.word_range(0, 1))
        self.assertEqual((kept, missing), (None, ["62%"]))

    def test_actual_subscriber_example_retains_all_three_numbers_or_is_held(self):
        # Original399: XIBEPpN0VV8, slot 1da02821..., raw row 4. Exact caption lines 1293–1299.
        segs = [[2527.5, "15 or 20 or $30 a month at around 10,000"],
                [2530.7, "subscribers assuming that you're doing"],
                [2532.0, "it right you probably have somewhere"],
                [2534.5, "between a, to maybe 1500 people that"],
                [2536.6, "will purchase something that you put out"],
                [2538.8, "that's less than 20 or $30 um a month I"],
                [2541.4, "want to say uh and so if you do the math"]]
        quote = ("assuming that you're doing it right you probably have somewhere between a, to maybe 1500 people "
                 "that will purchase something that you put out that's less than 20 or $30")
        statement = "With 10,000 subscribers, you can have around 1,500 people willing to pay $30 a month for a community."
        kept, missing = self.carry(statement, segs, quote, rule={**RULE, "least_words": 8})
        self.assertIsNotNone(kept)
        self.assertEqual(missing, [])
        self.assertEqual(set(x.content_words(RULE, statement)), {"10000", "1500", "30"})
        self.assertTrue({"10000", "1500", "30"} <= x._support_tokens(kept["quote"]))
        kept, _ = self.carry(statement, segs, quote, rule={**RULE, "least_words": 8, "most_words": 8})
        self.assertIsNone(kept)


if __name__ == "__main__":
    unittest.main()
