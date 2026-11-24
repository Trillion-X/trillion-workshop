// The shared exists check judges an observed reader result, not its truthiness.
// Exercise its generated binding with the real formula engine, including the
// malformed/missing results that previously let an unproved target pass.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { initSync, evaluateFormula } from 'trillion-workshop/tools/formula-engine/built-stored-bytes/formula-engine/formula_engine.js';
import { checkBindings } from '../read-data/check-bindings.mjs';

initSync({ module: readFileSync(new URL(import.meta.resolve('trillion-workshop/tools/formula-engine/built-stored-bytes/formula-engine/formula_engine_bg.wasm'))) });

const generated = checkBindings({ kind: 'exists', catalog: 'record', path: ['this', 'ids', '*'] }, 'reported');
const rejected = rows => {
  const binding = { $kind: 'binding', select: { from: 'self', path: 'lookups' }, transform: generated.wrong.transform };
  const result = evaluateFormula({ binding, rows: [{ lookups: rows }] });
  assert.deepEqual(result.errors, [], 'the actual check binding must evaluate');
  return result.values[0];
};

test('only literal Boolean true proves a reader found its target', () => {
  const cases = [
    ['true', { found: true }, []],
    ['false', { found: false }, ['record:target']],
    ['null', { found: null }, ['record:target']],
    ['missing', {}, ['record:target']],
    ['string', { found: 'true' }, ['record:target']],
    ['number', { found: 1 }, ['record:target']],
    ['array', { found: [true] }, ['record:target']],
    ['object', { found: { found: true } }, ['record:target']],
  ];
  for (const [name, result, expected] of cases) {
    assert.deepEqual(rejected([{ id: 'record:target', ...result }]), expected, name);
  }
});

test('a failed reader cannot be rescued by a claimed true flag', () => {
  assert.deepEqual(rejected([{ id: 'record:target', found: true,
    tolerated_error: { item: 'record:target', error: 'owner read failed' } }]), ['record:target']);
});

test('mixed results retain each unmet identity without rejecting confirmed targets', () => {
  assert.deepEqual(rejected([{ id: 'record:kept', found: true },
    { id: 'record:unknown', found: null }, { id: 'record:absent', found: false }]),
  ['record:unknown', 'record:absent']);
  assert.deepEqual(rejected([]), [], 'a separate check decides whether any target is required');
});
