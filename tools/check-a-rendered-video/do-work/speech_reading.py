"""Hearing speech for the plan and cut checks (check_plan_cuts.py, check_cut_speech.py): a reader that turns a wav into text, the
words of a text as the checks compare them, and a stretch of a media file cut out as a 16 kHz mono wav.

The reader is the person's choice: `--reader '["cmd", "arg", ...]'` runs that command with the wav added as its last argument and
reads the text it prints. Otherwise the audio-transcription tool reads with `--model` and `--language`.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path
sys.path.insert(1, str(__import__('pathlib').Path(__file__).resolve().parents[2] / 'content-identity' / 'read-data'))
from made_from import FFMPEG  # noqa: E402  the one way to run ffmpeg: it records what each file it writes was made from

AUDIO_TRANSCRIPTION = Path(__file__).resolve().parents[2] / 'audio-transcription'
sys.path.insert(0, str(AUDIO_TRANSCRIPTION / 'do-work'))
import whisper_here  # noqa: E402
from tool_python import tool_python  # noqa: E402

DEFAULT_MODEL = 'auto'


def use_hearing_python():
    """Start the CLI with the audio-transcription environment so all WAVs share its loaded model."""
    if any(arg == '--reader' or arg.startswith('--reader=') for arg in sys.argv[1:]):
        return
    python = tool_python()
    if python != sys.executable:
        os.execv(python, [python, '-I', *sys.argv])


def add_reader_options(ap):
    ap.add_argument('--reader', help='a JSON list: the command that reads a wav (given as its last argument) and prints its words')
    ap.add_argument('--model', default=DEFAULT_MODEL, help=f'the audio-transcription model when no --reader is given (default {DEFAULT_MODEL})')
    ap.add_argument('--language', help='the language to hear (default: it detects)')


def reader_of(args):
    """a function wav path -> the text heard in it"""
    if args.reader:
        argv = json.loads(args.reader)
        if not isinstance(argv, list) or not argv:
            raise SystemExit('--reader is a JSON list: the command and its arguments, the wav is added last')

        def read(wav):
            r = subprocess.run([*map(str, argv), str(wav)], capture_output=True, text=True)
            if r.returncode:
                raise SystemExit(f'the reader {argv[0]} failed on {wav}: {r.stderr.strip()[-400:]}')
            return r.stdout.strip()
        return read
    model = whisper_here.hearing_model(args.model)
    if model == 'auto' and args.model != 'auto':
        raise SystemExit(f'unknown audio-transcription model {args.model!r}; give a supported model or use --reader')

    def read(wav):
        try:
            heard = whisper_here.hear(str(wav), model, args.language, work_dir=Path(wav).parent, allow_silence=True)
            return heard['text'].strip()
        except ImportError as error:
            requirements = AUDIO_TRANSCRIPTION / 'hearing' / 'requirements.txt'
            raise SystemExit(f'no hearing environment: install {requirements} in the audio-transcription tool environment, '
                             'or give --reader, a command that prints the words of a WAV') from error
    return read


def words(text):
    """the words of a text as the checks compare them: lower case, a possessive 's dropped, hyphens split, punctuation gone"""
    return re.sub(r"[^a-z0-9' ]", ' ', re.sub(r"'s\b", '', text.lower().replace('’', "'")).replace('-', ' ')).split()


def cut_audio(source, start, end, out):
    """source seconds start..end of a media file as a 16 kHz mono wav"""
    subprocess.run([FFMPEG, '-nostdin', '-loglevel', 'error', '-y', '-ss', f'{start:.3f}', '-to', f'{end:.3f}', '-i', str(source),
                    '-vn', '-ac', '1', '-ar', '16000', str(out)], check=True)
