// The runner in a real browser, inside a stand-in AI app that speaks MCP Apps the way Claude and ChatGPT do: the page
// in an opaque-origin frame (sandbox="allow-scripts"), the AI's arguments sent while typed and then whole, the tool's
// result, and the page's tools/call answered by a stand-in door.
import { tempFolder } from '../../../../../test-helpers/temp-folder.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { launchChromium } from '../../../../../test-helpers/chromium.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const folder = tempFolder(join(tmpdir(), 'screen-runner-'));
const wordsFile = join(folder, 'words.json');
const pageFile = join(folder, 'screen.html');

function page(words) {
  writeFileSync(wordsFile, JSON.stringify(words));
  execFileSync(process.execPath, [join(here, '..', 'make-screen-document.mjs'), wordsFile, pageFile]);
  return readFileSync(pageFile, 'utf8');
}

// The stand-in app: frames the page, answers its handshake, and answers each tools/call with `door(args)`.
const appHtml = `<!doctype html><body><iframe id="f" sandbox="allow-scripts" style="width:600px;height:400px"></iframe><script>
window.calls = [];
const f = document.getElementById('f');
window.addEventListener('message', async event => {
  const m = event.data; if (!m || m.jsonrpc !== '2.0') return;
  const reply = result => f.contentWindow.postMessage({ jsonrpc: '2.0', id: m.id, result }, '*');
  if (m.method) (window.heard ??= []).push(m);
  if (m.method === 'ui/initialize') reply({ protocolVersion: '2026-01-26', hostContext: { displayMode: 'inline', theme: 'dark', availableDisplayModes: ['inline', 'fullscreen'] } });
  if (m.method === 'ui/request-display-mode') reply({ mode: m.params.mode });
  if (m.method === 'ui/message') { if (Array.isArray(m.params?.content)) reply({}); else f.contentWindow.postMessage({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid MCP message params' } }, '*'); }
  if (m.method === 'tools/call') { window.calls.push(m.params); reply(await window.door(m.params)); }
});
window.say = (method, params) => f.contentWindow.postMessage({ jsonrpc: '2.0', method, params }, '*');
window.load = html => new Promise(done => { f.onload = done; f.srcdoc = html; });
</script></body>`;

async function app(browser, words, door) {
  const tab = await browser.newPage();
  const errors = [];
  tab.on('pageerror', error => errors.push(error.message));
  await tab.setContent(appHtml);
  await tab.exposeFunction('doorAnswer', door ?? (() => ({ structuredContent: { ok: true }, content: [] })));
  await tab.evaluate(() => { window.door = params => window.doorAnswer(params); });
  await tab.evaluate(html => window.load(html), page(words));
  await tab.waitForTimeout(100);
  const frame = () => tab.frames().find(one => one !== tab.mainFrame());
  return { tab, frame, errors, heard: () => tab.evaluate(() => window.heard ?? []), say: (method, params) => tab.evaluate(([m, p]) => window.say(m, p), [method, params]), calls: () => tab.evaluate(() => window.calls) };
}

const words = { order: ['kept'], kept: { method: 'tools:run', input: { sql: 'select code', params: ['{for_operation}'] }, code_at: '/rows' }, mine: ['ai:chat'] };
const screen = '<h1 id="t">Three dinners</h1><button id="b">Pick</button><p id="a"></p><script>door.onAnswer(a => { document.getElementById("a").textContent = a.dinners.join(", "); }); document.getElementById("b").onclick = () => door.run("records:read", { id: "dinner:1" }).then(r => { document.getElementById("a").textContent = "picked " + r.id; });</script>';
const callArgs = { method: 'records:list', request_key: 'k', input: {} };
const RUN = 'do_one_thing_in_my_account';

test('code paints while it is typed, runs once whole, and its press runs through the door as the person', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, words, params => ({ structuredContent: { id: params.arguments.input.id }, content: [] }));
    await one.say('ui/notifications/tool-input-partial', { arguments: { ...callArgs, screen: screen.slice(0, 30) } });
    await one.tab.waitForTimeout(100);
    assert.equal(await one.frame().textContent('#t'), 'Three dinners', 'the first typed bytes are already on the screen');
    await one.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen } });
    await one.say('ui/notifications/tool-result', { structuredContent: { dinners: ['soup', 'rice', 'tacos'] }, content: [] });
    await one.tab.waitForTimeout(150);
    assert.equal(await one.frame().textContent('#a'), 'soup, rice, tacos', 'the script ran and heard the answer');
    await one.frame().click('#b');
    await one.tab.waitForTimeout(150);
    assert.equal(await one.frame().textContent('#a'), 'picked dinner:1', 'the press drew the door\'s answer');
    const run = (await one.calls()).find(call => call.arguments.method === 'records:read');
    assert.equal(run.name, RUN);
    assert.match(run.arguments.request_key, /^[0-9a-f]{32}$/);
    assert.equal(await one.frame().evaluate(() => document.documentElement.style.colorScheme), 'dark', 'the page follows the app\'s dark theme');
    assert.deepEqual(one.errors, []);
  } finally { await browser.close(); }
});

