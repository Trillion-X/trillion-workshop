// tools/ui/show/source-citation/cited-passage-card.mjs
//
// PURPOSE
//   CitedVideo's card (CitedVideo.tsx) for a page a server sends as finished HTML, with no React: the document page
//   (../document-page/document-page-html.mjs) draws each cited passage as a marker link and, only on a page that has one,
//   ships CITED_PASSAGE_SCRIPT and CITED_PASSAGE_CSS. Hovering, focusing or tapping a marker opens the card beside it with
//   what the host's answer holds, in the parts and classes CitedVideo draws.
//
// THE MARKER (what a server writes for one cited passage)
//   A link element whose class list holds `source-citation__trigger`, with `data-passage` set to the passage's id and
//   `href` set to where the link goes without the script (the source's anchor on the page, `#source-N`, or the source's
//   own address). Its words are the cited words (or the source's title).
//
// NON-NEGOTIABLE INVARIANTS
//   1. Access is the host's: the card asks `<answer path>?passage=<id>` (same origin, the person's cookie; the path is the
//      script element's data-cited-path, else /target/cited-video) and draws only what the answer holds.
//   2. Only access 'full' plays, and it plays only the answer's `media`: the host's own address for the video, whatever holds
//      its bytes (play-a-video-from-its-sources.mjs on the host's server). Any other answer is drawn locked from the start
//      (the picture blurred, no play link) with the sign-in / make-an-account or plans the host gives; nothing here builds a
//      video address, and no video host's embed or id is ever set.
//   3. Every word comes from the answer's `words` or the marker's own words; every address from the answer is checked
//      (same site, or https) before it is set; every word is set as text, never as markup.
//   4. Nothing is fetched until a marker is first opened; the answer is asked once per passage (again only after a failure).
//   5. Colours are the page's tokens only (var(--accent-primary) and the document page's role tokens); no colour value
//      is written here.
//   6. The card closes on Escape, on a tap or click outside it, on the marker's second click, and when the pointer leaves
//      a card it opened by hovering.

import { buttonClass } from '../button/button-variants.mjs';

// The card's links that act as buttons wear the one shared Button's face (../button/Button.tsx), read from the Button's own
// class list as the document page reads it; the page that draws a card supplies the face sheet (buttonFaceCss) as it does
// for its own action.
const FACES = {
  play: buttonClass({ variant: 'primary', size: 'md', radius: 'full' }),
  primary: buttonClass({ variant: 'primary', size: 'sm' }),
  secondary: buttonClass({ variant: 'secondary', size: 'sm' }),
};

/** The card's look on a document page. */
export const CITED_PASSAGE_CSS = `
.source-citation{display:inline;position:relative}
.source-citation__trigger{color:var(--accent-primary);text-decoration-color:var(--accent-primary)}
.source-citation__panel{position:absolute;z-index:60;left:50%;top:calc(100% + 8px);transform:translateX(-50%);display:flex;flex-direction:column;gap:7px;width:min(360px,calc(100vw - 32px));padding:12px;border:1px solid var(--grey-soft);border-radius:14px;background:var(--surface-base);color:var(--words-primary, var(--ink));box-shadow:0 18px 48px color-mix(in srgb, var(--ink) 18%, transparent);font-size:15px;line-height:1.45;text-align:left;font-style:normal;font-weight:400}
.source-citation__trigger:focus-visible,.source-citation__play:focus-visible,.source-citation__action:focus-visible{outline:2px solid var(--focus-ring, var(--accent-primary));outline-offset:2px}
.source-citation__still,.source-citation__player{position:relative;display:block;width:100%;aspect-ratio:16/9;overflow:hidden;border-radius:10px;background:var(--ink)}
.source-citation__thumbnail{display:block;width:100%;height:100%;object-fit:cover}
.source-citation__still--locked .source-citation__thumbnail{filter:blur(14px) brightness(.7)}
.source-citation__time{position:absolute;right:8px;bottom:8px;padding:1px 6px;border-radius:6px;background:color-mix(in srgb, var(--ink) 78%, transparent);color:var(--surface-base);font-size:12px;font-variant-numeric:tabular-nums}
.source-citation__play{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);text-decoration:none}
.source-citation__preview{display:block;width:100%;height:100%;border:0}
.source-citation__locked{display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:10px;background:color-mix(in srgb, var(--accent-primary) 8%, var(--surface-base))}
.source-citation__locked-title{font-size:16px}
.source-citation__actions,.source-citation__plans{display:flex;flex-wrap:wrap;gap:8px}
.source-citation__plans{flex-direction:column;align-items:stretch}
.source-citation__action{text-decoration:none}
.source-citation__preview-note{color:var(--words-secondary, var(--grey-strong));font-size:12px;font-weight:600}
.source-citation__label{color:var(--accent-primary);font-size:12px;font-weight:700}
.source-citation__title{font-size:16px;line-height:1.28}
.source-citation__excerpt{color:var(--words-secondary, var(--grey-strong))}
@media (max-width:640px){.source-citation__panel{position:fixed;left:16px;right:16px;top:auto;bottom:16px;transform:none;width:auto}}`;

