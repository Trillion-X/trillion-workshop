// tools/tell-when-a-wake-cannot-run-here/test/tell.test.mjs
//
// One look of tool:tell-when-a-wake-cannot-run-here against a made-up door (the engine's /call, as fetch sees it) and a
// made-up findings table (the statements tell.mjs sends, kept in memory with the same reopen and close rules as Postgres
// would apply them). Run: node --test tools/tell-when-a-wake-cannot-run-here/test/tell.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { DOOR, ELESTIO, INPUT, MAC, NOW, madeUpDoor, madeUpStore } from './made-up.mjs';
import { byTool, findingId, readInput, refusalOf, runTell, slug, timeWords } from '../do-work/tell.mjs';

const look = (door, store, input = INPUT) => runTell({ input, door: DOOR, connection: 'postgres://made-up', fetchImpl: door.fetchImpl, connect: store.connect, now: NOW });
const NOTICER = 'tool:notice-when-something-shows-up';

test('a tool with a switched-on wake that cannot run here opens one finding, given to this computer\'s owner', async () => {
  const door = madeUpDoor({ pages: [{ wakes: [{ tool: NOTICER, id: 'keep-noticing' }, { tool: NOTICER, id: 'keep-noticing-row-changes' }], next: null }] });
  const store = madeUpStore();
  const answer = await look(door, store);
  const id = 'record:calendar-task:finding-runs-here-f596fa0076f6c620-tool-notice-when-something-shows-up';
  assert.deepEqual(answer.findings_opened, [id]);
  assert.deepEqual(answer.computers[MAC].cannot_run, [{ tool: NOTICER, wakes: ['keep-noticing', 'keep-noticing-row-changes'] }]);
  assert.equal(answer.computers[ELESTIO].answered, true);
  const row = store.rows.get(id);
  assert.equal(row.status, 'To do');
  assert.equal(row.assignee, 'person', 'the Mac is no named owner\'s, so "*"');
  assert.equal(row.pursuit, 'example_pursuit');
  assert.equal(row.placed_by, 'runs-here-alarm');
  assert.match(row.description, /keep-noticing, keep-noticing-row-changes/);
  assert.match(row.description, /Found by tool:tell-when-a-wake-cannot-run-here on f596fa0076f6c620 \(every 10 minutes\) at 9:41 PM CST Dec 3 2026\./);
  // One transaction: the Mac's finding, the Mac's open findings read to close, Elestio's unreachable closed (none was open).
  assert.deepEqual(store.said, ['BEGIN', 'INSERT', 'SELECT', 'UPDATE', 'COMMIT']);
  assert.deepEqual(answer.findings_closed, []);
  const list = door.calls.find(one => one.method === 'wake:list');
  assert.deepEqual(list.input, { cannot_run_here: true, limit: 500 });
  assert.ok(list.request_key.length <= 255);
});

test('the finding closes when the tool runs here again, and this computer never closes its own unreachable finding', async () => {
  const store = madeUpStore();
  await look(madeUpDoor({ pages: [{ wakes: [{ tool: NOTICER, id: 'keep-noticing' }], next: null }] }), store);
  const ownUnreachable = findingId(MAC, 'unreachable');
  store.rows.set(ownUnreachable, { id: ownUnreachable, status: 'To do', placed_by: 'runs-here-alarm', description: 'opened by Elestio' });
  const answer = await look(madeUpDoor(), store);
  const id = findingId(MAC, NOTICER);
  assert.deepEqual(answer.findings_closed, [id]);
  assert.equal(store.rows.get(id).status, 'Done');
  assert.match(store.rows.get(id).description, /Closed by tool:tell-when-a-wake-cannot-run-here on f596fa0076f6c620 .*: f596fa0076f6c620 reads its own wakes/);
  assert.equal(store.rows.get(ownUnreachable).status, 'To do', 'only another computer can say this one answers');
});

test('a finding closed before is reopened when the tool cannot run again; an open one is left as it is', async () => {
  const store = madeUpStore();
  const wakes = { pages: [{ wakes: [{ tool: NOTICER, id: 'keep-noticing' }], next: null }] };
  await look(madeUpDoor(wakes), store);
  const id = findingId(MAC, NOTICER);
  const first = store.rows.get(id).description;
  await look(madeUpDoor(wakes), store);
  assert.equal(store.rows.get(id).description, first, 'an open finding is not written again');
  await look(madeUpDoor(), store);
  assert.equal(store.rows.get(id).status, 'Done');
  const answer = await look(madeUpDoor(wakes), store);
  assert.deepEqual(answer.findings_opened, [id]);
  assert.equal(store.rows.get(id).status, 'To do');
});

