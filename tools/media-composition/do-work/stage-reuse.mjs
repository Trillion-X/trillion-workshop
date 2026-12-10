/**
 * file: packages/media-composition/do-work/stage-reuse.mjs
 *
 * PURPOSE: Decides whether an existing render-stage output may be reused on --resume.
 * An output file alone is not proof it came from the current inputs: a changed EDL, input
 * file, or argument list would silently reuse a stale stage. Every stage that ff() writes is run through content-identity's
 * ffmpeg runner, which writes its made-from record: its recipe is the identity of the exact ffmpeg argument list plus the bytes
 * of each input file, its inputs those files by identity, its output the stage's own bytes. A stage is reusable only when that
 * record is valid for its bytes and its recipe equals the identity computed now.
 *
 * Kept as its own module (not inside video-compose.mjs) because video-compose.mjs runs its CLI
 * at import time, so it cannot be imported by tests.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { makeHashCodeHasher, makeHashCodeHexFromBytes, makeHashCodeHexFromChunks } from '../../content-identity/read-data/identity.mjs';
import { readMadeFrom } from '../../content-identity/read-data/made-from.mjs';
import { ffmpegBinding } from '../../content-identity/read-data/ffmpeg.mjs';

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

/** {identity, inputs: [{path, bytes}]}: the stage identity and each input file it binds, by the BLAKE3 of its bytes
 * (content-identity ffmpeg.mjs ffmpegBinding, the binding the ffmpeg runner records), read through the render's digest cache. */
export function stageBinding(args, hashSession = null) {
  return ffmpegBinding(args, path => hashSession ? hashSession.identity(path).bytes : makeHashCodeHexFromChunks(stageInputChunks(path)));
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
