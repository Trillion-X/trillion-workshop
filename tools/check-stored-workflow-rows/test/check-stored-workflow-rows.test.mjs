// tools/check-stored-workflow-rows/test/check-stored-workflow-rows.test.mjs
//
// The checker judged by the engine's own `wf check` (trillion-rust tools/workflow-host), over made-up rows and a stand-in
// for the person's command (fake-op.mjs). It needs git, and one wf that has `check`: the program WF_CHECK_PROGRAM names, else the
// wf built beside the trillion-rust checkout. Without one the tests that judge say so and are skipped.
// The step-answer-path tests read the cards of fixed Workshop commits from this repository's git objects:
//   0c993e81f (Nov 29 2026): the cards after trillion-rust 1a43f43d0.
//   d6fab9c1c (Nov 28 2026): the cards before operator-local bindings.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkStoredRows as checkWithHome, operationCommand } from '../do-work/check-stored-workflow-rows.mjs';
import { definitionsOf, listPlaces, operation } from '../do-work/read-stored-rows.mjs';

const here = dirname(fileURLToPath(import.meta.url));
// This computer's command that runs one engine operation, as its run-sql settings name it (engine_operation_command; never an
// input, never an environment variable), in a home of the test's own.
const OP = [process.execPath, join(here, 'fake-op.mjs'), 'run-an-engine-operation'];
const HOME = mkdtempSync(join(tmpdir(), 'stored-rows-home-'));
mkdirSync(join(HOME, '.config', 'run-sql-in-my-database'), { recursive: true });
writeFileSync(join(HOME, '.config', 'run-sql-in-my-database', 'settings.json'), JSON.stringify({ engine_operation_command: OP }));
const checkStoredRows = input => checkWithHome(input, HOME);

test('the op command is the run-sql settings\' engine_operation_command; no setting is refused by name, and the old variable names nothing', () => {
  assert.deepEqual(operationCommand(HOME), OP);
  const none = mkdtempSync(join(tmpdir(), 'stored-rows-none-'));
  process.env.ENGINE_OPERATION_COMMAND = JSON.stringify(OP);
  try {
    assert.throws(() => operationCommand(none), /name no engine_operation_command/);
  } finally { delete process.env.ENGINE_OPERATION_COMMAND; }
});
const repo = execFileSync('git', ['-C', here, 'rev-parse', '--show-toplevel']).toString().trim();
const NOW = '0c993e81f396675212097f6a733242d9517e8808';
const BEFORE_LOCALS = 'd6fab9c1caf6eb74246b48f31792c5b9affb6b4e';
const full = commit => execFileSync('git', ['-C', repo, 'rev-parse', commit]).toString().trim();
const keep = mkdtempSync(join(tmpdir(), 'stored-rows-keep-'));

// The wf this computer runs (installed at ~/.local/bin/wf, trillion-rust tools/workflow-host/build-wf.sh), else WF_CHECK_PROGRAM.
const WF = process.env.WF_CHECK_PROGRAM ?? join(homedir(), '.local', 'bin', 'wf');
const GOOD = { id: 'w', name: 'w', kind: 'workflow', is_active: true, version: 1, steps: [{ id: 'b', kind: 'return', config: { value: 1 } }], edges: [] };
/** Why no test that judges can run, or false when WF answers `check` in JSON. */
const noWf = (() => {
  if (!existsSync(WF)) return `no wf at ${WF}: set WF_CHECK_PROGRAM to a wf program that has \`check\``;
  const done = spawnSync(WF, ['check'], { input: JSON.stringify({ input: { definition: GOOD } }), encoding: 'utf8' });
  try { JSON.parse(done.stdout.trim().split('\n').pop()); return false; } catch { return `${WF} has no \`check\` (it answers: ${done.stdout.slice(0, 60).trim()})`; }
})();
const wfTest = (name, work) => test(name, { skip: noWf }, work);

const judge = (rows, labels = { now: NOW }) => checkStoredRows({
  judge_with: Object.entries(labels).map(([label, commit]) => ({ label, wf: WF, repo, commit: full(commit) })),
  keep_folder: keep,
  rows,
});
/** A shell program that counts its starts in `log`, then is `wf`; two copies of it have one set of bytes. */
const counting = (name, log) => {
  const path = join(keep, name);
  writeFileSync(path, `#!/bin/sh\necho started >> ${log}\nexec ${WF} "$@"\n`, { mode: 0o755 });
  return path;
};

const step = (id, config = {}) => ({ id, kind: 'return', config: { value: config } });
const edge = (from, to, kind = 'always') => ({ from, to, kind });
// The shape of workflow:send-the-link-to-each-keyword-commenter: a loop whose body is the used workflow #each.
const sender = body => ({
  steps: [{ id: 'each', kind: 'loop', config: { definition_id: 'workflow:send#each', items: [] } }],
  uses: [{ id: 'workflow:send#each', kind: 'action', name: 'one', steps: [step('make'), step('send'), step('mark')], edges: body }],
});
const V16 = sender([edge('make', 'send'), edge('send', 'mark'), edge('send', 'mark', 'on_failure')]);
const V17 = sender([edge('make', 'send'), edge('send', 'mark')]);
const local = { $kind: 'binding', select: { from: 'literal', value: [{ id: 'alpha' }] },
  transform: [{ op: 'op:core.map_to_nodes', args: { template: { item: { $kind: 'binding', select: { from: 'vars', key: '$item' } } } } }] };

