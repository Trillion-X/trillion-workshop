/**
 * file: tools/play-an-edit-from-its-recipe/do-work/parity-check.mjs
 *
 * PURPOSE: The preview/render parity check (T20-12): the preview a person plays (each segment rendered alone, then joined by
 * stream copy) must show what a single pass of the renderer shows for the same recipe. The whole spine is rendered once at the
 * preview encode, and the picture of every segment's span is compared with the played preview by SSIM. A span whose
 * similarity is under the threshold fails the check and is named. `--swap A:B` renders the check side with segment B's source
 * in segment A's place, so the check must fail on A's span and on no other.
 *
 *   node parity-check.mjs --piece PIECE --database DB --cache DIR [--ref REF] [--swap A:B] [--threshold 0.97]
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. The comparison is of the picture only (the sound is the final renderer's own and is not in the joined file's picture).
 * 2. The one-pass render is kept in the cache's `parity` folder only for the check and is removed when it ends; nothing is
 *    exported and nothing is written to Files.
 * 3. A span that cannot be compared (a missing file, an unreadable answer) fails; it is never skipped.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewEncode } from '../../media-composition/do-work/render-an-edit.mjs';
import { stopReading } from './head.mjs';
import { loadHead } from './play-an-edit.mjs';
import { renderSpine } from './preview-segments.mjs';
import { previewEdit } from './recipe.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

export const SSIM_THRESHOLD = 0.97;
const refuse = message => { throw new Error(message); };

/** The mean SSIM of one span of the played preview against the same span of the render, or null when it cannot be read. */
export function spanSimilarity(preview, render, start, seconds, run = spawnSync) {
  const end = start + seconds;
  const trim = input => `[${input}:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS[v${input}]`;
  // ffmpeg prints the SSIM summary on standard error.
  const done = run(FFMPEG, ['-hide_banner', '-nostats', '-i', preview, '-i', render, '-lavfi', `${trim(0)};${trim(1)};[v0][v1]ssim`, '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 24 });
  return parseSsim(String(done.stderr ?? ''));
}

/** The `All:` value of the last SSIM summary line ffmpeg printed. */
export function parseSsim(text) {
  const found = [...text.matchAll(/SSIM .*All:([0-9.]+)/g)].at(-1);
  return found ? Number(found[1]) : null;
}

/** Compare the played preview of a loaded head with one render of its whole spine; `swap` is [A, B]: B's source plays in A's place. */
export async function checkParity(state, { cache, swap = null, threshold = SSIM_THRESHOLD }) {
  const { edit, root, resolveFile } = state.recipe;
  const edl = previewEdit(edit, previewEncode);
  const named = id => edl.spine.segments.find(segment => segment.id === id) ?? refuse(`The edit has no segment ${id}.`);
  if (swap) { named(swap[0]); named(swap[1]); }
  const segments = swap
    ? edl.spine.segments.map(segment => (segment.id === swap[0] ? { ...segment, source: named(swap[1]).source } : segment))
    : edl.spine.segments;
  const folder = join(cache, 'parity');
  mkdirSync(folder, { recursive: true });
  const render = join(folder, `${state.head.replace(':', '-')}${swap ? '-swapped' : ''}.mp4`);
  const started = Date.now();
  try {
    await renderSpine(edl, segments, render, root, resolveFile);
    const spans = state.plan.segments.map(segment => {
      const similarity = spanSimilarity(state.preview, render, segment.start, segment.seconds);
      return { id: segment.id, start: segment.start, seconds: Math.round(segment.seconds * 1000) / 1000, ssim: similarity, passed: similarity !== null && similarity >= threshold };
    });
    const failed = spans.filter(span => !span.passed).map(span => span.id);
    return { passed: failed.length === 0, threshold, swap: swap ? { segment: swap[0], plays_source_of: swap[1] } : null, head: state.head, failed, lowest: spans.reduce((low, span) => (span.ssim !== null && span.ssim < low ? span.ssim : low), 1), spans, render_seconds: (Date.now() - started) / 1000 };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Map();
  for (let at = 2; at < process.argv.length; at += 2) args.set(process.argv[at].replace(/^--/, ''), process.argv[at + 1]);
  try {
    for (const name of ['piece', 'database', 'cache']) if (!args.get(name)) refuse('usage: parity-check.mjs --piece PIECE --database DB --cache DIR [--ref REF] [--swap A:B] [--threshold 0.97]');
    const cache = resolve(args.get('cache'));
    const state = await loadHead({ database: args.get('database'), piece: args.get('piece'), ref: args.get('ref') ?? 'main', cache });
    const swap = args.get('swap') ? args.get('swap').split(':') : null;
    if (swap && swap.length !== 2) refuse('--swap is A:B, two segment ids.');
    const result = await checkParity(state, { cache, swap, threshold: Number(args.get('threshold') ?? SSIM_THRESHOLD) });
    state.stop();
    stopReading();
    process.stdout.write(`${JSON.stringify({ result })}\n`);
    process.exit(result.passed ? 0 : 3);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    process.exit(1);
  }
}
