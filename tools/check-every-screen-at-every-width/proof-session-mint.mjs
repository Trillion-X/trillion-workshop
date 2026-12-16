// tools/check-every-screen-at-every-width/proof-session-mint.mjs
//
// PURPOSE
//   Mints the proof accounts' sessions again before they end, so the signed-in live check keeps working with no person's
//   hand. Three runs, one per step of workflow:keep-the-proof-sessions-signed-in, because a run that holds a key reaches only
//   that key's hosts: the AgentMail key reaches only the mailbox, and the sessions reach only the sites.
//     1. askForSignInCodes      (no key)                         asks each site to send its proof account a sign-in code
//     2. keepSignInCodes        (agentmail-api-key on fd 4)      reads each code from the proof inbox and puts the codes in
//                                                                the vault as proof-sign-in-code, bound to the sites
//     3. signInWithKeptCodes    (proof-sign-in-code on fd 4,     exchanges each code for its session at its site, checks the
//                                proof-sessions on fd 5)         session is the proof account's, puts the merged sessions as
//                                                                proof-sessions and marks the code value spent
//
// NON-NEGOTIABLE INVARIANTS
//   1. A code and a cookie are never in an input, an answer, a log or a file: they go from the mailbox to the vault and from the
//      vault to the site. Answers carry origins, statuses, cookie names and times only.
//   2. A code is asked only for the addresses of the accounts the run is given (input accounts, checked by proofAccounts in
//      held-session.mjs); the tool keeps no list of its own. The owner's workflow reads them from its proof_account rows.
//   3. A put names only a value that already exists, with exactly the hosts the accounts' origins name; the engine refuses a
//      run's put to any other name or to wider hosts than the value is bound to (trillion-rust src/secrets/secret-routes.json).
//   4. A session is kept only when the site's own get-session answers the proof account's address for it. An account signs in
//      once, at its origin; each of its same_sign_in_at origins (served by the same sign-in) gets that session's cookies for its
//      own host, kept only when that origin's get-session also answers the proof account's address. No second code is asked.
//
// SHAPE
//   (accounts: [{ origin, email, same_sign_in_at?, renew_when_days_left? }], the proof accounts the run works on)
//   askForSignInCodes({ accounts, origins? }, host) -> { asked_at, origins: [{ origin, sent, status }] }
//   keepSignInCodes({ accounts, asked_at, origins? }, host) -> { kept: [origin], missing: [{ origin, reason }] }
//   signInWithKeptCodes({ accounts }, host) -> { origins: [{ origin, signed_in, reason?, cookies?: [{ name, expires_at }], expires_at? }] }
import { latestSignInCode, readAgentMailKey, signInWithEmailCode } from './email-code.mjs';
import { originsOf, proofAccounts, readHeldSessions, readMounted } from './held-session.mjs';
import { openRecordsDoor } from '../records-door/read-data/records-door.mjs';

// The vault names the mint writes (both must already exist and be bound to the hosts of every given origin: a run never creates
// a name or widens its hosts). The rows that run the three steps mount these same names.
export const PROOF = Object.freeze({ code_value: 'proof-sign-in-code', session_value: 'proof-sessions' });

const CODE_DESCRIPTOR = 4;
const SESSION_DESCRIPTOR = 5;
const SPENT = '{}';
const INBOX_FAILURES = new Set(['code_not_found', 'agentmail_refused', 'agentmail_unavailable', 'agentmail_bad_reply', 'agentmail_scan_incomplete']);

function refuse(code, message) {
  return Object.assign(new Error(message), { code });
}

// The accounts a run works on: all the given ones, or the accounts of the origins asked for, each of which must be an origin a
// given account names (its sign-in origin or one of its same_sign_in_at); an account is worked on once.
export function accountsOf(origins, accounts) {
  if (origins === undefined) return accounts;
  if (!Array.isArray(origins) || origins.length === 0) throw refuse('refused', 'origins is a list of the proof accounts\' origins.');
  return [...new Set(origins.map(origin => {
    const account = accounts.find(one => originsOf(one).includes(origin));
    if (!account) throw refuse('refused', `${origin} is not an origin of a given proof account.`);
    return account;
  }))];
}

// The hosts every put names: those of every origin of all the given accounts, the same hosts the values are bound to.
export const hostsOf = accounts => [...new Set(accounts.flatMap(originsOf).map(origin => new URL(origin).hostname))].sort();

// The proof account's own session at one origin: its cookies, sent to that origin's get-session, must name the proof account.
async function sessionOwnerIs(origin, cookies, email, fetchImpl) {
  const header = cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
  const session = await (await fetchImpl(`${origin}/api/auth/get-session`, { headers: { cookie: header, origin } })).json().catch(() => null);
  if (String(session?.user?.email ?? '').toLowerCase() !== email.toLowerCase()) throw refuse('not_the_proof_account', 'The session is not the proof account\'s.');
}

const answerOf = (origin, cookies) => {
  const ends = cookies.map(endOf).filter(Boolean).sort();
  return { origin, signed_in: true, cookies: cookies.map(cookie => ({ name: cookie.name, expires_at: endOf(cookie) })), expires_at: ends.at(-1) ?? null };
};

const endOf = cookie => (Number.isFinite(cookie.expires) && cookie.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : null);

