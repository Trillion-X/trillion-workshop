// The operations on a real, throwaway PostgreSQL (embedded-postgres, started in this run's temp folder) holding the owner
// tables of test/owner-database.sql, every request sent through the real tool:run-sql-in-my-database (runSql) as the engine
// would send it. Read-back of task T090: (+) record, branch, two records on two refs, merge answers done with 3 parents and
// things.head reads back; (-) a move with a stale expected answers stale with expected and found and writes zero statements.
// Then the edges: conflicts parked and resolved, fast-forward, holds, undo, rule rows (merge and ref), containers, fetch and offer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runOp, type Io } from '../do-work/merge.ts';
import { startThrowaway, type Throwaway } from './database.ts';

const OWNER = 'owner_for_who_runs_it';
const OTHER = 'agency_for_who_runs_it';
let db: Throwaway;
const asked: string[] = [];
const io: Io = { sql: request => { asked.push(request.database); return db.io.sql(request); } };
const plain = (database: string, sql: string, params: unknown[] = []) => db.plain(database, sql, params);

before(async () => { db = await startThrowaway([OWNER, OTHER]); });
after(async () => { await db?.stop(); });

const op = (ask: Record<string, unknown>) => runOp({ database: OWNER, by: 'actor:tester', ...ask } as never, io);
const statementsOf = async (thing: string) => Number((await plain(OWNER, "select count(*) as n from public.statements where source like $1", [`ref:${thing}#%`]))[0].n);
const row = { title: 'A row', state: 'working', facts: { a: 0, b: 0, notes: 'one\ntwo\nthree\n' } };

test('(+) record, branch, a record on each of two refs, then one merge with three parents, read back in things', async () => {
  const first = await op({ op: 'record', thing: 'row:one', kind: 'kind-a', content: row });
  assert.equal(first.status, 'done');
  assert.equal(first.read_back?.landed, true);
  const branched = await op({ op: 'branch', thing: 'row:one', from: 'main', names: ['track/a', 'track/b'] });
  assert.equal(branched.status, 'done');
  assert.equal((await op({ op: 'record', thing: 'row:one', ref: 'track/a', set: { 'facts.a': 1 } })).status, 'done');
  assert.equal((await op({ op: 'record', thing: 'row:one', ref: 'track/b', set: { 'facts.b': 2 } })).status, 'done');
  // main moves too, so neither track is a fast-forward: three heads, one merge.
  assert.equal((await op({ op: 'record', thing: 'row:one', set: { title: 'A row, retitled' } })).status, 'done');
  const merged = await op({ op: 'merge', thing: 'row:one', into: 'main', from: ['track/b', 'track/a'] });
  assert.equal(merged.status, 'done', JSON.stringify(merged));
  assert.equal(merged.parents?.length, 3);
  assert.equal(merged.read_back?.landed, true);
  const [thing] = await plain(OWNER, 'select head, title, facts from public.things where id = $1', ['row:one']);
  assert.equal(thing.head, merged.version);
  assert.deepEqual(thing.facts, { a: 1, b: 2, notes: 'one\ntwo\nthree\n' });
  assert.equal(thing.title, 'A row, retitled');
  const [version] = await plain(OWNER, 'select parents, generation, open_conflicts, note from public.versions where id = $1', [merged.version]);
  assert.equal(version.parents.length, 3);
  assert.equal(version.open_conflicts, 0);
  assert.deepEqual(version.note.from, ['track/a', 'track/b']);
  // L2: merging the same heads again changes nothing.
  assert.equal((await op({ op: 'merge', thing: 'row:one', into: 'main', from: ['track/a', 'track/b'] })).status, 'same');
});

test('(-) a move with a stale expected answers stale, a move backwards is refused, and neither writes a statement', async () => {
  const history = await op({ op: 'history', thing: 'row:one', ref: 'main' });
  const sequence = (history.history as { sequence: string }[]).length;
  const before = await statementsOf('row:one');
  const versions = (await plain(OWNER, 'select id from public.versions where thing = $1 order by generation limit 1', ['row:one']))[0].id;
  const moved = await op({ op: 'move', thing: 'row:one', ref: 'main', to: versions, expected: sequence - 1, why: 'go back' });
  assert.equal(moved.status, 'stale');
  assert.deepEqual(moved.stale, { expected: sequence - 1, found: sequence, found_head: moved.stale?.found_head });
  assert.equal(await statementsOf('row:one'), before, 'zero statements written');
  // The same move with the right expected is still a move backwards: a head only moves forward (invariant 7).
  const headBefore = (await plain(OWNER, 'select head from public.things where id = $1', ['row:one']))[0].head;
  const back = await op({ op: 'move', thing: 'row:one', ref: 'main', to: versions, expected: sequence, why: 'go back' });
  assert.equal(back.status, 'refused', JSON.stringify(back));
  assert.equal(back.refused?.check, 'fast-forward');
  assert.equal(await statementsOf('row:one'), before, 'zero statements written');
  assert.equal((await plain(OWNER, 'select head from public.things where id = $1', ['row:one']))[0].head, headBefore);
});

