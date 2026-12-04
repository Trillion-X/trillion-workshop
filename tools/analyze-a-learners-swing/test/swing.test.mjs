// The three operations on PGlite with made-up rows shaped like a school's tables, and a stand-in measurement (the real one is
// tested in measure.test.mjs). Each boundary: another learner's swing, a reference outside the learner's plan, any input beyond
// the two ids (a path, an identity, a media address), a learner whose access ended before the step ran, a measurement the
// school's limits refused, and lessons linked only from the courses the learner holds.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { issuerTag } from '../../coach-a-learner-from-the-courses-they-hold/do-work/coach.mjs';
import { MeasureRefusal } from '../do-work/measure.mjs';
import { askForMySwingAnalysis, checkAnUploadedSwing, linkLessonsToMyDifferences, measureAnAskedSwing, takeAMeasureSlot } from '../do-work/swing.mjs';

const table = (name, columns) => ({ table: name, ...Object.fromEntries(columns.split(' ').map(column => [column, column])) });
const settings = {
  issuer_url: 'https://school.example.test',
  required_access_ref: 'coach',
  statement_timeout_ms: 5000,
  most_words: 100,
  most_matches: { default: 5, cap: 10 },
  transcript_ref: { template: 'transcript:{id}', from_video_url: 'v=([A-Za-z0-9_-]{11})' },
  swing_analysis: {
    input_kind: 'member_video', input_ready: 'ready', input_receiving: 'receiving', input_refused: 'refused',
    reference_kind: 'swing_reference', reference_published: 'published',
    most_input_bytes: 10_000_000, most_input_seconds: 10,
    states: { asked: 'asked', measured: 'measured', failed: 'failed', done: 'done' },
    lesson_words: { swing_arc: 'swing path', stance_width: 'stance' },
    measure: { most_at_once: 1, queue_wait_seconds_most: 60, slot_poll_seconds: 1 },
  },
  swing_history: { kind: 'swing_analysis', page_size: 10 },
  names: {
    user: table('users', 'id email verified'),
    offers: table('offers', 'id access_refs price_options for_sale'),
    payment_events: table('payments', 'email occurred_at provider_object_ref subscription_id'),
    people: table('people', 'id email'),
    access_grants: table('grants', 'id email access_ref person_id starts_at ends_at'),
    courses: table('courses', 'id title access_refs sort_order'),
    lessons: table('lessons', 'course_id lesson_id title collection video_id position'),
    videos: table('videos', 'id video_url transcript'),
    words: table('words', 'video_id n word start_s'),
    passages: table('passages', 'id body collection'),
    articles: table('articles', 'path title body published'),
    transcript_segments: table('segments', 'ref start_ms text'),
    swing_input: table('things', 'id kind state subject identity facts'),
    swing_reference: table('things', 'id kind state identity facts'),
    swing_history: table('things', 'id kind title state subject head facts set_by made_by made_at changed_at'),
  },
};
const pg = new PGlite();
const db = { query: async (text, params) => (await pg.query(text, params)).rows };
const dbs = { content: db, runs: db, sign_ins: db, privateInputs: db };
const caller = id => `${issuerTag(settings.issuer_url)}_${id}`;
const identity = digit => '1f:' + digit.repeat(64);
const ask = (overrides = {}) => askForMySwingAnalysis({ grant_person: caller('a'), video_id: 'video-a', reference_id: 'reference-a', ...overrides }, dbs, settings);
const measured = { differences: { channels: {
  swing_arc: { dist: 0.37, pass: false, label: 'swing path' },
  stance_width: { dist: 0.17, pass: false, label: 'stance width' },
  knee_bend: { dist: 0.02, pass: true, label: 'knee bend/load' },
} }, cost: { cpu_seconds: 12, wall_seconds: 9, gpu_seconds: 0 } };

