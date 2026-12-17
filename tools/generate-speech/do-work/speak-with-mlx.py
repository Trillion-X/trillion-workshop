# tools/generate-speech/do-work/speak-with-mlx.py (moved from the product repo's computer/speak-with-mlx.py)
#
# Purpose: say words out loud with a speech model on this computer's own chip (mlx-audio), so Trillion speaks in a
# natural voice, the person's own cloned voice or a neutral one, and nobody pays for it. It is the program of the
# `programs` rows of read-data/speak.json, run by read-data/speak.mjs (tool:say-with-a-voice-model and tool:voices):
#
#   python3 speak-with-mlx.py once                            answers the one JSON request read from standard input
#   python3 speak-with-mlx.py lines                           answers one JSON request a line, one answer a line, until
#                                                             standard input ends: the model is loaded once for all of them
#
# A request is one of:
#   { "say": { text, model, takes, speaker?, lang_code?, reference?, reference_text?, out, loudness, most_chars?,
#              sentences_per_call?, pause_seconds?, delivery_contract?, delivery? } }
#   (always at the voice's natural pace: the speed a person sets is applied by whoever plays the sound). With the clone
#   engine's `delivery_contract` (Ming Tiny) the text may hold its sound tags ([Laughter], [Sigh], ...) and `delivery`
#   one control (ming_delivery); the text is said `sentences_per_call` sentences a call, joined by `pause_seconds`.
#       -> { out, seconds, sample_rate, took_seconds, first_sound_seconds, peak, delivery? }
#   { "ends": { recording, text, hear_model, floor_db, window_seconds, fade_seconds, language? } }
#       -> { cut, at_seconds?, was_seconds?, why?, heard, took_seconds }   the recording cut in place (invariant 6)
#   { "reference": { recording, out, hear_model, window, fade_seconds } }
#       -> { out, text, start, end, seconds }
#
# Invariants:
#   1. Nothing leaves this computer: the model runs here, the sound is written to `out`, the answer is printed.
#   2. A cloned voice is only ever made from a reference that ends where a sentence ends, with a pause after it, and
#      whose words are exactly what is said in it (`reference` picks that window from any recording, heard with
#      mlx-whisper's word timings). A reference cut mid-sentence makes the model say its last words again before the
#      text ("Going ...", measured 2026-10-07 with both clone models then tried), so no other kind is made here.
#   3. The sound is brought to one loudness (`loudness.rms_dbfs`, never above `loudness.peak`): cloned voices come
#      out about 9 dB quieter than neutral ones, and a peak above full scale would clip (crackle).
#   4. It answers one request and ends: a Workshop run is contained in its own folder and ends with the run, so no
#      server outlives it (the product repo kept one resident server per computer on a socket under the person's home).
#      `lines` is the same within one run: it answers the requests of the run that started it and ends when that run
#      closes its standard input. Measured 2026-12-08 10:07 PM CST on this Mac at load average about 42 (Ming-3.0-TTS
#      Tiny BF16, the one clone engine): the first line, with the model load, took 17.7 s and each later line 5.0-12.9 s,
#      and a request run `once` spent 29.2 s before its first sound, so a model loaded once a line would spend most of its
#      time loading.
#   5. One speech model is in memory on this computer at a time. Ming-3.0-TTS Tiny BF16 is 16.7 GB of weights on disk and 17.99
#      GB active in memory once loaded (measured Dec 9 2026 11:30 AM CST, mlx 0.32.5, mlx-audio 0.6.5; the buffer cache adds
#      2.4 GB after the first line and 3.1 GB after the fifth), so two processes were 36 GB and two ~18.4 GB
#      processes at once. Before it loads a model a process takes the exclusive lock `~/.cache/speech-model.lock` (one file for
#      every TMPDIR) and waits for it, so a second process starts loading only when the first has ended (the system lets go
#      of the lock when its holder ends, however it ends). After every line the MLX buffer cache is cleared and limited to
#      1 GiB, so what stays is the weights.
#      Only a model whose engine row in read-data/speak.json says `holds_the_model_slot` takes the lock (a `say` request
#      carries it; a request without it holds the slot): a small model kept loaded in a resident program, Kokoro 82M in the
#      Freefall voice server, would otherwise hold the lock as long as that program runs and every other speech program
#      would wait on it (Dec 17 2026 7:30-7:44 AM CST: the voice server's warm Kokoro program held it and a coaching
#      run's Ming lines waited 12 minutes at 0% CPU).
#   6. What is said ends with the text's last word. A voice can go on after the words it was given (Dec 17 2026: the
#      clive-ming voice said the reply "ready" and was heard as "Ready and now."), so an `ends` request hears the made
#      sound once with `hear_model` (mlx-whisper word timings), finds the text's words in order among the heard words
#      (ending_of), and cuts the recording in place where the one that is its last word falls under `floor_db` (a heard
#      word's end runs early), never past the next heard word, with a `fade_seconds` fade. A text whose last word is not
#      heard is kept whole and the answer says why; nothing is cut on a guess. An `ends` request is answered by a program
#      of its own (read-data/speak.mjs hearEnd), never the one holding a speech model: mlx-whisper run in the process
#      that had just said a line with Ming-3.0-TTS Tiny ended it with a segmentation fault (Dec 17 2026 10:45 AM CST),
#      while the same hearing in a program of its own answered in 70-90 ms once warm (whisper-small-mlx, load 40).
#
# AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import fcntl
import json
import os
import re
import sys
import time

