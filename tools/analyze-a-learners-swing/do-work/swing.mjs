// tools/analyze-a-learners-swing/do-work/swing.mjs
//
// The three operations of a learner's swing analysis on the school's own computer. Each reads and writes only through the
// `{ query(text, params) → rows }` connections handed in; every table and column name comes from the school's settings row
// (coach_settings 'coach': names.swing_history, swing_analysis.*), so this file names no school.
//
//   askForMySwingAnalysis    the learner (grant_person, filled by the engine from the team share grant) asks for an analysis of
//                            one of their own uploaded swings against one reference their plan opens. The coach's own resolver
//                            (coach-a-learner-from-the-courses-they-hold read-data/swing-analysis-inputs.mjs) admits them and
//                            both choices; then one history row is added in the asked state, subject = the caller. Answers the
//                            row's id. The school's workflow fires on that row.
//   measureAnAskedSwing      the school's workflow step: reads one asked row, admits its subject again (paid access is read
//                            fresh), measures the swing against the reference (measure.mjs) and keeps the derived facts on the
//                            row, state measured; a refusal is kept as the row's words, state failed.
//   linkLessonsToMyDifferences  the next step: for each measured difference that did not pass, the coach's own search
//                            (searchWhatMyCoachTeaches, admitted as the row's subject) over the lessons that subject holds,
//                            with the words the school gives that channel; the first lesson found is kept as that channel's
//                            lesson, state done. The history reader re-checks access before it shows any link.
// No operation takes a path, an address or a recording identity from its caller: a learner names their own rows by id.
import { randomUUID } from 'node:crypto';
import { CoachRefusal, schema, searchWhatMyCoachTeaches } from '../../coach-a-learner-from-the-courses-they-hold/do-work/coach.mjs';
import { resolveMySwingForAnalysis } from '../../coach-a-learner-from-the-courses-they-hold/read-data/swing-analysis-inputs.mjs';
import { MeasureRefusal } from './measure.mjs';

const refuse = message => { throw new CoachRefusal(message); };
const key = value => typeof value === 'string' && value.length > 0 && value.length <= 300;

/** The school's history settings: where analyses are kept and the states an analysis moves through. */
export function historyOf(settings) {
  const history = settings.swing_history;
  const states = settings.swing_analysis?.states;
  if (!settings.names?.swing_history || !key(history?.kind) || !key(states?.asked) || !key(states?.measured) ||
      !key(states?.failed) || !key(states?.done)) {
    refuse('This school has not set up swing analysis yet.');
  }
  const S = schema(settings);
  const c = name => S.C('swing_history', name);
  return { kind: history.kind, states, table: S.T('swing_history'), c };
}

/** The learner's ask: their own swing and an open reference, admitted by the coach's resolver; one asked row is added. */
export async function askForMySwingAnalysis(input, dbs, settings) {
  const fields = ['grant_person', 'video_id', 'reference_id'];
  if (Object.keys(input ?? {}).some(field => !fields.includes(field))) {
    refuse('Name one of your uploaded swings (video_id) and an available reference (reference_id), nothing else.');
  }
  const admitted = await resolveMySwingForAnalysis(input, dbs, settings);
  const { kind, states, table, c } = historyOf(settings);
  const id = `${kind}:${randomUUID()}`;
  const [row] = await dbs.privateInputs.query(`
    INSERT INTO ${table} (${c('id')}, ${c('kind')}, ${c('title')}, ${c('state')}, ${c('subject')}, ${c('head')}, ${c('facts')},
                          ${c('set_by')}, ${c('made_by')})
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $5)
    RETURNING ${c('id')} AS id, ${c('state')} AS state`,
  [id, kind, 'Swing analysis', states.asked, admitted.subject, admitted.video.id,
    { video_id: admitted.video.id, reference_id: admitted.reference.id, reference_lesson_id: admitted.reference.lesson_id },
    { by: 'tool:ask-for-my-swing-analysis' }]);
  return { analysis: row.id, state: row.state };
}

/**
 * The upload workflow's step: one learner's kept upload (a swing input row in the school's receiving state, written by the
 * school's site once the bytes are in Files) is read as its analysis will read it (`probe`, measure.mjs `probeAnUpload`). Inside
 * the school's size and length limits it becomes ready with its measured length, size and picture; outside them it is refused
 * with the learner's words. Nothing of the recording but those facts is kept on the row.
 */
