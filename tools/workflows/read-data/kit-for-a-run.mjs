// tools/workflows/read-data/kit-for-a-run.mjs
//
// The kit a workflow runs with, chosen before the engine is called (the engine runner stays definitions, input and
// answers in, the run out): the `kit` the person's own recipe row holds, else the publisher's kit explicitly supplied by
// the caller, else one drafted from the recipe's own steps, marked draft with what it still owes. It reads no catalog.
import { draftKit } from './draft-a-kit.mjs';

/** The owner's own kit wins; a publisher's kit is optional input, never an implicit file beside the engine. */
export function kitFor(recipe, publishedKit = null) {
  if (recipe.kit && typeof recipe.kit === 'object' && !Array.isArray(recipe.kit)) return { from: 'own-row', kit: recipe.kit };
  if (publishedKit !== null) {
    if (typeof publishedKit !== 'object' || Array.isArray(publishedKit)) throw new Error('A published kit must be an object.');
    return { from: 'published', kit: publishedKit };
  }
  const { kit, problems } = draftKit({ recipe });
  return { from: 'drafted', kit: { ...kit, draft: true, owes: problems } };
}
