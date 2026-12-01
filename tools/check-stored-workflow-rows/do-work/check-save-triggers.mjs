// tools/check-stored-workflow-rows/do-work/check-save-triggers.mjs
//
// Purpose
//   The second judge of tool:check-stored-workflow-rows: each database's own save-time rules. A database keeps its rules for
//   workflow_recipes as BEFORE INSERT / UPDATE triggers (one edge per pair of steps, one start step, an edge reads only its
//   step's own answer, the native graph, the words-go-out voice step, an operator that fits its field's kind). They run when a
//   row is saved and nowhere else, so a row kept before a trigger was made keeps failing the next time anyone saves it.
//
//   Each stored row is saved again as a NEW row (the same columns, the recipe named `save-check/` + its recipe) inside the
//   statement's own savepoint, and the database answers its own words for each refusal. A re-save of the row over itself is
//   not used: triggers such as the words-go-out and the one-edge-per-pair rule let a fault stand when the old row held it
//   too, so a no-change update would pass every row that was already wrong. As a new row nothing is let stand.
//
//   The same statements run on this tool's one read road: every call is `then: rollback`, so each copy, each row-change
//   note the AFTER trigger would write and each notice is undone when the call ends.
//
// Non-Negotiable Invariants
//   1. Never commits: the only call made is readSql (always `then: rollback`); nothing here sends another.
//   2. A road whose login may not insert (permission denied, a read-only transaction) judges nothing: the next road of the
//      place is tried, and when none may, the place says so (`not_judged`), never a pass.
//   3. A copy refused for a reason that is not a trigger's rule (the copy's own unique key) is listed as `unjudged`, never
//      as a refusal.
//
// AI Assistant Directive: the documentation here is part of the design; keep it as detailed as the code.
import { readSql } from './read-stored-rows.mjs';
import { eachAtMost } from './check-with-the-engine.mjs';

export const SAVE_LABEL = 'the database save triggers';
const COPY_PREFIX = 'save-check/';
const CHUNK = 100;
const SAVE_AS_NEW = 'insert into workflow_recipes select (jsonb_populate_record(null::workflow_recipes, to_jsonb(w) || jsonb_build_object(\'recipe\', $2::text || w.recipe))).* from workflow_recipes w where w.recipe = $1';
const NO_RIGHT = /permission denied|read-only transaction|cannot execute (INSERT|UPDATE)/i;
const NOT_A_RULE = /duplicate key value violates unique constraint/i;

/** Save each recipe again as a new row on one road, in chunks: {refused: [{recipe, said}], unjudged: [{recipe, said}], no_right}.
 *  `no_right` is the first refusal for want of the right to insert (the road judged nothing), else null. */
async function saveOnRoad({ command, road, recipes }) {
  const refused = [];
  const unjudged = [];
  for (let at = 0; at < recipes.length; at += CHUNK) {
    const chunk = recipes.slice(at, at + CHUNK);
    const answers = await readSql({ command, ...road, statements: chunk.map(recipe => ({ sql: SAVE_AS_NEW, params: [recipe, COPY_PREFIX] })) });
    for (const [index, answer] of answers.entries()) {
      if (!answer.error) continue;
      if (NO_RIGHT.test(answer.error)) return { refused, unjudged, no_right: answer.error };
      // The database names the copy; the row's own name is what the reader knows.
      const said = answer.error.replaceAll(`${COPY_PREFIX}${chunk[index]}`, chunk[index]);
      (NOT_A_RULE.test(answer.error) ? unjudged : refused).push({ recipe: chunk[index], said });
    }
  }
  return { refused, unjudged, no_right: null };
}

/** The database's own save-time answer for every row of each place: {places: Map(place -> {road?, judged, refused, unjudged,
 *  not_judged?}), refusals: Map(refusalKey -> said)}. A place is saved through its first road that may insert. */
export async function saveRefusals({ command, places, width = 4 }) {
  const refusals = new Map();
  const answers = await eachAtMost(places.filter(place => place.rows?.length), width, async place => {
    const recipes = [...new Set(place.rows.map(row => row.recipe))];
    const tried = [];
    for (const road of place.roads) {
      let done;
      try { done = await saveOnRoad({ command, road, recipes }); } catch (error) { tried.push(`${road.pin}/${road.credential}: ${error.message}`); continue; }
      if (done.no_right) { tried.push(`${road.pin}/${road.credential}: ${done.no_right}`); continue; }
      for (const { recipe, said } of done.refused) refusals.set(`${place.place}\0${recipe}`, said);
      return [place.place, { road, judged: recipes.length, refused: done.refused.length, unjudged: done.unjudged }];
    }
    return [place.place, { judged: 0, refused: 0, unjudged: [], not_judged: tried }];
  });
  return { places: new Map(answers), refusals };
}

/** The key a row's refusal is kept under. */
export const refusalKey = ({ place, recipe }) => `${place}\0${recipe}`;
