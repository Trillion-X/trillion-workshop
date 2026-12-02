"""Hears one take of a line the way the line will be heard, and says whether every word was heard as written.

usage: hear_a_take.py --text TEXT --take FILE.wav [--context FILE] [--settings read-data/hear-takes.json]

Three hearings with the settings' model (whisper large-v3-turbo by default):
  whole    the take alone: its words must equal the line's words, in order
  head     the take's first head_s seconds alone: the words heard, less the last (it may be cut mid-word), must be the start of
           the line's words
  context  only with --context: the last context_lead_s seconds of that file (the cut's sound just before the line), then the
           take: the line's words must be heard as one run in it
Words are compared lower-case, without punctuation, with the settings' spoken_forms ("going to" = "gonna") read either way.
Prints one JSON object: {heard: {whole, head, context?}, matches: {whole, head, context?}, heard_as_written: bool}.
Pure functions (words, is_start_of, holds_run, judge) carry the decisions; main() only reads sound and calls them."""
import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

SETTINGS = Path(__file__).resolve().parent / 'hear-takes.json'


def words(text, spoken_forms=None):
    t = ' ' + re.sub(r"[^a-z0-9' ]+", ' ', str(text).lower().replace('’', "'")) + ' '
    for long, short in (spoken_forms or {}).items():
        t = t.replace(f' {long} ', f' {short} ')
    return t.split()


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
        subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-t', str(s['head_s']), '-i', a.take, str(head_f)], check=True)
        heard = {'whole': hear(a.take), 'head': hear(head_f)}
        if a.context:
            lead, ctx = Path(tmp) / 'lead.wav', Path(tmp) / 'ctx.wav'
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-sseof', f"-{s['context_lead_s']}", '-i', a.context, '-vn',
                            '-ac', '1', '-ar', '24000', str(lead)], check=True)
            subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', str(lead), '-i', a.take, '-filter_complex',
                            '[0:a]aresample=24000,aformat=channel_layouts=mono[a];[1:a]aresample=24000,aformat=channel_layouts=mono[b];'
                            '[a][b]concat=n=2:v=0:a=1', str(ctx)], check=True)
            heard['context'] = hear(ctx)
    print(json.dumps({'heard': heard, **judge(a.text, heard['whole'], heard['head'], heard.get('context'), s.get('spoken_forms'))}))


if __name__ == '__main__':
    sys.exit(main())
