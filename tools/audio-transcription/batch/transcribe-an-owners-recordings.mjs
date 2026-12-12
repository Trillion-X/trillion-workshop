// tools/audio-transcription/batch/transcribe-an-owners-recordings.mjs
//
// Purpose: transcribe many of an owner's recordings from Files, with times, and keep the timed segments in the owner's own
// database, reading as few bytes as it can. For each recording:
//   1. a recording the Files result `sound-track` says has no sound is skipped (and one found without sound gets that result),
//   2. its sound kept once (an owner things row of kind recording_sound whose facts.source_identity is the recording; the sound
//      is aligned to the video's time) is read, else the sound is made by do-work/aligned-sound-of-a-video.mjs through the Files
//      stream's sound-only file of the recording (only the sound's bytes). With keep_sound, a sound made here (or one kept
//      before as a WAV) is kept once in the compact form,
//      one keep at a time: mono 16-bit lossless FLAC at 22,050 Hz (keep_sound.sample_rate changes it; at 22,050 Hz every contact
//      of a swing read the same as from the source, 16 kHz moved one, measured Dec 2 2026) in Files as /{day}/{stem}.flac by the
//      direct send road, and its things row in the owner's database. A compact sound not under keep_sound.smaller_than (0.5) of
//      the bytes read is not kept: re-reading the source's exact range is cheaper (compressed sources such as AAC),
//   3. one warm hearing process (batch/hearing_queue.py: the tool's one hearing road, hearing/, Parakeet by default) hears it with segment and word times,
//   4. its segments replace the recording's earlier ones in the owner's table, in the shape the job's `keep` names (DATA),
//   5. a line goes to <state>/done.jsonl (or failed.jsonl) with the bytes read and the times, so a stopped run goes on.
// With read_budget_bytes, no new recording starts once the budget is reached and the recordings already reading finish.
// Set hard_read_budget to reuse only an existing shared reader and to reserve every span attempt, including retries, before
// it reaches Files. Every lane and every recording in the batch draws from the same limit.
// A file named pause in the state folder does the same at once: no new recording starts, the ones reading finish and keep.
// The Files reader and the send road are this Workshop's own tools/live-namespace (FILES_CALLER labels the run's bytes).
// Nothing here names an owner, a table or a column: they are the input's DATA.
//
//   node transcribe-an-owners-recordings.mjs < input.json      (prints one JSON line: counts and seconds)
// Workflow handback wraps the same input as { request: path } on stdin.
// It lives in batch/, not do-work/, so the rows that pack do-work/ do not carry its reach into Files and the search tool.
//   input: { cli, computer, state,          (this computer's run-sql settings' local_reader, when named, reads and writes the SQL here)
//            jobs: [{ identity, name, owner_db, owner? }], keep: { <owner_db>: KEEP }, videos_at_once?,
//            read_budget_bytes?, hard_read_budget?, caller? (each lane reads as <caller>-<n>), largest_sound_bytes? (the stream's per-lane hard cap is the
//            budget plus this), keep_sound?: { made_by, run?, sample_rate?, smaller_than? } (the send road's program comes from
//            FILES_PROGRAM, its vault reader from this computer's run-sql settings, held_value_reader), python?, model? }
//   KEEP: { embed_index_ids?: [descriptor ids made after keeping], entry?: { table, id, label, media, extra }, segment: { table, id, text, start, end, ref?, media?, title?, source?, words?,
//           unit: 's' | 'ms', fixed?: { column: value } }, replace_where?: { column: value } }
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { askThroughTheEngine, contentKindOf, contentKindStatement } from './content-kind.mjs';
import { checkHeardSegments } from './check-heard-segments.mjs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { refuseAProgramInTheInput, sqlReader, throughTheReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

const run = promisify(execFile);
const HERE = fileURLToPath(new URL('.', import.meta.url));
const SQL_TOOL = 'tool:run-sql-in-my-database';
const IDENT = /^[a-z_][a-z0-9_]*$/;
const name = (value, what) => { if (!IDENT.test(String(value))) throw new Error(`${what} must be a plain lower-case name, not ${JSON.stringify(value)}.`); return value; };

