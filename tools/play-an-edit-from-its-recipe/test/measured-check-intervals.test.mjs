import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { PGlite } from '@electric-sql/pglite';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { passChecker, progressOf, startPlayer } from '../do-work/play-an-edit.mjs';
import { prepared } from './prepared.mjs';

const identity = letter => '1f:' + letter.repeat(64);
const first = identity('a'), second = identity('b'), foreign = identity('c');
const piece = 'thing:fixture:piece:p';
const at = '2026-12-12T23:00:00Z';
const span = (start_s = 2.5, end_s = 6.25) => ({ start_s, end_s, passed: false });
const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
  spine: { segments: [{ id: 'one', kind: 'clip', source: 'fixture.mp4', in: 0, out: 25, frames: 750 }] } });
const html = readFileSync(process.env.PLAYER_INTERVAL_HTML ?? new URL('../do-work/player.html', import.meta.url), 'utf8');
const script = html.split('<script type="module">')[1].split('</script>')[0].replace(/^if \(named\.piece[^\n]*$/m, '');
const begin = html.indexOf('  // The comments made on this version at a second');
const end = html.indexOf('\n  showMaking();', begin);
assert.ok(begin >= 0 && end > begin, 'exercise the actual mounted progress handler');
const handler = html.slice(begin, end);
const makeElement = html.match(/  const make = [^\n]+;/)?.[0];
assert.ok(makeElement, 'use the actual player element factory');

// These controls supply DOM operations only. The actual HTML module creates every marker and its click handler.
class Control {
  attributes = new Map(); dataset = {}; style = {}; children = []; handlers = new Map();
  constructor(tag = 'div') { this.tagName = tag.toUpperCase(); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  append(...children) { this.children.push(...children); for (const child of children) child.parentElement = this; }
  replaceChildren(...children) { this.children = children; for (const child of children) child.parentElement = this; }
  addEventListener(name, listener) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), listener]); }
  click() { this.onclick?.({ preventDefault() {} }); for (const listener of this.handlers.get('click') ?? []) listener({ preventDefault() {} }); }
}

function page(fetch) {
  const controls = { moments: new Control(), 'stages-view': new Control() };
  const context = {
    document: { getElementById: id => controls[id], createElement: tag => new Control(tag) },
    location: { search: '?piece=p' }, URLSearchParams, window: { mountStages: () => () => {} },
    plan: { head: first }, total: 25, piece: 'p', main: { currentTime: 0, paused: false },
    unmountStages: null, makingGeneration: 0,
    at: (path, query) => path + '?piece=p&' + query,
    fetch,
  };
  context.following = { version: () => context.plan.head };
  vm.runInNewContext(script + '\n' + makeElement + '\n' + handler, context, { filename: 'actual-player-interval-handler.js' });
  const descendants = element => element.children.flatMap(child => [child, ...descendants(child)]);
  return { context, moments: controls.moments,
    buttons: () => descendants(controls.moments).filter(child => child.tagName === 'BUTTON') };
}

