// tools/audio-transcription/read-data/sound-of-a-video.mjs
//
// Purpose: the sound of a video read by byte ranges, without reading its pictures. An MP4 or QuickTime file keeps its
// sample index in the moov box: for the sound track it names every chunk's byte offset (stco/co64), how many samples
// each chunk holds (stsc) and each sample's size (stsz). Reading moov, then only the sound chunks, reads about the
// sound's share of the bytes (LPCM stereo 48 kHz is 192 kB/s next to a camera's 12 MB/s of pictures) instead of all of
// them, which is what a demuxer reading a stream front to back does.
//
//   const sound = await soundOfAVideo({ size, readSpan, parallel })
//     readSpan(offset, length) -> Promise<Buffer>   any reader of the file's bytes (a Files span road, an HTTP range, a disk)
//     -> { format: 'wav' | 'adts', bytes: Buffer, seconds, sample_rate, channels, codec, read_bytes, file_bytes, ranges }
//
// LPCM (sowt, twos, lpcm, in24, in32, ipcm, raw ) is answered as a WAV file (big-endian samples turned little-endian);
// AAC (mp4a) as ADTS frames, which ffmpeg and Whisper decode as they are. Any other sound codec is refused by name.

const BOX_HEAD = 16;

function* boxes(buf, start = 0, end = buf.length) {
  for (let at = start; at + 8 <= end;) {
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    let head = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(at + 8)); head = 16; }
    else if (size === 0) size = end - at;
    if (size < head) return;
    yield { type, start: at, body: at + head, end: Math.min(at + size, end) };
    at += size;
  }
}
const child = (buf, box, type) => { for (const b of boxes(buf, box.body, box.end)) if (b.type === type) return b; return null; };
const path = (buf, box, ...types) => types.reduce((b, t) => (b ? child(buf, b, t) : null), box);

// The moov box of a file read by spans: top-level box heads are walked (16 bytes each) until moov, then moov is read whole.
async function readMoov(size, readSpan) {
  for (let at = 0; at + 8 <= size;) {
    const head = await readSpan(at, Math.min(BOX_HEAD, size - at));
    let boxSize = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    if (boxSize === 1) boxSize = Number(head.readBigUInt64BE(8));
    else if (boxSize === 0) boxSize = size - at;
    if (boxSize < 8) throw Object.assign(new Error(`The box at ${at} has a size of ${boxSize}; this is not an MP4 or QuickTime file.`), { code: 'not_mp4' });
    if (type === 'moov') return { moov: await readSpan(at, boxSize), read: boxSize };
    at += boxSize;
  }
  throw Object.assign(new Error('The file has no moov box (its sample index), so its sound cannot be found by ranges.'), { code: 'no_moov' });
}

const LPCM = new Set(['sowt', 'twos', 'lpcm', 'in24', 'in32', 'ipcm', 'raw ']);

// The movie's timescale (mvhd), in which edit-list segment durations are counted.
function movieTimescale(moov) {
  const mvhd = child(moov, { body: 8, end: moov.length }, 'mvhd');
  if (!mvhd) return 0;
  return moov.readUInt32BE(mvhd.body + (moov[mvhd.body] === 1 ? 20 : 12));
}

// Where a track's media starts on the presentation timeline (its edit list, trak/edts/elst): the seconds of empty edits
// before its first media edit, and the media time (in the track's own timescale) that edit starts from. An AAC track's
// media time is its encoder delay (priming): the decoder's first samples come before presentation time 0. No edit
// list: the media starts at 0 from media time 0.
export function editOf(moov, trak, movieScale) {
  const elst = path(moov, trak, 'edts', 'elst');
  if (!elst || !movieScale) return { empty_s: 0, media_time: 0 };
  const v1 = moov[elst.body] === 1;
  const count = moov.readUInt32BE(elst.body + 4);
  let empty = 0;
  for (let i = 0, at = elst.body + 8; i < count; i += 1, at += v1 ? 20 : 12) {
    const duration = v1 ? Number(moov.readBigUInt64BE(at)) : moov.readUInt32BE(at);
    const mediaTime = v1 ? Number(moov.readBigInt64BE(at + 8)) : moov.readInt32BE(at + 4);
    if (mediaTime === -1) { empty += duration; continue; }
    return { empty_s: empty / movieScale, media_time: mediaTime };
  }
  return { empty_s: empty / movieScale, media_time: 0 };
}

