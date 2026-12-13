/** Prepare or explicitly apply one reviewed private correction through the existing owner.
 * inspect performs real guarded reads and stops that owner with an exception before its mutation.
 * apply constructs the same plan afresh, then uses one native SQL-owner transaction for the exact
 * claim, full original backup, UNCHANGED owner mutation and strict row-history receipt.
 * A rollback application still attempts a production mutation; it is never called read-only.
 * No input may choose SQL, a program, a SQL reader or a replacement correction implementation.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyCorrection, hash } from './correct-checks-read-bindings.mjs';
import { admittedSource, checkedRequest, guardedRows, nativeAsk, readReviewedPayload,
  requestInSource, REVIEWED_CLAIM_GUARD, runCorrection } from './correct-a-stored-step-on-this-computer.mjs';
import { sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SELF = 'tools/workflows/do-work/adopt-reviewed-correction-with-backup.mjs';
const SQL_OWNER = 'tools/run-sql-in-my-database/do-work/sql_here.py';
const bytesHash = value => createHash('sha256').update(value).digest('hex');
const OWNER_READ = 'select recipe,definition,input_schema,source,source is null as source_is_sql_null,kept_at::text as read_kept_at from public.workflow_recipes where recipe=$1';
const changing = sql => /^\s*(update public\.workflow_recipes\b|with named as\b)/i.test(sql);
const same = (a, b) => hash(a) === hash(b);
const STOP_BEFORE_MUTATION = Symbol('stop-before-owner-mutation');
export const ADOPTION_SQL_OWNER_SHA256 = '6f0176b7a1cb071a4d1f28637c6047b9c134944950b471d4cb514b8c162b2086';

/** The computer still selects its SQL reader. This path admits only the reviewed existing owner,
 * runs its explicit direct-only interface, and rechecks source, executable and settings before each
 * call. A later NotHeld cannot forward the private transaction; the same owner refuses it locally.
 * No caller-supplied request chooses a program, path, identity, route or transaction interpreter. */
export function nativeAdoptionAsk(run = execFileSync, readerOf = sqlReader,
  readBytes = readFileSync, realPath = realpathSync) {
  const configured = readerOf();
  if (!Array.isArray(configured) || configured.length < 3 || !configured.every(v => typeof v === 'string' && v)
      || !isAbsolute(configured[0]) || configured.at(-1) !== '--lines'
      || !isAbsolute(configured.at(-2)) || !configured.at(-2).endsWith('/sql_here.py')
      || configured.slice(1, -2).some(v => !['-I', '-B'].includes(v)))
    throw new Error('reviewed_direct_sql_owner_configuration_required');
  const reader = [...configured.slice(0, -1), '--direct-lines'];
  const ownerPath = configured.at(-2), ownerRealPath = realPath(ownerPath), executableRealPath = realPath(configured[0]);
  const executableSha256 = bytesHash(readBytes(configured[0]));
  const check = () => {
    if (JSON.stringify(readerOf()) !== JSON.stringify(configured) || realPath(ownerPath) !== ownerRealPath
        || realPath(configured[0]) !== executableRealPath || bytesHash(readBytes(configured[0])) !== executableSha256
        || bytesHash(readBytes(ownerPath)) !== ADOPTION_SQL_OWNER_SHA256)
      throw Object.assign(new Error('reviewed_direct_sql_owner_changed_or_unavailable'), { code: 'direct_owner_refused_before_send' });
  };
  check();
  const native = nativeAsk(run, () => reader);
  const ask = request => { check(); return native(request); };
  Object.defineProperty(ask, 'direct_owner', { value: Object.freeze({
    route: 'configured-existing-sql-owner-direct-only', argv: Object.freeze(reader),
    source_sha256: ADOPTION_SQL_OWNER_SHA256, source_real_path: ownerRealPath,
    executable_sha256: executableSha256, executable_real_path: executableRealPath,
    checked_before_every_call: true, not_held_refuses_without_forwarding: true,
  }), enumerable: true });
  return ask;
}

