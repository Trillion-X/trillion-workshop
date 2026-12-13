// Runs the existing reviewed correction owner through this computer's existing SQL reader.
// Inspection reads only. Applying is an explicit operation and keeps the owner's whole-row CAS.
// Each owner statement shares a transaction with a locked, current task claim and actor heartbeat.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyCorrection, correctedDefinition, correctedInputSchema, correction, hash } from './correct-checks-read-bindings.mjs';
import { sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';

export const DARWIN_PRIVATE_ACL_SWIFT = String.raw`import Darwin

func inspectInheritedDescriptor() -> Int32 {
    let fd: Int32 = 3
    guard let security = filesec_init() else { return 70 }
    defer { filesec_free(security) }

    var snapshot = stat()
    guard fstatx_np(fd, &snapshot, security) == 0 else { return 70 }

    var owner: uid_t = 0
    var group: gid_t = 0
    var mode: mode_t = 0
    guard filesec_get_property(security, FILESEC_OWNER, &owner) == 0,
          filesec_get_property(security, FILESEC_GROUP, &group) == 0,
          filesec_get_property(security, FILESEC_MODE, &mode) == 0,
          owner == snapshot.st_uid,
          group == snapshot.st_gid,
          mode == snapshot.st_mode else { return 70 }

    var present: CInt = -1
    guard filesec_query_property(security, FILESEC_ACL, &present) == 0 else { return 70 }
    return present == 0 ? 0 : 65
}

let result = inspectInheritedDescriptor()
if result == 0 {
    print("private-acl-absent")
} else if result == 65 {
    fputs("private_correction_acl_present\n", stderr)
} else {
    fputs("private_correction_acl_inspection_failed\n", stderr)
}
exit(result)
`;

/** Call only for the Darwin ACL portion of existing descriptor admission.
 * The callback is an internal test seam, never a tool/request input. The default
 * always invokes the fixed OS interpreter with this exact fixed source on stdin.
 * A successful check is not a substitute for the caller's uid/mode/size/hash checks.
 */
export function requireNoDarwinAcl(fd, run = execFileSync) {
  if (!Number.isSafeInteger(fd) || fd < 0)
    throw new Error('private_correction_open_descriptor_required');
  let output;
  try {
    output = run('/usr/bin/swift', ['-'], {
      input: DARWIN_PRIVATE_ACL_SWIFT,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe', fd],
      timeout: 15000,
      killSignal: 'SIGKILL',
      maxBuffer: 4096,
    });
  } catch (error) {
    throw new Error(error?.status === 65
      ? 'private_correction_acl_present'
      : 'private_correction_acl_inspection_failed');
  }
  if (output !== 'private-acl-absent\n')
    throw new Error('private_correction_acl_inspection_failed');
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FIELDS = ['database', 'by', 'task_id', 'taken_at', 'claim_key', 'correction_name', 'rule_sha256', 'step_hashes', 'part_hashes', 'reviewed_head'];
const SHA = /^[0-9a-f]{64}$/;
const MD5 = /^[0-9a-f]{32}$/;
const IDENTITY = /^1f:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const word = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\0\r\n]/.test(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const admittedRequests = new WeakMap();

// These are witnesses of the existing owner's exact DATA parts, not a second interpreter of its operations.
export const reviewedPartHashes = rule => rule.steps === undefined ? [hash(rule)]
  : [...rule.steps.map(part => hash(part)), ...(rule.input_schema === undefined ? [] : [hash(rule.input_schema)])];

export function checkedRequest(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => !FIELDS.includes(key))) throw new Error('Only the reviewed correction, database and actual current task claim are accepted.');
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value.database ?? '')) throw new Error('existing_database_required');
  if (!word(value.by, 200) || !word(value.task_id, 200) || !value.task_id.startsWith('record:calendar-task:')) throw new Error('actual_actor_and_original_task_required');
  if (!word(value.taken_at, 100) || !Number.isFinite(Date.parse(value.taken_at)) || !word(value.claim_key, 500)) throw new Error('exact_current_claim_required');
  if (!/^[a-z0-9-]+$/.test(value.correction_name ?? '') || !SHA.test(value.rule_sha256 ?? '')) throw new Error('reviewed_correction_identity_required');
  if (Object.hasOwn(value, 'step_hashes') === Object.hasOwn(value, 'part_hashes')) throw new Error('one_reviewed_part_witness_required');
  if (Object.hasOwn(value, 'step_hashes') && (!Array.isArray(value.step_hashes) || !value.step_hashes.length || value.step_hashes.some(row => !word(row?.step, 200) || !SHA.test(row?.original) || !SHA.test(row?.corrected)))) throw new Error('reviewed_step_hashes_required');
  if (Object.hasOwn(value, 'part_hashes') && (!Array.isArray(value.part_hashes) || !value.part_hashes.length || value.part_hashes.some(part => !SHA.test(part)))) throw new Error('reviewed_part_hashes_required');
  if (Object.hasOwn(value, 'reviewed_head')) {
    const head = value.reviewed_head;
    if (!object(head) || Object.keys(head).length !== 2 || !MD5.test(head.original_row_md5 ?? '') || !SHA.test(head.corrected_definition_sha256 ?? '')) throw new Error('exact_reviewed_recipe_head_required');
  }
  if (Object.hasOwn(value, 'part_hashes') && !value.reviewed_head) throw new Error('exact_reviewed_recipe_head_required');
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

