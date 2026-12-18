// The Better Auth node server, mounted as its Node integration docs show (toNodeHandler from better-auth/node). Requests under
// the base path, and the OAuth and protected-resource discovery documents under /.well-known/, go to Better Auth. The
// sign-in pages are this tool's own files (pages/), answered by address as pages/routes.json says (pages.mjs). While
// settings.sell is on, a GET under its buy path is a purchase of the offer it names (sell.mjs).

import { createServer } from 'node:http';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { auth, pool, settings } from './auth.mjs';
import { closeStore, migrateStore } from './store.mjs';
import { pageAnswer, signInFirst } from './pages.mjs';
import { relatedOrigins } from './attached-origins.mjs';
import { appleAppSiteAssociation } from './apple-app-site-association.mjs';
import { serveInternal } from './internal-verify.mjs';
import { oauthCorsHeaders } from './loopback-cors.mjs';
import { readiness, stopWithoutDropping } from './stop-without-dropping.mjs';
import { BUY_PATH, buyAnswer } from './sell.mjs';

// Every start makes or updates the tables for the options it runs, one process at a time (store.mjs), before it answers anything.
await migrateStore(auth, settings);

const handler = toNodeHandler(auth);
const ours = url => url.startsWith(`${settings.base_path}/`) || url.startsWith('/.well-known/');

const server = createServer(async (request, response) => {
  if (readiness(request, response)) return;
  const url = request.url ?? '';
  if (url === '/.well-known/webauthn' && request.method === 'GET') {
    return relatedOrigins(settings).then(body => response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=300' }).end(JSON.stringify(body)));
  }
  // Apple's associated domains file on this host (apple-app-site-association.mjs): the apps that may use this sign-in's passkeys
  // and, with settings.apps.applink_paths, the apps that open this host's links on their own screens.
  const association = url === '/.well-known/apple-app-site-association' && request.method === 'GET' ? appleAppSiteAssociation(settings.apps) : null;
  if (association) {
    return response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=300' }).end(JSON.stringify(association));
  }
  // OAuth discovery, registration and token CORS (oauth-cors.mjs, falling back to loopback-cors.mjs when public_cors is off): preflight here, requests with the headers.
  const cors = oauthCorsHeaders(request, settings);
  if (cors && request.method === 'OPTIONS') return response.writeHead(204, cors).end();
  if (cors) for (const [name, value] of Object.entries(cors)) response.setHeader(name, value);
  if (ours(url)) return handler(request, response);
  // The browser can submit before the client has loaded, including on a stale tab.
  if (request.method === 'POST' && new URL(url, settings.base_url).pathname === '/sign-out') {
    const headers = { 'cache-control': 'no-store' };
    const origin = request.headers.origin;
    const home = new URL(settings.base_url).origin;
    if (!origin || (origin !== home && !(settings.trusted_origins.includes(origin)
        && origin === 'https://' + request.headers.host))) {
      return response.writeHead(403, headers).end();
    }
    try {
      const result = await auth.api.signOut({ headers: fromNodeHeaders(request.headers), body: {}, asResponse: true });
      const cookies = result.headers.getSetCookie();
      if (result.ok && cookies.length) {
        return response.writeHead(303, { ...headers, 'set-cookie': cookies, location: '/sign-in' }).end();
      }
    } catch {
      // Keep the person on the sign-out screen if the provider cannot answer.
    }
    const retry = pageAnswer('/sign-out');
    return response.writeHead(503, retry.headers).end(retry.body);
  }
  if (settings.sell?.enabled && request.method === 'GET' && url.startsWith(BUY_PATH)) {
    const answer = await buyAnswer(auth, settings.sell, new URL(url, settings.base_url), fromNodeHeaders(request.headers));
    return response.writeHead(answer.status, answer.headers).end(answer.body ?? undefined);
  }
  // A page only a signed-in person sees (routes.json `signed_in`) sends anyone with no session to sign in first, and back. A session read
  // that fails is not taken for a signed-out person: the page is answered, and its script says the read failed.
  const signIn = request.method === 'GET' || request.method === 'HEAD' ? signInFirst(url) : null;
  if (signIn && await auth.api.getSession({ headers: fromNodeHeaders(request.headers), query: { disableCookieCache: true } }).catch(() => 'unread') === null) {
    return response.writeHead(302, { location: signIn, 'cache-control': 'no-store' }).end();
  }
  const answer = request.method === 'GET' || request.method === 'HEAD' ? pageAnswer(url) : null;
  if (answer) return response.writeHead(answer.status, answer.headers).end(request.method === 'HEAD' ? undefined : answer.body);
  response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
}).listen(settings.port, '127.0.0.1', () => {
  console.log(`better-auth listening on ${settings.base_url}${settings.base_path}`);
});

// The computer's own side: the engine's API key check (internal-verify.mjs), on a listener Caddy never reaches.
const internal = settings.internal
  ? serveInternal(auth, settings.internal, settings.credential_standing, settings.api_key?.scoped_create).on('listening', () => console.log(`better-auth internal on ${settings.internal.host}:${settings.internal.port}`))
  : null;

// A deploy starts the next release beside this one; this one finishes what it holds before it ends.
stopWithoutDropping([server, internal].filter(Boolean), settings.stop, () => closeStore(settings, pool));
