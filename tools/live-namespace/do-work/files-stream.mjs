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
const cacheBlocks = 12;
const retrySeconds = 300;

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

  return async (identity, offset, length, limit = retrySeconds) => {
    if (!Number.isFinite(limit) || limit <= 0) throw new Error('Files retry time must be positive');
    const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'do_one_thing_in_my_account', arguments: {
        address: '@tools', method: 'tools:run', request_key: randomUUID(),
        input: { tool: 'tool:your-files', call: { name: 'read_file_span',
          arguments: { name_or_identity: identity, offset, length, raw: true } } },
      },
    } });
    const deadline = Date.now() + limit * 1000;
    let pause = 250;
    let lastError;
    let renewed = false;
    while (Date.now() < deadline) {
      let response;
      try {
        response = await fetch(address, { method: 'POST', redirect: 'error',
          signal: AbortSignal.timeout(Math.min(25_000, Math.max(1, deadline - Date.now()))), headers: {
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
            code = answer?.code ?? answer?.result?.code ?? reply?.error?.code;
          } catch { /* Only expose the response status on a malformed reply. */ }
          const label = typeof code === 'string' && /^[a-z0-9_]{1,80}$/i.test(code) ? code : response.status;
          const transient = response.status >= 500 || response.status === 429 ||
            ['namespace_source_unavailable', 'busy', 'still_running', 'retry_later'].includes(code);
          throw Object.assign(new Error('Files rejected the raw range (' + label + ')'), { permanent: !transient });
        }
        const total = Number(response.headers.get('x-total-bytes'));
        if (response.headers.get('x-content-identity') !== identity ||
            response.headers.get('x-offset') !== String(offset) ||
            !Number.isSafeInteger(total) || total <= offset) {
          await response.body?.cancel();
          throw Object.assign(new Error('Files returned an unverified identity or byte range'), { permanent: true });
        }
        const expected = Math.min(length, total - offset);
        const parts = [];
        let bytes = 0;
        for await (const part of response.body) {
          bytes += part.length;
          if (bytes > expected) throw Object.assign(new Error('Files returned too many bytes'), { permanent: true });
          parts.push(part);
        }
        if (bytes !== expected) throw new Error('Files ended before the requested bytes arrived');
        return { total, bytes: Buffer.concat(parts, bytes) };
      } catch (error) {
        if (error.permanent) throw error;
        lastError = error.name === 'TimeoutError' ? 'read timed out' : 'range broke before completion';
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
  async function sizeOf(record) {
    if (record.total !== null) return;
    if (!record.sizeRequest) {
      record.sizeRequest = read(record.identity, 0, 1, waitSeconds).then(result => {
        record.total = result.total;
        record.read += result.bytes.length;
      }).finally(() => { record.sizeRequest = null; });
    }
    await record.sizeRequest;
  }

  async function block(record, offset) {
    const key = record.identity + ':' + offset;
    if (cache.has(key)) {
      const hit = cache.get(key);
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    if (inFlight.has(key)) return inFlight.get(key);
    const fetching = (async () => {
      const length = Math.min(blockBytes, record.total - offset);
      const result = await read(record.identity, offset, length, waitSeconds);
      if (record.total !== null && result.total !== record.total) throw new Error('Files changed the source size');
      record.total = result.total;
      record.read += result.bytes.length;
      cache.set(key, result.bytes);
      if (cache.size > cacheBlocks) cache.delete(cache.keys().next().value);
      return result.bytes;
    })();
    inFlight.set(key, fetching);
    try { return await fetching; } finally { inFlight.delete(key); }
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
      await sizeOf(record);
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