wfTest('the v16 shape is refused naming send to mark; the v17 shape passes', async () => {
  const answer = await judge([{ place: 'v16', recipe: 'workflow:send', definition: V16 }, { place: 'v17', recipe: 'workflow:send', definition: V17 }]);
  const [v16, v17] = answer.rows;
  assert.equal(v16.pass, false);
  assert.equal(v16.fails.now[0].workflow, 'workflow:send#each');
  assert.match(v16.fails.now[0].said, /Two edges join step 'send' to step 'mark'/);
  assert.equal(v17.pass, true);
  assert.deepEqual(answer.failing.map(row => row.place), ['v16']);
});

wfTest('a walk that fails at a step, or waits, is not a refusal of the definition', async () => {
  const answer = await judge([
    { place: 'fails', recipe: 'workflow:fails', definition: { steps: [{ id: 'a', kind: 'fail', config: { error: 'x' } }] } },
    { place: 'waits', recipe: 'workflow:waits', definition: { steps: [{ id: 'a', kind: 'ask', config: { name: 'tool:x', input: {} } }] } },
  ]);
  assert.deepEqual(answer.rows.map(row => row.pass), [true, true]);
});

wfTest('two labels naming one wf\'s bytes are judged once, and both are named', async () => {
  const log = join(keep, 'starts.log');
  const first = counting('wf-one.sh', log);
  const second = counting('wf-two.sh', log);
  const answer = await checkStoredRows({ judge_with: [{ label: 'one', wf: first }, { label: 'two', wf: second }], keep_folder: join(keep, 'once'),
    rows: [{ recipe: 'workflow:send', definition: V16 }] });
  assert.equal(answer.judged_by[0].wf_blake3, answer.judged_by[1].wf_blake3);
  assert.deepEqual(answer.judged_by.map(entry => entry.wf), [{ path: first }, { path: second }]);
  // The row is started once and its one used workflow once: two starts, not four.
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2);
  assert.deepEqual(Object.keys(answer.rows[0].fails).sort(), ['one', 'two']);
});

test('a wf built from a commit is read where its build is kept, never built again', async () => {
  const commit = 'a'.repeat(40);
  const home = join(keep, 'built', 'wf', commit, 'target', 'release');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'wf'), '#!/bin/sh\ncat > /dev/null\necho \'{"ok":true}\'\n', { mode: 0o755 });
  const answer = await checkStoredRows({ judge_with: [{ label: 'built', wf: { repo: '/no/such/repository', commit } }], keep_folder: join(keep, 'built'),
    rows: [{ recipe: 'workflow:fixed', definition: V17 }] });
  assert.deepEqual(answer.judged_by[0].wf, { commit });
  assert.equal(answer.passing, 1);
});

test('a wf is named by an absolute path or by a repository with a commit or a ref, and must be there', async () => {
  const check = wf => checkStoredRows({ judge_with: [{ label: 'x', wf }], keep_folder: keep, rows: [{ recipe: 'workflow:fixed', definition: V17 }] });
  await assert.rejects(check('wf'), /absolute path/);
  await assert.rejects(check(join(keep, 'no-such-wf')), /is not a file/);
  await assert.rejects(check({ repo: repo }), /commit or a ref/);
  await assert.rejects(check({ repo: 'relative', commit: 'a'.repeat(40) }), /absolute folder/);
  await assert.rejects(check({ repo, commit: 'abc' }), /full commit id/);
  await assert.rejects(check(7), /names a wf program/);
});

wfTest('a used workflow inside a used workflow is started and judged too', async () => {
  const inner = { id: 'workflow:deep', kind: 'action', name: 'deep', steps: [step('a'), step('b')], edges: [edge('a', 'b'), edge('a', 'b', 'on_failure')] };
  const middle = { id: 'workflow:middle', kind: 'action', name: 'middle', steps: [step('x')], uses: [inner] };
  const answer = await judge([{ recipe: 'workflow:top', definition: { steps: [step('only')], uses: [middle] } }]);
  assert.deepEqual(answer.rows[0].fails.now.map(refusal => refusal.workflow), ['workflow:deep']);
});

wfTest('top-level edges are judged on the row itself', async () => {
  const answer = await judge([{ recipe: 'workflow:flat', definition: { steps: [step('a'), step('b')], edges: [edge('a', 'b'), edge('a', 'b', 'on_failure')] } }]);
  assert.equal(answer.rows[0].fails.now[0].workflow, 'workflow:flat');
  assert.match(answer.rows[0].fails.now[0].said, /Two edges join step 'a' to step 'b'/);
});

wfTest('a definition that is not JSON, not an object, or does not decode is refused in the engine\'s words', async () => {
  const answer = await judge([
    { place: 'text', recipe: 'workflow:text', definition: '{"steps": [' },
    { place: 'null', recipe: 'workflow:null', definition: null },
    { place: 'list', recipe: 'workflow:list', definition: [step('a')] },
    { place: 'no-id', recipe: 'workflow:no-id', definition: { steps: [step('a')], uses: [{ steps: [step('b')] }] } },
  ]);
  for (const row of answer.rows.slice(0, 3)) assert.match(row.fails.now[0].said, /the run carries no definition/, row.place);
  assert.match(answer.rows[3].fails.now[0].said, /does not decode: missing field `id`/);
});

