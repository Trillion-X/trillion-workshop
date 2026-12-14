import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchChromium } from '../test-helpers/chromium.mjs';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
const { HOST_BUILD: out, HOST_TABS: tabs } = process.env;
test('owned screens open in arrangement tabs and restore query selection', {skip:!out || !tabs}, async t=>{
  const audio=process.env.PROMPT_AUDIO;
  const browser=await launchChromium({headless:true,args:audio?['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+audio]:[]});
  t.after(()=>browser.close());
  const page=await browser.newPage({hasTouch:true,viewport:{width:1190,height:760}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.stack?.slice(0,420)));
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,190))});
  await page.route('**/*',route=>{
    const {hostname,pathname:path}=new URL(route.request().url());
    if(audio&&['cdn.jsdelivr.net','ccoreilly.github.io'].includes(hostname))return route.continue();
    if(path.endsWith('/stages.css'))errors.push(path);
    if(path.startsWith('/api/auth/'))return route.fulfill({json:path.endsWith('/get-session')?{user:{id:'test',name:'Sample',email:'test@example.com',emailVerified:true}}:[]});
    if(path==='/_screens/video/stages.json')return route.fulfill({json:{changes:[],tasks:[],statuses:[],shows:[]}});
    if(path==='/_screens/video/home.json')return route.fulfill({json:{pieces:[{piece:'demo',name:'Example',head:'1f:'+'a'.repeat(64),stage:'working'}]}});
    if(path==='/_screens/video/script-lines.json')return route.fulfill({json:{prompts:[{id:'a',revision:'1',title:'Forehand',topic:'How to swing',segments:[{id:'hook',text:'Say THIS… Next: Another thing. (Spoken and on screen: note)',pause_seconds:1},{id:'story',text:'Ready now?',parent:'hook'}]},{lines:['123']}]}});
    if(path.startsWith('/_screens/video/'))return route.fulfill({contentType:path.endsWith('events')?'text/event-stream':path.endsWith('.css')?'text/css':'video/mp4',body:''});
    const file=join(out,path==='/'?'index.html':path);
    if(!existsSync(file)) {errors.push(path);return route.abort()}
    return route.fulfill({path:file});
  });
  const [one,two]=tabs.split(',');
  const root='https://workspace.example/';
  await page.goto(root+'?screen='+one);
  const shown=id=>(id===one ? page.locator('#home .tile:visible') : page.getByText('Sample',{exact:false})).first().waitFor({timeout:6000});
  try {
    await shown(one);
    assert.equal(await page.locator('iframe').count(),0);
    assert.equal(await page.locator('#home .tile').first().getAttribute('href'),'/?screen=review&piece=demo');
    await page.getByText(two,{exact:true}).first().click({timeout:4000});
    await shown(two.toLowerCase());

    await page.screenshot({path:join(out,'account.png')});
    assert.equal(page.url(),root+'?screen='+two.toLowerCase());
    await page.goBack();
    await shown(one);
    await page.reload();
    await shown(one);
    await page.goto(root+'?screen='+two.toLowerCase());
    await shown(two.toLowerCase());
    await page.setViewportSize({width:390,height:844});
    await page.reload();
    await shown(two.toLowerCase());
    await page.screenshot({path:join(out,'mobile.png')});
    await page.goto(root+'?screen=prompt');
    await page.locator('#prompt-words .now').first().waitFor({timeout:5000});
    assert.equal((await page.locator('#prompt-words p').first().innerText()).trim(),'Say THIS…');
    await page.emulateMedia({reducedMotion:'reduce'});
    const inspect=async name=>{
      const controls=await page.locator('#prompt :is(button,input,select,textarea):visible').evaluateAll(nodes=>
        nodes.map(n=>[n.id||n.innerText,n.offsetWidth,n.offsetHeight]));
      console.log(name,JSON.stringify(controls));
      await page.screenshot({path:join(out,name+'.png')});
      return controls;
    };
    const targets=await inspect('reader');
    await page.getByRole('button',{name:'Reading settings'}).tap();
    await page.locator('#options').waitFor();
    targets.push(...await inspect('options'));
    await page.getByRole('button',{name:'Mirror text',exact:true}).tap();
    await page.getByRole('button',{name:'Unmirror text',exact:true}).tap();
    await page.locator('#settings').tap();
    await page.locator('#prompt-words .section').first().tap();
    targets.push(...await inspect('editor'));
    await page.keyboard.press('Escape');
    assert.deepEqual(targets.filter(([,w,h])=>Math.min(w,h)<44),[]);
    await page.locator('#pace').click({timeout:2500});
    await page.waitForTimeout(510);
    assert.equal(await page.locator('#prompt-words .said').count(),1);
    await page.locator('#pace').click();
    await page.locator('#prompt-words .section').first().click();
    await page.locator('#cancel').click();
    assert.equal(await page.locator('#prompt details, #prompt input[type=checkbox]').count(),0);
    await page.locator('#restart').click();
    await page.setViewportSize({width:1440,height:900});
    await page.locator('#restart').focus();
    for(const id of ['speak','pace','settings']){
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('#'+id).evaluate(n=>n.matches(':focus-visible')),true,id);
    }
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#options').isVisible(),true);
    await page.keyboard.press('Enter');
    await page.screenshot({path:join(out,'desktop.png')});
    await page.setViewportSize({width:390,height:844});
    if(!audio)await page.addInitScript(()=>{
      navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('denied','NotAllowedError')};
    });
    await page.reload();
    await page.locator('#speak').click({timeout:4000});
    if(audio){
      await page.locator('#prompt-words .said').nth(1).waitFor({timeout:90000});
      assert.match(await page.locator('#notice').innerText(),/Pause/);
      await page.screenshot({path:join(out,'listening.png')});
      await page.locator('#speak').click();
    }else{
      await page.getByText(/Allow microphone access/).waitFor();
    }
    await page.locator('#settings').click();
    await page.locator('#size').fill('42');
    assert.equal(await page.locator('#prompt-words').evaluate(n=>getComputedStyle(n).fontSize),'42px');
    await page.locator('#settings').click();
    await page.locator('#prompt-words .section').last().click();
    await page.locator('#copy').fill('Are you READY?');
    await page.route('**/_screens/video/script-line',r=>{
      const data=r.request().postDataJSON();
      return r.fulfill({json:{revision:'2',segment:{...data,id:data.line}}});
    });
    await page.locator('#save').click();
    await page.getByText('Saved',{exact:true}).waitFor({timeout:3000});
    assert.equal((await page.locator('#prompt-words p').last().innerText()).trim(),'Are you READY?');
    await page.goto(root+'?screen=review&piece=demo');
    await page.locator('#retry-player:visible').waitFor({timeout:4500});
    await page.getByText('No changes yet.').waitFor({timeout:4500});
    await page.screenshot({path:join(out,'missing.png')});
    assert.equal(await page.locator('#play').isVisible(),false);
    await page.locator('[data-sidebar-activate][aria-label^="Teleprompter"]').first().tap({timeout:3500});
    await page.locator('#speak:visible').waitFor({timeout:3500});
    await page.route('**/api/auth/get-session',r=>r.fulfill({contentType:'application/json',body:'null'}));
    await page.route('**/sign-in?*',r=>r.fulfill({contentType:'text/html',body:'Sign in'}));
    await page.goto(root+'?screen='+one+'&piece=sample');
    await page.waitForURL('**/sign-in?*',{timeout:4000});
    assert.equal(new URL(page.url()).searchParams.get('next'),'/?screen='+one+'&piece=sample');
    assert.deepEqual(errors,[]);
  }finally{
    if(errors.length) console.error(errors.slice(0,5));
    if(errors.length) await page.screenshot({path:join(out,'failure.png')});
  }
});
test('hosted sign-in renders the Screen Look display face', {skip:!process.env.SIGN_IN_URL},async t=>{
  const browser=await launchChromium({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:844}});
  await page.goto(process.env.SIGN_IN_URL);
  await page.locator('h1').waitFor();
  await page.evaluate(()=>document.fonts.ready);
  const c=await page.context().newCDPSession(page);
  await c.send('DOM.enable');
  await c.send('CSS.enable');
  const {root}=await c.send('DOM.getDocument');
  const {nodeId}=await c.send('DOM.querySelector',{nodeId:root.nodeId,selector:'h1'});
  const {fonts}=await c.send('CSS.getPlatformFontsForNode',{nodeId});
  console.log(fonts);
  if(out)await page.screenshot({path:join(out,'signin.png')});
  assert.ok(fonts.some(f=>f.isCustomFont && /Recoleta/i.test(f.familyName) && f.glyphCount>0));
});
