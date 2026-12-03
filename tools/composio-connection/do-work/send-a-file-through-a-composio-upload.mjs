#!/usr/bin/env node
import { realpathSync } from 'node:fs';
// tools/composio-connection/do-work/send-a-file-through-a-composio-upload.mjs
//
// PURPOSE: tool:send-a-file-through-a-composio-upload, run in the tool container. Some apps take a large file in two requests: the
// first opens an upload with the file's facts and answers the address of that upload in its Location header; the second sends the
// file's bytes to that address. Both requests go through the same account proxy as run-a-composio-action, so the account's sign-in
// stays with Composio. The bytes are never read here: the second request hands Composio the file's share address (binary_body.url),
// and Composio fetches it and sends it on. Nothing here names an app, a host or an account: the caller's row or step names the
// opening request and the file's share.
//
// Non-Negotiable Invariants:
// 1. The upload address is a credential for that one upload: it is kept only in this run's memory, sent only back through the
//    proxy, and never answered, logged or written. The answer carries only the app's answer to the second request.
// 2. The upload address must be https on the same host as the opening request's endpoint; any other address is refused before the
//    bytes request leaves.
// 3. The file's share is an https address; the opening request is JSON; anything else is refused before any request leaves.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeComposioProxy, Refused } from '../read-data/composio-call.mjs';
import { stripSecrets } from '../../keep-secrets-out-of-answers/read-data/strip-secrets.mjs';

const https = value => {
  try { const url = new URL(value); return url.protocol === 'https:' ? url : null; } catch { return null; }
};
const headerOf = (headers, name) => {
  if (!headers || typeof headers !== 'object') return null;
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  if (!found) return null;
  return Array.isArray(found[1]) ? String(found[1][0] ?? '') : String(found[1] ?? '');
};

/** Open the upload, then send the file's bytes to it. Answers {account_id, status, data}: the app's answer to the bytes request. */
export async function sendAFileThroughAComposioUpload(request = {}, { proxy = makeComposioProxy() } = {}) {
  const { account_id: accountId, user_id: userId, project_id: projectId, open, file } = request;
  if (typeof accountId !== 'string' || !accountId) throw new Refused('Give account_id, the Composio connection id of the account.');
  if (!open || typeof open !== 'object' || Array.isArray(open)) throw new Refused('Give open: {endpoint, method, body, parameters}, the request that opens the upload.');
  const opened = https(open.endpoint);
  if (!opened) throw new Refused('The opening request\'s endpoint is a whole https address, so the upload address can be checked against its host.');
  if (open.method !== undefined && !['POST', 'PUT'].includes(open.method)) throw new Refused('An upload is opened with POST or PUT.');
  if (!file || typeof file !== 'object' || !https(file.share_url)) throw new Refused('Give file: {share_url, media_type, byte_length}, its share an https address.');
  if (typeof file.media_type !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(file.media_type)) throw new Refused('Give file.media_type, the file\'s media type (for example video/mp4).');
  if (!Number.isInteger(file.byte_length) || file.byte_length <= 0) throw new Refused('Give file.byte_length, the file\'s size in bytes.');

  const first = await proxy({ ...open, method: open.method ?? 'POST' }, accountId, userId, projectId);
  if (first.status !== null && (first.status < 200 || first.status >= 300)) throw new Refused(`The app refused to open the upload (${first.status}): ${JSON.stringify(stripSecrets(first.data)).slice(0, 300)}`);
  const address = https(headerOf(first.headers, 'location'));
  if (!address) throw new Refused('The app opened no upload: its answer named no https upload address.');
  if (address.hostname !== opened.hostname) throw new Refused(`The upload address is on ${address.hostname}, not ${opened.hostname} where it was opened, so no bytes were sent.`);

  const second = await proxy({
    endpoint: address.toString(),
    method: 'PUT',
    binary_body: { url: file.share_url, content_type: file.media_type },
    parameters: [{ name: 'Content-Type', value: file.media_type, in: 'header' }],
  }, accountId, userId, projectId);
  if (second.status !== null && (second.status < 200 || second.status >= 300)) throw new Refused(`The app did not take the file's bytes (${second.status}): ${JSON.stringify(stripSecrets(second.data)).slice(0, 300)}`);
  return { account_id: accountId, status: second.status, data: stripSecrets(second.data) };
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  sendAFileThroughAComposioUpload(JSON.parse(readFileSync(0, 'utf8') || '{}'))
    .then(answer => process.stdout.write(`${JSON.stringify(answer)}\n`))
    .catch(error => { process.stderr.write(`${error.message}\n`); process.exit(1); });
}
