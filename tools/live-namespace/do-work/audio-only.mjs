/**
 * live-namespace/do-work/audio-only.mjs
 * Purpose
 *   The sound of a recording as a file of its own, made from the recording's index, so a sound reader (word timing, search by
 *   what was said, loudness, contacts) reads only the sound's bytes and never the picture's. The recording's moov names, for its
 *   sound track, where each chunk of samples lies (stco or co64), how many samples each chunk holds (stsc) and each sample's size
 *   (stsz). This makes a new MP4 that holds only that track: the source's ftyp, a moov with the sound track unchanged except its
 *   chunk offsets (written as co64, pointing into a new mdat), and an mdat that is the sound's chunks one after another. Nothing
 *   of the mdat is stored: each byte of it is a byte of the source at a known place (`chunks`), read when a reader asks for it.
 *   A decoder sees the same track, the same edit list, the same samples and the same times, so it decodes the same sound as
 *   `ffmpeg -vn` on the source; and it seeks in the new file's index, so a reader that asks for 40 s reads about 40 s of sound.
 * Why (Dec 2 2026)
 *   The short-form editor re-timed 40 s of words and read 680,106,938 bytes from Files: the sound sits between the frames of a 4K
 *   picture, so reading it from the recording reads the picture too.
 * Limits
 *   A recording kept in fragments (moof) has no chunk table and is refused (`AudioOnlyRefused`), as is one with no sound track
 *   or a compact sample size table (stz2); the caller reads the recording itself then.
 */

/** A recording this can not make a sound-only file of: the reason is in the message. */
export class AudioOnlyRefused extends Error {}

const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf']);

/** The boxes in `bytes` from `start` to `end`: {type, at, size, header, body?, children?}. Containers are read into. */
export function boxesOf(bytes, start = 0, end = bytes.length) {
  const boxes = [];
  for (let at = start; at + 8 <= end;) {
    let size = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    let header = 8;
    if (size === 1) {
      size = Number(bytes.readBigUInt64BE(at + 8));
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) throw new AudioOnlyRefused('the box ' + type + ' at ' + at + ' runs past its parent');
    const box = { type, at, size, header };
    if (containers.has(type)) box.children = boxesOf(bytes, at + header, at + size);
    else box.body = bytes.subarray(at + header, at + size);
    boxes.push(box);
    at += size;
  }
  return boxes;
}

const child = (box, type) => box.children?.find(one => one.type === type);
const path = (box, ...types) => types.reduce((at, type) => at && child(at, type), box);

