// Derive this landing through the existing package-files owner from the published base.
// Run as a real module: the owner's imported CLI guards resolve process.argv[1].
import { packageFilesAfter } from '../../../test-helpers/write-package-files.mjs';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const base = '92220dccb51b336a35b9a7d81cd45f41742ce6cc';
const id = 'tool:release-a-mac-app-from-published-source';
const made = packageFilesAfter({ repo: process.cwd(), base, ref: 'HEAD' });
const from = JSON.parse(execFileSync('git', ['show', base + ':package-files.json'], { maxBuffer: 4 * 1024 * 1024 }));
const to = JSON.parse(made);
const changed = [...new Set([...Object.keys(from), ...Object.keys(to)])]
  .filter(key => JSON.stringify(from[key]) !== JSON.stringify(to[key]));
if (changed.length !== 1 || changed[0] !== id) throw new Error('Unexpected package delta: ' + JSON.stringify(changed));
writeFileSync(process.argv[2], made);
writeFileSync(process.argv[3], JSON.stringify({ base, changed, closure: to[id] }, null, 2) + String.fromCharCode(10));
