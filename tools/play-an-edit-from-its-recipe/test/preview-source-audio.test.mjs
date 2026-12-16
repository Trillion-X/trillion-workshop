import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { previewEncode, renderEdl } from '../../media-composition/do-work/render-an-edit.mjs';
import { filesNamedByLocation } from '../../continue-an-existing-cut/do-work/prepare-revision.mjs';
import { preparePreview, previewSegments } from '../do-work/preview-segments.mjs';
import { cacheFileOf, namedFileFingerprints, pathResolver, previewEdit, segmentKeys } from '../do-work/recipe.mjs';

const keep = process.env.PREVIEW_SOURCE_AUDIO_PROOF_DIR;
const root = keep ? join(keep, 'source-audio') : mkdtempSync(join(tmpdir(), 'preview-source-audio-'));
mkdirSync(root, { recursive: true });
const source = join(root, 'two-tones.mp4'), pictureOnly = join(root, 'picture-only.mp4'), voice = join(root, 'voice.wav');
const proofs = [];
const ff = args => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const probe = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,nb_frames,duration,start_time:format=duration', '-of', 'json', file], { encoding: 'utf8' }));
const pixel = (file, at=0) => [...ff(['-ss',String(at),'-i',file,'-frames:v','1','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','-'])];
function heard(file, start=0.1, seconds=0.3) {
  const bytes = ff(['-ss',String(start),'-i',file,'-t',String(seconds),'-vn','-ac','1','-ar','48000','-f','f32le','-']);
  const samples = bytes.length / 4;
  let squares=0; const components=Object.fromEntries([220,440,880].map(hz=>[hz,{real:0,imag:0}]));
  for(let n=0;n<samples;n++) {
    const value=bytes.readFloatLE(n*4); squares+=value*value;
    for(const [hz,sum] of Object.entries(components)){const angle=2*Math.PI*Number(hz)*n/48000;sum.real+=value*Math.cos(angle);sum.imag+=value*Math.sin(angle);}
  }
  return {samples,rms:Math.sqrt(squares/samples),amplitude:Object.fromEntries(Object.entries(components).map(([hz,sum])=>[hz,2*Math.hypot(sum.real,sum.imag)/samples]))};
}
const edit = (changes={}) => ({encode:{width:64,height:64,fps:'30/1'},spine:{segments:[{id:'source',kind:'clip',source,in:0,out:0.6,frames:18,...changes}]}});
function fixture(name,edl) {const folder=join(root,name);mkdirSync(folder,{recursive:true});const editFile=join(folder,'edit.json');writeFileSync(editFile,JSON.stringify(edl,null,2)+'\n');return {folder,editFile,cache:join(folder,'cache'),root:folder};}
function retained(file){return {path:file,bytes:statSync(file).size,sha256:hash(file),probe:probe(file)};}
function noFailedFinal(folder){assert.equal(readdirSync(join(folder,'cache')).some(name=>name.startsWith('flat-')||name.startsWith('spine-sound-')),false,'A refused source sound keeps neither its sound, part/work folder nor a flat output');}

before(()=>{
  ff(['-f','lavfi','-i','color=c=blue:s=64x64:r=30:d=2','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1','-f','lavfi','-i','sine=frequency=880:sample_rate=48000:duration=1','-filter_complex','[1:a][2:a]concat=n=2:v=0:a=1[a]','-map','0:v','-map','[a]','-c:v','libx264','-threads','1','-preset','ultrafast','-c:a','aac','-shortest',source]);
  ff(['-i',source,'-map','0:v','-c:v','copy','-an',pictureOnly]);
  ff(['-f','lavfi','-i','sine=frequency=220:sample_rate=48000:duration=2',voice]);
});
after(()=>{if(keep)writeFileSync(join(root,'proof.json'),JSON.stringify({protocol:'preview-source-audio-proof/1',made_at:new Date().toISOString(),source:retained(source),cases:proofs},null,2)+'\n');else rmSync(root,{recursive:true,force:true});});

