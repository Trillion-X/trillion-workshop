# tools/audio-transcription/batch/whisper_queue.py
#
# One warm Whisper process that takes a queue: each stdin line {"wav": path, "out": path} is heard with segment and word
# times by the tool's one Whisper road, do-work/whisper_here.py (the engine this computer has; mlx_whisper on Apple silicon, the
# model named as the first argument, mlx-community/whisper-large-v3-turbo by default), the transcript JSON is written to out, and one line {"out", "seconds"} or {"out", "error"} is printed.
# The model loads once, at the first job. Used by batch/transcribe-an-owners-recordings.mjs.
# Each word's start and end are then moved to where its own sound crosses the floor (bound_words.bound, do-work/wordtime.py's
# sound_bounds) and marked bounded: Whisper smears a word over the pause after it, and a reader that measures the room in the
# gaps between words finds it too quiet (Dec 2 2026). A job with "sound_bounds": false keeps Whisper's times.
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

MODEL = sys.argv[1] if len(sys.argv) > 1 else 'mlx-community/whisper-large-v3-turbo'


def main():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'do-work'))
    import whisper_here  # the tool's one Whisper road: the engine this computer has (mlx, faster-whisper or openai-whisper)
    for line in sys.stdin:
        job = json.loads(line)
        began = time.time()
        try:
            heard = whisper_here.transcribe(job['wav'], path_or_hf_repo=MODEL, word_timestamps=True, condition_on_previous_text=False)
            segments = [{'start': s['start'], 'end': s['end'], 'text': s['text'], 'no_speech_prob': s.get('no_speech_prob'), 'words': s.get('words', [])} for s in heard['segments']]
            if job.get('sound_bounds', True):
                from bound_words import bound
                flat = [w for seg in segments for w in seg['words']]
                moved = iter(bound(flat, job['wav']))
                for seg in segments:
                    seg['words'] = [next(moved) for _ in seg['words']]
            with open(job['out'], 'w') as out:
                json.dump({'text': heard['text'], 'language': heard.get('language'), 'model': MODEL, 'engine': heard.get('engine'), 'segments': segments}, out)
            print(json.dumps({'out': job['out'], 'seconds': round(time.time() - began, 1)}), flush=True)
        except Exception as error:  # one bad recording never stops the queue
            print(json.dumps({'out': job['out'], 'error': str(error)[-600:]}), flush=True)


if __name__ == '__main__':
    main()
