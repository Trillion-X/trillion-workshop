// Checks that a render moves about as much as the video it copies. A motion measure that sets its "still" threshold from
// whatever window it is given moves the bar when a piece is trimmed. Here the threshold always comes from the WHOLE
// reference, and the piece is measured from 0 to its end card at that threshold. How much the piece must move is not in
// this file: the person passes their own bar (--bar FILE, a record of kind motion-bar; see the README).
// usage: node check-motion.mjs < REQUEST.json, the step input: {"reference": "REF.mp4", "render": "RENDER.mp4",
// "end_card_start_seconds": SECONDS, "bar": "BAR.json"}. A video may be a file path or its Files stream address on this
// computer (http://127.0.0.1:PORT/.../1f:<identity>), read as byte ranges.
// The last line printed is {"result": {...}} or {"error": "what to change"}.
import { existsSync, readFileSync } from 'node:fs';
import { measureMotion } from '../read-data/measure-motion.mjs';
import { barFor, judge, rowsOf } from '../read-data/motion-bar.mjs';

const USAGE = 'usage: node check-motion.mjs < REQUEST.json, the step input {"reference": "REF.mp4", "render": "RENDER.mp4", "end_card_start_seconds": SECONDS, "bar": "BAR.json"}';
const FIELDS = ['reference', 'render', 'end_card_start_seconds', 'bar'];

const fail = (message, code = 2) => {
  console.log(JSON.stringify({ error: message }));
  process.exit(code);
};

function request() {
  let given;
  try {
    given = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    fail(`${USAGE}. The step input is not JSON.`);
  }
  if (given === null || typeof given !== 'object' || Array.isArray(given)) fail(`${USAGE}. The step input is not an object.`);
  const unknown = Object.keys(given).find(name => !FIELDS.includes(name));
  if (unknown !== undefined) fail(`${USAGE}. Could not read ${unknown}.`);
  return given;
}

const given = request();
const { reference, render, bar: barPath } = given;
const endCard = Number(given.end_card_start_seconds);
if (!reference || !render || given.end_card_start_seconds === undefined || !barPath) fail(USAGE);
if (!(endCard > 0)) fail('end_card_start_seconds is the second the end card begins, above 0; the piece is measured from 0 to there.');
// A video kept in Files is read as byte ranges through the person's own Files stream on this computer
// (http://127.0.0.1:PORT/.../1f:<identity>), never copied to disk; ffprobe and ffmpeg read that address as they read a file.
const STREAM = /^http:\/\/127\.0\.0\.1:\d+\/\S+$/;
for (const [name, path] of [['reference', reference], ['render', render], ['bar', barPath]]) {
  if (name !== 'bar' && STREAM.test(path)) continue;
  if (!existsSync(path)) fail(`The ${name} file ${path} is not there. Give the path of ${name === 'bar' ? 'a motion-bar JSON file' : 'a video file, or its Files stream address on this computer'}.`);
}
let record;
try {
  record = JSON.parse(readFileSync(barPath, 'utf8'));
} catch {
  fail(`The bar file ${barPath} is not JSON. Give a motion-bar record as JSON.`);
}
const rows = rowsOf(record);
if (rows instanceof Error) fail(rows.message);

let ref, draft;
try {
  ref = measureMotion(reference, 0);
  draft = measureMotion(render, endCard, ref.still_threshold);
} catch (error) {
  fail(`${error.message} The measure needs ffmpeg and ffprobe on the PATH and a video file that has a picture.`);
}
for (const row of rows) {
  for (const [who, measured] of [['reference', ref], ['piece', draft]]) {
    if (!Number.isFinite(measured[row.measure])) fail(`The measure gives no number ${row.measure} for the ${who}; bar row ${row.name} names a measure it does not give (it gives moving_share, longest_hold_s, holds_over_1s_per_min, seconds, still_threshold).`);
  }
}
const bar = barFor(ref, rows);
const { pass, verdict } = judge(draft, bar, rows);
const result = {
  still_threshold: ref.still_threshold,
  reference: { path: reference, seconds: ref.seconds, moving_share: ref.moving_share, longest_hold_s: ref.longest_hold_s },
  draft: { path: render, seconds: draft.seconds, moving_share: draft.moving_share, longest_hold_s: draft.longest_hold_s,
    holds_over_1s_per_min: draft.holds_over_1s_per_min },
  bar, pass, verdict,
};
console.log(JSON.stringify({ result }));
