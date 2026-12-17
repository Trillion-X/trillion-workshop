// computer/camera-relay.mjs
//
// Purpose: lets any program of the person's on this Mac read a camera under the one Camera answer macOS keeps for the
// app. The computer reader, the app's own child, hosts it: one Unix socket in this user's temporary folder; a caller sends
// one JSON line { device, size?, fps? } and reads the camera's MJPEG frames back until it hangs up. The camera rows of
// tools/look-at-screen/read-data/device-senses.json read through it (computer/camera-through-the-app.mjs), so a camera
// works with every other device as a row (tools/look-at-screen/do-work/frames_from_devices.py).
//
// Non-negotiable invariants
//   1. It runs only in a reader whose program is the app named first in computer-sources.json `readers_first` (the
//      app's child), so the camera is opened by a process macOS charges to the app; any other reader starts no relay.
//   2. It opens cameras and nothing else: the command is the DATA `command` with the caller's device name, size and rate
//      filled in, each checked against `device_pattern`, `sizes` and `most_fps`; a caller cannot name a program or an
//      argument. The socket is mode 0600, so only the person's own programs connect.
//   3. No prompt of its own: when macOS was never asked, it opens the app's ask address once (the `ask.gate` gate's
//      guide address with its last part replaced by `ask.path`), so the app raises macOS's prompt, and it reads the
//      answer back from macOS (`status_command`).
//   4. Each caller's camera process ends when that caller hangs up, and every one ends with the relay.
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const cameraRelaySettings = () => JSON.parse(readFileSync(new URL('./camera-relay.json', import.meta.url), 'utf8'));
export const relaySocket = (settings = cameraRelaySettings(), tmp = tmpdir()) => join(tmp, settings.socket);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The app's ask address for the camera: the gate's guide address with its last part replaced (null when the gate has none). */
export const askAddressOf = (rows, settings = cameraRelaySettings()) => rows?.gates?.[settings.ask.gate]?.guide?.replace(/[^/]+$/, settings.ask.path) ?? null;

/** The camera command for one request, or { error } when the request names anything the rows do not allow. */
export function commandFor(request, settings = cameraRelaySettings(), exists = existsSync) {
  const { device, size = settings.defaults.size, fps = settings.defaults.fps } = request ?? {};
  if (typeof device !== 'string' || !new RegExp(settings.device_pattern).test(device) || !settings.sizes.includes(size)
      || !Number.isInteger(fps) || fps < 1 || fps > settings.most_fps) return { error: settings.words.bad_request };
  const program = settings.programs.find(path => exists(path));
  if (!program) return { error: settings.words.no_program };
  const values = { ...settings.defaults, device, size, fps };
  return { program, args: settings.command.map(part => part.replace(/\{(\w+)\}/g, (_, name) => String(values[name]))) };
}

/** Camera's answer macOS keeps for this process's app, as a word (a read that never asks). */
export const cameraStatus = (settings = cameraRelaySettings(), run = execFile) => new Promise(resolve => {
  const [program, ...args] = settings.status_command;
  run(program, args, { encoding: 'utf8', timeout: 10_000 }, (error, stdout) => resolve(error ? 'unreadable' : settings.status_words[stdout.trim()] ?? `unknown-${stdout.trim()}`));
});

/** Reads the answer; when macOS was never asked, has the app ask once and waits for the person's answer. */
export async function cameraAllowed({ settings = cameraRelaySettings(), address, status = () => cameraStatus(settings), ask = to => execFile('/usr/bin/open', ['-g', to]), log = () => {}, asked = { at: null }, wait = pause } = {}) {
  let word = await status();
  if (word === 'not-asked' && !asked.at && address) {
    asked.at = new Date().toISOString();
    ask(address);
    log(`Camera relay: asked the app to raise macOS's Camera prompt (${address}) at ${asked.at}.`);
  }
  for (let waited = 0; word === 'not-asked' && waited < settings.ask_wait_seconds; waited += settings.ask_read_seconds) {
    await wait(settings.ask_read_seconds * 1000);
    word = await status();
  }
  if (word !== 'granted') log(`Camera relay: camera is ${word}.`);
  return word;
}

/** Starts the relay when this reader's program is the app named first in `rows.readers_first`. → { path, asked, close() } or null. */
export function startCameraRelay({ settings = cameraRelaySettings(), program, rows, tmp = tmpdir(), log = () => {}, allowed, start = spawn } = {}) {
  if (!program || rows?.readers_first?.[0] !== program) return null;
  const path = relaySocket(settings, tmp);
  const asked = { at: null };
  const allow = allowed ?? (() => cameraAllowed({ settings, address: askAddressOf(rows, settings), log, asked }));
  const running = new Set();
  const server = createServer(connection => {
    let line = '';
    const onData = async chunk => {
      line += chunk;
      const end = line.indexOf('\n');
      if (end < 0) return;
      connection.off('data', onData);
      let request = null;
      try { request = JSON.parse(line.slice(0, end)); } catch {}
      const command = commandFor(request, settings);
      if (command.error) { connection.end(`${JSON.stringify({ error: command.error })}\n`); return; }
      const word = await allow();
      if (word !== 'granted') { connection.end(`${JSON.stringify({ error: settings.words.not_granted.replace('{status}', word), status: word })}\n`); return; }
      const camera = start(command.program, command.args, { stdio: ['ignore', 'pipe', 'ignore'] });
      running.add(camera);
      camera.stdout.pipe(connection);
      const stop = () => { if (camera.exitCode === null) camera.kill('SIGTERM'); };
      connection.on('close', stop);
      connection.on('error', stop);
      camera.on('exit', () => { running.delete(camera); connection.end(); });
    };
    connection.setEncoding('utf8');
    connection.on('data', onData);
    connection.on('error', () => {});
  });
  if (existsSync(path)) { try { unlinkSync(path); } catch {} }
  server.listen(path, () => { chmodSync(path, 0o600); log(`Camera relay: reading cameras for this Mac's programs at ${path}.`); });
  server.on('error', error => log(`Camera relay: ${error.message}`));
  return {
    path,
    asked,
    close() { for (const camera of running) camera.kill('SIGTERM'); server.close(); try { unlinkSync(path); } catch {} },
  };
}
