import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchChromium } from '../test-helpers/chromium.mjs';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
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

test('a hosted account reads its records and opens the owner module in a pane', async t => {
  let gateway;
  const build = process.env.ACCOUNT_BUILD || mkdtempSync(join(import.meta.dirname, '.account-test-'));
  if (!process.env.ACCOUNT_BUILD) {
    t.after(() => rmSync(build, {recursive:true, force:true}));
    const {prepare} = await import('../tools/keep-a-caddy-front-door-on-a-computer/prepare-a-caddy-site.mjs');
    const source = {module:'tools/workspace-screens/web/examples/standalone-workspace/build.mjs',export:'accountPages'};
    const site = {
      site_file:'single-name-front-door', door_host:'workspace.example', request_max:'4MB', upload_max:'32MiB',
      grace_period:'150s', engine_paths:[], pools:{}, pages_root:build, workspace_root:build,
      routes:['tools/better-auth-official/on-a-computer/caddy-route-account-workspace.caddy'],
      workspace_assets:['/standalone-workspace.js','/standalone-workspace.css','/walkthroughs.json','/*.wasm','/fonts/*','/modules/*'],
      keep_existing_pages:true, made_pages:[source],
    };
    const unit = {unit:'caddy.service',user:'caddy',site};
    await assert.rejects(prepare({...unit, site:{...site,made_pages:[{...source,arguments:['host.ts']}]}}), /host overrides/);
    const {unit:{files:[config,...pages]}} = await prepare(unit);
    assert.ok(config.text.includes('/modules/*'));
    const published = new Set();
    for (const file of pages) {
      assert.ok(file.path.startsWith(build + '/'));
      assert.deepEqual(file.then, []);
      const path = file.path.slice(build.length);
      assert.ok(path === '/index.html' || site.workspace_assets.some(pattern =>
        pattern.endsWith('/*') ? path.startsWith(pattern.slice(0,-1)) :
        pattern === '/*.wasm' ? path.endsWith('.wasm') : path === pattern), path);
      published.add(path);
      mkdirSync(dirname(file.path),{recursive:true});
      writeFileSync(file.path, file.text, file.binary ? 'base64' : 'utf8');
    }
    assert.ok([...published].some(path => path.startsWith('/modules/') && path.endsWith('.js')));
    assert.ok([...published].some(path => path.endsWith('.wasm')));
    assert.ok(published.has('/fonts/Recoleta-Medium.woff2'));
    const {spawn,spawnSync} = await import('node:child_process');
    if (spawnSync('caddy',['version']).status === 0) {
      const {createServer} = await import('node:net');
      const free = createServer();
      await new Promise(resolve => free.listen(0,'127.0.0.1',resolve));
      gateway = 'http://127.0.0.1:' + free.address().port;
      await new Promise(resolve => free.close(resolve));
      const local = config.text.split('# Any Host that no block')[0]
        .replace('admin localhost:2019','admin off\n\tauto_https off')
        .replaceAll(site.door_host,gateway);
      const server = spawn('caddy',['run','--adapter','caddyfile','--config','-'],{stdio:['pipe','ignore','pipe']});
      t.after(() => server.kill());
      let errors = '';
      server.stderr.on('data', chunk => { errors += chunk; });
      server.stdin.end(local);
      for (let attempt = 0; ; attempt++) {
        try { if ((await fetch(gateway + '/healthz')).ok) break; } catch {}
        if (server.exitCode !== null || attempt >= 100) throw Error('Local gateway failed ' + errors.slice(-600));
        await new Promise(resolve => setTimeout(resolve,50));
      }
      for (let offset = 0; offset < pages.length; offset += 12) {
        await Promise.all(pages.slice(offset,offset+12).map(async file => {
          const path = file.path.slice(build.length);
          const response = await fetch(gateway + (path === '/index.html' ? '/' : path));
          assert.equal(response.status,200,path);
          const cache = response.headers.get('cache-control');
          if (path === '/index.html') assert.match(cache,/no-store/);
          else if (path.startsWith('/modules/')) assert.match(cache,/private, max-age=31536000, immutable/,path);
          else assert.equal(cache,'no-cache',path);
          const expected = Buffer.from(file.text, file.binary ? 'base64' : 'utf8');
          assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected),path);
        }));
      }
      t.diagnostic('Local gateway served ' + pages.length + ' matching files');
    }
  }
  const browser = await launchChromium({headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:390,height:844}});
  const calls = [], errors = [];
  let granted = true, loads = 0;
  let sawEarlyMount = false;
  let startupReads = 0;
  let videoAccess = ['video.review'];
  const videoReads = [];
  const key = crypto.randomUUID();
  const unknown = { id: 'tool:' + key, label: 'Specimens', pages:{package:key,folder:'show'}, screen: {
    kind: 'module', icon: 'Box', module: {file:'read.mjs'},
    requests:{save:{run:{input_schema:{properties:{choice:{}},required:['choice']}}}},
    surface:{ id:key, surface_id:key, route_paths:['/?tray=' + key],
      route_query_on_path:{specimen:'choice'}, surface_input:{mode:'view'} }
  } };
  const code = `export function mount(element,{answer, action}) {
    const button = document.createElement('button');
    button.textContent = answer.mode + ' ' + answer.choice;
    button.onclick = async () => {
      const saved = await action('save', {choice:answer.choice});
      button.textContent = 'Saved ' + saved.choice;
    };
    element.replaceChildren(button);
    return () => element.replaceChildren();
  }`;
  // A local test service. Each invocation reopens its database, independent of browser state.
  const {DatabaseSync} = await import('node:sqlite');
  const folder = mkdtempSync(join(import.meta.dirname,'.account-data-'));
  t.after(() => rmSync(folder,{recursive:true,force:true}));
  const run = input => {
    if (!granted) throw Error('No grant');
    const db = new DatabaseSync(join(folder,'test.db'));
    try {
      db.exec('create table if not exists choices (choice text)');
      if (input) db.prepare('insert into choices values (?)').run(input.choice);
      return {...db.prepare('select choice from choices order by rowid desc limit 1').get()};
    } finally { db.close(); }
  };
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0,200)); });
  const layout = 'screen-arrangement-layout-state';
  let savedLayout, restore = false, unconditionalLayoutWrite = false;
  const serve = async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    // Let the first open race the rule evaluator on a cold phone. The
    // layout selected by those rules must still receive the address.
    if (/\/formula_engine_bg-[^/]+\.wasm$/.test(pathname)) {
      await new Promise(resolve => setTimeout(resolve, 650));
    }
    if (pathname.startsWith('/api/auth/')) return route.fulfill({json:pathname.endsWith('get-session')
      ? {user:{id:'test',name:'Sample Account',email:'test@example.com',emailVerified:true}} : []});
    if (pathname.startsWith('/_screens/video/')) {
      videoReads.push(pathname);
      if (pathname.endsWith('/access.json')) return route.fulfill({json:{access_refs:videoAccess}});
      if (pathname.endsWith('/home.json')) return route.fulfill({json:{pieces:[{piece:'demo',name:'A test edit',head:'1f:'+'a'.repeat(64),stage:'working'}]}});
      if (pathname.endsWith('/script-lines.json')) return route.fulfill({json:{prompts:[{id:'a',revision:'1',title:'Forehand',segments:[{id:'hook',text:'Say THIS…'}]}]}});
      if (pathname.endsWith('/tile.mp4') || pathname.endsWith('/still.jpg')) return route.fulfill({status:204});
      if (pathname.endsWith('/home-events')) return route.fulfill({contentType:'text/event-stream',body:''});
      errors.push(pathname);
      return route.fulfill({status:404,body:''});
    }
    if (pathname === '/pages/' + unknown.id + '/read.mjs') {
      loads++;
      return route.fulfill({contentType:'text/javascript', body:code});
    }
    if (pathname === '/choice') return route.fulfill({json:run(request.method() === 'POST' ? request.postDataJSON() : undefined)});
    if (pathname === '/alone') return route.fulfill({contentType:'text/html',body:'<!doctype html><title>Standalone</title>'});
    if (pathname === '/load-screen.mjs') return route.fulfill({path:join(import.meta.dirname,'../tools/screens/show/load-screen.mjs')});
    if (pathname === '/mcp') {
      const {id,params:{arguments:call}} = request.postDataJSON();
      calls.push(call);
      if (call.input?.input?.sql?.includes('select label, value') && call.input.input.params[0].includes(layout)) {
        startupReads++;
        await new Promise(resolve => setTimeout(resolve,350));
        if (await request.frame().page().locator('[data-screen-arrangement-root]').count()) sawEarlyMount = true;
      }
      const statement = call.input?.input;
      let rows = [];
      if (statement?.sql?.includes('with edits as')) {
        const [labels, values, , , replace] = statement.params;
        rows = labels.map((label, i) => {
          if (label.startsWith(layout) && replace[i]) unconditionalLayoutWrite = true;
          if (label.startsWith(layout) && values[i].includes(key)) savedLayout = {label,value:values[i]};
          return {label, applied:true};
        });
      } else if (statement?.sql?.includes('select label, value')) {
        if (statement.params[0].some(label => label.startsWith(layout + '~'))) {
          await new Promise(resolve => setTimeout(resolve,500));
        }
        if (restore && statement.params[0].includes(savedLayout.label)) rows = [savedLayout];
      }
      const structuredContent = call.method === 'tools:list'
        ? granted && call.input.tool === unknown.id ? unknown : call.input.after ? {tools:granted ? [unknown] : []} : {tools:[], next:'another'}
        : call.method === 'secrets:names' ? {names:[]} :
        call.input.tool === unknown.id && granted ? {tool:unknown.id,exit_code:0,result:run(call.input.input)} :
        {tool:call.input.tool, exit_code:0, result:{rows}};
      return route.fulfill({json:{jsonrpc:'2.0',id,result:{structuredContent}}});
    }
    if (gateway) return route.continue();
    const file = join(build, pathname === '/' ? 'index.html' : pathname);
    if (existsSync(file)) return route.fulfill({path:file});
    errors.push(pathname);
    return route.fulfill({status:404, body:''});
  };
  await page.route('**/*', serve);
  const origin = gateway ?? 'https://workspace.example';
  await page.addInitScript(() => {
    window.opensSeen = {asked:0, taken:0};
    window.addEventListener('application/x-placeable-surface+json', e => {
      window.opensSeen.asked++;
      setTimeout(() => { if(e.defaultPrevented) window.opensSeen.taken++; });
    });
  });
  await page.goto(origin + '/?screen=account');
  try {
    await page.getByText('Sample Account',{exact:false}).first().waitFor({timeout:8000});
    await page.goto(origin + '/?screen=prompt');
    await page.getByText('This screen isn’t available in this workspace.').waitFor({timeout:8000});
    assert.equal(videoReads.some(path => path.endsWith('script-lines.json')),false);
    await page.goto(origin + '/?screen=review');
    await page.locator('#home .tile:visible').first().waitFor({timeout:8000});
    assert.equal(await page.locator('#home .tile').first().getAttribute('href'),'/?screen=review&piece=demo');
    videoAccess = ['video.review','video.prompt'];
    await page.goto(origin + '/?screen=prompt');
    await page.locator('#prompt-words .now').first().waitFor({timeout:8000});
    assert.equal((await page.locator('#prompt-words p').first().innerText()).trim(),'Say THIS…');
    assert.equal(videoReads.filter(path => path.endsWith('/access.json')).length,4);
    await page.goto(origin + '/?tray=' + key + '&specimen=ice%20water&mode=edit');
    await page.getByText('view ice water',{exact:true}).first().waitFor({timeout:8000});
    await page.getByRole('button',{name:'view ice water'}).click({timeout:3000});
    await page.getByText('Saved ice water').waitFor({timeout:3000});
    assert.deepEqual(run(), {choice:'ice water'});
    assert.equal(calls.filter(c => c.method === 'tools:run' && c.input.tool === unknown.id).length, 1);
    for (let attempt = 0; !savedLayout && attempt < 50; attempt++) await new Promise(resolve => setTimeout(resolve,100));
    assert.ok(savedLayout, 'the account received the window layout including the newly offered screen');
    await page.goto(origin + '/alone');
    const openIndependent = () => page.evaluate(async tool => {
      const saved = await (await fetch('/choice')).json();
      const {loadScreen} = await import('/load-screen.mjs');
      await loadScreen({tool,element:document.body,address:'/pages/'+tool+'/read.mjs',
        answer:{mode:'view',...saved},action:async (name,input) => {
          if (name !== 'save') throw Error('Unexpected action');
          return (await fetch('/choice',{method:'POST',body:JSON.stringify(input)})).json();
        }});
    },unknown.id);
    await openIndependent();
    await page.getByRole('button',{name:'view ice water'}).click({timeout:3000});
    await page.getByText('Saved ice water').waitFor({timeout:3000});
    await page.reload();
    await openIndependent();
    await page.getByRole('button',{name:'view ice water'}).waitFor({timeout:3000});
    assert.ok(calls.some(call => call.method === 'tools:list' && call.input.after === 'another'));
    assert.equal(loads, 3);
    await page.goto(origin + '/?tray=' + key + '&tray=other');
    await page.getByText('This screen isn’t available in this workspace.').waitFor({timeout:8000});
    assert.equal(loads, 3);
    unknown.screen.surface.required_access_refs = ['private:' + key];
    await page.goto(origin + '/?tray=' + key + '&specimen=ice%20water&access_refs=private:' + key);
    await page.getByText('This screen isn’t available in this workspace.').waitFor({timeout:8000});
    assert.equal(loads, 3);
    delete unknown.screen.surface.required_access_refs;
    granted = false;
    await page.goto(origin + '/?tray=' + key + '&specimen=ice%20water');
    await page.getByText('This screen isn’t available in this workspace.').waitFor({timeout:8000});
    assert.equal(loads, 3);
    assert.equal(await page.getByText('view ice water',{exact:true}).count(), 0);
    restore = true;
    granted = true;
    const fresh = await browser.newPage({viewport:{width:390,height:844}});
    await fresh.route('**/*', serve);
    await fresh.goto(origin + '/');
    await fresh.getByText('view ice water',{exact:true}).first().waitFor({timeout:8000});
    await fresh.close();
    assert.equal(unconditionalLayoutWrite, false, 'a stale phone must not overwrite the other window');
    assert.ok(startupReads > 0);
    assert.equal(sawEarlyMount, false, 'restore saved records before mounting a routed screen');
    assert.ok(calls.some(call => call.method === 'secrets:names'));
    assert.ok(calls.some(call => call.input?.input?.sql?.includes('workspace_records')));
    assert.deepEqual(errors,[]);
  } catch (error) {
    console.error(errors.slice(0,4), {startupReads, sawEarlyMount, loads, videoReads,
      layoutCalls:calls.filter(c=>c.input?.input?.params?.[0]?.some?.(name=>String(name).startsWith(layout))).length},
      await page.evaluate(()=>({roots:document.querySelectorAll('[data-screen-arrangement-root]').length,
        opens:window.opensSeen, text:document.body.innerText.slice(0,400),
        shadow:Array.from(document.querySelectorAll('*')).filter(e=>e.shadowRoot).map(e=>e.tagName).slice(0,10)})));
    throw error;
  }
});
