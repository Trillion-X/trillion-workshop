import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ADMISSION, createBrowserAdmissionQueue, legacyHeadlessRoots, namedHolderError, outsideBrowserBlocks, parseLegacyHeadlessRoots, processListDenied, sharedPerProcess } from '../admission.mjs';

async function queueFixture() {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-admission-'));
  return { root, queue: createBrowserAdmissionQueue(root), close: () => rm(root, { recursive: true, force: true }) };
}

test('a live owner is inspected outside the guard without probing queued tickets', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-owner-probe-'));
  const probes = [];
  try {
    await mkdir(join(root, 'tickets'), { recursive: true });
    await writeFile(join(root, 'owner.json'), JSON.stringify({ pid: 812, process_started: 'live owner', token: 'held' }));
    for (const pid of [813, 814]) await writeFile(join(root, 'tickets', `${pid}.json`),
      JSON.stringify({ id: String(pid), pid, process_started: 'queued process', priority: 0, created_at: 0 }));
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: pid => {
      if (pid === process.pid) return 'this process';
      probes.push(pid);
      assert.equal(existsSync(join(root, 'state.guard')), false);
      return 'live owner';
    } });
    await assert.rejects(queue.acquire({ timeoutMs: 300 }), /Timed out/);
    assert.ok(probes.length > 0);
    assert.ok(probes.every(pid => pid === 812));
    assert.deepEqual((await readdir(join(root, 'tickets'))).sort(), ['813.json', '814.json']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an old process observation cannot retire a replacement browser owner', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-replaced-owner-'));
  const ownerPath = join(root, 'owner.json');
  const replacement = { pid: 813, process_started: 'replacement process', token: 'new owner' };
  try {
    await writeFile(ownerPath, JSON.stringify({ pid: 812, process_started: 'old process', token: 'old owner' }));
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: pid => {
      if (pid === process.pid) return 'this process';
      if (pid === 812) { writeFileSync(ownerPath, JSON.stringify(replacement)); return null; }
      return 'replacement process';
    }, isBlocked: () => { throw new Error('must not admit past the replacement owner'); } });
    await assert.rejects(queue.acquire({ timeoutMs: 300 }), /Timed out/);
    assert.deepEqual(JSON.parse(await readFile(ownerPath, 'utf8')), replacement);
    assert.deepEqual(await readdir(join(root, 'tickets')), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancellation during owner inspection cannot retire its lease or admit a browser', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-owner-cancel-'));
  const controller = new AbortController();
  const owner = { pid: 812, process_started: 'old process', token: 'held' };
  try {
    await writeFile(join(root, 'owner.json'), JSON.stringify(owner));
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: pid => {
      if (pid === process.pid) return 'this process';
      controller.abort(new Error('cancelled during inspection'));
      return null;
    } });
    await assert.rejects(queue.acquire({ signal: controller.signal, timeoutMs: 3000 }), /cancelled during inspection/);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'owner.json'), 'utf8')), owner);
    assert.deepEqual(await readdir(join(root, 'tickets')), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('dead-ticket and legacy-browser inspection never holds the state guard', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-ticket-probe-'));
  try {
    await mkdir(join(root, 'tickets'));
    await writeFile(join(root, 'tickets', 'dead.json'), JSON.stringify({ id: 'dead', pid: 812, process_started: 'old', priority: 100, created_at: 0 }));
    const queue = createBrowserAdmissionQueue(root, {
      inspectProcess: pid => { assert.equal(existsSync(join(root, 'state.guard')), false); return pid === process.pid ? 'this process' : null; },
      isBlocked: () => { assert.equal(existsSync(join(root, 'state.guard')), false); return false; },
    });
    const release = await queue.acquire({ timeoutMs: 3000 });
    assert.deepEqual(await readdir(join(root, 'tickets')), []);
    await release();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a dead-ticket observation keeps a replacement ticket and its priority', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-ticket-replace-'));
  const replacement = { id: 'changed', pid: 813, process_started: 'replacement', priority: 100, created_at: 0 };
  try {
    await mkdir(join(root, 'tickets'));
    const path = join(root, 'tickets', 'changed.json');
    await writeFile(path, JSON.stringify({ ...replacement, pid: 812, process_started: 'old' }));
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: pid => {
      if (pid === process.pid) return 'this process';
      if (pid === 812) { writeFileSync(path, JSON.stringify(replacement)); return null; }
      return 'replacement';
    } });
    await assert.rejects(queue.acquire({ timeoutMs: 300 }), /Timed out/);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), replacement);
    assert.equal(existsSync(join(root, 'owner.json')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancellation while inspecting a ticket does not delete it or admit a browser', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-ticket-cancel-'));
  const controller = new AbortController();
  const ticket = { id: 'kept', pid: 812, process_started: 'old', priority: 100, created_at: 0 };
  try {
    await mkdir(join(root, 'tickets'));
    const path = join(root, 'tickets', 'kept.json');
    await writeFile(path, JSON.stringify(ticket));
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: pid => {
      if (pid === process.pid) return 'this process';
      controller.abort(new Error('cancelled while inspecting a ticket')); return null;
    } });
    await assert.rejects(queue.acquire({ signal: controller.signal, timeoutMs: 3000 }), /cancelled while inspecting a ticket/);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), ticket);
    assert.equal(existsSync(join(root, 'owner.json')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('high-priority customer admission runs before queued normal browser work', async () => {
  const fixture = await queueFixture();
  try {
    const firstRelease = await fixture.queue.acquire({ timeoutMs: 3000 });
    const normal = fixture.queue.acquire({ timeoutMs: 3000 });
    await new Promise(resolve => setTimeout(resolve, 30));
    const high = fixture.queue.acquire({ priority: 100, timeoutMs: 3000 });
    await new Promise(resolve => setTimeout(resolve, 30));
    await firstRelease();
    const highRelease = await high;
    let normalAdmitted = false;
    normal.then(() => { normalAdmitted = true; });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(normalAdmitted, false);
    await highRelease();
    const normalRelease = await normal;
    await normalRelease();
  } finally { await fixture.close(); }
});

test('parallel processes can release and reacquire the shared state guard', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-guard-race-'));
  const moduleUrl = new URL(import.meta.resolve('../admission.mjs')).href;
  const child = `import { createBrowserAdmissionQueue } from ${JSON.stringify(moduleUrl)}; const queue = createBrowserAdmissionQueue(process.argv[1]); for (let i = 0; i < 8; i++) { const release = await queue.acquire({ priority: 1, timeoutMs: 12000 }); await release(); }`;
  const run = () => new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', child, root], { timeout: 20000 }, (error, stdout, stderr) => {
    if (error) reject(new Error(`${error.message}\n${stderr}\n${stdout}`));
    else resolve();
  }));
  try {
    await Promise.all([run(), run(), run()]);
    assert.deepEqual((await readdir(root)).sort(), ['tickets']);
    assert.deepEqual(await readdir(join(root, 'tickets')), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancellation removes a queued browser request', async () => {
  const fixture = await queueFixture();
  try {
    const release = await fixture.queue.acquire({ timeoutMs: 3000 });
    const controller = new AbortController();
    const waiting = fixture.queue.acquire({ signal: controller.signal, timeoutMs: 3000 });
    controller.abort(new Error('cancelled by test'));
    await assert.rejects(waiting, /cancelled by test/);
    await release();
    assert.deepEqual(await readdir(join(fixture.root, 'tickets')), []);
  } finally { await fixture.close(); }
});

