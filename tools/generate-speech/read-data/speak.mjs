// tools/generate-speech/read-data/speak.mjs
//
// Purpose
//   Says words in a natural voice made by a speech model on the person's own computer: their own cloned voice or a
//   neutral one, never a paid service. Run as functions by tools/workflows/do-work/run-a-function.mjs, which hands
//   them only their input: this file reads and writes no records.
//     say    (tool:say-with-a-voice-model) { text, voice?, place?, voices?, places?, speech_python? } -> the sound, as the run's declared output
//     voices (tool:voices)                 { recording, label?, speech_python? } -> the voice made from that recording, with its reference sound as the run's declared output
//   Moved from the product repo's computer/speak.mjs (speakTools, sayHere, voiceOrder) with the voice and speed of a
//   place from src/voices.mjs (voiceFor).
//
// Non-negotiable invariants
//   1. Every program, model, voice, number and word is DATA (read-data/speak.json); this file names none of them.
//   2. A person's own voices, the voice they chose and every speed are theirs: rows of their own Voices list and their
//      list of places Trillion speaks, kept by their AI in a store and handed to this tool as input rows
//      ({ id, values }); a row's `reference` names a reference sound as a file on this computer. This tool keeps
//      none of it. The shared voices of speak.json speak when no row names one.
//   3. A voice is said with the voice asked for, else the chosen one, else the shared voices in order; a voice that
//      cannot be made is passed over with why, and only when none can is the answer an error (the caller keeps the words
//      and asks again; it never falls back to a system voice). An unknown voice id asked for by name is an error, never
//      a silent substitute.
//   4. A reference is only ever made by the speech program's `reference` road, which picks a stretch ending where a
//      sentence ends (do-work/speak-with-mlx.py invariant 2).
//   5. A sound is made at its natural pace: the answer carries the place's `speed`, and whoever plays it applies it with
//      the pitch kept, so every speed from the slowest to the fastest plays the same made sound.
//   6. Scratch recordings are removed when the function returns. The declared output stays in the private run folder
//      until the engine keeps it in Files and accepts completion. The original request key replays that process
//      result and resumes delivery; this producer owns no retry receipt or upload.
//   7. One clone engine: exactly one engine of speak.json takes a reference, and every voice made from a person's
//      recording is said with it, whatever engine its row recorded when it was made (engineFor). Words holding a sound
//      tag ([Laughter]) or a request with delivery controls are said only by an engine with a delivery contract; any
//      other engine passes the voice over with why, so a tag is never read out as words.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { constants, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeHashCodeHasher, makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(new URL(import.meta.url)));
export const speakSettings = () => JSON.parse(readFileSync(path.join(HERE, 'speak.json'), 'utf8'));
const fill = (template, values) => String(template ?? '').replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));
const expand = place => String(place).replace(/^~(?=\/|$)/, os.homedir());
const said = (template, values, status) => Object.assign(new Error(fill(template, values)), status ? { status } : {});

/** Every voice the person can be spoken to in: their rows first, then any shared voice not yet a row of theirs. */
export const allVoices = (person, settings) => {
  const theirs = person?.voices ?? [];
  return [...theirs, ...settings.voices.filter(voice => !theirs.some(row => row.id === voice.id))];
};

/**
 * The voices to try, in order (invariant 3): the one asked for, else the person's chosen one, then the shared voices.
 * An asked id that names no voice throws its words.
 */
export function voiceOrder({ asked = null, person = null, settings, allowFallback = true }) {
  const every = allVoices(person, settings);
  const byId = new Map(every.map(voice => [voice.id, voice]));
  if (asked && !byId.has(asked)) throw said(settings.words.unknown_voice, { voice: asked, voices: every.map(voice => voice.id).join(', ') }, 400);
  const first = byId.get(asked ?? person?.chosen ?? '') ?? null;
  if (!allowFallback) {
    if (!first) throw said(settings.words.unknown_voice, { voice: asked ?? person?.chosen ?? '', voices: every.map(voice => voice.id).join(', ') }, 400);
    return [first];
  }
  return [...new Set([first, ...settings.voices.map(voice => byId.get(voice.id))].filter(Boolean))];
}

/** The one clone engine (invariant 7): the engine of speak.json that takes a reference recording. */
export function cloneEngine(settings) {
  const cloning = settings.engines.filter(engine => engine.takes === 'reference');
  if (cloning.length !== 1) throw new Error(`speak.json must have exactly one engine that takes a reference; it has ${cloning.length}`);
  return cloning[0];
}

