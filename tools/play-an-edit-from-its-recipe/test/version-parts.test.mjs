import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compositeOfVersion, overlayOfEdit, wordsOfEdit } from '../do-work/version-parts.mjs';
import { servedFileOf } from '../do-work/play-an-edit.mjs';

const hearing = words => (source, out) => writeFileSync(out, JSON.stringify({ source, words: words.map(([text, start, end]) => ({ text, start, end, start_heard: start })) }));

test('the cut\'s words are every word heard in the rendered cut, in cut seconds, whoever says them', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const out = join(folder, 'cut.words.json');
  const made = wordsOfEdit('/cut.mp4', out, hearing([['So', 0.2, 0.4], ['then', 0.5, 0.8]]));
  assert.deepEqual(made.words, [{ text: 'So', start: 0.2, end: 0.4 }, { text: 'then', start: 0.5, end: 0.8 }], 'a word of the person\'s own voice is kept as heard');
  assert.equal(made.by, 'the edit');
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')).words, made.words);
  assert.equal(existsSync(`${out}.heard.json`), false, 'the timer\'s own file is not left beside it');
});

test('a words file made by another rule is made again, never read as this cut\'s', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const out = join(folder, 'cut.words.json');
  writeFileSync(out, JSON.stringify({ words: [{ text: 'old', start: 0, end: 1 }], by: 'the edit', derived_by: 'an older rule' }));
  assert.deepEqual(wordsOfEdit('/cut.mp4', out, hearing([['x', 2, 2.3]])).words.map(word => word.text), ['x']);
});

const layerFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const drawn = join(folder, 'overlay-0', 'drawn');
  mkdirSync(drawn, { recursive: true });
  return { folder, drawn, edit: { video_overlays: [{ source_path: join(drawn, 'overlay.mov'), start: 0 }] } };
};

test('the layer the edit names is handed with its timeline and the spec of the request that drew it, only when that request names its folder', () => {
  const { folder, drawn, edit } = layerFolder();
  writeFileSync(join(drawn, 'overlay.mov'), 'x');
  writeFileSync(join(drawn, 'timeline.json'), '[]');
  const spec = { events: [{ type: 'boxed_words' }] };
  writeFileSync(join(folder, 'overlay-0', 'overlay-request.json'), JSON.stringify({ out: drawn, spec }));
  const made = overlayOfEdit(edit, join(folder, 'v.overlay-spec.json'));
  assert.equal(made.overlay, join(drawn, 'overlay.mov'));
  assert.equal(made.overlay_timeline, join(drawn, 'timeline.json'));
  assert.deepEqual(JSON.parse(readFileSync(made.overlay_spec, 'utf8')), spec);
  assert.ok(existsSync(join(folder, 'v.overlay-request.json')), 'the request is kept with the preview, so the layer can be drawn again');
  assert.match(overlayOfEdit({ video_overlays: [{ source_path: 'assets/held.mov' }] }, join(folder, 'w.overlay-spec.json')).overlay_not_made,
    /assets\/held.mov is named by a Files name and the version holds no caption request/, 'a layer the checks cannot see is named, never skipped');
});

// a version's caption request as the keeper saves it: drawn into a folder named caption-layer, for a 1080x1920 cut of 2 s at 30 fps
const ENCODE = { width: 1080, height: 1920, fps: '30/1' };
const savedRequest = (duration_s = 2) => ({ settings: { look: 'x' }, out: '/run/scratch/caption-layer',
  spec: { canvas: [1080, 1920], duration_s, events: [{ type: 'boxed_words', out: duration_s }] } });
const captionEdit = (...more) => ({ encode: ENCODE, video_overlays: [{ source_path: 'caption-layer/overlay.mov', start: 0, end: 2 }, ...more] });