import mlx.core as mx
import numpy as np
import soundfile as sf

MODELS = {}
HELD = []
CACHE_LIMIT_BYTES = 1 << 30
LOCK_FILE = os.path.join(os.path.expanduser('~'), '.cache', 'speech-model.lock')


def hold_the_one_model_slot():
    """Waits for, then keeps until this process ends, the exclusive lock that lets one process at a time load a speech model."""
    if HELD:
        return
    os.makedirs(os.path.dirname(LOCK_FILE), exist_ok=True)
    handle = open(LOCK_FILE, 'a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print('waiting for the speech model another process holds', file=sys.stderr, flush=True)
        fcntl.flock(handle, fcntl.LOCK_EX)
    HELD.append(handle)


def model(name, strict=False, holds_slot=True):
    key = (name, strict)
    if key not in MODELS:
        if holds_slot:
            hold_the_one_model_slot()
        if strict:
            from mlx_audio.tts import load
            MODELS[key] = load(name, strict=True)
        else:
            from mlx_audio.tts.utils import load_model
            MODELS[key] = load_model(name)
        mx.set_cache_limit(CACHE_LIMIT_BYTES)
    return MODELS[key]


def level(audio, loudness):
    rms = float(np.sqrt(np.mean(audio ** 2))) if audio.size else 0.0
    if rms <= 1e-6:
        return audio
    gain = 10 ** (loudness['rms_dbfs'] / 20) / rms
    peak = float(np.abs(audio).max()) * gain
    if peak > loudness['peak']:
        gain *= loudness['peak'] / peak
    return (audio * gain).astype(np.float32)


def chunks(text, most, per_call=None):
    """The text in runs of whole sentences of at most `most` characters (a longer sentence is its own run) and, when `per_call`
    is given, at most that many sentences; the whole text when `most` is not given. A cloned voice said in one generate call can
    stop before the text ends: a 43-word line lost its last sentence twice (Dec 2 2026), and Ming Tiny ends every call at its
    first sentence end (Dec 8 2026: two sentences of 145 characters in one call came out as the first sentence only)."""
    if not most:
        return [text]
    runs, counts = [], []
    for sentence in re.split(r'(?<=[.!?])\s+', text.strip()):
        if runs and len(runs[-1]) + 1 + len(sentence) <= most and (not per_call or counts[-1] < per_call):
            runs[-1] += ' ' + sentence
            counts[-1] += 1
        elif sentence:
            runs.append(sentence)
            counts.append(1)
    return runs or [text]


def ming_delivery(request, contract):
    """Translate a single delivery mode using the registered engine's contract, not a second voice profile."""
    delivery = request.get('delivery') or {}
    allowed = {'task', 'language', 'emotion', 'speed', 'pitch', 'volume', 'style', 'instruct', 'dialect', 'seed', 'use_reference'}
    unknown = set(delivery) - allowed
    if unknown:
        raise ValueError('unsupported delivery fields: ' + ', '.join(sorted(unknown)))
    language = delivery.get('language', request.get('lang_code', 'en'))
    if language not in contract['languages']:
        raise ValueError('unsupported language: ' + str(language))
    tags = {tag[1:-1].casefold(): tag for tag in contract['tags']}
    tags.update(contract['aliases'])
    used = []
    def correct(match):
        key = match.group(1).strip().casefold()
        if key not in tags:
            raise ValueError('unknown vocal tag: ' + match.group(0))
        used.append(tags[key])
        return tags[key]
    text = re.sub(r'\[([^\[\]]+)\]', correct, request['text'])
    if '[' in re.sub(r'\[[^\[\]]+\]', '', text) or ']' in re.sub(r'\[[^\[\]]+\]', '', text):
        raise ValueError('unmatched vocal tag bracket')
    requested = []
    if used:
        requested.append('paralinguistic')
    if any(k in delivery for k in ('speed', 'pitch', 'volume')):
        requested.append('basic')
    for field, task in [('emotion', 'emotion'), ('dialect', 'dialect'), ('style', 'voice_design'), ('instruct', 'freeform')]:
        if field in delivery:
            requested.append(task)
    if len(requested) > 1:
        raise ValueError('Ming Tiny accepts one delivery task at a time: ' + ', '.join(requested))
    inferred = requested[0] if requested else ('clone' if language in ('en', 'zh') else 'multilingual')
    task = delivery.get('task', inferred)
    if task == 'seed':
        task = 'clone'
    if task != inferred:
        raise ValueError('delivery task does not match its supplied controls: ' + str(task))
    if task == 'paralinguistic' and language not in ('en', 'zh'):
        raise ValueError('inline vocal tags require English or Chinese')
    warnings = []
    if any(len(re.findall(r'\[[^\[\]]+\]', sentence)) > 1 for sentence in re.split(r'(?<=[.!?。！？])\s*', text)):
        warnings.append('Multiple vocal tags in one sentence can reduce speaker similarity.')
    kwargs = {'task': task, 'max_tokens': contract['max_tokens']}
    if 'seed' in delivery:
        kwargs['seed'] = int(delivery['seed'])
    ref = request.get('reference')
    if task in ('clone', 'multilingual', 'paralinguistic'):
        if not ref or not (request.get('reference_text') or '').strip():
            raise ValueError('a voice reference and its exact transcript are required')
        kwargs.update(ref_audio=ref, ref_text=request['reference_text'], lang_code=language)
    elif task in ('basic', 'emotion', 'dialect'):
        if not ref:
            raise ValueError('a voice reference is required')
        kwargs['ref_audio'] = ref
        if task == 'basic':
            for field in ('speed', 'pitch', 'volume'):
                value = delivery.get(field, 'medium')
                if value not in contract[field]:
                    raise ValueError('unsupported ' + field + ': ' + str(value))
                kwargs[field] = contract[field][value]
        elif task == 'emotion':
            value = delivery['emotion']
            if value not in contract['emotions']:
                raise ValueError('unsupported emotion: ' + str(value))
            kwargs['emotion'] = contract['emotions'][value]
        else:
            value = delivery['dialect']
            if value not in contract['dialects']:
                raise ValueError('unsupported dialect: ' + str(value))
            kwargs['dialect'] = value
    elif task == 'voice_design':
        kwargs['style'] = delivery['style']
    elif task == 'freeform':
        kwargs['instruct'] = delivery['instruct']
        if ref and delivery.get('use_reference', True):
            kwargs['ref_audio'] = ref
    return text, kwargs, {'task': task, 'language': language, 'tags': used, 'warnings': warnings}


def say(request):
    started = time.time()
    contract = request.get('delivery_contract')
    delivery_info = None
    if contract:
        text, kwargs, delivery_info = ming_delivery(request, contract)
        request = {**request, 'text': text}
    else:
        kwargs = {}
    tts = model(request['model'], strict=bool(contract), holds_slot=request.get('holds_the_model_slot', True) is not False)
    if contract:
        if int(tts.sample_rate) != contract['sample_rate']:
            raise ValueError('model sample rate differs from its registered contract')
    elif request['takes'] == 'reference':
        kwargs.update(ref_audio=request['reference'], ref_text=request['reference_text'])
    else:
        kwargs.update(voice=request['speaker'], lang_code=request.get('lang_code', 'a'))
    first = None
    parts = []
    pieces = chunks(request['text'], request.get('most_chars'), request.get('sentences_per_call'))
    if contract and any(len(piece) > 2 * (request.get('most_chars') or 160) for piece in pieces):
        raise ValueError('A long sentence exceeds the bounded speech chunk; divide it at a natural pause.')
    for at, piece in enumerate(pieces):
        if at:
            parts.append(np.zeros(int(float(request.get('pause_seconds') or 0) * tts.sample_rate), dtype=np.float32))
        for result in tts.generate(piece, **kwargs):
            if first is None:
                first = time.time() - started
            parts.append(np.array(result.audio, dtype=np.float32).reshape(-1))
    if not parts:
        raise ValueError('the model made no sound')
    audio = level(np.concatenate(parts), request['loudness'])
    rate = int(tts.sample_rate)
    sf.write(request['out'], audio, rate, subtype='PCM_16')
    mx.clear_cache()
    return {**({'delivery': delivery_info} if delivery_info else {}), 'out': request['out'], 'seconds': round(len(audio) / rate, 3), 'sample_rate': rate,
            'took_seconds': round(time.time() - started, 3), 'first_sound_seconds': round(first, 3),
            'peak': round(float(np.abs(audio).max()), 3)}


def plain_words(text):
    """The words of a text as a hearing compares them: lowercase letters and digits, apostrophes kept."""
    return [word for word in (re.sub(r"[^\w']", '', piece.lower()) for piece in str(text).split()) if word]


def ending_of(audio, rate, text, heard, ends):
    """Where the sound of `text` ends: its words found in order among `heard` ([{word, start, end}], seconds), and the
    first moment after the heard end of the one that is its last word where the sound falls under ends.floor_db (in
    ends.window_seconds windows). A heard end runs early and the next heard word's start runs early with it, so the
    search goes on up to the next heard word's end; when the sound never falls quiet before it (the words run together),
    the heard end itself is the cut. Answers (seconds or None, why). Pure."""
    said = plain_words(text)
    found = [(plain_words(word['word']) or [''])[0] for word in heard]
    at, last = 0, None
    for word in said:
        while at < len(found) and found[at] != word:
            at += 1
        if at == len(found):
            return None, 'the word "' + word + '" of the text was not heard in its sound'
        last, at = at, at + 1
    if last is None:
        return None, 'the text has no words'
    end = float(heard[last]['end'])
    stop = min(len(audio), int((float(heard[last + 1]['end']) if last + 1 < len(heard) else len(audio) / rate) * rate))
    window = max(1, int(float(ends['window_seconds']) * rate))
    floor = 10 ** (float(ends['floor_db']) / 20)
    edge = int(end * rate)
    while edge + window <= stop:
        piece = audio[edge:edge + window]
        if float(np.sqrt(np.mean(piece * piece))) < floor:
            return edge / rate, None
        edge += window
    return (end, None) if last + 1 < len(heard) else (len(audio) / rate, None)


def ends(request):
    """An `ends` request: the recording cut in place where its text's last word ends (invariant 6)."""
    audio, rate = sf.read(request['recording'], dtype='float32', always_2d=True)
    cut, ended = end_on_last_word(audio.mean(axis=1), rate, request['text'], request)
    if ended['cut']:
        sf.write(request['recording'], cut, rate, subtype='PCM_16')
    return ended


def end_on_last_word(audio, rate, text, ends):
    """The sound cut where the text's last word ends (invariant 6), and what was done, for the answer."""
    import mlx_whisper
    began = time.time()
    hearing = audio if rate == 16000 else np.interp(np.arange(0, len(audio), rate / 16000), np.arange(len(audio)), audio).astype(np.float32)
    heard = mlx_whisper.transcribe(hearing, path_or_hf_repo=ends['hear_model'], word_timestamps=True,
                                   condition_on_previous_text=False, language=ends.get('language'))
    words = [word for segment in heard['segments'] for word in segment.get('words', [])]
    at, why = ending_of(audio, rate, text, words, ends)
    took = round(time.time() - began, 3)
    if at is None or at >= len(audio) / rate:
        return audio, {'cut': False, 'why': why or 'nothing follows the last word', 'heard': heard.get('text', '').strip(), 'took_seconds': took}
    cut = audio[:int(at * rate)].copy()
    fade = min(len(cut), max(1, int(float(ends['fade_seconds']) * rate)))
    cut[-fade:] *= np.linspace(1, 0, fade, dtype=np.float32)
    return cut, {'cut': True, 'at_seconds': round(at, 3), 'was_seconds': round(len(audio) / rate, 3),
                 'heard': heard.get('text', '').strip(), 'took_seconds': took}


def reference(request):
    import mlx_whisper
    heard = mlx_whisper.transcribe(request['recording'], path_or_hf_repo=request['hear_model'], word_timestamps=True,
                                   condition_on_previous_text=False)
    words = [word for segment in heard['segments'] for word in segment.get('words', [])]
    audio, rate = sf.read(request['recording'], dtype='float32', always_2d=True)
    audio = audio.mean(axis=1)
    length_of_recording = len(audio) / rate
    window = request['window']
    best = None
    for i, word in enumerate(words):
        before = word['start'] - (words[i - 1]['end'] if i else 0.0)
        if i and before < window['pause_before_seconds']:
            continue
        for j in range(i, len(words)):
            length = words[j]['end'] - word['start']
            if length > window['longest_seconds']:
                break
            after = (words[j + 1]['start'] if j + 1 < len(words) else length_of_recording) - words[j]['end']
            last = words[j]['word'].strip()
            ends_sentence = last[-1:] in window['sentence_ends'] and not any(last.endswith(trail) for trail in window['trailing_off'])
            if length >= window['shortest_seconds'] and ends_sentence and after >= window['pause_after_seconds']:
                score = abs(length - window['best_seconds'])
                if best is None or score < best[0]:
                    best = (score, i, j)
    if best is None:
        raise ValueError('no stretch of this recording ends where a sentence ends with a pause after it')
    _, i, j = best
    fade = request['fade_seconds']
    start = max(0.0, words[i]['start'] - fade)
    next_start = words[j + 1]['start'] if j + 1 < len(words) else length_of_recording
    end = min(length_of_recording, words[j]['end'] + fade * 4, (words[j]['end'] + next_start) / 2)
    cut = audio[int(start * rate):int(end * rate)].copy()
    edge = max(1, int(fade * rate))
    cut[:edge] *= np.linspace(0, 1, edge, dtype=np.float32)
    cut[-edge:] *= np.linspace(1, 0, edge, dtype=np.float32)
    sf.write(request['out'], cut, rate, subtype='PCM_16')
    text = ''.join(word['word'] for word in words[i:j + 1]).strip()
    return {'out': request['out'], 'text': text, 'start': round(start, 3), 'end': round(end, 3), 'seconds': round(end - start, 3)}


def answer(request):
    try:
        if 'say' in request:
            return {'ok': True, **say(request['say'])}
        if 'reference' in request:
            return {'ok': True, **reference(request['reference'])}
        if 'ends' in request:
            return {'ok': True, **ends(request['ends'])}
        return {'ok': False, 'error': 'the request asks for none of say, reference and ends'}
    except Exception as error:  # every failure goes back as words, so the caller falls back to its next voice
        return {'ok': False, 'error': str(error) or type(error).__name__}


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'lines':
        # The model's own prints (loading notes) go to standard error, so standard output holds only answers.
        answers, sys.stdout = sys.stdout, sys.stderr
        for text in sys.stdin:
            if text.strip():
                answers.write(json.dumps(answer(json.loads(text))) + '\n')
                answers.flush()
    else:
        json.dump(answer(json.loads(sys.stdin.read())), sys.stdout)