/** The engine that says a voice row: the clone engine for a voice made from a recording, else the engine the row names. */
export const engineFor = (row, settings) => (row?.reference ? cloneEngine(settings) : settings.engines.find(engine => engine.id === row?.engine));

/** The chosen mark: the one choice of the Voices list's `chosen` field. */
export const chosenMark = settings => settings.lists.voices.fields.find(field => field.id === 'chosen').choices[0];

/** A speed within the scale, or null when `value` is not a speed at all (unset, zero, not a number). */
export function speedWithin(value, scale) {
  const speed = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(speed) || speed <= 0) return null;
  return Math.min(scale.max, Math.max(scale.min, speed));
}

/** The voice and speed of a place (src/voices.mjs voiceFor): the place's voice, else the chosen one; its speed, else the voice's. */
export function voiceFor({ place = null, voices, places, settings }) {
  const placeRow = place ? places.find(row => row.id === place) : null;
  if (place && !placeRow) throw said(settings.words.unknown_place, { place, places: places.map(row => row.id).join(', ') }, 400);
  const linked = Array.isArray(placeRow?.values.voice) ? placeRow.values.voice[0] : null;
  const voice = voices.find(row => row.id === linked) ?? voices.find(row => row.values.chosen === chosenMark(settings)) ?? null;
  const speed = speedWithin(placeRow?.values.speed, settings.speed) ?? speedWithin(voice?.values.speed, settings.speed) ?? settings.speed.default;
  return { voice: voice ? { id: voice.id, ...voice.values } : null, speed };
}

/** The person's voices and the voice and speed of `place` from rows handed in ({ id, values } of the two lists). */
export function personFromRows({ voices = [], places = [] } = {}, settings = speakSettings(), { place = null } = {}) {
  const found = voiceFor({ place, voices, places, settings });
  return { chosen: found.voice?.id ?? null, voices: voices.map(row => ({ id: row.id, ...row.values })), speed: found.speed };
}

/** The granted models folders: one folder, or the list a run's several grants name (none: an empty list). */
export const folders = models => [models ?? []].flat().filter(folder => typeof folder === 'string' && folder);

/** Where the hub cache is inside the first granted models folder: a Hugging Face home holds hub/, one model's own folder
 *  (models--org--name) sits in it, else the folder is the hub cache itself. */
export function hubOf(models) {
  const first = folders(models)[0];
  if (!first) return null;
  const root = expand(first);
  if (existsSync(path.join(root, 'hub'))) return path.join(root, 'hub');
  return path.basename(root).startsWith('models--') ? path.dirname(root) : root;
}

/** A model named by its hub id, read from the granted models folder: the snapshot folder its refs/main names, or
 *  null when the folder does not hold it (the run then reads nothing it was not granted). */
export function localModel(name, models) {
  if (!name || path.isAbsolute(name) || !name.includes('/')) return null;
  const folder = `models--${name.split('/').join('--')}`;
  const own = folders(models).map(expand)
    .flatMap(root => [path.join(root, folder), path.join(root, 'hub', folder), path.basename(root) === folder ? root : null])
    .filter(Boolean).find(candidate => existsSync(path.join(candidate, 'refs', 'main')));
  if (!own) return null;
  const snapshot = path.join(own, 'snapshots', readFileSync(path.join(own, 'refs', 'main'), 'utf8').trim());
  return existsSync(snapshot) ? snapshot : null;
}

/** The request with every model it names read from the granted models folder where that folder holds it. */
export function withLocalModels(request, models) {
  if (!folders(models).length) return request;
  const local = name => localModel(name, models) ?? name;
  if (request?.say) return { ...request, say: { ...request.say, model: local(request.say.model) } };
  if (request?.reference) return { ...request, reference: { ...request.reference, hear_model: local(request.reference.hear_model) } };
  return request;
}

/** The speech program's environment: with a granted models folder, its hub cache is that folder and nothing is
 *  looked up on the internet (a run has no network; a lookup there fails before the local copy is tried). */
