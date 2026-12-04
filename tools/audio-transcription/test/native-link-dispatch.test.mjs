import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import { runRow } from '../../../test-helpers/run-a-row.mjs';
import { personalHearingInput, personalHearingHere } from '../read-data/personal-hearing.mjs';
import { hearALink } from '../read-data/hear-a-link.mjs';
import { hearLinkCaptions, hearLinkWithPersonalModel, linkSettings } from '../read-data/hear-here.mjs';

const url = 'https://videos.example.com/a-talk';
const input = () => ({ url, execution: 'personal-model', model_path: '/models/tiny.bin', computer: { 'start-a-program': {
  program_kind: 'record-and-hear', program: '/programs/ffmpeg', whisper: '/programs/whisper-cli', models: '/models',
} } });
const absent = { url, needs_hearing: true, reason: 'no_matching_captions' };

test('a personal model is bound to the existing exact program target and stays inside its model folder', () => {
  const bound = personalHearingInput(input());
  assert.equal(bound.whisper_cli, '/programs/whisper-cli');
  assert.equal(bound.ffmpeg, '/programs/ffmpeg');
  for (const model_path of ['/private/model.bin', '/models-other/model.bin', '/models/../private/model.bin', '/models']) {
    assert.throws(() => personalHearingInput({ ...input(), model_path }), /outside the granted models folder/);
  }
  assert.throws(() => personalHearingInput({ ...input(), whisper_cli: '/bin/sh' }), /does not match/);
  assert.throws(() => personalHearingInput({ ...input(), computer: {} }), /record-and-hear target/);
});

test('the admitted personal process rejects a model symlink outside its actual granted folder before fetching', async () => {
  const fixture = tempFolder(join(tmpdir(), 'personal-model-boundary-'));
  const models = join(fixture, 'models'); mkdirSync(models);
  const localModel = join(models, 'tiny.bin'); writeFileSync(localModel, 'allowed model');
  const outsideModel = join(fixture, 'outside.bin'); writeFileSync(outsideModel, 'outside model');
  const modelLink = join(models, 'linked.bin'); symlinkSync(outsideModel, modelLink);
  const local = { ...input(), model_path: localModel, computer: { 'start-a-program': {
    ...input().computer['start-a-program'], models,
  } } };
  assert.equal(personalHearingHere(local).model_path, realpathSync(localModel));
  let fetched = false;
  await assert.rejects(hearLinkWithPersonalModel({ ...local, model_path: modelLink }, {}, {
    fetchers: () => { fetched = true; return []; },
  }), /resolves outside the granted models folder/);
  assert.equal(fetched, false);
  assert.equal(readFileSync(outsideModel, 'utf8'), 'outside model');
});

test('the same main invocation chooses captions before validating any personal model grant', async () => {
  const calls = [];
  const captions = { url, text: 'Published captions.', segments: [], source: 'captions' };
  const result = await hearALink({ url, model_path: '/outside/model.bin' }, {
    run: async (id, given) => { calls.push({ id, given }); return captions; },
  }, { readPublished: async () => null });
  assert.equal(result, captions);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].given.execution, 'captions');
});

test('confirmed caption absence alone selects the personal-model variant of the same declared tool', async () => {
  const calls = [];
  const heard = { url, text: 'Heard words.', segments: [], source: 'heard' };
  const result = await hearALink(input(), { run: async (id, given) => {
    calls.push({ id, given }); return given.execution === 'captions' ? absent : heard;
  } }, { readPublished: async () => null });
  assert.equal(result, heard);
  assert.deepEqual(calls.map(call => call.id), ['tool:hear-a-link-with-a-link-reader', 'tool:hear-a-link-with-a-link-reader']);
  assert.deepEqual(calls.map(call => call.given.execution), ['captions', 'personal-model']);
  assert.equal(calls[1].given.whisper_cli, input().computer['start-a-program'].whisper);
  let started = 0;
  await assert.rejects(hearALink({ ...input(), model_path: '/private/secret.bin' }, {
    run: async () => { started++; return absent; },
  }, { readPublished: async () => null }), /outside the granted/);
  assert.equal(started, 1, 'no personal process was dispatched');
});

test('portable absence never escalates to a personal process on the computer that answered the caption request', async () => {
  for (const execution of [undefined, 'portable']) {
    let started = 0;
    await assert.rejects(hearALink({ ...input(), execution }, { run: async () => { started++; return absent; } },
      { readPublished: async () => null }), /execution: "personal-model"/);
    assert.equal(started, 1, 'the caller must select computer admission before any personal process starts');
  }
});

test('caption denials and throttles never become absence or dispatch a personal process', async () => {
  for (const status of [401, 403, 429, 503]) {
    let started = 0;
    await assert.rejects(hearALink(input(), { run: async () => { started++; throw new Error(`HTTP ${status}`); } },
      { readPublished: async () => null }), new RegExp(`HTTP ${status}`));
    assert.equal(started, 1);
  }
});

