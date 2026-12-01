// test/wake-stopped-chats.test.mjs
// harness/wake-handlers/wake-stopped-chats.mjs (tool:find-stopped-ai-chats-on-this-computer) against transcripts and live status files written
// the way Claude Code and Codex write them, under a made-up home folder: which chats are stopped, which are gone while open
// board rows name them, one entry per chat with its lanes, and which chats an earlier finding named have settled.

import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findStoppedChats, processAlive, readRules } from '../harness/wake-handlers/wake-stopped-chats.mjs';

const NOW = Date.parse('2026-11-30T20:00:00Z');
const OLD = NOW - 60 * 60_000;
const session = n => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'harness', 'wake-handlers', 'wake-stopped-chats.mjs');

// Temp folders live under the work folder's .test-tmp (never /tmp) and are removed by done().
const testRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '.test-tmp');

function world() {
  mkdirSync(testRoot, { recursive: true });
  const home = tempFolder(join(testRoot, 'stopped-chats-'));
  const write = (path, rows, mtime = OLD) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    utimesSync(path, mtime / 1000, mtime / 1000);
    return path;
  };
  const claudePath = n => join(home, '.claude', 'projects', 'proj', `${session(n)}.jsonl`);
  const claude = (n, rows, mtime) => write(claudePath(n), [{ type: 'user', entrypoint: 'cli', message: { content: 'start' }, timestamp: '2026-11-30T18:00:00Z' }, ...rows], mtime);
  const codex = (n, rows, mtime) => write(join(home, '.codex', 'sessions', '2026', '11', '30', `rollout-2026-11-30T18-00-00-${session(n)}.jsonl`), rows, mtime);
  // One live status file per running process, as Claude Code writes them under ~/.claude/sessions.
  const liveFile = (name, row) => {
    mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
    writeFileSync(join(home, '.claude', 'sessions', `${name}.json`), JSON.stringify(row));
  };
  const check = (input = {}, now = NOW) => findStoppedChats(readRules(), { now, home, ...input });
  return { home, claude, claudePath, codex, write, liveFile, check, done: () => rmSync(home, { recursive: true, force: true }) };
}

const finished = { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }, timestamp: '2026-11-30T18:30:00Z' };
const cutOff = { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] }, timestamp: '2026-11-30T18:40:00Z' };
const apiError = { type: 'assistant', isApiErrorMessage: true, message: { stop_reason: 'stop_sequence' }, timestamp: '2026-11-30T18:52:00Z' };
const liveRow = (n, fields) => ({ pid: process.pid, sessionId: session(n), kind: 'interactive', status: 'busy', statusUpdatedAt: NOW - 60_000, ...fields });
const ids = answer => answer.stopped.map(entry => [entry.source_id.replace(/-aaaa-4bbb-8ccc-dddddddddddd$/, ''), entry.kind, entry.reason]).sort();

test('a cut-off chat, a usage limit past its reset and a service error are stopped; finished, interrupted, moving, headless and not-yet-reset chats are not', () => {
  const w = world();
  try {
    w.claude(1, [cutOff]);
    w.claude(2, [finished]);
    w.claude(3, [{ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] }, timestamp: '2026-11-30T18:41:00Z' }]);
    w.claude(4, [{ ...cutOff, timestamp: '2026-11-30T19:58:00Z' }], NOW - 2 * 60_000);
    w.claude(5, [{ type: 'assistant', error: 'rate_limit', quotaLimits: { resetsAt: (NOW - 10 * 60_000) / 1000 }, message: { stop_reason: 'stop_sequence' }, timestamp: '2026-11-30T18:50:00Z' }]);
    w.claude(6, [{ type: 'assistant', error: 'rate_limit', quotaLimits: { resetsAt: (NOW + 60 * 60_000) / 1000 }, message: { stop_reason: 'stop_sequence' }, timestamp: '2026-11-30T18:51:00Z' }]);
    w.claude(7, [apiError]);
    w.write(join(w.home, '.claude', 'projects', 'proj', `${session(8)}.jsonl`), [{ type: 'user', entrypoint: 'sdk-cli', message: { content: 'a program' } }, cutOff]);
    assert.deepEqual(ids(w.check()), [
      ['claude-code:00000001', 'stopped', 'being cut off before its turn finished'],
      ['claude-code:00000005', 'stopped', 'a usage limit'],
      ['claude-code:00000007', 'stopped', 'an error from the AI service'],
    ]);
  } finally { w.done(); }
});

