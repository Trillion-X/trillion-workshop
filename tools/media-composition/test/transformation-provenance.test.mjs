import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHashCodeHexFromJson } from '../../content-identity/read-data/identity.mjs';
import { transformationAddress, findKeptTransformation, reserveTransformation, completeTransformation } from '../read-data/transformation-provenance.mjs';
const id = c => '1f:' + c.repeat(64);
const request = {source_identity:id('a'),input_clip_identity:id('b'),start_us:1000000,end_us:6000000,provider:'provider',model_revision:'model@revision',operation:'appearance-only',parameters:{prompt:'neutral style',audio:'silent'},reference_identities:[id('c')]};
const address = transformationAddress(request);
const row = {...address, value:{spec:address.spec,state:'complete',derivative_identity:id('d'),generation_ref:'prediction-example',attempt_ref:'attempt-1',authorization_ref:'processing-record',spending_authority_ref:'no-charge-record',provider_receipt:{provider:request.provider,model_revision:request.model_revision,cost_cents:0}}};
const file = {identity:id('d'),media_type:'video/mp4',byte_length:100};
const find = (overrides={}) => findKeptTransformation(request,{records:[row],files:[file],...overrides});
test('identifies exact source interval, input bytes, provider revision and parameters',()=>{for(const patch of [{end_us:6000001},{input_clip_identity:id('e')},{model_revision:'model@other'},{parameters:{prompt:'another',audio:'silent'}},{reference_identities:[]}])assert.notEqual(transformationAddress({...request,...patch}).fingerprint,address.fingerprint);});
test('reuses only exact existing file candidate, without granting rights',()=>{const x=find();assert.equal(x.action,'candidate');assert.equal(x.derivative_identity,id('d'));assert.deepEqual(x.requires,['current-use-authority','independent-transformation-checks']);});
test('missing record does not claim a completed transform',()=>assert.equal(find({records:[]}).action,'not-kept'));
test('pending generation is not a reason to repeat a paid request',()=>assert.equal(find({records:[{...row,value:{...row.value,state:'pending'}}]}).action,'review'));
test('missing stored bytes require review, not regeneration',()=>assert.equal(find({files:[]}).action,'review'));
test('conflicting record requires review',()=>assert.equal(find({records:[row,row]}).action,'review'));
test('different spec with same stored fingerprint is rejected',()=>assert.equal(find({records:[{...row,value:{...row.value,spec:{...address.spec,operation:'different'}}}]}).action,'review'));
test('original cannot be called a transformed result',()=>assert.equal(find({records:[{...row,value:{...row.value,derivative_identity:id('b')}}],files:[{...file,identity:id('b')}]}).action,'review'));
test('invalid intervals, unpinned revision and nonfinite params are refused',()=>{for(const patch of [{end_us:0},{model_revision:''},{parameters:{strength:NaN}},{source_identity:'url'}])assert.throws(()=>transformationAddress({...request,...patch}));});
test('does not cache a floating provider model revision',()=>{for(const model_revision of ['latest','provider/model:latest','model@stable','model/current','default'])assert.throws(()=>transformationAddress({...request,model_revision}),/fixed model revision/);});
test('missing entries in the ordered reference list are refused',()=>assert.throws(()=>transformationAddress({...request,reference_identities:new Array(1)}),/exact content identity/));
test('sparse arrays and circular parameter objects are refused',()=>{const cyclic={};cyclic.self=cyclic;for(const parameters of [{frames:new Array(2)},cyclic])assert.throws(()=>transformationAddress({...request,parameters}),/sparse arrays|cycle/);});
test('a reference asset is not a generated derivative',()=>assert.equal(find({records:[{...row,value:{...row.value,derivative_identity:id('c')}}],files:[{...file,identity:id('c')}]}).action,'review'));
test('conflicting derivative facts require review in either order',()=>{for(const wrong of [{...file,byte_length:101},{...file,media_type:'image/png'},{...file,byte_length:0}]){assert.equal(find({files:[file,wrong]}).action,'review');assert.equal(find({files:[wrong,file]}).action,'review');}});
test('different names of identical derivative bytes can still reuse the same candidate',()=>assert.equal(find({files:[{...file,name:'/one.mp4'},{...file,name:'/two.mp4'}]}).action,'candidate'));

