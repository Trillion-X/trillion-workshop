// tools/reach-a-computer-with-no-open-incoming-port/do-work/carry-a-computer.mjs
//
// Carries a computer to a meeting point: a program the computer starts that dials out to a public host, so a computer
// behind a router is reached with no inbound port. Which program, with which files and arguments, is a way row
// (read-data/ways.json); this file is the one runner for every row. It names no program, no operating system and no host:
// each is a row, and a new way is a new row. The meeting-point side port of a computer is a stable hash of its id.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { fill } from '../../start-a-computer/do-work/fill-fields.mjs';
import { INIT_ROWS, holds, installUnit, removeUnit } from '../../start-a-computer/do-work/install-init.mjs';

const DATA = name => JSON.parse(readFileSync(new URL(`../read-data/${name}.json`, import.meta.url), 'utf8'));
export const WAYS = DATA('ways').rows;
export const PORT_RANGE = (({ min, max }) => ({ min, max }))(DATA('ports'));
export const CARRIER_FILES = DATA('carrier-files');

const hex = text => bytesToHex(blake3(new TextEncoder().encode(text)));
const encoder = new TextEncoder();
const here = () => ({ platform: process.platform, arch: process.arch });
const octal = text => parseInt(text ?? '0600', 8);

/** The port a computer listens on at the meeting point: BLAKE3 of `salt:id`, its first four bytes, modulo the range's width. */
export function portFor(computerId, { min, max } = PORT_RANGE, salt = '') {
  if (typeof computerId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(computerId)) throw new Error('a computer id is letters, digits, - and _');
  const word = new DataView(blake3(encoder.encode(`${salt}:${computerId}`)).buffer).getUint32(0);
  return min + (word % (max - min + 1));
}

/** The values a way row's text and arguments are filled with, for one computer at one relay host. */
export function valuesFor({ way, relay_host: relayHost, computer_id: computerId, salt = '', local_port: localPort, ports = PORT_RANGE, values = {} }) {
  const base = { computer_id: computerId, salt, short_id: hex(computerId).slice(0, 16), remote_port: portFor(computerId, ports, salt), host: relayHost.hostname, ...(relayHost.params ?? {}), ...values };
  if (localPort !== undefined) base.local_port = localPort;
  const own = Object.fromEntries(Object.entries(way.params ?? {}).map(([key, value]) => [key, typeof value === 'string' ? fill(value, base, `way ${way.id} params.${key}`) : value]));
  return { ...base, ...own };
}

/** The first artifact of a program row that holds for this computer's facts. */
export function pickArtifact(program, have = here()) {
  const artifact = program.artifacts.find(candidate => holds(candidate.where, have));
  if (!artifact) throw new Error(`no build of the program fits ${JSON.stringify(have)}`);
  return artifact;
}

/** The path of the program a row names for this computer: a command already there, or the pinned download, checked against
 * its BLAKE3 before anything is unpacked, kept in <state>/programs/<blake3> and never fetched again once it is there. */
export async function ensureProgram(program, { have = here(), state, fetchBytes = async url => new Uint8Array(await (await fetch(url)).arrayBuffer()), run = execFileSync } = {}) {
  const artifact = pickArtifact(program, have);
  if (artifact.command) return artifact.command;
  const dir = join(state, 'programs', artifact.blake3), exe = join(dir, artifact.exe);
  if (existsSync(exe)) return exe;
  const bytes = await fetchBytes(artifact.url);
  if (bytes.length !== artifact.size || bytesToHex(blake3(bytes)) !== artifact.blake3) throw new Error(`the download from ${artifact.url} is not the pinned file`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'download');
  writeFileSync(file, bytes);
  const [command, ...args] = artifact.extract.map(part => fill(part, { file, dir }, 'the program row'));
  run(command, args, { stdio: 'pipe' });
  chmodSync(exe, 0o755);
  return exe;
}

/** The files and arguments the client gets for one computer. `dir` is the private folder the files are written in; the
 * secret may be in a file's text and never in an argument. */
export function renderClient(way, values, { secret, dir }) {
  const files = way.client.files.map(file => ({ name: file.name, mode: octal(file.mode), text: fill(file.text, { ...values, secret, dir }, `way ${way.id} file ${file.name}`) }));
  const argv = way.client.argv.map(part => fill(part, { ...values, dir }, `way ${way.id} argument`));
  return { files, argv };
}

