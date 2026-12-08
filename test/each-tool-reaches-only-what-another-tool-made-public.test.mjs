// Code in one tool reaches another tool's file only when the owner names it public in its part.json
// (test-helpers/imports-past-public-files.mjs). The imports that still reach past an owner's public files are counted per
// owner in test/imports-past-public-files.json; each owner's count may only go down, and the outcome is none. Case: on
// Dec 8 2026 the retired workspace app (tools/workspace-screens) named all of web/src/ public, so six tools' screens and
// about 140 files in 35 tools reached into it, and screens carried the old app however often it was cleaned. Its public
// list is now empty: every import into it is counted, and a new one is refused here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { importsPastPublicFiles, publicTest } from '../test-helpers/imports-past-public-files.mjs';

const repo = new URL('..', import.meta.url).pathname;
const COUNT = 'test/imports-past-public-files.json';
const ref = process.env.IMPORTS_PAST_PUBLIC_FILES_REF ?? 'HEAD';

test('no tool reaches more of another tool\'s private files than it did', () => {
  const { by_owner: allowed } = JSON.parse(execFileSync('git', ['-C', repo, 'show', `${ref}:${COUNT}`], { encoding: 'utf8' }));
  const { byOwner, edges } = importsPastPublicFiles({ repo, ref });
  const risen = Object.entries(byOwner).filter(([owner, count]) => count > (allowed[owner] ?? 0));
  if (!risen.length) return;
  const named = risen.map(([owner, count]) => `${owner}: ${count} imports reach its private files, ${allowed[owner] ?? 0} allowed\n`
    + edges.filter(edge => edge.owner === owner).map(edge => `  ${edge.from} imports '${edge.spec}' (${edge.to})`).join('\n'));
  assert.fail(`${named.join('\n')}\n\nImport only what the owner's part.json names public, or move the file to the tool whose job it is.`);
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
