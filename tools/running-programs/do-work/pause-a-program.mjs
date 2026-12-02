// tools/running-programs/do-work/pause-a-program.mjs
//
// PURPOSE
//   `tool:pause-or-resume-programs` (pauseOrResumePrograms): hold named programs still where they are (SIGSTOP) or let them go on
//   (SIGCONT), on the person's own computer. A paused program keeps all it holds and loses nothing: it is only not given the
//   processor until it is resumed, so a pause is undone by a resume. Made for the Files reads check (Dec 2 2026): when the bytes
//   read from the byte store in an hour exceed the bytes delivered by more than the person's factor, the heaviest reader is paused
//   (workflow:compare-files-reads-with-deliveries-each-hour) and the people told say whether to resume or end it.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Only the same program: the pid and its start time (as tool:list-running-programs reads them) are read again just before
//      the signal, and a program whose pid now names another start is never signalled.
//   2. Only the program the caller means: `expect_command` (a pattern) must match the program's command line read just before;
//      one that does not match, or whose command can not be read, is left alone. A pid reused by another program is never
//      paused, and a caller can not pause what it did not name.
//   3. Never this run, its parent, or the system's first process and below.
//   4. Nothing is ended: SIGSTOP and SIGCONT only.
//
import fs from 'node:fs';
import { readPrograms } from '../read-data/running-programs.mjs';

const settings = JSON.parse(fs.readFileSync(new URL('./programs-left-running.json', import.meta.url), 'utf8'));
const fail = message => new Error(message);
const signals = { pause: 'SIGSTOP', resume: 'SIGCONT' };
const outcomes = { pause: 'paused', resume: 'resumed' };

/** `tool:pause-or-resume-programs`: pause or resume each named program; one change per program, with its outcome. */
export async function pauseOrResumePrograms({ programs, how, expect_command } = {}, _context, deps = {}) {
  const { read = () => readPrograms({ commands: true }), signal = (pid, name) => process.kill(pid, name), now = Date.now,
    self = [process.pid, process.ppid] } = deps;
  if (!Object.hasOwn(signals, how ?? '')) throw fail('Say how as pause or resume.');
  if (typeof expect_command !== 'string' || !expect_command.trim()) throw fail('Give expect_command: a pattern the program\'s command must match.');
  let wanted;
  try { wanted = new RegExp(expect_command); } catch { throw fail(`expect_command is not a pattern that can be read: ${expect_command}`); }
  if (!Array.isArray(programs) || !programs.length) throw fail('Give programs: each with the pid and started_at_ms it was named with.');
  for (const [at, one] of programs.entries()) {
    if (!one || !Number.isInteger(one.pid) || !Number.isFinite(one.started_at_ms)) throw fail(`programs[${at}] needs its pid and started_at_ms.`);
  }
  const running = await read();
  const changes = programs.map(one => {
    const change = { address: `program-${outcomes[how]}:${one.pid}:${one.started_at_ms}`, pid: one.pid, started_at_ms: one.started_at_ms,
      how, why: one.why ?? null, command: null, at: new Date(now()).toISOString(), outcome: null };
    const there = running.find(program => program.pid === one.pid);
    if (one.pid <= settings.first_process_pid || self.includes(one.pid)) change.outcome = 'not-allowed';
    else if (!there) change.outcome = 'already-gone';
    else if (there.started_at_ms !== one.started_at_ms) change.outcome = 'not-the-same-program';
    else if (typeof there.command !== 'string' || !wanted.test(there.command)) {
      change.command = there.command === null || there.command === undefined ? null : String(there.command).slice(0, settings.command_shown);
      change.outcome = 'not-the-program-meant';
    } else {
      change.command = there.command.slice(0, settings.command_shown);
      try { signal(one.pid, signals[how]); change.outcome = outcomes[how]; }
      catch (error) { change.outcome = error.code === 'ESRCH' ? 'already-gone' : 'not-allowed'; }
    }
    return change;
  });
  return { changes };
}
