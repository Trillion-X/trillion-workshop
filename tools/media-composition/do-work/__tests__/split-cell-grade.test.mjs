/**
 * file: tools/media-composition/do-work/__tests__/split-cell-grade.test.mjs
 *
 * A split cell is read and graded as a full-frame clip of its recording would be: its matrix fact first (`encoded`,
 * recording-colour.mjs encodedAs), then its own `grade` (an ffmpeg chain, e.g. match-shots' LUTs) at the cell's size,
 * before the picture is normalized and before its label, so a label is never graded. A cell fitted over a blurred fill
 * is graded before its fill is made. A cell with neither renders exactly as before. Two layers:
 *   (1) PURE: where encoded and grade sit in each cell's chain.
 *   (2) REAL: video-compose renders a stacked split of one grey source twice, the top cell graded brighter and the
 *       bottom cell not: the top half comes out brighter, the bottom half is the source.
 */
import { tempFolder } from '../../../../test-helpers/temp-folder.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSplitLayout } from '../split-layout.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, '..', 'video-compose.mjs');
const ffmpegReady = spawnSync('ffmpeg', ['-version']).status === 0 ? false : 'ffmpeg is needed';
const crop = { w: 100, h: 100, x: 0, y: 0 };

test('a cell reads its encoding first and lays its grade on at its own size, before normalizing and its label', () => {
  const { filter } = buildSplitLayout({ count: 2, layout: 'v', width: 360, height: 640, fps: '30',
    sources: [{ crop, encoded: ['setparams=colorspace=bt709'], grade: 'format=gbrp16le,lut3d=file=a.cube', flip: 'h',
      label: { textfile: 'l.txt' } }, { crop }] });
  assert.match(filter, /\[0:v\]setparams=colorspace=bt709,crop=100:100:0:0,hflip,scale=360:320,format=gbrp16le,lut3d=file=a\.cube,setsar=1,fps=30,format=yuv420p,drawtext=/);
  assert.match(filter, /\[1:v\]crop=100:100:0:0,scale=360:320,setsar=1,fps=30,format=yuv420p\[v1\]/);
});

test('a cell with no encoding and no grade has exactly the chain it had', () => {
  const plain = buildSplitLayout({ count: 2, layout: 'h', width: 640, height: 360, fps: '30', sources: [{ crop }, { crop, flip: 'h' }] });
  const blank = buildSplitLayout({ count: 2, layout: 'h', width: 640, height: 360, fps: '30',
    sources: [{ crop, encoded: [], grade: '  ' }, { crop, flip: 'h', grade: null }] });
  assert.equal(blank.filter, plain.filter);
});

test('a fitted cell is graded before its fill is made, so fill and picture match', () => {
  const fit = { fill: 'blur', cell: [360, 320], inner: { w: 180, h: 320, x: 90, y: 0 } };
  const { filter } = buildSplitLayout({ count: 2, layout: 'v', width: 360, height: 640, fps: '30',
    sources: [{ crop }, { crop: { w: 90, h: 160, x: 10, y: 0 }, fit, grade: 'eq=brightness=0.1' }] });
  assert.match(filter, /\[1:v\]crop=90:160:10:0,eq=brightness=0\.1,split\[f1a\]\[f1b\]/);
  assert.equal((filter.match(/eq=brightness/g) || []).length, 1);
});

test('the render grades only the cell that names a grade', { skip: ffmpegReady }, () => {
  const work = tempFolder(join(tmpdir(), 'split-cell-grade-'));
  const source = join(work, 'grey.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x606060:s=320x320:r=30:d=1', '-pix_fmt', 'yuv420p', source]);
  const edl = { encode: { width: 360, height: 640, fps: 30 }, base: { kind: 'color', color: 'black' },
    spine: { segments: [{ id: 'graded', kind: 'split', layout: 'v', sources: [
      { source, in: 0, out: 1, crop: { w: 320, h: 284, x: 0, y: 18 }, grade: 'eq=brightness=0.25', matrix: 'bt709' },
      { source, in: 0, out: 1, crop: { w: 320, h: 284, x: 0, y: 18 } }] }] } };
  const edlFile = join(work, 'edl.json');
  const out = join(work, 'out.mp4');
  writeFileSync(edlFile, JSON.stringify(edl));
  const done = spawnSync('node', [SCRIPT, '--edl', edlFile, '--out', out], { encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
  const mean = vf => {
    const a = new Uint8Array(execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-vf', `select=eq(n\\,15),${vf},scale=1:1`,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']));
    return a[0];
  };
  const top = mean('crop=360:320:0:0');
  const bottom = mean('crop=360:320:0:320');
  assert.ok(Math.abs(bottom - 0x60) <= 6, `the ungraded cell is the source (${bottom} vs ${0x60})`);
  assert.ok(top > bottom + 40, `the graded cell is brighter (${top} vs ${bottom})`);
});

test('a stacked split leaves in the clip segments\' colour form, whatever its cells are tagged, with every frame', { skip: ffmpegReady }, () => {
  // Dec 8 2026: a split whose top cell was an iPhone HLG/bt2020 clip came out tagged bt2020nc, lost its last 10 frames
  // where it was joined to bt709 clips, and the cut failed the bt709 format check.
  const work = tempFolder(join(tmpdir(), 'split-colour-form-'));
  const hlg = join(work, 'hlg.mp4');
  const plain = join(work, 'plain.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x606060:s=320x320:r=30:d=1', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', hlg]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x606060:s=320x320:r=30:d=1', '-pix_fmt', 'yuv420p', plain]);
  const edl = { encode: { width: 360, height: 640, fps: 30 }, base: { kind: 'color', color: 'black' },
    spine: { segments: [
      { id: 'stacked', kind: 'split', layout: 'v', frames: 30, sources: [{ source: hlg, in: 0, out: 1 }, { source: plain, in: 0, out: 1 }] },
      { id: 'after', kind: 'clip', source: plain, in: 0, out: 1, frames: 30 }] } };
  const edlFile = join(work, 'edl.json');
  const out = join(work, 'out.mp4');
  writeFileSync(edlFile, JSON.stringify(edl));
  const done = spawnSync('node', [SCRIPT, '--edl', edlFile, '--out', out], { encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
  const facts = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries',
    'stream=color_space,color_transfer,color_primaries,nb_read_frames', '-of', 'json', out], { encoding: 'utf8' })).streams[0];
  assert.deepEqual([facts.color_space, facts.color_transfer, facts.color_primaries], ['bt709', 'bt709', 'bt709']);
  assert.equal(Number(facts.nb_read_frames), 60);
});
