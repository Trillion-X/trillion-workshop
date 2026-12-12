// Take one existing task without sending its full evidence through an HTTP input.
// Claim rules, whole-record conditional writes and history remain their existing owners'.
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const TOOL = 'tool:take-a-task';
const INPUTS = new Set(['computer', 'database', 'as', 'id', 'claim_key']);
const word = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0\r\n]/.test(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function checkedInput(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object' || Object.keys(input).some(key => !INPUTS.has(key))) {
    throw new Error('Only computer, database, as, id and claim_key are accepted. No record, SQL, program, credential or acting_for input is accepted.');
  }
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(input.database ?? '')) throw new Error('database must name the existing task database.');
  if (!word(input.as, 200)) throw new Error('as must name the actual registered actor.');
  if (!word(input.id, 200) || !input.id.startsWith('record:calendar-task:')) throw new Error('id must name one existing calendar task.');
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(input.claim_key ?? '')) throw new Error('claim_key must be the stable key of this logical take, reused unchanged after an uncertain reply.');
  return input;
}

/** Dependencies are the actual installed pure move and table transport, injected only by tests. */
export async function takeStoredTask(input, { runSql, recordsInTables, readFor, runTaskMove, takeATask, now }) {
  const request = checkedInput(input);
  const { as, id, claim_key: key } = request;
  const given = { as, id };
  const resource = recordsInTables(runSql, {
    rest: async (address, method, call, requestKey) => {
      if (address !== '@tools' || method !== 'tools:run' || call.tool !== TOOL || requestKey !== key) {
        throw new Error('This adapter calls only the existing pure take-a-task operation in this process.');
      }
      return { result: await takeATask({ input: call.input, task: { request_key: requestKey } }, now ? { now } : {}) };
    },
  });
  const records = await readFor(resource, { ids: [{ type: 'calendar-task', id }, { type: 'user', id: as }] });
  const original = records.find(record => record.id === id && record.type === 'calendar-task');
  const actor = records.find(record => record.id === as && record.type === 'user');
  if (!original?.value) throw new Error('The original task does not exist in this database.');
  if (!actor?.value) throw new Error('The actual actor has no registered record in this database.');
  const guards = [original, actor];
  const history = { by: as, kind: 'take', request_key: key, tool: 'tool:take-a-stored-task' };
  const prepared = { tool: TOOL, key, input: { ...given, records }, guards, history };
  const moved = await runTaskMove(resource, { tool: TOOL, input: given, key, guards, history, prepared });
  const beforeHash = digest(original.value);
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
  return { ...transport, takeATask: moves.takeATask, close: () => ask.close(), runSql: async (statement, params) => {
    // sql_here owns private credential access, transaction commit and its normal database checks.
    const answer = await ask({ database, sql: statement, params });
    if (answer.exit_code !== 0 || !Array.isArray(answer.result?.rows)) {
      throw new Error('The SQL owner did not complete this task operation; no new claim is asserted. Reread the canonical task before retrying.');
    }
    return answer.result.rows;
  } };
}

/** Finish the reader before returning a receipt, including when a claim refuses. */
export async function takeStoredTaskAndClose(input, dependencies) {
  try { return await takeStoredTask(input, dependencies); }
  finally { await dependencies.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (Buffer.byteLength(raw) > 16384) throw new Error('A stored-task claim accepts only bounded identifiers.');
    }
    const request = checkedInput(JSON.parse(raw));
    const result = await takeStoredTaskAndClose(request, await ownerDependencies(request.database));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: String(error.message).slice(0,2000) }) + '\n');
    process.exitCode = 1;
  }
}
