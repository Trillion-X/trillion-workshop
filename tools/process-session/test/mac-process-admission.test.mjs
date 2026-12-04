import test from 'node:test';
import assert from 'node:assert/strict';
import { processStart, macProcessObservation, UNKNOWN_LIVE } from '../do-work/process-admission.mjs';
import { inspectProcessRelation, processSnapshot } from '../do-work/heavy-work.mjs';

const stamp = 'Fri Dec  4 01:02:03 2026';
const facts = [
  { pid: 21, parent: 20, group: 20, started: stamp, birth: [1796346123, 123] },
  { pid: 20, parent: 10, group: 20, started: stamp, birth: [1796346123, 100] },
  { pid: 10, parent: 1, group: 10, started: stamp, birth: [1796346100, 1] },
];

test('Mac identity and relation reuse the registered isolated kernel reader, never setuid ps', () => {
  const calls = [];
  const run = (program, args) => {
    calls.push([program, ...args]);
    assert.equal(program, '/usr/bin/python3');
    assert.deepEqual(args.slice(0, 3), ['-I', '-S', '-B']);
    assert.match(args[3], /\/running-programs\/read-data\/mac-process-inspection\.py$/);
    return JSON.stringify(args[4] === 'start' ? stamp : { parent: 20, group: 20 });
  };
  assert.equal(processStart(21, { platform: 'darwin', run }), stamp);
  assert.deepEqual(inspectProcessRelation(21, run, 'darwin'), { parent: 20, group: 20 });
  assert.deepEqual(calls.map(words => words.slice(-2)), [['start', '21'], ['relation', '21']]);
});

test('one Mac observation reads only the requested group ancestry and owner', () => {
  const calls = [];
  const rows = processSnapshot((program, args) => { calls.push([program, ...args]); return JSON.stringify(facts); },
    { platform: 'darwin', pid: 21, ownerPid: 10 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(-3), ['group-ancestors', '21', '10']);
  assert.equal(rows.size, 3);
  assert.deepEqual(rows.get(21), { parent: 20, group: 20, started: stamp });
});

test('unreadable or malformed Mac identity and relation cannot grant admission', () => {
  for (const answer of ['null', 'false', '{}', '[]', '""', 'not-json']) {
    assert.equal(processStart(21, { platform: 'darwin', run: () => answer }), UNKNOWN_LIVE);
  }
  for (const answer of [null, {}, { parent: '20', group: 20 }, { parent: -1, group: 20 }, { parent: 20, group: 0 }]) {
    assert.equal(inspectProcessRelation(21, () => JSON.stringify(answer), 'darwin'), null);
  }
  const refused = () => { throw Object.assign(new Error('process metadata refused'), { code: 'EPERM' }); };
  assert.equal(processStart(21, { platform: 'darwin', run: refused }), UNKNOWN_LIVE);
  assert.equal(inspectProcessRelation(21, refused, 'darwin'), null);
  assert.equal(processSnapshot(refused, { platform: 'darwin', pid: 21, ownerPid: 10 }), null);
});

test('partial, duplicate, invalid-birth and missing-owner Mac snapshots are refused as a whole', () => {
  for (const answer of [null, [], facts.slice(1), facts.slice(0, 2), [...facts, facts[0]],
    [{ ...facts[0], parent: -1 }, ...facts.slice(1)],
    [{ ...facts[0], birth: [1796346123, 1000000] }, ...facts.slice(1)],
    [{ ...facts[0], started: UNKNOWN_LIVE }, ...facts.slice(1)]]) {
    assert.equal(processSnapshot(() => JSON.stringify(answer), { platform: 'darwin', pid: 21, ownerPid: 10 }), null);
  }
});

test('invalid observation selectors and PIDs start no program', () => {
  let called = false;
  const run = () => { called = true; return 'null'; };
  for (const [mode, pids] of [['start', []], ['relation', [0]], ['group-ancestors', [true]], ['shell', [21]], ['start', ['21']]]) {
    assert.throws(() => macProcessObservation(mode, pids, run), /Invalid process observation/);
  }
  assert.equal(called, false);
});

test('other platforms retain their established process-start probe', () => {
  const calls = [];
  assert.equal(processStart(21, { platform: 'linux', run: (program, args) => { calls.push([program, ...args]); return ` ${stamp}\n`; } }), stamp);
  assert.deepEqual(calls, [['ps', '-p', '21', '-o', 'lstart=']]);
});
