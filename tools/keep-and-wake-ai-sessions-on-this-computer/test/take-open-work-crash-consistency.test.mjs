// Kill an actual coordinator process at receipt publication boundaries. The original task/claim must remain usable
// after another coordinator starts; a torn file must never silently remove ownership or reset its retry budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { limitResetAt, plan, recoverOwnedRuns, restAi, resultFileOf, runPass, spawnAfterReceipt, startedRecords } from '../harness/take-open-work.mjs';
import settingsFile from '../harness/take-open-work.json' with { type: 'json' };

const MODULE = new URL('../harness/take-open-work.mjs', import.meta.url).href;
const SETTINGS = new URL('../harness/take-open-work.json', import.meta.url).href;
const NOW = '2026-12-04T07:20:00.000Z';
const ID = 'record:calendar-task:interrupted-coordinator';
const ME = 'ai:take-open-work-fixture';
const original = { handoff_id: ID, mode: 'claim', agent_id: ME, request_key: 'original-take-key',
  started_at: NOW, attempt: 2, executor_starts: 2, taken_at: NOW };
const QUOTA = JSON.stringify({ type: 'error', message: 'You’ve hit your usage limit. Try again at Dec 10th, 2026 1:50 AM.' });
const outputBoundary = (path, from = 0) => {
  const file = statSync(path, { bigint: true });
  return { path, from, device: String(file.dev), inode: String(file.ino) };
};
const world = t => {
  const folder = tempFolder(join(tmpdir(), 'task-receipt-crash-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return { folder, records: startedRecords(folder) };
};
const killed = (folder, script, intercept = '') => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const folder = ${JSON.stringify(folder)};
    const id = ${JSON.stringify(ID)};
    ${intercept}
    syncBuiltinESMExports();
    const { startedRecords, restAi, runPass, recoverOwnedRuns, spawnAfterReceipt } = await import(${JSON.stringify(MODULE)});
    const settingsFile = (await import(${JSON.stringify(SETTINGS)}, { with: { type: 'json' } })).default;
    const records = startedRecords(folder);
    ${script}
  `], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr || child.stdout);
};
const duringPart = `
  const write = fs.writeFileSync;
  fs.writeFileSync = (path, data, options) => {
    if (typeof path === 'string' && path.endsWith('.part')) {
      write(path, String(data).slice(0, 9), options);
      process.kill(process.pid, 'SIGKILL');
    }
    return write(path, data, options);
  };`;

test('a lost accepted release retains its real interruption cause and records readback time after the account wait', async t => {
  for (const [flags, words] of [
    [{ stopped_timeout: true }, settingsFile.words.released_recorded_deadline],
    [{ lost: true }, settingsFile.words.released_disappeared],
    [{ stopped_busy: true }, settingsFile.words.released_busy],
  ]) {
    const { folder, records } = world(t);
    records.claim({ ...original, ended_at: NOW, code: 143, release_pending: true, ...flags });
    let stamp = NOW, state = 'taken', releases = 0;
    const later = '2026-12-04T07:27:00.000Z';
    const call = Object.assign(async (path, body) => {
      if (path === '/handoffs/read') return { handoff: { state, taken_by: ME, taken_at: NOW } };
      assert.equal(path, '/handoffs/release');
      assert.equal(body.because, words);
      assert.equal(records.one(ID).recovery_because, words, 'the reason must outlive this uncertain reply');
      releases += 1; state = 'open'; stamp = later;
      throw new Error('The accepted exact release reply was lost.');
    }, { tasks: true });
    const args = { settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(stamp) };
    await recoverOwnedRuns(args);
    assert.equal(records.one(ID).release_pending, true);
    await recoverOwnedRuns(args);
    assert.equal(releases, 1, 'an accepted release is read back, never sent as another effect');
    assert.equal(records.one(ID).released_at, later);
    assert.equal(records.one(ID).recovery_because, words);
    assert.equal(records.one(ID).executor_starts, original.executor_starts);
  }
});

test('an interrupted initial claim publishes no partial receipt, and a successor can win exactly once', t => {
  const { folder, records } = world(t);
  killed(folder, `records.claim(${JSON.stringify(original)});`, duringPart);
  assert.equal(existsSync(records.file(ID)), false);
  assert.equal(records.all().size, 0);
  assert.equal(records.claim(original), true);
  assert.equal(records.claim({ ...original, request_key: 'competing-key' }), false);
  assert.deepEqual(records.all().get(ID), original);
});

test('a kill immediately after exclusive publication leaves the whole original claim and rejects a competitor', t => {
  const { folder, records } = world(t);
  killed(folder, `records.claim(${JSON.stringify(original)});`, `
    const link = fs.linkSync;
    fs.linkSync = (...args) => { link(...args); process.kill(process.pid, 'SIGKILL'); };`);
  assert.deepEqual(records.all().get(ID), original);
  assert.equal(records.claim({ ...original, request_key: 'competing-key' }), false);
});

test('a kill during an update keeps the original exact claim, which the successor releases without a new take', async t => {
  const { folder, records } = world(t);
  const old = { ...original, pid: 2_000_000_000 };
  records.claim(old);
  killed(folder, `records.update(id, { ended_at: ${JSON.stringify(NOW)}, release_pending: true });`, duringPart);
  assert.deepEqual(records.all().get(ID), old);
  let state = 'taken';
  const releases = [];
  const call = async (path, body) => {
    assert.notEqual(path, '/handoffs/take', 'a kept original claim is never taken again');
    if (path === '/handoffs/release') {
      releases.push(body);
      assert.equal(body.taken_at, old.taken_at);
      assert.equal(body.agent_id, old.agent_id);
      state = 'open';
    }
    return { handoff: { state, taken_by: ME, taken_at: old.taken_at } };
  };
  call.tasks = true;
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
  assert.equal(releases.length, 1);
  assert.equal(records.all().get(ID).released_at, NOW);
});

test('a kill between archiving an ended attempt and the next claim preserves the original attempt budget', t => {
  const { folder, records } = world(t);
  const ended = { ...original, ended_at: NOW, released_at: NOW };
  records.claim(ended);
  killed(folder, 'records.rearm(id);', `
    const rename = fs.renameSync;
    fs.renameSync = (...args) => { rename(...args); if (String(args[1]).endsWith('.history')) process.kill(process.pid, 'SIGKILL'); };`);
  assert.equal(existsSync(records.file(ID)), false);
  assert.deepEqual(records.all().get(ID), { ...ended, rearm_pending: true }, 'the exact latest archive restores the interrupted rearm');
  assert.equal(records.rearm(ID), 3);
  assert.equal(records.claim({ ...original, attempt: 3 }), true);
  assert.equal(records.all().get(ID).attempt, 3);
});

test('old histories without an explicit interrupted-rearm marker do not recreate retired receipts', t => {
  const { records } = world(t);
  writeFileSync(`${records.file(ID)}.attempt-2.history`, JSON.stringify({ ...original, ended_at: NOW }));
  assert.equal(records.all().has(ID), false);
  assert.equal(existsSync(records.file(ID)), false);
});

test('a killed cooldown update preserves other provider rests, and corrupt ownership state is refused', t => {
  const { folder, records } = world(t);
  const settings = { ...settingsFile, state_folder: folder };
  restAi(settings, 'codex', '2026-12-10T07:50:00.000Z', 'actual usage-limit receipt');
  const before = readFileSync(join(folder, 'resting.json'), 'utf8');
  killed(folder, `restAi({ ...settingsFile, state_folder: folder }, 'claude', '2026-12-05T01:00:00.000Z', 'another refusal');`, duringPart);
  assert.equal(readFileSync(join(folder, 'resting.json'), 'utf8'), before);
  restAi(settings, 'claude', '2026-12-05T01:00:00.000Z', 'another refusal');
  assert.equal(Object.keys(JSON.parse(readFileSync(join(folder, 'resting.json'), 'utf8'))).length, 2);
  writeFileSync(join(folder, 'resting.json'), '{');
  assert.throws(() => restAi(settings, 'other', NOW), SyntaxError, 'unreadable cooldowns are never treated as an empty map');
  writeFileSync(records.file(ID), '{');
  assert.throws(() => records.all(), /local task receipt.*unreadable/, 'a torn legacy receipt cannot silently remove its owner or capacity slot');
});

test('a coordinator killed while its take is accepted leaves the original request key for exact recovery', async t => {
  const { folder, records } = world(t);
  const db = join(folder, 'accepted-take.json');
  killed(folder, `
    const item = { handoff_id: id, task: true, state: 'open', status: 'To do', assignees: [${JSON.stringify(ME)}],
      description: 'Perform the original authorized task.', input: {}, priority: 4, handed_at: ${JSON.stringify(NOW)} };
    const settings = { ...settingsFile, state_folder: folder, use_ai: 'codex', ai_order: ['codex'],
      ais: [{ id: 'codex', label: 'fixture', command: [process.execPath, '-e', 'process.exit(0)'] }],
      work_mcp: null, triage: null, ai_auth: undefined, working_folder: folder };
    const call = Object.assign(async (path, body) => {
      if (path === '/handoffs/open-page') return { work: [item], agents: [], next_after: null };
      if (path === '/handoffs/take') {
        fs.writeFileSync(${JSON.stringify(db)}, JSON.stringify({ key: body.request_key, taken_at: ${JSON.stringify(NOW)}, accepted: 1 }));
        process.kill(process.pid, 'SIGKILL');
      }
      return {};
    }, { tasks: true });
    await runPass({ settings, call, computer: 'Fixture', now: () => new Date(${JSON.stringify(NOW)}),
      locate: () => process.execPath, measure: () => ({ load_per_core: 0, free_memory_bytes: Infinity }),
      spawnRun: () => { throw new Error('No worker may start before its original take is known.'); } });
  `);
  const accepted = JSON.parse(readFileSync(db, 'utf8'));
  const pending = records.all().get(ID);
  assert.equal(pending.claim_pending, true, 'pending is durable before the account take is sent');
  assert.equal(pending.request_key, accepted.key);
  let state = 'taken';
  let retried = 0;
  let releases = 0;
  const call = async (path, body) => {
    if (path === '/handoffs/take') { assert.equal(body.request_key, accepted.key); retried += 1; }
    if (path === '/handoffs/release') {
      assert.equal(body.taken_at, accepted.taken_at);
      assert.equal(records.all().get(ID).taken_at, accepted.taken_at, 'recovered exact ownership is on disk before release');
      releases += 1; state = 'open';
    }
    return { handoff: { state, taken_by: ME, taken_at: accepted.taken_at } };
  };
  call.tasks = true;
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
  assert.equal(retried, 1);
  assert.equal(releases, 1);
  assert.equal(JSON.parse(readFileSync(db, 'utf8')).accepted, 1, 'the original account take is not replaced by a new generation');
  assert.equal(records.all().get(ID).claim_pending, false);
  assert.equal(records.all().get(ID).released_at, NOW);
});

test('killing the recovery coordinator preserves the recovered exact claim for a third coordinator', async t => {
  const { folder, records } = world(t);
  records.claim({ ...original, taken_at: undefined, claim_pending: true });
  killed(folder, `
    const call = Object.assign(async (path, body) => {
      if (path === '/handoffs/take' && body.request_key !== 'original-take-key') throw new Error('new take key');
      if (path === '/handoffs/release') process.kill(process.pid, 'SIGKILL');
      return { handoff: { state: 'taken', taken_by: ${JSON.stringify(ME)}, taken_at: ${JSON.stringify(NOW)} } };
    }, { tasks: true });
    await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(${JSON.stringify(NOW)}) });
  `);
  const recovered = records.all().get(ID);
  assert.equal(recovered.claim_pending, false);
  assert.equal(recovered.taken_at, NOW);
  assert.equal(recovered.release_pending, true);
  let state = 'taken';
  let releases = 0;
  const call = Object.assign(async (path, body) => {
    assert.notEqual(path, '/handoffs/take');
    if (path === '/handoffs/release') { assert.equal(body.taken_at, NOW); releases += 1; state = 'open'; }
    return { handoff: { state, taken_by: ME, taken_at: NOW } };
  }, { tasks: true });
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
  assert.equal(releases, 1);
  assert.equal(records.all().get(ID).released_at, NOW);
});

test('the launch gate preserves PID and literal arguments, and the worker observes its durable exact receipt first', async t => {
  const { folder, records } = world(t);
  records.claim(original);
  const result = join(folder, 'worker-proof.json');
  const literal = 'a quoted prompt $(must-not-run) `also-not-a-command`';
  const script = `const fs = require('node:fs'); const kept = JSON.parse(fs.readFileSync(${JSON.stringify(records.file(ID))}, 'utf8'));
    fs.writeFileSync(${JSON.stringify(result)}, JSON.stringify({ pid: process.pid, kept, argument: process.argv[1] }));`;
  const child = spawnAfterReceipt(process.execPath, ['-e', script, literal], { stdio: ['ignore', 'ignore', 'ignore'] },
    started => records.update(ID, { pid: started.pid }));
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(code, 0);
  const proof = JSON.parse(readFileSync(result, 'utf8'));
  assert.equal(proof.pid, child.pid, 'exec keeps the PID that was saved before admission');
  assert.equal(proof.kept.pid, child.pid);
  assert.equal(proof.kept.taken_at, original.taken_at);
  assert.equal(proof.argument, literal, 'the gate never interprets task words as shell text');
});

for (const keepPid of [false, true]) test(`killing the launcher ${keepPid ? 'after' : 'before'} PID publication but before gate release starts no worker`, async t => {
  const { folder, records } = world(t);
  records.claim(original);
  const result = join(folder, 'must-not-run');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(result)}, 'incorrectly started');`;
  killed(folder, `spawnAfterReceipt(process.execPath, ['-e', ${JSON.stringify(script)}], { stdio: ['ignore', 'ignore', 'ignore'] }, child => {
    ${keepPid ? 'records.update(id, { pid: child.pid });' : ''}
    process.kill(process.pid, 'SIGKILL');
  });`);
  await wait(100);
  assert.equal(existsSync(result), false, 'EOF closes the gate without executing the configured AI');
  const kept = records.all().get(ID);
  assert.equal(kept.request_key, original.request_key);
  assert.equal(kept.taken_at, original.taken_at);
  assert.equal(typeof kept.pid, keepPid ? 'number' : 'undefined');
});

