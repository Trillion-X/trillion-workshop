// tools/workflows/test/awaiting-repair.mjs
//
// The workflow rows the repair queue holds (workflow-rows-awaiting-repair.json, dated, only shrinks). The queue names no row:
// it keeps the BLAKE3 of each row id, because the rows are the person's own and this file is public. A test of the content
// of one real workflow skips while that row is in the queue, so a row awaiting repair is failed once, by the row check
// (every-workflow-row-is-valid.test.mjs), and not again by every test that reads it; a row out of the queue is judged.
//
//   awaitingRepair(...ids) -> false, or the words a test skips with   ({ skip: awaitingRepair(id) })
//   queued(id) -> whether the row with this id is in the queue
import { readFileSync } from 'node:fs';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const queue = JSON.parse(readFileSync(new URL('./workflow-rows-awaiting-repair.json', import.meta.url), 'utf8'));
const held = new Set(queue.rows.map(entry => entry.blake3));
const digest = id => bytesToHex(blake3(new TextEncoder().encode(id)));

export function queued(id) {
  return held.has(digest(id));
}

export function awaitingRepair(...ids) {
  const waiting = ids.flat().filter(queued);
  return waiting.length ? `in the repair queue (workflow-rows-awaiting-repair.json): ${waiting.join(', ')}` : false;
}
