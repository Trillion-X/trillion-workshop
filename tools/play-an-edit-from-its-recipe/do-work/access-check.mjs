// A read-only observation surface for the existing staged-access owner. It
// makes real same-session requests; only that owner's metadata/journal checks
// can later accept the observations. No credential or response body is kept.
export const ACCESS_CHECK_PAGE = '/access-check';
export const ACCESS_CHECK_SCRIPT = '/access-check.js';
export const ACCESS_CAPTURE_MS = 30_000;
export const ACCESS_CAPTURE_BYTES = 2 * 1024 * 1024;
export const ACCESS_CAPTURE_HEADERS = Object.freeze([
  'x-review-client-access-mode', 'x-review-client-access-binding', 'x-review-player-source',
  'x-review-client-access-account', 'x-review-client-access-check',
  'x-review-client-access-evidence-source', 'x-review-client-access-gate',
  'x-review-client-access-decision', 'x-review-client-access-receipt',
]);
const MARKER = '__review_client_access_check';
const CONTEXT = 'review-client-access-capture-context/1';
const HASH = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const VERSION = /^1f:[0-9a-f]{64}$/;
// Match the existing evidence owner's piece grammar, including canonical ids.
const PIECE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
// The existing observation needs the actual account id, never its email or
// pass. Unsupported subject shapes refuse only this diagnostic surface.
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/;
const CONTEXT_KEYS = ['protocol', 'user_id', 'player_commit', 'piece', 'excluded_piece', 'excluded_version',
  'source_sha256', 'evidence_sha256', 'admission_sha256', 'binding_sha256', 'account_sha256'];
