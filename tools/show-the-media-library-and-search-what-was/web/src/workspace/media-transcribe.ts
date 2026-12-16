// src/workspace/media-transcribe.ts
//
// PURPOSE
//   Work out the words said in recordings from the page, with the person's one transcriber: the page starts a run of the
//   workflow their `recordings` place names (owner-places record, tools/settings owner-place.ts), which has their computer
//   transcribe that one recording now with workflow:transcribe-an-owners-recordings, and the page reads the timed words
//   where that transcriber keeps them (the place's table, one row per passage, keyed by the recording's Files identity).
//   Media's editor Words panel and a file's page both start transcription here, so a recording is transcribed the same
//   way from anywhere, and the same recordings the transcriber walks by itself are never heard twice.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The words are the transcriber's own, kept in the owner's passages; the page shows what is kept and never keeps a
//      second copy.
//   2. Only an uploaded audio or video file can be transcribed: its bytes are in the person's files (`1f:` identity).
//   3. Every store, table, column and workflow is DATA from the person's own owner-places record (roles `recordings` and
//      `tasks`); nothing here names an account. A person with neither role is told so in words.
//   4. A run is started through tool:workflow-run-start and read back through tool:workflow-run-show: a step that failed
//      for good rejects with its own words; nothing is answered in its place.
//   5. Progress and the result are shared notifications (tools/ui notify); nothing here draws its own controls.
//   6. The transcriber hears the language itself: a request to hear a recording in a chosen language is refused in words,
//      never passed on as if it were honoured.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { notify } from '../../../../ui/show/coss/notifications';
import { copyTextToClipboard } from '../../../../ui/show/clipboard/copy-text.ts';
import { runWorkshopTool } from '../../../../send-requests-to-an-engine/show/workspace/workshop-tool-api.ts';
import { ownerPlaceOf } from '../../../../settings/web/src/workspace/owner-place.ts';
import { errorWords } from '../../../../ui/show/safe-error-card/sanitize-error-text.ts';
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

/** The person's `recordings` place: where the transcriber keeps timed words, and the workflow that transcribes one now. */
type RecordingsPlace = { credential_name: string; table: string; media: string; source_kind: string; transcribe: string };
/** The person's `tasks` place: the database their runs' tasks are in, and the starter a page's run is recorded as. */
type TasksPlace = { database: string; caller: string };
type PassageRow = { start_s: number; end_s: number; words: string; word_timings: string | null };
type RunShown = { runs?: { tasks?: { id: string; status: string; step: string }[] }[] };

const NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// The run a page started for a recording, so a screen that asks again while it works says it is being made.
const started = new Map<string, string>();

/** A recording whose words can be worked out here: its bytes are uploaded and it is sound or video. */
export const canTranscribe = (item: { file: string | null; media_kind: string | null; media_type: string | null }) =>
  Boolean(item.file && /^1f:[0-9a-f]{64}$/.test(item.file)) && (['audio', 'video'].includes(item.media_kind ?? '') || /^(audio|video)\//.test(item.media_type ?? ''));

async function places(): Promise<{ recordings: RecordingsPlace; tasks: TasksPlace }> {
  const [recordings, tasks] = await Promise.all([ownerPlaceOf<RecordingsPlace>(words.roles.recordings), ownerPlaceOf<TasksPlace>(words.roles.tasks)]);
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
async function keptWords(place: RecordingsPlace, file: string): Promise<Transcript | null> {
  const ran = await runWorkshopTool<{ rows?: PassageRow[] }>(words.sql_tool, {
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
async function runState(database: string, eventId: string): Promise<'finished' | 'stopped' | 'working'> {
  const ran = await runWorkshopTool<RunShown>(words.show_tool, { event_id: eventId, database });
  const tasks = (ran.result?.runs ?? []).flatMap(run => run.tasks ?? []);
  if (tasks.some(task => words.stopped_states.includes(task.status))) return 'stopped';
  return tasks.some(task => task.step === words.transcribe_step && task.status === words.finished_state) ? 'finished' : 'working';
}

/** The words said in one uploaded recording (`file`, its `1f:` identity): kept words at once, else the recording is
 *  transcribed now and its words read once they are kept. */
export async function transcribeFile(file: string, { every = words.look_again_ms, language }: { every?: number; language?: string } = {}): Promise<Transcript> {
  if (language) throw new Error(words.no_language);
  const { recordings, tasks } = await places();
  const kept = await keptWords(recordings, file);
  if (kept) return kept;
  const ran = await runWorkshopTool<{ event_id?: string }>(words.start_tool, {
    workflow: recordings.transcribe, caller: tasks.caller, database: tasks.database, input: { identity: file },
  });
  const eventId = ran.result?.event_id;
  if (!eventId) throw new Error(ran.error || words.not_started);
  started.set(file, eventId);
  try {
    for (;;) {
      await pause(every);
      const heard = await keptWords(recordings, file);
      if (heard) return heard;
      const state = await runState(tasks.database, eventId);
      if (state === 'stopped') throw new Error(words.stopped);
      // The transcriber heard it and kept no passage: no words are said in it (its words are read once more, since the
      // step finishes just after they are kept).
      if (state === 'finished') {
        const last = await keptWords(recordings, file);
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
export async function wordsOfRecording(source: string, file: string | null): Promise<RecordingWords> {
  const identity = file ?? source;
  if (!/^1f:[0-9a-f]{64}$/.test(identity)) return { state: 'none' };
  const { recordings } = await places();
  const kept = await keptWords(recordings, identity);
  if (kept) return { state: 'ready', transcript: kept };
  return started.has(identity) ? { state: 'making' } : { state: 'none' };
}

const excerpt = (text: string) => (text.length > 280 ? `${text.slice(0, 277).trimEnd()}…` : text);

/** Transcribe each recording, with one progress card that ends by showing the words; `changed` runs as each finishes. */
export async function transcribeRecordings(items: { file: string; title: string }[], changed: () => void = () => {}): Promise<void> {
  if (!items.length) return;
  const total = items.length;
  const card = notify(total === 1 ? `Transcribing ${items[0].title}` : `Transcribing ${total} recordings`, {
    kind: 'transcription', progress: { value: null, label: total === 1 ? 'Listening for the words' : `0 of ${total} done` },
  });
  let done = 0;
  const heard: { title: string; text: string }[] = [];
  const failed: string[] = [];
  await Promise.all(items.map(async item => {
    try { heard.push({ title: item.title, text: (await transcribeFile(item.file)).text }); } catch (error) { failed.push(`${item.title}: ${errorWords(error)}`); }
    done += 1;
    if (total > 1) card.update({ progress: { value: done / total, label: `${done} of ${total} done` } });
    changed();
  }));
  const said = heard.map(item => (heard.length === 1 ? item.text : `${item.title}\n${item.text}`)).join('\n\n');
  card.finish({
    title: !heard.length ? (total === 1 ? 'The words could not be worked out' : 'No recording could be transcribed')
      : heard.length === 1 ? `What is said in ${heard[0].title}` : `${heard.length} transcripts ready`,
    kind: heard.length ? 'done' : 'error',
    detail: [heard.length ? excerpt(said) : '', ...failed].filter(Boolean).join('\n\n'),
    actions: heard.length ? [{ label: heard.length === 1 ? 'Copy the words' : 'Copy them all', dismisses: false, onAction: async () => { if (!(await copyTextToClipboard(said))) notify('The words could not be copied', { kind: 'error' }); } }] : [],
    timeout: 0,
  });
}
