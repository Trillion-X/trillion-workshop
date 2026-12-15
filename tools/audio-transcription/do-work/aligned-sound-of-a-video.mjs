// tools/audio-transcription/do-work/aligned-sound-of-a-video.mjs
//
// Purpose: write a video's sound as a WAV whose time 0 is the video's time 0, reading only the sound's bytes. The video
// is a Files stream address on this computer (<base><identity>[?caller=…], tools/live-namespace do-work/files-stream.mjs)
// or a local file. The WAV is what a sound consumer (a contact finder, a transcriber, a word timer) reads instead of the
// video: about 1.5% of its bytes when the sound is compressed.
//
//   node aligned-sound-of-a-video.mjs VIDEO OUT.wav
//   -> stdout, one JSON line: { start_s, seconds, sample_rate, channels, codec, read_bytes, file_bytes, road }
//      start_s is where the video's own sound began on its timeline; OUT.wav is already shifted by it.
//
// One owner of a recording's sound: the Files stream. For a stream address the sound is read from its sound-only file,
// <base><identity>/audio (live-namespace do-work/audio-only.mjs: the sound track on the recording's timeline, only the sound's
// bytes read), road "stream-audio"; a local file is read by ffmpeg itself, road "local-file". Either is decoded by ffmpeg
// onto the timeline (aresample first_pts=0: time 0 is the video's time 0). A recording the stream makes no sound-only file of
// (no sound track, kept in fragments, a compact size table) is refused with the stream's own reason, never read whole.
// Checked Dec 2 2026: the stream road writes the same samples, at the same start_s, as the byte-range parser it replaced
// (read-data/sound-of-a-video.mjs, removed): a 4K PCM recording sample for sample and word for word (362 words, 0.000 s);
// an AAC recording sample for sample over its length, one AAC frame shorter at the end (the track's own duration).
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';

/** Run a program; answers its stdout, or throws with its last words. */
function ran(program, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', part => out.push(part));
    child.stderr.on('data', part => err.push(part));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(Buffer.concat(out).toString())
      : reject(new Error(`${program} failed: ${Buffer.concat(err).toString().slice(-300)}`))));
  });
}

/** The sound-only address of a Files stream address (<base><identity>[?query]), or null for any other address. */
export function soundAddress(address) {
  const match = /^(http:\/\/127\.0\.0\.1:\d+\/[^?]*\/)((?:1f|12):[0-9a-f]{64})(\?.*)?$/.exec(address);
  return match ? { sound: `${match[1]}${match[2]}/audio${match[3] ?? ''}`, base: match[1], caller: new URLSearchParams((match[3] ?? '').slice(1)).get('caller') } : null;
}

/** The bytes the stream has read from Files for `caller` (its status), or null when it does not say. */
async function streamRead(base, caller) {
  try {
    const callers = (await (await fetch(base + 'status')).json()).callers ?? {};
    return callers[caller ?? 'unnamed']?.read_bytes ?? null;
  } catch { return null; }
}

/** Decode `source`'s first sound track onto the recording's timeline into `out`, with its facts. */
async function decode(source, out) {
  const facts = JSON.parse(await ran('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
    'format=start_time:stream=start_time,duration,sample_rate,channels,codec_tag_string', '-of', 'json', source]));
  const sound = facts.streams?.[0];
  if (!sound) throw new Error('The video has no sound track.');
  // Where the sound began on the timeline, its priming included (its first packet's time).
  const first = JSON.parse(await ran('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time',
    '-read_intervals', '%+#1', '-of', 'json', source])).packets?.[0]?.pts_time;
  await ran(FFMPEG, ['-v', 'error', '-xerror', '-nostdin', '-i', source, '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0',
    '-c:a', 'pcm_s16le', '-f', 'wav', '-y', out]);
  return { start_s: +(Number(first ?? sound.start_time) - Number(facts.format?.start_time ?? 0)).toFixed(6), seconds: Number(sound.duration),
    sample_rate: Number(sound.sample_rate), channels: Number(sound.channels), codec: sound.codec_tag_string };
}

/** The stream road: the sound-only file decoded onto the recording's timeline; refused with the stream's reason when it has none. */
async function fromTheStream(at, address, out) {
  const answer = await fetch(at.sound, { headers: { range: 'bytes=0-0' } });
  const said = await answer.text().catch(() => '');
  if (answer.status !== 206 || !String(answer.headers.get('content-type')).startsWith('audio/')) {
    let reason = said;
    try { const body = JSON.parse(said); reason = body.error ?? body.reason ?? body.code ?? said; } catch { /* plain text */ }
    throw new Error(`The stream made no sound-only file of this recording (HTTP ${answer.status}): ${String(reason).slice(0, 300) || 'no reason given'}`);
  }
  const before = await streamRead(at.base, at.caller);
  const whole = await fetch(address, { headers: { range: 'bytes=0-0' } });
  await whole.arrayBuffer();
  const fileBytes = Number(String(whole.headers.get('content-range') || '').split('/')[1]) || null;
  const sound = await decode(at.sound, out);
  const after = await streamRead(at.base, at.caller);
  return { ...sound, read_bytes: before !== null && after !== null ? after - before : null, file_bytes: fileBytes, road: 'stream-audio' };
}

export async function alignedSoundOfAVideo(address, out) {
  const at = soundAddress(address);
  if (at) return fromTheStream(at, address, out);
  if (/^[a-z]+:\/\//i.test(address)) {
    throw new Error('aligned-sound reads a Files stream address on this computer (<base><identity>) or a local file, not ' + address.slice(0, 80));
  }
  const sound = await decode(address, out);
  return { ...sound, read_bytes: statSync(address).size, file_bytes: statSync(address).size, road: 'local-file' };
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  const [address, out] = process.argv.slice(2);
  try {
    if (!address || !out) throw new Error('usage: aligned-sound-of-a-video.mjs VIDEO OUT.wav');
    process.stdout.write(`${JSON.stringify(await alignedSoundOfAVideo(address, out))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
