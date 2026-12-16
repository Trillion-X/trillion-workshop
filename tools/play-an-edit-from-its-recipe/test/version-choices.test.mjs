import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { startPlayer } from '../do-work/play-an-edit.mjs';
import { prepared } from './prepared.mjs';
const html = readFileSync(new URL('../do-work/player.html', import.meta.url), 'utf8');
const script = html.split('<script type="module">')[1].split('</script>')[0].replace(/^if \(named\.piece[^\n]*$/m, '');
const identity = letter => '1f:' + letter.repeat(64);
class Control {
  handlers = new Map(); children = []; open = false; disabled = false; hidden = false; value = '';
  addEventListener(name, handler, options = {}) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), { handler, once: options.once }]); }
  async fire(name) {
    const handlers = this.handlers.get(name) ?? [];
    this.handlers.set(name, handlers.filter(item => !item.once));
    for (const { handler } of handlers) await handler({});
  }
  replaceChildren(...children) { this.children = children; this.value = children.find(item => item.selected)?.value ?? children[0]?.value ?? ''; }
  showModal() { this.open = true; }
  close() { this.open = false; for (const { handler } of this.handlers.get('close') ?? []) handler({}); }
  focus() { this.focused = !this.disabled; }
}
function page(read, beforeNavigate = () => true, ref = 'main') {
  const controls = Object.fromEntries(['choose-version', 'choose', 'refs', 'versions', 'retry-versions'].map(id => [id, new Control()]));
  const location = { search: '' };
  const context = { document: { getElementById: id => controls[id], createElement: () => ({}) }, location, URLSearchParams, window: {} };
  vm.runInNewContext(script, context, { filename: 'actual-player-module.js' });
  const main = { paused: false, pause() { this.paused = true; } };
  const controller = context.enableVersionChoices({ main, piece: 'forehand', ref, version: () => identity('a'), read, beforeNavigate });
  return { ...controls, location, main, controller, final: context.keptFinalForSelection, readForView: context.readForView };
}
const choices = { piece: 'forehand', refs: [{ ref: 'main', head: identity('a') }, { ref: 'try/one', head: identity('b') }],
  versions: [{ id: identity('a'), generation: 2, label: 'v36', made_at: '2026-12-12T12:00:00Z' },
    { id: identity('b'), generation: 1, label: 'v35', made_at: '2026-12-11T12:00:00Z' }] };
const settle = () => new Promise(setImmediate);

test('the actual history control opens choices and selects a version or live line without changing the piece', async () => {
  const h = page(async () => choices);
  await h['choose-version'].fire('click'); await settle();
  assert.equal(h.choose.open, true);
  assert.equal(h.main.paused, true);
  assert.deepEqual(h.refs.children.map(row => row.textContent), ['Current version', 'try/one']);
  assert.equal(h.refs.focused, true, 'the select receives focus only after it is enabled');
  assert.equal(h.versions.value, identity('a'));
  h.versions.value = identity('b'); await h.versions.fire('change');
  assert.equal(h.location.search, '?piece=forehand&ref=' + encodeURIComponent(identity('b')));
  assert.equal(h.choose.open, false);
  await h['choose-version'].fire('click'); await settle();
  h.refs.value = 'main'; await h.refs.fire('change');
  assert.equal(h.location.search, '?piece=forehand&ref=main');
});

