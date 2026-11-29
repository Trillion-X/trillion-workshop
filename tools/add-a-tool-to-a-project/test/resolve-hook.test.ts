// Node finds a copy by its import name at its record line's `at` through the add tool's resolve hook, itself a copy in the
// project (read-data/resolve-hook.mjs, registered by register-resolve-hook.mjs): a module Node loads natively reaches ui
// placed at src/components/ui, and its .ts file loads as an ES module though no package.json there declares a type; a
// request the record names nothing for goes on unchanged; with no hook the name is unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { add } from '../do-work/add.ts';
import { emptyProject, makeRegistry, makeRepo, standInTool } from './fixtures.ts';

/** A relative request as a file's text spells it: built here, so no relative request is spelled out beside from, import() or require() in this test. */
const q = (specifier: string): string => `'${specifier}'`;

const own = resolve(import.meta.dirname, '..');
const hookFiles = ['read-data/import-names.mjs', 'read-data/resolve-hook.mjs', 'read-data/register-resolve-hook.mjs'];

test('a module Node loads natively reaches a copy at any at by name through the hook, and other requests pass untouched', async () => {
  const { repo, commit } = makeRepo({
    ...standInTool('ui'), 'tools/ui/show/Button.mjs': `import { word } from ${q('./word.ts')};\nexport const Button = \`button from \${word}\`;\n`,
    'tools/ui/show/word.ts': "export const word: string = 'src/components/ui';\n",
    ...standInTool('booking'), 'tools/booking/do-work/page.mjs': [
      "import { join } from 'node:path';",
      `import { Button } from ${q('../../ui/show/Button.mjs')};`,
      "export const shown = join('a', Button);",
      "export const other = await import('not-a-package-anywhere').then(() => 'found', error => `${error.code} ${error.message.includes(\"'not-a-package-anywhere'\")}`);",
      '',
    ].join('\n'),
    ...Object.fromEntries(hookFiles.map(path => [`tools/add-a-tool-to-a-project/${path}`, readFileSync(join(own, path), 'utf8')])),
  });
  const registry = makeRegistry(repo, commit, ['ui', 'booking', 'add-a-tool-to-a-project']);
  const project = emptyProject();
  for (const [tool, into] of [['ui', 'src/components'], ['booking', 'trillion'], ['add-a-tool-to-a-project', 'trillion']]) {
    const output = await add({ project, tool, from: registry, record_at: 'trillion', clones: [registry], prepare: false });
    assert.deepEqual(output.refused, [], tool);
  }
  const page = pathToFileURL(join(project, 'trillion', 'booking', 'do-work', 'page.mjs')).href;
  const run = (args: string[]) => spawnSync(process.execPath, [...args, '--input-type=module', '-e',
    `const m = await import(${JSON.stringify(page)}); console.log(JSON.stringify([m.shown, m.other]))`],
  { cwd: project, env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' });

  const hooked = run(['--import', join(project, 'trillion', 'add-a-tool-to-a-project', 'read-data', 'register-resolve-hook.mjs')]);
  assert.deepEqual(JSON.parse(hooked.stdout.trim() || 'null'), [join('a', 'button from src/components/ui'), 'ERR_MODULE_NOT_FOUND true'], hooked.stderr);
  assert.doesNotMatch(hooked.stderr, /MODULE_TYPELESS_PACKAGE_JSON/, 'a copy outside any typed folder is an ES module, never guessed');
  const plain = run([]);
  assert.match(plain.stderr, /ERR_MODULE_NOT_FOUND/, 'with no hook, Node does not know the name');
});
