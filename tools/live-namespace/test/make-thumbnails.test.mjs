// make-thumbnails.mjs: each file's picture is decided once per identity and per maker version, by the maker its media type names
// (thumbnails.json), from arguments filled per file; a picture over the whole-read bound is decided as none without reading it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { argumentsOf, durationIn, isDecided, jpegSize, makeMissing, makerFor, settings, stripArguments, stripTimes } from '../do-work/make-thumbnails.mjs';

const field = `size_${settings.size}`;

test('each media type finds its maker, and a type no maker takes finds none', () => {
  assert.equal(makerFor('video/quicktime').name, 'video-frame');
  assert.ok(makerFor('video/mp4').strip, 'a video also keeps a strip of frames');
  assert.equal(makerFor('image/jpeg').strip, undefined);
  assert.equal(makerFor('image/jpeg').name, 'frame');
  assert.equal(makerFor('audio/wav').name, 'waveform');
  assert.equal(makerFor('application/pdf').name, 'first-page');
  assert.equal(makerFor('application/json'), null);
  assert.equal(makerFor(null), null);
});

test('arguments are filled per file; a seeking maker reads from its second only when asked for one', () => {
  const frame = makerFor('video/mp4');
  const at = argumentsOf(frame, 'http://127.0.0.1:1/x/1f:a', 1);
  assert.deepEqual(at.slice(at.indexOf('-ss'), at.indexOf('-ss') + 4), ['-ss', '1', '-i', 'http://127.0.0.1:1/x/1f:a']);
  assert.ok(!argumentsOf(frame, 'in', 0).includes('-ss'));
  assert.ok(argumentsOf(frame, 'in').join(' ').includes(`scale=${settings.size}:${settings.size}`));
  const wave = argumentsOf(makerFor('audio/mp4'), 'in', 1);
  assert.ok(!wave.includes('-ss'), 'a waveform never seeks');
  assert.ok(wave.join(' ').includes(`${settings.waveform.width}x${settings.waveform.height}`));
  assert.ok(argumentsOf(makerFor('application/pdf'), 'in').includes(String(settings.size)));
});

test('a kept picture or a kept none decides a file only for the maker and version that made it', () => {
  const frame = makerFor('image/png');
  assert.equal(isDecided({ [field]: 'AAAA', maker: 'frame', version: frame.version }, frame), true);
  assert.equal(isDecided({ none: 'no picture', maker: 'frame', version: frame.version }, frame), true);
  assert.equal(isDecided({ [field]: 'AAAA', maker: 'frame', version: frame.version + 1 }, frame), false, 'an older or newer version is made again');
  assert.equal(isDecided({ [field]: 'AAAA', maker: 'waveform', version: frame.version }, frame), false);
  assert.equal(isDecided({ size_1: 'AAAA', maker: 'frame', version: frame.version }, frame), false, 'another size does not decide this one');
  assert.equal(isDecided(null, frame), false);
});

test('only files not yet decided are made; a whole-read file over the bound is kept as none without reading it', async () => {
  const kept = new Map([['1f:done', { [field]: 'AAAA', maker: makerFor('video/mp4').name, version: makerFor('video/mp4').version }]]);
  const recorded = [];
  const read = async () => { throw new Error('no bytes are read in this test'); };
  read.call = async (name, args) => {
    if (name === 'read_file_results_many') return { kind: args.kind, results: Object.fromEntries(args.identities.filter(id => kept.has(id)).map(id => [id, { value: kept.get(id) }])) };
    if (name === 'record_file_results') { recorded.push(...args.results); return { recorded: args.results.length }; }
    throw new Error('no ' + name);
  };
  const answer = await makeMissing({ read, files: [
    { identity: '1f:done', media_type: 'video/mp4', byte_length: 10 },
    { identity: '1f:big-sound', media_type: 'audio/wav', byte_length: settings.largest_whole_bytes + 1 },
    { identity: '1f:json', media_type: 'application/json', byte_length: 10 },
  ] });
  assert.equal(answer.asked, 2, 'a type no maker takes is not asked');
  assert.equal(answer.already, 1);
  assert.equal(answer.done.length, 1);
  assert.match(answer.done[0].none, /larger than/);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].kind, settings.result_kind);
  assert.equal(recorded[0].value.maker, 'waveform');
  assert.equal(recorded[0].value.version, makerFor('audio/wav').version);
});

test('a video strip takes its frames at the middle of equal parts, one seek each, laid left to right', () => {
  assert.deepEqual(stripTimes(12, 4), [1.5, 4.5, 7.5, 10.5]);
  const args = stripArguments('in', [1.5, 4.5], 160, 90, 5);
  assert.deepEqual(args.slice(3, 11), ['-ss', '1.5', '-i', 'in', '-ss', '4.5', '-i', 'in']);
  const graph = args[args.indexOf('-filter_complex') + 1];
  assert.match(graph, /\[0:v\]trim=end_frame=1,scale=160:90,setsar=1\[f0\]/);
  assert.match(graph, /\[f0\]\[f1\]hstack=inputs=2$/);
});

test('a length and a picture size are read from what ffmpeg says and from the JPEG itself', () => {
  assert.equal(durationIn('  Duration: 00:01:02.50, start: 0.000000, bitrate: 1 kb/s'), 62.5);
  assert.equal(durationIn('  Duration: N/A, bitrate: N/A'), null);
  // SOI, then a baseline start-of-frame marker: length 17, precision 8, height 270, width 480.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x0e, 0x01, 0xe0, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(jpegSize(jpeg), { width: 480, height: 270 });
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0x00])), null);
});
