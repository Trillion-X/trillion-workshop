// The add tool (tools/add-a-tool-to-a-project) reads every file of a copy's closure with the parser in
// tools/move-code-between-trees/read-data/imports.mjs, and one file that does not parse (a name imported twice, a stray
// brace) refuses the whole copy of every tool that reaches it: media-composition and organize-the-sidebar each held a
// repeated import that stopped run-work-later-or-on-a-repeat, workflows, shared-code, the noticer and the add tool from being
// copied. The closure of a published tool is any tool it reaches, so every committed source file is read here by that parser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCode, requestsIn } from '../../move-code-between-trees/read-data/imports.mjs';

const workshop = fileURLToPath(new URL('../../..', import.meta.url));

test('every committed JavaScript and TypeScript file parses with the copy-in parser', () => {
  const listed = execFileSync('git', ['-C', workshop, 'ls-files', '-z', '--', 'tools', 'lib', 'test-helpers'], { maxBuffer: 1 << 28, encoding: 'utf8' })
    .split('\0').filter(path => path && isCode(path) && !/\.d\.[cm]?ts$/.test(path)); // declaration files are types only and never copied for their syntax
  assert.ok(listed.length > 1000, `the tree lists its source files (${listed.length})`);
  const refused = [];
  for (const path of listed) {
    const text = readFileSync(join(workshop, path), 'utf8');
    // A shell script that keeps the name of a module is not module source.
    if (text.startsWith('#!') && !/^#!.*\bnode\b/.test(text.split('\n', 1)[0])) continue;
    try { requestsIn(text); } catch (error) { refused.push(`${path}: ${error.message}`); }
  }
  assert.deepEqual(refused, []);
});
