// tools/audio-transcription/batch/transcribe-an-owners-recordings.mjs
//
// Purpose: transcribe many of an owner's recordings from Files, with times, and keep the timed segments in the owner's own
// database, reading as few bytes as it can. For each recording:
//   1. a recording the Files result `sound_track` says has no sound is skipped (and one found without sound gets that result),
//   2. its sound kept once (an owner things row of kind recording_sound whose facts.source_identity is the recording; the WAV is
//      aligned to the video's time) is read, else the sound is made by do-work/aligned-sound-of-a-video.mjs, which reads only the
//      sound's byte ranges,
//   3. one warm Whisper process (batch/whisper_queue.py, mlx large-v3-turbo by default) hears it with segment times,
//   4. its segments replace the recording's earlier ones in the owner's table, in the shape the job's `keep` names (DATA),
//   5. a line goes to <state>/done.jsonl (or failed.jsonl) with the bytes read and the times, so a stopped run goes on.
// Nothing here names an owner, a table or a column: they are the input's DATA.
//
//   node transcribe-an-owners-recordings.mjs < input.json      (prints one JSON line: counts and seconds)
// It lives in batch/, not do-work/, so the rows that pack do-work/ do not carry its reach into Files and the search tool.
//   input: { cli, computer, state, jobs: [{ identity, name, owner_db }], keep: { <owner_db>: KEEP }, videos_at_once?, python?, model? }
//   KEEP: { entry?: { table, id, label, media, extra }, segment: { table, id, text, start, end, ref?, media?, title?, source?,
//           unit: 's' | 'ms', fixed?: { column: value } }, replace_where?: { column: value } }
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HERE = fileURLToPath(new URL('.', import.meta.url));
const IDENT = /^[a-z_][a-z0-9_]*$/;
const name = (value, what) => { if (!IDENT.test(String(value))) throw new Error(`${what} must be a plain lower-case name, not ${JSON.stringify(value)}.`); return value; };

// The statements that replace one recording's segments in the shape KEEP names (pure, tested).
export function keepStatements(keep, job, segments, source) {
  const seg = keep.segment;
  const unit = seg.unit === 'ms' ? 1000 : 1;
  const key = job.identity.slice(3, 19);
  const statements = [];
  let ref = null;
  if (keep.entry) {
    const e = keep.entry;
    ref = `${e.id_prefix ?? ''}${key}`;
    statements.push({ sql: `insert into ${name(e.table, 'entry.table')} (${name(e.id, 'entry.id')}, ${name(e.label, 'entry.label')}, ${name(e.media, 'entry.media')}, ${name(e.extra, 'entry.extra')}) values ($1, $2, $3, $4) on conflict (${e.id}) do update set ${e.label} = excluded.${e.label}, ${e.media} = excluded.${e.media}, ${e.extra} = excluded.${e.extra}`,
      params: [ref, job.name.split('/').at(-1), job.identity, JSON.stringify({ source, timed: true, name: job.name })] });
    statements.push({ sql: `delete from ${name(seg.table, 'segment.table')} where ${name(seg.ref, 'segment.ref')} = $1`, params: [ref] });
  } else {
    const extra = Object.entries(keep.replace_where ?? {}).map(([column], i) => ` and ${name(column, 'replace_where')} = $${i + 2}`).join('');
    statements.push({ sql: `delete from ${name(seg.table, 'segment.table')} where ${name(seg.media, 'segment.media')} = $1${extra}`, params: [job.identity, ...Object.values(keep.replace_where ?? {})] });
  }
  const columns = [['id', 'text'], ['text', 'text'], ['start', unit === 1 ? 'float8' : 'text'], ['end', unit === 1 ? 'float8' : 'text'], ['ref', 'text'], ['media', 'text'], ['title', 'text'], ['source', 'text']]
    .filter(([field]) => seg[field] && (field !== 'ref' || ref));
  const valueOf = (field, s, i) => ({ id: `${seg.id_prefix ?? ''}${ref ?? key}~${String(i).padStart(4, '0')}`, text: s.text,
    start: unit === 1 ? s.start : String(Math.round(s.start * unit)), end: unit === 1 ? s.end : String(Math.round(s.end * unit)),
    ref, media: job.identity, title: job.name.split('/').at(-1), source })[field];
  const fixed = Object.entries(seg.fixed ?? {});
  const names = [...columns.map(([field]) => name(seg[field], `segment.${field}`)), ...fixed.map(([column]) => name(column, 'segment.fixed'))];
  const selects = [...columns.map((_, i) => `x.c${i}`), ...fixed.map((_, i) => `$${columns.length + 1 + i}`)];
  statements.push({ sql: `insert into ${seg.table} (${names.join(', ')}) select ${selects.join(', ')} from unnest(${columns.map(([, type], i) => `$${i + 1}::${type}[]`).join(', ')}) as x(${columns.map((_, i) => `c${i}`).join(', ')})`,
    params: [...columns.map(([field]) => segments.map((s, i) => valueOf(field, s, i))), ...fixed.map(([, value]) => value)] });
  return statements;
}

