// The Files stream (do-work/files-stream.mjs) over a made-up reader: bytes come back exact for any range, the blocks ahead are
// asked as a few long runs instead of one call a block, a run that breaks leaves its blocks to their own reads, and an identity
// of the wrong shape is refused. Run: node --test tools/live-namespace/tests/files_stream.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedSharedReader, directReader, roadOf, startDirect, startShared, streamServer, streamVersion } from '../do-work/files-stream.mjs';
import { DatabaseSync } from 'node:sqlite';
import { callerReadBudget, noLimitBytes, releaseCaller, releaseOf, reserveCallerRead } from '../do-work/caller-read-budget.mjs';
import { book, released } from './released-callers.mjs';

released(['unnamed', 'lane-a', 'lane-b', 'capped', 'other', 'cutter', 'pose', 'describe']);

const identity = '1f:' + 'ab'.repeat(32);
const size = 37 * 1024 * 1024 + 12345;
const source = Buffer.alloc(size);
for (let i = 0; i + 4 <= size; i += 4) source.writeUInt32LE(i >>> 0, i);

function reader({ breakRunsAt = null, pause = 5 } = {}) {
  const calls = [];
  calls.most = 0;
  let live = 0;
  const read = async (id, offset, length, limit, onPart) => {
    calls.push({ offset, length, streamed: Boolean(onPart) });
    calls.most = Math.max(calls.most, ++live);
    try { return await reading(id, offset, length, onPart); } finally { live--; }
  };
  const reading = async (id, offset, length, onPart) => {
    if (id !== identity || offset + length > size) throw Object.assign(new Error('refused'), { permanent: true });
    await new Promise(resolve => setTimeout(resolve, pause));
    const bytes = source.subarray(offset, offset + length);
    if (!onPart) return { total: size, bytes: Buffer.from(bytes) };
    for (let at = 0; at < bytes.length; at += 300_000) {
      if (breakRunsAt !== null && length > 2 * 1024 * 1024 && at >= breakRunsAt) throw new Error('the range broke');
      onPart(size, bytes.subarray(at, Math.min(bytes.length, at + 300_000)));
    }
    return { total: size, bytes: null };
  };
  return { read, calls };
}

async function serving(read, run) {
  const { server, route } = streamServer({ identities: [identity], read, waitSeconds: 5 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try { await run(base); } finally { server.closeAllConnections(); server.close(); }
}

async function get(url, range) {
  const response = await fetch(url, range ? { headers: { range } } : {});
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()), headers: response.headers };
}

test('every range comes back byte for byte, from the start, the middle and the end', async () => {
  const { read } = reader();
  await serving(read, async base => {
    for (const [first, end] of [[0, 1023], [20_000_001, 20_000_001 + 5_000_000], [size - 7, size - 1], [3 * 1024 * 1024 - 1, 3 * 1024 * 1024]]) {
      const got = await get(base + identity, `bytes=${first}-${end}`);
      assert.equal(got.status, 206);
      assert.equal(got.headers.get('content-range'), `bytes ${first}-${end}/${size}`);
      assert.ok(got.bytes.equals(source.subarray(first, end + 1)), `bytes ${first}-${end}`);
    }
    const whole = await get(base + identity);
    assert.equal(whole.status, 200);
    assert.ok(whole.bytes.equals(source));
  });
});

test('a long read is asked as a few runs, not one call a block, and no size call comes first', async () => {
  const { read, calls } = reader();
  await serving(read, async base => {
    const got = await get(base + identity, `bytes=0-${32 * 1024 * 1024 - 1}`);
    assert.ok(got.bytes.equals(source.subarray(0, 32 * 1024 * 1024)));
  });
  assert.equal(calls[0].offset, 0);
  assert.equal(calls[0].length, 64 * 1024, 'the first call is the first bytes asked (at most 64 KiB), which also gives the size');
  assert.ok(calls.every(call => call.length > 1), 'no one-byte size call');
  assert.ok(calls.length <= 4, `32 MiB took ${calls.length} calls`);
});

test('a window moving one block at a time still asks whole runs, never one block a call', async () => {
  const { read, calls } = reader();
  await serving(read, async base => {
    const first = 3 * 1024 * 1024 + 17, end = first + 30 * 1024 * 1024;
    const got = await get(base + identity, `bytes=${first}-${end}`);
    assert.ok(got.bytes.equals(source.subarray(first, end + 1)));
  });
  const singles = calls.filter(call => call.streamed && call.length === 2 * 1024 * 1024);
  assert.ok(singles.length <= 1, JSON.stringify(calls));
  assert.ok(calls.length <= 6, `30 MiB took ${calls.length} calls`);
});

test('a long read keeps more than one long call going at once', async () => {
  const { read, calls } = reader({ pause: 40 });
  await serving(read, async base => {
    const got = await get(base + identity, `bytes=0-${size - 1}`);
    assert.ok(got.bytes.equals(source));
  });
  assert.ok(calls.most >= 2, `at most ${calls.most} call(s) at once`);
  assert.ok(calls.filter(call => call.length === 32 * 1024 * 1024).length >= 1, 'runs are 32 MiB, the most one Files read gives');
});

test('a run that breaks part way keeps the blocks it delivered, and the bytes are still exact', async () => {
  const { read, calls } = reader({ breakRunsAt: 3 * 1024 * 1024 });
  await serving(read, async base => {
    const got = await get(base + identity, `bytes=1000-${20 * 1024 * 1024}`);
    assert.equal(got.status, 206);
    assert.ok(got.bytes.equals(source.subarray(1000, 20 * 1024 * 1024 + 1)));
  });
  // Each run that broke handed its delivered blocks over; the blocks it had not delivered were asked again from there.
  for (const call of calls.filter(call => call.streamed)) assert.ok(call.offset % (2 * 1024 * 1024) === 0, 'runs start on a block');
  assert.ok(calls.length <= 12, `a broken range took ${calls.length} calls`);
});

test('a first request in the middle costs one call, at its own place, for the bytes it asked', async () => {
  const { read, calls } = reader({ pause: 50 });
  await serving(read, async base => {
    const middle = 30 * 1024 * 1024 + 5;
    const got = await get(base + identity, `bytes=${middle}-${middle + 99}`);
    assert.ok(got.bytes.equals(source.subarray(middle, middle + 100)));
  });
  assert.deepEqual(calls.map(call => [call.offset, call.length]), [[30 * 1024 * 1024 + 5, 100]]);
});

test('an identity of the wrong shape is refused and one not served is not found', async () => {
  const { read, calls } = reader();
  await serving(read, async base => {
    assert.equal((await get(base + '1f:nothex')).status, 400);
    assert.equal((await get(base + '1f:' + '0'.repeat(64))).status, 404);
    assert.equal((await get(base + '../etc/passwd')).status, 404);
  });
  assert.equal(calls.length, 0);
  assert.throws(() => streamServer({ identities: ['/Recordings/a.mp4'], read }), /must match/);
});

