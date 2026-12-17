// tools/look-at-screen/do-work/resident-masker.mjs
//
// One masker that stays loaded on this Mac, shared by every caller and every kind of frame (a screen picture, a window,
// a camera frame): `maskPictures(pictures)` paints every secret line of each picture solid, in place, before any model
// sees it. The first call starts the resident masker (`node resident-masker.mjs serve`), which keeps one
// `mask-secrets-in-a-picture.js serve` process with Apple Vision's text reader loaded and answers on a socket in this
// user's own temporary folder; every later call, from any process, pays only the reading and painting. When no picture
// comes for `resident.idle_minutes` (read-data/rules.json) it ends, and its memory is given back.
//
//   node resident-masker.mjs serve [--socket PATH]   the resident masker itself (started by the first maskPictures)
//   node resident-masker.mjs mask [--stream NAME] PICTURE...   mask these pictures now and print what was painted
//   node resident-masker.mjs where                   { socket, wait_ms_per_picture, identity }, for a client in another language
//
// Invariants:
// - Fails closed: a request the masker could not finish rejects, so the caller returns no picture rather than an
//   unmasked one. A masker that ends mid-request rejects that request too.
// - The patterns are the one list, imported from its owner (tools/read-what-is-on-screen/read-data/secret-patterns.mjs) and
//   read when the request is made, never a copy here.
// - One resident masker per user and per masker code: its socket's name carries the BLAKE3 of the files that decide what
//   it does (this file, the Vision masker and the rules), so a test copy or another installed version never answers
//   this one's callers, and two of them never collide.
// - A hung masker always ends and is always replaced: a request not answered within its wait (the measured p99 per
//   picture times a safety factor, resident.answer_wait) ends the serving masker, which drops its socket and its Vision
//   process, and the caller that waited that long drops the socket, starts its own masker and records a finding.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes, makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { secretPatterns } from '../../read-what-is-on-screen/read-data/secret-patterns.mjs';

const RULES_FILE = new URL('../read-data/rules.json', import.meta.url);
const RULES = JSON.parse(readFileSync(RULES_FILE, 'utf8'));
const MASKER = fileURLToPath(new URL('./mask-secrets-in-a-picture.js', import.meta.url));
const HERE = fileURLToPath(import.meta.url);
const RESIDENT = RULES.mask.resident;
/** The BLAKE3 identity of the code and rules a resident masker runs, the files read as this process sees them. */
export const maskerIdentity = makeHashCodeHexFromJson([HERE, MASKER, RULES_FILE].map(file => makeHashCodeHexFromBytes(readFileSync(file))));
// The one folder every caller of this user finds the masker in, whatever TMPDIR its process was given: on a Mac the user's
// own temporary folder (getconf DARWIN_USER_TEMP_DIR, about 50 bytes), since an engine run's TMPDIR is its run folder, too
// long for a socket (104 bytes at most) and different for every run, so no two runs would share one masker.
const userFolder = () => {
  if (process.platform !== 'darwin') return tmpdir();
  try { return execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim() || tmpdir(); } catch { return tmpdir(); }
};
export const socketPath = (folder = userFolder()) => join(folder, `${RESIDENT.socket_name}-${maskerIdentity.slice(3, 3 + RESIDENT.identity_hex)}.sock`);
/** How long a request for `pictures` pictures may go unanswered before its masker counts as hung. */
export const answerWaitMs = (pictures, wait = RESIDENT.answer_wait) => wait.per_picture_p99_ms * wait.safety_factor * Math.max(1, pictures);
export { secretPatterns };

// A finding is one JSON line on standard error, which the run that called the masker keeps with its log.
const finding = (kind, facts) => process.stderr.write(`${JSON.stringify({ finding: kind, at: new Date().toISOString(), ...facts })}\n`);
const inodeOf = path => { try { return statSync(path).ino; } catch { return null; } };

