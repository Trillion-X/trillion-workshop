# tools/audio-transcription/batch/hearing_queue.py
#
# One warm hearing process that takes a queue: each stdin line {"wav": path, "out": path, "language"?: code} is heard by this tool's one hearing
# road through do-work/whisper_here.py's hear (hearing/lib/hearing/footage/transcribe.py: 16 kHz prep, silent-track refusal,
# vocal separation under music, Parakeet-TDT through sherpa-onnx by default or faster-whisper with a filler prompt and Silero
# VAD, hallucination guards, filler gap scan, and each word's edges snapped to its sound by refine.snap_words, the tool's one
# word-edge snapper). The model named as the first argument is the road's model ("auto" by default: Parakeet for its 25
# languages, faster-whisper otherwise); it loads once, at the first job. The transcript is written to out as {text, language,
# model, engine, segments: [{start, end, text, words: [{word, start, end, probability, type, bounded}]}]}, segments split at a
# pause of whisper_here.PAUSE_S or more, and one line {"out", "seconds"} or {"out", "error"} is printed. Run by the tool's own
# Python (hearing/requirements.txt). Used by batch/transcribe-an-owners-recordings.mjs.
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'do-work'))
import whisper_here  # noqa: E402

MODEL = sys.argv[1] if len(sys.argv) > 1 else 'auto'
segments_of = whisper_here.segments_of


def main():
    for line in sys.stdin:
        job = json.loads(line)
        began = time.time()
        try:
            heard = whisper_here.hear(job['wav'], MODEL, job.get('language'), work_dir=os.path.dirname(os.path.abspath(job['out'])))
            with open(job['out'], 'w') as out:
                json.dump({**{k: heard.get(k) for k in ('text', 'language', 'model', 'engine', 'segments')},
                           **{k: heard[k] for k in ('duration', 'range', 'heard_whole') if k in heard}}, out)
            print(json.dumps({'out': job['out'], 'seconds': round(time.time() - began, 1)}), flush=True)
        except BaseException as error:  # one bad recording never stops the queue (the road stops by raising its own error)
            if isinstance(error, KeyboardInterrupt):
                raise
            print(json.dumps({'out': job['out'], 'error': str(error)[-600:]}), flush=True)


if __name__ == '__main__':
    main()