test('a request of the page\'s own that the app refuses is said on the screen, never dropped', async () => {
  const browser = await launchChromium();
  try {
    const keepWords = { ...words, keep: { method: 'tools:run', input: { sql: 'insert', params: ['{id}'] } } };
    const refused = await app(browser, keepWords, () => ({ isError: true, content: [{ type: 'text', text: 'The person has not allowed this.' }] }));
    await refused.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: '<p id="s">shown</p>' } });
    await refused.say('ui/notifications/tool-result', { structuredContent: {}, content: [] });
    await refused.tab.waitForTimeout(200);
    assert.equal(await refused.frame().textContent('#s'), 'shown');
    assert.match(await refused.frame().textContent('body'), /This screen was not kept: The person has not allowed this\./);
  } finally { await browser.close(); }
});

test('a run the door refuses is said on the screen and still rejects to the code, and names only its method', async () => {
  const browser = await launchChromium();
  try {
    const refused = await app(browser, words, () => ({ isError: true, content: [{ type: 'text', text: 'No owner here answers this.' }] }));
    const code = '<button id="b">Load</button><p id="n">waiting</p><script>document.getElementById("b").onclick = () => door.run("tools:list", {}).catch(() => { document.getElementById("n").textContent = "handled"; });</script>';
    await refused.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: code } });
    await refused.tab.waitForTimeout(150);
    await refused.frame().click('#b');
    await refused.tab.waitForTimeout(150);
    assert.match(await refused.frame().textContent('body'), /This did not work: No owner here answers this\./);
    assert.equal(await refused.frame().textContent('#n'), 'handled', 'the code still hears the refusal');
    const sent = (await refused.calls()).find(call => call.arguments.method === 'tools:list');
    assert.deepEqual(Object.keys(sent.arguments).sort(), ['input', 'method', 'request_key'], 'a call names its method, never an address');
  } finally { await browser.close(); }
});

test('a call with no code opens the kept screen; with none kept, the answer is drawn as the shared view, never JSON', async () => {
  const browser = await launchChromium();
  try {
    const kept = await app(browser, words, params => params.arguments.input.sql ? { structuredContent: { rows: [{ code: '<p id="k">kept one</p>', made_by: 'ai:chat' }] }, content: [] } : { structuredContent: {}, content: [] });
    await kept.say('ui/notifications/tool-input', { arguments: callArgs });
    await kept.say('ui/notifications/tool-result', { structuredContent: { dinners: [] }, content: [{ type: 'text', text: 'no dinners' }] });
    await kept.tab.waitForTimeout(200);
    assert.equal(await kept.frame().textContent('#k'), 'kept one');
    assert.deepEqual((await kept.calls())[0].arguments.input.params, ['records:list'], 'asked for the screen kept for this operation');
    const none = await app(browser, words, () => ({ structuredContent: { rows: [] }, content: [] }));
    await none.say('ui/notifications/tool-input', { arguments: callArgs });
    await none.say('ui/notifications/tool-result', { structuredContent: { dinners: [] }, content: [{ type: 'text', text: 'no dinners' }] });
    await none.tab.waitForTimeout(200);
    const drawn = await none.frame().textContent('#screen');
    assert.equal(drawn, 'Nothing came back.', 'an answer with nothing in it is the shared empty state');
  } finally { await browser.close(); }
});

const sharedScreen = '<button id="read">Read dinner</button><p id="result"></p><script>document.getElementById("read").onclick = async () => { const reply = await door.run("records:read", { id: "dinner:1", fields: ["name"] }); document.getElementById("result").textContent = reply.name; };</script>';
const reads = async app => (await app.calls()).filter(call => call.arguments.method === 'records:read');

