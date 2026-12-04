// tools/publish-articles/do-work/score-questions-by-what-was-taught.mjs
//
// PURPOSE
//   Score each shortlisted customer question by the lessons that answer it, by meaning, not by words: ask
//   tool:search-everything-with-one-question (run here, on this computer) the question's own words over the owner's map,
//   keep only lesson-passage hits whose passage id matches the question's own theme lessons (the theme row's lessons
//   fact, SQL LIKE patterns), and take the best meaning score. A question below the floor is dropped: no lesson on its
//   own theme answers it, and a lesson on another stroke never stands in for one (no stretching). A question whose
//   best passages a published article was already written from is dropped too (cited_passages on the row: at least
//   two of its three best passages cited), since its article would repeat that one.
//
// USE
//   node score-questions-by-what-was-taught.mjs SHORTLIST_JSON MAP_IN COMPUTER LESSONS_INDEX CLI [FLOOR] [KEEP] [LESSONS_DATABASE]
//   SHORTLIST_JSON: the rank step's rows, [{id, words, theme, score, lesson_patterns, cited_passages, ...}]. MAP_IN: the database whose
//   map names the lesson passages index. COMPUTER: where that database is reached. LESSONS_INDEX: the id of the owner's
//   semantic-index-descriptor row over their lesson passages (only its hits count). CLI: the command the person
//   installed, the one that runs run-a-tool (the search reaches the owner's database through it). LESSONS_DATABASE: the
//   database that keeps the lesson passages' vectors; PASSAGES_KEPT (default 6) is how many passages at or above the floor each
//   row keeps, best first, so a caller that sets aside the passages a live article already cites still has some left; given, every question is embedded in one batch first and each
//   search asks only that database for only that index (one SQL call per search instead of the map read plus every
//   owner database). FLOOR defaults to 0.45 (a nonsense
//   question's best lesson passage was 0.144 on Dec 2 2026); KEEP defaults to 5.
//   Prints {"rows": [...best first, each with said and its six best passages], "dropped": [...], "floor", "seconds"}.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every question is asked at once, each with its own time limit; one that fails or times out is dropped with its
//      reason and never stops the others.
//   2. Only hits from the named lesson-passages index count, and only passages tagged with the question's own theme.
//   3. The meaning score is the place score (model similarity), never the fused rank score.
//   4. Nothing is written anywhere; the printed JSON is the whole answer.
import { searchEverythingHere } from '../../search-everything-with-one-question/do-work/search-everything-here.mjs';
import searchSettings from '../../search-everything-with-one-question/read-data/settings.json' with { type: 'json' };
import { embedTexts } from '../../search-everything-with-one-question/meaning/read-data/kept-vectors.mjs';

const LIMIT_MS = 90_000;
const [, , shortlistText, mapIn, computer, lessonsIndex, cli, floorText, keepText, lessonsDatabase, passagesKeptText] = process.argv;
const floor = Number(floorText ?? 0.45);
const keep = Number(keepText ?? 5);
const passagesKept = Number(passagesKeptText ?? 6);
const started = Date.now();

const likeToRegExp = pattern => new RegExp(`^${String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.')}$`, 's');

// The limit's timer is cleared when the search answers: a timer left running kept the process alive LIMIT_MS after
// every search had answered (the step took 90 s for 21-34 s of searching, Dec 2 2026).
const withLimit = promise => {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), LIMIT_MS); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

// One batch embedding of every question for each text model the search uses, handed in as query_vectors.
async function vectorsOf(questions) {
  const out = questions.map(() => []);
  for (const encoder of searchSettings.text_encoders ?? []) {
    const vectors = await embedTexts(encoder, questions);
    vectors.forEach((vector, i) => out[i].push({ model_id: encoder.model_id, vector_base64: Buffer.from(JSON.stringify({ vector })).toString('base64') }));
  }
  return out;
}

async function ask(question, queryVectors) {
  try {
    const narrowed = lessonsDatabase ? { kept_vectors_in: [{ database: lessonsDatabase, computer }], index_ids: [lessonsIndex], query_vectors: queryVectors } : { map_in: mapIn, computer };
    return await withLimit(searchEverythingHere({ cli, question, ...narrowed }));
  } catch (error) {
    return { error: String(error?.message ?? error).slice(0, 200) };
  }
}

const shortlist = JSON.parse(shortlistText);
const questions = shortlist.map(row => String(row.words ?? '').slice(0, 600));
const queryVectors = lessonsDatabase && questions.length ? await vectorsOf(questions) : questions.map(() => undefined);
const answers = await Promise.all(questions.map((question, i) => ask(question, queryVectors[i])));
const rows = [];
const dropped = [];
shortlist.forEach((row, i) => {
  const answer = answers[i];
  if (answer.error) return dropped.push({ id: row.id, theme: row.theme, reason: answer.error });
  const tagged = (Array.isArray(row.lesson_patterns) ? row.lesson_patterns : []).map(likeToRegExp);
  const passages = (answer.results ?? [])
    .filter(hit => hit.address?.index_id === lessonsIndex && tagged.some(re => re.test(String(hit.address?.row ?? ''))))
    .map(hit => ({ id: hit.address.row, title: hit.name ?? null, score: Math.max(...(hit.places ?? []).map(p => Number(p.score) || 0), 0) }))
    .sort((a, b) => b.score - a.score);
  const best = passages[0]?.score ?? 0;
  if (best < floor) return dropped.push({ id: row.id, theme: row.theme, reason: `best lesson on its own theme scores ${best.toFixed(3)}, below the floor ${floor}` });
  const cited = new Set(Array.isArray(row.cited_passages) ? row.cited_passages : []);
  const repeated = passages.slice(0, 3).filter(p => cited.has(p.id));
  if (repeated.length >= 2) return dropped.push({ id: row.id, theme: row.theme, reason: `a published article was already written from ${repeated.length} of its 3 best passages`, passages: repeated.map(p => p.id) });
  const { cited_passages, ...kept } = row;
  rows.push({ ...kept, said: Number(best.toFixed(3)), passages: passages.filter(p => p.score >= floor).slice(0, passagesKept), lessons: [...new Set(passages.slice(0, 3).map(p => p.title))] });
});
// One question per theme, best meaning first, then the rank's own score.
rows.sort((a, b) => b.said - a.said || Number(b.score ?? 0) - Number(a.score ?? 0));
const themes = new Set();
const best = rows.filter(row => (themes.has(row.theme) ? false : themes.add(row.theme))).slice(0, keep);
console.log(JSON.stringify({ rows: best, dropped, floor, seconds: Math.round((Date.now() - started) / 100) / 10 }));
