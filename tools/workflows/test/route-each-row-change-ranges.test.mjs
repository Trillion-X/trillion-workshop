// A row-changes waiter tells one fact per read naming a range of its change table (where, after, through, count, changes_in,
// read_with); route-each-row-change reads that range's rows itself, page by page, in (txid, position) order, and routes
// each change as the part the per-change fact used to make. Run on the workflow engine as the engine runs the row, over a
// real change table (PGlite). Made-up rows.
import { PGlite } from '@electric-sql/pglite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runAsTheTool } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';
import { postgresWorkflowReader, withWorkflowReaders } from './fixtures/postgres-workflow-reader.mjs';
import { chooseTheWorkflowsThatFire } from '../read-data/choose-the-workflows-that-fire.mjs';

const ROUTER = JSON.parse(readFileSync(new URL('../recipes/route-each-row-change.json', import.meta.url), 'utf8')).records[0].payload;
const KEEP = 'workflow:keep-each-told-change-in-the-history';
const SHOP = 'shop-connection';
const HOME = 'home-connection';
const PAGES_SQL = 'OVER (ORDER BY c.txid, c.position) AS upto';

/** A change table of the noticer's shape, `n` changes of `table` in transactions of `per`, from txid 100. */
async function changeTable(n, { per = 1000, table = 'payment_events', after = g => ({ id: g }) } = {}) {
  const db = new PGlite();
  await db.exec(`CREATE TABLE row_changes (txid xid8, position bigint, at timestamptz DEFAULT '2026-12-01T12:00:00Z', table_name text, op text,
    before jsonb, after jsonb, write_tag text, PRIMARY KEY (txid, position))`);
  if (n > 0) {
    await db.query(`INSERT INTO row_changes (txid, position, table_name, op, after)
      SELECT (100 + (g - 1) / $2)::text::xid8, g, $3, 'INSERT', $4::jsonb || jsonb_build_object('id', g) FROM generate_series(1, $1::int) g`,
    [n, per, table, JSON.stringify(after(0))]);
  }
  return db;
}
const placeOf = (n, per = 1000) => `${100 + Math.floor((n - 1) / per)}:${n}`;

/** A door: tool:run-sql-in-my-database on the store its credential names, the chooser (the real one unless `choose` is
 *  given), and wake:arrive kept as told. */
function door(stores, { choose = null } = {}) {
  const sql = [], parts = [], told = [];
  return {
    sql, parts, told,
    async run(name, input) {
      if (name === 'tool:choose-the-workflows-that-fire') { parts.push(input.parts); return choose ? choose(input) : chooseTheWorkflowsThatFire(input); }
      if (name !== 'tool:run-sql-in-my-database') throw new Error(`no stand-in for ${name}`);
      sql.push(input);
      const db = stores[input.credential_name];
      if (!db) throw Object.assign(new Error(`no store ${input.credential_name}`), { outcome: 'committed' });
      // A statement the database refuses is a run that finished failed, as the engine answers it (host-actions tool_run_failed).
      const answer = await db.query(input.sql, input.params ?? []).catch(error => { throw Object.assign(new Error(error.message), { outcome: 'committed' }); });
      return { columns: answer.fields.map(field => field.name), rows: answer.rows, row_count: answer.rows.length };
    },
    async operation(name, input) { told.push(input); return { result: { admitted: true } }; },
  };
}
const rangeFact = (after, through, count) => ({ where: SHOP, after, through, count: String(count), changes_in: 'row_changes', read_with: SHOP });
/** One router run as the engine's workflow component starts it for a fact (folded facts as `folded` and `last`). */
// The pursuit's readers (workflow:read-my-workflows) name how the changed database is read: the reader whose changes.read_with
// is the fact's read_with reads its range. By default only that database's own reader.
const route = (d, fact, { last = null, readers = [SHOP] } = {}) => runAsTheTool({ run: {
  recipe: readers.length ? withWorkflowReaders(ROUTER, readers.map(postgresWorkflowReader)) : ROUTER,
  input: { ...ROUTER.wakes[0].input, fact, fact_id: `where::something-changed@postgres:${fact.through}`,
    ...(last ? { folded: 1, last: { event_id: `where::something-changed@postgres:${last.through}`, payload: last } } : {}) } } }, d);
const ids = d => d.parts.flat().map(part => part.after.id);
const pageReads = d => d.sql.filter(call => call.sql.includes(PAGES_SQL));

