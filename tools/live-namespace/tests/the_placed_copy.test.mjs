// The Files reader runs only as the placed Workshop's copy (do-work/the-placed-copy.mjs): a copy byte for byte the same as the
// placed file passes, one byte different refuses naming the placed file, and a place without the file refuses too.
// Run: node --test tools/live-namespace/tests/the_placed_copy.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { differenceFromPlaced, placeFile, refuseUnlessPlaced } from '../do-work/the-placed-copy.mjs';

const files = [new URL('../do-work/files-stream.mjs', import.meta.url).href, new URL('../do-work/the-placed-copy.mjs', import.meta.url).href];
const relative = ['tools/live-namespace/do-work/files-stream.mjs', 'tools/live-namespace/do-work/the-placed-copy.mjs'];

/** A made-up place holding these files, each with the bytes `bytesOf(index)` gives (the real bytes when it gives none). */
function placeWith(bytesOf = () => null) {
  const place = mkdtempSync(join(tmpdir(), 'placed-'));
  relative.forEach((path, index) => {
    const bytes = bytesOf(index);
    if (bytes === undefined) return;
    mkdirSync(join(place, path, '..'), { recursive: true });
    writeFileSync(join(place, path), bytes ?? readFileSync(new URL(files[index])));
  });
  return place;
}

test('the place is the one this computer names in its own settings, never one a caller names', () => {
  assert.match(placeFile, /\/\.config\/workshop\/place$/);
});

test('a copy byte for byte the same as the placed files reads', () => {
  const place = placeWith();
  assert.equal(differenceFromPlaced(files, place), null);
  refuseUnlessPlaced(files, place);
});

test('a copy one byte different refuses and names the placed file to run', () => {
  const place = placeWith(index => index === 0 ? Buffer.concat([readFileSync(new URL(files[0])), Buffer.from(' ')]) : null);
  const difference = differenceFromPlaced(files, place);
  assert.equal(difference.missing, false);
  assert.equal(difference.placed, join(place, relative[0]));
  assert.throws(() => refuseUnlessPlaced(files, place), error =>
    error.code === 'not_the_placed_reader' && error.permanent === true && error.message.includes('Run ' + join(place, relative[0])));
});

test('the checker itself is held to the place: a changed checker refuses', () => {
  const place = placeWith(index => index === 1 ? Buffer.from('// another checker\n') : null);
  assert.equal(differenceFromPlaced(files, place).placed, join(place, relative[1]));
});

test('a place without the reader refuses: there is nothing to be the same as', () => {
  const place = placeWith(index => index === 0 ? undefined : null);
  const difference = differenceFromPlaced(files, place);
  assert.equal(difference.missing, true);
  assert.throws(() => refuseUnlessPlaced(files, place), /the Workshop place has no /);
});

test('a file outside this Workshop is refused as a question, not compared', () => {
  assert.throws(() => differenceFromPlaced(['file:///etc/hosts'], placeWith()), /is not a file of this Workshop/);
});
