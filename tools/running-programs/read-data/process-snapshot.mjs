/** Synchronous process evidence for ownership guards. A UI command prefix is
 * never a complete argv, and a failed reader is never an empty process list.
 * Reads only argv, executable paths and process state; never environment. */
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const settings=JSON.parse(fs.readFileSync(new URL('./running-programs.json',import.meta.url),'utf8'));
const READER=fileURLToPath(new URL('./read-programs.js',import.meta.url));
const COMMAND_BYTES=2*1024*1024;
const unavailable=(reason,detail)=>({list_complete:false,programs:[],reason,...detail===undefined?{}:{detail}});

/** /proc cmdline is NUL-delimited argv. Preserve spaces and empty arguments. */
export function argumentsFromCmdline(bytes,limit=COMMAND_BYTES) {
  if(!Buffer.isBuffer(bytes)||bytes.length>limit)return {argv:null,command_complete:false};
  if(!bytes.length)return {argv:[],command_complete:true};
  if(bytes.at(-1)!==0)return {argv:null,command_complete:false};
  try {
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    return {argv:text.slice(0,-1).split('\0'),command_complete:true};
  } catch {return {argv:null,command_complete:false};}
}

function boundedBytes(file,limit) {
  const fd=fs.openSync(file,'r');
  try {
    const out=Buffer.alloc(limit+1);let length=0;
    while(length<out.length) {const read=fs.readSync(fd,out,length,out.length-length,null);if(!read)break;length+=read;}
    return out.subarray(0,length);
  } finally {fs.closeSync(fd);}
}

export function readProcessTableSnapshot(folder,{commandBytes=COMMAND_BYTES}={}) {
  let pids;
  try {pids=fs.readdirSync(folder).filter(x=>/^[1-9][0-9]*$/.test(x)).map(Number);}
  catch {return unavailable('process_list_unreadable');}
  const programs=[];
  for(const pid of pids) {
    const dir=path.join(folder,String(pid));
    const program={pid,name:null,executable:null,argv:null,command_complete:false,zombie:false};
    try {program.name=fs.readFileSync(path.join(dir,'comm'),'utf8').replace(/\n$/,'')||null;}
    catch(error) {if(error.code==='ENOENT'&&!fs.existsSync(dir))continue;}
    try {program.executable=fs.readlinkSync(path.join(dir,'exe'));}catch {}
    try {
      const stat=fs.readFileSync(path.join(dir,'stat'),'utf8');
      program.zombie=stat.slice(stat.lastIndexOf(')')+2).split(/\s+/)[0]==='Z';
    } catch {}
    try {Object.assign(program,argumentsFromCmdline(boundedBytes(path.join(dir,'cmdline'),commandBytes),commandBytes));}
    catch(error) {if(error.code==='ENOENT'&&!fs.existsSync(dir))continue;}
    programs.push(program);
  }
  return {list_complete:true,programs};
}

/** Validate the producer's completeness claims without inferring omitted data. */
export function checkedSnapshot(value) {
  // A producer's own refusal keeps its reason and detail: naming it process_list_incomplete here hid why a reader failed.
  if(value?.list_complete===false&&typeof value.reason==='string')return value;
  if(value?.list_complete!==true||!Array.isArray(value.programs))return unavailable('process_list_incomplete');
  const seen=new Set();
  for(const p of value.programs) {
    if(!p||!Number.isSafeInteger(p.pid)||p.pid<=0||seen.has(p.pid)||
      !(p.name===null||typeof p.name==='string')||
      !(p.executable===null||typeof p.executable==='string')||
      !(p.exec_name===undefined||p.exec_name===null||typeof p.exec_name==='string'&&p.exec_name.length>0)||
      typeof p.command_complete!=='boolean'||
      !(p.zombie===undefined||typeof p.zombie==='boolean')||
      !(p.exited===undefined||typeof p.exited==='boolean')||
      !(p.argv===null||Array.isArray(p.argv)&&p.argv.every(x=>typeof x==='string'))||
      p.command_complete&&p.argv===null)return unavailable('process_snapshot_invalid');
    seen.add(p.pid);
  }
  return value;
}

/** The existing canonical readers, synchronously, without ps or a privilege change. */
/** The snapshot, with how long reading it took (`elapsed_ms`): the reader's work grows with the load on the computer, and a
 * deadline missed under load looks the same as a reader that cannot run unless the time is told. */
export function readProcessSnapshotSync(options={}) {
  const began=Date.now();
  const result=readProcessSnapshotOnce(options);
  return {...result,elapsed_ms:Date.now()-began};
}

function readProcessSnapshotOnce({readers=settings.readers,has=fs.existsSync,exec=spawnSync,commandBytes=COMMAND_BYTES}={}) {
  if(!Number.isSafeInteger(commandBytes)||commandBytes<1||commandBytes>COMMAND_BYTES)return unavailable('argument_bound_invalid');
  const reader=readers.find(r=>['process-table-folder','libproc-through-osascript'].includes(r.reads)&&has(r.at));
  if(!reader)return unavailable('process_reader_missing');
  const checked=value=>{
    const result=checkedSnapshot(value);
    if(!result.list_complete)return result;
    return result.programs.some(p=>p.pid===process.pid)?result:unavailable('process_self_missing');
  };
  if(reader.reads==='process-table-folder')return checked(readProcessTableSnapshot(reader.at,{commandBytes}));
  // spawnSync waits for the helper to exit after the deadline. A helper that
  // ignores SIGTERM must not keep a caller waiting for process evidence.
  const ran=exec(reader.at,['-l','JavaScript',READER,'snapshot',String(commandBytes)],
    {encoding:'utf8',timeout:60_000,killSignal:'SIGKILL',maxBuffer:64*1024*1024});
  if(ran.error||ran.status!==0)return unavailable('process_reader_failed',{status:ran.status??null,signal:ran.signal??null,error:ran.error?.code??null,stderr:String(ran.stderr??'').trim().slice(-200)});
  try {return checked(JSON.parse(String(ran.stdout).trim().split('\n').at(-1)));}
  catch {return unavailable('process_reader_invalid');}
}
