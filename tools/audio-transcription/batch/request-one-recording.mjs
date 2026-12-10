// tools/audio-transcription/batch/request-one-recording.mjs
//
// Purpose: write the one request tool:transcribe-an-owners-recordings takes for ONE verified footage row, or say there is
// nothing to do. Deterministic: no one answers it.
//   1. the owner's keep shape (DATA: `owner_keep_shape`, the names of the owner's own columns) must be given for the row's owner
//      database; without it the run stops here with an error, it never guesses a table,
//   2. a recording that already has timed segments in that shape (see timedSegmentQuery) makes zero jobs,
//   3. else <state>/request.json is written: cli, computer, state, the one job, the shape and one lane, and its path is answered.
//
// With find_next: { owner_db } in place of footage, it chooses the one recording itself: the owner's newest-keyed footage row of
// a recording kind that has no timed segments in that shape and that no earlier request of this computer already heard (a
// done.jsonl in its state folder, whatever it found: a recording with no speech is heard once) or failed lately (a
// failed.jsonl under retry_failed_after_hours, 24). Why (Dec 9 2026): the engine on the always-on computer cannot run this
// tool (invoke.kind on-your-computer: it answers how to run it, and the step "gave no answer"), so this computer's own wf
// run walks the backlog one recording at a time, from the owner's rows and this computer's state.
//   node request-one-recording.mjs < input.json     (prints one JSON line: { result: { request, jobs } } or { error })
//   input: { footage: { identity, name, owner_db } | find_next: { owner_db, look_at? }, owner_keep_shape, cli, computer?, state_root?,
//            retry_failed_after_hours? }
//   state_root defaults to the transcribe-an-owners-recordings folder under this computer's own state home (XDG_STATE_HOME,
//   else the user's .local/state); the job's own folder under it is its 16-hex key, so a repeated event for one recording
//   shares the folder (and its done.jsonl).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqlRoad, timedSegmentQuery } from './transcribe-an-owners-recordings.mjs';

const IDENTITY = /^1f:[0-9a-f]{64}$/;
const OWNER_DB = /^[a-z_][a-z0-9_]*$/;
const stateHome = () => process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');

// The recording kinds a footage row names by its file name (the same list the workflow's verify step reads).
const RECORDING_NAME = '[.](mp4|mov|mxf|m4a|wav|mp3|mkv|webm)$';
const DAY_MS = 86_400_000;
const NAME = /^[a-z_][a-z0-9_]*$/;

// The footage rows of an owner with no timed segments in the owner's keep shape (pure, tested): one statement, the owner's
// own table and columns from the shape, the rows already timed taken out in one pass (never a lookup per row).
export function untimedFootageQuery(shape, look_at, settledKeys = []) {
  const seg = shape.segment;
  const must = (value, what) => { if (!NAME.test(String(value))) throw new Error(`${what} must be a plain lower-case name, not ${JSON.stringify(value)}.`); return value; };
  const params = [RECORDING_NAME];
  const timed = [];
  for (const [column, value] of Object.entries(shape.replace_where ?? {})) { params.push(value); timed.push(`${must(column, 'replace_where')} = $${params.length}`); }
  if (seg.words) timed.push(`${must(seg.words, 'segment.words')} is not null and ${seg.words} not in ('', '[]')`);
  const column = must(shape.entry ? seg.ref : seg.media, shape.entry ? 'segment.ref' : 'segment.media');
  const mine = shape.entry ? `'${String(shape.entry.id_prefix ?? '').replaceAll("'", "''")}' || substr(t.identity, 4, 16)` : 't.identity';
  params.push(settledKeys);
  const settled = params.length;
  params.push(Number.isInteger(look_at) && look_at > 0 ? look_at : 100);
  return { sql: `select t.identity, t.facts->>'file_name' as name from public.things t
    where t.kind = 'footage' and t.identity ~ '^1f:[0-9a-f]{64}$' and t.facts->>'file_name' ~* $1
    and not exists (
      select 1 from public.things damaged where damaged.identity = t.identity
      and coalesce(damaged.facts->'damaged', 'null'::jsonb) not in ('null', 'false', '0', '""')
    )
    and substr(t.identity, 4, 16) <> all($${settled}::text[])
    and ${mine} not in (select ${column} from ${must(seg.table, 'segment.table')} where ${[`${column} is not null`, ...timed].join(' and ')})
    order by t.identity limit $${params.length}`, params };
}

