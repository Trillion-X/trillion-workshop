import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cutsOf, withAbsoluteSources } from '../edit-cuts.mjs';
import { exportEditList } from '../export-edit-list.mjs';
import { exportTimeline } from '../export-editor-timeline.mjs';

const CLI = new URL('../export-editor-timeline.mjs', import.meta.url).pathname;
const identity = `1f:${'ab'.repeat(32)}`;
const edit = () => ({
  encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: {
    segments: [
      { id: 'stack', kind: 'split', layout: 'v', duration: 3, frames: 90, speed: 0.5, muted: true, sources: [{ source: '/Volumes/Disk A/clip one.mp4', identity, in: 1, out: 2.5 }, { source: 'assets/two.mp4', in: 0.4, out: 1.9 }] },
      { id: 'after', kind: 'clip', source: 'assets/two.mp4', in: 1.9, out: 3.9666667, frames: 62, muted: true },
      { id: 'last', kind: 'clip', source: 'assets/three.mp4', in: 0, out: 2.1, frames: 63 },
    ],
  },
  audio_graph: { narration: [{ artifact: 'voice/hook.wav', start: 0, name: 'the hook' }] },
});

test('cutsOf places every segment on one timeline by frames, with no drift and no gap', () => {
  const timeline = cutsOf(edit());
  assert.deepEqual(timeline.cuts.map(cut => [cut.id, cut.start_frame, cut.end_frame, cut.start, cut.end]), [['stack', 0, 90, 0, 3], ['after', 90, 152, 3, 5.066667], ['last', 152, 215, 5.066667, 7.166667]]);
  assert.equal(timeline.frames, 215);
  assert.deepEqual(timeline.cuts[0].sources.map(item => item.in), [1, 0.4]);
});

test('edl_json holds every cut with its source names and identity, and no path unless asked', () => {
  const { text, support } = exportEditList({ title: 'Short', edl: edit(), format: 'edl_json' });
  const list = JSON.parse(text);
  assert.equal(support.cuts, 3);
  assert.deepEqual(list.cuts.map(cut => cut.id), ['stack', 'after', 'last']);
  assert.equal(list.frames, 215);
  assert.deepEqual(list.cuts[0].sources[0], { name: 'clip one.mp4', identity, in: 1, out: 2.5 });
  assert.equal(/Volumes|Disk A|assets\//.test(text), false);
  assert.equal(JSON.parse(exportEditList({ title: 'Short', edl: edit(), format: 'edl_json', withPaths: true }).text).cuts[0].sources[0].path, '/Volumes/Disk A/clip one.mp4');
});

test('otio parses and its first track carries the same cuts at the same frames; a split cell is on a track above', () => {
  const { text } = exportEditList({ title: 'Short', edl: edit(), format: 'otio' });
  const timeline = JSON.parse(text);
  assert.equal(timeline.OTIO_SCHEMA, 'Timeline.1');
  const [first, second] = timeline.tracks.children;
  let at = 0;
  const placed = first.children.map(item => { const row = [item.name, at, at + item.source_range.duration.value]; at += item.source_range.duration.value; return row; });
  assert.deepEqual(placed, [['stack', 0, 90], ['after', 90, 152], ['last', 152, 215]]);
  assert.deepEqual(second.children.map(item => [item.OTIO_SCHEMA, item.source_range.duration.value]), [['Clip.1', 90], ['Gap.1', 62], ['Gap.1', 63]]);
  assert.equal(first.children[0].effects[0].time_scalar, 0.5);
  assert.equal(first.children[0].source_range.start_time.value, 30);
  assert.equal(/Volumes|Disk A/.test(text), false);
});

test('xmeml puts a split cell on its own video track over the same frames and leaves a muted clip without sound', () => {
  const edl = withAbsoluteSources(edit(), '/work');
  const { text, result } = exportTimeline({ format: 'xmeml', title: 'Short', edl, sourceMetadata: { '/work/voice/hook.wav': { duration: 3, has_audio: true } } });
  assert.equal(result.sequence.duration_frames, 215);
  assert.deepEqual(result.limitations.filter(item => item.code.startsWith('split') || item.code.startsWith('retime')).map(item => item.code), ['split-layout-not-translated', 'retime-not-translated']);
    assert.deepEqual(text.match(/<clipitem id="audio-clip-[\d-]+"/g), ['<clipitem id="audio-clip-3"'], 'only the unmuted clip has source sound');
  const starts = [...text.matchAll(/<clipitem id="video-(clip-[\d-]+)">.*?<start>(\d+)<\/start><end>(\d+)<\/end>/gs)].map(match => [match[1], +match[2], +match[3]]);
  assert.deepEqual(starts, [['clip-1-1', 0, 90], ['clip-2', 90, 152], ['clip-3', 152, 215], ['clip-1-2', 0, 90]]);
});

test('withAbsoluteSources makes relative names absolute and leaves absolute ones and the input alone', () => {
  const input = edit();
  const out = withAbsoluteSources(input, '/work');
  assert.equal(out.spine.segments[0].sources[1].source, '/work/assets/two.mp4');
  assert.equal(out.spine.segments[0].sources[0].source, '/Volumes/Disk A/clip one.mp4');
  assert.equal(out.audio_graph.narration[0].artifact, '/work/voice/hook.wav');
  assert.equal(input.spine.segments[0].sources[1].source, 'assets/two.mp4');
});

test('the program writes one file for the chosen format and refuses an unknown one', () => {
  const folder = mkdtempSync(join(tmpdir(), 'export-'));
  const editFile = join(folder, 'edit.json');
  writeFileSync(editFile, JSON.stringify(edit()));
  const out = join(folder, 'edit.otio');
  const said = JSON.parse(execFileSync('node', [CLI, '--edit', editFile, '--root', folder, '--title', 'Short', '--format', 'otio', '--output', out], { encoding: 'utf8' }));
  assert.equal(said.result.format, 'otio');
  assert.equal(said.result.sequence.cuts, 3);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).tracks.children[0].children.length, 3);
  assert.throws(() => execFileSync('node', [CLI, '--edit', editFile, '--title', 'Short', '--format', 'fcpxml', '--output', out], { stdio: 'pipe' }), /Use one of the formats/);
});

