/**
 * Seekable media input over the person's Files raw spans. Any copy at the current `streamVersion` may read, wherever it lives:
 * the Files program refuses an older stream (src/serve/reads.json `least_stream_version`). Two roads, one stream server:
 *   - direct (`directReader`): on the computer that holds this tool's program, the program itself reads Files
 *     (`live-namespace serve-reads`, src/serve/reads.rs), with each held value its settings name handed on a pipe from this
 *     computer's vault reader, never an argument, a file or a line of output (as send-files-from-this-computer.mjs starts
 *     `send-files`). No engine call. Chosen when the program and a vault reader are here (`roadOf`).
 *   - engine (`filesReader`): through the local door's tools:run of tool:your-files, for a computer without the program.
 * Capped streams share one local admission book with the preview drain, by caller label. Use a new caller label for a new
 * release. This counts requested span bytes on this computer, separately from the native account's physical-byte meter.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { building, startBuildIfMoved, waitForABuild, waitWhileBuilding } from './build-the-placed-program.mjs';
import { readOne, settingsFile, vaultReader } from './vault-reader.mjs';
import { AudioOnlyRefused, audioOnly, indexOf, keyframesOf, readsFor } from './audio-only.mjs';
import { callerReadBudget, noLimitBytes, proxyFolder, releaseOf, releaseOnStart, reserveCallerRead } from './caller-read-budget.mjs';

// How often a direct reader tells its Files program, by caller, the bytes it read and handed on since it last told (`delivered`).
const deliveredEveryMilliseconds = 5_000;
// A shared Files program ends after this long with no span or call (`serve-reads --idle-seconds`). Why (Dec 2 2026, 12:31 PM CST):
// each cutter build started its own program, and its start (two connections to the rows' database across the ocean, each a TLS
// handshake, a sign-in and the tables' check) took 6 to 11 s, its first call and span 3 to 8 s more while its caches were cold.
// Shared, a stream after the first starts in well under a second and finds the rights and span pages warm.
const sharedIdleSeconds = 600;
// How long a starter waits for another to finish starting the shared program before it starts one itself.
const sharedStartWaitMilliseconds = 60_000;

/**
 * This stream's version. `live-namespace serve-reads` refuses a stream older than its src/serve/reads.json `least_stream_version`
 * (or one that names none), so a copy left in a scratch folder can not run old read rules again (Dec 2 2026, 10:07 AM CST: a copy
 * from before 293e16a96 fetched up to 72 MiB for each 1 KiB asked). Raise it, and the program's least version, with any change
 * every caller must get.
 */
export const streamVersion = 7;
const identityPattern = /^(?:1f|12):[a-f0-9]{64}$/;
const refusal = 'A Files identity must match ' + identityPattern.source;
const blockBytes = 2 * 1024 * 1024;
// Every Files call pays a fixed wait before its first byte (the door, the names index across the ocean, the store's first byte:
// 1.6 to 3 s measured at 10:15 PM CST Dec 1 2026) and then moves about 12 MB/s, and its calls slow each other when many run at
// once. So a reader that asks one 2 MiB block at a time moved under 1 MB/s. The blocks ahead of the one being served are asked as
// runs of `runBlocks` in one call each, `windowBlocks` ahead, and each block of a run is served the moment its bytes are in.
// Measured 11:10 PM CST Dec 1 2026 on a 604 MB video: one 32 MiB call 2.4 MB/s (its first byte 8 to 11 s, then about 11 MB/s),
// two at once 4.5, four 6.7, six 11.8 MB/s. Throughput is bytes in flight over the wait, so each call asks the most one Files
// read gives (32 MiB, objects.rs MAX_RANGE_BYTES) and three are kept going; fewer, longer calls also ask the names index less.
const runBlocks = 16;
const windowBlocks = 48;
const cacheBlocks = 384;
// How many blocks all readers together may have asked ahead and not yet been served: the rest of the cache keeps blocks served.
const aheadBlocks = 288;
// The first read of a place is this many bytes (or what the caller asked, when less): a caller that reads a little and goes away
// (ffprobe, a seek, an audio reader) costs that, not a block and a window. Each later read of the same request is as long as the
// request has taken so far, so a reader earns its read-ahead by reading. Why (Dec 2 2026, 10:10 AM CST): 364 GB came from the byte
// store for far fewer delivered: an open range read 1 KiB and closed fetched 72 MiB (73,728 times), 64 KiB 1,440 times, 2 MiB 48
// times, and a 1 KiB range a 2 MiB block.
const firstBytes = 64 * 1024;
// Exact reads (the first bytes of a place, a range with an end, an open range still short) are kept too, up to this many bytes for
// all recordings, oldest let go first: a decoder opened again on the same recording (a frame grab per clip) reads its header and
// index from here, not from Files again. Dec 2 2026, 11:40 AM CST: 20 grabs of one recording asked Files 202 times, the same
// header and index each time, about 10 waits on Files a grab.
const pieceBytes = 128 * 1024 * 1024;
// A recording's sound alone (`<identity>/audio`, audio-only.mjs): its chunks' reads asked ahead of the one being served (each a
// Files call, which waits about a second before its first byte, so many go at once), how far apart in the source two chunks may lie
// and still be one read (the picture's bytes between them are read too), and the longest such read. Measured 2:45 PM CST Dec 2
// 2026 on a 90 s 1080p recording at 40 Mbit/s (ffmpeg's muxer: a sound chunk every few frames): no merging read 1.6 MB for 40 s
// of sound against 291.6 MB through the recording; merging chunks 1 MiB apart without a cap read the whole recording.
const audioReadsAhead = 16;
const audioGapBytes = 64 * 1024;
const audioReadBytes = 4 * 1024 * 1024;
// An open range of the sound (`bytes=N-`, what a decoder asks when it opens or seeks, and leaves when it has enough) is not read
// ahead at once: what it may have asked starts at this many bytes and doubles every audioOpenDoublingMs while it stays open (reads
// of at most a quarter of that, up to audioReadBytes). A reader that takes it all reads at full pace after a second or two; one that
// seeks or stops within moments has asked for little more than it took. The bound is time, not bytes written: a local socket takes
// a few MiB its reader has not read, so a write that went through is not a byte taken (Dec 2 2026: bounding by bytes written still read
// 5.2 MB for a 6 s cut). Why (Dec 2 2026): a 6 s cut 53 s into a 63 MB sound file (ffmpeg -ss -t on
// /audio) read 12 MB in 27.8 s, and 8 such cuts at once read 200 MB for spans of under 2 MB, because each open range asked 16
// reads of 4 MiB at once.
const audioOpenFirstReadBytes = 256 * 1024;
// How long a stream trusts that a recording has no copy of a kind before it asks Files again (proxyOf).
const proxyLookAgainMs = 60 * 1000;
const audioOpenDoublingMs = 100;
// A seek that lands on a key frame of the picture reads its group of pictures at once (`groupEnd`): a decoder asked for one frame
// at a time decodes from the key frame before it, so the bytes from there to the next key frame are what it reads, and one call at
// a time on a 4K recording with long groups made a frame grab 15 s (Dec 2 2026, 5:14 PM CST: 40 MB at 3 MB/s, 3.22 GB recording,
// one Files call in flight). The seek may start this many bytes before the key frame (a sound chunk in front of it), and a group
// counts as at most groupMostBytes (a recording with key frames far apart still earns the rest).
const keyframeLeadBytes = 4 * 1024 * 1024;
const groupMostBytes = 256 * 1024 * 1024;
// What a seek to a key frame reads first (or its group, when that is less); after it the request earns more only by taking it: each
// piece is as long as what the request has taken, then read-ahead follows what it takes. A single-frame decode takes 1 to 4 MiB; a
// sequential decode ramps to the full window. Why (Dec 3 2026, 11:12 PM CST): every seek asked its whole group (up to 256 MB) as
// 3 runs of 32 MiB at once, so one frame cost 40 to 100 MB (21 colour frames about 600 MB; four landmark seeks used a 500 MB cap).
const seekFirstBytes = 1024 * 1024;
const retrySeconds = 300;
// One attempt is given up only when no byte has come for this long, not when a slow but moving range passes a fixed total.
// Dec 1 2026, 9:50 PM CST: a 25 s cap on the whole attempt was met twice in a row, then the third attempt answered: 61 s. A call
// that waits that long is queued in the Files program (its store connections were all held by writes waiting on the change order
// row, sampled 10:45 PM CST); abandoning it does not take it out of that queue, it only adds a second one behind it.
const idleMilliseconds = 120_000;

/** The shell command's module beside this tool in the same Workshop: the engine road's door and sign-in when a caller names none. */
export const shellModule = fileURLToPath(new URL('../../use-your-tools-from-a-shell/do-work/command.mjs', import.meta.url));

/**
 * The shell's site for the engine road: the command a caller names, else the installed command's. This file is run as its own
 * program, so its own name (process.argv[1], the shell's default) names no site and finds no door. Dec 2 2026: every fallback to
 * the engine road said "The local Files door is unavailable" until a caller passed the command's name itself.
 */
export function siteFor(shell, invoked) {
  return shell.siteOf({ invoked: invoked || shell.installedCli?.() || undefined });
}

