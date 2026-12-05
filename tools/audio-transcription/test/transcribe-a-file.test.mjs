// tools/audio-transcription/test/transcribe-a-file.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keepTranscript } from '../read-data/keep-transcript.mjs';
import { MODEL_REPO, transcribeAFile, transcriptOfHeard } from '../read-data/transcribe-a-file.mjs';

const IDENTITY = `1f:${'ab'.repeat(32)}`;

test('a word or segment without finite times is dropped, and Whisper control tokens are not words', () => {
  const heard = {
    full_text: ' Hello there ',
    language: 'en',
    segments: [
      { start: 0, end: 1.5, text: ' Hello there ', words: [
        { word: ' Hello', start: 0, end: 0.5 },
        { word: '[_BEG_]', start: 0, end: 0 },
        { word: ' there', start: 0.6, end: NaN },
        { word: ' there', start: 0.6, end: 1.2 },
      ] },
      { start: NaN, end: 2, text: 'lost', words: [] },
    ],
  };
  const answer = transcriptOfHeard(heard);
  assert.equal(answer.text, 'Hello there');
  assert.equal(answer.language, 'en');
  assert.equal(answer.segments.length, 1);
  assert.deepEqual(answer.segments[0].words.map(word => word.word), ['Hello', 'there']);
  assert.equal(answer.produced_by, 'mlx_whisper');
});

test('a recording is refused without a file, in words', async () => {
  await assert.rejects(transcribeAFile({ program: '/granted/python3' }, {}), error => error.status === 400 && /Give `file`/.test(error.message));
});

test('a run without the granted Python is refused in words, and nothing is heard', async () => {
  let heard = false;
  const hear = async () => { heard = true; return {}; };
  await assert.rejects(transcribeAFile({ file: 'clip.m4a' }, {}, { hear }), error => error.status === 400 && /Give `program`/.test(error.message));
  assert.equal(heard, false);
});

test('the granted Python is the one the MLX seam is started with, never a default', async () => {
  const calls = [];
  const host = { readWholeFile: async () => ({ title: 'clip.m4a', size: 4, bytes: Buffer.from('mock') }) };
  const hear = async (file, options) => { calls.push(options.python); return { text: '', segments: [], language: null, produced_by: 'mlx_whisper' }; };
  await transcribeAFile({ file: 'clip.m4a', program: '/granted/anaconda/bin/python3' }, host, { hear });
  assert.deepEqual(calls, ['/granted/anaconda/bin/python3']);
});

test('a recording is heard as a copy, the copy is removed, and the answer says it was heard whole', async () => {
  const seen = [];
  const host = { readWholeFile: async () => ({ title: 'clip.m4a', size: 4, bytes: Buffer.from('mock') }) };
  const hear = async (file, { language }) => {
    seen.push({ file, language });
    return { text: 'ok', segments: [{ start: 0, end: 1, text: 'ok', words: [] }], language: 'en', produced_by: 'mlx_whisper' };
  };
  const answer = await transcribeAFile({ file: 'clip.m4a', language: 'en', program: '/granted/python3' }, host, { hear });
  assert.equal(answer.heard_whole, true);
  assert.equal(answer.text, 'ok');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].language, 'en');
  assert.equal(existsSync(seen[0].file), false);
  assert.equal(MODEL_REPO, 'mlx-community/whisper-small-mlx');
});

test('a transcript is kept under its recording identity, and never without one', () => {
  const transcript = { text: 'ok', segments: [], language: 'en', produced_by: 'mlx_whisper' };
  const list = keepTranscript({ identity: IDENTITY, transcript });
  assert.deepEqual(list.keep, [{ id: IDENTITY, type: 'transcript', value: { identity: IDENTITY, ...transcript }, expected: null }]);
  assert.throws(() => keepTranscript({ identity: 'clip.m4a', transcript }), /Give `identity`/);
  assert.throws(() => keepTranscript({ identity: IDENTITY }), /Give `transcript`/);
});

test('the tool row requires the granted program, so a run cannot start without one', () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records;
  const row = rows.find(record => record.payload.id === 'tool:transcribe-file').payload;
  assert.deepEqual(row.input_schema.required, ['file', 'program', 'computer']);
  assert.ok(row.input_schema.properties.program);
  assert.deepEqual(Object.keys(row.input_schema.properties.computer.properties['start-a-program'].properties).sort(), ['environment', 'models', 'program', 'program_kind']);
  assert.doesNotMatch(JSON.stringify(row.invoke), /python3/);
  assert.equal(row.result_selector, '$.result', 'the function runner prints { result }; selection belongs on the row');
  assert.equal(row.invoke.result_selector, undefined);
  assert.ok(row.input_schema.properties.model.enum.includes('parakeet-v3'));
  assert.equal(row.input_schema.properties.model.default, MODEL_REPO);
  const packed = row.invoke.files.package_files.find(item => item.package === 'audio-transcription').paths;
  for (const needed of ['hearing/lib', 'hearing/setup/manifest.json', 'hearing/setup/fillers.json', 'hearing/setup/setup.py']) {
    assert.ok(packed.includes(needed), `the native hearing backend needs ${needed}`);
  }
});

