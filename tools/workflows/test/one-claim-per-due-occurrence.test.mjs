// One due occurrence of a kept workflow runs once, whichever computers are told it: the a-workflow-was-chosen reader this
// card declares writes the run's wf_runs row with `claim` = recipe|occurrence key when a schedule picked it, in the same
// statement that reads the row, and wf_runs holds a claim once (wf's own table: claim text unique). The start that writes
// the claim first runs; another computer's start for the same occurrence inserts nothing, writes a let-go row naming both
// computers and the claim, and its reader answers `skip`, so its run ends skipped without a step. Dec 2 2026: the Mac and
// Elestio both write one runs database and both hear every kept schedule, so without a claim each due occurrence ran twice.
// The reader is read from the card, and the table from wf (tools/workflow-host/src/main.rs `CREATE`), so this tests their
// one copy each.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startStore } from '../../better-auth-official/test-fixtures/embedded-store.mjs';

const requirePg = createRequire(new URL('../../better-auth-official/package.json', import.meta.url));
const { Client } = requirePg('pg');

const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
const runner = card.records.map((record) => record.payload).find((row) => row.id === 'tool:run-a-workflow');
const chosen = runner.wakes.find((wake) => wake.id === 'a-workflow-was-chosen');
const reader = chosen.input.read_definition;
const wfSource = readFileSync(new URL('../../workflow-host/src/main.rs', import.meta.url), 'utf8');
const RUNS_TABLE = /const CREATE: &str = "(create table if not exists wf_runs [^"]+)";/.exec(wfSource)[1];

const RECIPE = 'workflow:sample-the-load';
const SCHEDULE = `schedule:${RECIPE}:every-five-minutes`;
let store;
before(async () => { store = await startStore(); });
after(async () => { await store?.stop(); });

async function fixture(t) {
  const connectionString = await store.database();
  const clients = [];
  const open = async () => {
    const client = new Client({ connectionString });
    await client.connect();
    clients.push(client);
    return client;
  };
  t.after(async () => { await Promise.all(clients.map((client) => client.end())); });
  const main = await open();
  await main.query(RUNS_TABLE);
  await main.query('CREATE TABLE workflow_recipes (recipe text PRIMARY KEY, definition jsonb, kept_at timestamptz DEFAULT now(), wakes jsonb, fires_when jsonb, flags jsonb)');
  await main.query('INSERT INTO workflow_recipes (recipe, definition, wakes) VALUES ($1, $2, $3)', [RECIPE,
    { id: RECIPE, steps: [{ id: 'measure', kind: 'ask' }] },
    JSON.stringify([{ id: 'every-five-minutes', on: { fact: { kind: 'due-time', match: { schedule_id: SCHEDULE } } }, switched_on: true }])]);
  return { main, open };
}

// The reader's ask as wf woken makes it (workflow-component `reader_ask`): its params, each `with` path read from the run.
function ask({ run, computer, factId, pickedBy = SCHEDULE, condition = null }) {
  const params = structuredClone(reader.input.params);
  const at = { 'params.0': RECIPE, 'params.1': run, 'params.3': pickedBy, 'params.4': condition, 'params.5': computer, 'params.6': factId };
  for (const [to, value] of Object.entries(at)) params[Number(to.slice('params.'.length))] = value;
  return { text: reader.input.sql, values: params };
}
const rowsOf = async (client) => (await client.query('SELECT run_id, computer, status, claim, failed FROM wf_runs ORDER BY run_id')).rows;

test('the card names the source its woken runs read hand-back steps from, and the reader names no person\'s database', () => {
  assert.deepEqual(runner.invoke.source_tree, { env: 'WF_WORKSHOP_PLACE' });
  assert.deepEqual(chosen.needs_input, ['this_computer'], 'a switch gives the computer, or is refused; the store is the fact\'s');
  assert.equal(reader.with['params.5'], 'input.this_computer');
  assert.deepEqual(reader.with.database, ['input.fact.database', 'input.fact.input.kept_in.database', 'input.fact.kept_in.database'],
    'the owner is explicitly named by the fact, including a due starter\'s kept_in; never a switch or another owner\'s default');
  assert.equal(reader.input_at, 'rows.0.input', 'the run takes its condition\'s input from the row, never from the fact');
  assert.deepEqual(reader.needs, ['database', 'params.5']);
  assert.equal(reader.input.database, undefined);
  assert.doesNotMatch(JSON.stringify(chosen), /_for_who_|f596fa00/, 'no database name and no computer of anyone\'s in the shared card');
});