test('a range of 2,000 changes is read by one run, and every row reaches the chooser exactly once, in order, as the part a change made', async () => {
  const db = await changeTable(2000);
  const d = door({ [SHOP]: db });
  const run = await route(d, rangeFact('', placeOf(2000), 2000));
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(ids(d), Array.from({ length: 2000 }, (_, at) => at + 1));
  const { carry, ...part } = d.parts[0][0];
  assert.deepEqual(part, { where: SHOP, place: 'payment_events', change: 'added', before: null, after: { id: 1 }, kinds: null }, 'the part a change made, judged');
  assert.deepEqual(carry, { id: 'postgres:100:1', tag: {}, payload: { where: SHOP, place: 'payment_events', change: 'added', key: 'postgres:100:1', after: '{"id": 1}', at: '2026-12-01T12:00:00.000Z' } },
    'and what each fact told for it carries, never judged');
  assert.equal(pageReads(d).length, 1, 'the pages are found in one statement');
  assert.ok(d.parts.length > 1 && d.parts.every(page => page.length > 0), `${d.parts.length} pages`);
  const kept = d.told.filter(fact => fact.kind === 'workflow-chosen' && fact.payload.workflow === KEEP);
  assert.equal(kept.length, 2000, 'each change is told to the workflow it calls for');
  assert.equal(new Set(kept.map(fact => fact.event_id)).size, 2000, 'under an event id of its own');
  assert.deepEqual(kept[0], { kind: 'workflow-chosen', event_id: `postgres:100:1:${KEEP}:a change a source told`,
    payload: { workflow: KEEP, condition: 'a change a source told', where: SHOP, place: 'payment_events', change: 'added', key: 'postgres:100:1', after: '{"id": 1}', at: '2026-12-01T12:00:00.000Z' } });
  await db.close();
});

test('two folded facts with adjacent ranges are read as their union exactly once: no gap, no overlap', async () => {
  const db = await changeTable(1500);
  const d = door({ [SHOP]: db });
  const run = await route(d, rangeFact('', placeOf(600), 600), { last: rangeFact(placeOf(600), placeOf(1500), 900) });
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(ids(d), Array.from({ length: 1500 }, (_, at) => at + 1));
  assert.deepEqual(pageReads(d).map(call => call.params.slice(0, 2)), [['', placeOf(1500)]], 'after the first fact\'s after, through the newest fact\'s through');
  const later = await route(door({ [SHOP]: db }), rangeFact(placeOf(1000), placeOf(1500), 500));
  assert.equal(later.status, 'completed', later.error_message);
  await db.close();
});

test('a range whose kept place is mid-table reads only after it, and a change outside the range is never read', async () => {
  const db = await changeTable(30, { per: 10 });
  const d = door({ [SHOP]: db });
  const run = await route(d, rangeFact(placeOf(10, 10), placeOf(25, 10), 15));
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(ids(d), Array.from({ length: 15 }, (_, at) => at + 11));
  await db.close();
});

