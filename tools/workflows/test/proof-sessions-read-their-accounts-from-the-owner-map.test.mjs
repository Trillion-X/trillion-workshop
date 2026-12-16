// test/proof-sessions-read-their-accounts-from-the-owner-map.test.mjs
// The correction record proof-sessions-read-their-accounts-from-the-owner-map turns the first step of
// workflow:keep-the-proof-sessions-signed-in into the read of the owner's proof_account rows (the wake still starts at `when`),
// moves the session-end read to `ends`, and hands every tool step the same accounts. This test applies the record to the
// recipe's definition as it was kept before (read Dec 16 2026) and checks the result, that applying it again changes nothing,
// and that a recipe someone changed since is refused.
import assert from 'node:assert/strict';
import test from 'node:test';
import { correction, correctedDefinition } from '../do-work/correct-checks-read-bindings.mjs';

const renew = { $kind: 'binding', select: { from: 'input', path: 'output.result.renew' }, transform: [{ op: 'op:core.equals', args: { value: true } }] };
const asked = { $kind: 'binding', select: { key: 'ask', from: 'steps', path: 'output.result.asked_at' } };
const BEFORE = {
  id: 'workflow:keep-the-proof-sessions-signed-in', kind: 'workflow', name: 'Keep the proof sessions signed in', version: 1, is_active: true,
  edges: [{ to: 'ask', from: 'when', kind: 'on_result', config: renew }, { to: 'keep', from: 'ask', kind: 'always' }, { to: 'sign', from: 'keep', kind: 'always' }],
  steps: [
    { id: 'when', kind: 'ask', config: { name: 'tool:read-when-the-proof-session-ends', input: {}, context: { step_id: 'when' } } },
    { id: 'ask', kind: 'ask', config: { name: 'tool:ask-the-proof-accounts-for-sign-in-codes', input: {}, context: { step_id: 'ask' } } },
    { id: 'keep', kind: 'ask', config: { name: 'tool:keep-the-proof-accounts-sign-in-codes', input: { asked_at: { ...asked, transform: [{ op: 'op:core.coalesce', args: { values: [asked, { $kind: 'binding', select: { key: 'ask', from: 'steps', path: 'output.asked_at' } }] } }], resolve_nested_bindings: true } }, context: { step_id: 'keep' } } },
    { id: 'sign', kind: 'ask', config: { name: 'tool:sign-the-proof-accounts-in-with-their-kept-codes', input: {}, context: { step_id: 'sign' } } },
  ],
};
const rule = correction('proof-sessions-read-their-accounts-from-the-owner-map');

test('the first step reads the proof accounts through the map, ends reads the sessions, and every tool step gets the accounts', () => {
  const { changed, definition } = correctedDefinition(BEFORE, rule);
  assert.equal(changed, true);
  const step = id => definition.steps.find(one => one.id === id);
  assert.equal(definition.steps[0].id, 'when', 'the wake starts at when');
  assert.equal(step('when').config.name, 'tool:run-sql-in-my-database');
  assert.match(step('when').config.input.sql, /where_each_kind_lives/);
  assert.match(step('when').config.input.sql, /kind = 'proof_account'/);
  for (const id of ['ends', 'ask', 'keep', 'sign']) {
    assert.deepEqual(step(id).config.input.accounts, { $kind: 'binding', select: { key: 'when', from: 'steps', path: 'output.rows.0.accounts' } }, id);
  }
  assert.equal(step('ends').config.name, 'tool:read-when-the-proof-session-ends');
  assert.deepEqual(step('keep').config.input.asked_at, BEFORE.steps[2].config.input.asked_at);
  assert.deepEqual(definition.edges.map(edge => `${edge.from}>${edge.to}:${edge.kind}`).sort(), ['ask>keep:always', 'ends>ask:on_result', 'keep>sign:always', 'when>ends:always']);
  assert.deepEqual(definition.edges.find(edge => edge.from === 'ends').config, renew);
  assert.equal(correctedDefinition(definition, rule).changed, false, 'applying it again changes nothing');
});

test('a recipe whose step changed since the record was made is refused', () => {
  const changedSince = structuredClone(BEFORE);
  changedSince.steps[1].config.context.note = 'changed elsewhere';
  assert.throws(() => correctedDefinition(changedSince, rule), /step_changed/);
});

test('the follow-up names the recipe\'s own database for the accounts read, once', () => {
  const second = correction('proof-sessions-read-accounts-in-the-recipes-own-database');
  const { changed, definition } = correctedDefinition(correctedDefinition(BEFORE, rule).definition, second);
  assert.equal(changed, true);
  const when = definition.steps.find(one => one.id === 'when');
  assert.deepEqual(Object.keys(when.config.input).sort(), ['database', 'sql']);
  assert.deepEqual(when.config.input.database, { $kind: 'binding', select: { from: 'input', path: 'kept_in.database' } });
  assert.equal(correctedDefinition(definition, second).changed, false);
});
