// tools/generate-speech/test/speak.test.mjs
//
// Speaking in a natural voice: read-data/speak.mjs (tool:say-with-a-voice-model and tool:voices) says words with the
// voice asked for, else the person's chosen one, else the shared voices in order, passing over a voice that cannot be
// made, and keeps the request when none can; the person's voices and speeds are rows of their own lists handed in as
// input, with reference recordings as files on this computer, and every sound is made at its natural pace and answered
// with the place's speed. No records door is handed to any run: the tools read and write no records. The speech model
// itself stands in as a stub `ask`. Moved from the product repo's test/speak.test.mjs with its assertions; its notice
// and account-placement tests stay with the product repo's Mac app and src/account-speech.mjs.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cloneEngine, keepWordsOfLine, say, sayHere, sayLines, speakSettings, voiceOrder, voices, personFromRows } from '../read-data/speak.mjs';
import * as awaitedEvents from 'node:events';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import toolRows from '../what-this-tool-does-and-how-to-run-it.json' with { type: 'json' };

const folder = tempFolder(path.join(os.tmpdir(), 'speak-test-'));
test.after(() => rmSync(folder, { recursive: true, force: true }));
const settings = speakSettings();
const referenceFile = path.join(folder, 'own-1.wav');
writeFileSync(referenceFile, 'RIFF');
const own = { id: 'own-1', label: 'Your own voice', engine: 'ming3-tts-tiny', reference: referenceFile, reference_text: 'I said this.' };
const ownRow = { id: own.id, values: { label: own.label, engine: own.engine, reference: own.reference, reference_text: own.reference_text, chosen: 'Chosen', speed: 0.8 } };
const personWithOwn = () => personFromRows({ voices: [ownRow] }, settings);

// A speech model that makes every engine but those in `broken`, writing a few bytes to `out`.
const modelFor = (broken = [], asked = []) => async request => {
  asked.push(request);
  if (request.say) {
    if (broken.includes(request.say.model)) return { ok: false, error: `${request.say.model} cannot run here` };
    writeFileSync(request.say.out, 'RIFF');
    return { ok: true, out: request.say.out, seconds: 2.5, sample_rate: 24000, took_seconds: 0.4 };
  }
  writeFileSync(request.reference.out, 'RIFF');
  return { ok: true, out: request.reference.out, text: 'Every word of it.', seconds: 9.1 };
};

test('the voice asked for, else the chosen one, else the shared voices in order; an unknown voice is refused', () => {
  const person = { chosen: 'own-1', voices: [own] };
  assert.deepEqual(voiceOrder({ person, settings }).map(voice => voice.id), ['own-1', 'neutral']);
  assert.deepEqual(voiceOrder({ asked: 'neutral', person, settings }).map(voice => voice.id), ['neutral']);
  assert.deepEqual(voiceOrder({ person: { chosen: null, voices: [own] }, settings }).map(voice => voice.id), ['neutral']);
  assert.throws(() => voiceOrder({ asked: 'robot', person, settings }), /There is no voice robot\. The voices are own-1, neutral\./);
});

test('strict narration refuses unknown or failed requested voices without neutral substitution', async () => {
  const person = personWithOwn();
  const asked = [];
  await assert.rejects(sayHere({ text: 'Use this exact voice.', voice: 'robot', out: path.join(folder, 'strict-unknown.wav') },
    { settings, person, allowFallback: false, ask: modelFor([], asked) }), /There is no voice robot/);
  assert.equal(asked.length, 0);
  await assert.rejects(sayHere({ text: 'Use this exact voice.', voice: own.id, out: path.join(folder, 'strict-failed.wav') },
    { settings, person, allowFallback: false, ask: modelFor([cloneEngine(settings).model], asked) }), /cannot run here/);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].say.takes, 'reference');
  const made = await sayHere({ text: 'Use this exact voice.', voice: own.id, out: path.join(folder, 'strict-ok.wav') },
    { settings, person, allowFallback: false, ask: modelFor() });
  assert.equal(made.voice.id, own.id);
});

