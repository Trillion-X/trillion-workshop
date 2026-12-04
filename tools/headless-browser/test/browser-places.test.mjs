import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { BrowserProblem, browserExecutable } from '../devtools.mjs';

// A made-up home with a runnable file where the cache place names it.
function homeWith(...versions) {
  const home = tempFolder(join(tmpdir(), 'browser-home-'));
  for (const version of versions) {
    const folder = join(home, 'Library/Caches/ms-playwright', `chromium-${version}`, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'Google Chrome for Testing');
    writeFileSync(file, '#!/bin/sh\n');
    chmodSync(file, 0o755);
  }
  return home;
}

test('a path is used as given and a bare name is looked for on the computer', () => {
  assert.equal(browserExecutable('/somewhere/my-browser', '/nowhere'), '/somewhere/my-browser');
  const home = homeWith('1200', '1248', '1234');
  const found = browserExecutable('chromium', home);
  // The highest cache version wins when no installed browser is found first; an installed app (if this computer has one) wins before it.
  assert.ok(found.endsWith('/Contents/MacOS/Google Chrome for Testing') || found.includes('/Applications/') || found.startsWith('/usr/bin/'), found);
  if (found.startsWith(home)) assert.ok(found.includes('chromium-1248'), found);
  assert.equal(browserExecutable(undefined, home), found);
});

test('no browser found says what to do', () => {
  const empty = tempFolder(join(tmpdir(), 'browser-home-'));
  let found;
  try { found = browserExecutable('chromium', empty); } catch (error) { assert.ok(error instanceof BrowserProblem); assert.match(error.message, /Install Chrome|name one with --browser/); return; }
  assert.ok(found.startsWith('/'), 'this computer has an installed browser: ' + found);
});

test('a program the row declares and the engine fetches is found first, on the run PATH', () => {
  const folder = tempFolder(join(tmpdir(), 'fetched-program-'));
  const file = join(folder, 'chrome-headless-shell');
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${folder}:${before}`;
  try { assert.equal(browserExecutable('chromium', '/nowhere'), file); } finally { process.env.PATH = before; }
});

function missingUser(t, { found, reason = 'ENOENT' } = {}) {
  const handles = [mock.method(os, 'userInfo', () => {
    throw Object.assign(new Error(`uv_os_get_passwd returned ${reason}`), { code: 'ERR_SYSTEM_ERROR', info: { code: reason } });
  })];
  if (found !== undefined) {
    handles.push(mock.method(fs, 'existsSync', path => path === found));
    handles.push(mock.method(fs, 'accessSync', () => {}));
  }
  syncBuiltinESMExports();
  t.after(() => { for (const handle of handles) handle.mock.restore(); syncBuiltinESMExports(); });
  return handles[0];
}

test('an explicit browser path does not require an operating-system user entry', t => {
  const lookup = missingUser(t);
  assert.equal(browserExecutable('/declared/browser'), '/declared/browser');
  assert.equal(lookup.mock.callCount(), 0);
});

test('the declared browser on PATH runs without looking up a container user home', t => {
  const folder = tempFolder(join(tmpdir(), 'fetched-browser-no-user-'));
  const file = join(folder, 'chrome-headless-shell');
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${folder}:${before}`;
  t.after(() => { process.env.PATH = before; });
  const lookup = missingUser(t);
  assert.equal(browserExecutable('chromium'), file);
  assert.equal(lookup.mock.callCount(), 0);
});

test('a missing user entry skips home places and still finds a declared absolute place', t => {
  const lookup = missingUser(t, { found: '/usr/bin/google-chrome' });
  assert.equal(browserExecutable(), '/usr/bin/google-chrome');
  assert.equal(lookup.mock.callCount(), 1);
});

test('a missing user entry and no browser give the existing actionable browser refusal', t => {
  const lookup = missingUser(t, { found: null });
  assert.throws(() => browserExecutable(), error => error instanceof BrowserProblem && /No browser was found/.test(error.message));
  assert.equal(lookup.mock.callCount(), 1);
});

test('a different user lookup failure is preserved', t => {
  missingUser(t, { found: null, reason: 'EACCES' });
  assert.throws(() => browserExecutable(), error => error.info?.code === 'EACCES');
});