async function fixture({ strict = true } = {}) {
  const db = new PGlite(), other = new PGlite();
  const schema = `create table versions(id text, thing text, note jsonb, made_at timestamptz, generation integer);
    create table things(kind text, facts jsonb);
    create table piece_required_checks(kind text, check_id text, required boolean);
    create table piece_check_verdicts(file_identity text, check_id text, piece text, passed boolean, run text, at timestamptz, evidence jsonb);
    create table seeds(id text, at timestamptz, came_from jsonb);`;
  for (const store of [db, other]) await store.exec(schema);
  await db.query('insert into versions values ($1,$2,$3,$4,1),($5,$2,$3,$4,2),($6,$7,$8,$4,1)',
    [first, 'project_folder:p', { piece_id: piece }, at, second, foreign, 'project_folder:p-other', { piece_id: 'thing:fixture:piece:p-other' }]);
  await other.query('insert into versions values ($1,$2,$3,$4,1)', [first, 'project_folder:p', { piece_id: piece }, at]);
  const root = mkdtempSync(join(tmpdir(), 'player-failed-intervals-')), cache = join(root, 'p', 'preview-cache');
  const reads = [];
  const ask = async (database, sql, params) => {
    reads.push({ database, sql, params });
    return (await (database === 'fixture_client' ? db : database === 'other_client' ? other : assert.fail('Unexpected database ' + database)).query(sql, params)).rows;
  };
  const f = { db, other, reads, ask, previews: 0 };
  f.verdict = async ({ check = 'measured-failure', version = first, forPiece = piece, passed = false,
    status = 'failed', spans = [span()], evidence = {}, when = at, store = db, required = true } = {}) => {
    await store.query('insert into piece_required_checks select $1,$2,$3 where not exists(select 1 from piece_required_checks where check_id=$2)', ['Video', check, required]);
    await store.query('insert into piece_check_verdicts values ($1,$2,$3,$4,$5,$6,$7)',
      [version, check, forPiece, passed, null, when, { result: { status, evidence: 'PRIVATE source prose at 80 to 99 seconds' },
        spans, spans_source: { measured_cut: '/PRIVATE/producer/file.mov', check, passed: false, locations: 'where' }, ...evidence }]);
  };
  const pair = generateKeyPairSync('ed25519'), origin = 'https://review.example.test';
  f.token = team => {
    const body = [{ alg: 'EdDSA', kid: 'interval-fixture' }, { sub: 'fixture-user', email: 'member@example.test', emailVerified: true,
      iss: origin, aud: origin, exp: Date.now() / 1000 + 120, team_ids: [team] }]
      .map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
    return `Bearer ${body}.${sign(null, Buffer.from(body), pair.privateKey).toString('base64url')}`;
  };
  const access = strict ? { clientAccess: { client: 'fixture-client', database: 'fixture_client', team: 'fixture-team' },
    passCheck: passChecker({ keys: origin + '/api/auth/jwks', issuer: origin, audience: origin, teamClaim: 'team_ids' },
      async () => ({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'interval-fixture' }] })) } : {};
  const served = await startPlayer({ database: 'fixture_client', piece: 'p', cache, ...access }, {
    readHead: ({ piece, ref }) => ({ thing: 'project_folder:' + piece, ref, head: first, generation: 1,
      parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) }),
    readSmall: () => Buffer.from(edit), startStream: async () => ({ address: value => value, stop() {} }),
    preparePreview: prepared(async () => { f.previews++; const out = join(cache, 'preview.mp4'); writeFileSync(out, 'fixture');
      return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 7, mbps: 0.1 }; }),
    listen: () => ({ stop() {} }), ask,
  });
  f.headers = strict ? { Authorization: f.token('fixture-team') } : {};
  f.read = (version = first, of = 'p', headers = f.headers) => fetch(served.url + 'progress.json?' + new URLSearchParams({ piece: of, version }), { headers });
  f.progress = version => progressOf({ database: 'fixture_client', piece: 'p', version }, ask);
  f.close = async () => { served.server.closeAllConnections(); await new Promise(resolve => served.server.close(resolve));
    await db.close(); await other.close(); rmSync(root, { recursive: true, force: true }); };
  return f;
}

for (const strict of [false, true]) test(`stored measured intervals reach actual SQL, HTTP and seekable player controls in ${strict ? 'signed client' : 'legacy'} mode`, async () => {
  const f = await fixture({ strict });
  try {
    await f.verdict({ spans: [{ ...span(), private_path: '/PRIVATE/must-not-leave-server' }, span(10, 12)] });
    const answer = await f.read(); assert.equal(answer.status, 200); const data = await answer.json();
    assert.deepEqual(data.checks[0].spans, [span(), span(10, 12)]);
    assert.equal(JSON.stringify(data).includes('PRIVATE'), false, 'only numeric intervals leave the evidence owner');
    const h = page(() => f.read()); await h.context.showMaking();
    assert.equal(h.buttons().length, 2);
    const one = h.buttons()[0];
    assert.equal(one.type, 'button'); assert.equal(one.parentElement.style.left, '10%'); assert.equal(one.parentElement.style.width, '15%');
    assert.match(one.getAttribute('aria-label'), /measured failure/i);
    assert.match(one.getAttribute('aria-label'), /2\.5.*6\.25/);
    one.click(); assert.equal(h.context.main.currentTime, 2.5); assert.equal(h.context.main.paused, false);
    h.buttons()[1].click(); assert.equal(h.context.main.currentTime, 10);
    assert.equal(f.previews, 1, 'reading or seeking evidence does not prepare another preview');
  } finally { await f.close(); }
});

