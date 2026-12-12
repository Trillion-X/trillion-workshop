import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startStore } from '../../better-auth-official/test-fixtures/embedded-store.mjs';
import { reachedDefinitions } from '../read-data/workflow-rows.mjs';
import { PLACES_SETUP_SQL } from '../../notice-when-something-shows-up/do-work/kept-places.mjs';

const requirePg = createRequire(new URL('../../better-auth-official/package.json', import.meta.url));
const { Client } = requirePg('pg');
// The consent stack's SQL is the person's row; where it cannot be read, each test is skipped with the reason (dec8-g10 lead's rule c).
const { definitions: [owner], skip } = reachedDefinitions('workflow:make-a-database-for-each-pursuit');
const setup = (id) => owner.steps.find((step) => step.id === id).config.input.sql;
let store;
before(async () => { if (!skip) store = await startStore(); });
after(async () => { await store?.stop(); });

const SOURCE = 'fixture-pursuit-connection';
const TOOL = 'tool:notice-when-something-shows-up';
const FIRST = { kept_as: 'first-noticer', where: SOURCE };
const SECOND = { kept_as: 'second-noticer', where: SOURCE };
const replayTime = (daysAgo) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t, { installSchema = true } = {}) {
  const connectionString = await store.database();
  const clients = [];
  const open = async () => {
    const client = new Client({ connectionString });
    await client.connect();
    clients.push(client);
    return client;
  };
  t.after(async () => {
    await Promise.all(clients.map((client) => client.end()));
  });
  const main = await open();
  if (installSchema) await main.query({ name: 'install_schema', text: setup('consent-stack') });
  return { main, open };
}

async function note(client, tag, daysAgo) {
  const { rows: [row] } = await client.query(
    `INSERT INTO public.row_changes (at, table_name, op)
      VALUES (statement_timestamp() - $1::int * interval '1 day',$2,'INSERT')
      RETURNING txid::text, position::text`, [daysAgo, tag]);
  return row;
}

async function keep(client, policy, after, retention, source = policy.where) {
  const state = retention === undefined ? { after } : { after, retention };
  const place = { payload: { where: source }, state };
  await client.query(`INSERT INTO public.kept_waiter_places (tool, kept_as, place, version, kept_on, kept_by_run)
    VALUES ($1,$2,$3,1,'fixture','fixture')
    ON CONFLICT (tool, kept_as) DO UPDATE SET place=excluded.place`, [TOOL, policy.kept_as, place]);
}

const prune = async (client, expected) => (await client.query({
  name: 'retain_old_notes',
  text: 'SELECT * FROM public.prune_row_changes($1::jsonb)',
  values: [expected === undefined ? null : JSON.stringify(expected)],
})).rows[0];
async function retained(client) {
  const { rows } = await client.query('SELECT table_name FROM public.row_changes ORDER BY txid, position');
  return rows.map((row) => row.table_name);
}
const removed = (amount) => ({ deleted: String(amount), blocked: null });

test('the generated consent SQL is exactly the owner definition step', { skip }, () => {
  const generated = readFileSync(new URL('../sql/consent-stack.sql', import.meta.url), 'utf8');
  assert.equal(generated, setup('consent-stack'));
});

test('a fresh pursuit records reply-bearing tasks entering a terminal status', { skip }, async (t) => {
  const { main } = await fixture(t);
  await main.query(`INSERT INTO public.calendar_tasks (id,status,details) VALUES
    ('reply','To do','{"told_as":null}'), ('already-finished','Broken','{"told_as":{}}'), ('ordinary','Done','{}')`);
  await main.query(`UPDATE public.calendar_tasks SET details = details || '{"note":"changed"}' WHERE id='reply'`);
  await main.query(`UPDATE public.calendar_tasks SET status='Done' WHERE id='reply'`);
  await main.query(`UPDATE public.calendar_tasks SET status='Done' WHERE id='reply'`);
  await main.query(`UPDATE public.calendar_tasks SET status='Not needed' WHERE id='reply'`);
  await main.query(`DELETE FROM public.calendar_tasks WHERE id='reply'`);
  const { rows } = await main.query(`SELECT op, after->>'id' AS id, after->>'status' AS status
    FROM public.row_changes WHERE table_name='calendar_tasks' ORDER BY position`);
  assert.deepEqual(rows, [
    { op:'INSERT', id:'already-finished', status:'Broken' },
    { op:'UPDATE', id:'reply', status:'Done' },
    { op:'UPDATE', id:'reply', status:'Not needed' },
  ]);
});

