// The router dispatches readers chosen by the pursuit, and selects the reader that owns a matched definition.
// These cases run on the workflow engine with a real PostgreSQL fixture and stand-in tools.
import { PGlite } from '@electric-sql/pglite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { postgresWorkflowReader, withWorkflowReaders } from './fixtures/postgres-workflow-reader.mjs';
import { runAsTheTool } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';
import { chooseTheWorkflowsThatFire } from '../read-data/choose-the-workflows-that-fire.mjs';

const ROUTER = JSON.parse(readFileSync(new URL('../recipes/route-each-row-change.json', import.meta.url), 'utf8')).records[0].payload;
const KEEP = 'workflow:keep-each-told-change-in-the-history';
const HOME = 'home-connection';
const READ = postgresWorkflowReader(HOME).list.input.sql;
const SHOP = 'shop-connection';

const rule = (field, operator, values) => ({ kind: 'rule', field, operator, params: { values } });
const fields = ids => ids.map(id => ({ id, kind: id === 'kinds' ? 'tags' : 'choice', path: [id] }));
const when = (label, rules, input = { start_at: 'do' }) => ({ label, state: 'On', made_by: 'the person', because: 'x'.repeat(400), input,
  condition: { fields: fields([...new Set(rules.map(item => item.field))]), tree: { kind: 'group', combinator: 'and', negate: false, rules } } });
const paid = when('a payment row is added in the shop', [rule('place', 'is_any_of', ['payment_events']), rule('change', 'is_any_of', ['added']), rule('where', 'is_any_of', [SHOP])]);
const steps = sql => ({ steps: [{ id: 'do', kind: 'ask', config: { name: 'tool:run-sql-in-my-database', input: { sql } } }], edges: [] });

async function store(rows) {
  const db = new PGlite();
  await db.exec('CREATE TABLE workflow_recipes (recipe text PRIMARY KEY, title text, fires_when jsonb, definition jsonb)');
  for (const [recipe, fires, definition] of rows) {
    await db.query('INSERT INTO workflow_recipes VALUES ($1, $2, $3, $4)', [recipe, recipe, fires === null ? null : JSON.stringify(fires), definition === null ? null : JSON.stringify(definition)]);
  }
  return db;
}

// A door that answers tool:run-sql-in-my-database from the store named by credential_name (a store not in `stores`
// fails as a call that ran), the chooser itself, tools:list for one tool as this computer has it (`here`: a tool named
// false does not run here, one named 'unknown' is not listed here at all, every other runs here), and wake:arrive by
// keeping what was told.
function door(stores, { wrappedChoice = false, here = {} } = {}) {
  const calls = [], told = [], chose = [], listed = [];
  return {
    calls, told, chose, listed,
    async run(name, input) {
      calls.push({ name, input });
      if (name === 'tool:choose-the-workflows-that-fire') { const answer = await chooseTheWorkflowsThatFire(input); chose.push(answer); return wrappedChoice ? { result: answer } : answer; }
      if (name !== 'tool:run-sql-in-my-database') throw new Error(`no stand-in for ${name}`);
      const db = stores[input.credential_name];
      if (!db) throw Object.assign(new Error(`tool:run-sql-in-my-database did not finish: connect ECONNREFUSED (${input.credential_name})`), { outcome: 'committed' });
      const params = (input.params ?? []).map(value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : value ?? null));
      // A statement the database refuses is a run that finished failed, as the engine answers it (host-actions tool_run_failed).
      const answer = await db.query(input.sql, params).catch(error => { throw Object.assign(new Error(error.message), { outcome: 'committed' }); });
      return { columns: answer.fields.map(field => field.name), rows: answer.rows, row_count: answer.rows.length };
    },
    async operation(name, input) {
      if (name === 'tools:list') {
        listed.push(input.tool);
        if (here[input.tool] === 'unknown') throw Object.assign(new Error(`tools_tool_unknown: no tool ${input.tool} here`), { outcome: 'committed' });
        return { id: input.tool, runs_here: here[input.tool] !== false };
      }
      told.push(input);
      return { result: { admitted: true } };
    },
  };
}