test('the actual 18-frame preview preserves the source tone that the canonical compositor renders, and reuses unchanged bytes', {timeout:120000}, async()=>{
  const edl=edit(), f=fixture('source-only',edl), before=readFileSync(f.editFile);
  const final=join(f.folder,'canonical.mp4'), workdir=join(f.folder,'canonical-work');mkdirSync(workdir,{recursive:true});renderEdl(edl,final,{workdir});
  const canonical=heard(final);assert.ok(canonical.amplitude[440]>0.05);
  const first=await previewSegments(f), sound=heard(first.out), media=probe(first.out);
  assert.equal(media.streams.find(row=>row.codec_type==='video').nb_frames,'18');
  assert.equal(media.streams.filter(row=>row.codec_type==='audio').length,1);
  assert.ok(sound.amplitude[440]>0.05,JSON.stringify(sound));
  assert.ok(Math.abs(sound.rms-canonical.rms)<0.015,'Source loudness follows the existing compositor within AAC re-encoding tolerance');
  const kept=retained(first.out), modified=statSync(first.out).mtimeMs;
  const second=await previewSegments(f);
  assert.equal(second.out,first.out);assert.equal(second.flat_reused,true);assert.equal(second.sound_made,false);assert.equal(second.segments_rendered,0);
  assert.equal(statSync(second.out).mtimeMs,modified);assert.equal(hash(second.out),kept.sha256);assert.deepEqual(readFileSync(f.editFile),before);
  proofs.push({case:'source-only-and-reuse',canonical:retained(final),canonical_sound:canonical,preview:kept,preview_sound:sound,result:first,reused:second,input_unchanged:true});
});

test('source sound and an explicit narration placement both survive the actual preview mix', {timeout:120000}, async()=>{
  const edl=edit();edl.audio_graph={narration:[{artifact:voice,start:0,in:0,out:0.6,volume:0.5,role:'voice'}]};
  const f=fixture('source-and-narration',edl), result=await previewSegments(f), sound=heard(result.out);
  assert.ok(sound.amplitude[440]>0.05,'Implicit source sound must not disappear when the graph exists');
  assert.ok(sound.amplitude[220]>0.025,'The original narration placement must remain');
  proofs.push({case:'source-and-narration',preview:retained(result.out),sound,result});
});

test('a changed source window changes the sound cache and the measured output tone', {timeout:120000}, async()=>{
  const edl=edit(), f=fixture('window-change',edl), first=await previewSegments(f), oldHash=hash(first.out);
  edl.spine.segments[0].in=1;edl.spine.segments[0].out=1.6;writeFileSync(f.editFile,JSON.stringify(edl));
  const second=await previewSegments(f), sound=heard(second.out);
  assert.notEqual(second.out,first.out);assert.equal(second.sound_made,true);assert.ok(sound.amplitude[880]>0.05);assert.ok(sound.amplitude[440]<0.01);assert.equal(hash(first.out),oldHash);
  proofs.push({case:'window-change',before:retained(first.out),after:retained(second.out),sound,result:second,prior_flat_unchanged:true});
});

test('explicitly muted footage and a source without a sound stream retain their intended silence', {timeout:120000}, async()=>{
  const muted=await previewSegments(fixture('muted',edit({muted:true})));
  assert.equal(probe(muted.out).streams.some(row=>row.codec_type==='audio'),false);
  const silent=await previewSegments(fixture('silent-source',edit({source:pictureOnly}))), sound=heard(silent.out);
  assert.ok(sound.rms<0.000001,JSON.stringify(sound));
  proofs.push({case:'intended-silence',muted:retained(muted.out),silent_source:retained(silent.out),sound});
});

test('replace_audio remains owned by the compositor and does not leak the replaced source speech', {timeout:120000}, async()=>{
  const edl=edit();edl.audio_graph={replace_audio:voice};
  const f=fixture('replace-audio',edl), result=await previewSegments(f), sound=heard(result.out);
  assert.ok(sound.amplitude[220]>0.05);assert.ok(sound.amplitude[440]<0.01);
  proofs.push({case:'replacement-ordering',preview:retained(result.out),sound,result});
});

