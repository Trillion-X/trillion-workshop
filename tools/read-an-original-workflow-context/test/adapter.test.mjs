import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runRow, select } from '../../../test-helpers/run-a-row.mjs';

const row=JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json',import.meta.url))).records[0].payload;

test('the granted original folder reaches the real native reader and returns its accepted value',async()=>{
  assert.deepEqual(row.invoke.capabilities,['read-a-folder']);
  assert.deepEqual(row.invoke.may_reach,[]);
  assert.equal(row.invoke.key,undefined);
  assert.equal(row.invoke.source_tree,undefined);
  const sample=row.verify[0];const ran=await runRow(row,sample.input,sample);
  assert.equal(ran.cannot,undefined,ran.cannot);assert.equal(ran.code,0,ran.stderr);
  const result=select(ran.last,row.result_selector);
  assert.equal(result.protocol,'native-workflow-context/1');assert.equal(result.read_only,true);
  assert.equal(result.original.starter,'ai:sample-original');assert.equal(result.successor_actor,null);
  assert.equal(result.state.waiting[0].step,'edit');assert.equal(result.state.steps['old-branch'],'failed');
  assert.deepEqual(result.answers.selected.script.answer,{text:'Already accepted sample words'});
  assert.equal(ran.calls.length,0,'no account/database/engine request is made');
});

test('the grant envelope and foreign command fields never reach native reader options',async()=>{
  const sample=row.verify[0];const ran=await runRow(row,{...sample.input,
    computer:{'read-a-folder':{folder:'/not-the-admitted-folder'}},command:'start another workflow'},sample);
  assert.equal(ran.cannot,undefined,ran.cannot);assert.equal(ran.code,0,ran.stderr);
  const result=select(ran.last,row.result_selector);
  assert.equal(result.read_only,true);assert.equal(result.state.waiting[0].step,'edit');
  assert.deepEqual(result.answers.selected.script.answer,{text:'Already accepted sample words'});
  assert.equal(ran.calls.length,0);
});

test('omitted reader options retain native defaults without manufacturing null values',async()=>{
  const sample=row.verify[0];const ran=await runRow(row,{},sample);
  assert.equal(ran.cannot,undefined,ran.cannot);assert.equal(ran.code,0,ran.stderr);
  const result=select(ran.last,row.result_selector);
  assert.equal(result.state.waiting[0].step,'edit');assert.equal(result.answers.rows.length,1);
  assert.deepEqual(result.answers.selected,{});assert.equal(ran.calls.length,0);
});
