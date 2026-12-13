import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import {argumentsFromCmdline,checkedSnapshot,readProcessTableSnapshot,readProcessSnapshotSync} from '../read-data/process-snapshot.mjs';

test('argv preserves spaces and empty arguments and refuses prefixes and invalid encoding',()=>{
  assert.deepEqual(argumentsFromCmdline(Buffer.from('node\0/a folder/mover.mjs\0\0--pin\0one pin\0')),
    {argv:['node','/a folder/mover.mjs','','--pin','one pin'],command_complete:true});
  for(const bytes of [Buffer.from('node\0/a folder/move'),Buffer.from([0xff,0]),Buffer.from('n\0'.repeat(6))])
    assert.equal(argumentsFromCmdline(bytes,10).command_complete,false);
});

test('Linux snapshot retains unreadable rows and names an incomplete argv honestly',t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'process-proof-'));t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  for(const pid of ['20','21','22'])fs.mkdirSync(path.join(folder,pid));
  fs.writeFileSync(path.join(folder,'20','comm'),'node\n');
  fs.writeFileSync(path.join(folder,'20','cmdline'),'node\0/a path/file.mjs\0');
  fs.symlinkSync('/usr/bin/node',path.join(folder,'20','exe'));
  fs.writeFileSync(path.join(folder,'22','comm'),'node\n');fs.writeFileSync(path.join(folder,'22','cmdline'),'node\0partial');
  const got=readProcessTableSnapshot(folder);assert.equal(got.list_complete,true);assert.equal(got.programs.length,3);
  assert.deepEqual(got.programs.find(p=>p.pid===20).argv,['node','/a path/file.mjs']);
  assert.equal(got.programs.find(p=>p.pid===21).name,null);
  assert.equal(got.programs.find(p=>p.pid===22).command_complete,false);
});

test('Mac argument ranges stop after argc and never include environment or unterminated arguments',()=>{
  const context={ObjC:{import(){},bindFunction(){}}};vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../read-data/read-programs.js',import.meta.url),'utf8'),context);
  const header=Buffer.alloc(4);header.writeUInt32LE(3);
  const prefix=Buffer.concat([header,Buffer.from('/usr/bin/node\0\0node\0/a path/mover.mjs\0\0')]);
  const full=Buffer.concat([prefix,Buffer.from('PRIVATE_EXAMPLE=must-not-be-an-argument\0')]);
  const result=context.argumentRanges([...full]);
  assert.equal(result.complete,true);assert.deepEqual(Array.from(result.ranges,([at,len])=>full.subarray(at,at+len).toString()),['node','/a path/mover.mjs','']);
  assert.equal(context.argumentRanges([...prefix.subarray(0,-1)]).complete,false);
  assert.equal(context.argumentRanges([1,0,0,0,65]).complete,false);
  const look = (bytes, length = bytes.length) => {
    const sizes = [];
    const parsed = context.argumentRangesIn(length, size => {
      sizes.push(size);
      return [...bytes.subarray(0, size)];
    });
    return { parsed, sizes };
  };
  const largeEnvironment = Buffer.concat([prefix, Buffer.alloc(65_536, 65)]);
  const short = look(largeEnvironment);
  assert.equal(short.parsed.complete, true);
  assert.deepEqual(short.sizes, [256]);
  const long = Buffer.concat([header, Buffer.from('/usr/bin/node\0\0node\0'), Buffer.alloc(1400, 65), Buffer.from('\0--pin\0')]);
  const longResult = look(long);
  assert.equal(longResult.parsed.complete, true);
  assert.deepEqual(longResult.sizes, [256, 1024, long.length]);
  assert.equal(longResult.parsed.ranges[1][1], 1400);
  assert.equal(look(long, long.length - 1).parsed.complete, false);
});