const layered = () => ({
  encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [{ id: 'a', kind: 'clip', source: '/work/a.mp4', in: 0, out: 2, frames: 60, muted: true }, { id: 'b', kind: 'clip', source: '/work/b.mp4', in: 1, out: 4, frames: 90, muted: true }] },
  image_overlays: [{ image_path: '/work/mark.png', start: 0, end: 1, x: 10 }],
  video_overlays: [{ source_path: '/work/captions.mov', start: 0 }],
  audio_graph: {
    music_bed: { artifact: '/work/bed.wav', volume: 0.5 },
    narration: [{ artifact: '/work/voice.wav', start: 0.5, in: 0, out: 1, volume: 0.8 }, { artifact: '/work/room.wav', start: 3, in: 2, out: 2.5 }, { name: 'made later' }],
  },
});
const probed = { '/work/captions.mov': { duration: 9 }, '/work/bed.wav': { duration: 10 } };

test('otio carries every layer on its own track, at the frames the Premiere copy places it', () => {
  const edl = layered();
  const timeline = JSON.parse(exportEditList({ title: 'Layers', edl, format: 'otio', sourceMetadata: probed }).text);
  const rows = timeline.tracks.children.map(track => {
    let at = 0;
    const clips = [];
    for (const item of track.children) {
      const frames = item.source_range.duration.value;
      if (item.OTIO_SCHEMA === 'Clip.1') clips.push([item.name, at, at + frames, item.source_range.start_time.value]);
      at += frames;
    }
    return [track.name, track.kind, clips];
  });
  assert.deepEqual(rows.map(row => [row[0], row[1], row[2].length]), [['V1', 'Video', 2], ['V2', 'Video', 1], ['V3', 'Video', 1], ['A1', 'Audio', 1], ['A2', 'Audio', 1], ['A3', 'Audio', 1]]);
  const xmeml = exportTimeline({ format: 'xmeml', title: 'Layers', edl, sourceMetadata: probed }).text;
  const premiere = [...new Set([...xmeml.matchAll(/<clipitem id="(?:video|audio)-(?:visual-placement|image-placement|music|placement)[^"]*">.*?<start>(\d+)<\/start><end>(\d+)<\/end><in>(\d+)<\/in>/gs)].map(match => `${match[1]},${match[2]},${match[3]}`))].map(row => row.split(',').map(Number));
  const ours = [...new Set(rows.slice(1).flatMap(row => row[2].map(clip => `${clip[1]},${clip[2]},${clip[3]}`)))].map(row => row.split(',').map(Number));
  assert.deepEqual(ours.sort((x, y) => x[0] - y[0] || x[1] - y[1]), premiere.sort((x, y) => x[0] - y[0] || x[1] - y[1]));
  assert.equal(JSON.stringify(timeline).includes('/work/'), false, 'no path unless asked');
});

test('a layer whose length nobody gives is reported, not guessed, and a narration item with no file has no clip', () => {
  const { text, support } = exportEditList({ title: 'Layers', edl: layered(), format: 'otio' });
  const names = JSON.parse(text).tracks.children.map(track => track.name);
  assert.deepEqual(names, ['V1', 'V2', 'A1', 'A2', 'A3']);
  assert.deepEqual(support.limitations.filter(item => !['looks-not-translated', 'looks-as-metadata'].includes(item.code)).map(item => [item.code, item.kind, item.index]), [['generated-audio-not-translated', 'narration', 2], ['layer-length-unknown', 'video', 0]]);
});

test('each clip and split cell carries its look fields by the edit\'s own names, and a clip with none carries no looks key', () => {
  const edl = edit();
  const grade = 'format=gbrp16le,lut3d=file=grade/look.cube';
  const crop = { w: 882, h: 1568, x: 1603, y: 392 };
  const reframe = { aspect_w: 9, aspect_h: 16, fill_mode: 'blur' };
  Object.assign(edl.spine.segments[1], { grade, crop, reframe });
  edl.spine.segments[0].sources[1].crop_rect = [0, 0, 0.5, 1];
  const otio = JSON.parse(exportEditList({ title: 'Looks', edl, format: 'otio' }).text);
  const [v1, v2] = otio.tracks.children;
  const metadataOf = clip => Object.values(clip.metadata)[0];
  assert.deepEqual(metadataOf(v1.children[1]).looks, { grade, crop, reframe });
  assert.deepEqual(metadataOf(v2.children[0]).looks, { crop_rect: [0, 0, 0.5, 1] });
  assert.equal('looks' in metadataOf(v1.children[2]), false);
  assert.equal(JSON.parse(exportEditList({ title: 'Looks', edl, format: 'edl_json' }).text).cuts[1].sources[0].looks.grade, grade);
  assert.equal(exportEditList({ title: 'Short', edl: edit(), format: 'otio' }).text.includes('"looks"'), false);
});
