// The shared caller of the task rows (run-a-task-move.mjs) over a fake account: records:list pages through every task,
// tools:run runs the real row function over the records handed in, and records:write applies the keep writes only where
// each record still holds the value it was read at. Made-up people, AIs and tasks only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { readFor, runningHere, runTaskMove, tasksIn, toolsHere } from '../run-a-task-move.mjs';
import * as moves from '../task-moves.mjs';

const ROWS = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records.map(row => row.payload);
const NOW = Date.parse('2026-11-19T08:00:00.000Z') + 60000;
const now = () => new Date(NOW);
const CHANGED = 'original_command_conflict';
const task = (id, status, extra = {}) => ({ id, type: 'calendar-task', value: { title: id, status, assignees: [], sent_by: 'ai:east', priority: 'medium', sent_at: '2026-11-19T07:00:00.000Z', ...extra } });
const PEOPLE = [
  { id: 'ai:north', type: 'ai', value: { label: 'north', can: ['code'], order: 1 } },
  { id: 'ai:east', type: 'ai', value: { label: 'east', can: ['code'], order: 2 } },
];

// The fake account. `pageSize` bounds each records:list page; `beforeWrite` runs once the row has answered, before the write.
function fakeAccount(records, { pageSize = 2, beforeWrite = null, files: given = {}, size = 1 << 20 } = {}) {
  const kept = new Map(records.map(record => [record.id, { ...record }]));
  const files = new Map(Object.entries(given).map(([id, text]) => [id, Buffer.from(text, 'utf8')]));
  const seen = { runs: [], writes: [], fileReads: [] };
  const same = (a, b) => makeHashCodeHexFromJson(a ?? null) === makeHashCodeHexFromJson(b ?? null);
  const resource = async (address, method, input, key) => {
    if (address === '@own-records' && method === 'records:list') {
      const rows = [...kept.values()].filter(record => record.type === input.type && Object.entries(input.where ?? {}).every(([field, value]) => record.value?.[field] === value));
      const start = input.after ? Number(input.after) : 0;
      const page = rows.slice(start, start + Math.min(input.limit, pageSize));
      return { records: page.map(record => ({ id: record.id, value: record.value })), next: start + page.length < rows.length ? String(start + page.length) : null };
    }
    // records:read answers the record's own value, or null when there is no such record.
    if (address === '@own-records' && method === 'records:read') return kept.get(input.id)?.value ?? null;
    // tool:your-files read_file answers a span of a file's bytes: `size` bytes at most each time, `truncated` while more follow.
    if (address === '@tools' && method === 'tools:run' && input.tool === 'tool:your-files') {
      const bytes = files.get(input.call.arguments.name_or_identity);
      seen.fileReads.push(input.call.arguments.offset ?? 0);
      if (bytes === undefined) throw new Error('no such file');
      const start = input.call.arguments.offset ?? 0;
      const span = bytes.subarray(start, start + size);
      assert.equal(input.call.arguments.encoding, 'base64', 'bytes are asked for as base64, so a span may end inside a character');
      return { result: { structuredContent: { content: span.toString('base64'), encoding: 'base64', bytes_returned: span.length, byte_length: bytes.length, offset: start, truncated: start + span.length < bytes.length } } };
    }
    if (address === '@tools' && method === 'tools:run') {
      const row = ROWS.find(one => one.id === input.tool);
      seen.runs.push({ tool: input.tool, records: input.input.records.length, key });
      const result = await moves[row.invoke.run.at(-1)]({ input: input.input, task: { request_key: key } }, { now });
      if (beforeWrite) beforeWrite(kept);
      return { state: 'completed', output: { result } };
    }
    if (address === '@own-records' && method === 'records:write') {
      seen.writes.push(input.records.map(write => write.id));
      for (const { id, type, value, expected } of input.records) {
        const current = kept.get(id) ?? null;
        if (expected === null ? current : (!current || current.type !== expected.type || !same(current.value, expected.value))) {
          throw Object.assign(new Error(`${CHANGED}: ${id}`), { code: CHANGED });
        }
        if (value === null) kept.delete(id);
        else kept.set(id, { id, type, value });
      }
      return { kept: input.records.length };
    }
    throw new Error(`unexpected ${address} ${method}`);
  };
  return { resource, kept, seen };
}