test('a branch by exact version can only point to a version of its own timeline', async () => {
  const thing = 'project_folder:branch-owner';
  const other = 'project_folder:other-branch-owner';
  const version = (await op({ op: 'record', thing, kind: 'project_folder', content: { files: {} } })).version;
  await op({ op: 'record', thing: other, kind: 'project_folder', content: { files: {} } });
  assert.ok(version);
  const ref = `release/accepted/${version.slice(3, 11)}`;

  const otherCount = await statementsOf(other);
  const refused = await op({ op: 'branch', thing: other, from: version, names: [ref] });
  assert.equal(refused.status, 'refused');
  assert.equal(await statementsOf(other), otherCount);
  assert.deepEqual(await plain(OWNER, 'select version from accepted_versions where thing = $1', [other]), []);

  const accepted = await op({ op: 'branch', thing, from: version, names: [ref] });
  assert.equal(accepted.status, 'done');
  assert.deepEqual(await plain(OWNER, 'select version from accepted_versions where thing = $1', [thing]), [{ version }]);
});

test('an owner check can block every ref in a branch before it writes the release seed', async () => {
  await plain(OWNER, `create table public.test_branch_reviews (
    id bigint generated always as identity primary key, version text not null, passed boolean not null)`);
  const thing = 'project_folder:review-guard';
  const kind = 'review-guarded-timeline';
  const rule = 'ref_rule:review-guarded-timeline';
  const check = {
    check: 'saved-review', runner: 'sql',
    spec: `select $merged::text as version where (select passed from public.test_branch_reviews
      where version = $merged::text order by id desc limit 1) is distinct from true`,
    why: 'The exact version must pass review before release.',
  };
  await plain(OWNER, `insert into public.things (id, kind, title, facts, state, made_by)
    values ($1, 'ref_rule', $1, $2, 'active', 'actor:tester')`,
  [rule, { for_kind: kind, refs: 'release/accepted/*', checks: [check] }]);

  const first = await op({ op: 'record', thing, kind, content: { title: 'First version' } });
  const next = await op({ op: 'record', thing, set: { title: 'Current version' } });
  assert.ok(first.version && next.version);
  const release = `release/accepted/${next.version.slice(3, 11)}`;
  const request = { op: 'branch', thing, from: next.version, names: ['variant/for-review', release] };
  const before = await statementsOf(thing);
  const verdict = (version: string, passed: boolean) => plain(OWNER,
    'insert into public.test_branch_reviews (version, passed) values ($1, $2)', [version, passed]);
  for (const caseName of ['missing', 'other-version', 'latest-failed']) {
    if (caseName === 'other-version') await verdict(first.version, true);
    if (caseName === 'latest-failed') {
      await verdict(next.version, true);
      await verdict(next.version, false);
    }
    const refused = await op(request);
    assert.equal(refused.status, 'refused', caseName);
    assert.deepEqual(refused.refused, { why: check.why, rule, check: check.check, failing: [{ version: next.version }] });
    assert.equal(await statementsOf(thing), before);
    assert.deepEqual(await plain(OWNER, 'select statement from accepted_versions where thing = $1', [thing]), []);
  }

  await verdict(next.version, true);
  assert.equal((await op(request)).status, 'done');
  assert.equal(await statementsOf(thing), before + 2);
  assert.deepEqual(await plain(OWNER, 'select ref, version from accepted_versions where thing = $1', [thing]),
    [{ ref: release, version: next.version }]);
  assert.equal((await op(request)).status, 'refused', 'the same release cannot make another seed');
  assert.equal(await statementsOf(thing), before + 2);
});

test('a review version keeps its exact edit receipt and retries do not move main', async () => {
  const thing = 'project_folder:review';
  const ref = 'review/episode';
  const main = await op({ op: 'record', thing, kind: 'project_folder', content: { files: {} } });
  assert.equal((await op({ op: 'branch', thing, from: 'main', names: [ref] })).status, 'done');

  const identity = `1f:${'a'.repeat(64)}`;
  const review = { identity, bytes: 4096, media_type: 'video/mp4', run: 'producer-run', step: 'edit#answer/edit', ready: false };
  const ask = { op: 'record', thing, ref, expected: 1, run: review.run, set: { 'files["review.mp4"]': identity }, note: { review } };
  const before = await statementsOf(thing);
  for (const badAsk of [
    { ...ask, run: 'other-run' },
    { ...ask, set: { 'files["review.mp4"]': `1f:${'b'.repeat(64)}` } },
    { ...ask, note: { review: { ...review, step: '' } } },
  ]) {
    assert.equal((await op(badAsk)).status, 'refused');
  }
  assert.equal(await statementsOf(thing), before);

  const kept = await op(ask);
  assert.equal(kept.status, 'done', JSON.stringify(kept));
  assert.equal(kept.read_back?.landed, true);
  const [row] = await plain(OWNER, 'select note, made_by_run, parents from public.versions where thing = $1 and id = $2', [thing, kept.version]);
  assert.deepEqual(row, { note: { review, piece_id: null, continued_from: main.version, operations_identity: null }, made_by_run: review.run, parents: [main.version] });
  const again = await op(ask);
  assert.equal(again.status, 'same');
  assert.equal(again.version, kept.version);
  assert.equal((await op({ ...ask, note: { review: { ...review, ready: true } } })).status, 'refused');
  assert.equal(await statementsOf(thing), before + 1);
  assert.equal((await plain(OWNER, 'select head from public.things where id = $1', [thing]))[0].head, main.version);
});

