import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {correctedDefinition,hash} from '../do-work/correct-checks-read-bindings.mjs';
const fixtures=JSON.parse(readFileSync(new URL('./fixtures/recipe-writer-read-guard-before.json',import.meta.url),'utf8'));
for(const fixture of fixtures){
  const rule=JSON.parse(readFileSync(new URL('../corrections/'+fixture.correction+'.json',import.meta.url),'utf8'));
  test(fixture.recipe+' applies its exact bounded writer changes once',()=>{
    const first=correctedDefinition(fixture.before,rule),second=correctedDefinition(first.definition,rule);
    assert.equal(first.changed,true);assert.equal(second.changed,false);assert.equal(hash(first.definition),fixture.after_sha256);
    assert.deepEqual(first.definition.edges,fixture.before.edges);assert.deepEqual(first.definition.uses,fixture.before.uses);
    assert.deepEqual(first.definition.steps.map(s=>s.id),fixture.before.steps.map(s=>s.id));
    const changed=new Set(rule.steps.map(p=>p.step));
    for(const step of fixture.before.steps)if(!changed.has(step.id))assert.deepEqual(first.definition.steps.find(s=>s.id===step.id),step);
  });
  test(fixture.recipe+' refuses a changed original writer before applying its correction',()=>{
    const current=structuredClone(fixture.before),target=current.steps.find(s=>s.id===rule.steps[0].step);
    target.config._ws9_concurrent_owner_change='preserve';
    assert.throws(()=>correctedDefinition(current,rule),/step_changed/);
  });
}
