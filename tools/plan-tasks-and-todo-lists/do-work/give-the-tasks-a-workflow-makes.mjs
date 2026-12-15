// Give one batch of tasks a workflow makes (one per row of a list, each for the workflow that row runs), in the database
// that holds the tasks, without sending them through HTTP one by one.
//
// Each task is the produced-task owner's own (task-moves.mjs prepareProducedTask): status To do, anyone may take it, nobody
// named as its giver, and its source is the workflow it runs, so `take-a-task --from <workflow>` takes the next of that list
// and no other. Its sent_at is the batch's time plus the row's place in the list, in milliseconds, so a take of whatever is
// next follows the list's order within a priority. The batch is kept in one conditional write of the table store
// (run-a-task-move.mjs recordsInTables): every new task only where none is kept at its id. An existing task with the same obligation is
// confirmed, never written again, so the same rows given twice give each task once. Each task given gets its one `made`
// row in the store's history table (task-moves.json rows_in_tables), and the answer is read back from the store.
//
//   giveTheTasksAWorkflowMakes({ database, workflow, list?, tasks: [{ key, title?, description?, outcome?, priority?, input? }] })
//     -> { protocol, database, workflow, asked, given, already_there, with_made_row, refused: [] }

import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const TOOL = 'tool:give-the-tasks-a-workflow-makes';
const MOST = 500;
const INPUTS = new Set(['computer', 'database', 'workflow', 'list', 'tasks']);
const TASK_FIELDS = new Set(['key', 'title', 'description', 'outcome', 'priority', 'input']);
const word = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\0]/.test(value);

export function checkedInput(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object' || Object.keys(input).some(key => !INPUTS.has(key))) {
    throw new Error('Only computer, database, workflow, list and tasks are accepted. No record, SQL, program or credential input is accepted.');
  }
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(input.database ?? '')) throw new Error('database must name the existing task database.');
  if (!/^workflow:[a-z0-9][a-z0-9-]{0,150}$/.test(input.workflow ?? '')) throw new Error('workflow must be the id of the workflow each task runs (workflow:...).');
  if (input.list !== undefined && !word(input.list, 500)) throw new Error('list must say in words which list the tasks come from.');
  if (!Array.isArray(input.tasks) || input.tasks.length === 0 || input.tasks.length > MOST) throw new Error(`tasks must be a list of 1 to ${MOST} tasks.`);
  const keys = new Set();
  for (const task of input.tasks) {
    if (!task || Array.isArray(task) || typeof task !== 'object' || Object.keys(task).some(key => !TASK_FIELDS.has(key))) {
      throw new Error('Each task has only key, title, description, outcome, priority and input.');
    }
    if (typeof task.key !== 'string' || keys.has(task.key)) throw new Error('Each task needs its own key.');
    keys.add(task.key);
    if (task.input !== undefined && (!task.input || Array.isArray(task.input) || typeof task.input !== 'object')) throw new Error('A task input is an object.');
  }
  return input;
}

/** The task key of one row: the workflow's name, a dot, and the row's own key (the same row gives the same task). */
export const taskKeyOf = (workflow, key) => `${workflow.replace(/^workflow:/, '')}.${key}`;

