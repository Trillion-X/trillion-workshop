// Move one existing stored task (take, release, hand on, finish, ...) without sending its full evidence through an HTTP input.
// The action is any action of task-moves.json; absent means take. Move rules, whole-record conditional writes and history
// remain their existing owners': take-a-task for a take, change-a-task for every other action.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';

const TAKE = 'tool:take-a-task';
const CHANGE = 'tool:change-a-task';
const FILES = 'tool:your-files';
const INPUTS = new Set(['computer', 'database', 'as', 'id', 'claim_key', 'action']);
// The fields the move rows of task-moves.json read from the caller, each bounded: words up to 4000 characters, structures up to 8 KiB.
const MOVE_WORDS = ['because', 'result', 'summary', 'words', 'taken_at', 'outcome'];
const MOVE_STRUCTURES = ['check', 'continuation', 'assignees', 'acceptance'];
for (const field of [...MOVE_WORDS, ...MOVE_STRUCTURES]) INPUTS.add(field);
const word = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/.test(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function checkedInput(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object' || Object.keys(input).some(key => !INPUTS.has(key))) {
    throw new Error('Only computer, database, as, id, claim_key, action and the move fields (' + [...MOVE_WORDS, ...MOVE_STRUCTURES].join(', ') + ') are accepted. No record, SQL, program, credential or acting_for input is accepted.');
  }
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(input.database ?? '')) throw new Error('database must name the existing task database.');
  if (!word(input.as, 200)) throw new Error('as must name the actual registered actor.');
  // Only the pure move owner may validate a native event envelope and authorize a move.
  const nativeCandidate = word(input.id, 4096) && input.id.startsWith('record:calendar-task:step-') && !/[\x00-\x1f\x7f]/.test(input.id);
  if ((!word(input.id, 200) && !nativeCandidate) || !input.id.startsWith('record:calendar-task:')) throw new Error('id must name one existing calendar task.');
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(input.claim_key ?? '')) throw new Error('claim_key must be the stable key of this logical take, reused unchanged after an uncertain reply.');
  if (input.action !== undefined && !/^[a-z][a-z-]{0,40}$/.test(input.action)) throw new Error('action must name one action of task-moves.json; absent means take.');
  for (const field of MOVE_WORDS) if (input[field] !== undefined && !word(input[field], 4000)) throw new Error(`${field} must be one line of words of at most 4000 characters.`);
  for (const field of MOVE_STRUCTURES) {
    if (input[field] !== undefined && (typeof input[field] !== 'object' || input[field] === null || Buffer.byteLength(JSON.stringify(input[field])) > 8192)) throw new Error(`${field} must be a structure of at most 8 KiB.`);
  }
  return input;
}

const moveFields = request => Object.fromEntries([...MOVE_WORDS, ...MOVE_STRUCTURES].filter(field => request[field] !== undefined).map(field => [field, request[field]]));

