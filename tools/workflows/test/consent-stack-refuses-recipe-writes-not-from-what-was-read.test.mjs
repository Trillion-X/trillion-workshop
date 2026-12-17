// A recipe is written only from what was read: every outside write that changes what a recipe does names the kept_at it read
// (recipes.read_kept_at), and one that names none, or an old one, is refused. Writes the database makes itself on behalf of
// another write (a trigger's nested update, pg_trigger_depth() above 1) are not asked. Known bad (Dec 17 2026): the guard only
// recorded writes that named no read time, and recorded the nested embedded-copy refresh of
// workflow:make-one-piece-of-content-from-audience-to-publish as such a writer at 9:32 and 9:49 AM CST.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { changeAtPath, correction } from '../do-work/correct-checks-read-bindings.mjs';

const file = readFileSync(new URL('../sql/consent-stack.sql', import.meta.url), 'utf8');
const STEPS = ids => ({ id: 'workflow:test', kind: 'workflow', name: 'test', edges: [], steps: ids.map(id => ({ id, kind: 'return', config: { value: 1 } })) });

async function workflowsDatabase(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`CREATE TABLE workflow_recipes (recipe text PRIMARY KEY, title text, fires_when jsonb, definition jsonb,
    kept_at timestamptz NOT NULL DEFAULT now(), job text, produces text, input_schema jsonb, source jsonb, wakes jsonb, flags jsonb)`);
  await db.exec('CREATE TABLE recipe_writes_without_read_time (recipe text)');
  await db.exec(file);
  await db.query('INSERT INTO workflow_recipes (recipe, definition) VALUES ($1, $2), ($3, $4)',
    ['workflow:child', STEPS(['a', 'b']), 'workflow:parent', { ...STEPS(['p']), uses: [{ ...STEPS(['a', 'b']), id: 'workflow:child' }] }]);
  return db;
}
const keptAt = async (db, recipe) => (await db.query('SELECT kept_at::text AS k FROM workflow_recipes WHERE recipe = $1', [recipe])).rows[0].k;
// One write in its own transaction, optionally naming a read time and removals the way a writer does.
const write = (db, sql, params, { readAt, removes } = {}) => db.transaction(async tx => {
  if (readAt !== undefined) await tx.query("SELECT set_config('recipes.read_kept_at', $1, true)", [readAt]);
  if (removes !== undefined) await tx.query("SELECT set_config('recipes.removes_steps', $1, true)", [removes]);
  return tx.query(sql, params);
});
const SET_DEFINITION = 'UPDATE workflow_recipes SET definition = $1 WHERE recipe = $2';

test('a content write that names no read time is refused with words that say how to name it', async (t) => {
  const db = await workflowsDatabase(t);
  await assert.rejects(write(db, SET_DEFINITION, [STEPS(['a', 'b', 'c']), 'workflow:child']),
    /recipe workflow:child refused: this write names no read time.*SET LOCAL recipes\.read_kept_at/);
  await assert.rejects(write(db, 'UPDATE workflow_recipes SET title = $1 WHERE recipe = $2', ['new title', 'workflow:child']), /names no read time/);
});

test('a write naming the current read time passes and moves kept_at; one naming an older read time is refused', async (t) => {
  const db = await workflowsDatabase(t);
  const read = await keptAt(db, 'workflow:child');
  await write(db, SET_DEFINITION, [STEPS(['a', 'b', 'c']), 'workflow:child'], { readAt: read });
  const after = await keptAt(db, 'workflow:child');
  assert.notEqual(after, read, 'the keeping moved kept_at');
  await assert.rejects(write(db, SET_DEFINITION, [STEPS(['a', 'b', 'c', 'd']), 'workflow:child'], { readAt: read }),
    /refused: it was kept again at .* after you read it at/);
});

test('a read time named inside the statement itself reaches the guard', async (t) => {
  const db = await workflowsDatabase(t);
  const read = await keptAt(db, 'workflow:child');
  await db.query("UPDATE workflow_recipes SET kept_at = set_config('recipes.read_kept_at', $1::text, true)::timestamptz, definition = $2 WHERE recipe = $3 AND kept_at = $1::timestamptz",
    [read, STEPS(['a', 'b', 'x']), 'workflow:child']);
  assert.deepEqual((await db.query("SELECT definition->'steps'->2->>'id' AS id FROM workflow_recipes WHERE recipe = 'workflow:child'")).rows, [{ id: 'x' }]);
});