test('a voice that cannot be made is passed over with why, and the next one says it', async () => {
  const person = personWithOwn();
  const asked = [];
  const out = path.join(folder, 'one.wav');
  const made = await sayHere({ text: 'Your print job is ready.', out }, { settings, person, ask: modelFor([cloneEngine(settings).model], asked) });
  // The chosen voice's speed comes back for the player; the model was asked at its natural pace.
  assert.equal(made.speed, 0.8);
  assert.equal('speed' in asked[0].say, false);
  assert.equal(made.voice.id, 'neutral');
  assert.equal(made.engine, 'kokoro');
  assert.deepEqual(made.passed_over.map(item => item.voice), ['own-1']);
  assert.match(made.passed_over[0].why, /cannot run here/);
  // The cloned voice was asked with the person's reference, the file on this computer its row names, and its words.
  assert.equal(asked[0].say.takes, 'reference');
  assert.equal(readFileSync(asked[0].say.reference, 'utf8'), 'RIFF');
  assert.equal(asked[0].say.reference_text, 'I said this.');
  assert.deepEqual(asked[0].say.loudness, settings.loudness);
});

test('a clone voice is said with the clone model the caller gives, each of two models; a speaker voice keeps its own', async () => {
  for (const model of ['mlx-community/chatterbox-turbo-8bit', 'some-org/Another-Clone-Model']) {
    const asked = [];
    await sayHere({ text: 'Hello there.', out: path.join(folder, 'clone-model.wav'), clone_model: model }, { settings, person: personWithOwn(), ask: modelFor([], asked) });
    assert.equal(asked[0].say.model, model);
    assert.equal(asked[0].say.delivery_contract, undefined, "the clone engine's delivery contract holds only for its own model");
    await assert.rejects(sayHere({ text: 'Hello [Laughter].', out: path.join(folder, 'clone-model-tag.wav'), clone_model: model }, { settings, person: personWithOwn(), allowFallback: false, ask: modelFor() }),
      /reads no sound tags or delivery controls/);
  }
  const own_ = [];
  await sayHere({ text: 'Hello there.', out: path.join(folder, 'clone-model-own.wav'), clone_model: cloneEngine(settings).model }, { settings, person: personWithOwn(), ask: modelFor([], own_) });
  assert.deepEqual(own_[0].say.delivery_contract, cloneEngine(settings).delivery_contract);
  const asked = [];
  await sayHere({ text: 'Hello there.', out: path.join(folder, 'speaker-model.wav'), clone_model: 'mlx-community/chatterbox-turbo-8bit' }, { settings, person: personFromRows({}, settings), ask: modelFor([], asked) });
  assert.equal(asked[0].say.takes, 'speaker');
  assert.equal(asked[0].say.model, settings.engines.find(engine => engine.takes === 'speaker').model);
});

test("a speaker voice is said in its own row's language (Kokoro bm_george, British b), else its engine's", async () => {
  const clive = { id: 'clive', values: { label: 'Clive', engine: 'kokoro', speaker: 'bm_george', lang_code: 'b' } };
  const asked = [];
  await sayHere({ text: 'Hello there.', voice: 'clive', out: path.join(folder, 'speaker-language.wav') }, { settings, person: personFromRows({ voices: [clive] }, settings), allowFallback: false, ask: modelFor([], asked) });
  assert.equal(asked[0].say.speaker, 'bm_george');
  assert.equal(asked[0].say.lang_code, 'b');
  const neutral = [];
  await sayHere({ text: 'Hello there.', voice: 'neutral', out: path.join(folder, 'speaker-language-engine.wav') }, { settings, person: personFromRows({}, settings), allowFallback: false, ask: modelFor([], neutral) });
  assert.equal(neutral[0].say.lang_code, settings.engines.find(engine => engine.id === 'kokoro').lang_code);
});

test('only the clone engine holds the one-model speech slot; a speaker engine (Kokoro) never does', async () => {
  assert.equal(cloneEngine(settings).holds_the_model_slot, true);
  assert.equal(settings.engines.find(engine => engine.id === 'kokoro').holds_the_model_slot, false);
  const kokoro = [];
  await sayHere({ text: 'Hello there.', voice: 'neutral', out: path.join(folder, 'slot-speaker.wav') }, { settings, person: personFromRows({}, settings), allowFallback: false, ask: modelFor([], kokoro) });
  assert.equal(kokoro[0].say.holds_the_model_slot, false);
  const ming = [];
  await sayHere({ text: 'Hello there.', out: path.join(folder, 'slot-clone.wav') }, { settings, person: personWithOwn(), ask: modelFor([], ming) });
  assert.equal(ming[0].say.holds_the_model_slot, true);
});

