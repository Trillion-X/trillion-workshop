// tools/audio-transcription/batch/request-one-recording.mjs
//
// Purpose: write the one request tool:transcribe-an-owners-recordings takes for ONE verified footage row, or say there is
// nothing to do. Deterministic: no one answers it.
//   1. the owner's keep shape (DATA: `owner_keep_shape`, the names of the owner's own columns) must be given for the row's owner
//      database; without it the run stops here with an error, it never guesses a table,
//   2. a recording that already has timed segments in that shape (see timedSegmentQuery) makes zero jobs,
//   3. else <state>/request.json is written: cli, computer, state, the one job, the shape and one lane, and its path is answered.
//
//   node request-one-recording.mjs < input.json     (prints one JSON line: { result: { request, jobs } } or { error })
//   input: { footage: { identity, name, owner_db }, owner_keep_shape, cli, computer?, state_root? }
//   state_root defaults to the transcribe-an-owners-recordings folder under this computer's own state home (XDG_STATE_HOME,
//   else the user's .local/state); the job's own folder under it is its 16-hex key, so a repeated event for one recording
//   shares the folder (and its done.jsonl).
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqlRoad, timedSegmentQuery } from './transcribe-an-owners-recordings.mjs';

const IDENTITY = /^1f:[0-9a-f]{64}$/;
const OWNER_DB = /^[a-z_][a-z0-9_]*$/;
const stateHome = () => process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');

export async function requestOneRecording(input, deps = {}) {
  const { footage, owner_keep_shape: shape, cli, computer, state_root: root = join(stateHome(), 'transcribe-an-owners-recordings') } = input ?? {};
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
  writeFileSync(request, `${JSON.stringify({ cli, ...(computer ? { computer } : {}), state, jobs: [job], keep: { [job.owner_db]: shape }, videos_at_once: 1 }, null, 2)}\n`);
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