export function speakerEnvironment(row, models) {
  if (!folders(models).length) return row.env;
  return { ...(row.env ?? process.env), HF_HUB_CACHE: hubOf(models), HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' };
}

function speakerCommand(settings, python) {
  const row = settings.programs[0];
  if (!row) throw said(settings.words.no_program);
  const found = python ?? (row.search_path ?? []).map(folder => path.join(expand(folder), row.check[0]))
    .find(file => existsSync(file)) ?? row.check[0];
  const [first, ...args] = row.run.map(part => fill(part, { here: HERE }));
  return { command: first === row.check[0] ? found : first, args, row };
}

/** The speech program's answer to one request: the program run once with the request on its standard input. */
export function askSpeaker(request, { settings = speakSettings(), python = null, models = null } = {}) {
  let choice;
  try { choice = speakerCommand(settings, python); } catch (error) { return Promise.reject(error); }
  const { command, args, row } = choice;
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { env: speakerEnvironment(row, models), maxBuffer: 64 * 1024 * 1024, timeout: settings.most_seconds * 1000 }, (error, stdout, stderr) => {
      if (error?.code === 'ENOENT') return reject(said(settings.words.no_program));
      if (error) {
        const message = String(stderr).trim().split('\n').pop() || error.message || 'the speech program did not answer';
        return reject(Object.assign(new Error(message), error));
      }
      try { resolve(JSON.parse(String(stdout).trim().split('\n').pop())); }
      catch { reject(new Error(String(stderr).trim().split('\n').pop() || error?.message || 'the speech program did not answer')); }
    });
    child.stdin.end(JSON.stringify(withLocalModels(request, models)));
  });
}

/** A recording or reference sound: the file on this computer a request or a voice row names. */
function fileOnThisComputer(name, what) {
  const file = expand(String(name ?? ''));
  if (!name || !existsSync(file)) throw new Error(`The ${what} ${name ?? ''} is not a file on this computer.`);
  return file;
}

/**
 * Says `text` into the sound file `out`, with the first voice in voiceOrder that can be made, at its natural pace:
 * { out, seconds, sample_rate, took_seconds, voice: { id, label }, engine, voice_model, produced_by, passed_over, speed }, `speed`
 * being the place's speed from the person's rows for the player to apply (invariant 5).
 */
export async function sayHere({ text, voice = null, place = null, out, clone_model = null, backend = null, delivery = null }, { settings = speakSettings(), ask = askSpeaker, person = personFromRows({}, settings, { place }), allowFallback = true, endsOn = hearEnd } = {}) {
  const words = String(text ?? '').trim();
  if (!words) throw said(settings.words.needs_text, {}, 400);
  if (words.length > settings.longest_text) throw said(settings.words.too_long, { most: settings.longest_text }, 400);
  const passed = [];
  const selected = backend ? settings.engines.find(item => item.id === backend) : null;
  if (backend && !selected) throw new Error(`unknown speech backend ${backend}`);
  if (selected && clone_model) throw new Error('choose a backend or a clone_model override, not both');
  const tagged = /[[\]]/.test(words);
  for (const row of voiceOrder({ asked: voice, person, settings, allowFallback: selected ? false : allowFallback })) {
    try {
      const engine = selected ?? engineFor(row, settings);
      if (!engine) throw new Error(`no engine ${row.engine}`);
      // A clone_model the caller gives (a candidate model being compared) is said without the engine's delivery contract,
      // which holds only for the engine's own model.
      const model = engine.takes === 'reference' && clone_model ? clone_model : engine.model;
      const contract = model === engine.model ? engine.delivery_contract ?? null : null;
      if ((tagged || delivery) && !contract) throw new Error(`${model === engine.model ? engine.label : model} reads no sound tags or delivery controls`);
      const noReference = contract && (delivery?.style || (delivery?.instruct && delivery?.use_reference === false));
      const reference = engine.takes === 'reference' && !noReference ? fileOnThisComputer(row.reference, 'reference recording') : null;
      const answer = await ask({ say: {
        text: words, model, takes: engine.takes, holds_the_model_slot: engine.holds_the_model_slot !== false, speaker: row.speaker ?? null, lang_code: (engine.takes === 'speaker' ? row.lang_code : null) ?? engine.lang_code ?? row.lang_code ?? 'a',
        reference, reference_text: row.reference_text ?? null, out, loudness: settings.loudness,
        most_chars: engine.most_chars ?? null, sentences_per_call: engine.sentences_per_call ?? null, pause_seconds: engine.pause_seconds ?? 0,
        ...(contract ? { delivery_contract: contract, delivery: delivery ?? {} } : {}),
      } }, { settings, voice: row.id });
      if (!answer?.ok) throw new Error(answer?.error ?? 'the speech model made no sound');
      // What is said ends with its own last word (settings.ends; speak-with-mlx.py invariant 6), heard by a program of its own.
      if (settings.ends) {
        answer.ends = await endsOn({ recording: out, text: words, ...settings.ends }, { settings });
        if (answer.ends?.cut) answer.seconds = answer.ends.at_seconds;
      }
      return { out, seconds: answer.seconds, sample_rate: answer.sample_rate, took_seconds: answer.took_seconds, voice: { id: row.id, label: row.label }, engine: engine.id, voice_model: model, produced_by: engine.produced_by, passed_over: passed, speed: person.speed, ...(answer.delivery ? { delivery: answer.delivery } : {}), ...(answer.ends ? { ends: answer.ends } : {}) };
    } catch (error) {
      passed.push({ voice: row.id, why: String(error?.message ?? error) });
    }
  }
  throw said(settings.words.no_voice, { why: passed.map(item => `${item.voice}: ${item.why}`).join('; ') });
}

