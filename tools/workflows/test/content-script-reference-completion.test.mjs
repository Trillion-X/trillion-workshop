import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const rule=correction('content-script-reference-completion-after-review');
const added=rule.steps.filter(p=>p.added_step).map(p=>p.added_step);
const get=id=>added.find(s=>s.id===id);
const edgePart=rule.steps.find(p=>p.edges_changed);
const edges=edgePart.edges_changed.map(c=>c.after).filter(Boolean);

test('the reviewed correction binds every changed or added part to exact bytes',()=>{
 assert.equal(rule.recipe,'workflow:make-one-piece-of-content-from-audience-to-publish');
 for(const p of rule.steps){
  assert.match(p.original_step_sha256,/^[0-9a-f]{64}$/);
  assert.match(p.corrected_step_sha256,/^[0-9a-f]{64}$/);
  if(p.added_step)assert.equal(hash(p.added_step),p.corrected_step_sha256);
 }
 assert.equal(hash(edgePart.edges_changed.map(c=>c.before??null)),edgePart.original_step_sha256);
 assert.equal(hash(edgePart.edges_changed.map(c=>c.after??null)),edgePart.corrected_step_sha256);
});

test('first and retry writers and reviewers can provide the same current evidence',()=>{
 for(const id of ['script','script#again','check-words','check-words#again']){
  const changes=rule.steps.find(p=>p.step===id).changes;
  for(const owner of ['context','input']){
   const shape=changes.find(c=>c.path.join('.')===`config.${owner}.submit.properties.word_template_evidence`).value_after;
   assert.equal(shape.additionalProperties,false);
   assert.deepEqual(shape.required,['folder']);
   assert.ok(shape.anyOf.some(x=>x.required.includes('template_identity')&&x.required.includes('filled_piece_identity')));
   assert.ok(shape.anyOf.some(x=>x.required.includes('adaptation_contract_identity')));
  }
 }
 const wire=JSON.stringify(get('script#template-input'));
 assert.match(wire,/script#answer/);
 assert.match(wire,/check-words#answer/);
 assert.match(wire,/reference_video/);
 assert.match(wire,/format#answer/);
});

test('the common final review success must pass the reference gate before production',()=>{
 const replaced=edgePart.edges_changed.filter(c=>c.before);
 assert.equal(replaced.length,1);
 assert.equal(replaced[0].before.from,'check-words#judge');
 assert.equal(replaced[0].before.to,'shoot-sheet');
 assert.equal(replaced[0].after.to,'script#template-input');
 assert.deepEqual(replaced[0].after.config,replaced[0].before.config);
 assert.equal(get('script#template-check').config.name,'tool:check-a-script-keeps-its-word-template');
 const asks=get('script#template-check').config.input;
 assert.match(JSON.stringify(asks),/"review"/);
 assert.match(JSON.stringify(asks),/"read-a-folder"/);
 const success=edges.find(e=>e.from==='script#template-check'&&e.to==='shoot-sheet');
 assert.equal(success.config.select.path,'output.passed');
 assert.deepEqual(success.config.transform,[{op:'op:core.equals',args:{value:true}}]);
});

test('original work stays allowed while missing, negative and unavailable evidence have explicit refusal paths',()=>{
 const original=edges.find(e=>e.from==='script#template-route'&&e.to==='shoot-sheet');
 assert.equal(original.config.select.path,'output.required');
 assert.deepEqual(original.config.transform,[{op:'op:core.equals',args:{value:false}}]);
 assert.ok(edges.some(e=>e.from==='script#template-evidence'&&e.to==='script#template-missing'));
 assert.ok(edges.some(e=>e.from==='script#template-check'&&e.to==='script#template-refused'));
 assert.ok(edges.some(e=>e.from==='script#template-check'&&e.kind==='on_failure'&&e.to==='script#template-unavailable'));
 for(const id of ['script#template-missing','script#template-refused','script#template-unavailable'])assert.equal(get(id).kind,'fail');
 assert.ok(!edgePart.edges_changed.some(e=>e.before?.to==='script#lessons'));
});