/** A box of `type` around `body`. */
function box(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

/** The bytes of a parsed box, with the box `replace` names put in for its own (by identity) and any `drop` left out. */
function write(one, replace) {
  if (replace.has(one)) return replace.get(one);
  if (!one.children) return box(one.type, one.body);
  return box(one.type, Buffer.concat(one.children.filter(kid => !replace.has(kid) || replace.get(kid)).map(kid => write(kid, replace))));
}

/** Where each chunk of a track lies in the source and how long it is, from its stbl. */
export function chunksOf(stbl) {
  const stco = child(stbl, 'stco'), co64 = child(stbl, 'co64'), stsc = child(stbl, 'stsc'), stsz = child(stbl, 'stsz');
  if (child(stbl, 'stz2')) throw new AudioOnlyRefused('the sound track has a compact sample size table (stz2)');
  if (!(stco || co64) || !stsc || !stsz) throw new AudioOnlyRefused('the sound track has no chunk table (a fragmented recording)');
  const offsets = [];
  if (co64) for (let i = 0, n = co64.body.readUInt32BE(4); i < n; i++) offsets.push(Number(co64.body.readBigUInt64BE(8 + 8 * i)));
  else for (let i = 0, n = stco.body.readUInt32BE(4); i < n; i++) offsets.push(stco.body.readUInt32BE(8 + 4 * i));
  const runs = [];
  for (let i = 0, n = stsc.body.readUInt32BE(4); i < n; i++) {
    runs.push({ first: stsc.body.readUInt32BE(8 + 12 * i), samples: stsc.body.readUInt32BE(12 + 12 * i) });
  }
  const fixed = stsz.body.readUInt32BE(4), count = stsz.body.readUInt32BE(8);
  const sizeOf = sample => fixed || stsz.body.readUInt32BE(12 + 4 * sample);
  const chunks = [];
  let sample = 0;
  for (let chunk = 0, run = 0; chunk < offsets.length; chunk++) {
    while (run + 1 < runs.length && runs[run + 1].first <= chunk + 1) run++;
    let length = 0;
    for (let k = 0; k < runs[run].samples && sample < count; k++, sample++) length += sizeOf(sample);
    chunks.push({ sourceAt: offsets[chunk], length });
  }
  if (sample !== count) throw new AudioOnlyRefused('the sound track\'s chunks hold ' + sample + ' samples, its sizes ' + count);
  return chunks;
}

/** The sound track (the first track whose handler is `soun`) of a parsed moov, or the one at `track` among the sound tracks. */
export function soundTrack(moov, track = 0) {
  const sound = (moov.children ?? []).filter(one => one.type === 'trak' && path(one, 'mdia', 'hdlr')?.body.toString('latin1', 8, 12) === 'soun');
  if (!sound[track]) throw new AudioOnlyRefused('the recording has no sound track' + (track ? ' ' + track : ''));
  return sound[track];
}

/**
 * The sound-only file of a recording: `ftyp` and `moov` are the source's boxes' bytes. Answers its `size`, its `head` (ftyp, the
 * new moov and the mdat's header, kept in memory) and its `chunks` ({at, sourceAt, length}: where each chunk lies in the new file
 * and in the source), in order.
 */
export function audioOnly({ ftyp, moov: moovBytes, track = 0 }) {
  const [moov] = boxesOf(moovBytes);
  if (moov?.type !== 'moov') throw new AudioOnlyRefused('the index is not a moov box');
  const trak = soundTrack(moov, track);
  const stbl = path(trak, 'mdia', 'minf', 'stbl');
  const chunks = chunksOf(stbl);
  if (!chunks.length) throw new AudioOnlyRefused('the sound track\'s index holds no samples (a recording kept in fragments)');
  const dataBytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const offsetBox = child(stbl, 'co64') ?? child(stbl, 'stco');
  // The new moov: mvhd and the sound track, nothing else (other tracks, iods, udta and meta name things that are not here).
  const keep = new Set([child(moov, 'mvhd'), trak]);
  const build = offsets => {
    const table = Buffer.alloc(8 + 8 * offsets.length);
    table.writeUInt32BE(offsets.length, 4);
    offsets.forEach((offset, i) => table.writeBigUInt64BE(BigInt(offset), 8 + 8 * i));
    const replace = new Map([[offsetBox, box('co64', table)]]);
    for (const other of moov.children) if (!keep.has(other)) replace.set(other, null);
    return write(moov, replace);
  };
  const ftypBytes = ftyp ?? box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2mp41', 'latin1'));
  const moovLength = build(chunks.map(() => 0)).length;
  const large = dataBytes + 8 > 0xffffffff;
  const mdatHead = Buffer.alloc(large ? 16 : 8);
  if (large) {
    mdatHead.writeUInt32BE(1);
    mdatHead.write('mdat', 4, 'latin1');
    mdatHead.writeBigUInt64BE(BigInt(dataBytes + 16), 8);
  } else {
    mdatHead.writeUInt32BE(dataBytes + 8);
    mdatHead.write('mdat', 4, 'latin1');
  }
  let at = ftypBytes.length + moovLength + mdatHead.length;
  const placed = chunks.map(chunk => { const one = { at, ...chunk }; at += chunk.length; return one; });
  const head = Buffer.concat([ftypBytes, build(placed.map(chunk => chunk.at)), mdatHead]);
  if (head.length !== placed[0]?.at && placed.length) throw new Error('the new moov changed size while it was written');
  return { size: head.length + dataBytes, head, chunks: placed };
}

/**
 * The top-level ftyp and moov of a recording, read with `readAt(at, length)` (a Buffer) from a recording of `total` bytes: each box
 * header is 16 bytes, the moov and ftyp are read whole, nothing of the mdat is read.
 */
export async function indexOf(readAt, total) {
  let ftyp = null;
  for (let at = 0; at + 8 <= total;) {
    const head = await readAt(at, Math.min(16, total - at));
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    if (size === 1) size = Number(head.readBigUInt64BE(8));
    else if (size === 0) size = total - at;
    if (size < 8 || at + size > total) throw new AudioOnlyRefused('the box ' + type + ' at ' + at + ' runs past the recording');
    if (type === 'ftyp') ftyp = await readAt(at, size);
    if (type === 'moov') return { ftyp, moov: await readAt(at, size) };
    if (type === 'moof') throw new AudioOnlyRefused('the recording is kept in fragments (moof)');
    at += size;
  }
  throw new AudioOnlyRefused('the recording has no moov');
}

/**
 * The reads that bring the new file's bytes `first`..`end` from the source: runs of chunks whose source places are no more than
 * `gap` bytes apart, each one read of at most `most` bytes (a single chunk longer than that is one read of its own)
 * ({sourceAt, length, chunks}). The head is not in them.
 */
export function readsFor(layout, first, end, gap = 0, most = Infinity) {
  const { chunks } = layout;
  let low = 0, high = chunks.length - 1, start = chunks.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (chunks[mid].at + chunks[mid].length > first) { start = mid; high = mid - 1; } else low = mid + 1;
  }
  const reads = [];
  for (let i = start; i < chunks.length && chunks[i].at <= end; i++) {
    const chunk = chunks[i];
    const last = reads.at(-1);
    if (last && chunk.sourceAt >= last.sourceAt + last.length && chunk.sourceAt - (last.sourceAt + last.length) <= gap &&
        chunk.sourceAt + chunk.length - last.sourceAt <= most) {
      last.length = chunk.sourceAt + chunk.length - last.sourceAt;
      last.chunks.push(chunk);
    } else {
      reads.push({ sourceAt: chunk.sourceAt, length: chunk.length, chunks: [chunk] });
    }
  }
  return reads;
}