/** The run's speech program as an `ask`: the one the person granted (computer.start-a-program), else the settings' program. */
const grants = input => [input?.computer?.['start-a-program'] ?? []].flat();
const askWith = (input, ask) => ask ?? ((request, options) => askSpeaker(request, { ...options,
  python: grants(input)[0]?.program ?? input?.speech_python ?? null,
  models: grants(input).map(grant => grant?.models) }));

/**
 * Hands the sound `source` to the run's declared private output folder under its bound (`keep`): its byte identity and
 * the output manifest the engine keeps in Files. The folder is made only once the sound is whole.
 */
async function keepSound(source, keep, outputFolder) {
  const hash = makeHashCodeHasher();
  let bytes = 0;
  for await (const piece of createReadStream(source)) {
    bytes += piece.length;
    if (bytes > keep.max_bytes) throw new Error('The speech output exceeds its declared file limit.');
    hash.update(piece);
  }
  if (!bytes) throw new Error('The speech program returned an empty sound file.');
  const identity = hash.identity();
  mkdirSync(outputFolder, { recursive: true, mode: 0o700 });
  copyFileSync(source, path.join(outputFolder, keep.name), constants.COPYFILE_EXCL);
  return { file: identity, files: [{ name: keep.name, bytes, blake3: identity.slice(3) }] };
}

/**
 * tool:say-with-a-voice-model: { text, voice?, place?, voices?, places?, speech_python? } (voices and places are the rows of the person's two lists, handed in; this tool reads no records) -> { file, files, seconds, voice, engine, voice_model,
 * produced_by, passed_over, speed, text }. `file` is the generated bytes' identity; `files` is the engine's declared
 * output-tree manifest. Only a successful Files keep lets the engine return this result. A failed/unknown delivery
 * retries the original request key, never this producer. The optional outputFolder dependency is a test seam; the
 * public descriptor declares the fixed private folder from speak.json, never a caller-selected path.
 */
