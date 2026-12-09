/**
 * One whole Files file to a local path, read as raw spans through the local door's tools:run of tool:your-files (read_file_span
 * raw: true, files-stream.mjs `filesReader`), never through a share. A share is a link out to people: since the share door holds
 * every video, sound and picture to a saved verdict (settings.json `share`, Workshop PR 556, Dec 8 2026), a script that needs a
 * file's bytes on its own computer reads them, and makes no link.
 *
 * Standard input: one JSON object {cli, invoked?, identity, out, at_once?, span_bytes?, span_seconds?}
 *   cli       the installed account command's module (the same `cli` files_stream.py hands files-stream.mjs)
 *   invoked   the name it was invoked by (its site)
 *   identity  the file's 1f: or 12: identity
 *   out       the local path to write; written whole, then the answer is printed
 *   at_once   how many spans are asked at once (3: files-stream.mjs measured 2.4 MB/s for one 32 MiB call and 11.8 for six)
 *   span_bytes the most bytes one span asks (32 MiB, objects.rs MAX_RANGE_BYTES)
 *   span_seconds how long one span keeps trying (900)
 * Standard output: one JSON line {identity, bytes, spans, seconds}. A refusal exits 1 with its words on standard error.
 * The caller checks the written bytes' BLAKE3 against the identity (files_road.py fetch); this reader checks each span's
 * identity, offset and the file's total as the door answers them (files-stream.mjs rangeReader).
 */
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { filesReader } from './files-stream.mjs';

export const SPAN_BYTES = 32 * 1024 * 1024;
export const AT_ONCE = 3;
// How long one span may keep trying (files-stream.mjs rangeReader resumes it from the first byte not yet had). Its own default, 300 s,
// failed a 4.1 GB original on Dec 8 2026 (8:29 AM CST, load 26 on 18 cores): one span had no bytes for 120 s twice, and the whole
// read was lost; a span given 900 s is taken up again instead.
export const SPAN_SECONDS = 900;
const IDENTITY = /^(?:1f|12):[a-f0-9]{64}$/;

/** Write the file `identity` whole at `out` with `read(identity, offset, length, limit, onPart)` (a files-stream range reader). */
export async function readWholeFile(read, identity, out, { atOnce = AT_ONCE, spanBytes = SPAN_BYTES, spanSeconds = SPAN_SECONDS } = {}) {
  if (!IDENTITY.test(identity)) throw new Error('identity must be a Files identity such as 1f: and 64 hex digits');
  if (!Number.isInteger(atOnce) || atOnce < 1 || !Number.isInteger(spanBytes) || spanBytes < 1 || spanBytes > SPAN_BYTES) {
    throw new Error(`at_once is a whole number from 1 and span_bytes from 1 to ${SPAN_BYTES}`);
  }
  // A span must lie inside the file (read_file_span refuses one past its end), so its length is asked first: show_file's byte_length.
  const shown = await read.call('show_file', { name_or_identity: identity });
  const total = shown?.byte_length;
  if (!Number.isSafeInteger(total) || total < 1) throw new Error('Files gave no length for the file');
  const started = Date.now();
  const fd = openSync(out, 'w');
  try {
    const offsets = [];
    for (let offset = 0; offset < total; offset += spanBytes) offsets.push(offset);
    let next = 0;
    const worker = async () => {
      while (next < offsets.length) {
        const offset = offsets[next++];
        let at = offset;
        const { total: told } = await read(identity, offset, Math.min(spanBytes, total - offset), spanSeconds, (_total, part) => {
          writeSync(fd, part, 0, part.length, at);
          at += part.length;
        });
        if (told !== total) throw new Error('Files answered another length for the same file');
      }
    };
    await Promise.all(Array.from({ length: Math.min(atOnce, offsets.length) }, worker));
    ftruncateSync(fd, total);
    return { identity, bytes: total, spans: offsets.length, seconds: Math.round((Date.now() - started) / 10) / 100 };
  } finally {
    closeSync(fd);
  }
}

async function main() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const asked = JSON.parse(text);
  if (typeof asked.cli !== 'string' || typeof asked.out !== 'string') throw new Error('Give cli (the account command) and out (a local path).');
  const read = await filesReader(asked.cli, asked.invoked);
  const answer = await readWholeFile(read, asked.identity, asked.out, {
    atOnce: asked.at_once ?? AT_ONCE, spanBytes: asked.span_bytes ?? SPAN_BYTES, spanSeconds: asked.span_seconds ?? SPAN_SECONDS,
  });
  process.stdout.write(JSON.stringify(answer) + '\n');
}

const isProgram = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isProgram()) {
  main().catch(error => {
    process.stderr.write(`read-a-whole-file: ${error.message}\n`);
    process.exit(1);
  });
}
