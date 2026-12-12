/**
 * file: tools/media-composition/do-work/decode-a-frame.mjs
 *
 * PURPOSE: One still of a recording, decoded to display light by the recording's own colour fact, for anything that shows a
 *   picture of it outside a render (a cover's base frame, a thumbnail, a check). A log recording's frame is flat; a picture
 *   model or a measure given it as it is sees a washed-out place. The frame is read once, with the matrix the fact names
 *   (recording-colour.mjs encodedAs), moved to display light by match-shots.mjs decoded() through the .cube offsetCube makes
 *   (the render's own decode, never a second one), and exposed so the median luma of the frame lands on `target`.
 *   A recording whose fact says transfer 'display' is written as read (nothing to decode); a fact that names no transfer
 *   (confidence 'none') is judged by the frame's own code values (match-shots.mjs logSignature) and decoded as S-Log3 only
 *   when they read as log; both say so in `decoded`.
 *
 * Usage: node decode-a-frame.mjs SOURCE AT OUT.png [--fact JSON] [--target 0.45]
 *   SOURCE a path or the Files stream address of the recording; AT seconds; the fact is read from the file when not given.
 *   -> one JSON line { decoded: {transfer, gamut, range, matrix, stops, from, median_before, median_after} | null, width, height }
 *
 * Non-negotiable invariants
 *   1. The decode is match-shots.mjs decoded(): one implementation of the curve, the gamut matrix and the roll-off.
 *   2. The frame is read once; the exposure is measured on that frame, never assumed.
 *   3. No recording, person or format is named here.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { decoded, logSignature, offsetCube } from './match-shots.mjs';
import { encodedAs, readRecordingColour } from './recording-colour.mjs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

const ffmpeg = args => execFileSync(FFMPEG, ['-nostdin', '-v', 'error', '-y', ...args], { maxBuffer: 1 << 26 });
const luma = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

export async function decodeAFrame({ source, at = 0, out, fact = null, target = 0.45 }) {
  const colour = fact ?? (await readRecordingColour(source)).colour;
  const work = mkdtempSync(path.join(path.dirname(out), 'decode-'));
  const raw = path.join(work, 'frame.png');
  ffmpeg([...(at ? ['-ss', String(at)] : []), '-i', source, '-vf', ['scale=in_range=auto', ...encodedAs(colour)].join(','), '-frames:v', '1', raw]);
  const small = ffmpeg(['-i', raw, '-vf', 'scale=96:54', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const px = [];
  for (let p = 0; p + 2 < small.length; p += 3) px.push([small[p] / 255, small[p + 1] / 255, small[p + 2] / 255]);
  let transfer = colour.transfer, from = colour.from;
  if (!transfer) {
    const sixteen = ffmpeg(['-i', raw, '-vf', 'scale=96:54', '-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-']);
    const sig = logSignature([{ bytes: sixteen }]);
    transfer = sig.log ? 's-log3' : 'display';
    from = `the frame's own code values (${JSON.stringify(sig)})`;
  }
  const size = (await import('node:child_process')).execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', raw], { encoding: 'utf8' }).trim();
  const [width, height] = size.split('x').map(Number);
  if (transfer !== 's-log3') {
    ffmpeg(['-i', raw, out]);
    return { decoded: null, transfer, width, height, from };
  }
  const spec = { transfer, gamut: colour.gamut ?? 's-gamut3.cine', range: colour.range ?? 'tv' };
  const median = stops => { const v = px.map(c => luma(decoded(c, stops, [0, 0, 0], spec))).sort((a, b) => a - b); return v[v.length >> 1]; };
  let lo = -6, hi = 8;
  for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; if (median(mid) < target) lo = mid; else hi = mid; }
  const stops = Math.round(((lo + hi) / 2) * 100) / 100;
  const cube = path.join(work, 'decode.cube');
  writeFileSync(cube, offsetCube([0, 0, 0], 'decode a frame', 33, { ...spec, stops }));
  ffmpeg(['-i', raw, '-vf', `lut3d=file=${cube}:interp=tetrahedral`, out]);
  return { decoded: { ...spec, matrix: colour.matrix ?? null, stops, from, median_at_zero_stops: Math.round(median(0) * 1000) / 1000, median_after: Math.round(median(stops) * 1000) / 1000 }, width, height };
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  const [, , source, at, out] = process.argv;
  const flag = name => { const k = process.argv.indexOf(name); return k > 0 ? process.argv[k + 1] : undefined; };
  decodeAFrame({ source, at: Number(at), out, fact: flag('--fact') ? JSON.parse(flag('--fact')) : null, target: Number(flag('--target') ?? 0.45) })
    .then(result => console.log(JSON.stringify(result))).catch(error => { console.log(JSON.stringify({ error: error.message })); process.exit(1); });
}
