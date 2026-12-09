/**
 * file: tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs
 *
 * PURPOSE: Show a person an iteration of an edit without exporting a video. This serves one page that reads the edit
 * (edit.json). The picture and the narration are one joined 540p preview built from the segment cache (preview-segments.mjs):
 * only the segments whose recipe changed are rendered, the rest are reused, and the join is stream copy. The page plays that
 * one file, so the picture and the sound share one clock and a seek moves both. The captions and labels are drawn over it
 * from their own layers. A reload re-reads the edit.
 *
 * NON-NEGOTIABLE INVARIANTS:
 * 1. No full video is exported: the only video bytes written are the changed segments (540p, kept by recipe key), the joined
 *    preview (stream copy, kept by key) and a small proxy of a caption layer a browser cannot play (a ProRes alpha .mov becomes
 *    a VP9 alpha .webm, once, named by the layer's size and time).
 * 2. The grade is the real one: each segment is rendered by video-compose with the edit's own grade.
 * 3. Only the preview and the layer files the edit names are served, each by an id; no path from a request is ever opened.
 *
 * Usage: node play-an-edit.mjs --edit EDIT.json --cache DIR [--root DIR] [--parent PARENT_EDIT.json] [--port N]
 * Output (stdout, first line): {"result": {"url": "http://127.0.0.1:PORT/", ...}}; the server then runs until stopped.
 */
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewEncode } from '../../media-composition/do-work/render-an-edit.mjs';
import { previewSegments } from './preview-segments.mjs';
import { diffEdits, mediaOf, pathResolver, playPlan, previewEdit } from './recipe.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TYPES = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

const refuse = message => { throw new Error(message); };

/** A caption layer a browser cannot play (ProRes with alpha) as a VP9 alpha proxy, made once per layer size and time. */
function playableOverlay(path, proxies) {
  if (extname(path).toLowerCase() !== '.mov') return { path, made: false };
  const stat = statSync(path);
  const proxy = join(proxies, `overlay-${stat.size}-${Math.round(stat.mtimeMs)}.webm`);
  if (existsSync(proxy)) return { path: proxy, made: false };
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', path, '-an', '-vf', 'scale=540:-2', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '38', '-auto-alt-ref', '0', '-row-mt', '1', '-deadline', 'realtime', '-cpu-used', '8', proxy]);
  return { path: proxy, made: true };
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

/** Build everything the page needs from the edit: the preview, the plan and the id of every layer file it may fetch. */
export async function loadPlayer({ editFile, root, cache, parentFile }) {
  const edit = JSON.parse(readFileSync(editFile, 'utf8'));
  const resolveFile = pathResolver(editFile, root);
  const files = new Map();
  const missing = [];
  const ids = new Map();
  let captionProxiesMade = 0;
  for (const item of mediaOf(edit, resolveFile)) {
    if (!item.path) { missing.push(item.name); continue; }
    const isCaptionLayer = (edit.video_overlays ?? []).some(row => row.source_path === item.name);
    const served = isCaptionLayer ? playableOverlay(item.path, cache) : { path: item.path, made: false };
    if (served.made) captionProxiesMade += 1;
    ids.set(item.name, `m${ids.size}`);
    files.set(ids.get(item.name), served.path);
  }
  const prepared = await previewSegments({ editFile, cache, out: null, root, parentFile, versionOut: null });
  const diff = prepared.version?.operations ?? (parentFile ? diffEdits(previewEdit(JSON.parse(readFileSync(parentFile, 'utf8')), previewEncode), previewEdit(edit, previewEncode), resolveFile) : []);
  const plan = playPlan(edit, name => ids.get(name) ?? null, diff);
  return {
    plan: { ...plan, missing, diff, edit: resolve(editFile), parent: parentFile ? resolve(parentFile) : null, prepared: { segments: prepared.segments, rendered: prepared.rendered.map(item => item.id), reused: prepared.segments_reused, flat_reused: prepared.flat_reused, seconds: prepared.render_seconds, bytes: prepared.bytes, mbps: prepared.mbps } },
    files,
    preview: prepared.out,
    captionProxiesMade,
  };
}

export async function startPlayer({ editFile, root, cache, parentFile, port = 0 }) {
  mkdirSync(cache, { recursive: true });
  const page = readFileSync(join(HERE, 'player.html'));
  let state = null;
  let loading = null;
  let loadedFor = '';
  const current = () => {
    const stamp = [editFile, parentFile].filter(Boolean).map(file => `${statSync(file).mtimeMs}:${statSync(file).size}`).join('|');
    if (stamp !== loadedFor || !loading) {
      loadedFor = stamp;
      loading = loadPlayer({ editFile, root, cache, parentFile }).then(next => { state = next; return next; });
      loading.catch(() => { loading = null; });
    }
    return loading;
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    try {
      if (url.pathname === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(page);
      } else if (url.pathname === '/plan.json') {
        const ready = await current();
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(ready.plan));
      } else if (url.pathname === '/preview.mp4' && state) {
        sendFile(request, response, state.preview);
      } else if (/^\/m\/m\d+$/.test(url.pathname) && state?.files.has(url.pathname.slice(3))) {
        sendFile(request, response, state.files.get(url.pathname.slice(3)));
      } else {
        response.writeHead(404);
        response.end();
      }
    } catch (error) {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  const first = await current();
  return new Promise(done => server.listen(port, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}/`, state: first })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Map();
  for (let at = 2; at < process.argv.length; at += 2) args.set(process.argv[at].replace(/^--/, ''), process.argv[at + 1]);
  try {
    for (const name of ['edit', 'cache']) if (!args.get(name)) refuse('usage: play-an-edit.mjs --edit EDIT.json --cache DIR [--root DIR] [--parent PARENT_EDIT.json] [--port N]');
    const editFile = resolve(args.get('edit'));
    const { url, state } = await startPlayer({
      editFile,
      root: resolve(args.get('root') ?? dirname(dirname(editFile))),
      cache: resolve(args.get('cache')),
      parentFile: args.get('parent') ? resolve(args.get('parent')) : null,
      port: Number(args.get('port') ?? 0),
    });
    process.stdout.write(`${JSON.stringify({ result: { url, segments: state.plan.segments.length, seconds: Math.round(state.plan.seconds * 1000) / 1000, prepared: state.plan.prepared, caption_proxies_made: state.captionProxiesMade, missing: state.plan.missing } })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    process.exit(1);
  }
}
