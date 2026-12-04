// Adding a tool also adds the sibling folders its files import. The caller copies the documented Node resolver through
// the same add tool, so hash-content-with-blake3 reaches content-identity and hashes "abc" to the published BLAKE3 vector.
// content-identity's own tests import tools/workflows, which this project does not copy; the closure follows runtime imports
// only, so the whole folder is copied and those tests are named in tests_left_out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { add } from '../do-work/add.ts';
import { tarFiles } from '../../content-identity/read-data/manifest.mjs';
import { emptyProject, makeRegistry, makeRepo, originAddress } from './fixtures.ts';

const workshop = resolve(import.meta.dirname, '../../..');
const committed = (paths: string[]): Record<string, string> => Object.fromEntries(
  tarFiles(execFileSync('git', ['-C', workshop, 'archive', '--format=tar', 'HEAD', '--', ...paths], { maxBuffer: 1 << 30 }))
    .map(([name, bytes]: [string, Buffer]) => [name, bytes.toString('utf8')]));

test('a tool\'s needs come with it and its sibling imports resolve', async () => {
  // Real tool files and the documented, independently copied resolver under the test's own temp folder.
  const hookPaths = ['import-names.mjs', 'resolve-hook.mjs', 'register-resolve-hook.mjs'];
  const files = committed(['tools/hash-content-with-blake3', 'tools/content-identity',
    ...hookPaths.map(path => `tools/add-a-tool-to-a-project/read-data/${path}`)]);
  const { repo, commit } = makeRepo(files, 'trillion-workshop');
  const registry = makeRegistry(repo, commit, ['hash-content-with-blake3', 'content-identity', 'add-a-tool-to-a-project']);
  const project = emptyProject();
  const output = await add({ project, tool: 'hash-content-with-blake3', from: registry });
  // content-identity's own tests import tools/workflows, which is no runtime need of it and not in this registry: its tests stay
  // out, each naming that import, and the whole folder is copied without a pointer that narrows its files.
  assert.ok(output.tests_left_out.length > 0, 'content-identity has tests that reach tools/workflows');
  assert.ok(output.tests_left_out.every(one => one.tool === 'content-identity' && /workflows/u.test(one.import)), JSON.stringify(output.tests_left_out));
  assert.deepEqual(output.refused, []);
  assert.deepEqual(output.added.map(a => a.tool).sort(), ['content-identity', 'hash-content-with-blake3']);
  const record = JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8'));
  assert.deepEqual(record.tools['hash-content-with-blake3'].needs_tools, ['content-identity']);
  assert.deepEqual(record.tools['content-identity'].from, { registry: originAddress(registry), tool: 'content-identity' });
  assert.notEqual(record.tools['hash-content-with-blake3'].closure_blake3, record.tools['content-identity'].closure_blake3);
  const resolver = await add({ project, tool: 'add-a-tool-to-a-project', from: registry, prepare: false });
  assert.deepEqual(resolver.refused, []);
  assert.deepEqual(resolver.added.map(a => a.tool), ['add-a-tool-to-a-project']);
  // The project's own packages: this checkout's, as a project's workspace install would give them.
  symlinkSync(join(workshop, 'node_modules'), join(project, 'node_modules'));
  assert.equal(JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).name, 'a-project');
  const answer = JSON.parse(execFileSync(process.execPath, ['--import',
    join(project, 'add-a-tool-to-a-project', 'read-data', 'register-resolve-hook.mjs'),
    join(project, 'hash-content-with-blake3', 'do-work', 'hash-content.mjs'), project],
    { cwd: project, input: '{"text":"abc"}', encoding: 'utf8' }));
  assert.equal(answer.result.blake3, '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
});