export async function say(input, _context, { settings = speakSettings(), ask = null, outputFolder = path.resolve(HERE, settings.keep.folder) } = {}) {
  if (existsSync(path.join(outputFolder, settings.keep.name))) throw new Error('The declared speech output already exists; retry the original tool request key.');
  const folder = mkdtempSync(path.join(os.tmpdir(), 'said-'));
  try {
    const person = personFromRows({ voices: input?.voices, places: input?.places }, settings, { place: input?.place ?? null });
    const made = await sayHere({ text: input?.text, voice: input?.voice ?? null, place: input?.place ?? null, out: path.join(folder, 'said.wav'), backend: input?.backend ?? null, delivery: input?.delivery ?? null }, { settings, ask: askWith(input, ask), person });
    const kept = await keepSound(made.out, settings.keep, outputFolder);
    const { out: _, ...rest } = made;
    return { ...kept, ...rest, text: String(input.text).trim() };
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

/**
 * tool:voices: { recording, label?, speech_python? } makes a voice from a recording of the person on this computer: the
 * speech model picks the stretch that ends where a sentence ends, and the answer holds { voice, files, file, said }.
 * `voice` is the row for the person's Voices list ({ id, values }: label, engine, reference_text, made_from, made_at) for
 * their AI to keep in a store; `files` is the manifest of its reference sound (the run's declared output), the file the
 * row's `reference` then names. Nothing is kept by this tool.
 */
export async function voices(input = {}, _context, { settings = speakSettings(), ask = null, outputFolder = path.resolve(HERE, settings.make.keep.folder) } = {}) {
  if (!input?.recording) throw said(settings.words.needs_recording, {}, 400);
  if (existsSync(path.join(outputFolder, settings.make.keep.name))) throw new Error('The declared voice output already exists; retry the original tool request key.');
  const recording = fileOnThisComputer(input.recording, 'recording');
  const folder = mkdtempSync(path.join(os.tmpdir(), 'voice-'));
  try {
    const out = path.join(folder, 'reference.wav');
    const engine = cloneEngine(settings);
    const picked = await askWith(input, ask)({ reference: { recording, out, hear_model: settings.make.hear_model, window: settings.make.window, fade_seconds: settings.make.fade_seconds } }, { settings });
    if (!picked?.ok) throw new Error(picked?.error ?? 'no reference could be made');
    const kept = await keepSound(out, settings.make.keep, outputFolder);
    const id = `own-${Date.now().toString(36)}`;
    const values = { label: input.label ?? settings.person.own_label, engine: engine.id, reference_text: picked.text, made_from: input.recording, made_at: new Date().toISOString() };
    return { voice: { id, values }, ...kept, said: fill(settings.words.made, { seconds: picked.seconds, name: input.recording, text: picked.text }) };
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

/**
 * A speech program kept warm for one run: started once in its `lines` road (do-work/speak-with-mlx.py), so each model is
 * loaded once and every later request of the run is only generation. `ask` has askSpeaker's shape; `close` ends the
 * program when the run is done (invariant 6: nothing outlives the run). Requests to one program are answered in order.
 */
// The one warm program that hears where a made line's last word ends (settings.ends): speak-with-mlx.py `lines` answering
// `ends` requests, kept apart from any program holding a speech model (its invariant 6: mlx-whisper beside Ming ended the
// program with a segmentation fault), started at the first line and let go after settings.ends.idle_seconds without one.
// It never keeps the caller's process alive: its handles are held only while a line waits on it.
// One kept hearer per program that starts it (the real spawn, or a caller's own).
const endHearers = new Map();
/** Cuts the recording where its text's last word ends; answers what was done. A hearing that fails keeps the sound whole and
 *  says why: a line is never refused for its ending. */
export async function hearEnd(request, { settings = speakSettings(), spawnProgram = spawn } = {}) {
  let hearer = endHearers.get(spawnProgram);
  if (!hearer) {
    let child = null;
    const speaker = warmSpeaker({ settings, spawnProgram: (...args) => (child = spawnProgram(...args)) });
    hearer = { ...speaker, idle: null, hold: on => [child, child?.stdin, child?.stdout].forEach(handle => (on ? handle?.ref?.() : handle?.unref?.())) };
    endHearers.set(spawnProgram, hearer);
  }
  const forget = () => { if (endHearers.get(spawnProgram) === hearer) { endHearers.delete(spawnProgram); hearer.close(); } };
  clearTimeout(hearer.idle);
  hearer.hold(true);
  let late;
  try {
    const answer = await Promise.race([hearer.ask({ ends: request }), new Promise((_, reject) => {
      late = setTimeout(() => reject(new Error(`the ending was not heard within ${settings.ends.most_seconds} s`)), settings.ends.most_seconds * 1000);
    })]);
    return answer?.ok ? Object.fromEntries(Object.entries(answer).filter(([key]) => key !== 'ok')) : { cut: false, why: String(answer?.error ?? 'the ending was not heard') };
  } catch (error) {
    forget();
    return { cut: false, why: String(error?.message ?? error) };
  } finally {
    clearTimeout(late);
    hearer.hold(false);
    hearer.idle = setTimeout(forget, settings.ends.idle_seconds * 1000);
    hearer.idle.unref();
  }
}

export function warmSpeaker({ settings = speakSettings(), python = null, models = null, spawnProgram = null } = {}) {
  const { command, args, row } = speakerCommand(settings, python);
  const child = (spawnProgram ?? spawn)(command, [...args.slice(0, -1), settings.warm.road], { env: speakerEnvironment(row, models), stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = [];
  let buffered = '';
  let ended = null;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffered += chunk;
    for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
      const text = buffered.slice(0, at); buffered = buffered.slice(at + 1);
      if (!text.trim()) continue;
      const next = waiting.shift();
      try { next?.resolve(JSON.parse(text)); } catch (error) { next?.reject(error); }
    }
  });
  const stop = why => { ended = why; while (waiting.length) waiting.shift().reject(new Error(why)); };
  child.on('error', error => stop(error?.code === 'ENOENT' ? settings.words.no_program : String(error?.message ?? error)));
  child.on('exit', () => stop(settings.words.warm_ended));
  const ask = request => new Promise((resolve, reject) => {
    if (ended) return reject(new Error(ended));
    waiting.push({ resolve, reject });
    child.stdin.write(`${JSON.stringify(withLocalModels(request, models))}\n`);
  });
  return { ask, close: () => { if (!ended) child.stdin.end(); } };
}

export function usableWordTimes(words) {
  return Array.isArray(words) && words.length > 0 && words.every((word, index) =>
    typeof word?.text === 'string' && word.text.trim() &&
    Number.isFinite(word.start) && Number.isFinite(word.end) &&
    word.start >= 0 && word.end > word.start &&
    (index === 0 || word.start >= words[index - 1].start));
}

const isIdentity = value => typeof value === 'string' && /^1f:[a-f0-9]{64}$/.test(value);

/**
 * Key the take by what the speech program and its checks receive. The local
 * output and reference paths have no effect on the sound. The reference bytes,
 * pinned model, runtime and check identities do. No key means no safe reuse.
 */
function checkedTakeKey({ say, reference, model, runtime, checks, owner, voice, speed, context = null }) {
  if (!say.text || typeof owner !== 'string' || !owner.trim() ||
      typeof voice !== 'string' || !voice.trim() || !Number.isFinite(speed) || speed <= 0 ||
      ![model, runtime, checks].every(isIdentity) || (say.reference && !isIdentity(reference)) ||
      (context !== null && !isIdentity(context))) return null;
  const { out: _out, reference: _path, ...request } = say;
  return makeHashCodeHexFromJson({
    kind: 'checked-narration-take', request, reference: say.reference ? reference : null,
    model, runtime, checks, owner, voice, speed, context,
  });
}

function matchingKeptTake(candidate, { key, owner, model }) {
  if (candidate?.take_key !== key || candidate.owner !== owner || candidate.voice_model !== model ||
      candidate.read_back?.ok !== true || candidate.pace_ok !== true ||
      !Number.isFinite(candidate.seconds) || candidate.seconds <= 0 ||
      !(candidate.audio instanceof Uint8Array) || !candidate.audio.length || candidate.audio.length !== candidate.bytes ||
      candidate.timing?.source !== candidate.file || !usableWordTimes(candidate.timing?.words)) return false;
  const hash = makeHashCodeHasher();
  hash.update(candidate.audio);
  return hash.identity() === candidate.file;
}

async function identityOfFile(file) {
  const hash = makeHashCodeHasher();
  for await (const piece of createReadStream(file)) hash.update(piece);
  return hash.identity();
}

async function identityOfCheckFile(file) {
  // The hearing model can be more than a gigabyte. Use the local native
  // BLAKE3 reader when it is installed, with the same identity on either path.
  let hex;
  try {
    hex = execFileSync('b3sum', ['--no-names', '--', file], { encoding: 'utf8', timeout: 30_000 }).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return identityOfFile(file);
  }
  const identity = `1f:${hex}`;
  if (!isIdentity(identity)) throw new Error('The check file identity is invalid.');
  return identity;
}

// Bind reuse to the installed speech programs and the exact local model revision.
export async function takeScope(input, { settings = speakSettings(), checkFiles, pace }) {
  const owner = input?.take_owner?.database;
  if (!owner) return null;
  const python = grants(input)[0]?.program ?? input?.speech_python ?? null;
  const { command, args, row } = speakerCommand(settings, python);
  const models = input?.models ?? grants(input).map(grant => grant?.models);
  const cache = process.env.HF_HUB_CACHE ?? process.env.HUGGINGFACE_HUB_CACHE
    ?? path.join(process.env.HF_HOME ?? path.join(os.homedir(), '.cache', 'huggingface'), 'hub');
  const heldModels = folders(models).length ? models : [cache];
  const resolvedModels = {};
  const modelKeys = {};
  for (const name of new Set([input?.clone_model, ...settings.engines.map(engine => engine.model)].filter(Boolean))) {
    const resolved = localModel(name, heldModels);
    if (!resolved) continue;
    const revision = path.basename(resolved);
    if (!/^[a-f0-9]{40}$/.test(revision)) continue;
    resolvedModels[name] = realpathSync(resolved);
    modelKeys[name] = makeHashCodeHexFromJson({ name, revision });
  }
  if (!Object.keys(modelKeys).length) return null;
  const metadata = execFileSync(command, ['-I', '-c',
    'import importlib.metadata as m, json, sys; print(json.dumps([sys.version, *(m.version(p) for p in sys.argv[1:])]))',
    'mlx', 'mlx-audio', 'numpy', 'soundfile',
  ], { encoding: 'utf8', timeout: 10_000 });
  const runtime = makeHashCodeHexFromJson({
    producer: await identityOfFile(fileURLToPath(import.meta.url)),
    programs: await Promise.all(args.slice(0, -1).map(identityOfFile)),
    versions: JSON.parse(metadata),
    environment: row.env ?? null,
  });
  const checks = makeHashCodeHexFromJson({
    programs: await Promise.all(checkFiles.map(identityOfCheckFile)),
    timing: settings.word_times,
    timer: await identityOfFile(path.resolve(HERE, settings.word_times.timer)),
    pace,
  });
  return { owner, models: modelKeys, resolvedModels, runtime, checks };
}

/**
 * Times the words of one said line and keeps them beside it (settings.word_times): runs tool:time-words-in-a-recording
 * (audio-transcription wordtime.py) on `out` and writes {source: identity, words: [{text, start, end}]} to the words file. Answers
 * {words_file, words}; a line whose words cannot be timed refuses, naming the line.
 */
export function keepWordsOfLine({ line, out, identity, outFolder }, { settings = speakSettings(), run = execFileSync } = {}) {
  const times = settings.word_times, timer = path.resolve(HERE, times.timer), python = expand(times.environment);
  const wordsFile = path.join(outFolder, fill(times.file, { line }));
  const scratch = mkdtempSync(path.join(path.dirname(wordsFile), '.word-times-'));
  const raw = path.join(scratch, 'heard.json');
  try {
    const models = [...new Set([times.model, ...(times.fallback_models ?? [])])];
    for (const model of models) {
      rmSync(raw, { force: true });
      run(existsSync(python) ? python : 'python3', ['-I', timer], { input: JSON.stringify({ source: out, out: raw, model }), encoding: 'utf8', maxBuffer: 1 << 26 });
      const timed = JSON.parse(readFileSync(raw, 'utf8'));
      if (!Array.isArray(timed.words)) throw new Error('The word timer gave no words array.');
      const words = timed.words.filter(word => String(word.text ?? '').trim()).map(word => ({ text: String(word.text).trim(), start: word.start, end: word.end }));
      if (!usableWordTimes(words)) continue;
      const checked = path.join(scratch, 'words.json');
      writeFileSync(checked, `${JSON.stringify({ source: identity, words })}\n`);
      renameSync(checked, wordsFile);
      return { words_file: wordsFile, words: words.length };
    }
    throw new Error('The word timer returned no usable word times.');
  } catch (error) {
    throw said(`The words of line {line} (${out}) could not be timed by ${timer}: {why}`, { line, why: String(error?.stderr || error?.message || error).trim().slice(-400) }, 500);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Says many lines in one run: { lines: [{ line, text }], voice?, place?, voices?, places?, out_folder,
 * speech_python?, models? } -> { said: [{ ...the line's other fields, line, text, out, file, seconds, took_seconds, voice, engine, voice_model, produced_by, speed }] }.
 * `clone_model` (when given) is the model a voice that takes a reference recording is cloned with, in place of the engine's own.
 * One warm program says the lines in order, loading the model once (two programs would be two copies of an 18 GB model); a line's sound
 * is written to out_folder/<line>.wav and answered with its BLAKE3 identity, byte length, the day made and its Files name.
 * A failed line usually fails the call. The narration workflow asks for report_refused so it can keep the good siblings, then
 * retry or fail with each refused line still accounted for.
 */
export async function sayLines(input, { settings = speakSettings(), spawnProgram = null, timeWords = null, readKeptTake = null } = {}) {
  const lines = Array.isArray(input?.lines) ? input.lines : [];
  if (!lines.length) throw said(settings.words.needs_text, {}, 400);
  if (!input?.out_folder) throw said(settings.words.needs_out_folder, {}, 400);
  const outFolder = expand(input.out_folder);
  mkdirSync(outFolder, { recursive: true });
  const person = personFromRows({ voices: input?.voices, places: input?.places }, settings, { place: input?.place ?? null });
  const python = grants(input)[0]?.program ?? input?.speech_python ?? null;
  const models = input?.models ?? grants(input).map(grant => grant?.models);
  let speaker;
  const generated = [];
  const refused = [];
  const references = new Map();
  const keyScope = input?.take_key_scope;
  const refuseLine = ({ line, text, verdict_id }, error) => {
    if (input?.report_refused !== true) throw error;
    refused.push({ line, text, verdict_id, failed: true, why: String(error?.message ?? error) });
  };
  try {
    for (const request of lines) {
      // A line's own other fields (its verdict, its place in a script) come back with it, so the caller can match each
      // said line to what it asked for without a second lookup.
      const { line, text, take_key: _suppliedKey, ...asked } = request;
      try {
        const out = path.join(outFolder, `${line}.wav`);
        let takeKey;
        let reused;
        const ask = async (modelRequest, { voice }) => {
          reused = undefined;
          if (keyScope) {
            const { say } = modelRequest;
            if (say.reference && !references.has(say.reference)) {
              references.set(say.reference, await identityOfFile(say.reference));
            }
            takeKey = checkedTakeKey({
              say, reference: references.get(say.reference), model: keyScope.models?.[say.model],
              runtime: keyScope.runtime, checks: keyScope.checks, owner: keyScope.owner,
              voice, speed: person.speed, context: request.context_identity,
            });
          }
          if (takeKey && readKeptTake) {
            const candidate = await readKeptTake({ key: takeKey, owner: keyScope.owner });
            if (matchingKeptTake(candidate, { key: takeKey, owner: keyScope.owner, model: modelRequest.say.model })) {
              writeFileSync(out, candidate.audio, { flag: 'wx' });
              reused = candidate;
              return { ok: true, seconds: candidate.seconds, sample_rate: candidate.sample_rate };
            }
          }
          speaker ??= warmSpeaker({ settings, python, models, spawnProgram });
          const snapshot = keyScope?.resolvedModels?.[modelRequest.say.model];
          return speaker.ask(snapshot ? { say: { ...modelRequest.say, model: snapshot } } : modelRequest);
        };
        const made = await sayHere({ text, voice: input?.voice ?? null, place: input?.place ?? null, out, clone_model: input?.clone_model ?? null, backend: input?.backend ?? null, delivery: input?.delivery ?? null }, { settings, ask, person, allowFallback: input?.allow_fallback === true });
        const hash = makeHashCodeHasher();
        let bytes = 0;
        for await (const piece of createReadStream(out)) { hash.update(piece); bytes += piece.length; }
        const file = hash.identity();
        // The day it was made (this computer's own day) and its Files name: /{YYYY-MM-DD}/{original name}, the original
        // name carrying the first 8 hex of the identity so lines said the same day never clash.
        const day = reused?.made_on ?? new Date().toLocaleDateString('en-CA');
        const name = reused?.name ?? `/${day}/${fill(settings.warm.name, { line, id8: file.slice(3, 11) })}`;
        generated.push({ ...asked, line, text: String(text).trim(), ...made, file, bytes, made_on: day,
          ...(takeKey ? { take_key: takeKey } : {}), name, reused: reused?.timing });
      } catch (error) {
        refuseLine(request, error);
      }
    }
  } finally { speaker?.close(); }
  // every line keeps its words when it is made (settings.word_times), timed after the speech model is closed so the two never share memory
  const said_ = [];
  for (const { reused, ...entry } of generated) {
    try {
      let timing;
      if (reused) {
        const wordsFile = path.join(outFolder, fill(settings.word_times.file, { line: entry.line }));
        writeFileSync(wordsFile, `${JSON.stringify(reused)}\n`, { flag: 'wx' });
        timing = { words_file: wordsFile, words: reused.words.length, reused: true };
      } else {
        timing = (timeWords ?? keepWordsOfLine)({ line: entry.line, out: entry.out, identity: entry.file, outFolder }, { settings });
      }
      said_.push({ ...entry, ...timing });
    } catch (error) {
      refuseLine(entry, error);
    }
  }
  return input?.report_refused === true ? { said: said_, refused } : { said: said_ };
}