// The vector indexes of an owner database made after its recordings are kept: the descriptor ids its keep shape names
// (`embed_index_ids`, DATA), so a run that kept one recording never embeds every other row of every index the database holds
// (Dec 9 2026: 120,306 transcript-video rows had no vector, and a run that kept one recording tried to embed them all and
// did not end). Null when the shape names none, which refreshes every index of the database.
export const embedIndexIds = (keep, database) => { const ids = keep?.[database]?.embed_index_ids; return Array.isArray(ids) && ids.length ? ids : null; };

// The statements that replace one recording's segments in the shape KEEP names (pure, tested).
// A shape with segment.only_when { fact, in: [...] } keeps its rows only for a recording whose `kind` (the fact's value, read
// by the content-kind step or found on the recording's row) is in the list; any other recording, or one with no kind, keeps
// no rows and its earlier rows of this shape are removed.
export const allowedBy = (seg, kind) => !seg.only_when || (Array.isArray(seg.only_when.in) && seg.only_when.in.includes(kind));
export function keepStatements(keep, job, segments, source, { kind } = {}) {
  const seg = keep.segment;
  if (seg.only_when) { name(seg.only_when.fact, 'segment.only_when.fact'); if (!Array.isArray(seg.only_when.in) || !seg.only_when.in.length) throw new Error('segment.only_when needs a non-empty `in` list.'); }
  const allowed = allowedBy(seg, kind);
  const unit = seg.unit === 'ms' ? 1000 : 1;
  const key = job.identity.slice(3, 19);
  const statements = [];
  let ref = null;
  if (keep.entry) {
    const e = keep.entry;
    ref = `${e.id_prefix ?? ''}${key}`;
    if (allowed) statements.push({ sql: `insert into ${name(e.table, 'entry.table')} (${name(e.id, 'entry.id')}, ${name(e.label, 'entry.label')}, ${name(e.media, 'entry.media')}, ${name(e.extra, 'entry.extra')}) values ($1, $2, $3, $4) on conflict (${e.id}) do update set ${e.label} = excluded.${e.label}, ${e.media} = excluded.${e.media}, ${e.extra} = excluded.${e.extra}`,
      params: [ref, job.name.split('/').at(-1), job.identity, JSON.stringify({ source, timed: true, name: job.name })] });
    statements.push({ sql: `delete from ${name(seg.table, 'segment.table')} where ${name(seg.ref, 'segment.ref')} = $1`, params: [ref] });
  } else {
    const extra = Object.entries(keep.replace_where ?? {}).map(([column], i) => ` and ${name(column, 'replace_where')} = $${i + 2}`).join('');
    statements.push({ sql: `delete from ${name(seg.table, 'segment.table')} where ${name(seg.media, 'segment.media')} = $1${extra}`, params: [job.identity, ...Object.values(keep.replace_where ?? {})] });
  }
  if (!allowed) return statements.filter(x => /^delete /.test(x.sql));
  const columns = [['id', 'text'], ['text', 'text'], ['start', unit === 1 ? 'float8' : 'text'], ['end', unit === 1 ? 'float8' : 'text'], ['ref', 'text'], ['media', 'text'], ['title', 'text'], ['source', 'text'], ['words', 'text']]
    .filter(([field]) => seg[field] && (field !== 'ref' || ref));
  const valueOf = (field, s, i) => ({ id: `${seg.id_prefix ?? ''}${ref ?? key}~${String(i).padStart(4, '0')}`, text: s.text,
    start: unit === 1 ? s.start : String(Math.round(s.start * unit)), end: unit === 1 ? s.end : String(Math.round(s.end * unit)),
    ref, media: job.identity, title: job.name.split('/').at(-1), source, words: JSON.stringify(s.words ?? []) })[field];
  const fixed = Object.entries(seg.fixed ?? {});
  const names = [...columns.map(([field]) => name(seg[field], `segment.${field}`)), ...fixed.map(([column]) => name(column, 'segment.fixed'))];
  const selects = [...columns.map((_, i) => `x.c${i}`), ...fixed.map((_, i) => `$${columns.length + 1 + i}`)];
  statements.push({ sql: `insert into ${seg.table} (${names.join(', ')}) select ${selects.join(', ')} from unnest(${columns.map(([, type], i) => `$${i + 1}::${type}[]`).join(', ')}) as x(${columns.map((_, i) => `c${i}`).join(', ')})`,
    params: [...columns.map(([field]) => segments.map((s, i) => valueOf(field, s, i))), ...fixed.map(([, value]) => value)] });
  return statements;
}