// The account's external multi-statement tool may continue after an error for diagnostic reads.
// This application requires the configured native reader's abort-on-first-error transaction contract.
// Qualify that exact current reader using only harmless SELECTs before preparing any mutation.
export const STOP_ON_ERROR_PROBE = [
  { sql: 'select 1/0 as deliberate_read_only_refusal' },
  { sql: "select 'must not run after a refused transaction statement' as continuation" },
];
export const TERMINAL_ROLLBACK = { sql: 'select 1/0 as deliberate_rollback_after_exact_receipt' };

// The existing refresh trigger can update recipes that embed this definition. This operation owns
// one reviewed row only. Hold a lock that conflicts with every recipe writer before checking that
// dependency set; concurrent insert/update/delete cannot add an embedding row after the check.
export const RECIPE_SCOPE_LOCK = 'lock table public.workflow_recipes in share row exclusive mode';

// Driver diagnostics can include private row values in DETAIL or CONTEXT. Keep them in memory for
// classification only; public CLI and native proof output use this closed set of categories.
export function boundedAdoptionFailure(error) {
  const categories = new Set(['reader_outcome_unknown', 'direct_owner_refused_before_send',
    'native_sql_owner_stop_on_first_error_not_proved', 'reviewed_direct_sql_owner_configuration_required']);
  const category = categories.has(error?.code) ? error.code : categories.has(error?.message) ? error.message : 'adoption_not_confirmed';
  return { category };
}

export function boundedSqlStatements(statements) {
  return Array.isArray(statements) ? statements.map(s => ({
    statement: Number.isSafeInteger(s?.statement) ? s.statement : null,
    refusal: s?.error ? 'sql_statement_refused' : null,
    row_count: Array.isArray(s?.rows) ? s.rows.length : null,
  })) : null;
}

export function qualifyTransactionOwner(database, ask) {
  // The actual reader's commit policy rolls back and returns immediately on an error. Its diagnostic
  // rollback policy intentionally continues behind savepoints and must never carry this application.
  const reply = ask({ database, statements: structuredClone(STOP_ON_ERROR_PROBE), then: 'commit' });
  const statements = reply?.result?.statements;
  if (!reply?.error || !Array.isArray(statements) || statements.length !== 1 || statements[0].statement !== 0
      || !/division by zero/i.test(statements[0].error ?? ''))
    throw new Error('native_sql_owner_stop_on_first_error_not_proved');
  return { read_only: true, native_transaction_policy: 'commit-with-rollback-on-first-error', expected_first_statement_refused: true,
    statements_answered: 1, later_statement_not_executed: true,
    ...(ask.direct_owner ? { direct_owner: ask.direct_owner } : {}) };
}

export const FULL_ORIGINAL = `select to_jsonb(r) as row_before, to_jsonb(r)::text as row_before_text, md5(to_jsonb(r)::text) as row_md5,
  r.kept_at::text as read_kept_at, r.source is null as source_is_sql_null,
  t.details#>>'{take_request,signature}' as claim_signature,
  (select count(*)::text from public.workflow_recipe_backups b where b.recipe=r.recipe and b.reason=$3) as backup_count
from public.workflow_recipes r join public.calendar_tasks t on t.id=$2
where r.recipe=$1`;

