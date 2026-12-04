// Every Chromium a script, proof, test, harness or part starts on this computer starts with the switches in
// trillion-workshop/tools/headless-browser/quiet-switches.json, so macOS never asks for the login keychain ("Google Chrome for Testing
// wants to use your confidential information stored in 'Chromium Safe Storage'") on the person's screen. On
// 2026-09-30 that prompt came from the web page recorder, which starts Chromium itself over the DevTools protocol and
// so never got Playwright's own defaults. A Playwright launch must come through trillion-workshop/tools/headless-browser/launch.mjs; a
// browser started by hand must read quiet-switches.json.
// A Playwright or Puppeteer launch anywhere outside tools/headless-browser is refused for a second reason: launch.mjs is where a
// browser takes the computer's browser admission (admission.mjs). A browser started around it is an outside browser to every
// admitted one, which waits for it up to outside_browser_wait_minutes (Dec 3 2026: the design judges' Chrome held a
// site release's share cards 10 minutes, twice). Untracked files are source too, so they are read as well: the folders are walked, not asked of git, because a landing checks an export with no .git.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

// Here the browser part and the cloud tools that drive Chromium are this repository's own tools/ folders (old trillion
// read them from its pinned trillion-workshop package), and the code read is every tool's and the repository's tests.
const root = resolve(import.meta.dirname, '../../..');
const WORKSHOP = 'tools/';
// The one folder that starts browsers itself: launch.mjs (Playwright, with admission), devtools.mjs (by hand, with the switches).
const BROWSER_PART = `${WORKSHOP}headless-browser/`;
const HELPER = `${BROWSER_PART}launch.mjs`;
// The tests' own launcher (test-helpers/chromium.mjs) starts Playwright's Chromium with the same quiet switches but outside
// admission. Measured Dec 4 2026, 10:29-10:55 AM CST: routed through launch.mjs, a parallel run of the 34 browser test files
// put every test browser in the one queue, and 6 tests ran out their own 15-300 s budgets while queued (152 of 166 passed); one
// file at a time all 40 of those files' tests passed. Test browsers stay outside admission until test budgets count only
// their own work.
const TEST_HELPER = 'test-helpers/chromium.mjs';
const ROOTS = ['tools', 'test', 'test-helpers'];
const CODE = /\.(mjs|cjs|js|ts|tsx)$/;