test('the caller reads every task page by page, hands them to the row, and keeps the one write the row answers', async () => {
  const account = fakeAccount([...PEOPLE, task('record:calendar-task:a', 'To do'), task('record:calendar-task:b', 'To do'), task('record:calendar-task:c', 'Done'), task('record:calendar-task:d', 'To do'), task('record:calendar-task:e', 'To do')]);
  const read = await readFor(account.resource, { tasks: { statuses: ['To do'] }, types: ['ai'] });
  assert.deepEqual(read.map(record => record.id).sort(), ['ai:east', 'ai:north', 'record:calendar-task:a', 'record:calendar-task:b', 'record:calendar-task:d', 'record:calendar-task:e']);
  const outcome = await runTaskMove(account.resource, { tool: 'tool:take-a-task', input: { as: 'ai:north' }, key: 'take-1', read: { tasks: { statuses: ['To do'] }, types: ['ai'] } });
  assert.equal(outcome.kept, true);
  assert.equal(outcome.result.taken.id, 'record:calendar-task:a');
  assert.equal(account.kept.get('record:calendar-task:a').value.status, 'In progress');
  assert.equal(account.seen.runs[0].records, 6, 'the row was handed every task and person it needs');
  assert.deepEqual(account.seen.writes, [['record:calendar-task:a']]);
});

test('a record changed after the row answered is refused whole: kept false with reason changed, and the other record is not written', async () => {
  const account = fakeAccount([...PEOPLE, task('record:calendar-task:a', 'To do'), task('record:calendar-task:b', 'To do')], {
    beforeWrite: kept => kept.set('record:calendar-task:a', { ...kept.get('record:calendar-task:a'), value: { ...kept.get('record:calendar-task:a').value, status: 'Not needed' } }),
  });
  const outcome = await runTaskMove(account.resource, { tool: 'tool:take-a-task', input: { as: 'ai:north' }, key: 'take-2', read: { tasks: { statuses: ['To do'] } } });
  assert.deepEqual({ kept: outcome.kept, reason: outcome.reason }, { kept: false, reason: 'changed' });
  assert.equal(account.kept.get('record:calendar-task:a').value.status, 'Not needed', 'the caller wrote nothing over the change');
  assert.equal(account.kept.get('record:calendar-task:b').value.status, 'To do');
});

test('a take that finds nothing answers taken null and writes nothing', async () => {
  const account = fakeAccount([...PEOPLE, task('record:calendar-task:a', 'To do', { assignees: ['ai:east'] })]);
  const outcome = await runTaskMove(account.resource, { tool: 'tool:take-a-task', input: { as: 'ai:north' }, key: 'take-3', read: { tasks: { statuses: ['To do'] } } });
  assert.equal(outcome.kept, true);
  assert.equal(outcome.result.taken, null);
  assert.deepEqual(account.seen.writes, []);
});

test('named records are read by id, and a record that is not there is left out', async () => {
  const account = fakeAccount([...PEOPLE, task('record:calendar-task:a', 'To do')]);
  const read = await readFor(account.resource, { ids: [{ type: 'calendar-task', id: 'record:calendar-task:a' }, { type: 'person', id: 'person:none' }] });
  assert.deepEqual(read.map(record => record.id), ['record:calendar-task:a']);
});

test('a Files identity is read through the Files tool as the JSON object it holds, span by span, and a file that is absent, not an object or too large is left out', async () => {
  const id = `1f:${'a'.repeat(64)}`;
  const body = JSON.stringify({ observations: { outcome: { databases: 'both', passed: true } }, note: 'é'.repeat(40) });
  const account = fakeAccount([], { files: { [id]: body, '1f:list': '[1,2]', '1f:text': 'not json' }, size: 17 });
  const read = await readFor(account.resource, { ids: [{ type: 'file', id }, { type: 'file', id: '1f:list' }, { type: 'file', id: '1f:text' }, { type: 'file', id: '1f:absent' }] });
  assert.deepEqual(read.map(record => [record.id, record.type]), [[id, 'file']]);
  assert.deepEqual(read[0].value, JSON.parse(body));
  assert.ok(account.seen.fileReads.filter(offset => offset > 0).length > 1, 'a file larger than one span is read from each next offset');
  const small = await readFor(account.resource, { ids: [{ type: 'file', id }] }, { rules: { ...JSON.parse(readFileSync(new URL('../task-moves.json', import.meta.url), 'utf8')), most_file_bytes: 20 } });
  assert.deepEqual(small, [], 'a file past the declared byte limit is not handed in');
});

