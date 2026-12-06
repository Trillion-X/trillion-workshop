// One-off recovery of the private directory created by the previous audit run.
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync } from 'node:fs';
const path = '/private/tmp/ethos-audit-NzjA6W';
assert.equal(process.platform, 'darwin');
try { mkdirSync(path, { mode: 0o700 }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
const stat = lstatSync(path);
assert(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
  (stat.mode & 0o077) === 0, 'The former private audit directory is not owned safely');
process.stdout.write(JSON.stringify({ restored: true, path, daemon_stopped: false }) + '\n');
