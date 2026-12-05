import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {sendOne,openSource,routeOf,safeFailure} from '../do-work/send-files-through-the-files-tool.mjs';
import {makeHashCodeHexFromBytes} from '../../content-identity/read-data/identity.mjs';
import {keepInRawPieces,RAW_PIECES} from '../../records-door/read-data/raw-pieces.mjs';

function fixture(t) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'files-door-test-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const root=path.join(base,'.git','scratch');fs.mkdirSync(root,{recursive:true});
  const file=path.join(root,'frame.jpg'),bytes=Buffer.from([0,255,0,12,7,255,13]);fs.writeFileSync(file,bytes);
  return {base,root,file,bytes,item:{path:file,identity:makeHashCodeHexFromBytes(bytes),bytes:bytes.length}};
}
test('an expected identity mismatch makes no Files call',async t=>{
  const f=fixture(t);let calls=0;
  await assert.rejects(sendOne({...f.item,identity:'1f:'+'0'.repeat(64)},f.root,{}, {call:async()=>{calls++;}}),{code:'source_identity_mismatch'});
  assert.equal(calls,0);
});
test('a path outside the granted root and an escaping symlink are refused',t=>{
  const f=fixture(t);const outside=path.join(f.base,'outside');fs.writeFileSync(outside,'outside');
  const link=path.join(f.root,'link');fs.symlinkSync(outside,link);
  for(const file of [outside,link]) assert.throws(()=>openSource({path:file},f.root),{code:'original_input_refused'});
});
test('a new file uses set-once naming and expected identity, then verifies its actual name',async t=>{
  const f=fixture(t);let found=0,kept=0;
  const answer=await sendOne(f.item,f.root,{}, {
    call:async(_route,op,input)=>{
      assert.equal(op,'find_file');
      if(found++===0) throw Object.assign(new Error('not found'),{code:'namespace_not_found'});
      assert.equal(input.name_or_identity,'/2026-12-04/frame-clash.jpg');
      return {identity:f.item.identity,byte_length:f.bytes.length};
    },keep:async(_route,_name,source,options)=>{
      kept++;assert.equal(options.nameOnce,true);assert.equal(options.expectedIdentity,f.item.identity);
      assert.equal(options.mediaType,'image/jpeg');
      assert.equal(options.pieceBytes,RAW_PIECES.piece_bytes);
      assert.deepEqual(source.readAt(0,source.size),f.bytes);options.beforeFinish();
      return {identity:f.item.identity,byte_length:f.bytes.length,name:'/2026-12-04/frame-clash.jpg'};
    }});
  assert.equal(kept,1);assert.equal(answer.read_back,true);assert.equal(answer.held,false);assert.equal(answer.bytes,f.bytes.length);
});
test('the advertised sender holds only its native folder and exact Files calls',()=>{
  const card=JSON.parse(fs.readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json',import.meta.url),'utf8'));
  const row=card.records.find(x=>x.payload?.id==='tool:send-verified-local-files-through-files').payload;
  assert.deepEqual(row.invoke.capabilities,['read-a-folder']);assert.deepEqual(row.invoke.may_reach,[]);
  assert.equal(row.invoke.key,undefined);assert.deepEqual(row.invoke.session,{});
  assert.equal(row.invoke.max_run_ms,3600000);
  assert.deepEqual(row.invoke.records.rights[0].operations,
    ['bounds','find_file','name_held_file','write_file_start','write_file_piece','write_file_finish']);
  assert.deepEqual(row.input_schema.properties.items.items.required,['path']);
  assert.ok(row.input_schema.properties.path);assert.ok(row.input_schema.properties.computer);
});
test('an already held file is only named and independently read back',async t=>{
  const f=fixture(t);const ops=[];
  const answer=await sendOne(f.item,f.root,{}, {call:async(_route,op)=>{
    ops.push(op);return op==='name_held_file'?{name:'/held/frame.jpg'}:{identity:f.item.identity,byte_length:f.bytes.length};
  },keep:async()=>{throw new Error('must not upload');}});
  assert.deepEqual(ops,['find_file','name_held_file','find_file']);assert.equal(answer.held,true);assert.equal(answer.sent_bytes,0);
});
test('a changed file is refused before finish and a false readback is not a kept receipt',async t=>{
  const f=fixture(t);
  await assert.rejects(sendOne(f.item,f.root,{}, {call:async()=>{throw {code:'namespace_not_found'};},keep:async(_r,_n,_s,options)=>{
    fs.writeFileSync(f.file,'changed');options.beforeFinish();throw new Error('must not finish');
  }}),{code:'source_changed'});
  fs.writeFileSync(f.file,f.bytes);let found=false;
  await assert.rejects(sendOne(f.item,f.root,{}, {call:async()=>{if(!found){found=true;throw {code:'namespace_not_found'};}return {identity:f.item.identity,byte_length:999};},
    keep:async()=>({identity:f.item.identity,byte_length:f.bytes.length,name:'/kept/file.jpg'})}),{code:'namespace_not_read_back',outcome:'unknown'});
});
test('a descriptor never redirects a run token to a remote host; errors expose no raw text',()=>{
  for(const url of ['https://remote.invalid/mcp','http://192.168.1.1/mcp','file:///tmp/x']) assert.throws(()=>routeOf({url,capability:'secret',files_resource:'tool:your-files'}),{code:'no_files'});
  const error={code:'secret-not-a-code',message:'secret-not-a-code',outcome:'unknown'};
  assert.deepEqual(safeFailure(error),{code:'files_send_failed',outcome:'unknown',refused:'The file was not confirmed kept.'});
});
function fakeRoute(handle) {
  return {url:'http://127.0.0.1:1/mcp',capability:'synthetic-test',filesTool:'tool:your-files',wait:async()=>{},fetchImpl:async(_url,options)=>{
    const message=JSON.parse(options.headers['x-call']?Buffer.from(options.headers['x-call'],'base64url').toString():options.body);
    const call=message.params.arguments.input.call;
    const answer=await handle(call,options.headers['x-call']?Buffer.from(options.body):null);
    return {ok:true,status:200,headers:{get:()=> 'application/json'},text:async()=>JSON.stringify({result:{structuredContent:{tool:'tool:your-files',result:{structuredContent:answer}}}})};
  }};
}
test('raw-pieces sends the source identity and set-once rule to the owner and retains exact bytes',async()=>{
  const bytes=Buffer.from('abcdef');let stored=Buffer.alloc(0),checked=false;const calls=[];
  const route=fakeRoute((call,body)=>{
    calls.push(call.name);const input=call.arguments;
    if(call.name==='write_file_start'){assert.equal(input.name_once,true);return {next_offset:stored.length};}
    if(call.name==='write_file_piece'){assert.equal(input.offset,stored.length);stored=Buffer.concat([stored,body]);return {next_offset:stored.length};}
    assert.equal(checked,true);assert.equal(input.identity,makeHashCodeHexFromBytes(bytes));return {state:'finished'};
  });
  await keepInRawPieces(route,'/file',{size:bytes.length,readAt:(offset,n)=>bytes.subarray(offset,offset+n)},
    {uploadId:'a'.repeat(32),pieceBytes:2,bytesPerSecond:0,nameOnce:true,expectedIdentity:makeHashCodeHexFromBytes(bytes),beforeFinish:()=>{checked=true;}});
  assert.deepEqual(stored,bytes);assert.deepEqual(calls,['write_file_start','write_file_piece','write_file_piece','write_file_piece','write_file_finish']);
});
test('raw-pieces refuses a missing source span and an impossible server offset without finish',async()=>{
  let finishes=0;
  const route=fakeRoute(call=>{if(call.name==='write_file_finish')finishes++;return {next_offset:0};});
  await assert.rejects(keepInRawPieces(route,'/file',{size:2,readAt:()=>Buffer.alloc(0)}),{code:'source_changed'});
  const bad=fakeRoute(()=>({next_offset:999}));
  await assert.rejects(keepInRawPieces(bad,'/file',{size:2,readAt:()=>Buffer.alloc(2)}),{code:'upload_offset_invalid'});
  assert.equal(finishes,0);
});
