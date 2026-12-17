// test/check-live-screens.test.mjs
// tools/check-every-screen-at-every-width/check-live-screens.mjs measures a live page. This serves four fixture pages from a
// tiny local server (a page that answers and taps, a page that is busy before it is usable, a page that logs an error and
// asks for a missing file, a page that stays blank for a while) and asserts the numbers each one should give, and the
// refusals of a bad input, which open no browser at all.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test, { after, before } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { addressOf, checkLiveScreens, checkLiveScreensSignedIn, keepPicture, planOf, thingsOf } from '../check-live-screens.mjs';
import { windowPicture } from '../window-picture.mjs';

const pageOf = (body, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>fixture</title></head><body style="margin:0;padding:16px;font:16px sans-serif"><main id="app">${body}</main><script>${script}</script></body></html>`;

// The shared parts render the funnel body with a titled surface card per source and label/value siblings.
const funnelTitle = '<h2>Funnel by source</h2>';
const emptyFunnel = 'No journeys recorded yet for this client.';
const funnelCard = (source, visits) => `<div class="glass-surface"><h3>${source}</h3><span>Visits</span><p>${visits}</p></div>`;
const funnel = content => pageOf(`<section data-screen-ready data-pane-state="content">${funnelTitle}<div data-parts-screen>${content}</div></section>`);
const FIXTURES = {
  '/proof-refused': funnel('<p>The resource operation was refused.</p>'),
  '/proof-loading': funnel('<div role="status">Loading…</div>'),
  '/proof-title': funnel(funnelTitle),
  '/proof-blank': pageOf('<h1>Fixture host</h1><section data-screen-ready data-pane-state="content" style="height:200px"></section>'),
  '/proof-stale': funnel(funnelCard('fixture-newsletter', 12)).replace('data-pane-state="content"', 'data-pane-state="stale"'),
  '/proof-incomplete': funnel(funnelCard('fixture-newsletter', '')),
  '/proof-empty': funnel(`<p>${emptyFunnel}</p>`),
  '/proof-wrong-source': funnel(funnelCard('fixture-newsletter', 2) + funnelCard('fixture-other', 12)),
  '/proof-populated': funnel(funnelCard('fixture-newsletter', 12)),
  '/hidden-finds': pageOf('<h1>Visible</h1><input id="field" value="Ready"><p hidden>Hidden label</p><div style="opacity:0"><p id="transparent">Transparent label</p></div>'),
  '/answers': pageOf('<h1>Members</h1><button id="show">Show</button><p id="empty"></p>',
    `document.getElementById('show').addEventListener('click', () => { const note = document.createElement('p'); note.id = 'done'; note.textContent = 'Opened'; document.getElementById('app').append(note); });`),
  '/hop': pageOf('<h1>Starting</h1>', `setTimeout(() => location.replace('/hop-through'), 600);`),
  '/landed': pageOf('<h1 id="landed">Landed</h1>', ''),
  '/busy': pageOf('<h1 id="ready">Ready</h1>', 'const until = performance.now() + 800; while (performance.now() < until) { /* a long task */ }'),
  '/broken': pageOf('<h1>Broken</h1><img src="/missing.png" alt="">', `console.error('the fixture failed on purpose');`),
  '/sends-to-sign-in': pageOf('<h1>Loading</h1>', `setTimeout(() => location.replace('/sign-in'), 300);`),
  '/sign-in': pageOf('<h1>Sign in or create an account</h1>', ''),
  '/asks-a-limited-call': pageOf('<h1>Board</h1>', `fetch('/limited').catch(() => {});`),
  '/empty-pane': pageOf('<h1>Board</h1><section id="pane" data-ready style="height:200px"></section>', `setTimeout(() => { document.getElementById('pane').textContent = 'Drawn'; }, 1500);`),
  '/ready-then-blank': pageOf('<h1>Board</h1><section id="pane" data-ready style="height:200px"><p id="row">Source and count</p></section>', `
    function clearOnceMeasured() {
      if (window.__live?.usableAt == null) requestAnimationFrame(clearOnceMeasured);
      else document.getElementById('row').remove();
    }
    requestAnimationFrame(clearOnceMeasured);`),
  '/labelled': pageOf('<h1>Labels</h1><button id="show">Show</button>', ''),
  '/capture-pane': pageOf('<h1>Board</h1><button id="show">Show</button><section id="pane" data-ready><p id="row">Source and count</p></section>', ''),
  '/article-columns': pageOf('<header id="hero" style="width:600px;padding:0 20px"><h1>Title</h1></header><article id="body" style="width:400px;border:1px solid rgb(0, 134, 82)"><p>Words <a href="#s1" style="color:#6c4cf4">a lesson</a></p><p style="color:color-mix(in srgb, #008652 50%, transparent)">Tint</p></article><div style="width:900px;height:4px;background:rgba(0, 0, 0, 0.05)"></div><p hidden style="color:red">Hidden</p>'),
  '/late': pageOf('<h1 id="late" hidden>Late</h1>', `setTimeout(() => { document.getElementById('late').hidden = false; }, 1200);`),
};

let server;
let origin;

before(async () => {
  server = createServer((request, response) => {
    const body = FIXTURES[new URL(request.url, 'http://fixture').pathname];
    if (request.url === '/missing.png') { response.writeHead(404); response.end(); return; }
    if (request.url === '/limited') { response.writeHead(429, { 'retry-after': '12' }); response.end(); return; }
    if (request.url === '/hop-through') { response.writeHead(302, { location: '/landed' }); response.end(); return; }
    if (request.url === '/private') {
      const signedIn = /(^|; )session=held-value(;|$)/.test(request.headers.cookie ?? '');
      response.writeHead(signedIn ? 200 : 401, { 'content-type': 'text/html; charset=utf-8' });
      response.end(pageOf(signedIn ? '<h1>Signed in</h1>' : '<h1>Sign in</h1>', ''));
      return;
    }
    if (!body) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise(done => server.close(done)));

// A keep that writes nothing: it records the names the pictures would have had in the person's Files.
function recorder() {
  const kept = [];
  const keep = async (name, bytes) => {
    kept.push({ name, size: bytes.length });
    return { picture: `1f:${'0'.repeat(64)}`, picture_kept: true };
  };
  return { kept, keep };
}

test('a page list is checked before any browser opens: a missing url, a bad address, an unknown view and a bad expect are refused', () => {
  assert.throws(() => planOf({}), /Give pages/);
  assert.throws(() => planOf({ pages: [{ id: 'a' }] }), /needs url/);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: 'file:///etc/passwd' }] }), /full address \(http or https\)/);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin }], views: ['watch'] }), /views is a list of/);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin, finds: [{ name: 'x' }] }] }), /names text or appears/);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin, finds: [{ name: 'x', text: 'a', appears: 'b' }] }] }), /names text or appears/);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin, finds: [{ text: 'a' }] }] }), /needs a name/);
  assert.deepEqual(planOf({ pages: [{ id: 'a', url: origin, finds: [{ name: 'label', text: 'Show' }] }] }).pages[0].finds, [{ name: 'label', text: 'Show' }]);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin, taps: [{ name: 'x', selector: 'button', expect: { shown: true } }] }] }), /expect names/);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin, sign_in: { cookies: [{ name: 'session', value: 'v' }] } }] }), /held-session/);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin }, { id: 'A', url: origin }] }), /another page has the name/);
});

test('the phone view is the phone width with its throttle, the desktop view has none', () => {
  const plan = planOf({ pages: [{ id: 'a', url: origin }] });
  const phone = plan.views.find(view => view.id === 'phone');
  const desktop = plan.views.find(view => view.id === 'desktop');
  assert.equal(phone.throttle.cpu_rate, 4);
  assert.equal(desktop.throttle, null);
});

test('the address in a report has no query, so a sign-in token in it is not printed', () => {
  assert.equal(addressOf('https://ethosschooloftennis.com/members?token=secret#top'), 'https://ethosschooloftennis.com/members');
});

test('a page that answers is measured, pictured, and its tap is worked when the expected text appears', async () => {
  const { kept, keep } = recorder();
  const answer = await checkLiveScreens({
    pages: [{ id: 'answers', url: `${origin}/answers`, ready: '#show', taps: [
      { name: 'show the note', selector: '#show', expect: { appears: '#done', text: 'Opened' } },
      { name: 'a control that is not there', selector: '#nothing', expect: { appears: '#done' } },
    ] }],
    views: ['desktop'],
  }, undefined, { keep });
  const view = answer.pages[0].views[0];
  assert.equal(view.view, 'desktop');
  assert.equal(view.new.status, 200);
  assert.equal(typeof view.new.usable_ms, 'number');
  assert.ok(view.new.blank_ms !== null && view.new.blank_ms <= view.new.usable_ms, 'the page showed something before it was usable');
  assert.equal(view.new.picture, `1f:${'0'.repeat(64)}`);
  assert.equal(view.new.picture_kept, true);
  assert.equal(view.taps[0].worked, true);
  assert.equal(typeof view.taps[0].ms, 'number');
  assert.equal(view.taps[1].worked, false);
  assert.match(view.taps[1].detail, /did not happen/);
  assert.equal(kept.length, 3, 'one picture of the page and one of each tap');
  assert.equal(kept[0].name, 'answers-desktop-new.png', 'the run is not in the name');
});

test('a page busy with a long task is usable only after the task and the idle time, and its longest task is reported', async () => {
  const { keep } = recorder();
  const answer = await checkLiveScreens({ pages: [{ id: 'busy', url: `${origin}/busy`, ready: '#ready' }], views: ['desktop'] }, undefined, { keep });
  const side = answer.pages[0].views[0].new;
  assert.ok(side.longest_task_ms >= 700, `longest task ${side.longest_task_ms} ms`);
  assert.ok(side.usable_ms >= 800 + 500 - 100, `usable at ${side.usable_ms} ms`);
});

test('a screen that shows its content late is blank until it does', async () => {
  const { keep } = recorder();
  const answer = await checkLiveScreens({ pages: [{ id: 'late', url: `${origin}/late` }], views: ['desktop'] }, undefined, { keep });
  const side = answer.pages[0].views[0].new;
  assert.ok(side.blank_ms >= 1000, `blank for ${side.blank_ms} ms`);
});

test('console errors and failed requests are listed by name, and a failed picture request counts', async () => {
  const { keep } = recorder();
  const answer = await checkLiveScreens({ pages: [{ id: 'broken', url: `${origin}/broken` }], views: ['desktop'] }, undefined, { keep });
  const side = answer.pages[0].views[0].new;
  assert.ok(side.console_errors.some(text => text.includes('the fixture failed on purpose')));
  assert.ok(side.failed_requests.some(text => text.endsWith('/missing.png 404')));
  assert.equal(side.failed_request_count, side.failed_requests.length);
});

test('a page that does not open reports its error and does not stop the other pages', async () => {
  const { keep } = recorder();
  const answer = await checkLiveScreens({ pages: [{ id: 'gone', url: 'http://127.0.0.1:9/nothing' }, { id: 'answers', url: `${origin}/answers` }], views: ['desktop'] }, undefined, { keep });
  assert.ok(answer.pages[0].views[0].new.error, 'the failure is named');
  assert.equal(answer.pages[1].views[0].new.status, 200);
});

test('a view that begins after until is answered as skipped and never opened', async () => {
  const { kept, keep } = recorder();
  const answer = await checkLiveScreens({ pages: [{ id: 'answers', url: `${origin}/answers` }], views: ['phone', 'desktop'], until: Date.now() - 1000 }, undefined, { keep });
  assert.deepEqual(answer.pages[0].views, [{ view: 'phone', skipped: 'until' }, { view: 'desktop', skipped: 'until' }]);
  assert.equal(kept.length, 0);
});

test('a picture is named by its day; the same day and name for other bytes adds the first 8 hex of the identity; the run is a fact', async () => {
  const written = [];
  const held = new Map([['/2026-12-02/a.png', { identity: `1f:${'a'.repeat(64)}` }]]);
  const host = { files: async (method, input) => {
    if (method === 'find_file') { if (held.has(input.name_or_identity)) return held.get(input.name_or_identity); throw new Error('namespace_not_found'); }
    if (method === 'write_file_start') written.push(input.name);
    return { upload_id: 'u', ok: true };
  } };
  const bytes = Buffer.from('a picture');
  const answer = await keepPicture(host, 'a.png', bytes, '2026-12-02');
  assert.equal(answer.picture_kept, true);
  assert.equal(answer.picture_name, `/2026-12-02/a-${answer.picture.slice(3, 11)}.png`);
  const fresh = await keepPicture(host, '/old-folder/b.png', bytes, '2026-12-02');
  assert.equal(fresh.picture_name, '/2026-12-02/b.png');
  held.set('/2026-12-02/c.png', { identity: fresh.picture });
  const again = await keepPicture(host, 'c.png', bytes, '2026-12-02');
  assert.equal(again.picture_name, '/2026-12-02/c.png', 'the same bytes under the same name are not sent again');
  assert.ok(!written.includes('/2026-12-02/c.png'));
  const things = thingsOf([{ file: 'p-desktop-new-tap-1-open.png', ...fresh }], 'run1', { owner: 'someone', kind: 'screen_picture' });
  assert.equal(things[0].name, '/2026-12-02/b.png');
  assert.equal(things[0].facts.group, 'run1');
  assert.equal(things[0].facts.tap, '1-open');
  assert.ok(!things[0].name.includes('run1'));
  await assert.rejects(checkLiveScreens({ pages: [{ id: 'a', url: origin }], keep_as: { owner: 'Bad Owner', kind: 'x' } }, undefined, {}), /keep_as/);
});

test('a picture that cannot be kept is returned inline when it is small, and says why it was not kept', async () => {
  const small = Buffer.from('small picture');
  const kept = await keepPicture(undefined, '/live-screens/x/a.png', small);
  assert.equal(kept.picture_kept, false);
  assert.equal(kept.png_base64, small.toString('base64'));
  assert.match(kept.picture, /^1f:[0-9a-f]{64}$/);
  const large = Buffer.alloc(200 * 1024);
  const big = await keepPicture(undefined, '/live-screens/x/b.png', large);
  assert.equal(big.png_base64, undefined);
  assert.ok(big.reason);
});

test('the window picture is the widest on-screen main window, captured by its id and kept by the same keep path', async () => {
  const calls = [];
  const exec = async (program, args) => {
    calls.push([program, args]);
    if (program.endsWith('python3')) {
      return { stdout: JSON.stringify([
        { id: 77, name: '', layer: 101, width: 400, height: 560, onscreen: true },
        { id: 54, name: 'Trillion', layer: 0, width: 1232, height: 748, onscreen: true },
        { id: 9, name: '', layer: 0, width: 1728, height: 33, onscreen: false },
      ]) };
    }
    const file = args.at(-1);
    await writeFile(file, Buffer.from('png bytes'));
    return { stdout: '' };
  };
  const kept = [];
  const answer = await windowPicture({ owner: 'Trillion', name: '/live-screens/r/window.png', keep: async (name, bytes) => { kept.push([name, bytes.toString()]); return { picture: '1f:x', picture_kept: true }; } }, { exec });
  assert.equal(answer.window.id, 54);
  assert.deepEqual(calls[1][1].slice(0, 4), ['-x', '-o', '-l', '54']);
  assert.deepEqual(kept, [['/live-screens/r/window.png', 'png bytes']]);
  assert.equal(answer.picture_kept, true);
});

test('a window the window server refuses to capture is answered with its reason, not a picture', async () => {
  const exec = async program => {
    if (program.endsWith('python3')) return { stdout: JSON.stringify([{ id: 54, name: 'Trillion', layer: 0, width: 1232, height: 748, onscreen: true }]) };
    throw Object.assign(new Error('Command failed'), { stderr: 'could not create image from window\nmore\n' });
  };
  const answer = await windowPicture({ owner: 'Trillion' }, { exec });
  assert.equal(answer.error, 'capture_refused');
  assert.equal(answer.reason, 'could not create image from window');
});

test('an owner with no window on screen is answered as no_window', async () => {
  const exec = async () => ({ stdout: '[]' });
  assert.deepEqual(await windowPicture({ owner: 'Trillion' }, { exec }).then(answer => answer.error), 'no_window');
});

test('sign_in is only the held session, never cookies or a code in the input; reach is a list of taps and waits', () => {
  const page = (extra) => planOf({ pages: [{ id: 'a', url: origin, ...extra }] }).pages[0];
  assert.deepEqual(page({ sign_in: { kind: 'held-session' } }).signIn, { kind: 'held-session' });
  assert.throws(() => page({ sign_in: { kind: 'held-session', cookies: [{ name: 'session', value: 'v' }] } }), /held-session/);
  assert.throws(() => page({ sign_in: { kind: 'email-code', origin: 'https://a.example', email: 'x@agentmail.to' } }), /held-session/);
  assert.deepEqual(page({ reach: [{ tap: '#billing' }, { wait: '#billing-panel' }] }).reach, [{ tap: '#billing' }, { wait: '#billing-panel' }]);
  assert.deepEqual(page({}).reach, []);
  assert.throws(() => page({ reach: [{ tap: '#a', wait: '#b' }] }), /reach\[0\] is/);
  assert.throws(() => page({ reach: 'billing' }), /reach is a list/);
});

test('a signed-in page takes its own origin\'s cookies from the held session; a page that does not sign in gets none', async () => {
  const { keep } = recorder();
  const readHeld = async () => new Map([[origin, [{ name: 'session', value: 'held-value' }]]]);
  const answer = await checkLiveScreens({ pages: [
    { id: 'in', url: `${origin}/private`, sign_in: { kind: 'held-session' } },
    { id: 'out', url: `${origin}/private` },
  ], views: ['desktop'] }, undefined, { keep, readHeld });
  assert.equal(answer.pages[0].views[0].new.status, 200);
  assert.equal(answer.pages[1].views[0].new.status, 401);
  assert.ok(!JSON.stringify(answer).includes('held-value'), 'the cookie is not in the answer');
});

test('an origin the held session does not hold refuses the run before a browser starts', async () => {
  const readHeld = async () => new Map([['https://app.trillionxpursuits.com', [{ name: 'session', value: 'held-value' }]]]);
  await assert.rejects(checkLiveScreens({ pages: [{ id: 'in', url: `${origin}/private`, sign_in: { kind: 'held-session' } }], views: ['desktop'] }, undefined, { keep: recorder().keep, readHeld }),
    error => error.code === 'no_held_session' && !error.message.includes('held-value'));
});

test('a page that sends its document through a hop is measured on the document it lands on, from when it was asked for', async () => {
  const { keep } = recorder();
  const answer = await checkLiveScreens({ pages: [{ id: 'hop', url: `${origin}/hop`, ready: '#landed' }], views: ['desktop'] }, undefined, { keep });
  const side = answer.pages[0].views[0].new;
  assert.deepEqual(side.documents.map(address => new URL(address).pathname), ['/hop', '/landed']);
  assert.ok(side.first_contentful_paint_ms >= 600, `first contentful paint ${side.first_contentful_paint_ms} ms is the landed page's`);
  assert.ok(side.usable_ms >= side.first_contentful_paint_ms, `usable ${side.usable_ms} ms comes after the landed page's paint`);
  assert.ok(side.blank_ms <= side.first_contentful_paint_ms + 200);
});

