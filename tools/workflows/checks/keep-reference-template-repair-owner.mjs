// Explicit production operation: register this ChatGPT root and claim only its scoped repair task.
// Existing CLI registration, task rules, SQL transport, conditional writes and claim readback remain the owners.
// This file is not a test and does not change a workflow definition or an existing shared repair task.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const ACTOR = 'ai:chatgpt-reference-template-20261214';
export const TASK_KEY = 'reference-template-repair-20261214';
export const TASK_ID = `record:calendar-task:${TASK_KEY}`;
export const CLAIM_KEY = 'reference-template-repair-20261214-own-take';
export const CORRECTION = 'content-script-reference-completion-after-review';

export const taskInput = Object.freeze({
  as: ACTOR,
  key: TASK_KEY,
  title: 'Enforce reference template evidence and current instruction routing',
  description: 'The person authorized repair, native testing and live release after the reference-template instructions were missed. This task owns only that repair: make current reference instructions discoverable, require measured complete reference-template evidence before a content script can continue, and verify the installed correction. Existing broader repair tasks remain with their actual owners and histories. This task does not claim their outcomes or alter frozen production runs.',
  outcome: 'New content runs enforce complete measured reference-template evidence after copy review, current bootstrap instructions load the applicable reference method, and the corrected source and canonical recipe have verified native and installed readbacks.',
  priority: 'high',
  assignees: [ACTOR],
  source: { kind: 'workflow', ref: 'workflow:make-one-piece-of-content-from-audience-to-publish' },
  obligations: [
    { id: 'instruction-routing', outcome: 'The current instruction consumer includes the reference-template retrieval rule, with a retained readback.' },
    { id: 'template-evidence', outcome: 'The common post-review script path refuses missing, incomplete, stale or changed reference-template evidence.' },
    { id: 'native-proof', outcome: 'The exact reviewed source passes its required native positive and negative checks.' },
    { id: 'installed-proof', outcome: 'The normal placement and guarded correction owners confirm the installed source and canonical recipe; unrelated tasks and frozen runs remain preserved.' },
  ],
});

export function sameTaskContract(value) {
  return Boolean(value && ['title', 'description', 'outcome', 'priority', 'assignees', 'source', 'obligations']
    .every(field => isDeepStrictEqual(value[field], taskInput[field])) && value.sent_by === ACTOR);
}

export function currentClaim(value) {
  return Boolean(value && value.status === 'In progress' && value.taken_by === ACTOR
    && value.take_request?.key === `${CLAIM_KEY}:take:${TASK_ID}`
    && value.take_request.taken_at === value.taken_at && Number.isFinite(Date.parse(value.taken_at)));
}

async function productionOwners() {
  const [cli, transport, moves, stored, sql, correctionOwner] = await Promise.all([
    import('../../use-your-tools-from-a-shell/do-work/command.mjs'),
    import('../../plan-tasks-and-todo-lists/run-a-task-move.mjs'),
    import('../../plan-tasks-and-todo-lists/task-moves.mjs'),
    import('../../plan-tasks-and-todo-lists/do-work/move-a-stored-task.mjs'),
    import('../../run-sql-in-my-database/do-work/sql-reader.mjs'),
    import('../do-work/correct-a-stored-step-on-this-computer.mjs'),
  ]);
  cli.speakAsInstalledSite();
  // Account identity comes from the authenticated existing command, never from this manifest.
  const who = JSON.parse(await cli.main(['whoami', '--json', '--as', ACTOR]));
  if (typeof who.account_id !== 'string' || !who.account_id || who.local !== true) {
    throw new Error('The existing command must authenticate this account on its actual local computer.');
  }
  const reader = sql.sqlReader();
  if (!reader) throw new Error('The existing SQL owner has no configured local reader.');
  const settings = correctionOwner.computerSettings();
  // The existing correction owner resolves the account's workflow database from the computer settings and
  // where_each_kind_lives. The task claim must live in that same mapped database for its original guard.
  const database = correctionOwner.accountDatabase(correctionOwner.nativeAsk(), settings);
  const ask = sql.keptReader(reader);
  let map;
  try {
    map = await ask({ database: settings.runs_database,
      sql: 'select sources from public.where_each_kind_lives where pursuit=$1 and kind=$2', params: [settings.pursuit, 'tasks'] });
  } catch (error) { await ask.close(); throw error; }
  // Older task mappings name the canonical table without a writes field; an explicit read-only mapping is refused.
  // Actual write authority still comes only from the existing authenticated SQL owner and its table rules.
  const sources = map.result?.rows?.[0]?.sources;
  const taskHomes = [...new Set((Array.isArray(sources) ? sources : [])
    .filter(one => one?.table === 'calendar_tasks' && one.writes !== false && /^[a-z_][a-z0-9_]{0,62}$/.test(one.database ?? ''))
    .map(one => one.database))];
  if (map.exit_code !== 0 || map.result?.rows?.length !== 1 || !taskHomes.includes(database)) {
    await ask.close();
    throw new Error('The account map does not place the actual task and canonical workflow under the existing correction guard.');
  }
  const runSql = async (statement, params) => {
    const result = await ask({ database, sql: statement, params });
    if (result.exit_code !== 0 || !Array.isArray(result.result?.rows)) {
      throw new Error('The existing SQL owner did not confirm this task operation. Inspect the same actor and task before retrying.');
    }
    return result.result.rows;
  };
  const resource = transport.recordsInTables(runSql, { rest: async (address, method, request, key) => {
    if (address !== '@tools' || method !== 'tools:run' || request.tool !== 'tool:give-a-task'
      || key !== `${TASK_KEY}:give`) throw new Error('This production operation only creates the one reviewed repair task.');
    return { result: await moves.giveATask({ input: request.input, task: { request_key: key } }) };
  } });
  const me = { agent_id: ACTOR.slice(3), ai_id: ACTOR, held_as: [], session: null,
    app: 'ChatGPT', harness: 'ChatGPT', model: 'GPT-6 Astra Pro', provider: 'OpenAI', computer: who.computer };
  const held = {};
  const context = { me, account: who.account_id, state: { held: () => held }, placeImpl: () => cli.placeOf({ cwd: ROOT }) };
  return { cli, transport, moves, stored, runSql, resource, me, held, context, database,
    client: { whoami: async () => ({ account: who.account_id }) }, close: () => ask.close() };
}

