// tools/tell-when-a-wake-cannot-run-here/test/share-route.test.mjs
//
// The share look of tool:tell-when-a-wake-cannot-run-here against a made-up door: the run makes a short share of the probe
// file through its own Files session, reads the first byte through its keyless sibling, takes the share back, and keeps a
// finding when the route does not answer 206. Nothing it prints carries a share key. Run:
// node --test tools/tell-when-a-wake-cannot-run-here/test/share-route.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { firstByte } from '../do-work/first-byte.mjs';
import { redact } from '../do-work/redact.mjs';
import { findingId, main, runTell } from '../do-work/tell.mjs';
import { DOOR, INPUT, MAC, NOW, madeUpDoor, madeUpStore } from './made-up.mjs';

const PROBE = '1f:abababababababababababababababababababababababababababababababab';
const WITH_PROBE = { ...INPUT, others: [], share_probe: PROBE };
const KEY = 'k3yk3yk3yk3yk3y0123456789abcdef';
const URL_WITH_KEY = `https://files.example.com/share/ab12cd/${KEY}`;
const BARE_KEY = 'shr_Zq81-barekey_ABC';
const SHARE_ID = 'share-1';
const FINDING = findingId(MAC, 'share-route');

/** A made-up share: `route` is what the first-byte read answers ({status} or {status: null, words}, or a function that
 *  throws), `made` what share_file answers. Every share_file, first-byte and stop_share call is kept in `seen`. */
function madeUpShare({ route = { status: 206 }, made = { url: URL_WITH_KEY, share: SHARE_ID } } = {}) {
  const seen = { made: [], read: [], stopped: [] };
  const run = async sent => {
    if (sent.input.tool === 'tool:your-files') {
      const { name, arguments: given } = sent.input.call;
      if (name === 'share_file') {
        seen.made.push(given);
        return { body: { tool: 'tool:your-files', result: { structuredContent: made } } };
      }
      assert.equal(name, 'stop_share');
      seen.stopped.push(given.id);
      return { body: { tool: 'tool:your-files', result: { structuredContent: { stopped: true } } } };
    }
    assert.equal(sent.input.tool, 'tool:read-the-first-byte-of-a-share-link');
    seen.read.push(sent.input.input);
    const answer = typeof route === 'function' ? route() : route;
    return { body: { tool: 'tool:read-the-first-byte-of-a-share-link', result: answer, exit_code: 0 } };
  };
  return { run, seen };
}

const lookWith = (share, store, { input = WITH_PROBE, fetchOver = null } = {}) => {
  const door = madeUpDoor({ run: share.run });
  const fetchImpl = fetchOver ? (url, options) => fetchOver(door.fetchImpl, url, options) : door.fetchImpl;
  return runTell({ input, door: DOOR, connection: 'postgres://made-up', fetchImpl, connect: store.connect, now: NOW });
};