test('another computer the meeting point does not carry is an unreachable finding, given to its owner, with the meeting point\'s words', async () => {
  const notCarried = { status: 503, body: { request_key: 'k', code: 'original_workspace_source_unavailable',
    detail: { why: 'not_carried', words: 'jibran-rents-himself is not carried; yours carried now: f596fa0076f6c620, jibran-rents-for-himself.' } } };
  const store = madeUpStore();
  const answer = await look(madeUpDoor({ reach: { [ELESTIO]: notCarried } }), store);
  const id = 'record:calendar-task:finding-runs-here-jibran-rents-himself-unreachable';
  assert.deepEqual(answer.findings_opened, [id]);
  assert.deepEqual(answer.computers[ELESTIO], { answered: false, why: 'not_carried', words: notCarried.body.detail.words });
  const row = store.rows.get(id);
  assert.equal(row.assignee, 'main dude sign in and other stuff');
  assert.equal(row.title, 'jibran-rents-himself does not answer as itself');
  assert.match(row.description, /yours carried now: f596fa0076f6c620, jibran-rents-for-himself/);
});

test('another computer that answers as someone else (its names do not check the route) is an unreachable finding', async () => {
  const asSomeoneElse = { status: 422, body: { request_key: 'k', code: 'current_workspace_rights_refused', detail: { why: 'run_route_not_checked',
    words: 'This computer did not check the run route: it is for another computer or account, past its deadline, from a computer the person\'s vault-receives-from does not list, or changed.' } } };
  const store = madeUpStore();
  const answer = await look(madeUpDoor({ reach: { [ELESTIO]: asSomeoneElse } }), store);
  assert.equal(answer.computers[ELESTIO].why, 'run_route_not_checked');
  assert.match(store.rows.get(findingId(ELESTIO, 'unreachable')).description, /did not check the run route/);
});

test('an answer check that comes back with no tools list is not taken as an answer', async () => {
  const answer = await look(madeUpDoor({ reach: { [ELESTIO]: { status: 200, body: { accepted: true } } } }), madeUpStore());
  assert.deepEqual(answer.computers[ELESTIO], { answered: false, why: 'no_tools_list',
    words: 'the answer check was answered without a tools list: {"accepted":true}' });
});

test('a computer that does not answer the check in time is unreachable, with the engine\'s own words', async () => {
  const late = { status: 503, body: { request_key: 'k', code: 'tools_run_outcome_unknown', outcome: 'unknown',
    detail: 'jibran-rents-for-himself did not answer within 30 s, so the run may still be going there. Ask again with the same request key to read how it ended.' } };
  const store = madeUpStore();
  const answer = await look(madeUpDoor({ reach: { [ELESTIO]: late } }), store);
  assert.deepEqual(answer.computers[ELESTIO], { answered: false, why: 'tools_run_outcome_unknown', words: late.body.detail });
  assert.match(store.rows.get(findingId(ELESTIO, 'unreachable')).description, /did not answer within 30 s/);
});

test('a computer that serves no tools passes the check, and its old unreachable finding closes', async () => {
  const store = madeUpStore();
  const unreachable = findingId(ELESTIO, 'unreachable');
  store.rows.set(unreachable, { id: unreachable, status: 'To do', placed_by: 'runs-here-alarm', description: 'opened while its tool run waited 180 s' });
  const noTools = { status: 200, body: { tools: [], next: null } };
  const door = madeUpDoor({ reach: { [ELESTIO]: noTools } });
  const answer = await look(door, store);
  assert.deepEqual(answer.computers[ELESTIO], { answered: true });
  assert.deepEqual(answer.findings_closed, [unreachable]);
  assert.equal(store.rows.get(unreachable).status, 'Done');
  assert.deepEqual(door.calls.filter(one => one.pins).map(one => [one.method, one.pins]), [['tools:list', [ELESTIO]]],
    'it is only asked the check: no tool runs and no wake list there');
});

