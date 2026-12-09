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
import { editSplitCells, splitCells } from '../split-cells.mjs';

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
