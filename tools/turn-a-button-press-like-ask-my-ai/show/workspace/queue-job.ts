// src/workspace/queue-job.ts
//
// PURPOSE
//   The workspace's one way to ask the person's own AIs for a job with a button: the shared QueueJobButton's props for one
//   job row of src/queued-work.json, each press handed as one run of the queue road's workflow (queued-run.ts handPress)
//   and answered with the row's words. A screen names the job and its context; it never writes the words or the road.
//   The button keeps its loading mark until the AI that took the job hands its answer back (queued-run.ts answerOfHanded).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Labels and sent words come from src/queued-work.json, the same rows the engine reads the press against.
//   2. A refusal (a job no longer offered, a press too long for its road) is shown in the rows' own words.
//   3. Every press goes through sendQueuedJob.
//   4. Every press carries what the person did on the page just before it (tools/ui/show/recent-steps), read once at
//      the press, so the AI sees the path that led to the request.
//   5. A button is drawn only when its road works (queued-run.ts canHand): the queue road is on and the row's largest
//      press fits one run start.

import type { QueueJobButtonProps, QueueJobPress } from '../../../ui/show/queue-job/QueueJobButton';
import { notify } from '../../../ui/show/coss/notifications';
import { recentSteps } from '../../../ui/show/recent-steps';
import { errorWords } from '../../../ui/show/safe-error-card/sanitize-error-text.ts';
import queued from '#tools/turn-a-button-press-like-ask-my-ai/src/queued-work.json' with { type: 'json' };
import { answerOfHanded, canHand, handPress, type Handed } from './queued-run.ts';

/** Hands one press to the person's AI; resolves once its run has started. */
export function sendQueuedJob(press: QueueJobPress): Promise<Handed> {
  return handPress({ ...press, steps: recentSteps() });
}

/** The label a job row gives its button, or null when no row offers that job. */
export const queuedJobLabel = (jobId: string): string | null => queued.jobs.find(row => row.id === jobId)?.label ?? null;

/** The words said once a job was sent. */
export const queuedJobDone = queued.words.done;

/** The button's props for one job about one thing, or null when its road does not work (invariant 5). */
export function queueJobProps(jobId: string, context: Record<string, string>): QueueJobButtonProps | null {
  if (!canHand(jobId)) return null;
  const label = queuedJobLabel(jobId);
  if (!label) return null;
  return {
    label, sentLabel: queued.words.sent, job: jobId, context, send: sendQueuedJob,
    onSent: answer => notify((answer as { said?: string } | null)?.said || queued.words.done, { kind: 'done' }),
    onFailed: error => notify(errorWords(error), { kind: 'error' }),
    // The button shows the loading mark until the AI that took this press hands its answer back.
    follow: (answer, done) => {
      const about = (answer as { asked_id?: string } | null)?.asked_id;
      if (!about) { done(); return () => {}; }
      const stop = new AbortController();
      answerOfHanded(about, { signal: stop.signal }).then(done, () => { if (!stop.signal.aborted) done(); });
      return () => stop.abort();
    },
  };
}