test('the direct road is named by held_value_reader in the run-sql settings of the OS account\'s home; no file is the engine road, a file without one is refused by name', () => {
  const here = process.execPath;
  const homes = mkdtempSync(join(tmpdir(), 'files-road-'));
  const home = name => { const at = join(homes, name); mkdirSync(join(at, '.config', 'run-sql-in-my-database'), { recursive: true }); return at; };
  const keep = (at, kept) => writeFileSync(join(at, '.config', 'run-sql-in-my-database', 'settings.json'), JSON.stringify(kept));
  const withReader = home('with'); keep(withReader, { held_value_reader: ['sh', '/a/reader.sh'], local_reader: ['x'] });
  const without = home('without'); keep(without, { local_reader: ['x'] });
  const none = join(homes, 'none');
  try {
    const direct = roadOf({ FILES_PROGRAM: here }, withReader);
    assert.deepEqual([direct.road, direct.reader], ['direct', ['sh', '/a/reader.sh']]);
    assert.equal(roadOf({ FILES_PROGRAM: here }, none).road, 'engine', 'no settings file: the engine road');
    assert.throws(() => roadOf({ FILES_PROGRAM: here }, without), /held_value_reader is not set in .*without\/.config\/run-sql-in-my-database\/settings.json/);
    assert.throws(() => roadOf({ FILES_PROGRAM: '/no/such/program' }, withReader), /the Files program \/no\/such\/program is not on this computer/);
    // The old environment names choose nothing now, and HOME (a woken run's own folder) is never where the settings are read.
    assert.equal(roadOf({ FILES_PROGRAM: here, FILES_VAULT_READER: here, FILES_ROAD: 'direct', HOME: withReader }, none).road, 'engine');
    assert.match(roadOf({ HOME: '/h', XDG_STATE_HOME: '/s' }, none).state, /^\/s\/live-namespace\/reads$/);
  } finally { rmSync(homes, { recursive: true, force: true }); }
});

test('the vault reader is looked for in the OS account\'s home even when HOME is a run\'s own folder', () => {
  const runFolder = mkdtempSync(join(tmpdir(), 'files-run-'));
  try {
    const module = 'import { settingsFile } from ' + JSON.stringify(new URL('../do-work/vault-reader.mjs', import.meta.url).href) + '; console.log(settingsFile());';
    const said = spawnSync(process.execPath, ['--input-type=module', '-e', module], { env: { ...process.env, HOME: runFolder }, encoding: 'utf8' });
    assert.equal(said.status, 0, said.stderr);
    assert.equal(said.stdout.trim(), join(userInfo().homedir, '.config', 'run-sql-in-my-database', 'settings.json'));
  } finally { rmSync(runFolder, { recursive: true, force: true }); }
});

test('many readers at once read each byte from Files once: read is within 5% of what was served', async () => {
  const many = 24, each = 40 * 1024 * 1024 + 777;
  const ids = [...Array(many).keys()].map(i => '1f:' + i.toString(16).padStart(2, '0').repeat(32));
  let fetched = 0;
  const read = async (id, offset, length, limit, onPart) => {
    await new Promise(resolve => setTimeout(resolve, 10));
    fetched += length;
    const bytes = Buffer.alloc(length, ids.indexOf(id));
    if (!onPart) return { total: each, bytes };
    for (let at = 0; at < length; at += 1 << 20) onPart(each, bytes.subarray(at, Math.min(length, at + (1 << 20))));
    return { total: each, bytes: null };
  };
  const { server, route } = streamServer({ identities: ids, read });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try {
    await Promise.all(ids.map(async (id, at) => {
      const response = await fetch(base + id, { headers: { range: 'bytes=0-' } });
      let got = 0;
      // A slow reader, as a decoder is: the others' read-ahead must not push its blocks out before it reaches them.
      for await (const piece of response.body) {
        assert.ok(piece.every(byte => byte === at));
        got += piece.length;
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(got, each);
    }));
    const status = await (await fetch(base + 'status')).json();
    assert.equal(status.source_bytes, many * each);
    assert.ok(status.read_bytes <= 1.05 * many * each, `read ${status.read_bytes} for ${many * each} served`);
    assert.equal(fetched, status.read_bytes);
  } finally { server.closeAllConnections(); server.close(); }
});

test('a reader that goes away part way lets go of its read-ahead, and the next reader is served whole', async () => {
  const { read } = reader({ pause: 20 });
  await serving(read, async base => {
    const controller = new AbortController();
    const response = await fetch(base + identity, { headers: { range: 'bytes=0-' }, signal: controller.signal });
    await response.body.getReader().read();
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 300));
    const after = await (await fetch(base + 'status')).json();
    assert.equal(after.readers, 0);
    assert.equal(after.ahead_blocks, 0, 'the read-ahead of a reader gone is not held for it');
    const got = await get(base + identity, `bytes=${20 * 1024 * 1024}-${size - 1}`);
    assert.ok(got.bytes.equals(source.subarray(20 * 1024 * 1024)));
    const done = await (await fetch(base + 'status')).json();
    assert.equal(done.ahead_blocks, 0);
  });
});

test('Files is asked for no more than the caller takes: ranges with an end within 5%, an open range at most twice while short and half again once long', async () => {
  const mib = 1024 * 1024;
  for (const [range, taken, most] of [
    ['bytes=1000-2023', 1024, 1.05], [`bytes=${3 * mib + 7}-${3 * mib + 7 + 65535}`, 65536, 1.05],
    [`bytes=${5 * mib + 11}-${7 * mib + 10}`, 2 * mib, 1.05], [`bytes=${mib + 3}-${mib + 3 + 30 * mib - 1}`, 30 * mib, 1.05],
    [`bytes=${9 * mib}-`, 2 * mib, 2.05], [`bytes=${9 * mib}-`, 20 * mib, 1.6],
  ]) {
    let fetched = 0, served = 0;
    const { read } = reader();
    const counted = async (...args) => { fetched += args[2]; return read(...args); };
    await serving(counted, async base => {
      const controller = new AbortController();
      const response = await fetch(base + identity, { headers: { range }, signal: controller.signal });
      const pieces = response.body.getReader();
      let got = 0;
      while (got < taken) {
        const { value, done } = await pieces.read();
        if (done) break;
        got += value.length;
      }
      controller.abort();
      await new Promise(resolve => setTimeout(resolve, 200));
      // What the server handed on (a socket holds some the caller had not read yet when it went away) is what it was asked for.
      served = (await (await fetch(base + 'status/' + identity)).json()).requested;
    });
    assert.ok(served >= taken);
    assert.ok(fetched <= most * served + 64 * 1024, `${range} served ${served}: Files was asked ${fetched} (${(fetched / served).toFixed(2)} times)`);
  }
});

