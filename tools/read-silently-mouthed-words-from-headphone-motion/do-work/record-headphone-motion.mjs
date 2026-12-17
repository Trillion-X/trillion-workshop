// tools/read-silently-mouthed-words-from-headphone-motion/do-work/record-headphone-motion.mjs
//
// The row tool:record-headphone-motion-on-this-mac: builds the motion reader (headphone-motion.swift) once into an app
// bundle that carries its Motion usage words (macOS asks Motion access of a bundle, never of a bare command), opens it as
// its own app (`open -n -W`, so macOS charges Motion access to the app, never to the caller) and reads the one JSON line
// the app writes to its --out file. With a model it also reads the take at once, so one call turns a silently mouthed take into
// words. The bundle is kept in the person's cache folder under the BLAKE3 of the reader's source and Info.plist, so a
// changed reader is built again and an unchanged one is reused (and keeps the Motion access the person gave it).
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { readTake } from './read-silently-mouthed-words.mjs';

export const SOURCE = fileURLToPath(new URL('./headphone-motion.swift', import.meta.url));
export const INFO = fileURLToPath(new URL('./headphone-motion-info.plist', import.meta.url));
const LIMITS = JSON.parse(readFileSync(new URL('../read-data/recording.json', import.meta.url), 'utf8'));

const OPEN = '/usr/bin/open';
const defaultCache = () => join(process.env.XDG_CACHE_HOME || join(homedir(), 'Library', 'Caches'), LIMITS.cache_name);

/** Where the built reader lives: <cache>/<BLAKE3 of source and Info.plist>/headphone-motion.app. */
export function bundleFolder(cache = defaultCache()) {
  const identity = makeHashCodeHexFromBytes(Buffer.concat([readFileSync(SOURCE), Buffer.from('\0'), readFileSync(INFO)]));
  return join(cache, identity, 'headphone-motion.app');
}

const run = (program, args, { exec = execFile, ...options } = {}) => new Promise((resolve) => {
  exec(program, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
});

/** Builds the bundle when it is missing: compile, lay out Contents, sign ad hoc. Answers the bundle's folder. */
export async function buildReader({ cache, swiftc = LIMITS.swiftc, codesign = LIMITS.codesign } = {}) {
  const app = bundleFolder(cache);
  const executable = join(app, 'Contents', 'MacOS', 'headphone-motion');
  if (existsSync(executable)) return app;
  const building = `${app}.building-${process.pid}`;
  mkdirSync(join(building, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(building, 'Contents', 'Info.plist'), readFileSync(INFO));
  const compiled = await run(swiftc, ['-O', '-o', join(building, 'Contents', 'MacOS', 'headphone-motion'), SOURCE], { timeout: LIMITS.build_timeout_ms });
  if (compiled.error) throw new Error(`the motion reader did not build with ${swiftc}; install the Xcode command line tools (xcode-select --install). It said: ${(compiled.stderr || compiled.error.message).trim().slice(-600)}`);
  const signed = await run(codesign, ['--force', '--sign', '-', building], { timeout: LIMITS.build_timeout_ms });
  if (signed.error) throw new Error(`the motion reader built but could not be signed with ${codesign}: ${(signed.stderr || signed.error.message).trim().slice(-400)}`);
  if (!existsSync(executable)) renameSync(building, app);
  return app;
}

/** The reader's words for this request. */
export function readerArguments(input, stopFile) {
  if (input.check) return ['--check', '--wait', String(LIMITS.check_wait_seconds)];
  if (input.until_released) {
    const held = input.wait_seconds ?? LIMITS.wait_seconds.default;
    if (!(held >= LIMITS.wait_seconds.min && held <= LIMITS.wait_seconds.max)) {
      throw new Error(`wait_seconds must be from ${LIMITS.wait_seconds.min} to ${LIMITS.wait_seconds.max} (got ${held}).`);
    }
    return ['--until-stdin-closes', '--stop-file', stopFile, '--wait', String(held)];
  }
  const seconds = input.seconds ?? LIMITS.seconds.default;
  if (!(seconds >= LIMITS.seconds.min && seconds <= LIMITS.seconds.max)) {
    throw new Error(`seconds must be from ${LIMITS.seconds.min} to ${LIMITS.seconds.max} (got ${seconds}); a take is one word or sentence.`);
  }
  const wait = input.wait_seconds ?? LIMITS.wait_seconds.default;
  if (!(wait >= LIMITS.wait_seconds.min && wait <= LIMITS.wait_seconds.max)) {
    throw new Error(`wait_seconds must be from ${LIMITS.wait_seconds.min} to ${LIMITS.wait_seconds.max} (got ${wait}).`);
  }
  return ['--seconds', String(seconds), '--wait', String(wait)];
}

/** Where one request's answer and stop file live: under the cache folder, one pair of names per request. */
export function requestFiles(cache = defaultCache(), id = randomUUID()) {
  const folder = join(cache, 'requests');
  return { folder, out: join(folder, `${id}.json`), stop: join(folder, `${id}.stop`) };
}

/** The reader's answer line as an answer, or an error in words. */
export function answerOf(text) {
  const line = text.trim().split('\n').filter(Boolean).pop();
  if (!line) throw new Error('the motion reader answered nothing.');
  return JSON.parse(line);
}

/**
 * input: { check?: true } | { seconds?, wait_seconds?, model?, session?, label? } | { until_released: true, wait_seconds?, ... }.
 * options: { cache, execFile: the function that runs `open` (a stand-in in tests), released: a promise a push-to-talk
 * caller settles on release; the stop file is written then }.
 * Answers { status } for a check, else { take, status } and, with a model, { reading } too.
 */
export async function recordHeadphoneMotion(input = {}, { cache, execFile: exec = execFile, released } = {}) {
  if (process.platform !== 'darwin' && exec === execFile) throw new Error('headphone motion is read through macOS CoreMotion; run this on a Mac.');
  const files = requestFiles(cache);
  const args = readerArguments(input, files.stop);
  const app = await buildReader({ cache });
  mkdirSync(files.folder, { recursive: true });
  const seconds = input.check ? LIMITS.check_wait_seconds : (input.until_released ? LIMITS.seconds.max : input.seconds ?? LIMITS.seconds.default) + (input.wait_seconds ?? LIMITS.wait_seconds.default);
  const opened = run(OPEN, ['-n', '-W', app, '--args', ...args, '--out', files.out], { timeout: (seconds + LIMITS.start_allowance_seconds) * 1000, exec });
  if (released) released.then(() => writeFileSync(files.stop, ''));
  const done = await opened;
  try {
    if (!existsSync(files.out)) throw new Error(`the motion reader answered nothing${done.error ? `: ${(done.stderr || done.error.message).trim().slice(-400)}` : ''}.`);
    const answer = answerOf(readFileSync(files.out, 'utf8'));
    if (answer.error) return answer;
    if (input.check) return { status: answer.status };
    const take = { ...answer.take, ...(input.label ? { label: input.label } : {}), ...(input.session ? { session: input.session } : {}) };
    const result = { take, status: answer.status };
    if (input.model) result.reading = readTake({ model: input.model, take });
    return result;
  } finally {
    for (const file of [files.out, files.stop]) if (existsSync(file)) unlinkSync(file);
  }
}
