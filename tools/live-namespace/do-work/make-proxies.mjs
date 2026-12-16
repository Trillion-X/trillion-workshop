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
 *   node make-proxies.mjs --identity 1f:<hex> --grade GRADE.json  make the recording's graded copy ({filter, tables}: makeGradedCopy),
 *                                                              the preview copy with that grade on it, recorded as graded-{grade}
 *   FILES_PROXY_STATE names the folder (default ~/.local/state/live-namespace/proxies); FILES_PROGRAM and this computer's vault
 *   reader (held_value_reader in the run-sql settings, vault-reader.mjs) the direct road, as files-stream.mjs reads them.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { claimPreviewDrain, reserveCallerRead } from './caller-read-budget.mjs';
import { settingsFile, vaultReader } from './vault-reader.mjs';
import { gradedResultKind, kindFor, pixelFormatOf, proxies, proxyFolder, sameSettings, streamServer } from './files-stream.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';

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
    '-pix_fmt', pixelFormatOf(kind), '-movflags', '+faststart', out];
}

/** Keep a made file in Files by the direct send road; answers {identity, name, bytes}. */
export async function keepByTheSendRoad(path, folder, environment = process.env, home = undefined) {
  // No vault reader named: the send road would fail with an unreadable message after the copy was made (Dec 3 2026, 14 copies).
  // Say so before any work.
  if (!vaultReader(home)) throw new Error(`this computer keeps no run-sql settings file ${settingsFile(home)}, so it names no vault reader and no copy can be kept`);
  const identity = '1f:' + (await run('b3sum', ['--no-names', path])).stdout.trim();
  const bytes = statSync(path).size;
  writeFileSync(join(folder, 'list.jsonl'), JSON.stringify({ path, identity, bytes }) + '\n');
  const sender = fileURLToPath(new URL('./send-files-from-this-computer.mjs', import.meta.url));
  const { stdout } = await run(process.execPath, [sender, '--program',
    environment.FILES_PROGRAM || join(environment.HOME, '.local', 'share', 'live-namespace', 'current', 'live-namespace'),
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
  ffmpeg = FFMPEG, ffprobe = 'ffprobe', max_read_bytes = Infinity, reserve_extra = () => false }) {
  const resultKind = 'proxy-' + kind.name;
  const kept = valueOf(await read.call('read_file_results', { identity, kind: resultKind }).catch(() => null));
  // A copy made with the kind's settings now is kept; one made with others (proxies.json changed since) is made again.
  if (kept?.identity && (kept.no_taller_than_the_copy || sameSettings(kept, kind))) return { value: kept, read_bytes: 0, already: true };
  let readBytes = 0;
  const count = length => {
    const extra = length - (max_read_bytes - readBytes);
    if (extra > 0) {
      if (!reserve_extra(extra)) {
        throw Object.assign(new Error('The preview has spent its Files read reservation.'), { code: 'read_cap_reached', permanent: true });
      }
      max_read_bytes += extra;
    }
    readBytes += length;
  };
  const counted = Object.assign(async (id, offset, length, limit, onPart, extra) => {
    count(length);
    return read(id, offset, length, limit, onPart, {
      ...extra,
      reserveRetry: retry => { count(retry); extra?.reserveRetry?.(retry); },
    });
  }, read);
  const { server, route } = streamServer({ identities: [identity], read: counted, caller: 'make-proxies', release: { lane: 'preview-drain', lead: 'make-proxies' }, proxy_folder: folder, backfill: () => {} });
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
        group_seconds: kind.group_seconds, group_frames: groupFrames(fps, kind), crf: kind.crf, preset: kind.preset, pix_fmt: pixelFormatOf(kind),
        made_by: 'tool:live-namespace make-proxies.mjs' };
      try { unlinkSync(out); } catch {}
    }
    await read.call('record_file_results', { results: [{ identity, kind: resultKind, value, produced_by: 'tool:live-namespace make-proxies' }] });
    return { value, read_bytes: readBytes };
  } catch (error) {
    throw Object.assign(error, { read_bytes: readBytes });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/**
 * A grade a graded copy carries: its ffmpeg filter text (`format=gbrp16le,lut3d=file=a.cube,...`) and the identity of each table it
 * reads, by the name the filter gives it. Refused when the filter reads a file it does not name a table for, names a table by a path
 * that leaves its folder, or holds a ${...} the renderer would fill in.
 */
export function gradeOf(filter, tables) {
  if (typeof filter !== 'string' || !filter.trim()) throw new Error('A graded copy needs its grade\'s filter text.');
  if (filter.includes('${')) throw new Error('A grade with ${...} in it is filled in at render time, so no graded copy carries it.');
  const read = [...filter.matchAll(/file=([^,:\s]+)/g)].map(match => match[1]);
  const named = Object.fromEntries(read.map(name => [name, tables?.[name]]));
  for (const [name, identity] of Object.entries(named)) {
    if (!/^1f:[0-9a-f]{64}$/.test(identity ?? '')) throw new Error(`The grade reads ${name}, which has no identity.`);
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`The grade's table ${name} is not inside its folder.`);
  }
  return { filter: filter.trim(), tables: Object.fromEntries(Object.entries(named).sort(([a], [b]) => a.localeCompare(b))) };
}
/** A grade's identity: its filter text and its tables' identities. The same grade gives the same identity wherever it is asked. */
export const gradeIdentity = grade => makeHashCodeHexFromJson({ protocol: 'graded-copy/1', filter: grade.filter, tables: grade.tables });