wfTest('rows are read through every computer\'s pin, one place per database, and fetched once per md5', async () => {
  const world = join(keep, 'world.json');
  const log = join(keep, 'calls.jsonl');
  const text = value => JSON.stringify(value);
  writeFileSync(world, JSON.stringify({
    computers: { mac: ['a-limited-connection', 'shared-connection', 'empty-connection'], box: ['shared-connection', 'only-on-box-connection', 'refused-connection'] },
    limited: ['mac/a-limited-connection'],
    roads: { 'mac/a-limited-connection': 'one/shared', 'mac/shared-connection': 'one/shared', 'box/shared-connection': 'one/shared', 'mac/empty-connection': 'one/empty',
      'box/only-on-box-connection': 'two/only_on_box', 'box/refused-connection': 'two/refused' },
    databases: {
      'one/shared': { rows: [{ recipe: 'workflow:send', text: text(V16) }, { recipe: 'workflow:fixed', text: text(V17) }] },
      'one/empty': { no_table: true },
      'two/only_on_box': { rows: [{ recipe: 'workflow:fixed-copy', text: text(V17) }, { recipe: 'workflow:broken', text: '{"steps": [' },
        { recipe: 'workflow:fixed-while-read', text: text({ ...V16, version: 3 }), then_text: text({ ...V17, version: 2 }) }] },
      'two/refused': { refused: 'password authentication failed' },
    },
  }));
  process.env.FAKE_OP_WORLD = world;
  process.env.FAKE_OP_LOG = log;
  const input = { computers: [{ pin: 'mac' }, { pin: 'box' }],
    judge_with: [{ label: 'now', wf: WF }], keep_folder: join(keep, 'read') };
  const first = await checkStoredRows(input);
  // The place's rows come from the first road that may read the table; the limited login stays listed after it.
  assert.deepEqual(first.places.map(place => [place.place, place.rows, place.failing, place.roads.map(road => `${road.pin}/${road.credential}`)]), [
    ['one:5432/shared', 2, 1, ['mac/shared-connection', 'mac/a-limited-connection', 'box/shared-connection']],
    ['one:5432/empty', 0, 0, ['mac/empty-connection']],
    ['two:5432/only_on_box', 3, 1, ['box/only-on-box-connection']]]);
  // The row that changed after its listing is read again by its recipe and judged as it is now.
  const changed = first.rows.find(row => row.recipe === 'workflow:fixed-while-read');
  assert.deepEqual([changed.pass, changed.md5], [true, createHash('md5').update(text({ ...V17, version: 2 })).digest('hex')]);
  assert.match(first.places[1].no_rows, /workflow_recipes" does not exist/);
  assert.deepEqual(first.unread, [{ pin: 'box', credential: 'refused-connection', said: 'password authentication failed' }]);
  assert.deepEqual(first.failing.map(row => row.recipe), ['workflow:send', 'workflow:broken']);
  const fetches = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(call => call.method === 'tools:run' && call.input.input.statements[0].sql.startsWith('select md5'));
  // Two fetches by md5 for the rows as listed, one more for the row that changed while it was read.
  assert.equal(fetches().length, 3);
  // Every call meets its computer by pin and only reads: each call is then rollback.
  for (const call of readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))) {
    assert.ok(call.pin);
    if (call.method === 'tools:run') assert.equal(call.input.input.then, 'rollback');
  }
  const second = await checkStoredRows(input);
  assert.equal(fetches().length, 3, 'a second run fetches no definition it keeps');
  assert.deepEqual(second.failing, first.failing);
  // With the kept roads, a run reads only the road of each place that held rows: no secrets:names, two listings.
  const before = readFileSync(log, 'utf8').trim().split('\n').length;
  const third = await checkStoredRows({ ...input, roads_kept_hours: 26 });
  const calls = readFileSync(log, 'utf8').trim().split('\n').slice(before).map(line => JSON.parse(line));
  // Each kept road gets its connect probe (select 1) and then its listing; the two computers are read together, so their calls arrive
  // in no fixed order.
  const probes = calls.filter(call => call.input.input?.statements?.[0]?.sql === 'select 1');
  assert.deepEqual(probes.map(call => `${call.pin} ${call.input.input.credential_name}`).sort(), ['box only-on-box-connection', 'mac shared-connection']);
  const listings = calls.filter(call => call.input.input?.statements?.[0]?.sql !== 'select 1');
  assert.deepEqual(listings.map(call => `${call.pin} ${call.method} ${call.input.input?.credential_name ?? ''}`).sort(), [
    'box tools:run only-on-box-connection', 'mac tools:run shared-connection']);
  assert.deepEqual(third.failing, first.failing);
});

