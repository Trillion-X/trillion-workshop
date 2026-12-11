// A stand-in for files-stream.mjs in the tests: reads the one JSON line, answers a base address, and stays until it is ended.
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
lines.once('line', line => {
  const asked = JSON.parse(line);
  console.log('http://127.0.0.1:1/test-' + asked.identities.length + '-' + asked.caller + '-' + asked.read_cap_bytes + (asked.run ? '-run-' + asked.run : '') + '/');
});
setInterval(() => {}, 1000);
