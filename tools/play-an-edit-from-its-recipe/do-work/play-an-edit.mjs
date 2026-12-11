/**
 * file: tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs
 *
 * PURPOSE: Show a person a piece's timeline head without exporting a video, and follow the head as it moves. The input is a
 * piece and a ref (`main`, or a version id to compare); the edit is read from the piece's version layer (head.mjs), its sources
 * are read from Files as byte ranges through the Files stream (files-road.mjs) and never copied, and the page plays one small
 * 540p preview built from the segment cache (preview-segments.mjs): only segments whose recipe changed since a version already
 * made are rendered, the join is stream copy, the sound is the final renderer's own. The picture and the sound are one file,
 * so one clock drives both and a seek moves both; captions and labels are drawn over it at the picture's time.
 *
 * Following the head: when a ref moves, the notice engine's row-changes waiter tells the engine, and a workflow whose
 * `fires_when` matches the piece's ref move calls this server's POST /head. The server prepares the new head and pushes it to
 * every open page over server-sent events; the page swaps to it, keeps its play position and names what landed. Nothing polls.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. No full video is exported: the only video bytes written are the changed segments (540p, kept by recipe key), the joined
 *    preview (stream copy, kept by key) and a small proxy of a caption layer a browser cannot play (a ProRes alpha .mov becomes
 *    a VP9 alpha .webm, once, named by its Files identity or its size and time).
 * 2. The grade is the real one: each segment is rendered by video-compose with the edit's own grade tables, read from the version.
 * 3. A source the version does not hold in Files (an absolute path on this computer) is used from that path and said to be
 *    "local only" on the page and in the plan; it is never presented as kept.
 * 4. Only the preview and the layer files the edit names are served, each by an id; no path from a request is ever opened.
 *    POST /head is answered only to this computer.
 *
 * Usage: node play-an-edit.mjs --piece PIECE --database DB --cache DIR [--ref main|VERSION_ID] [--port N] [--serve false]
 * A lead can explicitly select a subsequently released allowance for the same piece with --files-caller LABEL.
 * Output (stdout, first line): {"result": {"url", "head", ...}}; the server then runs until stopped. With --serve false nothing is
 * served: the version's preview is made from the cache, {"result": {"preview", "identity", "bytes", "version", ...}} is answered
 * (previewOfVersion), and the program ends: the file a check measures when a cut is handed in as a version.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createReadStream, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { recordMadeFrom } from '../../content-identity/read-data/made-from.mjs';
import { geometryOfEdit, overlayOfEdit, wordsOfEdit } from './version-parts.mjs';
import { previewEncode } from '../../media-composition/do-work/render-an-edit.mjs';
import { readSmall, readSmallFromStream, startStream } from './files-road.mjs';
import { EDIT_PATH, askDatabase, readHead } from './head.mjs';
import { evictToBudget, touchPlayed } from './cache-budget.mjs';
import { listenForRows } from './row-listener.mjs';
import { workflowExporter } from './exporter.mjs';
import { previewSegments } from './preview-segments.mjs';
import { cacheFileOf, dryRunDiff, mediaOf, namedFiles, pathResolver, playPlan, previewEdit, segmentKeys } from './recipe.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OVERLAY_RENDERER = fileURLToPath(new URL('../../render-a-motion-graphics-overlay/do-work/render_a_motion_graphics_overlay.py', import.meta.url));
const TYPES = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

const refuse = message => { throw new Error(message); };
/** The Files read label of a piece: each piece has its own allowance, released once by a lead, so one piece never spends another's. */
export const readLabel = piece => `play-an-edit-from-its-recipe:${piece}`;
function readLabelFor(piece, caller) {
  const first = readLabel(piece);
  if (caller == null || caller === first) return first;
  if (typeof caller !== 'string' || caller.length > 80 ||
      !caller.startsWith(first) || !/^:[a-z0-9][a-z0-9-]*$/.test(caller.slice(first.length))) {
    refuse(`The Files read label must belong to ${piece}; use ${first} or its explicitly released successor.`);
  }
  return caller;
}
const hexOf = identity => identity.replace(':', '-');
const CAPTION_REQUEST_PATH = 'src/rebuild/timeline/caption-request.json';
const alphaPreviewEncoding = ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '38',
  '-auto-alt-ref', '0', '-row-mt', '1', '-deadline', 'realtime', '-cpu-used', '8'];
const captionDraws = new Map();