test('snapshot claims require every row and never turn a clipped list into absence',()=>{
  const p={pid:process.pid,name:'node',executable:'/usr/bin/node',argv:['node'],command_complete:true};
  assert.equal(checkedSnapshot({list_complete:true,programs:[p]}).list_complete,true);
  for(const v of [{programs:[]},{list_complete:false,programs:[p]},{list_complete:true,programs:[p,p]},
    {list_complete:true,programs:[{...p,argv:null}]}])assert.equal(checkedSnapshot(v).list_complete,false);
  const reader={reads:'libproc-through-osascript',at:'/usr/bin/osascript'};const seen=[];
  const got=readProcessSnapshotSync({readers:[reader],has:()=>true,exec:(bin,args)=>{
    seen.push([bin,args]);return {status:0,stdout:JSON.stringify({list_complete:true,programs:[p]})};}});
  assert.equal(got.list_complete,true);assert.equal(seen[0][0],'/usr/bin/osascript');assert.equal(seen[0][1].at(-2),'snapshot');
  assert.equal(readProcessSnapshotSync({readers:[reader],has:()=>true,exec:()=>({status:1,stdout:''})}).list_complete,false);
  assert.equal(readProcessSnapshotSync({readers:[reader],has:()=>true,exec:()=>({status:0,stdout:'{"list_complete":true,"programs":[]}'})}).list_complete,false);
});

test('a timed-out Mac helper cannot supply process evidence', () => {
  const reader = { reads: 'libproc-through-osascript', at: '/pretend/osascript' };
  const result = readProcessSnapshotSync({
    readers: [reader],
    has: () => true,
    exec: (_path, _args, options) => {
      assert.equal(options.timeout, 60_000);
      assert.equal(options.killSignal, 'SIGKILL');
      return {
        status: null,
        signal: 'SIGKILL',
        error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
        stdout: JSON.stringify({ list_complete: true, programs: [{
          pid: process.pid, name: 'node', executable: process.execPath, argv: ['node'], command_complete: true,
        }] }),
      };
    },
  });
  assert.equal(result.list_complete, false);
  assert.equal(result.reason, 'process_reader_failed');
  assert.deepEqual(result.detail, { status: null, signal: 'SIGKILL', error: 'ETIMEDOUT', stderr: '' });
  assert.equal(Number.isInteger(result.elapsed_ms) && result.elapsed_ms >= 0, true);
});

test('a helper that ignores SIGTERM exits at the process reader deadline', { skip: process.platform === 'win32' }, () => {
  const reader = { reads: 'libproc-through-osascript', at: '/pretend/osascript' };
  const result = readProcessSnapshotSync({
    readers: [reader],
    has: () => true,
    exec: (_path, _args, options) => {
      const child = spawnSync('/bin/sh', ['-c', "trap '' TERM; while :; do :; done"], {
        ...options, timeout: 500,
      });
      assert.equal(child.signal, 'SIGKILL');
      assert.equal(child.error?.code, 'ETIMEDOUT');
      return child;
    },
  });
  assert.equal(result.reason, 'process_reader_failed');
});

test('a saturated Mac PID buffer is retried and never reported as a complete list',()=>{
  const context={ObjC:{import(){},bindFunction(){}}};vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../read-data/read-programs.js',import.meta.url),'utf8'),context);
  let calls=0;const capacities=[];
  context.$={NSMutableData:{dataWithLength(n){return {mutableBytes:{},length:n};}},proc_listallpids(_ptr,bytes){
    if(!bytes)return 300;capacities.push(bytes/4);return ++calls===1?bytes/4:5;
  }};
  const result=context.processIds(true);assert.equal(result.complete,true);assert.equal(result.found,5);
  assert.deepEqual(capacities,[556,1112]);
  context.$.proc_listallpids=(_ptr,bytes)=>bytes?bytes/4:300;
  assert.equal(context.processIds(true).complete,false);
  context.$.proc_listallpids=()=>-1;
  assert.equal(context.processIds(true).complete,false);
});

