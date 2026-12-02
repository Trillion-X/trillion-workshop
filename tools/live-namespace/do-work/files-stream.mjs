/** Seekable media input over the existing, authenticated Files raw-span operation. */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const identityPattern = /^(?:1f|12):[a-f0-9]{64}$/;
const refusal = 'A Files identity must match ' + identityPattern.source;
const blockBytes = 2 * 1024 * 1024;
// Every Files call pays a fixed wait before its first byte (the door, the names index across the ocean, the store's first byte:
// 1.6 to 3 s measured at 10:15 PM CST Dec 1 2026) and then moves about 12 MB/s, and its calls slow each other when many run at
// once. So a reader that asks one 2 MiB block at a time moved under 1 MB/s. The blocks ahead of the one being served are asked as
// runs of `runBlocks` in one call each, `windowBlocks` ahead, and each block of a run is served the moment its bytes are in.
// Measured 11:10 PM CST Dec 1 2026 on a 604 MB video: one 32 MiB call 2.4 MB/s (its first byte 8 to 11 s, then about 11 MB/s),
// two at once 4.5, four 6.7, six 11.8 MB/s. Throughput is bytes in flight over the wait, so each call asks the most one Files
// read gives (32 MiB, objects.rs MAX_RANGE_BYTES) and three are kept going; fewer, longer calls also ask the names index less.
const runBlocks = 16;
const windowBlocks = 48;
const cacheBlocks = 384;
const retrySeconds = 300;
// One attempt is given up only when no byte has come for this long, not when a slow but moving range passes a fixed total.
// Dec 1 2026, 9:50 PM CST: a 25 s cap on the whole attempt was met twice in a row, then the third attempt answered: 61 s. A call
// that waits that long is queued in the Files program (its store connections were all held by writes waiting on the change order
// row, sampled 10:45 PM CST); abandoning it does not take it out of that queue, it only adds a second one behind it.
const idleMilliseconds = 120_000;

