// tools/workflows/test/checks-wait-on-the-persons-answer.test.mjs
// A question checks#ask delivered holds the checks on the person's own answer, read from the notice he answered. Known bad
// (Dec 15 2026): runs 1797273027-25976314088000 and 1797338226-78975553431000 sent notices 494 and 495, then the checks ended
// with nothing waiting, and the content workflow's checks#gate failed at checks#refused for want of a ready cut.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { correctedDefinition, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const DOOR = 'workflow:answer-a-question-before-it-reaches-the-person';
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/make-one-piece-checks-before-piece-id.json', import.meta.url), 'utf8'));
const record = correction('checks-wait-on-the-persons-answer');
// The fixture's checks#ask predates the loop of Dec 15; it stands for the door step it is, as the live row's does.
const before = structuredClone(fixture.definition);
before.steps.find(step => step.id === 'checks#ask').config.definition_id = DOOR;
const after = correctedDefinition(before, record).definition;
const stepOf = (definition, id) => definition.steps.find(step => step.id === id);
const added = record.steps.filter(part => part.added_step).map(part => part.added_step);
const edges = record.steps.find(part => part.edges_changed).edges_changed.map(change => change.after);

// The transforms the record's bindings use, evaluated as the engine's ops do, so each case below is the edge's own answer.
const ops = {
  'op:core.get_path': (value, args) => args.path.split('.').reduce((at, key) => at?.[key], value),
  'op:core.equals': (value, args) => value === args.value,
  'op:core.eq': (value, args) => value === args.value,
  'op:core.not': value => !value,
  'op:core.array_length': value => value.length,
  'op:core.filter_where': (value, args) => value.filter(item => args.predicate.reduce((at, t) => ops[t.op](at, t.args ?? {}), item)),
};
const run = (transform, value) => transform.reduce((at, t) => ops[t.op](at, t.args ?? {}), value);
const sentEdge = edges.find(edge => edge.from === 'checks#ask');

test('the record adds the two steps and their three edges once, and changes nothing else', () => {
  assert.equal(record.recipe, 'workflow:make-one-piece-checks');
  for (const part of record.steps.filter(part => part.added_step)) assert.equal(hash(part.added_step), part.corrected_step_sha256);
  assert.deepEqual(after.steps.slice(0, before.steps.length), before.steps, 'every step the record does not name is the original');
  assert.deepEqual(after.steps.slice(before.steps.length).map(step => step.id), ['checks#his-answer', 'checks#his-words']);
  assert.deepEqual(after.edges.slice(0, before.edges.length), before.edges);
  assert.deepEqual(after.edges.slice(before.edges.length), edges);
  assert.equal(correctedDefinition(after, record).changed, false, 'a second apply changes nothing');
});

test('the step that waits is addressed to the person and only the question workflow leads to it', () => {
  const ask = stepOf(after, 'checks#his-answer');
  assert.equal(ask.kind, 'ask');
  assert.equal(ask.config.name, 'person', 'a person step, so no hand-ask task is given to an AI that could answer for him');
  // The rule person_steps_go_through_the_door: an edge into it from a step whose definition_id is the question workflow.
  const into = after.edges.filter(edge => edge.to === 'checks#his-answer');
  assert.equal(into.length, 1);
  assert.equal(stepOf(after, into[0].from).config.definition_id, DOOR);
  assert.deepEqual(ask.config.input.submit.required, ['notice_id', 'reply_key']);
  assert.equal(ask.config.input.scope, 'choice-between-his-rules');
});

test('the checks wait only after a pass reached him: delivered waits, held, refused or no channel does not', () => {
  const delivered = { may_reach: 1, reason: 'sent through notices in the own-rows store', said: 'sent through notices in the own-rows store', sent: true,
    reply_key: 'question:387ab4a1a6d21bb905cd95b7bb63014d', notices_credential: 'own-rows-postgres-mac-ai-connection' };
  const held = { reason: 'the voice judge held the question; it was not delivered', may_reach: 1 };
  assert.deepEqual(sentEdge.config.select, { from: 'input', path: 'output' });
  assert.equal(run(sentEdge.config.transform, [delivered]), true);
  assert.equal(run(sentEdge.config.transform, [held, delivered]), true, 'rewritten after a hold, then sent');
  assert.equal(run(sentEdge.config.transform, [held, held, held]), false);
  assert.equal(run(sentEdge.config.transform, [{ sent: false, reason: 'no verified deep link for this ask; the send did not run' }]), false);
  assert.equal(run(sentEdge.config.transform, [{ reaches_the_person: false, covered_by: {} }]), false, 'answered from his rulings');
  const passes = stepOf(after, 'checks#his-answer').config.input.delivered;
  assert.deepEqual(run(passes.transform, [held, delivered]), [delivered], 'the step is handed the sent pass, with its reply key');
});

test('his words come from the notice row, and the checks end at checks#done after them', () => {
  const words = stepOf(after, 'checks#his-words');
  assert.equal(words.config.name, 'python3');
  assert.deepEqual(words.config.input.stdin.select.value.named.select, { from: 'steps', key: 'checks#his-answer', path: 'output' });
  assert.ok(edges.some(edge => edge.from === 'checks#his-answer' && edge.to === 'checks#his-words' && edge.kind === 'always'));
  assert.ok(edges.some(edge => edge.from === 'checks#his-words' && edge.to === 'checks#done' && edge.kind === 'always'));
  const program = words.config.input.argv[2];
  const answer = given => spawnSync('python3', ['-I', '-c', program], { input: JSON.stringify(given), encoding: 'utf8' });
  const sent = [{ reply_key: 'question:387ab4a1a6d21bb905cd95b7bb63014d', notices_credential: 'own-rows-postgres-mac-ai-connection' }];
  const other = answer({ delivered: sent, named: { notice_id: 1, reply_key: 'question:00000000000000000000000000000000' } });
  assert.equal(other.status, 1);
  assert.match(other.stderr, /is not the reply key of a question this run sent/);
  const unnamed = answer({ delivered: sent, named: { reply_key: sent[0].reply_key } });
  assert.equal(unnamed.status, 1);
  assert.match(unnamed.stderr, /names no notice id/);
  assert.doesNotMatch(program, /\b(UPDATE|INSERT INTO|DELETE FROM)\b/, 'it only reads the notice');
});

test('the question workflow names the reply key and notices store of what it delivered', () => {
  const question = correction('question-delivered-names-its-reply-key');
  assert.equal(question.recipe, DOOR);
  const [part] = question.steps;
  assert.equal(part.step, 'ended-delivered');
  const byPath = Object.fromEntries(part.changes.map(change => [change.path.join('.'), change.value_after]));
  assert.deepEqual(byPath['config.value.reply_key'].select, { from: 'steps', key: 'contact', path: 'output.rows.0.reply_key' });
  const store = byPath['config.value.notices_credential'];
  assert.deepEqual(store.select, { from: 'input', path: 'notices_store.credential_name' });
  assert.equal(store.transform[0].args.values[1], 'own-rows-postgres-mac-ai-connection', 'the same store deliver writes the notice to');
  assert.equal(part.changes.every(change => !Object.hasOwn(change, 'value_before')), true, 'it only adds; nothing delivered says changes');
});
