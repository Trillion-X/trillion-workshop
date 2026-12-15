// Runs the existing reviewed correction owner through this computer's existing SQL reader.
// Inspection reads only. Applying is an explicit operation and keeps the owner's whole-row CAS.
// Each owner statement shares a transaction with a locked, current task claim and actor heartbeat.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyCorrection, correctedDefinition, correctedInputSchema, correction, hash } from './correct-checks-read-bindings.mjs';
import { sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FIELDS = ['database', 'by', 'task_id', 'taken_at', 'claim_key', 'correction_name', 'rule_sha256', 'step_hashes'];
const SHA = /^[0-9a-f]{64}$/;
const DATABASE = /^[a-z_][a-z0-9_]{0,62}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const word = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\0\r\n]/.test(value);

/** This computer's own settings (the file the wf program names; WF_CONFIG overrides): the pursuit this account works for and the
 *  database that keeps its runs, where the map of where each kind lives is read from. A shared tool names no database. */
export function computerSettings(home = userInfo().homedir, env = process.env) {
  const path = (env.WF_CONFIG ?? '~/.local/bin/wf.json').replace(/^~(?=\/|$)/, home);
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('computer_settings_unreadable'); }
}

/** The writable database the account's own where_each_kind_lives row for kind workflows names for workflow_recipes: the account's
 *  runs database when the map lists it, else the one database the map lists. */
export function accountDatabase(ask, settings) {
  const { pursuit, runs_database: start } = settings ?? {};
  if (!word(pursuit, 200) || !DATABASE.test(start ?? '')) throw new Error('computer_settings_name_no_pursuit_and_runs_database');
  const answer = ask({ database: start, sql: 'select sources from public.where_each_kind_lives where pursuit=$1 and kind=$2', params: [pursuit, 'workflows'] });
  const rows = answer?.result?.rows;
  const homes = [...new Set((Array.isArray(rows?.[0]?.sources) ? rows[0].sources : []).filter(one => one?.table === 'workflow_recipes' && one.writes === true && DATABASE.test(one.database ?? '')).map(one => one.database))];
  // The map may list the workflow home of each pursuit the account serves; this account's workflows are where its runs are kept.
  const home = homes.includes(start) ? start : homes.length === 1 ? homes[0] : null;
  if (answer?.error || rows?.length !== 1 || !home) throw new Error('workflows_map_names_no_single_writable_database');
  return home;
}

export function checkedRequest(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => !FIELDS.includes(key))) throw new Error('Only the reviewed correction, database and actual current task claim are accepted.');
  if (value.database !== undefined && !DATABASE.test(value.database)) throw new Error('existing_database_required');
  if (!word(value.by, 200) || !word(value.task_id, 200) || !value.task_id.startsWith('record:calendar-task:')) throw new Error('actual_actor_and_original_task_required');
  if (!word(value.taken_at, 100) || !Number.isFinite(Date.parse(value.taken_at)) || !word(value.claim_key, 500)) throw new Error('exact_current_claim_required');
  if (!/^[a-z0-9-]+$/.test(value.correction_name ?? '') || !SHA.test(value.rule_sha256 ?? '')) throw new Error('reviewed_correction_identity_required');
  if (!Array.isArray(value.step_hashes) || !value.step_hashes.length || value.step_hashes.some(row => !word(row.step, 200) || !SHA.test(row.original) || !SHA.test(row.corrected))) throw new Error('reviewed_step_hashes_required');
  return value;
}

// The reader's explicit transaction stops at this statement and rolls back when no exact live claim exists.
// Row locks last through the unchanged owner's statement, so a concurrent release cannot pass between them.
export const CLAIM_GUARD = `with held_task as materialized (
  select id,status,taken_by,taken_at,details from public.calendar_tasks where id=$1 for update
), held_actor as materialized (
  select id,live from public.users where id=$2 and exists(select 1 from held_task) for share
), held_recipe as materialized (
  select recipe from public.workflow_recipes where recipe=$5 and exists(select 1 from held_actor) for update
), decision as materialized (
  select clock_timestamp() as decided_at from held_recipe
), current_claim as (
  select 1 from held_task t join held_actor a on a.id=t.taken_by cross join decision d
  where t.status='In progress' and t.taken_by=$2 and t.taken_at=$3
    and t.details->'take_request'->>'key'=$4
    and t.details->'take_request'->>'taken_at'=$3
    and a.live->>'how'='heartbeat'
    and (a.live->>'seen_at')::timestamptz <= d.decided_at
    and (a.live->>'minutes')::numeric > 0
    and (a.live->>'seen_at')::timestamptz + (a.live->>'minutes')::numeric * interval '1 minute' > d.decided_at
) select 1/count(*)::integer as verified_claim from current_claim`;

