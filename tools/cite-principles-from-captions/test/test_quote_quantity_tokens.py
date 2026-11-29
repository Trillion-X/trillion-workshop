"""Quote-carry is lexical evidence only: attached units must survive comparison."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "read-data"))
import extraction as x  # noqa: E402

RULE = {"words": r"\$?\d[\d,.]*(?:\s?(?:million|billion|thousand|bn|%|x|k|m|b))?|\b[A-Z][a-z][A-Za-z'’-]*",
        "neighbour_lines": 1, "least_words": 4, "most_words": 25, "also_in": ["title", "desc"]}
QUOTE = "the total is going to be somewhere around 75 bucks. Okay? I'm leaving a little bit of a buffer here"


class QuoteQuantityTokensTest(unittest.TestCase):
    def carry(self, statement, quote, title="", nearby=None, within=None, rule=None):
        captions = x.Captions(nearby or [[0, quote]], duration=30)
        placed = x.place_quote(captions, quote)
        self.assertIsNotNone(placed)
        kept, missing = x.carried(rule or RULE, statement, captions, placed,
                                  within or (0, len(captions.words)), {"title": title})
        return kept, missing, captions

    def test_actual_pilot_budget_does_not_take_100k_title_as_100_support(self):
        statement = ("With a $100 launch budget, aim to spend around $75 on the initial cold-email setup "
                     "so you still have money for automation tools.")
        kept, missing, _ = self.carry(statement, QUOTE, "How to make $100k")
        self.assertEqual((kept, missing), (None, ["100"]))

    def test_opposing_units_in_either_direction_cannot_support_each_other(self):
        for wanted, source in [("100", "100k"), ("100k", "100"), ("20%", "20"), ("20", "20%"),
                               ("12x", "12"), ("12", "12x"), ("5m", "5b"), ("5bn", "5b"),
                               ("1.5k", "1.5"), ("7million", "7")]:
            for support in ("title", "quote", "neighbour"):
                with self.subTest(wanted=wanted, source=source, support=support):
                    quote = "we keep a little buffer for later work"
                    title = "This costs " + source if support == "title" else ""
                    nearby = None
                    if support == "quote":
                        quote = "we keep " + source + " as a buffer for later work"
                    elif support == "neighbour":
                        nearby = [[0, quote], [10, "this costs " + source + " for the work"]]
                    kept, missing, _ = self.carry("Keep " + wanted + " for later work.", quote, title, nearby)
                    self.assertEqual((kept, missing), (None, [wanted]))

    def test_matching_attached_units_are_supported(self):
        for number in ("100k", "20%", "12x", "5bn", "7million", "1.5k"):
            with self.subTest(number=number):
                kept, missing, _ = self.carry("Keep " + number + " for later.", "we keep a buffer here", "This costs " + number)
                self.assertIsNotNone(kept)
                self.assertEqual(missing, [])

    def test_comma_dollar_case_apostrophe_and_sentence_punctuation_compatibility(self):
        self.assertEqual(x._number_or_word("$1,200"), x._number_or_word("1200"))
        self.assertIn("1200", x._support_tokens("($1,200),"))
        self.assertIn("o'neil", x._support_tokens("O’Neil!"))
        kept, missing, _ = self.carry("Keep $1,200 for later.", "we keep a buffer here", "This costs 1200.")
        self.assertIsNotNone(kept)
        self.assertEqual(missing, [])

    def test_percent_neighbour_requote_is_a_real_caption_substring_with_seconds(self):
        quote = "once we moved the factory to Porto"
        nearby = [[0, "we tried a lot of things that year"], [5, "and honestly the gross margin got to 62%"],
                  [10, quote], [15, "which changed everything for the brand"]]
        kept, missing, captions = self.carry("Moving the factory to Porto lifted gross margin to 62%.", quote, nearby=nearby)
        self.assertEqual(missing, [])
        self.assertTrue(kept["requoted"])
        self.assertIn("62%", kept["quote"])
        self.assertIn(kept["quote"], captions.text)
        self.assertEqual((kept["t"], kept["t_end"]), (5, 15))
        self.assertEqual(x.place_quote(captions, kept["quote"])["quote"], kept["quote"])

    def test_matching_neighbor_units_and_formatted_quantity_are_preserved_at_quote_edges(self):
        for number, wanted in (("20%", "20%"), ("12x", "12x"), ("100k", "100k"), ("$1,200", "1200")):
            with self.subTest(number=number):
                quote = "we keep a buffer for later work"
                kept, missing, captions = self.carry("Keep " + wanted + " for later.", quote,
                    nearby=[[0, quote], [10, "save " + number]], rule={**RULE, "least_words": 1})
                self.assertEqual(missing, [])
                self.assertIn(number, kept["quote"])
                self.assertIn(kept["quote"], captions.text)
                self.assertEqual((kept["t"], kept["t_end"]), (10, 30))

    def test_neighbour_support_cannot_cross_the_part_the_model_read(self):
        quote = "we keep a buffer for later work"
        nearby = [[0, "save 62% for later"], [10, quote]]
        captions = x.Captions(nearby, 30)
        kept, missing, _ = self.carry("Keep 62% for later.", quote, nearby=nearby, within=captions.word_range(1, 2))
        self.assertEqual((kept, missing), (None, ["62%"]))

    def test_partial_comma_number_outside_a_word_window_is_not_support(self):
        quote = "we keep a buffer for later work"
        nearby = [[0, "save $1,200"], [10, quote]]
        kept, missing, _ = self.carry("Keep 1200 for later.", quote, nearby=nearby, within=(2, 10))
        self.assertEqual((kept, missing), (None, ["1200"]))

    def test_word_cap_counts_caption_words_even_when_one_token_has_two_word_pieces(self):
        quote = "we keep a buffer for later work"
        nearby = [[0, quote], [10, "1200 spacer spacer spacer spacer 20%"]]
        kept, _, _ = self.carry("Keep 1200 and 20% for later.", quote, nearby=nearby, rule={**RULE, "most_words": 5})
        self.assertIsNone(kept)
        # A formatted number contains two caption-word pieces and cannot sneak under a cap of one.
        kept, _, _ = self.carry("Keep 1200 for later.", quote, nearby=[[0, quote], [10, "save $1,200"]],
                                rule={**RULE, "least_words": 1, "most_words": 1})
        self.assertIsNone(kept)


if __name__ == "__main__":
    unittest.main()
