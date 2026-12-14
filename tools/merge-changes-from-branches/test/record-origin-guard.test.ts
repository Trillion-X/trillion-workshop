// Full-content writers must name the state they read. These cases execute the actual owner over
// its throwaway PostgreSQL schema and inspect persisted versions, ref statements and projection.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runOp, type Io } from '../do-work/merge.ts';
import { startThrowaway, type Throwaway } from './database.ts';

const OWNER = 'record_origin_for_who_runs_it';
let db: Throwaway;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });
const op = (ask: Record<string, unknown>, io: Io = db.io) =>
  runOp({ database: OWNER, by: 'actor:record-origin-test', ...ask } as never, io);
const initial = () => ({ title: 'Original', facts: { original: 'kept' } });
async function snapshot(thing: string) {
  const [projection] = await db.plain(OWNER, 'select id, head, title, facts from public.things where id = $1', [thing]);
  const [counts] = await db.plain(OWNER, `select
    (select count(*)::int from public.versions where thing = $1) as versions,
    (select count(*)::int from public.statements where source = $2) as statements`, [thing, `ref:${thing}#main`]);
  return { projection, ...counts };
}
async function prepare(name: string) {
  const thing = `thing:record-origin-test:${name}`;
  const first = await op({ op: 'record', thing, kind: 'plan', content: initial(), parent: null });
  assert.equal(first.status, 'done');
  const current = await op({ op: 'record', thing, set: { 'facts.other_worker': 'must survive' } });
  assert.equal(current.status, 'done');
  return { thing, first, current };
}
async function assertRefusedUnchanged(thing: string, ask: Record<string, unknown>) {
  const before = await snapshot(thing);
  const answer = await op({ op: 'record', thing, ...ask });
  assert.ok(['stale', 'refused'].includes(answer.status), JSON.stringify(answer));
  assert.deepEqual(await snapshot(thing), before, 'refusal changes neither history nor projection');
  return answer;
}

for (const [name, extra] of [
  ['omitted-origin', {}],
  ['null-expected-origin', { expected: null }],
] as const) {
  test(`a full replacement with ${name} cannot erase work saved since its source was read`, async () => {
    const { thing } = await prepare(name);
    await assertRefusedUnchanged(thing, { content: { ...initial(), title: 'Edited old copy' }, ...extra });
  });
}

test('an exact full-content retry is same and writes nothing even when its origin was omitted', async () => {
  const { thing } = await prepare('exact-retry');
  const before = await snapshot(thing);
  const answer = await op({ op: 'record', thing, content: {
    title: before.projection.title, facts: before.projection.facts,
  } });
  assert.equal(answer.status, 'same');
  assert.deepEqual(await snapshot(thing), before);
});

test('a first full record remains valid with no prior head and no origin tokens', async () => {
  const thing = 'thing:record-origin-test:first';
  const answer = await op({ op: 'record', thing, kind: 'plan', content: initial() });
  assert.equal(answer.status, 'done');
  const saved = await snapshot(thing);
  assert.equal(saved.statements, 1);
  assert.equal(saved.versions, 1);
  assert.deepEqual(saved.projection.facts, initial().facts);
});

test('full replacements with stale or null parent refuse without writes; current parent lands', async () => {
  const { thing, first, current } = await prepare('parents');
  await assertRefusedUnchanged(thing, { content: { ...initial(), title: 'Old parent' }, parent: first.version });
  await assertRefusedUnchanged(thing, { content: { ...initial(), title: 'No parent' }, parent: null });
  const before = await snapshot(thing);
  const answer = await op({ op: 'record', thing, content: {
    title: 'Current parent', facts: before.projection.facts,
  }, parent: current.version });
  assert.equal(answer.status, 'done');
  assert.deepEqual(answer.parents, [current.version]);
  assert.equal((await snapshot(thing)).projection.facts.other_worker, 'must survive');
});

test('a sequence-only full replacement remains valid when current and refuses when stale', async () => {
  const { thing, first, current } = await prepare('sequences');
  await assertRefusedUnchanged(thing, { content: { ...initial(), title: 'Old sequence' }, expected: first.sequence });
  const before = await snapshot(thing);
  const answer = await op({ op: 'record', thing, content: {
    title: 'Current sequence', facts: before.projection.facts,
  }, expected: current.sequence });
  assert.equal(answer.status, 'done');
  assert.equal((await snapshot(thing)).projection.facts.other_worker, 'must survive');
});

test('an atomic set without origin tokens applies to current content and keeps another worker’s field', async () => {
  const { thing } = await prepare('atomic-set');
  const answer = await op({ op: 'record', thing, set: { title: 'New title only' } });
  assert.equal(answer.status, 'done');
  const saved = await snapshot(thing);
  assert.equal(saved.projection.title, 'New title only');
  assert.equal(saved.projection.facts.other_worker, 'must survive');
});

test('a full replacement with current parent refuses if another worker moves the head before its transaction', async () => {
  const thing = 'thing:record-origin-test:parent-race';
  const first = await op({ op: 'record', thing, kind: 'plan', content: initial(), parent: null });
  let raced = false;
  let others: Awaited<ReturnType<typeof snapshot>>;
  const racing: Io = { sql: async request => {
    if (!raced && request.statements) {
      raced = true;
      const other = await op({ op: 'record', thing, set: { 'facts.other_worker': 'must survive' } });
      assert.equal(other.status, 'done');
      others = await snapshot(thing);
    }
    return db.io.sql(request);
  } };
  const answer = await op({ op: 'record', thing, content: { ...initial(), title: 'My old full copy' }, parent: first.version }, racing);
  assert.equal(raced, true);
  assert.equal(answer.status, 'stale');
  assert.deepEqual(await snapshot(thing), others!, 'the failed writer adds no version or statement');
});

test('a no-token first creation cannot retry as an overwrite if another worker creates the head first', async () => {
  const thing = 'thing:record-origin-test:creation-race';
  let raced = false;
  let others: Awaited<ReturnType<typeof snapshot>>;
  const racing: Io = { sql: async request => {
    if (!raced && request.statements) {
      raced = true;
      const other = await op({ op: 'record', thing, kind: 'plan', content: {
        title: 'Other first version', facts: { other_worker: 'must survive' },
      }, parent: null });
      assert.equal(other.status, 'done');
      others = await snapshot(thing);
    }
    return db.io.sql(request);
  } };
  const answer = await op({ op: 'record', thing, kind: 'plan', content: initial() }, racing);
  assert.equal(raced, true);
  assert.ok(['stale', 'refused'].includes(answer.status), JSON.stringify(answer));
  assert.deepEqual(await snapshot(thing), others!, 'a retried creation must not replace another head');
});

