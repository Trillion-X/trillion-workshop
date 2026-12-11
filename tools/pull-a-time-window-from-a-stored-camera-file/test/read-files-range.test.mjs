import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readExactRange, routeOf, PIECE_BYTES } from '../do-work/read-files-range.mjs';
const identity = '1f:' + 'a'.repeat(64);
const source = Buffer.alloc(PIECE_BYTES + 16, 123);
const route = routeOf({url:'http://127.0.0.1:1234/door', capability:'test', files_resource:'tool:your-files'});
const answer = (offset,length) => ({total:source.length, bytes:source.subarray(offset,offset+length)});
test('exact raw pieces split at the shared Files maximum', async () => {
  const calls=[];
  const bytes=await readExactRange(route,{identity,offset:9,length:PIECE_BYTES+3},(r,scope)=>{
    assert.equal(r,route); assert.deepEqual(scope,{});
    return async(id,offset,length,limit,onPart,extra)=>{
      assert.equal(id,identity); assert.equal(typeof extra.reserveRetry,'function');
      calls.push([offset,length]); return answer(offset,length);
    };
  });
  assert.deepEqual(bytes,source.subarray(9,9+PIECE_BYTES+3));
  assert.deepEqual(calls,[[9,PIECE_BYTES],[9+PIECE_BYTES,3]]);
});
test('folder-scoped name retains the immutable identity; invalid name refused by shared transport', async()=>{
  const source_name='/permitted/folder/clip.mp4';
  assert.deepEqual(await readExactRange(route,{identity,source_name,offset:0,length:40000},(r,scope)=>{
    assert.equal(r,route); assert.deepEqual(scope,{sourceName:source_name,pinnedIdentity:identity});
    return async(id,offset,length)=>{assert.equal(id,identity);return answer(offset,length);};
  }),source.subarray(0,40000));
  for (const bad of ['/', 'relative', '/a/../b', '/a//b', '/a/./b', '/a/', '/a\\b', '']) {
    await assert.rejects(readExactRange(route,{identity,source_name:bad,offset:0,length:1}),/canonical Files name/);
  }
});
test('reject a short, oversized, nonbuffer or inconsistent raw answer', async()=>{
  for (const patch of [{total:9},{total:null},{bytes:Buffer.alloc(1)},{bytes:Buffer.alloc(3)},{bytes:'ab'}]) {
    await assert.rejects(readExactRange(route,{identity,offset:9,length:2},()=>async(_,offset,length)=>({...answer(offset,length),...patch})),/exact requested range/);
  }
  let count=0;
  await assert.rejects(readExactRange(route,{identity,offset:0,length:PIECE_BYTES+1},()=>async(_,offset,length)=>{
    count++; return {...answer(offset,length),total:source.length+count};
  }),/exact requested range/);
  assert.equal(count,2);
});
test('retry needs a new parent budget reservation; no fallback',async()=>{
  let count=0;
  await assert.rejects(readExactRange(route,{identity,offset:0,length:40000},()=>async(id,offset,length,limit,onPart,extra)=>{
    count++; extra.reserveRetry(length);
  }),/new byte reservation/);
  assert.equal(count,1);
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
    let denied=false, invalidCall=false, moved=false, transient=false;
    const source_name='/permitted/folder/clip.mp4';
    server=createServer(async(req,res)=>{
      try {
        const parts=[]; for await(const p of req)parts.push(p);
        const call=JSON.parse(Buffer.concat(parts).toString()).params.arguments;
        const args=call.input.call.arguments;
        if(req.headers.authorization!=='Bearer test-only' || call.input.tool!=='tool:your-files' ||
            call.input.call.name!=='read_file_span' || args.name_or_identity!==source_name ||
            args.raw!==true || args.length>PIECE_BYTES || args.offset+args.length>media.length)throw Error('unexpected read');
        calls.push(args);
        if (denied || transient) {
          res.writeHead(transient ? 503 : 403, {'content-type':'application/json'});
          res.end(JSON.stringify({result:{isError:true,structuredContent:{code:transient?'busy':'current_workspace_rights_refused',outcome:'not_started'}}}));
          return;
        }
        res.writeHead(200, {'content-type':'application/octet-stream',
          'x-content-identity':moved?'1f:'+'b'.repeat(64):identity,
          'x-offset':String(args.offset), 'x-total-bytes':String(media.length)});
        res.end(media.subarray(args.offset,args.offset+args.length));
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
    transient=true;
    const retryOut=join(tmp,'retry.mp4');
    const retry=await run(retryOut);
    assert.equal(retry.code,1);
    assert.equal(existsSync(retryOut),false);
    assert.equal(calls.length,before+3,'transient response must not spend unreserved retry bytes');
    transient=false;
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
    assert.equal(calls.length,before+3);
    assert.doesNotMatch(failed.stdout+failed.stderr,/test-only/);
  } finally {
    if(server)await new Promise(resolve=>server.close(resolve));
    rmSync(tmp,{recursive:true,force:true});
  }
});