function drawCaptionOverlay(request) {
  return new Promise((done, fail) => {
    const child = execFile('python3', ['-B', OVERLAY_RENDERER], { timeout: 180000 }, (error, stdout, stderr) => {
      if (error) return fail(new Error(`The saved caption layer could not be drawn: ${(stderr || stdout || error.message).trim().split('\n').at(-1)}`));
      done();
    });
    child.stdin.on('error', () => {}); // A renderer that refuses input answers on exit.
    child.stdin.end(JSON.stringify(request));
  });
}

/** A caption layer a browser cannot play (ProRes with alpha) as a VP9 alpha proxy, made once per layer identity, size and time. */
function playableOverlay(source, cache, identity) {
  const remote = /^https?:\/\//.test(source);
  if (!remote && extname(source).toLowerCase() !== '.mov') return { path: source, made: false };
  if (remote && !identity) return { path: source, made: false };
  const stamp = remote ? identity.replace(':', '-') : `${statSync(source).size}-${Math.round(statSync(source).mtimeMs)}`;
  const proxy = join(cache, `overlay-${stamp}.webm`);
  if (existsSync(proxy)) return { path: proxy, made: false };
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-an', '-vf', 'scale=540:-2', ...alphaPreviewEncoding, proxy]);
  return { path: proxy, made: true };
}

/** A version can name its single caption layer by its saved text recipe instead of keeping a rendered movie. */
async function savedCaptionPreview({ cache, caption, encode, overlay, draw }) {
  const { settings, spec } = JSON.parse((await caption.read()).toString('utf8'));
  if (!settings || !Array.isArray(spec?.events) || spec.events.length === 0 ||
      spec.events.some(event => event?.type !== 'boxed_words')) {
    refuse('The saved caption recipe needs inline settings and timed boxed words.');
  }
  if (spec.canvas?.[0] !== encode.width || spec.canvas?.[1] !== encode.height ||
      !Number.isFinite(spec.duration_s) || spec.duration_s <= 0 ||
      !Number.isFinite(overlay.start) || !Number.isFinite(overlay.end) ||
      Math.abs(spec.duration_s - (overlay.end - overlay.start)) > 0.05) {
    refuse('The saved caption recipe does not match the size and time of its layer.');
  }
  const file = join(cache, `caption-preview-v1-${hexOf(caption.identity)}.webm`);
  if (existsSync(file)) return { path: file, made: false };
  if (captionDraws.has(file)) { await captionDraws.get(file); return { path: file, made: false }; }

  const pending = (async () => {
    const out = mkdtempSync(join(cache, 'caption-render-'));
    try {
      const { height } = previewEncode(encode.width, encode.height);
      await draw({ assets: out, out, settings, spec: {
        id: spec.id, canvas: spec.canvas, duration_s: spec.duration_s, safe_zone: spec.safe_zone, events: spec.events,
        subtitles: false, encode: ['-vf', `scale=-2:${height}`, ...alphaPreviewEncoding, '-f', 'webm'],
      } });
      const produced = join(out, 'overlay.mov');
      if (!(statSync(produced, { throwIfNoEntry: false })?.size > 0)) refuse('The caption renderer made no playable layer.');
      const receipt = `${produced}.made-from.json`;
      if (existsSync(receipt)) renameSync(receipt, `${file}.made-from.json`);
      renameSync(produced, file);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  })();
  captionDraws.set(file, pending);
  try {
    await pending;
    return { path: file, made: true };
  } finally {
    captionDraws.delete(file);
  }
}

/** Answer one request for a file with HTTP Range, so a seek reads only the bytes it needs. */
export function sendFile(request, response, path) {
  const size = statSync(path).size;
  const headers = { 'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
  if (!range) {
    response.writeHead(200, { ...headers, 'Content-Length': size });
    createReadStream(path).pipe(response);
    return;
  }
  const start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1]);
  const end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(Number(range[2]), size - 1);
  if (start > end || start >= size) {
    response.writeHead(416, { 'Content-Range': `bytes */${size}` });
    response.end();
    return;
  }
  response.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
  createReadStream(path, { start, end }).pipe(response);
}

/** Every name in a value that a grade filter reads a table from (`lut3d=file=a.cube`). */
function tableNames(value, found = new Set()) {
  if (typeof value === 'string') for (const match of value.matchAll(/file=([^,:\s"]+)/g)) found.add(match[1]);
  else if (Array.isArray(value)) value.forEach(item => tableNames(item, found));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => tableNames(item, found));
  return found;
}

/** Every string in a value, for finding which names the version holds in Files. */
function allStrings(value, found = new Set()) {
  if (typeof value === 'string') found.add(value);
  else if (Array.isArray(value)) value.forEach(item => allStrings(item, found));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => allStrings(item, found));
  return found;
}

const IDENTITY = /^1f:[0-9a-f]{64}$/;

/** A saved file written once under the identity it is named by. */
async function keepOnce(file, identity, readBytes) {
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true });
  const bytes = await readBytes(identity);
  if (makeHashCodeHexFromBytes(bytes) !== identity) refuse(`The bytes read for ${identity} are not that file.`);
  writeFileSync(file, bytes);
}