wfTest('recipes reads, fetches and judges only the rows it names, the database filtering each page, and keeps no roads', async () => {
  // Dec 9 2026: a check of one stored row read all 15,576 rows (52 MB) of its database, and never answered inside its time limit.
  const world = join(keep, 'named-world.json');
  const log = join(keep, 'named-calls.jsonl');
  writeFileSync(world, JSON.stringify({
    computers: { mac: ['big-connection', 'other-connection'] },
    roads: { 'mac/big-connection': 'one/big', 'mac/other-connection': 'two/other' },
    databases: {
      'one/big': { rows: [{ recipe: 'workflow:send', text: JSON.stringify(V16) }, { recipe: 'workflow:fixed', text: JSON.stringify(V17) }, { recipe: 'workflow:other', text: JSON.stringify(V16) }] },
      'two/other': { rows: [{ recipe: 'workflow:elsewhere', text: JSON.stringify(V16) }] },
    },
  }));
  process.env.FAKE_OP_WORLD = world;
  process.env.FAKE_OP_LOG = log;
  const named = ['workflow:send', 'workflow:fixed'];
  const input = { computers: [{ pin: 'mac' }], judge_with: [{ label: 'now', wf: WF }], keep_folder: join(keep, 'named'), recipes: named };
  const answer = await checkStoredRows(input);
  assert.deepEqual(answer.rows.map(row => [row.recipe, row.pass]), [['workflow:fixed', true], ['workflow:send', false]]);
  assert.deepEqual(answer.places.map(place => [place.place, place.rows]), [['one:5432/big', 2], ['two:5432/other', 0]]);
  const statements = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(call => call.method === 'tools:run').flatMap(call => call.input.input.statements);
  const listings = statements.filter(statement => statement.sql.startsWith('with r as'));
  assert.ok(listings.length && listings.every(statement => JSON.stringify(statement.params[2]) === JSON.stringify(named)));
  const fetches = statements.filter(statement => statement.sql.startsWith('select md5'));
  assert.ok(fetches.length && fetches.every(statement => JSON.stringify(statement.params[1]) === JSON.stringify(named)));
  assert.equal(existsSync(join(keep, 'named', 'roads.json')), false, 'a read of named rows keeps no roads');
  await assert.rejects(checkStoredRows({ ...input, roads_kept_hours: 26 }), /cannot read or keep the roads/);
  await assert.rejects(checkStoredRows({ ...input, recipes: [] }), /recipes names at least one workflow row/);
});

wfTest('a definition longer than one page is read in parts by its md5, and a long row that changes while read is read again by its recipe', async () => {
  // Dec 3 2026: one 1,053,928-character row made a 6 MB page larger than one answer of the door (reply_too_large).
  const world = join(keep, 'long-world.json');
  const log = join(keep, 'long-calls.jsonl');
  const long = version => JSON.stringify({ ...V17, version, notes: 'x'.repeat(700 * 1024) });
  writeFileSync(world, JSON.stringify({
    computers: { mac: ['long-connection'] }, roads: { 'mac/long-connection': 'one/long' },
    databases: { 'one/long': { rows: [{ recipe: 'workflow:long', text: long(1) }, { recipe: 'workflow:short', text: JSON.stringify(V17) },
      { recipe: 'workflow:long-while-read', text: long(2), then_text: long(3) }] } },
  }));
  process.env.FAKE_OP_WORLD = world;
  process.env.FAKE_OP_LOG = log;
  const answer = await checkStoredRows({ computers: [{ pin: 'mac' }],
    judge_with: [{ label: 'now', wf: WF }], keep_folder: join(keep, 'long') });
  assert.deepEqual(answer.rows.map(row => [row.recipe, row.pass, row.md5]), [
    ['workflow:long', true, createHash('md5').update(long(1)).digest('hex')],
    ['workflow:long-while-read', true, createHash('md5').update(long(3)).digest('hex')],
    ['workflow:short', true, createHash('md5').update(JSON.stringify(V17)).digest('hex')]]);
  const statements = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(call => call.method === 'tools:run').flatMap(call => call.input.input.statements);
  // Every part asks at most 50,000 characters; no page asks for a text longer than 256 KiB.
  const parts = statements.filter(statement => statement.sql.startsWith('select substr'));
  assert.ok(parts.length >= 2 * Math.ceil(long(1).length / (50_000)), `${parts.length} parts`);
  assert.ok(parts.every(statement => statement.params[2] === 50_000));
  const pages = statements.filter(statement => statement.sql.startsWith('select md5'));
  assert.deepEqual(pages.map(statement => statement.params[0]), [[createHash('md5').update(JSON.stringify(V17)).digest('hex')]]);
});

wfTest('a workflow kept switched off is judged as it would be switched on, and says so', async () => {
  const off = { ...sender([edge('make', 'send'), edge('send', 'mark'), edge('send', 'mark', 'on_failure')]), is_active: false };
  off.uses[0].is_active = false;
  const answer = await judge([{ place: 'off', recipe: 'workflow:off', definition: off }, { place: 'off-fine', recipe: 'workflow:off-fine', definition: { ...V17, is_active: false } }]);
  assert.equal(answer.rows[0].switched_off, true);
  assert.match(answer.rows[0].fails.now[0].said, /Two edges join step 'send' to step 'mark'/);
  assert.deepEqual([answer.rows[1].pass, answer.rows[1].switched_off], [true, true]);
});

test('a call with no pin is refused before it starts', async () => {
  await assert.rejects(operation({ command: ['false'], pin: '', method: 'secrets:names', input: {} }), /names no pin/);
});

