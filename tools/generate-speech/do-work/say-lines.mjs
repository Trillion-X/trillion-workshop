// tools/generate-speech/do-work/say-lines.mjs
//
// Purpose
//   Says many lines in the person's voice in one run on this computer, with the speech model loaded once per warm
//   program (read-data/speak.mjs sayLines). The request is JSON on standard input:
//     { lines: [{ line, text }], voice?, place?, voices?, places?, out_folder, speech_python?, models? }
//   and { result: { said: [...] } } (or { error }) is printed on the last line. A workflow step on this computer runs it
//   directly (code on this computer runs directly; no engine call).
//   With report_refused: true, the result also lists each failed line in refused so the workflow can keep its passing
//   siblings before retrying or refusing the full script.
//
// Non-negotiable invariants
//   1. It reads and writes no records; the person's voices and places are input rows, as for tool:say-with-a-voice-model.
//   2. Every warm program ends when the run ends; no program outlives it.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { sayLines } from '../read-data/speak.mjs';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
try {
  console.log(JSON.stringify({ result: await sayLines(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }));
} catch (error) {
  console.log(JSON.stringify({ error: String(error?.message ?? error) }));
  process.exitCode = 1;
}
