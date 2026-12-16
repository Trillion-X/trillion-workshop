// src/workspace/queued-run.ts
//
// PURPOSE
//   The road one button press takes to the person's AI and back, with no screen part in it, so a test runs it under plain
//   node. A press is read against its job row here first (press-reading.mjs, with the rows of src/queued-work.json the
//   caller hands in, since a page imports its rows once, in queue-job.ts), then handed as one run of the workflow
//   owner-routes.json queue names (workflow:hand-a-button-press-to-my-ai, started through tool:workflow-run-start, kept in
//   the database of the person's `tasks` place). That workflow reads the press again on the engine
//   (tool:read-a-button-press) and hands its job to whichever of the person's AIs takes it first (workflow:hand-to-an-agent).
//   The answer is that AI's: its step task's result, read from the `tasks` place's table.
//
// NON-NEGOTIABLE INVARIANTS
//   1. A press that its job row refuses, or that does not fit the one fact field a run start carries, never starts a run:
//      it is refused in the rows' own words (press-reading.mjs readPress, runInputOf).
//   2. Every store, table and workflow is DATA: the person's owner-places record (role in queued-run.json) and
//      owner-routes.json queue.workflow. Nothing here names an account or an AI.
//   3. The answer is only what the person's AI handed back: its step task's result (its `show` cards' text, else its
//      text), else its summary (answerText). Nothing here writes words for the AI.
//   4. A wait ends: when the AI's step finishes, when a step of the run stops for good, or when the caller stops it.
//   5. Every tool run goes through the `run` it is handed (the page's door by default), so a test hands in a stand-in.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { runWorkshopTool, type Ran } from '../../../send-requests-to-an-engine/show/workspace/workshop-tool-api.ts';
import { ownerPlaceOf } from '../../../settings/web/src/workspace/owner-place.ts';
import { readPress, runInputOf, largestPress } from './press-reading.mjs';
import ownerRoutes from './owner-routes.json' with { type: 'json' };
import askWords from './ask-my-ai.json' with { type: 'json' };
import road from './queued-run.json' with { type: 'json' };

/** One tool run; the page's door by default. */
export type Runner = <T>(tool: string, input: Record<string, unknown>, requestKey?: string) => Promise<Ran<T>>;
/** One press as a page sends it. */
export type Press = { job_id: string; context: Record<string, string>; press_key: string; steps?: unknown[] };
/** A handed press: `asked_id` is its run's start event, `said` the work in the person's own words. */
export type Handed = { asked_id: string; said: string };
/** The job rows a press is read against (src/queued-work.json), handed in by the page that imports them (queue-job.ts). */
export type Rows = { jobs: { id: string; context: string[]; context_max?: number }[]; context_max: number; press_key_max: number; words: Record<string, string> };

type TasksPlace = { database: string; credential_name: string; table: string; caller: string };
type TaskRow = { status: string; result: unknown; summary: string | null };
type RunShown = { runs?: { tasks?: { id: string; status: string; step: string }[] }[] };

const NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;
const FIELD_BYTES = road.fact_field_bytes - road.wrapper_bytes;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Whether a job row's button has a working road: the queue road is on and its largest press fits one run start. */
export function canHand(jobId: string, rows: Rows): boolean {
  if (!ownerRoutes.queue.shown) return false;
  const row = rows.jobs.find(item => item.id === jobId);
  return Boolean(row) && largestPress(row, rows) <= FIELD_BYTES;
}

async function tasksPlace(run: Runner): Promise<TasksPlace> {
  const place = await ownerPlaceOf<TasksPlace>(road.role, run);
  if (!place || !NAME.test(place.table)) throw new Error(road.words.no_place);
  return place;
}

/** Hands one press to the person's AI: one run of the queue road's workflow. Resolves once the run has started. */
export async function handPress(press: Press, rows: Rows, run: Runner = runWorkshopTool as Runner): Promise<Handed> {
  const read = readPress(press, rows);
  const input = runInputOf(read, press.press_key, FIELD_BYTES, rows);
  const place = await tasksPlace(run);
  const ran = await run<{ event_id?: string }>(road.start_tool, {
    workflow: ownerRoutes.queue.workflow, caller: place.caller, database: place.database, input: { [road.press_field]: input },
  });
  const eventId = ran.result?.event_id;
  if (!eventId) throw new Error(ran.error || rows.words.not_started);
  return { asked_id: eventId, said: read.said };
}

/** The words of a finished step's result (invariant 3). */
export function answerText(job: { result: unknown; summary: string | null }): string {
  const { result } = job;
  if (typeof result === 'string' && result.trim()) return result.trim();
  if (isObject(result)) {
    const cards = Array.isArray(result.show) ? result.show : isObject(result.show) ? [result.show] : [];
    const shown = cards.map(card => (isObject(card) && typeof card.text === 'string' ? card.text.trim() : '')).filter(Boolean);
    if (shown.length) return shown.join('\n\n');
    for (const key of askWords.result_text_keys) if (typeof result[key] === 'string' && (result[key] as string).trim()) return (result[key] as string).trim();
  }
  return job.summary?.trim() ?? '';
}

/** Whether the engine's own run row for this start event says the run stopped for good (queued-run.json runs). */
async function runStopped(run: Runner, place: TasksPlace, askedId: string): Promise<boolean> {
  const { table, event, status, stopped_states: stopped } = road.runs;
  const read = await run<{ rows?: { status: string }[] }>(road.sql_tool, {
    credential_name: place.credential_name,
    sql: `select ${status} as status from ${table} where ${event} = $1`,
    params: [askedId],
    statement_timeout_ms: road.statement_timeout_ms,
  });
  return (read.result?.rows ?? []).some(row => stopped.includes(row.status));
}

// A result read back as text is the JSON the AI handed in; text that is not JSON is its words.
function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}

/** Waits for the AI's step of a handed press to finish and answers its words (invariant 4); an empty string when it
 *  finished without words. */
export async function answerOfHanded(askedId: string, { run = runWorkshopTool as Runner, every = road.look_again_ms, signal }: { run?: Runner; every?: number; signal?: AbortSignal } = {}): Promise<string> {
  const place = await tasksPlace(run);
  for (;;) {
    if (signal?.aborted) throw new DOMException(askWords.stopped, 'AbortError');
    const shown = await run<RunShown>(road.show_tool, { event_id: askedId, database: place.database });
    const tasks = (shown.result?.runs ?? []).flatMap(one => one.tasks ?? []);
    if (tasks.some(task => road.stopped_states.includes(task.status))) throw new Error(road.words.stopped);
    const step = tasks.find(task => task.step === road.answer_step);
    // No AI step yet: a run the engine stopped before making one (a press it refused) ends the wait in words.
    if (!step && await runStopped(run, place, askedId)) throw new Error(road.words.stopped);
    if (step?.status === road.finished_state) {
      const read = await run<{ rows?: TaskRow[] }>(road.sql_tool, {
        credential_name: place.credential_name,
        sql: `select status, result, summary from ${place.table} where id = $1`,
        params: [step.id],
        statement_timeout_ms: road.statement_timeout_ms,
      });
      const row = read.result?.rows?.[0];
      if (row) return answerText({ result: typeof row.result === 'string' ? parsed(row.result) : row.result, summary: row.summary });
    }
    await pause(every);
  }
}