const change = (where, place, changed = 'added', kinds = null) => ({ kind: 'something-changed', where, place, change: changed, at: '2026-11-21T11:00:00.000Z', key: `${where}:41:7`, after: JSON.stringify({ id: 'pay_1' }), ...(kinds ? { kinds: JSON.stringify(kinds) } : {}) });
const route = (d, fact, stores = [HOME], own = {}) => runAsTheTool({
  run: { recipe: withWorkflowReaders(ROUTER, stores.map(postgresWorkflowReader)), input: { own, ...ROUTER.wakes[0].input } },
  woken_by: { kind: 'something-changed', event_id: `fact-${fact.place}-${fact.change}`, payload: fact, coalesced: 0 },
}, d);
const toldDatabases = d => d.told.filter(fact => fact.kind === 'workflow-chosen-from-rows').map(fact => [fact.payload.workflow, fact.payload.database]).sort();
const byKind = (d, kind) => d.told.filter(fact => fact.kind === kind).map(fact => fact.payload.workflow).sort();

test('a change only an installed workflow follows tells that workflow by its id and starts nothing from a row', async () => {
  const d = door({ [HOME]: await store([['workflow:greet-a-paid-buyer', [paid], steps('select 1')]]) });
  const run = await route(d, change('own-rows-postgres-connection', 'broad_condition'));
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(byKind(d, 'workflow-chosen'), [KEEP, 'workflow:rewrite-a-broad-condition']);
  assert.deepEqual(byKind(d, 'workflow-chosen-from-rows'), []);
  assert.deepEqual(d.calls.filter(call => call.name === 'tool:run-sql-in-my-database').map(call => call.input.credential_name), [HOME],
    'only the configured reader is asked; where never chooses a tool');
});

test('a change only the person\'s own row follows starts that row from its own definition, read where the row is kept', async () => {
  const d = door({ [HOME]: await store([['workflow:greet-a-paid-buyer', [paid], steps('select 1')]]) });
  const run = await route(d, change(SHOP, 'payment_events'));
  assert.equal(run.status, 'completed', run.error_message);
  const started = d.told.filter(fact => fact.kind === 'workflow-chosen-from-rows');
  assert.equal(started.length, 1);
  const [{ event_id, payload }] = started;
  assert.equal(event_id, `fact-payment_events-added:workflow:greet-a-paid-buyer:${paid.label}`);
  assert.equal(payload.workflow, 'workflow:greet-a-paid-buyer');
  assert.equal(payload.definition, undefined, 'the run reads the row itself where it is kept; the fact carries no body');
  assert.equal(payload.input, undefined, 'the run reads its condition\'s input from the row itself; the fact carries none');
  assert.equal(payload.database, 'home', 'the fact names the database the row is kept in');
  // Every field is text of at most 1024 bytes: the fact names the row and the change, never the row's body (Dec 3 2026,
  // 1:45 AM CST: a tell that carried the definition was refused at the door and the router's loop ended).
  assert.ok(Object.values(payload).every(value => typeof value === 'string' && Buffer.byteLength(value) <= 1024), JSON.stringify(payload));
  assert.equal(payload.where, SHOP);
  assert.equal(payload.key, `${SHOP}:41:7`);
  assert.equal(byKind(d, 'workflow-chosen').includes('workflow:greet-a-paid-buyer'), false, 'no installed wake is told for a row nothing installs');
});

test('a change both follow tells the installed one by its id and starts the own row; a pursuit\'s own rows are read in its own database', async () => {
  const shop = await store([['workflow:pack-the-order', [when('a payment is added', [rule('place', 'is_any_of', ['payment_events'])])], steps('select 2')]]);
  const d = door({ [HOME]: await store([['workflow:greet-a-paid-buyer', [paid], steps('select 1')]]), [SHOP]: shop });
  const run = await route(d, change(SHOP, 'payment_events'), [HOME, SHOP]);
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(byKind(d, 'workflow-chosen'), [KEEP]);
  assert.deepEqual(byKind(d, 'workflow-chosen-from-rows'), ['workflow:greet-a-paid-buyer', 'workflow:pack-the-order']);
  assert.deepEqual(toldDatabases(d), [['workflow:greet-a-paid-buyer', 'home'], ['workflow:pack-the-order', 'shop']],
    'each start names the database its row is kept in, where the run reads it');
});