test('a lease from a dead exact PID is reclaimed', async () => {
  const fixture = await queueFixture();
  try {
    await mkdir(join(fixture.root, 'tickets'), { recursive: true });
    await writeFile(join(fixture.root, 'owner.json'), JSON.stringify({ pid: 2147483647, process_started: 'old process', token: 'stale' }));
    const release = await fixture.queue.acquire({ timeoutMs: 3000 });
    assert.equal(typeof release, 'function');
    await release();
  } finally { await fixture.close(); }
});

test('the admission blocker admits an empty legacy-root set and waits for a real root', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-blocker-'));
  let legacyRoots = [];
  const queue = createBrowserAdmissionQueue(root, { isBlocked: () => legacyRoots.length > 0, inspectProcess: () => 'this process' });
  try {
    const release = await queue.acquire({ timeoutMs: 3000 });
    await release();
    legacyRoots = [{ pid: 812, command: '/opt/chromium_headless_shell-1243/chrome-headless-shell --headless' }];
    await assert.rejects(queue.acquire({ timeoutMs: 300 }), /Timed out/);
    legacyRoots = [];
    const unblocked = await queue.acquire({ timeoutMs: 3000 });
    await unblocked();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('legacy scan parses Chromium headless shell roots from actual ps-shaped lines', () => {
  const started = 'Mon Oct 12 08:01:02 2026';
  const ps = [
    `  921  111 ${started} /Users/example/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-mac/headless_shell --headless --remote-debugging-port=0`,
    `  922  921 ${started} /Users/example/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-mac/headless_shell --type=renderer --headless`,
    `  923  111 ${started} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new`,
    `  924  111 ${started} /Users/example/not-a-browser --headless`,
  ].join('\n');
  const roots = parseLegacyHeadlessRoots(ps, (pid, identity) => identity === started && pid !== 923);
  assert.deepEqual(roots.map(row => row.pid), [921]);
});

test('legacy admission reads argv only for browser candidates and bounds every process probe', () => {
  const started = 'Mon Oct 12 08:01:02 2026';
  const calls = [];
  const run = (program, args, options) => {
    calls.push({ program, args, options });
    return args[0] === '-axo'
      ? ' 111 /usr/bin/node\n 921 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n'
      : `921 111 ${started} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new\n`;
  };
  assert.deepEqual(legacyHeadlessRoots({ run, inspect: () => started }).map(row => row.pid), [921]);
  assert.deepEqual(calls.map(call => call.args), [['-axo', 'pid=,comm='], ['-p', '921', '-o', 'pid=,ppid=,lstart=,command=']]);
  assert.ok(calls.every(call => call.options.timeout === 10000 && call.options.killSignal === 'SIGKILL'));
  calls.length = 0;
  assert.deepEqual(legacyHeadlessRoots({ run: (...args) => { calls.push(args); return '111 /usr/bin/node\n'; } }), []);
  assert.equal(calls.length, 1);
});

const fresh = () => ({ logged: new Set(), deniedLogged: false, unreadableSince: null, unreadableLogged: false });
const failing = code => () => { throw Object.assign(new Error(`process probe failed: ${code}`), { code }); };

test('an unreadable process list is named by its code, not read as a busy browser', () => {
  assert.deepEqual(legacyHeadlessRoots({ run: failing('ETIMEDOUT') }), { unreadable: 'ETIMEDOUT' });
  let count = 0;
  assert.deepEqual(legacyHeadlessRoots({ run: () => ++count === 1 ? '921 /opt/chrome-headless-shell\n' : failing('EPERM')() }), { unreadable: 'EPERM' });
});

test('a run whose sandbox refuses every other process entry is answered denied without running ps', () => {
  // A Landlock read domain on Linux (the engine's contained run): /proc is listed, /proc/1/stat is refused, and ps would fail
  // with no error code. The refusal is read directly, so admission grants at once instead of waiting 60 s on "unknown".
  const reads = [];
  const refused = path => { reads.push(path); throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' }); };
  let ran = 0;
  const run = () => { ran += 1; throw Object.assign(new Error('Command failed: ps'), { status: 1 }); };
  assert.deepEqual(legacyHeadlessRoots({ run, denied: () => processListDenied({ read: refused }) }), { unreadable: 'EACCES' });
  assert.deepEqual(reads, ['/proc/1/stat']);
  assert.equal(ran, 0, 'ps is not run once the system has refused the list');
  const logs = [];
  assert.equal(outsideBrowserBlocks({ unreadable: 'EACCES' }, { now: 0, log: line => logs.push(line), state: fresh() }), false);
  assert.deepEqual(logs, ['process list denied in this sandbox (EACCES); outside browsers not checked']);
  // A computer with no /proc (macOS), or one whose first process is read, leaves the answer to ps; any other refusal is not a denial.
  const missing = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  assert.equal(processListDenied({ read: missing }), null);
  assert.equal(processListDenied({ read: () => '1 (init) S 0' }), null);
  assert.equal(processListDenied({ read: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } }), null);
  assert.equal(processListDenied({ read: path => { throw Object.assign(new Error(path), { code: 'EPERM' }); } }), 'EPERM');
  // Without a refusal, ps still answers: an exit with no code is still "unknown" and held for the bound.
  assert.deepEqual(legacyHeadlessRoots({ run, denied: () => null }), { unreadable: 'unknown' });
  assert.equal(ran, 1);
});

test('a sandbox that is denied the process list does not wait for outside browsers: granted at once, logged once', () => {
  const logs = [];
  const log = line => logs.push(line);
  const denied = legacyHeadlessRoots({ run: failing('EPERM') });
  const state = fresh();
  assert.equal(outsideBrowserBlocks(denied, { now: 1000, log, state }), false);
  assert.equal(outsideBrowserBlocks(denied, { now: 2000, log, state }), false);
  assert.deepEqual(logs, ['process list denied in this sandbox (EPERM); outside browsers not checked']);
  assert.equal(outsideBrowserBlocks({ unreadable: 'EACCES' }, { now: 3000, log, state: fresh() }), false);
});

test('a process list that times out holds admission for 60 seconds, then grants with the reason logged', () => {
  const logs = [];
  const log = line => logs.push(line);
  const timedOut = { unreadable: 'ETIMEDOUT' };
  const state = fresh();
  const t0 = Date.parse('2026-11-21T13:00:00Z');
  assert.equal(outsideBrowserBlocks(timedOut, { now: t0, log, state }), true, 'holds at once');
  assert.equal(outsideBrowserBlocks(timedOut, { now: t0 + 59000, log, state }), true, 'still holds inside the bound');
  assert.deepEqual(logs, []);
  assert.equal(outsideBrowserBlocks(timedOut, { now: t0 + 60000, log, state }), false, 'grants after the bound');
  assert.equal(outsideBrowserBlocks(timedOut, { now: t0 + 90000, log, state }), false);
  assert.deepEqual(logs, ['process list unreadable (ETIMEDOUT) for 60 s; granting local browser work without it']);
});

test('a readable list starts the bound again when it next fails', () => {
  const state = fresh();
  const t0 = Date.parse('2026-11-21T13:00:00Z');
  assert.equal(outsideBrowserBlocks({ unreadable: 'EIO' }, { now: t0, log: () => {}, state }), true);
  assert.equal(outsideBrowserBlocks([], { now: t0 + 30000, log: () => {}, state }), false);
  assert.equal(outsideBrowserBlocks({ unreadable: 'EIO' }, { now: t0 + 61000, log: () => {}, state }), true, 'the bound starts again from the new failure');
});

test('a queued browser is granted at once when the process list is denied', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-denied-list-'));
  try {
    const denied = legacyHeadlessRoots({ run: failing('EPERM') });
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: pid => pid === process.pid ? 'this process' : null, isBlocked: () => outsideBrowserBlocks(denied, { log: () => {}, state: fresh() }) });
    const release = await queue.acquire({ timeoutMs: 3000 });
    await release();
  } finally { await rm(root, { recursive: true, force: true }); }
});

