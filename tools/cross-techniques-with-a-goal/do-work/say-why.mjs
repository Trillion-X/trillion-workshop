// tools/cross-techniques-with-a-goal/do-work/say-why.mjs
//
// Purpose
//   Gives any technique row the fields that let it cross with every other technique, whatever medium it came from:
//   `mechanism` (why it works, as terms of the shared mechanism vocabulary), `operates_on` (the abstract properties it
//   changes, as terms of the shared property vocabulary), `needs` (preconditions, each tagged with the property it is
//   about), `produces` (its effects) and `from_medium` (where it was found). Two steps:
//     propose  a writer model reads a few rows, shown the nearest existing terms for each so it reuses them, and
//              answers in `answerSchema`. The answer is kept as the row's `proposed` DATA, with the writer's name.
//     settle   a deterministic fold of proposals into the lexicon: every proposed term goes through the vocabulary's
//              admission rule (vocabulary.mjs), every need is tagged with its closest property, and the row gets the
//              settled terms. Any writer may propose (a live model, or answers written elsewhere); settling is code.
//
// Non-negotiable invariants
//   1. The source row is never changed. Which source fields the writer reads, the instructions, the worked examples,
//      and which fields hold which vocabulary are DATA (technique-conventions.json); no term or medium is named here.
//   2. After `settle`, every term on a row is a term of the lexicon: a proposal the admission rule merged is replaced
//      by the term it merged into, and a row holds each term once. A row whose admission waits on a judgment that is
//      not yet made settles nothing and is returned in `waiting`, never half-settled.
//   3. A row the writer did not answer is asked again once on its own; a row still unanswered is returned in `unread`
//      with the reason, never silently dropped.
//   4. Writer calls may overlap (`concurrency`); settling runs one row at a time, in the order given, so the same
//      proposals and judgments always fold into the same lexicon.
//   5. A proposal is read in the shape `proposalSchema` names before it is settled (`asProposal`): a term entry with no
//      says is a reused term (the writer is told to leave says empty when it reuses a shown term, and a route that does
//      not hold the model to the strict schema lets it leave the key out), an entry with no term is no entry, and a
//      missing list or medium is empty. Settling never reads a field the schema did not promise.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { admit, boundFields, findTerm, nearest, termKey, withoutProvisional } from './vocabulary.mjs';
import { NotJson, sameMeaning } from './meaning.mjs';

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
// Source words may be kept as a structured value or as that value's JSON text. Read both the same way, preserving
// field names and scalar facts; a web address is still only a pointer. The same first/skip rules apply inside a value.
// Depth, visited nodes and output characters are bounded, including for a cyclic object supplied by a local caller.
const isWords = value => typeof value === 'string' && !/^https?:\/\//i.test(value.trim());
const orderedKeys = (value, reading) => [...reading.first.filter(key => Object.hasOwn(value, key)),
  ...Object.keys(value).filter(key => !reading.first.includes(key))].filter(key => !reading.skip.includes(key));