test('uses the canonical BLAKE3 identity of the exact normalized spec',()=>assert.equal(address.fingerprint, makeHashCodeHexFromJson(address.spec)));
test('object key order, including nested parameters, cannot cause a repeat generation',()=>{const a={...request,parameters:{look:{a:1,b:2},audio:'silent'}};const b={...request,parameters:{audio:'silent',look:{b:2,a:1}}};assert.equal(transformationAddress(a).fingerprint,transformationAddress(b).fingerprint);});
test('reference list order remains meaningful',()=>assert.notEqual(transformationAddress({...request,reference_identities:[id('c'),id('e')]}).fingerprint,transformationAddress({...request,reference_identities:[id('e'),id('c')]}).fingerprint));
test('fixture hash cannot override the canonical identity',()=>assert.equal(transformationAddress(request,()=>id('f')).fingerprint,address.fingerprint));

const claimArgs = {attempt_ref:'attempt-1',authorization_ref:'processing-record',spending_authority_ref:'no-charge-record',measured_by:{tool:'existing-owner'}};
const claim = reserveTransformation(request,claimArgs);
const receipt = {provider:request.provider,model_revision:request.model_revision,derivative_identity:id('d'),generation_ref:'prediction-example',cost_cents:0};
const completeArgs = {pending:claim.value,receipt,files:[file],measured_by:claimArgs.measured_by};
test('atomic claim uses the existing fact primary key and records the authority references',()=>{
  assert.match(claim.statement.sql,/on conflict \(identity,fact,part,fingerprint\) do nothing returning/i);
  assert.deepEqual(claim.statement.params.slice(0,4),[address.identity,address.fact,address.part,address.fingerprint]);
  assert.deepEqual(JSON.parse(claim.statement.params[4]),claim.value);
  assert.equal(claim.value.state,'pending');
  assert.equal(claim.value.spending_authority_ref,'no-charge-record');
  for (const key of ['authorization_ref','spending_authority_ref','attempt_ref']) assert.throws(()=>reserveTransformation(request,{...claimArgs,[key]:''}),/required/);
});
test('completion compares the complete previous claim, preserves the receipt and only yields a candidate',()=>{
  const x=completeTransformation(request,completeArgs);
  assert.match(x.statement.sql,/and value=\$5::jsonb returning/);
  assert.deepEqual(JSON.parse(x.statement.params[4]),claim.value);
  assert.deepEqual(JSON.parse(x.statement.params[5]),x.value);
  assert.equal(x.value.state,'complete');
  assert.deepEqual(x.value.provider_receipt,{provider:request.provider,model_revision:request.model_revision,cost_cents:0});
  assert.equal(find({records:[{...address,value:x.value}]}).action,'candidate');
});
test('cannot complete a mismatched claim or an unknown or mismatched provider result',()=>{
  assert.throws(()=>completeTransformation({...request,end_us:6000001},completeArgs),/does not match/);
  for (const bad of [{model_revision:'another'},{provider:'another'},{cost_cents:null},{cost_cents:-1},{derivative_identity:id('b')},{generation_ref:''}])
    assert.throws(()=>completeTransformation(request,{...completeArgs,receipt:{...receipt,...bad}}));
  assert.throws(()=>completeTransformation(request,{...completeArgs,pending:{...claim.value,state:'complete'}}),/does not match/);
});
test('cannot complete before consistent derivative Files facts exist',()=>{
  for(const files of [[],[file,{...file,byte_length:101}]])assert.throws(()=>completeTransformation(request,{...completeArgs,files}),/existing Files/);
});
test('legacy incomplete provenance and mismatched actual provider receipt are not cache hits',()=>{
  for(const provider_receipt of [undefined,{provider:'wrong',model_revision:request.model_revision,cost_cents:0},{provider:request.provider,model_revision:'wrong',cost_cents:0},{provider:request.provider,model_revision:request.model_revision,cost_cents:null}])
    assert.equal(find({records:[{...row,value:{...row.value,provider_receipt}}]}).action,'review');
});