// One clone engine (speak.mjs invariant 7): Ming-3.0-TTS Tiny is the only engine that takes a reference, no Qwen engine
// or fallback is left, and a voice row made before (engine qwen3-tts) is said with Ming from its own reference.
test('exactly one engine takes a reference, it is Ming Tiny said one sentence a call, and no engine is Qwen', () => {
  const clone = cloneEngine(settings);
  assert.equal(clone.id, 'ming3-tts-tiny');
  assert.equal(clone.model, 'mlx-community/Ming-3.0-tts-tiny-bf16');
  assert.equal(clone.sentences_per_call, 1);
  assert.ok(clone.delivery_contract.tags.includes('[Laughter]'));
  assert.deepEqual(settings.engines.map(engine => engine.id), ['ming3-tts-tiny', 'kokoro']);
  assert.doesNotMatch(JSON.stringify(settings), /qwen/i);
  assert.throws(() => cloneEngine({ ...settings, engines: [...settings.engines, { ...clone, id: 'second-clone' }] }), /exactly one engine that takes a reference; it has 2/);
  assert.throws(() => cloneEngine({ ...settings, engines: settings.engines.filter(engine => engine.takes !== 'reference') }), /it has 0/);
  const row = new Map(toolRows.records.map(record => [record.payload.id, record.payload])).get('tool:say-with-a-voice-model');
  assert.deepEqual(row.input_schema.properties.backend.enum, settings.engines.map(engine => engine.id));
  assert.equal(row.input_schema.properties.allow_qwen_fallback, undefined);
  assert.doesNotMatch(JSON.stringify(toolRows), /qwen/i);
});

test('an old voice row naming a retired engine is said with the clone engine, from its own reference and words', async () => {
  const old = personFromRows({ voices: [{ id: 'own-old', values: { ...ownRow.values, engine: 'qwen3-tts' } }] }, settings);
  const asked = [];
  const made = await sayHere({ text: 'First sentence here. Second one too.', out: path.join(folder, 'old-row.wav') }, { settings, person: old, allowFallback: false, ask: modelFor([], asked) });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].say.model, cloneEngine(settings).model);
  assert.equal(asked[0].say.sentences_per_call, 1);
  assert.equal(asked[0].say.lang_code, 'en');
  assert.equal(asked[0].say.reference_text, 'I said this.');
  assert.deepEqual(asked[0].say.delivery_contract, cloneEngine(settings).delivery_contract);
  assert.equal(made.engine, 'ming3-tts-tiny');
  assert.equal(made.voice_model, 'mlx-community/Ming-3.0-tts-tiny-bf16', 'every made sound records the model that made it, the one the grade rule one-voice-model-is-ming-tiny-with-sound-tags reads');
  assert.equal(made.voice.id, 'own-old');
  // When the clone engine cannot say it, strict narration fails with why and no other clone model is ever asked.
  const tried = [];
  await assert.rejects(sayHere({ text: 'Plain words.', out: path.join(folder, 'old-row-failed.wav') },
    { settings, person: old, allowFallback: false, ask: modelFor([cloneEngine(settings).model], tried) }), /cannot run here/);
  assert.deepEqual(tried.map(request => request.say.model), [cloneEngine(settings).model]);
});

test('sound tags and delivery controls are said by the clone engine and refused by an engine with no delivery contract', async () => {
  const asked = [];
  const made = await sayHere({ text: 'That was close [Laughter]. Anyway.', out: path.join(folder, 'tagged.wav') }, { settings, person: personWithOwn(), ask: modelFor([], asked) });
  assert.equal(made.engine, 'ming3-tts-tiny');
  assert.equal(asked[0].say.text, 'That was close [Laughter]. Anyway.');
  // The neutral voice would read a tag out as words, so it passes the voice over with why.
  await assert.rejects(sayHere({ text: 'That was close [Laughter].', out: path.join(folder, 'tagged-neutral.wav') }, { settings, ask: modelFor() }),
    /neutral: Kokoro reads no sound tags or delivery controls/);
  await assert.rejects(sayHere({ text: 'Plain words.', delivery: { emotion: 'happy' }, out: path.join(folder, 'delivery-neutral.wav') }, { settings, ask: modelFor() }),
    /reads no sound tags or delivery controls/);
  const controlled = [];
  await sayHere({ text: 'Plain words.', delivery: { emotion: 'happy' }, out: path.join(folder, 'delivery-own.wav') }, { settings, person: personWithOwn(), ask: modelFor([], controlled) });
  assert.deepEqual(controlled[0].say.delivery, { emotion: 'happy' });
});