test('a conflict is parked on a conflict ref, main does not move, and a resolution lands it', async () => {
  await op({ op: 'record', thing: 'row:two', kind: 'kind-a', content: row });
  await op({ op: 'branch', thing: 'row:two', from: 'main', names: ['track/a', 'track/b'] });
  await op({ op: 'record', thing: 'row:two', ref: 'track/a', set: { 'facts.a': 5 } });
  await op({ op: 'record', thing: 'row:two', ref: 'track/b', set: { 'facts.a': 6 } });
  const headBefore = (await plain(OWNER, 'select head from public.things where id = $1', ['row:two']))[0].head;
  const merged = await op({ op: 'merge', thing: 'row:two', into: 'main', from: ['track/a', 'track/b'] });
  assert.equal(merged.status, 'conflicted');
  assert.match(String(merged.conflict_ref), /^conflict\/main\/[0-9a-f]{8}$/);
  assert.deepEqual(merged.conflicts?.map(conflict => conflict.path), ['facts.a']);
  assert.equal((await plain(OWNER, 'select head from public.things where id = $1', ['row:two']))[0].head, headBefore, 'main and things did not move');
  assert.equal((await plain(OWNER, 'select open_conflicts from public.versions where id = $1', [merged.version]))[0].open_conflicts, 1);
  const wrong = await op({ op: 'resolve', thing: 'row:two', ref: merged.conflict_ref, resolutions: [{ path: 'facts.b', verb: 'keep' }] });
  assert.equal(wrong.status, 'refused', 'a path with no conflict is refused');
  const resolved = await op({ op: 'resolve', thing: 'row:two', ref: merged.conflict_ref, resolutions: [{ path: 'facts.a', verb: 'take', side: 'track/b' }] });
  assert.equal(resolved.status, 'done', JSON.stringify(resolved));
  assert.equal(resolved.closed, merged.conflict_ref);
  const [thing] = await plain(OWNER, 'select head, facts from public.things where id = $1', ['row:two']);
  assert.equal(thing.facts.a, 6);
  assert.equal(thing.head, resolved.version);
  assert.equal((await op({ op: 'merge', thing: 'row:two', into: 'main', from: ['track/a', 'track/b'] })).status, 'same');
});

test('a single ref ahead of main is a fast-forward', async () => {
  await op({ op: 'record', thing: 'row:three', kind: 'kind-a', content: row });
  await op({ op: 'branch', thing: 'row:three', from: 'main', names: ['draft/x'] });
  const ahead = await op({ op: 'record', thing: 'row:three', ref: 'draft/x', set: { 'facts.a': 9 } });
  const merged = await op({ op: 'merge', thing: 'row:three', into: 'main', from: ['draft/x'] });
  assert.equal(merged.status, 'done');
  assert.equal(merged.fast_forward, true);
  assert.equal(merged.version, ahead.version);
});

test('a hold refuses other actors until its holder releases it', async () => {
  await op({ op: 'record', thing: 'row:four', kind: 'kind-a', content: row });
  assert.equal((await op({ op: 'hold', thing: 'row:four', ref: 'main', by: 'actor:a', for_seconds: 600 })).status, 'done');
  const before = await statementsOf('row:four');
  const blocked = await op({ op: 'record', thing: 'row:four', set: { 'facts.a': 1 }, by: 'actor:b' });
  assert.equal(blocked.status, 'refused');
  assert.equal((await op({ op: 'release', thing: 'row:four', ref: 'main', by: 'actor:b' })).status, 'refused');
  assert.equal(await statementsOf('row:four'), before);
  assert.equal((await op({ op: 'record', thing: 'row:four', set: { 'facts.a': 2 }, by: 'actor:a' })).status, 'done', 'the holder may move it');
  assert.equal((await op({ op: 'release', thing: 'row:four', ref: 'main', by: 'actor:a' })).status, 'done');
  assert.equal((await op({ op: 'record', thing: 'row:four', set: { 'facts.a': 3 }, by: 'actor:b' })).status, 'done');
});

test('undo reverts the last move with a new version made from the head: the content and the projection go back', async () => {
  const one = await op({ op: 'record', thing: 'row:five', kind: 'kind-a', content: row });
  const two = await op({ op: 'record', thing: 'row:five', set: { 'facts.a': 1 } });
  const undone = await op({ op: 'undo', thing: 'row:five', ref: 'main', why: 'wrong edit' });
  assert.equal(undone.status, 'done', JSON.stringify(undone));
  assert.notEqual(undone.version, one.version, 'the head moves forward to a new version');
  assert.deepEqual(undone.parents, [two.version]);
  assert.equal(undone.read_back?.landed, true);
  const [thing] = await plain(OWNER, 'select head, facts from public.things where id = $1', ['row:five']);
  assert.equal(thing.head, undone.version);
  assert.deepEqual(thing.facts, row.facts);
  const [version] = await plain(OWNER, 'select note from public.versions where id = $1', [undone.version]);
  assert.equal(version.note.reverts, two.version);
});