test('a Codex thread cut off mid-turn and one ended by an error from the AI service are stopped; a finished one is not', () => {
  const w = world();
  try {
    w.codex(1, [{ timestamp: '2026-11-30T18:00:00Z', type: 'event_msg', payload: { type: 'task_started' } }, { timestamp: '2026-11-30T18:05:00Z', type: 'event_msg', payload: { type: 'token_count' } }]);
    w.codex(2, [{ timestamp: '2026-11-30T18:00:00Z', type: 'event_msg', payload: { type: 'task_complete' } }]);
    w.codex(3, [{ timestamp: '2026-11-30T18:10:00Z', type: 'event_msg', payload: { type: 'task_complete', error: { message: 'unexpected status 503', codex_error_info: { http_connection_failed: { http_status_code: 503 } } } } }]);
    const answer = w.check();
    assert.deepEqual(ids(answer), [
      ['codex:00000001', 'stopped', 'being cut off before its turn finished'],
      ['codex:00000003', 'stopped', 'an error from the AI service'],
    ]);
    assert.equal(answer.stopped.find(entry => entry.source_id === `codex:${session(1)}`).stopped_at, '2026-11-30T18:00:00Z');
  } finally { w.done(); }
});

test('a busy live session is never stopped, whatever its transcript says', () => {
  const w = world();
  try {
    w.claude(1, [apiError]);
    w.liveFile('1', liveRow(1, { status: 'busy' }));
    assert.deepEqual(w.check().stopped, []);
  } finally { w.done(); }
});

test('an idle live session whose last turn is an error from the AI service is stopped; one whose last row is a notification written while it waits is not', () => {
  const w = world();
  try {
    w.claude(1, [apiError]);
    w.liveFile('1', liveRow(1, { status: 'idle' }));
    w.claude(2, [finished, { type: 'user', message: { content: '<task-notification>stopped</task-notification>' }, timestamp: '2026-11-30T18:45:00Z' }]);
    w.liveFile('2', liveRow(2, { status: 'idle' }));
    assert.deepEqual(ids(w.check()), [['claude-code:00000001', 'stopped', 'an error from the AI service']]);
  } finally { w.done(); }
});

test('a background session waiting on a prompt for 4 minutes is a stuck stop; 2 minutes is not yet', () => {
  const w = world();
  try {
    w.claude(1, [cutOff]);
    w.liveFile('1', liveRow(1, { kind: 'bg', status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: NOW - 4 * 60_000 }));
    const answer = w.check();
    assert.equal(answer.stopped.length, 1);
    assert.equal(answer.stopped[0].stuck, true);
    assert.equal(answer.stopped[0].reason, 'waiting on permission prompt in a background chat that nobody can answer');
    assert.equal(answer.stopped[0].stopped_at, new Date(NOW - 4 * 60_000).toISOString());
    w.liveFile('1', liveRow(1, { kind: 'bg', status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: NOW - 2 * 60_000 }));
    assert.deepEqual(w.check().stopped, []);
  } finally { w.done(); }
});

test('a live file whose pid is gone falls back to the transcript rules', () => {
  const w = world();
  try {
    w.claude(1, [cutOff]);
    w.liveFile('1', liveRow(1, { pid: 2 ** 22 + 7, status: 'busy' }));
    assert.deepEqual(ids(w.check()), [['claude-code:00000001', 'stopped', 'being cut off before its turn finished']]);
  } finally { w.done(); }
});

