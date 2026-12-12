import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { engineBuildFile } from '../do-work/render-what-a-computer-runs.mjs';
import { engineRollbackWrites, putBackTheFiles, readsOnly } from '../do-work/start-a-computer.mjs';

const OLD = 'a'.repeat(64), NEW = 'b'.repeat(64);
const build = directory => ({ directory, service:'engine', container:'fixture-engine',
  args:{ENGINE_COMMIT:'engine_commit'}, engine_commit:'2'.repeat(40), engine_sha256:NEW,
  verify_in_container:[{argv:['sha256sum','/usr/local/bin/engine'],output_starts_with:'engine_sha256'}] });

test('rollback captures actual prior bytes while the forward build retains the candidate verification', async () => {
  const current=build('/opt/example'), file=engineBuildFile(current), sent=[];
  const writes=await engineRollbackWrites({}, {engine_build:current}, [file], {[file.path]:'old compose'}, async(_m,command)=>{sent.push(command);return `${OLD}  /usr/local/bin/engine\n`;});
  assert.deepEqual(sent,["docker exec 'fixture-engine' 'sha256sum' '/usr/local/bin/engine'"]);
  assert.deepEqual(writes[0].then,file.then);assert.match(writes[0].then[0][2],new RegExp(NEW));
  assert.match(writes[0].rollback_then[0][2],new RegExp(OLD));assert.ok(!writes[0].rollback_then[0][2].includes(NEW));
  assert.equal(file.rollback_then,undefined);assert.equal(current.engine_sha256,NEW);
});

test('prior identity capture refuses unreadable, malformed or unsupported checks before any writes', async () => {
  for(const answer of ['', 'not-a-hash', 'c'.repeat(63), 'c'.repeat(65)]){
    const current=build('/opt/example'),file=engineBuildFile(current);
    await assert.rejects(engineRollbackWrites({}, {engine_build:current}, [file], {[file.path]:'old'}, async()=>answer), /prior engine binary/);
  }
  for(const argv of [['sh','-c','echo unsafe'],['sha256sum','/usr/../engine']]){
    const current={...build('/opt/example'),verify_in_container:[{argv,output_starts_with:'engine_sha256'}]},file=engineBuildFile(current);
    await assert.rejects(engineRollbackWrites({}, {engine_build:current}, [file], {[file.path]:'old'}, async()=>{throw new Error('must not execute');}), /declared sha256sum/);
  }
});

test('the read-only plan admits only the exact binary-hash read and withholds executable or shell substitutions', async () => {
  const sent=[],reads=readsOnly(async(_m,command)=>{sent.push(command);return `${OLD}  /usr/local/bin/engine\n`;});
  const valid="docker exec 'fixture-engine' 'sha256sum' '/usr/local/bin/engine'";
  assert.match(await reads.run({},valid),new RegExp(OLD));
  for(const command of [valid+'; touch /tmp/not-allowed',valid+' && docker restart fixture-engine',"docker exec 'fixture-engine' 'sh' '-c' 'id'",valid.replace('/usr/local/bin/engine','/usr/../engine'),valid.replace('sha256sum','rm')]) assert.equal(await reads.run({},command),'');
  assert.deepEqual(sent,[valid]);assert.equal(reads.notRun.length,5);
});

test('a forced downstream failure restores actual Compose bytes and the real generated rollback shell verifies the prior binary', async t => {
  // The engine-owned tool TMPDIR can contain spaces; this owner's directory DATA deliberately cannot.
  const directory=realpathSync(mkdtempSync('/tmp/engine-rollback-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const bin=join(directory,'bin');mkdirSync(bin);
  const current=build(directory),prior={...current,engine_commit:'1'.repeat(40),engine_sha256:OLD};
  const file=engineBuildFile(current),oldFile=engineBuildFile(prior),backup=`${file.path}.bak-fixture`;
  writeFileSync(join(directory,'Dockerfile'),'ARG ENGINE_COMMIT=checkout-default\n');
  writeFileSync(file.path,oldFile.text);writeFileSync(backup,oldFile.text);
  writeFileSync(join(directory,'current-sha'),OLD+'\n');
  writeFileSync(join(bin,'docker'),`#!/bin/sh
set -eu
case "$1" in
  compose)
    if grep -q '${prior.engine_commit}' "$ENGINE_FIXTURE/docker-compose.override.yml"; then
      printf '%s\\n' '${OLD}' > "$ENGINE_FIXTURE/current-sha"
    else
      printf '%s\\n' '${NEW}' > "$ENGINE_FIXTURE/current-sha"
    fi
    ;;
  exec) printf '%s  /usr/local/bin/engine\\n' "$(cat "$ENGINE_FIXTURE/current-sha")" ;;
  *) exit 2 ;;
esac
`);chmodSync(join(bin,'docker'),0o700);
  const env={...process.env,PATH:`${bin}:${process.env.PATH}`,ENGINE_FIXTURE:directory};
  const run=async(_m,command)=>execFileSync('/bin/sh',['-c',command],{env,encoding:'utf8'});
  const writes=await engineRollbackWrites({}, {engine_build:current}, [file], {[file.path]:oldFile.text}, run);
  writeFileSync(file.path,file.text);
  execFileSync(file.then[0][0],file.then[0].slice(1),{env});
  assert.equal(readFileSync(join(directory,'current-sha'),'utf8').trim(),NEW);
  let receipt;
  try { throw new Error('forced downstream boot check'); }
  catch { receipt=await putBackTheFiles({},run,[{path:file.path,backup}],{unitsOf:()=>[],slotted:new Set(),writes}); }
  assert.equal(receipt.failed,undefined);assert.deepEqual(receipt.restored,[file.path]);
  assert.equal(readFileSync(file.path,'utf8'),oldFile.text);
  assert.equal(readFileSync(join(directory,'current-sha'),'utf8').trim(),OLD);
});

test('unchanged or newly created engine files do not claim a prior captured identity', async () => {
  const current=build('/opt/example'),file=engineBuildFile(current),run=async()=>{throw new Error('must not read a nonexistent prior build');};
  assert.deepEqual(await engineRollbackWrites({}, {engine_build:current}, [], {[file.path]:file.text}, run),[]);
  assert.deepEqual(await engineRollbackWrites({}, {engine_build:current}, [file], {}, run),[file]);
});
