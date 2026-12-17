// tools/read-silently-mouthed-words-from-headphone-motion/do-work/record-headphone-motion.mjs
//
// The row tool:record-headphone-motion-on-this-mac: builds the motion reader (headphone-motion.swift) once into an app
// bundle that carries its Motion usage words (macOS asks Motion access of a bundle, never of a bare command), runs it, and
// answers its one JSON line. With a model it also reads the take at once, so one call turns a silently mouthed take into
// words. The bundle is kept in the person's cache folder under the BLAKE3 of the reader's source and Info.plist, so a
// changed reader is built again and an unchanged one is reused (and keeps the Motion access the person gave it).
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { readTake } from './read-silently-mouthed-words.mjs';

export const SOURCE = fileURLToPath(new URL('./headphone-motion.swift', import.meta.url));
export const INFO = fileURLToPath(new URL('./headphone-motion-info.plist', import.meta.url));
const LIMITS = JSON.parse(readFileSync(new URL('../read-data/recording.json', import.meta.url), 'utf8'));

/** Where the built reader lives: <cache>/<BLAKE3 of source and Info.plist>/headphone-motion.app. */
export function bundleFolder(cache = join(process.env.XDG_CACHE_HOME || join(homedir(), 'Library', 'Caches'), LIMITS.cache_name)) {
  const identity = makeHashCodeHexFromBytes(Buffer.concat([readFileSync(SOURCE), Buffer.from('\0'), readFileSync(INFO)]));
  return join(cache, identity, 'headphone-motion.app');
}

const run = (program, args, options = {}) => new Promise((resolve) => {
  execFile(program, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
});

/** Builds the bundle when it is missing: compile, lay out Contents, sign ad hoc. Answers the executable's path. */
export async function buildReader({ cache, swiftc = LIMITS.swiftc, codesign = LIMITS.codesign } = {}) {
  const app = bundleFolder(cache);
  const executable = join(app, 'Contents', 'MacOS', 'headphone-motion');
  if (existsSync(executable)) return executable;
  const building = `${app}.building-${process.pid}`;
  mkdirSync(join(building, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(building, 'Contents', 'Info.plist'), readFileSync(INFO));
  const compiled = await run(swiftc, ['-O', '-o', join(building, 'Contents', 'MacOS', 'headphone-motion'), SOURCE], { timeout: LIMITS.build_timeout_ms });
  if (compiled.error) throw new Error(`the motion reader did not build with ${swiftc}; install the Xcode command line tools (xcode-select --install). It said: ${(compiled.stderr || compiled.error.message).trim().slice(-600)}`);
  const signed = await run(codesign, ['--force', '--sign', '-', building], { timeout: LIMITS.build_timeout_ms });
  if (signed.error) throw new Error(`the motion reader built but could not be signed with ${codesign}: ${(signed.stderr || signed.error.message).trim().slice(-400)}`);
  if (!existsSync(executable)) renameSync(building, app);
  return executable;
}

/** The reader's words for this request. */
export function readerArguments(input) {
  if (input.check) return ['--check', '--wait', String(LIMITS.check_wait_seconds)];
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

/** The reader's last line as an answer, or an error in words. */
export function answerOf(stdout, stderr = '') {
  const line = stdout.trim().split('\n').filter(Boolean).pop();
  if (!line) throw new Error(`the motion reader answered nothing${stderr.trim() ? `: ${stderr.trim().slice(-400)}` : ''}.`);
  return JSON.parse(line);
}

/**
 * input: { check?: true } | { seconds?, wait_seconds?, model?, session?, label? }.
 * Answers { status } for a check, else { take, status } and, with a model, { reading } too.
 */
export async function recordHeadphoneMotion(input = {}, { reader, cache } = {}) {
  if (process.platform !== 'darwin' && !reader) throw new Error('headphone motion is read through macOS CoreMotion; run this on a Mac.');
  const args = readerArguments(input);
  const executable = reader ?? await buildReader({ cache });
  const seconds = input.check ? LIMITS.check_wait_seconds : (input.seconds ?? LIMITS.seconds.default) + (input.wait_seconds ?? LIMITS.wait_seconds.default);
  const done = await run(executable, args, { timeout: (seconds + LIMITS.start_allowance_seconds) * 1000 });
  const answer = answerOf(done.stdout, done.stderr);
  if (answer.error) return answer;
  if (input.check) return { status: answer.status };
  const take = { ...answer.take, ...(input.label ? { label: input.label } : {}), ...(input.session ? { session: input.session } : {}) };
  const result = { take, status: answer.status };
  if (input.model) result.reading = readTake({ model: input.model, take });
  return result;
}