/**
 * One version of the piece opened for reading: its edit and the file-map entries the edit names read from the version, its saved
 * tables written under the version's own folder, and the stream addresses of the recordings it names. The player's preview and
 * the export's full-size render both start from this, so a version is read one way.
 */
export async function openVersion({ database, piece, ref, cache, filesCaller }, reads = { readHead, readSmall, readSmallFromStream, startStream, previewSegments }) {
  const label = readLabelFor(piece, filesCaller);
  const started = Date.now();
  const head = await reads.readHead({ database, piece, ref });
  const headRead = Date.now();
  // A small file is read from Files once, by its identity, and kept: every head that holds it (an edit changes a field, a grade
  // table not at all) reads it from the cache, so a new head costs only the files that are new.
  // The edit is read first (from the cache, or by itself from Files), then only the file-map entries it names are read from the
  // database, and the stream opens once for those and the two edits: the small ones are read through it as well as the sources.
  let stream = null;
  const readSmall = async identity => {
    const kept = join(cache, 'small', identity.replace(':', '-'));
    if (existsSync(kept)) return readFileSync(kept);
    const bytes = stream && reads.readSmallFromStream ? await reads.readSmallFromStream(identity, stream) : await reads.readSmall(identity);
    if (makeHashCodeHexFromBytes(bytes) !== identity) refuse(`The bytes read for ${identity} are not that file.`);
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, bytes);
    return bytes;
  };
  const dir = join(cache, 'heads', hexOf(head.head));
  const editFile = join(dir, 'edit.json');
  await keepOnce(editFile, head.editIdentity, readSmall);
  const edit = JSON.parse(readFileSync(editFile, 'utf8'));
  const names = [...allStrings(edit), ...tableNames(edit)];
  if (edit.video_overlays?.length === 1) names.push(CAPTION_REQUEST_PATH);
  head.files = head.readFiles ? await head.readFiles(names) : head.files ?? {};
  const held = [...new Set([head.editIdentity, head.parentEditIdentity, ...Object.values(head.files)].filter(value => typeof value === 'string' && IDENTITY.test(value)))];
  stream = held.length ? await reads.startStream(held, label) : null;
  const streamOpened = Date.now();
  let parentFile = null;
  if (head.parentEditIdentity) {
    parentFile = join(dir, 'parent-edit.json');
    await keepOnce(parentFile, head.parentEditIdentity, readSmall);
  }
  const root = join(dir, 'root');
  mkdirSync(root, { recursive: true });
  for (const name of tableNames(edit)) {
    const text = head.files[name];
    if (typeof text !== 'string') continue;
    const file = join(root, name);
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      if (IDENTITY.test(text)) {
        // A table is read from Files once by its identity and shared by every head that holds it.
        // Linked, not copied: every head that holds the table shares the one kept file (a head cost 8.3 MB of copies before).
        await readSmall(text);
        linkSync(join(cache, 'small', text.replace(':', '-')), file);
      } else writeFileSync(file, text);
    }
  }
  const tables = tableNames(edit);
  const remote = new Map();
  const wanted = [];
  for (const name of allStrings(edit)) {
    const held = head.files[name];
    if (typeof held === 'string' && IDENTITY.test(held) && !tables.has(name) && name !== EDIT_PATH) { wanted.push([name, held]); }
  }
  for (const [name, identity] of wanted) remote.set(name, { identity, url: stream.address(identity) });
  // A grade table is written under this head's own folder, so its path and time differ for every head; its recipe key follows its identity.
  for (const name of tables) { const held = head.files[name]; if (typeof held === 'string' && IDENTITY.test(held)) remote.set(name, { identity: held, url: null }); }
  const identity = head.files[CAPTION_REQUEST_PATH];
  const caption = IDENTITY.test(identity ?? '') ? { identity, read: () => readSmall(identity) } : null;
  const read = Date.now();
  return { started, head, headRead, streamOpened, read, stream, dir, editFile, edit, parentFile, root, remote, caption };
}

