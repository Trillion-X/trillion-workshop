/**
 * file: tools/play-an-edit-from-its-recipe/do-work/files-road.mjs
 *
 * PURPOSE: The two ways this tool reads the person's Files, both through programs that already exist, with media read as byte
 * ranges and never copied (CLAUDE.md rule 17):
 *   - readSmall(identity): a small file (an edit, a grade table) whole, as raw spans of `read_file_span` through the engine's
 *     tools:run of tool:your-files.
 *   - startStream(identities, caller, run): live-namespace's files-stream.mjs, the seekable local address a renderer and a browser
 *     read a recording from by byte range; `address(identity)` is where one is read. With `run` the stream names that workflow run
 *     for its own caller, which a label bound to the run needs.
 *   - runReadLabel(runFolder): the Files read label of a workflow run's previews, `preview-<run id>`, released to that run.
 *   - runFolderOfThisStep(): the wf folder of the run whose step started this program (WF_RUN), or null outside a run.
 *   - soundAddress(address): where the stream serves a recording's sound alone (`<address>/audio`), for a reader of sound.
 *   - streamState(address): what the stream has refused so far (callers whose read budget is spent, recordings it failed).
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. A file larger than SMALL_BYTES is refused by readSmall: a recording is streamed, not read whole.
 * 2. Every identity is BLAKE3 (1f: and 64 hex digits); a stream names its identities when it starts.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { proxyFolder, releaseForARun, releaseOf } from '../../live-namespace/do-work/caller-read-budget.mjs';

const STREAM = fileURLToPath(new URL('../../live-namespace/do-work/files-stream.mjs', import.meta.url));
const IDENTITY = /^1f:[0-9a-f]{64}$/;
export const SMALL_BYTES = 16 * 1024 * 1024;
// The engine's answer to one call may not pass 1,114,112 bytes (reply_too_large), and base64 is a third larger than its bytes.
const SPAN_BYTES = 768 * 1024;

/** The engine's answer to one tool call, as the object it prints after its first line. */
export function engineCall(call, run = spawnSync) {
  const input = JSON.stringify({ tool: 'workshop/tool:your-files', call });
  const out = run('trillion', ['run-an-engine-operation', 'tools:run', input], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 180000 });
  const text = `${out.stdout ?? ''}`;
  const start = text.indexOf('{');
  if (out.status !== 0 || start < 0) throw new Error(`Files did not answer: ${(out.stderr || text).trim().split('\n')[0]}`);
  const body = JSON.parse(text.slice(start));
  if (body.error) throw new Error(`Files refused: ${body.error.message ?? 'no reason given'}`);
  const answer = body.result;
  if (answer?.isError) throw new Error(`Files refused: ${answer.structuredContent?.cause?.words ?? answer.structuredContent?.code ?? 'no reason given'}`);
  return answer.structuredContent;
}

/** A small file whole, by identity. */
export function readSmall(identity, call = engineCall) {
  if (!IDENTITY.test(identity ?? '')) throw new Error(`A Files identity is 1f: and 64 hex digits (got ${JSON.stringify(String(identity).slice(0, 80))}).`);
  const chunks = [];
  // A span must lie inside the file, so its length is read first (one byte), then the file in spans.
  const total = call({ name: 'read_file_span', arguments: { name_or_identity: identity, offset: 0, length: 1 } }).byte_length;
  if (total > SMALL_BYTES) throw new Error(`${identity} is ${total} bytes; a recording is streamed, not read whole.`);
  let offset = 0;
  while (offset < total) {
    const part = call({ name: 'read_file_span', arguments: { name_or_identity: identity, offset, length: Math.min(SPAN_BYTES, total - offset) } });
    const bytes = Buffer.from(part.content, 'base64');
    if (bytes.length === 0) throw new Error(`Files answered no bytes at ${offset} of ${identity}.`);
    chunks.push(bytes);
    offset += bytes.length;
  }
  return Buffer.concat(chunks);
}

/**
 * A small file whole, by identity, through a stream already open (`stream.address(identity)`): one local HTTP read, where the
 * engine road above costs a command start and two round trips for each file (measured Dec 9 2026: 13 s of a 19 s head).
 * Answers a promise of the bytes; a file larger than SMALL_BYTES is refused.
 */
