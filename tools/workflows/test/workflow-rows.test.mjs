// tools/workflows/read-data/workflow-rows.mjs: the reader fails by name when no door, no database or no rows answer, and
// reads every row in batches. The trillion command is replaced by a stub; no database is reached.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NoRowsReachable, workflowRows, rowRecipes, recipesAndRows } from '../read-data/workflow-rows.mjs';

const setting = { database: 'shop_for_who_runs_it', table: 'workflow_recipes', batch: 2, tries: 3, command: 'engine' };
// The engine's held connection names: the test's names, so no engine is asked.
const HELD = ['shop_for_who_runs_it-connection'];
const cacheDir = () => mkdtempSync(join(tmpdir(), 'workflow-rows-'));
const row = id => ({ recipe: id, title: id, job: 'Keep a note', produces: 'a note', input_schema: { type: 'object' }, source: { from: 'test' }, kept_at: '2026-11-28 08:00:00+00',
  definition: { steps: [{ id: 'done', kind: 'return', config: { value: 1 } }], edges: [] } });
function stub(rows, calls = []) {
  return (_command, _args, options) => {
    const { sql, params } = JSON.parse(options.input);
    calls.push(sql);
    if (sql.includes(' mark from ')) return JSON.stringify({ result: { rows: rows.map(r => ({ recipe: r.recipe, mark: r.mark ?? 'm1' })) } });
    return JSON.stringify({ result: { rows: rows.filter(r => params[0].includes(r.recipe)).map(r => ({ ...r, __mark: r.mark ?? 'm1' })) } });
  };
}

test('no trillion command, a refusal, or an empty table fails by name and never answers an empty list', () => {
  const missing = () => { const error = new Error('spawn trillion ENOENT'); error.code = 'ENOENT'; throw error; };
  assert.throws(() => workflowRows({ run: missing, setting, names: HELD, cacheDir: cacheDir() }), (error) => error instanceof NoRowsReachable && /not on this computer/.test(error.message));
  const refused = () => { const error = new Error('exit 1'); error.stderr = 'the door did not answer'; throw error; };
  assert.throws(() => workflowRows({ run: refused, setting, names: HELD, cacheDir: cacheDir() }), /no workflow rows reachable: engine answered the door did not answer/);
  assert.throws(() => workflowRows({ run: stub([]), setting, names: HELD, cacheDir: cacheDir() }), /holds no rows/);
});

test('a call the door could not tell the outcome of is asked again under the key it names, and gives up after its tries', () => {
  const rows = ['workflow:a'].map(row);
  const asked = [];
  let unknown = 1;
  const flaky = (command, args, options) => {
    asked.push(args.slice(3));
    if (unknown-- > 0) { const error = new Error('exit 1'); error.stderr = 'The tool may have run, but its outcome is not known. To ask again without doing it twice, add --request-key 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0 to the command.'; throw error; }
    return stub(rows)(command, args, options);
  };
  assert.equal(workflowRows({ run: flaky, setting, names: HELD, cacheDir: cacheDir() }).length, 1);
  assert.deepEqual(asked[1], ['--request-key', '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0']);
  const never = () => { const error = new Error('exit 1'); error.stderr = 'outcome is not known; add --request-key 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'; throw error; };
  assert.throws(() => workflowRows({ run: never, setting, names: HELD, cacheDir: cacheDir() }), /no workflow rows reachable/);
});

test('every row is read in batches of the setting, a second read reads only the rows whose mark changed', () => {
  const rows = ['workflow:a', 'workflow:b', 'workflow:c'].map(row);
  const calls = [];
  const dir = cacheDir();
  assert.deepEqual(workflowRows({ run: stub(rows, calls), setting, names: HELD, cacheDir: dir }).map(r => r.recipe), ['workflow:a', 'workflow:b', 'workflow:c']);
  assert.equal(calls.filter(sql => sql.includes('= any($1)')).length, 2);
  const again = [];
  assert.equal(workflowRows({ run: stub(rows, again), setting, names: HELD, cacheDir: dir }).length, 3);
  assert.deepEqual(again.filter(sql => sql.includes('= any($1)')), [], 'no mark changed, so no row was read again');
  const changed = rows.map(r => (r.recipe === 'workflow:b' ? { ...r, title: 'B, kept again', mark: 'm2' } : r));
  const third = [];
  const read = workflowRows({ run: stub(changed, third), setting, names: HELD, cacheDir: dir });
  assert.equal(read.find(r => r.recipe === 'workflow:b').title, 'B, kept again');
  assert.equal(third.filter(sql => sql.includes('= any($1)')).length, 1, 'only the changed row was read');
});

test('a row too incomplete to be a recipe is named, and a row wins over a shipped file with its id', () => {
  const recipes = rowRecipes([row('workflow:a'), { ...row('workflow:path:1-step-2'), input_schema: null }]);
  assert.deepEqual(recipes.map(r => r.id), ['workflow:a']);
  assert.match(recipes.unrendered[0].why, /input_schema is empty/);
  const merged = recipesAndRows([{ id: 'workflow:a', label: 'from a file' }, { id: 'workflow:z', label: 'file only' }], [row('workflow:a')]);
  assert.deepEqual(merged.map(r => [r.id, r.label]), [['workflow:a', 'workflow:a'], ['workflow:z', 'file only']]);
});