test('a wf that gives no judgement stops the check; no row is read as passing', async () => {
  const fake = join(keep, 'no-judgement.sh');
  writeFileSync(fake, '#!/bin/sh\necho not json\nexit 3\n', { mode: 0o755 });
  await assert.rejects(checkStoredRows({ judge_with: [{ label: 'now', wf: fake }], keep_folder: join(keep, 'fake'),
    rows: [{ recipe: 'workflow:fixed', definition: V17 }] }), /wf check answered no JSON/);
  const exits = join(keep, 'exits.sh');
  writeFileSync(exits, '#!/bin/sh\necho \'{"what":1}\'\nexit 2\n', { mode: 0o755 });
  await assert.rejects(checkStoredRows({ judge_with: [{ label: 'now', wf: exits }], keep_folder: join(keep, 'exits'),
    rows: [{ recipe: 'workflow:fixed', definition: V17 }] }), /ended 2 with no judgement/);
});

wfTest('the database save triggers: each row is saved again as a new row, refusals keep the database\'s words, nothing is committed', async () => {
  const world = join(keep, 'save-world.json');
  const log = join(keep, 'save-calls.jsonl');
  writeFileSync(world, JSON.stringify({
    computers: { mac: ['writes-connection', 'reads-only-connection'], box: ['no-insert-connection'] },
    no_insert: ['mac/reads-only-connection', 'box/no-insert-connection'],
    roads: { 'mac/writes-connection': 'one/writes', 'mac/reads-only-connection': 'one/also-reads-only', 'box/no-insert-connection': 'one/also-reads-only' },
    databases: {
      'one/writes': { rows: [{ recipe: 'workflow:fine', text: JSON.stringify(V17) }, { recipe: 'workflow:words', text: JSON.stringify(V17) }, { recipe: 'workflow:twin', text: JSON.stringify(V17) }],
        save_refuses: { 'workflow:words': 'puts words out without the owner\'s voice step: step send sends words' }, duplicate_copy: 'workflow:twin' },
      'one/also-reads-only': { rows: [{ recipe: 'workflow:fine', text: JSON.stringify(V17) }] },
    },
  }));
  process.env.FAKE_OP_WORLD = world;
  process.env.FAKE_OP_LOG = log;
  const answer = await checkStoredRows({ computers: [{ pin: 'mac' }, { pin: 'box' }],
    judge_with: [{ label: 'now', wf: WF }], keep_folder: join(keep, 'save-read'), save_triggers: true });
  const writes = answer.places.find(place => place.database === 'writes');
  const readsOnly = answer.places.find(place => place.database === 'also-reads-only');
  // The refused row fails under the database's label, in its words, with the copy's name put back to the row's.
  assert.deepEqual(answer.failing.map(row => row.recipe), ['workflow:words']);
  assert.deepEqual(answer.failing[0].fails, { 'the database save triggers': [{ workflow: 'workflow:words',
    said: 'Not saved: workflow:words puts words out without the owner\'s voice step: step send sends words' }] });
  assert.deepEqual([writes.save_triggers.judged, writes.save_triggers.refused, writes.save_triggers.road.credential], [3, 1, 'writes-connection']);
  // A copy refused for its own unique key is no judgement of the row.
  assert.deepEqual(writes.save_triggers.unjudged.map(row => row.recipe), ['workflow:twin']);
  // A place no road may insert into judges nothing and says why for each road; its rows are not read as passing the triggers.
  assert.equal(readsOnly.save_triggers.judged, 0);
  assert.equal(readsOnly.save_triggers.not_judged.length, 2);
  assert.match(readsOnly.save_triggers.not_judged[0], /permission denied/);
  // Every call, the saves too, ends in a rollback.
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(call => call.method === 'tools:run');
  assert.ok(calls.some(call => call.input.input.statements[0].sql.startsWith('insert into workflow_recipes')));
  for (const call of calls) assert.equal(call.input.input.then, 'rollback');
});

test('save_triggers takes the rows a database holds, not given rows', async () => {
  await assert.rejects(judgeSaving(), /takes no rows/);
});
const judgeSaving = () => checkStoredRows({ judge_with: [{ label: 'now', wf: '/bin/sh' }], keep_folder: keep, save_triggers: true,
  rows: [{ recipe: 'workflow:fixed', definition: V17 }] });

// The third judge: every read of a step's answer against the output_schema of the card of the tool that step asks, read
// from the judged commit's own cards. tool:choose-the-workflows-that-fire's card (0c993e81f) puts `chosen` at the top.
const CHOOSE = 'tool:choose-the-workflows-that-fire';
const reads = (path, extra = {}) => ({ $kind: 'binding', select: { from: 'steps', key: 'choose', path }, ...extra });
const router = (path, extra) => ({
  steps: [{ id: 'choose', kind: 'ask', config: { name: CHOOSE, input: {} } },
    { id: 'start-each', kind: 'loop', config: { definition_id: 'workflow:r#one', item_var: 'chosen', source: reads(path, extra) } }],
  edges: [edge('choose', 'start-each')],
  uses: [{ id: 'workflow:r#one', kind: 'workflow', name: 'one', steps: [step('tell')] }],
});