// The statement that finds one timed segment of a recording already kept in the shape KEEP names (pure, tested): the entry's
// segments by its reference, else the rows of the recording's media (and replace_where). A shape that keeps words counts only
// a segment whose words column holds a non-empty JSON array.
export function timedSegmentQuery(keep, job) {
  const seg = keep.segment;
  const where = [];
  const params = [];
  if (keep.entry) { where.push(`${name(seg.ref, 'segment.ref')} = $1`); params.push(`${keep.entry.id_prefix ?? ''}${job.identity.slice(3, 19)}`); }
  else {
    where.push(`${name(seg.media, 'segment.media')} = $1`); params.push(job.identity);
    for (const [column, value] of Object.entries(keep.replace_where ?? {})) { where.push(`${name(column, 'replace_where')} = $${params.length + 1}`); params.push(value); }
  }
  if (seg.words) where.push(`${name(seg.words, 'segment.words')} is not null and ${seg.words} not in ('', '[]')`);
  return { sql: `select 1 as timed from ${name(seg.table, 'segment.table')} where ${where.join(' and ')} limit 1`, params };
}

// The value of one Files result answer, whatever wrapper the road gives it.
export const resultValue = answer => { if (!answer) return null; const r = answer.results ?? answer; if (Array.isArray(r)) return r[0]?.value ?? null; return r.value ?? null; };

// The day a recording's derived file is named by: the /{YYYY-MM-DD}/ its own Files name carries, else null (the day it is kept).
export const dayOf = filesName => /^\/(\d{4}-\d{2}-\d{2})\//.exec(filesName ?? '')?.[1] ?? null;

// The owner's things row of a kept sound, the same shape every sound consumer reads (kind recording_sound, id
// thing:<owner>:recording_sound:<16 hex of the recording>, facts.source_identity): a statement (pure, tested).
export function soundThingStatement(job, owner, sound, kept, { made_by, run } = {}) {
  name(owner, 'owner');
  const key = job.identity.slice(3, 19);
  const facts = { source_identity: job.identity, aligned: true, format: kept.format ?? 'wav', bits: 16, start_s: sound.start_s,
    seconds: sound.seconds, sample_rate: kept.sample_rate ?? sound.sample_rate, channels: kept.channels ?? sound.channels,
    codec: kept.codec ?? sound.codec, source_codec: sound.codec, source_sample_rate: sound.sample_rate, source_channels: sound.channels,
    read_bytes: sound.read_bytes, file_bytes: sound.file_bytes, name: kept.name, bytes: kept.bytes, media_type: kept.media_type ?? 'audio/wav',
    made_at: new Date().toISOString(), ...(run ? { run } : {}) };
  return { sql: 'insert into things (id, kind, title, identity, facts, state, made_by) values ($1, $2, $3, $4, $5::jsonb, $6, $7) ' +
    'on conflict (id) do update set identity = excluded.identity, facts = excluded.facts, changed_at = now()',
  params: [`thing:${owner}:recording_sound:${key}`, 'recording_sound', `Sound of ${job.name.split('/').at(-1)}`, kept.identity,
    JSON.stringify(facts), 'working', made_by ?? 'tool:transcribe-an-owners-recordings'] };
}

// The ffmpeg words that make a kept sound compact: one channel, lossless FLAC, 16 bits, at `rate` or the source's own rate.
export const compactArgs = (wav, out, rate) => ['-v', 'error', '-y', '-i', wav, '-ac', '1', ...(rate ? ['-ar', String(rate)] : []),
  '-sample_fmt', 's16', '-c:a', 'flac', '-compression_level', '8', out];

// The tool's own Python environment, made from hearing/requirements.txt (never the system Python); `python` names another.
export const TOOL_PYTHON = join(homedir(), '.local', 'share', 'tool-environments', 'audio-transcription', 'bin', 'python');

