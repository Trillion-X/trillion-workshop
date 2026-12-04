// tools/walk-through-an-app-like-its-users/test/browser-is-this-computers.test.mjs
//
// The browser a run starts is this computer's (WALK_BROWSER, CHROME_PATH, the usual places), never the request's: a request
// naming browser.executable is refused by name before any browser starts (Dec 3 2026: whoever sent it picked the program).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openBrowser } from '../do-work/browser.mjs';

const conventions = JSON.parse(readFileSync(new URL('../do-work/walk-conventions.json', import.meta.url), 'utf8')).browser;

test('a request that names a browser program is refused by name before anything starts', async () => {
  await assert.rejects(openBrowser(conventions, { width: 800, height: 600 }, { executable: '/bin/sh' }), /browser\.executable is not an input/);
});

test('no card of this tool takes a browser program in its input', () => {
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  for (const record of card.records) {
    const browser = record.payload?.input_schema?.properties?.browser;
    if (browser) assert.equal(browser.properties?.executable, undefined, record.payload.id);
  }
});
