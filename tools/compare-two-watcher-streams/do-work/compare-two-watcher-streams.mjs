import { randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { readDoor, runTool } from '../../workflows/read-data/engine-door.mjs';

const SQL_TOOL = 'tool:run-sql-in-my-database';
const MAX_PAGES_PER_STREAM = 2;
const MAX_LINE_BYTES = 32768;
const RECEIPT_PREFIX = '{"watcher_parity":';
const KEY = /^(.+):([1-9][0-9]{0,19}):([1-9][0-9]{0,18})$/;
const DIGEST = /^[0-9a-f]{64}$/;
const SIDES = ['old', 'shadow'];
const OUTCOMES = ['accepted', 'filtered'];

class ParityGap extends Error {}

function unsignedSafe(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** One ToolRunner output page, joined to the prior partial line by exact UTF-8 byte position.
 * Other watcher output may share the ring. Reserved receipt lines must start with watcher_parity. */
export function splitPage(page, cursor, { capture, source, run, side }) {
  if (!page || page.run !== run || page.dropped !== false || page.from !== cursor.after ||
      !unsignedSafe(page.next) || page.next < page.from || !unsignedSafe(page.written) ||
      page.next > page.written || typeof page.text !== 'string' ||
      Buffer.byteLength(page.text) !== page.next - page.from) {
    throw new ParityGap(side + ' output did not continue at byte ' + cursor.after);
  }
  let content = cursor.tail + page.text;
  if (cursor.skipping) {
    const delimiter = content.indexOf('\n');
    if (delimiter === -1) return { cursor: { after: page.next, tail: '', skipping: true }, receipts: [] };
    content = content.slice(delimiter + 1);
  }
  const lines = content.split('\n');
  const partial = lines.pop();
  // A non-receipt's partial line can contain anything. Keep only a possible receipt,
  // and remember to discard a non-receipt's continuation until its newline.
  const skipping = !RECEIPT_PREFIX.startsWith(partial) && !partial.startsWith(RECEIPT_PREFIX);
  const tail = skipping ? '' : partial;
  if (Buffer.byteLength(tail) > MAX_LINE_BYTES) throw new ParityGap(side + ' output has an overlong unfinished receipt');
  const receipts = [];
  for (const line of lines) {
    if (!line.startsWith(RECEIPT_PREFIX)) continue;
    let row;
    try { row = JSON.parse(line); } catch { throw new ParityGap(side + ' output contains an unreadable parity receipt'); }
    // The same process can keep output from a previous, expressly separate comparison.
    if (row.capture !== capture) {
      if (typeof row.capture !== 'string' || row.capture.length === 0) throw new ParityGap(side + ' receipt names no capture');
      continue;
    }
    const key = typeof row.key === 'string' ? KEY.exec(row.key) : null;
    if (row.watcher_parity !== 1 || row.source !== source || row.side !== side || !key ||
        typeof row.event_id !== 'string' || !row.event_id.endsWith('@' + row.key) ||
        Buffer.byteLength(row.event_id) > 1024 || typeof row.digest !== 'string' || !DIGEST.test(row.digest) ||
        !OUTCOMES.includes(row.outcome) ||
        BigInt(key[2]) > 18446744073709551615n || BigInt(key[3]) > 9223372036854775807n) {
      throw new ParityGap(side + ' output contains a receipt with a mismatched source or invalid shape');
    }
    receipts.push({ side, event_key: row.key, position: key[3], event_id: row.event_id,
      digest: row.digest, outcome: row.outcome });
  }
  return { cursor: { after: page.next, tail, skipping }, receipts };
}

async function readSide(readPage, key, capture, side, maxPages) {
  const run = capture[side + '_run'];
  let cursor = capture.cursors[side];
  const receipts = [];
  if (!run || !cursor || !unsignedSafe(cursor.after) || typeof cursor.tail !== 'string' ||
      (!RECEIPT_PREFIX.startsWith(cursor.tail) && !cursor.tail.startsWith(RECEIPT_PREFIX)) ||
      Buffer.byteLength(cursor.tail) > MAX_LINE_BYTES || (cursor.skipping && cursor.tail !== '')) {
    throw new ParityGap(side + ' has no usable session cursor');
  }
  for (let i = 0; i < maxPages; i += 1) {
    const page = await readPage(run, cursor.after);
    if (page?.state === 'ended' && (!capture.closed_at ||
        !(Date.parse(page.ended?.at) >= Date.parse(capture.closed_at)))) {
      throw new ParityGap(side + ' session ended before the capture window closed');
    }
    const read = splitPage(page, cursor, { capture: key, source: capture.source, run, side });
    // The engine stops its page before an unfinished UTF-8 character. Its writer can
    // still be filling it; the next pass starts at this byte without logging a gap.
    if (page.next === cursor.after) break;
    cursor = read.cursor;
    receipts.push(...read.receipts);
    if (page.next === page.written) break;
  }
  return { cursor, receipts };
}

/** Read bounded output from a caller or an owner adapter, then persist receipts and both cursors together.
 * An identical retry after an unconfirmed commit is rejected by the store's revision CAS.
 * A transient door error leaves the last durable byte intact. A confirmed lost byte is permanent
 * evidence of an incomplete window, even if every receipt still present happens to match. */
export async function collectParity(captureId, store, supplied = null) {
  const capture = await store.readCapture(captureId);
  if (!capture) throw new Error('The pursuit has no capture with this id');
  if (capture.durable) return store.report(captureId);
  if (capture.failure || capture.verdict !== 'collecting') return store.report(captureId);
  // A page from another revision may be a retry after a successful commit.
  // It says nothing about whether the current revision lost output.
  if (supplied && String(capture.revision) !== supplied.revision) return store.report(captureId);
  const sides = supplied ? [supplied.side] : SIDES;
  const maxPages = supplied ? 1 : MAX_PAGES_PER_STREAM;
  const readPage = supplied ? async () => supplied.page : store.readPage;
  let next;
  try {
    next = await Promise.all(sides.map(side => readSide(readPage, captureId, capture, side, maxPages)));
  } catch (error) {
    if (!(error instanceof ParityGap)) throw error;
    await store.keep(captureId, capture.revision, capture.cursors, [], error.message);
    return store.report(captureId);
  }
  const cursors = { ...capture.cursors, ...Object.fromEntries(sides.map((side, i) => [side, next[i].cursor])) };
  const receipts = next.flatMap(read => read.receipts);
  if (receipts.length || SIDES.some(side => cursors[side].after !== capture.cursors[side].after)) {
    await store.keep(captureId, capture.revision, cursors, receipts, null);
  }
  return store.report(captureId);
}

function storeOverDoor(door, credentialName) {
  const query = async (sql, params) => {
    const answer = await runTool(door, SQL_TOOL, { credential_name: credentialName, sql, params }, 'watcher-parity:' + randomUUID());
    if (!answer || answer.exit_code !== 0 || !Array.isArray(answer.result?.rows)) {
      throw new Error('The parity store did not answer its statement');
    }
    return answer.result.rows[0];
  };
  return {
    async readCapture(id) {
      return query(`select source, old_run, shadow_run, revision, cursors, failure, verdict, closed_at,
        to_jsonb(c)->>'durable_keepers' is not null as durable
        from watcher_parity.captures c where id = $1`, [id]);
    },
    async keep(id, revision, cursors, receipts, failure) {
      const row = await query('select watcher_parity.keep_page($1, $2, $3::jsonb, $4::jsonb, $5) as kept',
        [id, revision, JSON.stringify(cursors), JSON.stringify(receipts), failure]);
      if (typeof row?.kept !== 'boolean') throw new Error('The parity store did not say whether it kept this page');
      // A false result means the next pass must reread the winner's cursor before fetching more.
      return row.kept;
    },
    async report(id) {
      const row = await query('select watcher_parity.report($1) as report', [id]);
      if (!row?.report) throw new Error('The parity store did not return this capture');
      return row.report;
    },
  };
}

if (process.argv[1] && startedAsThisProgram()) {
  const input = JSON.parse(await text(process.stdin));
  if (typeof input?.capture !== 'string' || !input.capture || typeof input?.credential_name !== 'string' || !input.credential_name ||
      typeof input.revision !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(input.revision) ||
      BigInt(input.revision) > 9223372036854775807n || !SIDES.includes(input.side) ||
      !input.page || typeof input.page !== 'object' || Array.isArray(input.page)) {
    throw new Error('Give the capture, parity store vault name, exact revision, side and native read page');
  }
  const { capture, credential_name: credential, revision, side, page } = input;
  const result = await collectParity(capture, storeOverDoor(readDoor(), credential), { revision, side, page });
  console.log(JSON.stringify({ result }));
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