test('Current version reaches main when the actual server starts the same piece on another ref', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'player-current-ref-'));
  const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
    spine: { segments: [{ id: 'one', kind: 'clip', source: 'fixture.mp4', in: 0, out: 1, frames: 30 }] } });
  const asked = [];
  let server;
  try {
    const reads = {
      readHead: ({ piece, ref }) => {
        asked.push(ref);
        return { thing: 'project_folder:' + piece, ref, head: identity(ref === 'main' ? 'a' : 'b'), generation: 1,
          parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) };
      },
      readSmall: () => Buffer.from(edit),
      startStream: async () => ({ address: id => id, stop() {} }),
      preparePreview: prepared(async ({ cache }) => {
        const out = join(cache, 'fixture.mp4');
        writeFileSync(out, 'fixture');
        return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 7, mbps: 0.1 };
      }),
      ask: async () => [],
      listen: () => ({ stop() {} }),
    };
    const player = await startPlayer({ database: 'fixture', piece: 'forehand', ref: 'try/one',
      cache: join(folder, 'forehand', 'preview-cache') }, reads);
    server = player.server;
    assert.equal(player.state.head, identity('b'));
    const h = page(async () => choices, () => true, 'try/one');
    await h['choose-version'].fire('click'); await settle();
    h.refs.value = 'main'; await h.refs.fire('change');
    const response = await fetch(player.url + 'plan.json' + h.location.search);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).head, identity('a'), 'the selected main head reaches the actual HTTP ref resolver');
    assert.deepEqual(asked, ['try/one', 'main']);
  } finally {
    server?.closeAllConnections(); server?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a version read failure can be retried and never leaves old selectable rows looking current', async () => {
  let count = 0;
  const h = page(async () => { if (++count === 1) throw new Error('offline'); return choices; });
  await h['choose-version'].fire('click'); await settle();
  assert.equal(h['retry-versions'].hidden, false);
  assert.equal(h.versions.disabled, true);
  await h['retry-versions'].fire('click');
  assert.equal(h['retry-versions'].hidden, true);
  assert.equal(h.versions.disabled, false);
  assert.equal(h.versions.children.length, 2);
});

test('late and closed-dialog version responses cannot replace the newest choices', async () => {
  const pending = [];
  const h = page(() => new Promise(resolve => pending.push(resolve)));
  await h['choose-version'].fire('click');
  const second = h.controller.refresh();
  pending[1]({ ...choices, versions: choices.versions.slice(0, 1) }); await second;
  pending[0](choices); await settle();
  assert.equal(h.versions.children.length, 1);
  const closed = h.controller.refresh(); h.choose.close();
  pending[2](choices); await closed;
  assert.equal(h.versions.disabled, true, 'a detached response did not make closed stale controls selectable');
});

test('a draft or uncertain comment prevents version navigation without losing its existing composer', async () => {
  let guarded = 0;
  const h = page(async () => choices, () => { guarded++; return false; });
  await h['choose-version'].fire('click'); await settle();
  h.versions.value = identity('b'); await h.versions.fire('change');
  assert.equal(guarded, 1);
  assert.equal(h.location.search, '');
  assert.equal(h.choose.open, false);
});

test('explicit current and historical selections reuse their kept finals instead of starting a preview render', () => {
  const h = page(async () => choices);
  const current = { piece: 'forehand', head: identity('a'), final: identity('f'), name: 'Forehand' };
  const old = { ...choices, versions: [{ id: identity('b'), generation: 1, final: identity('e') }] };
  assert.equal(h.final({ piece: 'forehand', ref: null, all: [current] }), current);
  assert.equal(h.final({ piece: 'forehand', ref: identity('a'), all: [current], choices: old }), current);
  const historical = h.final({ piece: 'forehand', ref: identity('b'), all: [current], choices: old });
  assert.equal(historical.head, identity('b')); assert.equal(historical.final, identity('e'));
  assert.equal(h.final({ piece: 'forehand', ref: identity('b'), all: [current], choices }), null);
  assert.equal(h.final({ piece: 'forehand', ref: identity('9'), all: [current], choices: old }), null);
});

test('an initial version read failure waits for an explicit retry of the same request without falling through to playback', async () => {
  const h = page(async () => choices);
  const retry = new Control();
  let attempts = 0, landed = false;
  const pending = h.readForView(async () => {
    attempts++;
    if (attempts < 3) throw new Error('The requested version is temporarily unreadable.');
    return choices;
  }, retry).then(answer => { landed = true; return answer; });
  await settle();
  assert.equal(attempts, 1); assert.equal(landed, false);
  assert.equal(retry.hidden, false); assert.equal(retry.focused, true);
  await retry.fire('click'); await settle();
  assert.equal(attempts, 2); assert.equal(landed, false); assert.equal(retry.hidden, false);
  await retry.fire('click');
  assert.equal(await pending, choices);
  assert.equal(attempts, 3); assert.equal(retry.hidden, true);
});