export function guardedRows(request, ask, recipe) {
  return (sql, params = []) => {
    const result = ask({ database: request.database, statements: [
      { sql: CLAIM_GUARD, params: [request.task_id, request.by, request.taken_at, request.claim_key, recipe] },
      { sql, params },
    ], then: 'commit' });
    const statements = result?.result?.statements;
    if (result?.error && statements?.length === 1 && statements[0].statement === 0 && /division by zero/i.test(statements[0].error ?? '')) {
      throw Object.assign(new Error('The actual database refused the current task claim before the correction owner statement.'), { code: 'current_claim_refused' });
    }
    if (result?.error && Array.isArray(statements) && statements.some(one => one.error)) throw Object.assign(new Error('The SQL owner refused a statement and rolled back its explicit transaction.'), { code: 'sql_owner_refused' });
    if (result?.error || !Array.isArray(statements) || statements.length !== 2 || statements.some(one => one.error)
      || statements[0].rows?.length !== 1 || statements[0].rows[0].verified_claim !== 1 || !Array.isArray(statements[1].rows)) {
      throw Object.assign(new Error('The SQL owner did not confirm the current claim and correction statement. Inspect the same task and recipe before retrying.'), { code: 'sql_owner_outcome_unknown' });
    }
    return statements[1].rows;
  };
}

/** The commit an installed Workshop tree was laid out from: the record the installer keeps beside it (installed/workshop/records/<tree>.json,
 *  its source_commit, which the installer only takes from origin's main line). The reviewed source is judged by this and by the tree's own
 *  bytes, never by the HEAD, index or working tree of the shared checkout, which changes no run (Brian, Dec 8 and Dec 9 2026). */
export function installedCommit(root, read = readFileSync) {
  let record;
  try { record = JSON.parse(read(join(dirname(root), 'records', `${basename(root)}.json`), 'utf8')); } catch { throw new Error('root_is_not_an_installed_workshop_tree'); }
  if (!COMMIT.test(record?.source_commit ?? '')) throw new Error('installed_tree_names_no_source_commit');
  return record.source_commit;
}

/** The git blob id of bytes (git's own object name for a file), so an installed file can be named the way the reviewed commit names it. */
export const blobId = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

export function admittedSource(root, requestPath, name, expectedCommit, read = readFileSync) {
  if (!COMMIT.test(expectedCommit ?? '')) throw new Error('exact_reviewed_source_commit_required');
  const path = relative(root, resolve(root, requestPath));
  if (!path || path.startsWith('..') || isAbsolute(path) || !path.startsWith('tools/workflows/')) throw new Error('request_must_be_in_reviewed_workflow_source');
  if (installedCommit(root, read) !== expectedCommit) throw new Error('source_commit_differs');
  const files = [path, `tools/workflows/corrections/${name}.json`, 'tools/workflows/do-work/correct-a-stored-step-on-this-computer.mjs',
    'tools/workflows/do-work/correct-checks-read-bindings.mjs', 'tools/run-sql-in-my-database/do-work/sql-reader.mjs', 'tools/run-sql-in-my-database/read-data/sql-here.json'];
  return { commit: expectedCommit, files: files.map(file => {
    let bytes;
    try { bytes = read(join(root, file)); } catch { throw new Error('reviewed_source_file_missing_in_installed_tree'); }
    return { path: file, git_blob: blobId(bytes) };
  }) };
}

