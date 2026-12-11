// Tests for corrections/edit-chooses-each-part-clock-and-every-element-in-order.json (Jibran, Dec 11 2026: music first only
// for cinematic or story videos, the tennis education shorts not; every element group per beat; every thing from what we
// already hold first). The record's own added steps, loop body and edges run on the Workshop runner, with the steps around
// them made up: the clock is asked first, the layers are asked one at a time in the order the kept row gives, then the
// fresh path reaches edit and a piece with a prior cut reaches edit#continue. The per-beat shape refuses a missing group.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv from 'ajv';

import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';
import { correctedDefinition } from '../do-work/correct-checks-read-bindings.mjs';

const record = JSON.parse(readFileSync(new URL('../corrections/edit-chooses-each-part-clock-and-every-element-in-order.json', import.meta.url), 'utf8'));
const added = record.steps.filter(part => part.added_step).map(part => part.added_step);
const body = record.steps.find(part => part.added_use?.id === 'workflow:make-one-piece-edit:decide-one-layer').added_use;
const edgeParts = record.steps.find(part => part.edges_changed).edges_changed;
const shape = record.steps.find(part => part.step === 'edit').changes.find(change => change.path.join('.') === 'config.input.submit.properties.sound_and_picture').value_after;
const order = ['outline', 'speech', 'action-windows', 'music-last', 'sound-effects'];

function definition() {
  const mine = new Set(['edit#clock', 'edit#clock#checks', 'edit#clock#wrong', 'edit#clock#refused', 'edit#layer-order', 'edit#layers', 'edit#route']);
  const steps = [
    { id: 'edit#prior-cut', kind: 'ask', config: { name: 'anyone', input: { do: 'Read the prior cut.' } } },
    { id: 'edit#assets', kind: 'return', config: { value: { rows: [{ assets: [], review_candidates: [] }] } } },
    ...added.filter(step => mine.has(step.id)).map(step => step.id === 'edit#layer-order'
      ? { id: step.id, kind: 'return', config: { value: { rows: order.map((layer, at) => ({ position: at + 1, layer })) } } }
      : step),
    { id: 'edit', kind: 'ask', config: { name: 'anyone', input: { do: 'Cut it.' } } },
    { id: 'edit#continue', kind: 'ask', config: { name: 'anyone', input: { do: 'Continue it.' } } },
  ];
  const ids = new Set(steps.map(step => step.id));
  const edges = [
    { from: 'edit#prior-cut', to: 'edit#assets', kind: 'always' },
    ...edgeParts.map(part => part.after).filter(edge => edge && ids.has(edge.from) && ids.has(edge.to) && edge.from !== 'edit#prior-cut'),
  ];
  return [{ id: 'w:edit', name: 'w:edit', kind: 'workflow', is_active: true, version: 1, steps, edges }, { ...body }];
}
const piece = { beats: [{ id: 'b1' }, { id: 'b2' }] };
const clock = { video_type: 'education', parts: [{ part: 'b1', clock: 'voice', why: 'The coaching line sets the timing.', research_q: [3, 4] }, { part: 'b2', clock: 'action', why: 'The two misses set the timing.', research_q: [84] }] };
const run = answers => runWorkflow({ definitions: definition(), workflow_id: 'w:edit', input: {}, answers, partition: 'person' });

test('the clock is asked before any layer, and only the beats it covers pass on', async () => {
  const first = await run({ 'edit#prior-cut': { piece, prior: null } });
  assert.deepEqual(first.waiting.map(item => item.step_id), ['edit#clock']);
  const short = await run({ 'edit#prior-cut': { piece, prior: null }, 'edit#clock': { ...clock, parts: clock.parts.slice(0, 1) } });
  assert.equal(short.status, 'failed');
  assert.match(String(short.error_message), /Every beat of the piece has its clock/);
});

test('the layers are asked one at a time, in the kept order', async () => {
  const ran = await run({ 'edit#prior-cut': { piece, prior: null }, 'edit#clock': clock });
  assert.equal(ran.waiting.length, 1);
  assert.equal(ran.waiting[0].input.layer.layer, order[0]);
});

test('the record adds every step, the loop body and its edges to the live recipe shape once', () => {
  for (const id of ['edit#clock', 'edit#layer-order', 'edit#layers', 'edit#route']) assert.ok(added.some(step => step.id === id), id);
  assert.ok(edgeParts.some(part => part.after?.from === 'edit#route' && part.after.to === 'edit#continue'));
  assert.ok(edgeParts.some(part => part.after?.from === 'edit#route' && part.after.to === 'edit'));
  assert.ok(edgeParts.some(part => part.before?.from === 'edit#assets' && part.before.to === 'edit' && part.after?.to === 'edit#clock'));
  const loop = added.find(step => step.id === 'edit#layers');
  assert.equal(loop.config.parallel, undefined, 'the layers are decided in order, never at once');
  const shell = { steps: [], edges: [] };
  const once = correctedDefinition(shell, { steps: [{ use: body.id, added_use: body, corrected_use_sha256: record.steps.find(part => part.use === body.id).corrected_use_sha256 }] });
  assert.equal(once.definition.uses.length, 1);
  assert.equal(correctedDefinition(once.definition, { steps: [{ use: body.id, added_use: body, corrected_use_sha256: record.steps.find(part => part.use === body.id).corrected_use_sha256 }] }).changed, false);
});

test('every beat answers every element group; a missing group, an empty reason or a music bed without its fits misses the shape', () => {
  const accepts = new Ajv({ strict: false, allowUnionTypes: true }).compile(shape);
  const groups = Object.fromEntries(shape.items.properties.groups.required.map(group => [group, { use: 'declined', why: 'Nothing in this beat needs it.', research_q: [22] }]));
  const music = { group: 'music', step: 'kept', what: 'quiet instrumental bed', thing: 'thing:trillion_x_pursuits:music_track:1f:aa', files_identity: `1f:${'a'.repeat(64)}`, database: 'trillion_x_pursuits_for_who_runs_it', video_kind: 'talking-head reel', fits: 'the default bed for talking-head reels', from_s: 0, to_s: 20 };
  const hit = { group: 'sound_effects', step: 'kept', what: 'ball contact', thing: 'thing:trillion_x_pursuits:sound_effect:bb', files_identity: `1f:${'b'.repeat(64)}`, database: 'trillion_x_pursuits_for_who_runs_it', at_s: 31.2, payoff: 'the ball hits the net' };
  const beat = { beat: 'b1', clock: 'voice', groups: { ...groups, music: { use: 'used', why: 'A quiet bed under the voice.', research_q: [14, 66] } }, choices: [music, hit] };
  assert.ok(accepts([beat]), JSON.stringify(accepts.errors));
  assert.equal(shape.items.properties.groups.required.length, 17);
  const { story: _gone, ...lacking } = beat.groups;
  assert.equal(accepts([{ ...beat, groups: lacking }]), false, 'a beat without its story group');
  assert.equal(accepts([{ ...beat, groups: { ...beat.groups, text: { use: 'declined', why: 'no', research_q: [50] } } }]), false, 'a declined group without its reason');
  const { fits: _nofits, ...bare } = music;
  assert.equal(accepts([{ ...beat, choices: [bare] }]), false, 'a music bed without its fits');
  const { payoff: _nopayoff, ...loose } = hit;
  assert.equal(accepts([{ ...beat, choices: [loose] }]), false, 'a sound effect on no payoff');
});