test('two computers told one due occurrence at once: one runs it, the other lets it go in words naming both', async (t) => {
  const { main, open } = await fixture(t);
  const [mac, server] = [await open(), await open()];
  // The two starts overlap: the first has written its claim and not committed when the second asks, so the second's insert
  // waits on the first's claim, and finds it taken once the first commits.
  await Promise.all([mac.query('BEGIN'), server.query('BEGIN')]);
  const macRows = (await mac.query(ask({ run: 'run-mac', computer: 'mac', factId: 'due-1' }))).rows;
  let answered = false;
  const second = server.query(ask({ run: 'run-server', computer: 'server', factId: 'due-1' })).then((result) => { answered = true; return result; });
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(answered, false, 'the second start waits on the first one\'s claim');
  await mac.query('COMMIT');
  const serverRows = (await second).rows;
  await server.query('COMMIT');
  assert.equal(macRows[0].skip, null, 'the first claim runs');
  assert.match(serverRows[0].skip, /^let go: .+ claimed workflow:sample-the-load\|due-1 first, so server did not run it$/);
  const rows = await rowsOf(main);
  assert.deepEqual(rows.map((row) => [row.run_id, row.computer, row.status, row.claim]), [
    ['run-mac', 'mac', 'started', `${RECIPE}|due-1`],
    ['run-server', 'server', 'let-go', null],
  ]);
  assert.match(rows[1].failed.why, /^let go: .+ claimed workflow:sample-the-load\|due-1 first, so server did not run it$/);
});

test('a claim taken before this start names the computer that holds it', async (t) => {
  const { main, open } = await fixture(t);
  const server = await open();
  await main.query(ask({ run: 'run-mac', computer: 'mac', factId: 'due-2' }));
  const { rows } = await server.query(ask({ run: 'run-server', computer: 'server', factId: 'due-2' }));
  assert.equal(rows[0].skip, `let go: mac claimed ${RECIPE}|due-2 first, so server did not run it`);
  assert.equal((await rowsOf(main)).find((row) => row.run_id === 'run-server').status, 'let-go');
});

test('many computers told one occurrence at once: exactly one holds it', async (t) => {
  const { main, open } = await fixture(t);
  const computers = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(async (name) => ({ name, client: await open() })));
  const answers = await Promise.all(computers.map(({ name, client }) => client.query(ask({ run: `run-${name}`, computer: name, factId: 'due-3' }))));
  assert.equal(answers.filter(({ rows }) => rows[0].skip === null).length, 1);
  const rows = await rowsOf(main);
  assert.equal(rows.filter((row) => row.claim === `${RECIPE}|due-3`).length, 1);
  assert.equal(rows.filter((row) => row.status === 'let-go').length, 4);
});

test('the same computer asked again for its own claim runs it; another occurrence claims nothing of it; one row change told on two computers starts once', async (t) => {
  const { main } = await fixture(t);
  await main.query(ask({ run: 'run-1', computer: 'mac', factId: 'due-4' }));
  const again = (await main.query(ask({ run: 'run-1-again', computer: 'mac', factId: 'due-4' }))).rows;
  assert.equal(again[0].skip, null, 'a run made again on the computer that holds the claim goes on');
  const next = (await main.query(ask({ run: 'run-2', computer: 'mac', factId: 'due-5' }))).rows;
  assert.equal(next[0].skip, null);
  // Dec 3 2026: one landing's change was routed on the Mac and on Elestio, and each started the publish run. The fact id
  // (change key, workflow and condition) is the same on every computer, so the claim keyed by it lets one start.
  const told = [];
  for (const run of ['run-3', 'run-4']) {
    told.push((await main.query(ask({ run, computer: run, factId: 'change-1:workflow:x:on', pickedBy: null, condition: null }))).rows[0]);
  }
  assert.equal(told[0].skip, null, 'the first computer told the change starts it');
  assert.match(told[1].skip, /run-3 claimed .* first, so run-4 did not run it/, 'the second lets it go, naming the holder');
  const rows = await rowsOf(main);
  assert.deepEqual(rows.map((row) => [row.run_id, row.status, row.claim]), [
    ['run-1', 'started', `${RECIPE}|due-4`], ['run-1-again', 'started', null], ['run-2', 'started', `${RECIPE}|due-5`],
    ['run-3', 'started', `${RECIPE}|change-1:workflow:x:on`], ['run-4', 'let-go', null],
  ]);
});