test('a share route answering 503 opens the finding, given to this computer\'s owner, and it closes when the route answers 206', async () => {
  const store = madeUpStore();
  const down = madeUpShare({ route: { status: 503 } });
  const opened = await lookWith(down, store);
  assert.deepEqual(opened.findings_opened, [FINDING]);
  assert.deepEqual(opened.computers[MAC].share_route, { status: 503, host: 'files.example.com' }, 'the host is the made link\'s');
  const row = store.rows.get(FINDING);
  assert.equal(row.status, 'To do');
  assert.equal(row.assignee, 'person');
  assert.equal(row.title, `A share link made on ${MAC} does not give its first byte (answered 503)`);
  assert.match(row.description, /A 120-second share of the probe file made through made-up-mac's own Files session, read with Range: bytes=0-0, answered 503 instead of 206\. Every share link made there is then unreadable/);
  assert.equal(row.plain_title, `Share links made on ${MAC} do not open`);
  assert.match(row.plain_detail, /files\.example\.com/);
  // The host comes from the link this computer's own Files made: no shared file of this tool names a share host.
  assert.deepEqual(down.seen.made, [{ name_or_identity: PROBE, seconds: 120 }], 'the probe identity is the input\'s, shared for 120 s');
  assert.deepEqual(down.seen.read, [{ url: URL_WITH_KEY }]);

  const again = await lookWith(madeUpShare({ route: { status: 503 } }), store);
  assert.deepEqual(again.findings_opened, [FINDING], 'an open finding is said again and left as it is');
  assert.deepEqual(again.findings_closed, []);

  const up = madeUpShare({ route: { status: 206 } });
  const closed = await lookWith(up, store);
  assert.deepEqual(closed.findings_opened, []);
  assert.deepEqual(closed.findings_closed, [FINDING]);
  assert.equal(store.rows.get(FINDING).status, 'Done');
  assert.match(store.rows.get(FINDING).description, /Closed by tool:tell-when-a-wake-cannot-run-here/);

  const reopened = await lookWith(madeUpShare({ route: { status: 503 } }), store);
  assert.deepEqual(reopened.findings_opened, [FINDING], 'a closed finding is reopened when it happens again');
  assert.equal(store.rows.get(FINDING).status, 'To do');
});

test('a route that answers nothing is a finding with its words, and every probe share is stopped, including when the read throws', async () => {
  const quiet = madeUpShare({ route: { status: null, words: 'the share route did not answer: connect ECONNREFUSED' } });
  const store = madeUpStore();
  const said = await lookWith(quiet, store);
  assert.deepEqual(said.findings_opened, [FINDING]);
  assert.match(store.rows.get(FINDING).description, /answered null instead of 206 \(the share route did not answer: connect ECONNREFUSED\)/);
  assert.deepEqual(quiet.seen.stopped, [SHARE_ID]);

  // The door's fetch throws on the first-byte read only (the way a connection reset would): the share is still taken back.
  const thrown = madeUpShare();
  const store2 = madeUpStore();
  const answer = await lookWith(thrown, store2, { fetchOver: async (door, url, options) => {
    if (JSON.parse(options.body).input?.tool === 'tool:read-the-first-byte-of-a-share-link') throw new Error(`reset while reading ${URL_WITH_KEY}`);
    return door(url, options);
  } });
  assert.deepEqual(answer.findings_opened, [FINDING]);
  assert.deepEqual(thrown.seen.stopped, [SHARE_ID], 'stop_share ran although the read threw');
  assert.equal(answer.computers[MAC].share_route.status, null);

  // The read tool refuses (a card that cannot reach the host): the share is taken back, and the finding says why.
  const refusing = madeUpShare();
  const answer2 = await lookWith(refusing, madeUpStore(), { fetchOver: async (door, url, options) => {
    if (JSON.parse(options.body).input?.tool === 'tool:read-the-first-byte-of-a-share-link') {
      return { ok: false, status: 502, text: async () => JSON.stringify({ code: 'tool_not_run', detail: { words: 'refused' } }) };
    }
    return door(url, options);
  } });
  assert.deepEqual(refusing.seen.stopped, [SHARE_ID]);
  assert.match(answer2.computers[MAC].share_route.words, /the share route was not read: refused/);
});

test('a share that is not made is a finding, with nothing to stop and nothing read', async () => {
  for (const made of [{}, { code: 'file_not_found', detail: 'no such file' }]) {
    const none = madeUpShare({ made });
    const store = madeUpStore();
    const answer = await lookWith(none, store);
    assert.deepEqual(answer.findings_opened, [FINDING]);
    assert.equal(answer.computers[MAC].share_route.status, null);
    assert.match(store.rows.get(FINDING).description, /answered null instead of 206 \(share_file made no link: /);
    assert.deepEqual(none.seen.read, []);
    assert.deepEqual(none.seen.stopped, []);
  }
  // A share the Files session made but refused to name a link for is still taken back when it named its id.
  const unnamed = madeUpShare({ made: { share: SHARE_ID } });
  await lookWith(unnamed, madeUpStore());
  assert.deepEqual(unnamed.seen.stopped, [], 'no link was made, so no share is held');
});

test('a run that names no probe makes no share and keeps no share finding; only its own computer is looked at', async () => {
  const none = madeUpShare();
  const answer = await lookWith(none, madeUpStore(), { input: INPUT });
  assert.equal(answer.computers[MAC].share_route, undefined);
  assert.deepEqual(none.seen.made, []);
  const door = madeUpDoor({ run: none.run });
  await runTell({ input: { ...WITH_PROBE, others: ['made-up-rented-computer'] }, door: DOOR, connection: 'postgres://made-up',
    fetchImpl: door.fetchImpl, connect: madeUpStore().connect, now: NOW });
  assert.equal(none.seen.made.length, 1, 'one probe share, made on this computer, not one per computer');
  assert.equal(door.calls.filter(call => call.method === 'tools:run').every(call => call.pins === undefined), true, 'never pinned to another computer');
});

test('the share look is kept only for a computer that read its wakes', async () => {
  const door = madeUpDoor({ pages: [{ status: 403, body: { code: 'no_right', detail: { words: 'no right granted' } } }], run: madeUpShare().run });
  const store = madeUpStore();
  const answer = await runTell({ input: WITH_PROBE, door: DOOR, connection: 'postgres://made-up', fetchImpl: door.fetchImpl, connect: store.connect, now: NOW });
  assert.equal(answer.computers[MAC].share_route, undefined);
  assert.deepEqual(answer.findings_opened, [findingId(MAC, 'cannot-read-its-wakes')]);
});

test('redact takes the key out of a share URL and out of a bare key, and leaves the rest', () => {
  assert.equal(redact(`see ${URL_WITH_KEY} and ${BARE_KEY}.`), 'see https://files.example.com/share/ab12cd/<key> and shr_<key>.');
  assert.equal(redact(`"url":"${URL_WITH_KEY}","x":1`), '"url":"https://files.example.com/share/ab12cd/<key>","x":1');
  assert.equal(redact('no key here: /share/ab12cd'), 'no key here: /share/ab12cd');
});

test('first-byte reads the range and answers the status; a failure says its words with the key out', async () => {
  const seen = [];
  const fetchStatus = status => async (url, options) => { seen.push({ url, range: options.headers.range }); return { status, body: { cancel: async () => {} } }; };
  assert.deepEqual(await firstByte(URL_WITH_KEY, fetchStatus(206)), { status: 206 });
  assert.deepEqual(await firstByte(URL_WITH_KEY, fetchStatus(503)), { status: 503 });
  assert.deepEqual(seen.map(one => one.range), ['bytes=0-0', 'bytes=0-0']);
  const failed = await firstByte(URL_WITH_KEY, async () => { throw new TypeError('fetch failed', { cause: new Error(`getaddrinfo ENOTFOUND ${URL_WITH_KEY} ${BARE_KEY}`) }); });
  assert.equal(failed.status, null);
  assert.match(failed.words, /^the share route did not answer: getaddrinfo ENOTFOUND /);
  assert.ok(!failed.words.includes(KEY) && !failed.words.includes('barekey'), failed.words);
});

/** The run as the engine starts it, with every byte it writes kept: stdout, stderr and the exit code. */
async function started({ door, store, input = WITH_PROBE, connect = store.connect }) {
  const out = [];
  const err = [];
  const code = await main({ stdin: Readable.from([Buffer.from(JSON.stringify(input))]), stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) },
    takeDoor: () => DOOR, takeConnection: () => 'postgres://made-up', fetchImpl: door.fetchImpl, connect, now: NOW });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

const holdsNoKey = (text, where) => {
  assert.ok(!text.includes(KEY) && !text.includes('barekey'), `${where} holds a share key: ${text}`);
};

test('stdout, stderr and the result hold no share key, even when a refusal and a thrown error quote the link', async () => {
  // A refusal that quotes the link (the share route's words) and a store that throws an error quoting it.
  const quoting = madeUpShare({ route: { status: null, words: `refused ${URL_WITH_KEY} and ${BARE_KEY}` } });
  const store = madeUpStore();
  const door = madeUpDoor({ run: quoting.run });
  const ok = await started({ door, store });
  assert.equal(ok.code, 0, ok.stderr);
  holdsNoKey(ok.stdout, 'stdout');
  holdsNoKey(ok.stderr, 'stderr');
  assert.match(ok.stdout, /\/share\/ab12cd\/<key>/);
  assert.equal(JSON.parse(ok.stdout).computers[MAC].share_route.status, null);
  for (const row of store.rows.values()) holdsNoKey(JSON.stringify(row), 'a finding row');

  // The look throws: the door's fetch fails on the share_file call itself, quoting the link, and the store refuses with it too.
  const broken = madeUpDoor({ run: madeUpShare().run });
  const refused = await started({ door: broken, store: madeUpStore(), connect: async () => { throw new Error(`the store refused ${URL_WITH_KEY} then ${BARE_KEY}`); } });
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, '');
  holdsNoKey(refused.stderr, 'stderr');
  assert.match(refused.stderr, /the store refused https:\/\/files\.example\.com\/share\/ab12cd\/<key> then shr_<key>/);

  // The door cannot be reached and says so with the link it was handed in the error: the share look says it, redacted.
  const unreached = madeUpDoor({ run: madeUpShare().run });
  const throwing = { fetchImpl: async (url, options) => {
    if (JSON.parse(options.body).method === 'tools:run') throw new Error(`socket closed for ${URL_WITH_KEY}`);
    return unreached.fetchImpl(url, options);
  } };
  const said = await started({ door: throwing, store: madeUpStore() });
  assert.equal(said.code, 0);
  holdsNoKey(said.stdout, 'stdout');
  holdsNoKey(said.stderr, 'stderr');
});

test('the shared cards name no share host: the first-byte reader is a keyless public reader of the link it is given', async () => {
  const { readFileSync } = await import('node:fs');
  const card = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8'));
  const cards = [];
  const walk = value => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      if (value.invoke && typeof value.id === 'string') cards.push(value);
      Object.values(value).forEach(walk);
    }
  };
  walk(card);
  const reader = cards.find(one => one.id === 'tool:read-the-first-byte-of-a-share-link');
  assert.ok(reader, 'the first-byte card');
  assert.equal(reader.invoke.public_read, true);
  assert.deepEqual(reader.invoke.may_reach, []);
  assert.ok(!reader.invoke.records, 'it holds no value');
  assert.match('https://files.example.com/share/ab12cd/x', new RegExp(reader.input_schema.properties.url.pattern));
  assert.doesNotMatch('https://files.example.com/other', new RegExp(reader.input_schema.properties.url.pattern));
  for (const one of cards) assert.deepEqual(one.invoke.may_reach ?? [], [], `${one.id} names no host`);
});