test('a finish against a Files acceptance target is checked against the file it names', async () => {
  const id = `1f:${'b'.repeat(64)}`;
  const outcome = 'The door refuses a pass dated ahead';
  const taken = '2026-11-19T07:30:00.000Z';
  const account = fakeAccount([...PEOPLE, task('record:calendar-task:f', 'In progress', { taken_by: 'ai:north', taken_at: taken, title: outcome, acceptance: { outcome, target: { type: 'file', id }, rules: [{ id: 'outcome', path: 'observations.door', equals: [{ refused: true }] }] } })], { files: { [id]: JSON.stringify({ observations: { door: { refused: true } } }) } });
  const check = { outcome, target: { type: 'file', id }, checked_at: new Date(NOW - 1000).toISOString(), evidence: [{ ref: id, observation: 'read back' }], obligations: [] };
  const done = await runTaskMove(account.resource, { tool: 'tool:finish-a-task', input: { as: 'ai:north', id: 'record:calendar-task:f', taken_at: taken, result: 'held', summary: 'held', check }, key: 'finish-file', read: { ids: [{ type: 'calendar-task', id: 'record:calendar-task:f' }, { type: 'file', id }] } });
  assert.equal(done.kept, true);
  assert.equal(account.kept.get('record:calendar-task:f').value.status, 'Done');
});

test('the existing caller saves a prepared task, while a refused store never becomes a saved receipt', async () => {
  const input = { as: 'ai:east', description: 'Complete the requested deployment', assignees: ['ai:north'], key: 'prepared-save' };
  const read = { types: ['ai'], ids: [{ type: 'calendar-task', id: 'record:calendar-task:prepared-save' }] };
  const account = fakeAccount(PEOPLE);
  const answer = await runTaskMove(account.resource, { tool: 'tool:give-a-task', input, key: 'prepared-save', read });
  assert.equal(answer.kept, true, 'the caller, not the planner, kept the write');
  assert.deepEqual(answer.result.effects, { saved: false, started: false }, 'the nested result still describes the pure tool');
  const saved = await account.resource('@own-records', 'records:read', { id: answer.result.task_id });
  assert.equal(saved.description, input.description);
  assert.equal(saved.status, 'To do', 'storage success is not an execution claim');
  assert.deepEqual(account.seen.writes, [[answer.result.task_id]]);

  const refused = fakeAccount(PEOPLE);
  const resource = (...args) => {
    if (args[1] === 'records:write') throw new Error('The task store is unavailable.');
    return refused.resource(...args);
  };
  await assert.rejects(runTaskMove(resource, { tool: 'tool:give-a-task', input, key: 'prepared-refused', read }), /store is unavailable/);
  assert.equal(refused.kept.has(answer.result.task_id), false);
});

test('a kept request replays original records and write guards without rereading a changed input', async () => {
  const account = fakeAccount([...PEOPLE, task('record:calendar-task:a', 'To do')]);
  const read = { ids: [{ type: 'calendar-task', id: 'record:calendar-task:a' }] };
  const guards = [{ id: 'record:calendar-task:a', type: 'calendar-task', value: account.kept.get('record:calendar-task:a').value, changed_at: '2026-12-04T10:00:00Z' }];
  let prepared, callCount = 0, keptGuards;
  const resource = async (...args) => {
    if (args[1] === 'tools:run' && callCount++ === 0) throw new Error('The original reply is lost.');
    if (args[1] === 'records:write') keptGuards = args[2].guards;
    return account.resource(...args);
  };
  const options = { tool: 'tool:take-a-task', input: { as: 'ai:north', id: 'record:calendar-task:a' }, key: 'kept-take', read, guards };
  await assert.rejects(runTaskMove(resource, { ...options, onPrepared: request => { prepared = request; } }), /reply is lost/);
  assert.ok(prepared);
  const replay = await runTaskMove(resource, { ...options, read: { ids: [{ id: 'not-read' }] }, guards: [], prepared });
  assert.equal(replay.kept, true);
  assert.deepEqual(keptGuards, guards);
  assert.equal(account.kept.get('record:calendar-task:a').value.taken_by, 'ai:north');
});

test('a request cannot be sent unless its durable checkpoint succeeds', async () => {
  const account = fakeAccount([task('record:calendar-task:a', 'To do')]);
  await assert.rejects(runTaskMove(account.resource, { tool: 'tool:take-a-task', input: { as: 'ai:north' }, key: 'not-kept',
    read: { tasks: { statuses: ['To do'] } }, onPrepared: () => { throw new Error('The receipt disk is full.'); } }), /receipt disk is full/);
  assert.equal(account.seen.runs.length, 0);
  assert.equal(account.seen.writes.length, 0);
});

