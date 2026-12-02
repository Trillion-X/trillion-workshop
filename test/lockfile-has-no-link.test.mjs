// The root package-lock.json holds no entry with `link: true`. The engine on a person's Mac refuses a Workshop commit whose lock file has a link entry
// (tools_update_refused, trillion-rust src/tool_runs/tools/install/packages.rs), so the Workshop never installed after a
// link to itself ("trillion-workshop": "file:.") was added. No file needs one: every file reaches another by its relative path
// (test/no-tool-named-by-its-repo.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { json, root } from '../test-helpers/tool-rows.mjs';

test('no entry of package-lock.json is a link: the Mac engine refuses a Workshop lock file that has one', () => {
  const links = Object.entries(json(resolve(root, 'package-lock.json')).packages).filter(([, entry]) => entry.link === true).map(([path]) => path);
  assert.deepEqual(links, [], 'a link entry makes the engine refuse every Workshop commit (tools_update_refused)');
});

test('package.json does not depend on the Workshop itself: that dependency is what npm writes a link entry for', () => {
  const manifest = json(resolve(root, 'package.json'));
  for (const kind of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    assert.equal(manifest[kind]?.[manifest.name], undefined, `${kind} names ${manifest.name}`);
  }
});
