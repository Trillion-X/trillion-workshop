// harness/wake-handlers/take-open-work.mjs
//
// Purpose
//   A handler for harness/wake-sessions.mjs that gets the work given to this computer done: a full pass of the taker,
//   harness/take-open-work.mjs (claim, run the person's chosen AI headless, record), when the helper starts, again every
//   full_pass_every_minutes (take-open-work.json), and as soon as the runs a pass started have ended, so the next waiting work
//   starts at once, highest priority first. A full pass that sorted nothing and started nothing doubles the wait before
//   the next one, up to idle_pass_most_minutes; a pass that did something brings it back to full_pass_every_minutes.
//
// Non-negotiable invariants
//   1. One full pass at a time: a pass asked for while one runs starts once that one ends, never beside it.
//   2. Nothing runs without the person's chosen AI on this computer (chosen-ai.mjs).
//   3. One timer: starting again stops the earlier one. The timer keeps the helper's process running.
//   4. An idle account is looked at less and less often.
//
import takeOpenWork, { readSettings } from '../take-open-work.mjs';
import { chosenAi } from '../chosen-ai.mjs';

/** One full pass at a time: asked for while one runs, it runs once more after that one ends. Resolves when it ends. */
export function passer({ run, log = () => {} }) {
  let going = null;
  let again = false;
  const pass = () => {
    if (going) { again = true; return going; }
    going = Promise.resolve().then(run).catch(error => log(`Waiting work could not start: ${error.message}`))
      .finally(() => { going = null; if (again) { again = false; pass(); } });
    return going;
  };
  return pass;
}

/**
 * The wait before the next full pass: full_pass_every_minutes after a pass that did something,
 * doubled after each idle pass up to idle_pass_most_minutes.
 */
export function passWait({ every_minutes, most_minutes }) {
  let minutes = every_minutes;
  return {
    after(result) { minutes = result?.idle ? Math.min(most_minutes, minutes * 2) : every_minutes; return minutes; },
    minutes: () => minutes,
  };
}

let fullPass = null;
let timer = null;

// Takes the work waiting now, and looks again on a timer.
export const start = ({ rules, log }) => {
  // No AI chosen here (neither by hand nor in the computer's row): nothing is taken, and the log says so, so a computer
  // that never takes work is seen at once rather than after hours of silence.
  if (!chosenAi(rules)) { log?.(readSettings().words.no_chosen_ai); return null; }
  // Started again: the earlier timer stops, so one timer runs.
  clearTimeout(timer);
  const settings = readSettings();
  const wait = passWait({ every_minutes: settings.full_pass_every_minutes, most_minutes: settings.idle_pass_most_minutes ?? settings.full_pass_every_minutes });
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(fullPass, wait.minutes() * 60_000);
  };
  fullPass = passer({ run: async () => {
    try { wait.after(await takeOpenWork({ afterRuns: () => fullPass() })); }
    finally { schedule(); }
  }, log });
  fullPass();
  return timer;
};
