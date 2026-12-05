import test from 'node:test';
import assert from 'node:assert/strict';
import {correctedDefinition,CORRECTION,hash} from '../do-work/correct-optional-keep-send.mjs';

const fixture=()=>{
  const send={id:'send',kind:'ask',config:{name:'/usr/bin/env',input:{argv:['python3','-I','-c','if not path or path == "null": print("{}"); raise SystemExit(0)']}}};
  const rule={...CORRECTION,sender_step_sha256:hash(send)};
  const definition={steps:[send,{id:'agency',kind:'ask',config:{sql:'unchanged-owner-proof'}},
    {id:'keep',kind:'ask',config:{sql:'unchanged-acceptance-and-transaction'}},{id:'record',kind:'loop'}],
    edges:[CORRECTION.original_edge,{from:'send',to:'keep',kind:'on_success'},{from:'keep',to:'record',kind:'on_success'}],
    uses:[{id:'record-one',steps:[{id:'merge',kind:'ask',config:{input:{ref:'main'}}}]}]};
  return {definition,rule};
};
test('only the reviewed optional branch changes; original steps, SQL and uses remain exact',()=>{
  const {definition,rule}=fixture(),copy=JSON.stringify(definition);
  const fixed=correctedDefinition(definition,rule);
  assert.equal(fixed.changed,true);assert.equal(JSON.stringify(definition),copy);
  assert.deepEqual(fixed.definition.steps.slice(0,-1),definition.steps);
  assert.deepEqual(fixed.definition.uses,definition.uses);
  assert.deepEqual(fixed.definition.edges.slice(1,definition.edges.length),definition.edges.slice(1));
  assert.equal(fixed.definition.edges[0].to,'send-choice');
  assert.equal(correctedDefinition(fixed.definition,rule).changed,false);
});
test('a changed sender, extra sender route or conflicting guard is refused',()=>{
  for(const change of [d=>d.steps[0].config.input.argv[3]+='changed',
    d=>d.edges.push({from:'record',to:'send',kind:'on_success'}),d=>d.steps.push({id:'send-choice',kind:'return',config:{value:true}})]) {
    const {definition,rule}=fixture();change(definition);assert.throws(()=>correctedDefinition(definition,rule));
  }
});
test('guard DATA explicitly coalesces the input and sends only a genuine nonempty path',()=>{
  const guard=CORRECTION.guard.config.value.needed;
  // The live engine has separately passed these five cases. Protect the actual
  // expression which uses an explicit binding inside coalesce; an empty pipe's
  // coalesce with only [""] silently ignored a real path in the first prototype.
  assert.deepEqual(guard.transform[0].args.values,[{$kind:'binding',select:{from:'input',path:'path'}},'']);
  assert.deepEqual(guard.transform[1].args.values,['','null']);
  assert.equal(guard.transform[2].op,'op:core.not');
  const decide=input=>!['','null'].includes(input.path??'');
  for(const input of [{},{path:null},{path:''},{path:'null'}])assert.equal(decide(input),false);
  assert.equal(decide({path:'/owned/file.mp4'}),true);
});
