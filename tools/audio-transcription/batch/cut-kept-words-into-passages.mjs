// tools/audio-transcription/batch/cut-kept-words-into-passages.mjs
//
// PURPOSE
//   An owner already keeps a recording's word times (one row per word). Cut them into overlapping passages of about a
//   page of speech and write the passages the owner's search reads, with no hearing again and no hand step.
//   Only talk, teaching and interview words become passages: the caller names the recordings it has judged so (the
//   content kind the transcription batch measured), and a recording whose speech is not continuous is refused by name.
//
// USE
//   node cut-kept-words-into-passages.mjs < REQUEST_JSON   prints {statements, kept, refused}; run the statements as one
//   transaction through tool:run-sql-in-my-database (then: commit). Reading the words is the request's job:
//   {
//     shape:  { table, id, title, body, collection, used?, came_from?, changed_at?, extra?: {column: constant} },
//     window: 270, stride: 135,                  // words per passage, words between two passage starts
//     min_words_per_minute: 90,                  // below this a recording is not continuous speech and is refused
//     jobs:   [{ key: 'lesson-01', title: 'Lesson title', collection: 'transcript:course-lesson-01',
//                seconds: 550, words: ['So','now', ...], came_from: 'where the words were kept' }]
//   }
//   The ids are `${id_prefix}${collection}@${start word}`; a passage already kept is left untouched (on conflict do nothing).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every passage is the owner's own words in order; nothing is written, summarised or reordered.
//   2. A table or column name is checked as a plain identifier; every value goes in as a parameter.
//   3. Starts are 0, stride, 2*stride ... while at least `stride` words remain after the start, so the last passage reaches
//      the last word and no passage is a stub.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ident = (name, what) => { if (typeof name !== 'string' || !IDENT.test(name)) throw new Error(`${what} must be a plain column or table name, got ${JSON.stringify(name)}`); return name; };

export const windowStarts = (total, window, stride) => {
  if (!(window > 0) || !(stride > 0) || stride > window) throw new Error('window and stride must be positive and stride at most window');
  const starts = [];
  for (let s = 0; s === 0 || s + stride < total; s += stride) starts.push(s);
  return starts;
};

export const cutPassages = (words, { window, stride }) => windowStarts(words.length, window, stride).map(start => ({ start, body: words.slice(start, start + window).join(' ') }));

export const passageStatement = (shape, job, passages) => {
  const cols = ['id', 'title', 'body', 'collection'].map(k => ident(shape[k], `shape.${k}`));
  const optional = [['used', shape.used], ['came_from', shape.came_from], ['changed_at', shape.changed_at]].filter(([, c]) => c);
  const extra = Object.entries(shape.extra ?? {});
  const table = ident(shape.table, 'shape.table');
  const params = [JSON.stringify(passages.map(p => ({ id: `${job.id_prefix ?? ''}${job.collection}@${p.start}`, body: p.body }))), job.title, job.collection];
  const names = [...cols]; const values = ['x.id', '$2', 'x.body', '$3'];
  for (const [col] of optional) { names.push(ident(col, 'shape column')); }
  for (const [col, kind] of [['used', 'zero'], ['came_from', 'from'], ['changed_at', 'now']]) {
    if (!shape[col]) continue;
    values.push(kind === 'zero' ? '0' : kind === 'now' ? 'now()' : `$${params.push(job.came_from ?? '')}`);
  }
  for (const [col, value] of extra) { names.push(ident(col, 'shape.extra column')); values.push(`$${params.push(value)}`); }
  const order = names.map((n, i) => ({ n, v: values[i] }));
  return { sql: `insert into ${table} (${order.map(o => o.n).join(', ')}) select ${order.map(o => o.v).join(', ')} from jsonb_to_recordset($1::jsonb) as x(id text, body text) on conflict (${cols[0]}) do nothing returning ${cols[0]}`, params };
};

export const cutKeptWords = request => {
  const { shape, jobs } = request;
  const window = request.window ?? 270; const stride = request.stride ?? 135; const floor = request.min_words_per_minute ?? 90;
  const statements = []; const kept = []; const refused = [];
  for (const job of jobs ?? []) {
    const words = (job.words ?? []).map(String).filter(Boolean);
    if (!words.length) { refused.push({ key: job.key, reason: 'no words kept' }); continue; }
    const wpm = job.seconds > 0 ? Math.round(words.length * 60 / job.seconds) : 0;
    if (wpm < floor) { refused.push({ key: job.key, reason: `speech is ${wpm} words a minute, below ${floor}: not continuous talk` }); continue; }
    const passages = cutPassages(words, { window, stride });
    statements.push(passageStatement(shape, job, passages));
    kept.push({ key: job.key, words: words.length, passages: passages.length });
  }
  return { statements, kept, refused };
};

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(cutKeptWords(JSON.parse(readFileSync(0, 'utf8'))))}\n`);
}
