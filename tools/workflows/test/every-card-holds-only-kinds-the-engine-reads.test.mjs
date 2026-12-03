// Every payload of every card under tools/ is of a kind the engine reads (the engine repository's
// tool-run settings' `row_kind` or `row_source_kind`): a card of another kind is
// skipped where it is listed, so its rows vanish from every computer without a word. Dec 1 2026: d33e612dc renamed
// `row_source_kind` to "tool-card-source" while every card kept "tool-row-source"; from 11:58 PM CST on Elestio and 10:01 AM
// CST on the Mac no workflow:* row was listed, no kept workflow declared a wake, and no kept due time or landing was routed
// for about nine hours. The cards moved here from the engine repository's tools/ on Dec 2 2026, and this test with them.
//
// The engine's kinds are read from its main line as an engine checkout last fetched it (`git show
// origin/main:<tool-runs.json>`), never copied here: ENGINE_CHECKOUT names the checkout; with no checkout there the test
// is skipped, by name. WORKFLOW_WORKSHOP_TEST_ROOT, when set, names a Workshop checkout whose tools/ are read too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const tools = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const engine = process.env.ENGINE_CHECKOUT ?? '';
const settingsSuffix = '/src/tool_runs/tools/tool-runs.json';

test('every card holds only kinds the engine reads', { skip: engine && existsSync(join(engine, '.git')) ? false
  : `no engine checkout at ENGINE_CHECKOUT (${engine || 'unset'})` }, () => {
  const fromMain = (...args) => execFileSync('git', ['-C', engine, ...args], { encoding: 'utf8' });
  const settings = fromMain('ls-tree', '-r', '--name-only', 'origin/main', '--', 'crates')
    .split('\n')
    .filter(path => path.endsWith(settingsSuffix));
  assert.equal(settings.length, 1, 'main holds one tool-run settings file');
  const data = JSON.parse(fromMain('show', `origin/main:${settings[0]}`));
  const read = [data.row_kind, data.row_source_kind];
  assert.ok(read.every(kind => typeof kind === 'string' && kind), `the engine names its kinds: ${read}`);
  const cardFile = data.tool_sources.card_file;
  const roots = [tools];
  if (process.env.WORKFLOW_WORKSHOP_TEST_ROOT) roots.push(join(process.env.WORKFLOW_WORKSHOP_TEST_ROOT, 'tools'));
  let cards = 0;
  const wrong = [];
  for (const root of roots) {
    for (const folder of readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
      const file = join(root, folder, cardFile);
      if (!existsSync(file)) continue;
      const card = JSON.parse(readFileSync(file, 'utf8'));
      cards += 1;
      for (const record of card.records ?? []) {
        const kind = record?.payload?.kind ?? '(none)';
        if (!read.includes(kind)) wrong.push(`${file}: ${record?.payload?.id ?? '(no id)'} (${kind})`);
      }
    }
  }
  assert.ok(cards > 0, `no card was read under ${roots.join(', ')}`);
  assert.deepEqual(wrong, [], `cards holding a kind the engine does not read (${read.join(', ')})`);
});