// The existing claim/head guard takes task, actor and recipe locks first. These checks then bind
// the backup to the complete original row and exact fresh claim signature, not merely a definition.
export const BACK_UP_ORIGINAL = `with exact_original as materialized (
 select r.* from public.workflow_recipes r join public.calendar_tasks t on t.id=$4
 where r.recipe=$1 and to_jsonb(r)=$2::jsonb and md5(to_jsonb(r)::text)=$5
   and r.kept_at=$6::timestamptz and t.details#>>'{take_request,signature}'=$7
   and exists (select 1 from pg_locks l where l.pid=pg_backend_pid()
     and l.relation='public.workflow_recipes'::regclass and l.mode='ShareRowExclusiveLock' and l.granted)
   and (r.definition is not distinct from $8::jsonb or not exists (
     select 1 from public.workflow_recipes w
     where w.recipe<>r.recipe and exists (
       select 1 from jsonb_array_elements(case when jsonb_typeof(w.definition->'uses')='array'
         then w.definition->'uses' else '[]'::jsonb end) u
       where u->>'id'=r.recipe and u is distinct from $8::jsonb
     )
   ))
 for update of r
), made as (
 insert into public.workflow_recipe_backups (recipe,backed_up_at,reason,definition,row_before)
 select recipe,statement_timestamp(),$3,definition,to_jsonb(e) from exact_original e
 returning id,recipe
)
select 1/count(*)::integer as verified_backup, min(id)::text as backup_id,
 pg_current_xact_id()::text as transaction_id from made`;

// The existing history trigger can warn and swallow an insert failure. Require its actual exact
// before/after row here so that a missing, ambiguous or wrong receipt rolls this transaction back.
export const EXACT_RECEIPT = `with expected_transaction as materialized (
 select coalesce($7::xid8,pg_current_xact_id()) as txid
), current_row as materialized (
 select w.*,to_jsonb(w) as whole_row from public.workflow_recipes w where w.recipe=$1 for share
), backup_receipt as materialized (
 select b.id from public.workflow_recipe_backups b
 where b.recipe=$1 and b.reason=$4 and b.row_before=$2::jsonb and b.definition=$2::jsonb->'definition'
), history_receipt as materialized (
 select h.position,h.txid from public.row_changes h cross join current_row w cross join expected_transaction t
 where h.table_name='workflow_recipes' and h.op='UPDATE' and h.before=$2::jsonb and h.after=w.whole_row
   and h.txid=t.txid
), integrity as materialized (
 select count(*)=1 and coalesce(bool_and(
   w.definition=$3::jsonb and w.source=$5::jsonb
   and w.input_schema is not distinct from $6::jsonb
   and (w.whole_row-'definition'-'input_schema'-'source'-'kept_at')
       =($2::jsonb-'definition'-'input_schema'-'source'-'kept_at')
   and w.kept_at>($2::jsonb->>'kept_at')::timestamptz
 ),false) as okay from current_row w
)
select 1/((i.okay and (select count(*)=1 from backup_receipt)
                 and (select count(*)=1 from history_receipt))::integer) as verified_exact_receipt,
 (select txid::text from expected_transaction) as transaction_id,
 (select txid::text from history_receipt) as history_transaction_id,
 (select id::text from backup_receipt) as backup_id,
 (select position::text from history_receipt) as history_position,
 (select kept_at::text from current_row) as read_kept_at,
 (select md5(whole_row::text) from current_row) as row_md5,
 (select md5(definition::text) from current_row) as definition_md5,
 (select md5(source::text) from current_row) as source_md5
from integrity i`;

export const ROLLBACK_RECEIPT = `select
 (select count(*)=1 and coalesce(bool_and(to_jsonb(w)=$2::jsonb and md5(to_jsonb(w)::text)=$3),false)
    from public.workflow_recipes w where recipe=$1) as original_restored,
 not exists(select 1 from public.workflow_recipe_backups where id=$4::bigint) as backup_rolled_back,
 not exists(select 1 from public.row_changes where position=$5::bigint) as history_rolled_back`;

export const REFUSED_ROLLBACK_RECEIPT = `select
 (select count(*)=1 and coalesce(bool_and(to_jsonb(w)=$2::jsonb and md5(to_jsonb(w)::text)=$3),false)
    from public.workflow_recipes w where recipe=$1) as original_restored,
 not exists(select 1 from public.workflow_recipe_backups where id=$4::bigint) as backup_rolled_back,
 not exists(select 1 from public.row_changes where txid=$5::xid8) as history_transaction_rolled_back`;

