// tools/cross-techniques-with-a-goal/do-work/vocabulary-rows.mjs
//
// Purpose
//   The person's shared crossing vocabulary kept as rows in their own database, in place of a file: one row per kind and
//   term (crossing_vocabulary: kind, term, says, aliases, from_text, meaning vector, meaning_model, first_seen_run,
//   made_by) and one row per kind for its lines (crossing_vocabulary_kinds: kind, says, reuse_at, new_below, meaning).
//     readVocabulary({ database, pin?, table?, vectors? }, { read, cacheFolder? }) -> the lexicon say-why.mjs and cross.mjs take
//     keepNewTerms(lexicon, known, { database, pin?, table?, run?, madeBy }, { write }) -> number of terms added
//
// Non-negotiable invariants
//   1. Rows are only added (insert-only; a kind and term already kept is left as it is): a run never changes or removes
//      a term another run made.
//   2. With a cache folder, the rows are read again only when their count or newest kept_at changes. A cache file is kept under a
//      name only this call uses (keep-a-file.mjs), so two runs on one folder never share one.
//   2b. A page of rows the door refuses as too large is read again in smaller pages (door-reply.mjs), never as an error.
//   3. No table, person or model is named here beyond the table's default name; the database is the caller's.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isTooLarge } from './door-reply.mjs';
import { keepFile } from './keep-a-file.mjs';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PAGE = 400;
const vectorOf = text => (typeof text === 'string' ? JSON.parse(text) : text ?? null);

export async function readVocabulary({ database, pin = null, table = 'crossing_vocabulary', vectors = true }, { read, cacheFolder = null }) {
  if (!IDENT.test(table)) throw new Error(`${table} is not a plain table name`);
  const [seen] = await read({ database, pin, sql: `SELECT count(*) AS n, max(kept_at)::text AS m FROM public."${table}"` });
  const file = cacheFolder ? path.join(cacheFolder, `vocabulary-${database}-${table}-${seen?.n}-${String(seen?.m).replace(/[^0-9]/g, '')}${vectors ? '' : '-words'}.json`) : null;
  if (file && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const kinds = await read({ database, pin, sql: `SELECT kind, says, reuse_at, new_below, meaning FROM public."${table}_kinds" ORDER BY kind` });
  const vocabularies = Object.fromEntries(kinds.map(kind => [kind.kind, { says: kind.says, reuse_at: Number(kind.reuse_at), new_below: Number(kind.new_below), terms: [] }]));
  // A page the door refuses as too large (a meaning vector is about 15 KB as text) is asked again as half as many rows, down to one
  // row, and the smaller size is kept for the pages after it; a page shorter than asked ends the table.
  let size = PAGE;
  for (let offset = 0; ; offset += size) {
    let page;
    for (;;) {
      try {
        page = await read({ database, pin, sql: `SELECT kind, term, says, aliases, from_text${vectors ? ', meaning::text AS meaning' : ''} FROM public."${table}" ORDER BY kind, term LIMIT ${size} OFFSET ${offset}` });
        break;
      } catch (error) {
        if (!isTooLarge(error) || size < 2) throw error;
        size = Math.ceil(size / 2);
      }
    }
    for (const row of page) {
      vocabularies[row.kind] ??= { terms: [] };
      vocabularies[row.kind].terms.push({ term: row.term, says: row.says, aliases: typeof row.aliases === 'string' ? JSON.parse(row.aliases) : row.aliases ?? [],
        from: row.from_text, ...(vectors ? { vector: vectorOf(row.meaning) } : {}) });
    }
    if (page.length < size) break;
  }
  const meaning = typeof kinds[0]?.meaning === 'string' ? JSON.parse(kinds[0].meaning) : kinds[0]?.meaning ?? null;
  const lexicon = { kind: 'technique-vocabulary', meaning, vocabularies };
  if (file) {
    mkdirSync(cacheFolder, { recursive: true });
    keepFile(file, JSON.stringify(lexicon));
  }
  return lexicon;
}

/** The kind+term keys of a lexicon, to tell later which terms a run added. */
export const termKeys = lexicon => new Set(Object.entries(lexicon.vocabularies).flatMap(([kind, voc]) => (voc.terms ?? []).map(term => `${kind}\u0000${term.term}`)));

export async function keepNewTerms(lexicon, known, { database, pin = null, table = 'crossing_vocabulary', run = null, madeBy }, { write }) {
  if (!IDENT.test(table)) throw new Error(`${table} is not a plain table name`);
  if (!madeBy) throw new Error('madeBy names who adds the terms.');
  const model = lexicon.meaning?.model ?? null;
  const fresh = Object.entries(lexicon.vocabularies).flatMap(([kind, voc]) => (voc.terms ?? [])
    .filter(term => !term.provisional && !known.has(`${kind}\u0000${term.term}`)).map(term => ({ kind, term })));
  // A few terms a call: each meaning vector is about 15 KB as text, and one call takes about 1 MB.
  for (let at = 0; at < fresh.length; at += 40) {
    const part = fresh.slice(at, at + 40);
    await write({ database, pin, statements: [{
      sql: `INSERT INTO public."${table}" (kind, term, says, aliases, from_text, meaning, meaning_model, first_seen_run, made_by)
            SELECT x->>'kind', x->>'term', x->>'says', coalesce(x->'aliases', '[]'::jsonb), x->>'from', (x->>'vector')::vector, $2, $3, $4
            FROM jsonb_array_elements($1::jsonb) x ON CONFLICT (kind, term) DO NOTHING`,
      params: [JSON.stringify(part.map(({ kind, term }) => ({ kind, term: term.term, says: term.says ?? null, aliases: term.aliases ?? [], from: term.from ?? null,
        vector: term.vector ? JSON.stringify(term.vector) : null }))), model, run, madeBy] }] });
  }
  return fresh.length;
}
