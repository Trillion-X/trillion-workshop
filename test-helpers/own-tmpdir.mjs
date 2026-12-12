// Preloaded into every node:test process (`node --import ./test-helpers/own-tmpdir.mjs --test ...`, test-helpers/run-each-tools-tests.mjs): the process gets
// a temp folder of its own and removes it when it exits, so a test that makes a temp folder and never removes it leaves nothing behind.
//
// A Unix socket's path holds at most 103 bytes on macOS (104 with its ending zero; 107 on Linux). The macOS per-person temp
// folder's real path is 56 bytes long, so a test socket two folders below it did not fit once this folder was added (listen
// EINVAL on 8 tests, Dec 9 2026). The own folder is made in the shorter of the system temp folder and /tmp, with a short
// name, and is readable only by its owner (mkdtemp makes it 0700).
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const roots = [tmpdir(), '/tmp'].filter(existsSync).map(root => realpathSync(root));
const shortest = roots.reduce((a, b) => (b.length < a.length ? b : a));
const own = mkdtempSync(join(shortest, 'tt-'));
process.env.TMPDIR = own;
process.on('exit', () => rmSync(own, { recursive: true, force: true }));
