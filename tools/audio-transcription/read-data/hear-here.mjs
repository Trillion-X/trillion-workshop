// tools/audio-transcription/read-data/hear-here.mjs
//
// Purpose
//   Hears on the person's own computer, with the whisper-cli and model they chose, so nobody pays a speech service:
//   - hearARecording (tool:hear-a-recording): a recording in the person's files into timed words.
//   - hearALink (tool:hear-a-link): a link to a video or a recording (any page the link reader can read, such as
//     yt-dlp's thousands of sites) into its words. The page's own captions win when it has them; otherwise its sound is
//     fetched and heard here. The words are answered; nothing is kept.
//   Both run as functions of the workflows run-a-function.mjs runner, which hands each function its host (fn(input, host)).
//   A recording is read by name through host.readWholeFile (the run's files right), not through a door. Hearing is
//   do-work/audio_transcription.py `transcribe` (this folder's own seam). Link parsing, command execution and flow use
//   the recovered source helpers; this file binds them to the host and the transcription seam.
//
// Non-negotiable invariants
//   1. Never an empty answer without a reason: every road that yields no words throws an error saying why in plain
//      words (no link reader, no model, the page refused, nobody speaks), so the run fails with that reason and the AI
//      and the person know what to do next.
//   2. Which programs read links, their arguments, the caption languages and every word are DATA
//      (read-data/hear-a-link.json); this file names no site, no program and no language.
//   3. Nothing is kept on the computer after the run: the working folder is removed whatever happens.
//   4. A recording is read by the run's host into the run's own folder and removed there once heard; the person's file is
//      never changed.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { hearingHere } from '../../computer-programs/read-data/program-here.mjs';
import { captionWords, refusedThisCopy } from './read-link-captions.mjs';
import { linkToolsFor } from './hear-link-flow.mjs';
import { fileURLToPath } from 'node:url';

export { captionWords, refusedThisCopy };

const run = promisify(execFile);
/** The tool's own Python environment, made from hearing/requirements.txt (never the system Python): the hearing road runs in it. */
export const toolPython = () => process.env.AUDIO_TRANSCRIPTION_PYTHON || path.join(os.homedir(), '.local', 'share', 'tool-environments', 'audio-transcription', 'bin', 'python');
const HERE = path.dirname(fileURLToPath(new URL(import.meta.url)));
export const linkSettings = () => JSON.parse(readFileSync(path.join(HERE, 'hear-a-link.json'), 'utf8'));
const fill = (template, values) => String(template ?? '').replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));
/**
 * Runs one fetcher command (a row's `info`, `captions` or `sound`), its words filled; stdout, or throws its last line.
 * With the DATA switch on (hear-a-link.json `confine`) the link reader, which reads untrusted pages, runs confined under
 * the switch's tier (the Seatbelt runner of tools/run-on-a-persons-computer): it writes only in this run's folder.
 */
export const runFetcher = (row, part, values, seconds, confine = linkSettings().confine) => {
  const [first, ...args] = row[part].map(word => fill(word, values));
  const command = row.program && first === row.check[0] ? row.program : first;
  const failure = (error, stderr = error.stderr) => new Error((String(stderr ?? '').trim().split('\n').filter(line => !/^WARNING/.test(line)).pop() || error.message).replace(/^ERROR:\s*/, ''));
  if (confine?.enabled === true) {
    return import('../../run-on-a-persons-computer/confined-run.mjs')
      .then(({ runConfined }) => runConfined(command, args, { tier: confine.tier, workspace: values.folder, timeout_ms: seconds * 1000, scoped_env: row.env ?? {} }))
      .then(done => done.stdout, error => { throw failure(error); });
  }
  return new Promise((resolve, reject) => {
    execFile(command, args, { env: row.env, maxBuffer: 64 * 1024 * 1024, timeout: seconds * 1000 }, (error, stdout, stderr) => {
      if (error) return reject(failure(error, stderr));
      resolve(String(stdout));
    });
  });
};
const expand = place => String(place).replace(/^~(?=\/|$)/, os.homedir());
const said = (template, values, status) => Object.assign(new Error(fill(template, values)), status ? { status } : {});