// The presentation start (seconds) of every sound and picture track: a player's timeline starts at the earliest.
function trackStarts(moov) {
  const scale = movieTimescale(moov);
  const starts = [];
  for (const trak of boxes(moov, 8, moov.length)) {
    if (trak.type !== 'trak') continue;
    const hdlr = path(moov, trak, 'mdia', 'hdlr');
    const kind = hdlr && moov.toString('latin1', hdlr.body + 8, hdlr.body + 12);
    if (kind === 'soun' || kind === 'vide') starts.push(editOf(moov, trak, scale).empty_s);
  }
  return starts;
}

// An MPEG-4 descriptor at `at`: its tag, where its body starts, and where it ends (the length is 1 to 4 bytes of 7 bits).
function descriptor(buf, at, end) {
  if (at + 2 > end) return null;
  const tag = buf[at];
  let len = 0, p = at + 1;
  for (let i = 0; i < 4 && p < end; i += 1) { const b = buf[p++]; len = (len << 7) | (b & 0x7f); if (!(b & 0x80)) break; }
  return { tag, body: p, end: Math.min(p + len, end) };
}

// The AudioSpecificConfig of an esds box, found by walking its descriptors by their lengths: ES_Descriptor (tag 3),
// then DecoderConfigDescriptor (tag 4), then DecoderSpecificInfo (tag 5). A 0x05 byte can sit inside the earlier
// descriptors' fields (an ES id, a bit rate), so the first 0x05 after the header is not the tag.
export function audioSpecificConfig(buf, esds) {
  const es = descriptor(buf, esds.body + 4, esds.end); // after the box's version and flags
  if (!es || es.tag !== 0x03) return null;
  const flags = buf[es.body + 2];
  let at = es.body + 3;
  if (flags & 0x80) at += 2;                  // depends on another stream: its ES id
  if (flags & 0x40) at += 1 + buf[at];        // a URL: its length and characters
  if (flags & 0x20) at += 2;                  // an OCR stream id
  for (let sub = descriptor(buf, at, es.end); sub; sub = descriptor(buf, sub.end, es.end)) {
    if (sub.tag !== 0x04) continue;
    for (let info = descriptor(buf, sub.body + 13, sub.end); info; info = descriptor(buf, info.end, sub.end)) {
      if (info.tag === 0x05) return buf.subarray(info.body, info.end);
    }
    return null;
  }
  return null;
}

