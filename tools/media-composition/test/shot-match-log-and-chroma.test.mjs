/**
 * file: tools/media-composition/test/shot-match-log-and-chroma.test.mjs
 *
 * How a recording was encoded is physics and a look is taste: a clip whose recording is log by its transfer FACT takes the
 * correction before its look, and the decode, with or without a look of its own. And the move can reach the format's chroma_min:
 * its saturation may go past 1.6x to what that floor needs (the move phase then measures the result and stops where the picture
 * would clip more than the format allows).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DECODED_TRANSFERS, fitsBeforeLook, moveOf } from '../do-work/match-shots.mjs';

const stats = { median_L: 60, std: [19], chroma: 5, clipped_share: 0, cast: [0, 0] };
const target = { median_L: 60, std_L: 19, chroma: 18, cast: [0, 0] };
const tolerance = { median_L: 6, std_L: 4, chroma: 6, cast: 3 };

test('a log recording by its fact takes the fit and the decode with or without a look; a display one only with a look', () => {
  assert.ok(DECODED_TRANSFERS.has('s-log3'));
  assert.equal(fitsBeforeLook({ id: 'a', transfer: 's-log3' }), true);
  assert.equal(fitsBeforeLook({ id: 'b', transfer: 's-log3', grade: 'eq=contrast=1.2' }), true);
  assert.equal(fitsBeforeLook({ id: 'c', transfer: 'display', grade: 'eq=contrast=1.2' }), true);
  assert.equal(fitsBeforeLook({ id: 'd', transfer: 'display' }), false);
  assert.equal(fitsBeforeLook({ id: 'e', grade: '  ' }), false);
});

test('the saturation stops at 1.6x unless the format\'s chroma_min needs more, and then takes what it needs', () => {
  assert.equal(moveOf(stats, target, { tolerance }).saturation, 1.6);
  assert.equal(moveOf(stats, target, { tolerance, chroma_min: 10 }).saturation, 2);
  assert.equal(moveOf(stats, target, { tolerance, chroma_min: 4 }).saturation, 1.6);
  assert.equal(moveOf({ ...stats, chroma: 40 }, target, { tolerance, chroma_min: 10 }).saturation, 0.7);
  assert.equal(moveOf({ ...stats, chroma: 15 }, target, { tolerance, chroma_min: 10 }).saturation, 1);
});

test('a move under the format\'s floors is solved again toward them, and stops where the picture would clip or lift its blacks', async () => {
  const { towardFloors, floorsMissed } = await import('../do-work/match-shots.mjs');
  const limits = { chroma_min: 10, white_L_min: 83.5, clipped_share_max: 0.03, black_L_max: 30 };
  // a picture whose chroma follows the saturation at 0.8 of it, and whose whites follow the spread around L* 60
  const measure = m => ({ chroma: 5 * 0.8 * m.saturation, white_L: 60 + 20 * (m.ratio_hi_L ?? 1), black_L: 20, clipped_share: 0.01 * (m.ratio_hi_L ?? 1), median_L: 60 });
  const move = { shift_L: 0, ratio_L: 1, pivot_L: 60, white_L: null, da: 0, db: 0, saturation: 1.6, identity: false, why: ['chroma 5 against 18'] };
  const start = measure(move);
  assert.deepEqual(floorsMissed(start, limits), ['chroma_min', 'white_L_min']);
  const { move: got, after } = towardFloors(move, start, measure, { limits });
  assert.deepEqual(floorsMissed(after, limits), []);
  assert.ok(got.saturation > 2.5 && got.ratio_hi_L > 1.17 && got.ratio_L === 1, JSON.stringify(got));
  assert.ok(got.why.some(w => w.startsWith('white point')) && got.why.some(w => w.startsWith('chroma 6.4 under')), got.why.join(' | '));
  // clipping bounds it: a picture that clips past the limit as soon as its spread grows keeps the move it had
  const clipping = m => ({ ...measure(m), clipped_share: (m.ratio_hi_L ?? 1) > 1 ? 0.05 : 0.01 });
  const held = towardFloors({ ...move, saturation: 3 }, clipping({ ...move, saturation: 3 }), clipping, { limits });
  assert.equal(held.move.ratio_hi_L, undefined);
  assert.ok(held.move.why.at(-1).includes('clip 5%'), held.move.why.at(-1));
});

test('a flat picture is under the format\'s std_L_min, and its spread is solved to it', async () => {
  const { towardFloors, floorsMissed } = await import('../do-work/match-shots.mjs');
  const limits = { std_L_min: 14, clipped_share_max: 0.03 };
  const measure = m => ({ std: [13.99 * m.ratio_L / 1.2], chroma: 29, white_L: 88, black_L: 19, clipped_share: 0.001, median_L: 62 });
  const move = { shift_L: 0, ratio_L: 1.2, pivot_L: 62.5, white_L: 94, da: 0, db: -4, saturation: 0.7, identity: false, why: ['L* spread 12.9 against 19: scaled 1.2'] };
  assert.deepEqual(floorsMissed(measure(move), limits), ['std_L_min']);
  const { move: got, after } = towardFloors(move, measure(move), measure, { limits });
  assert.deepEqual(floorsMissed(after, limits), []);
  assert.ok(got.ratio_L > 1.2 && got.why.at(-1).startsWith('L* spread 14 under'), JSON.stringify(got));
});

test('a spread above the pivot lifts the whites and leaves the blacks where they were', async () => {
  const { moved } = await import('../do-work/match-shots.mjs');
  const move = { shift_L: 0, ratio_L: 1, ratio_hi_L: 1.3, pivot_L: 60, white_L: null, da: 0, db: 0, saturation: 1 };
  assert.equal(moved([15, 0, 0], move)[0], 15);
  assert.ok(Math.abs(moved([80, 0, 0], move)[0] - 86) < 1e-9);
  assert.equal(moved([60, 0, 0], move)[0], 60);
});