// A fake process list: the ps lines an agent-browser daemon's Chrome and a new Chrome would print, with their start times.
const OLD_START = 'Sat Nov 21 03:47:33 2026';
const NEW_START = 'Sat Nov 21 04:40:10 2026';
const fakePs = (...rows) => (program, args) => args[0] === '-axo'
  ? rows.map(row => ` ${row.pid} ${row.comm}`).join('\n') + '\n'
  : rows.map(row => `${row.pid} ${row.ppid} ${row.started} ${row.command}`).join('\n') + '\n';
const daemonChrome = { pid: 53510, ppid: 53289, started: OLD_START, comm: '/Users/example/.agent-browser/browsers/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', command: '/Users/example/.agent-browser/browsers/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless=new' };
const minutesAfter = (start, minutes) => Date.parse(start) + minutes * 60000;

test('an old outside headless browser (an agent-browser daemon\'s, 53 minutes up) no longer blocks browser admission, and is logged once', () => {
  const roots = legacyHeadlessRoots({ run: fakePs(daemonChrome), inspect: () => OLD_START });
  assert.deepEqual(roots.map(row => row.pid), [53510]);
  const logs = [];
  const log = line => logs.push(line);
  const now = minutesAfter(OLD_START, 53);
  assert.equal(ADMISSION.outside_browser_wait_minutes, 10);
  assert.equal(outsideBrowserBlocks(roots, { now, log }), false);
  assert.equal(outsideBrowserBlocks(roots, { now: now + 1000, log }), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /outside browser pid 53510 since Sat Nov 21 03:47:33 2026 no longer holds local browser work/);
});