// The sound track's sample index: codec, rate, channels, bits, endianness and every chunk's [offset, bytes, samples].
export function soundTrackIndex(moov) {
  const root = { body: 8, end: moov.length };
  for (const trak of boxes(moov, root.body, root.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(moov, trak, 'mdia');
    const hdlr = mdia && child(moov, mdia, 'hdlr');
    if (!hdlr || moov.toString('latin1', hdlr.body + 8, hdlr.body + 12) !== 'soun') continue;
    const mdhd = child(moov, mdia, 'mdhd');
    const v1 = moov[mdhd.body] === 1;
    const timescale = moov.readUInt32BE(mdhd.body + (v1 ? 20 : 12));
    const duration = v1 ? Number(moov.readBigUInt64BE(mdhd.body + 24)) : moov.readUInt32BE(mdhd.body + 16);
    const stbl = path(moov, mdia, 'minf', 'stbl');
    const stsd = child(moov, stbl, 'stsd');
    const entry = stsd.body + 8;
    const codec = moov.toString('latin1', entry + 4, entry + 8);
    const sd = entry + 8 + 8; // after SampleEntry reserved(6)+data_reference_index(2)
    const version = moov.readUInt16BE(sd);
    let channels = moov.readUInt16BE(sd + 8), bits = moov.readUInt16BE(sd + 10);
    let rate = moov.readUInt32BE(sd + 16) >>> 16;
    let bigEndian = codec === 'twos' || codec === 'in24' || codec === 'in32';
    const extensionsAt = sd + 20 + (version === 1 ? 16 : version === 2 ? 36 : 0);
    // QuickTime sound description v1 keeps 16 in its sample-size field for in24/in32; the true width is its bytes per
    // packet (one sample of one channel), and in24/in32 name it too.
    if (version === 1 && LPCM.has(codec)) { const perPacket = moov.readUInt32BE(sd + 24); if (perPacket >= 1 && perPacket <= 4) bits = perPacket * 8; }
    if (codec === 'in24') bits = 24;
    if (codec === 'in32') bits = 32;
    // QuickTime sound description v2: rate as a double, channels, bits, and format flags (bit 1 = big-endian).
    if (version === 2) { rate = Math.round(moov.readDoubleBE(sd + 24)); channels = moov.readUInt32BE(sd + 32); bits = moov.readUInt32BE(sd + 40); bigEndian = Boolean(moov.readUInt32BE(sd + 44) & 2); }
    let asc = null;
    for (const ext of boxes(moov, extensionsAt, stsd.end)) {
      if (ext.type === 'esds') asc = audioSpecificConfig(moov, ext) ?? asc;
      if (ext.type === 'wave') for (const inner of boxes(moov, ext.body, ext.end)) if (inner.type === 'esds') asc = audioSpecificConfig(moov, inner) ?? asc;
      if (ext.type === 'pcmC') bigEndian = !(moov[ext.body + 4] & 1);
      // QuickTime keeps an in24/in32 track's byte order in an 'enda' atom inside 'wave' (1 = little-endian)
      if (ext.type === 'wave') for (const inner of boxes(moov, ext.body, ext.end)) if (inner.type === 'enda') bigEndian = moov.readUInt16BE(inner.body) === 0;
    }
    if (codec === 'sowt' || codec === 'raw ') bigEndian = false;
    const stsz = child(moov, stbl, 'stsz');
    const constant = moov.readUInt32BE(stsz.body + 4), count = moov.readUInt32BE(stsz.body + 8);
    const sizeOf = i => (constant ? constant : moov.readUInt32BE(stsz.body + 12 + i * 4));
    const stsc = child(moov, stbl, 'stsc');
    const runs = Array.from({ length: moov.readUInt32BE(stsc.body + 4) }, (_, i) => ({ first: moov.readUInt32BE(stsc.body + 8 + i * 12), per: moov.readUInt32BE(stsc.body + 12 + i * 12) }));
    const stco = child(moov, stbl, 'stco'), co64 = child(moov, stbl, 'co64');
    const table = stco ?? co64;
    const chunks = moov.readUInt32BE(table.body + 4);
    const offsetOf = i => (stco ? moov.readUInt32BE(stco.body + 8 + i * 4) : Number(moov.readBigUInt64BE(co64.body + 8 + i * 8)));
    const frameBytes = channels * Math.ceil(bits / 8);
    const lpcm = LPCM.has(codec);
    const out = [];
    let sample = 0;
    for (let c = 0, r = 0; c < chunks; c += 1) {
      while (r + 1 < runs.length && runs[r + 1].first <= c + 1) r += 1;
      const per = runs[r].per;
      let bytes = 0;
      const sizes = [];
      for (let s = 0; s < per && sample < count; s += 1, sample += 1) {
        // QuickTime LPCM often records a sample size of 1 (one frame per sample): the frame's bytes are channels x bits.
        const size = lpcm && sizeOf(sample) <= 1 ? frameBytes : sizeOf(sample);
        bytes += size; sizes.push(size);
      }
      out.push({ offset: offsetOf(c), bytes, sizes });
    }
    return { codec, lpcm, channels, bits, rate, bigEndian, asc, timescale, seconds: duration / timescale, chunks: out,
      edit: editOf(moov, trak, movieTimescale(moov)) };
  }
  throw Object.assign(new Error('The video has no sound track.'), { code: 'no_sound' });
}

// Byte ranges for the chunks, adjacent ones joined, fetched `parallel` at a time, answered in chunk order.
async function readChunks(chunks, readSpan, parallel, joinGap) {
  const ranges = [];
  for (const chunk of chunks) {
    const last = ranges.at(-1);
    if (last && chunk.offset >= last.end && chunk.offset - last.end <= joinGap) { last.parts.push(chunk); last.end = chunk.offset + chunk.bytes; }
    else ranges.push({ start: chunk.offset, end: chunk.offset + chunk.bytes, parts: [chunk] });
  }
  const got = new Array(ranges.length);
  let next = 0, read = 0;
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, async () => {
    for (let i = next++; i < ranges.length; i = next++) {
      const range = ranges[i];
      const bytes = await readSpan(range.start, range.end - range.start);
      read += bytes.length;
      got[i] = range.parts.map(part => bytes.subarray(part.offset - range.start, part.offset - range.start + part.bytes));
    }
  }));
  return { pieces: got.flat(), ranges: ranges.length, read };
}

