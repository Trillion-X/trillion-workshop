// The opening cover's first bytes (show/thread-cover threadCoverHtml): the cover element holds its first frame in markup
// (the straight thread, the needle at its end, the first quote), so a page paints the whole cover before its script runs;
// and with liftOnLoad a page with no app of its own lifts the cover once it has loaded and its type is ready, or at the
// latest timing_ms.lift_at_most after it began. A site that composed its own copy of this frame (on
// Nov 22 2026) lost it when its pages moved to new code, so the frame and the lift belong to the part itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { COVER_ELEMENT, COVER_GLOBAL, threadCoverHtml } from '../show/thread-cover/thread-cover.mjs';
import setup from '../show/thread-cover/thread-cover.json' with { type: 'json' };

const settings = {
  ...setup,
  label: 'Opening <the> "site"',
  quotes: [{ words: 'Hit through the ball & let it go.', by: 'Coach, <Lesson 1>' }, ...setup.quotes],
};

const scriptOf = (html) => {
  const opened = html.lastIndexOf('<script>');
  return html.slice(opened + '<script>'.length, html.lastIndexOf('</script>'));
};

test('the cover element holds its first frame: label, straight thread, needle and the first quote, escaped', () => {
  const html = threadCoverHtml(settings);
  const opened = html.indexOf(`<${COVER_ELEMENT} `);
  const closed = html.indexOf(`</${COVER_ELEMENT}>`);
  assert.ok(opened > 0 && closed > opened, 'the cover element comes after its rules');
  const element = html.slice(opened, closed);
  assert.match(element, /role="status" aria-label="Opening &lt;the&gt; &quot;site&quot;"/);
  assert.match(element, /class="thread-cover__still-thread"/);
  assert.match(element, /class="thread-cover__still-needle"><svg /);
  assert.doesNotMatch(element, /<\?xml/);
  assert.match(element, /Hit through the ball &amp; let it go\./);
  assert.match(element, /Coach, &lt;Lesson 1&gt;/);
  assert.ok(html.indexOf('<script>') > closed, 'the script runs after the frame is in the page');
});

test('the first frame lies where the drawn loop starts (thread-cover.json layout)', () => {
  const { layout } = setup;
  const html = threadCoverHtml(setup);
  const needle = `max(${layout.needle_min}px,${layout.needle_share * 100}vmin)`;
  assert.ok(html.includes(`.thread-cover__still-thread{position:absolute;left:${layout.left * 100}%;top:${layout.row * 100}%;`));
  assert.ok(html.includes(`width:calc(${(layout.right - layout.left) * 100}% - ${layout.needle_back} * ${needle})`));
  assert.ok(html.includes(`.thread-cover__still-needle{position:absolute;left:calc(${layout.right * 100}% - ${layout.needle_back} * ${needle});`));
  assert.ok(html.includes(`width:calc(2.2 * ${needle})`), 'the needle picture is 2.2 needle lengths wide (coverNeedleSvg)');
});

// Runs the cover's script under a host app (invariant 5), whose lift is a message the test can see, in a page whose load
// and type are driven by the test.
function runUnderHost(html, { readyState }) {
  const told = [];
  const timers = [];
  const listeners = {};
  let fontsReady;
  const window = {
    [`__${COVER_GLOBAL}Host`]: true,
    webkit: { messageHandlers: { [COVER_GLOBAL]: { postMessage: (message) => told.push(message) } } },
    addEventListener: (name, handler) => { listeners[name] = handler; },
  };
  const document = {
    readyState,
    querySelector: () => ({ remove() {} }),
    fonts: { ready: new Promise((done) => { fontsReady = done; }) },
  };
  const setTimeout = (handler, ms) => { timers.push({ handler, ms }); };
  vm.runInNewContext(scriptOf(html), { window, document, setTimeout, Promise });
  return { told, timers, listeners, fontsReady: () => fontsReady() };
}

test('without liftOnLoad the page waits for its app to lift the cover', async () => {
  const page = runUnderHost(threadCoverHtml(setup), { readyState: 'complete' });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(page.told, []);
  assert.equal(page.listeners.load, undefined);
  assert.deepEqual(page.timers.map((timer) => timer.ms), []);
});

test('with liftOnLoad the cover lifts once the page has loaded and its type is ready', async () => {
  const page = runUnderHost(threadCoverHtml(setup, { liftOnLoad: true }), { readyState: 'loading' });
  assert.equal(typeof page.listeners.load, 'function', 'it waits for the page to load');
  assert.deepEqual(page.told, []);
  page.listeners.load();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(page.told, [], 'loaded, but the type is not ready yet');
  page.fontsReady();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(page.told, ['ready']);
});

test('with liftOnLoad the cover lifts at the latest lift_at_most after it began, loaded or not', () => {
  const page = runUnderHost(threadCoverHtml(setup, { liftOnLoad: true }), { readyState: 'loading' });
  const bound = page.timers.find((timer) => timer.ms === setup.timing_ms.lift_at_most);
  assert.ok(bound, `a ${setup.timing_ms.lift_at_most} ms bound is set`);
  bound.handler();
  assert.deepEqual(page.told, ['ready']);
});