before(async () => {
  await pg.exec(`
    CREATE TABLE users (id text PRIMARY KEY, email text, verified boolean);
    CREATE TABLE offers (id text, access_refs jsonb, price_options jsonb, for_sale boolean);
    CREATE TABLE payments (email text, occurred_at timestamptz, provider_object_ref text, subscription_id text, attributes jsonb);
    CREATE TABLE people (id text, email text);
    CREATE TABLE grants (id text, email text, access_ref text, person_id text, starts_at timestamptz, ends_at timestamptz);
    CREATE TABLE courses (id text PRIMARY KEY, title text, access_refs jsonb, sort_order int);
    CREATE TABLE lessons (course_id text, lesson_id text, title text, collection text, video_id text, position int);
    CREATE TABLE videos (id text, video_url text, transcript text);
    CREATE TABLE words (video_id text, n int, word text, start_s real);
    CREATE TABLE passages (id text, body text, collection text);
    CREATE TABLE articles (path text, title text, body text, published timestamptz);
    CREATE TABLE segments (ref text, start_ms int, text text);
    CREATE TABLE things (id text PRIMARY KEY, kind text NOT NULL, title text NOT NULL DEFAULT '', state text NOT NULL,
      subject text, identity text, head text, facts jsonb NOT NULL DEFAULT '{}', set_by jsonb NOT NULL DEFAULT '{}',
      made_by text NOT NULL DEFAULT '', made_at timestamptz NOT NULL DEFAULT now(), changed_at timestamptz NOT NULL DEFAULT now());
    INSERT INTO users VALUES ('a','a@example.test',true), ('b','b@example.test',true);
    INSERT INTO grants (id,email,access_ref) VALUES ('a1','a@example.test','coach'), ('a2','a@example.test','course-a'),
      ('b1','b@example.test','coach'), ('b2','b@example.test','course-b');
    INSERT INTO courses VALUES ('a','Forehand','["course-a"]',1), ('b','Serve','["course-b"]',2);
    INSERT INTO lessons VALUES ('a','lesson-path','The swing path of the forehand',null,null,1), ('a','lesson-ref','Reference forehand',null,null,2),
      ('b','lesson-stance','A wider stance for the serve',null,null,1);
  `);
  for (const [id, who] of [['video-a', 'a'], ['video-b', 'b']]) {
    await pg.query('INSERT INTO things (id,kind,state,subject,identity,facts) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, 'member_video', 'ready', caller(who), identity('0'), { duration_s: 5, byte_length: 50_000 }]);
  }
  for (const [id, course] of [['reference-a', 'a'], ['reference-b', 'b']]) {
    await pg.query('INSERT INTO things (id,kind,state,identity,facts) VALUES ($1,$2,$3,$4,$5)',
      [id, 'swing_reference', 'published', identity('1'), { lesson_id: 'lesson-ref', course_id: course, contact_s: 2, window_s: [0, 4] }]);
  }
});
after(async () => pg.close());

test('a learner asks for their own swing against an open reference: one asked row, theirs', async () => {
  const answer = await ask();
  assert.equal(answer.state, 'asked');
  const [row] = (await pg.query('SELECT subject, head, facts FROM things WHERE id = $1', [answer.analysis])).rows;
  assert.equal(row.subject, caller('a'));
  assert.equal(row.head, 'video-a');
  assert.deepEqual(row.facts, { video_id: 'video-a', reference_id: 'reference-a', reference_lesson_id: 'lesson-ref' });
});

test('another learner\'s video, a reference outside the plan, and any path, identity or address are refused', async () => {
  await assert.rejects(ask({ video_id: 'video-b' }), /video is unavailable/);
  await assert.rejects(ask({ reference_id: 'reference-b' }), /reference is unavailable/);
  await assert.rejects(ask({ path: '/var/clips/swing.mp4' }), /nothing else/);
  await assert.rejects(ask({ identity: identity('2') }), /nothing else/);
  await assert.rejects(ask({ media_url: 'http://127.0.0.1:1/x' }), /nothing else/);
  await assert.rejects(ask({ grant_person: caller('b') }), /video is unavailable/);
});

test('the measure step measures only the row\'s own admitted sources and keeps derived facts', async () => {
  const { analysis } = await ask();
  let asked;
  const answer = await measureAnAskedSwing({ analysis }, dbs, settings, async sources => { asked = sources; return measured; });
  assert.deepEqual(asked, { swing: { identity: identity('0') }, reference: { identity: identity('1'), contact_s: 2 } });
  assert.equal(answer.state, 'measured');
  const [row] = (await pg.query('SELECT state, facts FROM things WHERE id = $1', [analysis])).rows;
  assert.equal(row.state, 'measured');
  assert.equal(row.facts.differences.channels.swing_arc.pass, false);
  await assert.rejects(measureAnAskedSwing({ analysis }, dbs, settings, async () => measured), /no asked analysis/);
});

test('a learner whose coach access ended before the step ran is refused, kept as failed, never measured', async () => {
  const { analysis } = await ask();
  await pg.query("DELETE FROM grants WHERE id = 'a1'");
  try {
    const answer = await measureAnAskedSwing({ analysis }, dbs, settings, async () => assert.fail('measured'));
    assert.equal(answer.state, 'failed');
    assert.match(answer.refusal, /AI coach/);
  } finally {
    await pg.query("INSERT INTO grants (id,email,access_ref) VALUES ('a1','a@example.test','coach')");
  }
});

test('a measurement the school\'s limits refuse is kept as the learner\'s words and its cost', async () => {
  const { analysis } = await ask();
  const answer = await measureAnAskedSwing({ analysis }, dbs, settings, async () => {
    throw Object.assign(new MeasureRefusal('Your video could not be read within this school\'s limits.'), { cost: { cpu_seconds: 3 } });
  });
  assert.equal(answer.state, 'failed');
  const [row] = (await pg.query('SELECT facts FROM things WHERE id = $1', [analysis])).rows;
  assert.deepEqual(row.facts.cost, { cpu_seconds: 3 });
});

test('lessons are linked to differences only from the courses the learner holds', async () => {
  const { analysis } = await ask();
  await measureAnAskedSwing({ analysis }, dbs, settings, async () => measured);
  const answer = await linkLessonsToMyDifferences({ analysis }, dbs, settings);
  assert.equal(answer.state, 'done');
  // swing path is taught in the learner's open course; the stance lesson is in a course they do not hold
  assert.deepEqual(answer.lessons_by_difference, { swing_arc: 'lesson-path' });
});

test('an upload is ready only when it reads within the school\'s limits, with its measured facts', async () => {
  for (const [id, who] of [['upload-ok', 'a'], ['upload-long', 'a'], ['upload-bad', 'a']]) {
    await pg.query('INSERT INTO things (id,kind,state,subject,identity) VALUES ($1,$2,$3,$4,$5)', [id, 'member_video', 'receiving', caller(who), identity('3')]);
  }
  const read = { byte_length: 50_000, seconds: 7.4, width: 3840, height: 2160, fps: 30, frames: 222, cost: { cpu_seconds: 0.2 } };
  const ok = await checkAnUploadedSwing({ video: 'upload-ok' }, dbs, settings, async () => read);
  assert.equal(ok.state, 'ready');
  const [row] = (await pg.query("SELECT facts FROM things WHERE id = 'upload-ok'")).rows;
  assert.equal(row.facts.duration_s, 7.4);
  // the coach's resolver now admits it for its owner
  assert.equal((await ask({ video_id: 'upload-ok' })).state, 'asked');
  const long = await checkAnUploadedSwing({ video: 'upload-long' }, dbs, settings, async () => ({ ...read, seconds: 12 }));
  assert.equal(long.state, 'refused');
  assert.match(long.refusal, /at most 10 seconds/);
  const bad = await checkAnUploadedSwing({ video: 'upload-bad' }, dbs, settings, async () => { throw new MeasureRefusal('Your video could not be read.'); });
  assert.equal(bad.state, 'refused');
  await assert.rejects(checkAnUploadedSwing({ video: 'upload-ok' }, dbs, settings, async () => read), /no receiving upload/);
});

test('a second measure waits for the school\'s one slot, and gives up past the queue limit', async () => {
  // a database whose advisory locks are held by other sessions: slot 0 is busy until it is let go
  let held = true, polls = 0, clock = 0;
  const lockDb = { query: async (sql) => {
    if (sql.includes('pg_try_advisory_lock')) { polls += 1; return [{ taken: !held }]; }
    held = false; return [{}];
  } };
  const timing = { now: () => clock, wait: async ms => { clock += ms; if (clock >= 3000) held = false; } };
  const slot = await takeAMeasureSlot(lockDb, { most_at_once: 1, queue_wait_seconds_most: 60, slot_poll_seconds: 1 }, timing);
  assert.equal(slot.slot, 0);
  assert.equal(slot.waited_s, 3);
  assert.equal(polls, 4);
  held = true; clock = 0;
  const never = { now: () => clock, wait: async ms => { clock += ms; } };
  await assert.rejects(takeAMeasureSlot(lockDb, { most_at_once: 1, queue_wait_seconds_most: 5, slot_poll_seconds: 1 }, never), /stayed busy for 5 s/);
  await assert.rejects(takeAMeasureSlot(lockDb, {}, never), /how many swings/);
});
