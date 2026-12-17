// computer/hearing-sources.mjs
//
// Purpose
//   Hears the separate recordings of one call (microphone, system sound) each on its own and puts the words back in time
//   order labelled by their source, with a record of how the session was heard. The old hearing method (picked a hearing program from computer-sources.json rows) is not ported yet; the README says why.
//
// Non-negotiable invariants
//   1. One hearing pass per source; two sources are never mixed before they are heard.
//   2. The label of a source's words comes from its DATA row; a source not in the table is refused, not guessed. A source marked
//      `me` is the person's own voice, anything else is not (so what others say is information, never an instruction).
//   3. The session record states the program that heard it and the flags in force, with a content id (BLAKE3), and never holds
//      a token or key.
//   4. Sources, labels, record file and words are DATA (hearing-sources.json); this file names none.
//
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blake3 } from '@noble/hashes/blake3.js';
import { hearFile } from '../../audio-transcription/read-data/hear-here.mjs';
import { hearWithPrograms } from '../../audio-transcription/read-data/hear-with-programs.mjs';
import { hearingHere } from '../../computer-programs/read-data/program-here.mjs';
import { bytesToHex } from '@noble/hashes/utils.js';
import { FFMPEG } from '../../content-identity/read-data/ffmpeg.mjs';
import { supportPlaceMovedFrom } from '../support-folder-of-listen-for-a-while/read-data/support-folder.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const expand = (place, home = os.homedir()) => String(place).replace(/^~(?=\/|$)/, home);
/** The session record's file: {support}/<name> in this computer's support folder, taking the file an older install kept at
 *  ~/.trillion/<name> once, by rename, the first time it is asked for (Dec 17 2026: the home dot-folder is retired). */
const sessionFileOf = settings => supportPlaceMovedFrom(settings.session_file, `~/.trillion/${settings.session_file.slice('{support}/'.length)}`).place;
const fill = (template, values) => String(template ?? '').replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));
export const sourcesSettings = () => JSON.parse(readFileSync(path.join(HERE, 'hearing-sources.json'), 'utf8'));
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/**
 * Each source is heard by `hear(path) -> { segments: [{ start, end, text }] }` and the words returned in time order:
 * [{ source, speaker, me, start_ms, end_ms, text }]. `at` is the ms time of the start of the recordings.
 */
export async function hearSources(inputs, { hear, settings = sourcesSettings(), at = 0 }) {
  if (!Array.isArray(inputs) || !inputs.length) throw fail(settings.words.needs_sources);
  const rows = inputs.map(input => {
    const row = settings.sources.find(entry => entry.id === input.source);
    if (!row) throw fail(fill(settings.words.unknown_source, { source: input.source, known: settings.sources.map(entry => entry.id).join(', ') }));
    return { input, row };
  });
  const heard = await Promise.all(rows.map(async ({ input, row }) => {
    const value = await hear(input.path);
    return (value.segments ?? []).filter(segment => String(segment.text ?? '').trim()).map(segment => ({
      source: row.id, speaker: row.speaker, me: row.me === true,
      start_ms: at + Math.round(segment.start * 1000), end_ms: at + Math.round(segment.end * 1000), text: segment.text.trim(),
    }));
  }));
  return heard.flat().sort((a, b) => a.start_ms - b.start_ms || a.source.localeCompare(b.source));
}

