// Adding a tool also adds the sibling folders its files import. The caller's native Node package exports the recorded import
// names, so hash-content-with-blake3 can reach content-identity and hash "abc" to the published BLAKE3 vector.
// content-identity's own tests import tools/workflows, which this project does not copy, so its pointer takes only the
// files it runs (`paths`), as a registry pointer does; the whole folder needs workflows, which this registry does not hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { add } from '../do-work/add.ts';
import { manifestIdentity, tarFiles } from '../../content-identity/read-data/manifest.mjs';
import { emptyProject, makeRegistry, makeRepo, originAddress } from './fixtures.ts';

const workshop = resolve(import.meta.dirname, '../../..');
const committed = (paths: string[]): Record<string, string> => Object.fromEntries(
  tarFiles(execFileSync('git', ['-C', workshop, 'archive', '--format=tar', 'HEAD', '--', ...paths], { maxBuffer: 1 << 30 }))
    .map(([name, bytes]: [string, Buffer]) => [name, bytes.toString('utf8')]));

test('a tool\'s needs come with it and its sibling imports resolve', async () => {
  // Made-up copies of the two committed folders under the test's own temp folder, each with its card.
  const files = committed(['tools/hash-content-with-blake3', 'tools/content-identity']);
  const { repo, commit } = makeRepo(files, 'trillion-workshop');
  const registry = makeRegistry(repo, commit, ['hash-content-with-blake3', 'content-identity']);
  const project = emptyProject();
  const whole = await add({ project, tool: 'hash-content-with-blake3', from: registry });
  assert.deepEqual(whole.refused.map(r => [r.tool, r.why]), [['content-identity', 'not-in-registry']]);
  assert.match(whole.refused[0].said, /files import tools\/workflows/);
  const pointers = join(registry, 'tools-in-this-registry.json');
  const held = JSON.parse(readFileSync(pointers, 'utf8'));
  const folder = 'tools/content-identity/';
  const paths = Object.keys(files).filter(path => path.startsWith(folder) && !path.startsWith(`${folder}test/`)).map(path => path.slice(folder.length)).sort();
  held.tools['content-identity'] = { ...held.tools['content-identity'], paths,
    files_blake3: manifestIdentity(paths.map(path => [path, Buffer.from(files[folder + path])])) };
  writeFileSync(pointers, `${JSON.stringify(held, null, 2)}\n`);
  const output = await add({ project, tool: 'hash-content-with-blake3', from: registry });
  assert.deepEqual(output.refused, []);
  assert.deepEqual(output.added.map(a => a.tool).sort(), ['content-identity', 'hash-content-with-blake3']);
  const record = JSON.parse(readFileSync(join(project, 'where-each-tool-comes-from.json'), 'utf8'));
  assert.deepEqual(record.tools['hash-content-with-blake3'].needs_tools, ['content-identity']);
  assert.deepEqual(record.tools['content-identity'].from, { registry: originAddress(registry), tool: 'content-identity' });
  assert.notEqual(record.tools['hash-content-with-blake3'].closure_blake3, record.tools['content-identity'].closure_blake3);
  // The project's own packages: this checkout's, as a project's workspace install would give them.
  symlinkSync(join(workshop, 'node_modules'), join(project, 'node_modules'));
  const exports = Object.fromEntries(Object.entries(output.import_map!).map(([specifier, [target]]) =>
    [specifier.replace(/^trillion-workshop\//u, './'), target]));
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'trillion-workshop', private: true, exports }));
  const answer = JSON.parse(execFileSync('node', [join(project, 'hash-content-with-blake3', 'do-work', 'hash-content.mjs'), project],
    { input: '{"text":"abc"}', encoding: 'utf8' }));
  assert.equal(answer.result.blake3, '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
});