/** The card's behaviour: one script for every marker on the page. */
export const CITED_PASSAGE_SCRIPT = `(()=>{
const me=document.currentScript;
const faces=${JSON.stringify(FACES)};
const path=(me&&me.dataset.citedPath)||'/target/cited-video';
const safe=(href)=>{
  if(typeof href!=='string'||!href)return null;
  const origin='https://same-site.invalid';
  try{
    if(href.startsWith('/')&&new URL(href,origin).origin===origin)return href;
    return new URL(href).protocol==='https:'?href:null;
  }catch{return null;}
};
const part=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=String(text);return n;};
const link=(cls,text,href,face)=>{const n=part('a',faces[face]+' '+cls,text);n.href=href;n.dataset.buttonFace=face==='secondary'?'secondary':'primary';return n;};
const clock=(s)=>Math.floor(s/60)+':'+String(Math.floor(s%60)).padStart(2,'0');
const asked=new Map();
const ask=(passage)=>{if(!asked.has(passage))asked.set(passage,fetch(path+'?'+new URLSearchParams({passage}),{credentials:'same-origin',headers:{accept:'application/json'}}).then((r)=>{if(!r.ok)throw new Error(String(r.status));return r.json();}).catch((e)=>{asked.delete(passage);throw e;}));return asked.get(passage);};
let open=null;
let count=0;
let closing;
let returningFocus=false;
const stopClose=()=>clearTimeout(closing);
const close=()=>{stopClose();if(!open)return;open.panel.remove();open.marker.setAttribute('aria-expanded','false');open=null;};
const leave=(host,marker,next)=>{
  if(!open||open.marker!==marker||open.pinned||host.contains(next))return;
  stopClose();
  closing=setTimeout(()=>{if(open?.marker===marker&&!open.pinned&&!host.contains(document.activeElement))close();},open.delay);
};
function draw(panel,answer){
const w=answer.words||{};
const full=answer.access==='full';
const media=full&&safe(answer.media)?answer.media:null;
const still=part('span','source-citation__still'+(full?'':' source-citation__still--locked'));
if(!full)still.dataset.locked='true';
if(safe(answer.still)){const img=part('img','source-citation__thumbnail');img.src=answer.still;img.alt='';img.loading='lazy';still.append(img);}
still.append(part('span','source-citation__time',clock(Number(answer.start_s)||0)));
if(media){const play=link('source-citation__play',w.play||'',media,'play');play.setAttribute('aria-label',(w.play||'')+': '+(answer.title||''));
play.addEventListener('click',(e)=>{if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();const box=part('span','source-citation__player');const video=part('video','source-citation__preview');video.setAttribute('aria-label',answer.title||'');video.src=media+'#t='+(Number(answer.media_start_s??answer.start_s)||0);video.controls=true;video.autoplay=true;video.playsInline=true;video.preload='auto';box.append(video);still.replaceWith(box);});
still.append(play);}
const parts=[still];
if(full){parts.push(part('span','source-citation__preview-note',w.full_note||''));}
else{const lock=part('span','source-citation__locked');lock.setAttribute('role','status');lock.append(part('strong','source-citation__locked-title',w.locked_title||''));
const acts=part('span','source-citation__actions');
if(safe(answer.sign_in))acts.append(link('source-citation__action',w.sign_in||'',answer.sign_in,'primary'));
if(safe(answer.sign_up))acts.append(link('source-citation__action',w.sign_up||'',answer.sign_up,'secondary'));
if(acts.childNodes.length)lock.append(acts);
const plans=(Array.isArray(answer.plans)?answer.plans:[]).filter((p)=>p&&safe(p.href));
if(plans.length){const box=part('span','source-citation__plans');box.append(part('span','source-citation__label',w.plans_title||''));for(const p of plans)box.append(link('source-citation__action',p.label+' \\u00b7 '+p.price_text,p.href,'secondary'));lock.append(box);}
parts.push(lock);}
if(answer.course)parts.push(part('span','source-citation__label',answer.course));
parts.push(part('strong','source-citation__title',answer.title||''));
if(answer.excerpt)parts.push(part('span','source-citation__excerpt','\\u201c'+answer.excerpt+'\\u201d'));
panel.replaceChildren(...parts);
}
function show(marker,pinned){
stopClose();
if(open&&open.marker===marker){if(pinned)open.pinned=true;return;}
close();
const panel=part('span','source-citation__panel');panel.id='source-citation-panel-'+(++count);panel.setAttribute('role','dialog');panel.setAttribute('aria-label',marker.textContent||'');
marker.parentElement.append(panel);marker.setAttribute('aria-expanded','true');marker.setAttribute('aria-controls',panel.id);
open={marker,panel,pinned:Boolean(pinned),delay:160};
ask(marker.dataset.passage).then((answer)=>{
  if(open?.panel!==panel)return;
  if(Number.isFinite(answer.close_delay_ms))open.delay=Math.max(0,answer.close_delay_ms);
  draw(panel,answer);
}).catch(()=>{});
}
for(const marker of document.querySelectorAll('a.source-citation__trigger[data-passage]')){
if(!marker.dataset.passage)continue;
const host=part('span','source-citation');host.dataset.sourceCitation='';marker.replaceWith(host);host.append(marker);
marker.setAttribute('aria-expanded','false');
host.addEventListener('mouseenter',()=>show(marker,false));
host.addEventListener('mouseleave',(event)=>leave(host,marker,event.relatedTarget));
host.addEventListener('focusin',()=>stopClose());
host.addEventListener('focusout',(event)=>leave(host,marker,event.relatedTarget));
marker.addEventListener('focus',()=>{if(!returningFocus)show(marker,false);});
marker.addEventListener('click',(e)=>{if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();if(open&&open.marker===marker&&open.pinned){close();return;}show(marker,true);});
}
document.addEventListener('keydown',(event)=>{
  if(event.key!=='Escape'||!open)return;
  const marker=open.marker;
  close();
  returningFocus=true;
  marker.focus();
  returningFocus=false;
});
document.addEventListener('click',(e)=>{if(open&&open.pinned&&!open.marker.parentElement.contains(e.target))close();});
})();`;
