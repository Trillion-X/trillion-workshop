// All posts, accounts, complete-rule facts and test media are synthetic. No network or canonical records are touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { factsFromVideoProbe, measureVideo, measureMp4Layout } from '../../media-composition/do-work/render-an-edit.mjs';
import { mediaFacts, readyFor } from '../read-data/post-ready.mjs';
import { draftAPost, checkAPost } from '../read-data/posts.mjs';
import { approvalValues } from '../read-data/post-shape.mjs';
import settings from '../read-data/posts.json' with { type: 'json' };
import places from '../read-data/post-places.json' with { type: 'json' };

const evidence = mkdtempSync(join(tmpdir(), 'post-technical-facts-'));
after(() => rmSync(evidence, { recursive:true, force:true }));
const place = places.places.find(row => row.id === 'post-place:instagram');
const file = { identity: '1f:' + 'a'.repeat(64), media_type: 'video/mp4', byte_length: 1000000 };
// This is a pure checker fixture, not a measured-media receipt or approval.
const knownFixture = {
  duration_seconds: 32, width: 1080, height: 1920, fps: 30,
  has_audio: true, video_codec: 'h264', chroma_subsampling: '4:2:0', field_order: 'progressive',
  video_average_bitrate_bps: 1000000, moov_before_mdat: true, has_edit_lists: false,
  audio_codec: 'aac', audio_sample_rate_hz: 48000, audio_channels: 2,
};
const check = (facts = knownFixture, postFormat = 'reel', chosenPlace = place) => readyFor({
  place: chosenPlace, account: { ready: true }, words: 'Synthetic test.', chosen: {},
  media: { found: true, media_type: 'video/mp4', facts: mediaFacts(file, facts) }, settings, postFormat,
});
const account = 'service_connection:instagram:synthetic-profile';
const connection = { id: 'connection:' + encodeURIComponent(account), type: 'connection', value: {
  connection_id: account, vendor: 'instagram', plain: { ig_user_id: 'synthetic-account' }, held: ['access_token'],
} };
let measured;
before(() => {
  const output = fileURLToPath(new URL('./fixtures/instagram-technical-facts.mp4', import.meta.url));
  measured = measureVideo(output);
  writeFileSync(join(evidence, 'actual-synthetic-probe.json'), JSON.stringify({
    scope: 'Existing synthetic fixture only; measured on this test host; no protected media or provider upload.',
    node: process.version,
    ffprobe: execFileSync('ffprobe', ['-version'], { encoding: 'utf8' }).split('\n')[0],
    measured,
    readiness: check(measured),
  }, null, 2) + '\n');
});

test('actual original ffprobe owner reports synthetic encoded bytes, codecs, rates and audio facts', () => {
  assert.equal(measured.video_codec, 'h264');
  assert.equal(measured.audio_codec, 'aac');
  assert.equal(measured.audio_sample_rate_hz, 48000);
  assert.equal(measured.audio_channels, 2);
  assert.equal(measured.width, 64); assert.equal(measured.height, 96); assert.equal(measured.fps, 30);
  assert.equal(measured.chroma_subsampling, '4:2:0');
  assert.ok(measured.bytes > 0 && measured.video_average_bitrate_bps > 0);
  assert.ok(measured.container_format_name.includes('mov'));
  assert.equal(measured.duration_seconds, 3);
});

test('actual atom findings are separate from explicitly unmeasured VBR, GOP and nominal audio', () => {
  const result = check(measured);
  assert.equal(result.ready, false);
  const unknown = result.not_checked.map(row => row.check);
  for (const key of ['video_vbr_maximum', 'closed_gop', 'audio_nominal_bitrate']) assert.ok(unknown.includes(key), key);
  assert.ok(result.problems.some(row => row.check === 'required_has_edit_lists'));
  assert.equal(measured.container_layout_probe.edit_list_count, 2);
  assert.equal(measured.container_layout_probe.bytes_read, 128);
  assert.equal(Object.hasOwn(measured, 'video_peak_bitrate_bps'), false);
  assert.equal(measured.moov_before_mdat, true, 'actual atom offsets, not the encoder request, establish header order');
});

test('requested encodes and averages cannot be promoted to peak-rate or compatibility proof', () => {
  const result = mediaFacts(file, { target_bitrate: '25M', audio_bitrate: '128k', maxrate: '25M',
    video_average_bitrate_bps: 1000000, total_average_bitrate_bps: 1100000, approved: true,
    video_peak_bitrate_bps: 1, closed_gop: true, audio_bitrate_128kbps_verified: true });
  assert.deepEqual(Object.keys(result).sort(), ['byte_length', 'total_average_bitrate_bps', 'video_average_bitrate_bps']);
  assert.ok(check(result).not_checked.length > 0);
});

