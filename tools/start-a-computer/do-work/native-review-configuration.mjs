// A typed entry for existing review services. The original workflow owns its
// accepted answers; the existing computer-row owner owns every deployment effect.
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PAGE_LOOK } from '../../screen-look/read-data/page-look.mjs';
import { lookVariablesCss } from '../../screen-look/read-data/look-document-css.js';
import { contextOf, jsonOf, runNativeHost, selected } from '../../read-an-original-workflow-context/do-work/answer-step.mjs';
import { realDependencies as nativeDependencies, planProjection, ownerCompleted } from './native-engine-build.mjs';

const ID = 'native-review-configuration/1';
const WORKFLOW = 'workflow:change-a-computer-row';
const COMMIT = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const IDENTITY = /^1f:[0-9a-f]{64}$/;
const DATABASE = /^[a-z_][a-z0-9_]{0,62}$/;
const UNIT = /^[A-Za-z0-9_.@-]{1,180}\.service$/;
const ROUTING = ['name', 'address', 'os', 'arch', 'libc', '_what'];
const REPOSITORY = 'https://github.com/Trillion-X/trillion-workshop.git';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const words = (value, most = 4096) => typeof value === 'string' && value.length > 0 && value.length <= most && !/[\0\r\n]/.test(value);
const absolute = value => words(value) && isAbsolute(value);
const json = value => `${JSON.stringify(value, null, 1)}\n`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const refuse = text => { throw new Error(text); };
const only = (value, fields, name) => {
  if (!object(value) || Object.keys(value).some(key => !fields.includes(key))) refuse(`${name} contains an unsupported field.`);
};

export function checkInput(input) {
  only(input, ['operation', 'computer', 'computer_name', 'actor', 'workshop_commit', 'targets_file', 'request_file', 'request_sha256', 'expected_plan_sha256', 'player', 'sign_in', 'original', 'window_go_from'], 'The request');
  if (!['contract', 'inspect-host', 'make', 'plan', 'differences', 'apply'].includes(input.operation)) refuse('Say contract, inspect-host, make, plan, differences or apply.');
  if (['contract', 'inspect-host'].includes(input.operation)) {
    if (Object.keys(input).some(key => !['operation', 'computer'].includes(key))) refuse('Contract and host inspection accept no deployment input or caller program.');
    return input;
  }
  if (!words(input.computer_name, 256) || !words(input.actor, 200)) refuse('The actual computer and registered actor are required.');
  if (!COMMIT.test(input.workshop_commit ?? '') || !absolute(input.targets_file)) refuse('The exact renderer commit and existing native target DATA are required.');
  if (!input.player && !input.sign_in) refuse('Name at least one existing review service to configure.');
  if (input.player !== undefined) {
    only(input.player, ['unit', 'commit', 'runs_database'], 'player');
    if (!UNIT.test(input.player.unit ?? '') || (!input.player.commit && !input.player.runs_database)) refuse('player needs its existing unit and a source pin or runs database.');
    if (input.player.commit !== undefined && !COMMIT.test(input.player.commit)) refuse('player.commit must be a full reviewed Workshop commit.');
    if (input.player.runs_database !== undefined && !DATABASE.test(input.player.runs_database)) refuse('player.runs_database must name the established workflow run database.');
  }
  if (input.sign_in !== undefined) {
    only(input.sign_in, ['unit', 'commit', 'page_look'], 'sign_in');
    if (!UNIT.test(input.sign_in.unit ?? '') || (!input.sign_in.commit && !input.sign_in.page_look)) refuse('sign_in needs its existing unit and a source pin or canonical page look.');
    if (input.sign_in.commit !== undefined && !COMMIT.test(input.sign_in.commit)) refuse('sign_in.commit must be a full reviewed Workshop commit.');
    if (input.sign_in.page_look !== undefined && input.sign_in.page_look !== true) refuse('Only the canonical PAGE_LOOK is supported; no caller CSS is accepted.');
  }
  if (input.player && input.sign_in && input.player.unit === input.sign_in.unit) refuse('Player and sign-in must name distinct existing units.');
  only(input.original, ['run', 'task_id', 'taken_at', 'claim_key', 'expected_snapshot', 'expected_host_commit'], 'original');
  if (!absolute(input.original.run) || !words(input.original.task_id) || !input.original.task_id.startsWith('record:calendar-task:')
      || !words(input.original.taken_at, 100) || !Number.isFinite(Date.parse(input.original.taken_at)) || !words(input.original.claim_key)
      || !IDENTITY.test(input.original.expected_snapshot ?? '') || !COMMIT.test(input.original.expected_host_commit ?? '')) refuse('The original run, exact current claim, context snapshot and installed host pin are required.');
  if (input.operation === 'make') {
    if (['request_file', 'request_sha256', 'expected_plan_sha256', 'window_go_from'].some(key => input[key] !== undefined)) refuse('Make accepts no prior request, plan or window answer.');
  } else if (!absolute(input.request_file) || !HASH.test(input.request_sha256 ?? '')) refuse('Plan, differences and apply require the exact made request and its SHA256.');
  if (input.operation === 'apply') {
    if (!HASH.test(input.expected_plan_sha256 ?? '') || !words(input.window_go_from, 200)) refuse('Apply requires the reviewed plan and the actual original window owner.');
  } else if (input.expected_plan_sha256 !== undefined || input.window_go_from !== undefined) refuse('Only apply consumes a reviewed plan or window answer.');
  return input;
}

