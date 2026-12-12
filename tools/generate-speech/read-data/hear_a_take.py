"""Hears one take of a line the way the line will be heard, and says whether every word was heard as written.

usage: hear_a_take.py --text TEXT --take FILE.wav [--context FILE] [--settings read-data/hear-takes.json]

Three hearings with the settings' model (whisper large-v3-turbo by default):
  whole    the take alone: its words must equal the line's words, in order
  head     the take's first head_s seconds alone: the words heard, less the last (it may be cut mid-word), must be the start of
           the line's words
  context  only with --context: the last context_lead_s seconds of that file (the cut's sound just before the line), then the
           take: the line's words must be heard as one run in it
Words are compared as they are said, written and heard alike (see `words`): accents folded ("Möbius" = "mobius"), an address said out ("x.com/a" = "x dot com slash a"), symbols and numbers said out ("5%" = "five percent"), lower-case, without punctuation, with the settings' spoken_forms ("going to" = "gonna") read either way.
Prints one JSON object: {heard: {whole, head, context?}, matches: {whole, head, context?}, heard_as_written: bool}.
Pure functions (words, is_start_of, holds_run, judge) carry the decisions; main() only reads sound and calls them."""
import argparse
import json
import re
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

SETTINGS = Path(__file__).resolve().parent / 'hear-takes.json'


ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
        'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
SYMBOLS = {'&': ' and ', '%': ' percent ', '@': ' at ', '+': ' plus '}
ADDRESS = re.compile(r'\b(?:https?://)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:/[^\s,;]*)?', re.I)
FORMS = json.loads((Path(__file__).resolve().parent / 'spoken-forms.json').read_text(encoding='utf8'))
MONEY = re.compile('(' + '|'.join(re.escape(k) for k in FORMS['money']) + r')\s?(\d[\d,]*(?:\.\d+)?)(?:\s?(' + '|'.join(FORMS['scales']) + r')\b)?', re.I)
SAME_SOUND = {word: group[0] for group in FORMS['homophones'] for word in group}


