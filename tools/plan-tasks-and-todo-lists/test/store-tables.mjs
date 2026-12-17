// tools/plan-tasks-and-todo-lists/test/store-tables.mjs
//
// The tables a task store keeps, made from the rules' own DATA (task-moves.json rows_in_tables.tables), for a test that runs the
// task moves on a real PostgreSQL (PGlite). Each table gets an id, its declared columns (jsonb where the rules say json, text
// otherwise), its rest column (jsonb) and its changed_at / made_at when it names them; `create table if not exists`, so a test
// that makes a table with columns of its own keeps it. Why (Dec 17 2026): Workshop PR 1290 added grade_rule in things, every
// read by id then asked things too, and take-open-work-owner-transfer.test.mjs, whose fixture made only calendar_tasks and users
// by hand, failed 28 of 30 with 'relation "things" does not exist'. A table the rules add is now in every such fixture at once.
import rules from '../task-moves.json' with { type: 'json' };

/** The SQL that makes every table of `tables` that is not there yet. Pure. */
export function storeTables(tables = rules.rows_in_tables.tables) {
  return tables.map(table => {
    const columns = [...table.columns.map(column => `${column} ${table.json.includes(column) ? 'jsonb' : 'text'}`),
      ...(table.rest ? [`${table.rest} jsonb`] : []),
      ...(table.changed_at ? [`${table.changed_at} timestamptz`] : []),
      ...(table.made_at ? [`${table.made_at} timestamptz`] : [])];
    return `create table if not exists ${table.table} (id text primary key, ${[...new Set(columns)].join(', ')});`;
  }).join('\n');
}