test('a page with no hop answers its paint times and no documents list', async () => {
  const { keep } = recorder();
  const side = (await checkLiveScreens({ pages: [{ id: 'still', url: `${origin}/answers` }], views: ['desktop'] }, undefined, { keep })).pages[0].views[0].new;
  assert.equal(side.documents, undefined);
  assert.equal(typeof side.first_contentful_paint_ms, 'number');
  assert.equal(typeof side.first_paint_ms, 'number');
});

test('a signed-in view that the site sends to its sign-in page is answered signed_out', async () => {
  const readHeld = async () => new Map([[origin, [{ name: 'session', value: 'held-value' }]]]);
  const answer = await checkLiveScreensSignedIn({ pages: [
    { id: 'sent', url: `${origin}/sends-to-sign-in`, sign_in: { kind: 'held-session' } },
    { id: 'stays', url: `${origin}/private`, sign_in: { kind: 'held-session' } },
  ], views: ['desktop'] }, undefined, { keep: recorder().keep, readHeld });
  assert.equal(answer.pages[0].views[0].new.signed_out, true);
  assert.equal(answer.pages[1].views[0].new.signed_out, undefined);
});

test('the signed-in entry refuses a page with no sign_in before a browser starts, naming the page and the fix', async () => {
  let read = false;
  const readHeld = async () => { read = true; return new Map(); };
  await assert.rejects(checkLiveScreensSignedIn({ pages: [
    { id: 'in', url: `${origin}/private`, sign_in: { kind: 'held-session' } },
    { id: 'forgot', url: `${origin}/private` },
  ], views: ['desktop'] }, undefined, { keep: recorder().keep, readHeld }),
  error => error.code === 'refused' && /forgot/.test(error.message) && /held-session/.test(error.message) && !/\bin,/.test(error.message));
  assert.equal(read, false, 'no session is read for a refused run');
});