test('an upsert that names no read time is refused like any write', async (t) => {
  const db = await workflowsDatabase(t);
  await assert.rejects(write(db, 'INSERT INTO workflow_recipes (recipe, definition) VALUES ($1, $2) ON CONFLICT (recipe) DO UPDATE SET definition = EXCLUDED.definition',
    ['workflow:child', STEPS(['a', 'b', 'z'])]), /names no read time/);
});

test('dropping a step needs it named; a named drop passes', async (t) => {
  const db = await workflowsDatabase(t);
  const read = await keptAt(db, 'workflow:child');
  await assert.rejects(write(db, SET_DEFINITION, [STEPS(['a']), 'workflow:child'], { readAt: read }), /removes step\(s\) b that it does not name/);
  await write(db, SET_DEFINITION, [STEPS(['a']), 'workflow:child'], { readAt: read, removes: 'b' });
});

test('a write that changes nothing a recipe does needs no read time', async (t) => {
  const db = await workflowsDatabase(t);
  const read = await keptAt(db, 'workflow:child');
  await write(db, 'UPDATE workflow_recipes SET flags = $1 WHERE recipe = $2', [{ draft: true }, 'workflow:child']);
  assert.equal(await keptAt(db, 'workflow:child'), read, 'kept_at stays: nothing the recipe does changed');
});

test('the database own nested write on behalf of a named write passes, and still moves the nested row kept_at', async (t) => {
  const db = await workflowsDatabase(t);
  // The same shape as refresh_embedded_recipe_copies: after a recipe changes, the recipes that embed it take its new
  // definition in a nested update, with the writer's read time blanked (it belongs to the row the writer read).
  await db.exec(`CREATE FUNCTION refresh_copies() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE read_at text := current_setting('recipes.read_kept_at', true);
    BEGIN
      IF NEW.definition IS NOT DISTINCT FROM OLD.definition THEN RETURN NULL; END IF;
      PERFORM set_config('recipes.read_kept_at', '', true);
      UPDATE workflow_recipes w SET definition = jsonb_set(w.definition, '{uses,0}', NEW.definition || jsonb_build_object('id', NEW.recipe))
       WHERE w.recipe <> NEW.recipe AND w.definition->'uses'->0->>'id' = NEW.recipe;
      PERFORM set_config('recipes.read_kept_at', coalesce(read_at, ''), true);
      RETURN NULL;
    END $$;
    CREATE TRIGGER copies AFTER UPDATE OF definition ON workflow_recipes FOR EACH ROW EXECUTE FUNCTION refresh_copies();`);
  const parentBefore = await keptAt(db, 'workflow:parent');
  await write(db, SET_DEFINITION, [STEPS(['a', 'b', 'c']), 'workflow:child'], { readAt: await keptAt(db, 'workflow:child') });
  const { rows } = await db.query("SELECT definition->'uses'->0->'steps'->2->>'id' AS id, kept_at::text AS k FROM workflow_recipes WHERE recipe = 'workflow:parent'");
  assert.equal(rows[0].id, 'c', 'the parent took the child new copy');
  assert.notEqual(rows[0].k, parentBefore, 'the parent was kept again, so a writer holding its older read is refused');
  await assert.rejects(write(db, 'UPDATE workflow_recipes SET title = $1 WHERE recipe = $2', ['t', 'workflow:parent'], { readAt: parentBefore }), /kept again/);
});

test('the correction record makes exactly the change the consent stack holds', () => {
  const [change] = correction('consent-stack-refuses-recipe-writes-not-from-what-was-read').steps[0].changes;
  const step = { config: { input: { sql: file.replace(change.text_after, change.text_before) } } };
  assert.notEqual(step.config.input.sql, file);
  changeAtPath(step, change);
  assert.equal(step.config.input.sql, file);
});

test('the side table that only recorded unnamed writes is gone', async (t) => {
  const db = await workflowsDatabase(t);
  assert.deepEqual((await db.query("SELECT to_regclass('public.recipe_writes_without_read_time') AS t")).rows, [{ t: null }]);
});
