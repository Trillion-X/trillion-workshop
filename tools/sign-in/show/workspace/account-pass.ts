// tools/sign-in/show/workspace/account-pass.ts
//
// PURPOSE
//   The workspace page's one account: the person's session with the sign-in tool, at the front door the page is served
//   from. The page names where its session is read (<html data-account-session>) and where a person signs in
//   (data-sign-in), both on its own origin. The session is read once per page, and every screen that asks who is
//   signed in gets that one answer. The page holds no pass: the front door turns the session cookie into the person's
//   pass on each call to /mcp that carries `frontDoorHeaders` (keep-an-engine-on-a-computer
//   caddy-route-engine-signed-in-pages.caddy, @page_operation), so no screen runs an OAuth flow of its own and no OAuth
//   client metadata document is fetched for the page.
//   Until Dec 16 2026 this file was the page's own OAuth code flow, and the Calendar asked it for a pass: every open made
//   the sign-in fetch the client document /workspace/client.json, which no build wrote since Dec 2 2026 (404), and two
//   opens in one second were refused by Better Auth's CIMD plugin with "metadata document fetch is within the per-client
//   minimum interval", shown in place of the screen.
//
// NON-NEGOTIABLE INVARIANTS
//   1. One session read per page: every caller shares it. A read that fails is asked again by the next caller.
//   2. The session and sign-in addresses are the page's own origin; any other is refused, never followed.
//   3. Nothing here holds, asks for or writes a pass.

/** The person the session names. */
export type SignedIn = { id: string };

/** The headers a same-origin call to the page's own /mcp carries, so the front door puts the person's pass on it. */
export const frontDoorHeaders: Readonly<Record<string, string>> = Object.freeze({ 'x-account-page': '1' });

const ownAddress = (address: string | undefined): URL | null => {
  if (!address) return null;
  const url = new URL(address, location.origin);
  return url.origin === location.origin ? url : null;
};

async function readSession(): Promise<SignedIn> {
  const { accountSession, signIn } = document.documentElement.dataset;
  const session = ownAddress(accountSession);
  if (!session) throw Error('Account unavailable');
  const response = await fetch(session, { cache: 'no-store', mode: 'same-origin', credentials: 'same-origin' });
  if (response.status !== 401 && !response.ok) throw Error('Account unavailable');
  const id = response.ok ? ((await response.json().catch(() => null)) as { user?: { id?: unknown } } | null)?.user?.id : null;
  if (typeof id === 'string' && id) return { id };
  const target = ownAddress(signIn);
  if (!target) throw Error('Sign in unavailable');
  target.searchParams.set('next', location.pathname + location.search + location.hash);
  location.replace(target);
  return new Promise<never>(() => {});
}

let read: Promise<SignedIn> | null = null;

/** The signed-in person, from the page's one session read. With no session the page goes to sign in and this never
 *  answers. */
export function signedIn(): Promise<SignedIn> {
  read ??= readSession().catch((error: unknown) => {
    read = null;
    throw error;
  });
  return read;
}