test('a refused request that says when to ask again is listed with its Retry-After', async () => {
  const answer = await checkLiveScreens({ pages: [{ id: 'limited', url: `${origin}/asks-a-limited-call` }], views: ['desktop'] }, undefined, { keep: recorder().keep });
  assert.ok(answer.pages[0].views[0].new.failed_requests.some(text => text.endsWith('/limited 429 retry-after 12')), JSON.stringify(answer.pages[0].views[0].new.failed_requests));
});

test('a ready element that is visible but draws nothing is not usable until something is drawn in it', async () => {
  const answer = await checkLiveScreens({ pages: [{ id: 'empty-pane', url: `${origin}/empty-pane`, ready: '#pane[data-ready]' }], views: ['desktop'] }, undefined, { keep: recorder().keep });
  const side = answer.pages[0].views[0].new;
  assert.ok(side.usable_ms >= 1500, `usable at ${side.usable_ms} ms, before the pane drew anything`);
});

test('a pane that empties after its first usable frame is not usable in the report', async () => {
  const { kept, keep } = recorder();
  const answer = await checkLiveScreens({ pages: [{ id: 'ready-then-blank', url: `${origin}/ready-then-blank`, ready: '#pane[data-ready]', finds: [{ name: 'row', appears: '#row' }] }], views: ['desktop'] }, undefined, { keep });
  const side = answer.pages[0].views[0].new;
  assert.equal(side.status, 200);
  assert.equal(side.picture_kept, true);
  assert.ok(kept[0].size > 0);
  assert.equal(side.finds[0].found, false, 'the row is gone before the screenshot');
  assert.equal(side.usable_ms, null);
});

