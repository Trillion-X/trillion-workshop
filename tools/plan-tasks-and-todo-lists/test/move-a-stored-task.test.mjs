import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runRow } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';
import { checkedInput, moveStoredTask, moveStoredTaskAndClose } from '../do-work/move-a-stored-task.mjs';
import { readFor, runTaskMove } from '../run-a-task-move.mjs';
import { takeATask, changeATask } from '../task-moves.mjs';

const actor = 'ai:stored-take-test';
const id = 'record:calendar-task:original-large-reviewer';
const request = { database: 'existing_task_database', as: actor, id, claim_key: 'take-original-large-reviewer' };
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const descriptor = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records.find(row => row.payload.id === 'tool:move-a-stored-task').payload;
const packed = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url)))[descriptor.id];
const original = () => ({ title: 'Original reviewer', status: 'To do', assignees: [actor], sent_by: 'ai:original-starter',
  sent_at: '2026-12-12T08:00:00Z', priority: 'medium', original_run: 'unchanged-native-run',
  asks: [{ source: 'full-original-crossing', evidence: 'whole source evidence '.repeat(160000) }] });

function account({ task = original(), beforeWrite, afterWrite, taskId = id } = {}) {
  const rows = new Map([[taskId, { id: taskId, type: 'calendar-task', value: structuredClone(task) }],
    [actor, { id: actor, type: 'user', value: { name: 'Actual registered actor', live: { seen_at: '2026-12-12T10:00:00Z' } } }]]);
  const history = [], calls = [];
  let written = 0;
  const deps = { readFor, runTaskMove, takeATask, changeATask, now: () => new Date('2026-12-12T10:01:00Z'),
    runSql: () => { throw new Error('This transport test must not contact a real database.'); },
    recordsInTables: (_sql, { rest }) => async (address, method, input, key) => {
      calls.push({ address, method, key });
      if (address === '@tools') return rest(address, method, input, key);
      assert.equal(address, '@own-records');
      if (method === 'records:read') return structuredClone(rows.get(input.id)?.value ?? null);
      assert.equal(method, 'records:write');
      if (beforeWrite) beforeWrite(rows);
      for (const guard of input.guards ?? []) {
        if (!isDeepStrictEqual(rows.get(guard.id)?.value, guard.value)) throw Object.assign(new Error('changed'), { code: 'original_command_conflict' });
      }
      for (const write of input.records) {
        if (!isDeepStrictEqual(rows.get(write.id)?.value, write.expected.value)) throw Object.assign(new Error('changed'), { code: 'original_command_conflict' });
      }
      assert.equal(input.history.by, actor);
      for (const write of input.records) { rows.set(write.id, { id: write.id, type: write.type, value: structuredClone(write.value) }); written += 1; }
      history.push(structuredClone(input.history));
      if (afterWrite) afterWrite(rows);
      return { written: input.records.length };
    },
  };
  return { rows, history, calls, deps, written: () => written };
}

test('a multi-megabyte original is claimed by the real rule without crossing the HTTP input or output', async () => {
  const store = account(), before = structuredClone(store.rows.get(id).value);
  assert.ok(Buffer.byteLength(JSON.stringify(before.asks)) > 3_000_000);
  assert.ok(Buffer.byteLength(JSON.stringify(request)) < 1024);
  const result = await moveStoredTask(request, store.deps);
  assert.equal(result.claimed, true);
  assert.equal(result.written_record_verified, true);
  assert.equal(result.original_asks_preserved, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4096);
  assert.equal(JSON.stringify(result).includes('whole source evidence'), false);
  const after = store.rows.get(id).value;
  assert.deepEqual(after.asks, before.asks);
  assert.equal(after.original_run, before.original_run);
  assert.equal(after.sent_by, before.sent_by);
  assert.equal(after.status, 'In progress');
  assert.equal(after.taken_by, actor);
  assert.equal(store.history.length, 1);
  assert.equal(store.history[0].request_key, request.claim_key);
});

