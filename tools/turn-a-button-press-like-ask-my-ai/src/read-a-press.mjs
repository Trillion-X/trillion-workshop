// src/read-a-press.mjs
//
// Purpose
//   Read one button press against its job row of src/queued-work.json and give back the job its row asks the person's AI
//   to do, in words, with the press's identity. It is the pure half of src/queued-work.mjs, kept apart so a page that
//   only checks a press (show/workspace/queue-job.ts) and the tool row tool:read-a-button-press load nothing else: no
//   record store and no moment step (src/queued-work.mjs pulls the moment step, about 1.2 MB in a page bundle).
//   src/queued-work.mjs exports the same functions, so its callers are unchanged.
//
// Non-negotiable invariants
//   1. The job words come from src/queued-work.json, one row per job; a job with no row is refused in its own words.
//   2. The identity (asked_id) is the content-identity owner's identity of the job id, its context and the press key
//      (makeHashCodeHexFromBytes, its first 24 hex characters); the steps are never part of it.
//   3. Nothing is written, and nothing is read but the rows.
//
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import settings from './queued-work.json' with { type: 'json' };

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// A context value is one line of text: no control characters, so it cannot break the job's words apart.
const oneLine = value => nonempty(value) && !/[\u0000-\u001f\u007f]/.test(value);
const paragraphs = value => nonempty(value) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const fill = (template, values) => template.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
// The owner's identity is `1f:` and the hex; a press's identity is the first 24 hex characters after it.
const IDENTITY_HEX = [3, 27];

export class QueuedWorkError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** The jobs a button can name, as a screen needs them: { id, label, context }. */
export const queuedJobs = (rules = settings) => rules.jobs.map(({ id, label, context }) => ({ id, label, context }));

// One press read against its job row: { asked_id, job, job_id, label, context }, or a QueuedWorkError naming what is
// wrong. The asked_id is the press's identity (invariant 2); nothing is written.
export function readPress(press = {}, rules = settings) {
  const row = rules.jobs.find(item => item.id === press.job_id);
  if (!row) throw new QueuedWorkError(rules.words.unknown_job, 404);
  const problems = [];
  if (!nonempty(press.press_key) || press.press_key.length > rules.press_key_max) problems.push(`press_key is required: any text up to ${rules.press_key_max} characters, new for each press`);
  const given = object(press.context) ? press.context : {};
  const context = {};
  for (const name of row.context) {
    const value = given[name];
    const max = row.context_max ?? rules.context_max;
    const multiline = row.multiline_context?.includes(name);
    // A name the row lists as optional may be sent empty: it is kept as nothing (the job's words read it so).
    if (row.optional_context?.includes(name) && (value === undefined || value === null || (typeof value === 'string' && !value.trim()))) { context[name] = ''; continue; }
    const valid = multiline ? paragraphs(value) : oneLine(value);
    if (!valid || value.length > max) problems.push(`context.${name} is required: ${multiline ? 'text' : 'one line of text'} up to ${max} characters`);
    else context[name] = value.trim();
  }
  if (problems.length) throw new QueuedWorkError(problems.join('; '));
  const identity = makeHashCodeHexFromBytes(new TextEncoder().encode(JSON.stringify([row.id, row.context.map(name => context[name]), press.press_key]))).slice(...IDENTITY_HEX);
  const steps = stepsOf(press.steps, rules.steps);
  const job = fill(row.job, { ...context, label: row.label });
  return {
    asked_id: `${rules.record_kind}:${identity}`,
    job: steps.length ? `${job}\n\n${rules.steps.heading}\n${steps.map(step => fill(rules.steps.line, step)).join('\n')}` : job,
    said: fill(row.said, context).trim(), job_id: row.id, label: row.label, context,
    ...(steps.length ? { steps } : {}),
  };
}

// The steps a press sent (tools/ui/show/recent-steps): each { at, kind, label, where } of one line within its max,
// oldest first, at most `max`. A step that is not is left out; the steps never decide whether the press is kept, and
// they are not part of the press's identity, so the same press resent is the same job.
function stepsOf(given, limits) {
  if (!Array.isArray(given)) return [];
  const fits = (value, max) => oneLine(value) && value.length <= max;
  return given
    .filter(step => object(step) && fits(step.at, 40) && !Number.isNaN(Date.parse(step.at)) && fits(step.kind, limits.kind_max) && fits(step.label, limits.label_max) && fits(step.where, limits.where_max))
    .slice(-limits.max)
    .map(({ at, kind, label, where }) => ({ at, kind, label: label.trim(), where }));
}

// A press travels to its run as one fact field of at most `fieldBytes` bytes (the start adds a fact_id of about
// FACT_ID_BYTES). These say whether it fits, so a page draws only buttons its road can carry.
const FACT_ID_BYTES = 60;
// The bytes of JSON around a press's values (the field names, quotes and braces), counted for a row's largest press.
const PRESS_OVERHEAD_BYTES = 200;
const bytesOf = value => new TextEncoder().encode(JSON.stringify(value)).length;

/** The most bytes a press of one job row can take: each context value at its max, the key at its max, and the JSON around them. */
export const largestPress = (row, rules = settings) =>
  row.context.reduce(sum => sum + (row.context_max ?? rules.context_max), 0) + rules.press_key_max + PRESS_OVERHEAD_BYTES;

/** The run's input for one read press: its job id, context and key, with its steps only while they fit `fieldBytes`;
 *  a press that does not fit without its steps is refused in the rows' words (words.too_long). */
export function runInputOf(read, pressKey, fieldBytes, rules = settings) {
  const fits = input => bytesOf({ ...input, fact_id: 'x'.repeat(FACT_ID_BYTES) }) <= fieldBytes;
  const bare = { job_id: read.job_id, context: read.context, press_key: pressKey };
  if (read.steps?.length && fits({ ...bare, steps: read.steps })) return { ...bare, steps: read.steps };
  if (!fits(bare)) throw new QueuedWorkError(rules.words.too_long, 413);
  return bare;
}

// The tool row's entry (tool:read-a-button-press). run-a-function calls fn(input, host), so readPress's second parameter,
// the rows, must never receive host: this passes the press alone and the rows stay the shipped ones.
export const readAButtonPress = input => readPress(input);
