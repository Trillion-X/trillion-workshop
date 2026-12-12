// Every row whose card packs the identity API gets the API's private compressor (read-data/blake3.mjs) and its
// @noble/hashes dependency where the engine lays the row out: the row's items in package-files.json (the card's own,
// then every file its imports reach and every npm package they need), laid by the container runner's own lay
// (test-helpers/run-a-row.mjs laidSpecs and lay).
import { tempFolder } from '../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tools, folders, json } from '../test-helpers/tool-rows.mjs';
import { lay, laidSpecs } from '../test-helpers/run-a-row.mjs';

const NOBLE = '@noble/hashes';
const laysNoble = spec => spec.module === NOBLE || [spec.packages ?? []].flat().includes(`node_modules/${NOBLE}`);

const callers = [];
for (const folder of folders) {
  const file = join(tools, folder, 'what-this-tool-does-and-how-to-run-it.json');
  if (!existsSync(file)) continue;
  for (const record of json(file).records ?? []) {
    const row = record.payload;
    const laid = laidSpecs(row);
    for (const identity of [row?.invoke?.files?.package_files ?? []].flat().filter(spec => spec.package === 'content-identity'
      && spec.paths?.includes('read-data/identity.mjs'))) {
      const library = laid.filter(spec => spec.package === 'content-identity' && spec.at === identity.at);
      callers.push({ id: row.id, identity, dependencies: [...library, ...laid.filter(laysNoble)] });
    }
  }
}
assert.ok(callers.length, 'exercise at least one actual explicit identity pack');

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

for (const caller of callers) test(`${caller.id} packs the complete identity library at ${caller.identity.at}`, () => {
  const folder = tempFolder(join(tmpdir(), 'packed-content-identity-'));
  try {
    lay([caller.identity, ...caller.dependencies], folder);
    const entry = pathToFileURL(join(folder, caller.identity.at, 'read-data/identity.mjs')).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe, entry], {
      encoding: 'utf8', cwd: folder, timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stdout, 'packed-identity-ok');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
