// The shot match brings each picture straight down to the size it is measured at (320 px wide, the edit's shape): it is never
// scaled up to the edit's frame first. The measured size is the one ffmpeg's scale=320:-2 makes of the frame, and a crop or a
// cover window cuts out the same part of the recording, so what is measured is the part the edit shows and nothing beside it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchShots, measuredHeight } from '../do-work/match-shots.mjs';

const made = mkdtempSync(join(tmpdir(), 'scales-down-'));
after(() => rmSync(made, { recursive: true, force: true }));

test('the measured height is the one scale=320:-2 makes of the frame', () => {
  for (const [width, height] of [[3840, 2160], [1920, 1080], [1080, 1920], [2160, 3840], [720, 1280], [1080, 1350], [64, 36]]) {
    const bytes = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=${width}x${height}:d=0.04`, '-frames:v', '1',
      '-vf', 'scale=320:-2', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    assert.equal(measuredHeight({ width, height }), bytes.length / 320, `${width}x${height}`);
  }
});

test('a cropped or reframed clip in a large frame is measured on exactly the part the edit shows', { timeout: 300_000 }, async () => {
  // a recording whose top and bottom thirds are red on the left half and blue on the right, with a green band across its middle third
  const source = join(made, 'parts.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0xC02828:s=320x180:r=24:d=2', '-vf',
    'drawbox=x=160:y=0:w=160:h=180:color=0x2838C0:t=fill,drawbox=x=0:y=60:w=320:h=60:color=0x28A038:t=fill', '-pix_fmt', 'yuv444p', '-crf', '4', source]);
  const clip = (id, extra) => ({ id, kind: 'clip', source, in: 0, out: 2, ...extra, shot_match: { group: id, key: id } });
  const out = await matchShots({ encode: { width: 3840, height: 2160, fps: '24/1' }, spine: { segments: [
    clip('red', { crop_rect: { x: 0, y: 0, w: 0.5, h: 0.333 } }),
    clip('blue', { crop_rect: { x: 0.5, y: 0.667, w: 0.5, h: 0.333 } }),
    clip('green', { crop_rect: { x: 0, y: 0.34, w: 1, h: 0.32 } }),
    // a 9:16 cover window at cx 0.16 of the 320 x 180 recording: 101 px wide from its left edge, so red and green, no blue
    clip('tall', { reframe: { aspect_w: 9, aspect_h: 16, track: [{ t: 0, cx: 0.16 }] } }),
  ] } }, join(made, 'measured'), { samples: 2 });
  const [, aRed, bRed] = out.measured_stats.red.mean;
  const [, aBlue, bBlue] = out.measured_stats.blue.mean;
  const [, aGreen] = out.measured_stats.green.mean;
  assert.ok(aRed > 30, `the red crop reads red (a* ${aRed})`);
  assert.ok(bBlue < -30 && aBlue > 0, `the blue crop reads blue (a* ${aBlue}, b* ${bBlue})`);
  assert.ok(aGreen < -30, `the green crop reads green (a* ${aGreen})`);
  // a crop that took a row or column beside its part would mix two colours: one colour only, inside each crop
  for (const id of ['red', 'blue', 'green']) {
    const [, sa, sb] = out.measured_stats[id].std;
    assert.ok(sa < 4 && sb < 4, `${id} holds one colour (a* spread ${sa}, b* spread ${sb})`);
  }
  assert.ok(bRed > 10, `red is red, not magenta (b* ${bRed})`);
  const [, aTall, bTall] = out.measured_stats.tall.mean;
  assert.ok(bTall > 0 && Math.abs(aTall) < aRed, `the tall window holds red and green and no blue (a* ${aTall}, b* ${bTall})`);
});