// This computer's SQL road to an owner's database (the run-sql settings' local reader when named, else the installed command's
// door): `requestSql` runs one tool request, `sql(database, statements, then)` runs statements and answers their rows.
export function sqlRoad({ cli, computer, home }) {
  const requestSql = sqlReader(home) && throughTheReader(null, home);
  const doorSql = async input => {
    const child = run(cli, ['run-a-tool', SQL_TOOL, '-', ...(computer ? ['--pin', computer] : [])], { maxBuffer: 1 << 26 });
    child.child.stdin.on('error', () => {});
    child.child.stdin.end(JSON.stringify(input));
    const { stdout } = await child;
    return JSON.parse(stdout.slice(stdout.indexOf('{')));
  };
  const sql = async (database, statements, then = 'commit') => {
    const fields = { database, then, statements };
    for (let attempt = 0; ; attempt += 1) {
      try {
        const d = requestSql ? await requestSql(undefined, { tool: SQL_TOOL, input: fields }) : await doorSql(fields);
        const result = d.result;
        const rows = result?.statements ?? result?.rows ?? [];
        const bad = rows.filter(row => row?.error);
        if (result && !d.error && !bad.length) return { ...result, rows };
        throw new Error(JSON.stringify(d.error ?? bad).slice(0, 300));
      } catch (error) { if (attempt >= 5) throw error; await new Promise(r => setTimeout(r, 3000 * (attempt + 1))); }
    }
  };
  return { requestSql, sql };
}

// A worker exit or broken response must fail every waiting recording, not leave lanes waiting forever.
// The existing individual hearing tool has a 20-minute run limit; use that same bound for one active queue job.
export function hearingWorkerRequests(worker, { timeoutMs = 1_200_000 } = {}) {
  let pending = null, stopped = null, chain = Promise.resolve();
  const stop = error => {
    if (stopped) return;
    stopped = error;
    const job = pending;
    pending = null;
    if (job) clearTimeout(job.timer);
    job?.reject(error);
  };
  worker.once('error', stop);
  worker.once('close', (code, signal) => stop(new Error(`Hearing worker closed before a further result (code ${code}, signal ${signal}).`)));
  worker.stdin.on('error', stop);
  worker.stdout.on('error', stop);
  createInterface({ input: worker.stdout }).on('error', stop).on('line', line => {
    if (stopped) return;
    let result;
    try { result = JSON.parse(line); } catch { stop(new Error('Invalid hearing worker response.')); return; }
    if (!pending || result?.out !== pending.out) { stop(new Error('Unexpected hearing worker result path.')); return; }
    const job = pending;
    pending = null;
    clearTimeout(job.timer);
    if (result.error) job.reject(new Error(result.error));
    else job.resolve(result);
  });
  return (wav, out) => {
    const task = chain.then(() => new Promise((resolve, reject) => {
      if (stopped) { reject(stopped); return; }
      const job = pending = { out, resolve, reject };
      job.timer = setTimeout(() => {
        if (pending !== job || stopped) return;
        stop(new Error(`Hearing worker deadline exceeded (${timeoutMs} ms).`));
        // This is the exact child spawned for this batch. Do not send another job to it or wait for cooperation.
        worker.kill('SIGKILL');
      }, timeoutMs);
      try { worker.stdin.write(JSON.stringify({ wav, out }) + '\n', error => { if (error) stop(error); }); }
      catch (error) { stop(error); }
    }));
    chain = task.catch(() => {});
    return task;
  };
}

