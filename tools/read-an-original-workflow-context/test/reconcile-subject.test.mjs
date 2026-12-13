import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedSubject, reconcileOriginalSubject } from '../do-work/reconcile-subject.mjs';
const nativeProtocol='native-run-subject-reconciliation/1';
const snapshot='1f:'+'a'.repeat(64),host='b'.repeat(40),inputIdentity='1f:'+'c'.repeat(64);
const claim={taken_by:'ai:fixture',taken_at:'2026-12-13T01:00:00Z',take_request:{key:'take-fixture',signature:'fixture-only',taken_at:'2026-12-13T01:00:00Z'}};
const request=()=>({run:'/fixture/original',actor:'ai:fixture',task_id:'record:calendar-task:typed-progress',expected_claim:structuredClone(claim),
  expected_snapshot:snapshot,expected_host_commit:host,request_key:'subject-fixture-1',apply:true});
function harness(mode='ack') {
  const calls=[];let applyCount=0;
  const context={protocol:'native-workflow-context/1',read_only:true,run:'/fixture/original',folder:'/physical/original',workflow:'workflow:content',snapshot,
    original:{started_by:'original-maker'},files:{'input.json':{identity:inputIdentity,bytes:80},'definition.json':{identity:'1f:'+'d'.repeat(64),bytes:40},'answers.json':null},
    input:{database:'client_a',piece_id:'thing:client:piece:one',kept_in:{database:'coordination'}},state:{status:'paused',waiting:[{step:'broll'}],failed:[]},answers:{selected:{}}};
  let row={run_id:'original',workflow:'workflow:content',piece:'',input_database:'',status:'paused',waiting:['broll'],claim:'original-claim',updated_at:'original-time'};
  if(mode==='current') Object.assign(row,{piece:context.input.piece_id,input_database:context.input.database});
  const out=(value,extra={})=>({code:0,started:true,stdout:JSON.stringify(value),stderr:'',...extra});
  const runHost=async(args,stdin,actor)=>{
    calls.push({args,stdin,actor});
    if(args[0]==='build-info') return out({protocol:'workflow-host-build/1',built_from:mode==='wrong-build'?'0'.repeat(40):host,capabilities:mode==='old-host'?[]:[nativeProtocol]});
    if(args[0]==='context') {
      const seen=structuredClone(context);
      if(mode==='stale'||(mode==='changed-native'&&applyCount)) {seen.snapshot='1f:'+'e'.repeat(64);seen.files['input.json'].identity=seen.snapshot;}
      if(mode==='incomplete-input') delete seen.input.database;
      return out(seen);
    }
    assert.deepEqual(args,['reconcile-run-subject','/fixture/original','-']);assert.equal(actor,'ai:fixture');
    const native=JSON.parse(stdin);assert.equal(native.request_key,'subject-fixture-1');assert.equal(native.expected_snapshot,snapshot);
    assert.equal(Object.hasOwn(native,'database'),false);assert.equal(Object.hasOwn(native,'piece'),false);
    if(mode==='runtime-not-started') return {code:null,started:false,stdout:'',stderr:'configured Python unavailable'};
    const before=structuredClone(row);
    const base={protocol:nativeProtocol,operation_identity:'run-subject-reconcile:'+'f'.repeat(64),request_key:native.request_key,
      run:context.run,actor,coordination_task:native.task_id,coordination_claim:native.expected_claim,snapshot,
      input_identity:context.files['input.json'],subject:{piece:context.input.piece_id,input_database:context.input.database},row_before:before,
      workflow_replayed:false,mutation_started:false,confirmed:true};
    if(native.apply) {
      applyCount++;
      if(mode==='refused') return out({protocol:nativeProtocol,outcome:'refused',mutation_started:false,error:'claim changed'},{code:1});
      if(before.piece===base.subject.piece&&before.input_database===base.subject.input_database) return out({...base,outcome:'already-current',row_after:before});
      Object.assign(row,base.subject);
      if(mode==='lost-ack') throw new Error('lost acknowledgement');
      if(mode==='protected-field') row.updated_at='changed-time';
      return out({...base,outcome:'reconciled',mutation_started:true,row_after:structuredClone(row)});
    }
    if(mode==='readback-lost') throw new Error('readback unavailable');
    const held=before.piece===base.subject.piece&&before.input_database===base.subject.input_database;
    const result={...base,outcome:held?'already-current':'not-current',row_after:before};
    if(mode==='foreign-readback') {result.row_after={...before,input_database:'client_b'};result.row_before=result.row_after;}
    return out(result,mode==='nonzero-readback'?{code:1}:{});
  };
  return {calls,runHost,count:()=>applyCount};
}

