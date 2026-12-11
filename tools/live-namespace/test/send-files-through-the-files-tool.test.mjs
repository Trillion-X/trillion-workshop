import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {sendOne,openSource,routeOf,safeFailure,run,sendWindow,bytePacer,SMALL_FILE_BYTES} from '../do-work/send-files-through-the-files-tool.mjs';
import {makeHashCodeHexFromBytes} from '../../content-identity/read-data/identity.mjs';
import {keepInRawPieces,callFilesWithRetry,RAW_PIECES} from '../../records-door/read-data/raw-pieces.mjs';

function fixture(t,size=SMALL_FILE_BYTES+7) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'files-door-test-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const root=path.join(base,'.git','scratch');fs.mkdirSync(root,{recursive:true});
  const file=path.join(root,'frame.jpg'),bytes=Buffer.alloc(size,0x97);fs.writeFileSync(file,bytes);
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
    ['bounds','find_file','name_held_file','write_file','write_file_start','write_file_piece','write_file_finish']);
  assert.deepEqual(row.input_schema.properties.items.items.required,['path']);
  assert.ok(row.input_schema.properties.path);assert.ok(row.input_schema.properties.computer);
});
test('tiny files use one set-once write with exact bytes and still require independent readback',async t=>{
  const f=fixture(t,17);let held=false,writes=0;
  const answer=await sendOne(f.item,f.root,{}, {call:async(_route,op,input,key)=>{
    if(op==='find_file') {if(!held)throw {code:'namespace_not_found'};return {identity:f.item.identity,byte_length:f.bytes.length};}
    assert.equal(op,'write_file');assert.equal(input.name_once,true);assert.match(key,/:whole$/);
    assert.deepEqual(Buffer.from(input.content_base64,'base64'),f.bytes);writes++;held=true;
    return {identity:f.item.identity,byte_length:f.bytes.length,name:input.name};
  },keep:async()=>{throw new Error('no multipart for tiny bytes');}});
  assert.equal(writes,1);assert.equal(answer.read_back,true);
});
test('the existing sender DATA bounds workers and buffers while sharing the raw byte pace',()=>{
  const one=sendWindow(1),many=sendWindow(47);
  assert.equal(one.workers,1);assert.equal(one.piece_bytes,32*1024*1024);assert.equal(one.bytes_per_second,3000000);
  assert.equal(many.workers,12);assert.equal(many.piece_bytes,8*1024*1024);assert.equal(many.most_body_bytes,96*1024*1024);
  assert.equal(many.bytes_per_second*many.workers,RAW_PIECES.most_bytes_per_second);
  assert.throws(()=>sendWindow(1,{put_places:0,interactive_pieces_at_once:12,interactive_piece_bytes:8*1024*1024}));
});
test('concurrent files share one aggregate byte clock instead of resetting the pace per file',async()=>{
  const waits=[],pace=bytePacer(1000,{now:()=>0,wait:async ms=>waits.push(ms)});
  await Promise.all([pace(10),pace(20),pace(30)]);
  assert.deepEqual(waits,[10,30]);
});
test('twelve multi-piece uploads pace before the network deadline and never spend socket-idle time waiting',async()=>{
  let clock=0,finished=false;const timers=[],starts=[],signals=new WeakMap();
  const wait=ms=>new Promise(resolve=>timers.push({at:clock+ms,resolve}));
  const window=sendWindow(12),onePiece=window.piece_bytes;
  const route=routeOf({url:'http://127.0.0.1:1/mcp',capability:'synthetic',files_resource:'tool:your-files'}, {
    timeout:ms=>{const signal=new AbortController().signal;signals.set(signal,{at:clock,ms});return signal;},
    fetchImpl:async(_url,options)=>{
      const msg=JSON.parse(options.headers['x-call']?Buffer.from(options.headers['x-call'],'base64url').toString():options.body);
      const call=msg.params.arguments.input.call,deadline=signals.get(options.signal);
      // The 110-second deadline starts here, after the global byte-clock wait.
      assert.equal(deadline.at,clock);assert.equal(deadline.ms,110000);
      const began=clock;
      if(call.name==='write_file_piece')starts.push({at:clock,id:call.arguments.upload_id,bytes:options.body.byteLength});
      await wait(1000); // Active transfer progress completes well inside 30s.
      assert.ok(Math.abs(clock-began-1000)<0.000001);
      const answer=call.name==='write_file_start'?{next_offset:0}:call.name==='write_file_finish'?{state:'finished'}:{};
      return {ok:true,status:200,headers:{get:()=> 'application/json'},text:async()=>JSON.stringify({result:{structuredContent:{result:{structuredContent:answer}}}})};
    }
  });
  route.now=()=>clock;route.wait=wait;route.paceBytes=bytePacer(window.aggregate_bytes_per_second,{now:()=>clock,wait});
  const all=Promise.all(Array.from({length:12},(_,i)=>keepInRawPieces(route,`/clip-${i}.mp4`,
    {size:onePiece*2,readAt:(_offset,length)=>Buffer.alloc(length)},
    {uploadId:String(i).padStart(32,'0'),pieceBytes:onePiece,bytesPerSecond:window.bytes_per_second}))).finally(()=>{finished=true;});
  let turns=0;
  while(!finished) {
    await new Promise(done=>setImmediate(done));
    if(timers.length) {
      clock=Math.min(...timers.map(t=>t.at));
      const ready=timers.filter(t=>t.at===clock);
      for(const timer of ready){timers.splice(timers.indexOf(timer),1);timer.resolve();}
    }
    assert.ok(++turns<1000,'the virtual uploads must finish');
  }
  await all;assert.equal(starts.length,24);
  const first=starts[0].at;let sent=0;
  for(const event of starts) {
    sent+=event.bytes;
    assert.ok(sent<=onePiece+(event.at-first)*window.aggregate_bytes_per_second/1000+1);
  }
  const firstId=starts.filter(x=>x.id===starts[0].id);
  assert.ok(firstId[1].at-firstId[0].at>30000,'the formerly concerning between-call wait is exercised');
});
test('the bounded worker pool emits only actual per-file confirmations and keeps result order',async()=>{
  let active=0,peak=0;const seen=[];const items=Array.from({length:27},(_,i)=>({path:`/test/${i}`}));
  const answer=await run({items,progress:true},'/test',{}, {progress:one=>seen.push(one),send:async(item,_root,_route,{window})=>{
    active++;peak=Math.max(active,peak);assert.equal(window.workers,12);
    await new Promise(done=>setTimeout(done,1));active--;
    return {path:item.path,read_back:true};
  }});
  assert.equal(peak,12);assert.equal(answer.confirmed,27);assert.deepEqual(answer.answers.map(a=>a.path),items.map(a=>a.path));
  assert.equal(seen.length,27);assert.equal(seen.at(-1).confirmed,27);
});
test('equal content is hashed at every path but its byte uploads are serialized and deduplicated',async t=>{
  const f=fixture(t,23),copy=path.join(f.root,'copy.jpg');fs.writeFileSync(copy,f.bytes);
  let held=false,writes=0;const turns=new Map();
  const call=async(_route,op,input)=>{
    if(op==='find_file'){if(!held)throw {code:'namespace_not_found'};return {identity:f.item.identity,byte_length:f.bytes.length};}
    if(op==='write_file'){writes++;await new Promise(done=>setTimeout(done,5));held=true;}
    return {identity:f.item.identity,byte_length:f.bytes.length,name:input.name};
  };
  const answers=await Promise.all([f.item,{...f.item,path:copy}].map(item=>sendOne(item,f.root,{}, {call,turns})));
  assert.equal(writes,1);assert.equal(answers.filter(a=>a.held).length,1);assert.equal(turns.size,0);
});
test('an unnamed held file is named once and independently read back',async t=>{
  const f=fixture(t);const ops=[];
  const answer=await sendOne(f.item,f.root,{}, {call:async(_route,op)=>{
    ops.push(op);return op==='name_held_file'?{name:'/held/frame.jpg'}:{identity:f.item.identity,byte_length:f.bytes.length};
  },keep:async()=>{throw new Error('must not upload');}});
  assert.deepEqual(ops,['find_file','name_held_file','find_file']);assert.equal(answer.held,true);assert.equal(answer.sent_bytes,0);
});

