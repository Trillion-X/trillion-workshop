// Verify the dependency that the existing identity modules will actually load, before loading them.
// Resolution uses Node's real ESM resolver and the actual importing module paths. No verifier code runs here.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const imports = [
  ['tools/content-identity/read-data/identity.mjs', '@noble/hashes/utils.js'],
  ['tools/content-identity/read-data/blake3.mjs', '@noble/hashes/utils.js'],
  ['tools/content-identity/read-data/blake3.mjs', '@noble/hashes/blake3.js'],
];
const resolver = `import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const rows=JSON.parse(readFileSync(0,'utf8')).map(row=>({...row,
  resolved:import.meta.resolve(row.specifier,pathToFileURL(row.importer).href)}));
process.stdout.write(JSON.stringify({node:process.version,rows}));`;

export function verifyPreparedHashResolution(root, dependencyRoot) {
  const asked = imports.map(([path, specifier]) => ({ importer: realpathSync(join(root, path)), specifier }));
  // Node's documented parentURL argument is enabled explicitly; createRequire().resolve would use
  // CommonJS conditions and would not prove what these ESM import declarations will load.
  const text = execFileSync(process.execPath, ['--experimental-import-meta-resolve', '--input-type=module', '--eval', resolver], {
    input: JSON.stringify(asked), encoding: 'utf8', maxBuffer: 1 << 20, timeout: 30000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const answer = JSON.parse(text);
  if (answer.node !== process.version || !Array.isArray(answer.rows) || answer.rows.length !== asked.length)
    throw new Error('reviewed_hash_dependency_resolution_incomplete');
  const rows = answer.rows.map((row, i) => {
    if (row.importer !== asked[i].importer || row.specifier !== asked[i].specifier || !row.resolved.startsWith('file:'))
      throw new Error('reviewed_hash_dependency_resolution_incomplete');
    const actual = realpathSync(fileURLToPath(row.resolved));
    const expected = realpathSync(join(dependencyRoot, '@noble', 'hashes', row.specifier.slice('@noble/hashes/'.length)));
    if (actual !== expected) throw new Error('reviewed_hash_dependency_resolution_differs');
    return { importer: row.importer, specifier: row.specifier, resolved_canonical_path: actual,
      prepared_canonical_path: expected, exact_prepared_file: true };
  });
  return { node: answer.node, resolver: 'Node ESM import.meta.resolve with actual parentURL',
    before_loading_verifier: true, all_imports_use_prepared_package: true, rows };
}
