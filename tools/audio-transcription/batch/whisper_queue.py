# tools/audio-transcription/batch/whisper_queue.py
#
# One warm Whisper process that takes a queue: each stdin line {"wav": path, "out": path} is heard with segment and word
# times by mlx_whisper (the model named as the first argument, mlx-community/whisper-large-v3-turbo by default, on the
# computer's GPU), the transcript JSON is written to out, and one line {"out", "seconds"} or {"out", "error"} is printed.
# The model loads once, at the first job. Used by batch/transcribe-an-owners-recordings.mjs.
import json
import sys
import time

MODEL = sys.argv[1] if len(sys.argv) > 1 else 'mlx-community/whisper-large-v3-turbo'


def main():
    import mlx_whisper
    for line in sys.stdin:
        job = json.loads(line)
        began = time.time()
        try:
            heard = mlx_whisper.transcribe(job['wav'], path_or_hf_repo=MODEL, word_timestamps=True, condition_on_previous_text=False, verbose=None)
            segments = [{'start': s['start'], 'end': s['end'], 'text': s['text'], 'no_speech_prob': s.get('no_speech_prob'), 'words': s.get('words', [])} for s in heard['segments']]
            with open(job['out'], 'w') as out:
                json.dump({'text': heard['text'], 'language': heard.get('language'), 'model': MODEL, 'segments': segments}, out)
            print(json.dumps({'out': job['out'], 'seconds': round(time.time() - began, 1)}), flush=True)
        except Exception as error:  # one bad recording never stops the queue
            print(json.dumps({'out': job['out'], 'error': str(error)[-600:]}), flush=True)


if __name__ == '__main__':
    main()
