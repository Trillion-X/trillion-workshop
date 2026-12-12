/**
 * Send verified local files through the existing Files tool's write protocol.
 *
 * This native adapter holds only its read-a-folder grant and the listed Files
 * calls on its records descriptor. Byte-store and database credentials stay in
 * the canonical Files processes. No prior output, vault, account file, or proxy
 * setting is read. A refusal is never a reason to take another network road.
 *
 * Each file stays open while hashed and sent. Its expected identity and length,
 * when supplied, are checked before any write. A name is set once; finish asks
 * Files to check the same content identity, and find_file must read it back.
 * Existing media is never overwritten, deleted, re-rendered, or called kept
 * after an unknown result. The original keeper owns later ownership/provenance
 * records; this adapter answers only the actual byte-send receipt.
 */
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {callFilesWithRetry, keepInRawPieces, RawPieceError, RAW_PIECES} from '../../records-door/read-data/raw-pieces.mjs';

const HASH_BYTES = 4 * 1024 * 1024;
// The existing native sender's DATA owns the object-send width and body budget.
// This adapter uses those as a bounded application window, not as permission to
// ignore a Files refusal. The raw road's aggregate byte pace is still shared.
const SEND = JSON.parse(fs.readFileSync(new URL('../on-a-computer/send-files-settings.json',import.meta.url),'utf8')).send_files;
// The existing whole-file helper uses 40 KiB to fit base64 plus its call inside
// a 64 KiB door message. Larger files keep the raw piece road, never big base64.
export const SMALL_FILE_BYTES=40*1024;

export function sendWindow(count,settings=SEND,raw=RAW_PIECES) {
  for(const value of [count,settings.put_places,settings.interactive_pieces_at_once,settings.interactive_piece_bytes,raw.piece_bytes])
    if(!Number.isSafeInteger(value)||value<1)throw fail('original_input_refused');
  if(settings.put_places>128||settings.interactive_pieces_at_once>128||!Number.isFinite(raw.most_bytes_per_second)||raw.most_bytes_per_second<0)
    throw fail('original_input_refused');
  const workers=Math.min(count,settings.put_places,settings.interactive_pieces_at_once);
  const bodyBudget=settings.interactive_piece_bytes*settings.interactive_pieces_at_once;
  const pieceBytes=Math.min(raw.piece_bytes,Math.floor(bodyBudget/workers));
  return {workers,piece_bytes:pieceBytes,most_body_bytes:pieceBytes*workers,
    aggregate_bytes_per_second:raw.most_bytes_per_second,bytes_per_second:raw.most_bytes_per_second/workers};
}

export function bytePacer(bytesPerSecond,{now=()=>performance.now(),wait=ms=>new Promise(done=>setTimeout(done,ms))}={}) {
  let next=now();
  return async bytes=>{
    if(bytesPerSecond===0)return;
    const at=now(),due=Math.max(at,next);next=due+bytes*1000/bytesPerSecond;
    if(due>at)await wait(due-at);
  };
}
const MEDIA = {'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp',
  '.mp4':'video/mp4','.mov':'video/quicktime','.m4v':'video/x-m4v','.wav':'audio/wav','.mp3':'audio/mpeg',
  '.m4a':'audio/mp4','.json':'application/json','.txt':'text/plain'};
const CODES = new Set(['original_input_refused','source_went_away','source_changed','source_identity_mismatch',
  'source_shape_invalid','upload_offset_invalid','namespace_not_found','namespace_source_unavailable',
  'namespace_unavailable','namespace_source_denied','namespace_identity_mismatch','namespace_name_held',
  'namespace_conflict','namespace_origin_not_bound','namespace_not_read_back','transport_unavailable',
  'invalid_answer','capability_gone','piece_too_large','no_files','rpc_error',
  'current_workspace_rights_refused','selected_owner_unavailable','tools_tool_unknown','tools_tool_not_runnable_here']);
const fail = code => new RawPieceError(code, 'The file was not confirmed kept.', 'not_started');

export function safeFailure(error) {
  return {code:CODES.has(error?.code) ? error.code : 'files_send_failed',
    outcome:error?.outcome === 'not_started' ? 'not_started' : 'unknown', refused:'The file was not confirmed kept.'};
}

