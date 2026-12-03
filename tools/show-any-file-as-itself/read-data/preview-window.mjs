/**
 * show-any-file-as-itself/read-data/preview-window.mjs
 * Purpose
 *   The bytes of a recording (MP4 or QuickTime) that play one stretch of its time, so a server can let a viewer without access
 *   play only that stretch and refuse every other byte. A preview is the original file read by byte ranges, never a cut copy:
 *   the player is given the recording's own address, reads its index (ftyp, moov), seeks to the cited second and asks for the
 *   samples there; this module says which byte ranges those are (`previewWindowOf`), and `windowedRange` answers each Range
 *   request inside them (206) or refuses it (416). A viewer whose access opens the whole recording gets `wholeFile(total)`,
 *   the same answer over every byte.
 * How the stretch becomes bytes
 *   Each track's sample tables in the moov say each sample's decode time (stts, in the track's timescale, shifted by the first
 *   edit of its edit list) and where its bytes lie (stco or co64, stsc, stsz). A picture track starts at its last key frame
 *   (stss) at or before the cited second, so the first frame decodes; every track keeps the samples that start before the
 *   stretch's end. The allowed bytes are those samples' bytes, merged where they touch, plus every top-level box that is not
 *   media (ftyp, moov, free, uuid...) and the mdat box's own header, so a player can walk the boxes to the index.
 * Limits
 *   A fragmented recording (moof) keeps no sample tables and is refused (`PreviewWindowRefused`), as is one with no moov or a
 *   compact sample size table (stz2): the caller then shows no preview. A sample that starts before the end and runs past it
 *   is allowed whole, so a viewer may receive up to one sample (one frame, or one sound packet) past the end.
 */

/** A recording whose preview window cannot be worked out: the reason is in the message. */
export class PreviewWindowRefused extends Error {}

const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);

/** The boxes inside `bytes` from `start` to `end`: {type, at, size, body?, children?}; containers are read into. */
function boxesIn(bytes, start, end) {
  const boxes = [];
  for (let at = start; at + 8 <= end;) {
    let size = bytes.readUInt32BE(at);
    let header = 8;
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (size === 1) { size = Number(bytes.readBigUInt64BE(at + 8)); header = 16; }
    else if (size === 0) size = end - at;
    if (size < header || at + size > end) throw new PreviewWindowRefused(`the box ${type} at ${at} runs past its parent`);
    const box = { type, at, size };
    if (containers.has(type)) box.children = boxesIn(bytes, at + header, at + size);
    else box.body = bytes.subarray(at + header, at + size);
    boxes.push(box);
    at += size;
  }
  return boxes;
}

const child = (box, type) => box?.children?.find(one => one.type === type);
const path = (box, ...types) => types.reduce((at, type) => child(at, type), box);

/** The top-level boxes of a recording of `total` bytes, read with `readAt(at, length)` (a Buffer): 16 header bytes each. */
export async function topBoxesOf(readAt, total) {
  const boxes = [];
  for (let at = 0; at + 8 <= total;) {
    const head = await readAt(at, Math.min(16, total - at));
    let size = head.readUInt32BE(0);
    let header = 8;
    const type = head.toString('latin1', 4, 8);
    if (size === 1) { size = Number(head.readBigUInt64BE(8)); header = 16; }
    else if (size === 0) size = total - at;
    if (size < header || at + size > total) throw new PreviewWindowRefused(`the box ${type} at ${at} runs past the recording`);
    if (type === 'moof') throw new PreviewWindowRefused('the recording is kept in fragments (moof)');
    boxes.push({ type, at, size, header });
    at += size;
  }
  return boxes;
}

/** A full box's version (its first byte). */
const versionOf = body => body.readUInt8(0);

/** The timescale of a mvhd or mdhd body. */
const timescaleOf = body => (versionOf(body) === 1 ? body.readUInt32BE(20) : body.readUInt32BE(12));

/**
 * One track's samples: {kind, starts (seconds, presentation), places, sizes, keys (sample indexes of key frames, or
 * null when every sample is one)}.
 */
