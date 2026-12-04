import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeText } from '../read-data/merge-text.ts';

const bytes = lines => Buffer.from(lines.join('\n') + '\n');

for (const [name, base, ours, theirs] of [
  ['the same text changed at different duplicate-line positions', ['a', 'a', 'c'], ['a', 'b', 'c'], ['b', 'a', 'c']],
  ['a deletion with a nearby insertion against a replacement', ['X', 'C'], ['X', 'Y'], ['Y', 'X']],
]) {
  test(name + ' retains both sides as a conflict in either direction', () => {
    for (const [left, right] of [[ours, theirs], [theirs, ours]]) {
      const result = mergeText(bytes(left), bytes(base), bytes(right), 'creative.txt');
      assert.equal(result.ok, false, 'no side or duplicated line sequence may silently replace both edits');
      assert.equal(Object.hasOwn(result, 'bytes'), false);
      assert.match(result.diff, /project\/creative\.txt/);
      assert.match(result.diff, /upstream\/creative\.txt/);
    }
  });
}
