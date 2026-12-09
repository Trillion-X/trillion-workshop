// Code in one tool reaches another tool's file only when the owner names it public in its part.json
// (test-helpers/imports-past-public-files.mjs). The imports that still reach past an owner's public files are listed one
// by one (from, spec, to) in test/imports-past-public-files.json, read at the merge-base with origin/main and never at
// the tested commit; an import not in that list fails, a removal passes, and the outcome is none. Case: on
// Dec 8 2026 the retired workspace app (tools/workspace-screens) named all of web/src/ public, so six tools' screens and
// about 140 files in 35 tools reached into it, and screens carried the old app however often it was cleaned. Its public
// list is now empty: every import into it is counted, and a new one is refused here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASELINE_FILE, baselineEdges, edgesBeyond, importsPastPublicFiles, publicTest } from '../test-helpers/imports-past-public-files.mjs';

const repo = new URL('..', import.meta.url).pathname;
const ref = process.env.IMPORTS_PAST_PUBLIC_FILES_REF ?? 'HEAD';

test('no import reaches another tool\'s private files that the merge-base with origin/main did not already list', () => {
  const { base, edges: listed } = baselineEdges({ repo, ref });
  const beyond = edgesBeyond(importsPastPublicFiles({ repo, ref }).edges, listed);
  if (!beyond.length) return;
  assert.fail(`${beyond.length} import(s) reach private files of another tool that ${base.slice(0, 9)} (merge-base with origin/main) did not list:\n`
    + beyond.map(edge => `  ${edge.from} imports '${edge.spec}' (${edge.to}, owned by ${edge.owner})`).join('\n')
    + '\n\nImport only what the owner\'s part.json names public, or move the file to the tool whose job it is.');
});

test('the page build\'s own list of compiled imports (compiled_edges) only shrinks from the merge-base', () => {
  const { base, compiled } = baselineEdges({ repo, ref });
  if (!compiled) return; // the base keeps no such list yet: this commit introduces it
  const now = JSON.parse(execFileSync('git', ['-C', repo, 'show', `${ref}:${BASELINE_FILE}`], { encoding: 'utf8' })).compiled_edges ?? [];
  const beyond = edgesBeyond(now, compiled);
  assert.deepEqual(beyond.map(item => `${item.from} -> ${item.to}`), [], `compiled_edges grew past ${base.slice(0, 9)}`);
});

/** A throwaway repository: a base commit on `main` holding `listed`, then a commit on `topic` holding `later`. */
function repoWithList(listed, later) {
  const dir = mkdtempSync(join(tmpdir(), 'imports-past-public-files-'));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'ignore' });
  const keep = edges => { mkdirSync(join(dir, 'test'), { recursive: true }); writeFileSync(join(dir, BASELINE_FILE), JSON.stringify({ edges })); git('add', '-A'); git('commit', '-m', 'list'); };
  git('init', '-b', 'main');
  keep(listed);
  git('checkout', '-b', 'topic');
  keep(later);
  return dir;
}
const edge = (from, to) => ({ from: `tools/${from}/a.ts`, spec: `x/${to}`, to: `tools/${to}/b.ts`, owner: to });

test('a change that raises its own allowance is judged by the list at the merge-base, so it fails', () => {
  const dir = repoWithList([edge('one', 'two')], [edge('one', 'two'), edge('one', 'three')]);
  const { edges } = baselineEdges({ repo: dir, ref: 'topic', mainRef: 'main' });
  assert.deepEqual(edgesBeyond([edge('one', 'two'), edge('one', 'three')], edges).map(item => item.to), ['tools/three/b.ts']);
});

test('dropping one import and adding another is one beyond, though the count is the same', () => {
  const beyond = edgesBeyond([edge('one', 'three'), edge('one', 'four')], [edge('one', 'two'), edge('one', 'three')]);
  assert.deepEqual(beyond.map(item => item.to), ['tools/four/b.ts']);
});

test('a removal passes, and a change on main\'s own tip is judged by its parent', () => {
  assert.deepEqual(edgesBeyond([edge('one', 'two')], [edge('one', 'two'), edge('one', 'three')]), []);
  const dir = repoWithList([edge('one', 'two')], [edge('one', 'two'), edge('one', 'three')]);
  const { edges } = baselineEdges({ repo: dir, ref: 'topic', mainRef: 'topic' });
  assert.deepEqual(edges.map(item => item.to), ['tools/two/b.ts']);
});

test('the retired workspace app names nothing public', () => {
  const part = JSON.parse(execFileSync('git', ['-C', repo, 'show', `${ref}:tools/workspace-screens/part.json`], { encoding: 'utf8' }));
  assert.deepEqual(part.public ?? [], []);
});

test('a public entry is a file, a folder ending in /, a pattern with *, or a value of exports', () => {
  const isPublic = publicTest({ public: ['show/a.ts', 'show/parts/', 'show/*.css'], exports: { b: './read-data/b.mjs' } });
  assert.equal(isPublic('show/a.ts'), true);
  assert.equal(isPublic('show/parts/deep/c.tsx'), true);
  assert.equal(isPublic('show/look.css'), true);
  assert.equal(isPublic('read-data/b.mjs'), true);
  assert.equal(isPublic('show/a.tsx'), false);
  assert.equal(isPublic('show/partsx/c.ts'), false);
  assert.equal(isPublic('do-work/a.ts'), false);
  assert.equal(publicTest(null)('show/a.ts'), false);
});

test('an import past a public file is found through a relative path, #tools/* and a package import name, and a new one is counted', () => {
  // The case's import paths are made from their parts: written out whole, they would be paths that leave this test's owner.
  const up = ['..', '..', 'ui', 'show'].join('/');
  const texts = {
    'tools/ui/part.json': JSON.stringify({ public: ['show/card/Card.tsx'] }),
    'tools/zz-importer-case/show/screen.ts': [
      `import { Card } from '${up}/card/Card.tsx';`,
      `import { Badge } from '${up}/badge/Badge.tsx';`,
      "import { Input } from '#tools/ui/show/input/Input.tsx';",
      `import type { Only } from '${up}/badge/Badge.tsx';`,
      "import react from 'react';",
      "import page from '/pages/tool:ui/built/card.mjs';",
    ].join('\n'),
  };
  const { edges } = importsPastPublicFiles({ repo, ref, texts });
  const mine = edges.filter(edge => edge.from === 'tools/zz-importer-case/show/screen.ts').map(edge => edge.to).sort();
  assert.deepEqual(mine, ['tools/ui/show/badge/Badge.tsx', 'tools/ui/show/input/Input.tsx']);
});