/** The hearing options of a picked hearing row: its found program is the whisper-cli, `model` and `ffmpeg` are its own paths, and the request's options fill what the row leaves out. */
const optionsOfRow = (row, options) => ({ ...options, modelPath: row.model ?? options.modelPath, whisperCli: row.program, ffmpeg: row.ffmpeg ?? options.ffmpeg ?? null });

/** The seam's `transcribe` on one file: { text, segments, language, produced_by }, or throws the seam's last line. With `program` (a picked hearing row) its options come from the row; without it, from the options given. */
export async function hearFile(file, given, words = linkSettings().words) {
  const { modelPath, whisperCli = null, ffmpeg = null, language = '', python = 'python3', script = path.join(HERE, '..', 'do-work', 'audio_transcription.py') } = given.program ? optionsOfRow(given.program, given) : given;
  const out = `${file}.heard.json`;
  const programs = [...(whisperCli ? ['--whisper-cli', whisperCli] : []), ...(ffmpeg ? ['--ffmpeg', ffmpeg] : [])];
  // No model file given: the tool's one hearing road, run by the tool's own Python (transcribe_mlx.py hears through whisper_here).
  const road = !String(modelPath ?? '').trim();
  try {
    await (road
      ? run(given.python ?? toolPython(), [given.script ?? path.join(HERE, '..', 'do-work', 'transcribe_mlx.py'), 'transcribe', '--audio', file, '--out', out, '--model-path', 'auto'], { maxBuffer: 64 * 1024 * 1024 })
      : run(python, [script, 'transcribe', '--audio', file, '--out', out, '--model-path', modelPath, ...programs], { maxBuffer: 64 * 1024 * 1024 }));
  } catch (error) {
    throw new Error(String(error.stderr ?? '').trim().split('\n').pop() || error.message);
  }
  const heard = JSON.parse(readFileSync(out, 'utf8'));
  rmSync(out, { force: true });
  const segments = (heard.segments ?? []).map(({ start, end, text }) => ({ start, end, text: String(text ?? '').trim() }));
  return { text: String(heard.full_text ?? segments.map(segment => segment.text).join(' ')).trim(), segments, language: heard.language || language || null,
    duration: Number.isFinite(heard.duration) ? heard.duration : null, produced_by: road ? words.heard_by_road : words.heard_by };
}

/** The hearing settings of one request; refuses without a model unless a test gives its own hearing. */
export const hearingOf = (input, words) => {
  if (!String(input?.model_path ?? '').trim()) {
    if (!existsSync(toolPython())) throw said(words.needs_model, {}, 400);
    return { modelPath: '', language: input?.language ?? '' };   // the hearing road, in the tool's own environment
  }
  return { modelPath: input.model_path, whisperCli: input.whisper_cli ?? null, ffmpeg: input.ffmpeg ?? null, language: input.language ?? '' };
};

/**
 * tool:hear-a-recording: { file, model_path, whisper_cli?, ffmpeg?, language? } -> { text, segments, language,
 * heard_whole, produced_by }: a recording from the person's files (`file`, its name or identity), read by the run's host,
 * heard free on the person's computer.
 */
/** Whether `file` is a file on this computer already: an absolute path to a regular file (one the engine placed). */
export function placedHere(file) {
  const given = String(file ?? '');
  if (!path.isAbsolute(given)) return false;
  try { return statSync(given).isFile(); } catch { return false; }
}