export async function checkAnUploadedSwing(input, dbs, settings, probe) {
  const policy = settings.swing_analysis;
  if (!key(policy?.input_kind) || !key(policy?.input_receiving) || !key(policy?.input_ready) || !key(policy?.input_refused) ||
      !Number.isSafeInteger(policy?.most_input_bytes) || !(policy?.most_input_seconds > 0) || !settings.names?.swing_input) {
    refuse('This school has not set up swing uploads yet.');
  }
  if (!key(input?.video)) throw new Error('the step names no upload');
  const S = schema(settings);
  const c = name => S.C('swing_input', name);
  const [row] = await dbs.privateInputs.query(`SELECT ${c('id')} AS id, ${c('identity')} AS identity FROM ${S.T('swing_input')}
    WHERE ${c('id')} = $1 AND ${c('kind')} = $2 AND ${c('state')} = $3`, [input.video, policy.input_kind, policy.input_receiving]);
  if (!row) throw new Error(`there is no ${policy.input_receiving} upload ${input.video}`);
  const keep = async (state, facts) => {
    const kept = await dbs.privateInputs.query(`UPDATE ${S.T('swing_input')} SET ${c('facts')} = ${c('facts')} || $3::jsonb,
      ${c('state')} = $4 WHERE ${c('id')} = $1 AND ${c('state')} = $2 RETURNING ${c('id')} AS id`,
    [row.id, policy.input_receiving, JSON.stringify(facts), state]);
    if (kept.length !== 1) throw new Error(`upload ${row.id} was no longer ${policy.input_receiving}`);
    return { video: row.id, state, ...facts };
  };
  let read;
  try {
    read = await probe(row.identity);
  } catch (error) {
    if (!(error instanceof MeasureRefusal)) throw error;
    return keep(policy.input_refused, { refusal: error.message, cost: error.cost ?? null });
  }
  const facts = { byte_length: read.byte_length, duration_s: read.seconds, width: read.width, height: read.height, fps: read.fps, cost: read.cost };
  if (read.byte_length > policy.most_input_bytes || read.seconds > policy.most_input_seconds) {
    return keep(policy.input_refused, { ...facts, refusal: `A swing video may be at most ${policy.most_input_seconds} seconds and ${Math.floor(policy.most_input_bytes / 1e6)} MB.` });
  }
  return keep(policy.input_ready, facts);
}

/** One row of the history by id, in the state named. */
async function rowIn(dbs, settings, id, state) {
  if (!key(id)) throw new Error('the step names no analysis');
  const { kind, table, c } = historyOf(settings);
  const [row] = await dbs.privateInputs.query(`
    SELECT ${c('id')} AS id, ${c('subject')} AS subject, ${c('facts')} AS facts FROM ${table}
    WHERE ${c('id')} = $1 AND ${c('kind')} = $2 AND ${c('state')} = $3`, [id, kind, state]);
  if (!row) throw new Error(`there is no ${state} analysis ${id}`);
  return row;
}

/** Keep `facts` on the row (merged into its facts) and move it from one state to the next. */
async function keepOn(dbs, settings, id, from, to, facts) {
  const { kind, table, c } = historyOf(settings);
  const rows = await dbs.privateInputs.query(`
    UPDATE ${table} SET ${c('facts')} = ${c('facts')} || $4::jsonb, ${c('state')} = $3, ${c('changed_at')} = now()
    WHERE ${c('id')} = $1 AND ${c('kind')} = $5 AND ${c('state')} = $2 RETURNING ${c('id')} AS id`,
  [id, from, to, JSON.stringify(facts), kind]);
  if (rows.length !== 1) throw new Error(`analysis ${id} was no longer ${from}`);
}

/**
 * The workflow's measure step. `measure(admitted)` measures the admitted swing (measure.mjs `measureASwing`, bound by run.mjs to
 * this run's Files road and programs). A refusal the learner should read (their access ended, no swing found, a limit) is kept on
 * the row as words, state failed, and answered; any other failure is thrown and the row stays asked for the workflow to say.
 */