test('a kept request refuses another key, actor, tool or malformed original records before dispatch', async () => {
  const prepared = { tool: 'tool:take-a-task', key: 'original', input: { as: 'ai:north', id: 'record:calendar-task:a', records: [] }, guards: [], history: null };
  for (const changed of [{ key: 'another' }, { tool: 'tool:finish-a-task' }, { input: { as: 'ai:east', id: 'record:calendar-task:a' } },
    { prepared: { ...prepared, input: { ...prepared.input, records: null } } }, { prepared: { ...prepared, guards: null } }]) {
    await assert.rejects(runTaskMove(async () => assert.fail('invalid recovery must not dispatch'), {
      tool: prepared.tool, key: prepared.key, input: { as: 'ai:north', id: 'record:calendar-task:a' }, prepared, ...changed }), /kept task-move request/);
  }
});

// A computer that holds this package's code runs its task tools in its own process (toolsHere, runningHere), the function
// each tool row names, with no engine round trip: through the engine each claim of the Mac's taker waited on a container
// run, so starts came 2.5 to 90 s apart (Dec 17 2026).
test('the tools run here are read from the rows: each run-a-function row of this package maps to its export', async () => {
  const here = toolsHere();
  const named = ROWS.filter(row => String(row.invoke?.run?.[1] ?? '').endsWith('/do-work/run-a-function.mjs')).map(row => [row.id, row.invoke.run.at(-1)]);
  assert.ok(named.length >= 3);
  assert.deepEqual([...here.keys()].sort(), named.map(([id]) => id).sort());
  for (const tool of ['tool:take-a-task', 'tool:change-a-task', 'tool:finish-a-task']) assert.ok(here.has(tool), tool);
  const read = [...PEOPLE, task('record:calendar-task:a', 'To do')];
  const direct = await moves.takeATask({ input: { as: 'ai:north', records: read }, task: { request_key: 'k' } }, { now });
  const throughRow = await here.get('tool:take-a-task')({ input: { as: 'ai:north', records: read }, task: { request_key: 'k' } }, { now });
  assert.deepEqual(throughRow, direct, 'the row runs the very function the engine would');
});

test('a take run here never reaches the engine: the row function answers, its write is kept, and a refusal is the same tool_refused', async () => {
  const account = fakeAccount([...PEOPLE, task('record:calendar-task:a', 'To do'), task('record:calendar-task:z', 'Done')]);
  const resource = tasksIn(account.resource, null, { toolsHere: toolsHere(), now });
  const outcome = await runTaskMove(resource, { tool: 'tool:take-a-task', input: { as: 'ai:north' }, key: 'take-here', read: { tasks: { statuses: ['To do'] }, types: ['ai'] } });
  assert.equal(outcome.kept, true);
  assert.equal(outcome.result.taken.id, 'record:calendar-task:a');
  assert.equal(account.kept.get('record:calendar-task:a').value.status, 'In progress');
  assert.equal(account.kept.get('record:calendar-task:a').value.take_request.key, 'take-here:take:record:calendar-task:a', 'the request key is the one the engine would hand the run');
  assert.deepEqual(account.seen.runs, [], 'no tools:run reached the engine');
  assert.deepEqual(account.seen.writes, [['record:calendar-task:a']]);
  await assert.rejects(runTaskMove(resource, { tool: 'tool:change-a-task', input: { as: 'ai:north', id: 'record:calendar-task:z', action: 'release', because: 'no' }, key: 'r', read: { ids: [{ type: 'calendar-task', id: 'record:calendar-task:z' }] } }),
    error => error.code === 'tool_refused' && error.message.length > 0);
  assert.deepEqual(account.seen.runs, []);
});

test('a tool not run here goes on to the engine unchanged', async () => {
  const calls = [];
  const resource = runningHere(async (...args) => { calls.push(args); return { state: 'completed', output: { result: 'engine' } }; }, new Map());
  assert.deepEqual(await resource('@tools', 'tools:run', { tool: 'tool:take-a-task', input: {} }, 'k'), { state: 'completed', output: { result: 'engine' } });
  assert.deepEqual(calls, [['@tools', 'tools:run', { tool: 'tool:take-a-task', input: {} }, 'k']]);
});
