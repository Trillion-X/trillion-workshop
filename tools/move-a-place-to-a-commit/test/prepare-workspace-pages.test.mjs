// tools/move-a-place-to-a-commit/test/prepare-workspace-pages.test.mjs
//
// The page placer, over a made-up place whose page build (a stand-in for build-owned-workspace-pages.mjs) names three page owners:
// a tool whose card declares its show folder, a part (no card) that declares workspace_pages in its own part.json, and, in the
// refusal tests, a part that declares nothing or a tool whose card declares another folder. Each owner's built files are placed
// in its own show/built folder; a refusal places nothing.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareWorkspacePages } from '../do-work/prepare-workspace-pages.mjs';

const CARD = 'what-this-tool-does-and-how-to-run-it.json';

function place(owners) {
  const folder = realpathSync(tempFolder(join(tmpdir(), 'prepare-pages-')));
  mkdirSync(join(folder, 'tools/workspace-pieces/scripts'), { recursive: true });
  writeFileSync(join(folder, 'tools/workspace-pieces/scripts/build-owned-workspace-pages.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export const TOOL_CARD = ${JSON.stringify(CARD)};
export async function buildOwnedWorkspacePages(place, stage) {
  for (const owner of ${JSON.stringify(owners)}) {
    mkdirSync(join(stage, owner, 'show'), { recursive: true });
    writeFileSync(join(stage, owner, 'show', 'page.mjs'), 'built for ' + owner);
  }
  return { modules: 1, owners: ${JSON.stringify(owners)} };
}
`);
  return folder;
}

const withCard = (folder, name, folderName = 'show') => {
  mkdirSync(join(folder, 'tools', name), { recursive: true });
  writeFileSync(join(folder, 'tools', name, CARD), JSON.stringify({ records: [{ payload: { id: `tool:${name}`, invoke: { pages: { package: name, folder: folderName } } } }] }));
};
const withPart = (folder, name, part) => {
  mkdirSync(join(folder, 'tools', name), { recursive: true });
  writeFileSync(join(folder, 'tools', name, 'part.json'), JSON.stringify(part));
};
const built = (folder, name) => join(folder, 'tools', name, 'show/built/page.mjs');

test('a tool with a card and a part that declares workspace_pages each get their built files', async () => {
  const folder = place(['a-tool', 'a-part']);
  withCard(folder, 'a-tool');
  withPart(folder, 'a-part', { workspace_pages: { page_once: ['show/x.ts'] } });
  const answer = await prepareWorkspacePages(folder);
  assert.deepEqual(answer.owners, ['a-tool', 'a-part']);
  assert.equal(readFileSync(built(folder, 'a-tool'), 'utf8'), 'built for a-tool');
  assert.equal(readFileSync(built(folder, 'a-part'), 'utf8'), 'built for a-part');
});

test('a part that declares no workspace_pages is refused by name and nothing is placed', async () => {
  const folder = place(['a-tool', 'a-part']);
  withCard(folder, 'a-tool');
  withPart(folder, 'a-part', { public: [] });
  await assert.rejects(prepareWorkspacePages(folder), /a-part has no tool card and declares no workspace_pages in its part\.json/);
  assert.equal(existsSync(built(folder, 'a-tool')), false);
});

test('a folder with neither a card nor a part.json is refused by name', async () => {
  const folder = place(['bare']);
  mkdirSync(join(folder, 'tools/bare'), { recursive: true });
  await assert.rejects(prepareWorkspacePages(folder), /bare has no tool card and declares no workspace_pages/);
});

test('a card that declares another folder is still refused', async () => {
  const folder = place(['a-tool']);
  withCard(folder, 'a-tool', 'web');
  await assert.rejects(prepareWorkspacePages(folder), /a-tool must declare its own show folder/);
});
