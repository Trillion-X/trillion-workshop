// Decide, once, which parts of a piece's head cut a correction of the person asks to change, so an operation on the cut can cite
// the row that keeps that answer (grade_rule:an-approved-part-changes-only-when-the-persons-words-ask-for-it: "Where the person's
// row records no part, the part it asks for is decided once when the row is kept, by a model judge (tool:ask-a-small-model-for-a-verdict,
// calibrated with this row's known bad), and recorded on the row; until then the op is refused."). Each part of the cut is one
// true-or-false question to tool:ask-a-small-model-for-a-verdict, which trusts only a model that answers every calibration case right;
// the parts are named the way partOfChange names them ("span 03", "narration 2", "overlay 0", "span new", "narration new").
//
// Run: node decide-the-parts-a-correction-asks-for.mjs < request.json. The request: {words, edit (a saved edit as JSON, or its path),
// calibration: [{words, part, expect}] (the caller's known cases, each a person's words and a part description), providers,
// remember_file?, log_file?, passes?}. The last line printed is {result: {parts, verdicts, asked_by, calibration}} or {error}.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { timelineOfEdit } from './prepare-revision.mjs';

const ASK = fileURLToPath(new URL('../../ask-a-small-model-for-a-verdict/do-work/ask-a-small-model.mjs', import.meta.url));
export const QUESTION = 'Do the person\'s words ask to change this part of the cut (or, for a new part, ask to add it)?';
const round = s => Math.round(s * 100) / 100;
const named = text => String(text ?? '').trim();

/** The parts of a saved edit, each named as partOfChange names it and described by what plays there: its cut seconds, its file
 * and the words heard over it. A room or bridge row is not a part the person speaks of, so it is not offered. */
export function partsOfEdit(edit) {
  const timeline = timelineOfEdit(edit).segments;
  const rows = (edit.audio_graph?.narration ?? []).map((row, index) => ({ ...row, index })).filter(row => !/^room /.test(named(row.name)) && row.role !== 'room');
  const heard = row => [row.start ?? 0, (row.start ?? 0) + Math.max(0, (row.out ?? 0) - (row.in ?? 0))];
  const wordsFrom = (from, to) => rows.filter(row => named(row.name) && heard(row)[0] < to - 1e-6 && heard(row)[1] > from + 1e-6).map(row => `"${named(row.name)}"`);
  const fileOf = path => named(path).split('/').pop();
  const spans = timeline.map(segment => {
    const span = edit.spine.segments.find(s => s.id === segment.span);
    const said = wordsFrom(segment.start, segment.start + segment.dur);
    return { part: `span ${segment.span}`, describe: `span ${segment.span}, ${round(segment.start)} to ${round(segment.start + segment.dur)} s of the cut, picture ${fileOf(span.source ?? span.sources?.[0]?.source) || span.kind}${said.length ? `, while these words are heard over it: ${said.join(' ')}` : ', with no words said over it'}` };
  });
  const narration = rows.filter(row => named(row.name)).map(row => ({ part: `narration ${row.index}`, describe: `narration ${row.index}${row.role ? ` (${row.role})` : ''} at ${round(row.start ?? 0)} s of the cut: "${named(row.name)}"` }));
  const overlays = (edit.video_overlays ?? []).map((overlay, index) => ({ part: `overlay ${index}`, describe: `overlay ${index}, ${fileOf(overlay.source_path)} from ${round(overlay.start ?? 0)} s (the captions or graphics drawn over the picture)` }));
  const length = timeline.reduce((sum, s) => Math.max(sum, s.start + s.dur), 0);
  const added = [
    { part: 'span new', describe: `span new: a new part of the picture added to the cut (for example a new opening before ${round(0)} s or a new shot), which the ${round(length)} s cut does not have` },
    { part: 'narration new', describe: 'narration new: a new spoken line added to the cut that it does not say now (for example a hook, a question or a call to action)' },
  ];
  return [...spans, ...narration, ...overlays, ...added];
}

/** The content one question reads: the person's words, then one part of the cut. */
export const contentOf = (words, describe) => `The person said: "${named(words)}"\nThe part of the cut: ${describe}`;

function askTheTool(request) {
  const run = spawnSync(process.execPath, [ASK, 'ask'], { input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 1 << 26 });
  const last = run.stdout.trim().split('\n').pop() || '';
  let answer;
  try { answer = JSON.parse(last); } catch { throw new Error(`tool:ask-a-small-model-for-a-verdict answered no JSON line: ${(run.stderr || last).slice(-400)}`); }
  if (answer.error) throw new Error(`tool:ask-a-small-model-for-a-verdict refused: ${typeof answer.error === 'string' ? answer.error : JSON.stringify(answer.error)}`);
  return answer.result;
}

/** Decide every part: one question per part, every question calibrated on the caller's cases. `ask` is the verdict tool (a test hands
 * in its own). Answers the parts asked for (in the order of the cut) and every verdict as the tool gave it. */
export function decideParts(request, ask = askTheTool) {
  const { words, calibration, providers } = request;
  if (!named(words)) throw new Error('words must be the person\'s own words, as their row keeps them.');
  if (!Array.isArray(calibration) || !calibration.some(c => c.expect === true) || !calibration.some(c => c.expect === false)) {
    throw new Error('calibration must hold known cases of both answers: [{words, part, expect: true|false}], from the rule\'s own known good and bad.');
  }
  if (!Array.isArray(providers) || !providers.length) throw new Error('providers must name the models that may answer (the person\'s own, as tool:ask-a-small-model-for-a-verdict reads them).');
  const edit = typeof request.edit === 'string' ? JSON.parse(readFileSync(request.edit, 'utf8')) : request.edit;
  if (!edit?.spine?.segments) throw new Error('edit must be the saved edit (spine.segments) of the piece\'s head, or its path.');
  const rubric = { id: 'parts-a-correction-asks-for', question: QUESTION, answer_shape: { kind: 'true-or-false' }, accept_when_answer_in: [true],
    calibration: calibration.map(c => ({ content: contentOf(c.words, c.part), expect: c.expect })) };
  const verdicts = partsOfEdit(edit).map(({ part, describe }) => {
    const result = ask({ rubric, content: contentOf(words, describe), providers, ...(request.remember_file ? { remember_file: request.remember_file } : {}),
      ...(request.log_file ? { log_file: request.log_file, excerpt_characters: 600 } : {}), ...(request.passes ? { passes: request.passes } : {}) });
    return { part, describe, answer: result.answer, accepted: result.accepted, answered_by: result.answered_by, confidence: result.confidence ?? null, calibration: result.calibration ?? null };
  });
  return { parts: verdicts.filter(v => v.answer === true).map(v => v.part), verdicts, asked_by: [...new Set(verdicts.map(v => v.answered_by))], question: QUESTION };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    console.log(JSON.stringify({ result: decideParts(request) }));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
