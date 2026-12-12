// tools/move-a-place-to-a-commit/test/prepare-workspace-pages.test.mjs
//
// The page placer, over a made-up place whose page build (a stand-in for build-owned-workspace-pages.mjs) names its owners: a tool
// with a card, a part, and a folder with neither (the build names the owners; the placer no longer asks a card to declare
// anything). Each owner's built files are placed in its own show/built folder; an owner that is no real folder in the place, or
// whose show is no folder, is refused and what was placed before it goes back.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareWorkspacePages } from '../do-work/prepare-workspace-pages.mjs';

const CARD = 'what-this-tool-does-and-how-to-run-it.json';

function place(owners) {
  const parent = realpathSync(tempFolder(join(tmpdir(), 'prepare-pages-')));
  const folder = join(parent, 'checkout');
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

const withCard = (folder, name) => {
  mkdirSync(join(folder, 'tools', name), { recursive: true });
  writeFileSync(join(folder, 'tools', name, CARD), JSON.stringify({ records: [{ payload: { id: `tool:${name}` } }] }));
};
const withPart = (folder, name, part) => {
  mkdirSync(join(folder, 'tools', name), { recursive: true });
  writeFileSync(join(folder, 'tools', name, 'part.json'), JSON.stringify(part));
};
const built = (folder, name) => join(folder, 'tools', name, 'show/built/page.mjs');

test('every owner the page build names gets its built files: a tool with a card, a part, and a folder with neither', async () => {
  const folder = place(['a-tool', 'a-part', 'a-bare-folder']);
  withCard(folder, 'a-tool');
  withPart(folder, 'a-part', { public: [] });
  mkdirSync(join(folder, 'tools/a-bare-folder'), { recursive: true });
  const answer = await prepareWorkspacePages(folder);
  assert.deepEqual(answer.owners, ['a-tool', 'a-part', 'a-bare-folder']);
  assert.equal(dirname(dirname(answer.recovery)), dirname(folder));
  for (const owner of answer.owners) assert.equal(readFileSync(built(folder, owner), 'utf8'), `built for ${owner}`);
});

test('an owner folder that is a link out of the place is refused by name and nothing is placed', async () => {
  const folder = place(['a-tool', 'a-link']);
  withCard(folder, 'a-tool');
  const outside = realpathSync(tempFolder(join(tmpdir(), 'prepare-pages-outside-')));
  symlinkSync(outside, join(folder, 'tools/a-link'));
  await assert.rejects(prepareWorkspacePages(folder), /a-link must be a real owning tool folder/);
  assert.equal(existsSync(built(folder, 'a-tool')), false);
});

test('a show that is a file is refused and the owners placed before it are put back as they were', async () => {
  const folder = place(['a-tool', 'z-file']);
  withCard(folder, 'a-tool');
  mkdirSync(join(folder, 'tools/a-tool/show/built'), { recursive: true });
  writeFileSync(join(folder, 'tools/a-tool/show/built/page.mjs'), 'before');
  mkdirSync(join(folder, 'tools/z-file'), { recursive: true });
  writeFileSync(join(folder, 'tools/z-file/show'), 'a file');
  await assert.rejects(prepareWorkspacePages(folder));
  assert.equal(readFileSync(built(folder, 'a-tool'), 'utf8'), 'before');
});

test('a place with no page build places nothing', async () => {
  const folder = realpathSync(tempFolder(join(tmpdir(), 'prepare-pages-none-')));
  mkdirSync(join(folder, 'tools'));
  assert.deepEqual(await prepareWorkspacePages(folder), { skipped: true });
});
