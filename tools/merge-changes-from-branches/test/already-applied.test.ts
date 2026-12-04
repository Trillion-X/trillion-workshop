// mergeText (read-data/merge-text.ts) settles a region git stops on when one side already holds the other side's change and
// more beside it on neighbouring lines, and stops only on a real disagreement: the same lines changed differently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeAppearsIn, mergeText } from '../read-data/merge-text.ts';

const bytes = (lines: string[]) => new Uint8Array(Buffer.from(`${lines.join('\n')}\n`));
const text = (merged: ReturnType<typeof mergeText>) => (merged.ok ? Buffer.from(merged.bytes).toString('utf8') : null);
const base = ['import { a } from "./a";', 'const one = 1;', 'const two = 2;', 'export { one, two };'];
// One side's edit of a line, and the other side holding that same edit with a line of its own right after it (Dec 4 2026:
// sync.ts in the copy held a change its source already had, next to the source's newer lines).
const copyEdit = ['import { a } from "./a";', 'const one = 1 + a;', 'const two = 2;', 'export { one, two };'];
const sourceEdit = ['import { a } from "./a";', 'const one = 1 + a;', 'const three = 3;', 'const two = 2;', 'export { one, two };'];

test('a side that already holds the other side\'s change and more beside it is taken, from either side', () => {
  assert.equal(text(mergeText(bytes(copyEdit), bytes(base), bytes(sourceEdit))), `${sourceEdit.join('\n')}\n`);
  assert.equal(text(mergeText(bytes(sourceEdit), bytes(base), bytes(copyEdit))), `${sourceEdit.join('\n')}\n`);
});

test('a side that added its own lines inside the other side\'s rewritten block is taken', () => {
  // Dec 4 2026: merge-text.ts in the copy rewrote an exit check as a block; the source held that block with its own
  // lines added before the block's last line.
  const block = ['if (failed) {', '  report();', '  return conflict;', '}'];
  const ours = ['start();', ...block, 'end();'];
  const theirs = ['start();', ...block.slice(0, 2), '  const settled = settle();', '  if (settled) return settled;', ...block.slice(2), 'end();'];
  const old = ['start();', 'if (failed) return conflict;', 'end();'];
  assert.equal(text(mergeText(bytes(ours), bytes(old), bytes(theirs))), `${theirs.join('\n')}\n`);
});

test('the same line changed differently on each side stays a conflict with both diffs', () => {
  const ours = ['import { a } from "./a";', 'const one = 10;', 'const two = 2;', 'export { one, two };'];
  const theirs = ['import { a } from "./a";', 'const one = 100;', 'const two = 2;', 'export { one, two };'];
  const merged = mergeText(bytes(ours), bytes(base), bytes(theirs), 'one.ts');
  assert.equal(merged.ok, false);
  if (!merged.ok) assert.match(merged.diff, /const one = 10;[\s\S]*const one = 100;/u);
});

test('a change held only in part by the other side, or a removal the other side keeps, stays a conflict', () => {
  const both = ['import { a } from "./a";', 'const one = 1 + a;', 'const two = 2 + a;', 'export { one, two };'];
  const half = ['import { a } from "./a";', 'const one = 1 + a;', 'const two = 2;', 'const four = 4;', 'export { one, two };'];
  assert.equal(mergeText(bytes(both), bytes(base), bytes(half)).ok, false);
  assert.equal(changeAppearsIn(base, ['import { a } from "./a";', 'export { one, two };'], base), false);
});

test('the proof (d) shape: one README line worded two ways stops, and lands once one side takes the other\'s words', () => {
  const readme = ['# Add a tool', '', 'A change reaches every copy made from a registry.', '', 'Run the sync.'];
  const engine = readme.map(line => line.startsWith('A change') ? 'A change reaches each copy through its own landing.' : line);
  const workshop = readme.map(line => line.startsWith('A change') ? 'A change reaches each copy after its checks pass.' : line);
  assert.equal(mergeText(bytes(workshop), bytes(readme), bytes(engine)).ok, false);
  assert.equal(text(mergeText(bytes(workshop), bytes(readme), bytes(workshop))), `${workshop.join('\n')}\n`);
});