test('a switch that stops standing opens its finding, given to this computer\'s owner, and closes once it stands again', async () => {
  const store = madeUpStore();
  const chosen = 'tool:a-workflow-was-chosen';
  const unstood = { pages: [{ wakes: [{ tool: chosen, id: 'hear-workflow-chosen', runs_here: true, switch_not_standing: true },
    { tool: NOTICER, id: 'keep-noticing', switch_not_standing: true }], next: null }] };
  const answer = await look(madeUpDoor(unstood), store);
  const id = 'record:calendar-task:finding-runs-here-f596fa0076f6c620-tool-a-workflow-was-chosen-hear-workflow-chosen-switch-not-standing';
  const noticer = findingId(MAC, `${NOTICER}-keep-noticing-switch-not-standing`);
  assert.deepEqual(answer.computers[MAC].switch_not_standing, [{ tool: chosen, wake: 'hear-workflow-chosen' }, { tool: NOTICER, wake: 'keep-noticing' }]);
  assert.deepEqual(answer.computers[MAC].cannot_run, [{ tool: NOTICER, wakes: ['keep-noticing'] }], 'a tool that runs here is named only for its switch');
  assert.deepEqual(answer.findings_opened, [id, noticer, findingId(MAC, NOTICER)]);
  const row = store.rows.get(id);
  assert.equal(row.title, 'The switch of hear-workflow-chosen (tool:a-workflow-was-chosen) on f596fa0076f6c620 no longer stands, so it starts no run');
  assert.equal(row.plain_title, 'hear-workflow-chosen on f596fa0076f6c620 is switched on but starts nothing');
  assert.equal(row.assignee, 'person');
  assert.match(row.description, /switch_stands false/);
  assert.match(row.plain_detail, /switch the wake on again with it/);
  // Seen again while open: left as it is.
  const first = row.description;
  await look(madeUpDoor(unstood), store);
  assert.equal(store.rows.get(id).description, first);
  // Switched on again with what its card needs: the read no longer names it, and its finding closes.
  const stands = await look(madeUpDoor({ pages: [{ wakes: [{ tool: NOTICER, id: 'keep-noticing' }], next: null }] }), store);
  assert.deepEqual(stands.computers[MAC].switch_not_standing, []);
  assert.deepEqual(stands.findings_closed.sort(), [id, noticer].sort());
  assert.equal(store.rows.get(id).status, 'Done');
  assert.equal(store.rows.get(findingId(MAC, NOTICER)).status, 'To do', 'its tool still cannot run here');
  // It stops standing again: the same finding is reopened.
  const again = await look(madeUpDoor(unstood), store);
  assert.ok(again.findings_opened.includes(id));
  assert.equal(store.rows.get(id).status, 'To do');
});

test('another computer that answers again closes its unreachable finding, and only that one', async () => {
  const store = madeUpStore();
  const elestioTool = findingId(ELESTIO, NOTICER);
  store.rows.set(elestioTool, { id: elestioTool, status: 'To do', placed_by: 'runs-here-alarm', description: 'opened by Elestio itself' });
  await look(madeUpDoor({ reach: { [ELESTIO]: { status: 503, body: { code: 'original_workspace_source_unavailable', detail: 'not carried' } } } }), store);
  const answer = await look(madeUpDoor(), store);
  assert.deepEqual(answer.findings_closed, [findingId(ELESTIO, 'unreachable')]);
  assert.match(store.rows.get(findingId(ELESTIO, 'unreachable')).description, /jibran-rents-himself answered a run from f596fa0076f6c620 as itself\./);
  assert.equal(store.rows.get(elestioTool).status, 'To do', 'Elestio\'s own tool findings are its own run\'s to close');
});

test('every page is read, each after the last page\'s next', async () => {
  const door = madeUpDoor({ pages: [
    { wakes: [{ tool: NOTICER, id: 'keep-noticing' }], next: 'tool:notice-when-something-shows-up\u0000keep-noticing' },
    { wakes: [{ tool: NOTICER, id: 'keep-noticing-row-changes' }, { tool: 'tool:b', id: '1' }], next: null },
  ] });
  const answer = await look(door, madeUpStore());
  const lists = door.calls.filter(one => one.method === 'wake:list');
  assert.equal(lists.length, 2);
  assert.equal(lists[1].input.after, 'tool:notice-when-something-shows-up\u0000keep-noticing');
  assert.notEqual(lists[0].request_key, lists[1].request_key);
  assert.deepEqual(answer.computers[MAC].cannot_run, [{ tool: 'tool:b', wakes: ['1'] }, { tool: NOTICER, wakes: ['keep-noticing', 'keep-noticing-row-changes'] }]);
  assert.deepEqual(answer.findings_opened, [findingId(MAC, 'tool:b'), findingId(MAC, NOTICER)]);
});

test('a door that answers the same next twice is said as not read, never looped on', async () => {
  const page = { wakes: [], next: 'again' };
  const answer = await look(madeUpDoor({ pages: [page, page, page] }), madeUpStore());
  assert.equal(answer.computers[MAC].answered, false);
  assert.equal(answer.computers[MAC].refused, 'page_repeated');
});

test('a wake whose tool no row lists is said, never a finding', async () => {
  const store = madeUpStore();
  const answer = await look(madeUpDoor({ pages: [{ wakes: [{ tool: 'tool:gone', id: 'x', not_listed: true }], next: null }] }), store);
  assert.deepEqual(answer.computers[MAC].not_listed, [{ tool: 'tool:gone', wakes: ['x'] }]);
  assert.deepEqual(answer.computers[MAC].cannot_run, []);
  assert.deepEqual(answer.findings_opened, []);
  assert.equal(store.rows.size, 0);
});