test('a change no workflow follows tells nothing', async () => {
  const d = door({ [HOME]: await store([['workflow:greet-a-paid-buyer', [paid], steps('select 1')]]) });
  const run = await route(d, change(SHOP, 'payment_events', 'renamed'));
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(d.told, []);
});

test('an own database that cannot be read, or a switch that names none, still chooses the installed workflows', async () => {
  for (const readers of [['gone-connection'], []]) {
    const d = door({});
    const run = await route(d, change('my-booking-service-key', 'broad_condition'), readers);
    assert.equal(run.status, 'completed', run.error_message);
    assert.deepEqual(byKind(d, 'workflow-chosen'), [KEEP, 'workflow:rewrite-a-broad-condition']);
    assert.equal(d.calls.some(call => call.name === 'tool:run-sql-in-my-database' && call.input.credential_name === 'my-booking-service-key'), false,
      'a vault name that is no database connection is never read as one');
  }
  const noTable = door({ [HOME]: new PGlite() });
  const run = await route(noTable, change(SHOP, 'broad_condition'));
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(byKind(noTable, 'workflow-chosen'), [KEEP, 'workflow:rewrite-a-broad-condition']);
});

test('an own row that shares an id with an installed recipe is started from its row, with no switch list naming it', async () => {
  const mine = when('a broad condition is added here', [rule('place', 'is_any_of', ['broad_condition'])]);
  const home = await store([['workflow:rewrite-a-broad-condition', [mine], steps('select 3')]]);
  const plain = door({ [HOME]: home });
  assert.equal((await route(plain, change(SHOP, 'broad_condition'))).status, 'completed');
  assert.deepEqual(byKind(plain, 'workflow-chosen-from-rows'), ['workflow:rewrite-a-broad-condition'], 'the person\'s row starts it');
  assert.ok(plain.told.some(fact => fact.kind === 'workflow-chosen-from-rows' && fact.payload.condition === mine.label), 'the person\'s condition wins');
  assert.ok(!byKind(plain, 'workflow-chosen').includes('workflow:rewrite-a-broad-condition'),
    'a row start does not also notify the installed wake for the same workflow');
  assert.ok(plain.told.filter(fact => fact.kind === 'workflow-chosen').every(fact => !('before' in fact.payload)), 'a chosen fact carries no before');
  // A switch that still names the retired list routes the same way.
  const old = door({ [HOME]: home });
  assert.equal((await route(old, change(SHOP, 'broad_condition'), [HOME], { over_installed: ['workflow:rewrite-a-broad-condition'] })).status, 'completed');
  assert.deepEqual(byKind(old, 'workflow-chosen-from-rows'), ['workflow:rewrite-a-broad-condition']);
});

test('the read hands back every condition once per run, without its reasons, so 600 rows answer in well under a door answer', async () => {
  const rows = [];
  for (let n = 0; n < 600; n += 1) {
    const kind = n % 5 === 0 ? [rule('place', 'is_any_of', [`table_${n}`]), rule('change', 'is_any_of', ['added'])] : [rule('kinds', 'has_any_of', [`kind-${n}`])];
    rows.push([`workflow:w-${String(n).padStart(3, '0')}`, [when(`condition ${n}`, kind)], n % 2 ? steps(`select ${n}`) : null]);
  }
  rows.push(['workflow:any-change', [when('any change at all', [{ kind: 'rule', field: 'place', operator: 'is_not_empty' }])], steps('select 0')]);
  rows.push(['workflow:off-switched', null, null]);
  const db = await store(rows);
  const all = (await db.query(READ, [HOME])).rows;
  assert.equal(all.length, 601, 'every row with a condition, and none without');
  assert.ok(JSON.stringify(all).length < 512 * 1024, `${JSON.stringify(all).length} bytes`);
  assert.equal(all.find(row => row.id === 'workflow:w-010').value.kept_in, undefined, 'a row with no definition of its own names no store to start it from');
  assert.equal(all.find(row => row.id === 'workflow:any-change').value.kept_in, HOME);
  assert.equal(JSON.stringify(all).includes('xxxx'), false, 'a condition\'s reasons stay in the store');
  const d = door({ [HOME]: db });
  const run = await route(d, change(SHOP, 'table_10'));
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(byKind(d, 'workflow-chosen-from-rows'), ['workflow:any-change'], 'a row with no definition of its own starts nothing from its row');
  const answers = d.calls.filter(call => call.name === 'tool:run-sql-in-my-database').length;
  assert.equal(answers, 2, 'one conditions read, and one read of the started row for its first tool step (the run reads its own row again)');
});

