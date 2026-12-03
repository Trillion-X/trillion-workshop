import { admit, CoachRefusal, schema } from '../do-work/coach.mjs';

const identityPattern = /^1f:[0-9a-f]{64}$/;
const refuse = message => { throw new CoachRefusal(message); };
const key = value => typeof value === 'string' && value.length > 0 && value.length <= 300;
const finite = value => typeof value === 'number' && Number.isFinite(value);

/** Resolve the two recording identities for the school's analysis worker, never for the caller. */
export async function resolveMySwingForAnalysis(input, dbs, settings) {
  const { held } = await admit(input, dbs, settings);
  const policy = settings.swing_analysis;
  if (!settings.names.swing_input || !settings.names.swing_reference ||
      !key(policy?.input_kind) || !key(policy?.input_ready) || !key(policy?.reference_kind) ||
      !key(policy?.reference_published) || !Number.isSafeInteger(policy?.most_input_bytes) ||
      policy.most_input_bytes < 1 || !finite(policy?.most_input_seconds) || policy.most_input_seconds <= 0) {
    refuse('This school has not set up swing analysis yet.');
  }
  const fields = ['grant_person', 'video_id', 'reference_id'];
  if (Object.keys(input).some(field => !fields.includes(field)) || !key(input.video_id) || !key(input.reference_id)) {
    refuse('Choose one of your uploaded swings and an available reference.');
  }

  const S = schema(settings);
  const a = field => S.C('swing_input', field);
  const [video] = await dbs.privateInputs.query(`
    SELECT ${a('identity')} AS identity, ${a('facts')}->'duration_s' AS duration_s,
           ${a('facts')}->'byte_length' AS byte_length
    FROM ${S.T('swing_input')}
    WHERE ${a('subject')} = $1 AND ${a('id')} = $2
      AND ${a('kind')} = $3 AND ${a('state')} = $4`,
  [input.grant_person, input.video_id, policy.input_kind, policy.input_ready]);
  if (!video || !identityPattern.test(video.identity ?? '')) refuse('That swing video is unavailable.');
  if (!Number.isSafeInteger(video.byte_length) || video.byte_length <= 0 || video.byte_length > policy.most_input_bytes ||
      !finite(video.duration_s) || video.duration_s <= 0 || video.duration_s > policy.most_input_seconds) {
    refuse('That swing video exceeds the school’s upload limits.');
  }

  const r = field => S.C('swing_reference', field);
  const [reference] = await dbs.privateInputs.query(`
    SELECT r.${r('identity')} AS identity, r.${r('facts')}->>'lesson_id' AS lesson_id,
           r.${r('facts')}->'contact_s' AS contact_s, r.${r('facts')}->'window_s' AS window_s,
           c.${S.C('courses', 'access_refs')} AS access_refs
    FROM ${S.T('swing_reference')} r
    JOIN ${S.T('lessons')} l ON l.${S.C('lessons', 'lesson_id')} = r.${r('facts')}->>'lesson_id'
      AND l.${S.C('lessons', 'course_id')} = r.${r('facts')}->>'course_id'
    JOIN ${S.T('courses')} c ON c.${S.C('courses', 'id')} = l.${S.C('lessons', 'course_id')}
    WHERE r.${r('id')} = $1 AND r.${r('kind')} = $2 AND r.${r('state')} = $3`,
  [input.reference_id, policy.reference_kind, policy.reference_published]);
  const window = reference?.window_s;
  if (!reference || !Array.isArray(reference.access_refs) || !reference.access_refs.some(ref => held.has(ref)) ||
      !identityPattern.test(reference.identity ?? '') || !Array.isArray(window) || window.length !== 2 ||
      !window.every(finite) || window[0] < 0 || window[1] - window[0] > policy.most_input_seconds ||
      !finite(reference.contact_s) || !(window[0] < reference.contact_s && reference.contact_s < window[1])) {
    refuse('That swing reference is unavailable.');
  }
  return {
    subject: input.grant_person,
    video: { id: input.video_id, ...video },
    reference: { id: input.reference_id, identity: reference.identity, lesson_id: reference.lesson_id,
      contact_s: reference.contact_s, window_s: window },
  };
}
