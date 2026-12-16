// tools/workflows/test/check-the-sort-reads-its-inputs-from-stdin.test.mjs
// workflow:bring-a-shared-checkout-back-to-main, step check-the-sort: its facts and its sort reach the program as one JSON
// object on stdin, so a checkout with thousands of changed paths cannot exceed the argument limit (Argument list too long,
// os error 7, run 1797428118, 7,622 paths, Dec 16 2026). The corrected program is run as it is, on paths whose two lists
// together are more than twice macOS's 1 MiB argument limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { changeAtPath } from '../do-work/correct-checks-read-bindings.mjs';

const record = JSON.parse(fs.readFileSync(new URL('../corrections/check-the-sort-reads-its-inputs-from-stdin.json', import.meta.url), 'utf8'));
const [argvChange, stdinChange] = record.steps[0].changes;
const program = argvChange.value_after[2];
const run = (facts, sorted) => spawnSync('python3', ['-I', '-c', program], { input: JSON.stringify({ facts, sorted }), encoding: 'utf8' });

test('the program takes only its flags and its text, and reads both values from stdin', () => {
  assert.deepEqual(argvChange.value_after.slice(0, 2), ['-I', '-c']);
  assert.equal(argvChange.value_after.length, 3);
  assert.ok(!program.includes('sys.argv'));
  assert.deepEqual(stdinChange.path, ['config', 'input', 'stdin']);
  const [values] = stdinChange.value_after.transform[0].args.values;
  assert.deepEqual(Object.keys(values), ['facts', 'sorted']);
  assert.equal(stdinChange.value_after.resolve_nested_bindings, true);
  assert.deepEqual(values.facts.select, { key: 'read-what-is-left', from: 'steps', path: 'output.facts' });
  assert.deepEqual(values.sorted.select, { key: 'sort-what-is-left', from: 'steps', path: 'output.paths' });
});

test('every path of a 12,000 path checkout is checked and grouped, past what argv can carry', () => {
  const facts = Array.from({ length: 12000 }, (_, index) => ({ path: `s/${index}/file.txt`, status: '??', exists: true, bytes: index, bytes_on_main_at: 'none of the kept history holds these bytes under any name' }));
  const sorted = facts.map((fact, index) => ({ path: fact.path, sort: index < 3 ? 'unlanded-work' : 'on-main-already', piece: index < 3 ? 'one piece' : undefined, evidence: 'the same bytes are on main under another name' }));
  assert.ok(JSON.stringify(facts).length + JSON.stringify(sorted).length > 2 * 1024 * 1024);
  const answer = run(facts, sorted);
  assert.equal(answer.status, 0, answer.stderr.slice(0, 300));
  const read = JSON.parse(answer.stdout);
  assert.deepEqual(read.pieces, [{ piece: 'one piece', paths: sorted.slice(0, 3).map(item => item.path) }]);
  assert.equal(read.on_main_already.length, 11997);
});

test('the same refusals hold: a path sorted twice, a path not left, a path not sorted and a missing piece', () => {
  const facts = [{ path: 'a', status: 'M' }, { path: 'b', status: 'M' }];
  const bad = run(facts, [
    { path: 'a', sort: 'unlanded-work', evidence: 'long enough evidence' },
    { path: 'a', sort: 'junk', evidence: 'long enough evidence' },
    { path: 'c', sort: 'junk', evidence: 'long enough evidence' },
  ]);
  assert.notEqual(bad.status, 0);
  for (const words of ['a is sorted twice', 'c is not one of the paths left', 'a is unlanded work with no piece', 'b is not sorted']) assert.ok(bad.stderr.includes(words), words);
});

test('the change applies to a step shaped as the stored one is, and a second application is refused', () => {
  const step = { id: 'check-the-sort', kind: 'ask', config: { name: '/usr/bin/python3', input: { argv: structuredClone(argvChange.value_before) } } };
  record.steps[0].changes.forEach(change => changeAtPath(step, change));
  assert.deepEqual(step.config.input.argv, argvChange.value_after);
  assert.ok(step.config.input.stdin);
  assert.throws(() => changeAtPath(step, argvChange), /change_value_changed/);
});