test('fresh provisioning works through a named prepared statement and keeps a valid ordered index', { skip }, async (t) => {
  const { main } = await fixture(t);
  const { rows: [index] } = await main.query(`SELECT i.indisvalid AS valid,
    pg_get_indexdef(i.indexrelid,1,true) AS first,
    pg_get_indexdef(i.indexrelid,2,true) AS second
    FROM pg_index AS i WHERE i.indexrelid='public.row_changes_txid_position_idx'::regclass`);
  assert.equal(index.valid,true);
  assert.equal(index.first,'txid');
  assert.equal(index.second.replaceAll('"',''),'position');
  const { rows: [replayIndex] } = await main.query(`SELECT indisvalid AS valid,
    pg_get_indexdef(indexrelid) AS definition
    FROM pg_index WHERE indexrelid='public.row_changes_at_cursor_idx'::regclass`);
  assert.equal(replayIndex.valid, true);
  assert.match(replayIndex.definition, /USING btree \(at\) INCLUDE \(txid, "?position"?\)/);
  assert.deepEqual(await prune(main,[]),removed(0));
  await main.query({ name: 'piece_gate_tables', text: setup('piece-gate-tables') });
  await main.query({ name: 'piece_gate', text: setup('piece-gate') });
  await main.query({ name: 'install_schema', text: setup('consent-stack') });
  const { rows: [health] } = await main.query({ name: 'read_it_back', text: setup('read-it-back') });
  assert.ok(health.login && health.database);
});

test('the consent stack records changes for a scoped writer with the real trigger rights', { skip }, async (t) => {
  const { main, open } = await fixture(t);
  const program = await open();
  await main.query('CREATE ROLE example_scoped_retention_writer NOLOGIN');
  await main.query('GRANT USAGE ON SCHEMA public TO example_scoped_retention_writer');
  await main.query('GRANT SELECT, INSERT, UPDATE, DELETE ON material_subjects TO example_scoped_retention_writer');
  await main.query('GRANT SELECT ON material_prefix_rules TO example_scoped_retention_writer');
  await main.query('GRANT INSERT ON row_changes TO example_scoped_retention_writer');
  await main.query('GRANT USAGE ON SEQUENCE row_changes_position_seq TO example_scoped_retention_writer');
  const notices = [];
  program.on('notice', (notice) => {
    if (notice.severity === 'WARNING') notices.push(notice.message);
  });
  await program.query('SET ROLE example_scoped_retention_writer');
  const createSubject = (id, material) => program.query(
    'INSERT INTO material_subjects (id, material, subject, how, found_by, found_at) VALUES ($1, $2, $3, $4, $5, now())',
    [id, material, 'fixture-person', 'appears', 'fixture']);
  await assert.rejects(program.query('SELECT * FROM use_grants'), { code: '42501' });
  await createSubject(1, 'image/without-read-back-right');
  assert.deepEqual(await retained(main), []);
  assert.match(notices.shift(), /record_row_change: .*permission denied.*row_changes/);
  await main.query('GRANT SELECT (position) ON row_changes TO example_scoped_retention_writer');
  await createSubject(2, 'image/initial');
  await program.query("UPDATE material_subjects SET material = 'image/updated' WHERE id = 2");
  await assert.rejects(createSubject(3, 'unknown/example'), { code: '23514' });
  await program.query('DELETE FROM material_subjects WHERE id = 2');

  const { rows } = await main.query(`SELECT op, before->>'material' AS before, after->>'material' AS after
    FROM public.row_changes ORDER BY position`);
  assert.deepEqual(rows, [
    { op: 'INSERT', before: null, after: 'image/initial' },
    { op: 'UPDATE', before: 'image/initial', after: 'image/updated' },
    { op: 'DELETE', before: 'image/updated', after: null },
  ]);
  assert.deepEqual(notices, []);
});

test('unknown or malformed inventory and a reader with no proved source/place prevent pruning', { skip }, async (t) => {
  const { main } = await fixture(t);
  await note(main, 'old', 10);
  assert.match((await prune(main, undefined)).blocked, /inventory/);
  assert.match((await prune(main, [FIRST])).blocked, /not held/);
  await main.query(PLACES_SETUP_SQL);
  assert.match((await prune(main, [{ ...FIRST, from_the_start: true }])).blocked, /no usable place/);
  await keep(main, FIRST, null);
  assert.match((await prune(main, [FIRST])).blocked, /no usable place/);
  const place = await note(main, 'recent', 2);
  await keep(main, FIRST, place, undefined, 'another-connection');
  assert.match((await prune(main, [FIRST])).blocked, /no usable place/);
  assert.match((await prune(main, [FIRST, FIRST])).blocked, /repeats/);
  assert.deepEqual(await retained(main), ['old', 'recent']);
});