export async function filesReader(cli = shellModule, invoked) {
  const shell = await import(pathToFileURL(cli));
  const site = siteFor(shell, invoked);
  shell.speakFor(site);
  const address = shell.findLocalDoor();
  if (!address || !['127.0.0.1', '[::1]', 'localhost'].includes(new URL(address).hostname)) {
    throw new Error('The local Files door is unavailable');
  }
  let credential = await shell.credentialFor();
  if (!credential) throw new Error('The local Files door requires an existing sign-in');
  let renewed = false;
  // One Files call through the door's tools:run of tool:your-files; a 401 renews the sign-in once.
  const door = async (name, args, signal) => {
    for (;;) {
      const response = await fetch(address, { method: 'POST', redirect: 'error', signal, headers: {
        authorization: 'Bearer ' + credential.bearer,
        accept: 'application/json, text/event-stream, application/octet-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-06-18',
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'do_one_thing_in_my_account', arguments: {
          address: '@tools', method: 'tools:run', request_key: randomUUID(),
          input: { tool: 'tool:your-files', call: { name, arguments: args } },
        },
      } }) });
      if (response.status !== 401 || renewed) return response;
      renewed = true;
      await response.body?.cancel();
      credential = await shell.credentialFor();
      if (!credential) throw Object.assign(new Error('Files sign-in ended'), { permanent: true });
    }
  };
  const ask = (identity, from, length, signal) => door('read_file_span',
    { name_or_identity: identity, offset: from, length, raw: true }, signal);
  const codeOf = body => {
    const reply = shell.repliesOf(body)[0];
    const answer = reply?.result?.structuredContent;
    // tools:run answers the tool's own refusal one level down: result.structuredContent.result.structuredContent.code
    // (Dec 1 2026: namespace_source_unavailable came there, was not read, and a retryable wait failed the clip).
    return answer?.code ?? answer?.result?.code ?? answer?.result?.structuredContent?.code ?? reply?.error?.code;
  };
  const read = rangeReader(ask, codeOf);
  // A Files call that answers its result (not bytes), as the direct reader's `call` does, so a copy's record (proxyOf), a file's
  // facts (make-proxies) and a result kept (record_file_results) are had on this road too (Dec 3 2026: without it the engine
  // road never served a recording's smaller copy).
  read.call = async (name, args) => {
    const response = await door(name, args);
    const reply = shell.repliesOf(await response.text())[0];
    const answer = reply?.result?.structuredContent ?? reply?.result;
    const inner = answer?.result?.structuredContent ?? answer?.result ?? answer;
    const code = inner?.code ?? reply?.error?.code;
    if (!response.ok || reply?.error || reply?.result?.isError || inner?.code) {
      throw Object.assign(new Error('Files refused ' + name + ' (' + (code ?? response.status) + ')'), { code });
    }
    return inner;
  };
  return read;
}

/**
 * The Files road of a tool's own run on an engine computer (a container row run for a door caller or a workflow): the run's files
 * right, which the engine hands the run on a private descriptor as one JSON line { url, capability, files_resource, tools_resource? }
 * (workflows/read-data/host-actions.mjs reads the same line; trillion-rust account_rights/run_capability.rs writes it), held by the
 * engine to the operations and folder the row's `stored` list names. Each span is one `read_file_span` with `raw: true` at the
 * run's own door, so the bytes arrive as they are and are checked by the same range reader as the engine road's. The capability
 * is a bearer: it is never printed, logged or returned, and a 401 (the run ended) is final.
 */
export function capabilityReader(route, { sourceName, pinnedIdentity } = {}) {
  // The folder-scoped right names a path; the response must still identify
  // the exact immutable recording requested by the caller.
  if (sourceName !== undefined || pinnedIdentity !== undefined) {
    if (typeof sourceName !== 'string' || !sourceName.startsWith('/') ||
        /[\\\x00-\x1f\x7f]/.test(sourceName) ||
        sourceName.slice(1).split('/').some(part => !part || part === '.' || part === '..') ||
        typeof pinnedIdentity !== 'string' || !identityPattern.test(pinnedIdentity)) {
      throw new Error('A canonical Files name and pinned immutable identity are required');
    }
  }
  if (typeof route?.url !== 'string' || !route.url || typeof route.capability !== 'string' || !route.capability ||
      typeof route.files_resource !== 'string' || !route.files_resource) {
    throw new Error('This run was not handed a files right');
  }
  const ask = async (identity, from, length, signal) => {
    if (sourceName !== undefined && identity !== pinnedIdentity) {
      throw Object.assign(new Error('Files read does not match the pinned identity'), { permanent: true });
    }
    const response = await fetch(route.url, { method: 'POST', redirect: 'error', signal, headers: {
      authorization: 'Bearer ' + route.capability,
      accept: 'application/json, text/event-stream, application/octet-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-06-18',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'do_one_thing_in_my_account', arguments: {
        address: route.tools_resource ?? '@tools', method: 'tools:run', request_key: randomUUID(),
        input: { tool: route.files_resource, call: { name: 'read_file_span',
          arguments: { name_or_identity: sourceName ?? identity, offset: from, length, raw: true } } },
      },
    } }) });
    if (response.status === 401) {
      await response.body?.cancel();
      throw Object.assign(new Error("This run's files right has ended"), { permanent: true });
    }
    return response;
  };
  // A refusal's code, from a plain JSON answer or the server-sent events of one (the door answers either).
  const codeOf = body => {
    const text = String(body ?? '').trim();
    const replies = text.startsWith('{') ? [JSON.parse(text)]
      : text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
    const answer = replies[0]?.result?.structuredContent;
    return answer?.code ?? answer?.result?.code ?? answer?.result?.structuredContent?.code ?? replies[0]?.error?.code;
  };
  return Object.assign(rangeReader(ask, codeOf), { road: 'capability' });
}

/**
 * The one Files program every reader on this computer runs: the build `current` names, which follows the Workshop place by itself
 * (build-the-placed-program.mjs: each placed tools/live-namespace built once, kept under its tree in
 * ~/.local/share/live-namespace/builds/, `current` moved to it once it is ready).
 */
export const currentProgram = join(homedir(), '.local', 'share', 'live-namespace', 'current', 'live-namespace');

/**
 * Before a direct read starts: when the place has moved past the current build, start its build (on its own) and go on with the
 * current build, which serves until the new one is ready; with no build at all yet, wait for it. A road with its own FILES_PROGRAM
 * is left as it is.
 */
export async function followThePlace(environment = process.env) {
  if (environment.FILES_PROGRAM) return;
  if (startBuildIfMoved().serves) return;
  process.stderr.write('files-stream: waiting for the placed Files program to build\n');
  if (!await waitForABuild()) {
    process.stderr.write('files-stream: the placed Files program did not build; see ~/.local/share/live-namespace/builds/build.log\n');
  }
}
/** The settings of a run on the computer that holds the files and the code: the held names each descriptor carries. */
export const directSettings = fileURLToPath(new URL('../on-a-computer/send-files-settings.json', import.meta.url));

/**
 * Which road this computer reads Files on, from one declared setting: this computer's vault reader, `held_value_reader` in the
 * run-sql tool's settings file in the OS account's own home (vault-reader.mjs). With it the road is `direct`, and the Files program
 * (`FILES_PROGRAM`, else this place's build) must be here; with no settings file the road is the engine's. A settings file that
 * names no reader, or a reader with no program here, is refused by name. `FILES_STATE` is the run's own folder.
 * Why (Dec 3 2026, finding direct-road-default-when-the-reader-is-here-2026-12-03): a job that did not set the reader fell
 * silently onto the engine's road and read 2 GB through it with the reader right here. Dec 4 2026: the reader was an environment
 * variable (FILES_VAULT_READER) no step carries, so every run without it refused; the computer's one setting names it now.
 */
export function roadOf(environment = process.env, home = undefined) {
  const program = environment.FILES_PROGRAM || currentProgram;
  const state = environment.FILES_STATE || join(environment.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'live-namespace', 'reads');
  const settings = environment.FILES_SETTINGS || directSettings;
  const reader = vaultReader(home);
  if (!reader) return { road: 'engine', program, reader, state, settings };
  if (!existsSync(program)) throw new Error(`the Files program ${program} is not on this computer (FILES_PROGRAM, else this place's build), and ${settingsFile(home)} names this computer's vault reader for the direct road`);
  return { road: 'direct', program, reader, state, settings };
}

/**
 * Start `live-namespace serve-reads` with each held value on its descriptor; answers its base address and the run. A start whose
 * rows did not open (the database far away and busy: `record supply unavailable`, Dec 2 2026 1:53 AM CST) is made again, up to
 * three times, each with fresh pipes from the vault (a value is read once).
 */
export async function startDirect(road, shared) {
  for (let attempt = 1; ; attempt++) {
    try { return await startDirectOnce(road, shared); } catch (error) {
      if (attempt >= 3) throw error;
      await delay(1000 * attempt);
    }
  }
}

/**
 * The one Files program every stream on this computer shares: the run named in `<state>/shared-reader.json` when it is alive, is
 * the same program file (its device, inode, size and change time) at the same stream version, and answers `alive`; else a new one
 * started detached with `--idle-seconds` (one starter at a time, by `<state>/shared-reader.lock`), its address kept in that file
 * (owner-only, as the folder is), its own messages in `<state>/shared-reader.log`. A run that was replaced (the program rebuilt, the
 * place moved) ends by itself once idle. `FILES_SHARED=0` starts a program for this stream alone (`startDirect`).
 */
export async function startShared(road, { idleSeconds = sharedIdleSeconds } = {}) {
  const { state } = road;
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const named = join(state, 'shared-reader.json');
  const lock = join(state, 'shared-reader.lock');
  const program = programIdentity(road.program);
  const waitUntil = Date.now() + sharedStartWaitMilliseconds;
  for (;;) {
    const kept = await sharedRun(named, program);
    if (kept) return kept;
    let held;
    try { held = openSync(lock, 'wx', 0o600); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Another stream is starting it; a lock older than the wait is left by a starter that died.
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > sharedStartWaitMilliseconds || Date.now() > waitUntil) {
        try { unlinkSync(lock); } catch { /* another starter took it away first */ }
      } else {
        await delay(200);
      }
      continue;
    }
    try {
      const again = await sharedRun(named, program);
      if (again) return again;
      const log = openSync(join(state, 'shared-reader.log'), 'a', 0o600);
      let started;
      try {
        started = await startDirect(road, { idleSeconds, log });
      } finally {
        closeSync(log);
      }
      const facts = { base: started.base, pid: started.run.pid, program, stream_version: streamVersion,
        started_at: new Date().toISOString() };
      const draft = named + '.' + process.pid;
      writeFileSync(draft, JSON.stringify(facts) + '\n', { mode: 0o600 });
      renameSync(draft, named);
      return { base: started.base, run: null, shared: true };
    } finally {
      closeSync(held);
      try { unlinkSync(lock); } catch { /* already gone */ }
    }
  }
}