// A pursuit can provide more readers, in priority order. A fact does not choose a reader.
const PURSUIT = 'pursuit-connection';
const removed = when('a person is removed from the sign-ins', [rule('place', 'is_any_of', ['person']), rule('change', 'is_any_of', ['removed']), rule('where', 'is_any_of', ['pursuit-sign-ins'])]);
const reads = d => d.calls.filter(call => call.name === 'tool:run-sql-in-my-database' && call.input.sql.includes('FROM workflow_recipes r')).map(call => call.input.credential_name);

test('configured readers may reach more stores: a row kept only there is chosen and started from where it is kept', async () => {
  const d = door({ [HOME]: await store([['workflow:greet-a-paid-buyer', [paid], steps('select 1')]]), [PURSUIT]: await store([['workflow:clean-up-after-a-person', [removed], steps('select 4')]]) });
  const run = await route(d, change('pursuit-sign-ins', 'person', 'removed'), [HOME, PURSUIT]);
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(reads(d), [HOME, PURSUIT], 'configured readers run in order; the fact cannot derive a reader');
  assert.deepEqual(byKind(d, 'workflow-chosen-from-rows'), ['workflow:clean-up-after-a-person']);
  assert.deepEqual(toldDatabases(d), [['workflow:clean-up-after-a-person', 'pursuit']]);
  const without = door({ [HOME]: await store([['workflow:greet-a-paid-buyer', [paid], steps('select 1')]]), [PURSUIT]: await store([['workflow:clean-up-after-a-person', [removed], steps('select 4')]]) });
  assert.equal((await route(without, change('pursuit-sign-ins', 'person', 'removed'))).status, 'completed');
  assert.deepEqual(byKind(without, 'workflow-chosen-from-rows'), [], 'with no reader for that pursuit, its rows are never read');

});

test('a row id two stores hold is kept from the first store named, and the other is named in the choice\'s shadowed list', async () => {
  const id = 'workflow:clean-up-after-a-person';
  const d = door({ [HOME]: await store([[id, [removed], steps('select 1')]]), [PURSUIT]: await store([[id, [removed], steps('select 4')]]) });
  const run = await route(d, change('pursuit-sign-ins', 'person', 'removed'), [HOME, PURSUIT]);
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(byKind(d, 'workflow-chosen-from-rows'), [id], 'chosen once');
  assert.deepEqual(toldDatabases(d), [[id, 'home']], 'started from the first store named');
  assert.deepEqual(d.chose[0].shadowed, [{ workflow: id, kept_in: PURSUIT, kept_by: HOME }]);
  const flipped = door({ [HOME]: await store([[id, [removed], steps('select 1')]]), [PURSUIT]: await store([[id, [removed], steps('select 4')]]) });
  assert.equal((await route(flipped, change('pursuit-sign-ins', 'person', 'removed'), [PURSUIT, HOME])).status, 'completed');
  assert.deepEqual(flipped.chose[0].shadowed, [{ workflow: id, kept_in: HOME, kept_by: PURSUIT }], 'the order the switch names decides, not the stores\' names');
  const one = await chooseTheWorkflowsThatFire({ parts: [{ place: 'person' }], own: [{ id, value: { recipe: id, fires_when: [removed], kept_in: HOME } }] });
  assert.equal('shadowed' in one, false, 'an answer with no shadowed row carries no shadowed list');
});

test('a configured reader that cannot be read reads as no rows: the first store\'s rows and the installed workflows are still chosen', async () => {
  const d = door({ [HOME]: await store([['workflow:greet-a-paid-buyer', [paid], steps('select 1')]]) });
  const run = await route(d, change(SHOP, 'payment_events'), [HOME, 'gone-connection']);
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(reads(d), [HOME, 'gone-connection']);
  assert.deepEqual(byKind(d, 'workflow-chosen-from-rows'), ['workflow:greet-a-paid-buyer']);
  assert.deepEqual(byKind(d, 'workflow-chosen'), [KEEP]);
});

