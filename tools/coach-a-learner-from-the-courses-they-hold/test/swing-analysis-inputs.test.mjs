import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { issuerTag } from '../do-work/coach.mjs';
import { resolveMySwingForAnalysis } from '../read-data/swing-analysis-inputs.mjs';

const table = (name, columns) => ({ table: name, ...Object.fromEntries(columns.split(' ').map(column => [column, column])) });
const settings = {
  issuer_url: 'https://school.example.test',
  required_access_ref: 'coach',
  swing_analysis: {
    input_kind: 'member_video', input_ready: 'ready',
    reference_kind: 'swing_reference', reference_published: 'published',
    most_input_bytes: 10_000_000, most_input_seconds: 10,
  },
  names: {
    user: table('users', 'id email verified'),
    offers: table('offers', 'id access_refs price_options for_sale'),
    payment_events: table('payments', 'email occurred_at provider_object_ref subscription_id'),
    people: table('people', 'id email'),
    access_grants: table('grants', 'id email access_ref person_id starts_at ends_at'),
    courses: table('courses', 'id access_refs'),
    lessons: table('lessons', 'course_id lesson_id'),
    swing_input: table('things', 'id kind state subject identity facts'),
    swing_reference: table('usable_reference', 'id kind state identity facts'),
  },
};
const pg = new PGlite();
const db = { query: async (text, params) => (await pg.query(text, params)).rows };
const dbs = { content: db, runs: db, sign_ins: db, privateInputs: db };
const caller = id => `${issuerTag(settings.issuer_url)}_${id}`;
const identity = digit => '1f:' + digit.repeat(64);
const ask = (overrides = {}) => resolveMySwingForAnalysis({
  grant_person: caller('a'), video_id: 'video-a', reference_id: 'reference-a', ...overrides,
}, dbs, settings);

before(async () => {
  await pg.exec(`
    CREATE TABLE users (id text PRIMARY KEY, email text, verified boolean);
    CREATE TABLE offers (id text, access_refs jsonb, price_options jsonb, for_sale boolean);
    CREATE TABLE payments (email text, occurred_at timestamptz, provider_object_ref text, subscription_id text, attributes jsonb);
    CREATE TABLE people (id text, email text);
    CREATE TABLE grants (id text, email text, access_ref text, person_id text, starts_at timestamptz, ends_at timestamptz);
    CREATE TABLE courses (id text PRIMARY KEY, access_refs jsonb);
    CREATE TABLE lessons (course_id text, lesson_id text);
    CREATE TABLE things (id text PRIMARY KEY, kind text, state text, subject text, identity text, facts jsonb);
    CREATE TABLE usable_reference (id text PRIMARY KEY, kind text, state text, identity text, facts jsonb);
    INSERT INTO users VALUES ('a','a@example.test',true), ('b','b@example.test',true), ('c','c@example.test',true);
    INSERT INTO grants (id,email,access_ref) VALUES ('a1','a@example.test','coach'), ('a2','a@example.test','course-a'),
      ('b1','b@example.test','coach'), ('b2','b@example.test','course-b');
    INSERT INTO courses VALUES ('a','["course-a"]'), ('b','["course-b"]');
    INSERT INTO lessons VALUES ('a','same-id'), ('b','same-id');
  `);
  for (const [id, who, state, byteLength, duration] of [
    ['video-a','a','ready',50_000,5], ['video-b','b','ready',50_000,5],
    ['unfinished','a','receiving',50_000,5], ['too-large','a','ready',12_000_000,5], ['too-long','a','ready',50_000,12],
  ]) await pg.query('INSERT INTO things VALUES ($1,$2,$3,$4,$5,$6)', [
    id, 'member_video', state, caller(who), identity('0'), { duration_s: duration, byte_length: byteLength },
  ]);
  for (const [id, course, state, contact] of [
    ['reference-a','a','published',2], ['reference-b','b','published',2],
    ['unpublished','a','draft',2], ['invalid-contact','a','published',9],
  ]) await pg.query('INSERT INTO usable_reference VALUES ($1,$2,$3,$4,$5)', [
    id, 'swing_reference', state, identity('1'), { lesson_id: 'same-id', course_id: course, contact_s: contact, window_s: [0,4] },
  ]);
});
after(async () => pg.close());

test('resolves only kept, admitted sources for the worker', async () => {
  const answer = await ask();
  assert.equal(answer.subject, caller('a'));
  assert.deepEqual(answer.video, { id: 'video-a', identity: identity('0'), duration_s: 5, byte_length: 50_000 });
  assert.deepEqual(answer.reference, {
    id: 'reference-a', identity: identity('1'), lesson_id: 'same-id', contact_s: 2, window_s: [0,4],
  });
});

test('refuses a different subject, unfinished transfer, raw path and Files identity override', async () => {
  await assert.rejects(ask({ video_id: 'video-b' }), /video is unavailable/);
  await assert.rejects(ask({ video_id: 'unfinished' }), /video is unavailable/);
  await assert.rejects(ask({ path: '/secret/local.mp4' }), /Choose one/);
  await assert.rejects(ask({ identity: identity('2') }), /Choose one/);
  await assert.rejects(ask({ video_id: 'too-large' }), /exceeds/);
  await assert.rejects(ask({ video_id: 'too-long' }), /exceeds/);
});

test('checks the exact entitled course, publishing state, reference contact and fresh coach access', async () => {
  await assert.rejects(ask({ reference_id: 'reference-b' }), /reference is unavailable/);
  await assert.rejects(ask({ reference_id: 'unpublished' }), /reference is unavailable/);
  await assert.rejects(ask({ reference_id: 'invalid-contact' }), /reference is unavailable/);
  await assert.rejects(ask({ grant_person: caller('c') }), /given you the AI coach/);
});
