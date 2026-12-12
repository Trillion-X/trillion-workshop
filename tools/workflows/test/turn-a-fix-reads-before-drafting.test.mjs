import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {correctedDefinition,hash} from '../do-work/correct-checks-read-bindings.mjs';
const before=JSON.parse(readFileSync(new URL('./fixtures/turn-a-fix-before-read-order.json',import.meta.url),'utf8'));
const rule=JSON.parse(readFileSync(new URL('../corrections/turn-a-fix-reads-its-current-workflow-before-drafting.json',import.meta.url),'utf8'));
const after=correctedDefinition(before,rule).definition;
const step=id=>after.steps.find(s=>s.id===id);
function pathsTo(target){
  const paths=[];
  function walk(id,path){
    assert.ok(!path.includes(id),'no new graph cycle');
    const next=[...path,id];if(id===target){paths.push(next);return;}
    for(const edge of after.edges.filter(e=>e.from===id))walk(edge.to,next);
  }
  walk('read-the-decision',[]);return paths;
}
test('the existing correction owner applies the exact draft repair once',()=>{
  const first=correctedDefinition(before,rule),second=correctedDefinition(first.definition,rule);
  assert.equal(first.changed,true);assert.equal(second.changed,false);assert.equal(hash(first.definition),'9adacebfa6d76a07dc7d5e3cd86e4b1bbea9c393d030587cbde255f24fe0421b');
});
test('every path to a write selects identity then reads the complete target then drafts',()=>{
  const paths=pathsTo('write-the-workflow');assert.ok(paths.length);
  for(const p of paths){const at=['choose-the-target','read-the-target','draft-the-workflow','write-the-workflow'].map(s=>p.indexOf(s));assert.ok(at.every(i=>i>=0));assert.deepEqual([...at].sort((a,b)=>a-b),at);}
});
test('reader and writer bind the selected identity while the write retains the original timestamp',()=>{
  const read=step('read-the-target').config.input,write=step('write-the-workflow').config.input;
  assert.equal(read.params[0].select.key,'choose-the-target');
  assert.equal(write.params[0].select.key,'choose-the-target');
  assert.equal(write.params[6].select.key,'read-the-target');assert.equal(write.params[6].select.path,'output.rows.0.kept_at');
  assert.equal(write.params[7].select.key,'draft-the-workflow');assert.equal(write.params[7].select.path,'output.recipe');
  assert.match(read.sql,/definition.*fires_when.*wakes.*source.*flags.*kept_at::text AS kept_at/);
});
test('final authoring receives current row and all the previously read fix evidence',()=>{
  const messages=step('draft-the-workflow').config.input.messages;
  const bound=messages.filter(m=>typeof m.content==='object').map(m=>m.content.select.key);
  for(const id of ['read-the-lineage','choose-the-target','read-the-target','read-the-misses','read-the-check-verdicts','read-the-maker-steps'])assert.ok(bound.includes(id));
});
test('the repair preserves every existing step id, every unrelated step and all embedded workflows',()=>{
  const changed=new Set(rule.steps.filter(s=>s.step).map(s=>s.step));
  for(const s of before.steps){const got=step(s.id);assert.ok(got);if(!changed.has(s.id))assert.deepEqual(got,s);}
  assert.deepEqual(after.uses,before.uses);
  assert.equal(after.steps.length,before.steps.length+1);
});
test('a concurrently changed target step refuses the correction',()=>{
  const current=structuredClone(before);current.steps.find(s=>s.id==='read-the-target').config.input.sql+=' LIMIT 1';
  assert.throws(()=>correctedDefinition(current,rule),/step_changed/);
});
test('a concurrently added unrelated regression check is preserved by the bounded correction',()=>{
  const current=structuredClone(before),check={id:'concurrent-required-check',kind:'return',config:{value:'required'}};
  current.steps.push(check);const fixed=correctedDefinition(current,rule);
  assert.deepEqual(fixed.definition.steps.find(s=>s.id===check.id),check);
});
test('a changed edge cannot silently be replaced by an old graph',()=>{
  const current=structuredClone(before);current.edges.find(e=>e.from==='read-the-target').to='stop-cas-refused';
  assert.throws(()=>correctedDefinition(current,rule),/edge_changed/);
});
