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
    if(path.startsWith('/_screens/'))return route.fulfill({contentType:'text/html',body:'Screen fixture'});
    const file=join(out,path==='/'?'index.html':path);
    if(!existsSync(file)) {errors.push(path);return route.abort()}
    return route.fulfill({path:file});
  });
  const [one,two]=tabs.split(',');
  const root='https://workspace.example/';
  await page.goto(root+'?screen='+one);
  const shown=id=>(id===one ? page.locator('iframe:visible') : page.getByText('Sample',{exact:false})).first().waitFor({timeout:6000});
  try {
    await shown(one);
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
