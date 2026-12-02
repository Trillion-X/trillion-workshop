// tools/audio-transcription/do-work/aligned-sound-of-a-video.mjs
//
// Purpose: write a video's sound as a WAV whose time 0 is the video's time 0, reading only the sound's bytes. The video
// is any address that answers HTTP byte ranges (the Files stream on this computer) or a local file. The WAV is what a
// sound consumer (a contact finder, a transcriber, a word timer) reads instead of the video: about 1.5% of its bytes.
//
//   node aligned-sound-of-a-video.mjs VIDEO OUT.wav
//   -> stdout, one JSON line: { start_s, seconds, sample_rate, channels, codec, read_bytes, file_bytes, road }
//      start_s is where the video's own sound began on its timeline; OUT.wav is already shifted by it.
//
// One owner of a recording's sound by ranges: the Files stream (tools/live-namespace do-work/files-stream.mjs). For a stream
// address (<base><identity>) the sound is read from its sound-only file, <base><identity>/audio (live-namespace
// do-work/audio-only.mjs: the sound track and the recording's timeline, only the sound's bytes read), and decoded by ffmpeg onto the
// timeline (aresample first_pts=0: time 0 is the video's time 0), road "stream-audio". Checked Dec 2 2026, 3:25 PM CST: bit for bit
// the WAV the road below makes, for a recording whose sound starts 18 ms after its picture and one whose AAC priming starts it
// 21.3 ms before. Any other address (a local file, a range proxy, a stream that answers no /audio) keeps the road below
// (read-data/sound-of-a-video.mjs), road "ranges".
import { spawn } from 'node:child_process';
import { openSync, readSync, fstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { soundOfAVideo, alignedWav } from '../read-data/sound-of-a-video.mjs';

async function rangeReader(address) {
  if (!/^https?:\/\//.test(address)) {
    const fd = openSync(address, 'r');
    return { size: fstatSync(fd).size, readSpan: async (offset, length) => { const b = Buffer.alloc(length); return b.subarray(0, readSync(fd, b, 0, length, offset)); } };
  }
  const span = async (offset, length) => {
    for (let attempt = 1; ; attempt += 1) {
      const reply = await fetch(address, { headers: { range: `bytes=${offset}-${offset + length - 1}` } });
      if (reply.status === 206) return { reply, bytes: Buffer.from(await reply.arrayBuffer()) };
      if (attempt >= 3) throw new Error(`the video did not answer bytes ${offset}-${offset + length - 1} (HTTP ${reply.status})`);
      await new Promise(done => setTimeout(done, 1000 * attempt));
    }
  };
  const { reply } = await span(0, 1);
  const size = Number(String(reply.headers.get('content-range') || '').split('/')[1]);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('the video did not say its length');
  return { size, readSpan: async (offset, length) => (await span(offset, length)).bytes };
}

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

/** The stream road: the sound-only file decoded onto the recording's timeline. Null when the stream has no sound-only file. */
async function fromTheStream(address, out) {
  const at = soundAddress(address);
  if (!at) return null;
  const answer = await fetch(at.sound, { headers: { range: 'bytes=0-0' } }).catch(() => null);
  await answer?.arrayBuffer().catch(() => {});
  if (answer?.status !== 206 || !String(answer.headers.get('content-type')).startsWith('audio/')) return null;
  const before = await streamRead(at.base, at.caller);
  const whole = await fetch(address, { headers: { range: 'bytes=0-0' } });
  await whole.arrayBuffer();
  const fileBytes = Number(String(whole.headers.get('content-range') || '').split('/')[1]) || null;
  const facts = JSON.parse(await ran('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
    'format=start_time:stream=start_time,duration,sample_rate,channels,codec_tag_string', '-of', 'json', at.sound]));
  const sound = facts.streams?.[0];
  if (!sound) return null;
  // Where the sound began on the timeline, its priming included (its first packet's time), as the road below says it.
  const first = JSON.parse(await ran('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time',
    '-read_intervals', '%+#1', '-of', 'json', at.sound])).packets?.[0]?.pts_time;
  await ran('ffmpeg', ['-v', 'error', '-nostdin', '-i', at.sound, '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0',
    '-c:a', 'pcm_s16le', '-f', 'wav', '-y', out]);
  const after = await streamRead(at.base, at.caller);
  return { start_s: +(Number(first ?? sound.start_time) - Number(facts.format?.start_time ?? 0)).toFixed(6), seconds: Number(sound.duration),
    sample_rate: Number(sound.sample_rate), channels: Number(sound.channels), codec: sound.codec_tag_string,
    read_bytes: before !== null && after !== null ? after - before : null, file_bytes: fileBytes, road: 'stream-audio' };
}

export async function alignedSoundOfAVideo(address, out) {
  const streamed = await fromTheStream(address, out);
  if (streamed) return streamed;
  const { size, readSpan } = await rangeReader(address);
  const sound = await soundOfAVideo({ size, readSpan });
  await alignedWav(sound, out);
  return { start_s: sound.start_s, seconds: sound.seconds, sample_rate: sound.sample_rate, channels: sound.channels,
    codec: sound.codec, read_bytes: sound.read_bytes, file_bytes: sound.file_bytes, road: 'ranges' };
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
