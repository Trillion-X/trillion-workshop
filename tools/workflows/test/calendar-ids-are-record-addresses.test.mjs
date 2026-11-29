// tools/workflows/test/calendar-ids-are-record-addresses.test.mjs
//
// A workflow step that tells an AI to write a calendar task or task list names its row by its record address
// (record:calendar-task:<key>, record:calendar-task-list:<key>). A bare `calendar-task:<key>` writes a row no list reads.
// Read over every recipe file and every workflow row (publicRecipes; each file is rendered from its row).
import test from 'node:test';
import assert from 'node:assert/strict';
import { publicRecipes } from '../read-data/public-recipes.mjs';

const BARE = /(?<!record:)calendar-task(?:-list)?:/g;

test('every recipe file and workflow row names calendar rows only by their record address', () => {
  const bare = publicRecipes().flatMap(recipe => {
    const text = JSON.stringify(recipe);
    return [...text.matchAll(BARE)].map(match => `${recipe.id}: ${text.slice(Math.max(0, match.index - 20), match.index + 30)}`);
  });
  assert.deepEqual(bare, [], 'bare calendar ids in workflow steps');
});
