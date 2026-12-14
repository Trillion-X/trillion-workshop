import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// Use the task page's existing declared DOM test dependency and its actual shipped mount bundle. No task-page lifecycle
// is copied here: real React effects own visible-tab polling, read coalescing and unmount cleanup.
const requireTaskPage = createRequire(new URL('../../see-what-is-being-worked-on/package.json', import.meta.url));
const { JSDOM } = requireTaskPage('jsdom');
const html = readFileSync(process.env.PLAYER_INTERVAL_HTML ?? new URL('../do-work/player.html', import.meta.url), 'utf8');
const stages = readFileSync(new URL('../pages/stages.js', import.meta.url), 'utf8');
const script = html.split('<script type="module">')[1].split('</script>')[0].replace(/^if \(named\.piece[^\n]*$/m, '');
const start = html.indexOf('  // The comments made on this version at a second');
const end = html.indexOf('\n  showMaking();', start);
const makeElement = html.match(/  const make = [^\n]+;/)?.[0];
assert.ok(start >= 0 && end > start && makeElement);
const identity = letter => '1f:' + letter.repeat(64);
const first = identity('a'), second = identity('b');
const evidence = (version, start_s) => ({ piece: 'p', version, feedback: [], checks: start_s === null ? []
  : [{ check: 'measured-failure', state: 'failed', spans: [{ start_s, end_s: start_s + 1, passed: false }] }] });
const waitFor = async predicate => {
  const until = Date.now() + 3000;
  while (!predicate() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), 'the actual mounted page reached the expected state');
};

function page() {
  const dom = new JSDOM(html, { url: 'https://review.example.test/?piece=p', runScripts: 'outside-only' });
  const { window } = dom, timers = new Map(); let timer = 0;
  window.document.getElementById('full').hidden = false;
  // This fixture starts after metadata has loaded, when the playback bar is available.
  window.document.getElementById('media-status').hidden = true;
  const h = { dom, window, timers, visible: 'visible', marks: 0, reads: 0, body: evidence(first, null), hold: null };
  Object.defineProperty(window.document, 'visibilityState', { configurable: true, get: () => h.visible });
  window.setInterval = callback => { const id = ++timer; timers.set(id, callback); return id; };
  window.clearInterval = id => timers.delete(id);
  Object.assign(window, { plan: { head: first }, total: 25, piece: 'p', main: window.document.createElement('video'),
    unmountStages: null, makingGeneration: 0, at: (path, query) => path + '?piece=p&' + query,
    fetch: async url => {
      if (url.startsWith('stages.json?')) { h.reads++; return { ok: true, text: async () => JSON.stringify({ tasks: [], changes: [], statuses: [], shows: [] }) }; }
      h.marks++;
      if (h.hold) { const hold = h.hold; h.hold = null; return new Promise(resolve => { hold.resolve = resolve; }); }
      return { ok: true, json: async () => h.body };
    },
  });
  window.following = { version: () => window.plan.head };
  window.eval(stages);
  assert.equal(typeof window.mountStages, 'function', 'the shipped stages bundle supplies its real mount');
  window.eval(script + '\n' + makeElement + '\n' + html.slice(start, end));
  h.buttons = () => [...window.document.querySelectorAll('#moments button')];
  h.visibility = value => { h.visible = value; window.document.dispatchEvent(new window.Event('visibilitychange')); };
  h.tick = () => { for (const callback of [...timers.values()]) callback(); };
  h.close = async () => { window.unmountStages?.(); await new Promise(resolve => setTimeout(resolve, 10)); dom.window.close(); };
  return h;
}

test('the actual shipped task mount refreshes same-version markers only through its visible polling lifecycle', async () => {
  const h = page();
  try {
    await h.window.showMaking(); await waitFor(() => h.timers.size === 1 && h.reads > 0);
    h.visibility('hidden'); assert.equal(h.timers.size, 0);
    const before = h.marks; h.body = evidence(first, 6); h.body.checks[0].spans[0].end_s = 6.125; h.tick();
    await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(h.marks, before);
    h.visibility('visible'); await waitFor(() => h.buttons().length === 1);
    assert.equal(h.timers.size, 1, 'there is one existing task-page timer, not another interval timer');
    assert.equal(h.buttons()[0].parentElement.style.width, '0.5%', 'the visible measured range is never widened for its hit target');
    assert.equal(h.window.getComputedStyle(h.buttons()[0]).minWidth, '24px');
    h.buttons()[0].click(); assert.equal(h.window.main.currentTime, 6);
    assert.equal(h.window.plan.head, first);
    const focused = h.buttons()[0]; focused.focus();
    assert.equal(h.window.document.activeElement, focused, 'the visible interval accepts keyboard focus');
    const marksBefore = h.marks;
    h.tick(); await waitFor(() => h.marks > marksBefore); await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(h.window.document.activeElement, focused, 'an unchanged poll must not replace the focused interval control');
    const focusedKey = focused.dataset.interval;
    h.body = { ...h.body, feedback: [{ id: 'new-comment', version: first, seconds: 3 }] };
    h.tick(); await waitFor(() => h.window.document.querySelectorAll('#moments .said').length === 1);
    assert.equal(h.window.document.activeElement.dataset.interval, focusedKey, 'new feedback preserves the still-valid focused interval');
    h.body = evidence(first, null); h.tick(); await waitFor(() => h.buttons().length === 0);
    assert.equal(h.window.document.activeElement, h.window.document.getElementById('scrub'), 'a removed focused interval returns focus to the video position control');
    h.body = evidence(first, 6); h.tick(); await waitFor(() => h.buttons().length === 1);
    const held = {}; h.hold = held; h.tick(); await waitFor(() => typeof held.resolve === 'function');
    h.buttons()[0].focus();
    h.window.plan = { head: second }; h.body = evidence(second, 12);
    const changing = h.window.showMaking();
    assert.equal(h.window.document.activeElement, h.window.document.getElementById('scrub'), 'a focused obsolete version marker returns to the position control at handoff');
    await changing; await waitFor(() => h.buttons()[0]?.getAttribute('aria-label').includes('12 to 13'));
    const shown = h.buttons()[0];
    held.resolve({ ok: true, json: async () => evidence(first, 3) });
    await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(h.buttons()[0], shown);
    h.window.unmountStages(); await waitFor(() => h.timers.size === 0);
    const stopped = h.marks; h.visibility('hidden'); h.visibility('visible'); h.tick();
    await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(h.marks, stopped);
  } finally { await h.close(); }
});

test('a held interval source does not stop the real task mount from displaying its valid response', async () => {
  const h = page(), held = {}; h.hold = held;
  try {
    const opening = h.window.showMaking();
    await waitFor(() => h.window.document.getElementById('stages-view').textContent.includes('No changes yet.'));
    assert.equal(h.marks, 1, 'the real mount and initial marker view share the pending read');
    held.resolve({ ok: true, json: async () => evidence(first, 4) }); await opening;
    assert.equal(h.buttons().length, 1);
  } finally { await h.close(); }
});