test('a lost reply is recovered with the same logical key and does not claim or append history twice', async () => {
  const store = account();
  const first = await moveStoredTask(request, store.deps);
  const retry = await moveStoredTask(request, store.deps);
  assert.equal(first.claimed, true);
  assert.equal(retry.claimed, true);
  assert.equal(retry.taken_at, first.taken_at);
  assert.deepEqual(retry.take_request, first.take_request);
  assert.equal(store.written(), 1);
  assert.equal(store.history.length, 1);
});

test('a whole-record conflict preserves the intervening original-task change', async () => {
  const store = account({ beforeWrite: rows => { rows.get(id).value.asks[0].evidence += ' New original evidence.'; } });
  const result = await moveStoredTask(request, store.deps);
  assert.equal(result.kept, false);
  assert.equal(result.claimed, false);
  assert.equal(result.reason, 'changed');
  assert.equal(store.rows.get(id).value.status, 'To do');
  assert.ok(store.rows.get(id).value.asks[0].evidence.endsWith(' New original evidence.'));
  assert.equal(store.history.length, 0);
});

test('the actor guard also fences a registration or heartbeat change before commit', async () => {
  const store = account({ beforeWrite: rows => { rows.get(actor).value.live.seen_at = '2026-12-12T10:02:00Z'; } });
  const result = await moveStoredTask(request, store.deps);
  assert.equal(result.claimed, false);
  assert.equal(result.kept, false);
  assert.equal(store.written(), 0);
});

test('the take rules still refuse an explicit user stop', async () => {
  const store = account({ task: { ...original(), user_stop: true } });
  await assert.rejects(moveStoredTask(request, store.deps), /rule|take|stop/i);
  assert.equal(store.written(), 0);
});

test('a take that names a waiting task addressed to someone else takes it, and the history row names whom it was addressed to', async () => {
  const store = account({ task: { ...original(), assignees: ['ai:someone-else'] } });
  const result = await moveStoredTask(request, store.deps);
  assert.equal(result.claimed, true);
  assert.equal(store.rows.get(id).value.taken_by, actor);
  assert.deepEqual(store.rows.get(id).value.assignees, ['ai:someone-else'], 'taking changes the holder, never the assignees');
  assert.deepEqual(store.history[0].addressed_to, ['ai:someone-else']);
  assert.equal('taken_from' in store.history[0], false, 'nobody held it');
});

test('a successful write followed by a changed claim is reported as unverified, never current ownership', async () => {
  const store = account({ afterWrite: rows => { rows.get(id).value.status = 'Done'; } });
  const result = await moveStoredTask(request, store.deps);
  assert.equal(result.kept, true);
  assert.equal(result.claimed, false);
  assert.equal(result.written_record_verified, false);
  assert.equal(result.reason, 'claim-changed-before-readback');
});

test('no unregistered actor, acting-for alias, records, reader, SQL or command input can use this entry', async () => {
  const store = account();
  store.rows.delete(actor);
  await assert.rejects(moveStoredTask(request, store.deps), /registered record/);
  for (const field of ['records', 'acting_for', 'sql_reader', 'sql', 'program', 'credential_name']) {
    assert.throws(() => checkedInput({ ...request, [field]: 'caller override' }), /Only computer/);
  }
  assert.throws(() => checkedInput({ ...request, database: 'existing; drop table users' }), /database/);
  assert.equal(store.written(), 0);
});

test('the declared native entry has exactly its owner-generated package closure', { timeout: 180000 }, () => {
  assert.deepEqual(packed, packageFilesByRow({ repo, ref: 'HEAD' })[descriptor.id]);
});

test('the real packaged CLI loads and refuses a caller SQL override before any owner is reached', async () => {
  const row = structuredClone(descriptor);
  row.invoke.files.package_files = packed;
  const result = await runRow(row, { ...request, sql: 'caller text' });
  assert.equal(result.cannot, undefined, result.cannot);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Only computer, database, as, id, claim_key, action/);
  assert.equal(result.calls.length, 0);
});