// A refused backup statement has no successful ID/tx receipt and precedes the owner UPDATE. Its
// original-row and backup-count restoration are still checked; no history emission was attempted.
export const BEFORE_OWNER_ROLLBACK_RECEIPT = `select
 (select count(*)=1 and coalesce(bool_and(to_jsonb(w)=$2::jsonb and md5(to_jsonb(w)::text)=$3),false)
    from public.workflow_recipes w where recipe=$1) as original_restored,
 (select count(*)::text from public.workflow_recipe_backups where recipe=$1 and reason=$4)=$5 as backup_count_restored`;

export function admittedAdoptionSource(root, requestPath, name, commit, run = execFileSync, privateInput) {
  if (!privateInput) throw new Error('byte_bound_private_adoption_required');
  const source = admittedSource(root, requestPath, name, commit, run, privateInput);
  const git = args => run('git', ['--no-replace-objects', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 20 }).trim();
  for (const path of [SELF, SQL_OWNER]) {
    git(['ls-files', '--error-unmatch', '--', path]);
    if (git(['status', '--porcelain', '--untracked-files=all', '--', path])) throw new Error('reviewed_adoption_source_is_changed');
    source.files.push({ path, git_blob: git(['rev-parse', `${commit}:${path}`]) });
  }
  return source;
}

/** The returned plan is native-memory DATA. The CLI returns its bounded summary, never a 2 MB row.
 * The existing owner really reads the current row. Its first mutation raises our private sentinel;
 * it receives no made-up update/readback response and never returns a successful application. */
