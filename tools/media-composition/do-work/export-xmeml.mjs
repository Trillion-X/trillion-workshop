import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {layersOf} from './edit-layers.mjs';

// A source is named as the editor's computer names it: a POSIX path (Mac, Linux) or a Windows drive path (a mapped
// network drive such as Z:\Footage\clip.mp4). Each form keeps its own separators in the name and the file address.
const windowsPath=file=>/^[A-Za-z]:[\\/]/.test(file);
const baseName=file=>file.split(windowsPath(file)?/[\\/]/:'/').pop();
const fileUrl=file=>windowsPath(file)?`file://localhost/${file.slice(0,2)}${file.slice(2).replace(/\\/g,'/').split('/').map(encodeURIComponent).join('/')}`:pathToFileURL(file).href;

const escape=value=>String(value).replace(/[<>&"']/g,char=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[char]));
function rate(value){
  const fraction=typeof value==='string'?value.match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/):null;
  const fps=fraction?Number(fraction[1])/Number(fraction[2]):typeof value==='object'&&value?value.numerator/value.denominator:Number(value);
  if(!Number.isFinite(fps)||fps<1||fps>120)throw new Error('Use a supported sequence frame rate.');
  if(Number.isInteger(fps))return {fps,timebase:fps,ntsc:false};
  for(const nominal of [24,30,60,120])if(Math.abs(fps-nominal*1000/1001)<.001)return {fps:nominal*1000/1001,timebase:nominal,ntsc:true};
  throw new Error('This fractional frame rate cannot be represented by XMEML.');
}
const rateXml=r=>`<rate><timebase>${r.timebase}</timebase><ntsc>${r.ntsc?'TRUE':'FALSE'}</ntsc></rate>`;
const dimension=n=>Number.isInteger(n)&&n>0&&n<=16384;
const fixed=n=>Math.round(n*1e4)/1e4;
/** A crop {x,y,w,h} in source pixels as Premiere's own Crop (each edge in percent of the source) and Basic Motion (the
 * scale that fits the crop in the sequence frame, and the centre that puts the crop's middle at the frame's middle, in
 * fractions of the frame); null when the crop is not a rectangle inside the source. */
export function cropXml(crop,source,sequence){
  const{x,y,w,h}=crop??{};
  if(![x,y,w,h].every(Number.isFinite)||w<=0||h<=0||x<0||y<0||x+w>source.width||y+h>source.height)return null;
  const scale=Math.min(sequence.width/w,sequence.height/h);
  const param=(id,name,value)=>`<parameter><parameterid>${id}</parameterid><name>${name}</name><value>${value}</value></parameter>`;
  const crops=param('left','left',fixed(x/source.width*100))+param('right','right',fixed((source.width-x-w)/source.width*100))+param('top','top',fixed(y/source.height*100))+param('bottom','bottom',fixed((source.height-y-h)/source.height*100));
  const centre=`<value><horiz>${fixed((source.width/2-(x+w/2))*scale/sequence.width)}</horiz><vert>${fixed((source.height/2-(y+h/2))*scale/sequence.height)}</vert></value>`;
  return `<filter><effect><name>Basic Motion</name><effectid>basic</effectid><effectcategory>motion</effectcategory><effecttype>motion</effecttype><mediatype>video</mediatype>${param('scale','Scale',fixed(scale*100))}<parameter><parameterid>center</parameterid><name>Center</name>${centre}</parameter></effect></filter><filter><effect><name>Crop</name><effectid>crop</effectid><effectcategory>motion</effectcategory><effecttype>motion</effecttype><mediatype>video</mediatype>${crops}</effect></filter>`;
}
// XMEML Audio Levels/Level is linear gain, not dB. Preserve zero explicitly.
const gainXml=gain=>`<filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><effectcategory>audiolevels</effectcategory><effecttype>audiolevels</effecttype><mediatype>audio</mediatype><parameter><parameterid>level</parameterid><name>Level</name><value>${gain}</value></parameter></effect></filter>`;

/** Translate the existing clip spine into a private editable XMEML sequence.
 * sourceMetadata is optional, keyed by absolute source path, with fps,
 * duration, width, height and has_audio. It must come from actual media probes.
 * This pure adapter never probes files or claims editor import verification.
 */
export function exportXmeml({title,edl,sourceMetadata={}}){
  if(typeof title!=='string'||!title.trim()||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(title))throw new Error('Name the sequence.');
  const sequenceRate=rate(edl?.encode?.fps),width=edl?.encode?.width,height=edl?.encode?.height;
  if(!dimension(width)||!dimension(height))throw new Error('Use valid sequence dimensions.');
  const segments=edl?.spine?.segments;
  if(!Array.isArray(segments)||!segments.length||segments.length>10000)throw new Error('Choose a nonempty clip sequence.');
  const limitations=[];
  const note=(code,details)=>limitations.push({code,...details});
  const timeline=[],stacked=[],files=new Map();let elapsed=0;
  function source(file,audioOnly=false){
    if(typeof file!=='string'||!(path.posix.isAbsolute(file)||windowsPath(file))||/[\x00-\x1f]/.test(file))throw new Error('XMEML needs resolved absolute source files.');
    if(files.has(file))return files.get(file);
    const metadata=sourceMetadata[file]||{},id='source-'+(files.size+1),sourceRate=metadata.fps===undefined?sequenceRate:rate(metadata.fps);
    if(metadata.fps===undefined)note('source-rate-assumed',{source:file,assumed_fps:sequenceRate.fps});
    const item={file,id,metadata,rate:sourceRate,audioOnly};files.set(file,item);return item;
  }
  for(const [index,segment] of segments.entries()){
    if(segment.kind==='split'){
      // A split shows its cells at once for the segment's length: the first cell goes on the main video track and each
      // other cell on a track above it, all over the same frames. The layout, crops and retime are the renderer's.
      const frames=Number.isFinite(segment.frames)?segment.frames:Math.round(segment.duration*sequenceRate.fps);
      if(!Number.isInteger(frames)||frames<1||!Array.isArray(segment.sources)||!segment.sources.length)throw new Error('A split needs its length and its cells.');
      const start=Math.round(elapsed*sequenceRate.fps);elapsed+=frames/sequenceRate.fps;const end=Math.round(elapsed*sequenceRate.fps);
      for(const [cell,item] of segment.sources.entries()){
        if(!Number.isFinite(item.in)||!Number.isFinite(item.out)||item.in<0||item.out<=item.in)throw new Error('A split cell needs a valid source range.');
        const cut={id:'clip-'+(index+1)+'-'+(cell+1),media:source(item.source),start,end,inFrame:Math.round(item.in*sequenceRate.fps),outFrame:Math.round(item.out*sequenceRate.fps),muted:true};
        if(cell===0)timeline.push(cut);else (stacked[cell-1]??=[]).push(cut);
      }
      note('split-layout-not-translated',{clip_id:segment.id??index,cells:segment.sources.length,message:'Each cell is a clip over the same frames on its own video track. The layout, crops and grade are the renderer\'s.'});
      if(segment.speed!==undefined&&segment.speed!==1)note('retime-not-translated',{clip_id:segment.id??index,speed:segment.speed});
      continue;
    }
    if(segment.kind!=='clip'||!Number.isFinite(segment.in)||!Number.isFinite(segment.out)||segment.in<0||segment.out<=segment.in)throw new Error('XMEML supports forward clip cuts with valid source ranges.');
    if(['speed','reverse','loop_count','loop_boomerang','time_remap','speed_ramp'].some(key=>segment[key]!==undefined))throw new Error('Retimed or repeated clips need a verified export adapter before their timeline can be preserved.');
    const media=source(segment.source);
    if(media.metadata.has_audio===undefined&&segment.muted!==true)note('source-audio-assumed',{source:segment.source});
    if(Number.isFinite(media.metadata.duration)&&segment.out>media.metadata.duration+.000001)throw new Error('A cut extends past its source duration.');
    const start=Math.round(elapsed*sequenceRate.fps);elapsed+=Number.isFinite(segment.frames)?segment.frames/sequenceRate.fps:segment.out-segment.in;const end=Math.round(elapsed*sequenceRate.fps);
    // Premiere interprets clipitem in/out in the sequence timebase, even when
    // file metadata reports a different native source rate. Keep that native
    // rate on <file>, and describe edit positions in the sequence timebase.
    const inFrame=Math.round(segment.in*sequenceRate.fps),outFrame=Math.round(segment.out*sequenceRate.fps);
    if(end<=start||outFrame<=inFrame)throw new Error('A cut is shorter than one exportable frame.');
    const motion=segment.crop===undefined?null:dimension(media.metadata.width)&&dimension(media.metadata.height)?cropXml(segment.crop,media.metadata,{width,height}):null;
    if(segment.crop!==undefined&&!motion)note('crop-not-placed',{clip_id:segment.id??index,message:dimension(media.metadata.width)&&dimension(media.metadata.height)?'The crop is not a rectangle inside the source.':'The source size is not known, so the crop cannot be written as a percentage of it; pass the source metadata.'});
    const unsupported=Object.keys(segment).filter(key=>!['kind','id','source','in','out','muted','frames',...(motion?['crop']:[])].includes(key));
    if(unsupported.length)note('clip-transforms-not-translated',{clip_id:segment.id??index,fields:unsupported});
    timeline.push({id:'clip-'+(index+1),media,start,end,inFrame,outFrame,muted:segment.muted===true,...(motion?{motion}:{})});
  }
  if(edl.subtitles)note('captions-not-translated',{fields:Object.keys(edl.subtitles)});
  const extra=Object.keys(edl).filter(key=>!['spine','encode','audio_graph','audio','subtitles','video_overlays','image_overlays'].includes(key));
  if(extra.length)note('composition-fields-not-translated',{fields:extra});
  const spineExtra=Object.keys(edl.spine).filter(key=>key!=='segments');if(spineExtra.length)note('spine-fields-not-translated',{fields:spineExtra});
  const encodeExtra=Object.keys(edl.encode).filter(key=>!['width','height','fps'].includes(key));if(encodeExtra.length)note('render-settings-not-translated',{fields:encodeExtra});
  const totalFrames=Math.round(elapsed*sequenceRate.fps),audio=edl.audio_graph||edl.audio||{};
  const layers=layersOf(edl,{elapsed,sourceMetadata});
  const unknown=layers.unplaced.find(row=>row.reason==='length-unknown');
  if(unknown)throw new Error(unknown.kind==='video'?'Use valid added video ranges and placement times.':'Use valid added audio ranges and placement times.');
  const place=(layer,audioOnly)=>({id:layer.id,media:source(layer.source,audioOnly),start:layer.start_frame,end:layer.end_frame,inFrame:layer.in_frame,outFrame:layer.out_frame,...(layer.gain!==undefined?{gain:layer.gain}:{}),...(layer.still?{still:true}:{})});
  const music=layers.music?place(layers.music,true):null;
  // The renderer applies default fades/gain even when these fields are absent.
  if(music)note('music-mix-not-translated',{fields:['fades','ducking','padding'],message:'Music timing and scalar volume are retained. Recreate fades, ducking and padding in the editor.'});
  for(const row of layers.unplaced)if(row.reason==='generated-audio')note('generated-audio-not-translated',{index:row.index});
  const placements=layers.narration.map(layer=>{
    const fields=Object.keys(layer.item).filter(key=>!['artifact','start','in','out','volume'].includes(key));
    if(fields.length)note('audio-placement-mix-not-translated',{index:layer.index,fields,message:'Added audio timing and scalar volume are retained. Other audio effects require editor work.'});
    return place(layer,true);
  });
  const audioExtra=Object.keys(audio).filter(key=>!['music_bed','narration'].includes(key));if(audioExtra.length)note('audio-layers-not-translated',{fields:audioExtra});
  // Sources are named in the order images then video overlays; the tracks follow the edit's paint order.
  const placed=new Map();
  for(const layer of [...layers.visual].sort((a,b)=>(a.kind===b.kind?a.index-b.index:a.kind==='image'?-1:1))){
    const owned=layer.kind==='image'?['image_path','start','end','layer_order']:['source_path','start','end','in','out','layer_order'];
    const fields=Object.keys(layer.item).filter(key=>!owned.includes(key));
    if(fields.length)note(layer.kind==='image'?'image-placement-transforms-not-translated':'video-placement-transforms-not-translated',{index:layer.index,fields,message:layer.kind==='image'?'Image files and timing are retained. Position, size, opacity and effects require editor work.':'Added video cuts and timing are retained. Position, size, opacity and effects require editor work.'});
    placed.set(layer.id,place(layer,false));
  }
  const visualPlacements=layers.visual.map(layer=>placed.get(layer.id));
  const writtenFiles=new Set();
  const fileXml=media=>{
    if(writtenFiles.has(media.id))return `<file id="${media.id}"/>`;writtenFiles.add(media.id);
    const m=media.metadata,r=media.rate;
    return `<file id="${media.id}"><name>${escape(baseName(media.file))}</name><pathurl>${escape(fileUrl(media.file))}</pathurl>${rateXml(r)}${Number.isFinite(m.duration)?`<duration>${Math.round(m.duration*r.fps)}</duration>`:''}<media>${media.audioOnly?'':`<video><samplecharacteristics>${rateXml(r)}${dimension(m.width)&&dimension(m.height)?`<width>${m.width}</width><height>${m.height}</height>`:''}</samplecharacteristics></video>`}<audio>${Number.isInteger(m.sample_rate)&&m.sample_rate>0?`<samplecharacteristics><samplerate>${m.sample_rate}</samplerate></samplecharacteristics>`:''}</audio></media></file>`;
  };
  let audioIndex=0;
  timeline.forEach((cut,index)=>{cut.videoIndex=index+1;if(cut.media.metadata.has_audio!==false&&!cut.muted)cut.audioIndex=++audioIndex;});
  const clipXml=(cut,kind)=>`<clipitem id="${kind}-${cut.id}"><name>${escape(baseName(cut.media.file))}</name>${rateXml(sequenceRate)}${cut.still?'<stillframe>TRUE</stillframe>':''}<start>${cut.start}</start><end>${cut.end}</end><in>${cut.inFrame}</in><out>${cut.outFrame}</out>${fileXml(cut.media)}<sourcetrack><mediatype>${kind}</mediatype><trackindex>1</trackindex></sourcetrack>${kind==='audio'&&cut.gain!==undefined?gainXml(cut.gain):''}${kind==='video'&&cut.motion?cut.motion:''}${cut.audioIndex?['video','audio'].map(type=>`<link><linkclipref>${type}-${cut.id}</linkclipref><mediatype>${type}</mediatype><trackindex>1</trackindex><clipindex>${type==='video'?cut.videoIndex:cut.audioIndex}</clipindex></link>`).join(''):''}</clipitem>`;
  const video=timeline.map(cut=>clipXml(cut,'video')).join('');
  const sourceAudio=timeline.filter(cut=>cut.audioIndex).map(cut=>clipXml(cut,'audio')).join('');
  if(sourceAudio||music||placements.length)note('audio-channel-routing-unverified',{message:'One source audio track is referenced per clip; multichannel routing requires editor verification.'});
  const xml=`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE xmeml><xmeml version="5"><sequence id="sequence-1"><name>${escape(title)}</name><duration>${totalFrames}</duration>${rateXml(sequenceRate)}<media><video><format><samplecharacteristics>${rateXml(sequenceRate)}<width>${width}</width><height>${height}</height><anamorphic>FALSE</anamorphic><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics></format><track>${video}</track>${stacked.map(cuts=>`<track>${cuts.map(cut=>clipXml(cut,'video')).join('')}</track>`).join('')}${visualPlacements.map(item=>`<track>${clipXml(item,'video')}</track>`).join('')}</video><audio><format><samplecharacteristics><samplerate>48000</samplerate></samplecharacteristics></format><track>${sourceAudio}</track>${music?`<track>${clipXml(music,'audio')}</track>`:''}${placements.map(item=>`<track>${clipXml(item,'audio')}</track>`).join('')}</audio></media></sequence></xmeml>`;
  return {xml,support:{format:'xmeml',version:5,editor_import_verified:false,retained:[...(edl.image_overlays?.length?['image-placements']:[]),...(edl.video_overlays?.length?['video-placements']:[]),'source-cuts',...(timeline.some(cut=>cut.motion)?['crop-motion']:[]),'sequence-frame-rate','sequence-dimensions',...(sourceAudio?['source-audio']:[]),...(music?['music-track','music-volume']:[]),...(placements.length?['audio-placements','audio-placement-volume']:[])],limitations,sequence:{width,height,fps:sequenceRate.fps,timebase:sequenceRate.timebase,ntsc:sequenceRate.ntsc,duration_frames:totalFrames},quantization:{timeline:'nearest sequence frame at cumulative cut boundaries',source:'nearest sequence frame (native source rate retained in file metadata)',maximum_error_frames:0.5}}};
}
