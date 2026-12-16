// A head only moves forward, for every op, kind and actor (merge.ts invariant 7; One History plan V8, "No edit or save whose
// parent is not head, for any kind or actor", Dec 15 2026). On a throwaway PostgreSQL holding the owner tables, through the
// real tool:run-sql-in-my-database: each op that moves a head is asked for a move that is not a fast-forward and must answer
// refused with check fast-forward, writing no statement and leaving the head and the things projection as they were; each
// forward move, a parked conflict settled in two steps and an undo by revert go through.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runOp, type Io } from '../do-work/merge.ts';
import { startThrowaway, type Throwaway } from './database.ts';

const OWNER = 'owner_for_who_runs_it';
const OTHER = 'agency_for_who_runs_it';
let db: Throwaway;
const io: Io = { sql: request => db.io.sql(request) };
const plain = (database: string, sql: string, params: unknown[] = []) => db.plain(database, sql, params);

before(async () => { db = await startThrowaway([OWNER, OTHER]); });
after(async () => { await db?.stop(); });

const op = (ask: Record<string, unknown>, database = OWNER) => runOp({ database, by: 'actor:tester', ...ask } as never, io);
const statementsOf = async (thing: string, database = OWNER) =>
  Number((await plain(database, 'select count(*) as n from public.statements where source like $1', [`ref:${thing}#%`]))[0].n);
const headOf = async (thing: string, ref = 'main', database = OWNER) =>
  (await plain(database, 'select head from public.ref_heads where source = $1', [`ref:${thing}#${ref}`]))[0]?.head ?? null;
const projectedHead = async (thing: string) => (await plain(OWNER, 'select head from public.things where id = $1', [thing]))[0]?.head;
const sequenceOf = async (thing: string, ref = 'main') =>
  Number((await plain(OWNER, 'select count(*) as n from public.statements where source = $1', [`ref:${thing}#${ref}`]))[0].n);
const row = { title: 'A row', state: 'working', facts: { a: 0, b: 0 } };

/** Asks a move that is not a fast-forward and proves it was refused by name and changed nothing. */
async function refusedBackwards(thing: string, ask: () => Promise<Record<string, any>>, ref = 'main', database = OWNER) {
  const [statements, head, projected] = [await statementsOf(thing, database), await headOf(thing, ref, database), await projectedHead(thing)];
  const answer = await ask();
  assert.equal(answer.status, 'refused', JSON.stringify(answer));
  assert.equal(answer.refused?.check, 'fast-forward', JSON.stringify(answer));
  assert.equal(answer.refused?.failing?.length, 1);
  assert.equal(answer.refused?.failing?.[0]?.head, head, 'the refusal names the head it found');
  assert.equal(await statementsOf(thing, database), statements, 'no statement written');
  assert.equal(await headOf(thing, ref, database), head, 'the head did not move');
  if (database === OWNER) assert.equal(await projectedHead(thing), projected, 'the projection did not move');
  return answer;
}

test('move: backwards and across to another line are refused; forward to a descendant moves the head and the projection', async () => {
  const thing = 'row:ff-move';
  const first = await op({ op: 'record', thing, kind: 'kind-a', content: row });
  assert.equal((await op({ op: 'branch', thing, from: 'main', names: ['track/a'] })).status, 'done');
  const second = await op({ op: 'record', thing, set: { 'facts.a': 1 }, parent: first.version });
  const across = await op({ op: 'record', thing, ref: 'track/a', set: { 'facts.b': 2 }, parent: first.version });
  assert.equal(second.status, 'done');
  assert.equal(across.status, 'done');
  await refusedBackwards(thing, async () => op({ op: 'move', thing, ref: 'main', to: first.version, expected: await sequenceOf(thing) }));
  await refusedBackwards(thing, async () => op({ op: 'move', thing, ref: 'main', to: across.version, expected: await sequenceOf(thing) }));
  // track/a moved forward to main's head is a fast-forward only after main was merged into it; main's own descendant is fine.
  const third = await op({ op: 'record', thing, ref: 'track/a', set: { 'facts.a': 1 } });
  const merged = await op({ op: 'merge', thing, into: 'track/a', from: ['main'] });
  assert.equal(merged.status, 'done', JSON.stringify(merged));
  assert.notEqual(merged.version, third.version);
  const forward = await op({ op: 'move', thing, ref: 'main', to: merged.version, expected: await sequenceOf(thing) });
  assert.equal(forward.status, 'done', JSON.stringify(forward));
  assert.equal(await projectedHead(thing), merged.version);
});

test('record: a replacement made from an older head is refused by its parent, and from the head is saved on top', async () => {
  const thing = 'row:ff-record';
  const first = await op({ op: 'record', thing, kind: 'kind-a', content: row });
  const second = await op({ op: 'record', thing, content: { ...row, facts: { a: 1, b: 0 } }, parent: first.version });
  assert.equal(second.status, 'done');
  const stale = await op({ op: 'record', thing, content: { ...row, facts: { a: 9, b: 0 } }, parent: first.version });
  assert.equal(stale.status, 'stale', JSON.stringify(stale));
  assert.equal(stale.stale?.found_head, second.version);
  assert.equal(await headOf(thing), second.version);
  const third = await op({ op: 'record', thing, content: { ...row, facts: { a: 9, b: 0 } }, parent: second.version });
  assert.equal(third.status, 'done');
  assert.deepEqual(third.parents, [second.version]);
  assert.equal(await projectedHead(thing), third.version);
});

