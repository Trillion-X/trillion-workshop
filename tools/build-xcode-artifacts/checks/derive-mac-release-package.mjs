// Check this entry through the existing current package-files owner. Later tools are independent
// and may add their own rows without invalidating this release gate. The original one-row landing
// preservation proof is retained with its native validation receipt, not imposed on future trees.
import assert from 'node:assert/strict';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';
import { readFileSync, writeFileSync } from 'node:fs';

const id = 'tool:release-a-mac-app-from-published-source';
const closure = packageFilesByRow({ repo: process.cwd(), ref: 'HEAD' })[id];
const kept = JSON.parse(readFileSync('package-files.json', 'utf8'));
assert.ok(Array.isArray(closure) && closure.length, 'The current owner must derive the release entry.');
assert.deepEqual(kept[id], closure, 'The committed release entry must equal its current authoritative closure.');
writeFileSync(process.argv[2], JSON.stringify({ tool: id, closure, verified: true, scope: 'current-release-entry' }, null, 2) + String.fromCharCode(10));
