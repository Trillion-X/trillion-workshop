// tools/check-every-screen-at-every-width/held-session.mjs
//
// PURPOSE
//   The signed-in live check's session: a proof account's cookies, held in the vault as one value (proof-sessions) and mounted by
//   the signed-in row on a descriptor. The value is JSON keyed by origin, { "https://app.trillionxpursuits.com": [cookie, ...], ... };
//   a page signs in with the cookies of its own origin. The value is minted and refreshed by its owner's workflow, never here.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The value is read only from the descriptor the row mounts (fd 4). It is never in an input, argv, the environment, a file,
//      a log or an answer, so no step answer can carry a cookie.
//   2. A refusal names the origin and what is missing, never a cookie's name or value.
//   3. A page gets only its own origin's cookies; a page with no entry is refused, never opened signed out as if it were in.
//
// SHAPE
//   readHeldSessions({ fd? }) -> Map(origin -> [cookie])   (cookie: { name, value, domain?, path?, secure?, httpOnly?, expires? })
//   sessionFor(sessions, url) -> [cookie]
//   heldSessionExpiries({ accounts }, host) -> { renew, origins: [{ origin, expires_at, days_left, cookies: [{ name, expires_at }] }] }   (times only; the refresh workflow reads it)
//   proofAccounts(accounts) -> [account]   (the accounts a run is given, checked)
//   originsOf(account) -> [origin]   (the account's sign-in origin, then each origin that answers its sessions from the same sign-in)
import { createReadStream } from 'node:fs';

export const HELD = Object.freeze({ descriptor: 4, limit: 65536, renew_when_days_left: 2 });

function refuse(code, message) {
  return Object.assign(new Error(message), { code });
}

const isOrigin = text => { try { return typeof text === 'string' && new URL(text).origin === text && text.startsWith('https://'); } catch { return false; } };

// The proof accounts a run works on, given in its input: { origin, email, same_sign_in_at?, renew_when_days_left? } each. The
// tool keeps no list of its own. Whoever runs it names them: a person with no database names them in the input, and an owner who
// keeps them as rows hands them in (workflow:keep-the-proof-sessions-signed-in reads its owner's proof_account rows through the
// owner's where_each_kind_lives map). A code is asked only for the addresses given, and every vault put names exactly the
// given origins' hosts, which the vault refuses when they are wider than the value's own.
export function proofAccounts(accounts) {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw refuse('no_accounts', 'accounts is the list of proof accounts ({ origin, email, same_sign_in_at?, renew_when_days_left? }): name them in the input, or have the owner\'s workflow read its proof_account rows and hand them in.');
  }
  for (const account of accounts) {
    const fine = account && isOrigin(account.origin) && typeof account.email === 'string' && /^[^@\s]+@[^@\s]+$/.test(account.email)
      && (account.same_sign_in_at === undefined || (Array.isArray(account.same_sign_in_at) && account.same_sign_in_at.every(isOrigin)))
      && (account.renew_when_days_left === undefined || (Number.isFinite(account.renew_when_days_left) && account.renew_when_days_left >= 0));
    if (!fine) throw refuse('no_accounts', `A proof account is not { origin: an https origin, email, same_sign_in_at?: [https origin], renew_when_days_left?: days }: ${JSON.stringify(account?.origin ?? null)}.`);
  }
  return accounts;
}

// Every origin a proof account holds a session for: the one it signs in at, then each origin its same_sign_in_at says answers
// its sessions from that same sign-in (a site served through the same sign-in authority, such as a workspace address in front of
// a gateway). One account, one code, one session; the session is checked at each origin before it is kept for it.
export const originsOf = account => [account.origin, ...(account.same_sign_in_at ?? [])];

// A held value a row mounts on a descriptor, read whole (the engine writes the mount once and closes it); null when nothing is
// mounted there or it is longer than limit. Never printed.
export async function readMounted(fd, limit = HELD.limit) {
  let text = '';
  try {
    for await (const bytes of createReadStream(null, { fd, autoClose: false })) {
      text += bytes;
      if (text.length > limit) throw new Error('too long');
    }
  } catch {
    return null;
  }
  return text;
}

// The mounted proof session, checked; the text is dropped after parsing.
export async function readHeldSessions({ fd = HELD.descriptor } = {}) {
  const text = await readMounted(fd);
  if (text === null) throw refuse('no_held_session', `No proof session is mounted on descriptor ${fd} (the signed-in row names proof-sessions).`);
  let value;
  try { value = JSON.parse(text); } catch { throw refuse('no_held_session', 'The mounted proof session is not JSON keyed by origin.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw refuse('no_held_session', 'The mounted proof session is not JSON keyed by origin.');
  const sessions = new Map();
  for (const [origin, cookies] of Object.entries(value)) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw refuse('no_held_session', 'A proof session key is not an origin.'); }
    if (parsed.origin !== origin) throw refuse('no_held_session', `A proof session key is not an origin: use ${parsed.origin}.`);
    const fine = Array.isArray(cookies) && cookies.length > 0 && cookies.every(cookie => cookie && typeof cookie.name === 'string' && cookie.name && typeof cookie.value === 'string');
    if (!fine) throw refuse('no_held_session', `The proof session for ${origin} is not a list of cookies with a name and a value.`);
    sessions.set(origin, cookies);
  }
  return sessions;
}

export function sessionFor(sessions, url) {
  const { origin } = new URL(url);
  const cookies = sessions.get(origin);
  if (!cookies) throw refuse('no_held_session', `The proof session holds no sign-in for ${origin}.`);
  return cookies;
}

// When each origin's sign-in ends: the latest expires of its cookies (Playwright's seconds). The session cookie outlives the
// short cache cookies the server issues again on every visit (better-auth.session_data lasts 5 minutes), so the latest end is the
// session's. A cookie with no expires, or -1, ends with the browser and counts as no end. Answers each cookie's name and end, and
// never a value, so the refresh workflow can mint the session again in time.
// renew is true when any origin of a given proof account has no session or one that ends within that account's
// renew_when_days_left (HELD.renew_when_days_left when it names none): the refresh workflow mints again only then.
export async function heldSessionExpiries(input = {}, host, { readHeld = readHeldSessions, now = Date.now() } = {}) {
  const accounts = proofAccounts(input.accounts);
  const sessions = await readHeld();
  const origins = [...sessions].map(([origin, cookies]) => {
    const endOf = cookie => (Number.isFinite(cookie.expires) && cookie.expires > 0 ? cookie.expires * 1000 : null);
    const ends = cookies.map(endOf).filter(at => at !== null);
    const named = cookies.map(cookie => ({ name: cookie.name, expires_at: endOf(cookie) === null ? null : new Date(endOf(cookie)).toISOString() }));
    if (ends.length === 0) return { origin, expires_at: null, days_left: null, cookies: named };
    const at = Math.max(...ends);
    return { origin, expires_at: new Date(at).toISOString(), days_left: Math.floor(((at - now) / 86400000) * 10) / 10, cookies: named };
  });
  const soon = (origin, days) => {
    const held = origins.find(one => one.origin === origin);
    return !held || (held.days_left !== null && held.days_left < days);
  };
  const renew = accounts.some(account => originsOf(account).some(origin => soon(origin, account.renew_when_days_left ?? HELD.renew_when_days_left)));
  return { renew, origins };
}
