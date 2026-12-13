import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { test } from 'node:test';
import { ACCESS_CAPTURE_BYTES, ACCESS_CAPTURE_MS, accessCheckPage, captureAccessObservation, mountAccessCapture } from '../do-work/access-check.mjs';

// These are local synthetic transport/DOM fixtures, not production accounts,
// memberships, captures or live-browser evidence. Reuse the task page's declared
// DOM dependency; production module/page code is imported without modification.
const requireTaskPage = createRequire(new URL('../../see-what-is-being-worked-on/package.json', import.meta.url));
const { JSDOM } = requireTaskPage('jsdom');
const FAILURE = 'The access check could not finish. Reload this page and try again.';
const hash = value => createHash('sha256').update(value).digest('hex');
const context = Object.freeze({
  protocol: 'review-client-access-capture-context/1', user_id: 'synthetic-owner-one', player_commit: 'a'.repeat(40),
  piece: 'synthetic-own-piece', excluded_piece: 'synthetic-foreign-piece', excluded_version: '1f:' + 'b'.repeat(64),
  source_sha256: hash('synthetic-source'), evidence_sha256: hash('synthetic-evidence'), admission_sha256: hash('synthetic-admission'),
  binding_sha256: hash('synthetic-binding'), account_sha256: hash('synthetic-owner-one'),
});
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const waitFor = async condition => {
  const until = Date.now() + 3000;
  while (!condition() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(condition(), 'the actual mounted capture reached the expected bounded state');
};

async function fixture(t, handler = null) {
  const h = { requests: [], calls: [], handler, receipts: 0, sockets: new Set() };
  h.normal = (request, response, body = null) => {
    const path = new URL(request.url, 'http://local.invalid').pathname;
    const root = path === '/', negative = path === '/tile.mp4';
    const headers = {
      'content-type': root ? 'text/html; charset=utf-8' : 'application/json',
      'x-review-client-access-mode': 'staged', 'x-review-client-access-binding': context.binding_sha256,
      'x-review-player-source': context.source_sha256, 'x-review-client-access-evidence-source': context.evidence_sha256,
      'x-review-client-access-gate': context.admission_sha256, 'x-review-client-access-account': context.account_sha256,
      'x-review-client-access-decision': root ? 'email-admitted' : negative ? 'client-version-excluded' : 'membership-admitted',
      'x-review-client-access-receipt': (++h.receipts).toString(16).padStart(32, '0'),
      'set-cookie': 'synthetic_transport_only=COOKIE_PRIVATE; SameSite=Strict', 'x-private-body-note': 'HEADER_PRIVATE',
    };
    if (!root) headers['x-review-client-access-check'] = 'passed';
    response.writeHead(negative ? 404 : 200, headers);
    if (body !== false) response.end(body ?? (root ? '<!doctype html><p>BODY_PRIVATE</p>' : JSON.stringify({ body: 'BODY_PRIVATE' })));
  };
  h.server = createServer((request, response) => {
    h.requests.push({ method: request.method, path: request.url });
    if (h.handler?.(request, response, h) !== true) h.normal(request, response);
  });
  h.server.on('connection', socket => { h.sockets.add(socket); socket.on('close', () => h.sockets.delete(socket)); });
  h.server.listen(0, '127.0.0.1'); await once(h.server, 'listening');
  h.origin = 'http://127.0.0.1:' + h.server.address().port;
  h.fetch = (url, options) => {
    h.calls.push({ url, method: options.method, credentials: options.credentials, redirect: options.redirect,
      cache: options.cache, referrerPolicy: options.referrerPolicy, keys: Object.keys(options), signal: options.signal });
    return fetch(url, options);
  };
  t.after(async () => {
    h.server.closeAllConnections();
    await new Promise(resolve => h.server.close(resolve));
  });
  return h;
}

function mounted(t, h) {
  const dom = new JSDOM(accessCheckPage(context), { url: h.origin + '/access-check?source=' + context.player_commit });
  const { window } = dom, document = window.document;
  const stop = mountAccessCapture(document, context, h.fetch);
  t.after(() => { stop(); window.close(); });
  return { dom, window, document, stop, button: document.getElementById('capture'),
    status: document.getElementById('capture-status'), output: document.getElementById('access-observation') };
}

test('actual chunked responses finish before the next request or observation is published', async t => {
  const started = deferred(), release = deferred();
  const h = await fixture(t, (request, response, f) => {
    if (request.url !== '/') return false;
    f.normal(request, response, false); response.write('<!doctype html><p>BODY_PRIVATE'); started.resolve();
    release.promise.then(() => response.end('</p>')); return true;
  });
  let settled = false;
  const pending = captureAccessObservation(context, { origin: h.origin, fetch: h.fetch }).finally(() => { settled = true; });
  await started.promise; await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(settled, false, 'headers and a partial body do not complete the observation');
  assert.equal(h.calls.length, 1, 'the next target waits for the whole preceding body');
  release.resolve(); const value = await pending;
  assert.equal(value.checks.length, 3); assert.equal(h.calls.length, 3);
  for (const call of h.calls) {
    assert.ok(call.url.startsWith(h.origin + '/'));
    assert.deepEqual({ method: call.method, credentials: call.credentials, redirect: call.redirect, cache: call.cache, referrerPolicy: call.referrerPolicy },
      { method: 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
    assert.equal(call.keys.includes('headers'), false, 'the capture cannot supply a token or a caller header');
  }
  const kept = JSON.stringify(value);
  for (const privateText of ['BODY_PRIVATE', 'COOKIE_PRIVATE', 'HEADER_PRIVATE', 'set-cookie', 'x-private-body-note']) assert.equal(kept.includes(privateText), false);
});

test('an actual redirect is not followed or recorded as an ordinary successful owner response', async t => {
  const h = await fixture(t, (request, response) => {
    if (request.url !== '/') return false;
    response.writeHead(302, { Location: '/sign-in?private=DO_NOT_EXPORT' }); response.end('PRIVATE_REDIRECT_BODY'); return true;
  });
  await assert.rejects(captureAccessObservation(context, { origin: h.origin, fetch: h.fetch }), error => error.message === FAILURE);
  assert.deepEqual(h.requests.map(request => request.path), ['/']);
});

test('declared oversize and streamed oversize bodies both refuse without requesting the next target', async t => {
  for (const declared of [true, false]) await t.test(declared ? 'declared body length' : 'counted chunk bytes', async child => {
    const h = await fixture(child, (request, response, f) => {
      if (request.url !== '/') return false;
      if (declared) {
        response.setHeader('Content-Length', ACCESS_CAPTURE_BYTES + 1); f.normal(request, response, false); response.flushHeaders();
      } else { f.normal(request, response, false); response.end(Buffer.alloc(ACCESS_CAPTURE_BYTES + 1, 65)); }
      return true;
    });
    await assert.rejects(captureAccessObservation(context, { origin: h.origin, fetch: h.fetch }), error => error.message === FAILURE);
    assert.equal(h.calls.length, 1);
  });
});

test('a prematurely closed real response cannot become a partial successful triplet or expose its body/error', async t => {
  const h = await fixture(t, (request, response, f) => {
    if (request.url !== '/plan.json?piece=synthetic-own-piece&__review_client_access_check=1') return false;
    response.setHeader('Content-Length', '1000'); f.normal(request, response, false); response.write('BODY_PRIVATE');
    setTimeout(() => response.destroy(new Error('PRIVATE_TRANSPORT_DETAIL')), 10); return true;
  });
  await assert.rejects(captureAccessObservation(context, { origin: h.origin, fetch: h.fetch }), error => error.message === FAILURE);
  assert.equal(h.calls.length, 2, 'a failed second response never reaches the negative target');
});

test('external cancellation aborts an actual pending response and makes no follow-up request', async t => {
  const started = deferred(), closed = deferred();
  const h = await fixture(t, (request, response, f) => {
    if (request.url !== '/') return false;
    f.normal(request, response, false); response.write('<p>BODY_PRIVATE'); response.once('close', closed.resolve); started.resolve(); return true;
  });
  const controller = new AbortController();
  const pending = captureAccessObservation(context, { origin: h.origin, fetch: h.fetch, signal: controller.signal });
  const refused = assert.rejects(pending, error => error.message === FAILURE);
  await started.promise; controller.abort(); await refused; await closed.promise;
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].signal.aborted, true);
});

test('the production deadline aborts a real stalled body without a thirty-second test sleep', async t => {
  const started = deferred(), closed = deferred();
  const h = await fixture(t, (request, response, f) => {
    if (request.url !== '/') return false;
    f.normal(request, response, false); response.write('<p>BODY_PRIVATE'); response.once('close', closed.resolve); started.resolve(); return true;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = captureAccessObservation(context, { origin: h.origin, fetch: h.fetch });
    const refused = assert.rejects(pending, error => error.message === FAILURE);
    await started.promise; t.mock.timers.tick(ACCESS_CAPTURE_MS);
    await refused; await closed.promise; assert.equal(h.calls.length, 1); assert.equal(h.calls[0].signal.aborted, true);
  } finally { t.mock.timers.reset(); }
});

test('the actual page clears its prior safe DOM result before retry and leaves no partial result after failure', async t => {
  const h = await fixture(t), p = mounted(t, h);
  p.button.click(); await waitFor(() => !p.output.hidden);
  assert.equal(p.output.tagName, 'PRE'); assert.equal(p.output.hasAttribute('contenteditable'), false);
  assert.equal(p.output.children.length, 0, 'the observation is text, not interpreted markup');
  const first = JSON.parse(p.output.textContent); assert.equal(first.checks.length, 3);
  assert.ok(Buffer.byteLength(p.output.textContent) < 65536, 'the existing owner can accept the bounded observation file');
  assert.match(p.status.textContent, /Verification is still required/);
  const started = deferred(); let held;
  h.handler = (request, response, f) => {
    if (request.url !== '/') return false;
    f.normal(request, response, false); response.write('<p>BODY_PRIVATE'); held = response; started.resolve(); return true;
  };
  p.button.click();
  assert.equal(p.output.hidden, true); assert.equal(p.output.textContent, ''); assert.equal(p.button.disabled, true);
  await started.promise; held.destroy();
  await waitFor(() => !p.button.disabled);
  assert.equal(p.status.textContent, FAILURE); assert.equal(p.output.hidden, true); assert.equal(p.output.textContent, '');
});

test('double clicks while one actual request is pending start only one triplet', async t => {
  const started = deferred(), release = deferred();
  const h = await fixture(t, (request, response, f) => {
    if (request.url !== '/') return false;
    f.normal(request, response, false); response.write('<p>BODY_PRIVATE'); started.resolve(); release.promise.then(() => response.end('</p>')); return true;
  }), p = mounted(t, h);
  p.button.click(); p.button.dispatchEvent(new p.window.Event('click')); await started.promise;
  assert.equal(h.calls.length, 1); assert.equal(p.output.hidden, true);
  release.resolve(); await waitFor(() => !p.output.hidden);
  assert.equal(h.calls.length, 3); assert.equal(JSON.parse(p.output.textContent).checks.length, 3);
});

test('pagehide cancels a real pending request and suppresses late DOM publication', async t => {
  const started = deferred(), closed = deferred();
  const h = await fixture(t, (request, response, f) => {
    if (request.url !== '/') return false;
    f.normal(request, response, false); response.write('<p>BODY_PRIVATE'); response.once('close', closed.resolve); started.resolve(); return true;
  }), p = mounted(t, h);
  p.button.click(); await started.promise;
  p.window.dispatchEvent(new p.window.PageTransitionEvent('pagehide', { persisted: true }));
  await closed.promise;
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].signal.aborted, true);
  assert.equal(p.output.hidden, true); assert.equal(p.output.textContent, '');
});

