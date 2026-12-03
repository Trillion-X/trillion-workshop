import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { issuerTag } from '../do-work/coach.mjs';
import { readMySwingAnalyses } from '../read-data/swing-analysis-history.mjs';

const table = (name, columns) => ({ table: name, ...Object.fromEntries(columns.split(' ').map(column => [column, column])) });
const settings = {
  issuer_url: 'https://school.example.test',
  required_access_ref: 'coach',
  links: { lesson: '/members/courses/{course}/{lesson}', lesson_key_hex: 16 },
  swing_history: { kind: 'swing_analysis', page_size: 2 },
  names: {
    user: table('users', 'id email verified'),
    offers: table('offers', 'id access_refs price_options for_sale'),
    payment_events: table('payments', 'email occurred_at provider_object_ref subscription_id'),
    people: table('people', 'id email'),
    access_grants: table('grants', 'id email access_ref person_id starts_at ends_at'),
    courses: table('courses', 'id slug access_refs'),
    lessons: table('lessons', 'course_id lesson_id title'),
    swing_history: table('things', 'id kind title state subject made_at facts'),
  },
};
const caller = id => `${issuerTag(settings.issuer_url)}_${id}`;
const pg = new PGlite();
const connection = { query: async (text, params) => (await pg.query(text, params)).rows };
const dbs = { content: connection, runs: connection, sign_ins: connection };
const read = (id, before) => readMySwingAnalyses({ grant_person: caller(id), before }, dbs, settings);

before(async () => {
  await pg.exec(`
    CREATE TABLE users (id text PRIMARY KEY, email text, verified boolean);
    CREATE TABLE offers (id text, access_refs jsonb, price_options jsonb, for_sale boolean);
    CREATE TABLE payments (email text, occurred_at timestamptz, provider_object_ref text, subscription_id text, attributes jsonb);
    CREATE TABLE people (id text, email text);
    CREATE TABLE grants (id text, email text, access_ref text, person_id text, starts_at timestamptz, ends_at timestamptz);
    CREATE TABLE courses (id text PRIMARY KEY, slug text, access_refs jsonb);
    CREATE TABLE lessons (course_id text, lesson_id text, title text);
    CREATE TABLE things (id text PRIMARY KEY, kind text, title text, state text, subject text, made_at timestamptz, facts jsonb);
    INSERT INTO users VALUES ('a','a@example.test',true), ('b','b@example.test',true), ('c','c@example.test',true), ('d','d@example.test',false);
    INSERT INTO grants (id,email,access_ref) VALUES
      ('coach-a','a@example.test','coach'), ('coach-b','b@example.test','coach'), ('coach-d','d@example.test','coach'),
      ('held-a','a@example.test','course-a'), ('held-b','b@example.test','course-b');
    INSERT INTO courses VALUES ('a','course-a','["course-a"]'), ('b','course-b','["course-b"]');
    INSERT INTO lessons VALUES ('a','private-lesson-a','The open lesson'), ('b','private-lesson-b','The locked lesson');
  `);
  const facts = {
    reference_lesson_id: 'private-lesson-a',
    lessons_by_difference: { arc: 'private-lesson-a', lead: 'private-lesson-b' },
    identity: 'private-content-identity',
    path: '/private/raw-recording.mp4',
    differences: { channels: { arc: { label: 'Swing path', dist: 0.15, pass: true }, lead: { label: 'Running', dist: null, pass: null } } },
  };
  const add = (id, subject, made, kind = 'swing_analysis') =>
    pg.query('INSERT INTO things VALUES ($1,$2,$1,$3,$4,$5,$6)', [id, kind, 'ready', subject, made, facts]);
  await add('a-new', caller('a'), '2026-12-03T13:00:01.000000Z');
  await add('a-middle', caller('a'), '2026-12-03T13:00:00.000003Z');
  await add('a-old', caller('a'), '2026-12-03T13:00:00.000002Z');
  await add('b-private', caller('b'), '2026-12-03T13:00:01.000000Z');
  await add('raw-upload', caller('a'), '2026-12-03T13:00:02.000000Z', 'member_video');
});
after(async () => pg.close());

test('only the paid subject receives their derived results, with lesson access checked now', async () => {
  const result = await read('a');
  assert.deepEqual(result.analyses.map(row => row.id), ['a-new', 'a-middle']);
  const { reference_lesson: reference, differences } = result.analyses[0];
  assert.equal(reference.title, 'The open lesson');
  assert.match(reference.link, /^\/members\/courses\/course-a\/[a-f0-9]{16}$/);
  assert.deepEqual(differences[0].lesson, reference);
  assert.equal(differences[1].lesson, null);
  assert.doesNotMatch(JSON.stringify(result), /private-lesson|private-content|raw-recording|b-private|raw-upload/);

  const peer = await read('b', result.next);
  assert.deepEqual(peer.analyses, []);
  assert.deepEqual((await read('b')).analyses.map(row => row.id), ['b-private']);
  assert.equal((await read('b')).analyses[0].reference_lesson, null);
});

test('the cursor preserves the database precision and scope', async () => {
  const first = await read('a');
  assert.equal(first.next.made_at, '2026-12-03T13:00:00.000003Z');
  const second = await read('a', first.next);
  assert.deepEqual(second.analyses.map(row => row.id), ['a-old']);
  assert.equal(second.next, null);
  await assert.rejects(read('a', { made_at: 'yesterday', id: 'b-private' }), /next-page cursor/);
  await assert.rejects(read('a', { made_at: [first.next.made_at], id: first.next.id }), /next-page cursor/);
});

test('withdrawn course access removes its history links while preserving the analysis', async () => {
  await pg.query('DELETE FROM grants WHERE id = $1', ['held-a']);
  try {
    const result = await read('a');
    assert.deepEqual(result.analyses.map(row => row.id), ['a-new', 'a-middle']);
    assert.equal(result.analyses[0].reference_lesson, null);
    assert.equal(result.analyses[0].differences[0].lesson, null);
  } finally {
    await pg.query('INSERT INTO grants (id,email,access_ref) VALUES ($1,$2,$3)', ['held-a', 'a@example.test', 'course-a']);
  }
});

test('unpaid, unverified, foreign or missing subject cannot read a history', async () => {
  await assert.rejects(read('c'), /given you the AI coach/);
  await assert.rejects(read('d'), /email is not verified/);
  await assert.rejects(readMySwingAnalyses({ grant_person: 'foreign_a' }, dbs, settings), /not from this school/);
  await assert.rejects(readMySwingAnalyses({}, dbs, settings), /did not say who you are/);
});