function samplesOf(trak, movieTimescale) {
  const kind = path(trak, 'mdia', 'hdlr')?.body.toString('latin1', 8, 12) ?? '';
  const mdhd = path(trak, 'mdia', 'mdhd');
  const stbl = path(trak, 'mdia', 'minf', 'stbl');
  if (!mdhd || !stbl) return null;
  const scale = timescaleOf(mdhd.body);
  const stts = child(stbl, 'stts'), stco = child(stbl, 'stco'), co64 = child(stbl, 'co64'), stsc = child(stbl, 'stsc'), stsz = child(stbl, 'stsz');
  if (child(stbl, 'stz2')) throw new PreviewWindowRefused(`the ${kind} track has a compact sample size table (stz2)`);
  if (!stts || !(stco || co64) || !stsc || !stsz || !scale) return null;
  const fixed = stsz.body.readUInt32BE(4), count = stsz.body.readUInt32BE(8);
  // Where the first edit of the edit list starts the media (an empty edit first shifts it later on the movie's time).
  let shift = 0;
  const elst = path(trak, 'edts', 'elst');
  if (elst) {
    const wide = versionOf(elst.body) === 1;
    for (let i = 0, n = elst.body.readUInt32BE(4), at = 8; i < n; i++, at += wide ? 20 : 12) {
      const duration = wide ? Number(elst.body.readBigUInt64BE(at)) : elst.body.readUInt32BE(at);
      const mediaTime = wide ? Number(elst.body.readBigInt64BE(at + 8)) : elst.body.readInt32BE(at + 4);
      if (mediaTime === -1) { shift += duration / movieTimescale; continue; }
      shift -= mediaTime / scale;
      break;
    }
  }
  const starts = new Float64Array(count), durations = new Uint32Array(count);
  for (let i = 0, n = stts.body.readUInt32BE(4), sample = 0, time = 0; i < n && sample < count; i++) {
    const run = stts.body.readUInt32BE(8 + 8 * i), delta = stts.body.readUInt32BE(12 + 8 * i);
    for (let k = 0; k < run && sample < count; k++, sample++, time += delta) {
      starts[sample] = time / scale + shift;
      durations[sample] = delta;
    }
  }
  const offsets = [];
  if (co64) for (let i = 0, n = co64.body.readUInt32BE(4); i < n; i++) offsets.push(Number(co64.body.readBigUInt64BE(8 + 8 * i)));
  else for (let i = 0, n = stco.body.readUInt32BE(4); i < n; i++) offsets.push(stco.body.readUInt32BE(8 + 4 * i));
  const runs = [];
  for (let i = 0, n = stsc.body.readUInt32BE(4); i < n; i++) runs.push({ first: stsc.body.readUInt32BE(8 + 12 * i), samples: stsc.body.readUInt32BE(12 + 12 * i) });
  if (!runs.length) return null;
  const places = new Float64Array(count), sizes = new Float64Array(count);
  let sample = 0;
  for (let chunk = 0, run = 0; chunk < offsets.length && sample < count; chunk++) {
    while (run + 1 < runs.length && runs[run + 1].first <= chunk + 1) run++;
    let at = offsets[chunk];
    for (let k = 0; k < runs[run].samples && sample < count; k++, sample++) {
      const size = fixed || stsz.body.readUInt32BE(12 + 4 * sample);
      places[sample] = at;
      sizes[sample] = size;
      at += size;
    }
  }
  if (sample !== count) throw new PreviewWindowRefused(`the ${kind} track's chunks hold ${sample} samples, its sizes ${count}`);
  const stss = child(stbl, 'stss');
  let keys = null;
  if (stss) {
    keys = [];
    for (let i = 0, n = stss.body.readUInt32BE(4); i < n; i++) keys.push(stss.body.readUInt32BE(8 + 4 * i) - 1);
    keys.sort((a, b) => a - b);
  }
  const ctts = child(stbl, 'ctts');
  const composition = new Int32Array(count);
  if (ctts) {
    const signed = versionOf(ctts.body) === 1;
    for (let i = 0, entries = ctts.body.readUInt32BE(4), sample = 0; i < entries; i++) {
      const run = ctts.body.readUInt32BE(8 + 8 * i);
      const offset = signed ? ctts.body.readInt32BE(12 + 8 * i) : ctts.body.readUInt32BE(12 + 8 * i);
      if (sample + run > count || offset > 0x7fffffff) throw new PreviewWindowRefused('bad composition times');
      composition.fill(offset, sample, sample + run);
      sample += run;
    }
  }
  return { kind, starts, places, sizes, keys, scale, durations, composition, trak };
}

