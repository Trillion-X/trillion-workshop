// The engine replaces inline file lists with package-files.json. Exercise every canonical caller/mount, including
// source-listed rows and directory packs, with no inline fallback. Identical ordered layouts share one process probe;
// each test names all callers it covers. Every identity fragment is laid, including separately packed private helpers.
import { tempFolder } from '../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, cpSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, tools, json } from '../test-helpers/tool-rows.mjs';

const identityEntry = 'read-data/identity.mjs';
const holdsEntry = spec => spec.package === 'content-identity' && (spec.paths ?? []).some(path =>
  path === '.' || path === identityEntry || identityEntry.startsWith(`${path.replace(/\/$/, '')}/`));
const noble = spec => spec.module === '@noble/hashes' || spec.packages?.includes('node_modules/@noble/hashes');
const layouts = new Map();
for (const [id, specs] of Object.entries(json(join(root, 'package-files.json')))) {
  assert.ok(Array.isArray(specs), `${id} has a canonical package list`);
  const mounts = new Set(specs.filter(holdsEntry).map(spec => spec.at));
  // Keep the full specs and their order in the key: different subsets, destinations, or overlapping copy orders
  // are different probes. Do not merge identity fragments into a larger directory than the engine actually copies.
  const relevant = specs.filter(spec => spec.package === 'content-identity' || noble(spec));
  for (const at of mounts) {
    const key = JSON.stringify({ at, specs: relevant });
    if (!layouts.has(key)) layouts.set(key, { at, specs: relevant, callers: [] });
    layouts.get(key).callers.push(id);
  }
}
assert.ok(layouts.size, 'exercise at least one canonical identity pack');

const probe = `
import assert from 'node:assert/strict';
const api = await import(process.argv[1]);
const bytes = new TextEncoder();
assert.equal(api.makeHashCodeHexFromBytes(bytes.encode('abc')), '1f:6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
assert.equal(Buffer.from(api.makeDerivedKeyBytes(new Uint8Array(), bytes.encode('BLAKE3 2019-12-27 16:29:52 test vectors context'))).toString('hex'), '2cc39783c223154fea8dfb7c1b1660f2ac2dcbd1c1de8277b0b0dd39b7e50d7d');
const hash = api.blake3.create();
assert.equal(hash.constructor, api.AllocationAwareBLAKE3);
hash.destroy();
process.stdout.write('packed-identity-ok');
`;

let number = 0;
for (const layout of layouts.values()) test(`canonical identity layout ${++number} at ${layout.at} covers ${layout.callers.length} callers`, t => {
  t.diagnostic(`callers: ${layout.callers.join(', ')}`);
  const folder = tempFolder(join(tmpdir(), 'packed-content-identity-'));
  try {
    for (const spec of layout.specs) {
      // A pinned package with no path subset lays the whole archive. Only this dependency's files are needed by
      // the identity API; use the exact subset and destination its caller declares, including legacy module entries.
      const sources = spec.packages
        ? spec.packages.filter(name => name === 'node_modules/@noble/hashes').map(name => join(root, name))
        : [spec.module ? join(root, 'node_modules', spec.module) : join(tools, spec.package)];
      for (const source of sources) for (const path of spec.paths ?? (spec.packages ? ['.'] : [])) {
        const target = join(folder, spec.at, path);
        mkdirSync(dirname(target), { recursive: true });
        cpSync(join(source, path), target, { recursive: true });
      }
    }
    const entry = pathToFileURL(join(folder, layout.at, identityEntry)).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe, entry], {
      encoding: 'utf8', cwd: folder, timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stdout, 'packed-identity-ok');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
