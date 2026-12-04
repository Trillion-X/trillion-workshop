// tools/keep-package-files-current/test/keep-package-files-current.test.mjs
//
// The pass with fake seams: origin's file, the generated file, the landing. The job only adds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, keepPackageFilesCurrent } from '../do-work/keep-package-files-current.mjs';

const TIP = 'tip0000000000000000000000000000000000000';
const itemOf = (pkg, paths) => ({ package: pkg, paths, at: `/opt/${pkg}` });
const origin = {
  'tool:alpha': [itemOf('alpha', ['do-work'])],
  'tool:beta': [itemOf('beta', ['do-work']), itemOf('gamma', ['read-data'])],
};

test('the same layout with reordered object keys is unchanged and produces no finding', async () => {
  const generated = Object.fromEntries(Object.entries(origin).map(([row, items]) => [row,
    items.map(({ package: pkg, paths, at }) => ({ at, paths, package: pkg }))]));
  const verdict = classify({ oldRows: origin, newRows: generated });
  assert.deepEqual(verdict.merged, origin, 'the original layout is preserved');
  assert.deepEqual(verdict.added, []);
  assert.deepEqual(verdict.skipped, [], 'equal entries are not mistaken for duplicate additions');
  assert.deepEqual(verdict.findings, [], 'JSON object key order does not change a package layout');
  assert.equal(verdict.land, false);
  const { seams, calls } = fakes({ generated });
  assert.equal((await keepPackageFilesCurrent({ root: '/x', seams })).outcome, 'nothing-to-do');
  assert.equal(calls.landed.length, 0);
});

// Fake seams: the generated text is what the test names; the landing and the findings record what they were handed.
function fakes({ generated, movedAfterGenerate = false }) {
  const calls = { landed: [] };
  let fetches = 0;
  let settled = null;
  const seams = {
    async remoteMain() { return TIP; },
    async lastSettled() { return settled; },
    async settle(_root, tip) { settled = tip; },
    async fetchOriginMain() { fetches += 1; return fetches > 1 && movedAfterGenerate ? 'moved000000000000000000000000000000000' : TIP; },
    async fileAt() { return JSON.stringify(origin); },
    async generate() { return JSON.stringify(generated); },
    async land(_root, { text }) { calls.landed.push(JSON.parse(text)); return { ok: true, commit: 'commit0000000000000000000000000000000000' }; },
  };
  return { seams, calls };
}

test('only adds: the added row and item land on top of origin, and origin items are kept', async () => {
  const generated = { ...origin, 'tool:alpha': [...origin['tool:alpha'], itemOf('alpha2', ['src'])], 'tool:new': [itemOf('new', ['do-work'])] };
  const { seams, calls } = fakes({ generated });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'landed');
  assert.equal(result.added, 2, "one item and one row");
  assert.equal(calls.landed.length, 1);
  assert.deepEqual(calls.landed[0]['tool:alpha'], [itemOf('alpha', ['do-work']), itemOf('alpha2', ['src'])]);
  assert.deepEqual(calls.landed[0]['tool:beta'], origin['tool:beta']);
  assert.deepEqual(calls.landed[0]['tool:new'], [itemOf('new', ['do-work'])]);
  assert.deepEqual(result.findings, []);
});

test('an origin item the generator does not find is kept, is a finding, and does not stop the adds', async () => {
  const generated = { 'tool:alpha': origin['tool:alpha'], 'tool:beta': [itemOf('beta', ['do-work'])], 'tool:new': [itemOf('new', ['do-work'])] };
  const { seams, calls } = fakes({ generated });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'landed');
  assert.deepEqual(calls.landed[0]['tool:beta'], origin['tool:beta'], 'the item the generator missed stays in the file');
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].row, 'tool:beta');
  assert.deepEqual(result.findings[0].item, itemOf('gamma', ['read-data']));
});

test('nothing to add: nothing lands, and the findings are still recorded', async () => {
  const generated = { 'tool:alpha': origin['tool:alpha'] };
  const { seams, calls } = fakes({ generated });
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'nothing-to-do');
  assert.equal(calls.landed.length, 0);
  assert.equal(result.findings.length, 1, 'tool:beta is missing from the generated file as a whole');
});

test('origin moves but its package-files.json does not: the additions land on the newer tip', async () => {
  const generated = { ...origin, 'tool:new': [itemOf('new', ['do-work'])] };
  const seams = { ...fakes({ generated }).seams };
  let fetches = 0;
  const landed = [];
  seams.fetchOriginMain = async () => { fetches += 1; return fetches > 1 ? 'newer0000000000000000000000000000000000' : TIP; };
  seams.land = async (_root, { tip }) => { landed.push(tip); return { ok: true, commit: 'commit1' }; };
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'landed');
  assert.deepEqual(landed, ['newer0000000000000000000000000000000000']);
});

test('origin moves and its package-files.json changes too: nothing lands, the next pass starts again', async () => {
  const generated = { ...origin, 'tool:new': [itemOf('new', ['do-work'])] };
  const { seams, calls } = fakes({ generated, movedAfterGenerate: true });
  const fileAt = seams.fileAt;
  seams.fileAt = async (root, tip) => (tip === TIP ? await fileAt(root, tip) : JSON.stringify({ 'tool:changed': [] }));
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'origin-moved');
  assert.equal(calls.landed.length, 0);
});

test('a row origin has but the generator does not find is a finding, never a removal', () => {
  const verdict = classify({ oldRows: { 'tool:gone': [itemOf('gone', ['do-work'])] }, newRows: {} });
  assert.equal(verdict.land, false);
  assert.deepEqual(verdict.merged, { 'tool:gone': [itemOf('gone', ['do-work'])] });
  assert.equal(verdict.findings.length, 1);
});

test('a landing that is not wired reports an error and lands nothing', async () => {
  const { seams: fake } = fakes({ generated: { ...origin, 'tool:new': [itemOf('new', ['do-work'])] } });
  const seams = { ...fake, land: async () => ({ ok: false, why: 'landing is not wired' }) };
  const result = await keepPackageFilesCurrent({ root: '/x', seams });
  assert.equal(result.outcome, 'error');
});

test('an add whose place the row already lays is not an add: the merged file has no duplicate layout (name-a-heard-voice)', async () => {
  const folder = { package: 'media-composition', paths: ['do-work'], at: '/opt/media-composition' };
  const file = { package: 'media-composition', paths: ['do-work/blur-faces-not-agreed.py'], at: '/opt/media-composition' };
  const verdict = classify({ oldRows: { 'tool:name-a-heard-voice': [folder] }, newRows: { 'tool:name-a-heard-voice': [folder, file] } });
  assert.equal(verdict.added.length, 0);
  assert.equal(verdict.skipped.length, 1);
  assert.equal(verdict.land, false);
  assert.deepEqual(verdict.merged['tool:name-a-heard-voice'], [folder]);
});

test('a row added whole does not lay one place twice: the second is skipped', () => {
  const folder = { package: 'media-composition', paths: ['do-work'], at: '/opt/media-composition' };
  const file = { package: 'media-composition', paths: ['do-work/x.py'], at: '/opt/media-composition' };
  const verdict = classify({ oldRows: {}, newRows: { 'tool:new': [folder, file] } });
  assert.equal(verdict.added.length, 1);
  assert.equal(verdict.skipped.length, 1);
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
