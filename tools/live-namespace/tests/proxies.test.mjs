// Smaller copies of a recording's picture (do-work/proxies.json, make-proxies.mjs, files-stream.mjs `?for=READER`): a reader whose
// need a kept copy meets is served the copy, any other the original; a recording with no copy yet is served the original and
// noted, the first asked made first, under the day's budget; a copy keeps the original's frame rate with a key frame every
// group_seconds of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kindFor, needOf, proxies, sameSettings, streamServer } from '../do-work/files-stream.mjs';
import { copyArgs, drain, groupFrames, makeProxy, wantedOf } from '../do-work/make-proxies.mjs';
import { noLimitBytes } from '../do-work/caller-read-budget.mjs';
import { released } from './released-callers.mjs';

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const words = query => new URLSearchParams(query);
const identityOf = bytes => '1f:' + createHash('sha256').update(bytes).digest('hex');

test('each reader is served the smallest copy that meets its need, and colour and faces the original', () => {
  assert.equal(kindFor(needOf(words('for=ties')))?.name, '540p');
  assert.equal(kindFor(needOf(words('for=movement-boxes')))?.name, '540p');
  assert.equal(kindFor(needOf(words('for=faces'))), null, 'faces need about 1080p');
  assert.equal(kindFor(needOf(words('for=colour'))), null, 'colour needs the original');
  assert.equal(kindFor(needOf(words('min_height=300')))?.name, '540p');
  assert.equal(kindFor(needOf(words('min_height=300&colour=1'))), null);
  assert.equal(needOf(words('caller=x')), null, 'a reader that states no need reads the original');
  // The colour-measuring copy (Dec 4 2026): a reader asks for it by kind, in its row or on the request; no height picks it, and a
  // reader of colour that names no kind is still served the original.
  assert.deepEqual(kindFor(needOf(words('for=colour-match'))), proxies.kinds.find(kind => kind.name === '540p-colour'));
  assert.equal(kindFor(needOf(words('for=colour-match')))?.crf, 10);
  assert.equal(kindFor(needOf(words('kind=540p-colour')))?.colour, true);
  assert.equal(kindFor(needOf(words('kind=540p')))?.name, '540p');
  assert.equal(kindFor(needOf(words('kind=no-such-kind'))), null, 'an unknown kind is served the original');
  for (const reader of ['ties', 'shot-match', 'framing', 'lip-sync']) assert.equal(kindFor(needOf(words('for=' + reader)))?.name, '540p', reader);
  assert.equal(kindFor(needOf(words('min_height=1')))?.colour, undefined, 'a height never picks the colour kind');
  assert.ok(proxies.read_again.queue_for.includes('colour-match'), 'its copy is made at the first ask');
  assert.equal(groupFrames(119.88, proxies.kinds[0]), 4, 'the group is seconds of the original frame rate');
  assert.equal(groupFrames(59.94, proxies.kinds[0]), 2);
  assert.equal(groupFrames(29.97, proxies.kinds[0]), 1);
});

test('the preview reads a 10-bit 1080p copy by kind, made at its first ask, and a copy made with other pixels is made again', () => {
  const kind = kindFor(needOf(words('for=preview')));
  assert.deepEqual([kind?.name, kind?.height, kind?.pix_fmt, kind?.colour], ['1080p-grade', 1080, 'yuv420p10le', true]);
  assert.ok(proxies.read_again.queue_for.includes('preview'), 'its copy is made at the first ask');
  assert.equal(kindFor(needOf(words('for=faces'))), null, 'a colour kind is never picked by height: faces still read the original');
  const args = copyArgs('in.mp4', 'out.mp4', kind, 23.976);
  assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p10le');
  assert.equal(args[args.indexOf('-g') + 1], '24', 'a key frame each second of the original rate');
  const plain = proxies.kinds.find(one => one.name === '540p');
  assert.equal(copyArgs('in.mp4', 'out.mp4', plain, 30)[copyArgs('in.mp4', 'out.mp4', plain, 30).indexOf('-pix_fmt') + 1], 'yuv420p');
  const kept = { height: 1080, group_seconds: 1, crf: 16, preset: 'veryfast', pix_fmt: 'yuv420p10le' };
  assert.equal(sameSettings(kept, kind), true);
  assert.equal(sameSettings({ ...kept, pix_fmt: 'yuv420p' }, kind), false, 'an 8-bit copy is made again as 10-bit');
  assert.equal(sameSettings({ height: 540, group_seconds: 0.034, crf: 23, preset: 'veryfast' }, plain), true, 'a copy kept before pix_fmt was recorded is 8-bit');
});

