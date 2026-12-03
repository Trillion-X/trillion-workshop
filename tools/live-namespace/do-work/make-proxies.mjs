#!/usr/bin/env node
/**
 * live-namespace/do-work/make-proxies.mjs
 *
 * Purpose
 *   Make a recording's smaller copies of its picture (proxies.json `kinds`), keep each in Files by its own identity, and record it
 *   as the Files result of kind proxy-{kind} on the original's identity, the only record of it. The stream serves a copy to a
 *   reader whose need it meets (files-stream.mjs `?for=READER`, `kindFor`).
 *
 * Invariants
 *   - One deterministic step: the original is read through the Files stream once, in order (ffmpeg over its address), and the
 *     copy is the picture only, at the original's own frame rate, a key frame every `group_seconds` of it, at the kind's height.
 *   - A copy is kept once: a recording whose result is already kept is not read again. A recording no taller than the kind is
 *     its own copy (its result names its own identity) and is not copied.
 *   - The copy is named /{the original's day}/{the original's name without its ending}.{kind}.mp4 (its file's time is the
 *     original's day, which the send road names it by), kept by the direct send road (send-files-from-this-computer.mjs).
 *   - Backfill (`--drain`): the recordings in wanted.jsonl, the first asked first, one at a time, each started only while the
 *     bytes read from the store that day and its own size stay within `backfill.bytes_per_day`; one drain at a time (drain.lock).
 *
 * Usage
 *   node make-proxies.mjs --identity 1f:<hex> [--kind 540p]     make one recording's copy now (at keep time)
 *   node make-proxies.mjs --drain                              make the copies asked for, under the day's budget
 *   FILES_PROXY_STATE names the folder (default ~/.local/state/live-namespace/proxies); FILES_PROGRAM and FILES_VAULT_READER the
 *   direct road, as files-stream.mjs reads them.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { proxies, proxyFolder, sameSettings, streamServer } from './files-stream.mjs';

const run = promisify(execFile);

/** The day a Files name carries (/{YYYY-MM-DD}/...), else null. */
export const dayOf = name => /^\/(\d{4}-\d{2}-\d{2})\//.exec(name ?? '')?.[1] ?? null;
/** A Files name's last part without its ending. */
export const stemOf = name => (String(name ?? '').split('/').at(-1) || 'recording').replace(/\.[^.]*$/, '');
/** Frames of one group: the original's frame rate times the kind's seconds, at least 1. */
export const groupFrames = (fps, kind) => Math.max(1, Math.round(fps * kind.group_seconds));
export { sameSettings };
const rateOf = text => { const [a, b] = String(text ?? '0/1').split('/').map(Number); return b ? a / b : a || 0; };
const valueOf = answer => { const found = answer?.results ?? answer; return Array.isArray(found) ? found[0]?.value ?? null : found?.value ?? null; };