test('rule rows: the kind merge rule sums, and a ref rule check refuses a move with no statement written', async () => {
  await plain(OWNER, `insert into public.things (id, kind, title, facts, state, made_by) values
    ('rule:counter', 'merge_rule', 'counter', '{"for_kind": "kind-counter", "units": {"facts.views": "sum"}}', 'active', 'actor:tester'),
    ('rule:guard', 'ref_rule', 'guard', $1::jsonb, 'active', 'actor:tester')`,
  [JSON.stringify({ for_kind: 'kind-counter', refs: 'main', checks: [{ check: 'no-forbidden', runner: 'sql', spec: "select $thing::text as thing where ($merged_content::jsonb -> 'facts') ? 'forbidden'", why: 'nothing forbidden on main' }] })]);
  await op({ op: 'record', thing: 'count:one', kind: 'kind-counter', content: { title: 'c', facts: { views: 10 } } });
  await op({ op: 'branch', thing: 'count:one', from: 'main', names: ['track/a', 'track/b'] });
  await op({ op: 'record', thing: 'count:one', ref: 'track/a', set: { 'facts.views': 15 } });
  await op({ op: 'record', thing: 'count:one', ref: 'track/b', set: { 'facts.views': 12 } });
  const merged = await op({ op: 'merge', thing: 'count:one', into: 'main', from: ['track/a', 'track/b'] });
  assert.equal(merged.status, 'done', JSON.stringify(merged));
  assert.equal((await plain(OWNER, 'select facts from public.things where id = $1', ['count:one']))[0].facts.views, 17);
  assert.deepEqual((await plain(OWNER, 'select note from public.versions where id = $1', [merged.version]))[0].note.rules, { 'kind-counter': 'rule:counter' });
  const before = await statementsOf('count:one');
  const refused = await op({ op: 'record', thing: 'count:one', set: { 'facts.forbidden': true } });
  assert.equal(refused.status, 'refused');
  assert.equal(refused.refused?.check, 'no-forbidden');
  assert.deepEqual(refused.refused?.failing, [{ thing: 'count:one' }]);
  assert.equal(await statementsOf('count:one'), before, 'a refused move writes no statement');
});

test('a container opens only the member both sides changed and merges inside it', async () => {
  await op({ op: 'record', thing: 'box:one', kind: 'kind-box', content: { title: 'box', facts: {} } });
  await op({ op: 'record', thing: 'box:one', set: { 'members.part:1': { kind: 'kind-part', content: { facts: { x: 0, y: 0 } } }, 'members.part:2': { kind: 'kind-part', content: { facts: { z: 0 } } } } });
  await op({ op: 'branch', thing: 'box:one', from: 'main', names: ['track/a', 'track/b'] });
  await op({ op: 'record', thing: 'box:one', ref: 'track/a', set: { 'members.part:1': { kind: 'kind-part', content: { facts: { x: 1, y: 0 } } } } });
  await op({ op: 'record', thing: 'box:one', ref: 'track/b', set: { 'members.part:1': { kind: 'kind-part', content: { facts: { x: 0, y: 2 } } } } });
  const merged = await op({ op: 'merge', thing: 'box:one', into: 'main', from: ['track/a', 'track/b'] });
  assert.equal(merged.status, 'done', JSON.stringify(merged));
  const [box] = await plain(OWNER, 'select content from public.versions where id = $1', [merged.version]);
  const [part] = await plain(OWNER, 'select thing, content, array_length(parents, 1) as parents from public.versions where id = $1', [box.content.members['part:1']]);
  assert.deepEqual(part, { thing: 'part:1', content: { facts: { x: 1, y: 2 } }, parents: 2 });
});

test('fetch copies a ref closure into another database as upstream/<owner>/<ref>; offer makes proposal/<owner>/1', async () => {
  const fetched = await runOp({ op: 'fetch', from_database: OWNER, into_database: OTHER, thing: 'box:one', ref: 'main', by: 'actor:tester' } as never, io);
  assert.equal(fetched.status, 'done', JSON.stringify(fetched));
  assert.equal(fetched.ref, 'upstream/owner/main');
  const [copied] = await plain(OTHER, 'select count(*) as n from public.versions');
  assert.ok(Number(copied.n) >= 6, `${copied.n} versions copied`);
  assert.equal((await plain(OTHER, "select head from public.ref_heads where source = 'ref:box:one#upstream/owner/main'"))[0].head, fetched.version);
  assert.equal((await runOp({ op: 'fetch', from_database: OWNER, into_database: OTHER, thing: 'box:one', ref: 'main', by: 'actor:tester' } as never, io)).status, 'same');
  const offered = await runOp({ op: 'offer', from_database: OWNER, to_database: OTHER, thing: 'row:one', ref: 'main', by: 'actor:tester', why: 'please take this' } as never, io);
  assert.equal(offered.status, 'done');
  assert.equal(offered.ref, 'proposal/owner/1');
});

test('diff names the changed units; history lists every tell of a ref', async () => {
  const diff = await op({ op: 'diff', thing: 'row:two', a: 'track/a', b: 'track/b' });
  assert.deepEqual(diff.diff, { added: [], removed: [], changed: ['facts.a'] });
  const history = await op({ op: 'history', thing: 'row:two' });
  const changes = (history.history as { ref: string; change: string }[]).map(entry => `${entry.ref}:${entry.change}`);
  assert.ok(changes.includes('main:made') && changes.some(change => /^conflict\/main\/[0-9a-f]{8}:closed$/.test(change)), changes.join(' '));
});

