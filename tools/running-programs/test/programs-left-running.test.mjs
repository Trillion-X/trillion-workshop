// tool:choose-programs-left-running and tool:stop-programs-left-running: each tool's own refusals, with made-up programs and a pretend signal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseProgramsLeftRunning, stopProgramsLeftRunning } from '../do-work/programs-left-running.mjs';

const NOW = Date.UTC(2026, 10, 19, 12, 50);
const HOUR = 3_600_000;

// One program: by default a shell its session left behind three hours ago, busy the whole time.
const program = (pid, fields = {}) => ({ pid, name: 'sh', footprint_bytes: 1, resident_bytes: 1, parent_pid: 1, session_id: pid,
  started_at_ms: NOW - 3 * HOUR, cpu_ms: 3 * HOUR * 0.99, command: '/bin/sh -c while true; do run-tests; done', ...fields });
const LEFT_BEHIND = [{ id: 'busy-shell-left-behind', why: 'A shell a closed session left behind, still busy', parent_pid: 1,
  session_owner_gone: true, older_than_minutes: 60, cpu_share_at_least: 0.5, command_pattern: '^/bin/sh -c ' }];
const NEVER_STOP = [{ id: 'the-model-proxy', why: 'Every AI session talks through it', command_pattern: 'model-proxy' }];

test('choosing refuses a list not given, a misspelt condition, and a left-behind row with no pattern; an empty list given is said', () => {
  const given = { programs: [program(1)], complete: true, left_behind: LEFT_BEHIND, never_stop: NEVER_STOP };
  assert.throws(() => chooseProgramsLeftRunning({ ...given, never_stop: undefined }), /never-stop list was not given/);
  assert.throws(() => chooseProgramsLeftRunning({ ...given, left_behind: null }), /left-behind list was not given/);
  assert.throws(() => chooseProgramsLeftRunning({ ...given, never_stop: [{ id: 'x', why: 'y', comand_pattern: 'z' }] }), /holds comand_pattern, which a never_stop row may not hold/);
  assert.throws(() => chooseProgramsLeftRunning({ ...given, left_behind: [{ id: 'x', why: 'y', parent_pid: 1, older_than_minutes: 5 }] }), /must name a command_pattern, a name_pattern, or both/);
  assert.throws(() => chooseProgramsLeftRunning({ ...given, complete: undefined }), /complete/);
  const none = chooseProgramsLeftRunning({ ...given, never_stop: [] }, {}, { now: () => NOW, self: [] });
  assert.match(none.said, /0 never-stop rules \(the person keeps none\)/);
});

test('choosing keeps the system\'s first process, the run itself, and a program whose command a pattern needs could not be read', () => {
  const given = { complete: true, left_behind: LEFT_BEHIND, never_stop: NEVER_STOP };
  const first = program(1);
  const self = program(4248);
  const unread = program(4249, { command: null });
  const { picked } = chooseProgramsLeftRunning({ ...given, programs: [first, self, unread] }, {}, { now: () => NOW, self: [4248] });
  assert.deepEqual(picked, []);
});

test('stopping asks only the same program, forces nothing, and says what happened to each', async () => {
  const chosen = [{ pid: 10, started_at_ms: 100 }, { pid: 11, started_at_ms: 100 }, { pid: 12, started_at_ms: 100 }];
  const running = [{ pid: 10, started_at_ms: 100 }, { pid: 11, started_at_ms: 999 }];
  const signals = [];
  let clock = 0;
  const { stops, notices } = await stopProgramsLeftRunning({ programs: chosen, grace_ms: 1000 }, {}, {
    read: async () => running, signal: (pid, name) => signals.push([pid, name]), alive: () => true,
    now: () => clock, sleep: async ms => { clock += ms; },
  });
  assert.deepEqual(signals, [[10, 'SIGTERM']], 'a reused process id is not asked, and nothing is forced');
  assert.deepEqual(stops.map(stop => [stop.pid, stop.outcome]), [[10, 'still-running'], [11, 'not-the-same-program'], [12, 'already-gone']]);
  assert.deepEqual(notices, [], 'no notice when nothing ended');
  await assert.rejects(stopProgramsLeftRunning({ programs: [{ pid: 1, started_at_ms: 1 }] }), /needs the pid and started_at_ms/);
  await assert.rejects(stopProgramsLeftRunning({ programs: [], grace_ms: 120_000 }), /grace_ms from 0 to 60000/);
});