/** What is wrong with one file's launches, or an empty list. */
export function loudLaunches(text) {
  const wrong = [];
  if (/\b(chromium|firefox|webkit)\s*\.\s*launch(PersistentContext|Server)?\s*\(/.test(text)) wrong.push(`starts a browser through Playwright directly, outside the computer's browser admission; use launchChromium from tools/headless-browser/launch.mjs`);
  if (/(\bfrom\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]puppeteer(-core)?['"]/.test(text) && /\.launch\s*\(/.test(text)) wrong.push('starts a local browser through Puppeteer, outside the computer\'s browser admission and without the quiet switches; use launchChromium from tools/headless-browser/launch.mjs');
  if (/['"`]--headless\b/.test(text) && !/quiet-switches\.json|headless-browser\/launch\.mjs/.test(text)) wrong.push('starts a browser by hand without reading trillion-workshop/tools/headless-browser/quiet-switches.json');
  return wrong;
}

const sourceFiles = () => ROOTS.flatMap(folder => readdirSync(resolve(root, folder), { recursive: true }).map(path => `${folder}/${path}`))
  .filter(path => CODE.test(path) && !path.includes('node_modules/') && !path.startsWith(BROWSER_PART) && path !== TEST_HELPER);
const PLAYWRIGHT_OR_PUPPETEER = /Playwright|Puppeteer/;

test('the quiet switches keep the keychain out of it', () => {
  const { switches } = JSON.parse(readFileSync(resolve(root, `${WORKSHOP}headless-browser/quiet-switches.json`), 'utf8'));
  assert.ok(switches.includes('--use-mock-keychain'));
  assert.ok(switches.includes('--password-store=basic'));
});

const launchesByFile = () => sourceFiles().flatMap(path => {
  let text;
  try { text = readFileSync(resolve(root, path), 'utf8'); } catch { return []; }
  return loudLaunches(text).map(reason => ({ path, reason }));
});

test('no script, test, harness or part starts a Playwright or Puppeteer browser outside tools/headless-browser', () => {
  assert.ok(sourceFiles().length > 100, `only ${sourceFiles().length} source files were read`);
  const outside = launchesByFile().filter(({ reason }) => PLAYWRIGHT_OR_PUPPETEER.test(reason)).map(({ path, reason }) => `${path}: ${reason}`);
  assert.deepEqual(outside, []);
});

test('no script, test, harness or part starts Chromium by hand without the quiet switches', () => {
  const loud = launchesByFile().filter(({ reason }) => !PLAYWRIGHT_OR_PUPPETEER.test(reason)).map(({ path, reason }) => `${path}: ${reason}`);
  assert.deepEqual(loud, []);
});

test('the check catches each way a browser gets started', () => {
  assert.equal(loudLaunches("const browser = await chromium.launch({ headless: true });").length, 1);
  assert.equal(loudLaunches("await chromium.launchPersistentContext(dir, { channel: 'chromium' });").length, 1);
  assert.equal(loudLaunches("const browser = await firefox.launch();").length, 1);
  assert.equal(loudLaunches("const browser = await webkit.launchServer({});").length, 1);
  assert.equal(loudLaunches("const { chromium } = await import('playwright-core');\nconst b = await chromium.launch({ executablePath });").length, 1);
  assert.equal(loudLaunches("const puppeteer = require('puppeteer');\nawait puppeteer.launch();").length, 1);
  assert.deepEqual(loudLaunches("import { launchChromium } from '../../headless-browser/launch.mjs';\nawait launchChromium({ type: chromium, headless: true });"), []);
  assert.equal(loudLaunches("import puppeteer from 'puppeteer';\nawait puppeteer.launch();").length, 1);
  assert.equal(loudLaunches("spawn(executable, ['--headless=new', '--remote-debugging-port=0']);").length, 1);
  assert.deepEqual(loudLaunches("import { launchChromium } from '../launch.mjs';\nawait launchChromium();"), []);
  assert.deepEqual(loudLaunches("import puppeteer from '@cloudflare/puppeteer';\nawait puppeteer.launch(env.BROWSER);"), []);
  assert.deepEqual(loudLaunches("const quiet = read('headless-browser/quiet-switches.json');\nspawn(exe, [...quiet, '--headless=new']);"), []);
});

test('the helpers and the cloud tools really put the switches on the browser', () => {
  const helper = readFileSync(resolve(root, HELPER), 'utf8');
  assert.match(helper, /args: \[\.\.\.quietSwitches, \.\.\.\(options\.args \?\? \[\]\)\]/);
  const devtools = readFileSync(resolve(root, `${WORKSHOP}headless-browser/devtools.mjs`), 'utf8');
  assert.match(devtools, /spawn\(executable, \[\s*\.\.\.quietSwitches,/);
  // Each cloud tool that drives Chromium starts it through devtools.mjs and carries it, with the switch list, beside it.
  for (const [file, script, id] of [
    [`${WORKSHOP}record-a-web-page/what-this-tool-does-and-how-to-run-it.json`, `${WORKSHOP}record-a-web-page/do-work/record-a-web-demo.mjs`, 'tool:record-a-web-demo'],
    [`${WORKSHOP}copy-a-site/what-this-tool-does-and-how-to-run-it.json`, `${WORKSHOP}copy-a-site/do-work/copy-a-site.mjs`, 'tool:copy-a-site'],
  ]) {
    assert.match(readFileSync(resolve(root, script), 'utf8'), /from '\.\.\/\.\.\/headless-browser\/devtools\.mjs'/);
    const row = JSON.parse(readFileSync(resolve(root, file), 'utf8')).records.find(record => record.payload.id === id).payload;
    const carried = row.invoke.files.package_files.find(spec => spec.package === 'headless-browser' && spec.at === '/opt/headless-browser');
    // The row carries devtools.mjs and every JSON file it reads from its own folder (old trillion's read admission.mjs).
    const besideIt = [...devtools.matchAll(/join\(dirname\(fileURLToPath\(import\.meta\.url\)\), '([\w.-]+\.json)'\)/g)].map(match => match[1]);
    assert.ok(besideIt.includes('quiet-switches.json'), 'devtools.mjs reads the quiet switches beside it');
    for (const needed of ['devtools.mjs', ...besideIt]) assert.ok(carried?.paths?.includes(needed), `${id} carries ${needed} of the browser part beside it`);
  }
});
