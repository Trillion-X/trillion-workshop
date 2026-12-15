import {test} from 'node:test';
import assert from 'node:assert/strict';
import {correction,correctedDefinition} from '../do-work/correct-checks-read-bindings.mjs';
const rule=correction('growth-landscape-routes-only-to-landscape');
const edge=(from,to)=>({from,kind:'always',to});
const checks={from:'landscape#checks',kind:'on_result',to:'landscape#answer',config:{$kind:'binding',select:{from:'input',path:'output.held'},transform:[{op:'op:core.array_contains',args:{value:false}},{op:'op:core.not'}]}};
const before={steps:[],edges:[edge('setup','site'),edge('go-inside','landscape'),edge('landscape#answer','moves-vs-growth'),edge('landscape','landscape#checks'),checks,edge('landscape#refused','landscape#again'),edge('site#answer','history')]};
const fixed=correctedDefinition(before,rule);
test('correct only the exact original route edges, retaining original check and retry edges',()=>{
  assert.equal(fixed.changed,true);
  assert.equal(fixed.definition.edges.length,before.edges.length);
  for(const e of before.edges.slice(3)) assert.ok(fixed.definition.edges.some(x=>JSON.stringify(x)===JSON.stringify(e)));
  assert.deepEqual(fixed.definition.edges.filter(e=>e.from==='go-inside'),[edge('go-inside','moves-vs-growth')]);
  assert.equal(fixed.definition.edges.filter(e=>e.from==='landscape#answer').length,0);
});
test('setup branches declare exclusive modes and require continue',()=>{
  const branches=fixed.definition.edges.filter(e=>e.from==='setup');
  assert.equal(branches.length,2);
  for(const b of branches){
    assert.equal(b.kind,'on_result');
    assert.deepEqual(b.config.select,{from:'input',path:'output.person_said'});
    assert.deepEqual(b.config.transform[0],{op:'op:core.equals',args:{value:'continue'}});
    assert.equal(b.config.transform[1].op,'op:core.if');
    assert.equal(b.config.transform[1].args.else,false);
    assert.deepEqual(b.config.transform[1].args.then.select,{from:'input',path:'output.mode'});
  }
  for(const mode of ['full','content','quick','funnel-hack','landscape','watch']){
    const matching=branches.filter(b=>b.config.transform[1].args.then.transform[0].args.values.includes(mode));
    assert.equal(matching.length,1);
    assert.equal(matching[0].to,mode==='landscape'?'landscape':'site');
  }
  assert.ok(branches.every(b=>!b.config.transform[1].args.then.transform[0].args.values.includes('unknown')));
});
test('correction is idempotent and rejects a changed source edge',()=>{
  assert.equal(correctedDefinition(fixed.definition,rule).changed,false);
  const drift=structuredClone(before);
  drift.edges[0].to='unexpected';
  assert.throws(()=>correctedDefinition(drift,rule),/edge_changed/);
  assert.equal(before.edges[0].to,'site');
});
