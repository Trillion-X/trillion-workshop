// src/queued-work.mjs
//
// Purpose
//   A button in the Trillion app ("Ask my AI to look into this" on a goal, "Ask my AI to introduce us" next to a
//   person) asks the person's own AIs to do a job. Trillion runs no model for it: the press keeps one record holding
//   the job in words, and what happens next is the person's own rules over that record kind (src/automations.mjs, run
//   by the trigger engine). Every account starts with one that hands it to whichever of their AIs takes it first
//   (records/starting-rules.json, starting:asked, through the workflow for purpose hand-to-an-agent); a rule the person sets can hand a
//   job to one AI by its agent_id (the workflow's to_agent), so the person's rules decide which AIs are pinged. The
//   handoff then reaches each AI the way all handed work does: take_work, a notice on its next tool reply
//   (src/handoff-notice.mjs), and a signed event at its delivery address when it gave one (src/agent-delivery.mjs).
//   This is src/inbound.mjs's road for what a person writes elsewhere, used for what a person presses here.
//
// Non-negotiable invariants
//   1. The job words come from src/queued-work.json, one row per job; the press sends only the job's id, the values
//      its row names under `context` (each a short line of text, or empty for a name in `optional_context`) and a
//      press key. A job with no row is refused.
//   2. The same press arrives once: the record is named by the BLAKE3 identity of the job id, its context and the press
//      key (the content-identity owner's makeHashCodeHexFromBytes, its first 24 hex characters), so a browser resending
//      after a lost answer writes nothing and sets off no rule; pressing again is new work.
//   3. Nothing here names a job, a screen or an AI: all of that is the row's, the caller's or the person's rules'.
//   4. The record carries the job in words and the context, never files or secrets.
//   5. The record carries two sets of words: `job`, what the AI is asked, and `said`, the same work as the person sees it
//      (their notifications, AI work). A screen shows `said`, never `job`, so the AI's instructions never reach the person.
//   6. The record carries the person's own priority (src/inbound-words.json priority.from_person): a press, or a
//      recording kept for them, is their own words, so every taker serves it ahead of information that arrived for them
//      and is never held back behind other work (src/own-ais-routing.mjs). Without it a
//      recording waited behind 1937 follow-ups and a quota-spent day on 2026-10-04.
//   7. The record names the item it is about (`item`): its own id, unless Trillion itself names the input it belongs
//      to (a recording that came with a message is part of that message, src/voice-memos.mjs). The rules hand one job
//      per item, so a press about an input that already has a job joins it. A page's press never names an item.
//   8. A press may carry the person's steps just before it (`steps`, tools/ui/show/recent-steps): checked against
//      queued-work.json `steps`, kept with the record and added to the job's words. Never part of the press's identity.
//
// Security
//   One store per person. The caller is the person's own signed-in page (the origin check every /work/api write
//   makes, src/worker.mjs), so the context values are the person's own words about their own records.
//
import settings from './queued-work.json' with { type: 'json' };
import { readPress } from './read-a-press.mjs';
import inboundWords from '../../keep-and-wake-ai-sessions-on-this-computer/src/inbound-words.json' with { type: 'json' };
import { itemOfAsked } from '../../shared-code/src/moments.mjs';

// Reading a press is src/read-a-press.mjs, the pure half a page and the tool row load alone; exported here as before.
export { QueuedWorkError, queuedJobs, readPress, readAButtonPress } from './read-a-press.mjs';

const nonempty = value => typeof value === 'string' && value.trim().length > 0;

// eeaf: the person's records ({ write, read }), the writes the trigger engine watches.
// moments: the moment step (src/moments.mjs); a recording asked about close to others (a voice memo, a camera clip) is
// held for their moment and handed off with them, so it carries `moment` and starting:asked leaves it.
export function queuedWork({ eeaf, rules = settings, now = () => new Date(), moments = { place: () => ({}) } }) {
  return {
    // { job_id, context: { name: text }, press_key }, { item? } -> { asked_id, repeated, said }
    queue(press = {}, { item = null } = {}) {
      const { asked_id, ...value } = readPress(press, rules);
      if (eeaf.read(asked_id)) return { asked_id, repeated: true, said: rules.words.done };
      const kept = { ...value, item: nonempty(item) ? item : asked_id, priority: inboundWords.priority.from_person, at: now().toISOString() };
      const { moment = null } = moments.place(itemOfAsked(asked_id, kept));
      eeaf.write([{ id: asked_id, type: rules.record_kind, value: { ...kept, ...(moment ? { moment } : {}) } }], { actor: { by: 'person' } });
      return { asked_id, repeated: false, said: rules.words.done };
    },
  };
}