test('the claim receipt waits for its reader to close after the verified write', async () => {
  const store = account();
  let closed = false;
  store.deps.close = async () => { await new Promise(resolve => setTimeout(resolve, 10)); closed = true; };
  const result = await moveStoredTaskAndClose(request, store.deps);
  assert.equal(result.claimed, true);
  assert.equal(closed, true);
});

test('a refused claim still closes its owned reader', async () => {
  const store = account();
  store.rows.delete(actor);
  let closed = false;
  store.deps.close = async () => { closed = true; };
  await assert.rejects(moveStoredTaskAndClose(request, store.deps), /registered record/);
  assert.equal(closed, true);
  assert.equal(store.written(), 0);
});

test('an abnormal reader shutdown cannot be returned as a successful receipt', async () => {
  const store = account();
  store.deps.close = async () => { throw new Error('reader did not close cleanly'); };
  await assert.rejects(moveStoredTaskAndClose(request, store.deps), /did not close cleanly/);
  assert.equal(store.written(), 1, 'the caller must reconcile the canonical write after a failed shutdown');
});

// A task someone else holds never stops anyone from taking or releasing it, at any age (the person's own correction, Dec 12 2026:
// "the dhumb thing would just be like 'ah shit that ai has it i cant take it'"; task-moves.json, take and release).
const holder = 'ai:chatgpt-63afea118293-video-a';
const heldFor = minutes => ({ ...original(), status: 'In progress', assignees: [holder], taken_by: holder,
  taken_at: new Date(Date.parse('2026-12-12T10:01:00Z') - minutes * 60000).toISOString() });
const release = { ...request, action: 'release', claim_key: 'release-original-large-reviewer', because: 'Taking the work back from its holder.' };

test('the known bad: another actor takes a task a ChatGPT session holds and is assigned to, 5 minutes after it took it', async () => {
  const store = account({ task: heldFor(5) });
  const result = await moveStoredTask(request, store.deps);
  assert.equal(result.claimed, true);
  assert.equal(result.written_record_verified, true);
  const after = store.rows.get(id).value;
  assert.equal(after.status, 'In progress');
  assert.equal(after.taken_by, actor);
  assert.equal(after.taken_at, '2026-12-12T10:01:00.000Z');
  assert.deepEqual(after.assignees, [holder], 'taking changes the holder, never the assignees');
  assert.equal(store.history.length, 1);
  assert.equal(store.history[0].kind, 'take');
  assert.equal(store.history[0].by, actor);
  assert.equal(store.history[0].taken_from, holder, 'the history row says whom it was taken from');
});

test('after the take the former holder no longer holds the task: its finish is refused and nothing is written', async () => {
  const store = account({ task: heldFor(5) });
  const heldAt = store.rows.get(id).value.taken_at;
  await moveStoredTask(request, store.deps);
  const finish = await changeATask({ input: { as: holder, id, action: 'finish', taken_at: heldAt, result: 'Finished by the former holder',
    records: [{ id, type: 'calendar-task', value: store.rows.get(id).value }] } }, { now: () => new Date('2026-12-12T10:02:00Z') }).then(() => null, error => error);
  assert.match(finish?.message ?? '', /rule for "finish"/);
  assert.equal(store.rows.get(id).value.taken_by, actor);
});

test('the holder taking its own task again writes no taken_from', async () => {
  const store = account({ task: { ...heldFor(5), taken_by: actor } });
  const result = await moveStoredTask(request, store.deps);
  assert.equal(result.claimed, true);
  assert.equal('taken_from' in store.history[0], false);
});

