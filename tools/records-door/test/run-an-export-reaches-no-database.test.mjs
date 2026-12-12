// run-an-export.mjs, the command nearly every function row runs, reaches no database driver: only run-an-export-into-a-table.mjs,
// which a row that writes a keep list into a table runs, reaches the one file that calls pg. A lazy import is still a dependency
// of whoever calls it, so the split is in the files each command reaches, never in a flag.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const here = name => new URL(`../do-work/${name}`, import.meta.url);
const importsOf = name => [...readFileSync(here(name), 'utf8').matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)].map(match => match[1]);

test('the export runner and run-an-export.mjs import no database driver and not the writer that calls one', () => {
  for (const name of ['run-an-export.mjs', 'export-runner.mjs']) {
    const imports = importsOf(name);
    assert.ok(!imports.includes('pg'), `${name} imports pg`);
    assert.ok(!imports.some(spec => spec.includes('write-kept-rows-into-a-database') || spec.includes('through-the-run-proxy')), `${name} reaches the keep-list writer`);
  }
});

test('run-an-export-into-a-table.mjs is the one command that reaches the writer, and the writer is the one file that imports pg', () => {
  assert.ok(importsOf('run-an-export-into-a-table.mjs').includes('./write-kept-rows-into-a-database.mjs'));
  assert.ok(importsOf('write-kept-rows-into-a-database.mjs').includes('pg'));
});

test('run-an-export.mjs refuses --keep-into and names the command that writes a keep list into a database', () => {
  const child = spawnSync(process.execPath, [here('run-an-export.mjs').pathname, '/nowhere.mjs', 'x', '--keep-into', 'kept', '--keep-fd', '4'], { input: '{}', encoding: 'utf8' });
  assert.equal(child.status, 1);
  assert.match(JSON.parse(child.stdout.trim().split('\n').pop()).error, /run-an-export-into-a-table\.mjs/);
});
