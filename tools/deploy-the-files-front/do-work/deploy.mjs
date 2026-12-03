// tools/deploy-the-files-front/do-work/deploy.mjs
//
// The computer tool `tool:deploy-the-files-front` (what-this-tool-does-and-how-to-run-it.json): puts the Files front Worker
// (worker.mjs) on the person's Cloudflare account and turns on its workers.dev address, so live-namespace can send its byte
// store range reads through it (live-namespace settings.json files_front). Run again, it replaces the Worker with this source.
//
// The Cloudflare token is the held name cloudflare-api-token: on descriptor 3 when the engine runs this tool, or on stdin when
// a person's own computer runs the file directly with the input as its one argument:
//   read-a-held-value.sh read cloudflare-api-token | node do-work/deploy.mjs '{"input": {...}}'
// It goes only to Cloudflare's API and never into an answer, an error or a log.
//
// The Worker is pinned to one store and bucket by their SHA-256, never their values (the input's store_origin_sha256 and
// bucket_sha256): the held files-store-endpoint and files-store-bucket are bound to the store's own hosts, so they are never
// sent to Cloudflare from here. Each pin is made on the computer that holds the value, from one held read:
//   read-a-held-value.sh read files-store-endpoint | node do-work/deploy.mjs pin origin
//   read-a-held-value.sh read files-store-bucket | node do-work/deploy.mjs pin name
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const here = new URL('.', import.meta.url);
const SETTINGS = JSON.parse(readFileSync(new URL('settings.json', here), 'utf8'));
const SHA256 = /^[0-9a-f]{64}$/;
const ACCOUNT = /^[0-9a-f]{32}$/;

/** The pin of one held value: the SHA-256 of an endpoint's origin (`origin`) or of a name as it is (`name`). */
export function pin(kind, value) {
  const text = value.trim();
  if (kind === 'origin') return createHash('sha256').update(new URL(text).origin).digest('hex');
  if (kind === 'name') return createHash('sha256').update(text).digest('hex');
  throw new Error('pin origin | pin name');
}

/** One Cloudflare API call; its `result`, or an error that names the call and Cloudflare's own codes (never the token). */
async function call(fetchImpl, token, method, path, body) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined && !(body instanceof FormData)) headers['content-type'] = 'application/json';
  const answer = await fetchImpl(SETTINGS.api + path, { method, headers, body: body instanceof FormData || body === undefined ? body : JSON.stringify(body), redirect: 'error' });
  const said = await answer.json().catch(() => ({}));
  if (!answer.ok || said.success === false) {
    const errors = (said.errors ?? []).map(error => `${error.code} ${error.message}`).join('; ').split(token).join('[held]');
    throw new Error(`Cloudflare refused ${method} ${path.replace(/[0-9a-f]{32}/g, '{account}')}: HTTP ${answer.status} ${errors}`.trim());
  }
  return said.result;
}

/**
 * Deploy the Worker. stdin = { input: { store_origin_sha256, bucket_sha256, account_id? } }; `token` is the held Cloudflare token.
 * Answers { account_id, name, address, most_range_bytes }.
 */
export async function deploy({ input = {} } = {}, { token, fetchImpl = fetch, source = readFileSync(new URL('worker.mjs', here), 'utf8') } = {}) {
  if (typeof token !== 'string' || token === '') throw new Error('No Cloudflare token was handed to this run. Keep cloudflare-api-token in the vault first.');
  const { store_origin_sha256: origin, bucket_sha256: bucket } = input;
  if (!SHA256.test(origin ?? '') || !SHA256.test(bucket ?? '')) {
    throw new Error('Give store_origin_sha256 and bucket_sha256, each 64 lowercase hex (deploy.mjs pin origin | pin name).');
  }
  let account = input.account_id;
  if (account === undefined) {
    const accounts = await call(fetchImpl, token, 'GET', '/accounts?per_page=50');
    if (accounts.length !== 1) throw new Error(`The token reaches ${accounts.length} accounts; name one as account_id.`);
    account = accounts[0].id;
  }
  if (!ACCOUNT.test(account)) throw new Error('account_id is 32 lowercase hex.');
  const name = SETTINGS.name;
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({
    main_module: 'worker.mjs',
    compatibility_date: SETTINGS.compatibility_date,
    bindings: [
      { type: 'plain_text', name: 'STORE_ORIGIN_SHA256', text: origin },
      { type: 'plain_text', name: 'BUCKET_SHA256', text: bucket },
      { type: 'plain_text', name: 'MOST_RANGE_BYTES', text: String(SETTINGS.most_range_bytes) },
    ],
  })], { type: 'application/json' }));
  form.append('worker.mjs', new Blob([source], { type: 'application/javascript+module' }), 'worker.mjs');
  await call(fetchImpl, token, 'PUT', `/accounts/${account}/workers/scripts/${name}`, form);
  await call(fetchImpl, token, 'POST', `/accounts/${account}/workers/scripts/${name}/subdomain`, { enabled: true, previews_enabled: false });
  const { subdomain } = await call(fetchImpl, token, 'GET', `/accounts/${account}/workers/subdomain`);
  return { account_id: account, name, address: `https://${name}.${subdomain}.workers.dev/`, most_range_bytes: SETTINGS.most_range_bytes };
}

async function readAll(stream) {
  let text = '';
  for await (const piece of stream) text += piece;
  return text;
}

async function main(argv) {
  if (argv[0] === 'pin') {
    console.log(pin(argv[1], await readAll(process.stdin)));
    return;
  }
  // Direct run: the input is the argument and the token is stdin. Engine run: the input is stdin and the token descriptor 3.
  const direct = argv.length === 1;
  const stdin = direct ? JSON.parse(argv[0]) : JSON.parse(await readAll(process.stdin));
  const token = (direct ? await readAll(process.stdin) : readFileSync(3, 'utf8')).trim();
  console.log(JSON.stringify(await deploy(stdin, { token })));
}

if (startedAsThisProgram()) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