test('pruning uses the lowest known place and keeps young notes even before it', { skip }, async (t) => {
  const { main } = await fixture(t);
  await main.query(PLACES_SETUP_SQL);
  await note(main, 'old-passed-by-both', 13);
  await note(main, 'young-passed-by-both', 2);
  const secondPlace = await note(main, 'old-last-for-second', 10);
  const firstPlace = await note(main, 'old-pending-for-second', 9);
  await keep(main, FIRST, firstPlace);
  await keep(main, SECOND, secondPlace);
  assert.deepEqual(await prune(main, [FIRST, SECOND]), removed(2));
  assert.deepEqual(await retained(main), ['young-passed-by-both', 'old-pending-for-second']);
});

test('a declared replay from over seven days keeps its positional suffix, including older timestamps', { skip }, async (t) => {
  const { main } = await fixture(t);
  await main.query(PLACES_SETUP_SQL);
  await note(main, 'before-replay', 13);
  await note(main, 'first-replayed', 8);
  const later = await note(main, 'later-position-earlier-time', 12);
  await keep(main, FIRST, later);
  assert.deepEqual(await prune(main, [{ ...FIRST, replay_from: replayTime(9) }]), removed(1));
  assert.deepEqual(await retained(main), ['first-replayed', 'later-position-earlier-time']);
});

test('an active replay-after place survives pruning even after the ordinary place advances', { skip }, async (t) => {
  const { main } = await fixture(t);
  await main.query(PLACES_SETUP_SQL);
  await note(main, 'before-replay-place', 12);
  const replay = await note(main, 'replay-after-this', 11);
  const later = await note(main, 'replay-must-see-this', 10);
  await keep(main, FIRST, later, { replay_after: `${replay.txid}:${replay.position}` });
  assert.deepEqual(await prune(main, [FIRST]), removed(2));
  assert.deepEqual(await retained(main), ['replay-must-see-this']);
});

test('an open write transaction protects its note and later committed notes from deletion', { skip }, async (t) => {
  const { main, open } = await fixture(t);
  await main.query(PLACES_SETUP_SQL);
  await note(main, 'safe-before-open-transaction', 12);
  const writer = await open();
  await writer.query('BEGIN');
  await note(writer, 'uncommitted-old-note', 11);
  const later = await note(main, 'old-note-behind-horizon', 10);
  await keep(main, FIRST, later);
  assert.deepEqual(await prune(main, [FIRST]), removed(1));
  assert.deepEqual(await retained(main), ['old-note-behind-horizon']);
  await writer.query('COMMIT');
  assert.deepEqual(await retained(main), ['uncommitted-old-note', 'old-note-behind-horizon']);
});

test('a concurrent reader still finds all notes newer than its kept place after deletion', { skip }, async (t) => {
  const { main, open } = await fixture(t);
  await main.query(PLACES_SETUP_SQL);
  const passed = await note(main, 'old-already-told', 11);
  await note(main, 'old-unread', 10);
  await note(main, 'young-unread', 2);
  await keep(main, FIRST, passed);
  const reader = await open();
  await reader.query('BEGIN');
  const read = async () => {
    const { rows } = await reader.query(`SELECT table_name FROM public.row_changes
      WHERE (txid, position) > ($1::xid8, $2::bigint) ORDER BY txid, position`,
    [passed.txid, passed.position]);
    return rows.map((row) => row.table_name);
  };
  assert.deepEqual(await read(), ['old-unread', 'young-unread']);
  assert.deepEqual(await prune(main, [FIRST]), removed(1));
  assert.deepEqual(await read(), ['old-unread', 'young-unread']);
  await reader.query('COMMIT');
});

