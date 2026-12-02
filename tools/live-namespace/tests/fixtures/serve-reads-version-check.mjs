#!/usr/bin/env node
// A stand-in for `live-namespace serve-reads` in the stream's tests: the same start rule (src/serve/reads.rs stream_is_current, its
// least version read from src/serve/reads.json), then the same first line, held until stdin ends. It reads no held value.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
const data = JSON.parse(readFileSync(new URL('../../src/serve/reads.json', import.meta.url), 'utf8'));
const at = process.argv.indexOf('--stream-version');
const version = at > 0 ? Number(process.argv[at + 1]) : null;
if (version === null || !(version >= data.least_stream_version)) {
  process.stderr.write(`live-namespace: this Files stream is older than this program serves (version ${version ?? 'none'}, the oldest served is ${data.least_stream_version}): load ${data.current_from}\n`);
  process.exitCode = 1;
} else {
  const server = createServer((request, response) => response.writeHead(404).end());
  server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/${'0'.repeat(32)}/`));
  process.stdin.on('end', () => process.exit(0)).resume();
}