export async function hearARecording(input, host, { hear = hearFile } = {}) {
  const settings = linkSettings();
  const words = settings.words;
  if (!String(input?.file ?? '').trim()) throw said(words.needs_file, {}, 400);
  const hearing = hear === hearFile ? hearingOf(input, words) : {};
  // A file the engine placed in the run's own folder (its input names it by identity at a namespace-file field, the engine
  // reads it there in raw spans and hands its local path, trillion-rust src/tool_runs/tools/input_files.rs) is heard where
  // it is: nothing is read through the door and nothing is copied. Anything else is a name in the person's files, read
  // through the run's own files right, as a row that holds one asks (tool:transcribe-file).
  if (placedHere(input.file)) return { ...(await hear(input.file, hearing, words)), heard_whole: true };
  const { title, size, bytes } = await host.readWholeFile(input.file, { mostBytes: settings.most_bytes });
  if (!bytes) throw said(words.too_large, { file: input.file, size });
  const folder = mkdtempSync(path.join(os.tmpdir(), 'heard-'));
  try {
    const file = path.join(folder, `recording${path.extname(title) || '.wav'}`);
    writeFileSync(file, bytes, { mode: 0o600 });
    return { ...(await hear(file, hearing, words)), heard_whole: true };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The content identity of a file the engine placed: its folder is the identity's hex (trillion-rust input_files.rs puts a
 *  file at `<run folder>/<folder>/<identity hex>/<name>`), and a placed file is a person's file by its BLAKE3 identity (1f:). */
export function placedIdentity(file, prefix) {
  const hex = path.basename(path.dirname(String(file ?? '')));
  return /^[0-9a-f]{64}$/.test(hex) ? `${prefix}${hex}` : null;
}

/**
 * tool:hear-a-recording: { file, model_path, ... } -> { identity, transcript, transcript_name, segments, duration, language,
 * heard_whole, produced_by }: hears the recording the engine placed (hearARecording) and keeps the whole transcript in the
 * person's Files (`transcripts.folder` of hear-a-link.json, one file per recording, named by its identity's hex), through the
 * run's write-only files right in raw pieces (host.writeLarge), so the answer stays a few hundred bytes whatever the length:
 * a step answer is kept in the wake book, whose record is bounded (1 MiB; a 20-minute recording's timed words are about
 * 250 KB). A caller reads the words by `transcript`, an identity at a namespace-file field, which the engine places.
 */
export async function hearAndKeepARecording(input, host, { hear = hearFile } = {}) {
  const settings = linkSettings();
  const heard = await hearARecording(input, host, { hear });
  if (input?.keep_transcript === false) return heard;
  const identity = placedIdentity(input.file, settings.transcripts.identity_prefix);
  if (!identity) throw said(settings.words.not_placed, { file: input.file }, 400);
  const name = `${settings.transcripts.folder}${identity.slice(settings.transcripts.identity_prefix.length)}.json`;
  const bytes = Buffer.from(JSON.stringify({ identity, ...heard }));
  const kept = await host.writeLarge(name, { size: bytes.length, readAt: async (offset, length) => bytes.subarray(offset, offset + length) }, { mediaType: settings.transcripts.media_type });
  if (typeof kept?.identity !== 'string') throw said(settings.words.not_kept, { name });
  return { identity, transcript: kept.identity, transcript_name: name, segments: heard.segments.length, duration: heard.duration,
    language: heard.language, heard_whole: heard.heard_whole, produced_by: heard.produced_by };
}

/** The program a fetcher row runs: the one the person gave, else its check program in `search_path`, else on PATH. */
export function fetcherProgram(row, given = null) {
  if (given) return given;
  const name = row.check[0];
  return (row.search_path ?? []).map(folder => path.join(expand(folder), name)).find(file => existsSync(file)) ?? name;
}

/**
 * tool:hear-a-link: { url, languages?, model_path?, link_reader? } -> { url, title, duration_seconds, text,
 * segments, language, heard_whole, source: 'captions' | 'heard', produced_by }. Throws why when there are none.
 */
export async function hearALink(input, _context = {}, { fetchers = null, hear = hearFile, settings = linkSettings() } = {}) {
  const words = settings.words;
  const hearing = hear === hearFile
    ? (String(input?.model_path ?? '').trim() ? { ...hearingOf(input, words), produced_by: words.heard_by } : null)
    : { produced_by: words.heard_by };
  const flow = linkToolsFor({
    linkSettings: () => settings,
    hearingHere: rows => {
      if (!input.link_reader || !rows.length) return hearingHere(rows);
      const row = rows[0];
      const requested = String(input.link_reader);
      const exact = path.isAbsolute(requested) || requested.includes(path.sep) ? path.resolve(expand(requested)) : null;
      const found = hearingHere([{ ...row, check: [path.basename(requested), ...row.check.slice(1)], ...(exact ? { search_path: [path.dirname(exact)] } : {}) }]);
      if (!found || (exact && found.program !== exact)) return null;
      return { ...found, check: row.check };
    },
    hearWith: (row, file) => hear(file, hear === hearFile ? hearingOf(input, words) : {}, words),
    runFetcher, captionWords, refusedThisCopy, fill,
  });
  return flow.hear(input, {}, { fetchers, hearing });
}