test('prune waits for a concurrent replay hold and observes it before deleting', { skip }, async (t) => {
  const { main, open } = await fixture(t);
  await main.query(PLACES_SETUP_SQL);
  await note(main, 'before-replay', 13);
  await note(main, 'first-replayed', 9);
  const passed = await note(main, 'latest-passed', 8);
  await keep(main, FIRST, passed);
  const holder = await open();
  await holder.query('BEGIN');
  await keep(holder, FIRST, passed, { replay_from: replayTime(10) });
  const pending = prune(main, [FIRST]);
  try {
    let blocked = false;
    for (let tries = 0; tries < 100; tries += 1) {
      const { rows: [activity] } = await holder.query(
        `SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid=$1`, [main.processID]);
      if (activity.wait_event_type === 'Lock' && activity.wait_event === 'relation') {
        blocked = true;
        break;
      }
      await delay(15);
    }
    assert.equal(blocked, true, 'cleaner should wait for the keeper write');
  } finally {
    await holder.query('COMMIT');
  }
  assert.deepEqual(await pending, removed(1));
  assert.deepEqual(await retained(main), ['first-replayed', 'latest-passed']);
});

const canonical = 'row_changes_txid_position_idx';

async function existingChangeTable(t, { primary = true } = {}) {
  const { main: client } = await fixture(t, { installSchema: false });
  await client.query(`CREATE TABLE public.row_changes (
    position bigint ${primary ? 'PRIMARY KEY' : ''}, txid xid8, at timestamptz,
    table_name text, op text, before jsonb, after jsonb, changed_by text)`);
  return client;
}

function apply(client) {
  return client.query({ name: 'install_schema', text: setup('consent-stack') });
}

async function indexNames(client) {
  const { rows } = await client.query(`SELECT relation.relname AS name FROM pg_index AS idx
    JOIN pg_class AS relation ON relation.oid = idx.indexrelid
    WHERE idx.indrelid = 'public.row_changes'::regclass ORDER BY relation.relname`);
  return rows.map((row) => row.name);
}

test('the canonical setup keeps a differently named equivalent index with quoted position', { skip }, async (t) => {
  const client = await existingChangeTable(t);
  await client.query('CREATE INDEX row_changes_in_commit_order ON public.row_changes (txid, "position")');
  const names = await indexNames(client);
  await apply(client);
  assert.deepEqual(await indexNames(client), [...names, 'row_changes_at_cursor_idx'].sort());
});

test('same-direction descending keys are reusable even with different null flags and a trailing key', { skip }, async (t) => {
  const client = await existingChangeTable(t);
  await client.query(`CREATE INDEX descending_cursor ON public.row_changes
    (txid DESC NULLS LAST, position DESC NULLS FIRST, lower(op))`);
  const names = await indexNames(client);
  await apply(client);
  assert.deepEqual(await indexNames(client), [...names, 'row_changes_at_cursor_idx'].sort());
});

test('a partial, reversed-order, mixed-direction, expression or INCLUDE-only prefix cannot replace the canonical index', { skip }, async (t) => {
  const client = await existingChangeTable(t);
  await client.query(`
    CREATE INDEX partial_cursor ON public.row_changes (txid, position) WHERE at IS NOT NULL;
    CREATE INDEX reversed_cursor ON public.row_changes (position, txid);
    CREATE INDEX mixed_cursor ON public.row_changes (txid, position DESC);
    CREATE INDEX expression_cursor ON public.row_changes (txid, (position + 1));
    CREATE INDEX included_cursor ON public.row_changes (txid) INCLUDE (position);
  `);
  await apply(client);
  const names = await indexNames(client);
  assert.ok(names.includes(canonical));
  await apply(client);
  assert.deepEqual(await indexNames(client), names);
});

test('an invalid concurrent build is ignored', { skip }, async (t) => {
  const client = await existingChangeTable(t, { primary: false });
  await client.query("INSERT INTO public.row_changes (txid, position) VALUES ('42', 1), ('42', 1)");
  await assert.rejects(client.query('CREATE UNIQUE INDEX CONCURRENTLY failed_cursor ON public.row_changes (txid, position)'), { code: '23505' });
  const { rows } = await client.query("SELECT indisvalid FROM pg_index WHERE indexrelid='public.failed_cursor'::regclass");
  assert.deepEqual(rows, [{ indisvalid: false }]);
  await apply(client);
  assert.ok((await indexNames(client)).includes(canonical));
});

test('an incompatible object under the canonical name is reported without dropping it', { skip }, async (t) => {
  const client = await existingChangeTable(t);
  await client.query(`CREATE INDEX ${canonical} ON public.row_changes (position, txid)`);
  const names = await indexNames(client);
  await assert.rejects(apply(client), { code: '42P07' });
  assert.deepEqual(await indexNames(client), names);
});