test('unknown and malformed metadata are absent rather than invented zeros or target fallbacks', () => {
  const facts = factsFromVideoProbe({ streams: [{ codec_type: 'video', avg_frame_rate: '0/0', bit_rate: 'N/A',
    field_order: 'unknown', pix_fmt: 'new-unrecognized-format' }], format: { duration: 'N/A' } }, 123);
  assert.equal(facts.fps, null); assert.equal(facts.video_average_bitrate_bps, null);
  assert.equal(facts.field_order, null); assert.equal(facts.chroma_subsampling, null);
  assert.equal(facts.duration_seconds, null);
  const extreme = factsFromVideoProbe({ streams: [{ codec_type: 'video', avg_frame_rate: '1e308/1e-308' }] }, 123);
  assert.equal(extreme.fps, null);
});

test('known-compatible fixture preserves original readiness while unmeasured requirements stay explicit', () => {
  const before = JSON.stringify(knownFixture);
  const result = check();
  assert.equal(result.ready, true); assert.deepEqual(result.problems, []);
  assert.deepEqual(result.not_checked.map(row => row.check), ['video_vbr_maximum', 'closed_gop', 'audio_nominal_bitrate']);
  assert.match(result.said, /not checked/);
  assert.equal(JSON.stringify(knownFixture), before);
});

test('an average above the maximum proves incompatibility even though a lower average never proves peak compliance', () => {
  const result = check({ ...knownFixture, video_average_bitrate_bps: 40000000 });
  assert.equal(result.ready, false);
  assert.ok(result.problems.some(row => row.check === 'max_video_average_bitrate_bps'));
  assert.ok(result.not_checked.some(row => row.check === 'video_vbr_maximum'));
});

test('incompatible codec, width, frame rate, scan order and chroma fail their exact rules', () => {
  const result = check({ ...knownFixture, video_codec: 'vp9', width: 3840, fps: 120,
    field_order: 'tt', chroma_subsampling: '4:4:4' });
  for (const key of ['allowed_video_codecs', 'max_width', 'max_fps', 'allowed_field_orders', 'allowed_chroma_subsampling'])
    assert.ok(result.problems.some(row => row.check === key), key);
});

test('the chosen Story profile refuses 61 seconds while the Reel profile accepts that fixture duration', () => {
  const facts = { ...knownFixture, duration_seconds: 61 };
  assert.equal(check(facts, 'reel').ready, true);
  const story = check(facts, 'story');
  assert.equal(story.ready, false); assert.ok(story.problems.some(row => row.check === 'max_seconds'));
});

test('ambiguous documented byte units preserve the original cap and expose the Story dependency', () => {
  const input = { ...file, byte_length: 110000000 };
  const given = { place, account: { ready: true }, words: '', media: { found: true, media_type: 'video/mp4', facts: mediaFacts(input, knownFixture) }, settings };
  assert.equal(readyFor({ ...given, postFormat: 'reel' }).ready, true);
  const story = readyFor({ ...given, postFormat:'story' });
  assert.equal(story.ready,true);
  assert.ok(story.not_checked.some(row => row.check === 'story_file_size'));
  assert.equal(story.problems.some(row => row.check === 'max_bytes'),false);
  assert.equal(place.format.media_kinds.video.max_bytes, 314572800);
});

test('missing route uses the proven generic single-video profile without changing approval; unsupported profiles stay unmeasured', () => {
  const generic = check(knownFixture, null);
  assert.equal(generic.ready, true);
  assert.equal(generic.not_checked.some(row => row.check === 'post_format'), false);
  for (const format of ['carousel', 'format:ethos-short-form']) {
    const result = check(knownFixture, format);
    assert.ok(result.not_checked.some(row => row.check === 'post_format'));
  }
});

test('48 kHz is a maximum; actual 44.1 kHz passes and a measured 96 kHz or six-channel fixture fails', () => {
  assert.equal(check({ ...knownFixture, audio_sample_rate_hz: 44100 }).ready, true);
  const result = check({ ...knownFixture, audio_sample_rate_hz: 96000, audio_channels: 6 });
  assert.ok(result.problems.some(row => row.check === 'max_audio_sample_rate_hz'));
  assert.ok(result.problems.some(row => row.check === 'allowed_audio_channels'));
});

