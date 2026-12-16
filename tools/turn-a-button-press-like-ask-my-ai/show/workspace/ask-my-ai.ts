// src/workspace/ask-my-ai.ts
//
// PORTED FROM: src/workspace/queue-job.ts (its sendQueuedJob road, which every "Ask my AI" button already used; this
// adds waiting for what the AI sends back). Since Dec 16 2026 the road is a run of the queue road's workflow and the
// answer is that run's AI step (queued-run.ts), no longer the retired /work/api/queue and /work/api/job-run.
//
// PURPOSE
//   Ask my AI: the one way a screen asks the person's own AI for something and gets the answer back into the screen.
//   Trillion runs no model, holds no AI key and asks no local model: a request is a job row of src/queued-work.json
//   handed to whichever of the person's AIs takes it first (sendQueuedJob), and the answer is what that AI hands back
//   when it finishes its step. Write's Ask AI and the board's Ask my AI both come through here:
//     - `askMyAI(press)` hands the job and resolves with the AI's answer ({ text, items }) once it finishes, or fails
//       with the words of what stands in its way;
//     - `askMyAI(press, { wait: false })` only hands it (the board: its AI puts what it makes into the space itself);
//     - any screen's blind dispatch whose definition id is `ask-my-ai:<job id>` is answered here (answerTarget), with
//       its input's `context` and `request_id`, so a screen asks by DATA (tools/documents shortcut:ask-ai).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every request goes through sendQueuedJob.
//   2. The answer is only what the person's AI handed back (queued-run.ts answerText). Nothing here writes words for the AI.
//   3. The wait ends when the AI's step finishes, when a step of its run stops for good, or when the caller stops it
//      (queued-run.ts answerOfHanded).
//   4. Words are DATA (ask-my-ai.json); nothing here names a screen or a job.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import type { QueueJobPress } from '../../../ui/show/queue-job/QueueJobButton';
import { answerTarget } from '../../../records-door/show/records';
import { sendQueuedJob } from './queue-job';
import { answerOfHanded } from './queued-run.ts';
import words from './ask-my-ai.json';

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** What the person's AI sent back: its words, and the same words as one item per paragraph for a page to place. */
export type AiAnswer = { asked_id: string; said: string; text: string; items: Array<{ text: string }> };

/** Asks the person's own AI. Resolves with its answer, or, with `wait: false`, as soon as the job is handed. */
export async function askMyAI(press: QueueJobPress, options: { signal?: AbortSignal; wait?: boolean } = {}): Promise<AiAnswer> {
  const sent = await sendQueuedJob(press);
  if (options.wait === false) return { ...sent, text: '', items: [] };
  const text = await answerOfHanded(sent.asked_id, { signal: options.signal });
  if (!text) throw new Error(words.no_answer);
  return { ...sent, text, items: text.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean).map(part => ({ text: part })) };
}

// A screen's blind dispatch naming `ask-my-ai:<job id>` (invariant: the screen asks by DATA).
type Execute = { definition_id?: string; input?: { context?: unknown; request_id?: unknown } };
const jobOf = (request: unknown) => {
  const id = String((request as Execute | null)?.definition_id ?? '');
  return id.startsWith(words.definition_prefix) ? id.slice(words.definition_prefix.length) : null;
};
answerTarget('slot::workflow', async request => {
  const job_id = jobOf(request) ?? '';
  const input = (request as Execute).input ?? {};
  const given = isObject(input.context) ? input.context : {};
  const context = Object.fromEntries(Object.entries(given).map(([name, value]) => [name, typeof value === 'string' ? value : value == null ? '' : String(value)]));
  const answer = await askMyAI({ job_id, context, press_key: String(input.request_id ?? Date.now()).slice(0, 100) });
  return { status: 'completed', output: { items: answer.items, text: answer.text }, items: answer.items };
}, { handles: request => jobOf(request) !== null });