test('a voice whose reference is not a file on this computer is passed over with why', async () => {
  const person = personFromRows({ voices: [{ id: 'own-2', values: { ...ownRow.values, reference: path.join(folder, 'missing.wav') } }] }, settings);
  const made = await sayHere({ text: 'Hello.', out: path.join(folder, 'missing-reference.wav') }, { settings, person, ask: modelFor() });
  assert.equal(made.voice.id, 'neutral');
  assert.match(made.passed_over[0].why, /is not a file on this computer/);
});

test('when no voice can be made the answer is an error with every reason, so the device keeps the notice and asks again', async () => {
  await assert.rejects(sayHere({ text: 'Hello.', out: path.join(folder, 'none.wav') }, { settings, ask: modelFor(['mlx-community/Kokoro-82M-bf16']) }),
    /No voice could be made on this computer: neutral: mlx-community\/Kokoro-82M-bf16 cannot run here/);
  await assert.rejects(sayHere({ text: '  ', out: path.join(folder, 'none.wav') }, { settings, ask: modelFor() }), /Give the words to say\./);
  await assert.rejects(sayHere({ text: 'x'.repeat(settings.longest_text + 1), out: path.join(folder, 'none.wav') }, { settings, ask: modelFor() }), /split it/);
});

test('every sound records the voice model that made it: the engine\'s own model, a clone_model override as given, a shared voice\'s own model', async () => {
  const ming = await sayHere({ text: 'Plain words.', out: path.join(folder, 'model-ming.wav') }, { settings, person: personWithOwn(), ask: modelFor() });
  assert.equal(ming.voice_model, cloneEngine(settings).model);
  const other = await sayHere({ text: 'Plain words.', clone_model: 'mlx-community/Some-Other-TTS', out: path.join(folder, 'model-other.wav') }, { settings, person: personWithOwn(), ask: modelFor() });
  assert.equal(other.voice_model, 'mlx-community/Some-Other-TTS', 'a candidate model being compared is recorded as it was asked, never as the engine\'s own');
  const stock = await sayHere({ text: 'Plain words.', out: path.join(folder, 'model-stock.wav') }, { settings, ask: modelFor() });
  assert.equal(stock.voice_model, settings.engines.find(engine => engine.takes === 'speaker').model);
  const said = await say({ text: 'Plain words.' }, {}, { settings, ask: modelFor(), outputFolder: path.join(folder, 'model-kept') });
  assert.equal(said.voice_model, stock.voice_model, 'tool:say-with-a-voice-model answers the model beside the engine');
});

test('tool:say-with-a-voice-model hands exact bytes to the original-result-bound output owner and reads no store', async () => {
  let made = null;
  const outputFolder = path.join(folder, 'said-output');
  const places = [{ id: 'car', values: { speed: 3 } }];
  const answer = await say({ text: 'Three stores said yes.', place: 'car', voices: [], places }, undefined, { settings, outputFolder, ask: async request => { made = request.say.out; return modelFor()(request); } });
  assert.equal(answer.voice.id, 'neutral');
  assert.equal(answer.speed, 3);
  const expected = makeHashCodeHexFromBytes(Buffer.from('RIFF'));
  assert.equal(answer.file, expected);
  assert.deepEqual(answer.files, [{ name: settings.keep.name, bytes: 4, blake3: expected.slice(3) }]);
  assert.equal(readFileSync(path.join(outputFolder, answer.files[0].name), 'utf8'), 'RIFF');
  assert.equal('name' in answer, false, 'the producer must not invent the Namespace name the engine has not kept yet');
  assert.equal(answer.text, 'Three stores said yes.');
  assert.ok(!JSON.stringify(answer).includes(folder), 'no private scratch or declared local path is returned');
  assert.throws(() => readFileSync(made), /ENOENT/);
  await assert.rejects(say({ text: 'Hello.', place: 'moon', voices: [], places }, undefined, { settings, outputFolder: path.join(folder, 'failed-output'), ask: modelFor() }), /There is no place moon/);
});