test('shared HTML paints inert prefixes and runs its inline head and body scripts once when whole', async () => {
  const browser = await launchChromium();
  try {
    const shared = await app(browser, { ...words, chat_maker: 'shared:chat' });
    const prefix = '<!doctype html><html><head><script>window.dinnerLabel = "Rice";</script></head><body><p id="preview">First part</p>';
    const child = shared.frame().frameLocator('#screen iframe').frameLocator('iframe#screen');
    await shared.say('ui/notifications/tool-input-partial', { arguments: { ...callArgs, screen: prefix } });
    await child.getByText('First part', { exact: true }).waitFor();
    assert.equal(await child.locator('#preview').evaluate(node => node.ownerDocument.defaultView.dinnerLabel), undefined);
    await shared.say('ui/notifications/tool-input-partial', { arguments: { ...callArgs, screen: prefix + '<p id="second">Still typing</p>' } });
    await child.getByText('Still typing', { exact: true }).waitFor();
    const full = prefix + '<p id="result"></p><script>document.getElementById("result").textContent += window.dinnerLabel;</script></body></html>';
    await shared.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: full } });
    await child.getByText('Rice', { exact: true }).waitFor();
    await shared.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: full } });
    assert.equal(await child.locator('#result').textContent(), 'Rice');
    assert.deepEqual(shared.errors, []);
  } finally { await browser.close(); }
});

async function openShared(browser, ownerWords = words) {
  const shared = await app(browser, ownerWords, params => params.arguments.input.sql
    ? { structuredContent: { rows: [{ code: sharedScreen, made_by: 'shared:someone' }] }, content: [] }
    : { structuredContent: { name: 'Rice' }, content: [] });
  await shared.say('ui/notifications/tool-input', { arguments: callArgs });
  await shared.say('ui/notifications/tool-result', { structuredContent: {}, content: [] });
  const runner = shared.frame();
  const child = runner.frameLocator('#screen iframe').frameLocator('iframe#screen');
  await child.getByRole('button', { name: 'Read dinner' }).click();
  const approval = runner.getByRole('button', { name: 'Allow', exact: true });
  await approval.waitFor();
  return { shared, runner, child, approval };
}

test('shared content needs consent from its host for the exact read and receives the result', async () => {
  const browser = await launchChromium();
  try {
    const { shared, runner, child, approval } = await openShared(browser, { ...words, css: ':root{--bg-primary:rgb(1, 2, 3)}' });
    assert.deepEqual(await reads(shared), []);
    assert.equal(await child.getByRole('button', { name: 'Allow', exact: true }).count(), 0);
    assert.equal(await child.locator('body').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(1, 2, 3)');
    assert.ok((await runner.textContent('body')).includes('This screen wants to run records:read {"id":"dinner:1","fields":["name"]}.'));
    await approval.click();
    await child.getByText('Rice', { exact: true }).waitFor();
    const [call, extra] = await reads(shared);
    assert.equal(extra, undefined);
    assert.equal(call.name, RUN);
    assert.deepEqual(call.arguments.input, { id: 'dinner:1', fields: ['name'] });
    assert.match(call.arguments.request_key, /^[0-9a-f]{32}$/);
    assert.equal(await approval.count(), 0);
    assert.deepEqual(shared.errors, []);
  } finally { await browser.close(); }
});

test('replacing a shared screen cancels its pending read and an owned screen still paints directly', async () => {
  const browser = await launchChromium();
  try {
    const { shared, runner, approval } = await openShared(browser);
    await shared.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: '<p id="replacement">New screen</p>' } });
    await runner.locator('#replacement').waitFor();
    await approval.waitFor({ state: 'detached' });
    assert.equal(await runner.locator('#screen iframe').count(), 0);
    assert.deepEqual(await reads(shared), []);
  } finally { await browser.close(); }
});

test('a thrown script says so with a fix', async () => {
  const browser = await launchChromium();
  try {
    const broken = await app(browser, words);
    await broken.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: '<script>nothere()</script>' } });
    await broken.tab.waitForTimeout(150);
    assert.match(await broken.frame().textContent('body'), /nothere is not defined/);
    assert.equal(await broken.frame().textContent('button'), 'Fix');
  } finally { await browser.close(); }
});

