import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { openBrowser } from '../../../../headless-browser/devtools.mjs';

const answer = {
  title: 'Practice lesson', start_s: 156.02, access: 'preview', preview_seconds: 15, close_delay_ms: 300,
  media: '/gated-clip', media_start_s: 0,
  words: {
    close: 'Close preview', play: 'Play', preview_note: 'Preview', locked_title: 'Locked',
    sign_in: 'Sign in', sign_up: 'Sign up', plans_title: 'Plans', full_note: 'Full',
  },
};

const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { CitedVideo, SOURCE_CITATION_CSS } from '../CitedVideo.tsx';
import { ThingLink } from '../ThingLink.tsx';
const look = document.createElement('style');
look.textContent = SOURCE_CITATION_CSS;
document.head.append(look);
createRoot(document.querySelector('main')).render(
  <p><CitedVideo passage="public-key" answer_path="/answer" label="Lesson link" href="#lesson" />
    <br /><ThingLink href="/courses/serve" answerPath="/preview" label="Program link" />
    <br /><ThingLink href="/articles/example" answerPath="/preview" label="Article link" />
    <br /><ThingLink href="/offers/example" answerPath="/preview" label="Offer link" />
    <br /><ThingLink href="/unlisted" answerPath="/preview" label="No preview" />
    <br /><button id="outside">Outside</button></p>
);
`;

test('the cited lesson card holds the diagonal pointer path, dismisses, and opens with keyboard or a tap', async t => {
  const compiled = await build({
    stdin: { contents: fixture, resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  });
  const page = '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>:root{--motion-base:100ms;--motion-fast:70ms;--ease-enter:ease;--ease-exit:ease;--accent-primary:#12654d;--surface-base:#f5f5f4;--glass-bg-primary:rgba(0,0,0,.05)}main{margin:60px;height:600px}</style>' +
    '<main></main><script src="/bundle.js"></script>';
  const previews = {
    '/courses/serve': { kind: 'program', title: 'Serve Mastery Program', note: '$20 a month, or $100 for lifetime access', links: [{ label: 'Ball toss', href: '/lessons/toss' }] },
    '/articles/example': { kind: 'article', title: 'Example article', description: 'The first paragraph', note: '4 minute read' },
    '/offers/example': { kind: 'offer', title: 'Example offer', note: '$20 a month' },
  };
  const asked = new Map();
  const server = createServer((req, res) => {
    if (req.url === '/bundle.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(compiled.outputFiles[0].contents);
    if (req.url?.startsWith('/answer?')) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    if (req.url === '/gated-clip') return res.writeHead(404).end();
    if (req.url?.startsWith('/preview?')) {
      const href = new URL(req.url, 'http://localhost').searchParams.get('href');
      asked.set(href, (asked.get(href) ?? 0) + 1);
      const value = previews[href];
      if (!value) return res.writeHead(404).end();
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ...value, view: 'summary', close: 'Close preview', action: { label: 'Open', href },
      }));
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(page);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await openBrowser(undefined, { width: 1100, height: 740 });
  t.after(() => browser.close());

  const errors = [];
  browser.on(event => {
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description ?? event.params.exceptionDetails.text);
  });
  await browser.send('Runtime.enable');
  const evaluate = async expression => {
    const { result, exceptionDetails } = await browser.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description ?? exceptionDetails?.text);
    return result.value;
  };
  const until = async (expression, label) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await evaluate(expression);
      if (result) return result;
      await sleep(20);
    }
    assert.fail(`${label}: ${errors.join(' | ')}`);
  };
  const whoseBox = selector => `(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, bottom: r.bottom };
  })()`;
  const move = (x, y) => browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, pointerType: 'mouse' });
  const key = async (name, code) => {
    for (const type of ['keyDown', 'keyUp']) await browser.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code });
  };
  const isOpen = `document.querySelector("main a").getAttribute("aria-expanded") === "true"`;

  await browser.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  const link = await until(whoseBox('main a'), 'fixture did not render the trigger');
  await move(link.x, link.y);
  // Measure the actual destination after the answer and shared arrival animation have arrived.
  const popup = await until(`(() => {
    const panel = document.querySelector('[role=dialog]');
    if (!panel?.querySelector('.source-citation__play')
      || panel.getAnimations({ subtree: true }).some(animation => animation.playState === 'running')) return null;
    return panel.getBoundingClientRect().toJSON();
  })()`, 'hover did not open the lesson preview');
  const play = await evaluate(whoseBox('.source-citation__play'));
  // The close is the shared icon Button (an X drawn by the icon set, never a typed glyph) in the card's own header row,
  // above the picture, not laid over it.
  const closer = await evaluate(`(() => {
    const button = document.querySelector('[role=dialog] .source-citation__head button');
    const still = document.querySelector('[role=dialog] .source-citation__still');
    if (!button || !still) return null;
    const box = button.getBoundingClientRect();
    // Its size is the Button's icon face, which this fixture does not load; the release pictures show it.
    return { label: button.getAttribute('aria-label'), icon: Boolean(button.querySelector('svg')), words: button.textContent.trim(),
      above: box.bottom <= still.getBoundingClientRect().top };
  })()`);
  assert.deepEqual(closer, { label: 'Close preview', icon: true, words: '', above: true });
  // The card wears the article cards' surface (the look's glass fill) over the page's own ground, so it is never see-through.
  const surface = await evaluate('(() => { const style = getComputedStyle(document.querySelector("[role=dialog]")); return { color: style.backgroundColor, image: style.backgroundImage }; })()');
  assert.equal(surface.color, 'rgb(245, 245, 244)');
  assert.ok(surface.image.startsWith('linear-gradient(rgba(0, 0, 0, 0.05), rgba(0, 0, 0, 0.05))'), surface.image);
  assert.ok(popup.top > link.bottom, 'the preview must have a gap between the trigger and card');
  for (let step = 1; step <= 10; step++) {
    await move(link.x + (play.x - link.x) * step / 10, link.y + (play.y - link.y) * step / 10);
    await sleep(12);
  }
  assert.equal(await evaluate(isOpen), true);
  await move(900, 600);
  await until(`!(${isOpen})`, 'moving outside did not dismiss the card');

  await evaluate('document.querySelector("main a").focus()');
  await until(isOpen, 'keyboard focus did not open the card');
  await until(whoseBox('.source-citation__play'), 'keyboard card did not mount');
  await key('Tab', 9);
  assert.equal(await evaluate('document.activeElement.getAttribute("role")'), 'dialog');
  await key('Escape', 27);
  await until(`!(${isOpen})`, 'Escape did not dismiss the card');
  assert.equal(await evaluate('document.activeElement.textContent'), 'Lesson link');

  await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await evaluate('document.querySelector("#outside").focus()');
  const touch = await until(whoseBox('main a'), 'mobile trigger did not render');
  await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: touch.x, y: touch.y }] });
  await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(isOpen, 'tap did not open the card');
  await until(whoseBox('.source-citation__play'), 'mobile card did not show Play');
  const body = await evaluate('document.querySelector("[role=dialog]").getBoundingClientRect().toJSON()');
  assert.ok(body.left >= 0 && body.right <= 390, 'mobile panel stays inside the viewport');
  assert.equal(await evaluate('document.querySelector(".source-citation__time").textContent'), '2:36');
  await evaluate('document.querySelector(".source-citation__play").click()');
  const media = await until('document.querySelector("video")?.getAttribute("src")', 'player did not mount');
  assert.equal(media, '/gated-clip#t=0');
  await browser.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 16, y: 20 }] });
  await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(`!(${isOpen})`, 'outside tap did not close the card');
  await browser.send('Emulation.clearDeviceMetricsOverride');
  await browser.send('Emulation.setTouchEmulationEnabled', { enabled: false });

  for (const [href, expected] of Object.entries(previews)) {
    const point = await until(whoseBox(`[href="${href}"]`), 'summary trigger did not render');
    await move(point.x, point.y);
    const hasText = `[...document.querySelectorAll('[role=dialog]')].some(panel => panel.textContent.includes(${JSON.stringify(expected.title)}))`;
    await until(hasText, `missing ${expected.kind} summary`);
    // The host's sentence is drawn as words, never as a small label line; places inside it are the shared link card rows.
    const drawn = await evaluate(`(() => {
      const panel = [...document.querySelectorAll('[role=dialog]')].find(one => one.textContent.includes(${JSON.stringify(expected.title)}));
      return { note: panel.querySelector('.source-citation__note')?.textContent ?? null, labels: panel.querySelectorAll('.source-citation__label').length,
        rows: [...panel.querySelectorAll('.source-citation__rows li a')].map(row => [row.getAttribute('href'), row.classList.contains('glass-surface')]) };
    })()`);
    assert.deepEqual(drawn, { note: expected.note, labels: 0, rows: (expected.links ?? []).map(link => [link.href, true]) });
    await move(900, 600);
    await until(`!document.querySelector('[href="${href}"]').matches('[aria-expanded="true"]')`, 'summary did not dismiss');
  }
  // One request per destination for the life of the page, however often its link is opened.
  const again = await until(whoseBox('[href="/courses/serve"]'), 'summary trigger did not render');
  await move(again.x, again.y);
  await until(`document.querySelector('[href="/courses/serve"]').matches('[aria-expanded="true"]')`, 'the second opening did not open');
  await move(900, 600);
  assert.equal(asked.get('/courses/serve'), 1);
  const unlisted = await until(whoseBox('[href="/unlisted"]'), 'regular link did not render');
  await move(unlisted.x, unlisted.y);
  await sleep(400);
  assert.equal(await evaluate('document.querySelector(\'[href="/unlisted"]\').getAttribute("aria-expanded")'), 'false');
  assert.deepEqual(errors, []);
});