test('a page restored from browser back/forward cache clears old observations and can capture again', async t => {
  const h = await fixture(t), p = mounted(t, h);
  p.button.click(); await waitFor(() => !p.output.hidden);
  const first = p.output.textContent; assert.ok(first.length > 0); const before = h.calls.length;
  p.window.dispatchEvent(new p.window.PageTransitionEvent('pagehide', { persisted: true }));
  p.window.dispatchEvent(new p.window.PageTransitionEvent('pageshow', { persisted: true }));
  p.button.click();
  assert.deepEqual({ old_output_hidden: p.output.hidden, old_output_cleared: p.output.textContent === '', request_started: h.calls.length === before + 1 },
    { old_output_hidden: true, old_output_cleared: true, request_started: true },
    'the restored page must not show old receipts beside an inert capture button');
  await waitFor(() => !p.output.hidden);
  assert.notEqual(p.output.textContent, first);
});

test('a delayed completion from before pagehide cannot overwrite a newer restored capture', async t => {
  const h = await fixture(t), firstHeaders = deferred(), releaseOld = deferred();
  const nativeRequest = h.fetch; let requests = 0, oldReceipt;
  // The first request is real HTTP. Hold only delivery of its already-returned
  // response so the old asynchronous continuation runs after the restored page
  // has begun another real request. This is a lifecycle ordering control.
  h.fetch = async (url, options) => {
    const response = await nativeRequest(url, options);
    if (++requests !== 1) return response;
    oldReceipt = response.headers.get('x-review-client-access-receipt'); firstHeaders.resolve();
    await releaseOld.promise; return response;
  };
  const p = mounted(t, h);
  p.button.click(); await firstHeaders.promise;
  p.window.dispatchEvent(new p.window.PageTransitionEvent('pagehide', { persisted: true }));
  p.window.dispatchEvent(new p.window.PageTransitionEvent('pageshow', { persisted: true }));
  const nextStarted = deferred(), releaseNew = deferred();
  h.handler = (request, response, f) => {
    if (request.url !== '/') return false;
    f.normal(request, response, false); response.write('<p>BODY_PRIVATE'); nextStarted.resolve();
    releaseNew.promise.then(() => response.end('</p>')); return true;
  };
  p.button.click(); await nextStarted.promise;
  releaseOld.resolve(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.status.textContent, 'Checking access…', 'the old failure cannot replace the newer attempt status');
  assert.equal(p.button.disabled, true, 'the old finally block cannot re-enable a newer running attempt');
  assert.equal(p.output.hidden, true); assert.equal(p.output.textContent, '');
  releaseNew.resolve(); await waitFor(() => !p.output.hidden);
  const observation = JSON.parse(p.output.textContent);
  assert.equal(observation.checks.length, 3);
  assert.ok(observation.checks.every(check => check.headers['x-review-client-access-receipt'] !== oldReceipt));
});
