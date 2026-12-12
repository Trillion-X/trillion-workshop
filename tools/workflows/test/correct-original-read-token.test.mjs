import {test} from 'node:test';
import assert from 'node:assert/strict';
import {applyCorrection,hash} from '../do-work/correct-checks-read-bindings.mjs';

const at='2001-01-01 00:00:00.123456+00';
function fixture({remove=false}={}) {
  const step={id:'keep',kind:'return',config:{value:'before'}};
  const after={...step,config:{value:'after'}};
  const gone={id:'gone',kind:'return',config:{value:'preserve until explicitly removed'}};
  const row={recipe:'workflow:ws9-corrector',definition:{steps:[step,...(remove?[gone]:[])],edges:[]},input_schema:null,source:null,source_is_sql_null:true,read_kept_at:at};
  const rule={name:'ws9-correction',recipe:row.recipe,source_key:'ws9_correction',why:'A bounded correction for fixture evidence.',steps:[{step:'keep',original_step_sha256:hash(step),corrected_step_sha256:hash(after),changes:[{path:['config','value'],value_before:'before',value_after:'after'}]},...(remove?[{step:'gone',removed_step:true,original_step_sha256:hash(gone)}]:[])]};
  return {row,rule};
}
function store(row,{onRead,onWrite}={}) {
  const calls=[];
  const sqlRows=(sql,params)=>{
    calls.push({sql,params});
    if(sql.includes('source_is_sql_null')) {
      const answer=structuredClone(row); onRead?.(row); return [answer];
    }
    if(sql.includes('update public.workflow_recipes')) {
      onWrite?.(row);
      if(params.at(-1)!==row.read_kept_at)return [];
      row.definition=JSON.parse(params[0]);row.source=JSON.parse(params[1]);row.source_is_sql_null=false;
      if(params[5]!==null)row.input_schema=JSON.parse(params[5]);
      row.read_kept_at='2002-01-01 00:00:00.654321+00';
      return [{recipe:row.recipe}];
    }
    if(sql.startsWith('select recipe,definition,input_schema,source from'))return [structuredClone(row)];
    throw new Error('unexpected SQL: '+sql);
  };
  return {sqlRows,calls};
}

test('one exact original timestamp is read with the definition and carried unchanged to its write',async()=>{
  const {row,rule}=fixture();const s=store(row);
  const result=await applyCorrection({database:'fixture',by:'fixture:ws9',rule},s);
  assert.equal(result.read_back,true);
  assert.equal(s.calls.length,3);
  assert.match(s.calls[0].sql,/kept_at::text as read_kept_at/);
  const write=s.calls[1];
  assert.equal(write.params[7],at);
  assert.match(write.sql,/set_config\('recipes\.read_kept_at', \$8::text, true\)/);
  assert.match(write.sql,/and kept_at=\$8::timestamptz/);
  assert.equal(row.source.ws9_correction.by,'fixture:ws9');
});

test('a changed row version is refused even if its other compared JSON returned to the same contents',async()=>{
  const {row,rule}=fixture();const before=structuredClone(row);
  const s=store(row,{onRead:row=>{row.read_kept_at='2001-01-01 00:00:00.123457+00';}});
  await assert.rejects(applyCorrection({database:'fixture',by:'fixture:ws9',rule},s),/original_recipe_changed/);
  assert.deepEqual(row.definition,before.definition);assert.equal(row.source,null);
  assert.equal(s.calls.length,2,'no refreshed token or readback masks the failed CAS');
  assert.equal(s.calls[1].params.at(-1),at,'the old payload retains the original snapshot token');
});

for(const readTime of [undefined,null,'',new Date('2001-01-01T00:00:00.123Z')]) {
  test('a changed correction without an exact text timestamp is refused: '+String(readTime),async()=>{
    const {row,rule}=fixture();row.read_kept_at=readTime;const s=store(row);
    await assert.rejects(applyCorrection({database:'fixture',by:'fixture:ws9',rule},s),/original_recipe_read_time_missing/);
    assert.equal(s.calls.length,1);assert.equal(row.source,null);
  });
}

test('named removal and original read token keep distinct parameters in the same write',async()=>{
  const {row,rule}=fixture({remove:true});const s=store(row);
  await applyCorrection({database:'fixture',by:'fixture:ws9',rule},s);
  const write=s.calls[1];assert.equal(write.params[7],'gone');assert.equal(write.params[8],at);
  assert.match(write.sql,/recipes\.removes_steps', \$8::text, true/);
  assert.match(write.sql,/recipes\.read_kept_at', \$9::text, true/);
  assert.match(write.sql,/and kept_at=\$9::timestamptz/);
  assert.deepEqual(row.definition.steps.map(s=>s.id),['keep']);
});

test('already-applied correction remains a no-op and does not acquire a fresh write token',async()=>{
  const {row,rule}=fixture();const s=store(row);
  await applyCorrection({database:'fixture',by:'fixture:ws9',rule},s);
  delete row.read_kept_at;const before=JSON.stringify(row);s.calls.length=0;
  const again=await applyCorrection({database:'fixture',by:'fixture:ws9',rule},s);
  assert.equal(again.changed,false);assert.equal(s.calls.length,1);assert.equal(JSON.stringify(row),before);
});