// The value of one Files result answer, whatever wrapper the road gives it.
export const resultValue = answer => { if (!answer) return null; const r = answer.results ?? answer; if (Array.isArray(r)) return r[0]?.value ?? null; return r.value ?? null; };

export async function transcribeRecordings(input, deps = {}) {
  const { jobs, keep, state, computer, cli, videos_at_once: atOnce = 16, python = 'python3', model = 'mlx-community/whisper-large-v3-turbo' } = input;
  if (!Array.isArray(jobs) || !keep || !state || !cli) throw new Error('Send cli, state (a folder for done.jsonl), jobs and keep.');
  mkdirSync(state, { recursive: true });
  const doneFile = `${state}/done.jsonl`, failedFile = `${state}/failed.jsonl`;
  const done = new Set(existsSync(doneFile) ? readFileSync(doneFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l).identity) : []);
  const todo = jobs.filter(j => !done.has(j.identity));
  // Nothing left to do opens no Files reader, no Whisper and no address.
  if (!todo.length) return { jobs: jobs.length, before: done.size, done: 0, failed: 0, skipped: 0, read_bytes: 0, embedded: [], seconds: 0 };
  const read = deps.read ?? await (await import('../../live-namespace/do-work/files-stream.mjs')).directReader();
  const sql = deps.sql ?? (async (database, statements, then = 'commit') => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const child = run(cli, ['run-a-tool', 'tool:run-sql-in-my-database', '-', ...(computer ? ['--pin', computer] : [])], { maxBuffer: 1 << 26 });
        child.child.stdin.on('error', () => {});
        child.child.stdin.end(JSON.stringify({ database, then, statements }));
        const { stdout } = await child;
        const d = JSON.parse(stdout.slice(stdout.indexOf('{')));
        const bad = (d.result?.rows ?? []).filter(r => r?.error);
        if (!d.error && !bad.length) return d.result;
        throw new Error(JSON.stringify(d.error ?? bad).slice(0, 300));
      } catch (error) { if (attempt >= 5) throw error; await new Promise(r => setTimeout(r, 3000 * (attempt + 1))); }
    }
  });
  // One HTTP range address over the one Files reader, for the aligned-sound step (it reads a video by Range requests).
  const server = createServer(async (req, res) => {
    try {
      const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
      if (!m) { res.writeHead(416); return res.end(); }
      const { total, bytes } = await read(decodeURIComponent(req.url.slice(1)), Number(m[1]), Number(m[2]) - Number(m[1]) + 1);
      res.writeHead(206, { 'content-range': `bytes ${m[1]}-${Number(m[1]) + bytes.length - 1}/${total}`, 'content-length': bytes.length });
      res.end(bytes);
    } catch (error) { res.writeHead(502); res.end(String(error.message)); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const proxy = `http://127.0.0.1:${server.address().port}`;
  const makeSound = deps.makeSound ?? (async (identity, out) => {
    const { stdout } = await run(process.execPath, [`${HERE}../do-work/aligned-sound-of-a-video.mjs`, `${proxy}/${identity}`, out], { maxBuffer: 1 << 24 });
    return JSON.parse(stdout.trim().split('\n').at(-1));
  });
  // One warm Whisper process; jobs go to it in order.
  let hear = deps.hear;
  let worker;
  if (!hear) {
    worker = spawn(python, [`${HERE}whisper_queue.py`, model], { stdio: ['pipe', 'pipe', 'inherit'] });
    const waiting = new Map();
    createInterface({ input: worker.stdout }).on('line', line => { const r = JSON.parse(line); waiting.get(r.out)?.(r); waiting.delete(r.out); });
    let chain = Promise.resolve();
    hear = (wav, out) => (chain = chain.then(() => new Promise(resolve => { waiting.set(out, resolve); worker.stdin.write(JSON.stringify({ wav, out }) + '\n'); })))
      .then(r => { if (r.error) throw new Error(r.error); return { ...JSON.parse(readFileSync(out, 'utf8')), seconds: r.seconds }; });
  }
  const source = `whisper ${model} over the recording's sound read by ranges (tools/audio-transcription transcribe-an-owners-recordings)`;
  const counts = { done: 0, failed: 0, skipped: 0, read_bytes: 0 };
  let next = 0;
  const t0 = Date.now();
  async function lane() {
    for (let i = next++; i < todo.length; i = next++) {
      const job = todo[i];
      const began = Date.now();
      const wav = `${state}/${job.identity.slice(3, 19)}.wav`, out = `${state}/${job.identity.slice(3, 19)}.json`;
      try {
        if (resultValue(await read.call('read_file_results', { identity: job.identity, kind: 'sound_track' }).catch(() => null))?.present === false) { counts.skipped += 1; continue; }
        const shape = keep[job.owner_db];
        if (!shape) throw new Error(`keep names no shape for ${job.owner_db}`);
        const kept = (await sql(job.owner_db, [{ sql: "select identity, facts from things where kind = 'recording_sound' and facts->>'source_identity' = $1 limit 1", params: [job.identity] }], 'rollback')).rows?.[0]?.rows?.[0];
        let readBytes;
        if (kept?.identity) {
          const found = await read.call('find_file', { name_or_identity: kept.identity });
          const parts = [];
          for (let at = 0; at < found.byte_length; at += 32 << 20) parts.push((await read(kept.identity, at, Math.min(32 << 20, found.byte_length - at))).bytes);
          (await import('node:fs')).writeFileSync(wav, Buffer.concat(parts));
          readBytes = found.byte_length;
        } else {
          try { readBytes = (await makeSound(job.identity, wav)).read_bytes ?? 0; }
          catch (error) {
            if (/no sound track/i.test(String(error.stderr ?? error.message))) {
              await read.call('record_file_results', { results: [{ identity: job.identity, kind: 'sound_track', value: { present: false, found_by: 'aligned-sound-of-a-video.mjs' }, produced_by: 'tool:transcribe-an-owners-recordings' }] }).catch(() => {});
              counts.skipped += 1; continue;
            }
            throw error;
          }
        }
        const heard = await hear(wav, out);
        const segments = heard.segments.map(s => ({ start: s.start, end: s.end, text: String(s.text).trim() })).filter(s => s.text);
        await sql(job.owner_db, keepStatements(shape, job, segments, source));
        counts.done += 1; counts.read_bytes += readBytes;
        appendFileSync(doneFile, JSON.stringify({ identity: job.identity, name: job.name, owner_db: job.owner_db, kept_sound: kept?.identity ?? null, read_bytes: readBytes, segments: segments.length, whisper_s: heard.seconds, wall_s: (Date.now() - began) / 1000, at: new Date().toISOString() }) + '\n');
      } catch (error) {
        counts.failed += 1;
        appendFileSync(failedFile, JSON.stringify({ identity: job.identity, name: job.name, error: String(error.stderr || error.message).split('\n').filter(l => /error|refus|no |fail/i.test(l)).slice(-3).join(' | ').slice(0, 600) || String(error.message).slice(0, 600), at: new Date().toISOString() }) + '\n');
      } finally { rmSync(wav, { force: true }); rmSync(out, { force: true }); }
    }
  }
  await Promise.all(Array.from({ length: atOnce }, lane));
  worker?.stdin.end();
  server.close();
  // The new segments get their meaning vectors where the owner's descriptor keeps them (only rows without one are embedded).
  const embedded = [];
  if (!deps.skipEmbed) for (const database of new Set(jobs.map(j => j.owner_db))) {
    const { keepVectorsOfRows } = await import('../../search-everything-with-one-question/meaning/do-work/keep-vectors-of-rows.mjs');
    embedded.push(await keepVectorsOfRows({ cli, database, computer }).catch(error => ({ database, error: error.message })));
  }
  return { jobs: jobs.length, before: done.size, ...counts, embedded, seconds: (Date.now() - t0) / 1000 };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const answer = await transcribeRecordings(JSON.parse(readFileSync(0, 'utf8')));
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exit(0);
}