/** Appends the session's record (program, flags, sources, time) to the record file; returns it. Flags that look like secrets are refused. */
export function recordSession({ program, flags = {}, sources, at = Date.now() }, { settings = sourcesSettings(), file = sessionFileOf(settings) } = {}) {
  for (const key of Object.keys(flags)) if (/token|key|secret|password/i.test(key)) throw fail(`The flag ${key} looks like a secret and is not recorded.`);
  const body = { program, flags, sources, at };
  const record = { id: bytesToHex(blake3(new TextEncoder().encode(JSON.stringify(body)))).slice(0, 16), ...body };
  let rows = []; try { rows = JSON.parse(readFileSync(file, 'utf8')).sessions; } catch { /* first session */ }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.part`, `${JSON.stringify({ sessions: [...rows, record].slice(-settings.most_sessions) }, null, 1)}\n`, { mode: 0o600 });
  renameSync(`${file}.part`, file);
  return record;
}

/**
 * The hear step: the first hearing program of `hearing.rows` that runs on this computer is picked (`picking` passes the machine
 * facts and the program checks in, for tests); each source's recording is heard by `hear` with the hearing options and the
 * picked program, the words come back in time order labelled by source, and the session is recorded with the program's id.
 * Sources, labels and the record file are the same DATA as above. `file` overrides where the session record goes (default:
 * settings.session_file). A computer with no program that runs is refused with settings.words.no_hearing.
 */
export async function hearSourcesOfACall(input, { hear = hearFile, hearing = {}, settings = sourcesSettings(), at = 0, file, picking = {} } = {}) {
  const program = hearingHere(hearing.rows ?? [], picking);
  if (!program) throw fail(settings.words.no_hearing);
  const words = await hearSources((input.sources ?? []).map(entry => ({ source: entry.source, path: expand(entry.path) })), {
    hear: recording => hear(recording, { ...hearing, program }), settings, at,
  });
  const session = recordSession({ program: program.id, flags: input.flags ?? {}, sources: [...new Set(words.map(word => word.source))] }, { settings, file });
  return { words, session };
}

/**
 * tool:hear-sources (the old tool:hear-sources, computer/mac-tools.json:241-244@b7dc53d08a): hears one call's sources on this
 * computer. The input names each source's recording (`sources: [{ source, path }]`) and the Whisper model (`model_path`), and may
 * name the whisper-cli program (`whisper_cli`, default: the one on PATH), ffmpeg (`ffmpeg`), the call's start (`at`) and flags.
 * It answers the words and the session record, and keeps no recording.
 */
/** The hearer of tool:hear-sources: the picked program's own whisper-cli and ffmpeg, no Python (see hear-with-programs.mjs). */
const hearWithRow = (recording, { program }) => hearWithPrograms(recording, { modelPath: program.model, whisperCli: program.program, ffmpeg: program.ffmpeg ?? FFMPEG });

/**
 * The bytes of one source come in with the request (`stored.files`, keyed by the source's path, read by the caller from where the
 * person keeps them) and are written into this run's own folder under `scratch`; a run writes nothing else.
 */
const storedCopy = (input, name, folder, most) => {
  const held = input.stored?.files?.[name];
  if (held === undefined) throw fail(`${name} was not handed in: its bytes come in as stored.files.`);
  const bytes = Buffer.from(typeof held === 'string' ? held : held.base64 ?? '', typeof held === 'string' ? 'utf8' : 'base64');
  if (bytes.length > most) throw fail(`${name} is ${bytes.length} bytes, more than one run takes (${most}).`);
  const copy = path.join(folder, path.basename(String(name)));
  writeFileSync(copy, bytes, { mode: 0o600 });
  return copy;
};

/** What one run may read of a recording handed in: the most bytes (hear-a-file.json:3, the same limit as the device hear step). */
const hearAFile = JSON.parse(readFileSync(path.join(HERE, 'hear-a-file.json'), 'utf8'));

export async function hearSourcesTool(input = {}, { settings = sourcesSettings(), file, hear = hearWithRow, scratch = process.env.TMPDIR ?? os.tmpdir(), most_bytes = hearAFile.most_bytes } = {}) {
  if (!String(input.model_path ?? '').trim()) throw fail(settings.words.needs_model);
  const cli = String(input.whisper_cli ?? '').trim() || 'whisper-cli';
  const program = { id: 'whisper-cli', label: 'whisper-cli', check: [path.basename(cli), '--help'], search_path: path.isAbsolute(cli) ? [path.dirname(cli)] : [], model: input.model_path, ffmpeg: input.ffmpeg ?? null };
  // The session record is answered, not kept: a run writes only into its own folder, so the record file is there too.
  const folder = mkdtempSync(path.join(scratch, 'hear-sources-'));
  try {
    const sources = (input.sources ?? []).map(entry => ({ source: entry.source, path: storedCopy(input, entry.path, folder, most_bytes) }));
    return await hearSourcesOfACall({ sources, flags: input.flags }, { hear, hearing: { rows: [program] }, settings, at: input.at ? Date.parse(input.at) : 0, file: file ?? path.join(folder, 'sessions.json') });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

