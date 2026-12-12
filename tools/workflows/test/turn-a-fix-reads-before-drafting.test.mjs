import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {correctedDefinition,hash} from '../do-work/correct-checks-read-bindings.mjs';
import {runWorkflow} from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';
const before=JSON.parse(readFileSync(new URL('./fixtures/turn-a-fix-before-read-order.json',import.meta.url),'utf8'));
const rule=JSON.parse(readFileSync(new URL('../corrections/turn-a-fix-reads-its-current-workflow-before-drafting.json',import.meta.url),'utf8'));
const after=correctedDefinition(before,rule).definition;
const step=id=>after.steps.find(s=>s.id===id);
const fixtureId='workflow:original-state-fixture',fixtureAt='2001-01-01 00:00:00.123456+00';
function fixtureDraft(){return {recipe:fixtureId,title:'New title',job:'New job',produces:'New output',input_schema:'{}',definition:JSON.stringify({id:fixtureId,steps:[{id:'required-check',kind:'return',config:{value:'after'}}],edges:[]})};}
// Resolve the exact writer through the existing engine, with no SQL host. Its
// paused ask is the actual nine-position input that would reach the SQL owner.
async function writerBinding(readResult,{writer=step('write-the-workflow'),draft=fixtureDraft(),omitRead=false}={}){
  const steps=[
    {id:'choose-the-target',kind:'return',config:{value:{recipe:fixtureId}}},
    ...(!omitRead?[{id:'read-the-target',kind:'return',config:{value:readResult}}]:[]),
    {id:'draft-the-workflow',kind:'return',config:{value:draft}},
    structuredClone(writer),
  ];
  const definition={id:'workflow:disposable-original-read-binding',name:'Disposable original read binding',kind:'workflow',is_active:true,version:1,steps,edges:steps.slice(0,-1).map((s,i)=>({from:s.id,to:steps[i+1].id,kind:'always'}))};
  return runWorkflow({definitions:[definition],workflow_id:definition.id,input:{fact:{where:'fixture-only-no-sql-host'}},partition:'disposable-original-read-binding'});
}
function sqlAsk(result){
  assert.equal(result.status,'paused',JSON.stringify(result));
  assert.equal(result.waiting.length,1,JSON.stringify(result));
  assert.equal(result.waiting[0].step_id,'write-the-workflow');
  return result.waiting[0].input;
}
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
  assert.equal(first.changed,true);assert.equal(second.changed,false);assert.equal(hash(first.definition),'d58c759f346cd2e502f4a7f1f711e01043976399db863763813039aac94d0690');
});
test('every path to a write selects identity then reads the complete target then drafts',()=>{
  const paths=pathsTo('write-the-workflow');assert.ok(paths.length);
  for(const p of paths){const at=['choose-the-target','read-the-target','draft-the-workflow','write-the-workflow'].map(s=>p.indexOf(s));assert.ok(at.every(i=>i>=0));assert.deepEqual([...at].sort((a,b)=>a-b),at);}
});
test('reader and writer bind the selected identity while the write retains the original timestamp',()=>{
  const read=step('read-the-target').config.input,write=step('write-the-workflow').config.input;
  assert.equal(read.params[0].select.key,'choose-the-target');
  assert.equal(write.params[0].select.key,'choose-the-target');
  assert.equal(write.params[6].select.key,'read-the-target');assert.equal(write.params[6].select.path,'output.rows');
  assert.deepEqual(write.params[6].transform,[{op:'op:core.get_path',args:{path:'0.kept_at'}}]);
  assert.equal(write.params[7].select.key,'draft-the-workflow');assert.equal(write.params[7].select.path,'output.recipe');
  assert.equal(write.params[8].select.key,'read-the-target');assert.equal(write.params[8].select.path,'output.rows');
  assert.deepEqual(write.params[8].transform,[{op:'op:core.stringify',args:{format:'json'}}]);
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

test('the actual prior binding fails valid absence before SQL while the corrected binding retains nine positions',async()=>{
  const prior=structuredClone(step('write-the-workflow'));
  prior.config.input.params[6]={$kind:'binding',select:{from:'steps',key:'read-the-target',path:'output.rows.0.kept_at'}};
  assert.equal(hash(prior),'29d18d85301a6049f907817556626fd8d9c26d295feee41e46a543512c4cbd26');
  const oldResult=await writerBinding({rows:[]},{writer:prior});
  assert.equal(oldResult.status,'failed');assert.equal(oldResult.waiting.length,0);
  assert.match(oldResult.error_message,/binding-missing.*read-the-target.*output\.rows\.0\.kept_at/);
  const ask=sqlAsk(await writerBinding({rows:[]})),draft=fixtureDraft();
  assert.equal(ask.params.length,9);
  assert.deepEqual(ask.params,[fixtureId,draft.title,draft.job,draft.produces,draft.input_schema,draft.definition,null,fixtureId,'[]']);
  assert.equal(ask.sql,prior.config.input.sql,'the binding repair does not change SQL policy');
  assert.equal(ask.credential_name,'fixture-only-no-sql-host');
});

test('the actual existing-row binding retains the original exact microseconds and complete read snapshot',async()=>{
  const rows=[{recipe:fixtureId,kept_at:fixtureAt,title:'Original title',source:{owner:'fixture'},flags:['required']}];
  const ask=sqlAsk(await writerBinding({rows}));
  assert.equal(ask.params.length,9);assert.equal(ask.params[6],fixtureAt);
  assert.equal(ask.params[7],fixtureId);assert.deepEqual(JSON.parse(ask.params[8]),rows);
  assert.match(ask.params[6],/\.123456\+00$/);
});

test('missing original read or missing rows still fails at the real binding boundary',async()=>{
  for(const options of [{read:{}},{read:null},{read:{rows:[]},omitRead:true}]){
    const result=await writerBinding(options.read,{omitRead:options.omitRead});
    assert.equal(result.status,'failed',JSON.stringify(result));
    assert.equal(result.waiting.length,0);assert.match(result.error_message,/binding-missing/);
  }
});

test('the real bindings do not turn malformed original row containers into an empty original read',async()=>{
  for(const rows of [null,{},'missing',0,false,[null],[{recipe:fixtureId}]]){
    const ask=sqlAsk(await writerBinding({rows}));
    assert.equal(ask.params.length,9);assert.notEqual(ask.params[8],'[]');
    assert.equal(ask.params[6],null);
  }
});

test('actual engine-bound inputs preserve absence, deleted, stale, concurrent-insert and malformed-read SQL refusals',async()=>{
  const db=new PGlite();
  try{
    await db.exec(`CREATE TABLE public.workflow_recipes (
      recipe text PRIMARY KEY,title text,job text,produces text,input_schema jsonb,definition jsonb,
      fires_when jsonb,wakes jsonb,source jsonb,made_from jsonb,flags jsonb,
      kept_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    const originalDefinition={id:fixtureId,steps:[{id:'required-check',kind:'return',config:{value:'before'}}],edges:[]};
    const originalRead=[{recipe:fixtureId,kept_at:fixtureAt}];
    const setup=async currentAt=>{
      await db.exec('TRUNCATE public.workflow_recipes');
      if(currentAt)await db.query(`INSERT INTO public.workflow_recipes(recipe,title,definition,fires_when,wakes,source,made_from,flags,kept_at)
        VALUES($1,'Original title',$2::jsonb,'{"schedule":"keep"}','[{"id":"original-wake"}]','{"source":"keep"}','["original-owner"]','{"approval":"keep"}',$3::timestamptz)`,[fixtureId,JSON.stringify(originalDefinition),currentAt]);
    };
    const rowsNow=async()=>(await db.query('SELECT to_jsonb(r) AS row FROM public.workflow_recipes r ORDER BY recipe')).rows.map(r=>r.row);
    const cases=[
      {name:'valid original absence creates once',read:[],written:true},
      {name:'valid existing original updates',read:originalRead,currentAt:fixtureAt,written:true},
      {name:'deleted original cannot resurrect',read:originalRead},
      {name:'stale original cannot overwrite',read:originalRead,currentAt:'2001-01-01 00:00:00.123457+00'},
      {name:'absent original cannot overwrite concurrent insert',read:[],currentAt:fixtureAt},
      ...[null,{},'missing',0,false,[null],[{recipe:fixtureId}]].map((read,i)=>({name:'malformed original read '+i,read})),
      {name:'multiple original rows refuse',read:[...originalRead,...originalRead],currentAt:fixtureAt},
      {name:'wrong original identity refuses',read:[{recipe:'workflow:other',kept_at:fixtureAt}],currentAt:fixtureAt},
      {name:'draft identity remains fixed',read:[],draft:{...fixtureDraft(),recipe:'workflow:other'}},
    ];
    for(const c of cases){
      await setup(c.currentAt);const beforeRows=await rowsNow();
      const ask=sqlAsk(await writerBinding({rows:c.read},{draft:c.draft??fixtureDraft()}));
      assert.equal(ask.params.length,9,c.name);
      const result=await db.query(ask.sql,ask.params),afterRows=await rowsNow();
      assert.equal(result.rows[0].written,Boolean(c.written),c.name);
      if(!c.written)assert.deepEqual(afterRows,beforeRows,c.name+' preserves all current rows');
      else{
        assert.equal(afterRows.length,1,c.name);assert.deepEqual(afterRows[0].definition,JSON.parse(fixtureDraft().definition));
        if(beforeRows.length)for(const key of ['fires_when','wakes','source','made_from','flags'])assert.deepEqual(afterRows[0][key],beforeRows[0][key],c.name+' preserves '+key);
        else{
          const replay=await db.query(ask.sql,ask.params);assert.equal(replay.rows[0].written,false,'same bound absence cannot replace its new row');
          assert.deepEqual(await rowsNow(),afterRows,'absence replay preserves its created row');
        }
      }
    }
  }finally{await db.close();}
});

test('the exact writer separates original absence from existing, deleted and invalid original reads',async()=>{
  const db=new PGlite();
  try {
    await db.exec(`CREATE TABLE public.workflow_recipes (
      recipe text PRIMARY KEY,title text,job text,produces text,input_schema jsonb,definition jsonb,
      fires_when jsonb,wakes jsonb,source jsonb,made_from jsonb,flags jsonb,
      kept_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    const id='workflow:original-state-fixture',at='2001-01-01 00:00:00.123456+00';
    const originalDefinition={id,steps:[{id:'required-check',kind:'return',config:{value:'before'}}],edges:[]};
    const nextDefinition=structuredClone(originalDefinition);nextDefinition.steps[0].config.value='after';
    const originalRead=[{recipe:id,kept_at:at}];
    const baseParams=[id,'New title','New job','New output','{}',JSON.stringify(nextDefinition),at,id,JSON.stringify(originalRead)];
    const setup=async(current=true,currentAt=at)=>{
      await db.exec('TRUNCATE public.workflow_recipes');
      if(current)await db.query(`INSERT INTO public.workflow_recipes(recipe,title,definition,fires_when,wakes,source,made_from,flags,kept_at)
        VALUES($1,'Original title',$2::jsonb,'{"schedule":"keep"}','[{"id":"original-wake"}]','{"source":"keep"}','["original-owner"]','{"approval":"keep"}',$3::timestamptz)`,[id,JSON.stringify(originalDefinition),currentAt]);
    };
    const rows=async()=> (await db.query('SELECT to_jsonb(r) AS row FROM public.workflow_recipes r ORDER BY recipe')).rows.map(r=>r.row);
    const cases=[
      {name:'existing original updates only its row',written:true},
      {name:'original absence creates once',current:false,token:null,read:[],written:true},
      {name:'deleted after original read refuses resurrection',current:false},
      {name:'changed after original read refuses',currentAt:'2001-01-01 00:00:00.123457+00'},
      {name:'original absence cannot overwrite a concurrent insert',token:null,read:[]},
      {name:'missing original result cannot create',current:false,token:null,read:null},
      {name:'object original result cannot create',current:false,token:null,read:{}},
      {name:'scalar original result cannot create',current:false,token:null,read:'missing'},
      {name:'multiple original rows refuse',read:[...originalRead,...originalRead]},
      {name:'wrong original identity refuses',read:[{recipe:'workflow:other',kept_at:at}]},
      {name:'missing original timestamp refuses',read:[{recipe:id}]},
      {name:'original existence with no token cannot create',current:false,token:null},
      {name:'original absence with a token cannot create',current:false,read:[]},
      {name:'token different from the original read refuses',token:'2001-01-01 00:00:00.123455+00'},
      {name:'draft retargeting refuses',draftId:'workflow:other'},
      {name:'definition retargeting refuses',definition:{...nextDefinition,id:'workflow:other'}},
      {name:'malformed steps refuse',definition:{...nextDefinition,steps:{}}},
      {name:'missing edges refuse',definition:{id,steps:nextDefinition.steps}},
    ];
    for(const c of cases){
      await setup(c.current!==false,c.currentAt??at);
      const beforeRows=await rows(),params=[...baseParams];
      if(Object.hasOwn(c,'token'))params[6]=c.token;
      if(Object.hasOwn(c,'read'))params[8]=JSON.stringify(c.read);
      if(c.draftId)params[7]=c.draftId;
      if(c.definition)params[5]=JSON.stringify(c.definition);
      const result=await db.query(step('write-the-workflow').config.input.sql,params),afterRows=await rows();
      assert.equal(result.rows[0].written,Boolean(c.written),c.name);
      if(!c.written)assert.deepEqual(afterRows,beforeRows,c.name+' preserves current state');
      else {
        assert.equal(afterRows.length,1,c.name);assert.deepEqual(afterRows[0].definition,nextDefinition,c.name);
        if(beforeRows.length)for(const field of ['fires_when','wakes','source','made_from','flags'])assert.deepEqual(afterRows[0][field],beforeRows[0][field],c.name+' preserves '+field);
        else {
          const retry=await db.query(step('write-the-workflow').config.input.sql,params);
          assert.equal(retry.rows[0].written,false,'an absence replay cannot replace the created row');
          assert.deepEqual(await rows(),afterRows,'an absence replay preserves the created row');
        }
      }
    }
  } finally {await db.close();}
});