export function requestInSource(root, requestPath, expectedCommit, read = readFileSync) {
  if (!COMMIT.test(expectedCommit ?? '')) throw new Error('exact_reviewed_source_commit_required');
  const path = relative(root, resolve(root, requestPath));
  if (!/^tools\/workflows\/checks\/requests\/[a-z0-9-]+\.request\.json$/.test(path)) throw new Error('request_must_be_a_reviewed_correction_request');
  if (installedCommit(root, read) !== expectedCommit) throw new Error('source_commit_differs');
  try { read(join(root, path)); } catch { throw new Error('reviewed_request_missing_in_installed_tree'); }
  return join(root, path);
}

const ownerRow = (sqlRows, recipe) => {
  const rows = sqlRows('select recipe,definition,input_schema,source,source is null as source_is_sql_null from public.workflow_recipes where recipe=$1', [recipe]);
  if (rows.length !== 1) throw new Error('original_recipe_missing');
  return rows[0];
};

export async function runCorrection(mode, input, { source, ask, loadRule = correction, settings = computerSettings } = {}) {
  if (!['inspect', 'apply'].includes(mode)) throw new Error('explicit_inspect_or_apply_required');
  const named = checkedRequest(input);
  const request = { ...named, database: named.database ?? accountDatabase(ask, settings()) };
  if (!source || !COMMIT.test(source.commit ?? '') || !Array.isArray(source.files)) throw new Error('native_reviewed_source_admission_required');
  const rule = loadRule(request.correction_name);
  const { name, ...rawRule } = rule;
  if (name !== request.correction_name || hash(rawRule) !== request.rule_sha256) throw new Error('reviewed_rule_differs');
  const steps = (rule.steps ?? [rule]).map((row, index) => {
    // Keep additions and removals in order. The full rule hash above also binds the enclosing workflow.
    if (Array.isArray(row.edges_changed)) return {
      step: `edges:${index}`,
      original: hash(row.edges_changed.map(edge => edge.before ?? null)),
      corrected: hash(row.edges_changed.map(edge => edge.after ?? null)),
    };
    return { step: row.step, original: row.original_step_sha256, corrected: row.corrected_step_sha256 };
  });
  if (hash(steps) !== hash(request.step_hashes)) throw new Error('reviewed_steps_differ');
  const guarded = guardedRows(request, ask, rule.recipe);
  const base = { protocol: 'native-reviewed-workflow-correction/1', mode, database: request.database, actor: request.by,
    task_id: request.task_id, taken_at: request.taken_at, claim_key: request.claim_key, source, correction: name, recipe: rule.recipe,
    reviewed_rule_sha256: request.rule_sha256, step_hashes: steps };
  const snapshot = row => row ? { before_definition_sha256: hash(row.definition), before_input_schema_sha256: hash(row.input_schema),
    before_source_sha256: hash({ is_sql_null: row.source_is_sql_null, value: row.source }) } : {};
  if (mode === 'inspect') {
    const before = ownerRow(guarded, rule.recipe);
    const fixed = correctedDefinition(before.definition, rule);
    const schema = correctedInputSchema(before.input_schema, rule);
    return { ...base, ...snapshot(before), planned_definition_sha256: hash(fixed.definition), planned_input_schema_sha256: hash(schema.input_schema),
      change_needed: fixed.changed || schema.changed, mutation_attempted: false, read_only: true };
  }
  // Apply has no preliminary recipe snapshot. Its one authoritative baseline is the existing owner's fresh read.
  let before = null, current = null, writeState = 'not_attempted', mutationAttempted = false;
  const rows = (sql, params) => {
    const changing = /^\s*(update public\.workflow_recipes\b|with named as\b)/i.test(sql);
    if (changing) { mutationAttempted = true; writeState = 'unknown'; }
    try {
      let found;
      if (!changing && writeState === 'committed') {
        // A later claim release cannot forbid reading back a committed effect. This path receives only the owner's SELECT.
        if (!/^select recipe,definition,input_schema,source from public\.workflow_recipes where recipe=\$1$/.test(sql)) throw new Error('unexpected_owner_readback_statement');
        const response = ask({ database: request.database, sql, params });
        if (response?.error || !Array.isArray(response?.result?.rows)) throw new Error('committed_owner_readback_unavailable');
        found = response.result.rows;
      } else found = guarded(sql, params);
      if (changing) writeState = found.length === 1 ? 'committed' : 'not_written';
      else if (found.length === 1 && found[0].definition) { before ??= found[0]; current = found[0]; }
      return found;
    } catch (error) {
      if (changing && ['current_claim_refused', 'sql_owner_refused'].includes(error.code)) writeState = 'not_written';
      throw error;
    }
  };
  try {
    // All mutation SQL, source/schema preservation, full-row CAS and verification remain the unchanged owner's.
    const applied = await applyCorrection({ database: request.database, by: request.by, rule }, { sqlRows: rows });
    return { ...base, ...snapshot(before), mutation_attempted: mutationAttempted, confirmed: true,
      outcome: applied.changed ? 'verified_committed' : 'verified_already_current', applied, read_back: true,
      after_definition_sha256: hash(current.definition), after_input_schema_sha256: hash(current.input_schema),
      after_source_sha256: hash({ is_sql_null: applied.changed ? false : before.source_is_sql_null, value: current.source }) };
  } catch (error) {
    return { ...base, ...snapshot(before), mutation_attempted: mutationAttempted, confirmed: false,
      outcome: writeState === 'committed' ? 'committed_readback_failed' : writeState === 'unknown' ? 'outcome_unknown' : 'refused_before_write',
      error: String(error.message).slice(0, 1000),
      next_action: 'Read the same current canonical recipe and original task to reconcile the effect; do not reset or automatically repeat the apply.' };
  }
}

