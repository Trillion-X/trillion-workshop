import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEdits, requestFromRow } from '../do-work/apply-a-computer-row.mjs';
import { wantedFromRow, candidateOf } from '../do-work/native-engine-build.mjs';

const input={computer_name:'fixture',workshop_commit:'1'.repeat(40),commit:'2'.repeat(40),archive_blake3:'3'.repeat(64),binary_blake3:'4'.repeat(64)};
const candidate=candidateOf(input,'5'.repeat(64));
const before={name:'fixture',address:'192.0.2.2',os:'linux',arch:'x86_64',libc:'gnu',_what:'fixture',runs:{rendered_from_workshop:'1'.repeat(40),units:[{unit:'unchanged.service'}],engine_build:{engine_commit:'a'.repeat(40),engine_archive_blake3:'b'.repeat(64),engine_binary_blake3:'c'.repeat(64),engine_sha256:'d'.repeat(64),wf_revision:'unchanged'}}};

test('the real row owner accepts the typed snapshot and changes exactly the four engine pins',()=>{
  const request=requestFromRow(before,wantedFromRow(before,input,candidate));
  const {row}=applyEdits(before,request.edits),expected=structuredClone(before);
  Object.assign(expected.runs.engine_build,candidate);
  assert.deepEqual(row,expected);
});
test('the real row owner refuses a concurrent unrelated row change before editing anything',()=>{
  const request=requestFromRow(before,wantedFromRow(before,input,candidate));
  for(const mutate of [r=>r.runs.units.push({unit:'peer-added.service'}),r=>r.address='198.51.100.3',r=>r.runs.engine_build.wf_revision='peer-new-wf']){
    const moved=structuredClone(before);mutate(moved);const untouched=structuredClone(moved);
    assert.throws(()=>applyEdits(moved,request.edits),/row changed|request is stale/);
    assert.deepEqual(moved,untouched);
  }
});
test('the same real owner applies the explicit existing UI pin with engine pins in one exact row edit',()=>{
  const original=structuredClone(before);
  original.runs.units.push({unit:'review-player.service',repository:'https://github.com/Trillion-X/trillion-workshop.git',program:'tools/play-an-edit-from-its-recipe/do-work/play-an-edit.mjs',workshop_commit:'e'.repeat(40)});
  const combined={...input,review_player_commit:'f'.repeat(40)};
  const request=requestFromRow(original,wantedFromRow(original,combined,candidate));
  const expected=structuredClone(original);Object.assign(expected.runs.engine_build,candidate);expected.runs.units[1].workshop_commit=combined.review_player_commit;
  assert.deepEqual(applyEdits(original,request.edits).row,expected);
  const peer=structuredClone(original);peer.runs.units[1].workshop_commit='9'.repeat(40);
  assert.throws(()=>applyEdits(peer,request.edits),/row changed|request is stale/);
});