function wav(pcm, rate, channels, bits) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(channels, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * channels * bits / 8, 28); head.writeUInt16LE(channels * bits / 8, 32); head.writeUInt16LE(bits, 34);
  head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

function swapEndian(buf, width) {
  for (let at = 0; at + width <= buf.length; at += width) buf.subarray(at, at + width).reverse();
  return buf;
}

function adts(frames, asc, channels) {
  const profile = (asc[0] >> 3) - 1;
  const index = ((asc[0] & 7) << 1) | (asc[1] >> 7);
  return Buffer.concat(frames.flatMap(frame => {
    const len = frame.length + 7;
    const h = Buffer.from([0xff, 0xf1, (profile << 6) | (index << 2) | (channels >> 2), ((channels & 3) << 6) | (len >> 11), (len >> 3) & 0xff, ((len & 7) << 5) | 0x1f, 0xfc]);
    return [h, frame];
  }));
}

export async function soundOfAVideo({ size, readSpan, parallel = 8, joinGap = 0 }) {
  if (!Number.isSafeInteger(size) || size < 8 || typeof readSpan !== 'function') throw new Error('Send size (the file\'s bytes) and readSpan(offset, length).');
  const { moov, read: moovBytes } = await readMoov(size, readSpan);
  const track = soundTrackIndex(moov);
  const { pieces, ranges, read } = await readChunks(track.chunks, readSpan, parallel, joinGap);
  // start_s: where the first sample of `bytes` sits on the video's timeline (the one a player and ffmpeg -ss use, which
  // starts at the earliest track): the sound's empty edits, less its media time (an AAC encoder delay makes it
  // negative). A consumer that times sounds against the video adds start_s, or uses alignedWav.
  const starts = trackStarts(moov);
  const origin = starts.length ? Math.min(...starts) : 0;
  const start_s = track.edit.empty_s - origin - track.edit.media_time / track.timescale;
  const base = { seconds: track.seconds, sample_rate: track.rate, channels: track.channels, codec: track.codec, read_bytes: read + moovBytes, file_bytes: size, ranges, start_s };
  if (track.lpcm) {
    const width = Math.ceil(track.bits / 8);
    const pcm = Buffer.concat(pieces);
    if (track.bigEndian && width > 1) swapEndian(pcm, width);
    return { ...base, format: 'wav', bytes: wav(pcm, track.rate, track.channels, width * 8) };
  }
  if (track.codec === 'mp4a' && track.asc) {
    const frames = [];
    pieces.forEach((piece, i) => { let at = 0; for (const s of track.chunks[i].sizes) { frames.push(piece.subarray(at, at + s)); at += s; } });
    return { ...base, format: 'adts', bytes: adts(frames, track.asc, track.channels) };
  }
  throw Object.assign(new Error(`The sound is ${track.codec}, which this reader does not unpack (it reads LPCM and AAC).`), { code: 'codec_not_read' });
}

/**
 * The sound as a WAV whose time 0 is the video's time 0: decoded (AAC) with ffmpeg, then the samples before the video's
 * start dropped (start_s < 0, an encoder delay) or silence put before it (start_s > 0, a sound that starts late), so a
 * sound found at t seconds in it is at t seconds in the video. 16-bit at the sound's own rate and channels, written to
 * `out` (a file, so the WAV header carries its true length).
 */
export async function alignedWav(sound, out, { ffmpeg = 'ffmpeg' } = {}) {
  const { spawn } = await import('node:child_process');
  const shift = sound.start_s || 0;
  const filters = shift < 0 ? [`atrim=start_sample=${Math.round(-shift * sound.sample_rate)}`, 'asetpts=PTS-STARTPTS']
    : shift > 0 ? [`adelay=delays=${Math.round(shift * sound.sample_rate)}S:all=1`] : [];
  const args = ['-v', 'error', '-f', sound.format === 'wav' ? 'wav' : 'aac', '-i', 'pipe:0',
    ...(filters.length ? ['-af', filters.join(',')] : []), '-c:a', 'pcm_s16le', '-f', 'wav', '-y', out];
  return await new Promise((resolve, reject) => {
    const run = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const err = [];
    run.stderr.on('data', d => err.push(d));
    run.on('error', reject);
    run.on('close', code => (code === 0 ? resolve(out)
      : reject(new Error(`ffmpeg could not decode the sound: ${Buffer.concat(err).toString().slice(-300)}`))));
    run.stdin.on('error', () => {});
    run.stdin.end(sound.bytes);
  });
}