test('finds read a label and a selector on the page without a tap, and say what they show', async () => {
  const kept = recorder();
  const answer = await checkLiveScreens({ pages: [{ id: 'labelled', url: `${origin}/labelled`, finds: [{ name: 'button', text: 'Show' }, { name: 'control', appears: '#show' }, { name: 'missing', text: 'Not on the page' }] }], views: ['desktop'] }, undefined, { keep: kept.keep });
  const finds = answer.pages[0].views[0].new.finds;
  assert.deepEqual(finds.map(find => [find.name, find.found]), [['button', true], ['control', true], ['missing', false]]);
  assert.equal(finds[1].rendered, 'Show');
});

test('measures read the window and page widths, the named boxes and every distinct colour visible elements draw with', async () => {
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin, measures: { boxes: [{ name: 'x' }] } }] }), /is \{ name, css \}/);
  assert.throws(() => planOf({ pages: [{ id: 'a', url: origin, measures: { pixels: true } }] }), /boxes and colours only/);
  const answer = await checkLiveScreens({ pages: [{ id: 'columns', url: `${origin}/article-columns`, measures: { boxes: [{ name: 'hero', css: '#hero' }, { name: 'body', css: '#body' }, { name: 'none', css: '#absent' }], colours: 'body' } }], views: ['phone'] }, undefined, { keep: recorder().keep });
  const { measures } = answer.pages[0].views[0].new;
  assert.equal(measures.window_width, 390);
  assert.ok(measures.page_width > 900, 'the 900 px stripe makes the page wider than the phone');
  assert.deepEqual(measures.boxes.hero[0], { left: 16, width: 640, content_left: 36, content_width: 600 });
  assert.deepEqual(measures.boxes.body[0], { left: 16, width: 402, content_left: 17, content_width: 400 });
  assert.deepEqual(measures.boxes.none, []);
  const colour = (property, value) => measures.colours.find(entry => entry.property === property && entry.value === value);
  assert.deepEqual(colour('color', 'rgb(108, 76, 244)').srgb, [108, 76, 244, 1]);
  assert.equal(colour('color', 'rgb(108, 76, 244)').text, 'a lesson');
  assert.equal(colour('border-color', 'rgb(0, 134, 82)').count, 4, 'each drawn side of the border');
  assert.deepEqual(colour('background-color', 'rgba(0, 0, 0, 0.05)').srgb.slice(3), [0.051]);
  const tint = measures.colours.find(entry => entry.text === 'Tint');
  assert.ok(tint.srgb.slice(0, 3).every((value, at) => Math.abs(value - [0, 134, 82][at]) <= 1), 'a color-mix is read back as sRGB (one step of canvas rounding)');
  assert.equal(tint.srgb[3], 0.502);
  assert.ok(!measures.colours.some(entry => entry.value === 'rgb(255, 0, 0)'), 'a hidden element draws nothing');
});

