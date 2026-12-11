/**
 * file: tools/play-an-edit-from-its-recipe/do-work/version-parts.mjs
 *
 * PURPOSE: The parts a check reads beside a cut's picture, made from the version's own recipe and kept in the preview cache under the
 * preview's name (the recipe key): the geometry of every clip (clip_geometry.py, the cutter's one reader of how a source lands in the
 * frame) and the cut's timed words (each spoken placement of the edit's audio graph timed by tool:time-words-in-a-recording, cut to its
 * in/out and placed at its start, in the cut's own seconds). A version is a recipe: these are computed from it, never typed or taken from
 * an earlier cut's checkpoint files (the v23 final's checks/geometry.json and words.json describe a 15-segment, 40 s cut, not a later edit).
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. Nothing is declared: the geometry is clip_geometry.py's reading of the edit with its sources at their stream addresses; the words are
 *    the word timer's hearing of each placed sound.
 * 2. A part already made for this preview (same recipe key) is read again from the cache, never made twice.
 * 3. A placement that says nothing (no `name`, the room and reference sound under the picture) contributes no word.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withStreamAddresses } from './recipe.mjs';

const TOOLS = fileURLToPath(new URL('../../', import.meta.url));
const CLIP_GEOMETRY = join(TOOLS, 'assemble-a-plan-into-a-cut/do-work/clip_geometry.py');
const WORDTIME = join(TOOLS, 'audio-transcription/do-work/wordtime.py');
/** The rule the words are derived by: a words file made by another rule is made again, so a changed rule never reads an older cut's words. */
const WORDS_RULE = 'version-parts/3: every word heard in the rendered cut';
const TIMER_PYTHON = join(homedir(), '.local/share/tool-environments/audio-transcription/bin/python');

/** geometry.json of the edit: {frame, clips: [row]}, its sources read where they are (a held one through the Files stream). */
export function geometryOfEdit(edit, resolveFile, out) {
  if (existsSync(out)) return JSON.parse(readFileSync(out, 'utf8'));
  const addressed = `${out}.edit.json`;
  writeFileSync(addressed, JSON.stringify(withStreamAddresses(edit, resolveFile)));
  try {
    const text = execFileSync('python3', ['-I', CLIP_GEOMETRY, addressed], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    writeFileSync(out, text);
    return JSON.parse(text);
  } finally {
    rmSync(addressed, { force: true });
  }
}

/** Times the words of a recording with tool:time-words-in-a-recording (audio-transcription wordtime.py, its own environment's python when held). */
export function hearWords(source, out) {
  const python = existsSync(TIMER_PYTHON) ? TIMER_PYTHON : 'python3';
  execFileSync(python, ['-I', WORDTIME], { input: JSON.stringify({ source, out }), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/**
 * words.json of the cut: {words: [{text, start, end}], by: 'the edit'} in the cut's seconds: every word anyone says in it, heard in the
 * rendered cut itself (its whole mix, so narration rows, the person's own voice in continued original clips and any other voiced span are
 * covered, each already in cut time). Not summed from placements: a placement that plays speech without a name, or a slice that starts
 * mid-word, would be lost or doubled.
 */
export function wordsOfEdit(preview, out, hear = hearWords) {
  const kept = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
  if (kept?.derived_by === WORDS_RULE) return kept;
  mkdirSync(dirname(out), { recursive: true });
  const heard = `${out}.heard.json`;
  hear(preview, heard);
  const words = (JSON.parse(readFileSync(heard, 'utf8')).words ?? []).map(({ text, start, end }) => ({ text, start, end }));
  const answer = { words, by: 'the edit', derived_by: WORDS_RULE };
  writeFileSync(out, `${JSON.stringify(answer, null, 1)}\n`);
  rmSync(heard, { force: true });
  return answer;
}

/**
 * The caption and graphics layer the edit names, as the render check reads it: the first video overlay whose file is on this computer
 * (`overlay`, drawn with alpha) and the timeline of boxes the renderer wrote beside it (`overlay_timeline`). A layer the edit names by a
 * saved recipe or by a Files name is drawn by the player's own caption preview and is not handed here. The file is referenced where it is,
 * never copied or sent to Files: a derived layer is recorded by its recipe (its made-from record beside it).
 */
export function overlayOfEdit(edit, specOut, drawOverlay = drawOverlayFromRequest, versionRequest = null) {
  const keptRequest = specOut.replace(/\.overlay-spec\.json$/, '.overlay-request.json');
  for (const layer of edit.video_overlays ?? []) {
    const file = layer?.source_path;
    if (typeof file !== 'string' || !file.startsWith('/')) continue;
    // The version's own saved request (src/rebuild/timeline/caption-request.json, kept by the edit step's keeper) is read first, before any
    // path on disk: it is the layer's recipe. It draws into the folder the edit names the layer in.
    if (versionRequest?.spec?.events) {
      const request = { assets: dirname(file), ...versionRequest, out: dirname(file) };
      writeFileSync(keptRequest, `${JSON.stringify(request)}\n`);
    }
    // the request the renderer drew the layer from sits beside its output folder and names that folder as its `out`: it is the layer's
    // recipe. It is kept with the preview (under its recipe key) the first time it is seen, so the layer can be drawn again when its file
    // is gone from this computer, the way the preview itself is rendered again from its recipe.
    const beside = join(dirname(dirname(file)), 'overlay-request.json');
    let request = null;
    for (const candidate of versionRequest?.spec?.events ? [keptRequest] : [beside, keptRequest]) {
      try {
        const asked = JSON.parse(readFileSync(candidate, 'utf8'));
        if (asked.out === dirname(file) && asked.spec?.events) { request = asked; if (candidate === beside) writeFileSync(keptRequest, `${JSON.stringify(asked)}\n`); break; }
      } catch { /* not there */ }
    }
    let drawn = false, notMade = null;
    if (!existsSync(file)) {
      if (!request) { notMade = `${file} is not on this computer and no request that drew it is kept`; } else {
        try { drawOverlay(request); drawn = existsSync(file); if (!drawn) notMade = `the overlay renderer ran and did not write ${file}`; } catch (error) { notMade = `the overlay could not be drawn again: ${String(error.message ?? error).slice(0, 300)}`; }
      }
      if (!existsSync(file)) return { overlay_not_made: notMade };
    }
    const timeline = join(dirname(file), 'timeline.json');
    if (request) writeFileSync(specOut, `${JSON.stringify(request.spec)}\n`);
    return { overlay: file, ...(existsSync(timeline) ? { overlay_timeline: timeline } : {}), ...(request ? { overlay_spec: specOut } : {}), ...(drawn ? { overlay_drawn_again: true } : {}) };
  }
  return {};
}

/** Draws the layer again from its request with tool:render-a-motion-graphics-overlay (its one command), the way it was first drawn. */
export function drawOverlayFromRequest(request) {
  execFileSync('node', [join(TOOLS, 'render-a-motion-graphics-overlay/do-work/render-overlay.mjs')], { input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 1800000 });
}