/** Step 1: each site sends its proof account a sign-in code. Holds no key. */
export async function askForSignInCodes(input = {}, host, { fetchImpl = fetch, now = Date.now } = {}) {
  const chosen = accountsOf(input.origins, proofAccounts(input.accounts));
  const askedAt = now();
  const origins = [];
  for (const { origin, email } of chosen) {
    const sent = await fetchImpl(`${origin}/api/auth/email-otp/send-verification-otp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email, type: 'sign-in' }),
    }).catch(() => null);
    origins.push({ origin, sent: Boolean(sent?.ok), status: sent?.status ?? null });
  }
  if (!origins.some(one => one.sent)) throw refuse('code_not_sent', `No site sent a sign-in code (${origins.map(one => `${one.origin} ${one.status}`).join(', ')}).`);
  return { asked_at: askedAt, origins };
}

/** Step 2: the codes, read from the proof inboxes, put in the vault as the code value. Holds the AgentMail key on fd 4. */
export async function keepSignInCodes(input = {}, host, deps = {}) {
  const { readKey = readAgentMailKey, door = openRecordsDoor(), latest = latestSignInCode } = deps;
  const accounts = proofAccounts(input.accounts);
  if (!Number.isFinite(input.asked_at)) throw refuse('refused', 'asked_at is the epoch milliseconds step 1 answered.');
  const chosen = accountsOf(input.origins, accounts);
  const apiKey = await readKey();
  const codes = {};
  const missing = [];
  for (const { origin, email } of chosen) {
    try {
      codes[origin] = { email, code: await latest({ apiKey, email, sentAt: input.asked_at }, deps) };
    } catch (error) {
      const reason = INBOX_FAILURES.has(error?.code) ? error.code : 'agentmail_lookup_failed';
      missing.push({ origin, reason });
    }
  }
  const kept = Object.keys(codes);
  if (kept.length === 0) {
    const reason = missing.every(one => one.reason === missing[0]?.reason) ? missing[0]?.reason : null;
    throw refuse(reason ?? 'agentmail_lookup_failed', `No proof code was kept (${missing.map(one => `${one.origin}: ${one.reason}`).join(', ')}).`);
  }
  await door.secrets('secrets:put', { name: PROOF.code_value, value: JSON.stringify(codes), hosts: hostsOf(accounts) });
  return { kept, missing };
}

/** Step 3: each kept code exchanged for its session, checked, and the sessions put in the vault. Holds the code value on fd 4
 *  and the sessions on fd 5. */
export async function signInWithKeptCodes(input = {}, host, deps = {}) {
  const { fetchImpl = fetch, door = openRecordsDoor(), now = Date.now } = deps;
  const accounts = proofAccounts(input.accounts);
  const { readCodes = () => readMounted(CODE_DESCRIPTOR), readSessions = () => readHeldSessions({ fd: SESSION_DESCRIPTOR }) } = deps;
  let codes;
  try { codes = JSON.parse((await readCodes()) ?? ''); } catch { throw refuse('no_codes', `No sign-in codes are mounted on descriptor ${CODE_DESCRIPTOR} (${PROOF.code_value}).`); }
  if (!codes || typeof codes !== 'object' || Object.keys(codes).length === 0) throw refuse('no_codes', `${PROOF.code_value} holds no unspent code.`);
  const sessions = await readSessions();
  const origins = [];
  for (const [origin, { email, code } = {}] of Object.entries(codes)) {
    const account = accounts.find(one => one.origin === origin && one.email === email);
    if (!account || typeof code !== 'string') { origins.push({ origin, signed_in: false, reason: 'not_a_proof_account' }); continue; }
    let cookies;
    try {
      cookies = await signInWithEmailCode({ origin, email, code }, { fetchImpl, at: now() });
      await sessionOwnerIs(origin, cookies, email, fetchImpl);
      sessions.set(origin, cookies);
      origins.push(answerOf(origin, cookies));
    } catch (error) {
      origins.push({ origin, signed_in: false, reason: error?.code ?? 'sign_in_failed' });
      continue;
    }
    // The same session at each origin served by the same sign-in: its cookies set for that origin's host, kept only when that
    // origin's own get-session names the proof account.
    for (const other of originsOf(account).slice(1)) {
      const hostname = new URL(other).hostname;
      const there = cookies.map(cookie => ({ ...cookie, domain: hostname }));
      try {
        await sessionOwnerIs(other, there, email, fetchImpl);
        sessions.set(other, there);
        origins.push(answerOf(other, there));
      } catch (error) {
        origins.push({ origin: other, signed_in: false, reason: error?.code ?? 'sign_in_failed' });
      }
    }
  }
  if (origins.some(one => one.signed_in)) {
    await door.secrets('secrets:put', { name: PROOF.session_value, value: JSON.stringify(Object.fromEntries(sessions)), hosts: hostsOf(accounts) });
  }
  // A code is used once: the value is marked spent whether or not its sign-in worked.
  await door.secrets('secrets:put', { name: PROOF.code_value, value: SPENT, hosts: hostsOf(accounts) });
  if (!origins.some(one => one.signed_in)) throw refuse('sign_in_failed', `No proof account signed in (${origins.map(one => `${one.origin} ${one.reason}`).join(', ')}).`);
  return { origins };
}
