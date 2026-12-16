import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { correction } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('hook-can-be-said-in-his-voice-clone');
const [hooks, slots] = record.steps;

test('the hook answer offers his voice clone as one more optional speaker', () => {
  const enums = hooks.changes.filter(change => change.value_after).map(change => change.value_after.enum);
  assert.equal(enums.length, 2);
  for (const values of enums) {
    assert.deepEqual(values, ['person-filmed', 'person-to-film', 'asking-voice', 'on-screen', 'voice']);
  }
  assert.match(hooks.changes[0].text_after, /said_by voice/);
  assert.match(hooks.changes[0].text_after, /workflow:say-a-script-in-his-own-voice/);
});

// The script#slots speaker check, before and after, on the same cases: a chosen voice hook must open the script as a voice beat.
const run = line => JSON.parse(execFileSync('python3', ['-I', '-c', `
import json
def check(speaker, source, later=True):
    hook = dict(id='h', words='Do you end up mistiming?', said_by=speaker)
    opening = dict(source=source, words='Do you end up mistiming?')
    beats = [opening] + ([dict(source='filmed-point')] if later else [])
    problems = []
    audible_sources = {'filmed-point', 'to-film', 'voice'}
    if True:
            ${line}
                beat.get('source') in audible_sources for beat in beats)
            if needs_speech and opening.get('source') not in audible_sources:
                problems.append('audible')
    return not problems
print(json.dumps([check('voice','voice'), check('voice','on-screen'), check('voice','filmed-point'), check('voice','on-screen',later=False),
                  check('person-filmed','filmed-point'), check('asking-voice','voice'), check('person-to-film','on-screen')]))
`], { encoding: 'utf8' }));

test('a chosen voice hook that the script does not open as a voice beat is refused', () => {
  const { text_before, text_after } = slots.changes[0];
  assert.deepEqual(run(text_before), [true, false, true, true, true, true, false]);
  assert.deepEqual(run(text_after), [true, false, false, false, true, true, false]);
});