test('an existing retained output refuses another generation instead of replacing the original bytes', async () => {
  const outputFolder = path.join(folder, 'retained-output');
  mkdirSync(outputFolder);
  const out = path.join(outputFolder, settings.keep.name);
  writeFileSync(out, 'original');
  let calls = 0;
  await assert.rejects(say({ text: 'Another request.' }, undefined, { settings, outputFolder, ask: async () => { calls++; } }), /retry the original tool request key/);
  assert.equal(calls, 0);
  assert.equal(readFileSync(out, 'utf8'), 'original');
});

test('failed, missing, empty and oversized sounds return no output manifest and remove scratch', async () => {
  let scratch;
  for (const kind of ['failed', 'too-large', 'empty', 'missing']) {
    const outputFolder = path.join(folder, kind);
    const limited = { ...settings, keep: { ...settings.keep, max_bytes: 3 } };
    await assert.rejects(say({ text: 'Synthetic words.' }, undefined, { settings: limited, outputFolder, ask: async request => {
      scratch = request.say.out;
      if (kind !== 'missing') writeFileSync(scratch, kind === 'empty' ? '' : 'RIFF');
      return kind === 'failed' ? { ok: false, error: 'synthetic refusal' } : { ok: true, seconds: 1 };
    } }), kind === 'failed' ? /synthetic refusal/ : kind === 'empty' ? /empty sound file/ : kind === 'missing' ? /ENOENT/ : /declared file limit/);
    assert.equal(existsSync(scratch), false);
    assert.equal(existsSync(outputFolder), false);
  }
});

test('the public rows declare no records door, and give the original result manifest to the existing output owner without a caller-selected path', () => {
  const rows = new Map(toolRows.records.map(record => [record.payload.id, record.payload]));
  for (const row of rows.values()) assert.equal(row.invoke.records, undefined, `${row.id} declares no records door`);
  const row = rows.get('tool:say-with-a-voice-model');
  const output = row.invoke.outputs[0];
  assert.equal(row.invoke.outputs.length, 1);
  assert.deepEqual(output, { name: 'speech', path: `/opt/generate-speech/${path.relative(path.resolve(import.meta.dirname, '..'), path.resolve(import.meta.dirname, '../read-data', settings.keep.folder))}`,
    keep_in: 'files', media_type: settings.keep.media_type, max_bytes: settings.keep.max_bytes,
    tree: { files_from: 'result.files', max_files: 1, max_bytes: settings.keep.max_bytes } });
  assert.equal(row.input_schema.additionalProperties, false);
  assert.equal(row.input_schema.properties.outputFolder, undefined, 'public input cannot select a local output path');
  assert.equal(row.result_selector, '$.result');
  assert.match('1f:' + 'a'.repeat(64), new RegExp(row.output_schema.properties.file.pattern));
  const made = rows.get('tool:voices').invoke.outputs[0];
  assert.deepEqual(made, { name: 'voice', path: `/opt/generate-speech/${path.relative(path.resolve(import.meta.dirname, '..'), path.resolve(import.meta.dirname, '../read-data', settings.make.keep.folder))}`,
    keep_in: 'files', media_type: settings.make.keep.media_type, max_bytes: settings.make.keep.max_bytes,
    tree: { files_from: 'result.files', max_files: 1, max_bytes: settings.make.keep.max_bytes } });
});