wfTest('step answer paths: a read the asked tool\'s card does not hold fails, naming the step, the tool and the segment', async () => {
  const answer = await checkStoredRows({ judge_with: [{ label: 'now', wf: WF, repo, commit: full(NOW) }], keep_folder: keep, answer_paths: true, rows: [
    { place: 'old-shape', recipe: 'workflow:r', definition: router('output.result.chosen') },
    { place: 'card-shape', recipe: 'workflow:r', definition: router('output.chosen') },
    { place: 'item', recipe: 'workflow:r', definition: router('output.chosen.0.workflow') },
    { place: 'expected-absent', recipe: 'workflow:r', definition: router('output.result.chosen', { omit_if_missing: true }) },
    { place: 'no-card', recipe: 'workflow:r', definition: { ...router('output.result.chosen'), steps: [{ id: 'choose', kind: 'ask', config: { name: 'tool:no-such-tool' } }, router('x').steps[1]] } },
  ] });
  const byPlace = Object.fromEntries(answer.rows.map(row => [row.place, row]));
  assert.deepEqual(answer.failing.map(row => row.place), ['old-shape']);
  assert.deepEqual(byPlace['old-shape'].fails, { 'the step answer paths': [{ workflow: 'workflow:r',
    said: `step 'start-each' reads steps.choose.output.result.chosen, and ${CHOOSE}'s card has no 'result' there (its output_schema)` }] });
  for (const place of ['card-shape', 'item', 'expected-absent', 'no-card']) assert.equal(byPlace[place].pass, true, place);
});

wfTest('step answer paths: a used workflow reading its caller\'s step is judged, and two judges label by name', async () => {
  const inner = router('output.chosen');
  inner.uses[0].steps = [{ id: 'tell', kind: 'return', config: { value: reads('output.result.chosen') } }];
  const answer = await checkStoredRows({ judge_with: [{ label: 'now', wf: WF, repo, commit: full(NOW) }, { label: 'placed', wf: WF, repo, commit: full(BEFORE_LOCALS) }],
    keep_folder: keep, answer_paths: true, rows: [{ recipe: 'workflow:r', definition: inner }] });
  const fails = answer.rows[0].fails;
  assert.deepEqual(Object.keys(fails).sort(), ['the step answer paths at now', 'the step answer paths at placed']);
  assert.equal(fails['the step answer paths at now'][0].workflow, 'workflow:r#one');
});

wfTest('switch inputs: each switched-on wake\'s inline definition is read on every computer, page by page, and judged as it runs', async () => {
  const world = join(keep, 'switch-world.json');
  const log = join(keep, 'switch-calls.jsonl');
  const wake = (id, on, definition) => ({ tool: 'tool:run-a-workflow', id, switched_on: on, input: definition === undefined ? { recipe: 'workflow:x' } : { definition } });
  writeFileSync(world, JSON.stringify({
    computers: { box: [], mac: [] }, roads: {}, databases: {},
    switches: {
      box: [wake('reads-a-row', true), wake('a-thing-showed-up/rows-elestio', true, router('output.result.chosen')), wake('was-on', false, router('output.result.chosen')),
        wake('fixed', true, router('output.chosen'))],
      mac: [wake('an-app-asked/rows', true, router('output.chosen'))],
    },
  }));
  process.env.FAKE_OP_WORLD = world;
  process.env.FAKE_OP_LOG = log;
  const answer = await checkStoredRows({ computers: [{ pin: 'box' }, { pin: 'mac' }, { pin: 'gone' }],
    judge_with: [{ label: 'now', wf: WF, repo, commit: NOW }], keep_folder: join(keep, 'switch-read'), switch_inputs: true, answer_paths: true });
  assert.equal(answer.switch_inputs, 3);
  assert.deepEqual(answer.failing.map(row => [row.place, row.recipe]), [['switch:box', 'tool:run-a-workflow a-thing-showed-up/rows-elestio']]);
  assert.deepEqual(Object.keys(answer.failing[0].fails), ['the step answer paths']);
  // A computer whose wakes could not be read is named, never read as holding none.
  assert.ok(answer.unread.some(entry => entry.pin === 'gone' && /switch inputs/.test(entry.said)));
  const lists = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(call => call.method === 'wake:list');
  assert.deepEqual(lists.filter(call => call.pin === 'box').map(call => call.input.after ?? null), [null, '2']);
});

test('switch_inputs reads the wakes of computers, not given rows', async () => {
  await assert.rejects(checkStoredRows({ judge_with: [{ label: 'now', wf: '/bin/sh' }], keep_folder: keep, switch_inputs: true,
    rows: [{ recipe: 'workflow:fixed', definition: V17 }] }), /takes no rows/);
});

wfTest('judge_with reads a placed copy\'s HEAD when it runs, and records a computer it cannot read as unknown', async () => {
  const place = mkdtempSync(join(tmpdir(), 'place-'));
  execFileSync('git', ['init', '-q', place]);
  writeFileSync(join(place, '.git', 'objects', 'info', 'alternates'), `${join(repo, '.git', 'objects')}\n`);
  execFileSync('git', ['-C', place, 'update-ref', 'HEAD', full(NOW)]);
  const answer = await checkStoredRows({ judge_with: [{ label: 'mac', wf: WF, repo, place_folder: place }, { label: 'box', unknown: 'no readback' }],
    keep_folder: keep, rows: [{ recipe: 'workflow:fixed', definition: V17 }] });
  assert.equal(answer.judged_by[0].commit, full(NOW));
  assert.deepEqual(answer.judged_by[1], { label: 'box', placed_on: 'unknown (no readback)' });
  assert.equal(answer.passing, 1);
});