/** Dependencies are the actual installed pure move and table transport, injected only by tests. */
export async function moveStoredTask(input, { runSql, recordsInTables, readFor, runTaskMove, takeATask, changeATask, callFiles, now }) {
  const request = checkedInput(input);
  const { as, id, claim_key: key } = request;
  const action = request.action ?? 'take';
  const given = action === 'take' ? { as, id } : { as, id, action, ...moveFields(request) };
  const TOOL = action === 'take' ? TAKE : CHANGE;
  const resource = recordsInTables(runSql, {
    rest: async (address, method, call, requestKey) => {
      // The one read a finish makes beyond the task rows: the Files identity its saved acceptance names, read by the Files owner.
      if (address === '@tools' && method === 'tools:run' && call.tool === FILES && call.call?.name === 'read_file' && callFiles && action === 'finish') return callFiles(call);
      if (address !== '@tools' || method !== 'tools:run' || call.tool !== TOOL || requestKey !== key) {
        throw new Error('This adapter calls only the existing pure take-a-task or change-a-task operation in this process.');
      }
      const owner = action === 'take' ? takeATask : changeATask;
      if (!owner) throw new Error('The installed task-move owner has no operation for this action.');
      return { result: await owner({ input: call.input, task: { request_key: requestKey } }, now ? { now } : {}) };
    },
  });
  const records = await readFor(resource, { ids: [{ type: 'calendar-task', id }, { type: 'user', id: as }] });
  const original = records.find(record => record.id === id && record.type === 'calendar-task');
  const actor = records.find(record => record.id === as && record.type === 'user');
  if (!original?.value) throw new Error('The original task does not exist in this database.');
  if (!actor?.value) throw new Error('The actual actor has no registered record in this database.');
  // The pure hand-on rule checks every named recipient in its input snapshot. Read each
  // existing record through the same owner; its table supplies its type, never the caller.
  // Invalid or duplicate assignees remain the pure rule's responsibility.
  const seen = new Set(records.map(record => record.id));
  if (action === 'hand-on' && Array.isArray(request.assignees)) for (const recipient of request.assignees) {
    if (!word(recipient, 200) || seen.has(recipient)) continue;
    seen.add(recipient);
    const found = await resource('@own-records', 'records:read', { id: recipient, with_type: true });
    if (found === null || found === undefined) continue;
    if (typeof found.type !== 'string' || !found.type || !found.value || typeof found.value !== 'object') {
      throw new Error('The record owner did not identify this hand-on recipient; no move is asserted.');
    }
    records.push({ id: recipient, type: found.type, value: found.value });
  }
  // Registration and heartbeat changes must fence the transfer as well as the original task.
  const guards = [...records];
  // A finish judges the record its saved acceptance names, which may be a record of any owner (another task, a Files
  // identity). Its owner reads it here and hands it in beside the task, so the pure rule judges the actual consumer.
  // It is observed, never written by this move, so it is not a write guard. An absent consumer stays absent and the
  // rule refuses the finish as unavailable. A plan reads the saved acceptance's target and the one it gives, so the pure
  // rule can judge at plan whether either can never hold (task-moves.json unchanging_targets): a saved one that can never
  // hold may then be replaced, and a given one that can never hold is refused.
  const targets = action === 'finish' ? [original.value.acceptance?.target]
    : action === 'plan' ? [original.value.acceptance?.target, given.acceptance?.target] : [];
  for (const target of targets) {
    if (!target || !word(target.type, 200) || !word(target.id, 4096) || seen.has(target.id)) continue;
    seen.add(target.id);
    records.push(...await readFor(resource, { ids: [{ type: target.type, id: target.id }] }));
  }
  // A move of a task someone else holds names that holder, and a take of a task addressed to others names them, so the
  // history row says who took it, from whom, whom it was addressed to, and when.
  const holder = typeof original.value.taken_by === 'string' && original.value.taken_by !== as ? original.value.taken_by : null;
  const addressed = Array.isArray(original.value.assignees) && original.value.assignees.length && !original.value.assignees.includes(as) ? original.value.assignees : null;
  const history = { by: as, kind: action, request_key: key, tool: 'tool:move-a-stored-task',
    ...(holder ? { taken_from: holder } : {}), ...(action === 'take' && addressed ? { addressed_to: addressed } : {}) };
  const prepared = { tool: TOOL, key, input: { ...given, records }, guards, history };
  const moved = await runTaskMove(resource, { tool: TOOL, input: given, key, guards, history, prepared });
  const beforeHash = digest(original.value);
  if (action !== 'take') return movedReceipt({ request, action, original, moved, beforeHash, resource });
  if (!moved.kept) return { protocol: 'stored-task-take/1', database: request.database, task_id: id, actor: as,
    claim_key: key, kept: false, claimed: false, reason: moved.reason ?? 'changed', before_sha256: beforeHash };

  // A completed SQL write is not a claim receipt until the same current claim is read back.
  const current = await resource('@own-records', 'records:read', { id });
  const proposed = moved.result?.taken;
  const expected = proposed ? { ...proposed } : null;
  if (expected) delete expected.id;
  const same = Boolean(expected && current && isDeepStrictEqual(expected, current));
  const held = Boolean(same && current.taken_by === as && current.take_request?.key === `${key}:take:${id}`
    && current.take_request.taken_at === current.taken_at && Number.isFinite(Date.parse(current.taken_at)));
  const receipt = { protocol: 'stored-task-take/1', database: request.database, task_id: id, actor: as, claim_key: key,
    kept: true, claimed: held, written_record_verified: same, reason: held ? null : 'claim-changed-before-readback',
    status: current?.status ?? null, taken_by: current?.taken_by ?? null, taken_at: current?.taken_at ?? null,
    take_request: current?.take_request ?? null, before_sha256: beforeHash,
    after_sha256: current ? digest(current) : null,
    original_asks_preserved: Boolean(current && isDeepStrictEqual(original.value.asks, current.asks)),
    original_asks_bytes: Buffer.byteLength(JSON.stringify(original.value.asks ?? null)),
    original_asks_sha256: digest(original.value.asks ?? null) };
  if (Buffer.byteLength(JSON.stringify(receipt)) > 16384) throw new Error('The bounded claim receipt exceeded its limit; reread the canonical task before another claim.');
  return receipt;
}

