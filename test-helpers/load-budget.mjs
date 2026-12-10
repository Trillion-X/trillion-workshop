// test-helpers/load-budget.mjs
//
// How many parts of the whole suite may run at once, and who may run the suite now. Both are read from
// test-helpers/load-budget.json (DATA; this file names no number).
//
//   partsAllowed(load, cores, budget): the most parts at the budget's target load or below, falling in a straight line to 1
//     at `danger_from_load_per_core`, and 1 at or above it. Never 0.
//   takeTheTurn(budget, folder): one suite at a time on this computer. A run that finds another holding the lock waits and
//     starts when the holder's process is gone (also when it died without letting go). Returns { release }.
//   note(budget, event, folder): one JSON line of what the run chose and the load then, for reading back
//     (suite-runs.jsonl in the budget's folder of the system temp folder).
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const readBudget = () => JSON.parse(readFileSync(fileURLToPath(new URL('./load-budget.json', import.meta.url)), 'utf8'));

export function partsAllowed(load, cores, budget) {
  const most = Math.max(1, Math.round(cores * budget.most_at_once_per_core));
  const perCore = load / cores;
  const { target_load_per_core: target, danger_from_load_per_core: danger } = budget;
  if (perCore <= target) return most;
  if (perCore >= danger) return 1;
  return Math.max(1, Math.min(most, Math.floor(1 + (most - 1) * (danger - perCore) / (danger - target))));
}

export const partsAllowedNow = budget => partsAllowed(loadavg()[0], availableParallelism(), budget);

const turnFolder = (budget, folder) => folder ?? join(tmpdir(), budget.one_run_at_a_time.folder_name_in_the_system_temp_folder);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

export function note(budget, event, folder) {
  const where = turnFolder(budget, folder);
  mkdirSync(where, { recursive: true });
  const line = { at: new Date().toISOString(), pid: process.pid, load: loadavg()[0], cores: availableParallelism(), ...event };
  appendFileSync(join(where, budget.one_run_at_a_time.log), `${JSON.stringify(line)}\n`);
}

export async function takeTheTurn(budget, { folder, say = () => {} } = {}) {
  const where = turnFolder(budget, folder);
  mkdirSync(where, { recursive: true });
  const path = join(where, budget.one_run_at_a_time.file);
  let told = 0;
  for (;;) {
    try {
      const handle = openSync(path, 'wx');
      writeSync(handle, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
      closeSync(handle);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let holder = 0;
    try { holder = JSON.parse(readFileSync(path, 'utf8')).pid; } catch { /* being written or just released: look again */ }
    if (holder && !alive(holder)) {
      // The holder is gone: one waiter's rename wins; the others' renames find nothing and look again.
      try { renameSync(path, `${path}.gone-${process.pid}`); unlinkSync(`${path}.gone-${process.pid}`); } catch { /* another waiter took it */ }
      continue;
    }
    if (Date.now() - told > 30_000) { say(`suite: waiting for the run of process ${holder || 'starting'} to end (one suite at a time)`); told = Date.now(); }
    await sleep(budget.look_again_every_ms);
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { if (JSON.parse(readFileSync(path, 'utf8')).pid === process.pid) unlinkSync(path); } catch { /* already gone */ }
  };
  process.on('exit', release);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { release(); process.exit(1); });
  return { release };
}
