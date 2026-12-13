// probe-while-applying.mjs [--every-ms N] [--max-in-flight N] [--slow-ms N] [--lag-ms N] [--log FILE [--log-max-bytes N]] URL...:
// while a computer's apply runs, one scheduled slot every `every-ms` (50), round-robin over the URLs, until SIGTERM. At most
// `max-in-flight` (3) requests are pending, and at most one per origin, including its body read and any connection retry.
// A busy slot is skipped, never queued for a later burst; the summary records that coverage limit. Prints one JSON summary
// on stdout and, with --log, writes
// every request as its own JSON line ({at, url, status, ms, answered_by, lag_ms}), so a slow request names its target and time.
// The prober's own lateness is measured too: a timer that fires `lag_ms` late means the computer running the probe was busy
// (Nov 21 2026: a probe run on a Mac at load 54 counted 64 requests over 1 s during an apply that restarted nothing the probe
// reached), so a request sent while the prober lagged more than `lag-ms` (250) is kept but counted apart (`slow_while_lagging`)
// and never as the served computer's slowness. `answered_by` is the response's `x-answered-by` header, when its server says.
// A GET whose connection the server closed before any answer is asked once more on a new connection, as a browser does
// (Nov 21 2026, 4:02:26 PM CST: a front door's graceful reload closed the kept-alive connections idle at that instant, and a
// request sent on one just then failed in 71 ms; a browser would have asked again). The request keeps `retried` (the first
// error) and its `ms` covers both tries, so the summary counts the retries and their wait.
// With --log-max-bytes N it is a standing probe, a unit that runs until its computer stops it: the log is its whole record, so
// it keeps no request in memory and prints no summary, and the log never holds more than about 2 N bytes: a line that would
// take it past N first moves it to FILE.1 (the one before it is dropped) and starts it again.
import { appendFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';

// The owner asks the selected archived program itself, in its own process, before dispatching any observation.
export const BOUNDED_PROBE_PROTOCOL = 1;

/** The probe's settings from its arguments: flags first, then the URLs. */
export function parseArgs(argv) {
  const given = { every_ms: 50, max_in_flight: 3, slow_ms: 1000, lag_ms: 250, log: null, log_max_bytes: null, urls: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i].match(/^--(every-ms|max-in-flight|slow-ms|lag-ms|log|log-max-bytes|expected-resource)$/)?.[1];
    if (!flag) { given.urls.push(argv[i]); continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(`--${flag} needs a value`);
    if (flag === 'expected-resource') {
      const parsed = new URL(value);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('--expected-resource is one plain HTTP resource URI');
      given.expected_resource = value;
    } else if (flag === 'log') given.log = value;
    else {
      const n = Number(value);
      const unit = flag === 'log-max-bytes' ? 'bytes' : flag === 'max-in-flight' ? 'requests' : 'milliseconds';
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`--${flag} is a whole number of ${unit} above 0`);
      // Node clamps a longer interval to 1ms: it would turn an intended slow check into a request burst.
      if (flag === 'every-ms' && n > 2147483647) throw new Error('--every-ms must fit a Node timer (at most 2147483647 milliseconds)');
      given[flag.replaceAll('-', '_')] = n;
    }
  }
  if (!given.urls.length) throw new Error('name at least one URL to probe');
  if (given.log_max_bytes && !given.log) throw new Error('--log-max-bytes bounds the --log file, so it needs --log');
  return given;
}

/** A writer of one line at a time to `file`; with `maxBytes`, a line that would take the file past it first moves the file to
 * `file.1` (dropping the one there) and starts it again, so the two together never hold more than about 2 x maxBytes. */
export function keptLog(file, maxBytes = null) {
  let size = (() => { try { return statSync(file).size; } catch { return 0; } })();
  return line => {
    const bytes = Buffer.byteLength(line);
    if (maxBytes && size > 0 && size + bytes > maxBytes) { renameSync(file, `${file}.1`); size = 0; }
    appendFileSync(file, line);
    size += bytes;
  };
}

const CLOSED_BEFORE_ANSWER = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']);


/** Bound the expected metadata body; neither valid nor refused response contents are printed or kept. */
async function resourceMatches(response, expected) {
  if (!response.body?.getReader) return false;
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) { await reader.cancel(); return false; }
      chunks.push(value);
    }
    if (response.status !== 200) return false;
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))?.resource === expected;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  } finally { reader.releaseLock(); }
}

/** One GET of `url` as the probe keeps it ({status, ms, answered_by} or {error, ms}, with `retried` when asked twice). */
export async function askOnce(url, fetchImpl = fetch, expectedResource) {
  const t = performance.now(), kept = {};
  for (let tries = 1; ; tries++) {
    try {
      const r = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (expectedResource === undefined) await r.arrayBuffer();
      else {
        kept.resource_ok = await resourceMatches(r, expectedResource);
        if (!kept.resource_ok) kept.error = 'UNEXPECTED_RESOURCE_RESPONSE';
      }
      return Object.assign(kept, { status: r.status, ms: Math.round(performance.now() - t), answered_by: r.headers.get('x-answered-by') });
    } catch (error) {
      const code = String(error.cause?.code ?? error.name ?? error).slice(0, 80);
      if (tries === 1 && CLOSED_BEFORE_ANSWER.has(code)) { kept.retried = code; continue; }
      return Object.assign(kept, { error: code, ms: Math.round(performance.now() - t) });
    }
  }
}