export async function transcribeRecordings(input, deps = {}) {
  refuseAProgramInTheInput(input);
  const { jobs, keep, state, computer, cli, videos_at_once: atOnce = 4, read_budget_bytes: budget = Infinity, keep_sound: keepSound,
    python = TOOL_PYTHON, model = 'auto', content_kind: contentKind } = input;
  const ask = deps.ask ?? (contentKind ? askThroughTheEngine({ cli, computer: contentKind.ask_computer, run }) : null);
  if (!Array.isArray(jobs) || !keep || !state || !cli) throw new Error('Send cli, state (a folder for done.jsonl), jobs and keep.');
  mkdirSync(state, { recursive: true });
  const doneFile = `${state}/done.jsonl`, failedFile = `${state}/failed.jsonl`;
  const done = new Set(existsSync(doneFile) ? readFileSync(doneFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).identity) : []);
  const todo = jobs.filter(j => !done.has(j.identity));
  // Nothing left to do opens no Files reader, no Whisper and no address.
  if (!todo.length) return { jobs: jobs.length, before: done.size, done: 0, failed: 0, skipped: 0, read_bytes: 0, embedded: [], seconds: 0 };
  const hardBudget = input.hard_read_budget === true;
  if (hardBudget && (!Number.isSafeInteger(budget) || budget <= 0)) throw new Error('A hard Files budget requires positive read_budget_bytes.');
  const spent = { bytes: 0, reserved: 0, refusals: new Set() };
  const capError = () => Object.assign(new Error('read_cap_reached: aggregate Files limit reached'), { code: 'read_cap_reached', permanent: true });
  const reserveSpan = (length, { identity } = {}) => {
    if (typeof identity !== 'string' || !Number.isSafeInteger(length) || length <= 0) {
      throw Object.assign(new Error('Invalid Files range reservation'), { permanent: true });
    }
    if (length > budget - spent.reserved) {
      spent.refusals.add(identity);
      throw capError();
    }
    spent.reserved += length;
  };
  const budgetReached = () => hardBudget ? spent.refusals.size > 0 || spent.reserved >= budget : spent.bytes >= budget;
  // This computer's Files reader (its stream version is the rule for which copy may read; FILES_CALLER labels this run's bytes).
  const files = deps.files ?? (deps.read && !hardBudget ? null : await import('../../live-namespace/do-work/files-stream.mjs'));
  if (hardBudget && typeof files?.boundedSharedReader !== 'function') throw new Error('The current Files tool cannot enforce a shared byte limit.');
  const reader = hardBudget ? await files.boundedSharedReader(reserveSpan) : deps.read ?? await files.directReader();
  const read = Object.assign(async (identity, offset, length) => {
    if (!hardBudget) spent.bytes += length;
    const span = await reader(identity, offset, length);
    if (hardBudget) spent.bytes += span.bytes.length;
    return span;
  }, { call: (...args) => reader.call(...args), counted: (...args) => reader.counted?.(...args) });
  const { requestSql, sql: roadSql } = sqlRoad({ cli, computer, home: deps.home });
  const sql = deps.sql ?? roadSql;
  // The recordings' sound is served by the Files stream (live-namespace files-stream.mjs) over the same counted reader, so
  // aligned-sound reads each one's sound-only file (<identity>/audio). Each lane reads under its own caller label, so the bytes
  // a recording read are exact at any width; the stream's read cap per lane is a hard backstop above the soft budget (a lane
  // can never read more than the budget and one largest sound).
  const lanesAt = Math.max(1, atOnce);
  const callerOf = at => `${input.caller ?? 'transcribe-an-owners-recordings'}-${at + 1}`;
  let stream = null;
  if (!deps.makeSound) {
    const { streamServer } = await import('../../live-namespace/do-work/files-stream.mjs');
    const backstop = !hardBudget && Number.isFinite(budget) ? budget + (input.largest_sound_bytes ?? 250_000_000) : null;
    // This batch starts its own lane labels, so it releases them as their lead (a repeated run keeps the release it has).
    stream = streamServer({ identities: todo.map(job => job.identity), read, caller: callerOf(0),
      release: { lane: 'transcription', lead: 'transcribe-an-owners-recordings', labels: Array.from({ length: lanesAt }, (_, at) => callerOf(at)) },
      read_caps: backstop ? Object.fromEntries(Array.from({ length: lanesAt }, (_, at) => [callerOf(at), backstop])) : {} });
    await new Promise(r => stream.server.listen(0, '127.0.0.1', r));
  }
  const makeSound = deps.makeSound ?? (async (identity, out, at) => {
    const address = `http://127.0.0.1:${stream.server.address().port}${stream.route}${identity}?caller=${encodeURIComponent(callerOf(at))}`;
    const { stdout } = await run(process.execPath, [`${HERE}../do-work/aligned-sound-of-a-video.mjs`, address, out], { maxBuffer: 1 << 24 });
    return JSON.parse(stdout.trim().split('\n').at(-1));
  });
  // One warm Whisper process; jobs go to it in order.
  let hear = deps.hear;
  let worker;
  if (!hear) {
    worker = spawn(python, [`${HERE}hearing_queue.py`, model], { stdio: ['pipe', 'pipe', 'inherit'] });
    const requestHearing = hearingWorkerRequests(worker);
    hear = async (wav, out) => {
      const r = await requestHearing(wav, out);
      return { ...JSON.parse(readFileSync(out, 'utf8')), seconds: r.seconds };
    };
  }
  const source = `the hearing road (tools/audio-transcription hearing/, model ${model}) over the recording's sound read through the Files stream's sound-only file (transcribe-an-owners-recordings)`;
  const counts = { done: 0, failed: 0, skipped: 0, damaged: 0, read_bytes: 0, sounds_kept: 0, sounds_not_smaller: 0, sounds_not_kept: 0 };
  const settleWithoutSound = job => {
    appendFileSync(doneFile, JSON.stringify({ ...job, outcome: 'no_sound_track', segments: 0, at: new Date().toISOString() }) + '\n');
    counts.skipped += 1;
  };
  // A sound made here is kept once, one keep at a time: its compact file by the direct send road, then its things row in the
  // owner's database.
  const keepFile = deps.keepFile ?? (async (path, job, ending) => {
    const key = job.identity.slice(3, 19);
    const folder = `${state}/send/${key}`;
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    const link = join(folder, `${(job.name.split('/').at(-1) || key).replace(/\.[^.]*$/, '')}.${ending}`);
    linkSync(path, link);
    const day = dayOf(job.name);   // the recording's own day names its sound; with none, the day it is kept
    if (day) { const at = new Date(`${day}T12:00:00`); utimesSync(link, at, at); }
    const identity = `1f:${(await run('b3sum', ['--no-names', link])).stdout.trim()}`;
    const bytes = statSync(link).size;
    writeFileSync(`${folder}/list.jsonl`, `${JSON.stringify({ path: link, identity, bytes })}\n`);
    const sender = fileURLToPath(new URL('../../live-namespace/do-work/send-files-from-this-computer.mjs', import.meta.url));
    try {
      const { stdout } = await run(process.execPath, [sender, '--program', process.env.FILES_PROGRAM,
        '--state', `${state}/send-files`, '--list', `${folder}/list.jsonl`, '--priority', 'bulk'], { maxBuffer: 1 << 24, timeout: 900000 });
      for (const line of stdout.split('\n').filter(l => l.startsWith('{'))) {
        const answer = JSON.parse(line);
        const named = [answer.name ?? answer.names].flat()[0];
        if (answer.path === link && !answer.refused && named && answer.identity === identity && (answer.held || answer.read_back)) return { identity, name: named, bytes };
      }
      throw new Error(`the send road kept no ${link.split('/').at(-1)}: ${stdout.slice(-300)}`);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
  let keeping = Promise.resolve();
  const compact = deps.compact ?? (async (wav, out, rate) => { await run(FFMPEG, compactArgs(wav, out, rate)); return statSync(out).size; });
  const keepOnce = (wav, job, sound) => (keeping = keeping.then(async () => {
    const owner = job.owner ?? job.owner_db.replace(/_for_who_runs_it$/, '');
    const flac = `${wav}.flac`;
    try {
      const bytes = await compact(wav, flac, keepSound.sample_rate ?? 22050);
      const limit = (keepSound.smaller_than ?? 0.5) * (sound.read_bytes ?? 0);
      if (!(bytes < limit)) return { not_smaller: true, bytes, read_bytes: sound.read_bytes };
      const kept = { ...await keepFile(flac, job, 'flac'), format: 'flac', codec: 'flac', channels: 1,
        sample_rate: keepSound.sample_rate ?? 22050, media_type: 'audio/flac' };
      await sql(job.owner_db, [soundThingStatement(job, owner, sound, kept, keepSound)]);
      return kept;
    } finally { rmSync(flac, { force: true }); }
  }, () => {}).catch(error => ({ error: String(error.message).slice(0, 300) })));
  let next = 0;
  const t0 = Date.now();
  async function lane(_, at) {
    // A file named pause in the state folder starts no new recording (the ones reading finish and keep); the next run goes on.
    for (let i = next++; i < todo.length && !budgetReached() && !existsSync(`${state}/pause`); i = next++) {
      const job = todo[i];
      const began = Date.now();
      const wav = `${state}/${job.identity.slice(3, 19)}.wav`, out = `${state}/${job.identity.slice(3, 19)}.json`;
      let keptSound = null;
      try {
        if (resultValue(await read.call('read_file_results', { identity: job.identity, kind: 'sound-track' }).catch(() => null))?.present === false) {
          settleWithoutSound(job);
          continue;
        }
        const shape = keep[job.owner_db];
        if (!shape) throw new Error(`keep names no shape for ${job.owner_db}`);
        // One lookup: the owner's kept sound of this recording, and whether the owner marked the recording damaged (facts.damaged
        // on its things row, for example a file with no sample index): a damaged one is skipped, never read again.
        const looked = (await sql(job.owner_db, [
          { sql: "select identity, facts from things where kind = 'recording_sound' and facts->>'source_identity' = $1 limit 1", params: [job.identity] },
          { sql: "select facts->'damaged' as damaged from things where identity = $1 and facts ? 'damaged' limit 1", params: [job.identity] }], 'rollback')).rows ?? [];
        if (looked[1]?.rows?.[0]?.damaged) { counts.damaged += 1; continue; }
        const kept = looked[0]?.rows?.[0];
        let readBytes, audioSeconds = null;
        if (kept?.identity) {
          const found = await read.call('find_file', { name_or_identity: kept.identity });
          // The range reader verifies identity and offset, but it can return a shorter range at its reported EOF.
          // Bind every range's total and length to the held file's exact length before creating or compacting the audio.
          const expectedBytes = found?.byte_length;
          if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
            throw new Error('Invalid kept sound length; existing transcript left unchanged.');
          }
          const parts = [];
          for (let at = 0; at < expectedBytes; at += 32 << 20) {
            const length = Math.min(32 << 20, expectedBytes - at);
            const span = await read(kept.identity, at, length);
            if (span?.total !== expectedBytes || !Buffer.isBuffer(span.bytes) || span.bytes.length !== length) {
              throw new Error('Kept sound range does not match held file length; existing transcript left unchanged.');
            }
            parts.push(span.bytes);
          }
          (await import('node:fs')).writeFileSync(wav, Buffer.concat(parts));
          readBytes = expectedBytes;
          audioSeconds = kept.facts?.seconds ?? null;
          // A sound kept before the compact form (a WAV) is kept again compact, under the same thing; its old name is reported.
          const f = kept.facts ?? {};
          if (keepSound && (f.format ?? 'wav') !== 'flac') {
            keptSound = keepOnce(wav, job, { start_s: f.start_s, seconds: f.seconds, sample_rate: f.source_sample_rate ?? f.sample_rate,
              channels: f.source_channels ?? f.channels, codec: f.source_codec ?? f.codec, read_bytes: f.read_bytes, file_bytes: f.file_bytes })
              .then(answer => ({ ...answer, replaced: { identity: kept.identity, name: f.name ?? null } }));
          }
        } else {
          try {
            const sound = await makeSound(job.identity, wav, at);
            // A decoder can return a WAV and exit zero after a source connection broke. Never keep a transcript of that prefix.
            if (spent.refusals.has(job.identity)) throw capError();
            readBytes = sound.read_bytes ?? 0;
            audioSeconds = sound.seconds ?? null;
            if (keepSound) keptSound = keepOnce(wav, job, sound);
          }
          catch (error) {
            if (!spent.refusals.has(job.identity) && /no sound track/i.test(String(error.stderr ?? error.message))) {
              const result = await read.call('record_file_results', { results: [{ identity: job.identity, kind: 'sound-track', value: { present: false, found_by: 'aligned-sound-of-a-video.mjs' }, produced_by: 'tool:transcribe-an-owners-recordings' }] });
              if (result?.recorded !== 1 && result?.unchanged !== 1) {
                throw new Error('Files refused the sound-track result: ' + (result?.refused?.[0]?.reason ?? 'no result confirmation'));
              }
              settleWithoutSound(job);
              continue;
            }
            throw error;
          }
        }
        const heard = await hear(wav, out);
        // Validate before content classification, any transcript replacement or a done receipt.
        const segments = checkHeardSegments(heard, Boolean(shape.segment.words));
        // What the recording is (DATA `content_kind`): measured, judged through tool:ask-a-model, written onto its things row in the
        // same transaction as its keep; a shape with segment.only_when reads it, or the kind its row already has.
        let kind = null, kindStatement = null;
        if (contentKind) {
          const judged = await contentKindOf(contentKind, segments, { ask, seconds: Number(audioSeconds), requestKey: `content-kind-${job.identity.slice(3, 19)}` });
          kind = judged.content_kind; kindStatement = contentKindStatement(job, judged, contentKind.made_by);
          counts.content_kinds = counts.content_kinds ?? {}; counts.content_kinds[kind ?? 'none'] = (counts.content_kinds[kind ?? 'none'] ?? 0) + 1;
        }
        if (!kind && shape.segment.only_when) {
          const row = await sql(job.owner_db, [{ sql: 'select facts->>$2 as kind from things where identity = $1 and facts ? $2 limit 1', params: [job.identity, shape.segment.only_when.fact] }], 'rollback').catch(() => null);
          kind = row?.rows?.[0]?.kind ?? row?.results?.[0]?.rows?.[0]?.kind ?? null;
        }
        const statements = keepStatements(shape, job, segments, source, { kind });
        if (shape.segment.only_when && !allowedBy(shape.segment, kind)) counts.words_not_kept_as_passages = (counts.words_not_kept_as_passages ?? 0) + 1;
        if (kindStatement) statements.push(kindStatement);
        await sql(job.owner_db, statements);
        const soundKept = keptSound ? await keptSound : null;   // the WAV stays on disk until its keep has read it
        if (soundKept?.identity) counts.sounds_kept += 1; else if (soundKept?.not_smaller) counts.sounds_not_smaller += 1; else if (keptSound) counts.sounds_not_kept += 1;
        counts.done += 1; counts.read_bytes += readBytes;
        appendFileSync(doneFile, JSON.stringify({ identity: job.identity, name: job.name, owner_db: job.owner_db, kept_sound: kept?.identity ?? null, sound_kept: soundKept, read_bytes: readBytes, segments: segments.length, whisper_s: heard.seconds, wall_s: (Date.now() - began) / 1000, at: new Date().toISOString() }) + '\n');
      } catch (error) {
        counts.failed += 1;
        appendFileSync(failedFile, JSON.stringify({ identity: job.identity, name: job.name, error: String(error.stderr || error.message).split('\n').filter(l => /error|refus|no |fail/i.test(l)).slice(-3).join(' | ').slice(0, 600) || String(error.message).slice(0, 600), at: new Date().toISOString() }) + '\n');
      } finally { if (keptSound) await keptSound; rmSync(wav, { force: true }); rmSync(out, { force: true }); }
    }
  }
  await Promise.all(Array.from({ length: lanesAt }, lane));
  worker?.stdin.end();
  if (stream) { stream.server.closeAllConnections(); stream.server.close(); }
  // The new segments get their meaning vectors where the owner's descriptor keeps them (only rows without one are embedded).
  const embedded = [];
  const vectorHost = requestSql && !deps.skipEmbed ? {
    run: async (tool, fields, options) => {
      if (tool !== SQL_TOOL) {
        const { hostOnThisComputer } = await import('../../search-everything-with-one-question/meaning/read-data/host-on-this-computer.mjs');
        return hostOnThisComputer({ cli }).run(tool, fields, options);
      }
      const answer = await requestSql(undefined, { tool, input: fields });
      if (answer.error !== undefined) throw new Error(String(answer.error));
      return answer.result ?? answer;
    },
  } : undefined;
  if (!deps.skipEmbed) for (const database of new Set(jobs.map(j => j.owner_db))) {
    const keepVectors = deps.keepVectors ?? (await import('../../search-everything-with-one-question/meaning/do-work/keep-vectors-of-rows.mjs')).keepVectorsOfRows;
    const index_ids = embedIndexIds(keep, database);
    embedded.push(await keepVectors({ cli, database, computer, ...(index_ids ? { index_ids } : {}) }, vectorHost).catch(error => ({ database, error: error.message })));
  }
  return { jobs: jobs.length, before: done.size, ...counts, files_bytes_read: spent.bytes,
    ...(hardBudget ? { files_bytes_reserved: spent.reserved } : {}), budget_reached: budgetReached(),
    paused: existsSync(`${state}/pause`), embedded, seconds: (Date.now() - t0) / 1000 };
}

// Run as a program whatever path names it: the place is a link to a tree, and a path through a link is not the module's own
// path, so comparing the two strings left a run through the place silent with exit 0 (Dec 2 2026).
const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (process.argv[1] && isMain()) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const request = typeof input?.request === 'string' && Object.keys(input).length === 1
    ? JSON.parse(readFileSync(input.request, 'utf8'))
    : input;
  const answer = await transcribeRecordings(request);
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exit(0);
}
