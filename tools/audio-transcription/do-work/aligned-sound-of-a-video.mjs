// tools/audio-transcription/do-work/aligned-sound-of-a-video.mjs
//
// Purpose: write a video's sound as a WAV whose time 0 is the video's time 0, reading only the sound's bytes. The video
// is any address that answers HTTP byte ranges (the Files stream on this computer) or a local file. The WAV is what a
// sound consumer (a contact finder, a transcriber, a word timer) reads instead of the video: about 1.5% of its bytes.
//
//   node aligned-sound-of-a-video.mjs VIDEO OUT.wav
//   -> stdout, one JSON line: { start_s, seconds, sample_rate, channels, codec, read_bytes, file_bytes }
//      start_s is where the video's own sound began on its timeline; OUT.wav is already shifted by it.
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

export async function alignedSoundOfAVideo(address, out) {
  const { size, readSpan } = await rangeReader(address);
  const sound = await soundOfAVideo({ size, readSpan });
  await alignedWav(sound, out);
  return { start_s: sound.start_s, seconds: sound.seconds, sample_rate: sound.sample_rate, channels: sound.channels,
    codec: sound.codec, read_bytes: sound.read_bytes, file_bytes: sound.file_bytes };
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