/** Runs the resident masker until it has been idle for `idleMs`, or until a request outlives its wait. */
export function serve({ socket = socketPath(), idleMs = RESIDENT.idle_minutes * 60_000, waitMs = answerWaitMs } = {}) {
  const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', MASKER, 'serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = [];
  const open = new Set();
  let buffered = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffered += chunk;
    let end;
    while ((end = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
      waiting.shift()?.(line);
    }
  });
  const ask = line => new Promise(resolve => { waiting.push(resolve); child.stdin.write(line + '\n'); });
  let idle, ours = null, stopped = false;
  let active = 0;
  // Ends this masker: no new caller reaches it, its Vision process is ended, an open caller is cut off (so it fails closed
  // and is never answered late), and the socket is removed only while it is still this masker's own.
  const stop = () => {
    if (stopped) return; stopped = true;
    clearTimeout(idle); server.close(); child.kill('SIGKILL');
    for (const connection of open) connection.destroy();
    if (ours !== null && inodeOf(socket) === ours) { try { unlinkSync(socket); } catch {} }
  };
  const server = createServer(connection => {
    clearTimeout(idle); active += 1; open.add(connection);
    let request = '';
    connection.setEncoding('utf8');
    connection.on('close', () => open.delete(connection));
    connection.on('data', chunk => {
      request += chunk;
      const end = request.indexOf('\n');
      if (end < 0) return;
      const line = request.slice(0, end);
      let pictures = 1;
      try { pictures = JSON.parse(line).pictures?.length || 1; } catch {}
      const limit = waitMs(pictures);
      const hung = setTimeout(() => { finding('masker-hung', { socket, pictures, waited_ms: limit, pid: process.pid }); stop(); }, limit);
      ask(line).then(answer => {
        clearTimeout(hung);
        if (stopped) return;
        connection.end(answer + '\n'); active -= 1; if (!active) idle = setTimeout(stop, idleMs);
      });
    });
  });
  child.on('exit', () => { while (waiting.length) waiting.shift()(JSON.stringify({ error: 'the masker ended' })); stop(); });
  server.on('error', error => { child.kill(); if (error.code !== 'EADDRINUSE') throw error; });
  server.listen(socket, () => { ours = inodeOf(socket); idle = setTimeout(stop, idleMs); });
  return server;
}

// One request on the socket, given up after `ms`: a masker that does not answer by then is hung (code EHUNG).
const send = (socket, line, ms) => new Promise((resolve, reject) => {
  const connection = createConnection(socket);
  let answer = '';
  const timer = setTimeout(() => { connection.destroy(); reject(Object.assign(new Error('the masker did not answer'), { code: 'EHUNG' })); }, ms);
  connection.setEncoding('utf8');
  connection.on('connect', () => connection.write(line + '\n'));
  connection.on('data', chunk => { answer += chunk; });
  connection.on('end', () => { clearTimeout(timer); resolve(answer); });
  connection.on('error', error => { clearTimeout(timer); reject(error); });
});

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Paints every secret line of these pictures solid, in place; answers [{ picture, boxes, rows_read, ms }] in the same order.
 * `stream` names the one source these pictures are consecutive frames of (a display, a window, a camera): each is then
 * compared with that stream's last frame and only the rows that changed are read again (rules.mask.bands).
 */
export async function maskPictures(pictures, { socket = socketPath(), level = RULES.mask.level, pad = RULES.mask.pad, stream } = {}) {
  const line = JSON.stringify({ pictures: pictures.map(picture => resolve(picture)), patterns: secretPatterns(), level, pad, ...(stream ? { stream, bands: RULES.mask.bands } : {}) });
  const wait = answerWaitMs(pictures.length);
  const asked = async () => { const answer = await send(socket, line, wait); if (!answer) throw Object.assign(new Error('the masker ended mid-request'), { code: 'EHUNG' }); return answer; };
  let answer;
  try { answer = await asked(); } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED', 'EHUNG'].includes(error.code)) throw error;
    // A socket no masker answers on (refused, or hung past its wait) is dropped, so the masker started next can take it.
    if (error.code !== 'ENOENT') { try { unlinkSync(socket); } catch {} }
    if (error.code === 'EHUNG') finding('masker-replaced', { socket, waited_ms: wait, pictures: pictures.length });
    spawn(process.execPath, [HERE, 'serve', '--socket', socket], { detached: true, stdio: 'ignore' }).unref();
    const until = Date.now() + RESIDENT.start_wait_ms;
    for (;;) {
      try { answer = await asked(); break; } catch (retry) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(retry.code) || Date.now() > until) throw new Error(RULES.words.masker_did_not_start);
        await pause(20);
      }
    }
  }
  const said = JSON.parse(answer);
  if (said.error || !Array.isArray(said.masked)) throw new Error(`${RULES.words.mask_failed} ${said.error ?? ''}`.trim());
  return said.masked;
}

if (process.argv[1] === HERE) {
  const [command, ...rest] = process.argv.slice(2);
  const stream = rest[0] === '--stream' ? rest[1] : undefined;
  const pictures = stream ? rest.slice(2) : rest;
  if (command === 'serve') serve(rest[0] === '--socket' ? { socket: rest[1] } : {});
  else if (command === 'where') console.log(JSON.stringify({ socket: socketPath(), wait_ms_per_picture: answerWaitMs(1), identity: maskerIdentity }));
  else if (command === 'mask') maskPictures(pictures, { stream }).then(masked => console.log(JSON.stringify(masked)), error => { console.error(error.message); process.exit(1); });
  else { console.error('node resident-masker.mjs serve [--socket PATH] | mask [--stream NAME] PICTURE... | where'); process.exit(2); }
}