test('a young outside headless browser still blocks, and so does one whose start time cannot be read', () => {
  const roots = legacyHeadlessRoots({ run: fakePs({ ...daemonChrome, started: NEW_START }), inspect: () => NEW_START });
  const log = () => assert.fail('a browser inside the wait is not logged as released');
  assert.equal(outsideBrowserBlocks(roots, { now: minutesAfter(NEW_START, 2), log }), true);
  assert.equal(outsideBrowserBlocks([{ pid: 1, process_started: 'not a time' }], { now: minutesAfter(OLD_START, 500), log }), true);
});

test('an old outside browser that is still in the list does not block a queued browser, through the whole queue', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-old-outside-'));
  try {
    const roots = legacyHeadlessRoots({ run: fakePs(daemonChrome), inspect: () => OLD_START });
    const now = minutesAfter(OLD_START, 53);
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: pid => pid === process.pid ? 'this process' : null, isBlocked: () => outsideBrowserBlocks(roots, { now, log: () => {} }) });
    const release = await queue.acquire({ timeoutMs: 3000 });
    await release();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a fresh outside browser alongside an old one still blocks until the fresh one is past the wait', () => {
  const roots = [
    { pid: 53510, process_started: OLD_START, command: 'chrome --headless' },
    { pid: 60001, process_started: NEW_START, command: 'chrome --headless' },
  ];
  assert.equal(outsideBrowserBlocks(roots, { now: minutesAfter(NEW_START, 1), log: () => {} }), true);
  assert.equal(outsideBrowserBlocks(roots, { now: minutesAfter(NEW_START, 11), log: () => {} }), false);
});