/** The ffmpeg arguments that put `grade` on the copy at `input`, at the copy's own size, rate and key frames. */
export function gradedArgs(input, out, kind, fps, grade) {
  const group = String(groupFrames(fps, kind));
  const look = `setparams=colorspace=bt709,format=gbrp16le,${grade.filter},scale=out_range=tv:out_color_matrix=bt709,format=${pixelFormatOf(kind)},`
    + 'setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709';
  return ['-v', 'error', '-y', '-i', input, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', look, '-fps_mode', 'passthrough',
    '-c:v', 'libx264', '-preset', kind.preset, '-crf', String(kind.crf), '-g', group, '-keyint_min', group, '-sc_threshold', '0',
    '-pix_fmt', pixelFormatOf(kind), '-movflags', '+faststart', out];
}

/**
 * Make a recording's graded copy: its `kind` copy (the preview's, proxies.json readers.preview) with `grade` put on it, kept in Files by
 * its own identity and recorded as the Files result of kind graded-{the grade's identity} on the original's identity, which names the
 * copy it was made from, the grade and its tables. Made once per recording and grade: a kept one is answered as it is. A preview that
 * reads it renders no grade of its own. Why (Dec 16 2026): the grade's eight lut3d tables cost about 2 s of every 24.4 s preview
 * segment, made again for every version and every view.
 */
