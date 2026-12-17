import fs from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {makeHashCodeHexFromBytes as identityOf} from '../../content-identity/read-data/identity.mjs';
import {correctedDefinition, correctedInputSchema, correction} from '../do-work/correct-checks-read-bindings.mjs';
import { storeTables } from '../../plan-tasks-and-todo-lists/test/store-tables.mjs';

const original = JSON.parse(fs.readFileSync(new URL('./fixtures/plan-keeper-before-bounded-input.json', import.meta.url), 'utf8'));
const rule = correction('keep-plan-bytes-inside-the-workflow');
const fixed = correctedDefinition(original.definition, rule).definition;
const step = (definition, id) => definition.steps.find(s => s.id === id);

test('the existing correction owner preserves all unnamed steps, edges, schemas and guards', () => {
  assert.equal(rule.steps.length, 8);
  assert.deepEqual(fixed.edges, original.definition.edges);
  assert.deepEqual(fixed.steps.map(s => s.id), original.definition.steps.map(s => s.id));
  assert.deepEqual(correctedInputSchema(original.input_schema, rule), {changed:false,input_schema:original.input_schema});
  const changed = new Set(rule.steps.filter(p=>!p.inside).map(p=>p.step));
  for (const old of original.definition.steps) if (!changed.has(old.id)) assert.deepEqual(step(fixed,old.id),old);
  for (const before of original.definition.uses) {
    const after = fixed.uses.find(u=>u.id===before.id);
    assert.deepEqual(after.edges,before.edges);
    assert.deepEqual(after.steps.map(s=>s.id),before.steps.map(s=>s.id));
    const names = new Set(rule.steps.filter(p=>p.inside===before.id).map(p=>p.step));
    for (const old of before.steps) if(!names.has(old.id)) assert.deepEqual(step(after,old.id),old);
  }
  for (const id of ['write-start','write','verify-file','keep','read-back','file-mismatch']) assert.deepEqual(step(fixed,id),step(original.definition,id));
  assert.equal(correctedDefinition(fixed,rule).changed,false);
});

test('a drifted named step is refused instead of overwriting a newer correction', () => {
  for (const part of rule.steps) {
    const changed = structuredClone(original.definition);
    const holder = part.inside ? changed.uses.find(u=>u.id===part.inside) : changed;
    step(holder,part.step).config.owner_added = 'a later owner change';
    assert.throws(()=>correctedDefinition(changed,rule),/step_changed/);
  }
});

test('only the local return binding reads the entire rendered text', () => {
  const hashStep = step(fixed,'hash-plan');
  assert.equal(hashStep.kind,'return');
  assert.deepEqual(hashStep.config.value.identity, {$kind:'binding',select:{from:'steps',key:'read',path:'output.rows.0.text'},transform:[{op:'op:core.content_identity'}]});
  assert.deepEqual(hashStep.config.value.bytes, {$kind:'binding',select:{from:'steps',key:'read',path:'output.rows.0.byte_length'}});
  const all=[...fixed.steps,...fixed.uses.flatMap(u=>u.steps)];
  for(const s of all.filter(s=>s.kind==='ask')) assert.equal(JSON.stringify(s.config.input).includes('"output.rows.0.text"'),false,s.id);
  for (const id of ['write-pieces','verify-pieces']) {
    const c=step(fixed,id).config;
    assert.equal(c.parallel,false);
    assert.equal(c.tolerate_item_errors,false);
    assert.deepEqual(c.source,{$kind:'binding',select:{from:'steps',key:'read',path:'output.rows.0.pieces'}});
    assert.deepEqual(Object.keys(c.inputs).sort(),['identity','name','upload_id']);
    assert.equal(c.inputs.identity.select.key,'name-plan');
  }
});

async function seeded() {
  const db=new PGlite();
  await db.exec('create table things (id text primary key,kind text,title text,head text,facts jsonb); create table calendar_tasks (id text primary key,title text,status text,changed_at timestamptz,notes text,handover text,evidence text,blocked_by jsonb,waiting_on text,taken_by text,manual_order integer);');
  // Every other table the task rules keep records in (task-moves.json rows_in_tables), made from the rules themselves.
  await db.exec(storeTables());
  const plan='thing:fixture:plan:bounded';
  const head='1f:'+'1'.repeat(64);
  await db.query('insert into things values ($1,$2,$3,$4,$5)',[plan,'plan','Full plan héllo 🌍',head,{tasks:'fixture:task:*',file_name:'complete-plan.md'}]);
  const evidence='Evidence stays exact: héllo 🌍.\n'.repeat(45_000);
  await db.query('insert into calendar_tasks values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[
    'fixture:task:large','Preserve all evidence','In progress','2026-12-12T20:30:00Z','A full note | with\nnewlines','Original handover\n'+evidence,'Original evidence\n'+evidence.slice(0,50_000),{id:'dependency'},'the existing owner','ai:fixture',1]);
  await db.query('insert into calendar_tasks values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[
    'fixture:task:done','Already done','Done','2026-12-12T20:31:00Z','Approved note','Retained completion','Exact evidence',null,null,null,2]);
  return {db,plan,head,evidence};
}

