import assert from 'node:assert/strict';
import test from 'node:test';
import { ACTOR, CLAIM_KEY, TASK_ID, TASK_KEY, currentClaim, keepRepairOwner, taskInput } from '../checks/keep-reference-template-repair-owner.mjs';
import { recordsInTables, runTaskMove } from '../../plan-tasks-and-todo-lists/run-a-task-move.mjs';
import { giveATask } from '../../plan-tasks-and-todo-lists/task-moves.mjs';

const commit = 'a'.repeat(40);
const takenAt = '2026-12-14T17:00:00.000Z';
const clone = value => structuredClone(value);
const task = () => ({ ...clone(taskInput), sent_by: ACTOR, sent_at: takenAt, status: 'To do' });
function fixture({ actor = null, original = null, badClaim = false, corruptReadback = false } = {}) {
  const records = new Map();
  if (actor) records.set(ACTOR, clone(actor));
  if (original) records.set(TASK_ID, clone(original));
  const writes = [];
  const resource = async (address, method, input) => {
    assert.equal(address, '@own-records');
    assert.equal(method, 'records:read');
    assert.ok([ACTOR, TASK_ID].includes(input.id), 'The scoped adapter must not read or write another repair task.');
    const value = clone(records.get(input.id) ?? null);
    if (corruptReadback && input.id === TASK_ID && value) value.outcome = 'different outcome';
    return value;
  };
  const owners = {
    resource, records, writes,
    me: { agent_id: ACTOR.slice(3), app: 'ChatGPT', harness: 'ChatGPT' }, held: {},
    context: { account: 'authenticated-account' }, database: 'example_account_rows', client: {}, moves: {}, runSql: () => { throw new Error('The wrapper must not construct SQL.'); },
    cli: { keepPublished: async () => {
      writes.push({ owner: 'keepPublished', id: ACTOR });
      const value = { ...(records.get(ACTOR) ?? {}), owner: 'authenticated-account', app: 'ChatGPT', harness: 'ChatGPT',
        live: { how: 'heartbeat', seen_at: takenAt, minutes: 60 } };
      records.set(ACTOR, value);
      return { kept: ACTOR, live: value.live };
    } },
    transport: { runTaskMove: async (givenResource, given) => {
      assert.equal(givenResource, resource);
      assert.equal(given.tool, 'tool:give-a-task');
      assert.equal(given.key, `${TASK_KEY}:give`);
      assert.deepEqual(given.input, taskInput);
      assert.equal(given.guards, undefined, 'New tasks use the original absence-conditioned insert contract.');
      assert.equal(given.history, undefined, 'Guarded claim history belongs to moveStoredTask, after the task exists.');
      writes.push({ owner: 'runTaskMove', id: TASK_ID });
      records.set(TASK_ID, task());
      return { kept: true };
    } },
    stored: { moveStoredTask: async given => {
      assert.equal(given.as, ACTOR);
      assert.equal(given.database, 'example_account_rows');
      assert.equal(given.id, TASK_ID);
      assert.equal(given.claim_key, CLAIM_KEY);
      const value = records.get(TASK_ID);
      if (!currentClaim(value)) Object.assign(value, { status: 'In progress', taken_by: ACTOR, taken_at: takenAt,
        take_request: { key: `${CLAIM_KEY}:take:${TASK_ID}`, taken_at: takenAt } });
      writes.push({ owner: 'moveStoredTask', id: TASK_ID });
      return { claimed: !badClaim, written_record_verified: true, original_asks_preserved: true,
        task_id: TASK_ID, taken_at: value.taken_at, take_request: value.take_request };
    } },
  };
  return owners;
}

// Exercise the real creation stack rather than a runTaskMove mock. Only the SQL server is a stand-in: it
// implements the unique-key outcome that the actual owner asks for, including a concurrent insert losing.
function actualCreation(owners, { insertedMeanwhile = null } = {}) {
  const read = owners.resource;
  let proposal;
  const writes = [];
  const tableOwner = recordsInTables(async (sql, params) => {
    assert.match(sql, /^insert into calendar_tasks /);
    assert.match(sql, /on conflict \(id\) do nothing returning id$/);
    assert.equal(params[0], TASK_ID);
    assert.equal(proposal?.id, TASK_ID);
    assert.equal(proposal.expected, null);
    writes.push({ sql, params });
    if (insertedMeanwhile) owners.records.set(TASK_ID, clone(insertedMeanwhile));
    if (owners.records.has(TASK_ID)) return [];
    owners.records.set(TASK_ID, clone(proposal.value));
    return [{ id: TASK_ID }];
  });
  const resource = async (address, method, input, key) => {
    if (address === '@own-records' && method === 'records:read') return read(address, method, input, key);
    if (address === '@own-records' && method === 'records:write') return tableOwner(address, method, input, key);
    assert.equal(address, '@tools');
    assert.equal(method, 'tools:run');
    assert.equal(input.tool, 'tool:give-a-task');
    assert.equal(key, `${TASK_KEY}:give`);
    const result = await giveATask({ input: input.input, task: { request_key: key } });
    proposal = result.keep?.[0];
    return { result };
  };
  owners.resource = resource;
  owners.transport = { runTaskMove };
  return writes;
}

