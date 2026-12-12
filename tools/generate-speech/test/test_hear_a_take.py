"""hear_a_take.py's decisions, without a model: the words, a cut-short window, a run inside the context, the verdict."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'read-data'))
from hear_a_take import holds_run, is_start_of, judge, words  # noqa: E402

LINE = 'Some coaches say the shoulders start it. So check your own swing.'


def test_words_drop_case_and_punctuation_and_read_spoken_forms():
    assert words("You're GOING to lag, right?", {'going to': 'gonna'}) == ["you're", 'gonna', 'lag', 'right']


def test_a_take_heard_as_written_passes_all_three():
    v = judge(LINE, LINE, 'Some coaches say the shoulders start it, so ch', 'up here. ' + LINE)
    assert v == {'matches': {'whole': True, 'head': True, 'context': True}, 'heard_as_written': True}


def test_started_for_start_it_fails_the_window_and_the_context():
    v = judge(LINE, LINE, 'Some coaches say the shoulders started, so check', 'up here. Some coaches say the shoulders started so check your own swing.')
    assert v['matches'] == {'whole': True, 'head': False, 'context': False} and not v['heard_as_written']


def test_a_window_may_end_mid_word_but_not_earlier():
    assert is_start_of(words('some coaches say the shoul'), words(LINE))
    assert not is_start_of(words('some coach say the shoul'), words(LINE))


def test_without_context_two_hearings_decide():
    assert judge(LINE, LINE, 'Some coaches say')['matches'] == {'whole': True, 'head': True}


def test_a_run_must_be_unbroken():
    assert holds_run(words('a b c d'), words('b c'))
    assert not holds_run(words('a b x c d'), words('b c'))


def test_the_brand_with_its_accent_is_heard_as_written():
    line = 'Welcome to Möbius, where we make this.'
    assert words(line) == ['welcome', 'to', 'mobius', 'where', 'we', 'make', 'this']
    assert judge(line, 'Welcome to Mobius where we make this.', 'Welcome to Mobius where')['heard_as_written']


def test_an_address_is_heard_as_it_is_said_whichever_way_the_hearer_writes_it():
    line = 'Find it at x.com/clips-today today.'
    for heard in ('Find it at x dot com slash clips dash today today.', 'Find it at x.com/clips-today today.',
                  'Find it at https://www.x.com/clips-today today.'):
        assert judge(line, heard, 'Find it at x dot')['matches']['whole'], heard
    assert not judge(line, 'Find it at y dot com slash clips dash today today.', 'Find it at')['matches']['whole']


def test_numbers_and_symbols_are_heard_as_they_are_said():
    line = 'About 5% of the 1,250 players hit 3.5 serves in 2026 & won.'
    heard = 'About five percent of the one thousand two hundred fifty players hit three point five serves in two thousand twenty six and won.'
    assert words(line) == words(heard)
    assert judge(line, heard, 'About five percent')['heard_as_written']


def test_a_real_mismatch_still_fails():
    line = 'Find it at x.com/clips-today, 5% off.'
    assert not judge(line, 'Find it at x dot com slash clips dash today, 6 percent off.', 'Find it at')['matches']['whole']
    assert not judge('Welcome to Möbius.', 'Welcome to Mobius shop.', 'Welcome to')['matches']['whole']
    assert words('U.S. players') == ['u', 's', 'players']


def test_money_is_heard_as_it_is_said_whichever_way_it_is_written():
    # Dec 9 2026: V2 line 3 reads "$N"; the take says "N dollars".
    for said in ('40 dollars', 'forty dollars', '$40', '$ 40'):
        assert words(said) == ['forty', 'dollars'], said
    assert words('$1') == ['one', 'dollar']
    assert words('$3.50') == words('three dollars fifty cents')
    assert words('$1,250') == words('one thousand two hundred fifty dollars')
    assert words('$1.5 million') == words('one point five million dollars')
    assert words('Pay £5 or €5') == words('Pay five pounds or five euros')
    assert not judge('Pay $40 today.', 'Pay 50 dollars today.', 'Pay 50')['matches']['whole']
    assert judge('Pay $40 today.', 'Pay forty dollars today.', 'Pay forty')['heard_as_written']


def test_homophones_are_one_word_only_where_the_table_says_so():
    # Dec 9 2026: V2 line 29 reads "cue"; the transcriber wrote "queue".
    assert words('Wait for the cue') == words('Wait four the queue')
    assert words("It's there, write too two") == words('Its their right to to')
    assert words('they’re here') == words('there here')
    assert words('the cue') != words('the cute')
    assert words('a cue') != words('a cues')
    assert not judge('Wait for the cue.', 'Wait for the cute.', 'Wait for the')['matches']['whole']
    assert judge('Wait for the cue.', 'Wait for the queue.', 'Wait for the')['heard_as_written']
