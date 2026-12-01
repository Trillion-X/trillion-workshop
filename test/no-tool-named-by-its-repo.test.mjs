// test/no-tool-named-by-its-repo.test.mjs
//
// A tool's code never names a source repository, not even this one: a request of another tool is a relative path
// (../../<tool>/...), so the code holds wherever its tools sit side by side, in this repository, in a registry that holds
// copies, or in a project's own tools folder (tool:add-a-tool-to-a-project names copies by where they sit). A module request
// that starts with this package's own name and /tools/ is refused, read by the shared import parser
// (tools/move-code-between-trees/read-data/imports.mjs requestsIn: imports, re-exports, dynamic imports, require,
// import.meta.resolve and new URL), so a comment or a string that is no request never counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCode, requestsIn } from '../tools/move-code-between-trees/read-data/imports.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const prefix = `${JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name}/tools/`;

/** Every request of a tool by this package's name in `text`: [line, specifier]. */
export function namedByRepo(text) {
  if (!text.includes(prefix)) return [];
  return requestsIn(text).filter(request => request.specifier.startsWith(prefix))
    .map(request => [text.slice(0, request.start).split('\n').length, request.specifier]);
}

test('no code file requests a tool by this repository\'s package name', () => {
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 1 << 28 }).toString('utf8').split('\0').filter(path => path && isCode(path));
  const found = [];
  for (const path of files) {
    const text = readFileSync(join(root, path), 'utf8');
    if (!text.includes(prefix)) continue;
    try { for (const [line, specifier] of namedByRepo(text)) found.push(`${path}:${line} ${specifier}`); } catch {
      if (!/\.d\.[cm]?ts$/u.test(path)) found.push(`${path}: its requests cannot be read`);
    }
  }
  assert.deepEqual(found, [], `write each as the relative path to the tool:\n${found.join('\n')}`);
});

test('a request by the package name is found in every request form; a comment or a string that is no request is not', () => {
  const name = prefix.slice(0, -'/tools/'.length);
  const at = `'${name}/tools/ui/x.ts'`;
  const text = [`import a from ${at};`, `export * from ${at};`, `const b = await import(${at});`, `const c = require(${at});`,
    `const d = import.meta.resolve(${at});`, `// import e from ${at};`, `const f = "${name}/tools/ui/x.ts";`].join('\n');
  assert.deepEqual(namedByRepo(text).map(([line]) => line), [1, 2, 3, 4, 5]);
});