test('a process this run may not signal is running (EPERM); one that does not exist is not (ESRCH)', () => {
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(1), true, 'launchd is never signalled by a person\'s process: EPERM, and it runs');
  assert.equal(processAlive(2 ** 22 + 7), false);
});

test('a chat and its stopped lanes are one entry; a chat whose only stops are lanes says so; a lane carried on elsewhere is left alone', () => {
  const w = world();
  try {
    w.claude(1, [cutOff]);
    const lanes = n => join(w.home, '.claude', 'projects', 'proj', session(n), 'subagents');
    w.write(join(lanes(1), 'agent-akeeps-running-197909a25af7a48d.jsonl'), [{ type: 'user', message: { content: 'brief' } }, apiError]);
    w.claude(2, [finished]);
    w.write(join(lanes(2), 'agent-aonly-lane-0123456789abcdef.jsonl'), [{ type: 'user', message: { content: 'brief' } }, cutOff]);
    w.write(join(lanes(2), 'agent-amoved-0123456789abcdef.jsonl'), [{ type: 'user', message: { content: 'old' } }, cutOff], OLD - 60_000);
    w.claude(3, [finished]);
    w.write(join(lanes(3), 'agent-amoved-fedcba9876543210.jsonl'), [{ type: 'user', message: { content: 'new' } }, finished], OLD);
    const answer = w.check();
    assert.equal(answer.stopped.length, 2);
    const one = answer.stopped.find(entry => entry.source_id === `claude-code:${session(1)}`);
    assert.equal(one.reason, 'being cut off before its turn finished');
    assert.deepEqual(one.lanes.map(lane => [lane.lane, lane.reason]), [['keeps-running', 'an error from the AI service']]);
    const two = answer.stopped.find(entry => entry.source_id === `claude-code:${session(2)}`);
    assert.equal(two.reason, 'its helper AIs (only-lane) stopping, the newest because of being cut off before its turn finished');
    assert.equal(two.transcript, w.claudePath(2));
    assert.deepEqual(two.lanes.map(lane => lane.lane), ['only-lane']);
  } finally { w.done(); }
});

test('an open board row whose chat has no live session and a quiet transcript is reported in that chat\'s entry, a day later too; a live worker and a worker not on this computer are not', () => {
  const w = world();
  try {
    // Finished a day ago and gone: found only through its board row, though outside look_back_hours.
    w.claude(1, [finished], NOW - 26 * 3_600_000);
    // Stopped by an error and gone: its own stop, with the board row added.
    w.claude(2, [apiError]);
    // Live and idle: its worker is there.
    w.claude(3, [finished]);
    w.liveFile('3', liveRow(3, { status: 'idle' }));
    const answer = w.check({ board_rows: [
      { id: 'record:calendar-task:a', session: '00000001' },
      { id: 'record:calendar-task:b', session: '00000002' },
      { id: 'record:calendar-task:c', session: '00000003' },
      { id: 'record:calendar-task:d', session: '0000000f' },
    ] });
    assert.deepEqual(answer.stopped.map(entry => [entry.source_id.slice(12, 20), entry.kind, entry.board_rows]).sort(), [
      ['00000001', 'gone', ['record:calendar-task:a']],
      ['00000002', 'stopped', ['record:calendar-task:b']],
    ]);
    assert.equal(answer.stopped.find(entry => entry.kind === 'gone').reason, 'being gone while open board rows still name it as their worker');
  } finally { w.done(); }
});