test('a change table named by the fact is quoted as one name: a name that is not one is never run as SQL', async () => {
  const db = await changeTable(3);
  const d = door({ [SHOP]: db });
  const run = await route(d, { ...rangeFact('', placeOf(3), 3), changes_in: 'row_changes c; DROP TABLE row_changes; --' });
  assert.equal(run.status, 'failed');
  assert.match(run.error_message, /relation "row_changes c; DROP TABLE row_changes; --" does not exist/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM row_changes')).rows[0].n, 3, 'the table is still there');
  await db.close();
});

test('a range of a database no reader of the pursuit reads fails the run, naming nothing read: no change is dropped unseen', async () => {
  const db = await changeTable(3);
  for (const readers of [[HOME], []]) {
    const d = door({ [SHOP]: db, [HOME]: new PGlite() });
    const run = await route(d, rangeFact('', placeOf(3), 3), { readers }).catch(error => ({ status: 'threw', error_message: error.message }));
    assert.notEqual(run.status, 'completed', JSON.stringify(readers));
    assert.deepEqual(d.parts, []);
  }
  await db.close();
});

test('a reply task is routed only when it finishes, and a page left with no change asks the chooser nothing', async () => {
  const db = await changeTable(0);
  const reply = (status, toldAs = null) => JSON.stringify({ id: 1, status, details: { told_as: toldAs } });
  await db.query(`INSERT INTO row_changes (txid, position, table_name, op, before, after) VALUES
    ('100', 1, 'calendar_tasks', 'INSERT', null, $1), ('100', 2, 'calendar_tasks', 'UPDATE', $1, $1)`, [reply('To do')]);
  const quiet = door({ [SHOP]: db });
  assert.equal((await route(quiet, rangeFact('', '100:2', 2))).status, 'completed');
  assert.deepEqual(quiet.parts, [], 'two unfinished replies: nothing to choose from');
  assert.deepEqual(quiet.told, []);
  await db.query(`INSERT INTO row_changes (txid, position, table_name, op, before, after) VALUES
    ('101', 3, 'calendar_tasks', 'UPDATE', $1, $2), ('101', 4, 'calendar_tasks', 'UPDATE', $2, $2), ('101', 5, 'calendar_tasks', 'INSERT', null, $3)`,
  [reply('To do'), reply('Done', 'call'), JSON.stringify({ id: 2, status: 'To do' })]);
  const finished = door({ [SHOP]: db });
  assert.equal((await route(finished, rangeFact('100:2', '101:5', 3))).status, 'completed');
  assert.deepEqual(finished.parts.flat().map(part => [part.after.id, part.after.status]), [[1, 'Done'], [2, 'To do']],
    'the reply that finished, and a task that is no reply; the finished reply told again unchanged is not');
  await db.close();
});

test('a change\'s write tag rides on each fact told for it, and a change with none tells none', async () => {
  const db = await changeTable(2);
  await db.query(`UPDATE row_changes SET write_tag = 'line.tag' WHERE position = 1`);
  const d = door({ [SHOP]: db });
  assert.equal((await route(d, rangeFact('', placeOf(2), 2))).status, 'completed');
  const kept = d.told.filter(fact => fact.payload.workflow === KEEP);
  assert.deepEqual(kept.map(fact => fact.write_tag), ['line.tag', undefined]);
  await db.close();
});

test('the person\'s own rows are read once per run, before the pages, and each page starts its chosen rows', async () => {
  const home = new PGlite();
  await home.exec('CREATE TABLE workflow_recipes (recipe text PRIMARY KEY, title text, fires_when jsonb, definition jsonb)');
  const condition = { label: 'a payment is added', state: 'On', made_by: 'the person', input: { start_at: 'do' }, condition: { fields: [{ id: 'place', kind: 'choice', path: ['place'] }],
    tree: { kind: 'group', combinator: 'and', negate: false, rules: [{ kind: 'rule', field: 'place', operator: 'is_any_of', params: { values: ['payment_events'] } }] } } };
  await home.query('INSERT INTO workflow_recipes VALUES ($1, $1, $2, $3)', ['workflow:thank-a-buyer', JSON.stringify([condition]),
    JSON.stringify({ steps: [{ id: 'do', kind: 'return', config: { value: 1 } }], edges: [] })]);
  const db = await changeTable(1200);
  const d = door({ [SHOP]: db, [HOME]: home });
  const run = await route(d, rangeFact('', placeOf(1200), 1200), { readers: [HOME, SHOP] });
  assert.equal(run.status, 'completed', run.error_message);
  assert.equal(d.sql.filter(call => call.credential_name === HOME && call.sql.includes('FROM workflow_recipes r WHERE')).length, 1, 'one read of the own rows');
  const started = d.told.filter(fact => fact.kind === 'workflow-chosen-from-rows');
  assert.equal(started.length, 1200);
  assert.deepEqual(Object.keys(started[0].payload).sort(), ['after', 'at', 'change', 'condition', 'definition', 'input', 'key', 'place', 'where', 'workflow']);
  assert.equal(started[1199].event_id, `postgres:${placeOf(1200)}:workflow:thank-a-buyer:a payment is added`);
  await db.close();
  await home.close();
});

test('a range of 200,000 changes completes in one run, paged, every row reaching the chooser exactly once', async () => {
  const db = await changeTable(200000);
  const seen = new Uint8Array(200001);
  let pages = 0;
  let most = 0;
  // A counting chooser: the real one's cost per part is measured on its own (see the folder's README); here the run's
  // reading and paging is what is proved.
  const d = door({ [SHOP]: db }, { choose: ({ parts }) => { pages += 1; most = Math.max(most, parts.length); for (const part of parts) seen[part.after.id] += 1; return { chosen: [] }; } });
  d.parts.push = () => 0;
  const started = Date.now();
  const answerBytes = [];
  const run0 = d.run.bind(d);
  d.run = async (name, input) => { const answer = await run0(name, input); if (name === 'tool:run-sql-in-my-database') answerBytes.push(Buffer.byteLength(JSON.stringify(answer))); return answer; };
  const run = await route(d, rangeFact('', placeOf(200000), 200000));
  assert.equal(run.status, 'completed', run.error_message);
  assert.ok(pages > 100, `${pages} pages`);
  assert.equal(seen.slice(1).every(count => count === 1), true, 'every change once');
  assert.ok(Math.max(...answerBytes) < 1024 * 1024, `the largest read answered ${Math.max(...answerBytes)} bytes, under a door answer's 1 MiB`);
  assert.ok(most < 2000, `${most} parts at most in one page`);
  process.stderr.write(`200,000 changes: ${pages} pages, ${most} parts at most in one, ${Date.now() - started} ms\n`);
  await db.close();
});