export const REVIEWED_CLAIM_GUARD = CLAIM_GUARD.replace(
  'select recipe from public.workflow_recipes where recipe=$5 and exists(select 1 from held_actor) for update',
  'select recipe from public.workflow_recipes r where recipe=$5 and md5(to_jsonb(r)::text)=$6 and exists(select 1 from held_actor) for update');

export function guardedRows(request, ask, recipe) {
  return (sql, params = []) => {
    const result = ask({ database: request.database, statements: [
      { sql: request.reviewed_head ? REVIEWED_CLAIM_GUARD : CLAIM_GUARD,
        params: [request.task_id, request.by, request.taken_at, request.claim_key, recipe, ...(request.reviewed_head ? [request.reviewed_head.original_row_md5] : [])] },
      { sql, params },
    ], then: 'commit' });
    const statements = result?.result?.statements;
    if (result?.error && statements?.length === 1 && statements[0].statement === 0 && /division by zero/i.test(statements[0].error ?? '')) {
      throw Object.assign(new Error('The actual database refused the current task claim or reviewed recipe head before the correction owner statement.'), { code: 'current_claim_refused' });
    }
    if (result?.error && Array.isArray(statements) && statements.some(one => one.error)) throw Object.assign(new Error('The SQL owner refused a statement and rolled back its explicit transaction.'), { code: 'sql_owner_refused' });
    if (result?.error || !Array.isArray(statements) || statements.length !== 2 || statements.some(one => one.error)
      || statements[0].rows?.length !== 1 || statements[0].rows[0].verified_claim !== 1 || !Array.isArray(statements[1].rows)) {
      throw Object.assign(new Error('The SQL owner did not confirm the current claim and correction statement. Inspect the same task and recipe before retrying.'), { code: 'sql_owner_outcome_unknown' });
    }
    return statements[1].rows;
  };
}