export async function prepareAdoption(input, { source, ask, loadRule } = {}) {
  const request = checkedRequest(input);
  if (!request.reviewed_head || !source?.private_input || typeof loadRule !== 'function' || !source.files?.some(f => f.path === SELF))
    throw new Error('reviewed_private_adoption_source_required');
  const transactionOwner = qualifyTransactionOwner(request.database, ask);
  const inspected = await runCorrection('inspect', request, { source, ask, loadRule });
  const rule = loadRule(request.correction_name);
  const reason = `Reviewed correction ${request.correction_name}; private source ${source.private_input.identity}; rule ${request.rule_sha256}; source commit ${source.commit}; actor ${request.by}; task ${request.task_id}`;
  const guarded = guardedRows(request, ask, rule.recipe);
  const originals = guarded(FULL_ORIGINAL, [rule.recipe, request.task_id, reason]);
  if (originals.length !== 1 || originals[0].row_md5 !== request.reviewed_head.original_row_md5
      || typeof originals[0].row_before_text !== 'string' || !originals[0].row_before_text
      || createHash('md5').update(originals[0].row_before_text).digest('hex') !== originals[0].row_md5
      || typeof originals[0].read_kept_at !== 'string' || !originals[0].read_kept_at
      || !/^1f:[0-9a-f]{64}$/.test(originals[0].claim_signature ?? '')
      || !/^\d+$/.test(originals[0].backup_count ?? ''))
    throw new Error('complete_original_or_actual_claim_missing');
  const original = originals[0];
  let ownerBefore = null, mutation = null, ownerAnswer = null;
  try {
    ownerAnswer = await applyCorrection({ database: request.database, by: request.by, rule,
      source_identity: source.private_input.identity }, { sqlRows: (sql, params) => {
      if (sql === OWNER_READ && ownerBefore === null) {
        const rows = guarded(sql, params);
        if (rows.length === 1) {
          const row = rows[0];
          if (!same(row.definition, original.row_before.definition) || !same(row.input_schema, original.row_before.input_schema)
              || !same(row.source, original.row_before.source) || row.source_is_sql_null !== original.source_is_sql_null
              || row.read_kept_at !== original.read_kept_at) throw new Error('owner_original_changed');
          ownerBefore = row;
        }
        return rows;
      }
      if (!ownerBefore || mutation || !changing(sql)) throw new Error('unexpected_correction_owner_statement');
      if (hash(JSON.parse(params[0])) !== request.reviewed_head.corrected_definition_sha256
          || params.at(-1) !== original.read_kept_at) throw new Error('reviewed_candidate_or_original_token_differs');
      mutation = { sql, params: structuredClone(params) };
      throw Object.assign(new Error('The existing owner stopped before its mutation; no write response was supplied.'), { sentinel: STOP_BEFORE_MUTATION });
    } });
  } catch (error) {
    if (error.sentinel !== STOP_BEFORE_MUTATION) throw error;
  }
  const summary = { protocol: 'reviewed-correction-adoption-with-backup/2', database: request.database,
    actor: request.by, task_id: request.task_id, taken_at: request.taken_at,
    recipe: rule.recipe, correction: request.correction_name,
    source, reviewed_rule_sha256: request.rule_sha256, reviewed_head: request.reviewed_head,
    transaction_owner_qualification: transactionOwner,
    original_read_kept_at: original.read_kept_at, original_row_json_text_sha256: bytesHash(original.row_before_text),
    planned_definition_sha256: inspected.planned_definition_sha256, planned_input_schema_sha256: inspected.planned_input_schema_sha256,
    owner_completed: Boolean(ownerAnswer), owner_stopped_before_mutation: Boolean(mutation),
    mutation_attempted: false, read_only: true, change_needed: Boolean(mutation) };
  if (!mutation) {
    if (ownerAnswer?.changed !== false) throw new Error('owner_preparation_did_not_finish_or_stop');
    return { summary: { ...summary, owner_answer: ownerAnswer }, request, original, mutation: null };
  }
  const schemaParam = mutation.params[5] === null ? mutation.params[6] : mutation.params[5];
  const receiptParams = [rule.recipe, original.row_before_text, mutation.params[0], reason, mutation.params[1], schemaParam, null];
  const statements = [
    { sql: RECIPE_SCOPE_LOCK },
    { sql: REVIEWED_CLAIM_GUARD, params: [request.task_id, request.by, request.taken_at, request.claim_key, rule.recipe, request.reviewed_head.original_row_md5] },
    { sql: BACK_UP_ORIGINAL, params: [rule.recipe, receiptParams[1], reason, request.task_id, request.reviewed_head.original_row_md5, original.read_kept_at, original.claim_signature, mutation.params[0]] },
    mutation,
    { sql: EXACT_RECEIPT, params: receiptParams },
  ];
  return { request, original, mutation, receiptParams, statements,
    summary: { ...summary, planned_source_sha256: hash(JSON.parse(mutation.params[1])), backup_reason: reason,
      application_scope: 'one reviewed recipe; refuse embedding refresh under a recipe-writer lock',
      owner_mutation_sql_sha256: hash(mutation.sql), owner_mutation_params_sha256: hash(mutation.params),
      transaction_statements: statements.map((s, index) => ({ index, sql_sha256: hash(s.sql), params_sha256: hash(s.params ?? []) })) } };
}

const nextAction = 'Read the same canonical recipe, backup, row history and original task. Preserve this operation; do not automatically repeat or reset an application.';
const oneRow = answer => !answer?.error && Array.isArray(answer?.result?.rows) && answer.result.rows.length === 1 ? answer.result.rows[0] : null;

/** apply is always explicit, even for then=rollback. It rereads and prepares on every invocation.
 * No transaction is retried internally. A transport ambiguity remains unknown, not a failed write. */