/** Byte spans {from, to} (to exclusive), sorted and merged where they touch or overlap. */
function merged(spans) {
  const sorted = spans.filter(span => span.to > span.from).sort((a, b) => a.from - b.from);
  const out = [];
  for (const span of sorted) {
    const last = out.at(-1);
    if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else out.push({ from: span.from, to: span.to });
  }
  return out;
}

/** The first sample index whose start is at or after `time` (count when none). */
function firstAtOrAfter(starts, time) {
  let low = 0, high = starts.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (starts[mid] < time) low = mid + 1; else high = mid;
  }
  return low;
}

/**
 * The index of a recording, read once: `readAt(at, length)` answers a Buffer of exactly those bytes. Answers {total, duration
 * (seconds), boxes (top level), tracks}. Keep it per recording identity: the window of any second is then worked out from it.
 */
export async function recordingIndexOf(readAt, total) {
  if (!(Number.isSafeInteger(total) && total > 0)) throw new PreviewWindowRefused('the recording has no length');
  const boxes = await topBoxesOf(readAt, total);
  const moovBox = boxes.find(box => box.type === 'moov');
  if (!moovBox) throw new PreviewWindowRefused('the recording has no moov');
  const moov = boxesIn(await readAt(moovBox.at, moovBox.size), 0, moovBox.size)[0];
  const mvhd = child(moov, 'mvhd');
  if (!mvhd) throw new PreviewWindowRefused('the recording has no mvhd');
  const movieScale = timescaleOf(mvhd.body);
  const movieDuration = versionOf(mvhd.body) === 1 ? Number(mvhd.body.readBigUInt64BE(24)) : mvhd.body.readUInt32BE(16);
  const tracks = (moov.children ?? []).filter(box => box.type === 'trak').map(trak => samplesOf(trak, movieScale)).filter(Boolean);
  if (!tracks.length) throw new PreviewWindowRefused('the recording has no track with a sample table');
  return { total, duration: movieScale ? movieDuration / movieScale : 0, boxes, tracks, moov, movieScale };
}

/**
 * The byte spans that play `seconds` of the recording from `from` (seconds): {from (the key frame the picture starts at), to,
 * spans: [{from, to}] (bytes, to exclusive)}. `index` is `recordingIndexOf`'s answer.
 */
export function previewWindowOf(index, from, seconds) {
  if (!(Number.isFinite(from) && from >= 0)) throw new PreviewWindowRefused('the window must start at a second at or after 0');
  if (!(Number.isFinite(seconds) && seconds > 0)) throw new PreviewWindowRefused('the window must last more than 0 seconds');
  const end = from + seconds;
  // Every picture track starts at its last key frame at or before `from`; the window then starts at the earliest of those.
  let start = from;
  for (const track of index.tracks) {
    if (!track.keys || !track.keys.length) continue;
    let key = track.keys[0];
    for (const sample of track.keys) {
      if (track.starts[sample] <= from) key = sample;
      else break;
    }
    start = Math.min(start, track.starts[key]);
  }
  const spans = index.boxes.filter(box => box.type !== 'mdat').map(box => ({ from: box.at, to: box.at + box.size }));
  for (const box of index.boxes) if (box.type === 'mdat') spans.push({ from: box.at, to: box.at + box.header });
  for (const track of index.tracks) {
    // The sample playing at `start` (the last one that starts at or before it), then each one that starts before the end.
    let sample = firstAtOrAfter(track.starts, start);
    if (sample > 0 && !(track.starts[sample] === start)) sample -= 1;
    for (; sample < track.starts.length && track.starts[sample] < end; sample++) {
      spans.push({ from: track.places[sample], to: track.places[sample] + track.sizes[sample] });
    }
  }
  return { from: start, to: end, spans: merged(spans) };
}

/** The window that opens every byte of a recording of `total` bytes, for a viewer whose access opens the whole of it. */
export const wholeFile = total => ({ spans: [{ from: 0, to: total }] });

/**
 * The answer to one request's Range header (null: none) over a recording of `total` bytes, of which only `spans` may be read:
 *   {status: 206, from, to (inclusive), content_range} for the part of the asked range inside the span that holds its first
 *   byte (a player asks again from where the answer stopped), {status: 200, from: 0, to: total - 1} for a request with no Range
 *   when every byte is open, or {status: 416, content_range: 'bytes * /total'} for a range whose first byte is in no span, a
 *   range past the end, several ranges at once, or a header that is not a byte range.
 */
