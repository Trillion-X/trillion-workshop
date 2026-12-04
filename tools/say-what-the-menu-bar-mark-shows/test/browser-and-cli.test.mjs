import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { launchChromium } from '../../../test-helpers/chromium.mjs';

const input = {
  unread_count: 3,
  records: [
    { title: 'Older', kind: 'upload', running: true, updatedAt: 10 },
    { title: 'Current', kind: 'job', running: true, updatedAt: 20, progress: { value: 0.456 } },
  ],
};
const expected = {
  kind: 'glance', count: 3, working: true, running: 2,
  now: { title: 'Current', kind: 'job', fraction: 0.46 }, list: ['Current', 'Older'],
};

test('the public formatter runs in a real browser without Node or a tool request', async () => {
  const source = await readFile(new URL('../show/menu-bar-mark.mjs', import.meta.url), 'utf8');
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    const requests = [];
    page.on('request', request => requests.push(request.url()));
    const result = await page.evaluate(async ({ source, input }) => {
      if (typeof process !== 'undefined' || typeof require !== 'undefined') throw new Error('Not a browser-only context.');
      const module = await import('data:text/javascript,' + encodeURIComponent(source));
      const first = module.sayWhatTheMenuBarMarkShows(input);
      const next = module.sayWhatTheMenuBarMarkShows({ records: [], unread_count: 0, next: 'Review in 12 min' });
      let refused = false;
      try { module.sayWhatTheMenuBarMarkShows({ records: [], unread_count: -1 }); }
      catch { refused = true; }
      return { first, next, refused };
    }, { source, input });
    assert.deepEqual(result.first, expected);
    assert.deepEqual(result.next, { kind: 'glance', count: 0, working: false, running: 0,
      now: { title: 'Review in 12 min', kind: 'next', fraction: null }, list: [] });
    assert.equal(result.refused, true);
    assert.deepEqual(requests.filter(url => /^https?:/.test(url)), []);
  } finally {
    await browser.close();
  }
});

test('the existing command-line entry keeps its JSON answer and refuses invalid input', () => {
  const cli = fileURLToPath(new URL('../do-work/say-what-the-menu-bar-mark-shows.mjs', import.meta.url));
  const run = value => spawnSync(process.execPath, [cli], { input: JSON.stringify(value), encoding: 'utf8' });
  const good = run(input);
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout), { result: expected });
  const bad = run({ records: [], unread_count: -1 });
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(JSON.parse(bad.stdout).error, /unread_count/);
  assert.equal(Object.hasOwn(JSON.parse(bad.stdout), 'result'), false);
});
