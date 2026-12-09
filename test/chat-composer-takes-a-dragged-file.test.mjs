// The chat composer (tools/chat) takes a file dragged from the Files screen. A Files row starts its drag with the
// placeable surface the Files screen opens it as (workspace-screens fileTab, written by the shared
// setPlaceableSurfaceDragData); while it is over the composer the shared drop area says so, the drop attaches the file as
// a chip, and the next message carries it to the AI as a context grant in its prompt (contextGrantForAttachedFile,
// buildLiveChatPrompt). A surface that carries no file is not taken, and the screen arrangement leaves a file drop over
// the box to the box (isOverChildDropOwner). The page runs in the test Chromium; the drag is real DragEvents carrying a
// real DataTransfer, dispatched on the message field.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChromium } from '../test-helpers/chromium.mjs';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const HERE = fileURLToPath(new URL('.', import.meta.url));
// The page's own import map (as test/screen-entries-build.test.mjs gives it): `#workspace-records` is the workspace's
// records module, which the shared parts read their rows through.
const pageWorkspace = fileURLToPath(new URL('../tools/workspace-screens/web/src/workspace/', import.meta.url));
const pageImportMap = {
  name: 'page-import-map',
  setup(builder) {
    builder.onResolve({ filter: /^#workspace-records$/ }, () => ({ path: join(pageWorkspace, 'records.ts') }));
  },
};

const entry = `
import { createElement, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatComposer } from '#tools/chat/show/input/index.ts';
import { contextGrantForAttachedFile } from '#tools/chat/read-data/read-addressed-exchange.ts';
import { buildLiveChatPrompt } from '#tools/chat/do-work/build-live-chat-prompt.ts';
import { fileTab } from '#tools/workspace-screens/web/src/workspace/open-screen.ts';
import { setPlaceableSurfaceDragData } from '#tools/ui/show/placeable-surface-intent/placeable-surface-intent.ts';
import { isOverChildDropOwner } from '#tools/screen-arrangement/show/region-drop-intents.ts';

// The same ownership ChatView keeps: the files wait in the view and the turn's prompt carries them as grants.
function Chat() {
  const [files, setFiles] = useState([]);
  const attachments = useMemo(() => ({
    files,
    attach: (file) => setFiles((current) => (current.some((one) => one.id === file.id) ? current : [...current, file])),
    remove: (id) => setFiles((current) => current.filter((one) => one.id !== id)),
  }), [files]);
  const onSend = (content) => {
    window.__sent.push(buildLiveChatPrompt({ userText: content, contextGrants: files.map(contextGrantForAttachedFile) }));
    setFiles([]);
    return true;
  };
  return createElement(ChatComposer, { draftScope: 'test/composer-takes-a-dragged-file', onSend, attachments });
}

window.__sent = [];
// A Files row (its identity, path and media type), dragged the way files-screen.tsx starts the drag; null drags a
// screen that carries no file.
window.__dragFrom = (row) => {
  const transfer = new DataTransfer();
  setPlaceableSurfaceDragData(transfer, row ? fileTab({ id: row.identity, name: row.path, type: row.type }) : { id: 'screen:decisions', title: 'Decisions' }, row ? row.path : 'Decisions');
  return transfer;
};
// One drag event on the message field, at its middle: whether a handler took it, and whether the arrangement yields.
window.__drag = (type, transfer) => {
  const field = document.querySelector('textarea[aria-label="Message"]');
  const box = field.getBoundingClientRect();
  const at = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer, ...at });
  field.dispatchEvent(event);
  return { taken: event.defaultPrevented, yielded: isOverChildDropOwner(transfer, at.clientX, at.clientY) };
};
const host = document.createElement('div');
document.body.append(host);
createRoot(host).render(createElement(Chat));
`;

const ROW = { identity: `1f:${'a'.repeat(64)}`, path: '/2026-12-08/forehand.mp4', type: 'video/mp4' };

test('a Files row dropped on the chat composer is attached and reaches the next message', async () => {
  const script = (await esbuild.build({
    stdin: { contents: entry, resolveDir: HERE, loader: 'js' },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error', absWorkingDir: HERE, plugins: [pageImportMap],
  })).outputFiles[0].text;
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.addScriptTag({ content: script });
    const field = page.getByRole('textbox', { name: 'Message' });
    await field.waitFor();

    // While the dragged row is over the box the shared drop area says so, and the arrangement leaves the drop to it.
    const over = await page.evaluate((row) => {
      const transfer = window.__dragFrom(row);
      window.__drag('dragenter', transfer);
      return window.__drag('dragover', transfer);
    }, ROW);
    assert.deepEqual(over, { taken: true, yielded: true });
    await page.getByRole('status').filter({ hasText: 'Drop to add to your message' }).waitFor();

    const dropped = await page.evaluate((row) => window.__drag('drop', window.__dragFrom(row)).taken, ROW);
    assert.equal(dropped, true);
    const chips = page.getByRole('list', { name: 'Attached to your message' }).getByRole('listitem');
    await chips.first().waitFor();
    assert.deepEqual(await chips.allInnerTexts(), ['forehand.mp4']);
    assert.equal(await page.getByText('Drop to add to your message').count(), 0);

    // The same file dropped twice is attached once.
    await page.evaluate((row) => window.__drag('drop', window.__dragFrom(row)), ROW);
    assert.equal(await chips.count(), 1);

    // The next message carries the file to the AI as a context grant, and the box lets it go.
    await field.fill('What is wrong with this forehand?');
    await field.press('Enter');
    await page.waitForFunction(() => window.__sent.length === 1);
    const [prompt] = await page.evaluate(() => window.__sent);
    const grants = JSON.parse(prompt.split('--- Allowed Addressed Context ---\n')[1].split('\n--- End Allowed Addressed Context ---')[0]);
    assert.deepEqual(grants, [{
      grantRef: `attached-file:${ROW.identity}`, exchangeScopeRef: null, participantRef: null, contextRef: ROW.identity,
      label: ROW.path, capabilityRefs: [], payload: { file: { id: ROW.identity, name: ROW.path, type: ROW.type } }, evidenceRefs: [],
    }]);
    assert.match(prompt, /What is wrong with this forehand\?$/);
    await page.getByRole('list', { name: 'Attached to your message' }).waitFor({ state: 'detached' });

    // A surface that carries no file is neither taken nor attached, and stays the arrangement's to open.
    const other = await page.evaluate(() => {
      const transfer = window.__dragFrom(null);
      return { over: window.__drag('dragover', transfer), drop: window.__drag('drop', transfer) };
    });
    assert.deepEqual(other, { over: { taken: false, yielded: false }, drop: { taken: false, yielded: false } });
    assert.equal(await page.getByRole('list', { name: 'Attached to your message' }).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