test('a caption layer named by a Files name is drawn from the version\'s caption request beside the preview, so the checks measure it', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const saved = savedRequest();
  const geometry = { frame: { width: 1080, height: 1920 }, clips: [] };
  let asked = null;
  const made = overlayOfEdit(captionEdit(), join(folder, 'v.overlay-spec.json'), req => {
    asked = req; writeFileSync(join(req.out, 'overlay.mov'), 'c'); writeFileSync(join(req.out, 'timeline.json'), '{}');
  }, saved, geometry);
  const drawn = join(folder, 'v.overlay-drawn');
  assert.equal(asked.out, drawn);
  assert.deepEqual(asked.spec, { ...saved.spec, geometry, geometry_at_s: 0 });
  assert.deepEqual(JSON.parse(readFileSync(made.overlay_spec, 'utf8')), asked.spec, 'the checks read the spec the layer was drawn with, its geometry too');
  assert.deepEqual([made.overlay, made.overlay_timeline, made.overlay_drawn_again], [join(drawn, 'overlay.mov'), join(drawn, 'timeline.json'), true]);
});

test('the caption layer is the one its request draws, whatever graphic is laid beside it, before or after it', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  const ring = { source_path: 'assets/kept/dec04-arm-start-ring-overlay.mov', start: 0, end: 2 };
  for (const [name, edit] of [['after', captionEdit(ring)], ['before', { encode: ENCODE, video_overlays: [ring, ...captionEdit().video_overlays] }]]) {
    let asked = null;
    const made = overlayOfEdit(edit, join(folder, `${name}.overlay-spec.json`), req => { asked = req; writeFileSync(join(req.out, 'overlay.mov'), 'c'); }, savedRequest());
    assert.equal(asked.out, join(folder, `${name}.overlay-drawn`), `${name}: the captions are drawn`);
    assert.equal(made.overlay, join(folder, `${name}.overlay-drawn`, 'overlay.mov'));
  }
  // a request that draws a layer the edit places nowhere is not what the version shows: the layer the edit places is measured, at its span
  const placed = join(folder, 'ring.mov');
  writeFileSync(placed, 'r');
  const shown = overlayOfEdit({ encode: ENCODE, video_overlays: [ring] }, join(folder, 'none.overlay-spec.json'), () => assert.fail('nothing to draw'), savedRequest(),
    null, name => (name === ring.source_path ? placed : null));
  assert.deepEqual(shown, { overlay: placed, overlay_span: { start: 0, end: 2 } });
  const gone = overlayOfEdit({ encode: ENCODE, video_overlays: [ring] }, join(folder, 'gone.overlay-spec.json'), () => assert.fail('nothing to draw'), savedRequest(),
    null, () => join(folder, 'not-here.mov'));
  assert.match(gone.overlay_not_made, /is placed by the edit and is not on this computer/);
});

test('a layer the edit places to start after it ends is captions never shown, a failure named at gather, never a layer drawn or skipped', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  // version 1f:af532c83 (Dec 17 2026): its captions placed from 20.833333 s to 18.5 s, while its request drew caption-layer/overlay.mov
  const backwards = { source_path: 'assets/kept/dec04-inside-out-captions-centred.mov', start: 20.833333, end: 18.5 };
  const alone = overlayOfEdit({ encode: ENCODE, video_overlays: [backwards] }, join(folder, 'v.overlay-spec.json'), () => assert.fail('never drawn'), savedRequest(), null, () => assert.fail('never read'));
  assert.match(alone.overlay_not_made, /^captions never shown: assets\/kept\/dec04-inside-out-captions-centred\.mov is placed from 20\.833333 s to 18\.5 s$/);
  assert.deepEqual(alone.overlay_never_shown, [backwards]);
  assert.equal(alone.overlay, undefined);
  // the layers the version does show are still measured beside the named failure (version 1f:c3d71460: its hook words at 0 s)
  const hook = { source_path: 'assets/kept/voiced-kinetic-hook.mov', start: 0 };
  const hookFile = join(folder, 'hook.mov');
  writeFileSync(hookFile, 'h');
  const beside = overlayOfEdit({ encode: ENCODE, video_overlays: [backwards, hook] }, join(folder, 'w.overlay-spec.json'), () => assert.fail('never drawn'), savedRequest(),
    null, name => (name === hook.source_path ? hookFile : assert.fail(`never read ${name}`)));
  assert.equal(beside.overlay, hookFile);
  assert.deepEqual(beside.overlay_never_shown, [backwards]);
  assert.match(beside.overlay_never_shown_why, /^captions never shown: /);
  assert.equal(beside.overlay_not_made, undefined);
});