function wordsOf(value, reading, state, depth = 0, ancestors = new Set()) {
  if (++state.nodes > state.maxNodes || depth > state.maxDepth || value === null || value === undefined) return '';
  if (typeof value === 'string') {
    if (!isWords(value)) return '';
    const text = value.trim();
    if (/^[\[{]/.test(text)) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') return wordsOf(parsed, reading, state, depth + 1, ancestors);
      } catch { /* A source's malformed JSON is still its own words. */ }
    }
    return clip(text, reading.max_chars);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return String(value);
  if (typeof value !== 'object' || ancestors.has(value)) return '';
  ancestors.add(value);
  const parts = [];
  let length = 0;
  for (const key of Array.isArray(value) ? value.keys() : orderedKeys(value, reading)) {
    if (state.nodes >= state.maxNodes || length >= reading.max_chars) break;
    const words = wordsOf(value[key], reading, state, depth + 1, ancestors);
    if (!words) continue;
    const part = Array.isArray(value) ? words : `${key}: ${words}`;
    parts.push(part);
    length += part.length + 2;
  }
  ancestors.delete(value);
  return clip(parts.join(', '), reading.max_chars);
}
const unique = list => [...new Set(list)];

/** Bounded readable words from one source field, whether it holds plain text or structured content. */
export function sourceText(value, reading) {
  return wordsOf(value, reading, { nodes: 0, maxNodes: reading.max_nodes ?? 512, maxDepth: reading.max_depth ?? 8 });
}

// The conventions for one person's rows: their row shape comes with the request (`reading` fields laid over the
// generic ones, `carry` replacing the generic list), so nothing about any person's records is shipped here.
export function forRows(conventions, request) {
  const unknown = Object.keys(request.reading ?? {}).filter(key => !(key in conventions.reading) || key === 'comment');
  if (unknown.length) throw new Error(`reading takes only ${Object.keys(conventions.reading).filter(key => key !== 'comment').join(', ')}; not ${unknown.join(', ')}.`);
  return { ...conventions, reading: { ...conventions.reading, ...request.reading }, carry: request.carry ?? conventions.carry };
}

// The words of a source row the writer reads: the `first` fields in order, then every other source field not skipped.
export function rowText(row, reading) {
  const state = { nodes: 0, maxNodes: reading.max_nodes ?? 512, maxDepth: reading.max_depth ?? 8 };
  const parts = [];
  let length = 0;
  for (const key of orderedKeys(row, reading)) {
    if (state.nodes >= state.maxNodes || length >= reading.row_max_chars) break;
    const words = wordsOf(row[key], reading, state);
    if (!words) continue;
    const part = `${key}: ${words}`;
    parts.push(part);
    length += part.length + 3;
  }
  return clip(parts.join(' | '), reading.row_max_chars);
}

const termSchema = { type: 'object', additionalProperties: false, required: ['term', 'says'], properties: { term: { type: 'string' }, says: { type: 'string' } } };
const phrases = { type: 'array', items: { type: 'string' } };
export const proposalSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'mechanism', 'operates_on', 'needs', 'produces', 'from_medium'],
  properties: {
    id: { type: 'string' },
    mechanism: { type: 'array', items: termSchema },
    operates_on: { type: 'array', items: termSchema },
    needs: phrases,
    produces: phrases,
    from_medium: { type: 'string' },
  },
};
// A proposal as `proposalSchema` shapes it, whatever the writer left out (invariant 5).
const textOf = value => (typeof value === 'string' ? value : '');
const termsOf = list => (Array.isArray(list) ? list : [])
  .filter(item => item && typeof item.term === 'string')
  .map(item => ({ term: item.term, says: textOf(item.says) }));
export const asProposal = proposed => ({
  mechanism: termsOf(proposed?.mechanism),
  operates_on: termsOf(proposed?.operates_on),
  needs: (Array.isArray(proposed?.needs) ? proposed.needs : []).filter(item => typeof item === 'string'),
  produces: (Array.isArray(proposed?.produces) ? proposed.produces : []).filter(item => typeof item === 'string'),
  from_medium: textOf(proposed?.from_medium),
});
// The fields a settled row holds besides its id: the proposal's fields, with terms settled and needs tagged.
export const settledFields = () => proposalSchema.required.filter(key => key !== 'id');
export const answerSchema ={ type: 'object', additionalProperties: false, required: ['rows'], properties: { rows: { type: 'array', items: proposalSchema } } };
const judgeSchema = { type: 'object', additionalProperties: false, required: ['term'], properties: { term: { type: 'string' } } };

// A judge that asks a writer model, now: async ({ vocabulary, proposal, candidates }) -> an existing term or ''.
// A judge that asks the writer now. An answer that holds no JSON leaves the term undecided (undefined: provisional, judged
// on a later settle) instead of ending the settle; failing to reach the writer still ends it.
export const askingJudge = (write, conventions) => async ({ proposal, candidates }) => {
  try {
    return (await write({
      name: 'same_meaning',
      system: conventions.same_meaning.system,
      user: { proposed: { term: proposal.term, says: proposal.says }, existing: candidates },
      schema: judgeSchema,
    })).term;
  } catch (error) {
    if (error instanceof NotJson) return undefined;
    throw error;
  }
};