test('tool:voices makes the voice from a recording on this computer and returns the row and its reference sound; it keeps nothing', async () => {
  const recording = path.join(folder, 'Me talking.wav');
  writeFileSync(recording, 'RIFF');
  const outputFolder = path.join(folder, 'voice-output');
  const asked = [];
  const made = await voices({ recording, label: 'My own voice' }, undefined, { settings, outputFolder, ask: modelFor([], asked) });
  assert.equal(made.voice.values.engine, 'ming3-tts-tiny');
  assert.equal(made.voice.values.engine, cloneEngine(settings).id);
  assert.equal(made.voice.values.label, 'My own voice');
  assert.equal(made.voice.values.reference_text, 'Every word of it.');
  assert.equal(made.voice.values.made_from, recording);
  assert.match(made.voice.id, /^own-/);
  assert.deepEqual(asked[0].reference.window, settings.make.window);
  const expected = makeHashCodeHexFromBytes(Buffer.from('RIFF'));
  assert.equal(made.file, expected);
  assert.deepEqual(made.files, [{ name: settings.make.keep.name, bytes: 4, blake3: expected.slice(3) }]);
  assert.equal(readFileSync(path.join(outputFolder, made.files[0].name), 'utf8'), 'RIFF');
  assert.match(made.said, /Your voice was made from 9\.1 seconds/);
  await assert.rejects(voices({ make: {} }, undefined, { settings, outputFolder: path.join(folder, 'none-output') }), /Give a recording/);
  await assert.rejects(voices({ recording: path.join(folder, 'nowhere.wav') }, undefined, { settings, outputFolder: path.join(folder, 'none-output'), ask: modelFor() }), /is not a file on this computer/);
  await assert.rejects(voices({ recording }, undefined, { settings, outputFolder, ask: modelFor() }), /retry the original tool request key/);
});

// Many lines in one run: each warm program is started once in its `lines` road and answers every line it is handed, so
// the model loads once a program; the sounds land in out_folder with their identities, and every program is closed.
test('the word timer falls back from empty or invalid timings and keeps prior evidence on refusal', () => {
  const outFolder = path.join(folder, 'word-time-fallback');
  mkdirSync(outFolder);
  const out = path.join(outFolder, '1.wav');
  const identity = makeHashCodeHexFromBytes(Buffer.from('audio'));
  const line = { line: 1, out, outFolder, identity };
  const words = [{ text: 'Keep', start: 0.1, end: 0.4 }, { text: 'talking.', start: 0.42, end: 0.8 }];
  const used = [];
  const timer = results => (_python, _argv, options) => {
    const request = JSON.parse(options.input);
    used.push(request.model);
    writeFileSync(request.out, JSON.stringify({ words: results[request.model] }));
  };
  const [fallback] = settings.word_times.fallback_models;
  for (const poor of [[], [{ text: 'Keep', start: 0.4, end: 0.1 }]]) {
    used.length = 0;
    const checked = keepWordsOfLine(line, { settings, run: timer({ auto: poor, [fallback]: words }) });
    assert.equal(checked.words, 2);
    assert.deepEqual(used, ['auto', fallback]);
    assert.deepEqual(JSON.parse(readFileSync(checked.words_file, 'utf8')), { source: identity, words });
  }
  used.length = 0;
  const original = keepWordsOfLine(line, { settings, run: timer({ auto: words, [fallback]: [] }) });
  assert.deepEqual(used, ['auto']);
  const saved = readFileSync(original.words_file);
  assert.throws(() => keepWordsOfLine(line, { settings, run: timer({ auto: [], [fallback]: [] }) }), /no usable word times/);
  assert.deepEqual(readFileSync(original.words_file), saved);
  assert.throws(() => keepWordsOfLine({ ...line, line: 2 }, { settings, run: timer({ auto: [], [fallback]: [] }) }), /no usable word times/);
  assert.equal(existsSync(path.join(outFolder, '2.words.json')), false);
});