test('actual absence of audio does not invent a requirement to add sound; missing audio presence stays unknown', () => {
  const silent = Object.fromEntries(Object.entries(knownFixture).filter(([key]) => !key.startsWith('audio_')));
  silent.has_audio = false;
  assert.equal(check(silent).ready, true);
  delete silent.has_audio;
  const missing = check(silent);
  assert.equal(missing.ready, true); assert.ok(missing.not_checked.some(row => row.check === 'allowed_audio_presence'));
  assert.ok(missing.not_checked.some(row => row.check === 'audio_nominal_bitrate'));
});

test('bounded real atom headers establish layout; truncated, compressed or ambiguous metadata never invents a pass', () => {
  const atom = (kind, data = Buffer.alloc(0), extended = false) => {
    const header = Buffer.alloc(extended ? 16 : 8); header.writeUInt32BE(extended ? 1 : header.length + data.length);
    header.write(kind, 4); if (extended) header.writeBigUInt64BE(BigInt(header.length + data.length), 8);
    return Buffer.concat([header, data]);
  };
  const inspect = (name, data) => { const path = join(evidence, name); writeFileSync(path, data); return measureMp4Layout(path); };
  const movie = atom('moov', atom('trak', atom('edts', atom('elst'))));
  const present = inspect('atoms-edits.bin', Buffer.concat([movie, atom('mdat', Buffer.alloc(100))]));
  assert.equal(present.has_edit_lists, true); assert.equal(present.moov_before_mdat, true);
  const late = inspect('atoms-late-moov.bin', Buffer.concat([atom('mdat', Buffer.alloc(100)), movie]));
  assert.equal(late.moov_before_mdat, false);
  const clean = inspect('atoms-clean.bin', Buffer.concat([atom('moov', atom('trak', atom('free', Buffer.from('elst'))), true), atom('mdat')]));
  assert.equal(clean.has_edit_lists, false); assert.equal(clean.moov_before_mdat, true);
  const malformed = Buffer.alloc(8); malformed.writeUInt32BE(1000); malformed.write('moov', 4);
  for (const data of [malformed, Buffer.concat([atom('moov', atom('cmov')), atom('mdat')]), Buffer.concat([movie, movie, atom('mdat')])]) {
    const unknown = inspect('atoms-unknown.bin', data);
    assert.equal(unknown.moov_before_mdat, null); assert.equal(unknown.has_edit_lists, null);
    assert.equal(unknown.container_layout_probe.complete, false);
  }
  const result = check({ ...knownFixture, ...present });
  assert.ok(result.problems.some(row => row.check === 'required_has_edit_lists'));
});

test('the real draft owner transports measured facts inside the existing media approval snapshot', async () => {
  const input = { records: [connection], caption: 'Synthetic test only.', destinations: [account], media: file,
    media_facts: { ...measured, target_bitrate: '40M', audio_bitrate: '192k' } };
  const before = JSON.stringify(input);
  const result = await draftAPost(input);
  const post = result.keep.find(row => row.type === 'post').value;
  assert.equal(post.media.facts.video_codec, 'h264'); assert.equal(post.media.facts.audio_sample_rate_hz, 48000);
  assert.equal(Object.hasOwn(post.media.facts, 'target_bitrate'), false);
  assert.deepEqual(approvalValues(post).media.facts, post.media.facts);
  assert.equal(JSON.stringify(input), before);
  const checked = await checkAPost({ records: [connection, { id: post.post_id, type: 'post', value: post }], post_id: post.post_id });
  assert.equal(checked.ready, false, 'the actual edit-list finding is retained; missing format uses the existing generic profile');
  assert.equal(post.armed_at, undefined); assert.equal(post.scheduled_for, undefined);
});

test('the real checker uses retained post.format and preserves the root account posting hold', async () => {
  const post = { post_id: 'post:synthetic-profile', status: 'draft', caption: 'Synthetic only.', format: 'story',
    media: { ...file, facts: { ...knownFixture, duration_seconds: 61 } }, destinations: [account] };
  const held = structuredClone(connection); held.value.can_send = false;
  const result = await checkAPost({ records: [held, { id: post.post_id, type: 'post', value: post }], post_id: post.post_id });
  assert.equal(result.ready, false);
  assert.ok(result.destinations[0].problems.some(row => row.check === 'max_seconds'));
  assert.ok(result.destinations[0].problems.some(row => row.check === 'connected'));
});

test('both login place rows reuse the same metadata rules without altering their actual route hosts', () => {
  const other = places.places.find(row => row.id === 'post-place:instagram-facebook');
  assert.deepEqual(other.format.media_kinds.video.by_post_format, place.format.media_kinds.video.by_post_format);
  assert.equal(other.options.auth.flavor.value, 'facebook-login');
  assert.equal(check(knownFixture, 'reel', other).ready, true);
});
