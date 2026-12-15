// tools/search-everything-with-one-question/do-work/filmed-points.mjs
//
// Purpose: the program of the filmed-points step of workflow:make-one-piece-of-content-from-audience-to-publish. The step's
// hand run was a question list, a search per question and per key word, a hand pick and a hand build; this makes the first
// three deterministic and leaves one judgement (which candidate's own words answer a need heard alone) to one model ask.
//   prepare  { questions: [{ id, words, keys? }], lead?, library_rows, records, allowed_use, k?,
//              index_by_type: { row type: index id } (required, read by the caller from the person's own map; a kind of row not named carries no index_id
//              and ranks after the named kinds, which rank in the order given),
//              seen_rows? (recording_facts perception rows or media_index_vectors rows),
//              map_in? (the database whose where_each_kind_lives lists every place transcripts and recording moments are kept),
//              recordings? (with map_in: the Files identities searched), computer?,
//              kept_vectors_in? [{ database, computer? }] and cli? (the installed command, for a run on this computer) }
// map_in: every place the owner's map lists for those kinds is read by the search's own map reader (placesFromMap), and in each
// place the rows of the recordings are read as that database's kept-vectors descriptors describe them (rowsOfRecordings), added
// to the records handed in; a mapped table no descriptor describes is named in unavailable. The meaning lane then asks every
// mapped place too, unless kept_vectors_in names the databases. Dec 12 2026: the caller handed only Ethos's own transcript
// tables, so three Dec 4 recordings transcribed into the second listed place (passages) were never searched.
//            -> { needs, candidates, judge_requests: [{ need_ids, messages }], seen_from, unavailable }
//   assemble { prepared, picks }  -> { points, gaps, slot_needs }  (the step's submit shape); picks is { need id: [candidate ids] } or a
//            list of such objects, one per judge request, merged.
// questions[].keys: optional key words for a question (a few words that the answer's own rows would hold, such as "chest" or "hips"),
// made by an earlier ask. They are searched with the question's own words, so the asker's long comment no longer has to hold the answer's words.
// query_vectors[].question: exact search words including keys, or the slot text. An unlabelled vector is only
// usable for a single need. Missing or conflicting vectors leave encoding to searchEverything.
// kept_vectors_in: when given, each need is also asked by meaning of the owner database's kept vectors (the semantic lane of
// searchEverything, by the encoder the settings name); its hits on the recordings handed in are merged into the same pool
// by best score per row, and the two rankings are fused by reciprocal rank. A refused lane is named in unavailable.
// CLI: node filmed-points.mjs prepare|assemble < input.json  (or { "mode": "...", ...input } on stdin).
// The search is tool:search-everything-with-one-question's own searchEverything over the records handed in. It is word-AND,
// so a whole phrase misses; each need is searched as all its content words and as each one alone.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { searchEverything } from './search-everything.mjs';
import { hostOnThisComputer } from '../meaning/read-data/host-on-this-computer.mjs';
import { placesFromMap, rowsOfRecordings } from '../meaning/read-data/kept-vectors.mjs';
import searchSettings from '../read-data/settings.json' with { type: 'json' };
import settings from './filmed-points-settings.json' with { type: 'json' };