// A loop step that reads an optional field of its item, with no omit_if_missing, fails every firing for an item without that field
// (workflow:check-my-code-against-my-rules, hourly, Nov 28 to Dec 1 2026). Every database that holds recipes refuses a write that adds one.
test('consent-stack makes a database that holds recipes refuse a loop binding of an optional item field without omit_if_missing', { skip }, async (t) => {
  const connectionString = await store.database();
  const client = new Client({ connectionString });
  await client.connect();
  t.after(() => client.end());
  await client.query('CREATE TABLE public.workflow_recipes (recipe text PRIMARY KEY, definition jsonb, input_schema jsonb)');
  await client.query(setup('consent-stack'));
  await client.query(setup('consent-stack'));
  const schema = { type: 'object', properties: { checks: { type: 'array', items: { type: 'object', required: ['archive'], properties: { archive: { type: 'string' }, credential_name: { type: 'string' } } } } } };
  const bind = (path, extra = {}) => ({ $kind: 'binding', select: { from: 'loop', path }, ...extra });
  const recipe = (credential) => ({
    id: 'workflow:fixture', steps: [{ id: 'each', kind: 'loop', config: { source: { $kind: 'binding', select: { from: 'input', path: 'checks' } }, item_var: 'check', definition_id: 'workflow:fixture:one' } }],
    uses: [{ id: 'workflow:fixture:one', steps: [{ id: 'check', kind: 'ask', config: { name: 'tool:x', input: { archive: bind('check.archive'), credential_name: credential } } }] }],
  });
  const write = (id, definition) => client.query('INSERT INTO public.workflow_recipes (recipe, definition, input_schema) VALUES ($1, $2, $3)', [id, definition, schema]);
  await write('workflow:guarded', recipe(bind('check.credential_name', { omit_if_missing: true })));
  await assert.rejects(write('workflow:unguarded', recipe(bind('check.credential_name'))), /check\.credential_name.*omit_if_missing/);
  await assert.rejects(client.query('UPDATE public.workflow_recipes SET definition = $1 WHERE recipe = $2', [recipe(bind('check.credential_name')), 'workflow:guarded']), /omit_if_missing/);
  const required = { ...schema, properties: { checks: { ...schema.properties.checks, items: { ...schema.properties.checks.items, required: ['archive', 'credential_name'] } } } };
  await client.query('INSERT INTO public.workflow_recipes (recipe, definition, input_schema) VALUES ($1, $2, $3)', ['workflow:required', recipe(bind('check.credential_name')), required]);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM public.workflow_recipes')).rows[0].n, 2);
});

