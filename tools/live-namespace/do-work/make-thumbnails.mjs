#!/usr/bin/env node
/**
 * live-namespace/do-work/make-thumbnails.mjs
 *
 * Purpose
 *   Make the small picture of each of the person's files once per content identity and keep it as the file's Files result of kind
 *   thumbnails.json `result_kind` (one field per size, `size_<N>`, base64, beside `media_type`), the result tool:your-files
 *   `thumbnail` and every screen that shows a file (Media, Files) read. A video's frame, a picture drawn smaller, a sound's waveform,
 *   a document's first page: the makers are DATA (thumbnails.json `makers`). A video also keeps a strip of frames across it beside
 *   its picture (a maker's `strip`), which a tile scrubs under the pointer.
 *
 * Invariants
 *   - Decided once per identity: a file whose result is already kept is not read again; a file the maker could not draw is kept
 *     with `none` and its reason, so it is not tried on every pass. A failed read of Files keeps nothing and is tried again later.
 *   - Read by range through the Files stream (files-stream.mjs `streamServer` over `directReader`), the road make-proxies.mjs reads
 *     by: ffmpeg seeks the stream for the ranges one frame needs. Only a sound's waveform and a document's page read the whole file,
 *     and only under `largest_whole_bytes`. Nothing is copied to disk.
 *   - Off every request path: the files session never makes a picture (its sandbox denies the loopback address a maker reads from);
 *     `--follow` makes each file that lands from the store's change feed, `--backfill` makes what is missing, newest day first.
 *   - Nothing here names a kind, a size or a program: thumbnails.json does.
 *
 * Usage
 *   node make-thumbnails.mjs --identity 1f:<hex> [--identity ...]   make these files' pictures now
 *   node make-thumbnails.mjs --backfill [--days N]                   make what is missing in the newest N day folders (all when not given)
 *   node make-thumbnails.mjs --follow                                make each file that lands, from the change feed, until stopped
 *   FILES_THUMBNAIL_STATE names the folder the follow cursor is kept in (default: the user's state folder, live-namespace/thumbnails).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { streamServer } from './files-stream.mjs';
import { proxyFolder } from './caller-read-budget.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

export const settings = JSON.parse(readFileSync(new URL('./thumbnails.json', import.meta.url), 'utf8'));
const CALLER = 'make-thumbnails';
const field = `size_${settings.size}`;

/** The maker for a media type: the first whose prefix it starts with, else null. */
export const makerFor = mediaType => settings.makers.find(maker => maker.media_type_prefixes.some(prefix => String(mediaType ?? '').startsWith(prefix))) ?? null;

/** A maker's arguments for one file; a seeking maker reads from `at` seconds when `at` is above 0. */
export function argumentsOf(maker, input, at = 0) {
  const filled = maker.arguments.map(argument => argument.replaceAll('{input}', input).replaceAll('{size}', String(settings.size))
    .replaceAll('{width}', String(settings.waveform.width)).replaceAll('{height}', String(settings.waveform.height)));
  if (!maker.seek || !(at > 0)) return filled;
  const inputAt = filled.indexOf('-i');
  return [...filled.slice(0, inputAt), '-ss', String(at), ...filled.slice(inputAt)];
}

/** A video's length in seconds from what ffmpeg says about its input ("Duration: 00:01:02.50"), or null. */
export function durationIn(words) {
  const found = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(String(words ?? ''));
  const seconds = found ? Number(found[1]) * 3600 + Number(found[2]) * 60 + Number(found[3]) : NaN;
  return seconds > 0 ? seconds : null;
}

/** The width and height a JPEG says it is drawn at (its start-of-frame marker), or null. */
export function jpegSize(bytes) {
  for (let at = 2; at + 9 < bytes.length;) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

/** The seconds a strip's `count` frames are taken at: the middle of each equal part of the video. */
export const stripTimes = (duration, count) => Array.from({ length: count }, (_, index) => Math.round(((index + 0.5) * duration / count) * 1000) / 1000);

/** ffmpeg's arguments for a strip: one seek per frame into the same stream, each frame drawn `width` x `height`, laid left to right. */
export function stripArguments(input, times, width, height, quality) {
  const inputs = times.flatMap(at => ['-ss', String(at), '-i', input]);
  const frames = times.map((_, index) => `[${index}:v]trim=end_frame=1,scale=${width}:${height},setsar=1[f${index}]`);
  const laid = `${times.map((_, index) => `[f${index}]`).join('')}hstack=inputs=${times.length}`;
  return ['-nostdin', '-v', 'error', ...inputs, '-filter_complex', [...frames, laid].join(';'), '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', String(quality), '-'];
}

/** What ffmpeg says about an input, whole (it names the length); it reads only the ranges the header needs. */
function told(program, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, ['-hide_banner', '-nostdin', '-i', input], { stdio: ['ignore', 'ignore', 'pipe'] });
    const err = [];
    child.stderr.on('data', part => err.push(part));
    child.on('error', reject);
    child.on('close', () => resolve(Buffer.concat(err).toString()));
  });
}