test('an earlier finding settles when its chat works again, answers again, or (gone) no board row names it; one that only left the look-back window stays open', () => {
  const w = world();
  try {
    const stoppedAt = '2026-11-30T18:40:00Z';
    w.claude(1, [cutOff]);
    w.liveFile('1', liveRow(1, { status: 'busy' }));
    w.claude(2, [cutOff, { ...finished, timestamp: '2026-11-30T19:10:00Z' }]);
    w.claude(3, [finished], NOW - 26 * 3_600_000);
    w.claude(4, [cutOff], NOW - 26 * 3_600_000);
    const open = [1, 2, 3, 4].map(n => ({ source_id: `claude-code:${session(n)}`, stopped_at: stoppedAt, transcript: w.claudePath(n), kind: n === 3 ? 'gone' : 'stopped' }));
    const answer = w.check({ open });
    assert.deepEqual(answer.settled.map(row => [row.source_id.slice(12, 20), row.why]), [
      ['00000001', 'It is working again.'],
      ['00000002', 'It answered again at 2026-11-30T19:10:00Z.'],
      ['00000003', 'No open board row names it any more.'],
    ]);
    assert.deepEqual(answer.stopped, []);
  } finally { w.done(); }
});

test('a chat whose only stops were its lanes settles when they go on; one whose lane is still stopped does not', () => {
  const w = world();
  try {
    const lanes = n => join(w.home, '.claude', 'projects', 'proj', session(n), 'subagents');
    w.claude(1, [finished]);
    w.write(join(lanes(1), 'agent-awent-on-0123456789abcdef.jsonl'), [{ type: 'user', message: { content: 'brief' } }, apiError, { ...finished, timestamp: '2026-11-30T19:00:00Z' }]);
    w.claude(2, [finished]);
    w.write(join(lanes(2), 'agent-astill-stopped-0123456789abcdef.jsonl'), [{ type: 'user', message: { content: 'brief' } }, apiError]);
    const open = [1, 2].map(n => ({ source_id: `claude-code:${session(n)}`, stopped_at: apiError.timestamp, transcript: w.claudePath(n), kind: 'stopped' }));
    const answer = w.check({ open });
    assert.deepEqual(answer.settled.map(row => [row.source_id.slice(12, 20), row.why]), [
      ['00000001', 'It is no longer stopped: neither it nor any of its helper AIs is stopped now.'],
    ]);
    assert.deepEqual(answer.stopped.map(entry => entry.source_id), [`claude-code:${session(2)}`]);
  } finally { w.done(); }
});

test('a chat whose newer turn is still running neither settles nor stops; it settles once that turn finishes', () => {
  const w = world();
  try {
    const failed = { timestamp: '2026-11-30T18:10:00Z', type: 'event_msg', payload: { type: 'task_complete', error: { message: 'response.create is too large', codex_error_info: {} } } };
    const started = { timestamp: '2026-11-30T19:58:00Z', type: 'event_msg', payload: { type: 'task_started' } };
    w.codex(1, [failed, started], NOW - 2 * 60_000);
    const open = [{ source_id: `codex:${session(1)}`, stopped_at: failed.timestamp, kind: 'stopped' }];
    const running = w.check({ open });
    assert.deepEqual(running.settled, []);
    assert.deepEqual(running.stopped, []);
    w.codex(1, [failed, started, { timestamp: '2026-11-30T19:59:00Z', type: 'event_msg', payload: { type: 'task_complete' } }], NOW - 60_000);
    assert.deepEqual(w.check({ open }).settled.map(row => row.why), ['It answered again at 2026-11-30T19:59:00Z.']);
  } finally { w.done(); }
});

test('the run reads its input on standard input and answers one JSON line', () => {
  const w = world();
  try {
    // The run reads the clock: a stop half an hour before it.
    const halfAnHourAgo = Date.now() - 30 * 60_000;
    w.claude(7, [{ ...apiError, timestamp: new Date(halfAnHourAgo).toISOString() }], halfAnHourAgo);
    const ran = spawnSync(process.execPath, ['--no-warnings', SCRIPT], { input: JSON.stringify({ home: w.home }), encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
    const answer = JSON.parse(ran.stdout);
    assert.deepEqual(answer.stopped.map(entry => entry.source_id), [`claude-code:${session(7)}`]);
    assert.deepEqual(answer.settled, []);
    const refused = spawnSync(process.execPath, ['--no-warnings', SCRIPT], { input: JSON.stringify({}), encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /give home/);
  } finally { w.done(); }
});
