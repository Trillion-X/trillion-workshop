import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readExactRange, routeOf, PIECE_BYTES } from '../do-work/read-files-range.mjs';
const identity = '1f:' + 'a'.repeat(64);
const source = Buffer.alloc(80000, 123);
const route = routeOf({url:'http://127.0.0.1:1234/door', capability:'test', files_resource:'tool:your-files'});
function answer({offset,length}) {
  return {identity,offset,bytes_returned:length,byte_length:source.length,encoding:'base64',
    content:source.subarray(offset,offset+length).toString('base64')};
}
test('exact bounded pieces, immutable identity, distinct keys', async () => {
  const calls=[];
  const bytes=await readExactRange(route,{identity,offset:9,length:70000},async(r,name,args,key)=>{
    assert.equal(r,route); assert.equal(name,'read_file_span'); assert.equal(args.name_or_identity,identity);
    calls.push([args.offset,args.length,key]); return answer(args);
  });
  assert.deepEqual(bytes,source.subarray(9,70009));
  assert.deepEqual(calls.map(x=>x.slice(0,2)),[[9,PIECE_BYTES],[9+PIECE_BYTES,PIECE_BYTES],[9+2*PIECE_BYTES,70000-2*PIECE_BYTES]]);
  assert.equal(new Set(calls.map(x=>x[2])).size,3);
});
test('folder-scoped name is a locator, never a replacement for the pinned identity', async()=>{
  const source_name='/permitted/folder/clip.mp4';
  const calls=[];
  assert.deepEqual(await readExactRange(route,{identity,source_name,offset:0,length:40000},async(_,name,args)=>{
    assert.equal(name,'read_file_span'); assert.equal(args.name_or_identity,source_name);
    calls.push(args); return answer(args);
  }),source.subarray(0,40000));
  assert.equal(calls.length,2);
  let count=0;
  await assert.rejects(readExactRange(route,{identity,source_name,offset:0,length:40000},async(_,__,args)=>{
    count++; return {...answer(args),identity:count===1?identity:'1f:'+'b'.repeat(64)};
  }),/exact requested range/);
  assert.equal(count,2);
  for (const bad of ['/', 'relative', '/a/../b', '/a//b', '/a/./b', '/a/', '/a\\b', '']) {
    await assert.rejects(readExactRange(route,{identity,source_name:bad,offset:0,length:1},()=>{
      assert.fail('invalid locator reached the door');
    }),/Invalid scoped Files name/);
  }
});
test('reject mismatched identity, offset, size, encoding, total or corrupt bytes', async()=>{
  for (const patch of [{identity:'wrong'},{offset:8},{bytes_returned:0},{encoding:'utf8'},
      {byte_length:9},{content:'!!!!'},{content:'e3s=\n'}]) {
    await assert.rejects(readExactRange(route,{identity,offset:9,length:2},async(_,__,args)=>({...answer(args),...patch})));
  }
});
test('reject changed total and stop on any refusal without fallback',async()=>{
  let count=0;
  await assert.rejects(readExactRange(route,{identity,offset:0,length:40000},async(_,__,args)=>{
    count++; return {...answer(args),byte_length:source.length+count};
  })); assert.equal(count,2);
  count=0;
  await assert.rejects(readExactRange(route,{identity,offset:0,length:40000},async()=>{
    count++; throw new Error('permission refused');
  })); assert.equal(count,1);
});
test('reject noncanonical identity, invalid range or unscoped door',async()=>{
  for (const bad of [{identity:'/some/path',offset:0,length:1},{identity,offset:-1,length:1},{identity,offset:0,length:0}])
    await assert.rejects(readExactRange(route,bad,()=>{throw new Error('must not call');}));
  assert.throws(()=>routeOf({url:'https://example.com',capability:'x',files_resource:'tool:your-files'}));
  assert.throws(()=>routeOf({url:'http://localhost:1234',capability:'x',files_resource:'other'}));
});

import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../do-work/pull_window.py', import.meta.url));
const haveFfmpeg = ['ffmpeg','ffprobe'].every(program => spawnSync(program,['-version']).status === 0);

