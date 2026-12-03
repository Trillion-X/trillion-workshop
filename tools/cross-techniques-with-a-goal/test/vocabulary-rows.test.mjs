// tools/cross-techniques-with-a-goal/test/vocabulary-rows.test.mjs
//
// The crossing vocabulary as rows (do-work/vocabulary-rows.mjs): read page by page into the lexicon shape, kept by count
// and newest kept_at, and only new terms are added, insert-only. The database stands in as stubs.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { keepFile } from '../do-work/keep-a-file.mjs';
import { keepNewTerms, readVocabulary, termKeys } from '../do-work/vocabulary-rows.mjs';

const folder = mkdtempSync(path.join(os.tmpdir(), 'vocabulary-rows-'));
test.after(() => rmSync(folder, { recursive: true, force: true }));
const terms = Array.from({ length: 401 }, (_, at) => ({ kind: at % 2 ? 'property' : 'mechanism', term: `t${String(at).padStart(3, '0')}`, says: 's', aliases: '[]', from_text: null, meaning: '[0.1,0.2]' }));
const reads = [];
const read = async ({ sql }) => {
  reads.push(sql);
  if (sql.startsWith('SELECT count(*)')) return [{ n: terms.length, m: '2026-12-02 12:00:00+00' }];
  if (sql.includes('_kinds')) return [{ kind: 'mechanism', says: 'why', reuse_at: 0.8, new_below: 0.6, meaning: '{"model":"m","dims":2}' }, { kind: 'property', says: 'what', reuse_at: 0.8, new_below: 0.6, meaning: '{"model":"m","dims":2}' }];
  const [, limit, offset] = sql.match(/LIMIT (\d+) OFFSET (\d+)/).map(Number);
  return terms.slice(offset, offset + limit);
};

test('the rows read into the lexicon shape, page by page, and again only when they change', async () => {
  const lexicon = await readVocabulary({ database: 'owner_db' }, { read, cacheFolder: folder });
  assert.equal(lexicon.vocabularies.mechanism.terms.length + lexicon.vocabularies.property.terms.length, 401);
  assert.deepEqual(lexicon.vocabularies.mechanism.terms[0].vector, [0.1, 0.2]);
  assert.equal(lexicon.meaning.model, 'm');
  reads.length = 0;
  await readVocabulary({ database: 'owner_db' }, { read, cacheFolder: folder });
  assert.equal(reads.length, 1, 'unchanged rows are not read again');
});

test('only terms the run added are written, insert-only', async () => {
  const lexicon = await readVocabulary({ database: 'owner_db' }, { read, cacheFolder: folder });
  const known = termKeys(lexicon);
  lexicon.vocabularies.mechanism.terms.push({ term: 'new one', says: 'n', aliases: [], vector: [0.3, 0.4] }, { term: 'maybe', provisional: true });
  const writes = [];
  const added = await keepNewTerms(lexicon, known, { database: 'owner_db', madeBy: 'a test' }, { write: async request => { writes.push(request); return {}; } });
  assert.equal(added, 1);
  assert.match(writes[0].statements[0].sql, /ON CONFLICT \(kind, term\) DO NOTHING/);
  assert.equal(JSON.parse(writes[0].statements[0].params[0])[0].term, 'new one');
});

test('a model key is read by its held name through the reader, never from an environment variable', async () => {
  const { keyOf } = await import('../do-work/meaning.mjs');
  const asked = [];
  const read = (argv, name) => { asked.push([argv, name]); return 'value-from-vault\n'; };
  assert.equal(keyOf({ url: 'u', key_name: 'test-held-key-a', key_reader: ['reader'] }, read), 'value-from-vault');
  assert.equal(keyOf({ url: 'u', key_name: 'test-held-key-a', key_reader: ['reader'] }, read), 'value-from-vault');
  assert.equal(asked.length, 1, 'read once per process');
  assert.throws(() => keyOf({ url: 'u', key_env: 'SOME_VAR' }, read), /never read from an environment variable/);
  assert.throws(() => keyOf({ url: 'u', key_name: 'test-held-key-b' }, read), /no key_reader/);
  assert.equal(keyOf({ url: 'u' }, read), undefined);
});

test('a page the door refuses as too large is read again in smaller pages, every term once, and the smaller size is kept', async () => {
  const asked = [];
  const wide = async request => {
    const { sql } = request;
    if (!sql.startsWith('SELECT count(*)') && !sql.includes('_kinds') && Number(sql.match(/LIMIT (\d+)/)[1]) > 60) { asked.push(sql); throw new Error('the door refused: reply_too_large'); }
    return read(request);
  };
  const lexicon = await readVocabulary({ database: 'owner_db_wide' }, { read: wide });
  const got = Object.values(lexicon.vocabularies).flatMap(voc => voc.terms.map(term => term.term));
  assert.equal(got.length, 401);
  assert.equal(new Set(got).size, 401, 'every term once');
  assert.equal(asked.length, 3, 'only the pages above the limit were refused (400, 200, 100), then 50 rows a page held');
  await assert.rejects(readVocabulary({ database: 'owner_db_one' }, { read: async ({ sql }) => { if (sql.includes('LIMIT')) throw new Error('reply_too_large'); return read({ sql }); } }), /reply_too_large/);
});

test('two runs keeping one file at once do not share a part file, and none is left behind', async () => {
  const kept = path.join(folder, 'shared.json');
  await Promise.all(Array.from({ length: 20 }, (_, at) => Promise.resolve().then(() => keepFile(kept, JSON.stringify({ at })))));
  assert.ok(Number.isInteger(JSON.parse((await import('node:fs')).readFileSync(kept, 'utf8')).at));
  assert.deepEqual(readdirSync(folder).filter(name => name.endsWith('.part')), []);
});