export function admittedSource(root, requestPath, name, expectedCommit, run = execFileSync, privateInput = null) {
  if (!COMMIT.test(expectedCommit ?? '')) throw new Error('exact_reviewed_source_commit_required');
  const path = relative(root, resolve(root, requestPath));
  if (!path || path.startsWith('..') || isAbsolute(path) || !path.startsWith('tools/workflows/')) throw new Error('request_must_be_in_reviewed_workflow_source');
  const git = args => run('git', ['--no-replace-objects', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 20 }).trim();
  if (git(['rev-parse', 'HEAD']) !== expectedCommit) throw new Error('source_commit_differs');
  if (privateInput !== null && (!object(privateInput) || !word(privateInput.path, 4096) || !isAbsolute(privateInput.path) || !IDENTITY.test(privateInput.identity ?? '') || !Number.isSafeInteger(privateInput.bytes) || privateInput.bytes < 1)) throw new Error('verified_private_correction_required');
  const files = [path, ...(privateInput ? [] : [`tools/workflows/corrections/${name}.json`]), 'tools/workflows/do-work/correct-a-stored-step-on-this-computer.mjs',
    'tools/workflows/do-work/correct-checks-read-bindings.mjs', 'tools/run-sql-in-my-database/do-work/sql-reader.mjs', 'tools/run-sql-in-my-database/read-data/sql-here.json'];
  if (privateInput) files.push('tools/content-identity/read-data/identity.mjs', 'tools/content-identity/read-data/blake3.mjs', 'package.json', 'package-lock.json');
  git(['ls-files', '--error-unmatch', '--', ...files]);
  if (git(['status', '--porcelain', '--untracked-files=all', '--', ...files])) throw new Error('reviewed_source_is_changed');
  return { commit: expectedCommit, files: files.map(file => ({ path: file, git_blob: git(['rev-parse', `${expectedCommit}:${file}`]) })), ...(privateInput ? { private_input: privateInput } : {}) };
}

export function requestInSource(root, requestPath, expectedCommit, run = execFileSync) {
  if (!COMMIT.test(expectedCommit ?? '')) throw new Error('exact_reviewed_source_commit_required');
  const path = relative(root, resolve(root, requestPath));
  if (!/^tools\/workflows\/checks\/requests\/[a-z0-9-]+\.request\.json$/.test(path)) throw new Error('request_must_be_a_reviewed_correction_request');
  const git = args => run('git', ['--no-replace-objects', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 20 }).trim();
  if (git(['rev-parse', 'HEAD']) !== expectedCommit) throw new Error('source_commit_differs');
  git(['ls-files', '--error-unmatch', '--', path]);
  if (git(['status', '--porcelain', '--untracked-files=all', '--', path])) throw new Error('reviewed_request_is_changed');
  // A clean tracked symlink still points at mutable, unreviewed bytes. Read the exact
  // regular-file blob from the reviewed commit; never reopen its checkout path.
  const entries = git(['ls-tree', '-z', expectedCommit, '--', path]).split('\0').filter(Boolean);
  const entry = entries.length === 1 && /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(entries[0]);
  if (!entry || entry[3] !== path) throw new Error('reviewed_request_must_be_a_regular_git_blob');
  const size = Number(git(['cat-file', '-s', entry[2]]));
  if (!Number.isSafeInteger(size) || size < 1 || size > 16384) throw new Error('correction_request_is_too_large');
  const raw = Buffer.from(run('git', ['--no-replace-objects', '-C', root, 'cat-file', 'blob', entry[2]], { maxBuffer: 16385 }));
  const blob = createHash('sha1').update(Buffer.from(`blob ${raw.length}\0`)).update(raw).digest('hex');
  if (raw.length !== size || blob !== entry[2]) throw new Error('reviewed_request_blob_differs');
  const admitted = Object.freeze({ path: join(root, path), commit: expectedCommit, git_blob: blob, bytes: size });
  admittedRequests.set(admitted, { root: realpathSync(root), raw });
  return admitted;
}

/** A committed request can name exact private DATA instead of publishing the person's claim and correction bytes.
 * Its reference stays in reviewed source; the existing content-identity owner verifies the complete private file before
 * parsing it. The file supplies no program, SQL reader, source commit or alternative correction implementation. */