const STOP = new Set(settings.stopwords);
const wordsOf = value => String(value ?? '').toLocaleLowerCase().replace(/['’]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];

// A word's stem: the search matches the start of a row's word, so the stem finds the word and its inflections.
function stemOf(word) {
  let stem = word;
  for (const suffix of ['ations', 'ation', 'ings', 'ing', 'ions', 'ion', 'ed', 'es', 's', 'e']) {
    if (stem.endsWith(suffix) && stem.length - suffix.length >= settings.min_stem_length + 1) { stem = stem.slice(0, -suffix.length); break; }
  }
  return stem;
}
export const stemsOf = text => [...new Set(wordsOf(text).filter(word => !STOP.has(word)).map(stemOf).filter(stem => stem.length >= settings.min_stem_length))];

const hash = text => {
  let h = 0x811c9dc5; let g = 0x01000193;
  for (const ch of text) { h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0; g = Math.imul(g ^ ch.codePointAt(0), 0x85ebca6b) >>> 0; }
  return h.toString(16).padStart(8, '0') + g.toString(16).padStart(8, '0');
};
const round = (value, places = 5) => Math.round(value * 10 ** places) / 10 ** places;
const refuse = (code, message) => Object.assign(new Error(message), { code });

// The beats of a lead: its sentences, numbered items "(1)" and clauses split at ; : , and the words that join steps.
export function beatsOf(lead) {
  return String(lead ?? '').split(/(?<=[.!?])\s+|\(\d+\)|[;:,]|\s+(?:then|and then|but|while)\s+/i).map(part => part.trim()).filter(part => stemsOf(part).length > 0);
}

// The needs of library rows whose words share a content word with a beat of the lead, the best fit first, one per wording.
export function slotNeedsOf(libraryRows, lead, max = settings.max_slot_needs) {
  const beats = beatsOf(lead).map(beat => new Set(stemsOf(beat)));
  const leadStems = new Set(beats.flatMap(beat => [...beat]));
  const found = new Map();
  for (const row of libraryRows ?? []) {
    for (const need of Array.isArray(row?.needs) ? row.needs : []) {
      const says = String(need?.says ?? '').trim();
      const stems = stemsOf(says);
      const shared = stems.filter(stem => leadStems.has(stem));
      if (!says || !shared.length) continue;
      const key = stems.join(' ');
      const fit = shared.length / stems.length;
      if (!found.has(key) || fit > found.get(key).fit) found.set(key, { id: `s-${hash(`${row.id}\n${says}`).slice(0, 8)}`, says, from_row: row.id, fit, shared: shared.length });
    }
  }
  return [...found.values()].sort((a, b) => b.fit - a.fit || b.shared - a.shared || (a.says < b.says ? -1 : 1)).slice(0, max).map(({ id, says, from_row }) => ({ id, says, from_row }));
}

// Each transcript row as one shape, whatever its table calls its recording, times and words.
export function rowsOf(records) {
  const entries = new Map(records.filter(r => r?.type === 'transcript_entry' && r.value?.media_ref).map(r => [r.value.media_ref, r.value]));
  const wordTimed = text => settings.word_time_markers.some(marker => String(text ?? '').includes(marker));
  const rows = [];
  for (const r of records) {
    const v = r?.value;
    if (!v || r.type === 'transcript_entry') continue;
    const media = v.media ?? v.media_ref ?? v.recording ?? null;
    const text = typeof v.words === 'string' && v.words ? v.words : typeof v.text === 'string' ? v.text : '';
    if (!media || !text.trim()) continue;
    const num = x => (x === null || x === undefined || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
    const start = v.start_s != null ? num(v.start_s) : num(v.start_ms) === null ? null : num(v.start_ms) / 1000;
    const end = v.end_s != null ? num(v.end_s) : num(v.end_ms) === null ? null : num(v.end_ms) / 1000;
    const entry = entries.get(media);
    const heldWordTimes = settings.word_time_columns.some(column => v[column] !== null && v[column] !== undefined && v[column] !== '' && v[column] !== '[]');
    const timed = start !== null && (Array.isArray(v.words) || heldWordTimes || wordTimed(v.came_from) || wordTimed(entry?.extra));
    rows.push({ id: r.id, type: r.type, index_id: r.index_id ?? null, media, file: v.title ?? v.name ?? entry?.label ?? null, start, end, text: text.trim(), time_basis: start === null ? 'none' : timed ? 'word' : 'estimated' });
  }
  return rows;
}

// One span out of neighbouring rows: the first start, the last end, the rows' words in time order exactly as kept.
const spanOf = rowsIn => ({ media: rowsIn[0].media, start: rowsIn[0].start, end: rowsIn.at(-1).end ?? rowsIn.at(-1).start, text: rowsIn.map(item => item.text).join(' '),
  time_basis: rowsIn.every(item => item.time_basis === 'word') ? 'word' : rowsIn.some(item => item.time_basis === 'none') ? 'none' : 'estimated' });
const sourceRecordOf = id => id.replace(':', ' ');
const locationOf = identity => settings.media_location.replace('{identity}', identity);
const fileOf = (file, identity) => (file ? `${file} (${identity})` : identity);
// How much of a need's words a row holds, each stem weighted by how rare it is across the rows (a stem no row holds weighs
// nothing), so a row with the question's rare words beats one with its common words.
const coverageOf = (weights, rowStems) => {
  let total = 0; let held = 0;
  for (const [stem, weight] of weights) { total += weight; if (rowStems.some(word => word.startsWith(stem))) held += weight; }
  return total ? held / total : 0;
};

const overlaps = (a, b) => {
  if (a.media !== b.media || a.start === null || b.start === null) return false;
  const shared = Math.min(a.end ?? a.start, b.end ?? b.start) - Math.max(a.start, b.start);
  const shorter = Math.min((a.end ?? a.start) - a.start, (b.end ?? b.start) - b.start);
  return shared > 0 && shared >= settings.overlap_share * Math.max(shorter, 0.001);
};

// The seen rows handed in, as a map's kind perception reads them: recording_facts rows of fact perception
// ({ identity, fact, value: { pose_track, descriptor, duration_s, ... } }) or media_index_vectors rows. Each needs an identity
// and a source that is an index or perception row. A row says what was seen only when it carries a description (text, made
// from its pose or picture-descriptor results by an earlier step): a perception row holds the pose track and descriptor as Files
// identities and no words, and no Files bytes are read here, so a row with no description makes no seen candidate (it is
// counted in unavailable, and its pose track and descriptor ride on the said candidates of its recording).
function seenRowsOf(seenRows, unavailable) {
  const rows = [];
  let undescribed = 0;
  for (const row of seenRows ?? []) {
    const source = row?.source ?? (row?.fact === 'perception' ? 'recording_facts' : null);
    if (!row || typeof row.identity !== 'string' || !row.identity || !settings.seen_sources.includes(source)) {
      unavailable.push({ lane: 'seen', reason: 'seen row without an identity or without an index or perception source', row_source: source });
      continue;
    }
    const value = row.value && typeof row.value === 'object' ? row.value : {};
    const text = String(row.text ?? value.text ?? '').trim();
    const num = x => (Number.isFinite(x) ? x : null);
    rows.push({ identity: row.identity, source, index_id: row.index_id ?? null, file: row.file ?? null, start: num(row.start_s), end: num(row.end_s), text, recorded_on: row.recorded_on ?? null,
      perception: value.pose_track || value.descriptor ? { pose_track: value.pose_track ?? null, descriptor: value.descriptor ?? null, duration_s: num(value.duration_s) } : null });
    if (!text) undescribed++;
  }
  if (undescribed) unavailable.push({ lane: 'seen', reason: 'seen rows without a description of what was seen (pose track and descriptor are Files identities; no bytes are read here), so they make no seen candidate', rows: undescribed });
  return rows;
}

export async function prepare(input, host) {
  const fields = input && typeof input === 'object' ? input : {};
  const handed = Array.isArray(fields.records) ? fields.records.filter(r => r && typeof r === 'object') : [];
  const fromMap = typeof fields.map_in === 'string' && fields.map_in.length > 0;
  if (fromMap && !(Array.isArray(fields.recordings) && fields.recordings.length)) throw refuse('no_recordings', 'map_in reads the rows of the recordings searched: give recordings, their Files identities.');
  const questions = (Array.isArray(fields.questions) ? fields.questions : []).filter(q => q?.id && stemsOf(q.words).length);
  if (typeof fields.allowed_use !== 'string' || !fields.allowed_use.trim()) throw refuse('no_allowed_use', 'allowed_use is required: what use the recordings allow, as the person said.');
  const indexByType = fields.index_by_type;
  if (!indexByType || typeof indexByType !== 'object' || Array.isArray(indexByType) || !Object.keys(indexByType).length) throw refuse('no_index_by_type', 'index_by_type is required: { row type: index id }, read from the person\'s own map.');
  const k = Number.isInteger(fields.k) && fields.k > 0 ? fields.k : settings.k;
  const unavailable = [];
  // The places to read: every database and table the owner's map (map_in) lists for the kinds the said lane reads, read by the
  // search's own map reader, and in each place the rows of the recordings searched, read as that place's descriptors say.
  let door = null;
  const doorOf = () => door ??= typeof host?.run === 'function' ? host : hostOnThisComputer({ cli: fields.cli });
  let places = null;
  const records = [...handed];
  if (fromMap) {
    places = await placesFromMap({ map_in: fields.map_in, computer: fields.computer ?? null }, { host: doorOf(), settings: searchSettings });
    const read = await rowsOfRecordings({ places, recordings: fields.recordings }, { host: doorOf(), settings: searchSettings });
    for (const item of read.unread) unavailable.push({ lane: 'said', ...item });
    const handedIds = new Set(handed.map(r => r.id));
    records.push(...read.records.filter(r => !handedIds.has(r.id)));
  }
  const seenRows = seenRowsOf(fields.seen_rows, unavailable);
  const perceptionOf = new Map(seenRows.filter(row => row.perception).map(row => [row.identity, row.perception]));
  if (!seenRows.some(row => row.text)) unavailable.push({ lane: 'seen', reason: 'no seen rows with a description (from media index vectors or perception facts) were handed in, so no seen candidates are made' });

  const needs = [
    ...questions.map(q => ({ id: q.id, kind: 'question', words: [q.words, ...(Array.isArray(q.keys) ? q.keys : [])].join(' '), question_id: q.id })),
    ...slotNeedsOf(fields.library_rows, fields.lead).map(s => ({ id: s.id, kind: 'slot', words: s.says, says: s.says, from_row: s.from_row })),
  ];
  const rows = rowsOf(records);
  const rowById = new Map(rows.map(row => [row.id, row]));
  const rowStems = new Map(rows.map(row => [row.id, wordsOf(row.text)]));
  const byRecording = new Map();
  for (const row of rows) (byRecording.get(row.media) ?? byRecording.set(row.media, []).get(row.media)).push(row);
  for (const list of byRecording.values()) list.sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
  const rank = type => { const at = Object.keys(indexByType).indexOf(type); return at === -1 ? Object.keys(indexByType).length : at; };
  const weightOf = new Map();
  const weightsOf = stems => stems.map(stem => {
    if (!weightOf.has(stem)) {
      const holding = [...rowStems.values()].filter(words => words.some(word => word.startsWith(stem))).length;
      weightOf.set(stem, holding ? Math.log(1 + rows.length / holding) : 0);
    }
    return [stem, weightOf.get(stem)];
  });
  const searched = new Map();
  const search = async question => {
    if (!searched.has(question)) searched.set(question, searchEverything({ question, records, limit: settings.search_limit }));
    return searched.get(question);
  };

  // The semantic lane: each need asked by meaning once, its hits on the recordings handed in mapped to rows, best first.
  const semantic = new Map();
  const refused = new Map();
  // The owner databases asked by meaning: the ones handed in, else every place the map listed.
  const keptIn = Array.isArray(fields.kept_vectors_in) && fields.kept_vectors_in.length > 0 ? fields.kept_vectors_in : places;
  if (keptIn?.length) {
    let asking = null;
    try { asking = doorOf(); } catch (error) { unavailable.push({ lane: 'semantic', reason: error.message }); }
    if (asking) {
      const supplied = Array.isArray(fields.query_vectors) ? fields.query_vectors : [];
      const ask = async need => {
        const matches = supplied.filter(item => item?.question === need.words);
        const candidates = matches.length || needs.length !== 1 ? matches : supplied.filter(item => item && item.question === undefined);
        const query_vectors = candidates.filter(item => !candidates.some(other =>
          other.model_id === item.model_id && other.vector_base64 !== item.vector_base64));
        const answer = await searchEverything({ question: need.words, kept_vectors_in: keptIn, limit: settings.semantic_limit, query_vectors }, asking);
        for (const lane of answer.unavailable ?? []) if (lane.source === 'owner-databases') refused.set(`${lane.place}\n${lane.reason}`, { lane: 'semantic', place: lane.place, reason: lane.reason, needs: [...(refused.get(`${lane.place}\n${lane.reason}`)?.needs ?? []), need.id] });
        const mapped = [];
        for (const [place, hit] of (answer.results ?? []).entries()) {
          if (!hit.address?.index_id || !Number.isFinite(hit.start)) continue;
          const hitEnd = Math.max(hit.end ?? hit.start, hit.start);
          const shared = item => Math.min(item.end ?? item.start, hitEnd) - Math.max(item.start, hit.start);
          const row = (byRecording.get(hit.identity) ?? []).filter(item => item.start !== null && shared(item) > settings.semantic_min_overlap_s)
            .sort((a, b) => shared(b) - shared(a) || rank(a.type) - rank(b.type))[0];
          if (row) mapped.push({ id: row.id, score: hit.score ?? 0, place: place + 1 });
        }
        semantic.set(need.id, mapped);
      };
      for (let at = 0; at < needs.length; at += settings.semantic_parallel) {
        await Promise.all(needs.slice(at, at + settings.semantic_parallel).map(need => ask(need).catch(error => refused.set(`run\n${error.message}`, { lane: 'semantic', reason: error.message, needs: [...(refused.get(`run\n${error.message}`)?.needs ?? []), need.id] }))));
      }
      unavailable.push(...refused.values());
    }
  }

  const candidates = {};
  for (const need of needs) {
    const stems = stemsOf(need.words);
    const weights = weightsOf(stems);
    const found = new Map();
    const semRank = new Map();
    // The meaning rank is the hit's place among all the hits asked for, those on other recordings too, so a weak hit on a recording of this run is not lifted.
    for (const hit of semantic.get(need.id) ?? []) {
      if (!semRank.has(hit.id)) semRank.set(hit.id, hit.place);
      found.set(hit.id, Math.max(found.get(hit.id) ?? 0, hit.score));
    }
    for (const query of new Set([stems.join(' '), ...stems])) {
      const answer = await search(query);
      for (const hit of answer.results ?? []) {
        const id = hit.address?.id ?? hit.record;
        if (rowById.has(id)) found.set(id, Math.max(found.get(id) ?? 0, hit.score ?? 0));
      }
    }
    const scored0 = [...found].map(([id, score]) => {
      const row = rowById.get(id);
      const list = byRecording.get(row.media);
      const at = list.indexOf(row);
      let best = null;
      // The best stretch of up to window_rows neighbouring rows of one recording that holds the hit row: an answer often runs over rows.
      for (let from = Math.max(0, at - settings.window_rows + 1); from <= at; from++) {
        for (let to = at; to < Math.min(list.length, from + settings.window_rows); to++) {
          const rowsIn = list.slice(from, to + 1);
          const coverage = coverageOf(weights, rowsIn.flatMap(item => rowStems.get(item.id)));
          if (!best || coverage > best.coverage + 1e-9 || (Math.abs(coverage - best.coverage) <= 1e-9 && rowsIn.length < best.rowsIn.length)) best = { rowsIn, coverage, from, to };
        }
      }
      return { row, score, ...best };
    });
    const order = (a, b) => b.coverage - a.coverage || rank(a.row.type) - rank(b.row.type) || b.score - a.score || (a.row.id < b.row.id ? -1 : 1);
    // Two rankings, fused by reciprocal rank: the words (coverage) and, when asked, the meaning (the kept vectors' own order).
    const lexical = new Map(scored0.filter(item => item.coverage > 0).sort(order).map((item, at) => [item.row.id, at + 1]));
    const scored = scored0.map(item => ({ ...item, fused: (lexical.has(item.row.id) ? 1 / (settings.fusion_k + lexical.get(item.row.id)) : 0) + (semRank.has(item.row.id) ? 1 / (settings.fusion_k + semRank.get(item.row.id)) : 0) }))
      .sort((a, b) => b.fused - a.fused || order(a, b));
    const kept = [];
    for (const item of scored) {
      if (kept.length >= k) break;
      const span = spanOf(item.rowsIn);
      if (kept.some(other => overlaps(other.span, span))) continue;
      kept.push({ ...item, span });
    }
    const spoken = kept.map(({ row, score, coverage, rowsIn, from, to, span }) => {
      const list = byRecording.get(row.media);
      const point = {
        id: `c-${hash(`${need.id}\n${rowsIn.map(item => item.id).join('\n')}`).slice(0, 8)}`, need: need.id, ...(need.question_id ? { question_id: need.question_id } : {}), moment_kind: 'said',
        file: fileOf(row.file, row.media), start: span.start, end: span.end, quote: span.text, score: round(score), time_basis: span.time_basis, how_found: 'searched',
        ...(row.index_id ?? indexByType[row.type] ? { index_id: row.index_id ?? indexByType[row.type] } : {}), material_kind: 'recording', private: false,
        source_record: rowsIn.map(item => sourceRecordOf(item.id)).join(', '), media_location: locationOf(row.media), allowed_use: fields.allowed_use,
      };
      return { ...point, ...(perceptionOf.has(row.media) ? { perception: perceptionOf.get(row.media) } : {}), coverage: round(coverage, 3), around: { before: list[from - 1]?.text ?? null, after: list[to + 1]?.text ?? null } };
    });
    const seen = seenRows.filter(row => row.text).map(row => ({ row, coverage: coverageOf(weights, wordsOf(row.text)) })).filter(item => item.coverage > 0)
      .sort((a, b) => b.coverage - a.coverage || (a.row.identity < b.row.identity ? -1 : 1)).slice(0, k)
      .map(({ row, coverage }) => ({
        id: `c-${hash(`${need.id}\nseen\n${row.source}\n${row.identity}\n${row.start}`).slice(0, 8)}`, need: need.id, ...(need.question_id ? { question_id: need.question_id } : {}), moment_kind: 'seen',
        file: fileOf(row.file, row.identity), start: row.start, end: row.end, quote: row.text, score: round(coverage, 3), time_basis: row.start === null ? 'none' : 'estimated', how_found: 'recorded',
        ...(row.index_id ? { index_id: row.index_id } : {}), material_kind: 'recording', recorded_on: row.recorded_on, private: false,
        source_record: `${row.source} ${row.identity}`, media_location: locationOf(row.identity), allowed_use: fields.allowed_use,
        coverage: round(coverage, 3), seen_from: { identity: row.identity, source: row.source },
      }));
    candidates[need.id] = [...spoken, ...seen];
  }
  const seenFrom = seenRows.map(({ identity, source }) => ({ identity, source }));
  // The judge asks, in batches: at most max_needs needs and about max_bytes each (a need alone over the size is its own ask).
  const forJudge = need => ({ id: need.id, words: need.words, candidates: candidates[need.id].map(c => ({ id: c.id, file: c.file, start: c.start, end: c.end, quote: c.quote,
    around: c.around ? { before: c.around.before?.slice(-settings.judge.around_chars) ?? null, after: c.around.after?.slice(0, settings.judge.around_chars) ?? null } : null })) });
  const batches = [];
  for (const need of needs) {
    const item = forJudge(need);
    const last = batches.at(-1);
    if (last && last.items.length < settings.judge.max_needs && last.bytes + JSON.stringify(item).length <= settings.judge.max_bytes) { last.items.push(item); last.bytes += JSON.stringify(item).length; }
    else batches.push({ items: [item], bytes: JSON.stringify(item).length });
  }
  const judgeRequests = batches.map(({ items }) => ({ need_ids: items.map(item => item.id), messages: [{ role: 'system', content: settings.judge.system }, { role: 'user', content: JSON.stringify({ needs: items }) }] }));
  return { needs, candidates, seen_from: seenFrom, judge_requests: judgeRequests, unavailable };
}

// The step's answer: the picked candidates in the need order, renumbered; the accepted questions nothing answers as gaps;
// the slot needs a picked point answers. A seen point is refused unless an index or perception row was handed to prepare.
export function assemble(input) {
  const { prepared } = input ?? {};
  const picks = Array.isArray(input?.picks)
    ? input.picks.reduce((merged, one) => { for (const [need, ids] of Object.entries(one ?? {})) merged[need] = [...(merged[need] ?? []), ...(Array.isArray(ids) ? ids : [])]; return merged; }, {})
    : input?.picks;
  if (!prepared?.needs || !prepared.candidates) throw refuse('no_prepared', 'assemble needs the answer of prepare.');
  if (!picks || typeof picks !== 'object') throw refuse('no_picks', 'assemble needs picks: { need id: [candidate ids] }.');
  const held = new Set((prepared.seen_from ?? []).map(item => `${item.source}\n${item.identity}`));
  const points = [];
  const answered = new Set();
  for (const need of prepared.needs) {
    const wanted = picks[need.id];
    if (wanted === undefined || wanted === null) continue;
    if (!Array.isArray(wanted)) throw refuse('bad_picks', `picks for ${need.id} must be a list of candidate ids.`);
    const known = new Map(prepared.candidates[need.id].map(c => [c.id, c]));
    for (const id of [...new Set(wanted)]) {
      const candidate = known.get(id);
      if (!candidate) throw refuse('unknown_candidate', `${id} is not a candidate of need ${need.id}.`);
      if (candidate.moment_kind === 'seen' && !(candidate.seen_from && held.has(`${candidate.seen_from.source}\n${candidate.seen_from.identity}`))) {
        throw refuse('seen_without_row', `Seen candidate ${id} has no index or perception row handed in; a seen point is never made from a guessed index_id.`);
      }
      const { coverage: _coverage, around: _around, seen_from: _seenFrom, perception: _perception, ...point } = candidate;
      points.push({ ...point, id: `p${points.length + 1}` });
      answered.add(need.id);
    }
  }
  return {
    points,
    gaps: prepared.needs.filter(need => need.kind === 'question' && !answered.has(need.id)).map(need => need.id),
    slot_needs: prepared.needs.filter(need => need.kind === 'slot' && answered.has(need.id)).map(({ id, says, from_row }) => ({ id, says, from_row })),
  };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const mode = process.argv[2] ?? input.mode;
  const run = { prepare, assemble }[mode];
  if (!run) { process.stderr.write('mode must be prepare or assemble\n'); process.exit(2); }
  const began = Date.now();
  const answer = await run(input);
  process.stdout.write(`${JSON.stringify(mode === 'prepare' ? { ...answer, seconds: (Date.now() - began) / 1000 } : answer)}\n`);
}