test('a bad request is refused before anything is read', async () => {
  const count = asked.length;
  await assert.rejects(runOp({ op: 'rebase', database: OWNER, thing: 'row:one', by: 'x' } as never, io), /op must be one of/);
  await assert.rejects(runOp({ op: 'record', database: OWNER, thing: 'row#one', by: 'x', content: {} } as never, io), /without #/);
  await assert.rejects(runOp({ op: 'record', database: OWNER, thing: 'row:one', content: {} } as never, io), /by/);
  assert.equal(asked.length, count);
});

test('a move lost to another actor between read and write is read again and made on top of theirs', async () => {
  await op({ op: 'record', thing: 'row:race', kind: 'kind-a', content: row });
  let raced = false;
  const racing: Io = {
    sql: async request => {
      if (!raced && request.statements) {
        raced = true;
        const other = await runOp({ op: 'record', database: OWNER, thing: 'row:race', by: 'actor:other', set: { 'facts.b': 7 } } as never, io);
        assert.equal(other.status, 'done');
      }
      return io.sql(request);
    },
  };
  const mine = await runOp({ op: 'record', database: OWNER, thing: 'row:race', by: 'actor:me', set: { 'facts.a': 3 } } as never, racing);
  assert.equal(mine.status, 'done', JSON.stringify(mine));
  const [thing] = await plain(OWNER, 'select facts from public.things where id = $1', ['row:race']);
  assert.equal(thing.facts.a, 3);
  assert.equal(thing.facts.b, 7, 'the other actor\'s move is kept: the retry read it before writing');
  const tells = (await plain(OWNER, "select detail ->> 'by' as by from public.statements where source = 'ref:row:race#main' order by told")).map(entry => entry.by);
  assert.deepEqual(tells, ['actor:tester', 'actor:other', 'actor:me']);
});

test('refusals write nothing: a missing required ref, a held into, a dry run, a fetch of nothing', async () => {
  await op({ op: 'record', thing: 'row:six', kind: 'kind-a', content: row });
  await op({ op: 'branch', thing: 'row:six', from: 'main', names: ['track/a', 'track/b'] });
  await op({ op: 'record', thing: 'row:six', ref: 'track/a', set: { 'facts.a': 1 } });
  await op({ op: 'record', thing: 'row:six', ref: 'track/b', set: { 'facts.b': 1 } });
  const before = await statementsOf('row:six');
  const versionsBefore = Number((await plain(OWNER, 'select count(*) as n from public.versions'))[0].n);
  const missing = await op({ op: 'merge', thing: 'row:six', into: 'main', from: ['track/a', 'track/b', 'track/c'], required: ['track/c'] });
  assert.equal(missing.status, 'refused');
  assert.match(String(missing.refused?.why), /track\/c/);
  const dry = await op({ op: 'merge', thing: 'row:six', into: 'main', from: ['track/a', 'track/b'], dry_run: true });
  assert.equal(dry.status, 'done');
  assert.equal(dry.parents?.length, 2);
  await op({ op: 'hold', thing: 'row:six', ref: 'main', by: 'actor:holder' });
  const held = await op({ op: 'merge', thing: 'row:six', into: 'main', from: ['track/a', 'track/b'] });
  assert.equal(held.status, 'refused');
  assert.equal(await statementsOf('row:six'), before + 1, 'only the hold was written');
  assert.equal(Number((await plain(OWNER, 'select count(*) as n from public.versions'))[0].n), versionsBefore, 'no version written');
  const nothing = await runOp({ op: 'fetch', from_database: OWNER, into_database: OTHER, thing: 'row:none', ref: 'main', by: 'actor:tester' } as never, io);
  assert.equal(nothing.status, 'refused');
  assert.equal((await op({ op: 'release', thing: 'row:one', ref: 'main' })).status, 'same', 'releasing what nobody holds changes nothing');
  assert.equal((await op({ op: 'resolve', thing: 'row:one', ref: 'main', resolutions: [] })).status, 'refused');
  assert.equal((await op({ op: 'branch', thing: 'row:six', from: 'main', names: ['track/a'] })).status, 'refused', 'a ref is made once');
});

test('a second offer of the same thing is the next proposal', async () => {
  const offered = await runOp({ op: 'offer', from_database: OWNER, to_database: OTHER, thing: 'row:one', ref: 'track/a', by: 'actor:tester', why: 'and this' } as never, io);
  assert.equal(offered.ref, 'proposal/owner/2');
});

test('a key holding a dot is set, merged, reported and resolved by its quoted path', async () => {
  await op({ op: 'record', thing: 'folder:one', kind: 'kind-folder', content: { title: 'f', files: { 'clip.mp4': 'v0', 'notes.txt': 'n' } } });
  await op({ op: 'branch', thing: 'folder:one', from: 'main', names: ['track/a', 'track/b'] });
  await op({ op: 'record', thing: 'folder:one', ref: 'track/a', set: { 'files["clip.mp4"]': 'v1' } });
  await op({ op: 'record', thing: 'folder:one', ref: 'track/b', set: { 'files["clip.mp4"]': 'v2', 'files["new.txt"]': 'w' } });
  const merged = await op({ op: 'merge', thing: 'folder:one', into: 'main', from: ['track/a', 'track/b'] });
  assert.equal(merged.status, 'conflicted');
  assert.deepEqual(merged.conflicts?.map(conflict => conflict.path), ['files["clip.mp4"]']);
  const resolved = await op({ op: 'resolve', thing: 'folder:one', ref: merged.conflict_ref, resolutions: [{ path: 'files["clip.mp4"]', verb: 'take', side: 'track/a' }] });
  assert.equal(resolved.status, 'done', JSON.stringify(resolved));
  const [content] = await plain(OWNER, 'select content from public.versions where id = $1', [resolved.version]);
  assert.deepEqual(content.content.files, { 'clip.mp4': 'v1', 'new.txt': 'w', 'notes.txt': 'n' });
});

test('a fork of 1,000 refs is one branch op: every ref made at the version, read back from ref_heads; making them again is refused', async () => {
  assert.equal((await op({ op: 'record', thing: 'row:fork', kind: 'kind-a', content: row })).status, 'done');
  const names = Array.from({ length: 1000 }, (_, i) => `fork/${i}`);
  const forked = await op({ op: 'branch', thing: 'row:fork', from: 'main', names });
  assert.equal(forked.status, 'done', JSON.stringify(forked).slice(0, 300));
  assert.equal(forked.wrote?.statements, 1000);
  const [heads] = await plain(OWNER, "select count(*)::int as n, count(distinct head)::int as heads from public.ref_heads where source like 'ref:row:fork#fork/%'");
  assert.deepEqual(heads, { n: 1000, heads: 1 });
  const [mentioned] = await plain(OWNER, "select count(*)::int as n from public.mentions m join public.statements s on s.id = m.statement where s.source like 'ref:row:fork#fork/%'");
  assert.equal(mentioned.n, 3000);
  const again = await op({ op: 'branch', thing: 'row:fork', from: 'main', names: ['fork/7', 'fork/new'] });
  assert.equal(again.status, 'refused');
  assert.match(again.refused?.why ?? '', /fork\/7/);
});

test('a record that names its parent is a fast-forward only: a stale parent is refused naming the head, the head moves on a current one', async () => {
  const thing = 'project_folder:timeline';
  const first = await op({ op: 'record', thing, kind: 'project_folder', content: { files: { 'edit.json': 'v1' } }, parent: null });
  assert.equal(first.status, 'done', JSON.stringify(first));
  const second = await op({ op: 'record', thing, set: { 'files["edit.json"]': 'v2' }, parent: first.version });
  assert.equal(second.status, 'done', JSON.stringify(second));
  assert.equal((await plain(OWNER, 'select head from public.things where id = $1', [thing]))[0].head, second.version);

  const before = await statementsOf(thing);
  const stale = await op({ op: 'record', thing, set: { 'files["edit.json"]': 'v2-from-v1' }, parent: first.version });
  assert.equal(stale.status, 'stale');
  assert.equal(stale.stale?.found_head, second.version);
  assert.equal(stale.stale?.parent, first.version);
  assert.deepEqual(stale.wrote, { versions: 0, statements: 0, rows: 0 });
  const orphan = await op({ op: 'record', thing, set: { 'files["edit.json"]': 'from-nowhere' }, parent: null });
  assert.equal(orphan.status, 'stale');
  assert.equal(orphan.stale?.found_head, second.version);
  assert.equal(await statementsOf(thing), before);
  assert.equal((await plain(OWNER, 'select head from public.things where id = $1', [thing]))[0].head, second.version);

  const third = await op({ op: 'record', thing, set: { 'files["edit.json"]': 'v3' }, parent: second.version });
  assert.equal(third.status, 'done');
  assert.deepEqual(third.parents, [second.version]);
  assert.equal((await plain(OWNER, 'select head from public.things where id = $1', [thing]))[0].head, third.version);
});

// The two rule rows a piece's owner keeps for its one history (One History plan V5, Dec 9 2026), exactly as the owner
// databases hold them: an accepted release is frozen (made once by branch, never moved, merged into or undone), and main
// never takes a delivery variant (variant/<shape> lives beside main for good).
export const RELEASE_ACCEPTED_IS_FROZEN = {
  for_kind: '*', refs: 'release/accepted/*', movers: [], checks: [],
  why: 'An accepted version is kept as it was accepted: its release/accepted ref is made once by branch and nobody moves it.',
};
export const MAIN_NEVER_TAKES_A_VARIANT = {
  for_kind: '*', refs: 'main', movers: ['*'],
  checks: [{
    check: 'never-takes-a-variant', runner: 'sql',
    spec: "select $merged::text as merged where exists (select 1 from public.ref_heads h where h.thing = $thing::text and h.ref like 'variant/%' and h.head = $merged::text) or exists (select 1 from public.versions v cross join lateral jsonb_array_elements_text(case when jsonb_typeof(v.note -> 'from') = 'array' then v.note -> 'from' else '[]'::jsonb end) as f(ref) where v.id = $merged::text and f.ref like 'variant/%')",
    why: 'A delivery variant (another shape or length) is its own long-lived line; main never takes it back.',
  }],
};

test('rule rows: an accepted release is frozen, a variant never merges into main, a try merges and main moves on', async () => {
  await plain(OWNER, `insert into public.things (id, kind, title, facts, state, made_by) values
    ('ref_rule:*:release-accepted-is-frozen', 'ref_rule', 'release-accepted-is-frozen', $1::jsonb, 'active', 'actor:tester'),
    ('ref_rule:*:main-never-takes-a-variant', 'ref_rule', 'main-never-takes-a-variant', $2::jsonb, 'active', 'actor:tester')`,
  [JSON.stringify(RELEASE_ACCEPTED_IS_FROZEN), JSON.stringify(MAIN_NEVER_TAKES_A_VARIANT)]);
  try {
    const thing = 'project_folder:one-history';
    const cut = (edit: string) => ({ files: { 'edit.json': edit } });
    const accepted = await op({ op: 'record', thing, kind: 'project_folder', content: cut('v1'), parent: null });
    assert.equal(accepted.status, 'done', JSON.stringify(accepted));
    const release = `release/accepted/${accepted.version!.slice(3, 11)}`;
    assert.equal((await op({ op: 'branch', thing, from: accepted.version, names: [release, 'variant/16x9'] })).status, 'done');

    // Frozen: no record, move, merge or undo touches the accepted release, and none writes a statement.
    const before = await statementsOf(thing);
    for (const refused of [
      await op({ op: 'record', thing, ref: release, set: { 'files["edit.json"]': 'v1-changed' } }),
      await op({ op: 'move', thing, ref: release, to: accepted.version, expected: 1 }),
      await op({ op: 'merge', thing, into: release, from: ['variant/16x9'] }),
      await op({ op: 'undo', thing, ref: release }),
    ]) assert.equal(refused.status === 'refused' || refused.status === 'same', true, JSON.stringify(refused));
    assert.equal(await statementsOf(thing), before, 'a frozen release writes no statement');
    assert.equal((await op({ op: 'branch', thing, from: 'main', names: [release] })).status, 'refused', 'made once');

    // A variant keeps its own line; main moves on without it and never takes it back.
    const wide = await op({ op: 'record', thing, ref: 'variant/16x9', set: { 'files["aspect.json"]': '16x9' }, parent: accepted.version });
    assert.equal(wide.status, 'done', JSON.stringify(wide));
    const fastForward = await op({ op: 'merge', thing, into: 'main', from: ['variant/16x9'] });
    assert.equal(fastForward.status, 'refused', JSON.stringify(fastForward));
    assert.equal(fastForward.refused?.check, 'never-takes-a-variant');
    const next = await op({ op: 'record', thing, set: { 'files["edit.json"]': 'v2' }, parent: accepted.version });
    assert.equal(next.status, 'done', 'main moves on top of the version a variant was branched from');
    const joined = await op({ op: 'merge', thing, into: 'main', from: ['variant/16x9'] });
    assert.equal(joined.status, 'refused', JSON.stringify(joined));
    assert.equal(joined.refused?.check, 'never-takes-a-variant');
    assert.equal((await plain(OWNER, 'select head from public.things where id = $1', [thing]))[0].head, next.version);

    // An experiment is a try: merged into main when it wins.
    assert.equal((await op({ op: 'branch', thing, from: 'main', names: ['try/hook-b'] })).status, 'done');
    const hook = await op({ op: 'record', thing, ref: 'try/hook-b', set: { 'files["hook.json"]': 'b' }, parent: next.version });
    assert.equal(hook.status, 'done');
    const won = await op({ op: 'merge', thing, into: 'main', from: ['try/hook-b'] });
    assert.equal(won.status, 'done', JSON.stringify(won));
    assert.equal((await plain(OWNER, 'select head from public.things where id = $1', [thing]))[0].head, hook.version);

    // Each accepted version is one row of accepted_versions, read from the statement that made its ref: the seed every later
    // workflow of the thing starts from. A second acceptance supersedes the first, and the first names what superseded it.
    const second = `release/accepted/${hook.version!.slice(3, 11)}`;
    assert.equal((await op({ op: 'branch', thing, from: hook.version, names: [second], run: 'run:accept-2' })).status, 'done');
    const seeds = await plain(OWNER, 'select statement, ref, version, by, run, kind, supersedes_ref, supersedes_version, superseded_by_ref from public.accepted_versions where thing = $1 order by statement', [thing]);
    assert.deepEqual(seeds.map(seed => [seed.ref, seed.version, seed.kind, seed.supersedes_ref, seed.supersedes_version, seed.superseded_by_ref]), [
      [release, accepted.version, 'project_folder', null, null, second],
      [second, hook.version, 'project_folder', release, accepted.version, null],
    ]);
    assert.equal(seeds[1].by, 'actor:tester');
    assert.equal(seeds[1].run, 'run:accept-2');
    const [made] = await plain(OWNER, "select id from public.statements where place = 'refs' and change = 'made' and key = $1", [second]);
    assert.equal(String(seeds[1].statement), String(made.id), 'the seed is the statement that made the ref');
  } finally {
    await plain(OWNER, "delete from public.things where id in ('ref_rule:*:release-accepted-is-frozen', 'ref_rule:*:main-never-takes-a-variant')");
  }
});

// The lineage every recorded version carries (grade_rule:a-later-cut-of-a-piece-names-its-parent-and-operations, T20-06): made by
// the one tool that records a version, so a writer that passes no note (the Dec 10 2026 versions v33 and v34 of the forehand
// short, kept with notes {}) still gets piece_id, continued_from and operations_identity.
test('a recorded version carries piece_id, continued_from and operations_identity, the tool\'s own facts replacing a caller\'s', async () => {
  const thing = 'project_folder:lineage';
  const piece = 'piece:lineage';
  await plain(OWNER, "insert into public.things (id, kind, title, facts, made_by) values ($1, 'piece', 'A piece', $2::jsonb, 'actor:tester')", [piece, JSON.stringify({ timeline: thing })]);
  const planOne = `1f:${'1'.repeat(64)}`;
  const planTwo = `1f:${'2'.repeat(64)}`;
  try {
    const first = await op({ op: 'record', thing, kind: 'project_folder', content: { files: { 'src/timeline/edit.json': 'v1' } } });
    assert.equal(first.status, 'done', JSON.stringify(first));
    const [one] = await plain(OWNER, 'select note from public.versions where id = $1', [first.version]);
    assert.deepEqual(one.note, { piece_id: piece, continued_from: null, operations_identity: null });

    assert.equal((await op({ op: 'branch', thing, from: 'main', names: ['try/captions'] })).status, 'done');
    const second = await op({
      op: 'record', thing, ref: 'try/captions', note: { why: 'captions', continued_from: 'a lie', operations_identity: 'kept by the caller' },
      set: { 'files["src/timeline/edit.json"]': 'v2', 'files["src/timeline/plans/try/captions.json"]': planOne, 'files["src/timeline/plans/try/other.json"]': planTwo },
    });
    assert.equal(second.status, 'done', JSON.stringify(second));
    const [two] = await plain(OWNER, 'select note from public.versions where id = $1', [second.version]);
    assert.deepEqual(two.note, { why: 'captions', piece_id: piece, continued_from: first.version, operations_identity: planOne });

    // a caller that knows the operations where the tool cannot (a ref with no plan file in the map) keeps its own; a string note is its why
    const third = await op({ op: 'record', thing, note: { operations_identity: planTwo }, set: { 'files["src/timeline/edit.json"]': 'v3' } });
    assert.equal(third.status, 'done', JSON.stringify(third));
    assert.equal((await plain(OWNER, 'select note from public.versions where id = $1', [third.version]))[0].note.operations_identity, planTwo);
    const fourth = await op({ op: 'record', thing, note: 'a prose why', set: { 'files["src/timeline/edit.json"]': 'v4' } });
    assert.deepEqual((await plain(OWNER, 'select note from public.versions where id = $1', [fourth.version]))[0].note,
      { why: 'a prose why', piece_id: piece, continued_from: third.version, operations_identity: null });

    // two places holding the operations of one ref: no version is written, the refusal names both places
    assert.equal((await op({ op: 'branch', thing, from: 'main', names: ['try/twice'] })).status, 'done');
    await assert.rejects(op({
      op: 'record', thing, ref: 'try/twice',
      set: { 'files["a/plans/try/twice.json"]': planOne, 'files["b/plans/try/twice.json"]': planTwo },
    }), /a\/plans\/try\/twice\.json, b\/plans\/try\/twice\.json/);
  } finally {
    await plain(OWNER, 'delete from public.things where id = $1', [piece]);
  }
});

test('rehearse: a whole scenario on its own throwaway server, a binding naming an earlier answer, and a race of two copies', async () => {
  const { rehearse, statementsOf: listsOf } = await import('../do-work/merge.ts');
  const named = (path: string[]) => ({ $formula: path.join('.') });
  const by = 'ai:rehearsal-tester';
  // The keys order the lists as a drawn gauntlet case arrives (stdin merged by key): 0 before 2 before 10.
  const statements = listsOf({
    10: [{ as: 'raced', times: 2, op: 'record', database: OWNER, thing: 'row:rehearsed', set: { copy: named(['copy']) }, parent: named(['answers', 'moved', 'version']), by }],
    0: [{ databases: [OWNER] }, { let: { by } }],
    2: [{ as: 'base', op: 'record', database: OWNER, thing: 'row:rehearsed', kind: 'kind-a', content: row, by: named(['let', 'by']) },
      { as: 'moved', op: 'record', database: OWNER, thing: 'row:rehearsed', content: { ...row, title: 'moved' }, parent: named(['answers', 'base', 'version']), by },
      { as: 'late', op: 'record', database: OWNER, thing: 'row:rehearsed', content: { ...row, title: 'late' }, parent: named(['answers', 'base', 'version']), by }],
  });
  const { answers, refs } = await rehearse(statements);
  assert.equal((answers.late as { status: string }).status, 'stale', 'a save made from the first version, after the head moved, is stale');
  assert.deepEqual((answers.raced as { status: string }[]).map(answer => answer.status).sort(), ['done', 'stale'], 'of two copies made from the head at once, one lands');
  assert.equal(refs.length, 1);
  assert.equal((refs[0] as { sequence: string }).sequence, '3', 'base, moved and one raced copy moved main');
  assert.equal(Number((await plain(OWNER, "select count(*) as n from public.versions where thing = 'row:rehearsed'"))[0].n), 0, 'nothing reached the test owner database');
});

test('every op that writes a ref answers stale on a stale expected and writes nothing (One History V9: undo, resolve, fetch, hold)', async () => {
  const thing = 'row:stale-reads';
  const base = await op({ op: 'record', thing, kind: 'kind-a', content: row });
  await op({ op: 'branch', thing, from: 'main', names: ['side'] });
  await op({ op: 'record', thing, ref: 'side', content: { ...row, facts: { ...row.facts, a: 1 } }, parent: base.version });
  const moved = await op({ op: 'record', thing, content: { ...row, facts: { ...row.facts, a: 2 } }, parent: base.version });
  const read = Number(moved.sequence) - 1;
  const before = await statementsOf(thing);
  const merged = await op({ op: 'merge', thing, into: 'main', from: ['side'] });
  assert.equal(merged.status, 'conflicted');
  const afterMerge = await statementsOf(thing);
  for (const ask of [
    { op: 'undo', thing, ref: 'main', expected: read },
    { op: 'resolve', thing, ref: merged.conflict_ref, resolutions: [{ path: 'facts.a', verb: 'take', side: 'side' }], expected: read },
    { op: 'hold', thing, ref: 'main', expected: read },
    { op: 'release', thing, ref: 'main', expected: read },
  ]) {
    const answer = await op(ask);
    assert.equal(answer.status, ask.op === 'release' ? 'same' : 'stale', `${ask.op}: ${JSON.stringify(answer)}`);
  }
  const fetched = await runOp({ op: 'fetch', database: OTHER, from_database: OWNER, to_database: OTHER, thing, ref: 'main', as_ref: 'main', expected: -1, by: 'actor:tester' } as never, io);
  assert.equal(fetched.status, 'stale', JSON.stringify(fetched));
  assert.equal(await statementsOf(thing), afterMerge, 'no stale op told the ref anything');
  assert.ok(afterMerge > before, 'the merge itself parked its conflict');
  const undone = await op({ op: 'undo', thing, ref: 'main', expected: Number(moved.sequence) });
  assert.equal(undone.status, 'done', 'the same undo made from the head lands');
});