export function nativeAsk(run = execFileSync, readerOf = sqlReader) {
  const reader = readerOf();
  if (!reader) throw new Error('The existing SQL owner has no configured local reader on this computer.');
  return request => {
    let output, failed = null;
    try { output = run(reader[0], reader.slice(1), { input: JSON.stringify(request) + '\n', encoding: 'utf8', maxBuffer: 1 << 28, timeout: 120000, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) {
      // The SQL owner returns a structured statement refusal on stdout even when its exit code is nonzero.
      // Preserve that evidence; an empty/invalid transport reply never becomes a proved claim refusal.
      output = String(error.stdout ?? ''); failed = error;
    }
    let result;
    try { result = JSON.parse(output.slice(output.indexOf('{'))); } catch { throw Object.assign(new Error('The configured SQL reader returned no complete JSON result; inspect the original task and recipe before retrying.'), { code: 'reader_outcome_unknown' }); }
    if (failed) {
      const refused = failed.status === 1 && !failed.signal && !failed.code && result?.error && result?.result?.statements?.some(one => one.error);
      if (!refused) throw Object.assign(new Error('The SQL reader ended abnormally; its printed result does not confirm the outcome. Inspect the current recipe and task.'), {
        code: 'reader_outcome_unknown', native_exit: { status: failed.status ?? null, signal: failed.signal ?? null, code: failed.code ?? null },
        structured_error_evidence: Boolean(result?.error) });
    }
    return result;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, requestFlag, requestPath, commitFlag, sourceCommit, ...extra] = process.argv.slice(2);
    if (!['inspect', 'apply'].includes(mode) || requestFlag !== '--request' || commitFlag !== '--source-commit' || extra.length) throw new Error('Use explicit inspect or apply, --request a reviewed source JSON file, and --source-commit the exact reviewed commit.');
    const path = requestInSource(ROOT, requestPath, sourceCommit);
    const raw = readFileSync(path, 'utf8');
    if (Buffer.byteLength(raw) > 16384) throw new Error('correction_request_is_too_large');
    const input = checkedRequest(JSON.parse(raw));
    const source = admittedSource(ROOT, requestPath, input.correction_name, sourceCommit);
    const result = await runCorrection(mode, input, { source, ask: nativeAsk() });
    process.stdout.write(JSON.stringify(result) + '\n');
    if (mode === 'apply' && result.confirmed !== true) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: String(error.message).slice(0, 1500), next_action: 'Inspect the same current task and canonical recipe before retrying an apply.' }) + '\n');
    process.exitCode = 1;
  }
}
