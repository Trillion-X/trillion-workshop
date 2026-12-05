// The public native input may add one read-only Python runtime folder without replacing its mandatory program grant.
// These are schema/adapter and decoder-resolution checks; the destination Mac still proves its actual sandbox/model run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Ajv from 'ajv';
import { MODEL_REPO, transcribeAFile } from '../read-data/transcribe-a-file.mjs';

const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records;
const row = rows.find(record => record.payload.id === 'tool:transcribe-file').payload;
const validate = new Ajv({ strict: false, validateFormats: false }).compile(row.input_schema);
const schemaProblems = (_schema, value) => validate(value) ? [] : validate.errors;
const request = () => ({
  file: `1f:${'ab'.repeat(32)}`,
  program: '/granted/audio/bin/python',
  computer: { 'start-a-program': {
    program_kind: 'voice-model', program: '/granted/audio/bin/python', environment: '/granted/audio', models: '/granted/models',
  } },
});

test('the native input keeps the old program grant and accepts only the optional runtime read alongside it', () => {
  const input = request();
  assert.deepEqual(schemaProblems(row.input_schema, input), []);
  assert.deepEqual(Object.keys(input.computer), ['start-a-program']);
  input.computer['read-a-folder'] = { folder: '/granted/python-runtime' };
  assert.deepEqual(schemaProblems(row.input_schema, input), []);
  assert.equal(row.invoke.capabilities_named_by_input, true, 'the native owner selects only capabilities the input names');
  assert.deepEqual(row.invoke.capabilities, ['start-a-program', 'read-a-folder'], 'the declared list remains the ceiling');
  assert.deepEqual(row.input_schema.properties.computer.required, ['start-a-program']);
  assert.equal(row.input_schema.properties.model.default, MODEL_REPO);
});

test('the public input refuses absent, malformed and undeclared grants and runtime-path aliases', () => {
  const normal = request();
  const invalid = [
    {}, null, [], 'read-a-folder',
    { 'read-a-folder': { folder: '/granted/python-runtime' } },
    { ...normal.computer, 'read-a-folder': {} },
    { ...normal.computer, 'read-a-folder': null },
    { ...normal.computer, 'read-a-folder': [{ folder: '/granted/python-runtime' }] },
    { ...normal.computer, 'read-a-folder': { folder: '' } },
    { ...normal.computer, 'read-a-folder': { folder: 7 } },
    { ...normal.computer, 'read-a-folder': { runtime: '/granted/python-runtime' } },
    { ...normal.computer, 'read-a-folder': { folder: '/granted/python-runtime', write: true } },
    { ...normal.computer, 'write-in-a-folder': { folder: '/granted/python-runtime' } },
    { ...normal.computer, 'read-messages': {} },
  ];
  for (const computer of invalid) {
    assert.ok(schemaProblems(row.input_schema, { ...normal, computer }).length, JSON.stringify(computer));
  }
  const { computer: _computer, ...withoutComputer } = normal;
  assert.ok(schemaProblems(row.input_schema, withoutComputer).length);
  assert.ok(schemaProblems(row.input_schema, { ...normal, runtime: '/granted/python-runtime' }).length);
});

test('a present computer input cannot omit the program grant before a host read or inference', async () => {
  for (const computer of [{}, null, [], { 'read-a-folder': { folder: '/granted/python-runtime' } }, { 'start-a-program': null }]) {
    let reads = 0, heard = 0;
    await assert.rejects(transcribeAFile({ file: 'clip.m4a', program: '/granted/audio/bin/python', computer }, {
      readWholeFile: async () => { reads++; throw new Error('unexpected read'); },
    }, { hear: async () => { heard++; return {}; } }),
    error => error.status === 400 && /computer\.start-a-program/.test(error.message));
    assert.equal(reads, 0);
    assert.equal(heard, 0);
  }
});

test('adding the runtime read does not replace the selected Python, models or default model', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'transcribe-runtime-'));
  const file = path.join(folder, 'recording.MP4');
  writeFileSync(file, 'a staged recording');
  const seen = [];
  try {
    for (const extra of [{}, { 'read-a-folder': { folder: '/granted/python-runtime' } }]) {
      const input = request();
      await transcribeAFile({ ...input, file, computer: { ...input.computer, ...extra } }, {
        readWholeFile: async () => assert.fail('the staged file is not read through the host'),
      }, { hear: async (at, options) => { seen.push({ at, ...options }); return { text: 'heard', segments: [], produced_by: 'fixture' }; } });
    }
    assert.deepEqual(seen, [0, 1].map(() => ({
      at: file, language: '', python: '/granted/audio/bin/python', model: MODEL_REPO, models: '/granted/models',
    })));
    assert.ok(existsSync(file), 'the engine retains ownership of its staged file');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the decoder companions use the established declarations and both native layouts contain their hearing readers', () => {
  const hearing = rows.find(record => record.payload.id === 'tool:hear-a-recording').payload;
  assert.deepEqual(Object.keys(row.invoke.programs).sort(), ['ffmpeg', 'ffprobe']);
  for (const name of ['ffmpeg', 'ffprobe']) {
    assert.deepEqual(row.invoke.programs[name], hearing.invoke.programs[name]);
    assert.equal(row.invoke.programs[name].search, name);
    assert.equal(row.invoke.programs[name].fetch['macos-aarch64'].executable, name);
  }
  assert.equal(row.invoke.programs_named_by_input, undefined, 'every original recording requires the decoder');
  assert.equal(row.input_schema.properties.programs, undefined, 'the caller cannot substitute companion commands');
  assert.equal(row.needs.network_egress, false);
  assert.ok(!row.invoke.may_reach?.length);
  const generated = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url), 'utf8'))[row.id];
  const needed = ['hearing/lib/hearing/ff.py', 'hearing/lib/hearing/footage/util.py', 'hearing/lib/hearing/footage/transcribe.py',
    'hearing/setup/manifest.json', 'hearing/setup/fillers.json', 'hearing/setup/setup.py'];
  for (const [which, layout] of [['card', row.invoke.files.package_files], ['effective native', generated]]) {
    for (const file of needed) {
      assert.ok(layout.some(item => item.package === 'audio-transcription' && item.at === '/opt/audio-transcription'
        && item.paths.some(selected => selected === file || file.startsWith(`${selected}/`))), `${which} layout must include ${file}`);
    }
  }
});

const python = spawnSync('python3', ['--version']).status === 0;
test('hearing uses the decoder companions at the front of its run PATH for probe and decode', { skip: !python && 'needs python3' }, () => {
  const out = spawnSync('python3', ['-B', new URL('./test_transcribe_runtime.py', import.meta.url).pathname, '-v'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /OK/);
});