/** Run a program and answer its standard output as bytes; `stdin` (a readable) is piped in when given. */
function picture(program, args, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', part => out.push(part));
    child.stderr.on('data', part => err.push(part));
    child.on('error', reject);
    child.on('close', code => resolve({ code, bytes: code === 0 ? Buffer.concat(out) : Buffer.alloc(0), words: Buffer.concat(err).toString().trim().slice(-300) }));
    if (stdin) {
      stdin.on('error', error => child.stdin.destroy(error));
      child.stdin.on('error', () => {});
      stdin.pipe(child.stdin);
    }
  });
}

const valueOf = found => (Array.isArray(found) ? found[0]?.value : found?.value ?? found) ?? null;
/** Whether a kept result already decides this size for this file's maker: a picture, or `none` with its reason, made by the
 *  maker's current version (a picture kept by an older version is made again). */
export const isDecided = (value, maker) => Boolean(value && (typeof value[field] === 'string' || value.none) && value.maker === maker?.name
  && (value.version ?? 1) === (maker?.version ?? 1));

/** The kept thumbnail results of many files, by identity. */
async function keptOf(read, identities) {
  const kept = {};
  for (let at = 0; at < identities.length; at += settings.backfill.identities_per_ask) {
    const answer = await read.call('read_file_results_many', { kind: settings.result_kind, identities: identities.slice(at, at + settings.backfill.identities_per_ask) });
    Object.assign(kept, answer?.results ?? {});
  }
  return kept;
}

/** A video's strip of frames beside its picture (thumbnails.json `strip`), as the fields kept with it; `frames_none` says why not. */
async function stripOf({ count, width, quality }, program, input, still) {
  const shape = jpegSize(still);
  const duration = durationIn(await told(program, input));
  if (!shape || !duration) return { frames_none: shape ? 'its length could not be read' : 'its picture has no size' };
  const height = Math.max(2, Math.round(width * shape.height / shape.width / 2) * 2);
  const made = await picture(program, stripArguments(input, stripTimes(duration, count), width, height, quality));
  if (!made.bytes.length) return { frames_none: made.words || `the strip was not drawn (exit ${made.code})` };
  return { frames: made.bytes.toString('base64'), frames_count: count, frames_width: width, frames_height: height };
}

/**
 * Make one file's picture and keep it: answers {identity, made | none | skipped, bytes?}. `file` is {identity, media_type, byte_length}
 * (a list_files name row carries them). A read of Files that fails throws, and nothing is kept.
 */
export async function makeThumbnail({ file, read, folder = proxyFolder() }) {
  const maker = makerFor(file.media_type);
  if (!maker) return { identity: file.identity, skipped: 'no maker takes ' + file.media_type };
  const keep = value => read.call('record_file_results', { results: [{ identity: file.identity, kind: settings.result_kind,
    value: { ...value, made_by: 'tool:live-namespace make-thumbnails.mjs', maker: maker.name, version: maker.version ?? 1 }, produced_by: 'tool:live-namespace make-thumbnails' }] });
  if (maker.whole && !(Number(file.byte_length) <= settings.largest_whole_bytes)) {
    const why = `larger than ${settings.largest_whole_bytes} bytes, which ${maker.name} reads whole`;
    await keep({ none: why });
    return { identity: file.identity, none: why };
  }
  const { server, route } = streamServer({ identities: [file.identity], read, caller: CALLER, release: { lane: 'preview-drain', lead: CALLER },
    proxy_folder: folder, backfill: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const input = 'http://127.0.0.1:' + server.address().port + route + file.identity + '?caller=' + CALLER;
    const program = maker.program === 'ffmpeg' ? FFMPEG : maker.program;
    const once = async at => {
      if (!maker.stdin) return picture(program, argumentsOf(maker, input, at));
      const response = await fetch(input);
      if (!response.ok || !response.body) throw new Error(`the Files stream answered ${response.status}`);
      return picture(program, argumentsOf(maker, input, at), Readable.fromWeb(response.body));
    };
    // A video's frame `video_at_seconds` in (past a black first frame); a clip shorter than that gives its first frame.
    let made = await once(maker.seek ? settings.video_at_seconds : 0);
    if (maker.seek && !made.bytes.length) made = await once(0);
    if (!made.bytes.length) {
      const why = made.words || `${maker.program} drew no picture (exit ${made.code})`;
      await keep({ none: why });
      return { identity: file.identity, none: why };
    }
    const strip = maker.strip ? await stripOf(maker.strip, program, input, made.bytes) : {};
    await keep({ [field]: made.bytes.toString('base64'), media_type: settings.media_type, ...strip });
    return { identity: file.identity, made: maker.name, bytes: made.bytes.length, ...(strip.frames ? { frames: strip.frames_count } : {}), ...(strip.frames_none ? { frames_none: strip.frames_none } : {}) };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** Make the pictures of `files` that are not decided yet, `at_once` at a time; answers what each did. */
export async function makeMissing({ files, read, at_once = 3, log = () => {} }) {
  const takers = files.filter(file => file?.identity && makerFor(file.media_type));
  const kept = await keptOf(read, [...new Set(takers.map(file => file.identity))]);
  const todo = [...new Map(takers.filter(file => !isDecided(valueOf(kept[file.identity]), makerFor(file.media_type))).map(file => [file.identity, file])).values()];
  const done = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(at_once, todo.length) }, async () => {
    while (next < todo.length) {
      const file = todo[next++];
      const outcome = await makeThumbnail({ file, read }).catch(error => ({ identity: file.identity, error: String(error.message).slice(0, 300) }));
      done.push(outcome);
      log(outcome);
    }
  }));
  return { asked: takers.length, already: takers.length - todo.length, done };
}