test('nothing is owed: the router keeps no replay, and a burst of one database\'s ranges folds into its waiting run', () => {
  assert.deepEqual(ROUTER.wakes.map(wake => wake.id), ['a-row-changed', 'a-service-told-a-change']);
  for (const wake of ROUTER.wakes) assert.equal(wake.replay, undefined, `${wake.id} keeps nothing owed`);
  assert.equal(ROUTER.wakes[0].on.fact.one_live_per, 'read_with', 'only a range carries read_with, so a single change from a run is never folded away');
  assert.equal(ROUTER.wakes[1].on.fact.one_live_per, undefined, 'a sender\'s change is its own cause');
});


test('the router selects a neutral reader from its owner setting, even when a fact supplies a different reader', async () => {
  const binding = (from, path, key) => ({ $kind: 'binding', select: { from, ...(key && { key }), path } });
  const reader = {
    id: 'local-catalog',
    database: 'catalog',
    list: { tool: 'tool:read-a-test-catalog', input: { list: true } },
    get: { tool: 'tool:read-a-test-catalog', input: { id: binding('loop', 'chosen.workflow'), input: binding('loop', 'chosen.input') } },
  };
  const id = 'workflow:greet-a-paid-buyer';
  const d = door({});
  const original = d.run.bind(d);
  const observed = [];
  d.run = async (name, input) => {
    if (name !== reader.list.tool) return original(name, input);
    observed.push(input);
    if (input.list) {
      return { rows: [{ id, value: { recipe: id, fires_when: [paid], kept_in: reader.id } }] };
    }
    return { rows: [{ definition: { id, steps: [{ id: 'do', kind: 'return', config: { value: 'done' } }], edges: [] }, input: input.input }] };
  };
  const fact = { ...change(SHOP, 'payment_events', 'added', ['proof']), before: '{}',
    input: { workflow_readers: [{ id: 'fake-reader' }] } };
  const run = await runAsTheTool({
    run: { recipe: withWorkflowReaders(ROUTER, [reader]), input: ROUTER.wakes[0].input },
    woken_by: { payload: fact, event_id: 'fact-with-its-own-data' },
  }, d);
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(observed[0], { list: true }, 'the reader lists once per run, given no change');
  const chooseCall = d.calls.find(call => call.name === 'tool:choose-the-workflows-that-fire');
  assert.deepEqual(chooseCall.input.parts.map(({ carry: _, ...part }) => part), [{
    where: SHOP, place: 'payment_events', change: 'added', before: {}, after: { id: 'pay_1' }, kinds: ['proof'],
  }]);
  assert.equal(observed[1].id, id, 'the reader is asked for the chosen row, for its first tool step only');
  assert.equal(observed.length, 2);
  assert.deepEqual(toldDatabases(d), [[id, 'catalog']]);
});

test('a router run without a reader setting can still tell installed workflows', async () => {
  const d = door({});
  const fact = change('example-source', 'broad_condition');
  const run = await runAsTheTool({
    run: { recipe: ROUTER, input: ROUTER.wakes[0].input },
    woken_by: { payload: fact, event_id: 'fact-no-reader-setting' },
  }, d);
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(d.calls.map(call => call.name), ['tool:choose-the-workflows-that-fire']);
  assert.deepEqual(byKind(d, 'workflow-chosen'), [KEEP, 'workflow:rewrite-a-broad-condition']);
});

test('the publication row starts once when the chooser answer is wrapped', async () => {
  const publish = 'workflow:publish-engine-tools-to-the-workshop';
  const landing = when('an engine tool landed', [
    rule('where', 'is_any_of', [HOME]),
    rule('place', 'is_any_of', ['landing_results']),
    rule('change', 'is_any_of', ['added']),
  ]);
  const d = door({ [HOME]: await store([[publish, [landing], steps('select 1')]]) }, { wrappedChoice: true });
  const run = await route(d, change(HOME, 'landing_results'));
  assert.equal(run.status, 'completed', run.error_message);
  assert.deepEqual(byKind(d, 'workflow-chosen-from-rows'), [publish]);
  assert.ok(!byKind(d, 'workflow-chosen').includes(publish));
});

