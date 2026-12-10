/**
 * file: packages/media-composition/do-work/stage-reuse.mjs
 *
 * PURPOSE: Decides whether an existing render-stage output may be reused on --resume.
 * An output file alone is not proof it came from the current inputs: a changed EDL, input
 * file, or argument list would silently reuse a stale stage. So every stage that ff() writes
 * gets its made-from record (content-identity made-from.mjs, the one format every tool writes): its recipe is the identity of
 * the exact ffmpeg argument list plus the bytes of each input file, its inputs those files by identity, its output the stage's
 * own bytes. A stage is reusable only when that record is valid for its bytes and its recipe equals the identity computed now.
 *
 * Kept as its own module (not inside video-compose.mjs) because video-compose.mjs runs its CLI
 * at import time, so it cannot be imported by tests.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { makeHashCodeHasher, makeHashCodeHexFromBytes, makeHashCodeHexFromChunks } from '../../content-identity/read-data/identity.mjs';
import { forgetMadeFrom, readMadeFrom, recordMadeFrom } from '../../content-identity/read-data/made-from.mjs';

// The program named as the maker of every stage it writes.
export const STAGE_TOOL = 'media-composition:video-compose';

/** Bounded source reads. A chunk is consumed before the reusable buffer advances. */
export function* stageInputChunks(path, chunkBytes = 1024 * 1024) {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) throw new TypeError('A positive whole chunk size is required.');
  const descriptor = openSync(path, 'r'), buffer = Buffer.allocUnsafe(chunkBytes);
  try {
    for (;;) {
      const count = readSync(descriptor, buffer, 0, buffer.length, null);
      if (!count) break;
      yield buffer.subarray(0, count);
    }
  } finally { closeSync(descriptor); }
}

const fileVersion = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');

/** Per-render bounded digest reuse. Every lookup verifies the opened file still matches the path version. */
export function createStageHashSession({ maxEntries = 64, chunkBytes = 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) throw new TypeError('A positive whole cache bound is required.');
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) throw new TypeError('A positive whole chunk size is required.');
  const cache = new Map();
  const versionOf = stat => fileVersion(stat);
  const changed = path => new Error(`Stage input changed while its identity was checked: ${path}`);
  const assertStable = (path, before, opened, afterOpened, afterPath) => {
    const expected = versionOf(before);
    if (versionOf(opened) !== expected || versionOf(afterOpened) !== expected || versionOf(afterPath) !== expected)
      throw changed(path);
  };

  return {
    identity(path) {
      const before = statSync(path, { bigint: true });
      if (!before.isFile()) throw new TypeError(`A stage input must be a regular file: ${path}`);
      const version = versionOf(before);
      const descriptor = openSync(path, 'r');
      try {
        const opened = fstatSync(descriptor, { bigint: true });
        const entry = cache.get(path);
        if (entry?.version === version) {
          const afterOpened = fstatSync(descriptor, { bigint: true });
          const afterPath = statSync(path, { bigint: true });
          assertStable(path, before, opened, afterOpened, afterPath);
          cache.delete(path); cache.set(path, entry);
          return { bytes: entry.bytes, reused: true };
        }

        cache.delete(path);
        if (versionOf(opened) !== version) throw changed(path);
        const hasher = makeHashCodeHasher(), buffer = Buffer.allocUnsafe(chunkBytes);
        for (;;) {
          const count = readSync(descriptor, buffer, 0, buffer.length, null);
          if (!count) break;
          hasher.update(buffer.subarray(0, count));
        }
        const afterOpened = fstatSync(descriptor, { bigint: true });
        const afterPath = statSync(path, { bigint: true });
        assertStable(path, before, opened, afterOpened, afterPath);
        const bytes = hasher.identity();
        cache.set(path, { version, bytes });
        if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
        return { bytes, reused: false };
      } finally { closeSync(descriptor); }
    },
    clear() { cache.clear(); },
  };
}

/** Identity of exact arguments and input bytes, including ordered image-pattern inputs. */
export function stageIdentity(args, hashSession = null) {
  return stageBinding(args, hashSession).identity;
}

/** {identity, inputs: [{path, bytes}]}: the stage identity and each input file it binds, by the BLAKE3 of its bytes. */
export function stageBinding(args, hashSession = null) {
  const inputs = [];
  const binding = new Set();
  const keep = path => {
    if (binding.has(path)) throw new Error('A stage input reference cycle cannot be bound.');
    const stat = statSync(path);
    if (stat.isFile()) inputs.push({ path, bytes: hashSession
      ? hashSession.identity(path).bytes : makeHashCodeHexFromChunks(stageInputChunks(path)) });
  };
  let inputFormat = null;
  args.forEach((arg, index) => {
    if (args[index - 1] === '-f') inputFormat = arg;
    if (args[index - 1] !== '-i' || typeof arg !== 'string') return;
    const format = inputFormat; inputFormat = null;
    let files = existsSync(arg) ? [arg] : [];
    if (!files.length && /%0?\d*d/.test(basename(arg)) && existsSync(dirname(arg))) {
      const escaped = basename(arg).split(/(%0?\d*d)/).map(part => /^%0?\d*d$/.test(part)
        ? '\\d+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
      const pattern = new RegExp(`^${escaped}$`);
      files = readdirSync(dirname(arg)).filter(file => pattern.test(file)).sort().map(file => join(dirname(arg), file));
    }
    for (const path of files) keep(path);
    if (format === 'concat' && files.length === 1) {
      binding.add(arg);
      for (const line of readFileSync(arg, 'utf8').split(/\r?\n/)) {
        if (!/^\s*file\s/.test(line)) continue;
        const text = line.replace(/^\s*file\s+/, '');
        let quoted = false, reference = '', at = 0;
        for (; at < text.length; at++) {
          const character = text[at];
          if (character === "'") quoted = !quoted;
          else if (character === '\\' && !quoted && at + 1 < text.length) reference += text[++at];
          else if (!quoted && /\s/.test(character)) break;
          else reference += character;
        }
        if (quoted || !reference || text.slice(at).trim() && !text.slice(at).trim().startsWith('#'))
          throw new Error('A concat stage input reference cannot be bound.');
        keep(resolve(dirname(arg), reference));
      }
      binding.delete(arg);
    }
  });
  return { identity: makeHashCodeHexFromBytes(Buffer.from(JSON.stringify({ args, inputs }))), inputs };
}

/**
 * Record what made `out`: `binding` is stageBinding(args) taken before the stage ran (its recipe and inputs). Pass null before a
 * run so a failed run cannot leave a record vouching for the clobbered file.
 */
export function markStage(out, binding) {
  if (binding === null) { forgetMadeFrom(out); return; }
  recordMadeFrom(out, { tool: STAGE_TOOL, recipe: binding.identity,
    inputs: binding.inputs.map(({ path, bytes }) => ({ identity: bytes, path })) });
}

/**
 * True only when `out` is non-empty, its made-from record is valid for its bytes (a damaged or swapped output is never reused),
 * and the record's recipe equals the identity of these exact args and inputs now.
 */
export function reusable(out, args, hashSession = null) {
  try {
    const made = readMadeFrom(out);
    return statSync(out).size > 0 && made !== null && made.recipe === stageIdentity(args, hashSession);
  } catch {
    return false;
  }
}