export async function readSmallFromStream(identity, stream) {
  if (!IDENTITY.test(identity ?? '')) throw new Error(`A Files identity is 1f: and 64 hex digits (got ${JSON.stringify(String(identity).slice(0, 80))}).`);
  const response = await fetch(stream.address(identity));
  if (!response.ok) throw new Error(`The Files stream refused ${identity}: ${response.status} ${response.headers.get('x-files-refusal') ?? ''}`.trim());
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > SMALL_BYTES) { await response.body?.cancel(); throw new Error(`${identity} is ${length} bytes; a recording is streamed, not read whole.`); }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * The stream server for `identities`: its program is started with the names and kept open on its standard input, which is how
 * it is told to stop. Answers {address(identity), stop(), admit(identities), alive()}.
 */
export async function startStream(identities, caller, run = null) {
  for (const identity of identities) if (!IDENTITY.test(identity)) throw new Error(`A Files identity is 1f: and 64 hex digits (got ${JSON.stringify(String(identity).slice(0, 80))}).`);
  const child = spawn(process.execPath, [STREAM], { stdio: ['pipe', 'pipe', 'pipe'] });
  let said = '';
  child.stderr.on('data', chunk => { said = (said + chunk).slice(-1500); });
  child.stdin.write(`${JSON.stringify({ identities, caller, ...(run ? { run } : {}) })}\n`);
  const lines = createInterface({ input: child.stdout });
  const base = await Promise.race([
    once(lines, 'line').then(([line]) => line.trim()),
    once(child, 'exit').then(() => { throw new Error(`The Files stream did not start: ${said.trim().split('\n').slice(-1)[0] ?? ''}`); }),
  ]);
  const address = identity => `${base}${identity}`;
  const stop = () => { child.stdin.end(); };
  // A label no lead has released is refused before any byte is read; say which label, so the lead can release it.
  const first = await fetch(address(identities[0]), { headers: { range: 'bytes=0-0' } });
  await first.arrayBuffer().catch(() => {});
  const refusal = first.headers.get('x-files-refusal');
  if (first.status === 403 && refusal) {
    stop();
    throw new Error(refusal === 'caller_not_released'
      ? `The Files read label ${caller} has not been released. A lead releases it once, with a byte allowance: caller-read-budget.mjs release '{"label":"${caller}","cap_bytes":N,"lane":"...","lead":"..."}'.`
      : `Files refused the read for ${caller}: ${refusal}.`);
  }
  // The stream stays open for later versions: more recordings are named to it on its standard input.
  const admit = more => { if (more.length) child.stdin.write(`${JSON.stringify({ admit: more })}\n`); };
  return { address, stop, admit, alive: () => child.exitCode === null };
}

/** A stream address (`<base><identity>`), split; null for any other address. */
const STREAM_ADDRESS = /^(http:\/\/127\.0\.0\.1:\d+\/(?:[^?]*\/)?)(1f:[0-9a-f]{64})$/;

const sounds = new Map();
/**
 * Where a reader of sound reads a recording the stream serves: its sound-only address, `<address>/audio` (live-namespace
 * audio-only.mjs: the sound track alone on the recording's own timeline, so seeking to a second reads about that much sound and
 * none of the picture), when the stream holds a sound-only file of it; the address itself when it holds none (a file with no
 * sample index, such as an mp3, is answered 422) or for an address that is not the stream's. A refused read (403, such as a spent
 * read budget) is thrown with the stream's reason: the sound can not be read either way. Asked once per address.
 * Why (Dec 11 2026): the preview of Ethos Part 3 made the 61.3 s voice stem of camera recording C0221 through the recording's
 * own address and read 1,498,315,347 bytes of 4K picture for 7.5 MB of sound.
 */
export function soundAddress(address) {
  if (!STREAM_ADDRESS.test(address)) return Promise.resolve(address);
  if (!sounds.has(address)) {
    sounds.set(address, (async () => {
      const response = await fetch(`${address}/audio`, { headers: { range: 'bytes=0-0' } });
      await response.arrayBuffer().catch(() => {});
      if (response.status === 206 && String(response.headers.get('content-type')).startsWith('audio/')) return `${address}/audio`;
      if (response.status === 403) throw new Error(`The Files stream refused the sound of ${address}: ${response.headers.get('x-files-refusal') ?? 'refused'}.`);
      return address;
    })());
  }
  return sounds.get(address);
}