function files(byIdentity, results) {
  const read = async (identity, offset, length) => {
    const bytes = byIdentity.get(identity);
    if (!bytes || offset + length > bytes.length) throw Object.assign(new Error('Files rejected the raw range'), { permanent: true });
    return { total: bytes.length, bytes: Buffer.from(bytes.subarray(offset, offset + length)) };
  };
  read.call = async (name, args) => {
    if (name === 'read_file_results') return { results: results.has(args.identity + ' ' + args.kind) ? [{ value: results.get(args.identity + ' ' + args.kind) }] : [] };
    if (name === 'record_file_results') { for (const one of args.results) results.set(one.identity + ' ' + one.kind, one.value); return { recorded: args.results.length }; }
    if (name === 'find_file') return { byte_length: byIdentity.get(args.name_or_identity)?.length ?? 0, name: '/2026-12-01/IMG_0001.MOV' };
    throw new Error('no ' + name);
  };
  return read;
}

test('a kept copy is served under the original address to a reader it meets; faces get the original; a miss is noted', async () => {
  const original = Buffer.alloc(300000, 7), copy = Buffer.alloc(20000, 9), other = Buffer.alloc(50000, 3);
  const [o, c, x] = [original, copy, other].map(identityOf);
  const kind = proxies.kinds[0];
  const now = { height: kind.height, group_seconds: kind.group_seconds, crf: kind.crf, preset: kind.preset };
  const results = new Map([[o + ' proxy-540p', { identity: c, ...now }]]);
  const folder = mkdtempSync(join(tmpdir(), 'proxies-'));
  released(['unnamed', 'nxn'], { folder });
  const asked = [];
  const { server, route } = streamServer({ identities: [o, x], read: files(new Map([[o, original], [c, copy], [x, other]]), results),
    waitSeconds: 5, proxy_folder: folder, backfill: at => asked.push(at) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try {
    const tie = await fetch(base + o + '?for=ties');
    assert.equal(tie.headers.get('x-files-served'), 'proxy-540p ' + c);
    assert.deepEqual(Buffer.from(await tie.arrayBuffer()), copy);
    const face = await fetch(base + o + '?for=faces');
    assert.equal(face.headers.get('x-files-served'), 'original');
    assert.equal((await face.arrayBuffer()).byteLength, original.length);
    const plain = await fetch(base + o);
    assert.equal(plain.headers.get('x-files-served'), 'original');
    await plain.arrayBuffer();
    // No copy yet: the original now, and the recording noted for the backfill.
    const miss = await fetch(base + x + '?for=framing&caller=nxn');
    assert.equal(miss.headers.get('x-files-served'), 'original');
    assert.equal((await miss.arrayBuffer()).byteLength, other.length);
    assert.deepEqual(wantedOf(folder), [{ identity: x, kind: '540p', caller: 'nxn', read_cap_bytes: noLimitBytes }]);
    assert.deepEqual(asked, [folder]);
    // A copy made with other settings than its kind's now is not served: the original, and the copy noted to be made again.
    results.set(x + ' proxy-540p', { identity: c, ...now, group_seconds: 0.2 });
    const { server: second, route: again } = streamServer({ identities: [x], read: files(new Map([[x, other], [c, copy]]), results),
      waitSeconds: 5, proxy_folder: folder, backfill: at => asked.push(at) });
    await new Promise(resolve => second.listen(0, '127.0.0.1', resolve));
    try {
      const stale = await fetch('http://127.0.0.1:' + second.address().port + again + x + '?for=framing');
      assert.equal(stale.headers.get('x-files-served'), 'original');
      await stale.arrayBuffer();
      assert.equal(asked.length, 2);
    } finally {
      second.closeAllConnections();
      second.close();
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a recording with no copy is looked up again: a copy kept while the stream runs is served once the stream asks again', async () => {
  const original = Buffer.alloc(80000, 5), copy = Buffer.alloc(9000, 6);
  const [o, c] = [original, copy].map(identityOf);
  const results = new Map();
  const kind = proxies.kinds[0];
  const again = mkdtempSync(join(tmpdir(), 'proxies-again-'));
  released(['unnamed'], { folder: again });
  const { server, route } = streamServer({ identities: [o], read: files(new Map([[o, original], [c, copy]]), results), waitSeconds: 5,
    proxy_folder: again, backfill: () => {}, proxy_look_again_ms: 200 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = 'http://127.0.0.1:' + server.address().port + route + o + '?for=ties';
  try {
    const before = await fetch(address);
    assert.equal(before.headers.get('x-files-served'), 'original');
    await before.arrayBuffer();
    results.set(o + ' proxy-540p', { identity: c, height: kind.height, group_seconds: kind.group_seconds, crf: kind.crf, preset: kind.preset });
    const soon = await fetch(address);
    assert.equal(soon.headers.get('x-files-served'), 'original', 'within the wait the stream trusts what it found');
    await soon.arrayBuffer();
    await new Promise(resolve => setTimeout(resolve, 300));
    const later = await fetch(address);
    assert.equal(later.headers.get('x-files-served'), 'proxy-540p ' + c);
    assert.deepEqual(Buffer.from(await later.arrayBuffer()), copy);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the backfill makes the first asked first, each once, and stops at the day budget', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'proxies-drain-'));
  const line = (identity, kind = '540p') => JSON.stringify({ identity, kind, at: new Date().toISOString() }) + '\n';
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(letter => '1f:' + letter.repeat(64));
  appendFileSync(join(folder, 'wanted.jsonl'), line(b) + line(a) + line(b) + line(c));
  const sizes = { [a]: 40, [b]: 50, [c]: 30, [d]: 10, [e]: 10 };
  const read = { call: async (name, args) => ({ byte_length: sizes[args.name_or_identity] }) };
  const made = [];
  const answer = await drain({ folder, read, budget: 100, today: () => '2026-12-02',
    make: async ({ identity }) => { made.push(identity); return { value: { identity: 'copy-' + identity }, read_bytes: sizes[identity] }; } });
  // b (50) then a (40) fit in 100; c (30) would pass it and waits for the next day.
  assert.deepEqual(made, [b, a]);
  assert.equal(answer.made.length, 2);
  assert.deepEqual(wantedOf(folder), [{ identity: c, kind: '540p' }]);
  const tomorrow = await drain({ folder, read, budget: 100, today: () => '2026-12-03', make: async ({ identity }) => { made.push(identity); return { value: {}, read_bytes: 30 }; } });
  assert.deepEqual(made, [b, a, c]);
  assert.equal(tomorrow.made.length, 1);
  // A failure is not done: the drain stops, and the next drain makes it again.
  appendFileSync(join(folder, 'wanted.jsonl'), line(d) + line(e));
  let fail = true;
  const tried = [];
  const make = async ({ identity }) => { tried.push(identity); if (fail) throw new Error('fetch failed'); return { value: {}, read_bytes: 1 }; };
  await drain({ folder, read, budget: 1000, today: () => '2026-12-04', make });
  assert.deepEqual(tried, [d], 'the drain stops at a failure');
  assert.deepEqual(wantedOf(folder).map(one => one.identity), [d, e]);
  fail = false;
  await drain({ folder, read, budget: 1000, today: () => '2026-12-04', make });
  assert.deepEqual(tried.slice(1), [d, e]);
  assert.deepEqual(wantedOf(folder), []);
});

test('a copy keeps the original frame rate, a key frame every group_seconds of it, at the kind height, and is recorded on the original',
  { skip: !ffmpeg && 'ffmpeg is not here' }, async () => {
    const folder = mkdtempSync(join(tmpdir(), 'proxies-make-'));
    const file = join(folder, 'source.mp4');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=60:duration=3', '-c:v', 'libx264',
      '-preset', 'ultrafast', '-g', '120', file]);
    assert.equal(made.status, 0, String(made.stderr));
    const source = readFileSync(file);
    const identity = identityOf(source);
    const results = new Map();
    let kept = null;
    const answer = await makeProxy({ identity, read: files(new Map([[identity, source]]), results), folder,
      keepFile: async path => { kept = readFileSync(path); writeFileSync(join(folder, 'kept.mp4'), kept); return { identity: identityOf(kept), name: '/2026-12-01/IMG_0001.540p.mp4', bytes: kept.length }; } });
    // The original read once, in order: its bytes and the probe's look at its first bytes and index, no second pass.
    assert.ok(answer.read_bytes >= source.length && answer.read_bytes <= source.length + 64 * 1024, `read ${answer.read_bytes} of ${source.length}`);
    const value = results.get(identity + ' proxy-540p');
    assert.equal(value.identity, identityOf(kept));
    assert.deepEqual([value.height, value.fps, value.group_frames, value.crf], [540, 60, 2, proxies.kinds[0].crf]);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height,avg_frame_rate:packet=flags',
      '-of', 'json', join(folder, 'kept.mp4')]);
    const facts = JSON.parse(probe.stdout);
    assert.equal(facts.streams[0].height, 540);
    assert.equal(facts.streams[0].avg_frame_rate, '60/1');
    const keys = facts.packets.map((packet, at) => packet.flags.startsWith('K') ? at : -1).filter(at => at >= 0);
    assert.deepEqual(keys.slice(0, 4), [0, 2, 4, 6], 'a key frame every 0.034 s of 60 fps');
    // Made once: asked again, nothing is read.
    assert.equal((await makeProxy({ identity, read: files(new Map([[identity, source]]), results), folder })).read_bytes, 0);
    // A copy kept with other settings (the kind changed since) is made again.
    results.set(identity + ' proxy-540p', { ...value, group_seconds: 0.2 });
    const again = await makeProxy({ identity, read: files(new Map([[identity, source]]), results), folder,
      keepFile: async path => { const bytes = readFileSync(path); return { identity: identityOf(bytes), name: '/2026-12-01/IMG_0001.540p.mp4', bytes: bytes.length }; } });
    assert.ok(again.read_bytes >= source.length && results.get(identity + ' proxy-540p').group_seconds === proxies.kinds[0].group_seconds);
  });

test('the backfill holds a copy asked for under a label no lead released, and makes it once the label is released', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'proxies-unreleased-'));
  const a = '1f:' + 'a'.repeat(64);
  appendFileSync(join(folder, 'wanted.jsonl'), JSON.stringify({ identity: a, kind: '540p', caller: 'invented', read_cap_bytes: 1000, at: new Date().toISOString() }) + '\n');
  const read = { call: async () => ({ byte_length: 40 }) };
  const made = [];
  const make = async ({ identity }) => { made.push(identity); return { value: {}, read_bytes: 40 }; };
  await drain({ folder, read, budget: 1000, today: () => '2026-12-02', make });
  assert.deepEqual(made, []);
  released(['invented'], { folder, cap_bytes: 1000 });
  await drain({ folder, read, budget: 1000, today: () => '2026-12-02', make });
  assert.deepEqual(made, [a]);
});