test('a caption request a little longer than its layer is fitted to it; one longer by more than a frame a second is named not made', () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-parts-'));
  let asked = null;
  // inside-out, Dec 11 2026: the request said 19 s for an 18.5 s layer (0.5 s, under the 0.617 s one frame a second allows at 30 fps)
  const edit = { encode: ENCODE, video_overlays: [{ source_path: 'caption-layer/overlay.mov', start: 0, end: 18.5 }] };
  overlayOfEdit(edit, join(folder, 'a.overlay-spec.json'), req => { asked = req; writeFileSync(join(req.out, 'overlay.mov'), 'c'); }, savedRequest(19));
  assert.equal(asked.spec.duration_s, 18.5);
  assert.equal(asked.spec.events[0].out, 18.5, 'each caption ends inside the layer');
  const far = overlayOfEdit(edit, join(folder, 'b.overlay-spec.json'), () => assert.fail('not drawn'), savedRequest(20));
  assert.match(far.overlay_not_made, /lasts 20 s, its layer 18.5 s: more than one frame per second/);
});

test('a layer whose file is gone is drawn again from the request kept with the preview', () => {
  const { folder, drawn, edit } = layerFolder();
  const request = { out: drawn, spec: { events: [{ type: 'boxed_words' }] } };
  writeFileSync(join(folder, 'v.overlay-request.json'), JSON.stringify(request));
  let asked = null;
  const made = overlayOfEdit(edit, join(folder, 'v.overlay-spec.json'), req => { asked = req; writeFileSync(join(drawn, 'overlay.mov'), 'y'); });
  assert.deepEqual(asked, request);
  assert.equal(made.overlay, join(drawn, 'overlay.mov'));
  assert.equal(made.overlay_drawn_again, true);
});

test('a layer with no file and no kept request is named not made, with the reason, never skipped silently', () => {
  const { folder, edit } = layerFolder();
  const made = overlayOfEdit(edit, join(folder, 'v.overlay-spec.json'));
  assert.match(made.overlay_not_made, /no request that drew it is kept/);
  assert.equal(made.overlay, undefined);
});

test('the picture a check measures is the flat with every layer burned in, made once by its recipe identity and never written over', { timeout: 120000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-composite-'));
  const flat = join(folder, 'flat.mp4'), layer = join(folder, 'layer.webm');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=108x192:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', flat]);
  // a caption layer drawn at another size than the flat: a white box over its left half, clear elsewhere
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black@0.0:s=304x540:r=30:d=1,format=rgba[b];color=white:s=152x100:r=30:d=1,format=rgba[w];[b][w]overlay=0:200',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', layer]);
  const plan = { width: 1080, height: 1920, seconds: 2, overlays: [{ media: '/m/a', start: 0.5 }], images: [] };
  const identityOf = file => `1f:${readFileSync(file).length.toString(16).padStart(64, '0')}`;
  const out = join(folder, 'checks');
  const made = compositeOfVersion({ flat, flatIdentity: '1f:' + 'f'.repeat(64), plan, media: id => (id === '/m/a' ? layer : null), out, identityOf });
  assert.ok(made.file.startsWith(join(out, 'composite-1f-')));
  const pixel = (at, x, y) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', String(at), '-i', made.file, '-frames:v', '1', '-vf', `format=gray,crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])[0];
  assert.ok(pixel(1.0, 20, 88) > 200, 'the layer is burned in where it is drawn, scaled to the flat');
  assert.ok(pixel(1.0, 90, 88) < 40, 'and the picture shows elsewhere');
  assert.ok(pixel(0.2, 20, 88) < 40, 'before its start the layer is not there');
  const kept = statSync(made.file);
  const again = compositeOfVersion({ flat, flatIdentity: '1f:' + 'f'.repeat(64), plan, media: () => layer, out, identityOf });
  assert.equal(again.file, made.file);
  assert.equal(statSync(again.file).mtimeMs, kept.mtimeMs, 'never written over');
});