test('a non-taker releases a task held 121 minutes: To do, released by the caller, taker cleared, a release history row', async () => {
  const store = account({ task: heldFor(121) });
  const result = await moveStoredTask(release, store.deps);
  assert.equal(result.protocol, 'stored-task-move/1');
  assert.equal(result.action, 'release');
  assert.equal(result.moved, true);
  assert.equal(result.written_record_verified, true);
  assert.equal(result.from, 'In progress');
  assert.equal(result.to, 'To do');
  const after = store.rows.get(id).value;
  assert.equal(after.status, 'To do');
  assert.equal(after.released.by, actor);
  assert.equal(after.released.words, release.because);
  assert.equal('taken_by' in after, false);
  assert.equal('taken_at' in after, false);
  assert.deepEqual(after.asks, original().asks);
  assert.equal(store.history.length, 1);
  assert.equal(store.history[0].kind, 'release');
  assert.equal(store.history[0].request_key, release.claim_key);
  assert.equal(store.history[0].tool, 'tool:move-a-stored-task');
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4096);
});

test('a non-taker releases a task held 1 minute: To do, and the history row names the holder it was released from', async () => {
  const store = account({ task: heldFor(1) });
  const result = await moveStoredTask(release, store.deps);
  assert.equal(result.moved, true);
  assert.equal(store.rows.get(id).value.status, 'To do');
  assert.equal(store.history[0].kind, 'release');
  assert.equal(store.history[0].taken_from, holder);
});

test('releasing an In-progress task with no taker and no taken time is refused with the move rules\' words, nothing written', async () => {
  const { taken_by: _by, taken_at: _at, ...handCleared } = heldFor(300);
  const store = account({ task: handCleared });
  await assert.rejects(moveStoredTask(release, store.deps), /rule for "release"/);
  assert.equal(store.written(), 0);
  assert.equal(store.history.length, 0);
});

test('the holder releases its own fresh task, and a lost reply is recovered with the same key without a second write', async () => {
  const store = account({ task: { ...heldFor(5), taken_by: actor } });
  const mine = { ...release, taken_at: store.rows.get(id).value.taken_at };
  const first = await moveStoredTask(mine, store.deps);
  assert.equal(first.moved, true);
  assert.equal(store.history.length, 1);
  const again = await moveStoredTask(mine, store.deps);
  assert.equal(again.moved, true);
  assert.equal(store.written(), 1);
  assert.equal(store.history.length, 1);
});

test('a task changed between read and write is not moved, and the intervening change stays', async () => {
  const store = account({ task: heldFor(200), beforeWrite: rows => { rows.get(id).value.priority = 'high'; } });
  const result = await moveStoredTask(release, store.deps);
  assert.equal(result.kept, false);
  assert.equal(result.moved, false);
  assert.equal(result.reason, 'changed');
  assert.equal(store.rows.get(id).value.status, 'In progress');
  assert.equal(store.rows.get(id).value.priority, 'high');
});

test('an unknown action or an unbounded move field is refused before any owner is reached', async () => {
  const store = account({ task: heldFor(200) });
  await assert.rejects(moveStoredTask({ ...release, action: 'explode' }, store.deps), /action must be one of/);
  assert.throws(() => checkedInput({ ...release, because: 'x'.repeat(4001) }), /because/);
  assert.throws(() => checkedInput({ ...release, action: 'Release now' }), /action/);
  assert.throws(() => checkedInput({ ...release, check: { big: 'x'.repeat(9000) } }), /check/);
  assert.throws(() => checkedInput({ ...release, action: 'plan', acceptance: { big: 'x'.repeat(9000) } }), /acceptance/);
  assert.throws(() => checkedInput({ ...release, action: 'edit', outcome: 'x'.repeat(4001) }), /outcome/);
  assert.equal(store.written(), 0);
});

test('the giver edits the outcome of a waiting task through the stored move, so a batch of given tasks can be corrected without a second tool', async () => {
  const outcome = 'The creator is judged for outliers, counted per form, and every outlier has its rows kept and read back; zero outliers is a valid count.';
  const store = account({ task: { ...original(), sent_by: actor, outcome: 'The creator is pulled in and its rows are kept.' } });
  const result = await moveStoredTask({ ...request, action: 'edit', claim_key: 'edit-outcome-original', outcome }, store.deps);
  assert.equal(result.moved, true);
  assert.equal(result.action, 'edit');
  assert.equal(store.rows.get(id).value.outcome, outcome);
  assert.equal(store.history[0].kind, 'edit');
});