export async function measureAnAskedSwing(input, dbs, settings, measure) {
  const { states } = historyOf(settings);
  const row = await rowIn(dbs, settings, input?.analysis, states.asked);
  let admitted;
  try {
    admitted = await resolveMySwingForAnalysis(
      { grant_person: row.subject, video_id: row.facts?.video_id, reference_id: row.facts?.reference_id }, dbs, settings);
  } catch (error) {
    if (!(error instanceof CoachRefusal)) throw error;
    await keepOn(dbs, settings, row.id, states.asked, states.failed, { refusal: error.message });
    return { analysis: row.id, state: states.failed, refusal: error.message };
  }
  const slot = await takeAMeasureSlot(dbs.privateInputs, settings.swing_analysis?.measure);
  let measured;
  try {
    measured = await measure({ swing: { identity: admitted.video.identity },
      reference: { identity: admitted.reference.identity, contact_s: admitted.reference.contact_s } });
  } catch (error) {
    if (!(error instanceof MeasureRefusal)) throw error;
    await keepOn(dbs, settings, row.id, states.asked, states.failed, { refusal: error.message, cost: error.cost ?? null, waited_s: slot.waited_s });
    return { analysis: row.id, state: states.failed, refusal: error.message, cost: error.cost ?? null };
  } finally {
    await slot.release();
  }
  await keepOn(dbs, settings, row.id, states.asked, states.measured, { ...measured, waited_s: slot.waited_s });
  return { analysis: row.id, state: states.measured, differences: measured.differences, cost: measured.cost, waited_s: slot.waited_s };
}

// The lock class every measure slot of a school is taken under (Postgres two-key advisory locks: this class, the slot's number).
const MEASURE_SLOTS = 0x5357_494e; // "SWIN"

/**
 * One of the school's measure slots (measure.most_at_once, the computer's measured capacity): a session advisory lock on the
 * school's own database, so a second analysis waits for the first and the computer never runs more measures at once than the
 * school says. A slot is asked for every measure.slot_poll_seconds until measure.queue_wait_seconds_most has passed, then the
 * step fails and the row stays asked. The lock goes with the connection, so a run that dies frees its slot.
 */
export async function takeAMeasureSlot(db, measure, { now = Date.now, wait = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  const most = measure?.most_at_once;
  if (!Number.isSafeInteger(most) || most < 1 || !(measure?.queue_wait_seconds_most > 0) || !(measure?.slot_poll_seconds > 0)) {
    refuse('This school has not said how many swings its computer measures at once.');
  }
  const began = now();
  for (;;) {
    for (let slot = 0; slot < most; slot += 1) {
      const [taken] = await db.query('SELECT pg_try_advisory_lock($1, $2) AS taken', [MEASURE_SLOTS, slot]);
      if (taken?.taken) {
        return { slot, waited_s: Math.round((now() - began) / 100) / 10,
          release: () => db.query('SELECT pg_advisory_unlock($1, $2)', [MEASURE_SLOTS, slot]).then(() => undefined) };
      }
    }
    if (now() - began >= measure.queue_wait_seconds_most * 1000) {
      throw new Error(`every measure slot stayed busy for ${measure.queue_wait_seconds_most} s`);
    }
    await wait(measure.slot_poll_seconds * 1000);
  }
}

/**
 * The workflow's lesson step: each difference that did not pass is searched for in the lessons the row's subject holds, with the
 * words the school gives its channel (swing_analysis.lesson_words), through the coach's own search, which admits the subject again.
 */
export async function linkLessonsToMyDifferences(input, dbs, settings) {
  const { states } = historyOf(settings);
  const words = settings.swing_analysis?.lesson_words;
  if (!words || typeof words !== 'object') refuse('This school has not said which lessons teach each part of a swing.');
  const row = await rowIn(dbs, settings, input?.analysis, states.measured);
  const channels = row.facts?.differences?.channels ?? {};
  const lessons = {};
  for (const [channel, measured] of Object.entries(channels)) {
    if (measured?.pass !== false || !key(words[channel])) continue;
    const found = await searchWhatMyCoachTeaches({ grant_person: row.subject, query: words[channel], most: 1 }, dbs, settings);
    const lesson = found.matches.find(match => key(match.lesson_id));
    if (lesson) lessons[channel] = lesson.lesson_id;
  }
  await keepOn(dbs, settings, row.id, states.measured, states.done, { lessons_by_difference: lessons });
  return { analysis: row.id, state: states.done, lessons_by_difference: lessons };
}