// The recordings this computer already settled, by their 16-hex state folder: heard (a done.jsonl, whatever it found: a
// recording with no speech is heard once) or failed lately (a failed.jsonl newer than the retry age).
export function settledKeys(root, retryMs, now = Date.now()) {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(key => /^[0-9a-f]{16}$/.test(key) && (existsSync(join(root, key, 'done.jsonl'))
    || (existsSync(join(root, key, 'failed.jsonl')) && now - statSync(join(root, key, 'failed.jsonl')).mtimeMs < retryMs)));
}

async function nextFootage(find, shape, input, root, sql) {
  if (!find || !OWNER_DB.test(String(find.owner_db))) throw new Error('find_next needs owner_db.');
  const retryMs = (Number(input.retry_failed_after_hours) || 24) * 3_600_000;
  const found = await sql(find.owner_db, [untimedFootageQuery(shape, find.look_at, settledKeys(root, retryMs))], 'rollback');
  const row = found.rows?.[0]?.rows?.[0];
  return row ? { identity: row.identity, name: row.name, owner_db: find.owner_db } : null;
}

export async function requestOneRecording(input, deps = {}) {
  const { owner_keep_shape: shape, cli, computer, state_root: root = join(stateHome(), 'transcribe-an-owners-recordings') } = input ?? {};
  let footage = input?.footage;
  if (!footage && input?.find_next) {
    if (!shape?.segment) throw new Error(`owner_keep_shape names no segment shape for ${input.find_next.owner_db}; the owner's keep shape is DATA the workflow's input carries.`);
    if (!cli) throw new Error('Send cli (the installed command).');
    footage = await nextFootage(input.find_next, shape, input, root, deps.sql ?? sqlRoad({ cli, computer, home: deps.home }).sql);
    if (!footage) return { request: '', jobs: 0 };
  }
  if (!footage || !IDENTITY.test(String(footage.identity)) || !String(footage.name ?? '') || !OWNER_DB.test(String(footage.owner_db))) {
    throw new Error('footage needs identity (1f: and 64 hex), name and owner_db.');
  }
  if (!shape?.segment) throw new Error(`owner_keep_shape names no segment shape for ${footage.owner_db}; the owner's keep shape is DATA the workflow's fires_when carries.`);
  if (!cli) throw new Error('Send cli (the installed command).');
  const job = { identity: footage.identity, name: footage.name, owner_db: footage.owner_db };
  const sql = deps.sql ?? sqlRoad({ cli, computer, home: deps.home }).sql;
  const found = await sql(job.owner_db, [timedSegmentQuery(shape, job)], 'rollback');
  if (found.rows?.[0]?.rows?.length) return { request: '', jobs: 0 };
  const state = join(root, job.identity.slice(3, 19));
  mkdirSync(state, { recursive: true });
  const request = join(state, 'request.json');
  // Files keeps a caller's charges across runs. Keep retries of this recording on the
  // same label, apart from other recordings and batches that set their own read cap.
  const caller = `transcribe:${job.identity.slice(3)}`;
  writeFileSync(request, `${JSON.stringify({ cli, ...(computer ? { computer } : {}), state, jobs: [job], keep: { [job.owner_db]: shape }, videos_at_once: 1, caller }, null, 2)}\n`);
  return { request, jobs: 1 };
}

const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (process.argv[1] && isMain()) {
  try {
    process.stdout.write(`${JSON.stringify({ result: await requestOneRecording(JSON.parse(readFileSync(0, 'utf8'))) })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    process.exit(2);
  }
}
