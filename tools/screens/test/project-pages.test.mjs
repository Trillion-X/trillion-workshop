import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openProjectPage, projectTool } from '../show/project-pages.mjs';
import { screenCatalog } from '../show/saved-screen.mjs';
import { element, textOf } from '../../ui/show/server-rendered-page/markup-tree.mjs';

test('C9: a copied screen tool serves a customer’s own screen files without an account or engine', async () => {
  const project = await mkdtemp(join(tmpdir(), 'customer-screens-'));
  const tools = join(project, 'tools');
  const ownTool = join(tools, 'johns-invoices');
  const show = join(ownTool, 'show');
  await mkdir(show, { recursive: true });
  await writeFile(join(ownTool, 'private.txt'), 'not a screen');
  await writeFile(join(ownTool, 'what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({
    records: [{ payload: {
      kind: 'ai-tool-descriptor',
      id: 'tool:johns-invoices',
      invoke: { pages: { package: 'johns-invoices', folder: 'show' } },
    } }],
  }));
  await writeFile(join(show, 'index.html'), '<h1>John’s invoices</h1>');
  await writeFile(join(show, 'ai-summary.html'), '<h1>AI-made invoice summary</h1>');
  await symlink(join(ownTool, 'private.txt'), join(show, 'linked.txt'));
  const owner = projectTool(tools);
  for (const [file, shown] of [
    ['index.html', 'John’s invoices'],
    ['ai-summary.html', 'AI-made invoice summary'],
  ]) {
    const response = await openProjectPage(owner, 'tool:johns-invoices', [file]);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await response.text(), new RegExp(shown));
  }
  for (const [tool, path] of [
    ['tool:johns-invoices', ['linked.txt']],
    ['tool:johns-invoices', ['..', 'private.txt']],
    ['tool:johns-invoices', ['..%2fprivate.txt']],
    ['tool:johns-invoices', ['show/index.html']],
    ['tool:absent', ['index.html']],
  ]) {
    assert.equal((await openProjectPage(owner, tool, path)).status, 404);
  }
});

test('C10–C11: three owning tools can open their screens directly without an arrangement or chat adapter', async () => {
  const project = await mkdtemp(join(tmpdir(), 'screen-levels-'));
  const owner = projectTool(project);
  for (const [name, file, body, screen, expected] of [
    ['invoices', 'index.html', '<h1>Open invoices</h1>', { level: 1 }, /<h1>Open invoices<\/h1>/],
    ['balance', 'index.screen.json', JSON.stringify({
      root: 'title', elements: { title: { type: 'BalanceHeading', props: { text: 'Balance due' } } },
    }), { level: 2 }, /<h1>Balance due<\/h1>/],
    ['summary', 'index.html', '<h1>Invoice summary</h1>', { level: 3, made_by: 'ai:writer' }, /<h1>Invoice summary<\/h1>/],
  ]) {
    const tool = join(project, name);
    await mkdir(join(tool, 'show'), { recursive: true });
    await writeFile(join(tool, 'show', file), body);
    await writeFile(join(tool, 'what-this-tool-does-and-how-to-run-it.json'), JSON.stringify({
      records: [{ payload: {
        id: `tool:${name}`,
        invoke: { pages: { package: name, folder: 'show', screens: { [file]: screen } } },
      } }],
    }));
    const id = `tool:${name}`;
    if (screen.level === 3) assert.equal((await openProjectPage(owner, id, [file])).status, 404);
    const allowed = createHash('sha256').update(body).digest('hex');
    const response = await openProjectPage(owner, id, [file], {
      partsFor: address => address.tool === 'tool:balance' ? {
        catalog: screenCatalog([{ id: 'BalanceHeading', render: props => element('h1', {}, [textOf(props.text)]) }]),
      } : undefined,
      acceptCustomScreen: candidate => candidate.tool === id && candidate.path === file
        && candidate.madeBy === 'ai:writer' && candidate.sha256 === allowed,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await response.text(), expected);
  }
});