// A row is started only by a router on a computer that can run it, and once: each computer's router asks tools:list
// for the row's first tool step and tells nothing when it does not run there (Dec 3 2026: one landing fired
// workflow:publish-engine-tools-to-the-workshop on the Mac and on Elestio, and Elestio's failed tools_tool_unknown);
// where several can, tool:run-a-workflow's claim (recipe|fact id) lets one start.
const PUBLISH = 'workflow:publish-engine-tools-to-the-workshop';
const landed = when('main moved', [rule('place', 'is_any_of', ['repository_main_line'])]);
const toolSteps = (...names) => ({ steps: names.map((name, n) => (name.startsWith('tool:') ? { id: `s${n}`, kind: 'ask', config: { name, input: {} } }
  : { id: `s${n}`, kind: 'return', config: { value: name } })), edges: [] });
const routeWhere = async (here, rows) => {
  const d = door({ [HOME]: await store(rows) }, { here });
  const run = await route(d, change('main-line', 'repository_main_line'));
  assert.equal(run.status, 'completed', run.error_message);
  return d;
};

test('the publish case: the computer that has the publish tool starts it, the one that does not tells nothing', async () => {
  const rows = [[PUBLISH, [landed], toolSteps('tool:publish-engine-tools-to-the-workshop', 'tool:run-sql-in-my-database')]];
  const mac = await routeWhere({}, rows);
  assert.deepEqual(byKind(mac, 'workflow-chosen-from-rows'), [PUBLISH]);
  assert.deepEqual(mac.listed, ['tool:publish-engine-tools-to-the-workshop'], 'its first tool step is the one asked');
  const elestio = await routeWhere({ 'tool:publish-engine-tools-to-the-workshop': 'unknown' }, rows);
  assert.deepEqual(byKind(elestio, 'workflow-chosen-from-rows'), [], 'unknown here: nothing told, the router run still completes');
});

test('five more shapes: listed but not runnable, no tool step, a later first tool, two rows of which one runs, and the same change told on two computers', async () => {
  const one = [[PUBLISH, [landed], toolSteps('tool:publish-engine-tools-to-the-workshop')]];
  assert.deepEqual(byKind(await routeWhere({ 'tool:publish-engine-tools-to-the-workshop': false }, one), 'workflow-chosen-from-rows'), [], 'listed, runs_here false');
  const asksOnly = await routeWhere({}, [[PUBLISH, [landed], toolSteps('a person answers')]]);
  assert.deepEqual(byKind(asksOnly, 'workflow-chosen-from-rows'), [PUBLISH], 'a row with no tool step runs anywhere');
  assert.deepEqual(asksOnly.listed, [], 'and nothing is asked of tools:list');
  const later = await routeWhere({ 'tool:mac-only': 'unknown' }, [[PUBLISH, [landed], toolSteps('first a value', 'tool:mac-only')]]);
  assert.deepEqual(later.listed, ['tool:mac-only'], 'the first tool step, not the first step');
  assert.deepEqual(byKind(later, 'workflow-chosen-from-rows'), []);
  const OTHER = 'workflow:note-the-landing';
  const both = await routeWhere({ 'tool:mac-only': 'unknown' }, [[PUBLISH, [landed], toolSteps('tool:mac-only')], [OTHER, [landed], toolSteps('tool:run-sql-in-my-database')]]);
  assert.deepEqual(byKind(both, 'workflow-chosen-from-rows'), [OTHER], 'only the row that runs here is started here');
  // Two computers that can both run it tell the same fact id: tool:run-a-workflow's claim (one-claim-per-due-occurrence) starts one.
  const [a, b] = [await routeWhere({}, one), await routeWhere({}, one)];
  const ids = d => d.told.filter(fact => fact.kind === 'workflow-chosen-from-rows').map(fact => fact.event_id);
  assert.deepEqual(ids(a), ids(b), 'one change and one row make one fact id on every computer, the key its claim is held under');
});