test('a show tool\'s call hands the screen the answer it carries, and the page wears the owner\'s look', async () => {
  const browser = await launchChromium();
  try {
    const shown = await app(browser, { ...words, css: ':root{--bg-primary:rgb(1, 2, 3)}' });
    await shown.say('ui/notifications/tool-input', { arguments: { method: 'tools:list', answer: { tools: ['a', 'b'] }, screen: '<p id="n"></p><script>door.onAnswer(a => { document.getElementById("n").textContent = a.tools.length; });</script>' } });
    await shown.say('ui/notifications/tool-result', { content: [{ type: 'text', text: 'Shown to the person.' }] });
    await shown.tab.waitForTimeout(200);
    assert.equal(await shown.frame().textContent('#n'), '2', 'the answer came with the call');
    assert.equal(await shown.frame().evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(1, 2, 3)');
  } finally { await browser.close(); }
});

test('in an app that holds the call before the page starts (ChatGPT: window.openai), the screen still paints', async () => {
  const browser = await launchChromium();
  try {
    const tab = await browser.newPage();
    const errors = [];
    tab.on('pageerror', error => errors.push(error.message));
    const html = page(words).replace('<head>', `<head><script>window.openai = { toolInput: { method: 'tools:list', answer: { n: 2 }, screen: '<p id="n"></p><script>door.onAnswer(a => { document.getElementById("n").textContent = a.n; });<\\/script>' }, toolOutput: null };</script>`);
    const file = join(folder, 'held.html');
    writeFileSync(file, html);
    await tab.goto(`file://${file}`);
    await tab.waitForTimeout(300);
    assert.deepEqual(errors, []);
    assert.equal(await tab.textContent('#n'), '2', 'painted from what the app held before the page started');
  } finally { await browser.close(); }
});

test('a show tool\'s answer is kept when ChatGPT hands its one-line result as the output', async () => {
  const browser = await launchChromium();
  try {
    const tab = await browser.newPage();
    const html = page(words).replace('<head>', `<head><script>window.openai = { toolInput: { answer: { tools: ['a', 'b', 'c'] }, screen: '<p id="n"></p><script>door.onAnswer(a => { document.getElementById("n").textContent = a.tools.length; });<\\/script>' }, toolOutput: { text: 'Shown to the person.' } };</script>`);
    const file = join(folder, 'shown.html');
    writeFileSync(file, html);
    await tab.goto(`file://${file}`);
    await tab.waitForTimeout(300);
    assert.equal(await tab.textContent('#n'), '3', 'the answer the call carried, not the result\'s words');
  } finally { await browser.close(); }
});

test('a screen taller than its frame scrolls inside it, tells its whole height on each change, and offers to be seen whole', async () => {
  const browser = await launchChromium();
  try {
    const tall = await app(browser, words);
    const rows = '<div id="rows"></div><script>const r = document.getElementById("rows"); for (let i = 0; i < 5; i++) r.insertAdjacentHTML("beforeend", "<p style=\\"height:100px;margin:0\\">row</p>"); setTimeout(() => { for (let i = 0; i < 20; i++) r.insertAdjacentHTML("beforeend", "<p style=\\"height:100px;margin:0\\">later</p>"); }, 200);</script>';
    await tall.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: rows } });
    await tall.tab.waitForTimeout(600);
    const heights = (await tall.heard()).filter(m => m.method === 'ui/notifications/size-changed').map(m => m.params.height);
    assert.ok(Math.max(...heights) >= 2500, `the whole height is told after the screen grew by itself: ${heights}`);
    const box = await tall.frame().evaluate(() => { const h = document.getElementById('screen'); return { client: h.clientHeight, scroll: h.scrollHeight }; });
    assert.ok(box.client <= 400 && box.scroll >= 2500, `the screen scrolls inside the 400px frame: ${JSON.stringify(box)}`);
    await tall.tab.evaluate(() => { document.getElementById('f').style.height = '3200px'; });
    await tall.tab.waitForTimeout(200);
    assert.equal(await tall.frame().locator('text=See all').count(), 0, 'once the frame holds all of it, the press goes');
    await tall.tab.evaluate(() => { document.getElementById('f').style.height = '400px'; });
    await tall.tab.waitForTimeout(200);
    await tall.frame().click('text=See all');
    await tall.tab.waitForTimeout(100);
    assert.ok((await tall.heard()).some(m => m.method === 'ui/request-display-mode' && m.params.mode === 'fullscreen'), 'the press asked to be shown whole');
  } finally { await browser.close(); }
});

test('a press on the screen is said in the conversation as the person, so the AI hears what was picked', async () => {
  const browser = await launchChromium();
  try {
    const picked = await app(browser, words);
    await picked.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: '<button id="b">Find decisions</button><script>document.getElementById("b").onclick = () => door.tell("I picked: Find decisions");</script>' } });
    await picked.tab.waitForTimeout(150);
    await picked.frame().click('#b');
    await picked.tab.waitForTimeout(150);
    const told = (await picked.heard()).filter(m => m.method === 'ui/message');
    assert.deepEqual(told.map(m => m.params), [{ role: 'user', content: [{ type: 'text', text: 'I picked: Find decisions' }] }]);
  } finally { await browser.close(); }
});