export async function readReviewedPayload(admitted, root) {
  const kept = admittedRequests.get(admitted);
  if (!kept || kept.root !== realpathSync(root)) throw new Error('reviewed_request_blob_admission_required');
  const raw = kept.raw;
  const given = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  if (!object(given) || !Object.hasOwn(given, 'private_input')) return { request: checkedRequest(given), private_input: null };
  const ref = given.private_input;
  if (Object.keys(given).length !== 1 || !object(ref) || Object.keys(ref).length !== 2 || !word(ref.path, 4096) || !isAbsolute(ref.path) || !IDENTITY.test(ref.identity ?? '')) throw new Error('committed_private_reference_required');
  const actualPath = realpathSync(ref.path);
  const within = relative(realpathSync(root), actualPath);
  if (!(within === '..' || within.startsWith('..' + sep) || isAbsolute(within))) throw new Error('private_correction_must_stay_outside_source_checkout');
  // The committed reference exposes this pathname. Check the opened file itself before
  // reading any private bytes, and use that same descriptor for the bounded read.
  const fd = openSync(actualPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let facts, bytes;
  try {
    facts = fstatSync(fd);
    if (!facts.isFile() || facts.size < 1 || facts.size > 1048576) throw new Error('private_correction_size_refused');
    if (typeof process.getuid === 'function' && (facts.uid !== process.getuid() || (facts.mode & 0o077) !== 0))
      throw new Error('private_correction_requires_current_owner_and_owner_only_mode');
    if (process.platform === 'darwin') requireNoDarwinAcl(fd);
    const buffer = Buffer.alloc(facts.size + 1);
    let used = 0, count;
    while (used < buffer.length && (count = readSync(fd, buffer, used, buffer.length - used, null)) > 0) used += count;
    bytes = buffer.subarray(0, used);
  } finally { closeSync(fd); }
  // Legacy public requests return above and retain their dependency-free entry path.
  const { makeHashCodeHexFromBytes } = await import('../../content-identity/read-data/identity.mjs');
  if (bytes.length !== facts.size || makeHashCodeHexFromBytes(bytes) !== ref.identity) throw new Error('private_correction_identity_differs');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let payload;
  try { payload = JSON.parse(text); }
  catch { throw new Error('private_correction_payload_is_not_valid_json'); }
  if (!object(payload) || Object.keys(payload).length !== 2 || !Object.hasOwn(payload, 'request') || !Object.hasOwn(payload, 'correction') || !object(payload.correction)) throw new Error('private_correction_payload_required');
  const request = checkedRequest(payload.request);
  if (!request.reviewed_head) throw new Error('exact_reviewed_recipe_head_required');
  if (payload.correction.name !== undefined && payload.correction.name !== request.correction_name) throw new Error('reviewed_rule_differs');
  const rule = { ...payload.correction, name: request.correction_name };
  const { name, ...rawRule } = rule;
  if (hash(rawRule) !== request.rule_sha256) throw new Error('reviewed_rule_differs');
  return { request, private_input: { path: actualPath, identity: ref.identity, bytes: bytes.length,
    file_owner_uid: facts.uid, file_mode: (facts.mode & 0o777).toString(8) }, loadRule: asked => {
    if (asked !== name) throw new Error('reviewed_rule_differs');
    return structuredClone(rule);
  } };
}

const ownerRow = (sqlRows, recipe) => {
  const rows = sqlRows('select recipe,definition,input_schema,source,source is null as source_is_sql_null from public.workflow_recipes where recipe=$1', [recipe]);
  if (rows.length !== 1) throw new Error('original_recipe_missing');
  return rows[0];
};

export async function runCorrection(mode, input, { source, ask, loadRule = correction } = {}) {
  if (!['inspect', 'apply'].includes(mode)) throw new Error('explicit_inspect_or_apply_required');
  const request = checkedRequest(input);
  if (!source || !COMMIT.test(source.commit ?? '') || !Array.isArray(source.files)) throw new Error('native_reviewed_source_admission_required');
  if (source.private_input && !request.reviewed_head) throw new Error('exact_reviewed_recipe_head_required');
  if (source.private_input && !IDENTITY.test(source.private_input.identity ?? '')) throw new Error('verified_private_correction_required');
  if (mode === 'apply' && source.private_input) throw new Error('private_apply_requires_existing_guarded_adoption_owner');
  const rule = loadRule(request.correction_name);
  const { name, ...rawRule } = rule;
  if (name !== request.correction_name || hash(rawRule) !== request.rule_sha256) throw new Error('reviewed_rule_differs');
  const steps = (rule.steps ?? [rule]).map(row => ({ step: row.step, original: row.original_step_sha256, corrected: row.corrected_step_sha256 }));
  const parts = reviewedPartHashes(rule);
  if (request.part_hashes ? hash(parts) !== hash(request.part_hashes) : hash(steps) !== hash(request.step_hashes)) throw new Error(request.part_hashes ? 'reviewed_parts_differ' : 'reviewed_steps_differ');
  const guarded = guardedRows(request, ask, rule.recipe);
  const base = { protocol: 'native-reviewed-workflow-correction/1', mode, database: request.database, actor: request.by,
    task_id: request.task_id, taken_at: request.taken_at, source, correction: name, recipe: rule.recipe,
    reviewed_rule_sha256: request.rule_sha256, ...(request.part_hashes ? { part_hashes: parts } : { step_hashes: steps }),
    ...(request.reviewed_head ? { reviewed_head: request.reviewed_head } : {}) };
  const snapshot = row => row ? { before_definition_sha256: hash(row.definition), before_input_schema_sha256: hash(row.input_schema),
    before_source_sha256: hash({ is_sql_null: row.source_is_sql_null, value: row.source }) } : {};
  if (mode === 'inspect') {
    const before = ownerRow(guarded, rule.recipe);
    const fixed = correctedDefinition(before.definition, rule);
    const schema = correctedInputSchema(before.input_schema, rule);
    if (request.reviewed_head && hash(fixed.definition) !== request.reviewed_head.corrected_definition_sha256) throw new Error('reviewed_candidate_differs');
    return { ...base, ...snapshot(before), planned_definition_sha256: hash(fixed.definition), planned_input_schema_sha256: hash(schema.input_schema),
      change_needed: fixed.changed || schema.changed, mutation_attempted: false, read_only: true };
  }
  // Apply has no preliminary recipe snapshot. Its one authoritative baseline is the existing owner's fresh read.
  let before = null, current = null, writeState = 'not_attempted', mutationAttempted = false;
  const rows = (sql, params) => {
    const changing = /^\s*(update public\.workflow_recipes\b|with named as\b)/i.test(sql);
    if (changing && request.reviewed_head && hash(JSON.parse(params[0])) !== request.reviewed_head.corrected_definition_sha256) throw new Error('reviewed_candidate_differs');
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
    const applied = await applyCorrection({ database: request.database, by: request.by, rule,
      ...(source.private_input ? { source_identity: source.private_input.identity } : {}) }, { sqlRows: rows });
    if (request.reviewed_head && applied.definition_sha256 !== request.reviewed_head.corrected_definition_sha256) throw new Error('reviewed_candidate_differs');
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
    const payload = await readReviewedPayload(path, ROOT);
    const input = payload.request;
    const source = admittedSource(ROOT, requestPath, input.correction_name, sourceCommit, execFileSync, payload.private_input);
    const result = await runCorrection(mode, input, { source, ask: nativeAsk(), ...(payload.loadRule ? { loadRule: payload.loadRule } : {}) });
    process.stdout.write(JSON.stringify(result) + '\n');
    if (mode === 'apply' && result.confirmed !== true) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: String(error.message).slice(0, 1500), next_action: 'Inspect the same current task and canonical recipe before retrying an apply.' }) + '\n');
    process.exitCode = 1;
  }
}