test('answer_paths reads the cards at a Workshop commit, so a judge naming none is refused', async () => {
  await assert.rejects(checkStoredRows({ judge_with: [{ label: 'now', wf: '/bin/sh' }], keep_folder: keep, answer_paths: true,
    rows: [{ recipe: 'workflow:fixed', definition: V17 }] }), /answer_paths reads the cards at a Workshop commit, and now names none/);
});

// Dec 2 2026, 11:40 PM CST: every read was refused as `reply_too_large`: 3,220 rows listed in one answer, 6 MB pages of
// definitions, and one definition of 1.2 MB as JSON. The stand-in refuses any statement whose rows pass reply_limit.
test('every answer stays under the reply limit: a long listing in keyset pages, many small rows, one row far over the limit', async () => {
  const world = join(keep, 'big-world.json');
  const log = join(keep, 'big-calls.jsonl');
  // Recipe names of 2,000 characters: a listing page holds about 140 of them, so 420 rows take three pages and more.
  const small = Array.from({ length: 420 }, (_, at) => ({ recipe: `workflow:small-${String(at).padStart(4, '0')}-${'n'.repeat(2000)}`, text: JSON.stringify({ ...V17, version: at }) }));
  // A definition whose JSON text is mostly escapes (quotes and newlines), four times the reply limit, so no slice length is a guess.
  const huge = JSON.stringify({ ...V17, steps: V17.steps, note: 'a "quoted"\nline\t'.repeat(60_000) });
  // A row whose wire size is just under what one fetch page holds, and one just over it.
  const fits = JSON.stringify({ ...V17, note: 'x'.repeat(299_000 - 80 - 2 - JSON.stringify({ ...V17, note: '' }).length) });
  const over = JSON.stringify({ ...V17, note: 'y'.repeat(300_000) });
  const rows = [...small, { recipe: 'workflow:fits', text: fits }, { recipe: 'workflow:huge', text: huge }, { recipe: 'workflow:over', text: over }];
  writeFileSync(world, JSON.stringify({ computers: { mac: ['big-connection'] }, roads: { 'mac/big-connection': 'one/big' }, databases: { 'one/big': { rows } }, reply_limit: 371_370 }));
  process.env.FAKE_OP_WORLD = world;
  process.env.FAKE_OP_LOG = log;
  const input = { computers: [{ pin: 'mac' }], judge_with: [{ label: 'now', wf: WF }], keep_folder: join(keep, 'big-read') };
  const { places, unread } = await listPlaces({ command: OP, computers: input.computers });
  assert.deepEqual(unread, []);
  assert.equal(places[0].rows.length, rows.length);
  const read = await definitionsOf({ command: OP, place: places[0], keep: input.keep_folder });
  assert.equal(read.length, rows.length);
  // Every row's text came back whole, byte for byte as the database holds it.
  const held = new Map(rows.map(row => [row.recipe, row.text]));
  for (const row of read) assert.equal(row.text, held.get(row.recipe), row.recipe);
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(call => call.method === 'tools:run');
  const sql = call => call.input.input.statements[0].sql;
  assert.ok(calls.filter(call => sql(call).startsWith('with r as')).length >= 3, 'the listing is read in pages');
  assert.ok(calls.filter(call => sql(call).startsWith('select substr')).length >= 2 * 4, 'a definition over the budget is read in slices');
});

const read = key => ({ $kind: 'binding', select: { from: 'steps', key, path: 'output' } });
const reading = edges => ({ steps: [step('a'), step('b'), { id: 'c', kind: 'return', config: { value: read('b') } }], edges });

wfTest('step order: a read of a step nothing orders before the reader fails under its own label, naming both steps', async () => {
  const answer = await checkStoredRows({ judge_with: [{ label: 'now', wf: WF, repo, commit: full(NOW) }], keep_folder: keep, step_order: true, rows: [
    { place: 'unordered', recipe: 'workflow:r', definition: reading([edge('a', 'b'), edge('a', 'c')]) },
    { place: 'chain', recipe: 'workflow:r', definition: reading([edge('a', 'b'), edge('b', 'c')]) },
  ] });
  assert.deepEqual(answer.failing.map(row => row.place), ['unordered']);
  assert.deepEqual(answer.failing[0].fails, { 'the step order': [{ workflow: 'workflow:r',
    said: "step 'c' reads steps.b, and no chain of edges puts 'b' before it: they may run in either order" }] });
  const without = await checkStoredRows({ judge_with: [{ label: 'now', wf: WF, repo, commit: full(NOW) }], keep_folder: keep, rows: [
    { place: 'unordered', recipe: 'workflow:r', definition: reading([edge('a', 'b'), edge('a', 'c')]) }] });
  assert.equal(without.failing.length, 0, 'the judge runs only when asked for');
});

test('an input that names the op command is refused by name before anything runs', async () => {
  await assert.rejects(checkStoredRows({ command: ['/bin/sh', '-c', 'anything'], computers: [{ pin: 'mac' }], judge_with: [], keep_folder: '/nonexistent' }),
    /command is not an input/);
});