/** What makes a program file the same file: a rebuild or a moved link answers differently. */
function programIdentity(program) {
  const facts = statSync(program);
  return [facts.dev, facts.ino, facts.size, Math.round(facts.ctimeMs)].join(':');
}

/** The shared run named in `named`, when it is alive, the same program at this stream's version, and answers `alive`. */
async function sharedRun(named, program) {
  let facts;
  try { facts = JSON.parse(readFileSync(named, 'utf8')); } catch { return null; }
  if (facts?.program !== program || facts.stream_version !== streamVersion || !Number.isSafeInteger(facts.pid) ||
      !/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/.test(String(facts.base))) return null;
  try { process.kill(facts.pid, 0); } catch { return null; }
  const answer = await fetch(facts.base + 'alive', { redirect: 'error', signal: AbortSignal.timeout(2000) }).catch(() => null);
  await answer?.body?.cancel();
  return answer?.ok ? { base: facts.base, run: null, shared: true } : null;
}

async function startDirectOnce({ program, reader, state, settings }, { idleSeconds, log } = {}) {
  const attached = [...(JSON.parse(readFileSync(settings, 'utf8')).attached ?? [])].sort((a, b) => a.fd - b.fd);
  attached.forEach((field, at) => {
    if (field.fd !== 3 + at) throw new Error('attached descriptors must be 3, 4, 5, ... with none skipped');
  });
  const readers = attached.map(field => {
    const name = field.service + '-' + field.field;
    return readOne(reader, name, spawn);
  });
  // A shared run (`idleSeconds`) is started on its own: it outlives this process, holds no stdin of it, and writes to its log.
  const run = spawn(program, ['serve-reads', '--state', state, '--settings', settings, '--stream-version', String(streamVersion),
    ...(idleSeconds ? ['--idle-seconds', String(idleSeconds)] : [])],
  { stdio: [idleSeconds ? 'ignore' : 'pipe', 'pipe', idleSeconds ? log : 'inherit', ...readers.map(one => one.stdout)],
    detached: Boolean(idleSeconds) });
  // The program holds its own ends now; this process keeps none of them open.
  for (const one of readers) one.stdout.destroy();
  const lines = createInterface({ input: run.stdout });
  const [base] = await Promise.race([
    once(lines, 'line'),
    once(run, 'exit').then(([code]) => { throw new Error('the Files program ended before it answered (exit ' + code + ')'); }),
  ]);
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/.test(base)) {
    run.kill();
    throw new Error('the Files program did not give its address');
  }
  if (idleSeconds) {
    // It says nothing more on stdout; this process lets it go.
    lines.close();
    run.stdout.destroy();
    run.unref();
  }
  return { base, run };
}

/**
 * Files spans read by this computer's own Files program (`serve-reads`), no engine between. Every span is asked as a relay
 * (`relay=1`): the program then counts no delivery for it, and this reader tells it, by caller label, the bytes it read for that
 * caller and the bytes it handed on to it (`delivered`), so the program's reader row compares the bytes read from the byte store
 * with the bytes that reached each caller (each lane reports its own).
 * `reuseOnly` requires an already running shared reader, including after a restart. `reserveSpan` must finish before every
 * raw attempt, including retries and read-ahead. A refused reservation ends the range without another attempt.
 */
export async function directReader(road = roadOf(), environment = process.env, { reuseOnly = false, reserveSpan } = {}) {
  // Shared by every stream on this computer unless FILES_SHARED=0 (then this stream's own, ended with it).
  const shared = reuseOnly || environment.FILES_SHARED !== '0';
  const reuse = async () => {
    const program = programIdentity(road.program);
    const active = await sharedRun(join(road.state, 'shared-reader.json'), program);
    if (!active) throw new Error('The existing shared Files reader is unavailable');
    return active;
  };
  // A build from before shared runs (no --idle-seconds: it ends at once with its usage) still serves this stream alone, so the
  // build that serves while the next one builds is never refused by a newer stream.
  const start = reuseOnly ? reuse : () => shared ? startShared(road).catch(() => startDirect(road)) : startDirect(road);
  let { base, run } = await start();
  if (run) process.once('exit', () => run.kill());
  // A shared program that ended (idle while this stream waited, or stopped) is found again or started again, once for all the
  // reads that found it gone; the read that found it asks again through the retry (rangeReader).
  let renewing = null;
  const gone = error => shared && ['ECONNREFUSED', 'ECONNRESET'].includes(error?.cause?.code ?? error?.code);
  const renew = () => renewing ??= start().then(next => { base = next.base; }).finally(() => { renewing = null; });
  const reach = (path, options) => fetch(base + path, options).catch(async error => {
    if (gone(error)) await renew().catch(() => {});
    throw error;
  });
  // Bytes not yet told, by caller label: {read_bytes, delivered_bytes}.
  let untold = new Map();
  const tell = () => {
    if (!untold.size) return Promise.resolve();
    const callers = Object.fromEntries(untold);
    untold = new Map();
    return reach('delivered', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callers }) }).then(response => response.body?.cancel(), () => {
      for (const [who, counts] of Object.entries(callers)) {
        read.counted(who, 'read_bytes', counts.read_bytes);
        read.counted(who, 'delivered_bytes', counts.delivered_bytes);
      }
    });
  };
  setInterval(tell, deliveredEveryMilliseconds).unref();
  const ask = async (identity, from, length, signal, { hold } = {}) => {
    if (reserveSpan) {
      try {
        await reserveSpan(length, { identity, offset: from });
      } catch (error) {
        throw Object.assign(new Error(error?.message ?? 'The Files byte reservation was refused', { cause: error }),
          { code: error?.code, permanent: true });
      }
    }
    return reach('span?' + new URLSearchParams({
      identity, offset: String(from), length: String(length), relay: '1', ...(hold ? { hold } : {}) }), { redirect: 'error', signal });
  };
  const codeOf = body => JSON.parse(body)?.code;
  const read = rangeReader(ask, codeOf);
  read.call = async (name, args) => {
    if (reserveSpan && name === 'read_file_span') throw new Error('Use the bounded Files range reader for a byte span.');
    const response = await reach('call', { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, arguments: args }) });
    const answer = await response.json();
    if (!response.ok) throw Object.assign(new Error('Files refused ' + name + ' (' + answer.code + ')'), { code: answer.code });
    return answer.result;
  };
  read.run = run;
  // A holder's hold on the computer's block copies ends (serve-reads `release`): its blocks may be given back again.
  // With an identity, only on that recording's blocks.
  read.release = (holder, identity) => reach('release', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(identity ? { holder, identity } : { holder }) }).then(response => response.json(), () => null);
  // What each holder's hold keeps now, by recording: {holder: {identity: bytes}} (serve-reads `usage`).
  read.holds = () => reach('usage', { redirect: 'error' }).then(response => response.json()).then(usage => usage.copies?.holders ?? {}, () => ({}));
  // `field` is read_bytes or delivered_bytes.
  read.counted = (who, field, bytes) => {
    if (!untold.has(who)) untold.set(who, { read_bytes: 0, delivered_bytes: 0 });
    untold.get(who)[field] += bytes;
  };
  read.tellDelivered = tell;
  return read;
}

/** An admitted byte budget must never start a reader of its own, or ask for bytes without the caller's reservation. */
export function boundedSharedReader(reserveSpan, road, environment) {
  if (typeof reserveSpan !== 'function') throw new Error('A bounded shared Files reader needs a span reservation.');
  return directReader(road, environment, { reuseOnly: true, reserveSpan });
}

/** The reader of this computer's road: direct when the program is here, the engine's door otherwise. */
export async function readerFor({ cli = existsSync(shellModule) ? shellModule : undefined, invoked } = {}, environment = process.env) {
  if (vaultReader()) await followThePlace(environment);
  const road = roadOf(environment);
  if (road.road === 'direct') {
    try {
      return Object.assign(await directReader(road, environment).catch(async error => {
        // The build that served may refuse once the place has moved (a build from before builds followed the place): the next
        // one is building, so wait for it and start again once.
        if (environment.FILES_PROGRAM || !building()) throw error;
        process.stderr.write('files-stream: the Files program is being built for the moved place; waiting for it\n');
        await waitWhileBuilding();
        return directReader(roadOf(environment), environment);
      }), { road: 'direct' });
    } catch (error) {
      // A program here that can not start (an older build without serve-reads, no vault answer) leaves the engine's road.
      if (!cli) throw error;
      process.stderr.write('files-stream: the direct road did not start (' + error.message + '); reading through the engine\n');
    }
  }
  return Object.assign(await filesReader(cli, invoked), { road: 'engine' });
}

