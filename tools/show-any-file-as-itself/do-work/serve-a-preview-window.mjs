/**
 * show-any-file-as-itself/do-work/serve-a-preview-window.mjs
 * Purpose
 *   A server's answer to a player's request for a recording a viewer may see only part of: the recording's own bytes, read by
 *   range from where they are kept (a Files share link, any store that answers HTTP ranges), with every byte outside the
 *   viewer's window refused (read-data/preview-window.mjs). The gate is here, on the server: the address a viewer without
 *   access is given answers the window's bytes and nothing else, so no player, script or download can get more.
 * Use
 *   const reads = rangeReads({ address, send: fetch });       // where the bytes are kept; the address never leaves the server
 *   const index = await recordingIndexOf(reads.readAt, await reads.total());   // once per recording; keep it
 *   const window = mayWatchAll ? wholeFile(index.total) : previewWindowOf(index, citedSecond, previewSeconds);
 *   return await recordingRangeAnswer({ method, range, total: index.total, window, contentType, reads });
 *   For a browser preview, use compactPreviewOf and compactPreviewRangeAnswer below. This gives the video element a
 *   contiguous address space. Start the player at the compact representation's mediaStart_s.
 */
import { Readable } from 'node:stream';
import { windowedRange } from '../read-data/preview-window.mjs';

/** The store did not answer a range as asked: the status it gave is in the message. */
export class RangeReadFailed extends Error {}

const contentRangeTotal = header => {
  const total = /\/(\d+)\s*$/.exec(String(header ?? ''))?.[1];
  return total === undefined ? null : Number(total);
};

/**
 * Range reads of one stored file at `address` (a link that answers HTTP Range requests, such as a Files share link), sent with
 * `send` (fetch). `readAt(at, length)` answers a Buffer of exactly those bytes, `stream(from, to)` the body of bytes from..to
 * (inclusive), and `total()` the file's length, read once from the first answer's Content-Range.
 */
export function rangeReads({ address, send = fetch, headers = {}, timeoutMs = 30_000 }) {
  let total = null;
  const ask = async (from, to) => {
    const answer = await send(address, { headers: { ...headers, range: `bytes=${from}-${to}` }, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    if (answer.status !== 206 || !answer.body) {
      await answer.body?.cancel().catch(() => {});
      throw new RangeReadFailed(`the store answered ${answer.status} to bytes=${from}-${to}`);
    }
    total ??= contentRangeTotal(answer.headers.get('content-range'));
    return answer;
  };
  return {
    async readAt(at, length) {
      const bytes = Buffer.from(await (await ask(at, at + length - 1)).arrayBuffer());
      if (bytes.length !== length) throw new RangeReadFailed(`the store answered ${bytes.length} bytes for ${length} at ${at}`);
      return bytes;
    },
    async stream(from, to) {
      return (await ask(from, to)).body;
    },
    async total() {
      if (total === null) await (await ask(0, 0)).arrayBuffer();
      if (!Number.isSafeInteger(total)) throw new RangeReadFailed('the store did not say the file\'s length');
      return total;
    },
  };
}

/**
 * The answer to one GET or HEAD for a recording of `total` bytes of which `window.spans` may be read: {status, headers, body}
 * (body a ReadableStream, or null). 206 with the part of the asked range inside the window, 200 with the whole file when every
 * byte is open and no range was asked, 416 for any other range (bytes outside the window are never read from the store).
 */
export async function recordingRangeAnswer({ method = 'GET', range = null, total, window, contentType = 'video/mp4', reads }) {
  const base = { 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', vary: 'cookie, range' };
  if (method !== 'GET' && method !== 'HEAD') return { status: 405, headers: { ...base, allow: 'GET, HEAD' }, body: null };
  const answer = windowedRange(range, total, window.spans);
  if (answer.status === 416) return { status: 416, headers: { ...base, 'content-range': answer.content_range }, body: null };
  const headers = {
    ...base, 'content-type': contentType, 'content-length': String(answer.to - answer.from + 1),
    ...(answer.status === 206 ? { 'content-range': answer.content_range } : {}),
  };
  return { status: answer.status, headers, body: method === 'HEAD' ? null : await reads.stream(answer.from, answer.to) };
}

/** A browser can fetch any range in the compact MP4; it addresses only the vetted window's header and packet bytes. */
export function compactPreviewRangeAnswer({ method = 'GET', range = null, preview, reads }) {
  const { header, length, spans } = preview;
  const projected = {
    async stream(from, to) {
      async function* pieces() {
        if (from < header.length) yield header.subarray(from, Math.min(to + 1, header.length));
        for (const span of spans) {
          const offset = header.length + span.at;
          const length = span.to - span.from;
          const begin = Math.max(from, offset);
          const end = Math.min(to + 1, offset + length);
          if (end > begin) {
            const stream = await reads.stream(span.from + begin - offset, span.from + end - offset - 1);
            for await (const chunk of stream) yield chunk;
          }
        }
      }
      return Readable.toWeb(Readable.from(pieces()));
    },
  };
  return recordingRangeAnswer({
    method, range, total: length, window: { spans: [{ from: 0, to: length }] }, reads: projected,
  });
}