export async function makeGradedCopy({ identity, grade, kind = kindFor(proxies.readers.preview), read, folder = proxyFolder(), keepFile = keepByTheSendRoad,
  ffmpeg = FFMPEG, ffprobe = 'ffprobe' }) {
  const gradeId = gradeIdentity(grade);
  const resultKind = gradedResultKind(gradeId);
  const kept = valueOf(await read.call('read_file_results', { identity, kind: resultKind }).catch(() => null));
  if (kept?.identity && kept.grade === gradeId && sameSettings(kept, kind)) return { value: kept, read_bytes: 0, already: true };
  const base = valueOf(await read.call('read_file_results', { identity, kind: 'proxy-' + kind.name }).catch(() => null));
  if (!base?.identity || base.no_taller_than_the_copy || !sameSettings(base, kind)) {
    throw new Error(`${identity} has no ${kind.name} copy with its kind's settings yet, and a graded copy is made from that copy.`);
  }
  const tables = Object.entries(grade.tables);
  let readBytes = 0;
  const counted = Object.assign(async (id, offset, length, ...rest) => { readBytes += length; return read(id, offset, length, ...rest); }, read);
  const { server, route } = streamServer({ identities: [base.identity, ...new Set(tables.map(([, table]) => table))], read: counted, caller: 'make-proxies',
    release: { lane: 'preview-drain', lead: 'make-proxies' }, proxy_folder: folder, backfill: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const work = join(folder, 'work', `${identity.slice(3, 19)}-${gradeId.slice(3, 19)}`);
  mkdirSync(work, { recursive: true });
  try {
    const address = id => 'http://127.0.0.1:' + server.address().port + route + id + '?caller=make-proxies';
    for (const [name, table] of tables) {
      const answer = await fetch(address(table));
      if (!answer.ok) throw new Error(`the grade's table ${name} could not be read (${answer.status})`);
      mkdirSync(dirname(join(work, name)), { recursive: true });
      writeFileSync(join(work, name), Buffer.from(await answer.arrayBuffer()));
    }
    const found = await read.call('find_file', { name_or_identity: identity }).catch(() => ({}));
    const original = [found.name ?? found.names].flat().find(Boolean) ?? '';
    const out = join(work, `${stemOf(original)}.graded-${gradeId.slice(3, 11)}.mp4`);
    await run(ffmpeg, gradedArgs(address(base.identity), out, kind, base.fps, grade), { cwd: work, maxBuffer: 1 << 24 });
    const day = dayOf(original);
    if (day) { const at = new Date(day + 'T12:00:00'); utimesSync(out, at, at); }
    const keptFile = await keepFile(out, work);
    const shape = JSON.parse((await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', out])).stdout).streams?.[0] ?? {};
    // The copy's settings are its kind's, as the copy it was made from has them (its height included), so a kind changed since makes it again.
    const value = { identity: keptFile.identity, name: keptFile.name, bytes: keptFile.bytes, height: base.height, width: shape.width, fps: base.fps,
      group_seconds: kind.group_seconds, group_frames: groupFrames(base.fps, kind), crf: kind.crf, preset: kind.preset, pix_fmt: pixelFormatOf(kind),
      grade: gradeId, grade_filter: grade.filter, grade_tables: grade.tables, made_from: { original: identity, copy: base.identity, copy_kind: kind.name },
      made_by: 'tool:live-namespace make-proxies.mjs' };
    try { unlinkSync(out); } catch {}
    await read.call('record_file_results', { results: [{ identity, kind: resultKind, value, produced_by: 'tool:live-namespace make-proxies' }] });
    // Read back where the stream will look for it: a record Files did not keep is a failure, never a made copy.
    const readBack = valueOf(await read.call('read_file_results', { identity, kind: resultKind }));
    if (readBack?.identity !== value.identity || readBack?.grade !== gradeId) throw new Error(`Files did not keep the graded copy's record ${resultKind} on ${identity}.`);
    return { value, read_bytes: readBytes };
  } catch (error) {
    throw Object.assign(error, { read_bytes: readBytes });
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
    order.push({ identity: one.identity, kind: one.kind, ...(one.caller ? { caller: one.caller } : {}),
      ...(one.read_cap_bytes === undefined ? {} : { read_cap_bytes: one.read_cap_bytes }) });
  }
  return order;
}

/** The store bytes read for copies on `day` (spent-{day}.json). */
const spentFile = (folder, day) => join(folder, 'spent-' + day + '.json');
export const spentOn = (folder, day) => (existsSync(spentFile(folder, day)) ? JSON.parse(readFileSync(spentFile(folder, day), 'utf8')).bytes : 0);

function saveSpent(folder, day, bytes) {
  const file = spentFile(folder, day);
  writeFileSync(file + '.' + process.pid, JSON.stringify({ bytes }));
  renameSync(file + '.' + process.pid, file);
}

/** Make the copies asked for, one at a time, while the day's budget lasts; one drain at a time. */
export async function drain({ folder = proxyFolder(), read, budget = proxies.backfill.bytes_per_day, make = makeProxy, today = () => new Date().toISOString().slice(0, 10) }) {
  const claim = claimPreviewDrain(folder);
  if (claim.running) return claim;
  const made = [], tried = new Set(), held = [];
  try {
    for (;;) {
      const next = wantedOf(folder).find(one => !tried.has(one.identity + ' ' + one.kind));
      if (!next) break;
      tried.add(next.identity + ' ' + next.kind);
      const kind = proxies.kinds.find(one => one.name === next.kind);
      const size = (await read.call('find_file', { name_or_identity: next.identity }).catch(() => ({}))).byte_length;
      const day = today();
      if (!kind || !Number.isSafeInteger(size) || size <= 0) { held.push(next); continue; }
      const dayBefore = spentOn(folder, day);
      if (size > budget - dayBefore) break;
      // Reserve the whole copy before any read. Foreground calls and other streams see it even while the copy is still running.
      // A label no lead has released reserves nothing: its copy is held, as one over its cap is.
      const reserve = bytes => {
        if (!next.caller) return undefined;
        try { return reserveCallerRead(folder, next.caller, bytes, { cap: next.read_cap_bytes, copy: true }); }
        catch (error) { if (error.code === 'caller_not_released') return null; throw error; }
      };
      const settle = reserve(size);
      if (settle === null) { held.push(next); continue; }
      // A stopped drain can have spent bytes that never reached its report. Keep the conservative charge before opening them.
      let reserved = size;
      saveSpent(folder, day, dayBefore + reserved);
      const reserveExtra = bytes => {
        if (bytes > budget - dayBefore - reserved || reserve(bytes) === null) return false;
        reserved += bytes;
        saveSpent(folder, day, dayBefore + reserved);
        return true;
      };
      let outcome;
      try { outcome = await make({ identity: next.identity, kind, read, folder, max_read_bytes: size, reserve_extra: reserveExtra }); }
      catch (error) { outcome = { error: String(error.message).slice(0, 300), read_bytes: error.read_bytes ?? reserved }; }
      const used = outcome.read_bytes ?? reserved;
      if (used > reserved || (reserved > size && used !== reserved)) throw new Error('The preview exceeded or misreported its read reservation.');
      saveSpent(folder, day, dayBefore + used);
      settle?.(Math.min(used, size));
      const line = { ...next, at: new Date().toISOString(), read_bytes: used };
      made.push({ ...next, ...outcome });
      // A failure is not done: it is noted in failed.jsonl and the drain stops, so the recording is made again by the next drain
      // (Files unreachable fails every recording alike; Dec 3 2026, 2:23 AM CST a failure was written as done and never made).
      if (outcome.error) {
        appendFileSync(join(folder, 'failed.jsonl'), JSON.stringify({ ...line, error: outcome.error }) + '\n');
        break;
      }
      appendFileSync(join(folder, 'done.jsonl'), JSON.stringify({ ...line, copy: outcome.value?.identity }) + '\n');
    }
  } finally {
    claim.release();
  }
  return { made, held };
}

const isProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isProgram()) {
  const words = process.argv.slice(2);
  const flag = name => { const at = words.indexOf(name); return at >= 0 ? words[at + 1] : undefined; };
  const { directReader } = await import('./files-stream.mjs');
  const read = await directReader();
  // --grade FILE.json ({filter, tables}): the recording's graded copy (makeGradedCopy) instead of a kind's copy.
  const gradeFile = flag('--grade');
  const job = words.includes('--drain') ? drain({ read })
    : gradeFile ? (() => { const asked = JSON.parse(readFileSync(gradeFile, 'utf8')); return makeGradedCopy({ identity: flag('--identity'), grade: gradeOf(asked.filter, asked.tables), read }); })()
    : makeProxy({ identity: flag('--identity'), kind: proxies.kinds.find(one => one.name === (flag('--kind') ?? proxies.kinds[0].name)), read });
  job.then(answer => { console.log(JSON.stringify(answer)); process.exit(0); },
    error => { console.error('make-proxies: ' + error.message); process.exit(1); });
}
