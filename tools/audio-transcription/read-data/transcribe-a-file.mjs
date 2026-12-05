// tools/audio-transcription/read-data/transcribe-a-file.mjs
//
// Purpose
//   tool:transcribe-file: the words said in one recording in the person's files, heard on this computer with the MLX
//   Whisper engine (do-work/transcribe_mlx.py, which shapes whisper_here.py's answer), answered with every word's own
//   start and end in seconds. It replaces the account-side tool:transcribe-file (records/workshop-account-tool-records.json,
//   which ran on every new audio file). It keeps nothing: tool:keep-transcript writes the answer through the record writer.
//
// Non-negotiable invariants
//   1. A word or segment without finite times is dropped, never given guessed times.
//   2. The person's file is never changed; the engine places a read-only copy in this run's folder and owns its cleanup.
//   3. The model is an explicit supported choice or MODEL_REPO; the answer says which engine heard it. A native run reads
//      models only from its existing model grant and keeps its writable cache in its own temporary folder.
//   4. Refuses without `file`, in words; nothing is heard on a guess.
//   5. A tool call names one Files identity at its namespace-file input. An identity left unplaced is refused before a
//      host read: silently falling back to JSON pages can spend the whole run downloading without hearing anything.

import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hearARecording } from './hear-here.mjs';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The existing default, retained when a caller does not explicitly choose another supported model. */
export const MODEL_REPO = 'mlx-community/whisper-small-mlx';
/** The seam the MLX engine is called through (argv: transcribe --audio F --out F.json --model-path REPO). */
export const MLX_SCRIPT = path.join(HERE, '..', 'do-work', 'transcribe_mlx.py');

// Whisper's own control tokens ([_BEG_], <|en|>) are not words anyone said.
const SPECIAL = /^(\[_[^\]]*_\]|<\|.*\|>)$/;
const finite = value => typeof value === 'number' && Number.isFinite(value);

/** The one shape a transcript is answered in, from the seam's answer (`heard`): text, timed segments with timed words, language. */
export function transcriptOfHeard(heard, { language = '', produced_by = 'mlx_whisper' } = {}) {
  const segments = (heard.segments ?? [])
    .filter(segment => finite(segment.start) && finite(segment.end))
    .map(segment => ({
      start: segment.start,
      end: segment.end,
      text: String(segment.text ?? '').trim(),
      words: (segment.words ?? [])
        .filter(word => finite(word.start) && finite(word.end))
        .map(word => ({ word: String(word.word ?? '').trim(), start: word.start, end: word.end }))
        .filter(word => word.word && !SPECIAL.test(word.word)),
    }));
  const text = String(heard.full_text ?? segments.map(segment => segment.text).join(' ')).trim();
  return { text, segments, language: heard.language || language || null, produced_by };
}

/** Hears one copied recording with the MLX seam; throws the seam's last line when it cannot hear it. */
export async function hearWithMlx(file, { language = '', python, model = MODEL_REPO, models } = {}) {
  const work = mkdtempSync(path.join(os.tmpdir(), 'transcribe-'));
  const out = path.join(work, 'heard.json');
  try {
    const scoped = models ? ['--models-dir', models, '--work-dir', work] : [];
    await run(python, [MLX_SCRIPT, 'transcribe', '--audio', file, '--out', out, '--model-path', model,
      ...scoped, ...(language ? ['--language', language] : [])], {
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    const heard = JSON.parse(readFileSync(out, 'utf8'));
    return transcriptOfHeard(heard, { language, produced_by: heard.engine ?? 'mlx_whisper' });
  } catch (error) {
    throw new Error(String(error.stderr ?? '').trim().split('\n').pop() || error.message);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * tool:transcribe-file: { file, program, computer, model?, language? } -> { text, segments: [{ start, end, text, words }], language, heard_whole, produced_by }.
 * The tool row takes a recording's Files identity and the engine replaces it with its read-only staged path. Internal
 * callers may still use a host-backed name; that compatibility is not the tool's public input. `program` is the path of the
 * Python with mlx_whisper that the person granted to this run (computer.start-a-program, program_kind voice-model); it is
 * never a default, so a run without a grant is refused in words.
 */
export async function transcribeAFile(input, host, { hear = hearWithMlx } = {}) {
  if (!String(input?.file ?? '').trim()) {
    throw Object.assign(new Error('Give `file`: the recording\'s name or identity in the person\'s files.'), { status: 400 });
  }
  if (!String(input?.program ?? '').trim()) {
    throw Object.assign(new Error('Give `program`: the Python with mlx_whisper that the person granted to this run.'), { status: 400 });
  }
  if (/^(?:1f|12):[0-9a-f]{64}$/.test(String(input.file))) {
    throw Object.assign(new Error('The recording was not placed in this run. Call this tool with its namespace-file input through the engine so it reads the file in raw spans before transcription.'), { code: 'recording_not_placed' });
  }
  const grant = input.computer?.['start-a-program'];
  // Optional runtime-folder reads must not turn a public call into one without its required program grant.
  // Existing in-process callers that do not pass `computer` keep their host-backed compatibility path.
  if (Object.hasOwn(input, 'computer') && !grant) {
    throw Object.assign(new Error('Give computer.start-a-program: the Python, environment and model folder granted to this run.'), { status: 400 });
  }
  if (grant && (grant.program !== input.program || !String(grant.models ?? '').trim())) {
    throw Object.assign(new Error('Use the granted Python and give its existing model folder in computer.start-a-program.models.'), { status: 400 });
  }
  const model = input.model ?? MODEL_REPO;
  return hearARecording({ file: input.file, model_path: model, language: input.language ?? '' }, host, {
    hear: (file, _hearing) => hear(file, { language: input.language ?? '', python: input.program, model, models: grant?.models }),
  });
}

