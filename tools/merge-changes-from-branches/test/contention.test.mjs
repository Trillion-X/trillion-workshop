// Task T092 on a throwaway PostgreSQL: many actors merging into one ref at once lose nothing. Each op is optimistic first
// (compare-and-set on the ref's next told number); an op that lost reads again and tries again under
// pg_advisory_xact_lock(hashtext(source)). (+) 100 identical merges: 1 done, 99 same, one version id. 100 different merges:
// each lands exactly once and no statement is lost. (-) a writer that dies after its versions are written and before its move
// leaves an orphan version and no moved ref, and the next merge lands the same version.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runOp } from '../do-work/merge.ts';
import { startThrowaway } from './database.ts';

const OWNER = 'owner_for_who_runs_it';
let db;
before(async () => { db = await startThrowaway([OWNER], { port: 57000 + (process.pid % 900), limit: 40 }); });
after(async () => { await db?.stop(); });
const op = (ask, io = db.io) => runOp({ database: OWNER, by: 'actor:tester', ...ask }, io);
const mainTells = async thing => db.plain(OWNER, "select change, after #>> '{}' as head, detail ->> 'by' as by from public.statements where source = $1 order by told", [`ref:${thing}#main`]);

test('(+) 100 identical merges at once: 1 done, 99 same, one version id', async () => {
  const thing = 'busy:same';
  await op({ op: 'record', thing, kind: 'kind-a', content: { title: 't', facts: { a: 0, b: 0, c: 0 } } });
  await op({ op: 'branch', thing, from: 'main', names: ['track/a', 'track/b'] });
  await op({ op: 'record', thing, ref: 'track/a', set: { 'facts.a': 1 } });
  await op({ op: 'record', thing, ref: 'track/b', set: { 'facts.b': 1 } });
  await op({ op: 'record', thing, set: { 'facts.c': 1 } });
  const answers = await Promise.all(Array.from({ length: 100 }, (_, i) => op({ op: 'merge', thing, into: 'main', from: ['track/a', 'track/b'], by: `actor:ai-${i}` })));
  const counts = answers.reduce((all, answer) => ({ ...all, [answer.status]: (all[answer.status] ?? 0) + 1 }), {});
  assert.deepEqual(counts, { done: 1, same: 99 }, JSON.stringify(answers.filter(answer => !['done', 'same'].includes(answer.status)).slice(0, 2)));
  assert.equal(new Set(answers.map(answer => answer.version)).size, 1, 'one version id');
  const tells = await mainTells(thing);
  assert.equal(tells.filter(tell => tell.head === answers[0].version).length, 1, 'main moved to the merge once');
  assert.equal(Number((await db.plain(OWNER, "select count(*) as n from public.versions where thing = $1 and array_length(parents, 1) = 3", [thing]))[0].n), 1);
});

test('(+) 100 different merges at once: each lands exactly once, no statement lost', async () => {
  const thing = 'busy:different';
  const refs = Array.from({ length: 100 }, (_, i) => `track/${String(i).padStart(3, '0')}`);
  await op({ op: 'record', thing, kind: 'kind-a', content: { title: 't', facts: {} } });
  await op({ op: 'branch', thing, from: 'main', names: refs });
  await Promise.all(refs.map((ref, i) => op({ op: 'record', thing, ref, set: { [`facts.k${i}`]: i } })));
  const answers = await Promise.all(refs.map((ref, i) => op({ op: 'merge', thing, into: 'main', from: [ref], by: `actor:ai-${i}` })));
  assert.deepEqual(answers.filter(answer => answer.status !== 'done').map(answer => answer.status), [], 'every merge landed');
  const [row] = await db.plain(OWNER, 'select facts from public.things where id = $1', [thing]);
  assert.equal(Object.keys(row.facts).length, 100, 'every lane\'s change is in main');
  const tells = await mainTells(thing);
  assert.equal(tells.length, 101, 'made once, then one move per merge');
  assert.equal(new Set(tells.slice(1).map(tell => tell.by)).size, 100, 'each actor moved main exactly once');
  // Every move is on top of the one before it: the told numbers have no gap and each head descends from the last.
  const heads = tells.map(tell => tell.head);
  for (let i = 1; i < heads.length; i += 1) {
    const [found] = await db.plain(OWNER, 'select $2 = any(parents) or id = $2 as on_top from public.versions where id = $1', [heads[i], heads[i - 1]]);
    assert.equal(found.on_top, true, `move ${i} is on top of move ${i - 1}`);
  }
});

test('(-) a writer that dies after writing its versions and before its move leaves an orphan version and no moved ref', async () => {
  const thing = 'busy:crash';
  await op({ op: 'record', thing, kind: 'kind-a', content: { title: 't', facts: { a: 0, b: 0 } } });
  await op({ op: 'branch', thing, from: 'main', names: ['track/a', 'track/b'] });
  await op({ op: 'record', thing, ref: 'track/a', set: { 'facts.a': 1 } });
  await op({ op: 'record', thing, ref: 'track/b', set: { 'facts.b': 1 } });
  const before = await mainTells(thing);
  const dying = {
    sql: async request => {
      if (!request.statements) return db.io.sql(request);
      // The versions go in and commit; the process dies before the move is sent.
      await db.io.sql({ ...request, statements: request.statements.filter(statement => statement.sql.trimStart().startsWith('insert into public.versions')) });
      throw new Error('the writer died');
    },
  };
  await assert.rejects(op({ op: 'merge', thing, into: 'main', from: ['track/a', 'track/b'] }, dying), /the writer died/);
  const orphans = await db.plain(OWNER, `select v.id from public.versions v where v.thing = $1 and array_length(v.parents, 1) = 2
    and not exists (select 1 from public.statements s where s.after #>> '{}' = v.id)`, [thing]);
  assert.equal(orphans.length, 1, 'one orphan version');
  assert.deepEqual(await mainTells(thing), before, 'main did not move');
  assert.equal((await db.plain(OWNER, 'select head from public.things where id = $1', [thing]))[0].head, before[0].head);
  const merged = await op({ op: 'merge', thing, into: 'main', from: ['track/a', 'track/b'] });
  assert.equal(merged.status, 'done');
  assert.equal(merged.version, orphans[0].id, 'the next merge lands the same version');
  assert.equal(merged.wrote.versions, 0, 'and writes it no second time');
});
