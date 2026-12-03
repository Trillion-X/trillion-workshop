import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const definition = JSON.parse(readFileSync(new URL('./fixtures/run-one-enrolled-gauntlet-case.json', import.meta.url)));
const nativeWorkflow = process.env.GAUNTLET_TEST_WF;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// The verifier owns this enrollment. The drawn row never supplies it.
const enrollments = new Map([
  [1, { method: 'tools:list', input: { tool: 'tool:evaluate-a-formula' } }],
  [2, { method: 'tools:read', input: {} }],
  [3, { method: 'tools:read', input: { workflow_run: 'fixture-missing-dynamic-interface-gauntlet-case' } }],
]);

function enrolledRun(row) {
  assert.ok(isObject(row.call), 'a case must carry a call object');
  const call = Object.hasOwn(row.call, 'method') ? row.call : { method: 'tools:list', input: row.call };
  assert.ok(isObject(call.input), 'a named call must carry an input object');
  const enrolled = enrollments.get(row.k);
  assert.ok(enrolled, 'the case is not enrolled');
  assert.deepEqual(call, enrolled, 'the case differs from its enrolled method or input');
  return { input: { definition, input: { call: enrolled } } };
}

const legacy = { k: 1, call: { tool: 'tool:evaluate-a-formula' }, drawn_by: 'formula-fixture' };
const named = { k: 2, call: { method: 'tools:read', input: {} }, drawn_by: 'formula-fixture' };
const refused = {
  k: 3,
  call: { method: 'tools:read', input: { workflow_run: 'fixture-missing-dynamic-interface-gauntlet-case' } },
  drawn_by: 'formula-fixture',
};

test('legacy calls retain their list meaning and named calls keep their exact method and input', () => {
  assert.deepEqual(enrolledRun(legacy).input.input.call, { method: 'tools:list', input: legacy.call });
  assert.deepEqual(enrolledRun(named).input.input.call, named.call);
  assert.equal(definition.wakes, undefined);
  assert.equal(definition.records, undefined);
});

test('row claims and malformed or changed calls cannot supply enrollment', () => {
  assert.throws(() => enrolledRun({ ...named, k: 4, enrolled: true }), /not enrolled/);
  assert.throws(() => enrolledRun({ ...named, call: { method: 'tools:read' } }), /input object/);
  assert.throws(() => enrolledRun({ ...named, call: { ...named.call, input: { fact: 'another-fixture' } } }), /differs/);
  assert.throws(() => enrolledRun({ ...legacy, call: named.call }), /differs/);
  assert.throws(() => enrolledRun({ ...named, call: { ...named.call, address: 'https://example.com' } }), /differs/);
});

function walk(row) {
  const result = execFileSync(nativeWorkflow, ['woken'], {
    input: JSON.stringify(enrolledRun(row)),
    encoding: 'utf8',
    timeout: 90000,
  });
  const parsed = JSON.parse(result);
  assert.equal(parsed.result.status, 'completed');
  assert.deepEqual(parsed.result.waiting, []);
  return parsed.result.steps;
}

test('native workflow returns real answers for a legacy list and a different named read', { skip: !nativeWorkflow }, () => {
  const list = walk(legacy);
  assert.equal(list.answer.output.answered.id, legacy.call.tool);
  assert.equal(list.refusal.status, 'skipped');

  const read = walk(named);
  assert.ok(Array.isArray(read.answer.output.answered.sessions));
  assert.equal(read.refusal.status, 'skipped');
});

test('native workflow preserves the actual named read refusal as an answer', { skip: !nativeWorkflow }, () => {
  const run = walk(refused);
  assert.equal(run.call.status, 'failed');
  assert.equal(run.answer.status, 'skipped');
  assert.match(run.refusal.output.answered.error, /ask:tools:read.*No session of this account has this request key/s);
});