/** Dependencies are the installed produced-task owner, table store and SQL reader, injected only by tests. */
export async function giveTheTasksAWorkflowMakes(input, { runSql, commit, recordsInTables, prepareProducedTask, rules, now = () => new Date() }) {
  const request = checkedInput(input);
  const { workflow } = request;
  const table = rules.rows_in_tables.tables.find(row => row.type === rules.task_kind);
  if (!table?.history) throw new Error('The task store names no table with a history table for its tasks (task-moves.json rows_in_tables).');
  const history = table.history;
  const source = { kind: 'workflow', ref: workflow };
  const at = now().getTime();
  // The produced-task owner makes each task; a task it refuses (no title, a priority it does not know) stops the batch.
  const prepared = request.tasks.map((task, place) => prepareProducedTask({
    key: taskKeyOf(workflow, task.key),
    title: task.title ?? `Run ${workflow} for ${task.key}`,
    description: task.description ?? `Run ${workflow} with the input of this task${request.list ? `, one row of ${request.list}` : ''}.`,
    outcome: task.outcome ?? `${workflow} finished for ${task.key}, its outputs kept and read back.`,
    ...(task.priority !== undefined ? { priority: task.priority } : {}),
    input: task.input ?? { key: task.key },
    source,
  }, new Date(at + place)));
  const ids = prepared.map(record => record.id);
  // Compare the work, not the mutable claim, priority, status or timestamps. JSONB
  // ignores object key order but preserves array order and missing versus null fields.
  const listed = JSON.stringify(Object.fromEntries(prepared.map(({ id, value }) => [id, {
    title: value.title, description: value.description, outcome: value.outcome,
    source: value.source, producer: value.producer, input: value.input,
  }])));
  const batch = `from jsonb_each($1::jsonb) as wanted(id, work) left join ${table.table} t on t.id = wanted.id`;
  const matches = `jsonb_build_object('title', t.title, 'description', t.description, 'outcome', t.outcome,
    'source', t.${table.rest}->'source', 'producer', t.${table.rest}->'producer', 'input', t.${table.rest}->'input') = wanted.work`;
  const inspect = async () => {
    const rows = await runSql(`select wanted.id, t.id is not null as present, ${matches} as matches,
      c.task_id is not null as made ${batch}
      left join (select ${history.task_id} as task_id from ${history.table} where ${history.kind} = 'made') c on c.task_id = t.id`, [listed]);
    const found = new Map(), pending = new Set(ids);
    for (const row of rows) {
      if (!pending.delete(row.id)) throw new Error('Cannot confirm duplicate task receipts.');
      if (row.present === false) continue;
      if (row.present !== true || typeof row.made !== 'boolean') throw new Error('Cannot confirm the stored task.');
      if (row.matches !== true) throw new Error(`Task ${row.id} already names different work.`);
      found.set(row.id, row.made);
    }
    if (pending.size) throw new Error('Cannot confirm incomplete task receipts.');
    return found;
  };
  const kept = await inspect();
  const fresh = prepared.filter(record => !kept.has(record.id));
  const resource = recordsInTables(runSql, { rest: async () => { throw new Error('This batch calls no tool through the door.'); }, rules });
  if (fresh.length) await resource('@own-records', 'records:write', { records: fresh }, `give:${workflow}:${fresh[0].id}`);
  // One made row for each task of the batch that has none, so a batch given again after a lost answer completes it.
  const evidence = JSON.stringify({ by: workflow, kind: 'made', tool: TOOL, source, ...(request.list ? { list: request.list } : {}) });
  let confirmed = kept;
  if (ids.some(id => kept.get(id) !== true)) {
    // A concurrent repair may have filled the gap. Lock in a consistent order,
    // then take a fresh READ COMMITTED snapshot for the history check.
    await commit([
      { sql: `select id from ${table.table} where id in (select jsonb_array_elements_text($1::jsonb)) order by id for update`, params: [JSON.stringify(ids)] },
      { sql: `insert into ${history.table} (${history.task_id}, ${history.at}, ${history.kind}, ${history.status}, ${history.title}, ${history.evidence}) `
        + `select t.id, now(), 'made', t.status, t.title, $2::text ${batch} where ${matches} `
        + `and not exists (select 1 from ${history.table} c where c.${history.task_id} = t.id and c.${history.kind} = 'made')`, params: [listed, evidence] },
    ]);
    confirmed = await inspect();
  }
  if (confirmed.size !== ids.length || ids.some(id => confirmed.get(id) !== true)) {
    throw new Error('Could not confirm every task and its creation history.');
  }
  return { protocol: 'tasks-a-workflow-makes/1', database: request.database, workflow, asked: ids.length,
    given: fresh.length, already_there: ids.length - fresh.length, kept: confirmed.size, with_made_row: confirmed.size,
    first: ids[0], last: ids.at(-1) };
}

// The installed local SQL reader returns one entry per statement under result.statements.
export function confirmStatements(answer, count) {
  const results = answer?.result?.statements;
  if (answer?.exit_code !== 0 || !Array.isArray(results) || results.length !== count ||
      results.some((row, i) => row?.statement !== i || row.error !== undefined || !Array.isArray(row.rows))) {
    throw new Error('Could not confirm task history. Read back before retrying.');
  }
}

/** The engine supplies source_tree; the caller cannot choose a program, reader or settings path. */
export async function ownerDependencies(database) {
  const source = process.env.WORKSHOP_SOURCE;
  if (!source || !isAbsolute(source)) throw new Error('The installed Workshop source_tree is required.');
  const owner = path => import(pathToFileURL(join(source, 'tools', path)).href);
  const [sql, transport, moves, rules] = await Promise.all([
    owner('run-sql-in-my-database/do-work/sql-reader.mjs'),
    owner('plan-tasks-and-todo-lists/run-a-task-move.mjs'),
    owner('plan-tasks-and-todo-lists/task-moves.mjs'),
    import(pathToFileURL(join(source, 'tools', 'plan-tasks-and-todo-lists', 'task-moves.json')).href, { with: { type: 'json' } }),
  ]);
  const reader = sql.sqlReader();
  if (!reader) throw new Error('The existing SQL owner has no configured local reader on this computer.');
  const ask = sql.keptReader(reader);
  return { recordsInTables: transport.recordsInTables, prepareProducedTask: moves.prepareProducedTask, rules: rules.default,
    commit: async statements => {
      const answer = await ask({ database, statements, then: 'commit' });
      confirmStatements(answer, statements.length);
    },
    close: () => ask.close(), runSql: async (statement, params) => {
      const answer = await ask({ database, sql: statement, params });
      if (answer.exit_code !== 0 || !Array.isArray(answer.result?.rows)) {
        throw new Error('The SQL owner did not complete this batch; read the tasks back before giving the same rows again.');
      }
      return answer.result.rows;
    } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let dependencies = null;
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('One batch is at most 4 MiB.');
    }
    const request = checkedInput(JSON.parse(raw));
    dependencies = await ownerDependencies(request.database);
    process.stdout.write(JSON.stringify(await giveTheTasksAWorkflowMakes(request, dependencies)) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: String(error.message).slice(0, 2000) }) + '\n');
    process.exitCode = 1;
  } finally {
    await dependencies?.close();
  }
}