export async function runAdoption(mode, input, deps, transactionEnd) {
  if (!['inspect', 'apply'].includes(mode) || (mode === 'inspect' ? transactionEnd !== undefined : !['commit', 'rollback'].includes(transactionEnd)))
    throw new Error('explicit_inspect_or_apply_and_transaction_end_required');
  const plan = await prepareAdoption(input, deps);
  if (mode === 'inspect' || !plan.mutation) return { ...plan.summary, mode, confirmed: true,
    outcome: plan.mutation ? 'prepared_read_only' : 'verified_already_current' };
  const base = { ...plan.summary, mode, read_only: false, mutation_attempted: true, transaction_end_requested: transactionEnd,
    native_transaction_policy: 'commit-with-rollback-on-first-error', terminal_refusal_required: transactionEnd === 'rollback' };
  const sentStatements = transactionEnd === 'rollback' ? [...plan.statements, TERMINAL_ROLLBACK] : plan.statements;
  let response;
  try { response = deps.ask({ database: plan.request.database, statements: sentStatements, then: 'commit' }); }
  catch (error) {
    if (error.code === 'direct_owner_refused_before_send') return { ...base, confirmed: false,
      mutation_attempted: false, owner_mutation_reached: false, outcome: 'refused_before_owner_mutation',
      error: 'The exact reviewed direct SQL owner changed before this application was sent.', next_action: nextAction };
    return { ...base, confirmed: false, outcome: 'outcome_unknown', error: boundedAdoptionFailure(error), next_action: nextAction };
  }
  if (deps.ask.direct_owner && response?.exit === 3 && /^not held:/i.test(response.error ?? ''))
    return { ...base, confirmed: false, mutation_attempted: false, owner_mutation_reached: false,
      outcome: 'refused_before_owner_mutation', error: 'The direct SQL owner no longer holds the local connection; no request was forwarded.', next_action: nextAction };
  const statements = response?.result?.statements;
  const errorAt = Array.isArray(statements) ? statements.findIndex(s => s.error) : -1;
  const stoppedRefusal = response?.error && errorAt >= 0 && statements.length === errorAt + 1
    && statements.every((s, i) => s.statement === i);
  const terminalRollback = transactionEnd === 'rollback' && stoppedRefusal && errorAt === 5
    && /division by zero/i.test(statements[5].error ?? '');
  if (stoppedRefusal && !terminalRollback) {
    const refused = { ...base, confirmed: false,
      statements: boundedSqlStatements(statements), next_action: nextAction };
    if (errorAt <= 1) return { ...refused, outcome: 'refused_before_owner_mutation', owner_mutation_reached: false };
    const backup = statements[2]?.rows?.[0];
    if (errorAt > 2 && (backup?.verified_backup !== 1 || !/^\d+$/.test(backup.backup_id ?? '') || !/^\d+$/.test(backup.transaction_id ?? '')))
      return { ...refused, outcome: 'outcome_unknown', error: 'The refusal has no complete prior backup and transaction receipt.' };
    try {
      const restored = oneRow(deps.ask({ database: plan.request.database,
        sql: errorAt === 2 ? BEFORE_OWNER_ROLLBACK_RECEIPT : REFUSED_ROLLBACK_RECEIPT,
        params: [plan.summary.recipe, plan.original.row_before_text, plan.request.reviewed_head.original_row_md5,
          ...(errorAt === 2 ? [plan.summary.backup_reason, plan.original.backup_count] : [backup.backup_id, backup.transaction_id])] }));
      if (!restored || restored.original_restored !== true || (errorAt === 2 ? restored.backup_count_restored !== true
          : restored.backup_rolled_back !== true || restored.history_transaction_rolled_back !== true))
        throw new Error('The refused application exact original, backup or history restoration was not confirmed.');
      return { ...refused, outcome: 'refused_rolled_back', owner_mutation_reached: errorAt > 2,
        ...(errorAt > 2 ? { attempted_transaction_id: backup.transaction_id, attempted_backup_id: backup.backup_id } : { owner_history_not_attempted: true }),
        after_rollback: restored };
    } catch (error) { return { ...refused, outcome: 'rolled_back_readback_failed', error: boundedAdoptionFailure(error) }; }
  }
  const last = statements?.[4]?.rows?.[0];
  const valid = Array.isArray(statements) && (transactionEnd === 'rollback' ? terminalRollback : !response?.error && statements.length === 5)
    && statements.slice(0, 5).every((s, i) => s.statement === i && !s.error && Array.isArray(s.rows) && s.rows.length === (i === 0 ? 0 : 1))
    && statements[1].rows[0].verified_claim === 1 && statements[2].rows[0].verified_backup === 1
    && statements[3].rows[0].recipe === plan.summary.recipe
    && last?.verified_exact_receipt === 1 && last.backup_id === statements[2].rows[0].backup_id
    && last.transaction_id === statements[2].rows[0].transaction_id
    && /^\d+$/.test(last.backup_id ?? '') && /^\d+$/.test(last.history_position ?? '')
    && /^\d+$/.test(last.transaction_id ?? '') && last.history_transaction_id === last.transaction_id
    && (response.result.then === undefined || response.result.then === 'commit');
  if (!valid) return { ...base, confirmed: false, outcome: 'outcome_unknown', error: 'The SQL owner did not return the complete exact transaction receipt.', next_action: nextAction };
  try {
    if (transactionEnd === 'rollback') {
      const restored = oneRow(deps.ask({ database: plan.request.database, sql: ROLLBACK_RECEIPT,
        params: [plan.summary.recipe, plan.original.row_before_text, plan.request.reviewed_head.original_row_md5, last.backup_id, last.history_position] }));
      if (!restored || restored.original_restored !== true || restored.backup_rolled_back !== true || restored.history_rolled_back !== true)
        throw new Error('The application was rolled back, but exact original restoration was not confirmed.');
      return { ...base, confirmed: true, outcome: 'verified_rolled_back', transaction_receipt: last, after_rollback: restored };
    }
    // After a confirmed commit, a released claim cannot forbid reading the committed effect.
    const after = oneRow(deps.ask({ database: plan.request.database, sql: EXACT_RECEIPT,
      params: [...plan.receiptParams.slice(0, 6), last.transaction_id] }));
    if (!after || after.verified_exact_receipt !== 1 || after.backup_id !== last.backup_id || after.history_position !== last.history_position
        || after.transaction_id !== last.transaction_id || after.history_transaction_id !== last.transaction_id
        || after.row_md5 !== last.row_md5 || after.read_kept_at !== last.read_kept_at) throw new Error('The committed correction exact readback differs or is unavailable.');
    return { ...base, confirmed: true, outcome: 'verified_committed', transaction_receipt: last, independent_readback: after };
  } catch (error) { return { ...base, confirmed: false,
    outcome: transactionEnd === 'commit' ? 'committed_readback_failed' : 'rolled_back_readback_failed',
    transaction_receipt: last, error: boundedAdoptionFailure(error), next_action: nextAction }; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, requestFlag, requestPath, commitFlag, commit, ...tail] = process.argv.slice(2);
    const transactionEnd = mode === 'apply' && tail.length === 2 && tail[0] === '--then' ? tail[1] : undefined;
    if (requestFlag !== '--request' || commitFlag !== '--source-commit' || (mode === 'inspect' ? tail.length !== 0 : transactionEnd === undefined))
      throw new Error('Use inspect --request COMMITTED_REQUEST --source-commit EXACT_SHA, or explicit apply with --then rollback|commit.');
    const payload = await readReviewedPayload(requestInSource(ROOT, requestPath, commit), ROOT);
    const source = admittedAdoptionSource(ROOT, requestPath, payload.request.correction_name, commit, execFileSync, payload.private_input);
    const result = await runAdoption(mode, payload.request, { source, ask: nativeAdoptionAsk(), loadRule: payload.loadRule }, transactionEnd);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.confirmed) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: boundedAdoptionFailure(error), mutation_not_confirmed: true, next_action: nextAction }) + '\n');
    process.exitCode = 1;
  }
}
