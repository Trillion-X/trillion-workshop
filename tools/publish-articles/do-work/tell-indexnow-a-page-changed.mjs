// tools/publish-articles/do-work/tell-indexnow-a-page-changed.mjs
//
// PURPOSE
//   Tell the IndexNow engines (one endpoint shares a submission with every engine in the protocol) that pages of a site
//   are new or changed, so they are crawled now rather than when found. The site serves its key at KEY_LOCATION; the key
//   is public by the protocol's design.
//
// USE
//   node tell-indexnow-a-page-changed.mjs ENDPOINT KEY KEY_LOCATION URL [URL...]
//   ENDPOINT: the IndexNow submission address (for example https://api.indexnow.org/indexnow). Every URL must be on the
//   key location's host. Prints {"status", "accepted", "urls", "seconds"}; exits 1 when the endpoint does not accept.
//
// NON-NEGOTIABLE INVARIANTS
//   1. The key is checked to be served at KEY_LOCATION with the same text before anything is sent; a key the site does
//      not serve is never submitted.
//   2. Only URLs on the key's own host are sent.
const [, , endpoint, key, keyLocation, ...urls] = process.argv;
const started = Date.now();
const host = new URL(keyLocation).host;
const out = { status: null, accepted: false, urls: urls.filter(u => new URL(u).host === host), seconds: 0 };
const served = await fetch(keyLocation).then(r => (r.ok ? r.text() : null)).catch(() => null);
if (!served || served.trim() !== key) {
  out.error = `the site does not serve the key at ${keyLocation}`;
} else if (!out.urls.length) {
  out.error = 'no URL is on the key location host';
} else {
  const answer = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host, key, keyLocation, urlList: out.urls }) }).catch(error => ({ status: 0, error }));
  out.status = answer.status;
  out.accepted = answer.status === 200 || answer.status === 202;
  if (!out.accepted) out.error = answer.error ? String(answer.error.message) : await answer.text?.().then(t => t.slice(0, 300)).catch(() => null);
}
out.seconds = (Date.now() - started) / 1000;
console.log(JSON.stringify(out));
process.exitCode = out.accepted ? 0 : 1;
