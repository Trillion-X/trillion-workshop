// tool:pause-or-resume-programs (do-work/pause-a-program.mjs): only the same program, only one whose command matches what the
// caller meant, never this run or the first process, and nothing but SIGSTOP and SIGCONT.
// Run: node --test tools/running-programs/test/pause-a-program.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { pauseOrResumePrograms } from '../do-work/pause-a-program.mjs';

const running = [
  { pid: 500, started_at_ms: 1000, command: '/home/p/.local/share/live-namespace/placed/release/live-namespace serve-reads --state /s' },
  { pid: 501, started_at_ms: 2000, command: 'codex-lb --port 1' },
  { pid: 502, started_at_ms: 3000, command: null },
];

function deps() {
  const sent = [];
  return { sent, read: async () => running, signal: (pid, name) => sent.push([pid, name]), now: () => 0, self: [77, 78] };
}

test('the named reader is paused, then resumed, with SIGSTOP and SIGCONT only', async () => {
  const d = deps();
  const paused = await pauseOrResumePrograms({ programs: [{ pid: 500, started_at_ms: 1000, why: 'read 9x delivered' }], how: 'pause', expect_command: 'live-namespace serve-reads' }, {}, d);
  assert.equal(paused.changes[0].outcome, 'paused');
  assert.equal(paused.changes[0].address, 'program-paused:500:1000');
  const resumed = await pauseOrResumePrograms({ programs: [{ pid: 500, started_at_ms: 1000 }], how: 'resume', expect_command: 'live-namespace serve-reads' }, {}, d);
  assert.equal(resumed.changes[0].outcome, 'resumed');
  assert.deepEqual(d.sent, [[500, 'SIGSTOP'], [500, 'SIGCONT']]);
});

test('a program that is not the one meant is left alone', async () => {
  const d = deps();
  const { changes } = await pauseOrResumePrograms({ how: 'pause', expect_command: 'live-namespace serve-reads', programs: [
    { pid: 500, started_at_ms: 999 },  // the pid names another start now
    { pid: 501, started_at_ms: 2000 }, // another program (the model load balancer)
    { pid: 502, started_at_ms: 3000 }, // a command that could not be read
    { pid: 600, started_at_ms: 1 },    // gone
    { pid: 1, started_at_ms: 1 },      // the first process
    { pid: 77, started_at_ms: 1 },     // this run
  ] }, {}, d);
  assert.deepEqual(changes.map(change => change.outcome),
    ['not-the-same-program', 'not-the-program-meant', 'not-the-program-meant', 'already-gone', 'not-allowed', 'not-allowed']);
  assert.deepEqual(d.sent, []);
});

test('a call that does not say what it means is refused', async () => {
  const d = deps();
  const one = [{ pid: 500, started_at_ms: 1000 }];
  await assert.rejects(pauseOrResumePrograms({ programs: one, how: 'stop', expect_command: 'x' }, {}, d), /how as pause or resume/);
  await assert.rejects(pauseOrResumePrograms({ programs: one, how: 'pause' }, {}, d), /expect_command/);
  await assert.rejects(pauseOrResumePrograms({ programs: one, how: 'pause', expect_command: '(' }, {}, d), /can not be read|cannot be read|can be read/);
  await assert.rejects(pauseOrResumePrograms({ programs: [], how: 'pause', expect_command: 'x' }, {}, d), /Give programs/);
  await assert.rejects(pauseOrResumePrograms({ programs: [{ pid: 500 }], how: 'pause', expect_command: 'x' }, {}, d), /pid and started_at_ms/);
  assert.deepEqual(d.sent, []);
});
