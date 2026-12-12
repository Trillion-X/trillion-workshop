// tools/generate-speech/do-work/say-lines-until-heard.mjs
//
// Purpose
//   Says each line in the person's voice and keeps only a take that is heard exactly as written. For every line still
//   unheard it says a new take (read-data/speak.mjs sayLines, the same warm programs as say-lines.mjs), hears it with
//   read-data/hear_a_take.py (whole, its first seconds alone, and after the sound that will come before it), keeps the first
//   take heard as written, and tries again up to read-data/hear-takes.json takes_max. A line no take matches is refused,
//   never kept. The request is JSON on standard input:
//     { lines: [{ line, text, context? }], voice?, place?, voices?, places?, out_folder, takes_max? }
//   context names a sound file whose last seconds come just before the line (the cut so far); without it two hearings run.
//   The clone model is the person's: clone_model in the settings row grade-and-repair-speech-audio (the row clone_speech.py
//   loads its model from), given as `settings` (that row's settings object) or `settings_file` (a JSON file of it). A request
//   with neither, or without a clone_model string in it, is refused by name; no model of this tool's own stands in, so a bridge
//   line and a re-voiced line of one piece are said by one model.
//   The last line printed is { result: { said: [...], refused: [...] } } (each said line as sayLines gives it, plus
//   take, takes and heard), exit 1 when any line is refused, or { error }. Kept takes are out_folder/<line>.wav; every take
//   tried stays as out_folder/take-<n>/<line>.wav.
//   Why (Dec 2 2026): a clone take of "Some coaches say the shoulders start it." read right alone but was heard as
//   "started" in the cut on three cuts in a row; the fix was to make takes and keep the one heard right, by hand
//   (rotation run 1796187219, voice/hear_b8_takes.py). This makes that the way every line is said.
//
// Non-negotiable invariants
//   1. It reads and writes no records; voices and places are input rows, as for say-lines.mjs.
//   2. A line is kept only when every hearing matches its words; nothing is waived.
//   3. Code on this computer runs directly; no engine call.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sayLines } from '../read-data/speak.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const hearer = path.join(here, '..', 'read-data', 'hear_a_take.py');
const settingsFile = path.join(here, '..', 'read-data', 'hear-takes.json');

export function hearTake({ text, take, context }, { settings, run = execFileSync } = {}) {
  const argv = [hearer, '--text', text, '--take', take, '--settings', settingsFile, ...(context ? ['--context', context] : [])];
  const out = run(settings.python, argv, { encoding: 'utf8', maxBuffer: 1 << 24 });
  return JSON.parse(String(out).trim().split('\n').pop());
}

/** The clone model the person's settings row names, or an error naming what is missing; never a default. */
export function cloneModelOf(input) {
  const given = input?.settings ?? (input?.settings_file ? (existsSync(input.settings_file) ? JSON.parse(readFileSync(input.settings_file, 'utf8')) : null) : null);
  if (input?.settings_file && given === null) throw new Error(`settings_file ${input.settings_file} is not a file; the clone model is read from the person's settings row grade-and-repair-speech-audio (clone_model)`);
  const model = given?.clone_model;
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error("the request gives no clone_model: give `settings` (or `settings_file`) holding the person's settings row grade-and-repair-speech-audio, the row clone_speech reads its clone_model from; this tool has no model of its own to fall back to");
  }
  return model.trim();
}

export async function sayUntilHeard(input, { say = sayLines, hear = hearTake } = {}) {
  const clone_model = cloneModelOf(input);
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  const most = Math.max(1, Number(input?.takes_max ?? settings.takes_max) || 1);
  let waiting = (input?.lines ?? []).map(l => ({ ...l, tries: [] }));
  const kept = [];
  for (let n = 1; n <= most && waiting.length; n++) {
    const folder = path.join(input.out_folder, `take-${n}`);
    const { said } = await say({ ...input, clone_model, lines: waiting.map(({ tries, context, ...l }) => l), out_folder: folder });
    const still = [];
    for (const [i, line] of waiting.entries()) {
      const made = said[i];
      const heard = hear({ text: line.text, take: made.out, context: line.context }, { settings });
      line.tries.push({ take: n, out: made.out, file: made.file, ...heard });
      if (heard.heard_as_written) {
        const keep = path.join(input.out_folder, `${line.line}.wav`);
        copyFileSync(made.out, keep);
        // the take's saved words (sayLines keeps them beside every line it makes) go with it
        const words = made.words_file ? path.join(input.out_folder, path.basename(made.words_file)) : undefined;
        if (words) copyFileSync(made.words_file, words);
        kept.push({ ...made, out: keep, ...(words ? { words_file: words } : {}), take: n, takes: line.tries.length, heard: heard.heard });
      } else still.push(line);
    }
    waiting = still;
  }
  return { said: kept, refused: waiting.map(({ line, text, tries }) => ({ line, text, tries })) };
}

if (process.argv[1] && startedAsThisProgram()) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const result = await sayUntilHeard(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
    console.log(JSON.stringify({ result }));
    if (result.refused.length) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ error: String(error?.message ?? error) }));
    process.exitCode = 1;
  }
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