// A judge that reads judgments made earlier ([{ vocabulary, term, chosen, among }]: `among` is the candidate terms the
// judgment was made against). A choice holds while it is still a candidate; "none of them" holds only while every
// current candidate was among those judged, since a term added later may be the same. A proposal with no judgment
// that holds is added to `waiting` with its candidates, so a writer can judge it and the fold can run again.
export function recordedJudge(judgments) {
  const byKey = new Map();
  for (const item of judgments) {
    const key = `${item.vocabulary}\u0000${item.term.toLowerCase()}`;
    byKey.set(key, [...(byKey.get(key) ?? []), item]);
  }
  const waiting = [];
  const judge = async ({ vocabulary, proposal, candidates }) => {
    // Names alone cannot bind meaning: editing a definition under an old label invalidates its earlier judgment.
    // Legacy records without definitions remain evidence to review; they cannot decide a fresh fold.
    const judged = (byKey.get(`${vocabulary}\u0000${proposal.term.toLowerCase()}`) ?? [])
      .filter(item => !item.unresolved && typeof item.proposed_says === 'string' && item.proposed_says.trim() && item.proposed_says === (proposal.says ?? '') && Array.isArray(item.candidate_definitions));
    const wasJudged = (item, candidate) => item.candidate_definitions.some(previous => previous.term === candidate.term && previous.says?.trim() && previous.says === (candidate.says ?? ''));
    const chose = judged.find(item => item.chosen && candidates.some(candidate => candidate.term === item.chosen && wasJudged(item, candidate)));
    if (chose) return chose.chosen;
    if (judged.some(item => item.chosen === '' && candidates.every(candidate => item.among.includes(candidate.term) && wasJudged(item, candidate)))) return '';
    waiting.push({ vocabulary, term: proposal.term, says: proposal.says, candidates });
    return undefined;
  };
  return { judge, waiting };
}