/** The ffmpeg arguments that make a kind's copy of `input` at `out` for an original of `fps` frames a second. */
export function copyArgs(input, out, kind, fps) {
  const group = String(groupFrames(fps, kind));
  return ['-v', 'error', '-y', '-i', input, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `scale=-2:${kind.height}`, '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-preset', kind.preset, '-crf', String(kind.crf), '-g', group, '-keyint_min', group, '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out];
}

/** Keep a made file in Files by the direct send road; answers {identity, name, bytes}. */
async function keepByTheSendRoad(path, folder) {
  const identity = '1f:' + (await run('b3sum', ['--no-names', path])).stdout.trim();
  const bytes = statSync(path).size;
  writeFileSync(join(folder, 'list.jsonl'), JSON.stringify({ path, identity, bytes }) + '\n');
  const sender = fileURLToPath(new URL('./send-files-from-this-computer.mjs', import.meta.url));
  const { stdout } = await run(process.execPath, [sender, '--reader', process.env.FILES_VAULT_READER ?? '', '--program',
    process.env.FILES_PROGRAM || join(process.env.HOME, '.local', 'share', 'live-namespace', 'current', 'live-namespace'),
    '--state', join(folder, '..', 'send-files'), '--list', join(folder, 'list.jsonl'), '--priority', 'bulk'], { maxBuffer: 1 << 24, timeout: 1800000 });
  for (const line of stdout.split('\n').filter(text => text.startsWith('{'))) {
    const answer = JSON.parse(line);
    const name = [answer.name ?? answer.names].flat()[0];
    if (answer.path === path && !answer.refused && name && answer.identity === identity && (answer.held || answer.read_back)) return { identity, name, bytes };
  }
  throw new Error('the send road kept no ' + path.split('/').at(-1) + ': ' + stdout.slice(-300));
}

/**
 * Make `kind`'s copy of `identity` and record it: answers the result's value (or the kept one, when there is one already) and the
 * bytes read. `read` is a Files reader with `.call` (files-stream.mjs `directReader`); `keepFile(path, folder)` keeps a file.
 */
export async function makeProxy({ identity, kind = proxies.kinds[0], read, folder = proxyFolder(), keepFile = keepByTheSendRoad,
  ffmpeg = 'ffmpeg', ffprobe = 'ffprobe' }) {
  const resultKind = 'proxy-' + kind.name;
  const kept = valueOf(await read.call('read_file_results', { identity, kind: resultKind }).catch(() => null));
  // A copy made with the kind's settings now is kept; one made with others (proxies.json changed since) is made again.
  if (kept?.identity && (kept.no_taller_than_the_copy || sameSettings(kept, kind))) return { value: kept, read_bytes: 0, already: true };
  let readBytes = 0;
  const counted = Object.assign(async (...args) => { readBytes += args[2] ?? 0; return read(...args); }, read);
  const { server, route } = streamServer({ identities: [identity], read: counted, caller: 'make-proxies', backfill: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const work = join(folder, 'work', identity.slice(3, 19));
  mkdirSync(work, { recursive: true });
  try {
    const url = 'http://127.0.0.1:' + server.address().port + route + identity + '?caller=make-proxies';
    const probe = JSON.parse((await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=width,height,avg_frame_rate,r_frame_rate', '-of', 'json', url], { maxBuffer: 1 << 20 })).stdout).streams?.[0];
    if (!probe?.height) throw new Error('the recording has no picture');
    const fps = rateOf(probe.avg_frame_rate) || rateOf(probe.r_frame_rate);
    const found = await read.call('find_file', { name_or_identity: identity }).catch(() => ({}));
    const original = [found.name ?? found.names].flat().find(Boolean) ?? '';
    let value;
    if (probe.height <= kind.height) {
      value = { identity, height: probe.height, width: probe.width, fps, no_taller_than_the_copy: true, made_by: 'tool:live-namespace make-proxies.mjs' };
    } else {
      const out = join(work, stemOf(original) + '.' + kind.name + '.mp4');
      await run(ffmpeg, copyArgs(url, out, kind, fps), { maxBuffer: 1 << 24 });
      const day = dayOf(original);
      if (day) { const at = new Date(day + 'T12:00:00'); utimesSync(out, at, at); }
      const keptFile = await keepFile(out, work);
      const shape = JSON.parse((await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
        '-of', 'json', out])).stdout).streams?.[0] ?? {};
      value = { identity: keptFile.identity, name: keptFile.name, bytes: keptFile.bytes, height: shape.height, width: shape.width, fps,
        group_seconds: kind.group_seconds, group_frames: groupFrames(fps, kind), crf: kind.crf, preset: kind.preset,
        made_by: 'tool:live-namespace make-proxies.mjs' };
      try { unlinkSync(out); } catch {}
    }
    await read.call('record_file_results', { results: [{ identity, kind: resultKind, value, produced_by: 'tool:live-namespace make-proxies' }] });
    return { value, read_bytes: readBytes };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** The recordings asked for, the first asked first, each once per kind, less those done. */
export function wantedOf(folder) {
  const lines = existsSync(join(folder, 'wanted.jsonl')) ? readFileSync(join(folder, 'wanted.jsonl'), 'utf8').split('\n').filter(Boolean) : [];
  const done = new Set(existsSync(join(folder, 'done.jsonl'))
    ? readFileSync(join(folder, 'done.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => { const one = JSON.parse(line); return one.identity + ' ' + one.kind; }) : []);
  const seen = new Set(), order = [];
  for (const line of lines) {
    let one; try { one = JSON.parse(line); } catch { continue; }
    const key = one.identity + ' ' + one.kind;
    if (seen.has(key) || done.has(key)) continue;
    seen.add(key);
    order.push({ identity: one.identity, kind: one.kind });
  }
  return order;
}

/** The store bytes read for copies on `day` (spent-{day}.json). */
const spentFile = (folder, day) => join(folder, 'spent-' + day + '.json');
export const spentOn = (folder, day) => (existsSync(spentFile(folder, day)) ? JSON.parse(readFileSync(spentFile(folder, day), 'utf8')).bytes : 0);

/** Make the copies asked for, one at a time, while the day's budget lasts; one drain at a time. */
export async function drain({ folder = proxyFolder(), read, budget = proxies.backfill.bytes_per_day, make = makeProxy, today = () => new Date().toISOString().slice(0, 10) }) {
  mkdirSync(folder, { recursive: true });
  const lock = join(folder, 'drain.lock');
  try {
    const held = Number(readFileSync(lock, 'utf8'));
    if (held && held !== process.pid) { try { process.kill(held, 0); return { running: held }; } catch {} }
  } catch {}
  writeFileSync(lock + '.' + process.pid, String(process.pid));
  renameSync(lock + '.' + process.pid, lock);
  const made = [];
  try {
    for (;;) {
      const next = wantedOf(folder)[0];
      if (!next) break;
      const kind = proxies.kinds.find(one => one.name === next.kind);
      const size = (await read.call('find_file', { name_or_identity: next.identity }).catch(() => ({}))).byte_length ?? 0;
      const day = today();
      if (!kind || spentOn(folder, day) + size > budget) break;
      let outcome;
      try { outcome = await make({ identity: next.identity, kind, read, folder }); }
      catch (error) { outcome = { error: String(error.message).slice(0, 300), read_bytes: 0 }; }
      writeFileSync(spentFile(folder, day), JSON.stringify({ bytes: spentOn(folder, day) + (outcome.read_bytes ?? 0) }));
      appendFileSync(join(folder, 'done.jsonl'), JSON.stringify({ ...next, at: new Date().toISOString(), read_bytes: outcome.read_bytes ?? 0,
        ...(outcome.error ? { error: outcome.error } : { copy: outcome.value?.identity }) }) + '\n');
      made.push({ ...next, ...outcome });
    }
  } finally {
    try { if (Number(readFileSync(lock, 'utf8')) === process.pid) unlinkSync(lock); } catch {}
  }
  return { made };
}

const isProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isProgram()) {
  const words = process.argv.slice(2);
  const flag = name => { const at = words.indexOf(name); return at >= 0 ? words[at + 1] : undefined; };
  const { directReader } = await import('./files-stream.mjs');
  const read = await directReader();
  const job = words.includes('--drain') ? drain({ read })
    : makeProxy({ identity: flag('--identity'), kind: proxies.kinds.find(one => one.name === (flag('--kind') ?? proxies.kinds[0].name)), read });
  job.then(answer => { console.log(JSON.stringify(answer)); process.exit(0); },
    error => { console.error('make-proxies: ' + error.message); process.exit(1); });
}