test('the real give, transport and SQL owner accept creation through the original absence guard', async () => {
  const owners = fixture();
  const writes = actualCreation(owners);
  const result = await keepRepairOwner({ commit, owners });
  assert.equal(writes.length, 1);
  assert.equal(result.task_contract_verified, true);
  assert.equal(result.request_candidate.task_id, TASK_ID);
  assert.equal(result.request_candidate.claim_key, `${CLAIM_KEY}:take:${TASK_ID}`);
});

test('a concurrent insert loses through the real unique-key owner and never claims or overwrites its task', async () => {
  const owners = fixture();
  const other = { ...task(), outcome: 'Another request won this key.' };
  const writes = actualCreation(owners, { insertedMeanwhile: other });
  await assert.rejects(keepRepairOwner({ commit, owners }), /task creation was not confirmed/);
  assert.equal(writes.length, 1);
  assert.deepEqual(owners.records.get(TASK_ID), other);
  assert.equal(owners.writes.some(row => row.owner === 'moveStoredTask'), false);
});

test('the scoped production adapter registers and claims through the existing owners and returns the observed claim', async () => {
  const owners = fixture();
  const result = await keepRepairOwner({ commit, owners });
  assert.deepEqual(owners.writes.map(row => row.owner), ['keepPublished', 'runTaskMove', 'moveStoredTask', 'keepPublished']);
  assert.equal(result.task_contract_verified, true);
  assert.equal(result.request_candidate.by, ACTOR);
  assert.equal(result.request_candidate.task_id, TASK_ID);
  assert.equal(result.request_candidate.taken_at, takenAt);
  assert.equal(result.request_candidate.claim_key, `${CLAIM_KEY}:take:${TASK_ID}`);
  assert.match(result.request_candidate.rule_sha256, /^[0-9a-f]{64}$/);
  assert.ok(result.request_candidate.step_hashes.length > 0);
  assert.equal(result.request_candidate.database, undefined, 'The published request must resolve its database from the account owner.');
  assert.deepEqual(owners.records.get(TASK_ID).source, { kind: 'workflow', ref: 'workflow:make-one-piece-of-content-from-audience-to-publish' });
  assert.ok(owners.writes.every(row => [ACTOR, TASK_ID].includes(row.id)));
});

test('an existing record belonging to another harness is not relabelled as this actor', async () => {
  const owners = fixture({ actor: { owner: 'authenticated-account', app: 'Claude Code', harness: 'Claude Code' } });
  await assert.rejects(keepRepairOwner({ commit, owners }), /different account or harness/);
  assert.deepEqual(owners.writes, []);
});

test('a task key collision does not overwrite another contract or register an actor', async () => {
  const owners = fixture({ original: { ...task(), outcome: 'unrelated task' } });
  await assert.rejects(keepRepairOwner({ commit, owners }), /different contract/);
  assert.deepEqual(owners.writes, []);
});

test('the wrapper does not take a repair already held by a different actual actor', async () => {
  const owners = fixture({ original: { ...task(), status: 'In progress', taken_by: 'ai:another-actual-actor' } });
  await assert.rejects(keepRepairOwner({ commit, owners }), /Another actual actor holds/);
  assert.deepEqual(owners.writes, []);
});

test('an unverified stored-owner answer cannot become a successful claim receipt', async () => {
  const owners = fixture({ badClaim: true });
  await assert.rejects(keepRepairOwner({ commit, owners }), /did not verify/);
  assert.equal(owners.writes.filter(row => row.owner === 'keepPublished').length, 1);
});

test('readback must contain the exact task contract before any take', async () => {
  const owners = fixture({ corruptReadback: true });
  await assert.rejects(keepRepairOwner({ commit, owners }), /read back the exact repair contract/);
  assert.equal(owners.writes.some(row => row.owner === 'moveStoredTask'), false);
});

test('recovery uses the original verified claim without giving another task or inventing a timestamp', async () => {
  const original = { ...task(), status: 'In progress', taken_by: ACTOR, taken_at: takenAt,
    take_request: { key: `${CLAIM_KEY}:take:${TASK_ID}`, taken_at: takenAt } };
  const owners = fixture({ original });
  const result = await keepRepairOwner({ commit, owners });
  assert.equal(owners.writes.some(row => row.owner === 'runTaskMove'), false);
  assert.equal(result.request_candidate.taken_at, original.taken_at);
  assert.equal(result.request_candidate.claim_key, original.take_request.key);
});

test('an old different claim and a completed task are never silently retaken', async () => {
  const stale = { ...task(), status: 'In progress', taken_by: ACTOR, taken_at: takenAt,
    take_request: { key: 'a-different-original-request', taken_at: takenAt } };
  const first = fixture({ original: stale });
  await assert.rejects(keepRepairOwner({ commit, owners: first }), /existing repair claim differs/);
  assert.deepEqual(first.writes, []);
  const second = fixture({ original: { ...task(), status: 'Done' } });
  await assert.rejects(keepRepairOwner({ commit, owners: second }), /no longer waiting or held/);
  assert.deepEqual(second.writes, []);
});