test('a ready pane cleared inside capture has no current readiness or positive finds, even after reach', async () => {
  const capture = async page => {
    await page.evaluate(() => document.getElementById('row').remove());
    return page.screenshot({ type: 'png', caret: 'hide' });
  };
  const answer = await checkLiveScreens({ pages: [{ id: 'capture-pane', url: `${origin}/capture-pane`, ready: '#pane', reach: [{ tap: '#show' }], finds: [{ name: 'row', appears: '#row' }] }], views: ['desktop'] }, undefined, { keep: recorder().keep, capture });
  const side = answer.pages[0].views[0].new;
  assert.equal(side.picture_kept, true);
  assert.equal(typeof side.load_usable_ms, 'number', 'initial load timing remains historical');
  assert.equal(side.reach[0].tap, '#show');
  assert.equal(side.usable_ms, null);
  assert.equal(side.capture_changed, true);
  assert.equal(side.finds[0].found, null, 'a changing capture is unknown, not a successful find');
  assert.equal(side.finds[0].rendered, null);
  assert.equal(side.finds[0].error, 'capture_changed');
});

test('a pane cleared for the picture and restored before the final read is still stale capture evidence', async () => {
  const capture = async page => {
    await page.evaluate(() => {
      window.savedRow = document.getElementById('row');
      window.savedRow.remove();
    });
    const bytes = await page.screenshot({ type: 'png', caret: 'hide' });
    await page.evaluate(() => document.getElementById('pane').append(window.savedRow));
    return bytes;
  };
  const answer = await checkLiveScreens({ pages: [{ id: 'capture-pane', url: `${origin}/capture-pane`, ready: '#pane', finds: [{ name: 'row', text: 'Source and count' }] }], views: ['desktop'] }, undefined, { keep: recorder().keep, capture });
  const side = answer.pages[0].views[0].new;
  assert.equal(side.picture_kept, true);
  assert.equal(side.usable_ms, null);
  assert.equal(side.capture_changed, true, 'before and after match, but the picture was of an empty pane');
  assert.equal(side.finds[0].found, null);
});

