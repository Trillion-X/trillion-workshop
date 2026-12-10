// A merge reads over the network once (Dec 9 2026: a merge of the Ethos forehand short spent 101 to 113 s of 156 to 230 s reading
// the versions, rules, base and plans, one read after another, again and again). A version's id is the hash of what it holds, so
// its row is kept by its id in the caller's local identity cache and never read again; the rows a merge needs are asked together,
// one statement each so the readers' separate connections carry them at the same time; the heads' rows, the base's rows, the
// rules and the history do not wait for one another.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openIdentityCache } from '../../live-namespace/do-work/local-identity-cache.mjs';
import { runOp, type Io } from '../do-work/merge.ts';
import { startThrowaway, type Throwaway } from './database.ts';

const OWNER = 'owner_for_who_runs_it';
let db: Throwaway;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });

/** The throwaway's road with every statement counted and held open for a moment, so reads asked together overlap in time. */
function counted(cache: Io['cache']) {
  const seen: { sql: string; start: number; end: number }[] = [];
  const io: Io = {
    cache,
    sql: async request => {
      const start = Date.now();
      await new Promise(done => setTimeout(done, 40));
      const answer = await db.io.sql(request);
      seen.push({ sql: String(request.sql ?? request.statements?.map(one => one.sql).join(';') ?? ''), start, end: Date.now() });
      return answer;
    },
  };
  return { io, seen, versionReads: () => seen.filter(read => /from public\.versions where id = \$1/.test(read.sql)) };
}

const op = (io: Io, ask: Record<string, unknown>) => runOp({ database: OWNER, by: 'actor:tester', ...ask } as never, io);

test('a merge reads the heads\' rows together, and a second merge of the same heads reads none from the database', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'merge-read-once-'));
  const plain = counted(undefined);
  assert.equal((await op(plain.io, { op: 'record', thing: 'row:once', kind: 'kind-a', content: { title: 't', facts: { a: 0, b: 0, c: 0 } } })).status, 'done');
  assert.equal((await op(plain.io, { op: 'branch', thing: 'row:once', from: 'main', names: ['try/a', 'try/b'] })).status, 'done');
  assert.equal((await op(plain.io, { op: 'record', thing: 'row:once', ref: 'try/a', set: { 'facts.a': 1 } })).status, 'done');
  assert.equal((await op(plain.io, { op: 'record', thing: 'row:once', ref: 'try/b', set: { 'facts.b': 2 } })).status, 'done');

  const cache = openIdentityCache({ dir: join(folder, 'cache'), budgetBytes: 10 * 1024 * 1024 });
  const first = counted(cache);
  const ask = { op: 'merge', thing: 'row:once', into: 'main', from: ['try/a', 'try/b'], dry_run: true };
  const merged = await op(first.io, ask);
  assert.equal(merged.status, 'done', JSON.stringify(merged));
  const reads = first.versionReads();
  assert.ok(reads.length >= 3, `the two heads and the base are read: ${reads.length}`);
  const overlapping = reads.filter(read => reads.some(other => other !== read && other.start < read.end && read.start < other.end));
  assert.ok(overlapping.length >= 2, 'the version rows are asked together, not one after another');

  const second = counted(cache);
  const again = await op(second.io, ask);
  assert.deepEqual({ status: again.status, version: again.version }, { status: merged.status, version: merged.version });
  assert.equal(second.versionReads().length, 0, 'every row came from the cache');
  assert.ok(cache.stats().hits >= reads.length);

  // a cache that holds a damaged value reads the row again instead of failing
  const damaged = openIdentityCache({ dir: join(folder, 'damaged'), budgetBytes: 10 * 1024 * 1024 });
  damaged.put(`version-${OWNER}-${(merged.parents as string[])[0]}`, Buffer.from('{not json'));
  const probe = counted(damaged);
  const healed = await op(probe.io, ask);
  assert.equal(healed.version, merged.version);
  assert.ok(probe.versionReads().length >= 1, 'the damaged row was read from the database again');
});

test('the rules and the history are read at the same time', async () => {
  const plain = counted(undefined);
  assert.equal((await op(plain.io, { op: 'record', thing: 'row:together', kind: 'kind-a', content: { title: 't', facts: { a: 0, b: 0 } } })).status, 'done');
  assert.equal((await op(plain.io, { op: 'branch', thing: 'row:together', from: 'main', names: ['try/a'] })).status, 'done');
  assert.equal((await op(plain.io, { op: 'record', thing: 'row:together', ref: 'try/a', set: { 'facts.a': 1 } })).status, 'done');
  const watched = counted(undefined);
  assert.equal((await op(watched.io, { op: 'merge', thing: 'row:together', into: 'main', from: ['try/a'], dry_run: true })).status, 'done');
  const rules = watched.seen.find(read => /from public\.things where kind = any/.test(read.sql))!;
  const history = watched.seen.find(read => /select id, generation from public\.versions/.test(read.sql))!;
  assert.ok(rules.start < history.end && history.start < rules.end, 'the rules were read while the history was read');
});