/** The receipt of any move but a take: it is `moved` only when the same task the rule proposed is read back from the store. */
async function movedReceipt({ request, action, original, moved, beforeHash, resource }) {
  const { as, id, claim_key: key } = request;
  const base = { protocol: 'stored-task-move/1', database: request.database, task_id: id, actor: as, action, claim_key: key };
  if (!moved.kept) return { ...base, kept: false, moved: false, reason: moved.reason ?? 'changed', before_sha256: beforeHash };
  const current = await resource('@own-records', 'records:read', { id });
  const answer = moved.result ?? {};
  const proposed = answer.task ?? null;
  const expected = proposed ? { ...proposed } : null;
  if (expected) delete expected.id;
  const same = isDeepStrictEqual(expected, current ?? null);
  const receipt = { ...base, kept: true, moved: Boolean(same && answer.moved !== false), written_record_verified: same,
    reason: answer.moved === false ? (answer.reason ?? 'changed') : same ? null : 'task-changed-before-readback',
    from: answer.from ?? original.value.status, to: answer.to ?? null, status: current?.status ?? null,
    before_sha256: beforeHash, after_sha256: current ? digest(current) : null };
  if (Buffer.byteLength(JSON.stringify(receipt)) > 16384) throw new Error('The bounded move receipt exceeded its limit; reread the canonical task before another move.');
  return receipt;
}

/** One read of Files by its owner, tool:your-files, asked at this computer's door like any other caller of that tool. The
 *  answer is the tool's own; a read the door cannot answer is an error, which the reader of the record takes as absent. */
export async function filesAtTheDoor(call) {
  const { stdout } = await promisify(execFile)('trillion', ['run-an-engine-operation', 'tools:run', JSON.stringify({ tool: call.tool, call: call.call })],
    { maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  const start = stdout.indexOf('{');
  if (start < 0) throw new Error('The door answered the Files read with no JSON.');
  return JSON.parse(stdout.slice(start));
}

/** The engine supplies source_tree; the caller cannot choose a program, reader or settings path. */
export async function ownerDependencies(database) {
  const source = process.env.WORKSHOP_SOURCE;
  if (!source || !isAbsolute(source)) throw new Error('The installed Workshop source_tree is required.');
  const owner = path => import(pathToFileURL(join(source, 'tools', path)).href);
  const [sql, transport, moves] = await Promise.all([
    owner('run-sql-in-my-database/do-work/sql-reader.mjs'),
    owner('plan-tasks-and-todo-lists/run-a-task-move.mjs'),
    owner('plan-tasks-and-todo-lists/task-moves.mjs'),
  ]);
  const reader = sql.sqlReader();
  if (!reader) throw new Error('The existing SQL owner has no configured local reader on this computer.');
  const ask = sql.keptReader(reader);
  return { ...transport, takeATask: moves.takeATask, changeATask: moves.changeATask, callFiles: filesAtTheDoor, close: () => ask.close(), runSql: async (statement, params) => {
    // sql_here owns private credential access, transaction commit and its normal database checks.
    const answer = await ask({ database, sql: statement, params });
    if (answer.exit_code !== 0 || !Array.isArray(answer.result?.rows)) {
      throw new Error('The SQL owner did not complete this task operation; no new claim is asserted. Reread the canonical task before retrying.');
    }
    return answer.result.rows;
  } };
}

/** Finish the reader before returning a receipt, including when a claim refuses. */
export async function moveStoredTaskAndClose(input, dependencies) {
  try { return await moveStoredTask(input, dependencies); }
  finally { await dependencies.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (Buffer.byteLength(raw) > 16384) throw new Error('A stored-task move accepts only bounded fields.');
    }
    const request = checkedInput(JSON.parse(raw));
    const result = await moveStoredTaskAndClose(request, await ownerDependencies(request.database));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: String(error.message).slice(0,2000) }) + '\n');
    process.exitCode = 1;
  }
}