test('an already named held file reuses its actual name without writing a scratch alias',async t=>{
  const f=fixture(t,17),ops=[];
  const name='/2026-12-02/original-voice.wav';
  const answer=await sendOne(f.item,f.root,{}, {call:async(_route,op,input)=>{
    ops.push({op,input});assert.equal(op,'find_file','existing named bytes need no mutation');
    return {identity:f.item.identity,byte_length:f.bytes.length,names:[name]};
  },keep:async()=>{throw new Error('existing bytes must not be uploaded');}});
  assert.deepEqual(ops.map(x=>x.input.name_or_identity),[f.item.identity,name]);
  assert.equal(answer.path,f.item.path);assert.equal(answer.name,name);
  assert.equal(answer.held,true);assert.equal(answer.sent_bytes,0);assert.equal(answer.read_back,true);
});

test('reused names still require exact current identity and byte-length readback',async t=>{
  const f=fixture(t,17);
  for(const mismatch of [{identity:'1f:'+'0'.repeat(64),byte_length:f.bytes.length},
    {identity:f.item.identity,byte_length:f.bytes.length+1}]) {
    let calls=0;
    await assert.rejects(sendOne(f.item,f.root,{}, {call:async(_route,op)=>{
      assert.equal(op,'find_file');
      return calls++===0?{identity:f.item.identity,byte_length:f.bytes.length,names:['/held/original.wav']}:mismatch;
    }}),{code:'namespace_not_read_back',outcome:'not_started'});
    assert.equal(calls,2);
  }
});