test('an unavailable identity probe never reclaims a live browser lease', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-live-identity-'));
  const owner = { pid: 812, process_started: 'existing process', token: 'kept-live-owner' };
  try {
    await writeFile(join(root, 'owner.json'), JSON.stringify(owner));
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: pid => pid === process.pid ? 'this process' : 'unverified-live-process' });
    await assert.rejects(queue.acquire({ timeoutMs: 300 }), /Timed out/);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'owner.json'), 'utf8')), owner);
    assert.deepEqual(await readdir(join(root, 'tickets')), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a lease recorded while its process probe was unavailable is kept while its PID is alive', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-unverified-'));
  try {
    await mkdir(join(root, 'tickets'), { recursive: true });
    await writeFile(join(root, 'owner.json'), JSON.stringify({ pid: process.pid, process_started: 'unverified-live-process', token: 'held' }));
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: () => 'Mon Oct 12 08:01:02 2026' });
    await assert.rejects(queue.acquire({ timeoutMs: 300 }), /Timed out/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('admission proceeds when the process probe is unavailable for this process', async () => {
  const root = tempFolder(join(tmpdir(), 'trillion-browser-probe-'));
  try {
    const queue = createBrowserAdmissionQueue(root, { inspectProcess: () => 'unverified-live-process' });
    const release = await queue.acquire({ timeoutMs: 1000 });
    await release();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a browser wait that runs out names the outside browser that holds it: pid, start time and command', () => {
  const timeout = new Error('Timed out after 600000 ms waiting for the local browser.');
  const named = namedHolderError(timeout, [{ pid: 53510, process_started: OLD_START, command: '/Users/example/.agent-browser/Google Chrome for Testing --headless=new' }]);
  assert.equal(named.code, 'browser_held');
  assert.match(named.message, /^Timed out after 600000 ms waiting for the local browser\. Held by: pid 53510 since Sat Nov 21 03:47:33 2026: \/Users\/example/);
  assert.match(namedHolderError(timeout, { unreadable: 'EPERM' }).message, /process list could not be read \(EPERM\)/);
  const other = new Error('something else');
  assert.equal(namedHolderError(other, []), other, 'an error that is not a timeout is passed on as it is');
});

test('a process that holds the claim shares it with its next browser, and the claim goes back when the last one closes', async () => {
  const root = tempFolder(join(tmpdir(), 'browser-admission-shared-'));
  try {
    const queue = createBrowserAdmissionQueue(root);
    let asked = 0;
    const acquire = sharedPerProcess(options => { asked += 1; return queue.acquire(options); });
    // Two browsers of one process at once (a parity check's old and new page): one claim, never a wait on itself.
    const [first, second] = await Promise.all([acquire({ timeoutMs: 3000 }), acquire({ timeoutMs: 3000 })]);
    assert.equal(asked, 1, 'the second browser joined the claim the process already held');
    // Another process's queue (here a second ticket on the same root) still waits while any of them is open.
    await first();
    await first();
    await assert.rejects(queue.acquire({ timeoutMs: 300 }), /Timed out/, 'one browser of the process is still open');
    await second();
    const next = await queue.acquire({ timeoutMs: 3000 });
    await next();
    // A later browser of the process takes a new claim.
    const again = await acquire({ timeoutMs: 3000 });
    assert.equal(asked, 2);
    await again();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a claim that could not be taken is not shared: the next browser asks the queue again', async () => {
  let asked = 0;
  const acquire = sharedPerProcess(async () => { asked += 1; if (asked === 1) throw new Error('Timed out after 1 ms waiting for the local browser.'); return async () => {}; });
  await assert.rejects(acquire(), /Timed out/);
  const release = await acquire();
  assert.equal(asked, 2);
  await release();
});
