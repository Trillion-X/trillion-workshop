import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { correction } from '../do-work/correct-checks-read-bindings.mjs';

const { text_before, text_after } = correction('keep-the-chosen-written-hook-on-screen').changes[0];
// Exercise the exact replacement in its original scope without requiring any account data.
const run = program => JSON.parse(execFileSync('python3', ['-I', '-c', `
import json
def matches_hook(a,b):
    return a == b
def check(speaker='on-screen', source='on-screen', line='How do I start?', later=True, contract=None, **fields):
    opening = dict(source=source, words=line, **fields)
    answer = dict(opening_contract=contract)
    chosen = [dict(id='selected', words='How do I start?', said_by=speaker)]
    beats = [opening] + ([dict(source='filmed-point')] if later else [])
    problems = []
    if len(chosen) == 1:
${program}
    return not problems
print(json.dumps([
    check(), check(later=False), check(source='voice'), check(spoken_words='How do I start?'),
    check(voice_source='new recording'), check(line='How do you start?'), check(contract={'modality':'spoken'}),
    check(contract={'hook_text':'Different'}), check('person-filmed','filmed-point'),
    check('asking-voice','voice'), check('person-to-film','to-film'), check('asking-voice',later=False),
    check(None,'voice'), check(None), check('person-filmed','filmed-point',line='Unrelated')
]))
`], { encoding: 'utf8' }));

test('later recorded speech cannot turn a written opening into narration', () => {
  assert.deepEqual(run(text_before).slice(0,3), [false,true,true]);
  assert.deepEqual(run(text_after), [
    true,true,false,false,false,false,false,false,true,true,true,false,true,false,false
  ]);
});