test('the taker saves an acceptance through the stored move, so a task can be finished against its saved outcome', async () => {
  const outcome = 'The creator is judged for outliers, counted per form.';
  const acceptance = { outcome, target: { type: 'video-channel', id: 'record:video-channels:youtube-example' },
    rules: [{ id: 'outcome', path: 'outliers_counted', equals: [true], says: 'Outliers are counted for the creator.' }] };
  const held = { ...heldFor(1), assignees: [actor], taken_by: actor, outcome };
  const store = account({ task: held });
  const result = await moveStoredTask({ ...request, action: 'plan', claim_key: 'plan-original', taken_at: held.taken_at, acceptance }, store.deps);
  assert.equal(result.moved, true);
  assert.deepEqual(store.rows.get(id).value.acceptance, acceptance);
});

test('the stored adapter takes and releases a native waiting step without replacing its event envelope', async () => {
  const event = 'a'.repeat(128) + ':current-copy#review/review:' + 'b'.repeat(64);
  const taskId = 'record:calendar-task:step-' + event;
  const value = { ...original(), asks: [{ source: 'original' }], details: { told_as: { source: 'workflow-step-answered', event_id: event } } };
  const store = account({ task: value, taskId });
  const take = { ...request, id: taskId, claim_key: 'native-long-step-take' };
  assert.equal(descriptor.input_schema.properties.id.maxLength, 4096);
  assert.ok(taskId.length > 200);
  assert.equal(checkedInput(take).id, taskId);
  const claimed = await moveStoredTask(take, store.deps);
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.task_id, taskId);
  assert.equal(claimed.original_asks_preserved, true);
  const released = await moveStoredTask({ ...take, action: 'release', claim_key: 'native-long-step-release', because: 'Return to queue', taken_at: claimed.taken_at }, store.deps);
  assert.equal(released.moved, true);
  assert.equal(store.rows.get(taskId).value.status, 'To do');
  assert.deepEqual(store.rows.get(taskId).value.details, value.details);
  assert.equal(store.history.length, 2);
});

test('stored adapter rejects invalid long IDs and the pure owner rejects wrong native envelopes', async () => {
  const event = 'a'.repeat(128) + ':review:' + 'b'.repeat(64);
  const taskId = 'record:calendar-task:step-' + event;
  const take = { ...request, id: taskId, claim_key: 'native-long-step-refusal' };
  for (const invalid of ['record:calendar-task:' + 'x'.repeat(230), 'record:calendar-task:step-' + 'x'.repeat(4096), taskId + '\x01']) {
    assert.throws(() => checkedInput({ ...take, id: invalid }), /id must name/);
  }
  for (const extra of [{ details: { told_as: { source: 'workflow-step-answered', event_id: event + 'x' } } },
    { details: { told_as: { source: 'unrelated', event_id: event } } }]) {
    const store = account({ taskId, task: { ...original(), asks: [], ...extra } });
    await assert.rejects(moveStoredTask(take, store.deps), /at most|rule|take/i);
    assert.equal(store.written(), 0);
    assert.equal(store.history.length, 0);
  }
});

// A finish judges the record its saved acceptance names, whoever owns it: another task, or a Files identity.
const FINISH_OUTCOME = 'The acceptance target shows the outcome.';
const FINISHED_AT = '2026-12-12T10:00:30Z';
const heldWithAcceptance = target => ({ ...original(), asks: [], status: 'In progress', assignees: [actor], taken_by: actor, taken_at: '2026-12-12T10:00:00.000Z',
  outcome: FINISH_OUTCOME, acceptance: { outcome: FINISH_OUTCOME, target, rules: [{ id: 'outcome', path: target.type === 'file' ? 'all_plans_match' : 'status',
    equals: [target.type === 'file' ? true : 'Done'], count_at_most: 1, count_at_least: 1 }] } });
