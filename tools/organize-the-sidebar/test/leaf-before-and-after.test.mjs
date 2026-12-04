import assert from 'node:assert/strict';
import test from 'node:test';
import { leafBeforeAndAfter } from '../read-data/leaf-before-and-after.mjs';

// A list is { id, kids: [...] }; a leaf is { id }. The walk reads kids through childrenOf and names no field itself.
const list = (id, ...kids) => ({ id, kids });
const leaf = id => ({ id });
const walk = (roots, id, within) => {
  const { before, after } = leafBeforeAndAfter(roots, id, { childrenOf: node => node.kids, idOf: node => node.id, within });
  return [before?.id ?? null, after?.id ?? null];
};

test('one level: the lesson before and after in the same list, none past either end', () => {
  const roots = [list('course', leaf('a'), leaf('b'), leaf('c'))];
  assert.deepEqual(walk(roots, 'a'), [null, 'b']);
  assert.deepEqual(walk(roots, 'b'), ['a', 'c']);
  assert.deepEqual(walk(roots, 'c'), ['b', null]);
});

test('two levels: after the last lesson of a course comes the first lesson of the next course in its series', () => {
  const roots = [list('series', list('c1', leaf('c1a'), leaf('c1b')), list('c2', leaf('c2a'), leaf('c2b')))];
  assert.deepEqual(walk(roots, 'c1b'), ['c1a', 'c2a']);
  assert.deepEqual(walk(roots, 'c2a'), ['c1b', 'c2b']);
  assert.deepEqual(walk(roots, 'c2b'), ['c2a', null]);
  assert.deepEqual(walk(roots, 'c1a'), [null, 'c1b']);
});

test('three levels: the walk climbs as many levels as it needs and comes down to the first leaf there', () => {
  const roots = [list('series',
    list('course1', list('s1', leaf('l1'), leaf('l2')), list('s2', leaf('l3'))),
    list('course2', list('s3', leaf('l4')), leaf('l5')),
  )];
  assert.deepEqual(walk(roots, 'l2'), ['l1', 'l3']); // up one level (section), next section's first
  assert.deepEqual(walk(roots, 'l3'), ['l2', 'l4']); // up two levels (section, course), next course's first section's first
  assert.deepEqual(walk(roots, 'l4'), ['l3', 'l5']); // a leaf beside a section at the same depth as it
  assert.deepEqual(walk(roots, 'l5'), ['l4', null]);
});

test('four levels, uneven depths: Previous mirrors Next at every step', () => {
  const roots = [list('all',
    list('seriesA', list('course1', list('unit1', list('part1', leaf('p1'), leaf('p2')), leaf('u1')), leaf('k1'))),
    list('seriesB', leaf('b1'), list('course2', list('unit2', list('part2', leaf('p3'))))),
  )];
  const order = ['p1', 'p2', 'u1', 'k1', 'b1', 'p3'];
  order.forEach((id, index) => assert.deepEqual(walk(roots, id), [order[index - 1] ?? null, order[index + 1] ?? null], id));
});

test('an empty list is passed over and is never a place to go', () => {
  const roots = [list('series', list('c1', leaf('a')), list('empty'), list('c2', list('also-empty'), leaf('b')))];
  assert.deepEqual(walk(roots, 'a'), [null, 'b']);
  assert.deepEqual(walk(roots, 'b'), ['a', null]);
});

test('the walk stays inside the top-level list that holds the leaf, unless asked to walk the whole tree', () => {
  const roots = [list('courses', list('c1', leaf('a'), leaf('b'))), list('community', leaf('forum'))];
  assert.deepEqual(walk(roots, 'b'), ['a', null]);
  assert.deepEqual(walk(roots, 'forum'), [null, null]);
  assert.deepEqual(walk(roots, 'b', 'tree'), ['a', 'forum']);
});

test('an id the tree does not hold, a list id and no tree have no neighbours', () => {
  const roots = [list('course', leaf('a'), leaf('b'))];
  assert.deepEqual(walk(roots, 'missing'), [null, null]);
  assert.deepEqual(walk(roots, 'course'), [null, null]);
  assert.deepEqual(walk(undefined, 'a'), [null, null]);
});

test('a leaf that sits twice is read at its first place, and its neighbours are other leaves', () => {
  const roots = [list('s', list('c1', leaf('x'), leaf('shared')), list('c2', leaf('shared'), leaf('y')))];
  assert.deepEqual(walk(roots, 'shared'), ['x', 'y']);
});
