"""A stand-in for audio-transcription's wordtime.py in the tests: it takes the same stdin request {source, out, model,
sound_floor_db?} and writes the word times named by the environment variable STAND_IN_WORDS (a JSON file), with the request it
was given beside them, so a test can see what the program asked of its word timer."""
import json
import os
import sys

request = json.load(sys.stdin)
timed = json.load(open(os.environ['STAND_IN_WORDS']))
timed['asked'] = request
with open(request['out'], 'w') as f:
    json.dump(timed, f)
print(json.dumps({'result': {'out': request['out'], 'words': len(timed['words'])}}))
