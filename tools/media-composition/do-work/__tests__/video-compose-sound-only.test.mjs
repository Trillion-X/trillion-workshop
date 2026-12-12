import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const COMPOSE = fileURLToPath(new URL('../video-compose.mjs', import.meta.url));
const have = tool => { try { execFileSync(tool, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const seconds = file => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim());
const meanDb = file => Number(/mean_volume: (-?[\d.]+) dB/.exec(spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' }).stderr)?.[1]);

test('sound_only makes one placement\'s narration mix, the length asked, with no picture, and refuses what it cannot', { skip: !(have('ffmpeg') && have('ffprobe')) }, () => {
  const at = mkdtempSync(join(tmpdir(), 'compose-sound-only-'));
  const voice = join(at, 'voice.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ar', '48000', '-ac', '2', voice]);
  const run = (edl, out) => spawnSync(process.execPath, [COMPOSE, '--edl', JSON.stringify(edl), '--out', out, '--workdir', mkdtempSync(join(at, 'w-'))], { encoding: 'utf8' });
  const base = { encode: { width: 64, height: 112, fps: '30/1' }, spine: { segments: [] }, sound_only: true, sound_seconds: 3 };

  const out = join(at, 'stem.flac');
  const made = run({ ...base, audio_graph: { narration: [{ artifact: voice, start: 1, volume: 0.5 }] } }, out);
  assert.equal(made.status, 0, made.stderr);
  assert.ok(existsSync(out));
  assert.ok(Math.abs(seconds(out) - 3) < 0.05, `3 s asked, ${seconds(out)} made`);
  // One second of tone at half volume inside three seconds: heard, but nowhere near full level over the whole length.
  assert.ok(meanDb(out) < -10 && meanDb(out) > -60, `mean ${meanDb(out)} dB`);

  const refused = run({ ...base, sound_seconds: undefined, audio_graph: { narration: [{ artifact: voice, start: 0 }] } }, join(at, 'no-seconds.flac'));
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /sound_only needs sound_seconds/);
  const bed = run({ ...base, audio_graph: { narration: [{ artifact: voice, start: 0 }], music_bed: { artifact: voice } } }, join(at, 'bed.flac'));
  assert.notEqual(bed.status, 0);
  assert.match(bed.stderr, /narration placements only/);
});