export async function filesReader(cli, invoked) {
  const shell = await import(pathToFileURL(cli));
  const site = shell.siteOf({ invoked });
  shell.speakFor(site);
  const address = shell.findLocalDoor();
  if (!address || !['127.0.0.1', '[::1]', 'localhost'].includes(new URL(address).hostname)) {
    throw new Error('The local Files door is unavailable');
  }
  let credential = await shell.credentialFor();
  if (!credential) throw new Error('The local Files door requires an existing sign-in');

  // `onPart(total, bytes)`, when given, is handed each piece as it arrives instead of the whole span at the end. An attempt that
  // breaks part way is taken up again from the first byte not yet had, so a retry never asks again for bytes already come.
  return async (identity, offset, length, limit = retrySeconds, onPart) => {
    if (!Number.isFinite(limit) || limit <= 0) throw new Error('Files retry time must be positive');
    const deadline = Date.now() + limit * 1000;
    const parts = [];
    let got = 0;
    let total = null;
    let pause = 250;
    let lastError;
    let renewed = false;
    while (Date.now() < deadline) {
      const from = offset + got;
      const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'do_one_thing_in_my_account', arguments: {
          address: '@tools', method: 'tools:run', request_key: randomUUID(),
          input: { tool: 'tool:your-files', call: { name: 'read_file_span',
            arguments: { name_or_identity: identity, offset: from, length: length - got, raw: true } } },
        },
      } });
      let response;
      const quiet = new AbortController();
      let idle;
      const moving = () => {
        clearTimeout(idle);
        idle = setTimeout(() => quiet.abort(Object.assign(new Error('no bytes came'), { name: 'TimeoutError' })),
          Math.min(idleMilliseconds, Math.max(1, deadline - Date.now())));
      };
      moving();
      try {
        response = await fetch(address, { method: 'POST', redirect: 'error',
          signal: quiet.signal, headers: {
            authorization: 'Bearer ' + credential.bearer,
            accept: 'application/json, text/event-stream, application/octet-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': '2025-06-18',
          }, body: request });
        if (response.status === 401 && !renewed) {
          renewed = true;
          await response.body?.cancel();
          credential = await shell.credentialFor();
          if (!credential) throw Object.assign(new Error('Files sign-in ended'), { permanent: true });
          continue;
        }
        if (!response.ok || !response.headers.get('content-type')?.startsWith('application/octet-stream')) {
          const body = response.ok ? await response.text() : '';
          if (!response.ok) await response.body?.cancel();
          let code;
          try {
            const reply = shell.repliesOf(body)[0];
            const answer = reply?.result?.structuredContent;
            // tools:run answers the tool's own refusal one level down: result.structuredContent.result.structuredContent.code
            // (Dec 1 2026: namespace_source_unavailable came there, was not read, and a retryable wait failed the clip).
            code = answer?.code ?? answer?.result?.code ?? answer?.result?.structuredContent?.code ?? reply?.error?.code;
          } catch { /* Only expose the response status on a malformed reply. */ }
          const label = typeof code === 'string' && /^[a-z0-9_]{1,80}$/i.test(code) ? code : response.status;
          const transient = response.status >= 500 || response.status === 429 ||
            ['namespace_source_unavailable', 'busy', 'still_running', 'retry_later'].includes(code);
          throw Object.assign(new Error('Files rejected the raw range (' + label + ')'), { permanent: !transient });
        }
        const told = Number(response.headers.get('x-total-bytes'));
        if (response.headers.get('x-content-identity') !== identity ||
            response.headers.get('x-offset') !== String(from) ||
            !Number.isSafeInteger(told) || told <= from || (total !== null && told !== total)) {
          await response.body?.cancel();
          throw Object.assign(new Error('Files returned an unverified identity or byte range'), { permanent: true });
        }
        total = told;
        const expected = Math.min(length, total - offset);
        for await (const part of response.body) {
          moving();
          if (got + part.length > expected) throw Object.assign(new Error('Files returned too many bytes'), { permanent: true });
          got += part.length;
          if (onPart) onPart(total, part);
          else parts.push(part);
        }
        if (got !== expected) throw new Error('Files ended before the requested bytes arrived');
        return { total, bytes: onPart ? null : Buffer.concat(parts, got) };
      } catch (error) {
        if (error.permanent) throw error;
        lastError = error.name === 'TimeoutError' || quiet.signal.aborted ? 'no bytes for ' + idleMilliseconds / 1000 + ' s' : 'range broke before completion';
      } finally {
        clearTimeout(idle);
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await delay(Math.min(pause, remaining));
      pause = Math.min(pause * 2, 8000);
    }
    throw new Error('Files range retries exhausted' + (lastError ? ' (' + lastError + ')' : ''));
  };
}