test('the fixed adapter confirms only the exact two-field native write and fresh read-only result',async()=>{
  const h=harness(),result=await reconcileOriginalSubject(request(),h);
  assert.equal(result.outcome,'reconciled');assert.equal(result.write_confirmed,true);assert.equal(result.subject_present,true);assert.equal(result.original_unchanged,true);
  assert.equal(h.count(),1);assert.deepEqual(h.calls.filter(c=>c.args[0]==='reconcile-run-subject').map(c=>JSON.parse(c.stdin).apply),[true,false]);
  assert.ok(h.calls.every(c=>['build-info','context','reconcile-run-subject'].includes(c.args[0])));
});
test('old or wrong native builds refuse before reading a run or starting the metadata operation',async()=>{
  for(const mode of ['old-host','wrong-build']) {const h=harness(mode),r=await reconcileOriginalSubject(request(),h);assert.equal(r.submitted,false);assert.equal(h.calls.length,1);}
});
test('stale original context or missing explicit subject refuses before the native metadata verb',async()=>{
  for(const mode of ['stale','incomplete-input']) {const h=harness(mode);await assert.rejects(()=>reconcileOriginalSubject(request(),h));assert.equal(h.count(),0);assert.ok(!h.calls.some(c=>c.args[0]==='reconcile-run-subject'));}
});
test('no caller database, piece, program, environment or replacement input is accepted',()=>{
  for(const field of ['database','piece','program','env','input','command','source']) assert.throws(()=>checkedSubject({...request(),[field]:'caller-value'}),/does not take/);
  for(const change of [{run:'relative'},{apply:'yes'},{request_key:'bad key'},{expected_claim:{...claim,taken_by:'ai:other'}},{expected_host_commit:'latest'}]) assert.throws(()=>checkedSubject({...request(),...change}));
});
test('a lost acknowledgement followed by a matching pair remains an unknown previous write',async()=>{
  const h=harness('lost-ack'),r=await reconcileOriginalSubject(request(),h);
  assert.equal(r.outcome,'subject-present-after-unknown');assert.equal(r.subject_present,true);assert.equal(r.write_confirmed,false);assert.equal(r.previous_attempt_outcome,'unknown');
  assert.equal(h.count(),1);assert.match(r.write_attribution,/not proof/);
});
test('apply false reads the same original subject without submitting an UPDATE or asserting prior success',async()=>{
  for(const mode of ['ack','current']) {
    const h=harness(mode),r=await reconcileOriginalSubject({...request(),apply:false},h);
    assert.equal(r.submitted,false);assert.equal(r.write_confirmed,false);assert.equal(r.previous_attempt_outcome,'not asserted');assert.equal(h.count(),0);
    assert.equal(r.outcome,mode==='current'?'already-current':'not-current');assert.equal(r.subject_present,mode==='current');
    assert.equal(h.calls.filter(c=>c.args[0]==='reconcile-run-subject').length,1);
  }
});
test('a changed original context cannot be reported as a verified metadata repair',async()=>{
  const h=harness('changed-native'),r=await reconcileOriginalSubject(request(),h);
  assert.equal(r.outcome,'original-context-changed');assert.equal(r.original_unchanged,false);assert.equal(r.write_confirmed,false);assert.equal(h.count(),1);
});
test('readback failure or a nonzero readback exit keeps the result unconfirmed without retrying the write',async()=>{
  for(const mode of ['readback-lost','nonzero-readback']) {const h=harness(mode),r=await reconcileOriginalSubject(request(),h);assert.equal(r.outcome,'reconciliation-unconfirmed');assert.equal(r.write_confirmed,false);assert.equal(r.subject_present,null);assert.equal(h.count(),1);}
});
test('a native receipt that changes a protected field cannot pass as the two-field update',async()=>{
  const h=harness('protected-field'),r=await reconcileOriginalSubject(request(),h);
  assert.equal(r.write_confirmed,false);assert.equal(r.outcome,'subject-present-after-unknown');assert.equal(r.previous_attempt_outcome,'unknown');
});
test('foreign subject readback cannot satisfy the client provenance check',async()=>{
  const h=harness('foreign-readback'),r=await reconcileOriginalSubject(request(),h);assert.equal(r.write_confirmed,false);assert.equal(r.subject_present,null);
});
test('native environment refusal does not start an UPDATE or perform a second native attempt',async()=>{
  const h=harness('runtime-not-started'),r=await reconcileOriginalSubject(request(),h);assert.equal(r.submitted,false);assert.equal(r.outcome,'not-started');assert.equal(h.count(),0);
  assert.equal(h.calls.filter(c=>c.args[0]==='reconcile-run-subject').length,1);
});
test('an acknowledged native claim refusal is retained without a new task or write attempt',async()=>{
  const h=harness('refused'),r=await reconcileOriginalSubject(request(),h);assert.equal(r.outcome,'refused');assert.equal(r.write_confirmed,false);assert.equal(h.count(),1);
  assert.equal(h.calls.filter(c=>c.args[0]==='reconcile-run-subject').length,1);
});