test('a row a condition chose is read with that condition\'s input, and a schedule\'s start with none', async (t) => {
  const { main } = await fixture(t);
  await main.query('UPDATE workflow_recipes SET fires_when = $2 WHERE recipe = $1', [RECIPE,
    JSON.stringify([{ label: 'a payment is added', state: 'On', input: { start_at: 'measure', limit: 3 } }, { label: 'another', state: 'On', input: { start_at: 'other' } }])]);
  const chosenBy = (await main.query(ask({ run: 'run-row', computer: 'mac', factId: 'change-1', pickedBy: null, condition: 'a payment is added' }))).rows;
  assert.deepEqual(chosenBy[0].input, { start_at: 'measure', limit: 3 }, 'the input of the condition that chose it');
  assert.equal(chosenBy[0].skip, null);
  const scheduled = (await main.query(ask({ run: 'run-due', computer: 'mac', factId: 'due-9' }))).rows;
  assert.equal(scheduled[0].input, null, 'a start no condition chose reads no condition input');
});

// A workflow whose steps run only on one computer names it in its row's flags.runs_on, and every other computer's start
// ends skipped naming it, holding no claim (Dec 3 2026: workflow:move-places-after-a-workshop-landing's steps are programs
// on the Mac; Elestio's router chose it too, and workflow:publish-engine-tools-to-the-workshop failed there 9 times).
test('a row that names the computer it runs on starts only there, and a start skipped elsewhere holds no claim', async (t) => {
  const { main } = await fixture(t);
  const runsOn = (flags) => main.query('UPDATE workflow_recipes SET flags = $2 WHERE recipe = $1', [RECIPE, flags === undefined ? null : JSON.stringify(flags)]);
  const start = async (run, computer, factId) => (await main.query(ask({ run, computer, factId, pickedBy: null }))).rows[0].skip;
  await runsOn({ runs_on: 'mac', state: 'On' });
  assert.equal(await start('elsewhere-first', 'server', 'change-1'), "it runs only on mac (its row's flags.runs_on), not on server", 'another computer told it first: skipped by name');
  assert.equal(await start('named-after', 'mac', 'change-1'), null, 'the named computer still starts the same change: the skip held no claim');
  assert.equal(await start('named-first', 'mac', 'change-2'), null, 'the named computer first');
  assert.match(await start('elsewhere-after', 'server', 'change-2'), /^it runs only on mac/, 'and another after it is skipped by the same rule, not let go');
  await runsOn({ runs_on: '', state: 'On' });
  assert.equal(await start('empty-name', 'server', 'change-3'), null, 'an empty runs_on names no computer: it runs anywhere');
  await runsOn(['runs_on']);
  assert.equal(await start('flags-not-an-object', 'server', 'change-4'), null, 'flags that are not an object name no computer');
  await runsOn(undefined);
  assert.equal(await start('no-flags', 'server', 'change-5'), null, 'a row with no flags runs wherever it is chosen, as before');
  const rows = await rowsOf(main);
  assert.deepEqual(rows.map((row) => [row.run_id, row.computer, row.status, row.claim]), [
    ['elsewhere-after', 'server', 'skipped', null], ['elsewhere-first', 'server', 'skipped', null],
    ['empty-name', 'server', 'started', `${RECIPE}|change-3`], ['flags-not-an-object', 'server', 'started', `${RECIPE}|change-4`],
    ['named-after', 'mac', 'started', `${RECIPE}|change-1`], ['named-first', 'mac', 'started', `${RECIPE}|change-2`],
    ['no-flags', 'server', 'started', `${RECIPE}|change-5`],
  ]);
});
