/**
 * file: tools/media-composition/do-work/recording-colour.mjs
 *
 * PURPOSE: Read how a recording's picture is encoded, from the file itself, as one fact for its things row:
 *   {transfer, gamut, matrix, range, from, confidence, raw}
 *   transfer   's-log3' | 's-log2' | 'hlg' | 'pq' | 'display' (a picture made for a screen: Rec.709, sRGB, a camera's own look)
 *              | null (not said by the file)
 *   gamut      's-gamut3.cine' | 's-gamut3' | 's-gamut' | 'bt2020' | 'bt709' | null
 *   matrix     the Y'CbCr coefficients the picture was encoded with: 'bt709' | 'bt2020' | 'bt601' | null
 *   range      'tv' (limited, 64-940 of 1023) | 'pc' (full) | null
 *   bits       the picture's bit depth (8, 10, ...) | null
 *   from       'camera metadata' (the camera's own acquisition record inside the file), 'stream tags' (the codec's colour
 *              description), or 'none'
 *   confidence 'high' (camera metadata), 'medium' (stream tags that name a transfer), 'none' (nothing said: the shot match
 *              falls back to the recording's own code values at cut time, match-shots.mjs logSignature, and says so)
 *   raw        what was read, as the file says it
 *
 * Two sources, read as byte ranges of the file (an http(s) address of the Files stream, or a local path):
 *   1. The camera's acquisition record: an XML document (<NonRealTimeMeta>) some cameras write into the MP4 (a `meta` box, at
 *      the top level or inside `moov`, or a `uuid` box). Its CaptureGammaEquation and CaptureColorPrimaries name the transfer
 *      and gamut as recorded, and CodingEquations the Y'CbCr matrix. Only box headers and that one box are read.
 *   2. ffprobe's colour description of the first picture stream (color_transfer, color_primaries, color_space, color_range).
 * The camera record wins over the stream tags: a log recording is often tagged as plain Rec.709 by its codec.
 *
 * Why (Dec 3 2026): a 10-bit S-Log3 recording carried no colour tags its codec would show, so the shot match guessed log from
 * its code values, and which of two log gamuts it was could only be guessed. The fact is read once from the file and kept.
 *
 * Usage: node recording-colour.mjs SOURCE      -> one JSON line {colour, bytes_read}
 *        node recording-colour.mjs --many IDENTITIES.json --base http://127.0.0.1:PORT/SESSION/ [--query ?caller=X] [--at-once N]
 *          -> a JSON line per recording {identity, colour, bytes_read} | {identity, error}; the bytes read in all on stderr
 */