export function windowedRange(range, total, spans) {
  const refused = { status: 416, content_range: `bytes */${total}` };
  const whole = spans.length === 1 && spans[0].from === 0 && spans[0].to >= total;
  let first, last;
  if (range === null || range === undefined || range === '') {
    if (whole) return { status: 200, from: 0, to: total - 1 };
    first = 0; last = total - 1;
  } else {
    const asked = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!asked || (asked[1] === '' && asked[2] === '')) return refused;
    if (asked[1] === '') {
      const suffix = Number(asked[2]);
      if (!(suffix > 0)) return refused;
      first = Math.max(0, total - suffix); last = total - 1;
    } else {
      first = Number(asked[1]);
      last = asked[2] === '' ? total - 1 : Math.min(Number(asked[2]), total - 1);
      if (last < first) return refused;
    }
  }
  if (!Number.isSafeInteger(first) || first >= total) return refused;
  const span = spans.find(one => one.from <= first && first < one.to);
  if (!span) return refused;
  const to = Math.min(last, span.to - 1, total - 1);
  return { status: 206, from: first, to, content_range: `bytes ${first}-${to}/${total}` };
}

const integers = (words, signed = false) => {
  const buffer = Buffer.alloc(words.length * 4);
  words.forEach((word, index) => {
    if (signed) buffer.writeInt32BE(word, index * 4);
    else buffer.writeUInt32BE(word, index * 4);
  });
  return buffer;
};

const atom = (type, ...parts) => Buffer.concat([
  integers([8 + parts.reduce((size, part) => size + part.length, 0)]), Buffer.from(type, 'latin1'), ...parts,
]);

function timeEntries(type, values, signed = false) {
  const runs = [];
  for (const value of values) {
    const run = runs.at(-1);
    if (run?.value === value) run.count++;
    else runs.push({ count: 1, value });
  }
  return atom(type, integers([signed ? 0x01000000 : 0, runs.length]),
    ...runs.flatMap(({ count, value }) => [integers([count]), integers([value], signed)]));
}

function timedHeader(box, duration, at32, at64) {
  const body = Buffer.from(box.body);
  if (versionOf(body) === 1) body.writeBigUInt64BE(BigInt(duration), at64);
  else body.writeUInt32BE(duration, at32);
  return atom(box.type, body);
}

const pictureTime = (track, sample) => track.starts[sample] + track.composition[sample] / track.scale;

function atOrBefore(starts, when) {
  const at = firstAtOrAfter(starts, when);
  return Math.max(0, at - Number(starts[at] !== when));
}

function firstPicture(track, start) {
  if (!track.keys?.length) return atOrBefore(track.starts, start);
  let key = track.keys[0];
  for (const sample of track.keys) {
    if (pictureTime(track, sample) > start) break;
    key = sample;
  }
  return key;
}

function compactTrack({ track, first, descriptions, selected }, mediaAt, origin, movieScale, duration) {
  const media = child(track.trak, 'mdia'), minf = child(media, 'minf');
  const picture = track.kind === 'vide';
  const deltas = selected.map(({ sample }) => track.durations[sample]);
  const composition = selected.map(({ sample }) => track.composition[sample]);
  const count = selected.length;
  const sync = track.keys?.filter(sample => sample >= first && sample < first + count);
  const tables = atom('stbl', atom('stsd', descriptions.body), timeEntries('stts', deltas),
    ...(composition.some(value => value !== 0) ? [timeEntries('ctts', composition, composition.some(value => value < 0))] : []),
    atom('stsc', integers([0, 1, 1, 1, 1])),
    atom('stsz', integers([0, 0, count, ...selected.map(({ size }) => size)])),
    atom('stco', integers([0, count, ...selected.map(({ offset }) => mediaAt + offset)])),
    ...(sync ? [atom('stss', integers([0, sync.length, ...sync.map(sample => sample - first + 1)]))] : []));
  const mediaTime = Math.round((origin - track.starts[first]) * track.scale);
  const lead = Math.min(duration, Math.max(0, Math.round(-mediaTime * movieScale / track.scale)));
  const edit = (length, at) => Buffer.concat([integers([length]), integers([at], true), integers([0x10000])]);
  const edits = atom('edts', atom('elst', integers([0, lead > 0 ? 2 : 1]),
    ...(lead > 0 ? [edit(lead, -1)] : []), edit(duration - lead, Math.max(0, mediaTime))));
  const info = child(minf, picture ? 'vmhd' : 'smhd');
  const dinf = atom('dinf', atom('dref', integers([0, 1]), atom('url ', integers([1]))));
  return atom('trak', timedHeader(child(track.trak, 'tkhd'), duration, 20, 28), edits,
    atom('mdia', timedHeader(child(media, 'mdhd'), deltas.reduce((sum, delta) => sum + delta, 0), 16, 24),
      atom('hdlr', child(media, 'hdlr').body), atom('minf', atom(info.type, info.body), dinf, tables)));
}

