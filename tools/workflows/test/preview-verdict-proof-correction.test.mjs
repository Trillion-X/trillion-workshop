import test from 'node:test';
import assert from 'node:assert/strict';
import { correction, correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';

const rule=correction('checks-verdicts-bind-complete-preview-before-and-after');
const part=rule.steps[0];
// Exact reviewed live writer shape, without duplicating the SQL or parameter values in the correction.
const original={id:'checks#verdicts',kind:'ask',config:{context:{do:"Write each required piece check's result for the exact cut as a piece_check_verdicts row (no AI turn), so piece_gate reads a verdict per required check.",step_id:'checks#verdicts',title:"Record each required check's verdict on the exact cut"},name:'tool:run-sql-in-my-database',input:{database:{$kind:'binding',resolve_nested_bindings:true,select:{from:'literal',value:0},transform:[{args:{values:[{$kind:'binding',select:{from:'input',path:'database'}},{$kind:'binding',select:{from:'input',path:'store.credential_name'},transform:[{args:{pattern:'-connection$',replacement:''},op:'op:core.text_regex_replace'}]}]},op:'op:core.coalesce'}]}}}};
for(const c of part.changes)original.config.input[c.path.at(-1)]=structuredClone(c.value_before);
const fixture=()=>({steps:[{id:'checks#gather',kind:'ask',config:{name:'python3'}},{id:'checks#copy-consistency',kind:'ask',config:{name:'python3'}},structuredClone(original),{id:'checks#failed',kind:'return'}],edges:[{from:'checks#copy-consistency',to:'checks#verdicts',kind:'on_result'},{from:'checks#verdicts',to:'checks#failed',kind:'always'}]});
test('guard matches reviewed writer and only changes its SQL and params',()=>{
 const before=fixture(),saved=structuredClone(before);
 assert.equal(hash(original),part.original_step_sha256);
 const fixed=correctedDefinition(before,rule);
 assert.equal(fixed.changed,true);
 assert.deepEqual(before,saved);
 const expected=structuredClone(before);
 for(const c of part.changes)expected.steps[2].config.input[c.path.at(-1)]=c.value_after;
 assert.deepEqual(fixed.definition,expected);
 assert.equal(hash(fixed.definition.steps[2]),part.corrected_step_sha256);
});
test('reapplying does not change the fixed recipe',()=>{
 const first=correctedDefinition(fixture(),rule);
 const second=correctedDefinition(first.definition,rule);
 assert.equal(second.changed,false);
 assert.deepEqual(second.definition,first.definition);
});
test('refuses an altered live writer and leaves it untouched',()=>{
 const before=fixture();
 before.steps[2].config.context.title+=' changed';
 const saved=structuredClone(before);
 assert.throws(()=>correctedDefinition(before,rule),/step_changed/);
 assert.deepEqual(before,saved);
});
test('refuses a duplicate writer',()=>{
 const before=fixture();before.steps.push(structuredClone(original));
 assert.throws(()=>correctedDefinition(before,rule),/step_missing_or_duplicated/);
});
test('proof arguments bind the two actual preceding step outputs, not caller input',()=>{
 const {definition}=correctedDefinition(fixture(),rule);
 const input=definition.steps[2].config.input;
 assert.equal(input.params.length,8);
 for(const [i,key,path] of [[6,'checks#gather','output.cut_source'],[7,'checks#copy-consistency','output']]){
  const binding=input.params[i];
  assert.deepEqual(binding.transform[0].args.values[0].select,{from:'steps',key,path});
  assert.equal(binding.transform[1].op,'op:core.stringify');
 }
 assert.ok(input.sql.includes("'checked_source', $7::jsonb, 'copy_consistency', $8::jsonb"));
 assert.ok(input.sql.includes("$8::jsonb->'before'=$7::jsonb"));
 assert.ok(!input.sql.includes("OR req.fid IN (SELECT version FROM k WHERE version IS NOT NULL)"));
});