test('opened as a page, the answer in the address fragment is drawn as the shared view', async () => {
  const browser = await launchChromium();
  try {
    const html = page({ ...words, fragment_answer: 'v' });
    const tab = await browser.newPage();
    const file = join(folder, 'as-page.html');
    writeFileSync(file, html);
    const answer = Buffer.from(JSON.stringify({ dinners: ['soup'] })).toString('base64url');
    await tab.goto(`file://${file}#v=${answer}`);
    await tab.waitForTimeout(200);
    assert.match(await tab.textContent('#screen'), /soup/);
    assert.doesNotMatch(await tab.textContent('#screen'), /[{}"]/);
  } finally { await browser.close(); }
});

// A tool's own screen, found through the door's one tool. The words say the rest: the method that runs a tool, where its id
// is in the call, the door's requests that list a tool's pages and read one, and the entry file.
const toolWords = {
  ...words,
  order: ['kept', 'tool_screen'],
  tool_screen: {
    method: 'tools:run', tool_at: '/input/tool', pages_at: '/pages', entry: 'index.html', made_by: 'tool:page',
    list: { method: 'tools:list', input: { tool: '{tool}' } },
    page: { method: 'tools:page', input: { tool: '{tool}', path: '{path}' } },
  },
};
const toolScreen = '<h1 id="t">Invoices</h1><p id="who"></p><p id="sum"></p><script>document.getElementById("who").textContent = door.input.tool + ":" + door.input.input.month; door.onAnswer(a => { document.getElementById("sum").textContent = "total " + a.total; });</script>';
const toolCall = tool => ({ method: 'tools:run', request_key: 'k', input: { tool, input: { month: 'nov' } } });
const pageAnswer = (html, blake3Of = html) => ({
  tool: 'stand-in', path: 'index.html', content_type: 'text/html; charset=utf-8', total: Buffer.byteLength(html),
  blake3: bytesToHex(blake3(new TextEncoder().encode(blake3Of))), base64: Buffer.from(html).toString('base64'),
});
// The stand-in door: the tool ids are the test's own; the runner knows none of them.
const toolDoor = served => params => {
  const { method, input } = params.arguments;
  if (method === 'tools:list') return { structuredContent: input.tool in served ? { id: input.tool, pages: { package: 'p', folder: 'show' } } : { id: input.tool }, content: [] };
  if (method === 'tools:page') return { structuredContent: served[input.tool], content: [] };
  return { structuredContent: {}, content: [] };
};
const result = { structuredContent: { total: 42 }, content: [{ type: 'text', text: 'ran fine' }] };

test('a tool that declares a screen: its entry is read through the door, checked, and mounted with the call input and result', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, toolWords, toolDoor({ 'with-screen': pageAnswer(toolScreen) }));
    await one.say('ui/notifications/tool-input', { arguments: toolCall('with-screen') });
    await one.say('ui/notifications/tool-result', result);
    const child = one.frame().frameLocator('#screen iframe').frameLocator('iframe#screen');
    await child.getByText('Invoices', { exact: true }).waitFor();
    await child.getByText('total 42', { exact: true }).waitFor();
    assert.equal(await child.locator('#who').textContent(), 'with-screen:nov', 'the screen is given the call\'s input');
    const asked = (await one.calls()).map(call => [call.arguments.method, call.arguments.input]);
    assert.deepEqual(asked.filter(([method]) => method !== 'tools:run'), [['tools:list', { tool: 'with-screen' }], ['tools:page', { tool: 'with-screen', path: 'index.html' }]]);
    assert.deepEqual(asked.filter(([method]) => method === 'tools:run'), [['tools:run', { sql: 'select code', params: ['tools:run with-screen'] }]], 'the kept screen was asked first, and none was kept');
    assert.ok(!(await one.frame().textContent('body')).includes('ran fine'), 'the result is drawn by the tool\'s screen, not as text');
    assert.deepEqual(one.errors, []);
  } finally { await browser.close(); }
});

test('a tool with no screen: the page asks once and draws the result as the shared view', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, toolWords, toolDoor({}));
    await one.say('ui/notifications/tool-input', { arguments: toolCall('plain-tool') });
    await one.say('ui/notifications/tool-input', { arguments: toolCall('plain-tool') });
    await one.say('ui/notifications/tool-result', result);
    await one.tab.waitForTimeout(250);
    assert.match(await one.frame().textContent('#screen'), /Total\s*42/);
    assert.deepEqual((await one.calls()).map(call => call.arguments.method).filter(method => method !== 'tools:run'), ['tools:list'], 'one look for the tool, and no page read (the kept-screen lookup is the page\'s own fallback)');
    assert.deepEqual(one.errors, []);
  } finally { await browser.close(); }
});

