// tools/know-who-is-in-this: the people list and the where-someone-appeared read were rows that reached records through the
// records door (retired). Their jobs are now workflow:list-the-people-my-prints-can-name and workflow:find-where-someone-appeared,
// run by the person's AI against their own store. This checks that no row here names a records method.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

// The two recipes and kits were checked here from tools/workflows/recipes and kits; fde083b0b (dec8-g6 + dec8-g7, Dec 8 2026)
// removed the workflow publication from the Workshop, so their check left with them (dec8-g10 lead's rule b).
test('no row of this folder names a records method', () => {
  const rows = read('../what-this-tool-does-and-how-to-run-it.json');
  assert.doesNotMatch(JSON.stringify(rows), /records:(read|write|list|search)\b/);
});
