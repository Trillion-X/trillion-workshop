import stageStyles from '../pages/stages.css?text';
import {mount as stages} from '../../see-what-is-being-worked-on/task-page/show/mount-task-page';

// Mount the player's own document in the pane, with its resources, events and
// page lifetime scoped to the tab. Links remain workspace deep links. The document
// is read from the player this pane talks to (/page.mjs, player-document.mjs), never
// copied into this build, so the page and its server are always one version.
type PlayerPage = {body:string;css:string;start:(panel:Record<string,unknown>)=>Promise<void>};
import {alignRecognizedWords} from '../../record-video-with-teleprompter/read-data/recording-session.ts';
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button,buttonVariants} from '../../ui/show/button/Button.tsx';
import {NamedIcon} from '../../ui/show/icon/NamedIcon.tsx';
// Keep recognition in the browser. The model is shared by successive takes.
type Recognition = {on:(name:string,callback:(event:any)=>void)=>void;acceptWaveform:(buffer:AudioBuffer)=>void;remove:()=>void};
type Model = {KaldiRecognizer:new(rate:number)=>Recognition;terminate:()=>void};
let loaded:Promise<Model>|undefined;
async function loadEnglish():Promise<Model>{
  const browser=globalThis as typeof globalThis & {Vosk?:{createModel:(url:string)=>Promise<Model>}};
  if(!browser.Vosk)await new Promise<void>((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='https://cdn.jsdelivr.net/npm/vosk-browser@0.0.8/dist/vosk.js';
    script.integrity='sha384-nqyY8clHf93uBYFkgkACShMTuvE3U57yXSJaf0Ws+XgzcoUe6OB/1BiOfHqKOWeg';
    script.crossOrigin='anonymous';
    script.onload=()=>resolve();script.onerror=()=>reject(Error('Speech engine could not load.'));
    document.head.append(script);
  });
  const response=await fetch('https://ccoreilly.github.io/vosk-browser/models/vosk-model-small-en-us-0.15.tar.gz',{
    integrity:'sha256-8LJLuSpIyldbapZQDWtUPw8HnFc9/oW74WAB/AQE4dg=',
    cache:'force-cache',credentials:'omit'
  });
  if(!response.ok)throw Error('Speech download failed.');
  const url=URL.createObjectURL(await response.blob());
  try{return await browser.Vosk!.createModel(url)}finally{URL.revokeObjectURL(url)}
}
function localListener(status:(s:string)=>void,words:(text:string,final:boolean)=>void,fail:(reason:string)=>void){
  let active=true,stream:MediaStream|undefined,input:MediaStreamAudioSourceNode|undefined,
    processor:ScriptProcessorNode|undefined,rec:Recognition|undefined,context:AudioContext|undefined;
  const abort=()=>{
    if(!active)return;
    active=false;
    stream?.getTracks().forEach(t=>t.stop());
    if(processor){processor.onaudioprocess=null;processor.disconnect()}
    input?.disconnect();rec?.remove();context?.close().catch(()=>{});
  };
  async function run(){
    if(!navigator.mediaDevices?.getUserMedia){fail('Microphone access is unavailable in this browser.');return}
    let stage='microphone';
    try{
      context=new AudioContext();
      const resumed=context.resume().then(()=>true,()=>false);
      status('Waiting for microphone access…');
      stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true},video:false});
      if(!active){stream.getTracks().forEach(t=>t.stop());return}
      if(!await resumed)throw Error('Audio suspended');
      if(!active)return;
      stream.getAudioTracks()[0].onended=()=>{if(active)fail('Microphone disconnected. Choose another input.')};
      stage='download';
      status('Preparing on-device speech…');
      loaded??=loadEnglish().catch(error=>{loaded=undefined;throw error});
      const timeout=window.setTimeout(()=>{if(active)fail('Speech download is taking too long. Retry Listen or use Play.')},90000);
      const model=await loaded.finally(()=>window.clearTimeout(timeout));
      if(!active)return;
      stage='audio';
      rec=new model.KaldiRecognizer(context.sampleRate);
      rec.on('partialresult',e=>{if(active&&e.result.partial)words(e.result.partial,false)});
      rec.on('result',e=>{if(active)words(e.result.text,true)});
      rec.on('error',()=>{if(active)fail('Speech processing stopped. Tap Listen to restart.')});
      input=context.createMediaStreamSource(stream);
      processor=context.createScriptProcessor(4096,1,1);
      processor.onaudioprocess=e=>{if(active)rec?.acceptWaveform(e.inputBuffer)};
      input.connect(processor);processor.connect(context.destination);
      status('Listening');
    }catch(error){
      if(!active)return;
      const name=(error as Error).name;
      fail(stage==='download'?'Speech files could not load. Check the connection and retry.':
        name==='NotAllowedError'?'Allow microphone access for this site, then tap Listen.':
        name==='NotFoundError'?'No microphone found. Connect one and try again.':
        'Could not start microphone audio. Check the selected input.');
    }
  }
  queueMicrotask(()=>{if(active)void run()});
  return {abort};
}

function mountControls(root:ShadowRoot){
  const controls=Array.from(root.querySelectorAll<HTMLButtonElement>('#prompt button')).map(old=>{
    const {id}=old;
    const icon=old.dataset.icon;
    const slot=document.createElement('div');
    slot.style.display='contents';
    old.replaceWith(slot);
    const react=createRoot(slot);
    const label=old.getAttribute('aria-label');
    flushSync(()=>react.render(h(Button,{
      id,type:old.type,variant:id==='speak'||id==='save'?'primary':id==='pace'?'secondary':'ghost',
      size:label?'icon':icon?'sm':'md','aria-label':label||undefined,
      'aria-expanded':old.hasAttribute('aria-expanded')?false:undefined
    },icon?h(NamedIcon,{name:icon,size:18}):null,
    label?null:h('span',{'data-caption':''},old.textContent))));
    return react;
  });
  return ()=>queueMicrotask(()=>controls.forEach(c=>c.unmount()));
}