test('an existing J/L audio offset retains its silent lead and audible source on the shared picture clock', {timeout:120000}, async()=>{
  const edl=edit({audio_offset_s:0.2});edl.spine.segments.push({id:'tail',kind:'clip',source,in:0.6,out:1.2,frames:18,muted:true});
  const f=fixture('audio-offset',edl), result=await previewSegments(f), before=heard(result.out,0.02,0.1), after=heard(result.out,0.3,0.2);
  assert.equal(probe(result.out).streams.find(row=>row.codec_type==='video').nb_frames,'36');
  assert.ok(before.rms<0.001,JSON.stringify(before));assert.ok(after.amplitude[440]>0.05,JSON.stringify(after));
  proofs.push({case:'audio-offset',preview:retained(result.out),silent_lead:before,audible_window:after,result});
});

test('a cross-segment transition is not handed off when its canonical clock differs or its canonical render fails', {timeout:120000}, async()=>{
  const edl=edit();edl.spine.segments.push({id:'next',kind:'clip',source,in:1,out:1.6,frames:18});edl.spine.transitions=[{duration:0.2,renderer:'xfade',spec:'fade'}];
  const f=fixture('transition-clock',edl), workdir=join(f.folder,'canonical-work');mkdirSync(workdir,{recursive:true});
  let canonical=null, canonicalError=null;
  try{const out=join(f.folder,'canonical.mp4');renderEdl(edl,out,{workdir});canonical=retained(out);assert.notEqual(canonical.probe.streams.find(row=>row.codec_type==='video').nb_frames,'36');}
  catch(error){canonicalError=error.message;assert.match(canonicalError,/The edit could not be rendered/);}
  await assert.rejects(previewSegments(f),canonicalError?/source sound could not be rendered/:/canonical spine clock.*differs.*render-an-edit preview route/);
  noFailedFinal(f.folder);proofs.push({case:'transition-clock-refused',canonical,canonical_error:canonicalError,no_sound_or_flat_kept:true});
});

test('a canonical hidden-track clock mismatch is refused before sound or a flat preview is kept', {timeout:120000}, async()=>{
  const edl=edit();edl.tracks=[{id:'hidden',hidden:true}];edl.spine.segments.push({id:'next',kind:'clip',source,in:1,out:1.6,frames:18,track_id:'hidden'});
  const f=fixture('track-clock',edl);
  await assert.rejects(previewSegments(f),/canonical spine clock \(18 frames.*differs.*36 frames.*render-an-edit preview route/);
  noFailedFinal(f.folder);proofs.push({case:'hidden-track-clock-refused',canonical_frames:18,segmented_frames:36,no_sound_or_flat_kept:true});
});

test('a Files read refusal during source-sound production cannot become a kept silent success', {timeout:120000}, async()=>{
  let reads=0;const clean={failed:0,callers:{fixture:{read_cap_reached:false}}},spent={failed:0,callers:{fixture:{read_cap_reached:true}}};
  const server=createServer((request,response)=>{if(request.url!=='/files/status')return response.writeHead(404).end();reads++;response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reads>=4?spent:clean));});
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  try{
    const f=fixture('source-read-refused',edit());f.remote=new Map([['status-only',{identity:`1f:${'a'.repeat(64)}`,url:`http://127.0.0.1:${server.address().port}/files/1f:${'a'.repeat(64)}`}]]);
    await assert.rejects(previewSegments(f),/source sound was not kept.*read_cap_reached/);
    assert.equal(reads,4);noFailedFinal(f.folder);proofs.push({case:'source-read-refused',status_reads:reads,no_sound_or_flat_kept:true});
  }finally{await new Promise(done=>server.close(done));}
});