/** In-memory MP4 header and the original packet ranges to stream behind it, in a contiguous virtual address space. */
export function compactPreviewOf(index, from, seconds) {
  if (!Number.isFinite(from) || from < 0 || !(Number.isFinite(seconds) && seconds > 0)) {
    throw new PreviewWindowRefused('the preview needs a nonnegative start and a positive duration');
  }
  const picture = index.tracks.find(track => track.kind === 'vide' && track.starts.length > 0);
  if (!picture || !index.movieScale) throw new PreviewWindowRefused('the recording has no indexed picture');
  const pictureStart = firstPicture(picture, from);
  const origin = Math.min(from, picture.starts[pictureStart]);
  const end = Math.min(index.duration, from + seconds);
  if (!(end > from)) throw new PreviewWindowRefused('the cited second is past the recording');
  const duration = Math.round((end - origin) * index.movieScale);
  const data = index.boxes.filter(box => box.type === 'mdat');
  const tracks = [], packets = [];

  for (const track of index.tracks) {
    if (track !== picture && track.kind !== 'soun') continue;
    const first = track === picture ? pictureStart : atOrBefore(track.starts, origin);
    const selected = [];
    const descriptions = path(track.trak, 'mdia', 'minf', 'stbl', 'stsd');
    if (!descriptions || descriptions.body.length < 24 || descriptions.body.readUInt32BE(4) !== 1 ||
        descriptions.body.readUInt16BE(22) !== 1) throw new PreviewWindowRefused('the track uses a different sample reference');
    for (let sample = first; sample < track.starts.length; sample++) {
      if (track.starts[sample] >= end || pictureTime(track, sample) >= end) break;
      const at = track.places[sample], size = track.sizes[sample];
      if (!data.some(box => box.at + box.header <= at && at + size <= box.at + box.size)) {
        throw new PreviewWindowRefused('a sample points outside the recording data');
      }
      const entry = { at, size, sample, offset: 0 };
      selected.push(entry);
      packets.push(entry);
    }
    if (selected.length) tracks.push({ track, first, descriptions, selected });
  }
  if (!tracks.some(entry => entry.track === picture)) throw new PreviewWindowRefused('no picture is inside the preview');
  packets.sort((left, right) => left.at - right.at);
  const spans = [];
  let length = 0, last = 0;
  for (const packet of packets) {
    if (packet.at < last) throw new PreviewWindowRefused('recording samples overlap');
    packet.offset = length;
    const previous = spans.at(-1);
    last = packet.at + packet.size;
    if (previous?.to === packet.at) previous.to = last;
    else spans.push({ at: length, from: packet.at, to: last });
    length += packet.size;
  }
  if (length > 0xffffffff - 8) throw new PreviewWindowRefused('the preview is too large for a compact MP4');

  const ftyp = atom('ftyp', Buffer.from('isom'), integers([0x200]), Buffer.from('isomiso2mp41'));
  const moov = mediaAt => atom('moov', timedHeader(child(index.moov, 'mvhd'), duration, 16, 24),
    ...tracks.map(track => compactTrack(track, mediaAt, origin, index.movieScale, duration)));
  const mediaAt = ftyp.length + moov(0).length + 8;
  if (length + mediaAt > 0xffffffff) throw new PreviewWindowRefused('the compact recording offset is too large');
  const header = Buffer.concat([ftyp, moov(mediaAt), integers([8 + length]), Buffer.from('mdat')]);
  return { header, spans, length: header.length + length, mediaStart_s: from - origin };
}