/** Every name of one folder, a page at a time. */
async function* namesOf(read, folder) {
  let after;
  do {
    const page = await read.call('list_files', { folder, limit: settings.backfill.names_per_page, ...(after ? { after } : {}) });
    yield page?.names ?? [];
    after = page?.next_after ?? null;
  } while (after);
}

/** The day folders (/YYYY-MM-DD), newest first. */
async function daysOf(read) {
  const days = new Set();
  let after;
  do {
    const page = await read.call('list_files', { folder: '/', limit: settings.backfill.days_per_page, ...(after ? { after } : {}) });
    for (const name of Object.keys(page?.folder_items ?? {})) if (/^\/\d{4}-\d{2}-\d{2}$/.test(name)) days.add(name);
    after = page?.next_after ?? null;
  } while (after);
  return [...days].sort().reverse();
}

/** Make what is missing in the newest `days` day folders (every one when not given), newest first. */
export async function backfill({ read, days = Infinity, log = () => {} }) {
  const folders = (await daysOf(read)).slice(0, days);
  const totals = { folders: folders.length, asked: 0, already: 0, made: 0, none: 0, errors: 0 };
  for (const folder of folders) {
    for await (const names of namesOf(read, folder)) {
      const pass = await makeMissing({ files: names, read, log });
      totals.asked += pass.asked;
      totals.already += pass.already;
      for (const one of pass.done) totals[one.made ? 'made' : one.none ? 'none' : 'errors'] += 1;
    }
  }
  return totals;
}

/** Follow the store's change feed from the kept cursor and make each file that lands; never returns. */
export async function follow({ read, folder = process.env.FILES_THUMBNAIL_STATE || join(homedir(), '.local', 'state', 'live-namespace', 'thumbnails'), log = () => {} }) {
  mkdirSync(folder, { recursive: true });
  const cursorFile = join(folder, 'cursor.json');
  let after = existsSync(cursorFile) ? JSON.parse(readFileSync(cursorFile, 'utf8')).after : null;
  if (!after) after = (await read.call('list_changes', {}))?.next;
  for (;;) {
    const answer = await read.call('list_changes', { after, wait: true, limit: settings.follow.changes_per_ask });
    const files = (answer?.changes ?? []).filter(change => change.op === 'put' && change.identity)
      .map(change => ({ identity: change.identity, media_type: change.media_type, byte_length: change.byte_length }));
    if (files.length) await makeMissing({ files, read, log });
    if (answer?.next) {
      after = answer.next;
      writeFileSync(cursorFile + '.' + process.pid, JSON.stringify({ after }));
      renameSync(cursorFile + '.' + process.pid, cursorFile);
    }
  }
}

const isProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isProgram()) {
  const words = process.argv.slice(2);
  const all = name => words.flatMap((word, at) => (word === name ? [words[at + 1]] : [])).filter(Boolean);
  const { directReader } = await import('./files-stream.mjs');
  const read = await directReader();
  const log = outcome => console.log(JSON.stringify(outcome));
  const job = words.includes('--follow') ? follow({ read, log })
    : words.includes('--backfill') ? backfill({ read, days: Number(all('--days')[0]) || Infinity, log })
      : (async () => {
        const identities = all('--identity');
        const found = await Promise.all(identities.map(identity => read.call('find_file', { name_or_identity: identity })));
        return makeMissing({ files: found.map((file, at) => ({ identity: identities[at], media_type: file.media_type, byte_length: file.byte_length })), read, log });
      })();
  job.then(answer => { console.log(JSON.stringify(answer)); process.exit(0); },
    error => { console.error('make-thumbnails: ' + error.message); process.exit(1); });
}