test('a worker released through the gate remains recorded through coordinator death, so restart cannot duplicate it', async t => {
  const { folder, records } = world(t);
  records.claim(original);
  const result = join(folder, 'running-worker.json');
  const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(result)}, JSON.stringify({pid:process.pid})); setTimeout(() => {}, 10000);`;
  killed(folder, `
    spawnAfterReceipt(process.execPath, ['-e', ${JSON.stringify(script)}], { stdio: ['ignore', 'ignore', 'ignore'] }, child => records.update(id, {pid:child.pid}));
    while (!fs.existsSync(${JSON.stringify(result)})) await new Promise(resolve => setTimeout(resolve, 5));
    process.kill(process.pid, 'SIGKILL');
  `);
  const pid = JSON.parse(readFileSync(result, 'utf8')).pid;
  t.after(() => { try { process.kill(pid, 'SIGTERM'); } catch {} });
  assert.equal(records.all().get(ID).pid, pid);
  process.kill(pid, 0);
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/open-page') return { work: [{ handoff_id: 'record:calendar-task:next', task: true,
      state: 'open', status: 'To do', assignees: [ME], description: 'The next task', input: {}, priority: 4, handed_at: NOW }], agents: [], next_after: null };
    assert.notEqual(path, '/handoffs/take', 'the still-live original worker occupies the existing slot');
    assert.notEqual(path, '/handoffs/release', 'the still-live original worker retains its exact claim');
    return {};
  }, { tasks: true });
  const configured = { ...settingsFile, state_folder: folder, max_concurrent: 1, use_ai: 'codex', ai_order: ['codex'],
    ais: [{ id: 'codex', label: 'fixture', command: [process.execPath, '-e', 'process.exit(0)'] }],
    work_mcp: null, triage: null, ai_auth: undefined, working_folder: folder };
  const pass = await runPass({ settings: configured, call, computer: 'Fixture', now: () => new Date(NOW),
    locate: () => process.execPath, measure: () => ({ load_per_core: 0, free_memory_bytes: Infinity }),
    spawnRun: () => { throw new Error('a second worker must never start'); } });
  assert.deepEqual(pass.started, []);
  assert.equal(pass.left['this computer is already running its allowed tasks'], 1);
  assert.equal(records.all().get(ID).ended_at, undefined);
});

for (const accepted of [false, true]) test(`killing the recovery worker ${accepted ? 'after' : 'before'} accepted finish preserves its original result for the next coordinator`, async t => {
  const { folder, records } = world(t);
  const settings = { ...settingsFile, state_folder: folder };
  mkdirSync(join(folder, 'results'), { recursive: true });
  const result = resultFileOf(settings, ID);
  writeFileSync(result, JSON.stringify({ result: { answer: 'original work already performed' }, evidence: 'The original checked answer is retained.' }));
  records.claim({ ...original, pid: 2_000_000_000, result_file: result });
  const db = join(folder, 'original-task.json');
  writeFileSync(db, JSON.stringify({ handoff_id: ID, state: 'taken', taken_by: ME, taken_at: NOW,
    outcome: 'Return the requested original answer', asks: { submit: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } } }, accepted_finishes: 0 }));
  killed(folder, `
    const database = ${JSON.stringify(db)};
    const call = Object.assign(async (path, body) => {
      const task = JSON.parse(fs.readFileSync(database, 'utf8'));
      if (path === '/handoffs/take' || path === '/handoffs/release') throw new Error('Original work must not be taken or released.');
      if (path === '/handoffs/answer') task.answer = body.answer;
      if (path === '/handoffs/plan') task.acceptance = body.acceptance;
      if (path === '/handoffs/finish') {
        ${accepted ? "task.state = 'finished'; task.accepted_finishes += 1; fs.writeFileSync(database, JSON.stringify(task));" : ''}
        process.kill(process.pid, 'SIGKILL');
      }
      fs.writeFileSync(database, JSON.stringify(task));
      return { handoff: task };
    }, { tasks: true });
    await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(${JSON.stringify(NOW)}) });
  `);
  const call = Object.assign(async (path, body) => {
    const task = JSON.parse(readFileSync(db, 'utf8'));
    assert.notEqual(path, '/handoffs/take');
    assert.notEqual(path, '/handoffs/release');
    if (path === '/handoffs/answer') task.answer = body.answer;
    if (path === '/handoffs/plan') task.acceptance = body.acceptance;
    if (path === '/handoffs/finish') { task.state = 'finished'; task.accepted_finishes += 1; }
    writeFileSync(db, JSON.stringify(task));
    return { handoff: task };
  }, { tasks: true });
  await recoverOwnedRuns({ settings, call, now: () => new Date(NOW) });
  const completed = JSON.parse(readFileSync(db, 'utf8'));
  assert.equal(completed.state, 'finished');
  assert.equal(completed.accepted_finishes, 1);
  assert.deepEqual(completed.answer, { answer: 'original work already performed' });
  assert.equal(records.all().get(ID).released_at, NOW);
  assert.equal(JSON.parse(readFileSync(result, 'utf8')).result.answer, completed.answer.answer);
});

test('killing the actual coordinator after its child exit is kept still returns the exact claim before reading the backlog', async t => {
  const { folder, records } = world(t);
  const db = join(folder, 'original-task.json');
  killed(folder, `
    const database = ${JSON.stringify(db)};
    const task = { handoff_id: id, task: true, state: 'open', status: 'To do', assignees: [${JSON.stringify(ME)}],
      outcome: 'Keep the original outcome after a failed provider process.', input: {}, priority: 4,
      asks: { submit: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } } } };
    fs.writeFileSync(database, JSON.stringify(task));
    const call = Object.assign(async (path, body) => {
      if (path === '/handoffs/open-page') return { work: [task], agents: [], next_after: null };
      if (path === '/handoffs/take') {
        Object.assign(task, { state: 'taken', status: 'In progress', taken_by: ${JSON.stringify(ME)}, taken_at: ${JSON.stringify(NOW)} });
        fs.writeFileSync(database, JSON.stringify(task));
      }
      if (path === '/handoffs/release') throw new Error('The exit write should kill this coordinator first.');
      return { handoff: task };
    }, { tasks: true });
    const settings = { ...settingsFile, state_folder: folder, use_ai: 'codex', ai_order: ['codex'],
      ais: [{ id: 'codex', label: 'fixture', command: [process.execPath, '-e', 'process.exit(17)'] }],
      work_mcp: null, triage: null, ai_auth: undefined, working_folder: folder };
    const pass = await runPass({ settings, call, computer: 'Fixture', now: () => new Date(${JSON.stringify(NOW)}),
      locate: () => process.execPath, measure: () => ({ load_per_core: 0, free_memory_bytes: Infinity }) });
    await Promise.all(pass.runs);
  `, `
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      rename(...args);
      if (String(args[1]).endsWith(encodeURIComponent(id) + '.json')) {
        const kept = JSON.parse(fs.readFileSync(args[1], 'utf8'));
        if (kept.ended_at && kept.code === 17) process.kill(process.pid, 'SIGKILL');
      }
    };`);
  const ended = records.one(ID);
  assert.equal(ended.code, 17);
  assert.equal(ended.executor_starts, 1);
  assert.equal(ended.finalization_pending, true);
  assert.equal(ended.release_pending, undefined, 'the coordinator stopped before its later release bookkeeping');
  const calls = [];
  const call = Object.assign(async (path, body) => {
    calls.push(path);
    assert.notEqual(path, '/handoffs/open-page', 'exact original responsibility is recovered before backlog reads');
    assert.notEqual(path, '/handoffs/take', 'recovery never starts a replacement take');
    const task = JSON.parse(readFileSync(db, 'utf8'));
    if (path === '/handoffs/release') {
      assert.equal(body.taken_at, ended.taken_at);
      assert.equal(records.one(ID).release_pending, true, 'recovery intent is kept before its account effect');
      task.state = 'open';
      writeFileSync(db, JSON.stringify(task));
    }
    return { handoff: task };
  }, { tasks: true });
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
  assert.deepEqual(calls, ['/handoffs/read', '/handoffs/release']);
  assert.equal(records.one(ID).released_at, NOW);
  assert.equal(records.one(ID).executor_starts, 1, 'a process failure does not acquire another attempt allowance');
  assert.equal(records.one(ID).finalization_pending, false);
});

test('an ended legacy timeout without recovery flags is reconciled without replacing its claim or attempt budget', async t => {
  const { folder, records } = world(t);
  records.claim({ ...original, mode: 'turn', pid: 2_000_000_000, ended_at: NOW, code: 143, stopped_timeout: true });
  let releases = 0;
  const call = Object.assign(async (path, body) => {
    assert.notEqual(path, '/handoffs/take');
    if (path === '/handoffs/release') { releases += 1; assert.equal(body.taken_at, original.taken_at); }
    return { handoff: { state: releases ? 'open' : 'taken', taken_by: ME, taken_at: original.taken_at } };
  }, { tasks: true });
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
  assert.equal(releases, 1);
  assert.equal(records.one(ID).released_at, NOW);
  assert.equal(records.one(ID).executor_starts, original.executor_starts);
  assert.equal(records.one(ID).request_key, original.request_key);
});

test('a second coordinator dying after accepted release leaves the original effect for readback, not another release', async t => {
  const { folder, records } = world(t);
  records.claim({ ...original, mode: 'turn', pid: 2_000_000_000, ended_at: NOW, code: 143, stopped_timeout: true });
  const db = join(folder, 'original-task.json');
  writeFileSync(db, JSON.stringify({ state: 'taken', taken_by: ME, taken_at: NOW, releases: 0 }));
  killed(folder, `
    const database = ${JSON.stringify(db)};
    const call = Object.assign(async (path, body) => {
      const task = JSON.parse(fs.readFileSync(database, 'utf8'));
      if (path === '/handoffs/release') {
        task.state = 'open'; task.releases += 1;
        fs.writeFileSync(database, JSON.stringify(task));
        process.kill(process.pid, 'SIGKILL');
      }
      return { handoff: task };
    }, { tasks: true });
    await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(${JSON.stringify(NOW)}) });
  `);
  assert.equal(records.one(ID).release_pending, true);
  const call = Object.assign(async path => {
    assert.equal(path, '/handoffs/read');
    return { handoff: JSON.parse(readFileSync(db, 'utf8')) };
  }, { tasks: true });
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
  assert.equal(JSON.parse(readFileSync(db, 'utf8')).releases, 1);
  assert.equal(records.one(ID).released_at, NOW);
  assert.equal(records.one(ID).executor_starts, original.executor_starts);
});

for (const changed of ['new claim', 'finished elsewhere', 'explicit stop']) test(`an ended original receipt cannot release work after ${changed}`, async t => {
  const { folder, records } = world(t);
  records.claim({ ...original, mode: 'turn', pid: 2_000_000_000, ended_at: NOW, code: 143 });
  const task = { state: 'taken', taken_by: ME, taken_at: NOW,
    ...(changed === 'new claim' ? { taken_at: '2026-12-04T07:21:00.000Z' } : {}),
    ...(changed === 'finished elsewhere' ? { state: 'finished' } : {}),
    ...(changed === 'explicit stop' ? { user_stop: { requested: true, no_automatic_resume: true } } : {}) };
  const call = Object.assign(async path => { assert.equal(path, '/handoffs/read'); return { handoff: task }; }, { tasks: true });
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
  assert.equal(records.one(ID).released_at, NOW, 'the old local responsibility is settled without mutating the current original');
});

test('an ended full-original task retains its claim while its accepted consumer progress is unreadable', async t => {
  const { folder, records } = world(t);
  records.claim({ ...original, mode: 'turn', pid: 2_000_000_000, worker_finishes: true,
    ended_at: NOW, code: 0, release_pending: true });
  const call = Object.assign(async path => {
    assert.equal(path, '/handoffs/keep-progress', 'unknown original consumer evidence cannot release the claim');
    throw new Error('The original consumer read is temporarily unavailable.');
  }, { tasks: true });
  await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
  assert.equal(records.one(ID).progress_pending, true);
  assert.equal(records.one(ID).released_at, undefined);
  assert.equal(records.one(ID).executor_starts, original.executor_starts);
});

test('a full pass cannot release unresolved original consumer progress after recovery and backlog reads', async t => {
  const { folder, records } = world(t);
  records.claim({ ...original, mode: 'turn', pid: 2_000_000_000, worker_finishes: true,
    ended_at: NOW, code: 0, release_pending: true });
  const calls = [];
  const call = Object.assign(async path => {
    calls.push(path);
    if (path === '/handoffs/keep-progress') throw new Error('Original consumer read unavailable.');
    if (path === '/handoffs/open-page') return { work: [], agents: [], next_after: null };
    return { handoff: { state: 'taken', taken_by: ME, taken_at: NOW } };
  }, { tasks: true });
  const pass = await runPass({ settings: { ...settingsFile, state_folder: folder }, call,
    computer: 'Fixture', now: () => new Date(NOW), locate: () => process.execPath,
    measure: () => ({ load_per_core: 0, free_memory_bytes: Infinity }),
    spawnRun: () => { throw new Error('Unresolved original progress may not start a replacement.'); } });
  assert.deepEqual(pass.started, []);
  assert.equal(calls.includes('/handoffs/read'), false);
  assert.equal(calls.includes('/handoffs/release'), false);
  assert.equal(records.one(ID).released_at, undefined);
  assert.equal(records.one(ID).progress_pending, true);
});

for (const ending of [{ name: 'successful', code: 0 }, { name: 'nonzero', code: 143 }, { name: 'timed-out', timeout: true }])
test(`a normal ${ending.name} original turn retains its exact claim when consumer progress readback fails`, async t => {
  const { folder, records } = world(t);
  let task = { handoff_id: ID, task: true, state: 'open', status: 'To do', assignees: [ME],
    source: { kind: 'chat', ref: 'fixture:new' }, description: 'Finish the original outcome against its real consumer.',
    outcome: 'The consumer satisfies the original obligation.', obligations: [{ id: 'verify', outcome: 'Verify the consumer.' }],
    input: {}, priority: 4 };
  const calls = [];
  const call = Object.assign(async (path, body) => {
    calls.push(path);
    if (path === '/handoffs/open-page') return { work: [task], agents: [], next_after: null };
    if (path === '/handoffs/take') task = { ...task, state: 'taken', status: 'In progress', taken_by: ME, taken_at: NOW };
    if (path === '/handoffs/consumer-progress') return { progress: null };
    if (path === '/handoffs/keep-progress') throw new Error('Original consumer readback temporarily unavailable.');
    return { handoff: task };
  }, { tasks: true });
  const command = [process.execPath, '-e', ending.timeout ? 'setTimeout(() => {}, 60000)' : `process.exit(${ending.code})`];
  const settings = { ...settingsFile, state_folder: folder, tasks_store: 'fixture-store', use_ai: 'codex', ai_order: ['codex'],
    ...(ending.timeout ? { run_timeout_minutes: 0.001 } : {}),
    ais: [{ id: 'codex', label: 'fixture', command }],
    chats: [{ id: 'fixture', ai: 'codex', source_prefix: 'fixture:',
      turn: { start: command, task_context: true } }],
    work_mcp: null, triage: null, ai_auth: undefined, working_folder: folder };
  const pass = await runPass({ settings, call, computer: 'Fixture', now: () => new Date(NOW),
    locate: () => process.execPath, measure: () => ({ load_per_core: 0, free_memory_bytes: Infinity }) });
  assert.deepEqual(pass.started, [ID]);
  const [result] = await Promise.all(pass.runs);
  assert.equal(result.completion_pending, true);
  assert.equal(result.finished, false);
  assert.equal(task.state, 'taken');
  assert.equal(calls.includes('/handoffs/release'), false);
  assert.equal(calls.includes('/handoffs/finish'), false);
  assert.equal(records.one(ID).worker_finishes, true);
  assert.equal(records.one(ID).progress_pending, true);
  assert.equal(records.one(ID).taken_at, NOW);
  assert.equal(records.one(ID).executor_starts, 1);
  if (ending.timeout) assert.equal(records.one(ID).stopped_timeout, true);
  else assert.equal(records.one(ID).code, ending.code);
});

for (const boundary of ['before exit publication', 'after exit publication'])
test(`a real quota child and coordinator killed ${boundary} retain the original login cooldown`, async t => {
  const { folder, records } = world(t), database = join(folder, 'quota-original.json');
  killed(folder, `
    let task = { handoff_id:id, task:true, state:'open', status:'To do', assignees:[${JSON.stringify(ME)}],
      description:'Continue the same original authorized outcome.', input:{}, priority:4 };
    const call = Object.assign(async (path, body) => {
      if (path === '/handoffs/open-page') return {work:[task],agents:[],next_after:null};
      if (path === '/handoffs/take') {
        task={...task,state:'taken',status:'In progress',taken_by:${JSON.stringify(ME)},taken_at:${JSON.stringify(NOW)}};
        fs.writeFileSync(${JSON.stringify(database)}, JSON.stringify(task));
      }
      if (path === '/handoffs/release') throw new Error('The coordinator must die before releasing.');
      return {handoff:task};
    }, {tasks:true});
    const command=[process.execPath,'-e',${JSON.stringify(`process.stdout.write(${JSON.stringify(QUOTA)});process.exit(17);`)}];
    const settings={...settingsFile,state_folder:folder,use_ai:'codex',ai_order:['codex'],
      ais:[{id:'codex',label:'fixture',command}],work_mcp:null,triage:null,ai_auth:undefined,working_folder:folder};
    const pass=await runPass({settings,call,computer:'Fixture',now:()=>new Date(${JSON.stringify(NOW)}),
      locate:()=>process.execPath,measure:()=>({load_per_core:0,free_memory_bytes:Infinity})});
    await Promise.all(pass.runs);
  `, `
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      const attempt = String(args[1]).endsWith(encodeURIComponent(id) + '.json');
      const kept = attempt ? JSON.parse(fs.readFileSync(args[0], 'utf8')) : null;
      if (${JSON.stringify(boundary)} === 'before exit publication' && kept?.ended_at && kept.code === 17)
        process.kill(process.pid, 'SIGKILL');
      rename(...args);
      if (kept?.ended_at && kept.code === 17) process.kill(process.pid, 'SIGKILL');
    };`);
  const originalReceipt = records.one(ID);
  assert.equal(originalReceipt.ai_id, 'codex');
  assert.equal(originalReceipt.rests_as, 'codex');
  assert.deepEqual(originalReceipt.provider_outputs, [outputBoundary(originalReceipt.log)]);
  assert.match(readFileSync(originalReceipt.log, 'utf8'), /usage limit/);
  let releases = 0;
  const call = Object.assign(async (path, body) => {
    const task = JSON.parse(readFileSync(database, 'utf8'));
    if (path === '/handoffs/release') {
      assert.equal(body.taken_at, originalReceipt.taken_at);
      assert.equal(records.one(ID).provider_failure_applied, true, 'cooldown and its waiver precede the responsibility release');
      task.state = 'open'; task.status = 'To do'; releases += 1;
      writeFileSync(database, JSON.stringify(task));
    }
    return { handoff: task };
  }, { tasks: true });
  const settings = { ...settingsFile, state_folder: folder, use_ai: 'claude', ai_order: ['codex', 'claude'] };
  const recover = () => recoverOwnedRuns({ settings, call, now: () => new Date(NOW) });
  await recover();
  const expected = limitResetAt(settings, QUOTA, Date.parse(NOW));
  assert.equal(JSON.parse(readFileSync(join(folder, 'resting.json'), 'utf8')).codex.until, expected);
  assert.equal(settings.resting.codex, expected, 'the same pass sees the durable cooldown before planning');
  assert.equal(settings.resting.claude, undefined, 'a changed current provider is never substituted for the original');
  assert.equal(records.one(ID).executor_starts, 1);
  assert.equal(records.one(ID).execution_ceiling, settings.tasks.max_attempts + 1);
  assert.equal(records.one(ID).request_key, originalReceipt.request_key);
  assert.equal(records.one(ID).taken_at, originalReceipt.taken_at);
  await recover();
  assert.equal(releases, 1);
  assert.equal(records.one(ID).executor_starts, 1);
  assert.equal(records.one(ID).execution_allowances.length, 1);
  const task = JSON.parse(readFileSync(database, 'utf8'));
  const next = plan({ settings, open: [task], agents: [], started: new Map(), chats: new Map(),
    headroom: { load_per_core: 0, free_memory_bytes: Infinity }, agent_id: ME, computer: 'Fixture', now: NOW });
  assert.equal(next.start[0].ai_id, 'claude', 'only the existing configured alternate can take the remaining original');
});

for (const boundary of ['failure receipt', 'cooldown publication'])
test(`a second coordinator killed at ${boundary} neither loses nor extends the original quota reset`, async t => {
  const { folder, records } = world(t), log = join(folder, 'quota.log');
  writeFileSync(log, QUOTA);
  records.claim({ ...original, pid: 2_000_000_000, ended_at: NOW, code: 17, log, provider_outputs: [outputBoundary(log)], ai_id: 'codex', rests_as: 'original-login' });
  killed(folder, `
    const call=Object.assign(async()=>{throw new Error('No account effect may precede the durable cooldown.');},{tasks:true});
    await recoverOwnedRuns({settings:{...settingsFile,state_folder:folder},call,now:()=>new Date(${JSON.stringify(NOW)})});
  `, `
    const rename=fs.renameSync;
    fs.renameSync=(...args)=>{
      rename(...args);
      if (${JSON.stringify(boundary)} === 'cooldown publication' && String(args[1]).endsWith('/resting.json'))
        process.kill(process.pid,'SIGKILL');
      if (${JSON.stringify(boundary)} === 'failure receipt' && String(args[1]).endsWith(encodeURIComponent(id)+'.json')) {
        const kept=JSON.parse(fs.readFileSync(args[1],'utf8'));
        if(kept.provider_failure_pending) process.kill(process.pid,'SIGKILL');
      }
    };`);
  const refused = records.one(ID).provider_failure;
  assert.equal(refused.until, limitResetAt(settingsFile, QUOTA, Date.parse(NOW)));
  let releases = 0;
  const call = Object.assign(async (path, body) => {
    if (path === '/handoffs/release') { releases += 1; assert.equal(body.taken_at, original.taken_at); }
    return { handoff: { state: releases ? 'open' : 'taken', taken_by: ME, taken_at: original.taken_at } };
  }, { tasks: true });
  const settings = { ...settingsFile, state_folder: folder };
  const later = new Date(Date.parse(NOW) + 3_600_000);
  await recoverOwnedRuns({ settings, call, now: () => later });
  await recoverOwnedRuns({ settings, call, now: () => later });
  assert.equal(JSON.parse(readFileSync(join(folder, 'resting.json'), 'utf8'))['original-login'].until, refused.until);
  assert.equal(records.one(ID).executor_starts, original.executor_starts);
  assert.equal(records.one(ID).execution_allowances.length, 1);
  assert.equal(records.one(ID).not_a_task_attempt, true);
  assert.equal(releases, 1);
});

test('an unreadable cooldown keeps the exact claim pending; repair replays the same refusal without another attempt', async t => {
  const { folder, records } = world(t), log = join(folder, 'quota.log');
  writeFileSync(log, QUOTA);
  writeFileSync(join(folder, 'resting.json'), '{');
  records.claim({ ...original, pid: 2_000_000_000, ended_at: NOW, code: 17, log, provider_outputs: [outputBoundary(log)], ai_id: 'codex', rests_as: 'original-login' });
  let releases = 0;
  const call = Object.assign(async (path, body) => {
    assert.equal(records.one(ID).provider_failure_pending, false, 'no account effect while cooldown is unconfirmed');
    if (path === '/handoffs/release') { releases += 1; assert.equal(body.taken_at, original.taken_at); }
    return { handoff: { state: releases ? 'open' : 'taken', taken_by: ME, taken_at: original.taken_at } };
  }, { tasks: true });
  const settings = { ...settingsFile, state_folder: folder };
  await recoverOwnedRuns({ settings, call, now: () => new Date(NOW) });
  assert.equal(records.one(ID).provider_failure_pending, true);
  assert.equal(records.one(ID).executor_starts, original.executor_starts);
  assert.equal(releases, 0);
  assert.ok(settings.resting['original-login'], 'the current pass cannot reuse the known refused login');
  writeFileSync(join(folder, 'resting.json'), JSON.stringify({ other: { until: '2027-01-01T00:00:00.000Z' } }));
  await recoverOwnedRuns({ settings, call, now: () => new Date(NOW) });
  assert.equal(records.one(ID).provider_failure_pending, false);
  assert.equal(records.one(ID).executor_starts, original.executor_starts);
  assert.equal(records.one(ID).execution_allowances.length, 1);
  assert.equal(releases, 1);
  assert.equal(JSON.parse(readFileSync(join(folder, 'resting.json'), 'utf8')).other.until, '2027-01-01T00:00:00.000Z');
});

test('a service owner502, quoted quota or absent original provider identity never rests the current provider', async t => {
  for (const [index, sample] of [
    { output: JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status502 Bad Gateway: Previous response owner account is unavailable; retry later.', codex_error_info: { http_connection_failed: { http_status_code: 502 } } } }) },
    { output: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: QUOTA } }) },
    { output: QUOTA, identity: false },
    { output: QUOTA, boundary: false },
  ].entries()) {
    const folder = tempFolder(join(tmpdir(), `provider-negative-${index}-`));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const records = startedRecords(folder), log = join(folder, 'failure.log');
    writeFileSync(log, sample.output);
    records.claim({ ...original, pid: 2_000_000_000, ended_at: NOW, code: 17, log,
      ...(sample.boundary === false ? {} : { provider_outputs: [outputBoundary(log)] }),
      ...(sample.identity === false ? {} : { ai_id: 'codex', rests_as: 'original-login' }) });
    let releases = 0;
    const call = Object.assign(async path => {
      if (path === '/handoffs/release') releases += 1;
      return { handoff: { state: releases ? 'open' : 'taken', taken_by: ME, taken_at: original.taken_at } };
    }, { tasks: true });
    await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder, use_ai: 'claude' }, call, now: () => new Date(NOW) });
    assert.equal(existsSync(join(folder, 'resting.json')), false);
    assert.equal(records.one(ID).executor_starts, original.executor_starts);
    assert.equal(releases, 1);
  }
});

test('replaying a known quota never shortens a later cooldown from disk or the effective login settings', async t => {
  for (const source of ['disk', 'settings']) {
    const folder = tempFolder(join(tmpdir(), `later-provider-rest-${source}-`));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const records = startedRecords(folder), log = join(folder, 'quota.log'), later = '2027-01-01T00:00:00.000Z';
    writeFileSync(log, QUOTA);
    records.claim({ ...original, pid: 2_000_000_000, ended_at: NOW, code: 17, log, provider_outputs: [outputBoundary(log)], ai_id: 'codex', rests_as: 'original-login' });
    const settings = { ...settingsFile, state_folder: folder,
      ...(source === 'settings' ? { resting: { 'original-login': later }, resting_because: { 'original-login': 'A later confirmed refusal.' } } : {}) };
    if (source === 'disk') restAi(settings, 'original-login', later, 'A later confirmed refusal.');
    const call = Object.assign(async () => ({ handoff: { state: 'open' } }), { tasks: true });
    await recoverOwnedRuns({ settings, call, now: () => new Date(NOW) });
    const kept = JSON.parse(readFileSync(join(folder, 'resting.json'), 'utf8'))['original-login'];
    assert.equal(kept.until, later);
    assert.equal(settings.resting['original-login'], later);
    assert.equal(kept.because, 'A later confirmed refusal.');
  }
});

test('late recovery uses the original reset and never starts a fresh cooldown after that reset passed', async t => {
  const { folder, records } = world(t), log = join(folder, 'quota.log');
  writeFileSync(log, QUOTA);
  records.claim({ ...original, pid: 2_000_000_000, ended_at: NOW, code: 17, log, provider_outputs: [outputBoundary(log)], ai_id: 'codex', rests_as: 'original-login' });
  const settings = { ...settingsFile, state_folder: folder };
  const call = Object.assign(async () => ({ handoff: { state: 'open' } }), { tasks: true });
  const later = new Date('2026-12-11T00:00:00.000Z');
  await recoverOwnedRuns({ settings, call, now: () => later });
  const kept = JSON.parse(readFileSync(join(folder, 'resting.json'), 'utf8'))['original-login'];
  assert.equal(kept.until, limitResetAt(settings, QUOTA, Date.parse(NOW)));
  assert.ok(Date.parse(kept.until) < later.getTime());
  assert.equal(records.one(ID).executor_starts, original.executor_starts);
  assert.equal(records.one(ID).execution_allowances.length, 1);
});

test('recovery excludes an earlier attempt quota, a replaced file, a truncation and a cropped assistant envelope', async t => {
  for (const shape of ['earlier attempt', 'replaced file', 'truncated file', 'cropped quotation']) {
    const folder = tempFolder(join(tmpdir(), 'provider-output-boundary-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const records = startedRecords(folder), log = join(folder, 'attempt.log');
    const prior = `${QUOTA}\n${'earlier output '.repeat(30)}\n`;
    writeFileSync(log, prior);
    const boundary = outputBoundary(log, Buffer.byteLength(prior));
    if (shape === 'earlier attempt') writeFileSync(log, `${prior}${JSON.stringify({ type: 'error', message: 'A different service failed.' })}\n`);
    if (shape === 'replaced file') { writeFileSync(`${log}.replacement`, `${'unrelated '.repeat(100)}\n${QUOTA}`); renameSync(`${log}.replacement`, log); }
    if (shape === 'truncated file') writeFileSync(log, QUOTA);
    if (shape === 'cropped quotation') writeFileSync(log, prior + JSON.stringify({ type: 'item.completed', item: {
      type: 'agent_message', text: 'An old refusal, quoted as data: ' + 'x'.repeat(21000) + QUOTA,
    } }));
    records.claim({ ...original, pid: 2_000_000_000, ended_at: NOW, code: 17, log,
      provider_outputs: [boundary], ai_id: 'claude', rests_as: 'current-login' });
    let releases = 0;
    const call = Object.assign(async path => {
      if (path === '/handoffs/release') releases += 1;
      return { handoff: { state: releases ? 'open' : 'taken', taken_by: ME, taken_at: original.taken_at } };
    }, { tasks: true });
    await recoverOwnedRuns({ settings: { ...settingsFile, state_folder: folder }, call, now: () => new Date(NOW) });
    assert.equal(existsSync(join(folder, 'resting.json')), false, shape);
    assert.equal(records.one(ID).executor_starts, original.executor_starts, shape);
    assert.equal(releases, 1, shape);
  }
});