test('a new document with the same content during capture cannot reuse the prior document findings', async () => {
  const capture = async page => {
    await page.reload({ waitUntil: 'load' });
    return page.screenshot({ type: 'png', caret: 'hide' });
  };
  const answer = await checkLiveScreens({ pages: [{ id: 'capture-pane', url: `${origin}/capture-pane`, ready: '#pane', finds: [{ name: 'row', appears: '#row' }] }], views: ['desktop'] }, undefined, { keep: recorder().keep, capture });
  const side = answer.pages[0].views[0].new;
  assert.equal(side.picture_kept, true);
  assert.equal(side.usable_ms, null);
  assert.equal(side.capture_changed, true);
  assert.equal(side.finds[0].found, null);
});

test('finds exclude hidden text and ancestors, isolate an invalid selector, and ignore capture-only caret styles', async () => {
  const answer = await checkLiveScreens({ pages: [{ id: 'hidden-finds', url: `${origin}/hidden-finds`, ready: '#field', finds: [
    { name: 'visible', text: 'Visible' },
    { name: 'hidden', text: 'Hidden label' },
    { name: 'transparent text', text: 'Transparent label' },
    { name: 'transparent selector', appears: '#transparent' },
    { name: 'bad selector', appears: '[' },
  ] }], views: ['desktop'] }, undefined, { keep: recorder().keep });
  const side = answer.pages[0].views[0].new;
  assert.equal(typeof side.usable_ms, 'number');
  assert.equal(side.capture_changed, undefined);
  assert.deepEqual(side.finds.map(find => find.found), [true, false, false, false, false]);
  assert.ok(side.finds[4].error);
});