test('both native hearing rows use staged Files identities; transcription has no separate Files read right', () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records;
  const payload = id => rows.find(record => record.payload.id === id).payload;
  const transcribe = payload('tool:transcribe-file');
  assert.equal(transcribe.input_schema.properties.file.format, 'namespace-file');
  const identity = new RegExp(transcribe.input_schema.properties.file.pattern);
  assert.ok(identity.test(IDENTITY));
  assert.ok(identity.test(`12:${'cd'.repeat(32)}`));
  assert.ok(!identity.test('/Recordings/clip.m4a'), 'a name is resolved before the tool call');
  assert.ok(!identity.test('/Volumes/card/clip.m4a'), 'a caller cannot substitute a local source path');
  assert.ok(!transcribe.stored?.length, 'a find_file read right would make the engine skip staging');
  // A row whose files right only writes (its transcript, under /transcripts/) still is handed the file its namespace-file input
  // names, placed in its run's folder by the engine in large raw spans (trillion-rust input_files.rs `reads_itself` counts only
  // a right that finds or reads), so it reads no file through the door.
  assert.deepEqual(payload('tool:hear-a-recording').stored, [{ files: '/transcripts/', operations: ['write_file_start', 'write_file_piece', 'write_file_finish'] }]);
  assert.ok(!payload('tool:hear-a-recording').stored.some(item => item.operations.some(operation => ['find_file', 'read_file', 'read_file_span'].includes(operation))));
  assert.equal(payload('tool:hear-a-recording').input_schema.properties.file.format, 'namespace-file');
  assert.equal(payload('tool:hear-a-recording').invoke.run.at(-1), 'hearAndKeepARecording');
});

test('the tool row sets its run deadline, so a 512 MB recording is not cut off by the default 120 s', () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records;
  const { invoke, needs } = rows.find(record => record.payload.id === 'tool:transcribe-file').payload;
  // 512 MB at the slowest measured share rate (0.77 MB/s) is about 665 s of reading, before MLX hears it.
  assert.ok(invoke.max_run_ms >= 665000, `max_run_ms ${invoke.max_run_ms} is below the read time`);
  assert.ok(invoke.max_run_ms <= 50400000, 'max_run_ms is above the ceiling');
  assert.equal(needs.max_input_bytes, 536870912);
});

test('a staged recording is heard in place, with the explicit Python and unchanged word times, without JSON file reads', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'transcribe-staged-'));
  const at = path.join(folder, 'input-files', 'ab'.repeat(32));
  mkdirSync(at, { recursive: true });
  const placed = path.join(at, 'recording.MP4');
  writeFileSync(placed, '');
  truncateSync(placed, 604134474); // Sparse, above the legacy host-copy cap; this tests the adapter, not engine limits.
  chmodSync(placed, 0o444);
  let hostReads = 0;
  const host = { readWholeFile: async () => { hostReads++; throw new Error('the staged input must not be downloaded again'); } };
  const words = [{ word: 'hello', start: 0.12, end: 0.54 }, { word: 'there', start: 0.63, end: 0.95 }];
  try {
    const answer = await transcribeAFile({ file: placed, language: 'en', program: '/granted/audio/bin/python', model: 'parakeet-v3',
      computer: { 'start-a-program': { program_kind: 'voice-model', program: '/granted/audio/bin/python', environment: '/granted/audio', models: '/granted/models' } } }, host, {
      hear: async (file, options) => {
        assert.equal(file, placed);
        assert.equal(options.python, '/granted/audio/bin/python');
        assert.equal(options.language, 'en');
        assert.equal(options.model, 'parakeet-v3');
        assert.equal(options.models, '/granted/models');
        assert.equal(statSync(file).size, 604134474);
        return { text: 'hello there', segments: [{ start: 0.12, end: 0.95, text: 'hello there', words }], language: 'en', produced_by: 'test-engine' };
      },
    });
    assert.equal(hostReads, 0);
    assert.equal(answer.heard_whole, true);
    assert.deepEqual(answer.segments[0].words, words);
    assert.equal(answer.produced_by, 'test-engine');
    assert.ok(existsSync(placed), 'the engine owns the staged file and its cleanup');
    assert.equal(statSync(placed).mode & 0o222, 0, 'the adapter leaves its input read-only');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('an identity that was not staged fails before a host download or inference starts', async () => {
  let reads = 0;
  let heard = 0;
  await assert.rejects(transcribeAFile({ file: IDENTITY, program: '/granted/audio/bin/python' }, {
    readWholeFile: async () => { reads++; throw new Error('unexpected download'); },
  }, { hear: async () => { heard++; return {}; } }), error => error.code === 'recording_not_placed' && /raw spans/.test(error.message));
  assert.equal(reads, 0);
  assert.equal(heard, 0);
});

test('the kit resolves a name to an identity and puts the explicit program inside the tool input', () => {
  const kit = JSON.parse(readFileSync(new URL('../kits/transcribe-file.json', import.meta.url), 'utf8'));
  const request = kit.worked_examples[0].mcp.input.input;
  assert.ok(kit.tools.includes('tool:your-files'));
  assert.match(request.input.file, /^(?:1f|12):[0-9a-f]{64}$/);
  assert.equal(request.input.program, request.input.computer['start-a-program'].program);
  assert.equal(request.program, undefined);
  assert.equal(request.input.model, 'parakeet-v3');
});

test('a mismatched program or absent model grant fails before hearing', async () => {
  for (const grant of [{ program: '/other/python', models: '/granted/models' }, { program: '/granted/python' }]) {
    let heard = false;
    await assert.rejects(transcribeAFile({ file: 'clip.m4a', program: '/granted/python', computer: { 'start-a-program': grant } }, {}, {
      hear: async () => { heard = true; return {}; },
    }), error => error.status === 400 && /granted Python/.test(error.message));
    assert.equal(heard, false);
  }
});

const python = spawnSync('python3', ['--version']).status === 0;
test('the Python seam confines model reads and caches, refuses installs, and retains word times', { skip: !python && 'needs python3' }, () => {
  const out = spawnSync('python3', ['-B', new URL('./test_transcribe_mlx.py', import.meta.url).pathname, '-v'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /OK/);
});