test('malformed held-name evidence refuses before any alias write',async t=>{
  const f=fixture(t,17);
  for(const names of ['not-an-array',[null],['relative-name']]) {
    let calls=0;
    await assert.rejects(sendOne(f.item,f.root,{}, {call:async(_route,op)=>{
      calls++;assert.equal(op,'find_file');
      return {identity:f.item.identity,byte_length:f.bytes.length,names};
    }}),{code:'namespace_not_read_back',outcome:'not_started'});
    assert.equal(calls,1);
  }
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
test('retryable metadata uses the same request key and a declared refusal is never retried',async()=>{
  let calls=0,waits=0;const keys=[],paced=[];
  const route={url:'http://127.0.0.1:1/mcp',capability:'synthetic',filesTool:'tool:your-files',wait:async()=>waits++,paceBytes:async n=>paced.push(n),fetchImpl:async(_url,options)=>{
    const message=JSON.parse(options.body);keys.push(message.params.arguments.request_key);calls++;
    if(calls===1)return {ok:false,status:503,headers:{get:()=>null}};
    return {ok:true,status:200,headers:{get:()=> 'application/json'},text:async()=>JSON.stringify({result:{structuredContent:{result:{structuredContent:{ready:true}}}}})};
  }};
  assert.deepEqual(await callFilesWithRetry(route,'write_file',{name:'/small',content_base64:Buffer.from('abc').toString('base64')},'same-key'),{ready:true});
  assert.deepEqual(keys,['same-key','same-key']);assert.equal(waits,1);
  assert.deepEqual(paced,[3,3]);
  calls=0;route.fetchImpl=async()=>{calls++;return {ok:false,status:401,headers:{get:()=>null}};};
  await assert.rejects(callFilesWithRetry(route,'find_file',{},'refused'),{code:'capability_gone',outcome:'not_started'});
  assert.equal(calls,1);
});