test('undo: a revert is a new version whose parent is the head, and undoing it again moves forward once more', async () => {
  const thing = 'row:ff-undo';
  await op({ op: 'record', thing, kind: 'kind-a', content: row });
  const two = await op({ op: 'record', thing, set: { 'facts.a': 1 } });
  const undone = await op({ op: 'undo', thing, ref: 'main' });
  assert.equal(undone.status, 'done', JSON.stringify(undone));
  assert.deepEqual(undone.parents, [two.version]);
  const redone = await op({ op: 'undo', thing, ref: 'main' });
  assert.equal(redone.status, 'done', JSON.stringify(redone));
  assert.deepEqual(redone.parents, [undone.version]);
  assert.equal((await plain(OWNER, 'select facts from public.things where id = $1', [thing]))[0].facts.a, 1);
  const made = 'row:ff-undo-made';
  await op({ op: 'record', thing: made, kind: 'kind-a', content: row });
  const nothing = await op({ op: 'undo', thing: made, ref: 'main' });
  assert.equal(nothing.status, 'refused');
  assert.match(String(nothing.refused?.why), /nothing to revert to/);
});

test('fetch: a fetch over an upstream ref that went another way is refused; a fetch of its descendant moves it', async () => {
  const thing = 'row:ff-fetch';
  const first = await op({ op: 'record', thing, kind: 'kind-a', content: row });
  const fetched = await op({ op: 'fetch', from_database: OWNER, into_database: OTHER, thing, ref: 'main' });
  assert.equal(fetched.status, 'done', JSON.stringify(fetched));
  const upstream = String(fetched.ref);
  // The copy in the other database went its own way (a record on its upstream ref), then the owner's main moved on too.
  const theirs = await op({ op: 'record', thing, ref: upstream, set: { 'facts.b': 5 }, parent: first.version }, OTHER);
  assert.equal(theirs.status, 'done', JSON.stringify(theirs));
  const ours = await op({ op: 'record', thing, set: { 'facts.a': 4 }, parent: first.version });
  assert.equal(ours.status, 'done');
  await refusedBackwards(thing, () => op({ op: 'fetch', from_database: OWNER, into_database: OTHER, thing, ref: 'main' }), upstream, OTHER);
  // A second line fetched from the same owner, never written there, takes every forward move.
  const clean = await op({ op: 'fetch', from_database: OWNER, into_database: OTHER, thing, ref: 'main', as_ref: 'upstream/clean' });
  assert.equal(clean.status, 'done');
  const next = await op({ op: 'record', thing, set: { 'facts.a': 5 }, parent: ours.version });
  assert.equal(next.status, 'done');
  const again = await op({ op: 'fetch', from_database: OWNER, into_database: OTHER, thing, ref: 'main', as_ref: 'upstream/clean' });
  assert.equal(again.status, 'done', JSON.stringify(again));
  assert.equal(await headOf(thing, 'upstream/clean', OTHER), next.version);
});

test('resolve: a parked conflict settled in two steps moves its conflict ref by the same parents, then lands as a fast-forward', async () => {
  const thing = 'row:ff-resolve';
  await op({ op: 'record', thing, kind: 'kind-a', content: row });
  await op({ op: 'branch', thing, from: 'main', names: ['track/a', 'track/b'] });
  await op({ op: 'record', thing, ref: 'track/a', set: { 'facts.a': 5, 'facts.b': 5 } });
  await op({ op: 'record', thing, ref: 'track/b', set: { 'facts.a': 6, 'facts.b': 6 } });
  const merged = await op({ op: 'merge', thing, into: 'main', from: ['track/a', 'track/b'] });
  assert.equal(merged.status, 'conflicted', JSON.stringify(merged));
  const partly = await op({ op: 'resolve', thing, ref: merged.conflict_ref, resolutions: [{ path: 'facts.a', verb: 'take', side: 'track/a' }] });
  assert.equal(partly.status, 'conflicted', JSON.stringify(partly));
  assert.notEqual(await headOf(thing, String(merged.conflict_ref)), merged.version, 'the conflict ref moved by the same parents');
  const landed = await op({ op: 'resolve', thing, ref: merged.conflict_ref, resolutions: [{ path: 'facts.b', verb: 'take', side: 'track/b' }] });
  assert.equal(landed.status, 'done', JSON.stringify(landed));
  assert.deepEqual((await plain(OWNER, 'select facts from public.things where id = $1', [thing]))[0].facts, { a: 5, b: 6 });
  assert.equal(await projectedHead(thing), landed.version);
});

test('every actor and every kind: the same backwards move is refused for another actor and another kind', async () => {
  for (const [thing, kind, by] of [['row:ff-kind-b', 'kind-b', 'actor:person'], ['folder:ff-kind-c', 'project_folder', 'actor:ai']]) {
    const first = await op({ op: 'record', thing, kind, content: row, by });
    await op({ op: 'record', thing, set: { 'facts.a': 1 }, by, parent: first.version });
    await refusedBackwards(thing, async () => op({ op: 'move', thing, ref: 'main', to: first.version, expected: await sequenceOf(thing), by }));
  }
});