const fakeReader = (marker, captionError = null) => ({
  id: 'sample-reader', check: [process.execPath], program: process.execPath,
  info: [process.execPath, '-e', 'console.log(JSON.stringify({title:"Sample",duration:5}))'],
  captions: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, process.argv[1]); ${captionError ? `process.stderr.write(${JSON.stringify(captionError)}); process.exit(1);` : ''}`, '{folder}'],
  sound: [process.execPath, '-e', 'throw new Error("Audio must not be downloaded by the caption variant")'],
});

test('the portable caption variant reports typed absence without downloading audio and removes its folder', async () => {
  const marker = join(tempFolder(join(tmpdir(), 'caption-observation-')), 'folder.txt');
  const result = await hearLinkCaptions({ url, model_path: '/not-readable/model.bin' }, {}, { fetchers: [fakeReader(marker)] });
  assert.equal(result.needs_hearing, true);
  assert.equal(result.reason, 'no_matching_captions');
  assert.equal('text' in result, false);
  assert.equal(existsSync(readFileSync(marker, 'utf8')), false);
});

test('a native caption request failure retains its cause and cleans up instead of requesting audio', async () => {
  const marker = join(tempFolder(join(tmpdir(), 'caption-failure-')), 'folder.txt');
  await assert.rejects(hearLinkCaptions({ url }, {}, { fetchers: [fakeReader(marker, 'HTTP 403 Forbidden')] }), /403 Forbidden/);
  assert.equal(existsSync(readFileSync(marker, 'utf8')), false);
  let fetched = false;
  await assert.rejects(hearLinkWithPersonalModel({ ...input(), model_path: '/private/model.bin' }, {}, {
    fetchers: () => { fetched = true; return []; },
  }), /outside the granted/);
  assert.equal(fetched, false);
});

test('an actual reader 403 reaches the public caller once without a stale-version diagnosis or speech fallback', async () => {
  const marker = join(tempFolder(join(tmpdir(), 'reader-refusal-guidance-')), 'folder.txt');
  const reader = { ...fakeReader(marker, 'HTTP Error 403: Forbidden'),
    update_hint: linkSettings().fetchers.find(row => row.id === 'yt-dlp').update_hint };
  const calls = [];
  await assert.rejects(hearALink(input(), { run: async (tool, given) => {
    calls.push({ tool, execution: given.execution });
    assert.equal(given.execution, 'captions', 'a refusal must not start personal hearing');
    return hearLinkCaptions(given, {}, { fetchers: [reader] });
  } }, { readPublished: async () => null }), error => {
    assert.match(error.message, /HTTP Error 403: Forbidden/);
    assert.match(error.message, /The request was refused/);
    assert.match(error.message, /pinned-files\.json/);
    assert.doesNotMatch(error.message, /stale|out of date|updating it often|pip install|yt-dlp -U/i);
    return true;
  });
  assert.deepEqual(calls, [{ tool: 'tool:hear-a-link-with-a-link-reader', execution: 'captions' }]);
  assert.equal(existsSync(readFileSync(marker, 'utf8')), false, 'the refused operation removes its temporary folder');
});

test('both actual by-input entry points run from the same packaged row and the hearing folder is released', async () => {
  const rows = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url))).records.map(record => record.payload);
  const row = rows.find(row => row.id === 'tool:hear-a-link-with-a-link-reader');
  const resolveVariant = execution => {
    const invoke = { ...row.invoke, ...row.invoke.by_input.variants[execution] };
    delete invoke.by_input;
    return { ...row, invoke };
  };
  const captionSample = row.verify.find(check => check.kind === 'sample-run');
  const captions = await runRow(resolveVariant('captions'), captionSample.input, captionSample);
  assert.equal(captions.code, 0, captions.stderr || captions.cannot);
  assert.equal(captions.last.result.source, 'captions');

  const fixture = tempFolder(join(tmpdir(), 'personal-program-fixture-'));
  const models = join(fixture, 'models'); mkdirSync(models);
  const model = join(models, 'tiny.bin'); writeFileSync(model, 'made-up model');
  const marker = join(fixture, 'download-folder.txt');
  const scripts = rows.find(row => row.id === 'tool:hear-a-recording').verify.find(check => check.kind === 'sample-run').stand_in_programs;
  for (const name of ['ffmpeg', 'whisper-cli']) writeFileSync(join(fixture, name), `#!/bin/sh\n${scripts[name]}\n`, { mode: 0o755 });
  const local = { url, execution: 'personal-model', model_path: model, computer: { 'start-a-program': {
    program_kind: 'record-and-hear', program: join(fixture, 'ffmpeg'), whisper: join(fixture, 'whisper-cli'), models,
  } } };
  const sample = structuredClone(captionSample);
  sample.stand_in_programs['yt-dlp'] = `if [ "$1" = "--version" ]; then echo "sample-reader 1"; exit 0; fi\nout=""; info=""; sound=""\nwhile [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; [ "$1" = "--dump-single-json" ] && info=1; [ "$1" = "-x" ] && sound=1; shift; done\nif [ -n "$info" ]; then echo '{"title":"Sample","duration":5}'; exit 0; fi\nfolder=$(dirname "$out")\nprintf '%s' "$folder" > '${marker}'\nif [ -n "$sound" ]; then printf 'sample audio' > "$folder/sound.wav"; fi\nexit 0`;
  const heard = await runRow(resolveVariant('personal-model'), local, sample);
  assert.equal(heard.code, 0, heard.stderr || heard.cannot || JSON.stringify(heard.last));
  assert.equal(heard.last.result.source, 'heard');
  assert.match(heard.last.result.text, /sample meeting/);
  assert.equal(existsSync(readFileSync(marker, 'utf8')), false);
  assert.equal(readFileSync(model, 'utf8'), 'made-up model', 'the granted model is never removed');
});