test('a screen whose bytes do not match the door\'s BLAKE3 is refused and said, and the result is drawn as the shared view', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, toolWords, toolDoor({ 'tampered': pageAnswer(toolScreen, '<h1>Other bytes</h1>') }));
    await one.say('ui/notifications/tool-input', { arguments: toolCall('tampered') });
    await one.say('ui/notifications/tool-result', result);
    await one.tab.waitForTimeout(250);
    const shown = await one.frame().textContent('body');
    assert.match(shown, /did not match/);
    assert.match(shown, /Total\s*42/);
    assert.equal(await one.frame().locator('#screen iframe').count(), 0, 'nothing of the refused page was mounted');
    assert.deepEqual(one.errors, []);
  } finally { await browser.close(); }
});

test('a screen kept for the operation is mounted before the tool\'s own screen', async () => {
  const browser = await launchChromium();
  try {
    const served = toolDoor({ 'with-screen': pageAnswer(toolScreen) });
    const one = await app(browser, toolWords, params => params.arguments.input.sql
      ? { structuredContent: { rows: [{ code: '<p id="k">kept for this tool</p>', made_by: 'ai:chat' }] }, content: [] }
      : served(params));
    await one.say('ui/notifications/tool-input', { arguments: toolCall('with-screen') });
    await one.say('ui/notifications/tool-result', result);
    await one.frame().locator('#k').waitFor();
    assert.equal(await one.frame().textContent('#k'), 'kept for this tool');
    assert.equal(await one.frame().locator('#screen iframe').count(), 0, 'the tool\'s own screen was not mounted');
    assert.deepEqual(one.errors, []);
  } finally { await browser.close(); }
});

test('an answer no screen came for: a list is drawn as rows with their labels, and a read-only press pages it', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, words, () => ({ structuredContent: { rows: [] }, content: [] }));
    const tools = Array.from({ length: 9 }, (_, at) => ({ id: `tool:t${at}`, label: `Tool number ${at}`, job: `Does job ${at}, a sentence long enough that the rows are a list of cards and not a table`, runs_here: at % 2 === 0, score: at }));
    await one.say('ui/notifications/tool-input', { arguments: { method: 'tools:list', request_key: 'k', input: { words: 'jobs' } } });
    await one.say('ui/notifications/tool-result', { structuredContent: { more: 3, next: null, tools }, content: [{ type: 'text', text: JSON.stringify({ tools }) }] });
    const screen = one.frame().locator('#screen');
    await screen.getByText('Tool number 0', { exact: true }).waitFor();
    const first = await screen.textContent();
    assert.match(first, /Does job 0/, 'each row shows its words');
    assert.doesNotMatch(first, /Tool number 6/, 'a long list shows its first page');
    assert.doesNotMatch(first, /[{}"]|tool:t0/, 'no JSON and no ids are shown');
    await screen.getByRole('button', { name: 'Next' }).click();
    await screen.getByText('Tool number 6', { exact: true }).waitFor();
    assert.doesNotMatch(await screen.textContent(), /Tool number 0\b/, 'the press showed the next rows');
    assert.deepEqual((await one.calls()).map(call => call.arguments.method), ['tools:run'], 'paging asks the door nothing');
    assert.deepEqual(one.errors, []);
  } finally { await browser.close(); }
});

test('a call that runs another method is not looked up, and the runner names no tool', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, toolWords, toolDoor({ 'with-screen': pageAnswer(toolScreen) }));
    await one.say('ui/notifications/tool-input', { arguments: { method: 'records:list', request_key: 'k', input: { tool: 'with-screen' } } });
    await one.say('ui/notifications/tool-result', result);
    await one.tab.waitForTimeout(150);
    assert.deepEqual((await one.calls()).filter(call => call.arguments.method.startsWith('tools:l') || call.arguments.method === 'tools:page'), []);
  } finally { await browser.close(); }
  // Every tool folder of the Workshop is a tool id; none appears in the runner's source, and no tool-id form (`tool:x`) does.
  const source = readFileSync(join(here, '..', 'runner.mjs'), 'utf8').replace(/^\s*\/\/.*$|[ \t]\/\/ .*$/gm, '');
  const tools = join(here, '..', '..', '..', '..');
  const ids = readdirSync(tools, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.length > 4).map(entry => entry.name);
  assert.ok(ids.length > 50, 'the Workshop\'s tool folders were read');
  const named = ids.filter(id => new RegExp(`(?<![\\w-])${id}(?![\\w-])`).test(source));
  assert.deepEqual(named, [], 'the runner names no tool folder');
  assert.deepEqual(source.match(/\btool:[a-z][\w-]*/g)?.filter(word => word !== 'tool:page') ?? [], [], 'the runner names no tool id');
});

