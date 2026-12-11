// Tests for corrections/edit-lays-kept-sound-and-picture-per-beat.json (Jibran, Dec 11 2026: music, sound effects,
// transitions, overlays and motion graphics from the kept library are a required part of every edit). The record's own
// sound_and_picture shape and its added check rules are run on the Workshop runner against made-up beats and a made-up
// kept library: an answer that uses or declines every layer per beat holds; an empty layer, a missing beat, an id that is
// not a kept asset, a sound or picture that was not laid, and a music bed whose fits words are not its purpose are refused.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv from 'ajv';

import { checkSteps } from '../read-data/check-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const record = JSON.parse(readFileSync(new URL('../corrections/edit-lays-kept-sound-and-picture-per-beat.json', import.meta.url), 'utf8'));
const edit = record.steps.find(step => step.step === 'edit');
const at = path => edit.changes.find(change => change.path.join('.') === path);
const shape = at('config.input.submit.properties.sound_and_picture').value_after;
const before = at('config.context.checks').value_before.filter(rule => typeof rule === 'object');
const rules = at('config.context.checks').value_after.filter(rule => typeof rule === 'object').slice(before.length);

const BED = 'thing:trillion_x_pursuits:music_track:1f:aa';
const WHOOSH = 'thing:trillion_x_pursuits:sound_effect:bb';
const CARD = 'thing:trillion_x_pursuits:motion_template:1f:cc';
const library = [
  { id: BED, kind: 'music_track', purpose: 'Sub-heavy hip-hop instrumental, steady and calm — the default bed for talking-head reels.' },
  { id: WHOOSH, kind: 'sound_effect', purpose: 'A short air whoosh for a fast move.' },
  { id: CARD, kind: 'motion_template', purpose: 'A numbered step card.' },
];
const used = { use: 'used', thing: BED, video_kind: 'talking-head reel', fits: 'the default bed for talking-head reels', from_s: 0, to_s: 20, why: 'A calm bed under the coaching voice.' };
const declined = why => ({ use: 'declined', why });
const beat = (id, overrides = {}) => ({
  beat: id,
  music: used,
  sound_effects: { use: 'used', why: 'The swing lands on the whoosh.', cues: [{ thing: WHOOSH, at_s: 3.2, moment: 'racket through contact' }] },
  transitions: { use: 'used', why: 'A match cut on the racket keeps the swing one action.', joins: [{ at_s: 6.1, kind: 'match cut', thing: WHOOSH }] },
  overlays: { use: 'used', why: 'The step number names the part.', pictures: [{ thing: CARD, from_s: 0.5, to_s: 2.5 }] },
  ...overrides,
});
const laid = [{ thing: WHOOSH, at_s: 3.2 }, { thing: WHOOSH, at_s: 6.1 }, { thing: CARD, at_s: 0.5 }];

function run(answer) {
  const judged = checkSteps('edit', rules);
  const steps = [
    { id: 'script#answer', kind: 'return', config: { value: { beats: [{ id: 'b1' }, { id: 'b2' }] } } },
    { id: 'edit#assets', kind: 'return', config: { value: { rows: [{ assets: library, review_candidates: [] }] } } },
    { id: 'edit', kind: 'ask', config: { name: 'anyone', input: { do: 'Edit.', submit: { type: 'object', required: ['sound_and_picture'], properties: { sound_and_picture: shape } } } } },
    ...judged.steps,
    { id: 'after', kind: 'ask', config: { name: 'anyone', input: { do: 'Then this.' } } },
  ];
  const id = 'workflow:sample-sound-and-picture';
  return runWorkflow({
    definitions: [{ id, name: id, kind: 'workflow', is_active: true, version: 1, steps,
      edges: [{ from: 'script#answer', to: 'edit#assets', kind: 'always' }, { from: 'edit#assets', to: 'edit', kind: 'always' }, ...judged.edges, judged.onwards('after')] }],
    workflow_id: id, input: {}, answers: { edit: answer }, partition: 'person',
  });
}
const passes = async answer => assert.deepEqual((await run(answer)).waiting.map(item => item.step_id), ['after']);
const refused = async (answer, words) => {
  const ran = await run(answer);
  assert.equal(ran.status, 'failed');
  assert.match(String(ran.error_message), words);
  for (const other of rules.map(rule => rule.says).filter(says => !words.test(says))) assert.ok(!String(ran.error_message).includes(other), other);
};

test('the record adds the sound_and_picture answer as required and its rules to the edit', () => {
  assert.ok(at('config.input.submit.required').value_after.includes('sound_and_picture'));
  assert.equal(rules.length, 7);
  for (const step of ['edit', 'edit#again', 'edit#checks', 'edit#wrong', 'edit#again#checks', 'edit#again#wrong', 'edit#continue'])
    assert.ok(record.steps.some(entry => entry.step === step), step);
});

test('every beat with every layer used from the kept library, and laid, holds', async () => {
  await passes({ sound_and_picture: [beat('b1'), beat('b2')], assets_used: laid });
});

test('a beat that declines a layer with its reason holds', async () => {
  await passes({ sound_and_picture: [beat('b1'), beat('b2', { music: declined('The teaching line needs silence under it.'), overlays: declined('The swing itself is the picture here.') })], assets_used: laid });
});

test('a beat with no entry is refused, naming the check', async () => {
  await refused({ sound_and_picture: [beat('b1')], assets_used: laid }, /Every beat of the script has its sound and picture answer/);
});

test('a sound effect that is not a kept asset is refused', async () => {
  const stray = 'thing:trillion_x_pursuits:sound_effect:zz';
  await refused({ sound_and_picture: [beat('b1'), beat('b2', { sound_effects: { use: 'used', why: 'A hit on contact.', cues: [{ thing: stray, at_s: 1, moment: 'contact' }] } })], assets_used: [...laid, { thing: stray, at_s: 1 }] },
    /Every sound effect the edit names is a kept sound effect/);
});

test('a picture the plan names but the cut never laid is refused', async () => {
  await refused({ sound_and_picture: [beat('b1'), beat('b2')], assets_used: laid.filter(row => row.thing !== CARD) }, /Every overlay or motion graphic the edit names was laid in the cut/);
});

test('a music bed whose fits words are not its kept purpose is refused', async () => {
  await refused({ sound_and_picture: [beat('b1', { music: { ...used, fits: 'an upbeat bed for sports highlights' } }), beat('b2')], assets_used: laid },
    /Every music bed is chosen by the words of its kept purpose/);
});

test('an empty layer, or a declined one without its reason, misses the shape', () => {
  const accepts = new Ajv({ strict: false, allowUnionTypes: true }).compile(shape);
  assert.ok(accepts([beat('b1'), beat('b2', { music: declined('The teaching line needs silence under it.') })]), JSON.stringify(accepts.errors));
  for (const [layer, value] of [['music', {}], ['sound_effects', { use: 'used', why: 'Some sound.', cues: [] }], ['transitions', { use: 'declined' }], ['overlays', { use: 'declined', why: 'no' }], ['music', { ...used, thing: WHOOSH }]])
    assert.equal(accepts([beat('b1', { [layer]: value })]), false, `${layer} ${JSON.stringify(value)}`);
  const { overlays: _gone, ...noOverlays } = beat('b1');
  assert.equal(accepts([noOverlays]), false, 'a beat without its overlays answer');
});