test('an exhausted sibling cannot hide a passing take with matching timed words', () => {
  const out = path.join(folder, 'checkpoint.wav');
  const contents = Buffer.from('RIFF fixture');
  const file = makeHashCodeHexFromBytes(contents);
  writeFileSync(out, contents);
  const words = [{ text: 'Keep', start: 0.1, end: 0.3 }, { text: 'talking.', start: 0.31, end: 0.6 }];
  const valid = { source: file, words };
  const writeTiming = (line, timing) => {
    const wordsFile = path.join(folder, `checkpoint-${line}.json`);
    writeFileSync(wordsFile, JSON.stringify(timing));
    return wordsFile;
  };
  const take = { line: 1, text: 'Keep talking.', out, file, bytes: contents.length,
    words_file: writeTiming(1, valid), read_back: { ok: true }, pace_ok: true };
  const takes = [
    take,
    { line: 2, failed: true },
    { ...take, line: 3, pace_ok: false },
    { ...take, line: 4, words_file: writeTiming(4, { source: file, words: [] }) },
    { ...take, line: 5, words_file: writeTiming(5, { source: '1f:' + 'a'.repeat(64), words }) },
    { ...take, line: 6, text: 'Keep moving.' },
    { ...take, line: 7, bytes: take.bytes + 1 },
  ];
  const checker = path.resolve(import.meta.dirname, '..', '..', 'compare-voice-and-music-models', 'do-work', 'read_back_check.py');
  const selector = path.resolve(import.meta.dirname, '..', 'do-work', 'check-narration-takes.mjs');
  const result = spawnSync(process.execPath, [selector, checker], { input: JSON.stringify({ takes }), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.equal(answer.has_items, true);
  assert.deepEqual(answer.items, [{ ...take, timing: valid }]);
  assert.deepEqual(answer.refused.map(item => item.line), [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(readFileSync(out), contents);
});

test('sayLines starts each warm program once and says every line with it', async () => {
  const started = [];
  const spawnProgram = (command, args) => {
    const { EventEmitter } = awaitedEvents;
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    let closed = false;
    child.stdin = { write: text => {
      const request = JSON.parse(text);
      const result = request.say.text === 'Refused.'
        ? { ok: false, error: 'Speech model refused the line.' }
        : { ok: true, out: request.say.out, seconds: 1.5, sample_rate: 24000, took_seconds: 0.2 };
      if (result.ok) writeFileSync(request.say.out, `RIFF${request.say.text}`);
      setImmediate(() => child.stdout.emit('data', `${JSON.stringify(result)}\n`));
    },
      end: () => { closed = true; setImmediate(() => child.emit('exit', 0)); } };
    started.push({ command, args, closed: () => closed });
    return child;
  };
  const out = path.join(folder, 'many');
  const lines = [{ line: 1, text: 'One.', verdict_id: 7 }, { line: 2, text: 'Two.' }, { line: 3, text: 'Three.' }];
  // every line keeps its words when it is made: the word timer is the real tool's program, here a stand-in that answers its request shape
  const timed = [];
  const run = (python, argv, options) => {
    const asked = JSON.parse(options.input);
    timed.push({ python, timer: argv[1], ...asked });
    writeFileSync(asked.out, JSON.stringify({ source: asked.source, timing: 'word', words: [{ text: ' One.', start: 0.1, end: 0.5 }, { text: '', start: 0.5, end: 0.6 }] }));
  };
  const timeWords = (line, options) => keepWordsOfLine(line, { ...options, run });
  const answer = await sayLines({ lines, voice: 'own-1', voices: [ownRow], out_folder: out, lanes: 2 }, { settings, spawnProgram, timeWords });
  assert.deepEqual(timed.map(t => [path.basename(t.timer), t.source, t.model]), lines.map(l => ['wordtime.py', path.join(out, `${l.line}.wav`), settings.word_times.model]));
  for (const item of answer.said) {
    assert.equal(item.words_file, path.join(out, `${item.line}.words.json`));
    assert.deepEqual(JSON.parse(readFileSync(item.words_file, 'utf8')), { source: item.file, words: [{ text: 'One.', start: 0.1, end: 0.5 }] }, 'the cutter\'s <clip>.words.json: source is the sound\'s Files identity');
    assert.equal(existsSync(`${item.words_file}.timer.json`), false);
  }
  assert.equal(started.length, 1, "three lines are said through one program, even when a caller still asks for lanes");
  assert.ok(started.every(program => program.args.at(-1) === settings.warm.road && program.closed()));
  assert.deepEqual(answer.said.map(item => item.line), [1, 2, 3]);
  assert.equal(answer.said[0].verdict_id, 7, "a line's own other fields come back with it");
  for (const item of answer.said) {
    assert.equal(item.out, path.join(out, `${item.line}.wav`));
    assert.equal(item.file, makeHashCodeHexFromBytes(readFileSync(item.out)));
    assert.equal(item.voice.id, 'own-1');
  }
  await assert.rejects(sayLines({ lines: [], out_folder: out }, { settings, spawnProgram }));
  await assert.rejects(sayLines({ lines, voice: 'own-1', voices: [ownRow] }, { settings, spawnProgram }));
  // a line whose words cannot be timed is not made
  await assert.rejects(sayLines({ lines: [lines[0]], voice: 'own-1', voices: [ownRow], out_folder: path.join(folder, 'untimed') },
    { settings, spawnProgram, timeWords: (line, options) => keepWordsOfLine(line, { ...options, run: () => { throw new Error('no hearing road'); } }) }), /The words of line 1 .* could not be timed .*no hearing road/);

  const mixed = await sayLines({
    lines: [{ line: 1, text: 'Refused.', verdict_id: 9 }, ...lines.slice(1)],
    voice: 'own-1', voices: [ownRow], out_folder: path.join(folder, 'mixed'), report_refused: true,
  }, { settings, spawnProgram, timeWords(line, options) {
    if (line.line === 2) throw new Error('Word timer refused the line.');
    return timeWords(line, options);
  } });
  assert.deepEqual(mixed.said.map(take => take.line), [3]);
  assert.deepEqual(mixed.refused.map(take => [take.line, take.text, take.failed, take.verdict_id]),
    [[1, 'Refused.', true, 9], [2, 'Two.', true, undefined]]);
  assert.match(mixed.refused[0].why, /Speech model refused the line/);
  assert.match(mixed.refused[1].why, /Word timer refused the line/);

  const identity = value => makeHashCodeHexFromBytes(Buffer.from(value));
  const voiceModel = cloneEngine(settings).model;
  const scope = {
    owner: 'voice_owner',
    models: { [voiceModel]: identity('frozen model') },
    runtime: identity('speech runtime'),
    checks: identity('readback and pace checks'),
  };
  const request = {
    lines: [{ line: 1, text: 'One.' }, { line: 2, text: 'Refused.' }],
    voice: 'own-1', voices: [ownRow], report_refused: true, take_key_scope: scope,
    out_folder: path.join(folder, 'first-checkpoint'),
  };
  const first = await sayLines(request, { settings, spawnProgram, timeWords });
  assert.deepEqual(first.refused.map(take => take.line), [2]);
  const [kept] = first.said;
  assert.match(kept.take_key, /^1f:[a-f0-9]{64}$/);
  const receipt = {
    ...kept, owner: scope.owner, read_back: { ok: true }, pace_ok: true,
    audio: readFileSync(kept.out), timing: JSON.parse(readFileSync(kept.words_file, 'utf8')),
  };
  const beforeRetry = timed.length;
  const lookups = [];
  const readKeptTake = async wanted => {
    lookups.push(wanted);
    return wanted.key === kept.take_key ? receipt : null;
  };
  const retry = await sayLines({
    ...request, lines: [{ line: 7, text: 'One.', verdict_id: 88 }, { line: 2, text: 'Edited.' }],
    out_folder: path.join(folder, 'retry-checkpoint'),
  }, { settings, spawnProgram, timeWords, readKeptTake });
  assert.deepEqual(retry.refused, []);
  assert.equal(lookups[0].key, kept.take_key);
  assert.notEqual(lookups[1].key, kept.take_key);
  assert.equal(retry.said[0].reused, true);
  assert.equal(retry.said[0].file, kept.file);
  assert.equal(retry.said[0].verdict_id, 88);
  assert.deepEqual(timed.slice(beforeRetry).map(item => path.basename(item.source)), ['2.wav']);

  for (const [name, changed] of Object.entries({
    owner: { owner: 'different_owner' },
    model: { models: { [voiceModel]: identity('other model revision') } },
    runtime: { runtime: identity('other runtime') },
    checks: { checks: identity('new pace rule') },
  })) {
    const result = await sayLines({
      ...request, lines: [lines[0]], take_key_scope: { ...scope, ...changed },
      out_folder: path.join(folder, `new-${name}`),
    }, { settings, spawnProgram, timeWords, readKeptTake });
    assert.notEqual(result.said[0].take_key, kept.take_key);
    assert.equal(result.said[0].reused, undefined);
  }
  const rebuilt = await sayLines({
    ...request, lines: [lines[0]], out_folder: path.join(folder, 'damaged-receipt'),
  }, { settings, spawnProgram, timeWords, readKeptTake: async () => ({ ...receipt, audio: Buffer.alloc(kept.bytes) }) });
  assert.equal(rebuilt.said[0].reused, undefined);
  assert.equal(rebuilt.said[0].file, kept.file);
});