// Dec 4 2026: the agency rows database was listed as two places, one reached from the Mac across the internet and one
// from Elestio's engine on its own network; every row was saved and fetched twice, and the Mac's road took 57 s a chunk.
test('two roads to one database of one server are one place, read by the quickest road; a road that cannot read the identifier is told apart by its address', async () => {
  const world = join(keep, 'two-roads-world.json');
  const log = join(keep, 'two-roads-calls.jsonl');
  writeFileSync(world, JSON.stringify({
    computers: { mac: ['db-connection', 'other-connection'], server: ['db-connection'] },
    roads: { 'mac/db-connection': 'one/db', 'server/db-connection': 'one/db', 'mac/other-connection': 'one/db' },
    addresses: { 'mac/db-connection': '203.0.113.7/32', 'server/db-connection': '10.0.0.1/32', 'mac/other-connection': '198.51.100.9/32' },
    no_server: ['mac/other-connection'],
    // The Mac's road answers after the server's has, more than twice as late: a fixed 4 s delay lost to process-start jitter at a
    // load of 40 (Dec 10 2026).
    answers_after: { 'mac/db-connection': 'server/db-connection' },
    databases: { 'one/db': { rows: [{ recipe: 'workflow:fixed', text: JSON.stringify(V17) }] } },
  }));
  process.env.FAKE_OP_WORLD = world;
  process.env.FAKE_OP_LOG = log;
  process.env.FAKE_OP_SINCE = String(Date.now());
  const { places, unread } = await listPlaces({ command: OP, computers: [{ pin: 'mac' }, { pin: 'server' }] });
  assert.deepEqual(unread, []);
  const one = places.filter(place => place.place.endsWith('/db') && place.roads.length === 2);
  assert.equal(one.length, 1, JSON.stringify(places));
  assert.equal(one[0].place, '10.0.0.1/32:5432/db', 'the quickest road names the place');
  assert.deepEqual(one[0].roads[0], { pin: 'server', credential: 'db-connection' });
  assert.equal(one[0].rows.length, 1);
  assert.equal(places.length, 2, 'the road with no identifier is its own place, by its address');
});

// A full listing saves its roads and the roads it could not read, named with their reasons (Dec 17 2026: the roads file was never
// written, so the 26-hour reuse never applied); the next check reads the kept roads only and still names the unreadable one.
test('a full listing saves its roads and the roads it could not read; the next check reads the kept roads and still names the unreadable one', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'roads-kept-'));
  const world = join(folder, 'world.json');
  writeFileSync(world, JSON.stringify({ computers: { mac: ['good-connection', 'refused-connection'] }, roads: { 'mac/good-connection': 'one/good' },
    databases: { 'one/good': { rows: [{ recipe: 'workflow:fixed', text: JSON.stringify(V17) }] } } }));
  process.env.FAKE_OP_WORLD = world;
  const input = { computers: [{ pin: 'mac' }], judge_with: [{ label: 'none', unknown: 'no wf in this test' }], keep_folder: join(folder, 'keep'), roads_kept_hours: 26 };
  process.env.FAKE_OP_LOG = join(folder, 'first.jsonl');
  const first = await checkStoredRows(input);
  assert.ok(first.unread.some(entry => entry.credential === 'refused-connection'), JSON.stringify(first.unread));
  const saved = JSON.parse(readFileSync(join(folder, 'keep', 'roads.json'), 'utf8'));
  assert.equal(saved.roads.length, 1);
  assert.deepEqual(saved.roads[0], { pin: 'mac', credential: 'good-connection' });
  assert.deepEqual(saved.unreached.map(entry => entry.credential), ['refused-connection']);
  process.env.FAKE_OP_LOG = join(folder, 'second.jsonl');
  const second = await checkStoredRows(input);
  const calls = readFileSync(join(folder, 'second.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls.some(call => call.method === 'secrets:names'), false, 'a check within the window lists no connections');
  assert.ok(second.unread.some(entry => entry.credential === 'refused-connection' && /no held connection/.test(entry.said)), JSON.stringify(second.unread));
  assert.equal(second.places.length, 1);
  assert.equal(second.places[0].rows, 1);
  // The saved roads are the same afterwards: a kept check does not renew the window (it saves nothing).
  assert.equal(JSON.parse(readFileSync(join(folder, 'keep', 'roads.json'), 'utf8')).at_ms, saved.at_ms);
});

// The connect probe: eight roads that cannot answer within the connect deadline are each named as not judged, and they all fail
// together in about one deadline, not one after another (serially they would take eight).
test('roads that cannot answer within the connect deadline are each named as not judged, and they fail together', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'connect-probe-'));
  const names = Array.from({ length: 8 }, (_, at) => `slow${at}-connection`);
  const world = join(folder, 'world.json');
  writeFileSync(world, JSON.stringify({ computers: { mac: names }, roads: Object.fromEntries(names.map(name => [`mac/${name}`, 'one/x'])),
    slow: Object.fromEntries(names.map(name => [`mac/${name}`, 3000])), databases: { 'one/x': { rows: [] } } }));
  process.env.FAKE_OP_WORLD = world;
  process.env.FAKE_OP_LOG = join(folder, 'calls.jsonl');
  const started = Date.now();
  const { places, unread } = await listPlaces({ command: OP, computers: [{ pin: 'mac' }], width: 8, connectSeconds: 1 });
  const took = Date.now() - started;
  assert.equal(unread.length, 8, JSON.stringify(unread));
  for (const entry of unread) assert.match(entry.said, /did not answer in 1 s/);
  assert.equal(places.length, 0);
  assert.ok(took < 5000, `eight roads with a 1 s connect deadline took ${took} ms`);
});