test('an unreadable changed source does not overwrite an already kept preview', {timeout:120000}, async()=>{
  const local=join(root,'changed-source.mp4');copyFileSync(source,local);
  const f=fixture('corrupt-source',edit({source:local})), prior=await previewSegments(f), priorHash=hash(prior.out), priorFlatFiles=readdirSync(f.cache).filter(name=>name.startsWith('flat-')).sort();
  writeFileSync(local,'corrupt recording bytes');
  await assert.rejects(previewSegments(f),/could not be rendered|not kept/);
  assert.equal(hash(prior.out),priorHash);assert.deepEqual(readdirSync(f.cache).filter(name=>name.startsWith('flat-')).sort(),priorFlatFiles);
  proofs.push({case:'unreadable-source',prior_preview:retained(prior.out),prior_flat_unchanged:true,no_new_flat:true});
});

test('a local source that changes between cached picture and sound is refused without a final artifact', {timeout:120000}, async()=>{
  const local=join(root,'between-stages.mp4');copyFileSync(source,local);const oldHash=hash(local);
  let reads=0;const server=createServer((request,response)=>{
    if(request.url!=='/files/status')return response.writeHead(404).end();
    reads++;if(reads===2)copyFileSync(pictureOnly,local);
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({failed:0,callers:{fixture:{read_cap_reached:false}}}));
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  try{
    const f=fixture('changed-between-stages',edit({source:local}));f.remote=new Map([['status-only',{identity:`1f:${'b'.repeat(64)}`,url:`http://127.0.0.1:${server.address().port}/files/1f:${'b'.repeat(64)}`}]]);
    await assert.rejects(previewSegments(f),/preview's inputs changed while its picture was rendered/);
    assert.notEqual(hash(local),oldHash);assert.equal(reads,2);noFailedFinal(f.folder);
    proofs.push({case:'changed-between-stages',before_sha256:oldHash,after_sha256:hash(local),status_reads:reads,no_sound_or_flat_kept:true});
  }finally{await new Promise(done=>server.close(done));}
});

test('same-size same-mtime changed bytes invalidate source sound while unchanged pictures and held-Files meaning remain intact', {timeout:120000}, async()=>{
  const a=join(root,'mutable-voice.wav'),b=join(root,'replacement-voice.wav');
  for(const [file,hz]of [[a,220],[b,880]])ff(['-f','lavfi','-i',`sine=frequency=${hz}:sample_rate=48000:duration=0.6`,'-c:a','pcm_s16le',file]);
  assert.equal(statSync(a).size,statSync(b).size);const fixed=new Date('2026-12-12T12:00:00.000Z');utimesSync(a,fixed,fixed);
  const edl=edit();edl.audio_graph={narration:[{artifact:a,start:0,in:0,out:0.6,volume:0.5}]};const f=fixture('same-size-same-mtime',edl), resolver=pathResolver(f.editFile,f.root);
  const firstBinding=namedFileFingerprints(edl,resolver), old={sha256:hash(a),size:statSync(a).size,mtime_ms:statSync(a).mtimeMs};
  assert.equal(resolver.identityOf(a),null,'A local digest is not a held Files identity');
  assert.ok(filesNamedByLocation(edl,resolver,new Set()).some(name=>name.includes(a)),'The real continuation owner still refuses unheld local source paths');
  const first=await previewSegments(f), priorHash=hash(first.out);copyFileSync(b,a);utimesSync(a,fixed,fixed);
  const changed={sha256:hash(a),size:statSync(a).size,mtime_ms:statSync(a).mtimeMs};
  assert.equal(changed.size,old.size);assert.equal(changed.mtime_ms,old.mtime_ms);assert.notEqual(changed.sha256,old.sha256);
  assert.notDeepEqual(namedFileFingerprints(edl,resolver),firstBinding);
  const second=await previewSegments(f), sound=heard(second.out);
  assert.notEqual(second.out,first.out);assert.equal(second.sound_made,true);assert.equal(second.segments_rendered,0);assert.equal(second.segments_reused,1);
  assert.ok(sound.amplitude[440]>0.05);assert.ok(sound.amplitude[880]>0.025);assert.ok(sound.amplitude[220]<0.01);assert.equal(hash(first.out),priorHash);
  proofs.push({case:'same-size-same-mtime',old,changed,before:retained(first.out),after:retained(second.out),sound,result:second,prior_flat_unchanged:true,held_files_meaning_unchanged:true});
});

test('a refused pre-render source change cannot poison a later picture key or remove a previously kept preview', {timeout:120000}, async()=>{
  const local=join(root,'pre-render-source.mp4'), red=join(root,'red-source.mp4');copyFileSync(source,local);
  ff(['-f','lavfi','-i','color=c=red:s=64x64:r=30:d=2','-i',source,'-map','0:v','-map','1:a','-c:v','libx264','-threads','1','-preset','ultrafast','-c:a','copy','-shortest',red]);
  const edl=edit({id:'kept'}),f=fixture('pre-render-cache-poison',edl),prior=await previewSegments(f),priorHash=hash(prior.out);
  const priorCache=readdirSync(f.cache).sort(),priorBytes=Object.fromEntries(priorCache.map(name=>[name,hash(join(f.cache,name))]));
  edl.spine.segments.push({id:'mutable',kind:'clip',source:local,in:0,out:0.6,frames:18});writeFileSync(f.editFile,JSON.stringify(edl));
  let reads=0;const server=createServer((request,response)=>{
    if(request.url!=='/files/status')return response.writeHead(404).end();
    reads++;if(reads===1)copyFileSync(red,local);
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({failed:0,callers:{fixture:{read_cap_reached:false}}}));
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  try{
    f.remote=new Map([['status-only',{identity:`1f:${'c'.repeat(64)}`,url:`http://127.0.0.1:${server.address().port}/files/1f:${'c'.repeat(64)}`}]]);
    await assert.rejects(previewSegments(f),/preview's inputs changed while its picture was rendered/);
    assert.deepEqual(readdirSync(f.cache).sort(),priorCache,'No rejected picture, sidecar or staging folder becomes a reusable cache entry');
    assert.deepEqual(Object.fromEntries(priorCache.map(name=>[name,hash(join(f.cache,name))])),priorBytes,'Previously reused pictures, sound and flat bytes are untouched');
    copyFileSync(source,local);
    const recovered=await previewSegments(f),decoded=pixel(recovered.out,0.7),sourcePixel=pixel(local);
    assert.equal(recovered.segments_rendered,1);assert.equal(recovered.segments_reused,1);
    assert.ok(decoded[2]>200&&decoded[0]<20,`Restored blue source must decode blue, not the refused red picture: ${decoded}`);
    assert.equal(hash(prior.out),priorHash);assert.equal(readdirSync(f.cache).some(name=>name.startsWith('preview-pictures-')),false);
    proofs.push({case:'pre-render-cache-poison-refused',status_reads:reads,prior_cache_preserved:true,no_rejected_picture_kept:true,source_pixel:sourcePixel,recovery_pixel:decoded,prior:retained(prior.out),recovered:retained(recovered.out),result:recovered});
  }finally{await new Promise(done=>server.close(done));}
});

test('a failed parallel picture waits for the already started renderer before removing only its own staging folder', {timeout:120000}, async()=>{
  // The first segment is made alone (the piece a viewer waits on), then the others at once. Status reads: 1 and 2 are the first
  // segment's before and after; 3 is whichever later segment asks first, and it is refused; the other later one has started and
  // must finish its render and its after-read (reads 4 and 5) before the refusal is handed on.
  const clean={failed:0,callers:{fixture:{read_cap_reached:false}}},spent={failed:0,callers:{fixture:{read_cap_reached:true}}};
  let reads=0;const server=createServer((request,response)=>{
    if(request.url!=='/files/status')return response.writeHead(404).end();
    reads++;response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reads===3?spent:clean));
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  try{
    const edl=edit({id:'first',muted:true});
    for(const id of ['later-a','later-b'])edl.spine.segments.push({...edl.spine.segments[0],id});
    const f=fixture('parallel-picture-refusal',edl);f.remote=new Map([['status-only',{identity:`1f:${'d'.repeat(64)}`,url:`http://127.0.0.1:${server.address().port}/files/1f:${'d'.repeat(64)}`}]]);
    await assert.rejects(previewSegments(f),/Segment later-[ab] was not rendered: Files refused.*read_cap_reached.*before it began/);
    assert.equal(reads,5,'Both later jobs started; the non-refused renderer completed its after-render status read before rejection returned');
    const kept=readdirSync(f.cache);
    assert.deepEqual(kept.filter(name=>name.startsWith('preview-pictures-')),[],'No render can outlive cleanup and recreate its discarded staging folder');
    assert.deepEqual(kept.filter(name=>!name.endsWith('.json')).length,2,'The first and the finished later picture are kept under their keys; the refused one is not');
    proofs.push({case:'parallel-refusal-settled-before-cleanup',status_reads:reads,no_staged_picture_left:true});
  }finally{await new Promise(done=>server.close(done));}
});

test('a picture cache entry kept by another writer during rendering is preserved without borrowing this run\'s receipt', {timeout:120000}, async()=>{
  const edl=edit({muted:true}),f=fixture('concurrent-picture-owner',edl);
  const resolver=pathResolver(f.editFile,f.root),[keyed]=segmentKeys(previewEdit(edl,previewEncode),resolver),kept=join(f.cache,cacheFileOf(keyed.key));
  let reads=0;const server=createServer((request,response)=>{
    if(request.url!=='/files/status')return response.writeHead(404).end();
    reads++;if(reads===1)copyFileSync(pictureOnly,kept);
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({failed:0,callers:{fixture:{read_cap_reached:false}}}));
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  try{
    f.remote=new Map([['status-only',{identity:`1f:${'e'.repeat(64)}`,url:`http://127.0.0.1:${server.address().port}/files/1f:${'e'.repeat(64)}`}]]);
    await assert.rejects(previewSegments(f),/segment cache entry.*already exists or appeared.*was not replaced/);
    assert.equal(hash(kept),hash(pictureOnly));assert.deepEqual(readdirSync(f.cache),[cacheFileOf(keyed.key)]);
    proofs.push({case:'concurrent-picture-owner-preserved',status_reads:reads,kept_sha256:hash(kept),prior_bytes_unchanged:true,no_borrowed_receipt_or_staging:true});
  }finally{await new Promise(done=>server.close(done));}
});

// A Files status stand-in: answers every status read clean and runs `onRead(reads)` first, so a test can act while a making runs.
async function statusServer(onRead){
  let reads=0;const server=createServer((request,response)=>{
    if(request.url!=='/files/status')return response.writeHead(404).end();
    reads++;onRead(reads);
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({failed:0,callers:{fixture:{read_cap_reached:false}}}));
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  const identity=`1f:${'f'.repeat(64)}`;
  return {server,remote:new Map([['status-only',{identity,url:`http://127.0.0.1:${server.address().port}/files/${identity}`}]]),reads:()=>reads,close:()=>new Promise(done=>server.close(done))};
}

test('a receipt left beside a key by an earlier making does not stop its picture from being kept', {timeout:120000}, async()=>{
  const edl=edit({muted:true}),f=fixture('leftover-receipt',edl);
  const [keyed]=segmentKeys(previewEdit(edl,previewEncode),pathResolver(f.editFile,f.root)),kept=join(f.cache,cacheFileOf(keyed.key));
  mkdirSync(f.cache,{recursive:true});writeFileSync(`${kept}.made-from.json`,'{"left":"by an earlier making that stopped"}\n');
  const result=await previewSegments(f);
  assert.ok(existsSync(kept),'The picture is kept under its key');
  assert.equal(probe(kept).streams.find(row=>row.codec_type==='video').nb_frames,'18');
  assert.notEqual(readFileSync(`${kept}.made-from.json`,'utf8'),'{"left":"by an earlier making that stopped"}\n','The receipt beside the picture is the one its making wrote');
  proofs.push({case:'leftover-receipt-does-not-block-its-key',picture:retained(kept),result});
});

test('a page plays the picture another making of the same recipe kept first, and the flat file still refuses it', {timeout:120000}, async()=>{
  const edl=edit({muted:true}),f=fixture('page-adopts-another-writer',edl);
  const [keyed]=segmentKeys(previewEdit(edl,previewEncode),pathResolver(f.editFile,f.root)),kept=join(f.cache,cacheFileOf(keyed.key));
  let armed=false;const status=await statusServer(()=>{if(armed&&!existsSync(kept))copyFileSync(pictureOnly,kept);});
  try{
    f.remote=status.remote;
    const prepared=await preparePreview(f);armed=true;
    // The flat file's making asks first; the page asks for the same segment while it is made.
    const flat=prepared.finish();await new Promise(done=>setImmediate(done));
    assert.equal(await prepared.segment(0),kept,'The page is answered with the entry under its key');
    await assert.rejects(flat,/segment cache entry.*already exists or appeared.*was not replaced/,'The flat file is refused: it never rests on bytes this run did not see made');
    assert.equal(hash(kept),hash(pictureOnly),'The other making\'s bytes are kept as they were');
    assert.deepEqual(readdirSync(f.cache).filter(name=>name.startsWith('preview-pictures-')),[],'No staging folder is left');
    proofs.push({case:'page-adopts-another-writers-picture',status_reads:status.reads(),kept_sha256:hash(kept)});
  }finally{await status.close();}
});

test('an explicitly muted spine with an empty narration list has no sound to make', {timeout:120000}, async()=>{
  const edl=edit({muted:true});edl.audio_graph={narration:[]};
  const f=fixture('muted-empty-narration',edl),prepared=await preparePreview(f);
  assert.equal(prepared.sound,null,'No silent sound file is rendered for nothing');
  const result=await previewSegments(f),media=probe(result.out);
  assert.equal(media.streams.filter(row=>row.codec_type==='audio').length,0);
  proofs.push({case:'muted-empty-narration-has-no-sound',result});
});

for(const placements of [1,2])test(`a narration file changed while its sound is made is refused and nothing is kept under the old key (${placements} placement${placements>1?'s':''})`, {timeout:120000}, async()=>{
  const folder=join(root,`narration-changed-${placements}`);mkdirSync(folder,{recursive:true});
  const said=join(folder,'said.wav');copyFileSync(voice,said);
  const edl=edit({muted:true});edl.audio_graph={narration:Array.from({length:placements},(_,at)=>({artifact:said,start:at*0.2,in:0,out:0.3,volume:0.5,role:'voice'}))};
  const f=fixture(`narration-changed-${placements}`,edl);
  let armed=false;const status=await statusServer(()=>{if(armed){armed=false;ff(['-f','lavfi','-i','sine=frequency=330:sample_rate=48000:duration=2',said]);}});
  try{
    f.remote=status.remote;
    const prepared=await preparePreview(f);armed=true;
    await assert.rejects(prepared.soundFile(),/named input changed while it was rendered|a file it names changed while it was made/);
    assert.equal(existsSync(prepared.sound.file),false,'Nothing is kept under the key chosen from the old bytes');
    assert.deepEqual(readdirSync(f.cache).filter(name=>name.startsWith('sound-')||name.startsWith('stem-')),[],`No sound, stem or work folder is left: ${readdirSync(f.cache).join(' ')}`);
    proofs.push({case:`narration-changed-while-made-${placements}`,status_reads:status.reads(),refused:true});
  }finally{await status.close();}
});

test('soundFile makes and keeps the narration sound under its key', {timeout:120000}, async()=>{
  const edl=edit({muted:true});edl.audio_graph={narration:[{artifact:voice,start:0,in:0,out:0.6,volume:0.5,role:'voice'}]};
  const f=fixture('sound-file',edl),prepared=await preparePreview(f),file=await prepared.soundFile();
  assert.equal(file,prepared.sound.file);
  assert.ok(heard(file).amplitude[220]>0.025,'The narration tone is in the kept sound');
  assert.deepEqual(readdirSync(f.cache).filter(name=>name.endsWith('.work')),[],'Its work folder is removed');
  proofs.push({case:'sound-file-kept',sound:retained(file)});
});
