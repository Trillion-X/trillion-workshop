// tools/tell-the-person: no tool here reaches the retired records door. The four notice workflows are rows of workflow_recipes.
import test from 'node:test';
import assert from 'node:assert/strict';
import rows from '../what-this-tool-does-and-how-to-run-it.json' with { type: 'json' };

test('the tool rows hold no tool and no records-door method', () => {
  assert.deepEqual(rows.records, []);
  assert.doesNotMatch(JSON.stringify(rows), /records:(read|write|list)/);
});