test('real indexed synthetic video through the inherited Files door; denial never falls back', {skip: !haveFfmpeg, timeout:180000}, async () => {
  const tmp = mkdtempSync(join(tmpdir(),'camera-files-test-'));
  let server;
  try {
    const sourcePath=join(tmp,'source.mp4');
    const made=spawnSync('ffmpeg',['-nostdin','-loglevel','error','-y','-f','lavfi','-i',
      'testsrc2=size=160x120:rate=25:duration=4','-c:v','libx264','-g','25','-pix_fmt','yuv420p',sourcePath],{encoding:'utf8'});
    assert.equal(made.status,0,made.stderr);
    const media=readFileSync(sourcePath), calls=[];
    let denied=false, invalidCall=false, moved=false;
    const source_name='/permitted/folder/clip.mp4';
    server=createServer(async(req,res)=>{
      try {
        const parts=[]; for await(const p of req)parts.push(p);
        const call=JSON.parse(Buffer.concat(parts).toString()).params.arguments;
        const args=call.input.call.arguments;
        if(req.headers.authorization!=='Bearer test-only' || call.input.tool!=='tool:your-files' ||
            call.input.call.name!=='read_file_span' || args.name_or_identity!==source_name ||
            args.length>PIECE_BYTES || args.offset+args.length>media.length)throw Error('unexpected read');
        calls.push(args);
        res.setHeader('content-type','application/json');
        const result=denied ? {isError:true,structuredContent:{code:'current_workspace_rights_refused',outcome:'not_started'}}
          : {structuredContent:{result:{structuredContent:{identity:moved?'1f:'+'b'.repeat(64):identity,offset:args.offset,bytes_returned:args.length,
            encoding:'base64',byte_length:media.length,content:media.subarray(args.offset,args.offset+args.length).toString('base64')}}}};
        res.end(JSON.stringify({jsonrpc:'2.0',id:1,result}));
      } catch { invalidCall=true; res.statusCode=400; res.end(); }
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const descriptor={url:'http://127.0.0.1:'+server.address().port+'/door',capability:'test-only',files_resource:'tool:your-files'};
    const run = (out, max_bytes=media.length*3) => new Promise((resolve,reject)=>{
      const child=spawn('python3',['-I',script,'--files-door-fd','3'],{stdio:['pipe','pipe','pipe','pipe']});
      let stdout='',stderr='';
      child.stdout.on('data',x=>stdout+=x);
      child.stderr.on('data',x=>stderr+=x);
      child.stdio[3].on('error',reject);
      child.stdin.on('error',reject);
      child.on('error',reject);
      child.on('close',code=>resolve({code,stdout,stderr,answer:JSON.parse(stdout.trim().split('\n').at(-1))}));
      child.stdin.end(JSON.stringify({identity,source_name,mode:'video',from:1.0,to:2.0,out,max_bytes,
        reader:{argv:['should-never-run-a-legacy-reader']}}));
      child.stdio[3].end(JSON.stringify(descriptor)+'\n');
    });
    const out=join(tmp,'exact.mp4');
    const ok=await run(out);
    assert.equal(ok.code,0,ok.stdout+ok.stderr);
    assert.equal(ok.answer.result.video_frames,25);
    assert.equal(ok.answer.result.audio_removed,true);
    assert.equal(ok.answer.result.first_source_frame_s,1);
    assert.equal(ok.answer.result.bytes_requested,calls.reduce((n,x)=>n+x.length,0));
    assert.ok(existsSync(out));
    assert.ok(calls.length>1);
    assert.equal(invalidCall,false);
    denied=true;
    const before=calls.length, blocked=join(tmp,'denied.mp4');
    const failed=await run(blocked);
    assert.equal(failed.code,1);
    assert.match(failed.answer.error,/canonical Files range refused/);
    assert.equal(calls.length,before+1);
    assert.equal(existsSync(blocked),false);
    denied=false;
    moved=true;
    const movedOut=join(tmp,'moved.mp4');
    const changed=await run(movedOut);
    assert.equal(changed.code,1);
    assert.equal(existsSync(movedOut),false);
    assert.equal(calls.length,before+2);
    moved=false;
    const noDoor=spawnSync('python3',['-I',script],{encoding:'utf8',input:JSON.stringify({
      identity,source_name,mode:'video',from:1,to:2,out:join(tmp,'no-door.mp4'),max_bytes:media.length*3,
      reader:{argv:['should-never-run-a-legacy-reader']}
    })});
    assert.equal(noDoor.status,1);
    assert.match(noDoor.stdout,/source_name requires an inherited canonical Files door/);
    assert.equal(existsSync(join(tmp,'no-door.mp4')),false);
    const budget=await run(join(tmp,'budget.mp4'),1);
    assert.equal(budget.code,1);
    assert.match(budget.answer.error,/read budget/);
    assert.equal(calls.length,before+2);
    assert.doesNotMatch(failed.stdout+failed.stderr,/test-only/);
  } finally {
    if(server)await new Promise(resolve=>server.close(resolve));
    rmSync(tmp,{recursive:true,force:true});
  }
});