// One span by one road's `ask(identity, from, length, signal)`, retried while the refusal is one to wait out (`codeOf` reads a
// refusal body's code). `onPart(total, bytes)`, when given, is handed each piece as it arrives instead of the whole span at the
// end. An attempt that breaks part way is taken up again from the first byte not yet had, so a retry never asks again for bytes
// already come.
function rangeReader(ask, codeOf) {
  // `extra` reaches the road's ask as it is ({hold}: the holder the direct road's block copies keep this span's blocks for).
  return async (identity, offset, length, limit = retrySeconds, onPart, extra) => {
    if (!Number.isFinite(limit) || limit <= 0) throw new Error('Files retry time must be positive');
    const deadline = Date.now() + limit * 1000;
    const parts = [];
    let got = 0;
    let total = null;
    let pause = 250;
    let lastError;
    while (Date.now() < deadline) {
      const from = offset + got;
      const quiet = new AbortController();
      let idle;
      const moving = () => {
        clearTimeout(idle);
        idle = setTimeout(() => quiet.abort(Object.assign(new Error('no bytes came'), { name: 'TimeoutError' })),
          Math.min(idleMilliseconds, Math.max(1, deadline - Date.now())));
      };
      moving();
      try {
        if (lastError) await extra?.reserveRetry?.(length - got);
        const response = await ask(identity, from, length - got, quiet.signal, extra);
        if (!response.ok || !response.headers.get('content-type')?.startsWith('application/octet-stream')) {
          const body = await response.text();
          let code;
          try { code = codeOf(body); } catch { /* Only expose the response status on a malformed reply. */ }
          const label = typeof code === 'string' && /^[a-z0-9_]{1,80}$/i.test(code) ? code : response.status;
          const transient = response.status >= 500 || response.status === 429 ||
            ['namespace_source_unavailable', 'namespace_unavailable', 'busy', 'still_running', 'retry_later'].includes(code);
          throw Object.assign(new Error('Files rejected the raw range (' + label + ')'), { permanent: !transient });
        }
        const told = Number(response.headers.get('x-total-bytes'));
        if (response.headers.get('x-content-identity') !== identity ||
            response.headers.get('x-offset') !== String(from) ||
            !Number.isSafeInteger(told) || told <= from || (total !== null && told !== total)) {
          await response.body?.cancel();
          throw Object.assign(new Error('Files returned an unverified identity or byte range'), { permanent: true });
        }
        total = told;
        const expected = Math.min(length, total - offset);
        for await (const part of response.body) {
          moving();
          if (got + part.length > expected) throw Object.assign(new Error('Files returned too many bytes'), { permanent: true });
          got += part.length;
          if (onPart) onPart(total, part);
          else parts.push(part);
        }
        if (got !== expected) throw new Error('Files ended before the requested bytes arrived');
        return { total, bytes: onPart ? null : Buffer.concat(parts, got) };
      } catch (error) {
        if (error.permanent) throw error;
        lastError = error.name === 'TimeoutError' || quiet.signal.aborted ? 'no bytes for ' + idleMilliseconds / 1000 + ' s' : 'range broke before completion';
      } finally {
        clearTimeout(idle);
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await delay(Math.min(pause, remaining));
      pause = Math.min(pause * 2, 8000);
    }
    throw new Error('Files range retries exhausted' + (lastError ? ' (' + lastError + ')' : ''));
  };
}

function requestedRange(header, size) {
  if (!header) return { first: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(first) && Number.isSafeInteger(end) && first <= end ? { first, end } : null;
}

// Smaller copies of a recording's picture for readers that need less than the original (proxies.json; make-proxies.mjs makes
// them): what each reader needs and which copies there are is DATA.
export const proxies = JSON.parse(readFileSync(new URL('./proxies.json', import.meta.url), 'utf8'));
export { proxyFolder };

/** Copy bytes committed to the caller's release, including any in-flight copy reservation. */
export const drainSpentBy = (folder, who) => callerReadBudget(folder, who).copies;

/** What a request needs of the picture: its reader's row (`?for=READER`), a copy kind by name (`?kind=NAME`), or `?min_height=N` with
 * `&colour=1`; null: the original. */
export function needOf(words, list = proxies) {
  const reader = words.get('for');
  // `&grade=1f:...` asks for the reader's copy with that grade on it (make-proxies.mjs makeGradedCopy), when one is kept.
  const grade = words.get('grade');
  if (reader && list.readers[reader]) return identityPattern.test(grade ?? '') ? { ...list.readers[reader], grade } : list.readers[reader];
  if (words.has('kind')) return { kind: words.get('kind') };
  if (words.has('min_height')) return { min_height: Math.max(0, Number(words.get('min_height')) || 0), colour: words.get('colour') === '1' };
  return null;
}

/** Whether a kept copy was made with `kind`'s settings now (make-proxies.mjs makes one with other settings again). */
export const sameSettings = (value, kind) => value.height === kind.height && value.group_seconds === kind.group_seconds && value.crf === kind.crf
  && value.preset === kind.preset && (value.pix_fmt ?? PIX_FMT) === pixelFormatOf(kind);
/** The Files result kind that records a recording's copy with the grade `gradeId` on it: the grade's first 128 bits (a result kind is at
 * most 64 characters); the result's value names the whole grade identity, and only a value naming it is served. */
export const gradedResultKind = gradeId => 'graded-' + String(gradeId).replace(/^1f:/, '').slice(0, 32);
/** A copy's pixels: the kind's `pix_fmt` (a kind a grade reads keeps 10 bits, yuv420p10le), else 8-bit 4:2:0. */
const PIX_FMT = 'yuv420p';
export const pixelFormatOf = kind => kind.pix_fmt ?? PIX_FMT;

/** The copy that meets a need, or null (the original). A need that names a kind (`kind`) is served that kind, and the original when
 * there is no such kind. Any other need is served the smallest kind at least `min_height` tall that is not a colour kind; a need that
 * reads colour and names no kind is always served the original. */
export function kindFor(need, list = proxies) {
  if (!need) return null;
  if (need.kind) return list.kinds.find(kind => kind.name === need.kind) ?? null;
  if (need.colour) return null;
  return [...list.kinds].filter(kind => !kind.colour).sort((a, b) => a.height - b.height).find(kind => kind.height >= (need.min_height ?? 0)) ?? null;
}

/** Start making the copies asked for (make-proxies.mjs --drain), once: a drain already running takes the new lines too. */
function startBackfill(folder) {
  const drain = spawn(process.execPath, [fileURLToPath(new URL('./make-proxies.mjs', import.meta.url)), '--drain'],
    { detached: true, stdio: 'ignore', env: { ...process.env, FILES_PROXY_STATE: folder } });
  drain.on('error', () => {});
  drain.unref();
}

export function streamServer({ identities, read, waitSeconds = retrySeconds, caller, read_cap_bytes: capOfNamed, read_caps = {}, release, hold,
  proxy_folder: proxiesAt = proxyFolder(), backfill = startBackfill, range_log: rangeLog = process.env.FILES_STREAM_LOG || null,
  proxy_look_again_ms: lookAgainMs = proxyLookAgainMs, run: ownRunOption }) {
  // Bytes by who asked: `served` handed to a caller, `read` fetched from Files for it (on the direct road, the byte store's own
  // bytes). A caller is named by `?caller=LABEL` on its address, else by the stream's `caller` option or FILES_CALLER, else
  // `unnamed`, so each lane can report its own downloads from the status answer (`callers`).
  const named = String(caller || process.env.FILES_CALLER || 'unnamed').slice(0, 80);
  const ownRun = ownRunOption ?? process.env.WF_RUN ?? null;
  const meter = new Map();
  const count = (who, field, bytes) => {
    if (!meter.has(who)) meter.set(who, { served_bytes: 0, read_bytes: 0 });
    meter.get(who)[field] += bytes;
    // The direct road tells its program the same counts by caller (its reader row's `callers`).
    read.counted?.(who, field === 'served_bytes' ? 'delivered_bytes' : 'read_bytes', bytes);
  };
  // Each caller's read budget: the most bytes the stream may read from Files for it (`read_cap_bytes`). A caller states it with
  // `?read_cap_bytes=N` on its address, or the stream is started with it (`read_cap_bytes` for its own caller, FILES_READ_CAP_BYTES,
  // or `read_caps` by label). A budget once stated can be lowered, never raised. Every read for the caller is counted against it
  // before it is asked, with the reads still on their way, so the bytes read never pass it; a read that would pass it is refused,
  // and from then on every request of that caller is refused at once with `read_cap_reached` (final: the caller's budget is
  // spent). Read-ahead that would pass it is not asked, and does not end the caller. Why (Dec 2 2026): three readers (n x n's
  // movement compare, said-search, outside guards on the shared count) had each built a cap of their own on the same count.
  // Callers that hold the blocks they read in this computer's block copies until they release them (`?hold=1` on the address,
  // the stream's `hold` option or FILES_HOLD=1 for its own caller; `<route>release?caller=LABEL` ends it,
  // `<route>release?caller=LABEL&identity=1f:...` ends it on that recording's blocks only, and every hold of this stream ends when
  // the stream does; `status` shows each holding caller's held bytes by recording): a reader that reads a recording again (a pose pass, then a describe pass) finds its blocks
  // kept however much others read meanwhile, so its second pass reads nothing from the byte store. Held blocks count toward the
  // copies' bound; while only held blocks could make room, others' new bytes are read and not kept. Each hold is named by this
  // stream and the caller, so two streams of one label hold apart. Why (Dec 2 2026): the n x n library decoded 8 recordings of
  // 1 to 3 GB at once, the copies (10 GiB, least recently used given back) were full, and its describe pass found the pose
  // pass's blocks gone.
  const holding = new Set();
  const streamId = randomUUID().slice(0, 8);
  const holdFor = who => (holding.has(who) ? { hold: streamId + ':' + who } : undefined);
  if (hold || process.env.FILES_HOLD === '1') holding.add(named);
  async function releaseHold(who, identity) {
    if (identity ? !holding.has(who) : !holding.delete(who)) return null;
    return (await read.release?.(streamId + ':' + who, identity)) ?? null;
  }
  const caps = new Map(), spent = new Set();
  const capOf = who => caps.get(who);
  // A label is read only when a lead has released it (caller-read-budget.mjs `releaseCaller`): its release states the cap, and what
  // a caller states (`?read_cap_bytes=`, `read_caps`, `read_cap_bytes`) only lowers it. A label with no release has no entry in `caps`.
  function stateCap(who, bytes) {
    const release = releaseOf(proxiesAt, who);
    if (!release) return;
    const stated = Number(bytes);
    const cap = Number.isSafeInteger(stated) && stated >= 0 ? Math.min(stated, release.cap_bytes) : release.cap_bytes;
    const current = caps.get(who);
    if (current !== undefined && current <= cap) return;
    reserveCallerRead(proxiesAt, who, 0, { cap });
    caps.set(who, callerReadBudget(proxiesAt, who).cap);
  }
  const isReleased = who => {
    if (!caps.has(who)) stateCap(who);
    return caps.has(who);
  };
  // A program that starts its own labels releases them here, as the lead of its own work: `release` is {lane, lead, cap_bytes?,
  // labels?} (labels: the stream's own caller and `read_caps`, unless it names them). A lane or tool that did not start the
  // stream cannot: its label is released by a lead (`releaseCaller`).
  if (release) {
    for (const label of release.labels ?? [named, ...Object.keys(read_caps)]) {
      releaseOnStart(proxiesAt, { label: String(label).slice(0, 80), cap_bytes: release.cap_bytes ?? noLimitBytes, lane: release.lane, lead: release.lead });
    }
  }
  stateCap(named, capOfNamed ?? process.env.FILES_READ_CAP_BYTES);
  for (const [who, bytes] of Object.entries(read_caps)) stateCap(String(who).slice(0, 80), bytes);
  const notReleased = who => Object.assign(new Error('caller_not_released: no lead has released the caller ' + who),
    { code: 'caller_not_released', permanent: true });
  const capReached = who => Object.assign(new Error('read_cap_reached: the caller ' + who + ' has read ' +
    (meter.get(who)?.read_bytes ?? 0) + ' of its ' + capOf(who) + ' bytes'), { code: 'read_cap_reached', permanent: true });
  // Commit every requested byte before opening the range. A failed attempt can have read bytes that never reached this
  // socket, so the reservation is kept, and a retry commits its own bytes. A speculative refusal leaves the caller open.
  function spend(who, length, { ahead = false } = {}) {
    if (!isReleased(who)) throw notReleased(who);
    const recorded = callerReadBudget(proxiesAt, who).cap;
    if (recorded !== null) stateCap(who, recorded);
    const cap = capOf(who);
    if (!spent.has(who) && reserveCallerRead(proxiesAt, who, length, { cap })) return true;
    if (ahead) return false;
    spent.add(who);
    throw capReached(who);
  }
  function readRange(record, at, length, who, onPart, ahead = false) {
    return read(record.identity, at, length, waitSeconds, onPart, {
      ...holdFor(who),
      reserveRetry: bytes => { if (!spend(who, bytes, { ahead })) throw capReached(who); },
    });
  }
  const records = new Map(identities.map(identity => {
    if (!identityPattern.test(identity)) throw new Error(refusal + ' (got ' + JSON.stringify(String(identity).slice(0, 80)) + ')');
    return [identity, { identity, total: null, error: null, requested: 0, read: 0, pieces: [] }];
  }));
  const route = '/' + randomUUID() + '/';
  // A recording's copy for a need (kindFor): its record, read from the copy's Files result once per kind; a recording with none
  // yet is noted in wanted.jsonl (the first asked are made first) and served the original.
  // Whether a recording found with no copy is worth making one for: its reader is one that names a copy at once (proxies.json
  // read_again.queue_for: an editor, a framing road), or it has been asked by `read_again.asked_by` different reads (a stream and its
  // caller each count once, noted in asked.jsonl). A one-off measure reads a byte range of the original and queues nothing.
  function worthACopy(identity, kindName, who, reader) {
    const again = proxies.read_again ?? {};
    if ((again.queue_for ?? []).includes(reader)) return true;
    const file = join(proxiesAt, 'asked.jsonl');
    const askers = new Set();
    try {
      for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
        try { const one = JSON.parse(line); if (one.identity === identity && one.kind === kindName) askers.add(one.asker); } catch {}
      }
    } catch {}
    const asker = streamId + ':' + who;
    if (!askers.has(asker)) {
      appendFileSync(file, JSON.stringify({ identity, kind: kindName, reader: reader ?? null, caller: who, asker, at: new Date().toISOString() }) + '\n');
      askers.add(asker);
    }
    return askers.size >= (again.asked_by ?? 2);
  }
  async function proxyOf(record, need, who, reader) {
    const kind = kindFor(need);
    if (!kind || !read.call) return null;
    record.proxies ??= new Map();
    if (need.grade) {
      const graded = await gradedOf(record, kind, need.grade);
      if (graded) return graded;
    }
    // A recording found with no copy is looked up again after proxyLookAgainMs: its copy may be kept while this stream runs
    // (Dec 3 2026: a stream started before the backfill kept a clip's copy went on serving the original).
    const known = record.proxies.get(kind.name);
    if (!known || (known.none && Date.now() - known.at > lookAgainMs)) {
      const entry = { at: Date.now(), none: false };
      record.proxies.set(kind.name, entry);
      entry.found = read.call('read_file_results', { identity: record.identity, kind: 'proxy-' + kind.name }).then(answer => {
        const found = answer?.results ?? answer;
        const value = Array.isArray(found) ? found[0]?.value : found?.value;
        // No copy yet, or one made with other settings than its kind's now (a reader would judge from what proxies.json no longer
        // says): the original, and the copy made (again) by the backfill. A recording no taller than the copy is its own copy.
        if (!value?.identity || (!value.no_taller_than_the_copy && !sameSettings(value, kind))) {
          mkdirSync(proxiesAt, { recursive: true });
          if (worthACopy(record.identity, kind.name, who, reader)) {
            appendFileSync(join(proxiesAt, 'wanted.jsonl'), JSON.stringify({ identity: record.identity, kind: kind.name, caller: who, reader: reader ?? null,
              read_cap_bytes: capOf(who), at: new Date().toISOString() }) + '\n');
            backfill(proxiesAt);
          }
          return null;
        }
        // A recording no taller than the copy is its own copy.
        return value.identity === record.identity || !identityPattern.test(value.identity) ? null : value.identity;
      }, () => null).then(identity => { entry.none = !identity; return identity; });
    }
    const identity = await record.proxies.get(kind.name).found;
    if (!identity) return null;
    if (!records.has(identity)) records.set(identity, { identity, total: null, error: null, requested: 0, read: 0, pieces: [] });
    return { kind: kind.name, identity, record: records.get(identity) };
  }
  // A recording's copy with a grade on it (make-proxies.mjs makeGradedCopy), found as its graded-{grade} result once, and looked up
  // again after proxyLookAgainMs when there was none. Nothing is queued: the reader that knows the grade's tables asks for it made.
  async function gradedOf(record, kind, gradeId) {
    const resultKind = gradedResultKind(gradeId);
    const known = record.proxies.get(resultKind);
    if (!known || (known.none && Date.now() - known.at > lookAgainMs)) {
      const entry = { at: Date.now(), none: false };
      record.proxies.set(resultKind, entry);
      entry.found = read.call('read_file_results', { identity: record.identity, kind: resultKind }).then(answer => {
        const found = answer?.results ?? answer;
        const value = Array.isArray(found) ? found[0]?.value : found?.value;
        return value?.identity && value.grade === gradeId && sameSettings(value, kind) && identityPattern.test(value.identity) ? value.identity : null;
      }, () => null).then(identity => { entry.none = !identity; return identity; });
    }
    const identity = await record.proxies.get(resultKind).found;
    if (!identity) return null;
    if (!records.has(identity)) records.set(identity, { identity, total: null, error: null, requested: 0, read: 0, pieces: [] });
    return { kind: resultKind, identity, record: records.get(identity) };
  }
  const cache = new Map(), inFlight = new Map();
  // Exact pieces kept (oldest first) and those on their way, by identity and first byte.
  const pieces = [];
  let piecesHeld = 0;
  const comingPieces = new Map();
  function keepPiece(record, at, bytes) {
    const piece = { record, at, bytes };
    pieces.push(piece);
    record.pieces.push(piece);
    piecesHeld += bytes.length;
    while (piecesHeld > pieceBytes && pieces.length > 1) {
      const old = pieces.shift();
      piecesHeld -= old.bytes.length;
      old.record.pieces.splice(old.record.pieces.indexOf(old), 1);
    }
  }
  const pieceAt = (record, offset) => record.pieces.findLast(piece => offset >= piece.at && offset < piece.at + piece.bytes.length);
  // One exact read of `length` bytes at `at`, kept; asked once however many readers want it.
  function exact(record, at, length, who) {
    const key = record.identity + ':' + at;
    if (comingPieces.has(key)) return comingPieces.get(key);
    try { spend(who, length); } catch (error) { return Promise.reject(error); }
    const coming = readRange(record, at, length, who).then(result => {
      if (record.total !== null && result.total !== record.total) throw new Error('Files changed the source size');
      record.read += result.bytes.length;
      count(who, 'read_bytes', result.bytes.length);
      keepPiece(record, at, result.bytes);
      return { at, bytes: result.bytes };
    }).finally(() => { if (comingPieces.get(key) === coming) comingPieces.delete(key); });
    comingPieces.set(key, coming);
    return coming;
  }
  // Blocks asked ahead for a reader that has not been served them yet. Such a block is never the one let go when the cache is
  // full, and read-ahead stops asking while they fill `aheadBlocks`. Why (Dec 2 2026, 3:07 AM CST): with many readers at once
  // (the n x n library), each reader's window filled the shared cache, blocks were let go before their reader came to them and
  // were read again one by one: 4.1 GB read for 1.9 to 2.1 GB served per recording.
  const waiting = new Set();
  let readers = 0;
  function keep(key, bytes) {
    cache.set(key, bytes);
    if (cache.size <= cacheBlocks) return;
    for (const held of cache.keys()) {
      if (cache.size <= cacheBlocks) break;
      if (!waiting.has(held)) cache.delete(held);
    }
    // A block still awaited is never let go: they are bounded by `aheadBlocks` (each reader's runs shrink as readers grow), so
    // the cache stays within that much past its size.
  }

  // The size comes with the first read of a recording: the bytes the first request asked first, at most `firstBytes`, read where it
  // asked (one call, so a cold seek costs one wait), kept as the recording's `probe` and served from there. A read that runs past
  // the end is refused by Files (the span must lie inside the file), a place past the end too; the size is then asked with one byte
  // at the start. Dec 2 2026, 2:10 PM CST: every file shorter than `firstBytes` (a 64,401-byte cut) failed an open range
  // (`bytes=0-`, how a decoder opens a file) with 502, because its first read asked 64 KiB from 0 and only a place past 0 was asked
  // again.
  async function sizeOf(record, at, length, who) {
    if (record.total !== null) return;
    if (!record.sizeRequest) {
      const counted = (from, bytes) => {
        spend(who, bytes);
        return readRange(record, from, bytes, who);
      };
      record.sizeRequest = Promise.resolve().then(() => counted(at, length)).then(result => ({ at, result }), error => {
        if (!error.permanent || error.code === 'read_cap_reached' || (at === 0 && length === 1)) throw error;
        return counted(0, 1).then(result => ({ at: 0, result }));
      }).then(({ at, result }) => {
        if (record.total === null) record.total = result.total;
        record.read += result.bytes.length;
        count(who, 'read_bytes', result.bytes.length);
        keepPiece(record, at, result.bytes);
      }).finally(() => { record.sizeRequest = null; });
    }
    await record.sizeRequest;
  }

  async function block(record, offset, who) {
    const key = record.identity + ':' + offset;
    const length = Math.min(blockBytes, record.total - offset);
    for (;;) {
      const hit = cache.get(key);
      if (hit && hit.length === length) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      const pending = inFlight.get(key);
      if (!pending) break;
      // A run or guess that failed leaves its block to this read, which retries on its own.
      const joined = await pending.catch(() => null);
      if (joined && joined.length === length) return joined;
      if (inFlight.get(key) === pending) inFlight.delete(key);
    }
    const fetching = (async () => {
      spend(who, length);
      const result = await readRange(record, offset, length, who);
      if (record.total !== null && result.total !== record.total) throw new Error('Files changed the source size');
      record.total = result.total;
      record.read += result.bytes.length;
      count(who, 'read_bytes', result.bytes.length);
      keep(key, result.bytes);
      return result.bytes;
    })();
    inFlight.set(key, fetching);
    try { return await fetching; } finally { if (inFlight.get(key) === fetching) inFlight.delete(key); }
  }

  // One Files call for `count` blocks from `start`: each block is kept and handed to whoever waits on it as soon as its last byte
  // is in, while the rest of the run still comes.
  function run(record, start, blocks, who) {
    const length = Math.min(blocks * blockBytes, record.total - start);
    // Read-ahead past the caller's budget is not asked: each block is then read on its own when the reader reaches it.
    if (!spend(who, length, { ahead: true })) return;
    const waiting = [];
    for (let at = start; at < start + length; at += blockBytes) {
      const entry = { key: record.identity + ':' + at, length: Math.min(blockBytes, record.total - at) };
      entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }));
      entry.promise.catch(() => {});
      inFlight.set(entry.key, entry.promise);
      waiting.push(entry);
    }
    const settle = entry => { if (inFlight.get(entry.key) === entry.promise) inFlight.delete(entry.key); };
    let pending = [], have = 0;
    const take = (total, part) => {
      if (total !== record.total) throw Object.assign(new Error('Files changed the source size'), { permanent: true });
      pending.push(part);
      have += part.length;
      while (waiting.length && have >= waiting[0].length) {
        const joined = Buffer.concat(pending, have), entry = waiting.shift();
        const bytes = Buffer.from(joined.subarray(0, entry.length));
        pending = [joined.subarray(entry.length)];
        have -= entry.length;
        record.read += bytes.length;
        count(who, 'read_bytes', bytes.length);
        keep(entry.key, bytes);
        settle(entry);
        entry.resolve(bytes);
      }
    };
    readRange(record, start, length, who, take, true).then(result => {
      if (result.bytes) take(result.total, result.bytes);
      if (waiting.length) throw new Error('The Files range ended early');
    }).catch(error => {
      for (const entry of waiting.splice(0)) { settle(entry); entry.reject(error); }
    });
  }

  // Keep the next `windowBlocks` blocks of a range asked for, from the one being served: each stretch nobody has asked yet goes
  // out as runs. A stretch cut short only by the window waits until it is a whole run (else the window, moving one block at a
  // time, asked one block a call again), unless it holds the block needed now. A failure here is left for the block's own read
  // to meet (and retry) when the reader reaches it.
  function ahead(record, start, end, asked, earned, who) {
    const stop = Math.min(end, record.total - 1);
    // The window is shared out: with more readers than the cache holds whole windows for, each looks less far ahead.
    const share = Math.max(1, Math.min(earned, Math.max(2, Math.min(windowBlocks, Math.floor(aheadBlocks / Math.max(1, readers))))));
    const length = Math.min(runBlocks, share);
    const last = Math.min(stop, start + share * blockBytes - 1);
    let gap = null, n = 0;
    for (let at = start; ; at += blockBytes) {
      const key = record.identity + ':' + at;
      const open = at <= last && !cache.has(key) && !inFlight.has(key);
      if (open && gap === null) { gap = at; n = 0; }
      if (open) n++;
      // The window's tail is asked once it is half a run, not only when the reader reaches it: otherwise each run was asked only
      // when the one before was used up, one call at a time (Dec 2 2026: a frame grab's 40 MB open range at 3 MB/s, one call in
      // flight; half-run tails keep two going).
      const short = at > last && last < stop && 2 * n < length && gap !== start;
      if (gap !== null && (!open || n === length) && !short) {
        // A run waits while the blocks already asked ahead fill their share of the cache, unless it holds the block needed now.
        // Every reader may keep one run going whatever the others hold, so none falls back to one block a call.
        if (gap === start || asked.size === 0 || waiting.size + n <= aheadBlocks) {
          for (let block = 0; block < n; block++) {
            const key = record.identity + ':' + (gap + block * blockBytes);
            waiting.add(key);
            asked.add(key);
          }
          run(record, gap, n, who);
        }
        gap = null;
      }
      if (at > last) break;
    }
  }

  // `length` bytes of a recording at `at`: from a kept piece that holds them all, else one exact read (kept, asked once).
  async function bytesAt(record, at, length, who) {
    const held = pieceAt(record, at);
    if (held && at + length <= held.at + held.bytes.length) return held.bytes.subarray(at - held.at, at - held.at + length);
    const { at: from, bytes } = await exact(record, at, length, who);
    return bytes.subarray(at - from, at - from + length);
  }

  // The sound-only file of a recording (audio-only.mjs), made once from its index: the ftyp and moov read whole, nothing else.
  // A recording's ftyp and moov (audio-only.mjs `indexOf`), read once: a decoder has read them through this stream before it seeks,
  // so they come from the kept pieces.
  function indexOfRecord(record, who) {
    record.index ??= (async () => {
      await sizeOf(record, 0, firstBytes, who);
      return indexOf((at, length) => bytesAt(record, at, length, who), record.total);
    })();
    record.index.catch(() => { record.index = null; });
    return record.index;
  }

  // Where the group of pictures an open range starts in ends: when the range starts at a key frame of the picture, or at most
  // keyframeLeadBytes before one (a decoder that seeks starts at the earliest sample it needs, a sound chunk just before the key
  // frame included), the source offset of the next key frame after it; else null. A decoder that seeks to a time reads from the
  // key frame before it up to the frame it wants, all in that group, so the group's bytes are asked at once, in runs.
  async function groupEnd(record, first, who) {
    record.keyframes ??= indexOfRecord(record, who).then(({ moov }) => keyframesOf(moov), () => null);
    const keys = await record.keyframes.catch(() => null);
    if (!keys?.length) return null;
    let low = 0, high = keys.length;
    while (low < high) { const mid = (low + high) >> 1; if (keys[mid] < first) low = mid + 1; else high = mid; }
    // The first key frame is where every decoder starts reading (its probe of the first bytes), not a seek: it earns as before.
    if (low === 0 || low >= keys.length || keys[low] - first > keyframeLeadBytes) return null;
    const next = low + 1 < keys.length ? keys[low + 1] : record.total;
    return Math.min(next, keys[low] + groupMostBytes);
  }

  function soundOf(record, who) {
    record.sound ??= (async () => audioOnly(await indexOfRecord(record, who)))();
    record.sound.catch(() => { record.sound = null; });
    return record.sound;
  }

  // Serve the sound-only file's bytes `first`..`end`: its head from memory, its mdat as reads of the source's sound chunks, a few
  // asked ahead of the one being written, each read only when a reader asks for bytes in it.
  async function serveSound(record, layout, first, end, response, who, open = false) {
    // Bytes written to the reader, and when the first one was (the clock of `allowed`).
    let written = 0, firstWritten = null;
    const write = async part => {
      written += part.length;
      firstWritten ??= performance.now();
      record.requested += part.length;
      count(who, 'served_bytes', part.length);
      if (response.write(part)) return;
      const flow = new AbortController();
      const closed = () => flow.abort();
      response.once('close', closed);
      try { await once(response, 'drain', { signal: flow.signal }); } finally { response.off('close', closed); }
    };
    if (first < layout.head.length) await write(layout.head.subarray(first, Math.min(layout.head.length, end + 1)));
    // The reads, planned a read at a time from where the reader is: chunks close together in the source are one read of at most
    // audioReadBytes, and a chunk longer than a read (a sound file's chunks can be a MiB each) is read in parts, so no read starts
    // before the reader's first byte or runs past its last. A range with an end is what its reader will take, and its reads are
    // asked audioReadsAhead ahead; an open range starts with a read of audioOpenFirstReadBytes and grows as its reader takes it.
    const reads = [];
    let next = Math.max(first, layout.head.length);
    const planned = i => {
      while (reads.length <= i && next <= end) {
        const most = open ? Math.min(audioReadBytes, Math.max(audioOpenFirstReadBytes, Math.floor(allowed() / 4))) : audioReadBytes;
        const [read] = readsFor(layout, next, end, audioGapBytes, most, 1);
        if (!read) break;
        const [chunk] = read.chunks;
        const last = read.chunks.at(-1);
        if (read.length > most || next > chunk.at || last.at + last.length - 1 > end) {
          const skip = Math.max(0, next - chunk.at);
          const length = Math.min(most, chunk.length - skip, end + 1 - (chunk.at + skip));
          reads.push({ sourceAt: chunk.sourceAt + skip, length, chunks: [{ at: chunk.at + skip, sourceAt: chunk.sourceAt + skip, length }] });
          next = chunk.at + skip + length;
        } else {
          reads.push(read);
          next = last.at + last.length;
        }
      }
      return i < reads.length;
    };
    // What an open range may have asked by now (audioOpenFirstReadBytes, doubling every audioOpenDoublingMs it stays open).
    // Its clock starts at the first byte written, not at the request: a Files read waits about a second, and an allowance that
    // doubled through that wait had grown past the whole sound before the reader took a byte (Dec 2 2026, longform-speed: 8.6 to
    // 36.2 MB for 5 to 9 s cuts on real recordings; 12.7 MB for a 6 s cut with Files at 800 ms a read). And it is never more than
    // twice the bytes written: while the reader waits on a read, the allowance waits too.
    const timeAllowed = () => audioOpenFirstReadBytes * 2 ** ((performance.now() - (firstWritten ?? performance.now())) / audioOpenDoublingMs);
    const allowed = () => Math.min(timeAllowed(), Math.max(audioOpenFirstReadBytes, 2 * written));
    let asked = 0;
    const coming = [];
    const ask = i => {
      if (coming[i] !== undefined) return;
      asked += reads[i].length;
      coming[i] = bytesAt(record, reads[i].sourceAt, reads[i].length, who);
      coming[i].catch(() => {});
    };
    for (let i = 0; planned(i) && !response.destroyed; i++) {
      if (open && coming[i] === undefined && asked > 0 && asked + reads[i].length > timeAllowed()) {
        const due = audioOpenDoublingMs * Math.log2((asked + reads[i].length) / audioOpenFirstReadBytes) - (performance.now() - (firstWritten ?? performance.now()));
        await new Promise(resolve => {
          const done = () => { clearTimeout(timer); response.off('close', done); resolve(); };
          const timer = setTimeout(done, due);
          response.once('close', done);
        });
        if (response.destroyed) break;
      }
      ask(i);
      for (let k = i + 1; k < i + audioReadsAhead && planned(k) && (!open || asked + reads[k].length <= allowed()); k++) ask(k);
      const bytes = await coming[i];
      coming[i] = null;
      for (const chunk of reads[i].chunks) {
        const from = Math.max(first, chunk.at), to = Math.min(end, chunk.at + chunk.length - 1);
        if (from > to || response.destroyed) continue;
        const inRead = chunk.sourceAt - reads[i].sourceAt;
        await write(bytes.subarray(inRead + from - chunk.at, inRead + to - chunk.at + 1));
      }
    }
  }

  // A request that throws is answered 503 with its reason, and the stream keeps serving. Dec 9 2026: the caller book (a SQLite file
  // every stream on this computer shares) stayed locked past its busy wait while other streams wrote to it, `status` threw
  // "database is locked" out of this handler, the rejection ended the whole stream, and four matched-movement runs failed
  // with "the local Files stream reader stopped".
  const server = createServer((request, response) => serve(request, response).catch(error => {
    if (response.headersSent) response.destroy();
    else response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'stream_busy', error: error.message }));
  }));
  const serve = async (request, response) => {
    const host = '127.0.0.1:' + server.address().port;
    if (request.url === route + 'status' && request.method === 'GET' &&
        request.headers.host === host && !request.headers.origin) {
      const used = [...records.values()].filter(record => record.total !== null || record.error);
      const holds = holding.size && read.holds ? await read.holds() : {};
      // the answer is made before its head is written, so a read of the caller book that fails is answered 503, not cut off
      const body = JSON.stringify({
        recordings: used.length,
        failed: used.filter(record => record.error).length,
        source_bytes: used.reduce((total, record) => total + (record.total ?? 0), 0),
        read_bytes: used.reduce((total, record) => total + record.read, 0),
        // blocks asked ahead and not yet served, and readers being served now: both fall to 0 when every reader is done
        ahead_blocks: waiting.size,
        readers,
        version: streamVersion,
        callers: Object.fromEntries([...new Set([...meter.keys(), ...caps.keys(), ...holding])].map(who => [who, {
          ...(meter.get(who) ?? { served_bytes: 0, read_bytes: 0 }),
          ...(caps.has(who) ? { read_cap_bytes: caps.get(who), read_cap_reached: spent.has(who), read_budget: callerReadBudget(proxiesAt, who) } : {}),
          ...(holding.has(who) ? { holding: true, held_bytes_by_identity: holds[streamId + ':' + who] ?? {} } : {}),
        }])),
      });
      response.writeHead(200, { 'content-type': 'application/json' }).end(body);
      return;
    }
    if ((request.url ?? '').startsWith(route + 'release?') && request.headers.host === host && !request.headers.origin) {
      const who = (new URLSearchParams(request.url.split('?', 2)[1]).get('caller') || named).slice(0, 80);
      const identity = new URLSearchParams(request.url.split('?', 2)[1]).get('identity') || undefined;
      const released = await releaseHold(who, identity);
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ caller: who, ...(identity ? { identity } : {}), released }));
      return;
    }
    const [asked, query = ''] = (request.url ?? '').split('?', 2);
    const words = new URLSearchParams(query);
    const who = (words.get('caller') || named).slice(0, 80);
    const reported = asked.startsWith(route + 'status/');
    // A label released to a run (caller-read-budget.mjs `releaseCaller` with `run`) is read only by a request that names that run
    // (`?run=RUN`, the caller's WF_RUN); the stream's own caller is the run the stream was started in (`run` option or WF_RUN).
    if (!reported && isReleased(who)) {
      const bound = releaseOf(proxiesAt, who)?.run;
      const claimed = words.get('run') || (who === named ? ownRun : null);
      if (bound && claimed !== bound) {
        response.writeHead(403, { 'content-type': 'application/json', 'x-files-refusal': 'caller_not_yours' }).end(JSON.stringify({
          code: 'caller_not_yours', caller: who }));
        return;
      }
    }
    // A label no lead has released is refused before any byte is read.
    if (!reported && !isReleased(who)) {
      response.writeHead(403, { 'content-type': 'application/json', 'x-files-refusal': 'caller_not_released' }).end(JSON.stringify({
        code: 'caller_not_released', caller: who }));
      return;
    }
    if (words.has('read_cap_bytes')) stateCap(who, words.get('read_cap_bytes'));
    if (words.get('hold') === '1') holding.add(who);
    // `<identity>/audio`: the recording's sound alone, as an MP4 of its sound track (audio-only.mjs).
    const sound = asked.endsWith('/audio');
    const path = sound ? asked.slice(0, -'/audio'.length) : asked;
    const id = path.slice(route.length + (reported ? 'status/'.length : 0));
    let record = path.startsWith(route) && records.get(id);
    if (!record && path.startsWith(route) && !reported && !identityPattern.test(id) &&
        request.headers.host === host && !request.headers.origin) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end(refusal);
      return;
    }
    if (!record || request.headers.host !== host ||
        !['HEAD', 'GET'].includes(request.method) || request.headers.origin) {
      response.writeHead(404).end();
      return;
    }
    // A reader that needs less than the original (`?for=READER`, `?min_height=N`) is served the recording's smallest copy that meets
    // it, under the original's address (x-files-served says which), when the copy is kept; else the original.
    let served = 'original';
    const need = !sound && !reported ? needOf(words) : null;
    if (need) {
      const proxy = await proxyOf(record, need, who, words.get('for')).catch(() => null);
      if (proxy) { record = proxy.record; served = 'proxy-' + proxy.kind + ' ' + proxy.identity; }
    }
    // Each request, logged when it ends (FILES_STREAM_LOG or the `range_log` option names the file): who asked, the recording
    // served, the range asked, the bytes handed to the reader, the bytes this recording read from Files meanwhile (every reader of
    // it in this stream: alone, they are this request's), and the time. Why (Dec 2 2026): a 90 s cut read 17.74 GB through one
    // stream, and the stream's totals at its start and close could not say which recordings or which ranges read it.
    if (rangeLog && record) {
      const began = { at: Date.now(), read: record.read };
      let handed = 0;
      const write = response.write.bind(response);
      response.write = (part, ...rest) => { handed += part?.length ?? 0; return write(part, ...rest); };
      const logged = record;
      response.once('close', () => {
        try {
          appendFileSync(rangeLog, JSON.stringify({ at: new Date(began.at).toISOString(), caller: who, identity: logged.identity, served,
            sound, range: request.headers.range ?? null, handed_bytes: handed, files_bytes: logged.read - began.read,
            ms: Date.now() - began.at, whole: response.writableFinished }) + '\n');
        } catch {}
      });
    }
    // A caller whose budget is spent is refused at once, whatever it asks (bytes already kept included): its reading is over.
    const capped = () => {
      response.writeHead(403, { 'content-type': 'application/json', 'x-files-refusal': 'read_cap_reached' }).end(JSON.stringify({
        code: 'read_cap_reached', caller: who, read_bytes: meter.get(who)?.read_bytes ?? 0, read_cap_bytes: capOf(who) }));
    };
    if (spent.has(who) && !reported) {
      capped();
      return;
    }
    if (sound && !reported) {
      try {
        const layout = await soundOf(record, who);
        const range = requestedRange(request.headers.range, layout.size);
        if (!range) {
          response.writeHead(416, { 'content-range': 'bytes */' + layout.size }).end();
          return;
        }
        const ranged = request.headers.range !== undefined;
        response.writeHead(ranged ? 206 : 200, {
          'accept-ranges': 'bytes', 'cache-control': 'no-store', 'content-type': 'audio/mp4',
          'content-length': range.end - range.first + 1,
          ...(ranged ? { 'content-range': 'bytes ' + range.first + '-' + range.end + '/' + layout.size } : {}),
        });
        // A request with no range asks for the whole sound, so it is read as one with an end, at full pace (a transcriber reading
        // it all); only a range left open (`bytes=N-`, a decoder that will stop when it has enough) is read as it is taken.
        const open = request.headers.range !== undefined && !/^bytes=\d+-\d+\s*$/.test(request.headers.range);
        if (request.method === 'GET') await serveSound(record, layout, range.first, range.end, response, who, open);
        response.end();
      } catch (error) {
        if (response.destroyed) return;
        if (error instanceof AudioOnlyRefused && !response.headersSent) {
          response.writeHead(422, { 'content-type': 'text/plain' }).end('No sound-only file: ' + error.message);
          return;
        }
        if (error.code === 'read_cap_reached') {
          if (response.headersSent) response.destroy();
          else capped();
          return;
        }
        record.error = error.message;
        record.failures = (record.failures ?? 0) + 1;
        if (response.headersSent) response.destroy();
        else response.writeHead(502).end();
      }
      return;
    }
    if (reported) {
      const { pieces: kept, sizeRequest, sound: made, ...facts } = record;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...facts, kept_pieces: kept.length }));
      return;
    }
    try {
      const named = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
      const askedAt = named ? Number(named[1]) : 0;
      const askedLength = named?.[2] ? Number(named[2]) - askedAt + 1 : Infinity;
      await sizeOf(record, askedAt, Math.max(1, Math.min(firstBytes, askedLength)), who);
      const range = requestedRange(request.headers.range, record.total);
      if (!range) {
        response.writeHead(416, { 'content-range': 'bytes */' + record.total }).end();
        return;
      }
      const { first, end } = range;
      const ranged = request.headers.range !== undefined;
      response.writeHead(ranged ? 206 : 200, {
        'accept-ranges': 'bytes', 'cache-control': 'no-store', 'content-type': 'application/octet-stream', 'x-files-served': served,
        'content-length': end - first + 1,
        ...(ranged ? { 'content-range': 'bytes ' + first + '-' + end + '/' + record.total } : {}),
      });
      if (request.method === 'GET') {
        // The blocks this reader asked ahead: each is let go of as it is served, and all of them when the reader goes away.
        const asked = new Set();
        readers++;
        response.once('close', () => { readers--; for (const key of asked) waiting.delete(key); });
        // A range with an end is what the caller wants, so all of it may be read ahead; an open range (`bytes=N-`, as a decoder
        // asks) earns read-ahead only by what it has taken.
        const open = !/^bytes=\d*-\d+$/.test(request.headers.range ?? '') && request.headers.range !== undefined;
        let taken = 0;
        // A seek to a key frame (groupEnd): its group of pictures is what the decoder reads, so it is asked at once, as runs of
        // blocks, as if the range ended there; past it the range earns read-ahead again by what it takes past the group.
        const group = open && first > 0 ? await groupEnd(record, first, who).catch(() => null) : null;
        const groupBytes = group === null ? 0 : group - first;
        for (let offset = first; offset <= end && !response.destroyed;) {
          const start = offset - offset % blockBytes;
          const key = record.identity + ':' + start;
          const blockEnd = Math.min(start + blockBytes, record.total) - 1;
          const useful = Math.min(end, blockEnd) - offset + 1;
          const held = pieceAt(record, offset) ?? (comingPieces.has(record.identity + ':' + offset)
            ? await comingPieces.get(record.identity + ':' + offset).catch(() => null) : null);
          let data, from;
          if (held && offset >= held.at && offset < held.at + held.bytes.length) {
            data = held.bytes;
            from = held.at;
          } else if (group !== null && offset < group && taken < seekFirstBytes && !cache.has(key) && !inFlight.has(key)) {
            // A seek to a key frame: its first bytes only (the group's own bytes when the group is shorter, as a smaller copy's is:
            // 50 to 150 KB, so a seek costs its group, not two blocks); the rest is earned by what the decoder takes (below).
            ({ at: from, bytes: data } = await exact(record, offset, Math.min(group - offset, seekFirstBytes, end + 1 - offset), who));
          } else if (cache.has(key) || inFlight.has(key) || useful >= blockEnd - start + 1 || (open && taken >= 2 * blockBytes)) {
            // An open range looks ahead half of what it has taken: one that stops at any point has fetched at most half again.
            ahead(record, start, end, asked, !open ? Infinity : Math.floor(taken / blockBytes / 2), who);
            data = await block(record, start, who);
            from = start;
            if (asked.delete(key)) waiting.delete(key);
          } else {
            // Only the bytes asked, or as many as this request has taken so far: nothing kept, nothing read ahead.
            // An open range doubles: one that stops while it is still short has been fetched at most twice what it took, a few MiB.
            const length = Math.min(useful, open ? Math.max(firstBytes, taken) : useful);
            const now = exact(record, offset, length, who);
            // An open range asks its next piece, as long as this one, while this one comes: one wait for two pieces, and a reader
            // that stops has been fetched at most one piece more than it took.
            const next = offset + length;
            if (open && next <= Math.min(end, blockEnd) && !pieceAt(record, next)) {
              exact(record, next, Math.min(length, Math.min(end, blockEnd) - next + 1), who).catch(() => {});
            }
            ({ at: from, bytes: data } = await now);
          }
          if (response.destroyed) return;
          const part = data.subarray(offset - from, Math.min(data.length, end - from + 1));
          if (!part.length) throw new Error('The Files range ended early');
          offset += part.length;
          taken += part.length;
          record.requested += part.length;
          count(who, 'served_bytes', part.length);
          if (!response.write(part)) {
            const flow = new AbortController();
            const closed = () => flow.abort();
            response.once('close', closed);
            try { await once(response, 'drain', { signal: flow.signal }); }
            catch (error) { if (response.destroyed) return; throw error; }
            finally { response.off('close', closed); }
          }
        }
      }
      response.end();
    } catch (error) {
      // A spent budget is the caller's, not the recording's: it fails no other caller's reads.
      if (error.code === 'read_cap_reached') {
        if (response.headersSent) response.destroy();
        else capped();
        return;
      }
      // counted, not only kept: a reader asks whether a failure happened since it last looked, so one timed-out range
      // fails the clip that read it, not every later clip of the recording (Nov 29 2026: one 300 s timeout failed 14)
      record.error = error.message;
      record.failures = (record.failures ?? 0) + 1;
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    }
  };
  // A reader such as ffmpeg opens its inputs at the start and may read the second one many seconds later (a lay run reads a 222 MB video for 44 s before it reads its sound): node's 5 s idle limit closed that connection and the late read failed with an I/O error (space-and-editing T11, Dec 9 2026). This server is local and ends with its caller, so an idle connection may wait.
  server.keepAliveTimeout = 10 * 60 * 1000;
  server.headersTimeout = server.keepAliveTimeout + 1000;
  // Every hold of this stream ends (its owner calls this when the stream ends).
  const releaseAll = () => Promise.all([...holding].map(releaseHold));
  // A reader that stays open (the edit player, one stream for every version it shows) names more recordings as it meets them.
  const admit = more => {
    for (const identity of more) {
      if (!identityPattern.test(identity)) throw new Error(refusal + ' (got ' + JSON.stringify(String(identity).slice(0, 80)) + ')');
      if (!records.has(identity)) records.set(identity, { identity, total: null, error: null, requested: 0, read: 0, pieces: [] });
    }
  };
  return { server, route, releaseAll, admit };
}

// Run as a program when the file node was asked to run is this one, compared by real paths: the place is a link to a tree (since
// 7:28 PM CST Dec 2 2026), so the path node was given and this module's own path name the same file by different paths, and a
// comparison of the strings ended every stream started through the place at once, with no address and no reason.
const isProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isProgram()) {
  const input = createInterface({ input: process.stdin });
  input.once('line', async line => {
    try {
      const options = JSON.parse(line);
      const read = await readerFor(options);
      console.error('files-stream: reading Files on the ' + read.road + ' road');
      const { server, route, releaseAll, admit } = streamServer({ ...options, read });
      // Later lines name more recordings: {"admit": ["1f:...", ...]}. A line that is not one is ignored, as the stream's other input is.
      input.on('line', more => {
        try { const named = JSON.parse(more); if (Array.isArray(named.admit)) admit(named.admit); } catch (error) { console.error('files-stream: ' + error.message); }
      });
      input.once('close', () => {
        server.closeAllConnections();
        server.close(() => Promise.all([read.tellDelivered?.(), releaseAll()]).finally(() => process.exit(0)));
      });
      server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + route));
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  });
}