test('the real canonical snapshot includes this process with complete argv',()=>{
  const snapshot=readProcessSnapshotSync();assert.equal(snapshot.list_complete,true,JSON.stringify(snapshot));
  const own=snapshot.programs.find(p=>p.pid===process.pid);assert.equal(own.command_complete,true);
  assert.ok(own.argv.some(word=>word.includes('node')));assert.ok(own.executable);
});


test('Mac zombie exclusion requires the actual complete kernel BSD status',()=>{
  const context={ObjC:{import(){},bindFunction(){}}};vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../read-data/read-programs.js',import.meta.url),'utf8'),context);
  const info=Buffer.alloc(136);info.writeUInt32LE(5,4);info.writeUInt32LE(501,20);
  const got=context.bsdSnapshotFacts([...info]);assert.equal(got.zombie,true);assert.equal(got.uid,501);
  info.writeUInt32LE(2,4);assert.equal(context.bsdSnapshotFacts([...info]).zombie,false);
  for(const b of [null,[],[5]]){const unknown=context.bsdSnapshotFacts(b);assert.equal(unknown.zombie,false);assert.equal(unknown.uid,null);}
});


test('the existing getsid primitive excludes only definite ESRCH, not protected or unknown processes',()=>{
  const context={ObjC:{import(){},bindFunction(){}}};vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../read-data/read-programs.js',import.meta.url),'utf8'),context);
  assert.equal(context.existenceResult(-1,3),'absent');
  for(const e of [1,13,null,0,999])assert.equal(context.existenceResult(-1,e),'unknown');
  assert.equal(context.existenceResult(45,3),'present');
  assert.equal(context.existenceResult(0,3),'unknown');
});

test('Mac kinfo_proc gives the exec name and real uid of a process libproc will not describe, and nothing from a short answer',()=>{
  const context={ObjC:{import(){},bindFunction(){}}};vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../read-data/read-programs.js',import.meta.url),'utf8'),context);
  const info=Buffer.alloc(648);info.write('com.apple.NRD.Up\0',243,'latin1');info.writeUInt32LE(0,392);
  assert.deepEqual({...context.kinfoFacts([...info])},{exec_name:'com.apple.NRD.Up',kernel_uid:0});
  info.write('node\0',243,'latin1');info.writeUInt32LE(501,392);
  assert.deepEqual({...context.kinfoFacts([...info])},{exec_name:'node',kernel_uid:501});
  assert.deepEqual({...context.kinfoFacts([...info.subarray(0,300)])},{exec_name:null,kernel_uid:null});
  const unterminated=Buffer.alloc(648,0x41);assert.equal(context.kinfoFacts([...unterminated]).exec_name,null);
  const p={pid:process.pid,name:null,executable:null,argv:null,command_complete:false};
  assert.equal(checkedSnapshot({list_complete:true,programs:[{...p,exec_name:'x'}]}).list_complete,true);
  for(const exec_name of ['',7])assert.equal(checkedSnapshot({list_complete:true,programs:[{...p,exec_name}]}).list_complete,false);
});

test('the real Mac snapshot names every live process by its path, its argv or its kernel exec name',{skip:process.platform!=='darwin'},()=>{
  const snapshot=readProcessSnapshotSync();assert.equal(snapshot.list_complete,true,JSON.stringify(snapshot).slice(0,400));
  const unnamed=snapshot.programs.filter(p=>!p.zombie&&!p.exited&&!p.executable&&!p.command_complete&&!p.exec_name);
  assert.deepEqual(unnamed,[]);
});

test('a checked snapshot that the reader refused keeps the reader\'s reason and detail',()=>{
  const refused={list_complete:false,programs:[],reason:'process_reader_failed',detail:{status:null,signal:'SIGKILL',error:'ETIMEDOUT',stderr:''}};
  assert.equal(checkedSnapshot(refused),refused);
  assert.equal(checkedSnapshot({list_complete:false,programs:[]}).reason,'process_list_incomplete');
});