def cardinal(n):
    """an integer in the words it is said with ("two thousand twenty six")"""
    if n >= 10 ** 12:
        return str(n)
    if n < 20:
        return ONES[n]
    if n < 100:
        return TENS[n // 10] + (' ' + ONES[n % 10] if n % 10 else '')
    if n < 1000:
        return ONES[n // 100] + ' hundred' + (' ' + cardinal(n % 100) if n % 100 else '')
    for size, name in ((10 ** 9, 'billion'), (10 ** 6, 'million'), (1000, 'thousand')):
        if n >= size:
            return cardinal(n // size) + ' ' + name + (' ' + cardinal(n % size) if n % size else '')


def said_money(match):
    """an amount the way it is said, from spoken-forms.json: "$40" is "40 dollars", "$1" is "1 dollar", "$3.50" is
    "3 dollars 50 cents", "$1.5 million" is "1.5 million dollars" """
    names = FORMS['money'][match.group(1)]
    amount = match.group(2).replace(',', '')
    whole, _, cents = amount.partition('.')
    scale = match.group(3)
    if scale or len(cents) != 2:
        return f" {amount}{' ' + scale.lower() if scale else ''} {names['one'] if amount == '1' else names['many']} "
    said = f"{whole} {names['one'] if whole == '1' else names['many']}"
    if int(cents):
        said += f" {int(cents)} {names['cent_one'] if int(cents) == 1 else names['cent_many']}"
    return f' {said} '


def said_address(match):
    """an address the way it is said: x.com/a-b is "x dot com slash a dash b" (the scheme and "www." are not said)"""
    text = re.sub(r'^(?:https?://)?(?:www\.)?', '', match.group(0), flags=re.I)
    return ' ' + text.replace('.', ' dot ').replace('/', ' slash ').replace('-', ' dash ') + ' '


def words(text, spoken_forms=None):
    """The words of a line as they are heard, the one way for what was written and what was heard: accents folded ("Möbius" is
    "mobius"), an address said out ("x.com/a" is "x dot com slash a"), symbols and numbers said out ("5%" is "five percent",
    "3.5" is "three point five"), money said out ("$40" is "forty dollars"), then case and punctuation dropped, the settings'
    spoken_forms read either way, and each word of a spoken-forms.json homophone group made the group's first word ("queue" is "cue")."""
    t = ''.join(c for c in unicodedata.normalize('NFKD', str(text)) if not unicodedata.combining(c)).replace('’', "'")
    t = ADDRESS.sub(said_address, t)
    t = re.sub(r'(?<=\d),(?=\d{3}\b)', '', t)
    t = MONEY.sub(said_money, t)
    t = re.sub(r'(?<=\d)\.(?=\d)', ' point ', t)
    for symbol, spoken in SYMBOLS.items():
        t = t.replace(symbol, spoken)
    t = re.sub(r'\d+', lambda m: ' ' + cardinal(int(m.group(0))) + ' ', t)
    t = ' ' + re.sub(r"[^a-z0-9' ]+", ' ', t.lower()) + ' '
    for long, short in (spoken_forms or {}).items():
        t = t.replace(f' {long} ', f' {short} ')
    return [SAME_SOUND.get(w, w) for w in t.split()]




def is_start_of(heard, want):
    """the heard words, less the last one (a window may end mid-word), begin the wanted words"""
    head = heard[:-1] if len(heard) > 1 else heard
    return len(head) <= len(want) and want[:len(head)] == head


def holds_run(heard, want):
    """the wanted words appear in the heard words as one unbroken run"""
    n = len(want)
    return n == 0 or any(heard[i:i + n] == want for i in range(len(heard) - n + 1))


def judge(text, whole, head, context=None, spoken_forms=None):
    want = words(text, spoken_forms)
    m = {'whole': words(whole, spoken_forms) == want, 'head': is_start_of(words(head, spoken_forms), want)}
    if context is not None:
        m['context'] = holds_run(words(context, spoken_forms), want)
    return {'matches': m, 'heard_as_written': all(m.values())}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--text', required=True)
    ap.add_argument('--take', required=True)
    ap.add_argument('--context')
    ap.add_argument('--settings', default=str(SETTINGS))
    a = ap.parse_args(argv)
    s = json.loads(Path(a.settings).read_text())
    import mlx_whisper  # only here: the pure functions above need no model
    hear = lambda f: mlx_whisper.transcribe(str(f), path_or_hf_repo=s['model'])['text'].strip()
    with tempfile.TemporaryDirectory(dir=Path(a.take).resolve().parent) as tmp:
        head_f = Path(tmp) / 'head.wav'
        subprocess.run([FFMPEG, '-y', '-loglevel', 'error', '-t', str(s['head_s']), '-i', a.take, str(head_f)], check=True)
        heard = {'whole': hear(a.take), 'head': hear(head_f)}
        if a.context:
            lead, ctx = Path(tmp) / 'lead.wav', Path(tmp) / 'ctx.wav'
            subprocess.run([FFMPEG, '-y', '-loglevel', 'error', '-sseof', f"-{s['context_lead_s']}", '-i', a.context, '-vn',
                            '-ac', '1', '-ar', '24000', str(lead)], check=True)
            subprocess.run([FFMPEG, '-y', '-loglevel', 'error', '-i', str(lead), '-i', a.take, '-filter_complex',
                            '[0:a]aresample=24000,aformat=channel_layouts=mono[a];[1:a]aresample=24000,aformat=channel_layouts=mono[b];'
                            '[a][b]concat=n=2:v=0:a=1', str(ctx)], check=True)
            heard['context'] = hear(ctx)
    print(json.dumps({'heard': heard, **judge(a.text, heard['whole'], heard['head'], heard.get('context'), s.get('spoken_forms'))}))


if __name__ == '__main__':
    sys.exit(main())