export function routeOf(descriptor,{fetchImpl=fetch,timeout=ms=>AbortSignal.timeout(ms)}={}) {
  let url;
  try { url = new URL(descriptor?.url); } catch { throw fail('no_files'); }
  if (url.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) ||
      typeof descriptor.capability !== 'string' || !descriptor.capability ||
      descriptor.files_resource !== 'tool:your-files') throw fail('no_files');
  return {url:descriptor.url,capability:descriptor.capability,filesTool:descriptor.files_resource,
    toolsAddress:descriptor.tools_resource ?? '@tools',
    fetchImpl:(url,options) => fetchImpl(url,{...options,signal:timeout(110000)})};
}

const same = (a,b) => ['dev','ino','size','mtimeNs','ctimeNs'].every(key => a[key] === b[key]);
const facts = fd => fs.fstatSync(fd,{bigint:true});

export function openSource(item, root) {
  if (!item || typeof item.path !== 'string' || !path.isAbsolute(item.path) ||
      (item.identity !== undefined && !/^1f:[0-9a-f]{64}$/.test(item.identity)) ||
      (item.bytes !== undefined && (!Number.isSafeInteger(item.bytes) || item.bytes < 0))) throw fail('original_input_refused');
  let actual, granted, fd;
  try { actual=fs.realpathSync(item.path); granted=fs.realpathSync(root); }
  catch { throw fail('source_went_away'); }
  if (actual !== granted && !actual.startsWith(granted + path.sep)) throw fail('original_input_refused');
  if (!actual.startsWith('/Volumes/') && !actual.includes('/.git/scratch/')) throw fail('original_input_refused');
  try { fd=fs.openSync(actual,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch { throw fail('source_went_away'); }
  try {
    const before=facts(fd), size=Number(before.size);
    if (!before.isFile() || !Number.isSafeInteger(size) || (item.bytes !== undefined && item.bytes !== size)) throw fail('source_changed');
    const check=() => {
      let current;
      try { current=fs.statSync(actual,{bigint:true}); }
      catch { throw fail('source_went_away'); }
      if (!same(before,facts(fd)) || !same(before,current) || fs.realpathSync(item.path) !== actual) throw fail('source_changed');
    };
    return {path:actual,size,modified:Number(before.mtimeMs),check,close:() => fs.closeSync(fd),
      readAt(offset,length) {
        check();
        const bytes=Buffer.allocUnsafe(length);
        let read=0;
        while(read<length) { const n=fs.readSync(fd,bytes,read,length-read,offset+read); if(!n) throw fail('source_changed'); read+=n; }
        check(); return bytes;
      }};
  } catch(error) { fs.closeSync(fd); throw error; }
}

function exactFile(value,identity,size) {
  if (value?.identity !== identity || value?.byte_length !== size) throw fail('namespace_not_read_back');
  return value;
}

async function identityTurn(identity,turns) {
  if(!turns)return ()=>{};
  const previous=turns.get(identity)??Promise.resolve();
  let release;
  const mine=new Promise(done=>{release=done;});
  turns.set(identity,mine);
  await previous;
  return ()=>{if(turns.get(identity)===mine)turns.delete(identity);release();};
}

export async function sendOne(item,root,route,{call=callFilesWithRetry,keep=keepInRawPieces,
  window=sendWindow(1),turns=null}={}) {
  const source=openSource(item,root);
  let mayHaveWritten=false,leave=()=>{};
  try {
    const {makeHashCodeHasher,makeHashCodeHexFromBytes}=await import('../../content-identity/read-data/identity.mjs');
    const hash=makeHashCodeHasher();
    for(let offset=0;offset<source.size;offset+=HASH_BYTES) hash.update(source.readAt(offset,Math.min(HASH_BYTES,source.size-offset)));
    const identity=hash.identity(); source.check();
    if(item.identity !== undefined && item.identity !== identity) throw fail('source_identity_mismatch');
    // Hash every source first. Equal identities then share a turn: a second
    // pathname is still checked, but never races the first byte upload. After
    // an uncertain first result it asks Files what is actually held.
    leave=await identityTurn(identity,turns);source.check();
    const day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(source.modified));
    const askedName=`/${day}/${path.basename(source.path)}`;
    let held=false, answer,existing;
    try { existing=exactFile(await call(route,'find_file',{name_or_identity:identity},`sender:find:${randomUUID()}`),identity,source.size); held=true; }
    catch(error) { if(error?.code !== 'namespace_not_found') throw error; }
    if(held) {
      source.check();
      const names=existing.names??[];
      if(!Array.isArray(names)||names.some(name=>typeof name!=='string'||!name.startsWith('/')))throw fail('namespace_not_read_back');
      // A copied local pathname does not require another alias for bytes Files
      // already names. Keep the existing actual name and verify it below. Only
      // an unnamed held file needs the set-once naming repair.
      const named=names.includes(askedName)?askedName:names[0];
      if(named)answer={name:named};
      else {
        mayHaveWritten=true;
        answer=await call(route,'name_held_file',{identity,name:askedName,modified_at_ms:Math.trunc(source.modified)},`sender:name:${randomUUID()}`);
      }
    } else {
      const uploadId=makeHashCodeHexFromBytes(Buffer.from(`files-tool-sender/v1\0${identity}\0${askedName}`)).slice(3,35);
      mayHaveWritten=true;
      const mediaType=MEDIA[path.extname(source.path).toLowerCase()]??'application/octet-stream';
      if(source.size<=SMALL_FILE_BYTES) {
        const bytes=source.readAt(0,source.size);source.check();
        answer=await call(route,'write_file',{name:askedName,name_once:true,
          content_base64:bytes.toString('base64'),media_type:mediaType},`${uploadId}:whole`);
      } else answer=await keep(route,askedName,source,{uploadId,nameOnce:true,expectedIdentity:identity,
        mediaType,pieceBytes:window.piece_bytes,bytesPerSecond:window.bytes_per_second,beforeFinish:source.check});
      exactFile(answer,identity,source.size);
    }
    source.check();
    const name=answer?.name;
    if(typeof name !== 'string' || !name.startsWith('/')) throw fail('namespace_not_read_back');
    const read=exactFile(await call(route,'find_file',{name_or_identity:name},`sender:read-back:${randomUUID()}`),identity,source.size);
    source.check();
    return {path:item.path,identity,bytes:read.byte_length,name,held,read_back:true,sent_bytes:held?0:source.size,
      ...(typeof item.owner === 'string'?{owner:item.owner}:{})};
  } catch(error) {
    // A started upload or naming call may have kept something. Never turn a
    // later failed readback or source check into a claim that no write began.
    if(mayHaveWritten) throw new RawPieceError(error?.code,'The file was not confirmed kept.','unknown');
    throw error;
  } finally { leave();source.close(); }
}

export async function run(input,root,route,{send=sendOne,progress=()=>{}}={}) {
  if(input?.check_only === true) {
    const bounds=await callFilesWithRetry(route,'bounds',{},`sender:bounds:${randomUUID()}`);
    return {ready:true,bounds:Object.fromEntries(Object.entries(bounds??{}).filter(([k,v]) => /^[a-z_]+$/.test(k) && typeof v==='number' && Number.isFinite(v))),window:sendWindow(256)};
  }
  const items=Array.isArray(input?.items)?input.items:input?.path?[input]:null;
  if(!items || !items.length || items.length>256) throw fail('original_input_refused');
  const window=sendWindow(items.length),turns=new Map(),began=Date.now();
  route={...route,paceBytes:bytePacer(window.aggregate_bytes_per_second)};
  const answers=new Array(items.length);
  let next=0,completed=0,confirmed=0;
  await Promise.all(Array.from({length:window.workers},async()=>{
    for(;;){const index=next++;if(index>=items.length)return;
      try{answers[index]=await send(items[index],root,route,{window,turns});}
      catch(error){answers[index]={path:items[index]?.path,...safeFailure(error)};}
      completed++;if(answers[index].read_back===true)confirmed++;
      if(input.progress===true)progress({completed,confirmed,total:items.length,elapsed_ms:Date.now()-began,last:answers[index]});
    }
  }));
  return Array.isArray(input.items)?{answers,confirmed,window,elapsed_ms:Date.now()-began}:answers[0];
}

if(process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url))===fs.realpathSync(process.argv[1])) {
  let answer;
  try {
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    const route=routeOf(JSON.parse(fs.readFileSync(3,'utf8')));
    answer=await run(input,process.argv[2],route,{progress:value=>process.stdout.write(JSON.stringify({progress:value})+'\n')});
  } catch(error) { answer=safeFailure(error); }
  process.stdout.write(JSON.stringify(answer)+'\n');
}