test('the stream names its version to the program, which refuses an older stream and serves the current one', async () => {
  const least = JSON.parse(readFileSync(fileURLToPath(new URL('../src/serve/reads.json', import.meta.url)), 'utf8')).least_stream_version;
  assert.ok(streamVersion >= least, `this stream (${streamVersion}) is older than the program serves (${least})`);
  // A stand-in program with the real one's rule (src/serve/reads.rs stream_is_current): it starts only for a version it serves.
  const fake = fileURLToPath(new URL('./fixtures/serve-reads-version-check.mjs', import.meta.url));
  const settings = fileURLToPath(new URL('../on-a-computer/send-files-settings.json', import.meta.url));
  const reader = [fileURLToPath(new URL('./fixtures/no-held-value.sh', import.meta.url))];
  const current = await startDirect({ program: fake, reader, state: '/nowhere', settings });
  assert.match(current.base, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/);
  current.run.kill();
  // A copy from before versions starts the program with no --stream-version: refused, naming where the current stream is.
  const old = spawnSync(process.execPath, [fake, 'serve-reads', '--state', '/nowhere', '--settings', settings], { encoding: 'utf8', input: '' });
  assert.notEqual(old.status, 0);
  assert.match(old.stderr, /older than this program serves .*files-stream\.mjs of Workshop main/);
  const older = spawnSync(process.execPath, [fake, 'serve-reads', '--state', '/nowhere', '--stream-version', String(least - 1)], { encoding: 'utf8', input: '' });
  assert.notEqual(older.status, 0);
});

test('the status counts bytes by caller: served and read from Files, named by ?caller= or the stream option', async () => {
  const { read } = reader();
  const { server, route } = streamServer({ identities: [identity], read, caller: 'lane-a' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try {
    assert.ok((await get(base + identity, 'bytes=0-99999')).bytes.equals(source.subarray(0, 100000)));
    assert.ok((await get(base + identity + '?caller=lane-b', `bytes=${20 * 1024 * 1024}-${20 * 1024 * 1024 + 4999}`)).bytes
      .equals(source.subarray(20 * 1024 * 1024, 20 * 1024 * 1024 + 5000)));
    const status = await (await fetch(base + 'status')).json();
    assert.equal(status.version, streamVersion);
    assert.equal(status.callers['lane-a'].served_bytes, 100000);
    assert.equal(status.callers['lane-b'].served_bytes, 5000);
    assert.ok(status.callers['lane-b'].read_bytes >= 5000 && status.callers['lane-b'].read_bytes <= 5000 * 1.05, JSON.stringify(status.callers));
    assert.equal(status.callers['lane-a'].read_bytes + status.callers['lane-b'].read_bytes, status.read_bytes);
  } finally { server.closeAllConnections(); server.close(); }
});

test('a decoder opened again on the same recording reads its header and index from kept pieces, not from Files again', async () => {
  const { read, calls } = reader({ pause: 20 });
  await serving(read, async base => {
    // What a frame grab asks first: the start, the index at the end, then a little at its place.
    const grab = async place => {
      for (const [range, take] of [['bytes=0-', 100_000], [`bytes=${size - 50_000}-`, 50_000], [`bytes=${place}-`, 300_000]]) {
        const controller = new AbortController();
        const response = await fetch(base + identity, { headers: { range }, signal: controller.signal });
        const pieces = response.body.getReader();
        let got = 0;
        while (got < take) {
          const { value, done } = await pieces.read();
          if (done) break;
          got += value.length;
        }
        controller.abort();
      }
    };
    await grab(10 * 1024 * 1024);
    await new Promise(resolve => setTimeout(resolve, 100));
    const first = calls.length;
    await grab(10 * 1024 * 1024 + 50_000);
    await new Promise(resolve => setTimeout(resolve, 100));
    // Nothing the first grab had is asked again (the header, the index, the place). The open range at the start may still ask
    // the piece after the last it kept, as long as the one it reads, while it serves (timing decides whether the reader is still
    // there), so a few new calls may come, never one over bytes already had.
    const again = calls.slice(first);
    const had = calls.slice(0, first);
    const overlaps = again.filter(call => had.some(old => call.offset < old.offset + old.length && old.offset < call.offset + call.length));
    assert.deepEqual(overlaps, [], `the second grab asked Files again for bytes it had: ${JSON.stringify(overlaps)}`);
    assert.ok(again.length <= 2, `the second grab asked Files ${again.length} times: ${JSON.stringify(again)}`);
  });
});

test('every stream on this computer shares one Files program: started once, found again by the next, started again when rebuilt', async () => {
  // A stand-in program with the real one's start rule, started through a small file of its own here, so a rebuild (a new file
  // at the same path) can be made.
  const state = mkdtempSync(join(tmpdir(), 'shared-reader-'));
  const program = join(state, 'serve-reads');
  const build = () => {
    writeFileSync(program + '.new', '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' +
      JSON.stringify(fileURLToPath(new URL('./fixtures/serve-reads-version-check.mjs', import.meta.url))) + ' "$@"\n', { mode: 0o755 });
    renameSync(program + '.new', program);
  };
  build();
  const road = { program, reader: [fileURLToPath(new URL('./fixtures/no-held-value.sh', import.meta.url))], state,
    settings: fileURLToPath(new URL('../on-a-computer/send-files-settings.json', import.meta.url)) };
  const pids = [];
  const pidOf = () => JSON.parse(readFileSync(join(state, 'shared-reader.json'), 'utf8')).pid;
  try {
    // Three streams starting at once: one program.
    const firsts = await Promise.all([1, 2, 3].map(() => startShared(road, { idleSeconds: 30 })));
    pids.push(pidOf());
    assert.equal(new Set(firsts.map(first => first.base)).size, 1);
    assert.ok(firsts.every(first => first.shared && first.run === null));
    // A later stream finds it, in well under a second.
    const began = performance.now();
    const later = await startShared(road, { idleSeconds: 30 });
    assert.equal(later.base, firsts[0].base);
    assert.ok(performance.now() - began < 1000, `found again in ${Math.round(performance.now() - began)} ms`);
    assert.equal(pidOf(), pids[0]);
    // The program rebuilt (a new file at the same path): a new run, never the old build.
    build();
    const rebuilt = await startShared(road, { idleSeconds: 30 });
    pids.push(pidOf());
    assert.notEqual(rebuilt.base, firsts[0].base);
    assert.notEqual(pids[1], pids[0]);
    // A run that ended is not found: the next stream starts one.
    process.kill(pids[1]);
    await new Promise(resolve => setTimeout(resolve, 200));
    const after = await startShared(road, { idleSeconds: 30 });
    pids.push(pidOf());
    assert.notEqual(after.base, rebuilt.base);
  } finally {
    for (const pid of pids) try { process.kill(pid); } catch { /* already ended */ }
  }
});

test('a bounded reader reuses the shared program, reserves retries, and refuses before an uncovered attempt', async () => {
  const state = mkdtempSync(join(tmpdir(), 'bounded-shared-reader-'));
  const road = { program: process.execPath, state };
  const named = join(state, 'shared-reader.json');
  const route = '/' + 'a'.repeat(32) + '/';
  const calls = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === route + 'alive') {
      response.writeHead(200).end();
      return;
    }
    assert.equal(url.pathname, route + 'span');
    calls.push({ identity: url.searchParams.get('identity'), offset: url.searchParams.get('offset'),
      length: url.searchParams.get('length') });
    response.writeHead(503, { 'content-type': 'application/json' }).end('{"code":"busy"}');
  });
  const reserved = [];
  const reserve = async (length, request) => {
    reserved.push({ length, ...request });
    if (reserved.length === 2) throw Object.assign(new Error('the limit is spent'), { code: 'read_cap_reached' });
  };
  try {
    await assert.rejects(boundedSharedReader(reserve, road), /existing shared Files reader is unavailable/);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const facts = statSync(road.program);
    const program = [facts.dev, facts.ino, facts.size, Math.round(facts.ctimeMs)].join(':');
    writeFileSync(named, JSON.stringify({ pid: process.pid, program, stream_version: streamVersion,
      base: 'http://127.0.0.1:' + server.address().port + route }));
    const read = await boundedSharedReader(reserve, road);
    await assert.rejects(read.call('read_file_span', { identity }), /Use the bounded Files range reader/);
    await assert.rejects(read(identity, 10, 25, 2), { code: 'read_cap_reached', permanent: true });
    assert.deepEqual(reserved, [{ identity, offset: 10, length: 25 }, { identity, offset: 10, length: 25 }]);
    assert.deepEqual(calls, [{ identity, offset: '10', length: '25' }]);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(state, { recursive: true, force: true });
  }
});