const finishing = (target, key) => ({ ...request, action: 'finish', claim_key: key, taken_at: '2026-12-12T10:00:00.000Z', result: 'Read the target and it meets the rules.',
  check: { outcome: FINISH_OUTCOME, target, checked_at: FINISHED_AT, evidence: [{ ref: target.id, observation: 'Read it back now.' }], obligations: [] } });
const targetTask = { type: 'calendar-task', id: 'record:calendar-task:the-target-step' };
const taskTargetStore = status => {
  const store = account({ task: heldWithAcceptance(targetTask) });
  store.rows.set(targetTask.id, { id: targetTask.id, type: 'calendar-task', value: { title: 'The target step', status } });
  return store;
};
const fileTarget = { type: 'file', id: '1f:' + 'd5'.repeat(32) };
const fileStore = content => {
  const store = account({ task: heldWithAcceptance(fileTarget) });
  const reads = [];
  store.deps.callFiles = async call => {
    reads.push(call);
    if (content === undefined) throw new Error('The door has no such file.');
    const bytes = Buffer.from(JSON.stringify(content));
    return { result: { structuredContent: { content: bytes.toString('base64'), bytes_returned: bytes.length, truncated: false } } };
  };
  return Object.assign(store, { reads });
};

test('a task whose acceptance targets another task finishes once that task meets the rules', async () => {
  const store = taskTargetStore('Done');
  const result = await moveStoredTask(finishing(targetTask, 'finish-task-target'), store.deps);
  assert.equal(result.moved, true);
  assert.equal(store.rows.get(id).value.status, 'Done');
  assert.equal(store.rows.get(id).value.check.consumer.id, targetTask.id);
  assert.equal(store.rows.get(targetTask.id).value.status, 'Done', 'the target is only read, never written');
});

test('a task whose acceptance targets another task is refused while that task does not meet the rules, and nothing is written', async () => {
  const store = taskTargetStore('In progress');
  await assert.rejects(moveStoredTask(finishing(targetTask, 'finish-task-target-unmet'), store.deps), /not checked/);
  assert.equal(store.rows.get(id).value.status, 'In progress');
  assert.equal(store.written(), 0);
});

test('a task whose acceptance names a record that is not there stays unfinished', async () => {
  const store = account({ task: heldWithAcceptance(targetTask) });
  await assert.rejects(moveStoredTask(finishing(targetTask, 'finish-task-target-absent'), store.deps), /unavailable/);
  assert.equal(store.written(), 0);
});

test('a task whose acceptance targets a Files identity finishes once the file meets the rules', async () => {
  const store = fileStore({ all_plans_match: true });
  const result = await moveStoredTask(finishing(fileTarget, 'finish-file-target'), store.deps);
  assert.equal(result.moved, true);
  assert.equal(store.rows.get(id).value.status, 'Done');
  assert.equal(store.rows.get(id).value.check.consumer.id, fileTarget.id);
  assert.equal(store.reads[0].call.arguments.name_or_identity, fileTarget.id);
});

test('a task whose acceptance targets a Files identity is refused when the file does not meet the rules or cannot be read', async () => {
  for (const [content, key] of [[{ all_plans_match: false }, 'finish-file-unmet'], [undefined, 'finish-file-unread']]) {
    const store = fileStore(content);
    await assert.rejects(moveStoredTask(finishing(fileTarget, key), store.deps), /not checked|unavailable/);
    assert.equal(store.rows.get(id).value.status, 'In progress');
    assert.equal(store.written(), 0);
  }
});

test('only a finish reads Files: a release of the same task asks the Files owner for nothing', async () => {
  const store = fileStore({ all_plans_match: true });
  await moveStoredTask({ ...request, action: 'release', claim_key: 'release-file-target', because: 'Giving it back.', taken_at: '2026-12-12T10:00:00.000Z' }, store.deps);
  assert.equal(store.reads.length, 0);
});