import { execFile } from 'node:child_process';
import { openSync, readSync, closeSync, fstatSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// a matrix fact as ffmpeg names it
const MATRIX_NAMES = { bt709: 'bt709', bt601: 'smpte170m', bt2020: 'bt2020nc' };

/** the filters that tell ffmpeg how a clip's picture was encoded, before anything reads it, from its facts ({matrix}): a
 * recording whose stream carries no colour description is otherwise converted with BT.601 coefficients (ffmpeg's default),
 * and a render that writes Rec.709 moved its colours (Dec 3 2026: two S-Log3 recordings whose camera record says rec709
 * coding and whose stream says nothing). [] when the fact names no matrix. */
export function encodedAs(segment) {
  const name = MATRIX_NAMES[segment?.matrix];
  return name ? [`setparams=colorspace=${name}`] : [];
}

// a picture this many lines or more that does not say how it was coded is Rec.709, as players and ITU-R BT.709 HD practice
// take it; under it (standard definition) BT.601, which is what ffmpeg already does
const HD_LINES = 720;

/** the stream description of a source for the matrix default: read from its H.264 parameter set inside moov, else ffprobe */
async function streamOf(source) {
  const reader = await rangeReader(source);
  try {
    const header = await headerOf(reader);
    const found = await streamFromMoov(reader, header.moov);
    if (found) return found;
  } catch (error) {
    if (error instanceof SourceRangeError) throw error;
    // A local file that is not MP4 or QuickTime can still be read by ffprobe.
  } finally { reader.close?.(); }
  return (await ffprobe(source)).stream ?? null;
}

/** the matrix a clip's picture is read with and why: its matrix fact; else, when its stream does not say, Rec.709 for a
 * picture of HD_LINES or more (ffmpeg would read it as BT.601, a colour shift of dE 10 on a chart, Dec 3 2026); else
 * nothing to add (a stream that says its matrix is read by it). {matrix, matrix_from} or {} */
export function matrixDefault(stream) {
  // only a Y'CbCr picture has a matrix: an RGB picture (a still image) is left as it is
  if (!stream || stream.color_space || !/^yuv/.test(stream.pix_fmt ?? '')) return {};
  const lines = Number(stream.height);
  return Number.isFinite(lines) && lines >= HD_LINES ? { matrix: 'bt709', matrix_from: `default: the stream says no matrix and has ${lines} lines (HD is Rec.709)` } : {};
}

/** the clips of an edit, each video clip given the matrix it is read with (matrixDefault) when it has no matrix fact; one
 * read of each source's header (moov), shared by every clip of that source */
export async function withMatrices(segments, streamFor = streamOf) {
  const asked = new Map();
  return Promise.all(segments.map(async (segment) => {
    if (!segment || (segment.matrix && segment.bits) || typeof segment.source !== 'string' || (segment.kind && segment.kind !== 'clip')) return segment;
    if (!asked.has(segment.source)) asked.set(segment.source, streamFor(segment.source).catch(() => null));
    const stream = await asked.get(segment.source);
    const bits = Number(stream?.bits_per_raw_sample) || null;
    return { ...segment, ...(segment.matrix ? {} : matrixDefault(stream)), ...(segment.bits || !bits ? {} : { bits }) };
  }));
}

class SourceRangeError extends Error {}

/** how long one range read over a stream may take, header to last byte */
const rangeTimeoutMs = 90_000;

/** a reader of byte ranges of a source: {read(offset, length) -> Buffer, size, bytes} */
export async function rangeReader(source) {
  const counter = { bytes: 0 };
  if (/^https?:\/\//.test(source)) {
    let size = null;
    const read = async (offset, length) => {
      if (size !== null && offset >= size) return Buffer.alloc(0);
      const limit = offset + length - 1;
      let res;
      try {
        // a range that does not answer within rangeTimeoutMs is a failed read, not a wait without end (Dec 3 2026: one read of
        // the footage backfill hung 6 minutes and held 99 finished recordings behind it)
        res = await fetch(source, { headers: { range: `bytes=${offset}-${limit}` }, signal: AbortSignal.timeout(rangeTimeoutMs) });
      } catch (error) {
        throw new SourceRangeError(`range ${offset}+${length} could not be read: ${error.cause?.code ?? error.message}`);
      }
      // a range at or past the end: nothing more to read
      if (res.status === 416) { await res.body?.cancel().catch(() => {}); return Buffer.alloc(0); }
      const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') ?? '');
      const last = Number(range?.[2]);
      const total = range?.[3] === '*' ? null : Number(range?.[3]);
      if (res.status !== 206 || Number(range?.[1]) !== offset || !(last >= offset && last <= limit)
          || (total !== null && !(total > last))) {
        await res.body?.cancel().catch(() => {});
        throw new SourceRangeError(`range ${offset}+${length} did not receive the requested partial response (HTTP ${res.status})`);
      }
      const expected = last - offset + 1;
      const out = Buffer.alloc(expected);
      let received = 0;
      try {
        for await (const chunk of res.body ?? []) {
          if (received + chunk.length > expected) throw new Error('body exceeds the declared range');
          out.set(chunk, received);
          received += chunk.length;
        }
        if (received !== expected) throw new Error('body ends before the declared range');
      } catch (error) {
        throw new SourceRangeError(`range ${offset}+${length} could not be read: ${error.message}`);
      }
      size = total ?? size;
      counter.bytes += received;
      return out;
    };
    return { read, size: () => size, counter };
  }
  const fd = openSync(source, 'r');
  const total = fstatSync(fd).size;
  const read = async (offset, length) => {
    const n = Math.max(0, Math.min(length, total - offset));
    const buf = Buffer.alloc(n);
    if (n) readSync(fd, buf, 0, n, offset);
    counter.bytes += n;
    return buf;
  };
  return { read, size: () => total, counter, close: () => closeSync(fd) };
}

// the boxes a camera record may sit inside: never a track, whose many small boxes cost a Files read each (Dec 3 2026: walking
// into the tracks took 30 reads, 67 to 134 s a recording on the engine road; the record sat at the top level after moov)
const CONTAINERS = new Set(['moov', 'udta']);
const MAX_XML_BOX = 1 << 20;

/** the boxes [{type, at, size, header}] from `start` to `end` (end null: until the file or a box says it ends) */
async function boxes(reader, start, end) {
  const out = [];
  let at = start;
  for (let k = 0; k < 4096; k += 1) {
    if (end !== null && at + 8 > end) break;
    const head = await reader.read(at, 16);
    if (head.length < 8) break;
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    let header = 8;
    if (size === 1) { if (head.length < 16) break; size = Number(head.readBigUInt64BE(8)); header = 16; }
    else if (size === 0) size = (end ?? reader.size() ?? at + 8) - at;
    if (size < header || !/^[\x20-\x7e]{4}$/.test(type)) break;
    out.push({ type, at, size, header });
    if (process.env.RECORDING_COLOUR_TRACE) console.error(`box ${type} at ${at} size ${size}`);
    at += size;
  }
  return out;
}

/** the camera's XML acquisition record inside the file and where its moov box is: {xml, moov: {at, size} | null}. Searches the
 * top-level meta/uuid boxes and moov's meta/udta, never a track. */
export async function headerOf(reader) {
  let moov = null;
  const search = async (start, end, depth) => {
    for (const box of await boxes(reader, start, end)) {
      if (box.type === 'mdat') continue;
      if (depth === 0 && box.type === 'moov') moov = { at: box.at, size: box.size };
      const isXmlHolder = box.type === 'meta' || box.type === 'uuid' || box.type === 'xml ';
      if (isXmlHolder && box.size <= MAX_XML_BOX) {
        const bytes = await reader.read(box.at, box.size);
        const text = bytes.toString('utf8');
        const at = text.indexOf('<NonRealTimeMeta');
        if (at >= 0) {
          const endAt = text.indexOf('</NonRealTimeMeta>', at);
          return text.slice(at, endAt >= 0 ? endAt + 18 : undefined);
        }
      }
      if (depth < 3 && CONTAINERS.has(box.type)) {
        const found = await search(box.at + box.header, box.at + box.size, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  const xml = await search(0, null, 0);
  return { xml, moov };
}

/** the camera's XML acquisition record inside the file, or null */
export async function cameraRecord(reader) {
  return (await headerOf(reader)).xml;
}

/** an H.264 parameter set's bits, with its emulation-prevention bytes (00 00 03) taken out */
function rbsp(nal) {
  const out = [];
  for (let i = 0; i < nal.length; i += 1) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out.push(nal[i]);
  }
  return Buffer.from(out);
}

function bits(buf) {
  let pos = 0;
  const u = n => { let v = 0; for (let k = 0; k < n; k += 1) { if (pos >= buf.length * 8) throw new Error('the parameter set ended early'); v = v * 2 + ((buf[pos >> 3] >> (7 - (pos & 7))) & 1); pos += 1; } return v; };
  const ue = () => { let zeros = 0; while (u(1) === 0) { zeros += 1; if (zeros > 31) throw new Error('a bad exp-Golomb code'); } return zeros ? (2 ** zeros - 1) + u(zeros) : 0; };
  const se = () => { const k = ue(); return k % 2 ? (k + 1) / 2 : -k / 2; };
  return { u, ue, se };
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** the video signal an H.264 sequence parameter set (the NAL unit, header byte first) declares in its VUI:
 * {full_range, primaries, transfer, matrix, bit_depth, chroma_format, width, height} (codes as ITU-T H.273 numbers them; null when absent) */
export function spsSignal(nal) {
  const b = bits(rbsp(nal.subarray(1)));
  const profile = b.u(8); b.u(8); b.u(8); b.ue();
  let chroma = 1, depth = 8;
  if (HIGH_PROFILES.has(profile)) {
    chroma = b.ue();
    if (chroma === 3) b.u(1);
    depth = b.ue() + 8; b.ue(); b.u(1);
    if (b.u(1)) {
      for (let i = 0; i < (chroma === 3 ? 12 : 8); i += 1) {
        if (!b.u(1)) continue;
        let last = 8, next = 8;
        for (let j = 0; j < (i < 6 ? 16 : 64); j += 1) { if (next !== 0) next = (last + b.se() + 256) % 256; last = next === 0 ? last : next; }
      }
    }
  }
  b.ue();
  const poc = b.ue();
  if (poc === 0) b.ue();
  else if (poc === 1) { b.u(1); b.se(); b.se(); const n = b.ue(); for (let i = 0; i < n; i += 1) b.se(); }
  b.ue(); b.u(1);
  const widthMbs = b.ue() + 1, heightUnits = b.ue() + 1;
  const frameMbsOnly = b.u(1);
  if (!frameMbsOnly) b.u(1);
  b.u(1);
  const crop = b.u(1) ? [b.ue(), b.ue(), b.ue(), b.ue()] : [0, 0, 0, 0];
  const cropX = chroma === 1 || chroma === 2 ? 2 : 1, cropY = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
  const width = widthMbs * 16 - cropX * (crop[0] + crop[1]), height = heightUnits * 16 * (2 - frameMbsOnly) - cropY * (crop[2] + crop[3]);
  const none = { full_range: null, primaries: null, transfer: null, matrix: null, bit_depth: depth, chroma_format: chroma, width, height };
  if (!b.u(1)) return none;
  if (b.u(1)) { if (b.u(8) === 255) { b.u(16); b.u(16); } }
  if (b.u(1)) b.u(1);
  if (!b.u(1)) return none;
  b.u(3);
  const full = b.u(1);
  const described = b.u(1);
  return { ...none, full_range: full === 1, ...(described ? { primaries: b.u(8), transfer: b.u(8), matrix: b.u(8) } : {}) };
}

/** the first H.264 sequence parameter set in an avcC box inside `bytes`, or null */
export function avcSps(bytes) {
  const at = bytes.indexOf('avcC', 0, 'latin1');
  if (at < 0) return null;
  const c = at + 4;
  if (c + 8 > bytes.length || (bytes[c + 5] & 0x1f) < 1) return null;
  const len = bytes.readUInt16BE(c + 6);
  return c + 8 + len <= bytes.length ? bytes.subarray(c + 8, c + 8 + len) : null;
}

// H.273 codes as the stream tags name them
const H273 = { primaries: { 1: 'bt709', 9: 'bt2020', 5: 'bt470bg', 6: 'smpte170m' }, transfer: { 1: 'bt709', 14: 'bt2020-10', 15: 'bt2020-12', 16: 'smpte2084', 18: 'arib-std-b67', 6: 'smpte170m', 13: 'iec61966-2-1' },
  matrix: { 1: 'bt709', 9: 'bt2020nc', 5: 'bt470bg', 6: 'smpte170m' } };

/** the picture stream's colour description read from its H.264 parameter set inside moov (one read of moov), in the shape
 * ffprobe gives it, or null when moov holds no H.264 parameter set (HEVC and the rest go to ffprobe) */
export async function streamFromMoov(reader, moov, most = 4 * 1024 * 1024) {
  if (!moov || moov.size > most) return null;
  const sps = avcSps(await reader.read(moov.at, moov.size));
  if (!sps) return null;
  const v = spsSignal(sps);
  const pix = `yuv${v.chroma_format === 2 ? 422 : v.chroma_format === 3 ? 444 : 420}p${v.bit_depth > 8 ? `${v.bit_depth}le` : ''}`;
  return { codec_name: 'h264', pix_fmt: pix, bits_per_raw_sample: String(v.bit_depth), width: v.width, height: v.height,
    color_range: v.full_range === null ? undefined : v.full_range ? 'pc' : 'tv',
    color_primaries: H273.primaries[v.primaries], color_transfer: H273.transfer[v.transfer], color_space: H273.matrix[v.matrix],
    from: 'h264 parameter set' };
}

/** the value of an <Item name="NAME" value="..."/> in the camera record */
export function itemOf(xml, name) {
  const m = new RegExp(`<Item\\s+name="${name}"\\s+value="([^"]*)"`).exec(xml ?? '');
  return m ? m[1] : null;
}

/** the camera record's words as {transfer, gamut, matrix} (unknown words give null, kept in raw) */
export function fromCameraWords(gamma, primaries, coding) {
  const g = (gamma ?? '').toLowerCase();
  const p = (primaries ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const c = (coding ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const transfer = /^s-log3/.test(g) ? 's-log3' : /^s-log2/.test(g) ? 's-log2' : /hlg/.test(g) ? 'hlg' : /pq|2084/.test(g) ? 'pq'
    : g ? 'display' : null;
  const gamut = /sgamut3cine/.test(p) ? 's-gamut3.cine' : /sgamut3/.test(p) ? 's-gamut3' : /sgamut/.test(p) ? 's-gamut'
    : /2020|2100/.test(p) ? 'bt2020' : /709/.test(p) ? 'bt709'
    // a gamma word that names the gamut (s-log3-cine is S-Log3 under S-Gamut3.Cine) when the primaries are not given
    : g === 's-log3-cine' ? 's-gamut3.cine' : null;
  const matrix = /2020/.test(c) ? 'bt2020' : /709/.test(c) ? 'bt709' : /601/.test(c) ? 'bt601' : null;
  return { transfer, gamut, matrix };
}

/** ffprobe's colour description of the first picture stream: {transfer, gamut, matrix, range, raw} */
export function fromStreamTags(stream) {
  const t = stream?.color_transfer, pr = stream?.color_primaries, sp = stream?.color_space, r = stream?.color_range;
  const transfer = t === 'arib-std-b67' ? 'hlg' : t === 'smpte2084' ? 'pq'
    : ['bt709', 'smpte170m', 'bt470bg', 'iec61966-2-1', 'bt2020-10', 'bt2020-12', 'gamma22', 'gamma28'].includes(t) ? 'display' : null;
  const gamut = pr === 'bt2020' ? 'bt2020' : pr === 'bt709' ? 'bt709' : ['smpte170m', 'bt470bg'].includes(pr) ? 'bt709' : null;
  const matrix = /^bt2020/.test(sp ?? '') ? 'bt2020' : sp === 'bt709' ? 'bt709' : ['smpte170m', 'bt470bg'].includes(sp) ? 'bt601' : null;
  const range = r === 'tv' || r === 'pc' ? r : null;
  return { transfer, gamut, matrix, range };
}

function ffprobe(source) {
  return new Promise((resolve) => {
    // a Files stream answers in ranges: ffprobe reopens it where a response ends instead of stopping (Dec 3 2026: "stream ends
    // prematurely" on 2 of the first 14 recordings of the backfill), as video-compose reads one
    const reconnect = /^https?:\/\//.test(source) ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_at_eof', '1', '-reconnect_delay_max', '2'] : [];
    execFile('ffprobe', ['-v', 'error', ...reconnect, '-select_streams', 'v:0', '-show_entries',
      'stream=codec_name,pix_fmt,bits_per_raw_sample,width,height,color_range,color_space,color_transfer,color_primaries', '-of', 'json', source],
    { maxBuffer: 1 << 20, timeout: 120_000 }, (error, stdout, stderr) => {
      if (error) return resolve({ error: String(stderr || error.message).replaceAll(source, '[recording]').slice(-300).trim() });
      try { resolve({ stream: JSON.parse(stdout).streams?.[0] ?? null }); } catch (e) { resolve({ error: e.message }); }
    });
  });
}

/** the fact for one recording: the camera record first, the stream tags for what it does not say */
export function colourFact(xml, stream) {
  const tags = fromStreamTags(stream);
  const gamma = itemOf(xml, 'CaptureGammaEquation'), primaries = itemOf(xml, 'CaptureColorPrimaries'), coding = itemOf(xml, 'CodingEquations');
  const camera = xml ? fromCameraWords(gamma, primaries, coding) : { transfer: null, gamut: null, matrix: null };
  const raw = {
    ...(xml ? { camera: { CaptureGammaEquation: gamma, CaptureColorPrimaries: primaries, CodingEquations: coding } } : {}),
    ...(stream ? { stream: { codec: stream.codec_name, pix_fmt: stream.pix_fmt, bits: stream.bits_per_raw_sample ?? null, color_transfer: stream.color_transfer ?? null,
      color_primaries: stream.color_primaries ?? null, color_space: stream.color_space ?? null, color_range: stream.color_range ?? null } } : {}),
  };
  const fromCamera = camera.transfer !== null;
  const transfer = camera.transfer ?? tags.transfer;
  return {
    transfer,
    gamut: camera.gamut ?? tags.gamut,
    matrix: camera.matrix ?? tags.matrix,
    range: tags.range,
    bits: Number(stream?.bits_per_raw_sample) || (/p(10|12|16)/.test(stream?.pix_fmt ?? '') ? Number(/p(10|12|16)/.exec(stream.pix_fmt)[1]) : stream?.pix_fmt ? 8 : null),
    from: fromCamera ? 'camera metadata' : tags.transfer ? 'stream tags' : 'none',
    confidence: fromCamera ? 'high' : tags.transfer ? 'medium' : 'none',
    raw,
  };
}

/** read a recording's colour fact: {colour, bytes_read} */
export async function readRecordingColour(source) {
  const reader = await rangeReader(source);
  let header = { xml: null, moov: null }, xmlError = null, stream = null, streamError = null;
  try {
    try { header = await headerOf(reader); } catch (error) {
      if (error instanceof SourceRangeError) throw error;
      xmlError = error.message;
    }
    // A camera record and H.264 parameter set answer from moov alone. Probe when moov does not have both.
    if (header.xml) {
      try { stream = await streamFromMoov(reader, header.moov); } catch (error) {
        if (error instanceof SourceRangeError) throw error;
        streamError = error.message;
      }
    }
  } finally { reader.close?.(); }
  const probe = stream ? { stream } : await ffprobe(source);
  const colour = colourFact(header.xml, probe.stream ?? null);
  if (probe.error && !colour.transfer) throw new Error(`the recording's colour could not be read: ${probe.error}`);
  if (stream) colour.raw.stream.read_from = 'h264 parameter set';
  if (xmlError) colour.raw.camera_error = xmlError.slice(0, 200);
  if (streamError) colour.raw.parameter_set_error = streamError.slice(0, 200);
  if (probe.error) colour.raw.probe_error = probe.error;
  return { colour, bytes_read: reader.counter.bytes };
}

/** many recordings over one Files stream: BASE is the stream's address up to the identity (http://127.0.0.1:PORT/SESSION/),
 * QUERY what follows it (?caller=...); each line written is {identity, colour, bytes_read} or {identity, error}. `atOnce`
 * recordings are read at a time. */
export async function readMany(identities, base, query = '', atOnce = 4, write = line => console.log(JSON.stringify(line))) {
  let next = 0, bytes = 0;
  const worker = async () => {
    while (next < identities.length) {
      const identity = identities[next++];
      try {
        const out = await readRecordingColour(`${base}${identity}${query}`);
        bytes += out.bytes_read;
        write({ identity, ...out });
      } catch (error) { write({ identity, error: error.message.slice(0, 300) }); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, atOnce) }, worker));
  return bytes;
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) {
  // node recording-colour.mjs SOURCE | --many IDENTITIES_FILE --base BASE [--query Q] [--at-once N]
  const at = name => { const k = process.argv.indexOf(name); return k > 0 ? process.argv[k + 1] : undefined; };
  const run = at('--many')
    ? readMany(JSON.parse(readFileSync(at('--many'), 'utf8')), at('--base'), at('--query') ?? '', Number(at('--at-once') ?? 4))
      .then(bytes => console.error(JSON.stringify({ bytes_read: bytes })))
    : readRecordingColour(process.argv[2]).then(out => console.log(JSON.stringify(out)));
  run.catch((error) => { console.log(JSON.stringify({ error: error.message })); process.exit(1); });
}