function requestedRange(header, size) {
  if (!header) return { first: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(first) && Number.isSafeInteger(end) && first <= end ? { first, end } : null;
}

export function streamServer({ identities, read, waitSeconds = retrySeconds }) {
  const records = new Map(identities.map(identity => {
    if (!identityPattern.test(identity)) throw new Error(refusal + ' (got ' + JSON.stringify(String(identity).slice(0, 80)) + ')');
    return [identity, { identity, total: null, error: null, requested: 0, read: 0 }];
  }));
  const route = '/' + randomUUID() + '/';
  const cache = new Map(), inFlight = new Map();
  function keep(key, bytes) {
    cache.set(key, bytes);
    while (cache.size > cacheBlocks) cache.delete(cache.keys().next().value);
  }

  // The size comes with the first block, which is kept: no separate one-byte call before the first bytes (it doubled the
  // first wait). A first request in the middle asks its own block at the same time, so a cold seek costs one wait, not two.
  async function sizeOf(record, wanted) {
    if (record.total !== null) return;
    if (wanted > 0) {
      const key = record.identity + ':' + wanted;
      if (!inFlight.has(key) && !cache.has(key)) {
        const guess = read(record.identity, wanted, blockBytes, waitSeconds).then(result => {
          record.read += result.bytes.length;
          keep(key, result.bytes);
          return result.bytes;
        });
        // A block that runs past the end is refused by Files; it is asked again at its real length once the size is known.
        const held = guess.catch(() => null).finally(() => { if (inFlight.get(key) === held) inFlight.delete(key); });
        inFlight.set(key, held);
      }
    }
    if (!record.sizeRequest) {
      record.sizeRequest = read(record.identity, 0, blockBytes, waitSeconds).catch(error => {
        if (error.permanent) return read(record.identity, 0, 1, waitSeconds);
        throw error;
      }).then(result => {
        if (record.total === null) record.total = result.total;
        record.read += result.bytes.length;
        if (result.bytes.length === Math.min(blockBytes, result.total)) keep(record.identity + ':0', result.bytes);
      }).finally(() => { record.sizeRequest = null; });
    }
    await record.sizeRequest;
  }

  async function block(record, offset) {
    const key = record.identity + ':' + offset;
    const length = Math.min(blockBytes, record.total - offset);
    for (;;) {
      const hit = cache.get(key);
      if (hit && hit.length === length) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      const pending = inFlight.get(key);
      if (!pending) break;
      // A run or guess that failed leaves its block to this read, which retries on its own.
      const joined = await pending.catch(() => null);
      if (joined && joined.length === length) return joined;
      if (inFlight.get(key) === pending) inFlight.delete(key);
    }
    const fetching = (async () => {
      const result = await read(record.identity, offset, length, waitSeconds);
      if (record.total !== null && result.total !== record.total) throw new Error('Files changed the source size');
      record.total = result.total;
      record.read += result.bytes.length;
      keep(key, result.bytes);
      return result.bytes;
    })();
    inFlight.set(key, fetching);
    try { return await fetching; } finally { if (inFlight.get(key) === fetching) inFlight.delete(key); }
  }

  // One Files call for `count` blocks from `start`: each block is kept and handed to whoever waits on it as soon as its last byte
  // is in, while the rest of the run still comes.
  function run(record, start, count) {
    const length = Math.min(count * blockBytes, record.total - start);
    const waiting = [];
    for (let at = start; at < start + length; at += blockBytes) {
      const entry = { key: record.identity + ':' + at, length: Math.min(blockBytes, record.total - at) };
      entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }));
      entry.promise.catch(() => {});
      inFlight.set(entry.key, entry.promise);
      waiting.push(entry);
    }
    const settle = entry => { if (inFlight.get(entry.key) === entry.promise) inFlight.delete(entry.key); };
    let pending = [], have = 0;
    const take = (total, part) => {
      if (total !== record.total) throw Object.assign(new Error('Files changed the source size'), { permanent: true });
      pending.push(part);
      have += part.length;
      while (waiting.length && have >= waiting[0].length) {
        const joined = Buffer.concat(pending, have), entry = waiting.shift();
        const bytes = Buffer.from(joined.subarray(0, entry.length));
        pending = [joined.subarray(entry.length)];
        have -= entry.length;
        record.read += bytes.length;
        keep(entry.key, bytes);
        settle(entry);
        entry.resolve(bytes);
      }
    };
    read(record.identity, start, length, waitSeconds, take).then(result => {
      if (result.bytes) take(result.total, result.bytes);
      if (waiting.length) throw new Error('The Files range ended early');
    }).catch(error => {
      for (const entry of waiting.splice(0)) { settle(entry); entry.reject(error); }
    });
  }

  // Keep the next `windowBlocks` blocks of a range asked for, from the one being served: each stretch nobody has asked yet goes
  // out as runs. A stretch cut short only by the window waits until it is a whole run (else the window, moving one block at a
  // time, asked one block a call again), unless it holds the block needed now. A failure here is left for the block's own read
  // to meet (and retry) when the reader reaches it.
  function ahead(record, start, end) {
    const stop = Math.min(end, record.total - 1);
    const last = Math.min(stop, start + windowBlocks * blockBytes - 1);
    let gap = null, n = 0;
    for (let at = start; ; at += blockBytes) {
      const key = record.identity + ':' + at;
      const open = at <= last && !cache.has(key) && !inFlight.has(key);
      if (open && gap === null) { gap = at; n = 0; }
      if (open) n++;
      const short = at > last && last < stop && n < runBlocks && gap !== start;
      if (gap !== null && (!open || n === runBlocks) && !short) {
        run(record, gap, n);
        gap = null;
      }
      if (at > last) break;
    }
  }

  const server = createServer(async (request, response) => {
    const host = '127.0.0.1:' + server.address().port;
    if (request.url === route + 'status' && request.method === 'GET' &&
        request.headers.host === host && !request.headers.origin) {
      const used = [...records.values()].filter(record => record.total !== null || record.error);
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        recordings: used.length,
        failed: used.filter(record => record.error).length,
        source_bytes: used.reduce((total, record) => total + (record.total ?? 0), 0),
        read_bytes: used.reduce((total, record) => total + record.read, 0),
      }));
      return;
    }
    const reported = request.url?.startsWith(route + 'status/');
    const id = request.url?.slice(route.length + (reported ? 'status/'.length : 0));
    const record = request.url?.startsWith(route) && records.get(id);
    if (!record && request.url?.startsWith(route) && !reported && !identityPattern.test(id) &&
        request.headers.host === host && !request.headers.origin) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end(refusal);
      return;
    }
    if (!record || request.headers.host !== host ||
        !['HEAD', 'GET'].includes(request.method) || request.headers.origin) {
      response.writeHead(404).end();
      return;
    }
    if (reported) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(record));
      return;
    }
    try {
      const asked = /^bytes=(\d+)-/.exec(request.headers.range ?? '');
      await sizeOf(record, asked ? Number(asked[1]) - Number(asked[1]) % blockBytes : 0);
      const range = requestedRange(request.headers.range, record.total);
      if (!range) {
        response.writeHead(416, { 'content-range': 'bytes */' + record.total }).end();
        return;
      }
      const { first, end } = range;
      const ranged = request.headers.range !== undefined;
      response.writeHead(ranged ? 206 : 200, {
        'accept-ranges': 'bytes', 'cache-control': 'no-store', 'content-type': 'application/octet-stream',
        'content-length': end - first + 1,
        ...(ranged ? { 'content-range': 'bytes ' + first + '-' + end + '/' + record.total } : {}),
      });
      if (request.method === 'GET') {
        for (let offset = first; offset <= end && !response.destroyed;) {
          const start = offset - offset % blockBytes;
          ahead(record, start, end);
          const data = await block(record, start);
          if (response.destroyed) return;
          const part = data.subarray(offset - start, Math.min(data.length, end - start + 1));
          if (!part.length) throw new Error('The Files range ended early');
          offset += part.length;
          record.requested += part.length;
          if (!response.write(part)) {
            const flow = new AbortController();
            const closed = () => flow.abort();
            response.once('close', closed);
            try { await once(response, 'drain', { signal: flow.signal }); }
            catch (error) { if (response.destroyed) return; throw error; }
            finally { response.off('close', closed); }
          }
        }
      }
      response.end();
    } catch (error) {
      // counted, not only kept: a reader asks whether a failure happened since it last looked, so one timed-out range
      // fails the clip that read it, not every later clip of the recording (Nov 29 2026: one 300 s timeout failed 14)
      record.error = error.message;
      record.failures = (record.failures ?? 0) + 1;
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    }
  });
  return { server, route };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '/').href) {
  const input = createInterface({ input: process.stdin });
  input.once('line', async line => {
    try {
      const options = JSON.parse(line);
      const read = await filesReader(options.cli, options.invoked);
      const { server, route } = streamServer({ ...options, read });
      input.once('close', () => {
        server.closeAllConnections();
        server.close(() => process.exit(0));
      });
      server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + route));
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  });
}