test('the exact-version newest verdict and same-instant failure preference determine intervals', async () => {
  const f = await fixture();
  try {
    await f.verdict({ when: '2026-12-12T20:00:00Z', spans: [span(1, 2)] });
    await f.verdict({ passed: true, status: 'passed', spans: [span(3, 4)] });
    assert.equal((await f.progress(first)).checks[0].spans?.length ?? 0, 0, 'an older failure cannot decorate the later pass');
    await f.verdict({ spans: [span(5, 6)] });
    assert.deepEqual((await f.progress(first)).checks[0].spans, [span(5, 6)], 'a simultaneous pass cannot hide the failure');
    await f.verdict({ version: second, spans: [span(7, 8)] });
    await f.verdict({ version: foreign, forPiece: 'thing:fixture:piece:p-other', spans: [span(18, 19)] });
    assert.deepEqual((await f.progress(second)).checks[0].spans, [span(7, 8)]);
    assert.deepEqual((await f.progress(first)).checks[0].spans, [span(5, 6)]);
  } finally { await f.close(); }
});

test('malformed, point-only, prose, successful and not-measured evidence never becomes a failed interval', async () => {
  const f = await fixture();
  try {
    const malformed = [null, 'prose 0 to 9', {}, { start_s: 1 }, { end_s: 2 }, { start_s: '1', end_s: 2, passed: false },
      span(-1, 2), span(2, 2), span(3, 2), span(1, 'Infinity'), { ...span(), passed: true }, { start_s: 1, end_s: 2 }];
    await f.verdict({ spans: [...malformed, span(0, 0.125), span(3.125, 3.75)] });
    await f.verdict({ check: 'not-measured', status: 'not-run', spans: [span()] });
    await f.verdict({ check: 'passed', passed: true, status: 'passed', spans: [span()] });
    await f.verdict({ check: 'prose-only', spans: null, evidence: { result: { status: 'failed', spans: [span()], evidence: 'Failure from 2.5 to 6.25 seconds' } } });
    await f.verdict({ check: 'unrequired', required: false, spans: [span()] });
    const data = await f.progress(first);
    assert.deepEqual(data.checks.find(row => row.check === 'measured-failure').spans, [span(0, 0.125), span(3.125, 3.75)]);
    for (const check of ['not-measured', 'passed', 'prose-only']) assert.equal(data.checks.find(row => row.check === check).spans?.length ?? 0, 0, check);
    assert.equal(data.checks.some(row => row.check === 'unrequired'), false);
  } finally { await f.close(); }
});

test('signed client admission precedes evidence reads and request headers cannot select another client store', async () => {
  const f = await fixture();
  try {
    await f.verdict(); await f.verdict({ store: f.other, spans: [span(17, 19)] });
    let count = f.reads.length;
    assert.equal((await f.read(first, 'p', {})).status, 401);
    assert.equal((await f.read(first, 'p', { Authorization: f.token('another-team') })).status, 403);
    assert.equal(f.reads.length, count, 'no version or verdict query runs before admission');
    const answer = await f.read(first, 'p', { ...f.headers, 'x-client': 'other-client', 'x-database': 'other_client' });
    assert.equal(answer.status, 200); assert.deepEqual((await answer.json()).checks[0].spans, [span()]);
    assert.ok(f.reads.every(row => row.database === 'fixture_client'));
    const absent = await f.read(foreign, 'p'); assert.notEqual(absent.status, 200);
    assert.equal(JSON.stringify(await absent.json()).includes('spans'), false);
  } finally { await f.close(); }
});

