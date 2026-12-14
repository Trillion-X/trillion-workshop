import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchChromium } from '../test-helpers/chromium.mjs';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
const { HOST_BUILD: out, HOST_TABS: tabs } = process.env;
test('owned screens open in arrangement tabs and restore query selection', {skip:!out || !tabs}, async t=>{
  const browser=await launchChromium({headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1190,height:760}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.stack?.slice(0,420)));
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,190))});
  await page.route('**/*',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.startsWith('/api/auth/'))return route.fulfill({json:path.endsWith('/get-session')?{user:{id:'test',name:'Sample',email:'test@example.com',emailVerified:true}}:[]});
    if(path==='/_screens/video/home.json')return route.fulfill({json:{pieces:[{piece:'demo',name:'Example',head:'main',stage:'working'}]}});
    if(path==='/_screens/video/prompts.json')return route.fulfill({json:{prompts:[{lines:['Say this']}]}});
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
    await page.getByText('Say this').first().waitFor({timeout:5000});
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
