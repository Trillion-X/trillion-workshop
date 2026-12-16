// tools/screen-look/test/sectioned-panels-at-every-width.test.mjs
//
// The shared grouped panels (ui show/sectioned-panels) drawn with this look's workspace sheet, in Chromium. Known bad
// (reported 2:08 PM CST Dec 16 2026, Settings in a phone-wide window: "i click any of these they dont go to the next
// screen"): under 600px the rail stacked above the page took the whole height, so a pressed row drew its page in a
// pane 0px tall. Now a narrow shell shows the rail or the opened page, each filling it, with Back between them; a wide
// shell shows both side by side.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { launchChromium } from '../../headless-browser/launch.mjs';

const entry = fileURLToPath(new URL('./sectioned-panels-at-every-width.entry.tsx', import.meta.url));
const sheet = readFileSync(new URL('../show/coss-workspace.css', import.meta.url), 'utf8');
const bundle = async () => (await build({ entryPoints: [entry], bundle: true, format: 'iife', globalName: 'Panels', write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' } })).outputFiles[0].text;

const read = () => {
  const box = selector => {
    const node = document.querySelector(selector);
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { height: Math.round(rect.height), shown: rect.width > 0 && rect.height > 0 && getComputedStyle(node).display !== 'none' };
  };
  const page = document.querySelector('.sectioned-panels-page:not([hidden])');
  const pageBox = box('.sectioned-panels-page:not([hidden])');
  return { rail: box('.sectioned-panels-navigation'), page: pageBox?.shown ? pageBox : null, pageId: pageBox?.shown ? page.dataset.panelId : null, back: box('.sectioned-panels-back'), close: box('[aria-label="Close settings"]') };
};

async function open(browser, width, opened = false) {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent(`<!doctype html><html><head><style>html,body{margin:0;height:100%}#shell{height:100%}${sheet}</style></head><body><div id="shell"></div></body></html>`);
  await page.addScriptTag({ content: `var Panels;${await bundle()}` });
  await page.evaluate(start => window.Panels.mount(document.getElementById('shell'), start), opened);
  await page.waitForSelector('[data-sectioned-panels]');
  return { page, errors };
}

test('at phone width a pressed row opens its page filling the shell, and Back returns to the rail', async () => {
  const browser = await launchChromium({ headless: true });
  try {
    const { page, errors } = await open(browser, 390);
    const list = await page.evaluate(read);
    assert.equal(list.rail.shown, true);
    assert.equal(list.page, null, 'no page shows before one is pressed');
    assert.equal(list.close.shown, true, 'the shell can be closed from the rail');
    assert.equal(list.back.shown, false);
    await page.getByRole('button', { name: 'Notifications' }).click();
    const opened = await page.evaluate(read);
    assert.equal(opened.pageId, 'notifications');
    assert.ok(opened.page.height > 600, `the opened page fills the shell (${opened.page.height}px)`);
    assert.equal(opened.rail.shown, false);
    assert.equal(opened.back.shown, true);
    await page.getByRole('button', { name: 'Back to settings' }).click();
    const back = await page.evaluate(read);
    assert.equal(back.rail.shown, true);
    assert.equal(back.page, null);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('at phone width a page asked for at the start opens on it', async () => {
  const browser = await launchChromium({ headless: true });
  try {
    const { page } = await open(browser, 390, true);
    const seen = await page.evaluate(read);
    assert.equal(seen.pageId, 'account');
    assert.ok(seen.page.height > 600);
    assert.equal(seen.rail.shown, false);
  } finally {
    await browser.close();
  }
});

test('at desktop width the rail and the page show side by side with no Back', async () => {
  const browser = await launchChromium({ headless: true });
  try {
    const { page } = await open(browser, 1200);
    await page.getByRole('button', { name: 'Calendar', exact: true }).click();
    const seen = await page.evaluate(read);
    assert.equal(seen.pageId, 'calendar');
    assert.equal(seen.rail.shown, true);
    assert.ok(seen.page.height > 600);
    assert.equal(seen.back.shown, false);
  } finally {
    await browser.close();
  }
});
