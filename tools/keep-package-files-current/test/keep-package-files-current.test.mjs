// tools/keep-package-files-current/test/keep-package-files-current.test.mjs
//
// The pass with fake seams: origin's file, the generated file, the landing. The file is generated: when origin's bytes are not
// the generator's output, the output lands whole, and what it adds and removes is reported.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, keepPackageFilesCurrent } from '../do-work/keep-package-files-current.mjs';

const TIP = 'tip0000000000000000000000000000000000000';
const itemOf = (pkg, paths) => ({ package: pkg, paths, at: `/opt/${pkg}` });
const textOf = rows => JSON.stringify(rows, null, 1) + '\n';
const origin = {
  'tool:alpha': [itemOf('alpha', ['do-work'])],
  'tool:beta': [itemOf('beta', ['do-work']), itemOf('gamma', ['read-data'])],
};

// Fake seams: origin's text and the generated text are what the test names; the landing records what it was handed.
function fakes({ generated, held = textOf(origin), movedAfterGenerate = false }) {
  const calls = { landed: [] };
  let fetches = 0;
  let settled = null;
  const seams = {
    async remoteMain() { return TIP; },
    async lastSettled() { return settled; },
    async settle(_root, tip) { settled = tip; },
    async fetchOriginMain() { fetches += 1; return fetches > 1 && movedAfterGenerate ? 'moved000000000000000000000000000000000' : TIP; },
    async fileAt() { return held; },
    async generate() { return textOf(generated); },
    async land(_root, { tip, text }) { calls.landed.push({ tip, text }); return { ok: true, commit: 'commit0000000000000000000000000000000000' }; },
  };
  return { seams, calls };
}

test('the same bytes: nothing lands and the tip is settled', async () => {
  const { seams, calls } = fakes({ generated: origin });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'nothing-to-do');
  assert.deepEqual([result.added, result.removed], [[], []]);
  assert.equal(calls.landed.length, 0);
  assert.equal(await seams.lastSettled(), TIP);
});

test('the generator adds a row and an item: its output lands whole, byte for byte', async () => {
  const generated = { ...origin, 'tool:alpha': [...origin['tool:alpha'], itemOf('alpha2', ['src'])], 'tool:new': [itemOf('new', ['do-work'])] };
  const { seams, calls } = fakes({ generated });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'landed');
  assert.equal(result.added.length, 2, 'one item and one row');
  assert.deepEqual(calls.landed, [{ tip: TIP, text: textOf(generated) }]);
});

test('a hand-added origin item the generator does not make is removed by the landing and reported', async () => {
  const generated = { 'tool:alpha': origin['tool:alpha'], 'tool:beta': [itemOf('beta', ['do-work'])] };
  const { seams, calls } = fakes({ generated });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'landed');
  assert.deepEqual(result.removed, [{ row: 'tool:beta', item: itemOf('gamma', ['read-data']) }]);
  assert.equal(calls.landed[0].text, textOf(generated));
});

test("only formatting differs: the generator's bytes land, and no row or item is added or removed", async () => {
  const { seams, calls } = fakes({ generated: origin, held: JSON.stringify(origin) });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'landed');
  assert.deepEqual([result.added, result.removed], [[], []]);
  assert.equal(calls.landed[0].text, textOf(origin));
});

test("an origin file that is not JSON (conflict markers) is replaced by the generator's output", async () => {
  const held = '{\n<<<<<<< HEAD\n "tool:alpha": []\n=======\n "tool:alpha": [1]\n>>>>>>> other\n}\n';
  const { seams, calls } = fakes({ generated: origin, held });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'landed');
  assert.equal(result.origin_is_json, false);
  assert.equal(calls.landed[0].text, textOf(origin));
});

test('origin moves while the generator runs: nothing lands, the next pass starts again', async () => {
  const { seams, calls } = fakes({ generated: { ...origin, 'tool:new': [itemOf('new', ['do-work'])] }, movedAfterGenerate: true });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'origin-moved');
  assert.equal(calls.landed.length, 0);
  assert.equal(await seams.lastSettled(), null);
});

test('object key order is not a change; a row the generator no longer makes is a removal', () => {
  const reordered = Object.fromEntries(Object.entries(origin).map(([row, items]) => [row,
    items.map(({ package: pkg, paths, at }) => ({ at, paths, package: pkg }))]));
  assert.deepEqual(classify({ oldRows: origin, newRows: reordered }), { added: [], removed: [] });
  assert.deepEqual(classify({ oldRows: { 'tool:gone': [itemOf('gone', ['do-work'])] }, newRows: {} }), { added: [], removed: [{ row: 'tool:gone' }] });
});

test('a landing the gates refuse reports an error', async () => {
  const { seams: fake } = fakes({ generated: { ...origin, 'tool:new': [itemOf('new', ['do-work'])] } });
  const seams = { ...fake, land: async () => ({ ok: false, why: 'the gates did not pass' }) };
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'error');
  assert.equal(result.why, 'the gates did not pass');
});

test('an origin main already judged to need nothing is not read again; a landing is never settled', async () => {
  const { seams } = fakes({ generated: origin });
  assert.equal((await keepPackageFilesCurrent({ root: '/x', seams })).outcome, 'nothing-to-do');
  const fetched = [];
  const wrapped = { ...seams, fetchOriginMain: async (root) => { fetched.push(root); return TIP; } };
  const again = await keepPackageFilesCurrent({ root: '/x', seams: wrapped });
  assert.equal(again.outcome, 'unchanged');
  assert.deepEqual(fetched, [], 'no fetch and no generator on an unchanged origin main');
  const adds = fakes({ generated: { ...origin, 'tool:new': [itemOf('new', ['do-work'])] } });
  assert.equal((await keepPackageFilesCurrent({ root: '/x', seams: adds.seams })).outcome, 'landed');
  assert.equal(await adds.seams.lastSettled(), null);
});