test('old or mismatched progress cannot place or seek intervals on a different displayed version', async () => {
  const pending = [];
  const h = page(url => new Promise(resolve => pending.push({ url, resolve })));
  const reply = (version, spans = [span()], of = 'p') => ({ ok: true, json: async () => ({ piece: of, version, feedback: [], checks: [{ check: 'measured-failure', state: 'failed', spans }] }) });
  const firstRead = h.context.showMaking(); pending[0].resolve(reply(first)); await firstRead;
  assert.equal(h.buttons().length, 1); const oldButton = h.buttons()[0];
  h.context.following.version = () => null; oldButton.click();
  assert.equal(h.context.main.currentTime, 0, 'a media handoff cannot seek through the old interval');
  h.context.plan = { head: second }; h.context.following.version = () => second;
  const next = h.context.showMaking();
  assert.equal(h.buttons().length, 0, 'the old intervals leave as soon as the newly displayed version starts reading');
  pending[1].resolve(reply(second, [span(8, 10)])); await next;
  h.buttons()[0].click(); assert.equal(h.context.main.currentTime, 8);
  oldButton.click(); assert.equal(h.context.main.currentTime, 8, 'a detached old control remains fenced');
  const stale = h.context.showMaking(), fresh = h.context.showMaking();
  pending[3].resolve(reply(second, [span(11, 12)])); await fresh;
  const shown = h.buttons()[0]; pending[2].resolve(reply(first)); await stale;
  assert.equal(h.buttons()[0], shown);
  for (const wrong of [reply(first), reply(second, [span()], 'another-piece')]) {
    const read = h.context.showMaking(); pending.at(-1).resolve(wrong); await read;
    assert.equal(h.buttons()[0], shown, 'foreign response cannot replace the last valid same-view evidence');
  }
});

test('the actual UI refuses out-of-duration or malformed intervals while retaining valid timed feedback', async () => {
  const body = { piece: 'p', version: first, feedback: [{ version: first, seconds: 5 }], checks: [
    { check: 'bad', state: 'failed', spans: [span(-1, 2), span(0, 26), span(25, 26), span(4, 4), span(1, Infinity), { ...span(), passed: true }, null] },
    { check: 'passed', state: 'passed', spans: [span()] },
    { check: '<img src=x onerror=bad()>', state: 'failed', spans: [span(0, 25)] },
  ] };
  const h = page(async () => ({ ok: true, json: async () => body })); await h.context.showMaking();
  assert.equal(h.buttons().length, 1); assert.equal(h.buttons()[0].parentElement.style.left, '0%'); assert.equal(h.buttons()[0].parentElement.style.width, '100%');
  assert.match(h.buttons()[0].getAttribute('aria-label'), /img src=x/);
  assert.equal(h.buttons()[0].innerHTML, undefined, 'a check name is never HTML');
  assert.equal(h.moments.children.filter(child => child.className === 'said').length, 1);
  const before = h.buttons()[0]; h.context.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await h.context.showMaking(); assert.equal(h.buttons()[0], before, 'a failed refresh keeps the last valid same-view evidence');
  h.context.main.currentTime = 5; before.click(); assert.equal(h.context.main.currentTime, 0, 'a retained same-view interval remains seekable');
});

