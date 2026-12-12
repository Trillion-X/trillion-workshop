/**
 * file: tools/media-composition/do-work/__tests__/split-cells.test.mjs
 *
 * split-cells.mjs places each cell of a split where the compositor stacks it: vstack top to bottom, hstack left to
 * right, xstack in rows, with buildSplitLayout's own sizes (weights, the last cell taking the remainder).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editSplitCells, projectSplitFits, splitCells } from '../split-cells.mjs';

const here = dirname(fileURLToPath(import.meta.url));

test('a stacked comparison is two cells, one above the other', () => {
  assert.deepEqual(splitCells({ layout: 'v', sources: [{}, {}] }, 1080, 1920),
    [{ x: 0, y: 0, w: 1080, h: 960 }, { x: 0, y: 960, w: 1080, h: 960 }]);
});

test('weights size the cells and the last takes the remainder', () => {
  assert.deepEqual(splitCells({ layout: 'h', weights: [1, 2], sources: [{}, {}] }, 1001, 500),
    [{ x: 0, y: 0, w: 334, h: 500 }, { x: 334, y: 0, w: 667, h: 500 }]);
});

test('a grid lays its cells in rows', () => {
  assert.deepEqual(splitCells({ layout: 'grid', sources: [{}, {}, {}] }, 1080, 1920).map(c => [c.x, c.y]), [[0, 0], [540, 0], [0, 960]]);
});

test('one source is the whole frame', () => {
  assert.deepEqual(splitCells({ layout: 'v', sources: [{}] }, 1080, 1920), [{ x: 0, y: 0, w: 1080, h: 1920 }]);
});

test('a fitted split uses the compositor cell at the preview raster and preserves the recorded crop and time', () => {
  const original = { width: 1080, height: 1920 };
  const target = { width: 304, height: 540 };
  const crop = { x: 0, y: 0, w: 1920, h: 1080 };
  const fit = { fill: 'blur', cell: [1080, 896], inner: { x: 0, y: 288, w: 1080, h: 608 }, sigma: 40, dim: 0.45 };
  const edit = { kind: 'split', layout: 'v', weights: [896, 1024], sources: [{ crop, in: 4, out: 8, fit }, {}] };
  const projected = projectSplitFits(edit, original, target);
  assert.deepEqual(projected.sources[0].fit.cell, [304, 252]);
  assert.deepEqual(projected.sources[0].fit.inner, { x: 0, y: 81, w: 304, h: 171 });
  assert.equal(projected.sources[0].crop, crop);
  assert.equal(projected.sources[0].in, 4);
  assert.equal(projected.sources[0].out, 8);
  assert.equal(projected.sources[0].fit.dim, 0.45);
  assert.equal(projected.sources[1], edit.sources[1]);
  assert.deepEqual(edit.sources[0].fit.cell, [1080, 896]);
  assert.equal(projectSplitFits(edit, original, original), edit);
  assert.throws(() => projectSplitFits(edit, { width: 1000, height: 1920 }, target), /fit was made for/);
});

test('the command lists every split of an edit with its spine index', () => {
  const edit = { encode: { width: 1080, height: 1920 }, spine: { segments: [
    { id: 'a', kind: 'clip' }, { id: 'b:stacked', kind: 'split', layout: 'v', sources: [{}, {}] }] } };
  assert.deepEqual(editSplitCells(edit).splits.map(s => [s.index, s.id, s.cells.length]), [[1, 'b:stacked', 2]]);
  const folder = mkdtempSync(join(tmpdir(), 'split-cells-'));
  writeFileSync(join(folder, 'edit.json'), JSON.stringify(edit));
  const ran = spawnSync(process.execPath, [join(here, '..', 'split-cells.mjs'), join(folder, 'edit.json')], { encoding: 'utf8' });
  assert.equal(ran.status, 0);
  assert.equal(JSON.parse(ran.stdout.trim()).result.splits[0].cells[1].y, 960);
  const bad = spawnSync(process.execPath, [join(here, '..', 'split-cells.mjs'), join(folder, 'missing.json')], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(JSON.parse(bad.stdout.trim()).error, /ENOENT/);
});
