// tools/measurement-workspace: the three record-list reads were replaced by workflow:read-cost-measurements (the person's own
// store keeps the rows; the screen takes them in as surfaceInput.measurements). The pricing action stays a tool, since it does
// real work. No file in this folder names a records method, and the tool itself asks for no records door.
//
// What "asks for" means: the card's own requests, invoke and text, and its DATA. The card's `uses_tools` is not the tool's
// ask: test-helpers/tool-closures.mjs writes it as every tool the folder's files reach, transitively, and it lists
// trillion-workshop/records-door because tools/measurement-ledger (whose aggregation the screen ships as ledger.mjs) uses
// it. The check before Dec 9 2026 refused that generated line, so the closure generator and this test could never agree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const card = JSON.parse(await read('../what-this-tool-does-and-how-to-run-it.json'));
const row = card.records[0].payload;
const screen = await read('../screen.mjs');
const data = JSON.parse(await read('../DATA.json'));
const ownAsk = { ...card, records: card.records.map(({ payload, ...record }) => {
  const { uses_tools: _closure, ...own } = payload;
  return { ...record, payload: own };
}) };

test('the tool row and its DATA names no records method, and the tool asks for no records door', async () => {
  for (const text of [JSON.stringify(card), JSON.stringify(data), await read('../what-this-tool-does-and-how-to-run-it.json'), await read('../DATA.json')]) {
    assert.equal(/records:(read|write|list)/.test(text), false);
  }
  for (const text of [JSON.stringify(ownAsk), JSON.stringify(data)]) assert.equal(text.includes('records-door'), false);
  assert.deepEqual(Object.keys(row.screen.requests), ['manage-pricing']);
  assert.equal(row.screen.requests['manage-pricing'].resource_operation, 'tools:run');
});

test('the screen reads no store: its rows come in as surfaceInput.measurements and only pricing calls the host', () => {
  assert.equal(/host\.call\(\s*'read-/.test(screen), false);
  assert.equal(/records:(read|write|list)/.test(screen), false);
  assert.ok(screen.includes("host.call('manage-pricing'"));
  assert.ok(screen.includes('surfaceInput?.measurements'));
});