// A consent verdict is decided once, when the grants or the subjects change, and every read uses the saved answer (the owner of the account, Dec 4
// 2026: "its a one time check on the fresh"). Before, ethos_for_who_runs_it read use_grants in full 5,722,340 times in 41 hours
// while it never changed: once per candidate checked.
test('consent verdicts are decided when grants or subjects change, and a sweep of every material reads no grant', { skip }, async (t) => {
  const { main } = await fixture(t);
  const grant = (id, subject, purpose, surface, effect, extra = '') => main.query(
    `INSERT INTO use_grants (id, subject, purpose, surface, effect, evidence, given_at, recorded_by${extra ? ', holds_until' : ''})
     VALUES ($1, $2, $3, $4, $5, 'fixture', now() - interval '1 day', 'fixture'${extra ? `, ${extra}` : ''})`, [id, subject, purpose, surface, effect]);
  const subject = (id, material, who) => main.query(
    `INSERT INTO material_subjects (id, material, subject, how, found_by) VALUES ($1, $2, $3, 'appears', 'fixture')`, [id, material, who]);
  await grant('g1', 'person:ana', 'publish', '', 'allow');
  await grant('g2', 'person:ben', '', '', 'allow');
  await grant('g3', 'person:ben', 'publish', 'site/members-page', 'deny');
  for (let i = 1; i <= 40; i += 1) await subject(i, `image/r${i}`, i % 3 === 0 ? 'person:cal' : i % 2 ? 'person:ana' : 'person:ben');
  await subject(41, 'image/r2', 'person:ana');

  const uses = [['publish', 'site'], ['publish', 'site/members-page'], ['members', 'members-page'], ['coach/review', ''], ['never', 'granted']];
  const live = async (material, [purpose, surface]) => (await main.query(
    `SELECT coalesce(bool_and(pair_decided(s.subject, s.how, $2, $3)), true) AS allowed FROM (
       SELECT subject, how FROM material_subjects WHERE material = $1
       UNION ALL SELECT 'unexamined', 'unexamined' WHERE NOT EXISTS (SELECT 1 FROM material_subjects WHERE material = $1)) s`,
    [material, purpose, surface])).rows[0].allowed;
  const saved = async (material, [purpose, surface]) => (await main.query('SELECT material_allowed($1, NULL, NULL, $2, $3) AS allowed', [material, purpose, surface])).rows[0].allowed;
  const materials = [...Array.from({ length: 40 }, (_, i) => `image/r${i + 1}`), 'image/never-examined'];
  for (const material of materials) for (const use of uses) assert.equal(await saved(material, use), await live(material, use), `${material} ${use}`);

  const reads = async () => (await main.query(`SELECT coalesce(sum(seq_scan + coalesce(idx_scan, 0)), 0)::int AS n FROM pg_stat_xact_user_tables WHERE relname = 'use_grants'`)).rows[0].n;
  await main.query('BEGIN');
  const before = await reads();
  const { rows: picked } = await main.query(`SELECT material FROM material_pickable(NULL, 'publish', 'site')`);
  assert.equal(await reads() - before, 0, 'a sweep of every material reads the saved verdicts, never the grants');
  await main.query('COMMIT');
  assert.ok(picked.length > 0 && picked.length < 40);

  assert.equal(await saved('image/r1', ['publish', 'site']), true);
  const span = async (material) => (await main.query(`SELECT material_allowed($1, 0, 5, 'publish', 'site') AS allowed`, [material])).rows[0].allowed;
  assert.equal(await span('image/r1'), false, 'a span nobody looked at is unexamined (the gap rule)');
  await main.query(`INSERT INTO material_looked (material, span_start, span_end, looked_at, found_by) VALUES ('image/r1', 0, 5, '{0,1,2,3,4,5}', 'fixture')`);
  assert.equal(await span('image/r1'), true, 'a span looked at with no gap over 2.1 s is decided from its people');
  await grant('g4', 'person:ana', 'publish', 'site', 'deny');
  assert.equal(await saved('image/r1', ['publish', 'site']), false, 'a new deny is decided as it is written');
  await main.query(`UPDATE use_grants SET withdrawn_at = now() - interval '1 second' WHERE id = 'g4'`);
  assert.equal(await saved('image/r1', ['publish', 'site']), true, 'a withdrawal is decided as it is written');

  await grant('g5', 'person:cal', 'publish', '', 'allow', `now() + interval '1500 milliseconds'`);
  assert.equal(await saved('image/r3', ['publish', 'site']), true);
  const { rows: [held] } = await main.query(`SELECT valid_until IS NOT NULL AS ends FROM consent_material_verdicts WHERE material = 'image/r3' AND purpose = 'publish' AND surface = 'site'`);
  assert.equal(held.ends, true, 'a verdict that rests on an expiring grant saves when it stops holding');
  await main.query('SELECT pg_sleep(1.6)');
  assert.equal(await saved('image/r3', ['publish', 'site']), false, 'past that moment the read decides again and the grant no longer counts');

  await main.query(`INSERT INTO person_aliases (alias, person, source) VALUES ('dana', 'person:dana', 'fixture')`);
  const { rows: [named] } = await main.query(`SELECT count(*)::int AS n FROM consent_pair_verdicts WHERE subject = 'person:dana' AND how IN ('named', 'quoted')`);
  assert.ok(named.n > 0, 'a person a post may name is decided when the alias is written, not when each post is checked');
  await main.query('BEGIN');
  const beforePost = await reads();
  await main.query(`SELECT * FROM consent_refusals('{"caption": "great rally from dana today", "media": ["image/r5"]}'::jsonb, 'publish', 'site')`);
  assert.equal(await reads() - beforePost, 0, 'checking a post reads the saved verdicts, never the grants');
  await main.query('COMMIT');

  await main.query('DELETE FROM material_subjects WHERE id = 41');
  assert.equal(await saved('image/r2', ['publish', 'site/members-page']), false);
  await main.query('DELETE FROM material_subjects WHERE material = $1', ['image/r2']);
  assert.equal(await saved('image/r2', ['publish', 'site']), await live('image/r2', ['publish', 'site']), 'a material left with no subject is unexamined again');
});