test('a result arriving before its input waits for the operation before reading a saved screen', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, words, ({ arguments: { input } }) => ({
      structuredContent: { rows: input.params[0] === callArgs.method ? [{ code: '<p id="late">Restored</p>', made_by: 'ai:chat' }] : [] },
    }));
    await one.say('ui/notifications/tool-result', result);
    await one.say('ui/notifications/tool-input', { arguments: callArgs });
    await one.frame().waitForSelector('#late', { timeout: 2500 });
    assert.deepEqual((await one.calls()).map(c => c.arguments.input.params), [[callArgs.method]]);
  } finally { await browser.close(); }
});

test('a partial screen is never kept even when the result arrives before the final input', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, { ...words, keep: { method: 'tools:run', input: { params: ['{for_operation}', '{code}'] } } });
    await one.say('ui/notifications/tool-input-partial', { arguments: { ...callArgs, screen: '<p>' } });
    await one.say('ui/notifications/tool-result', result);
    const complete = '<p id="final">Complete</p>';
    await one.say('ui/notifications/tool-input', { arguments: { ...callArgs, screen: complete } });
    await one.frame().waitForSelector('#final', { timeout: 2500 });
    assert.deepEqual((await one.calls()).map(c => c.arguments.input.params), [[callArgs.method, complete]]);
  } finally { await browser.close(); }
});

test('an omitted preview never runs, even when the completed call has an answer', async () => {
  const browser = await launchChromium();
  try {
    const one = await app(browser, words);
    const preview = { arguments: { ...callArgs, screen: '<p id="prefix">Draft</p><script>window.executed=true</script>' } };
    await one.say('ui/notifications/tool-input-partial', preview);
    await one.frame().waitForSelector('#prefix', { timeout: 2500 });
    await one.say('ui/notifications/tool-input', { arguments: callArgs });
    await one.say('ui/notifications/tool-result', result);
    await one.say('ui/notifications/tool-input-partial', preview);
    await one.frame().waitForSelector('#prefix', { state: 'detached', timeout: 2500 });
    assert.equal(await one.frame().evaluate(() => !!window.executed), false);
  } finally { await browser.close(); }
});