// Live proposing: rows -> [{ row, proposed }] with the nearest existing terms shown for each row.
export function makeProposer({ lexicon, conventions, write, embed }) {
  const { reading, say_why: guide, bound } = conventions;
  const vocabularies = unique(boundFields(bound).map(item => item.vocabulary));
  const examples = guide.examples.map(example => ({ user: { rows: example.rows }, answer: example.answer }));
  async function ask(rows) {
    const texts = rows.map(row => rowText(row, reading));
    const vectors = await embed.texts(texts, 'query');
    const shown = rows.map((row, index) => ({
      id: String(row.id),
      text: texts[index],
      existing: Object.fromEntries(vocabularies.map(name => [name,
        nearest(lexicon.vocabularies[name], vectors[index], reading.nearest_shown).map(({ entry }) => entry.term)])),
    }));
    const answer = await write({ name: 'technique_why', system: guide.system, examples, user: { rows: shown }, schema: answerSchema });
    const byId = new Map(answer.rows.map(item => [item.id, item]));
    return rows.map(row => ({ row, proposed: byId.get(String(row.id)) }));
  }
  // rows -> { proposed: [{ row, proposed }], unread }. onBatch(proposed) runs as each batch is answered.
  return async function propose(rows, { concurrency = 1, onBatch = () => {} } = {}) {
    const batches = [];
    for (let start = 0; start < rows.length; start += reading.rows_per_call) batches.push(rows.slice(start, start + reading.rows_per_call));
    const result = { proposed: [], unread: [] };
    let next = 0;
    const lane = async () => {
      while (next < batches.length) {
        const batch = batches[next];
        next += 1;
        try {
          const answered = await ask(batch);
          for (const item of answered.filter(entry => !entry.proposed)) {
            const [again] = await ask([item.row]);
            if (again.proposed) item.proposed = again.proposed;
            else result.unread.push({ id: String(item.row.id), why: 'the writer returned no entry for this row, twice' });
          }
          const done = answered.filter(item => item.proposed);
          result.proposed.push(...done);
          await onBatch(done);
        } catch (error) {
          result.unread.push(...batch.map(row => ({ id: String(row.id), why: error.message })));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, lane));
    return result;
  };
}

// Settling: a fold of proposals into the lexicon. Vectors for every proposed term and need are made once per call.
export function makeSettler({ lexicon, conventions, embed, judge, requireJudgment = false }) {
  const { bound } = conventions;
  const fieldsOf = boundFields(bound).map(({ field, vocabulary }) => [field, vocabulary]);
  const tagMin = conventions.needs_tags.tag_min;
  if (!sameMeaning(lexicon.meaning, embed.meaning)) {
    throw new Error(`The vocabulary's vectors were made by ${JSON.stringify(lexicon.meaning)}; this run embeds with ${JSON.stringify(embed.meaning)}. Re-embed the vocabulary or use the same meaning.`);
  }
  const termText = item => item.says || item.term;
  // items: [{ id, proposed }] -> { rows: [{ id, mechanism, operates_on, needs, produces, from_medium }], waiting, admitted }
  return async function settle(given) {
    const items = given.map(({ id, proposed }) => ({ id, proposed: asProposal(proposed) }));
    const raw = items.flatMap(({ id, proposed }) => fieldsOf.flatMap(([field, vocabulary]) => proposed[field]
      .filter(item => item.term.trim())
      .map(item => ({ id, field, vocabulary, term: item.term.trim(), says: item.says.trim(), from: id }))));
    // A writer reusing a term it was shown leaves says empty. The term means what the lexicon says it means; a term the
    // lexicon does not hold means what any proposal of it said it means, so a term is never embedded or judged by its
    // bare name when a definition exists in the lexicon or anywhere in the fold.
    const definitions = new Map();
    for (const proposal of raw) {
      const key = `${proposal.vocabulary}\u0000${termKey(proposal.term)}`;
      if (proposal.says && !definitions.has(key)) definitions.set(key, proposal.says);
    }
    const proposals = raw.map(proposal => ({
      ...proposal,
      says: proposal.says || findTerm(lexicon.vocabularies[proposal.vocabulary], proposal.term)?.says
        || definitions.get(`${proposal.vocabulary}\u0000${termKey(proposal.term)}`) || '',
    }));
    // Each distinct (term, words) is embedded once: the same coinage in many rows costs one vector.
    const toEmbed = proposals.filter(proposal => !findTerm(lexicon.vocabularies[proposal.vocabulary], proposal.term));
    const embedKey = proposal => `${proposal.term}\u0000${termText(proposal)}`;
    const distinct = [...new Map(toEmbed.map(proposal => [embedKey(proposal), proposal])).values()];
    const termVectors = distinct.length ? await embed.texts(distinct.map(termText), 'document', distinct.map(proposal => ({ title: proposal.term }))) : [];
    const vectorByKey = new Map(distinct.map((proposal, index) => [embedKey(proposal), termVectors[index]]));
    const vectorOf = new Map(toEmbed.map(proposal => [proposal, vectorByKey.get(embedKey(proposal))]));
    const needs = items.flatMap(({ id, proposed }) => proposed.needs.map(says => says.trim()).filter(Boolean).map(says => ({ id, says })));
    const needVectors = needs.length ? await embed.texts(needs.map(need => need.says), 'document', needs.map(() => ({ title: 'none' }))) : [];

    const rows = [];
    const waiting = [];
    const admitted = [];
    for (const { id, proposed } of items) {
      const mine = proposals.filter(proposal => proposal.id === id);
      const settled = [];
      let held = false;
      for (const proposal of mine) {
        const vocabulary = lexicon.vocabularies[proposal.vocabulary];
        // A term this row's own earlier proposals added has no vector yet: embed it now (rare: two coinages in one row).
        const vector = vectorOf.get(proposal) ?? (findTerm(vocabulary, proposal.term) ? null : (await embed.texts([termText(proposal)], 'document', [{ title: proposal.term }]))[0]);
        const outcome = await admit(vocabulary, proposal, vector, ({ proposal: asked, candidates }) => judge({ vocabulary: proposal.vocabulary, proposal: asked, candidates }), { requireJudgment });
        // A row touching a provisional term (its own waiting proposal, or another's) is held whole (invariant 2).
        if (outcome.provisional) {
          held = true;
          continue;
        }
        settled.push({ ...outcome, field: proposal.field });
        if (outcome.how !== 'same-words') admitted.push({ ...outcome, vocabulary: proposal.vocabulary, row: id });
      }
      if (held) {
        waiting.push(id);
        continue;
      }
      rows.push({
        id,
        ...Object.fromEntries(fieldsOf.map(([field]) => [field, unique(settled.filter(item => item.field === field).map(item => item.term))])),
        needs: needs.map((need, index) => ({ need, index })).filter(({ need }) => need.id === id),
        produces: proposed.produces.map(effect => effect.trim()).filter(Boolean),
        from_medium: proposed.from_medium.trim(),
      });
    }
    // Needs are tagged once the fold is over, against every kept property, so a need is tagged the same whichever
    // row came first.
    const properties = withoutProvisional(lexicon.vocabularies[bound.needs_tagged_by]);
    for (const row of rows) {
      row.needs = row.needs.map(({ need, index }) => {
        const [closest] = nearest(properties, needVectors[index], 1);
        return { says: need.says, [bound.needs_tagged_by]: closest && closest.closeness >= tagMin ? closest.entry.term : null };
      });
    }
    return { rows, waiting, admitted };
  };
}
