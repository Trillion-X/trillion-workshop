// Task T091 on a throwaway PostgreSQL: the merge base is found by walking down by generation and no deeper, and several best
// common ancestors (a criss-cross) are merged first into one virtual base. (+) a criss-cross gives one virtual base and a
// clean merge. (-) where the two bases set one unit differently and the final sides still differ there, the virtual base holds
// a conflict marker and the final merge reports the conflict.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runOp } from '../do-work/merge.ts';
import { paintDownToCommon, type Graph } from '../read-data/history.ts';
import { startThrowaway, type Throwaway } from './database.ts';

const OWNER = 'owner_for_who_runs_it';
let db: Throwaway;
before(async () => { db = await startThrowaway([OWNER], { port: 56000 + (process.pid % 900) }); });
after(async () => { await db?.stop(); });
const op = (ask: Record<string, unknown>) => runOp({ database: OWNER, by: 'actor:tester', ...ask } as never, db.io);

/** x and y each set facts.a, then each is merged with the other and resolved its own way: two merges with the same parents. */
async function crissCross(thing: string) {
  await op({ op: 'record', thing, kind: 'kind-a', content: { title: 't', facts: { a: 0, b: 0 } } });
  await op({ op: 'branch', thing, from: 'main', names: ['x', 'y'] });
  await op({ op: 'record', thing, ref: 'x', set: { 'facts.a': 1 } });
  await op({ op: 'record', thing, ref: 'y', set: { 'facts.a': 2 } });
  const intoX = await op({ op: 'merge', thing, into: 'x', from: ['y'] });
  const intoY = await op({ op: 'merge', thing, into: 'y', from: ['x'] });
  assert.equal(intoX.status, 'conflicted');
  assert.equal(intoY.status, 'conflicted');
  const x = await op({ op: 'resolve', thing, ref: intoX.conflict_ref, resolutions: [{ path: 'facts.a', verb: 'take', side: 'x' }] });
  const y = await op({ op: 'resolve', thing, ref: intoY.conflict_ref, resolutions: [{ path: 'facts.a', verb: 'take', side: 'y' }] });
  assert.equal(x.status, 'done', JSON.stringify(x));
  assert.equal(y.status, 'done', JSON.stringify(y));
  assert.notEqual(x.version, y.version);
  assert.deepEqual([...(x.parents ?? [])].sort(), [...(y.parents ?? [])].sort(), 'two merges of the same two heads');
}

test('(+) a criss-cross gives one virtual base and a clean merge', async () => {
  await crissCross('cross:clean');
  await op({ op: 'record', thing: 'cross:clean', ref: 'x', set: { 'facts.a': 2, 'facts.b': 5 } });
  const merged = await op({ op: 'merge', thing: 'cross:clean', into: 'x', from: ['y'] });
  assert.equal(merged.status, 'done', JSON.stringify(merged));
  const base = merged.base as { bases: string[]; virtual_conflicts: { path: string }[] };
  assert.equal(base.bases.length, 2, 'two best common ancestors');
  const virtual = await db.plain(OWNER, "select id, parents, note from public.versions where thing = 'cross:clean' and (note ->> 'virtual')::boolean");
  assert.equal(virtual.length, 1, 'one virtual base');
  assert.deepEqual([...virtual[0].parents].sort(), [...base.bases].sort());
  const [content] = await db.plain(OWNER, 'select content from public.versions where id = $1', [merged.version]);
  assert.deepEqual(content.content.facts, { a: 2, b: 5 });
});

test('(-) a unit the two bases set differently is a conflict marker in the virtual base, and the final merge reports it', async () => {
  await crissCross('cross:conflict');
  const merged = await op({ op: 'merge', thing: 'cross:conflict', into: 'x', from: ['y'] });
  assert.equal(merged.status, 'conflicted', JSON.stringify(merged));
  assert.deepEqual(merged.conflicts?.map(conflict => conflict.path), ['facts.a']);
  const base = merged.base as { virtual_conflicts: { path: string }[] };
  assert.deepEqual(base.virtual_conflicts.map(conflict => conflict.path), ['facts.a']);
  const [virtual] = await db.plain(OWNER, "select content, open_conflicts, note from public.versions where thing = 'cross:conflict' and (note ->> 'virtual')::boolean");
  assert.equal(virtual.open_conflicts, 1);
  assert.ok(Object.prototype.hasOwnProperty.call(virtual.content.facts.a, '$conflict'));
  assert.deepEqual(virtual.note.conflicts, ['facts.a']);
});

test('the base search reads history no deeper than the deepest common generation', async () => {
  await op({ op: 'record', thing: 'long:one', kind: 'kind-a', content: { title: 't', facts: { n: 0 } } });
  for (let n = 1; n <= 80; n += 1) await op({ op: 'record', thing: 'long:one', set: { 'facts.n': n } });
  await op({ op: 'branch', thing: 'long:one', from: 'main', names: ['track/a'] });
  await op({ op: 'record', thing: 'long:one', ref: 'track/a', set: { 'facts.side': 'a' } });
  await op({ op: 'record', thing: 'long:one', set: { 'facts.main': 'm' } });
  const merged = await op({ op: 'merge', thing: 'long:one', into: 'main', from: ['track/a'] });
  assert.equal(merged.status, 'done', JSON.stringify(merged));
  const base = merged.base as { bases: string[]; read: number; visited: number; floor: number };
  assert.equal(base.bases.length, 1);
  const total = Number((await db.plain(OWNER, "select count(*) as n from public.versions where thing = 'long:one'"))[0].n);
  assert.ok(total >= 83, `${total} versions`);
  assert.ok(base.read <= 20, `read ${base.read} of ${total} versions`);
  assert.ok(base.visited <= 4, `walked ${base.visited}`);
  assert.ok(base.floor >= 60, `floor ${base.floor}`);
});

test('paintDownToCommon: stops above unread history, and says when it needs more', () => {
  const graph: Graph = new Map();
  const add = (id: string, parents: string[]) => graph.set(id, { id, parents, generation: parents.length ? Math.max(...parents.map(p => graph.get(p)!.generation)) + 1 : 0 });
  add('r', []); add('a', ['r']); add('b', ['r']); add('x', ['a', 'b']); add('y', ['a', 'b']); add('p', ['x']); add('q', ['y']);
  assert.deepEqual(paintDownToCommon(graph, ['p', 'q']).bases, ['a', 'b']);
  assert.deepEqual(paintDownToCommon(graph, ['p', 'x']).bases, ['x'], 'an ancestor head is its own base');
  assert.deepEqual(paintDownToCommon(graph, ['p', 'q', 'x']).bases, ['a', 'b']);
  // Without r's row the walk still ends: r sits below the bases, so it is never needed.
  const pruned: Graph = new Map([...graph].filter(([id]) => id !== 'r'));
  assert.deepEqual(paintDownToCommon(pruned, ['p', 'q']), { bases: ['a', 'b'], needsMore: false, visited: 6 });
  // Without a's and b's rows the walk cannot finish: it asks for more.
  const cut: Graph = new Map([...graph].filter(([id]) => !['a', 'b', 'r'].includes(id)));
  assert.equal(paintDownToCommon(cut, ['p', 'q']).needsMore, true);
});
