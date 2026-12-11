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
const WORDS_RULE = 'version-parts/2: a word belongs to the placement that plays its middle';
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

/** Every distinct sound a spoken placement plays, timed once whole: {artifact name: [{text, start, end}] in that sound's own seconds}. */
function timeSounds(names, resolveFile, folder) {
  const timed = new Map();
  for (const name of names) {
    const source = resolveFile(name) ?? name;
    const out = join(folder, `heard-${Buffer.from(name).toString('hex').slice(-24)}.words.json`);
    if (!existsSync(out)) {
      const python = existsSync(TIMER_PYTHON) ? TIMER_PYTHON : 'python3';
      execFileSync(python, ['-I', WORDTIME], { input: JSON.stringify({ source, out }), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    }
    timed.set(name, JSON.parse(readFileSync(out, 'utf8')).words ?? []);
  }
  return timed;
}

/** words.json of the cut: {words: [{text, start, end}], by: 'the edit'} in the cut's seconds, from the edit's spoken placements. */
export function wordsOfEdit(edit, resolveFile, out) {
  const kept = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
  if (kept?.derived_by === WORDS_RULE) return kept;
  mkdirSync(dirname(out), { recursive: true });
  const placements = (edit.audio_graph?.narration ?? []).filter(row => typeof row.name === 'string' && row.name && typeof row.artifact === 'string');
  const timed = timeSounds([...new Set(placements.map(row => row.artifact))], resolveFile, dirname(out));
  const words = [];
  for (const row of placements) {
    const from = row.in ?? 0, to = row.out ?? Infinity, start = row.start ?? 0;
    for (const word of timed.get(row.artifact)) {
      // a word belongs to the placement that plays its middle: the word timer's bounds run a little past the sound's own (up to 0.18 s)
      const middle = (word.start + word.end) / 2;
      if (middle < from || middle > to) continue;
      words.push({ text: word.text, start: Math.round((start + word.start - from) * 1000) / 1000, end: Math.round((start + word.end - from) * 1000) / 1000 });
    }
  }
  words.sort((a, b) => a.start - b.start);
  const answer = { words, by: 'the edit', derived_by: WORDS_RULE };
  writeFileSync(out, `${JSON.stringify(answer, null, 1)}\n`);
  return answer;
}

/**
 * The caption and graphics layer the edit names, as the render check reads it: the first video overlay whose file is on this computer
 * (`overlay`, drawn with alpha) and the timeline of boxes the renderer wrote beside it (`overlay_timeline`). A layer the edit names by a
 * saved recipe or by a Files name is drawn by the player's own caption preview and is not handed here. The file is referenced where it is,
 * never copied or sent to Files: a derived layer is recorded by its recipe (its made-from record beside it).
 */
export function overlayOfEdit(edit, specOut) {
  for (const layer of edit.video_overlays ?? []) {
    const file = layer?.source_path;
    if (typeof file !== 'string' || !file.startsWith('/') || !existsSync(file)) continue;
    const timeline = join(dirname(file), 'timeline.json');
    // the request the renderer drew the layer from sits beside its output folder and names that folder as its `out`; its spec (the events
    // the layer draws) is what the render check judges the layer by (which graphics are captions meant to sit centred)
    const request = join(dirname(dirname(file)), 'overlay-request.json');
    let spec = null;
    try {
      const asked = JSON.parse(readFileSync(request, 'utf8'));
      if (asked.out === dirname(file) && asked.spec?.events) spec = asked.spec;
    } catch { spec = null; }
    if (spec && specOut) writeFileSync(specOut, `${JSON.stringify(spec)}\n`);
    return { overlay: file, ...(existsSync(timeline) ? { overlay_timeline: timeline } : {}), ...(spec && specOut ? { overlay_spec: specOut } : {}) };
  }
  return {};
}
