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
import {callFiles, keepInRawPieces, RawPieceError, RAW_PIECES} from '../../records-door/read-data/raw-pieces.mjs';

const HASH_BYTES = 4 * 1024 * 1024;
const SEND_CONCURRENCY = 2;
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

export function routeOf(descriptor) {
  let url;
  try { url = new URL(descriptor?.url); } catch { throw fail('no_files'); }
  if (url.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) ||
      typeof descriptor.capability !== 'string' || !descriptor.capability ||
      descriptor.files_resource !== 'tool:your-files') throw fail('no_files');
  return {url:descriptor.url,capability:descriptor.capability,filesTool:descriptor.files_resource,
    toolsAddress:descriptor.tools_resource ?? '@tools',
    fetchImpl:(url,options) => fetch(url,{...options,signal:AbortSignal.timeout(110000)})};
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

export async function sendOne(item,root,route,{call=callFiles,keep=keepInRawPieces}={}) {
  const source=openSource(item,root);
  let mayHaveWritten=false;
  try {
    const {makeHashCodeHasher,makeHashCodeHexFromBytes}=await import('../../content-identity/read-data/identity.mjs');
    const hash=makeHashCodeHasher();
    for(let offset=0;offset<source.size;offset+=HASH_BYTES) hash.update(source.readAt(offset,Math.min(HASH_BYTES,source.size-offset)));
    const identity=hash.identity(); source.check();
    if(item.identity !== undefined && item.identity !== identity) throw fail('source_identity_mismatch');
    const day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(source.modified));
    const askedName=`/${day}/${path.basename(source.path)}`;
    let held=false, answer;
    try { exactFile(await call(route,'find_file',{name_or_identity:identity},`sender:find:${randomUUID()}`),identity,source.size); held=true; }
    catch(error) { if(error?.code !== 'namespace_not_found') throw error; }
    if(held) {
      source.check();
      mayHaveWritten=true;
      answer=await call(route,'name_held_file',{identity,name:askedName,modified_at_ms:Math.trunc(source.modified)},`sender:name:${randomUUID()}`);
    } else {
      const uploadId=makeHashCodeHexFromBytes(Buffer.from(`files-tool-sender/v1\0${identity}\0${askedName}`)).slice(3,35);
      mayHaveWritten=true;
      answer=await keep(route,askedName,source,{uploadId,nameOnce:true,expectedIdentity:identity,
        mediaType:MEDIA[path.extname(source.path).toLowerCase()] ?? 'application/octet-stream',
        // Hashing's small local buffer is not an upload limit. The shared Files
        // road already declares its32MiB raw-body bound; using that avoids an
        // extra engine/rows round trip for every4MiB of a large rendered video.
        pieceBytes:RAW_PIECES.piece_bytes,bytesPerSecond:RAW_PIECES.most_bytes_per_second/SEND_CONCURRENCY,
        beforeFinish:source.check});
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
  } finally { source.close(); }
}

export async function run(input,root,route) {
  if(input?.check_only === true) {
    const bounds=await callFiles(route,'bounds',{},`sender:bounds:${randomUUID()}`);
    return {ready:true,bounds:Object.fromEntries(Object.entries(bounds??{}).filter(([k,v]) => /^[a-z_]+$/.test(k) && typeof v==='number' && Number.isFinite(v)))};
  }
  const items=Array.isArray(input?.items)?input.items:input?.path?[input]:null;
  if(!items || !items.length || items.length>256) throw fail('original_input_refused');
  const answers=new Array(items.length);
  let next=0;
  await Promise.all(Array.from({length:Math.min(SEND_CONCURRENCY,items.length)},async()=>{
    for(;;){const index=next++;if(index>=items.length)return;
      try{answers[index]=await sendOne(items[index],root,route);}
      catch(error){answers[index]={path:items[index]?.path,...safeFailure(error)};}
    }
  }));
  return Array.isArray(input.items)?{answers,confirmed:answers.filter(a=>a.read_back===true).length}:answers[0];
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  let answer;
  try {
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    const route=routeOf(JSON.parse(fs.readFileSync(3,'utf8')));
    answer=await run(input,process.argv[2],route);
  } catch(error) { answer=safeFailure(error); }
  process.stdout.write(JSON.stringify(answer)+'\n');
}
