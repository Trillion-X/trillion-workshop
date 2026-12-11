import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hashContent } from '../do-work/hash-content.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
const tool = fileURLToPath(new URL('../', import.meta.url));
const abc = '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85';

test('official BLAKE3 vectors: empty and abc', () => {
  assert.deepEqual(hashContent({text:'abc'}), {blake3:abc,identity:`1f:${abc}`,bytes:3});
  assert.equal(hashContent({text:''}).blake3,'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
});
test('UTF-8 bytes preserve whitespace and normalization', () => {
  const text = 'é\r\n🦋 ';
  const bytes = new TextEncoder().encode(text);
  assert.equal(hashContent({text}).identity, makeHashCodeHexFromBytes(bytes));
  assert.equal(hashContent({text}).bytes, bytes.length);
  assert.notEqual(hashContent({text:'é'}).blake3,hashContent({text:'é'}).blake3);
});
test('base64 hashes raw binary, empty bytes and the same bytes as text', () => {
  for (const bytes of [Buffer.alloc(0),Buffer.from('abc'),Buffer.from([0,255,128,10]),Buffer.from([1,2]),Buffer.from([1])]) {
    assert.deepEqual(hashContent({base64:bytes.toString('base64')}),
      {blake3:makeHashCodeHexFromBytes(bytes).slice(3),identity:makeHashCodeHexFromBytes(bytes),bytes:bytes.length});
  }
  assert.equal(hashContent({base64:'YWJj'}).blake3,abc);
  assert.equal(hashContent({base64:'YWJj'}).blake3,hashContent({text:'abc'}).blake3);
});
test('refuse invalid shapes and base64 that is not standard padded base64', () => {
  for (const input of [null,[],{}, {text:'x',base64:'eA=='}, {text:3}, {base64:3}, {text:'x',extra:true}, {path:'input'}]) {
    assert.throws(() => hashContent(input));
  }
  for (const base64 of ['YWJj\n','YW Jj','YWJ','YQ=','YQ===','=YWJj','YWJj-_8=','YR==']) {
    assert.throws(() => hashContent({base64}),/standard base64/, base64);
  }
});
test('real JSON CLI returns result and nonzero JSON error', () => {
  const run = input => spawnSync(process.execPath,[path.join(tool,'do-work/hash-content.mjs')],{input,encoding:'utf8'});
  const good = run('{"text":"abc"}');
  assert.equal(good.status,0); assert.equal(JSON.parse(good.stdout).result.blake3,abc);
  const bytes = run('{"base64":"YWJj"}');
  assert.equal(bytes.status,0); assert.equal(JSON.parse(bytes.stdout).result.blake3,abc);
  for (const input of ['{','{}']) {const bad = run(input); assert.equal(bad.status,2); assert.ok(JSON.parse(bad.stdout).error);}
});
test('transport handling leaves the exactly-one-input contract strict', () => {
  assert.throws(() => hashContent({text:'abc',computer:{}}),/exactly one/);
  const run = input => spawnSync(process.execPath,[path.join(tool,'do-work/hash-content.mjs')],
    {input:JSON.stringify(input),encoding:'utf8'});
  for (const input of [{text:'abc',computer:{}},{base64:'YWJj',computer:{}}]) {
    const good = run(input);
    assert.equal(good.status,0);
    assert.equal(JSON.parse(good.stdout).result.blake3,abc);
  }
  for (const input of [{computer:{}},{text:'abc',base64:'YWJj',computer:{}},{text:'abc',computer:{},unknown:true}]) {
    const refused = run(input);
    assert.equal(refused.status,2);
    assert.match(JSON.parse(refused.stdout).error,/exactly one/);
  }
});
test('the descriptor is a container row that needs no capability and no folder, so a Linux computer can run it', async () => {
  const descriptor = JSON.parse(await readFile(path.join(tool,'what-this-tool-does-and-how-to-run-it.json'),'utf8')).records[0].payload;
  // A computer row runs only where the platform binding contains it (Elestio's Landlock binding offers none, so such a row
  // answers "files its program needs could not be read"); a container row has no capability to grant.
  assert.equal(descriptor.invoke.kind, 'container');
  assert.equal(descriptor.invoke.capabilities, undefined);
  assert.deepEqual(descriptor.invoke.may_reach, []);
  assert.deepEqual(Object.keys(descriptor.input_schema.properties).sort(), ['base64','text']);
  assert.ok(descriptor.invoke.run.every(part => typeof part === 'string'));
});
test('descriptor package mounts run without checkout imports', async () => {
  const descriptor = JSON.parse(await readFile(path.join(tool,'what-this-tool-does-and-how-to-run-it.json'),'utf8')).records[0].payload;
  const root = await mkdtemp(path.join(tmpdir(),'blake3-package-'));
  const workshop = path.resolve(tool,'../..');
  for (const mount of descriptor.invoke.files.package_files) {
    const base = mount.package ? path.join(workshop,'tools',mount.package) : path.join(workshop,mount.packages[0]);
    for (const source of mount.paths) {
      const dest = path.join(root,mount.at,source);
      await mkdir(path.dirname(dest),{recursive:true});
      await cp(path.join(base,source),dest,{recursive:true});
    }
  }
  const cli = path.join(root,descriptor.invoke.run[1]);
  const result = spawnSync(process.execPath,[cli],{input:JSON.stringify({base64:'YWJj',computer:{}}),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr); assert.equal(JSON.parse(result.stdout).result.blake3,abc);
});
