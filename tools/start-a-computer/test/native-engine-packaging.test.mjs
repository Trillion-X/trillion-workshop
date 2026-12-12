import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRow, select } from '../../../test-helpers/run-a-row.mjs';
import { packageFilesByRow } from '../../../test-helpers/tool-row-imports.mjs';

const repo=fileURLToPath(new URL('../../../',import.meta.url));
const id='tool:apply-a-native-engine-build';
const row=JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json',import.meta.url))).records.find(r=>r.payload.id===id).payload;
const packed=JSON.parse(readFileSync(new URL('../../../package-files.json',import.meta.url)))[id];

test('the native engine entry has its exact owner-generated package closure',{timeout:180000},()=>{
  assert.ok(packed?.length);
  assert.deepEqual(packed,packageFilesByRow({repo,ref:'HEAD'})[id]);
});
test('the manifest-staged real artifact reader loads its source owner without credentials or a deployment',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'native-engine-package-test-'));
  const previous=process.env.WORKSHOP_SOURCE;process.env.WORKSHOP_SOURCE=repo;
  const commit='2'.repeat(40),binary=Buffer.from(`build ${commit}\nagain ${commit}\nthird ${commit}\n`);
  await mkdir(join(folder,'out/trillion-x86_64-unknown-linux-gnu'),{recursive:true});
  await writeFile(join(folder,'out/trillion-x86_64-unknown-linux-gnu/trillion'),binary);
  await writeFile(join(folder,'trillion-x86_64-unknown-linux-gnu.tar.xz'),'archive fixture');
  const sample={stand_in_programs:{b3sum:'case "$2" in *.tar.xz) printf "%s\\n" "'+ '3'.repeat(64) +'";; */trillion) printf "%s\\n" "'+ '4'.repeat(64) +'";; *) exit 71;; esac'}};
  const effective=structuredClone(row);effective.invoke.files.package_files=packed;
  try {
    const ran=await runRow(effective,{operation:'artifact',commit,archive_blake3:'3'.repeat(64),binary_blake3:'4'.repeat(64),artifact_folder:folder},sample);
    assert.equal(ran.cannot,undefined,ran.cannot);assert.equal(ran.code,0,ran.stderr);
    const result=select(ran.last,effective.result_selector);
    assert.equal(result.protocol,'native-engine-build/1');assert.equal(result.submitted,false);
    assert.equal(result.artifact.binary_sha256,createHash('sha256').update(binary).digest('hex'));
    assert.equal(ran.calls.length,0);
  } finally {
    if(previous===undefined)delete process.env.WORKSHOP_SOURCE;else process.env.WORKSHOP_SOURCE=previous;
    await rm(folder,{recursive:true,force:true});
  }
});
