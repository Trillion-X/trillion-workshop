// tools/look-at-screen/do-work/resident-masker.mjs
//
// One masker that stays loaded on this Mac, shared by every caller and every kind of frame (a screen picture, a window,
// a camera frame): `maskPictures(pictures)` paints every secret line of each picture solid, in place, before any model
// sees it. The first call starts the resident masker (`node resident-masker.mjs serve`), which keeps one
// `mask-secrets-in-a-picture.js serve` process with Apple Vision's text reader loaded and answers on a socket in this
// user's own temporary folder; every later call, from any process, pays only the reading and painting. When no picture
// comes for `resident.idle_minutes` (read-data/rules.json) it ends, and its memory is given back.
//
//   node resident-masker.mjs serve                 the resident masker itself (started by the first maskPictures)
//   node resident-masker.mjs mask [--stream NAME] PICTURE...   mask these pictures now and print what was painted
//
// Invariants:
// - Fails closed: a request the masker could not finish rejects, so the caller returns no picture rather than an
//   unmasked one. A masker that ends mid-request rejects that request too.
// - The patterns are the one list, imported from its owner (tools/read-what-is-on-screen/read-data/secret-patterns.mjs) and
//   read when the request is made, never a copy here.
// - One resident masker per user: a second one that finds the socket taken ends at once and the caller uses the first.
import { spawn } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secretPatterns } from '../../read-what-is-on-screen/read-data/secret-patterns.mjs';

const RULES = JSON.parse(readFileSync(new URL('../read-data/rules.json', import.meta.url), 'utf8'));
const MASKER = fileURLToPath(new URL('./mask-secrets-in-a-picture.js', import.meta.url));
const HERE = fileURLToPath(import.meta.url);
export const socketPath = (tmp = tmpdir()) => join(tmp, RULES.mask.resident.socket_name);
export { secretPatterns };

/** Runs the resident masker until it has been idle for `idleMs`. */
export function serve({ socket = socketPath(), idleMs = RULES.mask.resident.idle_minutes * 60_000 } = {}) {
  const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', MASKER, 'serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = [];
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
  let idle;
  let active = 0;
  const server = createServer(connection => {
    clearTimeout(idle); active += 1;
    let request = '';
    connection.setEncoding('utf8');
    connection.on('data', chunk => {
      request += chunk;
      const end = request.indexOf('\n');
      if (end < 0) return;
      ask(request.slice(0, end)).then(answer => { connection.end(answer + "\n"); active -= 1; if (!active) idle = setTimeout(stop, idleMs); });
    });
  });
  const stop = () => { server.close(); child.stdin.end(); try { unlinkSync(socket); } catch {} };
  child.on('exit', () => { while (waiting.length) waiting.shift()(JSON.stringify({ error: 'the masker ended' })); stop(); });
  server.on('error', error => { child.kill(); if (error.code !== 'EADDRINUSE') throw error; });
  server.listen(socket, () => { idle = setTimeout(stop, idleMs); });
  return server;
}

const send = (socket, line) => new Promise((resolve, reject) => {
  const connection = createConnection(socket);
  let answer = '';
  connection.setEncoding('utf8');
  connection.on('connect', () => connection.write(line + '\n'));
  connection.on('data', chunk => { answer += chunk; });
  connection.on('end', () => resolve(answer));
  connection.on('error', reject);
});

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Paints every secret line of these pictures solid, in place; answers [{ picture, boxes, rows_read, ms }] in the same order.
 * `stream` names the one source these pictures are consecutive frames of (a display, a window, a camera): each is then
 * compared with that stream's last frame and only the rows that changed are read again (rules.mask.bands).
 */
export async function maskPictures(pictures, { socket = socketPath(), level = RULES.mask.level, pad = RULES.mask.pad, stream } = {}) {
  const line = JSON.stringify({ pictures: pictures.map(picture => resolve(picture)), patterns: secretPatterns(), level, pad, ...(stream ? { stream, bands: RULES.mask.bands } : {}) });
  let answer;
  try { answer = await send(socket, line); } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
    if (error.code === 'ECONNREFUSED') { try { unlinkSync(socket); } catch {} }
    spawn(process.execPath, [HERE, 'serve'], { detached: true, stdio: 'ignore' }).unref();
    const until = Date.now() + RULES.mask.resident.start_wait_ms;
    for (;;) {
      try { answer = await send(socket, line); break; } catch (retry) {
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
  if (command === 'serve') serve();
  else if (command === 'mask') maskPictures(pictures, { stream }).then(masked => console.log(JSON.stringify(masked)), error => { console.error(error.message); process.exit(1); });
  else { console.error('node resident-masker.mjs serve | mask [--stream NAME] PICTURE...'); process.exit(2); }
}
