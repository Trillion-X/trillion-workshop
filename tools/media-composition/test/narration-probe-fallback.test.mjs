// A header can prove that sound exists, but a header with no sound stream is not proof of silence.
// MPEG-PS learns its stream list from packets; a corrupt input must still fail instead of becoming a silent placement.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const ff = args => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

function compose(work, source) {
  const edl = join(work, 'stem.edl.json');
  const out = join(work, 'stem.flac');
  const pieces = join(work, 'pieces');
  mkdirSync(pieces);
  writeFileSync(edl, JSON.stringify({ encode: { width: 64, height: 112, fps: '30/1' }, sound_only: true,
    sound_seconds: 1.2, spine: { segments: [] }, audio_graph: { narration: [{ artifact: source, start: 0, in: 0.25, out: 1.25 }] } }));
  return { out, run: spawnSync(process.execPath, [join(root, 'do-work/video-compose.mjs'), '--edl', edl, '--out', out, '--workdir', pieces],
    { cwd: work, encoding: 'utf8', timeout: 30000 }) };
}

test('a recording whose headers do not name its sound still plays its actual sound', { timeout: 30000 }, () => {
  const work = mkdtempSync(join(tmpdir(), 'narration-probe-fallback-'));
  const source = join(work, 'recording.mpg');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=660:duration=2', '-c:a', 'mp2', '-f', 'mpeg', source]);
  const header = execFileSync('ffprobe', ['-v', 'error', '-nofind_stream_info', '-select_streams', 'a',
    '-show_entries', 'stream=index', '-of', 'csv=p=0', source], { encoding: 'utf8' }).trim();
  assert.equal(header, '', 'the fixture requires packet analysis to discover its sound stream');
  const full = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index',
    '-of', 'csv=p=0', source], { encoding: 'utf8' }).trim();
  assert.notEqual(full, '', 'full probing proves the sound that the header cannot');
  const { out, run } = compose(work, source);
  assert.equal(run.status, 0, run.stderr.slice(-1500));
  const measured = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', out, '-af', 'astats=metadata=0:reset=0', '-f', 'null', '-'],
    { encoding: 'utf8' });
  const peak = [...measured.stderr.matchAll(/Peak level dB:\s*(-?inf|-?[\d.]+)/g)].at(-1)?.[1];
  assert.ok(Number(peak) > -50, 'the resulting stem contains the recorded tone, not silence');
});

test('an unreadable recording is refused instead of being treated as soundless', { timeout: 30000 }, () => {
  const work = mkdtempSync(join(tmpdir(), 'narration-probe-error-'));
  const source = join(work, 'broken.wav');
  writeFileSync(source, 'This is not a media container.\n');
  const { out, run } = compose(work, source);
  assert.notEqual(run.status, 0, 'the actual renderer must fail');
  assert.equal(existsSync(out), false, 'no silent output substitutes for an unreadable recording');
  assert.match(run.stderr, /Invalid data|could not|failed/i);
});
