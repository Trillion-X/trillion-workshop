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
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captionLayerOf, captionSpecForLayer, withStreamAddresses } from './recipe.mjs';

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
 * The caption and graphics layer the edit names, as the render check reads it: the first video overlay (`overlay`, drawn with alpha) and
 * the timeline of boxes the renderer wrote beside it (`overlay_timeline`). A layer on this computer is referenced where it is. A layer the
 * edit names by a Files name (no path) whose version holds its caption request is drawn from that request beside the preview's parts
 * (`<preview>.overlay-drawn/`), so the checks measure the captions the person sees; one with no request is named not made, never skipped
 * (Dec 11 2026: Part 3's captions sat 64 px left of centre and the caption-centering check never saw its layer, named
 * caption-layer/overlay.mov, so it measured nothing and passed). Nothing is copied or sent to Files: a derived layer is recorded by its
 * recipe (its made-from record beside it).
 */
export function overlayOfEdit(edit, specOut, drawOverlay = drawOverlayFromRequest, versionRequest = null, geometry = null) {
  const keptRequest = specOut.replace(/\.overlay-spec\.json$/, '.overlay-request.json');
  // the caption layer the version's request draws (captionLayerOf), whatever other overlays the edit holds; else the edit's first layer
  const captionLayer = versionRequest?.spec?.events ? captionLayerOf(edit, versionRequest) : null;
  if (versionRequest?.spec?.events && !captionLayer) return { overlay_not_made: 'no overlay of the edit is the layer its caption request draws' };
  for (const layer of captionLayer ? [captionLayer] : edit.video_overlays ?? []) {
    const named = layer?.source_path;
    if (typeof named !== 'string') continue;
    const file = named.startsWith('/') ? named : versionRequest?.spec?.events ? join(specOut.replace(/\.overlay-spec\.json$/, '.overlay-drawn'), 'overlay.mov') : null;
    if (!file) return { overlay_not_made: `${named} is named by a Files name and the version holds no caption request to draw it from` };
    // The version's own saved request (src/rebuild/timeline/caption-request.json, kept by the edit step's keeper) is read first, before any
    // path on disk: it is the layer's recipe. It draws into the folder the edit names the layer in.
    if (versionRequest?.spec?.events) {
      mkdirSync(dirname(file), { recursive: true });
      // drawn with the version's clip geometry, so each caption box is placed by the framing of the shot under it, and fitted to its layer
      let fitted;
      try { fitted = captionSpecForLayer(versionRequest.spec, layer, edit.encode); } catch (error) { return { overlay_not_made: error.message }; }
      const spec = { ...fitted, ...(geometry ? { geometry, geometry_at_s: layer.start ?? 0 } : {}) };
      const request = { assets: dirname(file), ...versionRequest, spec, out: dirname(file) };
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

/**
 * The picture a check measures for a version: its flat preview (picture and sound) with every layer the page lays over it at play time
 * (each video overlay from its start, each image at its place and time, held inside the safe zone as the page and the render hold it)
 * burned in, at the flat's size. Checks read this, not the flat, so a caption or graphic is in the picture they measure (Dec 11 2026: the
 * checks read a flat with no captions in it, so nothing they measured could see Part 3's captions sitting 64 px left of centre).
 * Made once under its complete recipe in the existing preview `cache`, when supplied, then copied into `out` (the checks run's own
 * folder). Each copy is published whole, never written over and has its actual byte identity read before it is answered. The cache
 * may discard its copy without removing any run's evidence. `media(name)` answers where a layer's file is read: a path or a URL.
 * Answers {file, identity}.
 */
export function compositeOfVersion({ flat, flatIdentity, plan, media, out, cache = out, identityOf }) {
  const [width, height] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', flat], { encoding: 'utf8' }).trim().split(',').map(Number);
  const scale = width / plan.width;
  const zone = plan.zone;
  const layers = [
    ...plan.overlays.map(row => ({ kind: 'video', file: media(row.media), start: row.start })),
    ...plan.images.map(row => ({ kind: 'image', file: media(row.media), start: row.start, end: row.end, x: row.x, y: row.y, w: row.w })),
  ];
  for (const layer of layers) if (!layer.file) throw new Error('A layer the page lays over this version is not on this computer, so the picture checks measure cannot be made.');
  // Every value the compositor reads belongs in this key, including scale, safe-zone clamping and duration. The protocol names the
  // rendering rule, as the segment and sound cache protocols do; change it when that rule changes.
  const recipe = { protocol: 'checks-composite/2', flat: flatIdentity, width, height, scale, zone: zone ?? null, seconds: plan.seconds,
    layers: layers.map(({ file, ...rest }) => ({ ...rest, bytes: identityOf(file) })) };
  mkdirSync(out, { recursive: true });
  mkdirSync(cache, { recursive: true });
  const name = `composite-${makeHashCodeHexFromJson(recipe).replace(':', '-')}.mp4`;
  const file = join(out, name), kept = join(cache, name);
  if (existsSync(file)) return { file, identity: identityOf(file) };
  // A run keeps its own copy, not a hard link to an evictable cache entry. The temporary file and destination share a filesystem;
  // linking publishes a complete file without replacing a concurrent result. No partial output is ever returned.
  const keepCopy = () => {
    const pending = mkdtempSync(join(out, '.composite-copy-'));
    try {
      const part = join(pending, name);
      copyFileSync(kept, part, constants.COPYFILE_FICLONE);
      publish(part, file);
    } finally { rmSync(pending, { recursive: true, force: true }); }
    return { file, identity: identityOf(file) };
  };
  const publish = (part, target) => {
    try { linkSync(part, target); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (identityOf(part) !== identityOf(target)) throw new Error(`A composite with this recipe already exists with different bytes: ${target}`);
    }
  };
  if (existsSync(kept)) return keepCopy();
  const inputs = ['-i', flat], graph = [];
  let last = '0:v';
  layers.forEach((layer, k) => {
    const at = k + 1;
    if (layer.kind === 'video') {
      // a VP9 layer keeps its alpha only through the libvpx decoder
      if (/\.webm($|\?)/.test(layer.file)) inputs.push('-c:v', 'libvpx-vp9');
      inputs.push('-i', layer.file);
      graph.push(`[${at}:v]scale=${width}:${height},format=yuva420p,setpts=PTS+${layer.start}/TB[l${at}]`, `[${last}][l${at}]overlay=eof_action=pass[v${at}]`);
    } else {
      inputs.push('-loop', '1', '-i', layer.file);
      const [iw, ih] = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', layer.file], { encoding: 'utf8' }).trim().split(',').map(Number);
      const w = layer.w ?? iw, h = w * ih / iw;
      const x = zone ? Math.min(Math.max(layer.x, zone.x0), zone.x1 - w) : layer.x, y = zone ? Math.min(Math.max(layer.y, zone.y0), zone.y1 - h) : layer.y;
      graph.push(`[${at}:v]scale=${Math.round(w * scale)}:-2[l${at}]`,
        `[${last}][l${at}]overlay=x=${Math.round(x * scale)}:y=${Math.round(y * scale)}:shortest=1:enable='between(t,${layer.start},${layer.end})'[v${at}]`);
    }
    last = `v${at}`;
  });
  const pending = mkdtempSync(join(cache, '.composite-render-'));
  try {
    const part = join(pending, name);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...inputs,
      ...(layers.length ? ['-filter_complex', graph.join(';'), '-map', `[${last}]`] : ['-map', '0:v']), '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-t', String(plan.seconds), part]);
    publish(part, kept);
  } finally { rmSync(pending, { recursive: true, force: true }); }
  return kept === file ? { file, identity: identityOf(file) } : keepCopy();
}

/** Draws the layer again from its request with tool:render-a-motion-graphics-overlay (its one command), the way it was first drawn. */
export function drawOverlayFromRequest(request) {
  execFileSync('node', [join(TOOLS, 'render-a-motion-graphics-overlay/do-work/render-overlay.mjs')], { input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 1800000 });
}