test('a successful capture is populated-funnel evidence only when it reports the seeded row and metric together', async () => {
  const cases = ['sign-in', 'proof-refused', 'proof-loading', 'proof-title', 'proof-blank', 'proof-stale', 'proof-incomplete', 'proof-empty', 'proof-wrong-source', 'proof-populated'];
  const finds = [
    { name: 'source card', appears: '[data-pane-state="content"] [data-parts-screen] .glass-surface:has(> h3):has(> span + p)' },
    { name: 'empty state', text: emptyFunnel },
  ];
  const { kept, keep } = recorder();
  const answer = await checkLiveScreens({ pages: cases.map(id => ({ id, url: `${origin}/${id}`, ready: '#app', finds })), views: ['desktop'] }, undefined, { keep });
  assert.equal(kept.length, cases.length);
  for (const { id, views: [{ new: side }] } of answer.pages) {
    assert.equal(side.status, 200, id);
    assert.equal(side.picture_kept, true, id);
    assert.equal(side.capture_changed, undefined, id);
    const [card, empty] = side.finds;
    const populated = card.found && card.rendered.replace(/\s+/g, ' ') === 'fixture-newsletter Visits 12';
    assert.equal(populated, id === 'proof-populated', id);
    assert.equal(empty.found, id === 'proof-empty', id);
  }
});
