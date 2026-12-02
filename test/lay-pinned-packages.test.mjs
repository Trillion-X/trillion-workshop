// test-helpers/lay-pinned-packages.mjs lays a checkout's pinned npm packages into its own node_modules, each checked first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { blake3 } from '../tools/content-identity/read-data/identity.mjs';
import { LISTING, MARK, laidKeys, layPinnedPackages, pinnedPackages } from '../test-helpers/lay-pinned-packages.mjs';

const top = resolve(import.meta.dirname, '..');
const hex = bytes => Buffer.from(blake3(bytes)).toString('hex');
const tgz = (folder, files) => {
  mkdirSync(join(folder, 'package'), { recursive: true });
  for (const [name, text, mode] of files) writeFileSync(join(folder, 'package', name), text, { mode: mode ?? 0o644 });
  return execFileSync('tar', ['-czf', '-', '-C', folder, 'package']);
};

function made(t) {
  const root = mkdtempSync(join(tmpdir(), 'lay-pinned-'));
  t.after(() => { execFileSync('chmod', ['-R', 'u+rwX', root]); rmSync(root, { recursive: true, force: true }); });
  const place = join(root, 'place');
  mkdirSync(join(place, 'tools'), { recursive: true });
  // The checkout's own BLAKE3 owner, read from this Workshop's tools.
  symlinkSync(join(top, 'tools', 'content-identity'), join(place, 'tools', 'content-identity'));
  const noble = readFileSync(join(top, 'node_modules/@noble/hashes/package.json'));
  const nobleTgz = tgz(join(root, 'noble'), [['package.json', noble], ['index.js', 'export {};\n']]);
  const one = tgz(join(root, 'one'), [['package.json', '{"name":"one"}\n'], ['index.js', 'export const one = 1;\n', 0o600]]);
  const nested = tgz(join(root, 'nested'), [['package.json', '{"name":"two"}\n']]);
  const kept = join(root, 'kept');
  const keptFiles = { 'package.json': '{"name":"three"}\n', 'lib/three.js': 'export const three = 3;\n' };
  const keptPin = hex(Buffer.from('the archive the engine kept'));
  mkdirSync(join(kept, keptPin, 'lib'), { recursive: true });
  for (const [path, text] of Object.entries(keptFiles)) writeFileSync(join(kept, keptPin, path), text);
  writeFileSync(join(kept, keptPin, LISTING), JSON.stringify(Object.fromEntries(Object.entries(keptFiles).map(([path, text]) => [path, [hex(Buffer.from(text)), Buffer.byteLength(text)]]))));
  const archives = { 'https://example.test/noble.tgz': nobleTgz, 'https://example.test/one.tgz': one, 'https://example.test/two.tgz': nested };
  const pin = (url, bytes) => ({ version: '1.0.0', archive: 'tgz', fetch: { any: { url, blake3: bytes ? hex(bytes) : keptPin, checked_against: url } } });
  writeFileSync(join(place, 'pinned-files.json'), JSON.stringify({ programs: {}, packages: {
    'node_modules/@noble/hashes': pin('https://example.test/noble.tgz', nobleTgz),
    'node_modules/one/node_modules/two': pin('https://example.test/two.tgz', nested),
    'node_modules/one': pin('https://example.test/one.tgz', one),
    'node_modules/three': pin('https://example.test/three.tgz', null),
    'a-wheel': { version: '1', archive: 'zip', fetch: { any: { url: 'https://example.test/w.whl', blake3: '0'.repeat(64) } } },
  } }));
  writeFileSync(join(place, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/@noble/hashes': { integrity: `sha512-${createHash('sha512').update(nobleTgz).digest('base64')}` } } }));
  const fetched = [];
  const fetchBytes = async url => { fetched.push(url); return archives[url]; };
  return { place, kept, archives, fetched, fetchBytes };
}

test('every pinned npm package is laid at its own key, parents first, from a kept folder when there is one, else its archive', async t => {
  const { place, kept, fetched, fetchBytes } = made(t);
  assert.deepEqual(pinnedPackages(place).map(pin => pin.key), ['node_modules/one', 'node_modules/three', 'node_modules/@noble/hashes', 'node_modules/one/node_modules/two']);
  const dry = await layPinnedPackages(place, { kept, dry: true, fetchBytes });
  assert.deepEqual(dry.laid.map(row => [row.key, row.from]), [['node_modules/one', 'fetch'], ['node_modules/three', 'kept'], ['node_modules/@noble/hashes', 'fetch'], ['node_modules/one/node_modules/two', 'fetch']]);
  assert.equal(existsSync(join(place, 'node_modules')), false, 'a dry run writes nothing');
  assert.deepEqual(fetched, []);
  const done = await layPinnedPackages(place, { kept, fetchBytes });
  assert.deepEqual(done.refused, []);
  assert.equal(readFileSync(join(place, 'node_modules/three/lib/three.js'), 'utf8'), 'export const three = 3;\n');
  assert.equal(existsSync(join(place, 'node_modules/three', LISTING)), false, 'the engine\'s listing is not laid');
  assert.equal(statSync(join(place, 'node_modules/one/index.js')).mode & 0o777, 0o644, 'a file packed private is laid readable to all, as the engine lays it');
  assert.ok(existsSync(join(place, 'node_modules/one/node_modules/two/package.json')));
  assert.equal(JSON.parse(readFileSync(join(place, 'node_modules/one', MARK), 'utf8')).from, 'fetch');
  assert.ok(!fetched.includes('https://example.test/three.tgz'), 'a kept package is never fetched');
  assert.deepEqual(laidKeys(place).sort(), ['node_modules/@noble/hashes', 'node_modules/one', 'node_modules/one/node_modules/two', 'node_modules/three']);
  // Laid again at the same pins: nothing is fetched or copied.
  fetched.length = 0;
  const again = await layPinnedPackages(place, { kept, fetchBytes });
  assert.deepEqual([again.laid, again.kept_as_is, fetched], [[], 4, []]);
});

test('a package whose bytes are not its pin is refused by name, and one nothing pins any more is removed', async t => {
  const { place, kept, archives, fetchBytes } = made(t);
  await layPinnedPackages(place, { kept, fetchBytes });
  const pins = JSON.parse(readFileSync(join(place, 'pinned-files.json'), 'utf8'));
  pins.packages['node_modules/one'].fetch.any.blake3 = 'f'.repeat(64);
  delete pins.packages['node_modules/three'];
  writeFileSync(join(place, 'pinned-files.json'), JSON.stringify(pins));
  mkdirSync(join(place, 'node_modules/not-ours'), { recursive: true });
  const done = await layPinnedPackages(place, { kept, fetchBytes: async url => archives[url] });
  assert.deepEqual(done.refused, [{ key: 'node_modules/one', why: 'node_modules/one: its archive is not its BLAKE3 pin' }]);
  assert.deepEqual(done.removed, ['node_modules/three']);
  assert.ok(existsSync(join(place, 'node_modules/not-ours')), 'a folder this program did not lay is never touched');
  assert.ok(existsSync(join(place, 'node_modules/one/index.js')), 'the refused package keeps what was laid before');
});

test('the BLAKE3 owner\'s own package is refused when its archive is not the one the lockfile names', async t => {
  const { place, kept, archives } = made(t);
  const done = await layPinnedPackages(place, { kept, fetchBytes: async url => (url.endsWith('noble.tgz') ? archives['https://example.test/one.tgz'] : archives[url]) });
  assert.deepEqual(done.refused, [{ key: 'node_modules/@noble/hashes', why: 'its archive is not the one package-lock.json names' }]);
  assert.equal(existsSync(join(place, 'node_modules')), false);
});
