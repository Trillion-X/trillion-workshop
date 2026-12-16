// src/workspace/media-transcribe-run.ts
//
// PURPOSE
//   The road media-transcribe.ts takes to a recording's words, with no screen part in it, so a test runs it under plain
//   node: the person's one transcriber is asked for one recording by a run of the workflow their `recordings` place names
//   (owner-places record, tools/settings owner-place.ts), started through tool:workflow-run-start, and the words are read
//   where that transcriber keeps them (the place's table, one row per passage, keyed by the recording's Files identity).
//
// NON-NEGOTIABLE INVARIANTS
//   1. The words are the transcriber's own; this reads them and never keeps a second copy.
//   2. A recording whose words are already kept is never asked for again: its kept words are answered at once.
//   3. Every store, table, column and workflow is DATA from the person's own owner-places record (roles `recordings` and
//      `tasks`); nothing here names an account. A person with neither role is told so in words.
//   4. A run's step that stopped for good, or finished with nothing kept (no words said), ends in words, never a wait
//      without end.
//   5. Every tool run goes through the `run` it is handed (the page's door by default), so a test hands in a stand-in.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { runWorkshopTool, type Ran } from '../../../../send-requests-to-an-engine/show/workspace/workshop-tool-api.ts';
import { ownerPlaceOf } from '../../../../settings/web/src/workspace/owner-place.ts';
import words from './media-transcribe.json' with { type: 'json' };

export type TimedWord = { word: string; start: number; end: number };
export type TimedPassage = { start: number; end: number; text: string; speaker?: string; words?: TimedWord[] };
export type Transcript = { text: string; segments: TimedPassage[] };
/** Where a recording's words stand: kept, still being made, failed for good, or never asked for. */
export type RecordingWords =
  | { state: 'ready'; transcript: Transcript }
  | { state: 'making' }
  | { state: 'failed'; why: string }
  | { state: 'none' };
/** One tool run; the page's door by default. */
export type Runner = <T>(tool: string, input: Record<string, unknown>, requestKey?: string) => Promise<Ran<T>>;

/** The person's `recordings` place: where the transcriber keeps timed words, and the workflow that transcribes one now. */
type RecordingsPlace = { credential_name: string; table: string; media: string; source_kind: string; transcribe: string };
/** The person's `tasks` place: the database their runs' tasks are in, and the starter a page's run is recorded as. */
type TasksPlace = { database: string; caller: string };
type PassageRow = { start_s: number; end_s: number; words: string; word_timings: string | null };
type RunShown = { runs?: { tasks?: { id: string; status: string; step: string }[] }[] };

const NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;
const IDENTITY = /^1f:[0-9a-f]{64}$/;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// The run a page started for a recording, so a screen that asks again while it works says it is being made.
const started = new Map<string, string>();

async function places(run: Runner): Promise<{ recordings: RecordingsPlace; tasks: TasksPlace }> {
  const [recordings, tasks] = await Promise.all([ownerPlaceOf<RecordingsPlace>(words.roles.recordings, run), ownerPlaceOf<TasksPlace>(words.roles.tasks, run)]);
  if (!recordings || !tasks) throw new Error(words.no_place);
  if (!NAME.test(recordings.table) || !NAME.test(recordings.media)) throw new Error(words.no_place);
  return { recordings, tasks };
}

const timed = (row: PassageRow): TimedPassage => {
  let parsed: unknown = null;
  try { parsed = row.word_timings ? JSON.parse(row.word_timings) : null; } catch { parsed = null; }
  const list = Array.isArray(parsed) ? parsed as { text?: unknown; start?: unknown; end?: unknown }[] : [];
  const each = list.filter(item => typeof item.text === 'string' && typeof item.start === 'number' && typeof item.end === 'number')
    .map(item => ({ word: item.text as string, start: item.start as number, end: item.end as number }));
  return { start: row.start_s, end: row.end_s, text: row.words, ...(each.length ? { words: each } : {}) };
};

/** The recording's kept timed words, or null when none are kept yet. */
async function keptWords(run: Runner, place: RecordingsPlace, file: string): Promise<Transcript | null> {
  const ran = await run<{ rows?: PassageRow[] }>(words.sql_tool, {
    credential_name: place.credential_name,
    sql: `select start_s, end_s, words, word_timings from ${place.table} where ${place.media} = $1 and source_kind = $2 order by start_s`,
    params: [file, place.source_kind],
    statement_timeout_ms: words.statement_timeout_ms,
  });
  const rows = ran.result?.rows ?? [];
  if (!rows.length) return null;
  const segments = rows.map(timed);
  return { text: segments.map(segment => segment.text.trim()).filter(Boolean).join(' '), segments };
}

/** Where the run a page started stands: its transcribing step finished, stopped for good, or is still working. */
async function runState(run: Runner, database: string, eventId: string): Promise<'finished' | 'stopped' | 'working'> {
  const ran = await run<RunShown>(words.show_tool, { event_id: eventId, database });
  const tasks = (ran.result?.runs ?? []).flatMap(one => one.tasks ?? []);
  if (tasks.some(task => words.stopped_states.includes(task.status))) return 'stopped';
  return tasks.some(task => task.step === words.transcribe_step && task.status === words.finished_state) ? 'finished' : 'working';
}

/** The words said in one uploaded recording (`file`, its `1f:` identity): kept words at once, else the recording is
 *  transcribed now and its words read once they are kept. */
export async function transcribeFile(file: string, { every = words.look_again_ms, language, run = runWorkshopTool as Runner }: { every?: number; language?: string; run?: Runner } = {}): Promise<Transcript> {
  if (language) throw new Error(words.no_language);
  const { recordings, tasks } = await places(run);
  const kept = await keptWords(run, recordings, file);
  if (kept) return kept;
  const ran = await run<{ event_id?: string }>(words.start_tool, {
    workflow: recordings.transcribe, caller: tasks.caller, database: tasks.database, input: { identity: file },
  });
  const eventId = ran.result?.event_id;
  if (!eventId) throw new Error(ran.error || words.not_started);
  started.set(file, eventId);
  try {
    for (;;) {
      await pause(every);
      const heard = await keptWords(run, recordings, file);
      if (heard) return heard;
      const state = await runState(run, tasks.database, eventId);
      if (state === 'stopped') throw new Error(words.stopped);
      // The transcriber heard it and kept no passage: no words are said in it (its words are read once more, since the
      // step finishes just after they are kept).
      if (state === 'finished') {
        const last = await keptWords(run, recordings, file);
        if (last) return last;
        throw new Error(words.no_speech);
      }
    }
  } finally {
    started.delete(file);
  }
}

/** The words of one recording (`file`, its `1f:` identity; `source` is used when no file is given): its kept timed
 *  words, else whether this page is making them now. */
export async function wordsOfRecording(source: string, file: string | null, run: Runner = runWorkshopTool as Runner): Promise<RecordingWords> {
  const identity = file ?? source;
  if (!IDENTITY.test(identity)) return { state: 'none' };
  const { recordings } = await places(run);
  const kept = await keptWords(run, recordings, identity);
  if (kept) return { state: 'ready', transcript: kept };
  return started.has(identity) ? { state: 'making' } : { state: 'none' };
}
