// read-data/native-reader.mjs
// One long-lived native reader (native/screen-reader.swift, built by native/build-the-screen-reader.sh) shared by every
// read in this process: a request is one line out and its answer one line back, matched by id, with no program start per
// read. Lines the reader pushes on its own ({"pushed": ...}, a change an app announced) go to whoever listens. A Mac
// where the reader has not been built has none: nativeReader answers null and the drive reads through its driver script.
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';

export function nativeReader(program, settingsFile, { timeoutMs = 30_000 } = {}) {
  try { accessSync(program, constants.X_OK); } catch { return null; }
  let child = null, buffer = '', next = 0;
  const waiting = new Map(), listeners = new Set();

  const start = () => {
    child = spawn(program, [settingsFile], { stdio: ['pipe', 'pipe', 'ignore'] });
    // The reader never keeps this process alive: when it ends, the reader's input closes and the reader ends too.
    child.unref();
    child.stdin.unref?.();
    child.stdout.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const got = JSON.parse(line);
        if (got.pushed) { for (const listen of listeners) listen(got.pushed); continue; }
        const pending = waiting.get(got.id);
        if (!pending) continue;
        waiting.delete(got.id);
        clearTimeout(pending.timer);
        delete got.id;
        // A refusal is the reader's words, as the driver script's refusal is.
        if (typeof got.error === 'string') pending.reject(new Error(got.error));
        else pending.resolve(got);
      }
    });
    child.on('exit', () => {
      for (const pending of waiting.values()) { clearTimeout(pending.timer); pending.reject(new Error('the native screen reader ended')); }
      waiting.clear();
      child = null;
      buffer = '';
    });
  };

  const ask = request => new Promise((resolve, reject) => {
    if (!child) start();
    const id = `r${next += 1}`;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`the native screen reader gave no answer in ${timeoutMs} ms`)); }, timeoutMs);
    timer.unref?.();
    waiting.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ ...request, id })}\n`);
  });

  return {
    ask,
    /** Hear each change an app announces after a `watch` request; answers a function that stops listening. */
    onPush(listen) { listeners.add(listen); return () => listeners.delete(listen); },
    stop() { child?.stdin.end(); },
  };
}