/** The summary of every request kept: counts, percentiles of the ones sent while the prober kept time, and each slow one. */
export function summarize(requests, { slow_ms, lag_ms }, started, stopped) {
  const timely = requests.filter(r => r.lag_ms <= lag_ms);
  const ms = timely.filter(r => typeof r.ms === 'number').map(r => r.ms).sort((a, b) => a - b);
  const at = q => (ms.length ? Math.round(ms[Math.min(ms.length - 1, Math.floor(q * ms.length))]) : null);
  const failed = requests.filter(r => r.error || r.status >= 500);
  const slow = timely.filter(r => r.ms > slow_ms);
  const retried = requests.filter(r => r.retried);
  return {
    ...(requests.some(r => Object.hasOwn(r, 'resource_ok')) && { resource_checked: requests.filter(r => r.resource_ok === true).length }),
    // A request that needed a retry is its own number and never ok: a browser would have asked again, but the bar is 0 of them.
    started, stopped, sent: requests.length, ok: requests.length - failed.length - retried.filter(r => !failed.includes(r)).length, failed: failed.length,
    retried: retried.length,
    slow_over_ms: slow_ms, slow: slow.length, slow_while_lagging: requests.filter(r => r.lag_ms > lag_ms && r.ms > slow_ms).length,
    p50_ms: at(0.5), p99_ms: at(0.99), max_ms: ms.length ? Math.round(ms[ms.length - 1]) : null,
    most_lag_ms: requests.reduce((most, r) => Math.max(most, r.lag_ms), 0),
    slow_requests: slow.slice(0, 50), failures: failed.slice(0, 50), retried_requests: retried.slice(0, 50),
  };
}

/** The existing round-robin window, with bounded overlap. Capacity is held through the whole response and its retry,
 * not only through headers. Skipped slots are never replayed. The small clock/ask seams let tests hold real scheduling
 * decisions open without a production load or wall-clock race. A sample/log failure ends the window without a success summary. */
export function startProbeWindow(given, keep, { ask = askOnce, now = () => performance.now(),
  interval = setInterval, clear = clearInterval } = {}) {
  const origins = given.urls.map(url => new URL(url).origin), pending = new Set(), busy = new Set();
  const schedule = { every_ms: given.every_ms, max_in_flight: given.max_in_flight, one_per_origin: true,
    slots: 0, skipped: 0, most_in_flight: 0 };
  let next = 0, due = now(), accepting = true, fault, stopping, finish, fail;
  const done = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  const stop = () => stopping ??= (async () => {
    accepting = false;
    clear(timer);
    await Promise.allSettled([...pending]);
    if (fault) fail(fault);
    else finish({ ...schedule });
  })();
  const timer = interval(() => {
    if (!accepting) return;
    const at = now(), lag = Math.max(0, at - due - given.every_ms);
    due = at;
    const index = next++ % given.urls.length, url = given.urls[index], origin = origins[index];
    schedule.slots++;
    if (pending.size >= given.max_in_flight || busy.has(origin)) { schedule.skipped++; return; }
    busy.add(origin);
    const began = new Date().toISOString();
    let settled;
    const request = new Promise(resolve => { settled = resolve; });
    pending.add(request);
    schedule.most_in_flight = Math.max(schedule.most_in_flight, pending.size);
    void (async () => {
      try { keep({ at: began, url, lag_ms: Math.round(lag), ...await ask(url, undefined, given.expected_resource) }); }
      catch (error) { fault ??= error; void stop(); }
      finally { busy.delete(origin); pending.delete(request); settled(); }
    })();
  }, given.every_ms);
  return { done, stop };
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--contract') {
    process.stdout.write(`${JSON.stringify({ bounded_probe_protocol: BOUNDED_PROBE_PROTOCOL })}\n`);
    return;
  }
  const given = parseArgs(process.argv.slice(2));
  const started = new Date().toISOString(), requests = [];
  const standing = Boolean(given.log_max_bytes), log = given.log && keptLog(given.log, given.log_max_bytes);
  const window = startProbeWindow(given, kept => {
    if (!standing) requests.push(kept);
    if (log) log(`${JSON.stringify(kept)}\n`);
  });
  process.once('SIGTERM', window.stop);
  const schedule = await window.done;
  if (standing) process.exit(0);
  // Where it asked from and how: a probe from another computer pays that path's round trip, and a new TLS connection costs
  // it again (about 0.5 s from a home Mac, 1.2 s when a SYN is dropped), so a baseline says both. Each name is asked as
  // itself (redirects are not followed), on connections kept open between requests. These are sampled unauthenticated
  // public responses; a redirect does not prove an authenticated application or an unobserved interval was healthy.
  const how = { from: hostname(), connections: 'kept open between requests; a new one only after the server closes one',
    redirects: 'not followed', authenticated: false, schedule };
  process.stdout.write(`${JSON.stringify({ ...how, ...summarize(requests, given, started, new Date().toISOString()) })}\n`);
  process.exit(0);
}

// Run as a program by its real path, so a linked path runs it too (Nov 21 2026: started as /tmp/..., a link to /private/tmp,
// it compared unequal and exited at once, with no summary).
if (import.meta.url === (process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '')) main().catch(error => { process.stderr.write(`${error.message}\n`); process.exit(2); });
