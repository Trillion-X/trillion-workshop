"""A stand-in for audio-transcription's wordtime.py for the cutter-and-measure pairing tests: it takes the same stdin request
{source, out, model?, sound_floor_db?} and times the words from the cut's own sound, each word one burst of sound over
BURST_DB (default -35 dBFS) in 10 ms frames, so the measure hears the cut as it was made, never the cutter's own word times. The
words' texts are read in order from the JSON list named by the environment variable BURST_TEXTS (the words the made-up recordings
say); a burst past the end of that list is "?"."""
import array
import json
import math
import os
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

request = json.load(sys.stdin)
texts = json.loads(Path(os.environ['BURST_TEXTS']).read_text())
below = float(os.environ.get('BURST_DB', '-35'))
with tempfile.TemporaryDirectory(dir=str(Path(request['out']).parent)) as tmp:
    wav = Path(tmp) / 'sound.wav'
    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', request['source'], '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(wav)],
                   check=True)
    with wave.open(str(wav), 'rb') as w:
        samples = array.array('h', w.readframes(w.getnframes()))
step, n = 0.01, 160
loud = []
for i in range(0, len(samples), n):
    chunk = samples[i:i + n]
    power = sum(s * s for s in chunk) / max(1, len(chunk))
    loud.append(power > 0 and 20 * math.log10(math.sqrt(power) / 32768) >= below)
words, start = [], None
for k, on in enumerate(loud + [False]):
    if on and start is None:
        start = k
    elif not on and start is not None:
        if k - start >= 3:
            words.append({'text': texts[len(words)] if len(words) < len(texts) else '?', 'start': round(start * step, 3), 'end': round(k * step, 3)})
        start = None
Path(request['out']).write_text(json.dumps({'source': request['source'], 'timing': 'word', 'words': words, 'asked': request}))
print(json.dumps({'result': {'out': request['out'], 'words': len(words)}}))