test('a version whose layer the player serves itself (m/<id>, the address the plan writes) is composited, and the older /m/<id> still resolves', { timeout: 120000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'version-served-layer-'));
  const flat = join(folder, 'flat.mp4'), layer = join(folder, 'layer.webm');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=108x192:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', flat]);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black@0.0:s=304x540:r=30:d=1,format=rgba[b];color=white:s=152x100:r=30:d=1,format=rgba[w];[b][w]overlay=0:200',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', layer]);
  const files = new Map([['abcd1234-0', layer]]);
  assert.equal(servedFileOf(files, 'm/abcd1234-0'), layer);
  assert.equal(servedFileOf(files, '/m/abcd1234-0'), layer);
  assert.equal(servedFileOf(files, 'm/ffff0000-9'), null);
  assert.equal(servedFileOf(files, 'https://files.example.test/x'), 'https://files.example.test/x');
  const plan = { width: 1080, height: 1920, seconds: 2, overlays: [{ media: 'm/abcd1234-0', start: 0.5 }], images: [] };
  const identityOf = file => `1f:${readFileSync(file).length.toString(16).padStart(64, '0')}`;
  const made = compositeOfVersion({ flat, flatIdentity: '1f:' + 'e'.repeat(64), plan, media: address => servedFileOf(files, address), out: join(folder, 'checks'), identityOf });
  const pixel = (at, x, y) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', String(at), '-i', made.file, '-frames:v', '1', '-vf', `format=gray,crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])[0];
  assert.ok(pixel(1.0, 20, 88) > 200, 'the served layer is burned in');
});

test('a computer without a face the caption recipe names draws the open-licence face its --faces map names, everywhere the recipe names it', async () => {
  const { withFaces } = await import('../do-work/play-an-edit.mjs');
  const settings = { look: { fonts: { display_bold: '/Library/Fonts/A-Mac-Face-Bold.otf', text_semibold: '/Library/Fonts/A-Mac-Face-Semibold.otf' } },
    recipe: { faces: ['/Library/Fonts/A-Mac-Face-Bold.otf', { file: '/Library/Fonts/A-Mac-Face-Semibold.otf', weight: 600 }] }, frame: [1080, 1920] };
  const faces = { '/Library/Fonts/A-Mac-Face-Bold.otf': '/usr/share/fonts/inter/Inter-Bold.otf', '/Library/Fonts/A-Mac-Face-Semibold.otf': '/usr/share/fonts/inter/Inter-SemiBold.otf' };
  const drawn = withFaces(settings, faces);
  assert.deepEqual(drawn.look.fonts, { display_bold: '/usr/share/fonts/inter/Inter-Bold.otf', text_semibold: '/usr/share/fonts/inter/Inter-SemiBold.otf' });
  assert.deepEqual(drawn.recipe.faces, ['/usr/share/fonts/inter/Inter-Bold.otf', { file: '/usr/share/fonts/inter/Inter-SemiBold.otf', weight: 600 }]);
  assert.deepEqual(drawn.frame, [1080, 1920]);
  assert.equal(settings.look.fonts.display_bold, '/Library/Fonts/A-Mac-Face-Bold.otf', 'the recipe itself is not changed');
  assert.equal(withFaces(settings, null), settings);
});