test('the existing stages polling adapter refreshes a same-head verdict and coalesces an initial read', async () => {
  let body = { piece: 'p', version: first, feedback: [], checks: [] }, resolveMarks;
  let markReads = 0, stageReads = 0, options, mounting;
  const h = page(async url => {
    if (url.startsWith('stages.json?')) { stageReads++; return { ok: true, text: async () => '{"tasks":[],"changes":[]}' }; }
    markReads++;
    if (markReads === 1) return new Promise(resolve => { resolveMarks = resolve; });
    return { ok: true, json: async () => body };
  });
  h.context.window.mountStages = (_element, props) => { options = props; assert.equal(typeof props.ask, 'function', 'the existing polling lifecycle receives the marker adapter'); mounting = props.ask(props.dataUrl); return () => {}; };
  const opened = h.context.showMaking();
  assert.equal(markReads, 1, 'mounting and initial rendering share one progress read');
  await mounting;
  assert.equal(h.buttons().length, 0, 'valid task data does not wait for a slow marker source');
  resolveMarks({ ok: true, json: async () => body }); await opened;
  assert.equal(h.buttons().length, 0);
  body = { ...body, checks: [{ check: 'arrived-without-head-change', state: 'failed', spans: [span(4, 6)] }] };
  assert.equal(options.intervalMs, 15000);
  await options.ask(options.dataUrl);
  assert.equal(markReads, 2); assert.equal(stageReads, 2);
  assert.equal(h.context.plan.head, first);
  assert.equal(h.buttons().length, 1, 'a newly arrived verdict is drawn by the existing stages read cycle');
  h.buttons()[0].click(); assert.equal(h.context.main.currentTime, 4);
});

test('an old or unmounted polling cycle cannot restore obsolete markers or launch another progress read', async () => {
  const pending = [], mounts = [];
  const h = page(async url => {
    if (url.startsWith('stages.json?')) return { ok: true, text: async () => '{"tasks":[],"changes":[]}' };
    return new Promise(resolve => pending.push({ url, resolve }));
  });
  h.context.window.mountStages = (_element, options) => { mounts.push(options); return () => {}; };
  const reply = (version, start) => ({ ok: true, json: async () => ({ piece: 'p', version, feedback: [], checks: [{ check: 'failure', state: 'failed', spans: [span(start, start + 1)] }] }) });
  const firstRead = h.context.showMaking(); pending[0].resolve(reply(first, 1)); await firstRead;
  const oldCycle = mounts[0].ask(mounts[0].dataUrl);
  h.context.plan = { head: second }; const nextView = h.context.showMaking();
  pending[2].resolve(reply(second, 8)); await nextView; const current = h.buttons()[0];
  pending[1].resolve(reply(first, 2)); await oldCycle;
  assert.equal(h.buttons()[0], current, 'the completed old poll cannot redraw after the new view');
  const activeCycle = mounts[1].ask(mounts[1].dataUrl);
  h.context.unmountStages(); pending[3].resolve(reply(second, 10)); await activeCycle;
  await new Promise(setImmediate);
  assert.equal(h.buttons()[0], current, 'unmount ends the associated marker lifecycle');
  const reads = pending.length;
  await assert.rejects(mounts[1].ask(mounts[1].dataUrl), /view has changed/);
  assert.equal(pending.length, reads);
});

test('a newly stored same-version failure reaches the existing poll after the actual HTTP cache expires', async () => {
  const f = await fixture(), now = Date.now;
  let options;
  try {
    await f.verdict({ passed: true, status: 'passed', spans: [] });
    const h = page(url => url.startsWith('progress.json?') ? f.read() : Promise.resolve({ ok: true, text: async () => '{"tasks":[],"changes":[]}' }));
    h.context.window.mountStages = (_element, props) => { options = props; return () => {}; };
    await h.context.showMaking(); assert.equal(h.buttons().length, 0);
    await f.verdict({ when: '2026-12-12T23:01:00Z', spans: [span(3, 5)] });
    assert.equal((await (await f.read()).json()).checks[0].state, 'passed', 'the existing bounded cache is retained');
    Date.now = () => now() + 60001;
    await options.ask(options.dataUrl);
    const deadline = now() + 2000;
    while (!h.buttons().length && now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(h.buttons().length, 1);
    h.buttons()[0].click(); assert.equal(h.context.main.currentTime, 3);
    assert.equal(h.context.plan.head, first);
    h.context.unmountStages();
  } finally { Date.now = now; await f.close(); }
});