export function mount(element:HTMLElement,{surfaceInput:input}:{surfaceInput:Record<string,unknown>}) {
    const prompt=input.view==='prompt';
    const src=prompt?'/_screens/video/prompt':'/_screens/video/';
    const host=document.createElement('section');
    host.className='flex-1 min-h-0 h-full overflow-auto';
    host.tabIndex=-1;
    const root=host.attachShadow({mode:'open'});
    const base=new URL(src,location.origin);
    const resource=(path:string)=>new URL(path.replace(/^\/m\//,'m/'),base).href;
    element.replaceChildren(host);
    const draw=({body,css}:PlayerPage)=>{
      const style=document.createElement('style');
      style.textContent=css.replaceAll(':root',':host').replace('html, body',':host').replaceAll('100dvh','100%');
      const template=new DOMParser().parseFromString(body,'text/html');
      if(prompt){
        const sheet=document.createElement('link');
        sheet.rel='stylesheet';
        sheet.href='/standalone-workspace.css';
        root.append(sheet);
      }
      else style.textContent=stageStyles.replaceAll(':root',':host')+style.textContent;
      root.append(style,...template.body.childNodes);
    };
    const controller=new AbortController();
    const {signal}=controller;
    const cleanup=(stop:()=>void)=>{
      if(signal.aborted)stop();
      else signal.addEventListener('abort',stop,{once:true});
    };
    const address=(search:string)=>'/?screen=review'+(search?'&'+search.replace(/^\?/,''):'');
    const query=new URLSearchParams();
    if(!prompt)for(const key of ['piece','ref']){
      const value=input[key];
      if(typeof value==='string' && value)query.set(key,value);
    }
    const local={
      pathname:base.pathname,
      get search(){return query.toString()},
      set search(value:string){location.assign(address(value))},
      set href(value:string){location.assign(address(new URL(value,base).search))}
    };
    const updateLinks=()=>{
      for(const a of root.querySelectorAll<HTMLAnchorElement>('a[href^="./"]')){
        a.href=address(new URL(a.href).search);
      }
    };
    const observer=new MutationObserver(updateLinks);
    observer.observe(root,{childList:true,subtree:true});
    cleanup(()=>observer.disconnect());
    updateLinks();
    const panel={
      document:{getElementById:root.getElementById.bind(root),createElement:document.createElement.bind(document),
        get activeElement(){return root.activeElement},set title(value:string){host.setAttribute('aria-label',value)}},
      // The page plays a version as it arrives through MediaSource (ManagedMediaSource on Safari); the pane's window
      // hands it the browser's own, or the page refuses with "This browser cannot play a video as it arrives."
      window:{MediaSource:globalThis.MediaSource,ManagedMediaSource:(globalThis as {ManagedMediaSource?:typeof MediaSource}).ManagedMediaSource,
        localListener,sectionClass:buttonVariants({variant:'plain',size:'sm'}),matchWords:alignRecognizedWords,onLeave:(stop:()=>void)=>{
        cleanup(stop);
        window.addEventListener('pagehide',stop,{signal});
        document.addEventListener('visibilitychange',()=>{if(document.hidden)stop()},{signal});
        const visibility=new ResizeObserver(()=>{if(!host.getClientRects().length)stop()});
        visibility.observe(host);cleanup(()=>visibility.disconnect());
      },mountStages:(el:HTMLElement,props:any)=>{
        const stop=stages(el,props);let active=true;
        const close=()=>{if(active){active=false;stop?.()}};
        cleanup(close);return close;
      }},
      location:local,viewportHeight:()=>host.clientHeight,resolveMedia:resource,
      fetch:(path:string,options:RequestInit={})=>fetch(resource(path),{...options,signal}),
      EventSource:class extends EventSource{constructor(path:string){super(resource(path));cleanup(()=>this.close())}},
      IntersectionObserver:class extends IntersectionObserver{constructor(fn:IntersectionObserverCallback){super(fn);cleanup(()=>this.disconnect())}},
      setInterval:(fn:()=>void,ms:number)=>{const id=setInterval(fn,ms);cleanup(()=>clearInterval(id));return id},
      requestAnimationFrame:(fn:FrameRequestCallback)=>signal.aborted?0:requestAnimationFrame(t=>{if(!signal.aborted)fn(t)}),
      addEventListener:(name:string,fn:EventListener)=>{
        if(name==='resize'){const ro=new ResizeObserver(()=>fn(new Event('resize')));ro.observe(host);cleanup(()=>ro.disconnect())}
        else root.addEventListener(name,fn,{signal});
      }
    };
    (import(/* @vite-ignore */ resource('page.mjs')) as Promise<PlayerPage>).then(page=>{
      if(signal.aborted)return;
      draw(page);
      if(prompt)cleanup(mountControls(root));
      return page.start(panel);
    }).catch((error:Error)=>{
      if(signal.aborted)return;
      console.error(error);
      root.replaceChildren('This screen could not load. Close the tab and open it again.');
    });
    return ()=>{
      controller.abort();
      for(const video of root.querySelectorAll('video')){video.pause();video.removeAttribute('src');video.load()}
      host.remove();
    };
}