test('the engine road finds the installed command\'s local door when the caller names no command', async () => {
  const { siteFor, shellModule } = await import('../do-work/files-stream.mjs');
  const shell = await import(new URL('./fixtures/shell-with-one-site.mjs', import.meta.url).href);
  // No `invoked`: the site is the installed command's, so the door is found (it was "unavailable" before).
  const site = siteFor(shell);
  assert.equal(site.cli, 'installed-site');
  shell.speakFor(site);
  assert.equal(shell.findLocalDoor(), 'http://127.0.0.1:8788/mcp');
  // A command the caller names still wins.
  assert.equal(siteFor(shell, '/usr/local/bin/other').cli, 'other');
  // With no option at all, the engine road uses the shell module beside this tool in the same Workshop.
  assert.match(shellModule, /tools\/use-your-tools-from-a-shell\/do-work\/command\.mjs$/);
});

test('a cold render never reads more from Files than its readers asked plus the read-ahead they earned', async () => {
  // A cold render as a decoder reads one recording: its header, its index at the end, a long open read of the picture from a
  // place, a seek and another open read, each given up part way. What Files sends may exceed what the readers took only by the
  // read-ahead each open read earned (half of what it took), plus each request's first 64 KiB; never a widened block or window
  // (Dec 2 2026: 364 GB came from the byte store for far fewer delivered).
  const { read, calls } = reader();
  let taken = 0, requests = 0, earned = 0;
  await serving(read, async base => {
    for (const [range, take, open] of [
      ['bytes=0-65535', 65_536, false],
      [`bytes=${size - 300_000}-`, 300_000, true],
      [`bytes=${4 * 1024 * 1024}-`, 18 * 1024 * 1024, true],
      [`bytes=${30 * 1024 * 1024}-`, 3 * 1024 * 1024, true],
      ['bytes=100000-199999', 100_000, false],
    ]) {
      const controller = new AbortController();
      const response = await fetch(base + identity, { headers: { range }, signal: controller.signal });
      const pieces = response.body.getReader();
      let got = 0;
      while (got < take) {
        const { value, done } = await pieces.read();
        if (done) break;
        got += value.length;
      }
      controller.abort();
      await new Promise(resolve => setTimeout(resolve, 150));
      // What the stream handed this reader (a socket holds some it had not read yet when it went away): the stream's own count.
      const served = Object.values((await (await fetch(base + 'status')).json()).callers)
        .reduce((total, caller) => total + caller.served_bytes, 0);
      const handed = served - taken;
      assert.ok(handed >= got);
      taken = served;
      requests += 1;
      if (open) earned += handed / 2;
    }
  });
  const fetched = calls.reduce((total, call) => total + call.length, 0);
  const most = taken + earned + requests * 64 * 1024;
  assert.ok(fetched <= most, `Files sent ${fetched} bytes for ${taken} taken (at most ${most}: taken, ${earned} earned, ${requests} first reads)`);
});