test('actual PostgreSQL rendering keeps all old bytes and splits UTF8 from the same snapshot',async()=>{
  const {db,plan,head,evidence}=await seeded();
  try {
    const old=(await db.query(step(original.definition,'read').config.input.sql,[plan])).rows[0];
    const now=(await db.query(step(fixed,'read').config.input.sql,[plan])).rows[0];
    const {byte_length,pieces,...priorFields}=now;
    assert.deepEqual(priorFields,old,'the complete prior render and its head/facts are unchanged');
    assert.equal(now.head,head);
    assert.equal(now.facts.version_parent,head);
    assert.equal(now.facts.version_ref,'main');
    assert.ok(now.text.includes(evidence),'the complete large handover is retained');
    const expected=Buffer.from(now.text,'utf8');
    assert.ok(expected.length>1_114_112,'this is an actual oversized input counterexample');
    assert.equal(byte_length,expected.length);
    assert.notEqual(now.text.length,byte_length,'multibyte text must use bytes, not characters');
    let offset=0;
    const chunks=[];
    for(const p of pieces){
      const chunk=Buffer.from(p.content_base64,'base64');
      assert.equal(p.offset,offset);
      assert.equal(p.length,chunk.length);
      assert.ok(chunk.length>0&&chunk.length<=12_000);
      assert.equal(p.content_base64.includes('\n'),false);
      chunks.push(chunk);offset+=chunk.length;
    }
    assert.equal(offset,byte_length);
    assert.deepEqual(Buffer.concat(chunks),expected);
    assert.equal(identityOf(Buffer.concat(chunks)),identityOf(expected));
    await db.query("update calendar_tasks set handover='newer canonical handover' where id='fixture:task:large'");
    assert.deepEqual(Buffer.concat(chunks),expected,'held pieces remain bound to their first snapshot');
    const later=(await db.query(step(fixed,'read').config.input.sql,[plan])).rows[0];
    assert.notEqual(later.text,now.text,'a later run must read current records again');
  } finally {await db.close();}
});

test('actual naming SQL accepts only bounded metadata and preserves filename validation',async()=>{
  const db=new PGlite();
  try {
    const sql=step(fixed,'name-plan').config.input.sql;
    const identity='1f:6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85';
    const args=['2026-12-12','full-plan.md',identity,1_600_007];
    const result=(await db.query(sql,args)).rows[0];
    assert.equal(result.name,'/2026-12-12/full-plan-6437b3ac.md');
    assert.equal(result.identity,identity);
    assert.equal(Number(result.byte_length),args[3]);
    assert.match(result.upload_id,/^[0-9a-f]{32}$/);
    assert.equal(Object.hasOwn(result,'pieces'),false);
    assert.ok(Buffer.byteLength(JSON.stringify({sql,params:args}))<4_096);
    for(const [index,value] of [[0,'../../escape'],[1,'../escape.md'],[2,'1f:not-a-hash'],[3,0],[3,-1]]){
      const bad=[...args];bad[index]=value;
      assert.equal((await db.query(sql,bad)).rows.length,0);
    }
  } finally {await db.close();}
});

test('the unchanged whole-file guard rejects every changed identity, size or name',async()=>{
  const db=new PGlite();
  try {
    const sql=step(fixed,'verify-file').config.input.sql;
    const id='1f:'+'a'.repeat(64), name='/2026-12-12/plan-aaaaaaaa.md';
    const ok=[id,id,16_001,16_001,name,name,JSON.stringify({identity:id,bytes:16_001})];
    assert.equal((await db.query(sql,ok)).rows[0].verified,true);
    for(const index of [1,3,5,6]){
      const bad=[...ok];
      bad[index]=index===1?'1f:'+'b'.repeat(64):index===3?16_000:index===5?'/wrong.md':JSON.stringify({identity:id,bytes:16_000});
      assert.equal((await db.query(sql,bad)).rows[0].verified,false);
    }
  } finally {await db.close();}
});

test('the actual per-span SQL refuses changed bytes, length, offset and identity',async()=>{
  const db=new PGlite();
  try {
    const child=fixed.uses.find(u=>u.id.endsWith(':verify-one-piece'));
    const sql=step(child,'compare').config.input.sql;
    const text=Buffer.from('héllo 🌍','utf8').toString('base64'), id='1f:'+'a'.repeat(64);
    const count=Buffer.from(text,'base64').length, ok=[text,text,count,count,12_000,12_000,id,id];
    assert.equal((await db.query(sql,ok)).rows[0].verified,true);
    for(const index of [1,3,5,7]){
      const bad=[...ok];bad[index]=index===1?'YQ==':index===3?count-1:index===5?0:'1f:'+'b'.repeat(64);
      assert.equal((await db.query(sql,bad)).rows[0].verified,false);
    }
  } finally {await db.close();}
});