export async function keepRepairOwner({ commit, owners }) {
  const { cli, transport, moves, stored, runSql, resource, me, held, context, client, database } = owners;
  const beforeActor = await resource('@own-records', 'records:read', { id: ACTOR });
  if (beforeActor && (beforeActor.owner !== context.account || beforeActor.app !== me.app || beforeActor.harness !== me.harness)) {
    throw new Error('This actor identity is already used by a different account or harness; it was not overwritten.');
  }
  const beforeTask = await resource('@own-records', 'records:read', { id: TASK_ID });
  if (beforeTask && !sameTaskContract(beforeTask)) throw new Error('The scoped repair task already has a different contract; it was not overwritten.');
  if (beforeTask && !['To do', 'In progress'].includes(beforeTask.status)) throw new Error('The scoped repair task is no longer waiting or held; no new take was made.');
  if (beforeTask?.taken_by && beforeTask.taken_by !== ACTOR) throw new Error('Another actual actor holds this repair task; no transfer was made.');
  if (beforeTask?.taken_by === ACTOR && !currentClaim(beforeTask)) throw new Error('The existing repair claim differs; reconcile its original request before taking again.');

  await cli.keepPublished(resource, client, context);
  const actor = await resource('@own-records', 'records:read', { id: ACTOR });
  assert.equal(actor?.owner, context.account, 'The registered account must read back.');
  assert.equal(actor?.app, 'ChatGPT');
  assert.equal(actor?.harness, 'ChatGPT');
  assert.equal(actor?.live?.how, 'heartbeat');
  assert.ok(Number.isFinite(Date.parse(actor?.live?.seen_at)) && actor?.live?.minutes > 0);

  if (!beforeTask) {
    // Match the existing CLI give-a-task contract. A new task's expected:null is the absence guard: the
    // original SQL owner inserts ON CONFLICT DO NOTHING. Existing-row guards/history belong to the later
    // moveStoredTask claim; attaching them to this insert is correctly refused by recordsInTables.
    const created = await transport.runTaskMove(resource, { tool: 'tool:give-a-task', input: taskInput,
      key: `${TASK_KEY}:give`, read: { ids: [{ type: 'user', id: ACTOR }, { type: 'calendar-task', id: TASK_ID }] } });
    if (!created.kept) throw new Error('The task creation was not confirmed; no claim was asserted.');
  }
  const createdTask = await resource('@own-records', 'records:read', { id: TASK_ID });
  if (!sameTaskContract(createdTask)) throw new Error('The task owner did not read back the exact repair contract.');
  const claim = await stored.moveStoredTask({ database, as: ACTOR, id: TASK_ID, claim_key: CLAIM_KEY },
    { ...transport, runSql, takeATask: moves.takeATask, changeATask: moves.changeATask });
  if (claim.claimed !== true || claim.written_record_verified !== true || claim.original_asks_preserved !== true) {
    throw new Error('The existing stored-task owner did not verify the scoped repair claim.');
  }
  const task = await resource('@own-records', 'records:read', { id: TASK_ID });
  if (!sameTaskContract(task) || !currentClaim(task)) throw new Error('The exact current repair claim changed before the final readback.');
  held[`${me.agent_id} ${TASK_ID}`] = { said: task.description };
  const heartbeat = await cli.keepPublished(resource, client, context);
  const { hash } = await import('../do-work/correct-checks-read-bindings.mjs');
  const rule = JSON.parse(readFileSync(join(ROOT, 'tools/workflows/corrections', `${CORRECTION}.json`), 'utf8'));
  const requestCandidate = { by: ACTOR, task_id: TASK_ID, taken_at: task.taken_at,
    claim_key: task.take_request.key, correction_name: CORRECTION, rule_sha256: hash(rule),
    step_hashes: (rule.steps ?? [rule]).map(row => ({ step: row.step, original: row.original_step_sha256, corrected: row.corrected_step_sha256 })) };
  return { protocol: 'reference-template-repair-owner/1', production_mutation: true, commit, actor: ACTOR, database,
    task_id: TASK_ID, claim, heartbeat, task_contract_verified: true,
    request_candidate: requestCandidate,
    next_action: 'Review and commit request_candidate under tools/workflows/checks/requests/reference-template-repair-20261214.request.json, then use the normal tests, merge and placement owners before the separate correction apply.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [commit, output, ...extra] = process.argv.slice(2);
  let owners;
  try {
    if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(output ?? '') || extra.length) throw new Error('The exact committed source and absolute receipt path are required.');
    assert.equal(execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), commit);
    owners = await productionOwners();
    const result = await keepRepairOwner({ commit, owners });
    writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const result = { protocol: 'reference-template-repair-owner/1', confirmed: false, actor: ACTOR, task_id: TASK_ID,
      error: String(error.message).slice(0, 1500), next_action: 'Read this same actor and task before retrying; never create another actor, task or claim key to hide an uncertain result.' };
    if (isAbsolute(output ?? '')) try { writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); } catch { /* Preserve an earlier receipt. */ }
    process.stderr.write(JSON.stringify(result) + '\n');
    process.exitCode = 1;
  } finally { await owners?.close(); }
}
