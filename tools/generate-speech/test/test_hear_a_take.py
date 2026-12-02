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