export function canonicalLook() {
  const css = lookVariablesCss(PAGE_LOOK.palette);
  return { css, scheme: PAGE_LOOK.scheme, theme_color: PAGE_LOOK.palette['--bg-primary'], sha256: digest(css), bytes: Buffer.byteLength(css) };
}

function existingUnit(runs, name, kind) {
  const matches = Array.isArray(runs.units) ? runs.units.filter(unit => unit.unit === name) : [];
  if (matches.length !== 1) refuse(`${kind} requires exactly one existing declared unit.`);
  const unit = matches[0];
  if (unit.repository !== REPOSITORY || !COMMIT.test(unit.workshop_commit ?? '')) refuse(`${kind} is not an existing pinned Workshop service.`);
  if (kind === 'player' && unit.program !== 'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs') refuse('player is not the declared review player owner.');
  if (kind === 'sign_in' && (unit.tool_folder !== 'tools/better-auth-official' || unit.template !== 'tools/better-auth-official/on-a-computer/serve-better-auth.service')) refuse('sign_in is not the declared Better Auth owner.');
  return unit;
}

export function appendRunsDatabase(argumentsText, database) {
  // Preserve the exact existing argument bytes. Quoted/escaped forms require
  // their original owner; this entry never reparses or rewrites them.
  if (!words(argumentsText, 65536) || /["'\\]/.test(argumentsText)) refuse('The existing player arguments must be unquoted single-line words.');
  const tokens = argumentsText.trim().split(/\s+/);
  const positions = tokens.flatMap((word, index) => word === '--runs-database' || word.startsWith('--runs-database=') ? [index] : []);
  if (positions.length) {
    if (positions.length !== 1 || tokens[positions[0]] !== '--runs-database' || tokens[positions[0] + 1] !== database) refuse('An existing runs-database setting may not be replaced or duplicated by this entry.');
    return argumentsText;
  }
  return `${argumentsText}${/\s$/.test(argumentsText) ? '' : ' '}--runs-database ${database}`;
}

export function configuredRuns(before, input) {
  if (!object(before) || !COMMIT.test(before.rendered_from_workshop ?? '')) refuse('The existing rendered computer configuration is required.');
  const after = structuredClone(before);
  if (input.player) {
    const unit = existingUnit(after, input.player.unit, 'player');
    if (input.player.commit) unit.workshop_commit = input.player.commit;
    if (input.player.runs_database) unit.arguments = appendRunsDatabase(unit.arguments, input.player.runs_database);
  }
  if (input.sign_in) {
    const unit = existingUnit(after, input.sign_in.unit, 'sign_in');
    if (input.sign_in.commit) unit.workshop_commit = input.sign_in.commit;
    if (input.sign_in.page_look) {
      const site = unit.settings?.site, look = canonicalLook();
      if (!object(site) || typeof site.look_css !== 'string' || !object(site.theme) || site.theme.scheme !== look.scheme) refuse('The existing sign-in site and its matching canonical scheme are required.');
      site.look_css = look.css;
      site.theme.theme_color = look.theme_color;
    }
  }
  return after;
}

export function wantedFromRow(row, input) {
  if (!object(row) || row.name !== input.computer_name || row.os !== 'linux' || row.arch !== 'x86_64' || row.libc !== 'gnu'
      || !ROUTING.every(key => Object.hasOwn(row, key))) refuse('The complete named existing Linux computer row is required.');
  return { computer: row.name, workshop_commit: input.workshop_commit, edits: [
    ...ROUTING.map(at => ({ at, from: structuredClone(row[at]), to: structuredClone(row[at]) })),
    { at: 'runs', from: structuredClone(row.runs), to: configuredRuns(row.runs, input) },
  ] };
}

export function checkMadeRequest(request, input) {
  only(request, ['computer', 'workshop_commit', 'edits'], 'The made request');
  if (request.computer !== input.computer_name || request.workshop_commit !== input.workshop_commit || !Array.isArray(request.edits)) refuse('The made request is not this exact computer and renderer.');
  const before = {}, seen = new Set();
  for (const edit of request.edits) {
    if (!object(edit) || Object.keys(edit).sort().join() !== ['at', 'from', 'to'].sort().join() || seen.has(edit.at) || ![...ROUTING, 'runs'].includes(edit.at)) refuse('The made request contains an unsupported or duplicate edit.');
    seen.add(edit.at); before[edit.at] = edit.from;
  }
  const expected = wantedFromRow(before, input);
  if (!isDeepStrictEqual(request, expected)) refuse('Only the explicitly requested existing review source pins, runs database and canonical sign-in look may change.');
  return request;
}

export const CURRENT_CLAIM_SQL = `select c.id,c.status,c.taken_by,c.taken_at,c.details->'take_request' as take_request,
 c.details->'told_as'->'payload' as original_step,c.details->'user_stop' as user_stop,c.details->'continuation' as continuation,
 u.id as actor,u.live,clock_timestamp() as read_at
 from public.calendar_tasks c join public.users u on u.id=c.taken_by
 where c.id=$1 and u.id=$2`;

export function checkClaim(row, input) {
  const claim = input.original, now = Date.parse(row?.read_at ?? ''), seen = Date.parse(row?.live?.seen_at ?? '');
  const minutes = Number(row?.live?.minutes);
  if (!row || row.id !== claim.task_id || row.status !== 'In progress' || row.taken_by !== input.actor || row.actor !== input.actor
      || row.taken_at !== claim.taken_at || row.take_request?.taken_at !== claim.taken_at || row.take_request?.key !== claim.claim_key
      || row.live?.how !== 'heartbeat' || !Number.isFinite(now) || !Number.isFinite(seen) || seen > now || !Number.isFinite(minutes) || minutes <= 0 || seen + minutes * 60000 <= now
      || row.user_stop === true || row.user_stop?.requested === true || row.user_stop?.no_automatic_resume === true || row.continuation?.cancelled
      || row.original_step?.workflow !== WORKFLOW || row.original_step?.run !== claim.run) refuse('The existing original workflow task, actual claimant and live heartbeat were not proved.');
  return { task_id: row.id, actor: row.actor, taken_at: row.taken_at, claim_key: row.take_request.key, read_at: row.read_at, step: row.original_step.step };
}

export function checkOriginal(context, input, claim) {
  contextOf(context);
  if (context.workflow !== WORKFLOW || context.run !== input.original.run || context.snapshot !== input.original.expected_snapshot
      || context.input?.computer !== input.computer_name || context.cancelled || ['done', 'cancelled', 'expired'].includes(context.state.status)
      || context.task_links?.[claim.step]?.task !== input.original.task_id) refuse('The fresh original computer-change context and task link were not proved.');
  return context;
}

export function checkApplyContinuation(context, input, claim, plan, request) {
  checkOriginal(context, input, claim);
  if (claim.step !== 'apply-the-row' || !context.state.waiting.some(row => row.step === claim.step)) refuse('Only the original current apply step may apply a service configuration.');
  const make = selected(context, 'make-the-request'), heldPlan = selected(context, 'plan-the-apply'), booking = selected(context, 'read-the-booking-activity');
  const beforeRuns = request.edits.find(edit => edit.at === 'runs').from;
  if (!make.present || make.answer?.computer !== input.computer_name || make.answer.request_file !== input.request_file
      || make.answer.workshop_commit !== input.workshop_commit || make.answer.row_last_render !== beforeRuns.rendered_from_workshop) refuse('The original accepted make answer is stale; use the existing correction owner before applying.');
  if (!heldPlan.present || !['written', 'restarted', 'removed'].every(key => Array.isArray(heldPlan.answer?.[key]) && isDeepStrictEqual([...heldPlan.answer[key]].sort(), plan[key]))) refuse('The original accepted plan differs; correct the original make and obtain its new plan before applying.');
  const readAt = Date.parse(booking.answer?.read_at ?? ''), now = Date.parse(claim.read_at);
  if (!booking.present || booking.answer?.computer !== input.computer_name || !['clear', 'no ethos on this computer'].includes(booking.answer.verdict)
      || !Number.isFinite(readAt) || readAt > now || now - readAt > 300000) refuse('The original accepted booking read is absent or no longer fresh.');
  if (booking.answer.verdict === 'clear' && (booking.answer.answers_last_5_min !== 0 || !Number.isFinite(Date.parse(booking.answer.last_sitting_started_at ?? ''))
      || readAt - Date.parse(booking.answer.last_sitting_started_at) <= 300000)) refuse('The original booking evidence does not meet its clear-read rule.');
  if (context.input.window_owner !== input.window_go_from) refuse('The apply must name the original window owner who actually gave the go.');
}

const publicOwner = value => { if (!object(value)) return null; const { changes, ...rest } = value; return rest; };
const proofOf = input => input.sign_in?.page_look ? (({ css, ...proof }) => proof)(canonicalLook()) : undefined;

export function observedHost(value) {
  if (!object(value) || value.protocol !== 'workflow-host-build/1' || !(value.built_from === null || words(value.built_from, 200))
      || !(value.program === null || absolute(value.program)) || !words(value.settings_file)) refuse('The declared native host did not return its build-info metadata.');
  const { protocol, built_from, program, settings_file } = value;
  return { protocol, built_from, program, settings_file };
}

export async function readHostBuild(runHost = runNativeHost) {
  return observedHost(jsonOf(await runHost(['build-info'], '', undefined), 'wf build-info'));
}

export async function runReviewConfiguration(raw, deps) {
  const input = checkInput(raw);
  if (input.operation === 'contract') return { protocol: ID, contract: true, submitted: false, operations: ['make', 'plan', 'differences', 'apply'],
    owner: 'workflow:change-a-computer-row / apply-a-computer-row.mjs', changes: ['existing player source pin', 'append established runs database', 'existing Better Auth source pin', 'canonical PAGE_LOOK only'],
    original: 'Current original task claim, accepted make/plan, fresh booking and actual window remain required. No workflow answer is changed by this tool.' };
  if (input.operation === 'inspect-host') return { protocol: ID, operation: 'inspect-host', read_only: true, submitted: false, host: observedHost(await deps.readBuild()) };
  const authority = async () => {
    const claim = checkClaim(await deps.readClaim(input), input);
    const context = checkOriginal(await deps.readContext(input), input, claim);
    return { claim, context };
  };
  const initial = await authority();
  const session = await deps.prepare(input);
  const base = { protocol: ID, operation: input.operation, submitted: false, computer: input.computer_name, workshop_commit: input.workshop_commit,
    actual_claim: initial.claim, original_snapshot: initial.context.snapshot, ...(proofOf(input) && { canonical_look: proofOf(input) }) };
  if (input.operation === 'make') {
    const row = await session.readRow(input.computer_name), wanted = wantedFromRow(row, input);
    const made = await session.owner('make', wanted);
    if (made.exit !== 0 || !object(made.receipt)) return { ...base, outcome: 'native-make-refused', owner: publicOwner(made.receipt), exit: made.exit, logs: made.logs };
    checkMadeRequest(made.receipt, input);
    return { ...base, outcome: 'made', ...await session.keepRequest(made.receipt), row_last_render: row.runs.rendered_from_workshop };
  }
  const bytes = await deps.readRequest(input.request_file);
  if (digest(bytes) !== input.request_sha256) refuse('The made request bytes changed; make and review the current row again.');
  const request = checkMadeRequest(JSON.parse(bytes), input);
  if (input.operation === 'differences') {
    const read = await session.owner('differences', request);
    return { ...base, outcome: read.exit === 0 && read.receipt?.read_only === true && read.receipt?.operation === 'differences' && Array.isArray(read.receipt.differences) ? 'differences-read' : 'native-differences-unconfirmed',
      request_sha256: input.request_sha256, owner: publicOwner(read.receipt), exit: read.exit, logs: read.logs };
  }
  const planned = await session.owner('plan', request);
  if (planned.exit !== 0) return { ...base, outcome: 'native-plan-refused', owner: publicOwner(planned.receipt), exit: planned.exit, logs: planned.logs };
  const plan = planProjection(planned.receipt), planSha = digest(json(plan));
  if (input.operation === 'plan') return { ...base, plan, plan_sha256: planSha, owner: publicOwner(planned.receipt), logs: planned.logs };
  if (planSha !== input.expected_plan_sha256) return { ...base, outcome: 'plan-changed', plan, plan_sha256: planSha, logs: planned.logs };
  // A plan may take time. Re-read the actual claim and native run immediately
  // before asking the existing row owner for its one held apply.
  const current = await authority();
  checkApplyContinuation(current.context, input, current.claim, plan, request);
  let applied;
  try { applied = await session.owner('apply', request); }
  catch { return { ...base, actual_claim: current.claim, submitted: null, outcome: 'owner-needs-readback', request_file: input.request_file, request_sha256: input.request_sha256, plan_sha256: planSha }; }
  return { ...base, actual_claim: current.claim, submitted: true, outcome: ownerCompleted(applied, input) && applied.receipt.probe.failed === 0 ? 'owner-completed' : 'owner-needs-readback',
    exit: applied.exit, owner: publicOwner(applied.receipt), logs: applied.logs, request_sha256: input.request_sha256, plan_sha256: planSha };
}

export function realDependencies(source, home = userInfo().homedir, keptFolder) {
  const native = nativeDependencies(source, home, keptFolder);
  return {
    prepare: native.prepare, readRequest: native.readRequest,
    async readClaim(input) {
      const sql = await import(pathToFileURL(join(source, 'tools/run-sql-in-my-database/do-work/sql-reader.mjs')).href);
      const workflow = await import(pathToFileURL(join(source, 'tools/workflows/read-data/workflow-rows.mjs')).href);
      const response = await sql.askTheReader(sql.sqlReader(), { database: workflow.databaseOf(), sql: CURRENT_CLAIM_SQL, params: [input.original.task_id, input.actor] });
      if (response.exit_code !== 0 || !Array.isArray(response.result?.rows) || response.result.rows.length !== 1) refuse('The configured task owner did not return one current original claim.');
      return response.result.rows[0];
    },
    async readContext(input) {
      const build = await readHostBuild();
      if (build.protocol !== 'workflow-host-build/1' || build.built_from !== input.original.expected_host_commit) refuse('The installed native workflow host differs from the reviewed expected build.');
      return contextOf(jsonOf(await runNativeHost(['context', input.original.run, '-'], JSON.stringify({ sections: ['input', 'state', 'task_links', 'corrections'], answers: ['make-the-request', 'plan-the-apply', 'read-the-booking-activity'], limit: 1 }), input.actor), 'wf context'));
    },
  };
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === await realpath(new URL(import.meta.url))) {
  try {
    let text = '';
    for await (const chunk of process.stdin) { text += chunk; if (Buffer.byteLength(text) > 32768) refuse('The typed configuration input is too large.'); }
    const input = JSON.parse(text);
    const deps = input.operation === 'contract' ? {} : input.operation === 'inspect-host' ? { readBuild: readHostBuild } : realDependencies(process.env.WORKSHOP_SOURCE, userInfo().homedir, process.argv[2]);
    const result = await runReviewConfiguration(input, deps);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ protocol: ID, outcome: 'refused-or-unconfirmed', submitted: null, error: String(error.message).slice(0, 1200) }) + '\n');
    process.exitCode = 1;
  }
}