test('a door that refuses the list (no right) is said and kept as a finding, not a crash, and closes nothing of this computer', async () => {
  const noRight = { status: 422, body: { request_key: 'k', code: 'current_workspace_rights_refused',
    detail: { why: 'run_call_not_reachable', resource: '@own-records', operation: 'wake:list' } } };
  const store = madeUpStore();
  const open = findingId(MAC, NOTICER);
  store.rows.set(open, { id: open, status: 'To do', placed_by: 'runs-here-alarm', description: 'opened before' });
  const answer = await look(madeUpDoor({ pages: [noRight] }), store);
  assert.deepEqual(answer.computers[MAC], { here: true, answered: false, refused: 'current_workspace_rights_refused', words: 'current_workspace_rights_refused' });
  const id = 'record:calendar-task:finding-runs-here-f596fa0076f6c620-cannot-read-its-wakes';
  assert.deepEqual(answer.findings_opened, [id]);
  assert.match(store.rows.get(id).description, /it was refused: current_workspace_rights_refused/);
  assert.equal(store.rows.get(open).status, 'To do', 'a computer that did not read its wakes closes none of its findings');
  const read = await look(madeUpDoor(), store);
  assert.deepEqual(read.findings_closed.sort(), [id, open].sort(), 'once it reads them, both close');
});

test('a door that does not answer is said as not answered', async () => {
  const fetchImpl = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9'); };
  const answer = await runTell({ input: INPUT, door: DOOR, connection: 'postgres://made-up', fetchImpl, connect: madeUpStore().connect, now: NOW });
  assert.equal(answer.computers[MAC].refused, 'door_not_reached');
  assert.equal(answer.computers[ELESTIO].why, 'door_not_reached');
});

test('a store that refuses rolls back and fails the run', async () => {
  const said = [];
  const connect = async () => ({ end: async () => {}, query: async sql => {
    said.push(sql.split(' ')[0]);
    if (sql.startsWith('INSERT')) throw new Error('permission denied for table calendar_tasks');
    return { rows: [] };
  } });
  await assert.rejects(runTell({ input: INPUT, door: DOOR, connection: 'x', fetchImpl: madeUpDoor({ pages: [{ wakes: [{ tool: NOTICER, id: 'k' }], next: null }] }).fetchImpl, connect, now: NOW }),
    /permission denied/);
  assert.deepEqual(said, ['BEGIN', 'INSERT', 'ROLLBACK']);
});

test('the input names every computer, owner and store; nothing else stands in for them', () => {
  assert.deepEqual(readInput({ ...INPUT, others: [ELESTIO, MAC, ELESTIO] }).others, [ELESTIO], 'here and repeats are left out');
  assert.equal(readInput({ ...INPUT, why: undefined }).why, 'every 10 minutes');
  for (const [field, value] of [['here', 'not a pin!'], ['others', 'one'], ['others', ['ok', '']], ['owners', { a: 'b' }],
    ['credential_name', ''], ['findings', { ...INPUT.findings, table: 'calendar_tasks; drop table x' }], ['findings', { table: 't' }],
    ['time_zone', 'Mars/Olympus'], ['time_zone', undefined], ['why', '']]) {
    assert.throws(() => readInput({ ...INPUT, [field]: value }), Error, `${field} ${JSON.stringify(value)}`);
  }
  assert.throws(() => readInput([]));
});

test('ids, groups, refusals and times read as the Mac alarm wrote them', () => {
  assert.equal(slug('tool:Notice--when__x'), 'tool-notice-when-x');
  assert.equal(findingId('jibran-rents-himself', 'unreachable'), 'record:calendar-task:finding-runs-here-jibran-rents-himself-unreachable');
  assert.deepEqual(byTool([{ tool: 'b', id: '2' }, { tool: 'a', id: '1' }, { tool: 'b', id: '1' }, { tool: 'b', id: '1' }]),
    { cannot_run: [{ tool: 'a', wakes: ['1'] }, { tool: 'b', wakes: ['1', '2'] }], not_listed: [], switch_not_standing: [] });
  assert.deepEqual(byTool([{ tool: 'c', id: '1', runs_here: true, switch_not_standing: true }, { tool: 'g', id: 'x', not_listed: true, switch_not_standing: true },
    { tool: 'c', id: '1', runs_here: true, switch_not_standing: true }]),
  { cannot_run: [], not_listed: [{ tool: 'g', wakes: ['x'] }], switch_not_standing: [{ tool: 'c', wake: '1' }, { tool: 'g', wake: 'x' }] });
  assert.deepEqual(refusalOf({ error: 'call_refused', said: 'pins must be strings' }, 400), { code: 'call_refused', why: 'call_refused', words: 'pins must be strings' });
  assert.deepEqual(refusalOf(null, 502), { code: 'HTTP 502', why: 'HTTP 502', words: 'HTTP 502' });
  assert.equal(timeWords(new Date('2026-07-04T17:05:00Z'), 'America/Chicago'), '12:05 PM CDT Jul 4 2026');
});