test('one new screen acts through MCP Apps and reopens through OpenAI globals in an independent host', async () => {
  const browser = await launchChromium();
  const { DatabaseSync } = await import('node:sqlite');
  const path = join(folder, 'screen-' + crypto.randomUUID() + '.db');
  const operation = 'sample:' + crypto.randomUUID();
  const config = { ...words, keep: { method: 'tools:run', input: { sql: 'keep', params: ['{for_operation}', '{code}', '{made_by}'] } } };
  const doc = page(config);
  const caller = crypto.randomUUID();
  // The host chooses the account, never the HTML or its input. Reopen the
  // database on each call so an in-memory view cannot stand in for a save.
  const door = account => ({ arguments: { method, input } }) => {
    const db = new DatabaseSync(path);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS screens (owner TEXT, operation TEXT, code TEXT, made_by TEXT, clicks INTEGER DEFAULT 0, PRIMARY KEY(owner,operation))');
      if (input.sql === 'keep') {
        db.prepare('INSERT INTO screens(owner,operation,code,made_by) VALUES(?,?,?,?)').run(account,...input.params);
        return { structuredContent: {} };
      }
      if (method === 'sample:advance') {
        const changed = db.prepare('UPDATE screens SET clicks=clicks+1 WHERE owner=? AND operation=? RETURNING clicks').get(account, input.operation);
        return changed ? { structuredContent: changed } : { isError: true, content: [{type:'text', text:'No grant'}] };
      }
      const rows = db.prepare('SELECT code,made_by FROM screens WHERE owner=? AND operation=?').all(account, input.params[0]);
      return { structuredContent: { rows } };
    } finally { db.close(); }
  };
  const code = `<button id="advance">Advance</button><script>
    document.querySelector('button').onclick = async event => {
      const saved = await door.run('sample:advance', { operation: door.input.operation });
      event.target.textContent = 'Saved ' + saved.clicks;
    };</script>`;
  const args = { method: operation, request_key: crypto.randomUUID(), input: { operation } };
  try {
    const one = await app(browser, config, door(caller));
    await one.say('ui/notifications/tool-input', { arguments: { ...args, screen: code } });
    await one.say('ui/notifications/tool-result', result);
    await one.tab.waitForFunction(() => window.calls.length > 0);
    await one.frame().click('#advance', {timeout: 3000});
    await one.frame().getByText('Saved 1').waitFor({ timeout: 3000 });
    await one.tab.close();

    const two = await browser.newPage();
    await two.exposeFunction('answer', door(caller));
    await two.setContent('<iframe sandbox="allow-scripts"></iframe>');
    const open = async () => {
      await two.evaluate(html => new Promise(done => {
        const frame = document.querySelector('iframe');
        frame.onload = () => done(true);
        frame.srcdoc = html;
      }), doc.replace('<head>', `<head><script>window.openai={toolOutput:{total:42},callTool:(name,args)=>window.answer({name,arguments:args})};</script>`));
      const frame = two.frames()[1];
      await frame.evaluate(input => {
        window.openai.toolInput = input;
        window.dispatchEvent(new Event('openai:set_globals'));
      }, {...args, request_key: crypto.randomUUID()});
      return frame;
    };
    for (const count of [2,3]) {
      const frame = await open();
      await frame.click('#advance', { timeout: 3000 });
      await frame.getByText('Saved ' + count).waitFor({timeout: 3000});
    }
    const other = door(crypto.randomUUID());
    const unrelated = await app(browser, config, other);
    await unrelated.say('ui/notifications/tool-input', { arguments: args });
    await unrelated.say('ui/notifications/tool-result', { structuredContent: { dinners: [] }, content: [] });
    await unrelated.frame().getByText('Nothing came back.').waitFor({ timeout: 3000 });
    assert.deepEqual((await unrelated.calls()).map(c => c.arguments.input.params), [[operation]]);
    assert.equal(await unrelated.frame().locator('#advance').count(), 0);
    assert.equal(other({arguments:{method:'sample:advance',input:args.input}}).isError, true);
  } finally { await browser.close(); }
});

test('a failed operation never replaces a saved screen even if the host reports transport success', async () => {
  const browser = await launchChromium();
  try {
    for (const resultFirst of [false, true]) {
      const one = await app(browser, { ...words, keep: { method: 'tools:run', input: { sql: 'save' } } });
      const args = { method: 'tools:run', input: { tool: 'tool:sample' }, screen: '<p id="fresh">New view</p>' };
      const input = () => one.say('ui/notifications/tool-input', { arguments: args });
      const send = exit_code => one.say('ui/notifications/tool-result', { isError: false, structuredContent: {
        tool: args.input.tool, exit_code, error: exit_code ? 'Could not finish the operation' : null,
      } });
      if (!resultFirst) await input();
      await send(1);
      if (resultFirst) await input();
      await one.frame().waitForSelector('#fresh', { timeout: 2500 });
      assert.equal((await one.calls()).length, 0);
      await one.frame().getByText(/Could not finish the operation/).waitFor({timeout: 2000});
      await send(0);
      await one.tab.waitForFunction(() => window.calls.length === 1, null, {timeout: 2000});
      assert.equal((await one.calls())[0].arguments.input.sql, 'save');
      assert.equal(await one.frame().getByText(/Could not finish the operation/).count(), 0);
    }
  } finally { await browser.close(); }
});

test('a failed saved screen read or write in a successful transport stays visible and runs once', async () => {
  const browser = await launchChromium();
  try {
    for (const saving of [false, true]) {
      const config = { ...words, keep: { method: 'tools:run', input: { sql: 'save' } } };
      const one = await app(browser, config, () => ({ isError: false, structuredContent: {
        tool: 'tool:storage', exit_code: 1, replayed: false, error: 'Connection terminated unexpectedly',
      } }));
      const args = saving ? { ...callArgs, screen: '<p>New screen</p>' } : callArgs;
      await one.say('ui/notifications/tool-input', { arguments: args });
      await one.say('ui/notifications/tool-result', { structuredContent: { count: 2 } });
      const prefix = saving ? 'This screen was not kept' : 'A kept screen could not be read';
      await one.frame().getByText(prefix + ': Connection terminated unexpectedly').waitFor({ timeout: 4000 });
      assert.equal((await one.calls()).length, 1);
    }
  } finally { await browser.close(); }
});
