// A made-up Files reader for the tests: it speaks the live-namespace stream runner's line protocol, but reads each identity from a
// local fixture file named in options.map ({identity: path}), then serves it through the real live-namespace stream server.
import { readFileSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { streamServer } from '../../../live-namespace/do-work/files-stream.mjs';

const input = createInterface({ input: process.stdin });
input.once('line', line => {
  const options = JSON.parse(line);
  const map = JSON.parse(readFileSync(options.map, 'utf8'));
  const read = async (identity, offset, length) => {
    const fd = openSync(map[identity], 'r');
    try {
      const total = fstatSync(fd).size, bytes = Buffer.alloc(Math.min(length, total - offset));
      readSync(fd, bytes, 0, bytes.length, offset);
      return { total, bytes };
    } finally { closeSync(fd); }
  };
  const { server, route } = streamServer({ identities: options.identities, read });
  input.once('close', () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
  server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + route));
});
