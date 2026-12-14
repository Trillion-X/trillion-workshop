// tools/workflows/read-data/workflow-run-holder.mjs
//
// Who may cancel a run. The holder is the run's starter: the actor a door-started run names on its envelope (run.started_by),
// or, for a run the engine started (its wf_runs row's started_by is engine:<wake>, written by the run-start reader in the same
// insert as the run), the account the engine ran it for (run.actor) and every actor one of its steps was given to,
// since the engine starts such a run for no one actor and gives each waiting step to the actor who answers it (Dec 13 2026:
// a duplicate correction run whose step was given to ai:codex-c488c6a0de1f-on-mac could not be cancelled by that actor, so its
// two writes were made by hand). A run that records no starter at all is held by no one, and the refusal says so.
export const UNNAMED = 'the run does not record its starter (neither run.started_by on its envelope nor a wf_runs row); no one is shown to hold it';
export const ENGINE = 'engine:';

/** run: { actor, started_by, given_to: [actor] }; caller: the actor asking. Returns { ok: true } or { ok: false, why }. */
export function holderCheck(run, caller) {
  if (!caller) return { ok: false, why: 'the caller is not known; nothing was done' };
  if (!run?.started_by) return { ok: false, why: UNNAMED };
  if (run.started_by === caller) return { ok: true };
  if (run.started_by.startsWith(ENGINE)) {
    const holders = [run.actor, ...(run.given_to ?? [])].filter(Boolean);
    if (holders.includes(caller)) return { ok: true };
    return { ok: false, why: `the engine started the run (${run.started_by}); it is held by ${holders.join(', ') || 'no one'}, not ${caller}; nothing was done` };
  }
  return { ok: false, why: `the run was started by ${run.started_by}, not ${caller}; nothing was done` };
}
