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

/** a reader of byte ranges of a source: {read(offset, length) -> Buffer, size, bytes} */
export async function rangeReader(source) {
  const counter = { bytes: 0 };
  if (/^https?:\/\//.test(source)) {
    let size = null;
    const read = async (offset, length) => {
      if (size !== null && offset >= size) return Buffer.alloc(0);
      const res = await fetch(source, { headers: { range: `bytes=${offset}-${offset + length - 1}` } });
      // a range at or past the end: nothing more to read
      if (res.status === 416) { await res.arrayBuffer().catch(() => null); return Buffer.alloc(0); }
      if (res.status !== 206 && res.status !== 200) throw new Error(`range ${offset}+${length} of the source answered ${res.status}`);
      const total = /\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
      if (total) size = Number(total[1]);
      const buf = Buffer.from(await res.arrayBuffer());
      const part = res.status === 200 ? buf.subarray(offset, offset + length) : buf.subarray(0, length);
      counter.bytes += part.length;
      return part;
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

/** the camera's XML acquisition record inside the file, or null: searches top-level meta/uuid and moov's meta/udta */
export async function cameraRecord(reader) {
  const search = async (start, end, depth) => {
    for (const box of await boxes(reader, start, end)) {
      if (box.type === 'mdat') continue;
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
      if (depth < 3 && CONTAINERS.has(box.type) && box.type !== 'meta') {
        const found = await search(box.at + box.header, box.at + box.size, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return search(0, null, 0);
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
      'stream=codec_name,pix_fmt,bits_per_raw_sample,color_range,color_space,color_transfer,color_primaries', '-of', 'json', source],
    { maxBuffer: 1 << 20, timeout: 120_000 }, (error, stdout, stderr) => {
      if (error) return resolve({ error: String(stderr || error.message).slice(-300) });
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
    from: fromCamera ? 'camera metadata' : tags.transfer ? 'stream tags' : 'none',
    confidence: fromCamera ? 'high' : tags.transfer ? 'medium' : 'none',
    raw,
  };
}

/** read a recording's colour fact: {colour, bytes_read} */
export async function readRecordingColour(source) {
  const reader = await rangeReader(source);
  let xml = null, xmlError = null;
  try { xml = await cameraRecord(reader); } catch (e) { xmlError = e.message; }
  reader.close?.();
  const probe = await ffprobe(source);
  const colour = colourFact(xml, probe.stream ?? null);
  if (xmlError) colour.raw.camera_error = xmlError.slice(0, 200);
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