test('a file shorter than the first read opens with an open range, at once, through a stream already running', async () => {
  // Files refuses a span that runs past the end of the file, as the program does (the span must lie inside the file).
  const small = '1f:' + 'cd'.repeat(32);
  const bytes = source.subarray(0, 64_401);
  const asked = [];
  const read = async (id, offset, length) => {
    asked.push({ offset, length });
    if (id === identity) return { total: size, bytes: Buffer.from(source.subarray(offset, offset + length)) };
    if (id !== small || offset + length > bytes.length) {
      throw Object.assign(new Error('Files rejected the raw range (original_input_refused)'), { permanent: true });
    }
    return { total: bytes.length, bytes: Buffer.from(bytes.subarray(offset, offset + length)) };
  };
  const { server, route } = streamServer({ identities: [identity, small], read, waitSeconds: 5 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try {
    // The stream is already serving another recording when the new, small one is first opened.
    assert.equal((await get(base + identity, 'bytes=0-999')).status, 206);
    for (const range of ['bytes=0-', null, 'bytes=60000-']) {
      const got = await get(base + small, range);
      assert.equal(got.status, range ? 206 : 200, String(range));
      const first = range ? Number(/\d+/.exec(range)[0]) : 0;
      assert.ok(got.bytes.equals(bytes.subarray(first)), String(range));
    }
    // Asked once past the end, then one byte for the size, then what was asked.
    assert.ok(asked.filter(call => call.offset + call.length > bytes.length && call.length > 1).length <= 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a caller\'s read budget: the stream never reads more for it, then refuses it for good; other callers read on', async () => {
  const { read, calls } = reader();
  const cap = 5 * 1024 * 1024;
  await serving(read, async base => {
    // The budget comes with the address. A long read stops where the next Files read would pass it.
    const long = await fetch(base + identity + '?caller=capped&read_cap_bytes=' + cap, { headers: { range: 'bytes=0-' } })
      .then(response => response.arrayBuffer()).then(() => 'whole', () => 'ended early');
    assert.equal(long, 'ended early');
    let status = (await (await fetch(base + 'status')).json()).callers;
    assert.ok(status.capped.read_bytes <= cap, JSON.stringify(status.capped));
    assert.deepEqual([status.capped.read_cap_bytes, status.capped.read_cap_reached], [cap, true]);
    // From then on, every request of that caller is refused at once, even for bytes already kept, and a higher budget is not
    // taken.
    for (const address of [base + identity + '?caller=capped', base + identity + '?caller=capped&read_cap_bytes=' + 10 * cap]) {
      const refused = await fetch(address, { headers: { range: 'bytes=0-99' } });
      assert.equal(refused.status, 403);
      assert.equal((await refused.json()).code, 'read_cap_reached');
    }
    // Another caller is not touched by it, and its own budget holds for it alone.
    const other = await get(base + identity + '?caller=other&read_cap_bytes=' + 3 * cap, `bytes=${20 * 1024 * 1024}-${20 * 1024 * 1024 + 99999}`);
    assert.equal(other.status, 206);
    assert.ok(other.bytes.equals(source.subarray(20 * 1024 * 1024, 20 * 1024 * 1024 + 100000)));
    status = (await (await fetch(base + 'status')).json()).callers;
    assert.equal(status.other.read_cap_reached, false);
    assert.ok(status.capped.read_bytes <= cap);
  });
  assert.ok(calls.length > 0);
});

test('a budget given when the stream starts holds for its own caller', async () => {
  const { read } = reader();
  const { server, route } = streamServer({ identities: [identity], read, caller: 'lane-a', read_cap_bytes: 1024 * 1024 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try {
    assert.equal((await get(base + identity, 'bytes=0-99999')).status, 206);
    // A range that would take the caller past its budget is not read: its answer ends (its head was already sent) or is refused.
    const past = await fetch(base + identity, { headers: { range: `bytes=${10 * 1024 * 1024}-${12 * 1024 * 1024}` } })
      .then(response => response.status === 403 ? 'refused' : response.arrayBuffer().then(() => 'whole', () => 'ended early'), () => 'ended early');
    assert.notEqual(past, 'whole');
    const refused = await fetch(base + identity, { headers: { range: 'bytes=0-99' } });
    assert.equal(refused.status, 403);
    const status = (await (await fetch(base + 'status')).json()).callers['lane-a'];
    assert.ok(status.read_bytes <= 1024 * 1024 && status.read_cap_reached, JSON.stringify(status));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a caller that holds names its hold on every read, releases it when it asks, and every hold ends with the stream', async () => {
  const holds = [];
  const released = [];
  const { read } = reader();
  const holdingRead = Object.assign(async (id, offset, length, limit, onPart, extra) => {
    holds.push(extra?.hold ?? null);
    return read(id, offset, length, limit, onPart);
  }, {
    release: async (holder, only) => { released.push(only ? holder + ' ' + only : holder); return { released_blocks: 3 }; },
    holds: async () => Object.fromEntries(holds.filter(Boolean).map(holder => [holder, { [identity]: 4096 }])),
  });
  const { server, route, releaseAll } = streamServer({ identities: [identity], read: holdingRead, waitSeconds: 5 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try {
    assert.equal((await get(base + identity + '?caller=pose&hold=1', 'bytes=0-99999')).status, 206);
    assert.equal((await get(base + identity + '?caller=other', `bytes=${30 * 1024 * 1024}-${30 * 1024 * 1024 + 9999}`)).status, 206);
    const named = holds.filter(Boolean);
    assert.ok(named.length >= 1 && named.every(holder => /^[0-9a-f]{8}:pose$/.test(holder)), JSON.stringify(holds));
    assert.ok(holds.includes(null), 'a caller that does not hold names none');
    const pose = (await (await fetch(base + 'status')).json()).callers.pose;
    assert.deepEqual([pose.holding, pose.held_bytes_by_identity], [true, { [identity]: 4096 }]);
    // Released on one recording: the hold stays for the rest.
    assert.deepEqual(await (await fetch(base + 'release?caller=pose&identity=' + identity)).json(),
      { caller: 'pose', identity, released: { released_blocks: 3 } });
    assert.deepEqual(released, [named[0] + ' ' + identity]);
    assert.equal((await (await fetch(base + 'status')).json()).callers.pose.holding, true);
    released.length = 0;
    // Released when it asks; a second release has nothing left.
    assert.deepEqual(await (await fetch(base + 'release?caller=pose')).json(), { caller: 'pose', released: { released_blocks: 3 } });
    assert.deepEqual(released, [named[0]]);
    assert.equal((await (await fetch(base + 'release?caller=pose')).json()).released, null);
    // A hold still open when the stream ends is released then.
    await get(base + identity + '?caller=describe&hold=1', 'bytes=0-999');
    await releaseAll();
    assert.equal(released.length, 2);
    assert.match(released[1], /:describe$/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the stream runs as a program when it is started through a linked folder, as the place is', async () => {
  const { mkdtempSync, symlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { spawnSync } = await import('node:child_process');
  const tool = dirname(dirname(fileURLToPath(import.meta.url)));
  const linked = join(mkdtempSync(join(tmpdir(), 'linked-place-')), 'tool');
  symlinkSync(tool, linked);
  // A line that is not the stream's options: a program answers it with its reason and exits 1; a module that did not run as the
  // program exits 0 and says nothing (Dec 2 2026, 7:28 PM CST: every stream started through the place).
  const run = spawnSync(process.execPath, [join(linked, 'do-work', 'files-stream.mjs')], { input: 'not the options\n', timeout: 20000 });
  assert.equal(run.status, 1, 'stdout: ' + run.stdout + ' stderr: ' + run.stderr);
  assert.match(String(run.stderr), /JSON|Unexpected/);
});

test('each request is logged when it ends: who, which recording, the range, bytes handed and read, the time', async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const log = join(mkdtempSync(join(tmpdir(), 'range-log-')), 'ranges.jsonl');
  const { read } = reader();
  const { server, route } = streamServer({ identities: [identity], read, waitSeconds: 5, range_log: log });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route;
  try {
    await (await fetch(base + identity + '?caller=cutter', { headers: { range: 'bytes=0-99999' } })).arrayBuffer();
    await new Promise(resolve => setTimeout(resolve, 100));
    const [line] = readFileSync(log, 'utf8').trim().split('\n').map(text => JSON.parse(text));
    assert.equal(line.caller, 'cutter');
    assert.equal(line.identity, identity);
    assert.equal(line.range, 'bytes=0-99999');
    assert.equal(line.handed_bytes, 100000);
    assert.ok(line.files_bytes >= 100000, JSON.stringify(line));
    assert.equal(line.served, 'original');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a caller label no lead has released is refused by name before any byte is read', async () => {
  const { read, calls } = reader();
  await serving(read, async base => {
    for (const address of [base + identity + '?caller=invented', base + identity + '?caller=invented&read_cap_bytes=99999999']) {
      const refused = await fetch(address, { headers: { range: 'bytes=0-99' } });
      assert.equal(refused.status, 403);
      assert.equal(refused.headers.get('x-files-refusal'), 'caller_not_released');
      assert.deepEqual(await refused.json(), { code: 'caller_not_released', caller: 'invented' });
    }
    assert.equal(calls.length, 0, 'no Files read was asked');
    assert.equal(releaseOf(book, 'invented'), null, 'asking does not release');
    assert.equal((await (await fetch(base + 'status')).json()).callers.invented, undefined);
  });
});

test('a released label reads up to the cap its release states, and a cap on the address only lowers it', async () => {
  const { read } = reader();
  const cap = 2 * 1024 * 1024;
  releaseCaller(book, { label: 'released-lane', cap_bytes: cap, lane: 'lane-colour-grade', lead: 'the-editing-lead' });
  releaseCaller(book, { label: 'lowered-lane', cap_bytes: cap, lane: 'lane-cut', lead: 'the-editing-lead' });
  await serving(read, async base => {
    assert.equal((await get(base + identity + '?caller=released-lane', 'bytes=0-99999')).status, 206);
    // A higher cap on the address is not taken: the long read ends where the release's cap is.
    const long = await fetch(base + identity + '?caller=released-lane&read_cap_bytes=' + 50 * cap, { headers: { range: 'bytes=0-' } })
      .then(response => response.arrayBuffer()).then(() => 'whole', () => 'ended early');
    assert.equal(long, 'ended early');
    const lane = (await (await fetch(base + 'status')).json()).callers['released-lane'];
    assert.ok(lane.read_bytes <= cap && lane.read_cap_reached, JSON.stringify(lane));
    assert.equal(lane.read_cap_bytes, cap);
    assert.equal((await fetch(base + identity + '?caller=released-lane', { headers: { range: 'bytes=0-9' } })).status, 403);
    // A lower cap on the address is taken.
    await get(base + identity + '?caller=lowered-lane&read_cap_bytes=' + cap / 2, 'bytes=0-99');
    assert.equal((await (await fetch(base + 'status')).json()).callers['lowered-lane'].read_cap_bytes, cap / 2);
  });
});

test('a release is written once, never re-opened, and refuses a missing field', () => {
  const whole = { label: 'once-only', cap_bytes: 1000, lane: 'lane-x', lead: 'lead-y' };
  assert.deepEqual({ ...releaseCaller(book, whole) }, { ...whole, released_at: releaseOf(book, 'once-only').released_at });
  assert.throws(() => releaseCaller(book, { ...whole, cap_bytes: 9999, lane: 'lane-z' }), { code: 'caller_already_released' });
  assert.equal(releaseOf(book, 'once-only').cap_bytes, 1000);
  for (const field of Object.keys(whole)) {
    const { [field]: _left, ...missing } = whole;
    assert.throws(() => releaseCaller(book, { ...(field === 'label' ? {} : { label: 'missing-' + field }), ...missing }), { code: 'release_missing_field' }, field);
    assert.equal(releaseOf(book, 'missing-' + field), null);
  }
  assert.throws(() => releaseCaller(book, { ...whole, label: 'x'.repeat(81) }), { code: 'release_missing_field' });
  assert.throws(() => releaseCaller(book, { ...whole, label: 'negative', cap_bytes: -1 }), { code: 'release_missing_field' });
  // The book itself keeps a release as written, even to a program that opens it directly.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(book, 'caller-read-budget.sqlite'));
  assert.throws(() => db.prepare("UPDATE releases SET cap_bytes = 5 WHERE label = 'once-only'").run(), /never re-opened/);
  assert.throws(() => db.prepare("DELETE FROM releases WHERE label = 'once-only'").run(), /never re-opened/);
  db.close();
});

test('a lead releases a label from the command line; a repeat or a missing field exits with the refusal', () => {
  const program = fileURLToPath(new URL('../do-work/caller-read-budget.mjs', import.meta.url));
  const folder = mkdtempSync(join(tmpdir(), 'release-cli-'));
  const run = json => spawnSync(process.execPath, [program, 'release', json, folder], { encoding: 'utf8' });
  const refused = json => JSON.parse(run(json).stderr.split('\n').find(line => line.startsWith('{')));
  const first = run('{"label":"cli-lane","cap_bytes":300000000,"lane":"lane-colour-grade","lead":"the-editing-lead"}');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).cap_bytes, 300000000);
  assert.equal(refused('{"label":"cli-lane","cap_bytes":1,"lane":"a","lead":"b"}').code, 'caller_already_released');
  assert.equal(refused('{"label":"cli-two","cap_bytes":1,"lane":"a"}').code, 'release_missing_field');
  assert.equal(run('{"label":"cli-two","cap_bytes":1,"lane":"a"}').status, 1);
});

test('the internal callers release their own labels when they start the stream, and read; a restart keeps the release it has', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'internal-callers-'));
  const options = { identities: [identity], read: reader().read, waitSeconds: 5, proxy_folder: folder };
  // make-proxies (preview drain), transcribe-an-owners-recordings (one label per lane) and track-and-compare-movement (its own label).
  const started = [
    { caller: 'make-proxies', release: { lane: 'preview-drain', lead: 'make-proxies' }, labels: ['make-proxies'] },
    { caller: 'transcribe-1', release: { lane: 'transcription', lead: 'transcribe-an-owners-recordings', labels: ['transcribe-1', 'transcribe-2'] },
      read_caps: { 'transcribe-1': 4 * 1024 * 1024, 'transcribe-2': 4 * 1024 * 1024 }, labels: ['transcribe-1', 'transcribe-2'] },
    { caller: 'track-and-compare-movement', release: { lane: 'movement-compare', lead: 'track-and-compare-movement' }, read_cap_bytes: 3 * 1024 * 1024,
      labels: ['track-and-compare-movement'] },
  ];
  for (const { labels, ...one } of started) {
    for (let again = 0; again < 2; again += 1) {
      const { server, route } = streamServer({ ...options, ...one });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        for (const label of labels) {
          assert.equal((await get('http://127.0.0.1:' + server.address().port + route + identity + '?caller=' + label, 'bytes=0-4999')).status, 206, label);
          assert.equal(releaseOf(folder, label).lead, one.release.lead);
        }
      } finally { server.closeAllConnections(); server.close(); }
    }
  }
  assert.equal(releaseOf(folder, 'transcribe-2').lane, 'transcription');
  // A label those programs did not release is still refused.
  const { server, route } = streamServer({ ...options, caller: 'make-proxies', release: { lane: 'preview-drain', lead: 'make-proxies' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    assert.equal((await fetch('http://127.0.0.1:' + server.address().port + route + identity + '?caller=transcribe-9', { headers: { range: 'bytes=0-9' } })).status, 403);
  } finally { server.closeAllConnections(); server.close(); }
});

test('a cap lowered after spending never reads below what was spent, and the spend never passes the cap', () => {
  const folder = mkdtempSync(join(tmpdir(), 'cap-lowered-'));
  releaseCaller(folder, { label: 'lane-colour-grade', cap_bytes: 600_000_000, lane: 'lane-colour-grade', lead: 'the-editing-lead' });
  assert.ok(reserveCallerRead(folder, 'lane-colour-grade', 598_000_000, { cap: 600_000_000 }));
  // A later stream of the same label states a lower cap (?read_cap_bytes=300000000).
  assert.equal(reserveCallerRead(folder, 'lane-colour-grade', 1, { cap: 300_000_000 }), null, 'nothing more is granted');
  const row = callerReadBudget(folder, 'lane-colour-grade');
  assert.ok(row.direct + row.copies <= row.cap, `spent ${row.direct + row.copies} passes cap ${row.cap}`);
  // Spending is atomic across processes: none of them takes the label past the cap.
  const program = fileURLToPath(new URL('../do-work/caller-read-budget.mjs', import.meta.url));
  const attempt = `import { reserveCallerRead } from ${JSON.stringify(program)};
let got = 0; for (let i = 0; i < 300; i += 1) { if (reserveCallerRead(process.argv[1], 'shared', 1 + (i * 7919) % 2_000_000, { cap: Number(process.argv[2]), copy: i % 3 === 0 })) got += 1; } console.log(got);`;
  releaseCaller(folder, { label: 'shared', cap_bytes: 300_000_000, lane: 'lane', lead: 'lead' });
  const runs = [300_000_000, 900_000_000, 300_000_000, 900_000_000].map(cap =>
    spawnSync(process.execPath, ['--input-type=module', '--eval', attempt, folder, String(cap)], { encoding: 'utf8' }));
  assert.ok(runs.every(run => run.status === 0), runs.map(run => run.stderr).join());
  const shared = callerReadBudget(folder, 'shared');
  assert.ok(shared.direct + shared.copies <= shared.cap, JSON.stringify(shared));
});

test('a run releases its own label at its start, once, with the run\'s starter as lead; a stream then reads under it with no byte limit', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'run-release-'));
  const program = fileURLToPath(new URL('../do-work/caller-read-budget.mjs', import.meta.url));
  const start = (fields, verb = 'release-run') => spawnSync(process.execPath, [program, verb, JSON.stringify(fields), folder], { encoding: 'utf8' });
  const refusedWith = (fields) => JSON.parse(start(fields).stderr.split('\n').find(line => line.startsWith('{'))).code;
  // A long-form-shaped run: the recipe's files_read states the prefix, the engine states the run and who started it. A cap a caller
  // still states is not kept: a run's release has no byte limit (grade_rule:a-ceiling-once-removed-is-structurally-blocked-from-returning).
  const austin = { prefix: 'long-form', run: '1796335553', cap_bytes: 2 * 1024 * 1024, recipe: 'make-one-piece-of-content-from-audience-to-publish', started_by: 'ai:the-run-starter' };
  const first = start(austin);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual({ ...releaseOf(folder, 'long-form-1796335553') },
    { label: 'long-form-1796335553', cap_bytes: noLimitBytes, lane: austin.recipe, lead: 'ai:the-run-starter', released_at: releaseOf(folder, 'long-form-1796335553').released_at, run: '1796335553' });
  // Edge cases: a restart of the same run, a missing starter, a label that is too long, a run with no cap stated, a second run.
  assert.equal(refusedWith(austin), 'caller_already_released');
  assert.equal(refusedWith({ ...austin, run: '2', started_by: '' }), 'release_missing_field');
  assert.equal(refusedWith({ ...austin, run: 'r'.repeat(80) }), 'release_missing_field');
  assert.equal(start({ ...austin, run: '3', cap_bytes: undefined }).status, 0);
  assert.equal(releaseOf(folder, 'long-form-3').cap_bytes, noLimitBytes);
  // A run-bound `release` with a small cap stated, as wf writes a step's files_read label, has no limit either.
  assert.equal(start({ label: 'checks-4', cap_bytes: 1024, lane: 'workflow:make-one-piece-checks', lead: 'ai:x', run: '4' }, 'release').status, 0);
  assert.equal(releaseOf(folder, 'checks-4').cap_bytes, noLimitBytes);
  assert.equal(start({ ...austin, run: '1796356275' }).status, 0);
  assert.equal(releaseOf(folder, 'long-form-2'), null);
  // The stream reads under the run's label past any number a caller states; the run's neighbour label and a made-up one read nothing.
  const { read } = reader();
  const { server, route } = streamServer({ identities: [identity], read, waitSeconds: 5, proxy_folder: folder, backfill: () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + route + identity;
  try {
    assert.equal((await get(base + '?caller=long-form-1796335553&run=1796335553&read_cap_bytes=1024', 'bytes=0-99999')).status, 206);
    // The label is the run's: another run naming it, and a request naming no run, are refused before any byte is read.
    for (const claim of ['&run=1796356275', '']) {
      const refused = await fetch(base + '?caller=long-form-1796335553' + claim, { headers: { range: 'bytes=0-9' } });
      assert.deepEqual([refused.status, refused.headers.get('x-files-refusal'), (await refused.json()).code], [403, 'caller_not_yours', 'caller_not_yours'], claim);
    }
    const whole = await get(base + '?caller=long-form-1796335553&run=1796335553', `bytes=${10 * 1024 * 1024}-${14 * 1024 * 1024}`);
    assert.equal(whole.status, 206);
    assert.deepEqual(whole.bytes, source.subarray(10 * 1024 * 1024, 14 * 1024 * 1024 + 1));
    assert.equal((await fetch(base + '?caller=long-form-1796335554', { headers: { range: 'bytes=0-9' } })).status, 403);
    assert.equal(callerReadBudget(folder, 'long-form-1796335553').cap, noLimitBytes);
  } finally { server.closeAllConnections(); server.close(); }
});

test('a run-bound label a book capped before the no-limit rule reads on past its old cap, and a lane label keeps its cap', () => {
  const folder = mkdtempSync(join(tmpdir(), 'run-old-cap-'));
  const book = new DatabaseSync(join(folder, 'caller-read-budget.sqlite'));
  // The shape run 1797338226-78975553431000 left (Dec 15 2026): a run's checks label released at 170 MB with 169,916,542 bytes spent.
  book.exec(`CREATE TABLE callers (caller TEXT PRIMARY KEY, cap INTEGER, direct INTEGER NOT NULL, copies INTEGER NOT NULL) STRICT;
    CREATE TABLE releases (label TEXT PRIMARY KEY, cap_bytes INTEGER NOT NULL, lane TEXT NOT NULL, lead TEXT NOT NULL, released_at TEXT NOT NULL, run TEXT) STRICT;
    INSERT INTO releases VALUES ('checks-run-c4', 170000000, 'workflow:make-one-piece-checks', 'ai:x', 'then', 'the-run');
    INSERT INTO callers VALUES ('checks-run-c4', 170000000, 169916542, 0);
    INSERT INTO releases VALUES ('a-lane', 1000, 'lane', 'lead', 'then', NULL);`);
  book.close();
  assert.equal(releaseOf(folder, 'checks-run-c4').cap_bytes, noLimitBytes);
  assert.equal(typeof reserveCallerRead(folder, 'checks-run-c4', 400_000_000, { cap: 1 }), 'function');
  assert.deepEqual({ ...callerReadBudget(folder, 'checks-run-c4') }, { cap: noLimitBytes, direct: 569916542, copies: 0 });
  assert.equal(releaseOf(folder, 'a-lane').cap_bytes, 1000);
  assert.equal(reserveCallerRead(folder, 'a-lane', 1001), null);
  assert.equal(typeof reserveCallerRead(folder, 'a-lane', 1000), 'function');
});

test('a release bound to a run is read by that run and refused to every other: its own releasing run, a lane label with no run, and the stream\'s own run', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'bound-release-'));
  releaseCaller(folder, { label: 'austin-ep1-r2', cap_bytes: 50 * 1024 * 1024, lane: 'austin-editor', lead: 'the-editor', run: '111' });
  releaseCaller(folder, { label: 'lane-label', cap_bytes: 50 * 1024 * 1024, lane: 'a-lane', lead: 'the-lead' });
  assert.equal(releaseOf(folder, 'austin-ep1-r2').run, '111');
  assert.equal('run' in releaseOf(folder, 'lane-label'), false, 'a release with no run is the lane\'s');
  assert.throws(() => releaseCaller(folder, { label: 'bad-run', cap_bytes: 1, lane: 'l', lead: 'x', run: ' ' }), { code: 'release_missing_field' });
  const status = async (base, tail) => (await fetch(base + tail, { headers: { range: 'bytes=0-9' } })).status;
  for (const [options, expects] of [
    [{}, [['?caller=austin-ep1-r2&run=111', 206], ['?caller=austin-ep1-r2&run=222', 403], ['?caller=austin-ep1-r2', 403], ['?caller=lane-label', 206], ['?caller=lane-label&run=222', 206]]],
    // The stream started inside the run reads its own caller as that run, with no run on the address.
    [{ caller: 'austin-ep1-r2', run: '111' }, [['', 206], ['?caller=austin-ep1-r2&run=222', 403]]],
    [{ caller: 'austin-ep1-r2', run: '222' }, [['', 403], ['?run=111', 206]]],
  ]) {
    const { read } = reader();
    const { server, route } = streamServer({ identities: [identity], read, waitSeconds: 5, proxy_folder: folder, backfill: () => {}, ...options });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      for (const [tail, want] of expects) assert.equal(await status('http://127.0.0.1:' + server.address().port + route + identity, tail), want, JSON.stringify([options, tail]));
    } finally { server.closeAllConnections(); server.close(); }
  }
});

test('two callers reading through one shared program are each told to it under their own label, whoever started the program', async () => {
  const state = mkdtempSync(join(tmpdir(), 'two-callers-'));
  const road = { program: process.execPath, state };
  const route = '/' + 'b'.repeat(32) + '/';
  const told = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === route + 'alive') return void response.writeHead(200).end();
    if (url.pathname === route + 'delivered') {
      const parts = [];
      request.on('data', part => parts.push(part));
      request.on('end', () => { told.push(JSON.parse(Buffer.concat(parts))); response.writeHead(204).end(); });
      return;
    }
    assert.equal(url.pathname, route + 'span');
    const from = Number(url.searchParams.get('offset')), length = Number(url.searchParams.get('length'));
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'x-total-bytes': String(size), 'x-content-identity': identity, 'x-offset': String(from), 'content-length': String(length) });
    response.end(source.subarray(from, from + length));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const servers = [];
  try {
    const facts = statSync(road.program);
    writeFileSync(join(state, 'shared-reader.json'), JSON.stringify({ pid: process.pid, stream_version: streamVersion,
      program: [facts.dev, facts.ino, facts.size, Math.round(facts.ctimeMs)].join(':'), base: 'http://127.0.0.1:' + server.address().port + route }));
    released(['austin-ep1-r2', 'nxn-library-r2']);
    // One program, one reader of it per process; two streams of it, as two lanes of a render would hold, the first named as the lane
    // that started the program.
    const read = await directReader(road, { FILES_SHARED: '1' }, { reuseOnly: true });
    const open = async options => {
      const { server: stream, route: path } = streamServer({ identities: [identity], read, waitSeconds: 5, ...options });
      await new Promise(resolve => stream.listen(0, '127.0.0.1', resolve));
      servers.push(stream);
      return 'http://127.0.0.1:' + stream.address().port + path + identity;
    };
    const first = await open({ caller: 'austin-ep1-r2' });
    const second = await open({ caller: 'nxn-library-r2' });
    assert.equal((await get(first, 'bytes=0-99999')).bytes.length, 100000);
    assert.equal((await get(second, `bytes=${20 * 1024 * 1024}-${20 * 1024 * 1024 + 4999}`)).bytes.length, 5000);
    // A second caller by address on the first stream.
    assert.equal((await get(first + '?caller=nxn-library-r2', `bytes=${30 * 1024 * 1024}-${30 * 1024 * 1024 + 999}`)).bytes.length, 1000);
    await read.tellDelivered();
    const all = {};
    for (const call of told) for (const [who, counts] of Object.entries(call.callers)) {
      all[who] ??= { read_bytes: 0, delivered_bytes: 0 };
      all[who].read_bytes += counts.read_bytes;
      all[who].delivered_bytes += counts.delivered_bytes;
    }
    assert.equal(all['austin-ep1-r2'].delivered_bytes, 100000, JSON.stringify(all));
    assert.equal(all['nxn-library-r2'].delivered_bytes, 6000, JSON.stringify(all));
    assert.ok(all['austin-ep1-r2'].read_bytes >= 100000 && all['nxn-library-r2'].read_bytes >= 6000, JSON.stringify(all));
  } finally {
    for (const stream of servers) { stream.closeAllConnections(); stream.close(); }
    server.closeAllConnections();
    server.close();
  }
});