const FAILURE = 'The access check could not finish. Reload this page and try again.';
const refuse = () => { throw new Error(FAILURE); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function checkedCaptureContext(value) {
  if (!isObject(value) || Object.keys(value).length !== CONTEXT_KEYS.length
      || Object.keys(value).some(key => !CONTEXT_KEYS.includes(key))
      || CONTEXT_KEYS.some(key => typeof value[key] !== 'string') || value.protocol !== CONTEXT
      || !ACCOUNT.test(value.user_id ?? '') || !COMMIT.test(value.player_commit ?? '')
      || !PIECE.test(value.piece ?? '') || !PIECE.test(value.excluded_piece ?? '')
      || value.excluded_piece === value.piece || !VERSION.test(value.excluded_version ?? '')
      || !['source_sha256', 'evidence_sha256', 'admission_sha256', 'binding_sha256', 'account_sha256']
        .every(key => HASH.test(value[key] ?? ''))) refuse();
  return Object.freeze({ ...value });
}

/** The operator supplies only a canonical pin and established negative fixture
 * identity. The own piece/account and every current hash come from the player.
 * The pin is not a new runtime attestation: the existing owner checks it. */
export function captureContext(url, current) {
  const keys = ['source', 'excluded_piece', 'excluded_version'];
  if (url.search.length > 2048 || [...url.searchParams.keys()].some(key => !keys.includes(key))
      || keys.some(key => url.searchParams.getAll(key).length !== 1)) refuse();
  return checkedCaptureContext({ protocol: CONTEXT, ...current, player_commit: url.searchParams.get('source'),
    excluded_piece: url.searchParams.get('excluded_piece'), excluded_version: url.searchParams.get('excluded_version') });
}

export function accessCheckPage(context) {
  const kept = JSON.stringify(checkedCaptureContext(context)).replace(/[<>&\u2028\u2029]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Check review access</title><style>body{margin:0;padding:24px;font:16px system-ui,sans-serif;color:#171717;background:#fff}main{max-width:720px;margin:8vh auto}h1{font-size:24px}button,a{font:inherit}button{padding:12px 18px;cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px ui-monospace,monospace;padding:16px;background:#f3f3f3}p{line-height:1.5}a{color:inherit}</style></head>
<body><main id="access-check"><h1>Check review access</h1><p>This records how this signed-in session opens the review. It does not change access.</p>
<button id="capture" type="button">Check access</button><p id="capture-status" role="status" aria-live="polite">Ready.</p>
<pre id="access-observation" aria-label="Review access observations" hidden></pre><p><a href="/">Back to videos</a></p></main>
<script type="application/json" id="access-check-context">${kept}</script><script type="module" src="${ACCESS_CHECK_SCRIPT}"></script></body></html>`;
}

function targets(context) {
  return [
    { kind: 'old-owner', path: '/', status: 200, decision: 'email-admitted', contentType: 'text/html' },
    { kind: 'team-member', path: `/plan.json?${new URLSearchParams({ piece: context.piece, [MARKER]: '1' })}`,
      status: 200, decision: 'membership-admitted', contentType: 'application/json' },
    { kind: 'denied', path: `/tile.mp4?${new URLSearchParams({ piece: context.excluded_piece, head: context.excluded_version, [MARKER]: '1' })}`,
      status: 404, decision: 'client-version-excluded', contentType: 'application/json' },
  ];
}

function responseHeaders(response, context, target, expectedUrl, receipts) {
  if (response.redirected || response.type === 'opaque' || response.type === 'opaqueredirect'
      || response.url !== expectedUrl || response.status !== target.status
      || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== target.contentType) refuse();
  const headers = {};
  for (const name of ACCESS_CAPTURE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  if (headers['x-review-client-access-mode'] !== 'staged'
      || headers['x-review-client-access-binding'] !== context.binding_sha256
      || headers['x-review-player-source'] !== context.source_sha256
      || headers['x-review-client-access-evidence-source'] !== context.evidence_sha256
      || headers['x-review-client-access-gate'] !== context.admission_sha256
      || headers['x-review-client-access-account'] !== context.account_sha256
      || headers['x-review-client-access-decision'] !== target.decision
      || (target.kind === 'old-owner' ? headers['x-review-client-access-check'] !== undefined
        : headers['x-review-client-access-check'] !== 'passed')
      || !/^[0-9a-f]{32}$/.test(headers['x-review-client-access-receipt'] ?? '')
      || receipts.has(headers['x-review-client-access-receipt'])) refuse();
  receipts.add(headers['x-review-client-access-receipt']);
  return headers;
}

function discardBody(response) {
  try { response?.body?.cancel().catch(() => {}); } catch { /* Best effort after abort; never print the body or error. */ }
}
async function consume(response, signal) {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > ACCESS_CAPTURE_BYTES)) refuse();
  if (!response.body) refuse();
  const reader = response.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      if (signal.aborted) refuse();
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) refuse();
      bytes += value.byteLength;
      if (bytes > ACCESS_CAPTURE_BYTES) refuse();
    }
    if (signal.aborted) refuse();
  } finally { reader.releaseLock(); }
}

/** fetch is the browser's existing same-origin session. The optional dependency
 * is for the actual HTTP controls; no URL, credential or header is an input. */
export async function captureAccessObservation(given, { origin, fetch: request = globalThis.fetch, signal = null } = {}) {
  const context = checkedCaptureContext(given);
  let base; try { base = new URL(origin); } catch { refuse(); }
  if (typeof origin !== 'string' || !['http:', 'https:'].includes(base.protocol) || base.origin !== origin) refuse();
  const controller = new AbortController(), abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = setTimeout(abort, ACCESS_CAPTURE_MS);
  timeout.unref?.();
  const checks = [], receipts = new Set();
  let response = null;
  try {
    for (const target of targets(context)) {
      if (controller.signal.aborted) refuse();
      const url = new URL(target.path, origin).href;
      response = await request(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: controller.signal });
      const headers = responseHeaders(response, context, target, url, receipts);
      // Headers alone are not a completed response. Drain within the fixed
      // budget, discard every byte, and publish nothing until the triplet ends.
      await consume(response, controller.signal);
      checks.push({ kind: target.kind, method: 'GET', url, status: response.status, headers });
      response = null;
    }
    if (controller.signal.aborted) refuse();
    return { protocol: 'review-client-access-stage-observation/1', observed_at: new Date().toISOString(),
      origin, user_id: context.user_id, player_commit: context.player_commit, checks };
  } catch {
    controller.abort(); discardBody(response); refuse();
  } finally { clearTimeout(timeout); signal?.removeEventListener('abort', abort); }
}

export function mountAccessCapture(document, given, request = globalThis.fetch) {
  const context = checkedCaptureContext(given), button = document.getElementById('capture');
  const status = document.getElementById('capture-status'), output = document.getElementById('access-observation');
  const view = document.defaultView;
  let active = true, running = null;
  const run = async () => {
    if (!active || running) return;
    const controller = new AbortController(); running = controller;
    button.disabled = true; output.hidden = true; output.textContent = ''; status.textContent = 'Checking access…';
    try {
      const observation = await captureAccessObservation(context, { origin: view.location.origin, fetch: request, signal: controller.signal });
      if (!active || running !== controller) return;
      output.textContent = JSON.stringify(observation, null, 2); output.hidden = false;
      status.textContent = 'Observations captured. Verification is still required.';
    } catch { if (active && running === controller) status.textContent = FAILURE; }
    finally { if (running === controller) { running = null; if (active) { button.disabled = false; button.textContent = 'Check again'; } } }
  };
  const pause = () => {
    active = false; running?.abort(); running = null;
    output.hidden = true; output.textContent = ''; status.textContent = 'Ready.';
    button.disabled = false; button.textContent = 'Check access';
  };
  const resume = () => { active = true; };
  const stop = () => {
    pause(); button.removeEventListener('click', run);
    view.removeEventListener('pagehide', pause); view.removeEventListener('pageshow', resume);
  };
  button.addEventListener('click', run); view.addEventListener('pagehide', pause); view.addEventListener('pageshow', resume);
  return stop;
}

if (typeof document !== 'undefined' && document.getElementById('access-check-context')) {
  try { mountAccessCapture(document, JSON.parse(document.getElementById('access-check-context').textContent)); }
  catch {
    document.getElementById('capture').disabled = true;
    document.getElementById('capture-status').textContent = FAILURE;
  }
}