/** Runs a way's `key.make` in `dir`, which is the folder its private and public files are left in. */
function runKeyMake(way, dir, run) {
  const [command, ...args] = way.key.make.map(part => fill(part, { dir }, `way ${way.id} key`));
  run(command, args, { stdio: 'ignore' });
}

/** The private and public texts a way's key files hold in `dir`. */
const readKey = (way, dir) => ({ private: readFileSync(join(dir, way.key.private), 'utf8'), public: readFileSync(join(dir, way.key.public), 'utf8').trim() });

/** A new key for a way that says how one is made (`key`): its command runs in a private folder that is removed after, and the
 * private and public texts are answered, for the caller to keep where it keeps credentials. */
export function makeKey(way, { state, run = execFileSync } = {}) {
  if (!way.key) throw new Error(`way ${way.id} makes no key`);
  mkdirSync(join(state, 'run'), { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(state, 'run', 'key-'));
  try {
    runKeyMake(way, dir, run);
    return readKey(way, dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The carrier's own key for a config that names no credential_command: kept in <state>/key (the folder 0700, its files 0600).
 * The way's `key.make` runs there on the first start, and every later start reads the same key back. */
export function keptKey(way, { state, run = execFileSync } = {}) {
  if (!way.key) throw new Error(`way ${way.id} makes no key`);
  const dir = join(state, 'key');
  if (!existsSync(join(dir, way.key.private)) || !existsSync(join(dir, way.key.public))) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    runKeyMake(way, dir, run);
    for (const name of [way.key.private, way.key.public]) chmodSync(join(dir, name), 0o600);
  }
  return readKey(way, dir);
}

/** A credential's text without the one line end a key file or a vault value ends with: the client's file adds its own. */
const credentialText = text => text.replace(/\n$/, '');

/** The credential the client dials with, read from the descriptor 3 of a vault command, never from its output. */
export function credentialFrom(command) {
  return () => new Promise((done, fail) => {
    const child = spawn(command[0], command.slice(1), { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdio[3].on('data', chunk => chunks.push(chunk));
    child.once('error', fail);
    child.once('exit', code => (code === 0 && chunks.length ? done(credentialText(Buffer.concat(chunks).toString('utf8'))) : fail(new Error('the credential command gave no value'))));
  });
}

/** The exit status the announcing command ends with when the meeting point gave no answer at all (it could not be reached,
 *  did not answer in time, or answered 5xx while its engine restarted): the shell command's status 4
 *  (tools/use-your-tools-from-a-shell/do-work/command.mjs, "could not be reached"); a refusal the meeting point said ends 1.
 *  A config's `announce.unanswered_exit` overrides it. */
const UNANSWERED_EXIT = 4;
const RESTART_AFTER_UNANSWERED_SECONDS = 600;
/** How soon a renewal the meeting point gave no answer to is asked again (a config's `announce.retry_seconds` overrides it):
 *  an engine that restarted answers within seconds, and the meeting point's carried list is empty until it is told again. */
const RETRY_UNANSWERED_SECONDS = 5;
/** A pause of the carrier (Dec 10 2026, T18-12: a job that must run on another computer while this one is unreachable had no
 *  owner route to make this one unreachable; killing the launchd job by hand is not one, since nothing brings it back on a time).
 *  The owner route is `pause CONFIG MINUTES`: it keeps the time the pause ends, in UTC milliseconds, in <state>/paused-until.json.
 *  While that time is ahead the carrier ends its client, announces nothing and starts nothing, so the meeting point's forward
 *  is gone and a call pinned to this computer is refused; when the time passes the carrier asks for its port and dials again by
 *  itself. `resume CONFIG` removes the file at once. One pause is at most `max_pause_minutes` (default 60), so a mistyped number
 *  never leaves a computer unreachable for a day; a file that cannot be read pauses nothing. */
export const PAUSE_FILE = 'paused-until.json';
const MAX_PAUSE_MINUTES = 60;
const PAUSE_CHECK_SECONDS = 1;
const PAUSE_POLL_SECONDS = 2;

/** Milliseconds left of the pause kept in `state` (0 when there is none, it has passed, or its file cannot be read). */
export function pauseLeftMs(state, clock = Date.now) {
  try {
    const until = JSON.parse(readFileSync(join(state, PAUSE_FILE), 'utf8')).until_ms;
    return Number.isSafeInteger(until) && until > clock() ? until - clock() : 0;
  } catch { return 0; }
}

/** Pauses the carrier kept in `state` for a whole number of minutes (1 to `max`); answers when it ends. */
export function pauseCarrier(state, minutes, { max = MAX_PAUSE_MINUTES, clock = Date.now } = {}) {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > max) throw new Error(`a pause is a whole number of minutes from 1 to ${max}`);
  const until = clock() + minutes * 60000;
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const file = join(state, PAUSE_FILE), next = `${file}.next`;
  writeFileSync(next, `${JSON.stringify({ until_ms: until, until: localTime(new Date(until)), minutes })}\n`, { mode: 0o600 });
  renameSync(next, file);
  return { paused: true, minutes, until: localTime(new Date(until)) };
}

/** Ends a pause at once. */
export function resumeCarrier(state) {
  rmSync(join(state, PAUSE_FILE), { force: true });
  return { paused: false };
}

/** The exit status of a carrier that ended to be started again (sysexits EX_TEMPFAIL): a unit that restarts on failure runs it anew. */
export const STARTED_AGAIN_EXIT = 75;

/** What an announcement heard: `answer`, the JSON the command printed (null when it failed or printed something else), `exit`,
 *  its exit status (null when it could not start), and `said`, the last 4096 bytes it wrote on its error stream (its own
 *  words for why it ended, so a refusal it said is never lost). */
function heardOf(spawnImpl, argv) {
  return new Promise(done => {
    const child = spawnImpl(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let heard = '', said = '';
    child.stdout?.on('data', bytes => { if (heard.length < 65536) heard += bytes.toString(); });
    child.stderr?.on('data', bytes => { said = `${said}${bytes}`.slice(-4096); });
    child.once('error', error => done({ answer: null, exit: null, said: error.message }));
    child.once('exit', code => { let answer = null; try { answer = code === 0 ? JSON.parse(heard) : null; } catch { answer = null; } done({ answer, exit: code, said: said.trim() }); });
  });
}

/** The values an announcement reads fresh each time it is made (`announce.fresh`: a value name for each `{url, field}`): the
 *  computer's `have` comes from its own engine's /readyz at each announcement, so what the engine offers after a new placement
 *  is announced within one announcement, never a copy kept since the last login. An announcement that names `{have}` and
 *  says no `fresh` reads it so (a carrier installed before `fresh` existed). */
const FRESH_HAVE = { have: { url: 'http://127.0.0.1:{local_port}/readyz', field: 'have' } };

/** The JSON `url` answers, or undefined when it does not answer JSON within `timeoutMs`. */
async function jsonAt(url, timeoutMs = 3000) {
  try { return await (await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })).json(); } catch { return undefined; }
}

/** `values` with each fresh value read now: one that cannot be read keeps the value it had. */
export async function freshValues(announce, values, { fetchJson = jsonAt } = {}) {
  const fresh = announce?.fresh ?? (announce?.argv?.some(part => typeof part === 'string' && part.includes('{have}')) ? FRESH_HAVE : {});
  const read = { ...values };
  for (const [name, { url, field }] of Object.entries(fresh)) {
    let where;
    try { where = fill(url, values, `announce.fresh.${name}`); } catch { continue; }
    const answer = await fetchJson(where);
    const value = answer?.[field];
    if (value && typeof value === 'object') read[name] = JSON.stringify(value);
  }
  return read;
}

/** Keeps one computer carried: starts the way's client, and starts it again two seconds after it ends, until aborted. With no
 * `credential` (the config names no credential_command), the carrier's own key (keptKey) is the credential, and its public half
 * is the announced key unless the config gives one. */
export async function serveCarrier(given, { credential, state, have = here(), spawnImpl = spawn, fetchBytes, fetchJson, run, wait = ms => new Promise(resolveWait => setTimeout(resolveWait, ms)), signal, report = () => {}, now = Date.now, pauseClock = Date.now }) {
  const own = credential ? null : keptKey(given.way, { state, run });
  const config = own && given.values?.public_key === undefined ? { ...given, values: { ...given.values, public_key: own.public } } : given;
  const credentialOf = credential ?? (async () => credentialText(own.private));
  const { way } = config;
  const exe = await ensureProgram(way.client.program, { have, state, fetchBytes, run });
  const gives = config.announce?.gives;
  if (gives && !way.client.holds_port_when) throw new Error(`way ${way.id}: a meeting point that gives the port needs client.holds_port_when, the line the client writes once it holds it`);
  // A try that failed (the meeting point refused the port, or the client ended before it was carried) moves to another salt,
  // so a port that collides with another person's is left for the next one the meeting point derives.
  let failed = 0;
  // The first moment of the run of asks the meeting point has given no answer to since the carrier last held its port (or
  // started). A carrier that joined another container's network is left with no network at all when that container restarts
  // (Dec 9 2026, 5:32 PM CST: the engine was killed for memory and restarted, and the carrier beside it asked for 80 minutes,
  // every ask unanswered, until someone restarted it). Asking again in the same process cannot reach the meeting point from
  // there, but a process started again does, so after `restart_after_unanswered_seconds` (default 600) of silence the carrier
  // ends and says so, and whatever keeps it running starts it in the network that exists now.
  let silentSince = null;
  const restartAfterMs = (config.restart_after_unanswered_seconds ?? RESTART_AFTER_UNANSWERED_SECONDS) * 1000;
  // A pause (PAUSE_FILE) is read before every try and every second while the client runs: nothing is asked or started while it holds.
  let paused = false;
  while (!signal?.aborted) {
    const pausedFor = pauseLeftMs(state, pauseClock);
    if (pausedFor > 0) {
      if (!paused) report({ way: way.id, paused: true, until: localTime(new Date(pauseClock() + pausedFor)) });
      paused = true;
      await wait(Math.min(pausedFor, PAUSE_POLL_SECONDS * 1000));
      continue;
    }
    if (paused) report({ way: way.id, resumed: true });
    paused = false;
    let values = valuesFor({ ...config, salt: failed ? `${config.salt ?? ''}${failed}` : config.salt });
    const announceArgv = async carried => {
      const now = await freshValues(config.announce, values, { fetchJson });
      return config.announce.argv.map(part => fill(part, { ...now, carried }, 'announce'));
    };
    // An announcement whose answer the client needs (`announce.gives`: a value name for each answer field, such as the port the
    // meeting point gives this computer and a certificate that may listen on it alone) is asked before the client starts.
    if (gives) {
      const { answer, exit, said } = await heardOf(spawnImpl, await announceArgv(false));
      const given = answer && Object.entries(gives).map(([name, field]) => [name, answer[field]]);
      if (!given || given.some(([, value]) => value === undefined || value === null)) {
        // Only a meeting point that answered and refused moves to another salt: one that gave no answer (restarting, out of
        // reach) refused no port, and moving would give up the port this computer's pinned callers are waiting for (Dec 2
        // 2026, 8:15-8:47 PM CST: seven unanswered asks each moved the salt).
        const unanswered = exit === (config.announce.unanswered_exit ?? UNANSWERED_EXIT);
        if (!unanswered) failed += 1;
        // An announcing command that ended with its own refusal (a word it no longer answers, a key it lacks) reached no meeting
        // point, so it is said as itself with its words; only the command's status for no answer says the meeting point gave none.
        report({ way: way.id, ended: true, exit_code: unanswered ? null : exit, why: unanswered ? 'the meeting point did not answer the announcement' : 'the announcing command ended without an answer', held_ms: 0, said });
        if (unanswered) {
          silentSince ??= now();
          if (now() - silentSince >= restartAfterMs) {
            report({ way: way.id, ended: true, exit_code: null, why: 'the meeting point has not answered for the whole wait; the carrier ends to start again', held_ms: 0, said: '' });
            return { startedAgain: true };
          }
        } else silentSince = null;
        if (!signal?.aborted) await wait(2000);
        continue;
      }
      silentSince = null;
      values = { ...values, ...Object.fromEntries(given) };
    }
    const secret = await credentialOf();
    mkdirSync(join(state, 'run'), { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(state, 'run', 'carrier-'));
    try {
      const { files, argv } = renderClient(way, values, { secret, dir });
      for (const file of files) writeFileSync(join(dir, file.name), file.text, { mode: file.mode });
      const started = Date.now();
      const child = spawnImpl(exe, argv, { stdio: ['ignore', 'ignore', 'pipe'] });
      // While the carrier runs, the meeting point is told whose computer is at this port (`announce`, with {remote_port} and
      // {carried} filled) every `every_seconds`, so the announcement lasts only while carried. One the meeting point answers
      // (`gives`) is first told when the client says it holds its port (the way's `client.holds_port_when`, a line the client
      // writes on its error stream), and a refused one ends the client: a computer is never announced at a port it does not
      // hold. Until Dec 2 2026 it was told a fixed 3 s after the client started: the meeting point's ssh took 4 s or more to
      // admit a client that day, so the meeting point looked through a forward not yet made, refused the announcement, and the
      // carrier ended the client it had just started, every 7 s for minutes (9:43-9:47 and 11:15-11:21 AM CST).
      let carried = false;
      let why = 'the client exited';
      const timers = [];
      // A client is asked to end, and made to end `end_seconds` later if it has not (one whose forward stopped passing
      // anything on ignored the ask for twenty minutes on Nov 19 2026).
      let exited = false;
      const end = reason => {
        if (exited) return;
        why = reason;
        child.kill('SIGTERM');
        timers.push(setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, (config.end_seconds ?? 10) * 1000));
      };
      // A renewal the meeting point refused ends the client (its forward passed nothing, or its port is another's). One it
      // gave no answer to (`unanswered_exit`: its engine restarting, the network briefly gone) keeps the client: the link
      // itself is up, its registration lasts `announce_seconds` past the last one kept, and the next renewal says carried
      // again. Until Dec 2 2026 every unsuccessful renewal ended the client, so a meeting point that was only slow to answer
      // also cut a working link. One renewal is asked at a time: an unanswered one can take minutes to give up.
      // Each change of a renewal's outcome is one line (answered to unanswered, and back, with how many went unanswered and
      // for how long), never one per renewal; and an unanswered renewal is asked again `announce.retry_seconds` later instead of
      // a whole `every_seconds` (Dec 17 2026: a carrier whose renewals went unanswered wrote one line per minute and waited the
      // full 60 s each time, so the meeting point's carried list stayed empty that long after its engine came back).
      let asking = false;
      let outcome = null, unansweredSince = null, unansweredCount = 0;
      const retryMs = (config.announce?.retry_seconds ?? RETRY_UNANSWERED_SECONDS) * 1000;
      const announce = async () => {
        if (asking || pauseLeftMs(state, pauseClock) > 0) return;
        asking = true;
        let argv;
        try { argv = await announceArgv(true); } catch (error) { asking = false; throw error; }
        if (!gives) { asking = false; spawnImpl(argv[0], argv.slice(1), { stdio: 'ignore' }).on?.('error', () => {}); return; }
        heardOf(spawnImpl, argv).then(({ answer, exit }) => {
          asking = false;
          if (exited) return;
          if (!answer && exit === (config.announce.unanswered_exit ?? UNANSWERED_EXIT)) {
            if (outcome !== 'unanswered') {
              report({ way: way.id, renewal: 'unanswered', kept: true, held_ms: Date.now() - started });
              unansweredSince = Date.now(); unansweredCount = 0;
            }
            outcome = 'unanswered'; unansweredCount += 1;
            timers.push(setTimeout(announce, retryMs));
            return;
          }
          if (!answer) { end('the meeting point refused the carried announcement'); return; }
          if (outcome === 'unanswered') {
            report({ way: way.id, renewal: 'answered', unanswered: unansweredCount, unanswered_ms: Date.now() - unansweredSince, held_ms: Date.now() - started });
          }
          outcome = 'answered';
          if (!carried) report({ way: way.id, carried: true, port: values.remote_port, after_ms: Date.now() - started });
          carried = true;
        });
      };
      const every = () => timers.push(setInterval(announce, config.announce.every_seconds * 1000));
      if (config.announce && !gives) { announce(); every(); }
      timers.push(setInterval(() => { if (pauseLeftMs(state, pauseClock) > 0) end('the carrier is paused'); }, PAUSE_CHECK_SECONDS * 1000));
      child.once('exit', () => { exited = true; timers.forEach(timer => clearInterval(timer)); });
      const abort = () => end('the carrier was stopped');
      signal?.addEventListener('abort', abort, { once: true });
      // The client's last 4096 bytes are kept, so the line it ended with is said; the port is held once `holds` is heard.
      const holds = way.client.holds_port_when;
      let said = '', held = false;
      child.stderr.on('data', bytes => {
        said = (said + bytes.toString()).slice(-4096);
        if (gives && !held && said.includes(holds)) { held = true; announce(); every(); }
      });
      const code = await new Promise(resolveExit => { child.once('error', () => resolveExit(null)); child.once('exit', resolveExit); });
      signal?.removeEventListener('abort', abort);
      if (gives && !carried) failed += 1;
      const last = said.trim().split('\n').filter(line => !line.startsWith('debug1: ')).at(-1) ?? '';
      report({ way: way.id, ended: true, exit_code: code, why, held_ms: Date.now() - started, said: last });
    } finally { rmSync(dir, { recursive: true, force: true }); }
    if (!signal?.aborted) await wait(2000);
  }
}

/** What a meeting point's host is given for the computers carried to it, from the way's `server` row: ordered steps, each a
 * file to write or a command to run, with every `each` repeated per computer, and the arguments of its program. A computer
 * is { id, salt?, server_value } (the token or public key the host needs to admit it). Two computers that hash to one
 * port are refused: give one of them a salt. */
export function renderMeetingPoint({ way, relay_host: relayHost, computers, values = {}, ports = PORT_RANGE }) {
  if (!way.server) throw new Error(`way ${way.id} has no server half`);
  const taken = new Map();
  const perComputer = computers.map(computer => {
    const own = valuesFor({ way, relay_host: relayHost, computer_id: computer.id, salt: computer.salt, ports });
    if (taken.has(own.remote_port)) throw new Error(`computers ${taken.get(own.remote_port)} and ${computer.id} share port ${own.remote_port}; give one a salt`);
    taken.set(own.remote_port, computer.id);
    return { ...values, ...own, server_value: computer.server_value };
  });
  const at = (text, field, where) => fill(text, field, `way ${way.id} ${where}`);
  const hostValues = { ...values, host: relayHost.hostname, ...(relayHost.params ?? {}) };
  // A step for the host as a whole (no `each`) is filled with the way's own params too, such as the one user every computer uses.
  const base = { ...hostValues, ...Object.fromEntries(Object.entries(way.params ?? {}).filter(([, value]) => typeof value === 'string' && !/\{(computer_id|short_id|remote_port)\}/.test(value)).map(([key, value]) => [key, at(value, hostValues, `params.${key}`)])) };
  const file = (spec, field, extra = {}) => ({ file: { path: at(spec.path, field, 'file path'), mode: spec.mode ?? '0600', text: at(spec.text, { ...field, ...extra }, `file ${spec.path}`) } });
  const one = (step, field) => (step.run ? { run: step.run.map(part => at(part, field, 'step')) } : file(step.file, field));
  const steps = way.server.steps.flatMap(step => {
    if (Array.isArray(step.each)) return perComputer.flatMap(field => step.each.map(sub => one(sub, field)));
    if (step.each) return [file(step.file, base, { services: perComputer.map(field => at(step.each, field, 'each')).join('') })];
    return [one(step, base)];
  });
  return { steps, argv: (way.server.argv ?? []).map(part => at(part, base, 'argument')), program: way.server.program ?? null };
}

/** Removes a carrier copy, whose folders may have come read-only: each folder is made writable by its owner first. */
function removeCopy(folder) {
  if (!existsSync(folder)) return;
  const open = path => { chmodSync(path, 0o700); for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.isDirectory()) open(join(path, entry.name)); };
  open(folder);
  rmSync(folder, { recursive: true, force: true });
}

const copyInto = (source, target) => { mkdirSync(dirname(target), { recursive: true }); cpSync(source, target, { recursive: true }); };

/** Puts the files a running carrier needs in <state>/carrier (same layout as the Workshop's tools/ folder). The copy is made
 *  whole in a fresh folder beside it and then takes its name, so an earlier copy's files, which come read-only from the engine's
 *  installed Workshop copy, are never written over (that refused a reinstall with EACCES on Nov 18 2026), and a running carrier
 *  never reads a half-made copy. */
export function copyCarrier(state) {
  const tools = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const target = join(state, 'carrier');
  const fresh = `${target}.next`, before = `${target}.before`;
  for (const old of [fresh, before]) removeCopy(old);
  for (const path of [...CARRIER_FILES.tools, ...CARRIER_FILES.tool_folders]) copyInto(join(tools, path), join(fresh, 'tools', path));
  const module = dirname(fileURLToPath(import.meta.resolve(`${CARRIER_FILES.module.name}/blake3.js`)));
  for (const file of CARRIER_FILES.module.files) copyInto(join(module, file), join(fresh, 'node_modules', CARRIER_FILES.module.name, file));
  if (existsSync(target)) renameSync(target, before);
  renameSync(fresh, target);
  removeCopy(before);
  return join(target, 'tools', 'reach-a-computer-with-no-open-incoming-port', 'do-work', 'carry-a-computer.mjs');
}

const SERVE_ARGUMENT = 'serve';
/** The carrier as a unit the shared installer keeps running (install-init.mjs installUnit): its copy serving its config. */
function carrierUnit(config, state, entry) {
  const configFile = join(state, `${config.label}.json`);
  return {
    label: config.label, scope: config.way.install.scope, command: [process.execPath, entry, SERVE_ARGUMENT, configFile],
    values: { state, log_file: join(state, `${config.label}.log`), description: `Carries computer ${config.computer_id} to its meeting point`, ...(config.init_values ?? {}) },
    files: [{ path: configFile, text: `${JSON.stringify({ ...config, state })}\n`, mode: '0600' }],
  };
}

/** Installs the carrier as the init row the way names (scope) for this computer, and loads it. */
export function installCarrier(config, state, { have = here(), rows = INIT_ROWS, run, pause, now } = {}) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const entry = copyCarrier(state);
  return { ...installUnit(carrierUnit(config, state, entry), { have, rows, run, pause, now }), way: config.way.id, port: config.announce?.gives?.remote_port ? 'given by the meeting point at each start' : valuesFor(config).remote_port };
}

export function removeCarrier(config, state, { have = here(), rows = INIT_ROWS, run, pause, now } = {}) {
  return removeUnit(carrierUnit(config, state, join(state, 'carrier')), { have, rows, run, pause, now });
}

/** `date` as ISO 8601 in this computer's own time zone, with its offset (2026-12-02T11:21:53.120-06:00): a log line a person
 * reads in their local time, and a machine reads exactly. */
export function localTime(date = new Date()) {
  const offset = -date.getTimezoneOffset();
  const two = number => String(Math.trunc(Math.abs(number))).padStart(2, '0');
  return `${new Date(date.getTime() + offset * 60000).toISOString().slice(0, 23)}${offset < 0 ? '-' : '+'}${two(offset / 60)}:${two(offset % 60)}`;
}

export async function runCLI(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const out = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  if (command === SERVE_ARGUMENT && rest.length === 1) {
    const config = JSON.parse(readFileSync(rest[0], 'utf8'));
    const stop = new AbortController();
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
    const served = await serveCarrier(config, { credential: config.credential_command ? credentialFrom(config.credential_command) : undefined, state: config.state, signal: stop.signal, report: row => process.stderr.write(`${JSON.stringify({ at: localTime(), ...row })}\n`) });
    if (served?.startedAgain) process.exitCode = STARTED_AGAIN_EXIT;
  } else if (command === 'install' && rest.length === 2) out(installCarrier(JSON.parse(readFileSync(rest[0], 'utf8')), resolve(rest[1])));
  else if (command === 'remove' && rest.length === 2) out(removeCarrier(JSON.parse(readFileSync(rest[0], 'utf8')), resolve(rest[1])));
  else if (command === 'pause' && rest.length === 2) {
    const config = JSON.parse(readFileSync(rest[0], 'utf8'));
    out(pauseCarrier(config.state, Number(rest[1]), { max: config.max_pause_minutes ?? MAX_PAUSE_MINUTES }));
  } else if (command === 'resume' && rest.length === 1) out(resumeCarrier(JSON.parse(readFileSync(rest[0], 'utf8')).state));
  else if (command === 'render-meeting-point' && rest.length === 0) {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    const way = request.ways?.find(row => row.id === request.way_id) ?? WAYS.find(row => row.id === request.way_id);
    if (!way) throw new Error(`no way row ${request.way_id}`);
    out(renderMeetingPoint({ ...request, way: { ...way, relay_host_ref: request.relay_host.id } }));
  } else throw new Error('usage: carry-a-computer.mjs serve CONFIG_FILE | install CONFIG_FILE STATE_FOLDER | remove CONFIG_FILE STATE_FOLDER | pause CONFIG_FILE MINUTES | resume CONFIG_FILE | render-meeting-point (the request on standard input)');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await runCLI();