/**
 * What the stream of `address` has refused so far: `capped`, the callers whose read budget is spent (every read of theirs is
 * refused from then on), and `failed`, how many recordings it could not read. A reader compares the state before and after its
 * read, so a file made while a read was refused is never taken for the sound it was meant to hold.
 */
export async function streamState(address) {
  const at = STREAM_ADDRESS.exec(address);
  if (!at) return null;
  const response = await fetch(`${at[1]}status`);
  if (!response.ok) throw new Error(`The Files stream did not say its state: HTTP ${response.status}.`);
  const status = await response.json();
  return {
    capped: Object.entries(status.callers ?? {}).filter(([, caller]) => caller.read_cap_reached).map(([who]) => who),
    failed: Number(status.failed ?? 0),
  };
}

/** The prefix of a workflow run's preview read label: `preview-<run id>`. */
export const PREVIEW_PREFIX = 'preview';

/**
 * The Files read label a workflow run's previews read under: `preview-<run id>`, released once to that run (caller-read-budget.mjs
 * `releaseForARun`: bound to the run, the run's recipe as lane, its verified starter as lead) and answered again for each later
 * preview of the same run. `runFolder` is the run's wf folder (`<runs>/<seconds>-<number>-<workflow>`): its `starter.json` names
 * who started the run and its `definition.json` the recipe. Answers {label, run}; the stream names the run for that label.
 *
 * A release bound to a run has no byte limit (caller-read-budget.mjs `releaseCaller`): the player reads only the byte ranges of
 * what the version's edit names (each segment and each sound from its own recording at its own times), so the edit bounds what is
 * read. Why (Dec 15 2026, 7:10 AM CST): the previews of two forehand shorts were refused read_cap_reached at 11,973,013 and
 * 11,994,537 of a 12,000,000-byte label, and a typed 400 MB label in its place was a ceiling picked by hand, not one the work
 * states (grade_rule:a-ceiling-once-removed-is-structurally-blocked-from-returning).
 */
export function runReadLabel(runFolder, { folder = proxyFolder() } = {}) {
  const run = basename(String(runFolder ?? '')).split('-').slice(0, 2).join('-');
  if (!/^\d+-\d+$/.test(run)) throw new Error(`${runFolder} is not a workflow run's folder (<seconds>-<number>-<workflow>).`);
  const label = `${PREVIEW_PREFIX}-${run}`;
  const held = releaseOf(folder, label);
  if (held) {
    if (held.run !== run) throw new Error(`The Files read label ${label} is released, but not to run ${run}.`);
    return { label, run };
  }
  const read = name => {
    try { return JSON.parse(readFileSync(`${runFolder}/${name}`, 'utf8')); } catch (error) { throw new Error(`${runFolder}/${name} can not be read: ${error.message}`); }
  };
  releaseForARun(folder, { prefix: PREVIEW_PREFIX, run, recipe: read('definition.json')?.id, started_by: read('starter.json') });
  return { label, run };
}

/**
 * The wf folder of the workflow run whose step started this program, or null outside a run. wf hands its step the run's folder name
 * as WF_RUN; the folder is under `<WF_HOME>/runs` (WF_HOME, else `<XDG_STATE_HOME or ~/.local/state>/wf`). A WF_RUN that names no
 * one folder there is refused, so a step never reads under any label but its run's. Why (Dec 15 2026, 4:09 PM CST): run
 * 1797338226-78975553431000 failed at checks#version-preview with read_cap_reached, because the step started the player with no
 * --files-run and it read under the piece's own 12,000,000-byte label; a run's step now reads under its run's label by itself.
 */
export function runFolderOfThisStep(environment = process.env) {
  const name = basename(String(environment.WF_RUN ?? ''));
  if (!name) return null;
  const runs = join(environment.WF_HOME || join(environment.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'wf'), 'runs');
  const found = existsSync(join(runs, name)) ? [name] : (existsSync(runs) ? readdirSync(runs).filter(folder => folder.startsWith(name + '-')) : []);
  if (found.length !== 1) throw new Error(`WF_RUN (${name}) names ${found.length ? 'more than one' : 'no'} run folder under ${runs}, so this step's Files read label cannot be found; nothing was read.`);
  return join(runs, found[0]);
}