/**
 * Everything the page needs for one version of the piece: the version opened (openVersion), the preview made from the segment
 * cache, the dry-run diff against the parent, and the plan. `reads` are the readers (the defaults are the real ones; a test hands
 * in its own).
 */
export async function loadHead(request, reads = { readHead, readSmall, readSmallFromStream, startStream, previewSegments }) {
  const { cache } = request;
  const { started, head, headRead, streamOpened, read, stream, editFile, edit, parentFile, root, remote, caption } = await openVersion(request, reads);

  const preparing = Date.now();
  const prepared = await reads.previewSegments({ editFile, cache, out: null, root, parentFile, versionOut: null, remote });
  const resolveFile = pathResolver(editFile, root, remote);
  const preparedAt = Date.now();
  let operations = [];
  let dry = null;
  if (parentFile) {
    const parent = JSON.parse(readFileSync(parentFile, 'utf8'));
    const made = new Set(segmentKeys(previewEdit(edit, previewEncode), resolveFile).filter(item => existsSync(join(cache, cacheFileOf(item.key)))).map(item => item.key));
    dry = dryRunDiff(parent, edit, resolveFile, previewEncode, made);
    operations = dry.operations;
  }

  const diffed = Date.now();
  // The layer files the page draws over the picture: a remote one is read from the stream, a local one is served by id.
  const files = new Map();
  const localOnly = [];
  const layerAddress = new Map();
  let captionProxiesMade = 0;
  for (const item of mediaOf(edit, resolveFile)) {
    const overlay = (edit.video_overlays ?? []).find(row => row.source_path === item.name);
    const identity = resolveFile.identityOf(item.name);
    let served;
    if (item.path) {
      if (!identity) localOnly.push({ name: item.name });
      served = overlay ? playableOverlay(item.path, cache, identity) : { path: item.path, made: false };
    } else if (caption && overlay && edit.video_overlays.length === 1 && extname(item.name) === '.mov') {
      served = await savedCaptionPreview({ cache, caption, encode: edit.encode, overlay, draw: reads.drawCaption ?? drawCaptionOverlay });
    } else {
      localOnly.push({ name: item.name, missing: true });
      continue;
    }
    if (served.made) captionProxiesMade += 1;
    if (/^https?:\/\//.test(served.path)) layerAddress.set(item.name, served.path);
    else { const id = `${hexOf(head.head).slice(3, 11)}-${files.size}`; files.set(id, served.path); layerAddress.set(item.name, `/m/${id}`); }
  }
  const plan = playPlan(edit, name => layerAddress.get(name) ?? null, operations);
  for (const segment of edit.spine?.segments ?? []) {
    for (const name of [segment.source, ...(segment.sources ?? []).map(part => part.source)]) {
      if (typeof name === 'string' && name && !resolveFile.identityOf(name) && !localOnly.some(entry => entry.name === name)) localOnly.push({ name });
    }
  }
  const finished = Date.now();
  return {
    head: head.head,
    plan: {
      ...plan,
      piece: head.thing,
      ref: head.ref,
      head: head.head,
      edit_identity: head.editIdentity,
      generation: head.generation,
      parent: head.parent,
      operations,
      dry_run: dry ? { empty: dry.empty, rerender: dry.preview.rerender, reused: dry.preview.reused } : null,
      local_only: localOnly,
      prepared: { segments: prepared.segments, rendered: prepared.rendered.map(item => item.id), reused: prepared.segments_reused, flat_reused: prepared.flat_reused, bytes: prepared.bytes, mbps: prepared.mbps, rendered_seconds: prepared.rendered.map(item => [item.id, item.seconds]), steps_ms: prepared.timing_ms ?? null },
      timing_ms: { read_version_and_files: read - started, prepare_preview: finished - read, total: finished - started, steps: { read_head_row: headRead - started, open_stream: streamOpened - headRead, read_edit_and_tables: read - streamOpened, preview_segments: preparedAt - preparing, dry_run_diff: diffed - preparedAt, layers: finished - diffed } },
    },
    files,
    recipe: { edit, root, resolveFile, caption },
    preview: prepared.out,
    // The cache files this head plays from (its segments, sound, joined preview) and draws over the picture (caption proxies):
    // they are touched as played, and kept while a page holds the head.
    used: [...(prepared.files_used ?? []), ...[...files.values()].filter(path => path.startsWith(cache))],
    captionProxiesMade,
    stop: () => { if (!stream?.shared) stream?.stop(); },
  };
}

/**
 * The preview of one version of the piece, made from the segment cache and not served: the file a check measures when the cut
 * it is handed is a version {piece, ref, version} rather than an exported file (Brian, 9:32 PM CST Dec 9 2026: "like premiere
 * pro, for every edit I ... am not seeing a million different exported shit"; a file is made only by Export). It is the same
 * preview the page plays for that version, kept only in the cache under its recipe key, never handed in and never kept in
 * Files, and made again from the recipe when the cache has let it go. `ref` is a version id (or a ref name, read at its head).
 */
export async function previewOfVersion({ database, piece, ref, cache, filesCaller }, reads) {
  mkdirSync(cache, { recursive: true });
  const state = await loadHead({ database, piece, ref, cache, filesCaller }, reads);
  try {
    touchPlayed(state.used);
    const bytes = readFileSync(state.preview);
    const identity = makeHashCodeHexFromBytes(bytes);
    // What made this file is recorded by the tool that makes it: the preview's own record names the version it plays (its recipe),
    // the version's saved edit it was read from, and these exact bytes, so a check that measures it reads the version from the record.
    recordMadeFrom(state.preview, {
      tool: 'tool:play-an-edit-from-its-recipe', recipe: state.head, inputs: [{ identity: state.plan.edit_identity }], output: identity,
      piece: state.plan.piece, ref: state.plan.ref, version: state.head,
    });
    // The version's own parts a check reads beside the picture: its saved edit, and the cutter's timeline of that edit (each spine segment's
    // start and length in the cut, as the preview was joined), written beside the preview by the recipe key it is kept under.
    const edit = `${state.preview}.edit.json`, timeline = `${state.preview}.timeline.json`;
    writeFileSync(edit, `${JSON.stringify(state.recipe.edit)}\n`);
    writeFileSync(timeline, `${JSON.stringify({ segments: state.plan.segments.map(item => ({ seg: item.id, kind: item.kind, start: item.start, dur: item.seconds })) })}\n`);
    // The geometry of every clip and the cut's timed words, made from this version's recipe (version-parts.mjs): a part that cannot be made
    // is named with its reason and left out, never made up, so the check that needs it reports it not run in those words.
    const geometry = `${state.preview}.geometry.json`, words = `${state.preview}.words.json`, parts = { edit, timeline }, partsNotMade = {};
    // Where each file the edit names is read from, the recipe's own resolution, so a check that reads a source itself (comparison-sync reads
    // each cell in its source window) reads the bytes this preview was made from: its path on this computer, or for a file Files holds its
    // identity ({identity}). Never the stream address: that stream belongs to this process and closes with it (Dec 11 2026, the forehand
    // short's crop-opening was named http://127.0.0.1:56006/... and the checks that ran after could not read it).
    try {
      const where = ([name, path]) => [name, /^https?:\/\//.test(path) ? { identity: state.recipe.resolveFile.identityOf?.(name) ?? null } : path];
      writeFileSync(`${state.preview}.files.json`, `${JSON.stringify(Object.fromEntries(namedFiles(state.recipe.edit, state.recipe.resolveFile).map(where)))}\n`);
    } catch (error) { partsNotMade.files = String(error.message ?? error).slice(0, 400); }
    for (const [name, file, make] of [['geometry', geometry, () => geometryOfEdit(state.recipe.edit, state.recipe.resolveFile, geometry)],
      ['words', words, () => wordsOfEdit(state.preview, words)]]) {
      try { make(); parts[name] = file; } catch (error) { partsNotMade[name] = String(error.message ?? error).slice(0, 400); }
    }
    // the caption layer's own recipe, as the version holds it (caption-request.json), is read before any path on disk
    let versionRequest = null;
    if (state.recipe.caption) { try { versionRequest = JSON.parse((await state.recipe.caption.read()).toString('utf8')); } catch { versionRequest = null; } }
    Object.assign(parts, overlayOfEdit(state.recipe.edit, `${state.preview}.overlay-spec.json`, undefined, versionRequest));
    return {
      parts, parts_not_made: partsNotMade,
      preview: state.preview, identity, bytes: bytes.length,
      piece: state.plan.piece, ref: state.plan.ref, version: state.head, generation: state.plan.generation,
      seconds: Math.round(state.plan.seconds * 1000) / 1000, local_only: state.plan.local_only, prepared: state.plan.prepared,
      timing_ms: state.plan.timing_ms,
    };
  } finally { state.stop(); }
}

export async function startPlayer({ database, piece, ref = 'main', cache, port = 0, budgetBytes = null, filesCaller }, reads) {
  mkdirSync(cache, { recursive: true });
  // A head's own folder (its edit, its parent edit, links to its grade tables) is made again by its next load, so none is kept
  // across a start; the heavy files (segments, sounds, joined previews) stay under the budget below.
  rmSync(join(cache, 'heads'), { recursive: true, force: true });
  // One Files stream for the player: the first head opens it, every later head names its new recordings to it, so a head no longer
  // pays to start a stream (2 to 9 s) and the recordings the pages already read stay served.
  let streaming = Promise.resolve(null);
  const streamOf = (identities, label) => {
    streaming = streaming.catch(() => null).then(async have => {
      if (have && (have.alive?.() ?? true)) { have.admit?.(identities); return have; }
      return (reads?.startStream ?? startStream)(identities, label);
    });
    return streaming.then(open => ({ address: open.address, stop() {}, shared: true }));
  };
  const readers = { readHead, readSmall, readSmallFromStream, previewSegments, ...(reads ?? {}), startStream: streamOf };
  const loadOne = (name, version = null) => loadTracked({ database, piece, ref: version ?? name, cache, filesCaller }, readers);
  let loading = 0;
  const lineFiles = () => new Set([...lines.values()].flatMap(line => line.state?.used ?? []));
  /** Load a head, touch what it plays from, and, when nothing else is loading, bring the cache back inside its budget. */
  async function loadTracked(request, readers) {
    // Making room comes first. When it cannot (the files pages are playing are over the budget by themselves), a new head,
    // which would write more into the cache, is refused, and the reason is what the caller reads back.
    if (budgetBytes !== null && loading === 0) {
      const room = evictToBudget({ folder: cache, budgetBytes, protect: lineFiles() });
      if (!room.met) {
        throw new Error(`The preview cache ${cache} holds ${(room.after / 1e6).toFixed(1)} MB that open pages are playing, over its ${(budgetBytes / 1e6).toFixed(0)} MB budget, so a new head is refused. Close a page or raise the budget (scratch-roots work_place.caches).`);
      }
    }
    loading += 1;
    // The files of the head just loaded are kept too: no line holds it yet when the eviction below runs.
    let loaded = [];
    try {
      const state = await loadHead(request, readers);
      loaded = state.used;
      touchPlayed(state.used);
      return state;
    } finally {
      loading -= 1;
      if (loading === 0 && budgetBytes !== null) {
        const kept = new Set([...lineFiles(), ...loaded]);
        const result = evictToBudget({ folder: cache, budgetBytes, protect: kept });
        if (result.evicted.length) process.stderr.write(`cache ${(result.before / 1e6).toFixed(1)} MB over ${(budgetBytes / 1e6).toFixed(0)} MB: removed ${result.evicted.length} least recently played files, now ${(result.after / 1e6).toFixed(1)} MB\n`);
      }
    }
  }
  const page = readFileSync(join(HERE, 'player.html'));
  // One line for each ref the pages ask for: its state, the pages watching it, and the move being made (one at a time; a move
  // asked for while one runs is made after it).
  const lines = new Map();
  const lineOf = name => {
    if (!lines.has(name)) lines.set(name, { state: null, loading: null, watchers: new Set(), working: null, again: null });
    return lines.get(name);
  };
  const refOf = url => url.searchParams.get('ref') || ref;
  const landed = line => ({ ref: line.state.plan.ref, head: line.state.head, generation: line.state.plan.generation, parent: line.state.plan.parent, operations: line.state.plan.operations, prepared: line.state.plan.prepared, timing_ms: line.state.plan.timing_ms, at: new Date().toISOString() });
  const tell = (line, event, data) => { for (const response of line.watchers) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };

  /** The state of a ref, made the first time it is asked for. */
  async function stateOf(name) {
    const line = lineOf(name);
    if (!line.state) {
      line.loading ??= loadOne(name).then(next => { line.state = next; return next; }).finally(() => { line.loading = null; });
      await line.loading;
    }
    return line.state;
  }

  /** Move a ref to the head it is at now (or the version named), once at a time. */
  async function follow(name, version) {
    const line = lineOf(name);
    await stateOf(name);
    if (line.working) { line.again = version ?? null; return line.working; }
    line.working = (async () => {
      try {
        const next = await loadOne(name, version);
        if (next.head === line.state.head) { next.stop(); return { moved: false, ref: name, head: line.state.head }; }
        const old = line.state;
        line.state = next;
        tell(line, 'head', landed(line));
        old.stop();
        return { moved: true, ref: name, head: next.head };
      } finally {
        line.working = null;
        if (line.again !== null) { const queued = line.again; line.again = null; follow(name, queued).catch(() => {}); }
      }
    })();
    return line.working;
  }

  const fileFor = id => { for (const line of lines.values()) if (line.state?.files.has(id)) return line.state.files.get(id); return null; };
  const first = await stateOf(ref);

  // Hear each ref move as the owner's trigger records it (NOTIFY row_changes, payload the row's position), so an open page swaps
  // within moments with no workflow hop and no polling. A real run listens by default; a test hands in `listen` and `ask`.
  const hearing = reads === undefined ? { listen: listenForRows, ask: askDatabase } : { listen: reads.listen, ask: reads.ask };
  const ask = hearing.ask ?? askDatabase;
  const exporter = reads?.exporter ?? workflowExporter({ database, piece });
  let heard = 0;
  const OUT_OF_ORDER_WINDOW = 64;
  // What a page can choose to play. The lines (refs) are read once and kept until a ref of the piece moves, which is the only
  // thing that changes them; a line's versions are its head's ancestry, and a version's ancestry never changes, so each is
  // kept by its head. Nothing is read again per page view.
  let linesRead = null;
  const versionsOfHead = new Map();
  const VERSION_CHOICES = 80;
  const readLines = () => (linesRead ??= ask(database, "select h.ref, h.head, v.generation, v.note->>'editorial_version' as label from ref_heads h join versions v on v.id = h.head and v.thing = h.thing where h.thing = $1 order by (h.ref = 'main') desc, h.ref", [`project_folder:${piece}`]).catch(error => { linesRead = null; throw error; }));
  const readLineVersions = head => {
    if (!versionsOfHead.has(head)) {
      versionsOfHead.set(head, ask(database, "with recursive line as (select v.id, v.generation, v.parents, v.note, v.made_by, v.made_at from versions v where v.thing = $1 and v.id = $2 union select p.id, p.generation, p.parents, p.note, p.made_by, p.made_at from versions p join line l on p.id = any(l.parents) where p.thing = $1) select id, generation, note->>'editorial_version' as label, made_by, made_at from line order by made_at desc limit " + VERSION_CHOICES, [`project_folder:${piece}`, head]).catch(error => { versionsOfHead.delete(head); throw error; }));
      if (versionsOfHead.size > 64) versionsOfHead.delete(versionsOfHead.keys().next().value);
    }
    return versionsOfHead.get(head);
  };
  /** A ref of the piece moved or was made: the lines are read again on the next ask, and every open page is told. */
  const linesChanged = () => {
    linesRead = null;
    for (const line of lines.values()) tell(line, 'choices', { at: new Date().toISOString() });
  };
  /** Every open line is read once: what moved while nothing was listening is found now. */
  const catchUp = async () => {
    linesChanged();
    const top = Number((await hearing.ask(database, 'select coalesce(max(position), 0) as top from row_changes', []))[0]?.top ?? 0);
    heard = Math.max(heard, top);
    await Promise.all([...lines.keys()].map(name => follow(name, null)));
  };
  /** A change was recorded: the refs of this piece that moved in it are followed. Rows commit out of order, so a short window
   *  before the last position is read again; a ref whose head did not change moves nothing. */
  const changed = async position => {
    const rows = await hearing.ask(database,
      "select position, after->>'key' as ref from row_changes where position > $1 and table_name = 'statements' and after->>'place' = 'refs' and after->>'source' like $2 order by position",
      [Math.max(0, Math.min(heard, position) - OUT_OF_ORDER_WINDOW), `ref:project_folder:${piece}#%`]);
    heard = Math.max(heard, position, ...rows.map(row => Number(row.position)));
    if (rows.length > 0) linesChanged();
    await Promise.all([...new Set(rows.map(row => row.ref))].filter(name => lines.has(name)).map(name => follow(name, null)));
  };
  const listener = hearing.listen
    ? hearing.listen({ database, onOpen: catchUp, onNotify: changed, onTrouble: error => process.stderr.write(`${error.message}\n`) })
    : null;

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    try {
      if (url.pathname === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(page);
      } else if (url.pathname === '/plan.json') {
        const state = await stateOf(refOf(url));
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(state.plan));
      } else if (url.pathname === '/versions.json') {
        // What a person can choose to play: every line (ref) of the piece, and the versions of the line the page is on
        // (a ref name, or a version id whose own history is listed), newest first.
        const refs = await readLines();
        const shown = refOf(url);
        const head = /^1f:[0-9a-f]{64}$/.test(shown) ? shown : refs.find(line => line.ref === shown)?.head ?? null;
        const versions = head === null ? [] : await readLineVersions(head);
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify({ refs, line: shown, versions }));
      } else if (url.pathname === '/export' && request.method === 'POST') {
        // Export is the accept workflow, started for this piece and the version the page shows; this server renders nothing.
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) { response.writeHead(403); response.end(); return; }
        const started = await exporter.start({ database, piece, ref: refOf(url) });
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(started));
      } else if (url.pathname === '/export.json') {
        const run = url.searchParams.get('run') ?? '';
        if (!/^[0-9]+-[0-9]+-[A-Za-z0-9_.-]+$/.test(run)) { response.writeHead(400, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: 'run is the id of an export run' })); return; }
        const status = await exporter.status(run);
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(status));
      } else if (url.pathname === '/events') {
        const line = lineOf(refOf(url));
        await stateOf(refOf(url));
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        response.write(`event: head\ndata: ${JSON.stringify(landed(line))}\n\n`);
        line.watchers.add(response);
        request.on('close', () => line.watchers.delete(response));
      } else if (url.pathname === '/head' && request.method === 'POST') {
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) { response.writeHead(403); response.end(); return; }
        let body = '';
        for await (const chunk of request) body += chunk;
        let asked = {};
        try { asked = body ? JSON.parse(body) : {}; } catch { response.writeHead(400); response.end(JSON.stringify({ error: 'The body is JSON: {"ref": "main", "head": "1f:..."} or nothing.' })); return; }
        const done = await follow(asked.ref ?? refOf(url), asked.head ?? null);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(done));
      } else if (url.pathname === '/preview.mp4') {
        const shown = await stateOf(refOf(url));
        touchPlayed([shown.preview]);
        sendFile(request, response, shown.preview);
      } else if (/^\/m\/[0-9a-f]{8}-\d+$/.test(url.pathname) && fileFor(url.pathname.slice(3))) {
        sendFile(request, response, fileFor(url.pathname.slice(3)));
      } else {
        response.writeHead(404);
        response.end();
      }
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  server.on('close', () => { listener?.stop(); streaming.then(open => open?.stop(), () => {}); });
  return new Promise(done => server.listen(port, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}/`, state: first, follow })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Map();
  for (let at = 2; at < process.argv.length; at += 2) args.set(process.argv[at].replace(/^--/, ''), process.argv[at + 1]);
  try {
    for (const name of ['piece', 'database', 'cache']) if (!args.get(name)) refuse('usage: play-an-edit.mjs --piece PIECE --database DB --cache DIR [--ref main|VERSION_ID] [--port N] [--budget-mb N] [--serve false]');
    const serve = args.get('serve') ?? 'true';
    const filesCaller = args.get('files-caller');
    if (!['true', 'false'].includes(serve)) refuse('--serve is true (the player, the default) or false (make the version\'s preview, answer its file and stop).');
    if (serve === 'false') {
      const made = await previewOfVersion({ database: args.get('database'), piece: args.get('piece'), ref: args.get('ref') ?? 'main', cache: resolve(args.get('cache')), filesCaller });
      process.stdout.write(`${JSON.stringify({ result: made })}\n`);
      process.exit(0);
    }
    const budget = args.get('budget-mb');
    if (budget !== undefined && !(Number(budget) >= 0)) refuse('--budget-mb is a number of megabytes, 0 or more.');
    const database = args.get('database'), piece = args.get('piece');
    const ref = args.get('ref') ?? 'main', cache = resolve(args.get('cache'));
    const { url, state, server } = await startPlayer({ database, piece, ref, cache, port: Number(args.get('port') ?? 0), budgetBytes: budget === undefined ? null : Number(budget) * 1e6, filesCaller });
    if (ref === 'main' && cache.endsWith(`/${piece}/preview-cache`)) {
      const registration = join(cache, 'player.json');
      const pending = `${registration}.${process.pid}`;
      try {
        writeFileSync(pending, JSON.stringify({ url, piece: state.plan.piece, database }));
        renameSync(pending, registration);
      } catch (error) {
        rmSync(pending, { force: true });
        server.close();
        throw error;
      }
    }
    process.stdout.write(`${JSON.stringify({ result: { url, piece: state.plan.piece, ref: state.plan.ref, head: state.head, generation: state.plan.generation, segments: state.plan.segments.length, seconds: Math.round(state.plan.seconds * 1000) / 1000, prepared: state.plan.prepared, local_only: state.plan.local_only, caption_proxies_made: state.captionProxiesMade, timing_ms: state.plan.timing_ms } })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    process.exit(1);
  }
}
