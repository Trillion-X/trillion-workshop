// Safe response evidence shared by the player and its original deployment owner.
// These hashes identify configuration, never credentials or session tokens.
import { createHash } from 'node:crypto';

export const ACCESS_CHECK_MARKER = '__review_client_access_check';
export const ACCESS_EVIDENCE_PROTOCOL = 'review-client-access-response/1';
export const ACCESS_EVIDENCE_PREFIX = `${ACCESS_EVIDENCE_PROTOCOL} `;
export const ACCESS_RECEIPT_HEADER = 'x-review-client-access-receipt';
export const accessHash = value => createHash('sha256').update(value).digest('hex');
export function admissionIdentity({ keys, issuer, audience, admit, teamClaim }) {
  return accessHash(JSON.stringify({ keys, issuer, audience, admit: admit === null ? null : [...new Set(admit.map(email => email.toLowerCase()))].sort(), team_claim: teamClaim }));
}

// No unknown query, credential, body, email, host or free text enters the log.
export function evidenceTarget(url, method) {
  if (method !== 'GET') return null;
  if (url.pathname === '/' && !url.search) return '/';
  const fields = url.pathname === '/plan.json' ? ['piece', ACCESS_CHECK_MARKER]
    : url.pathname === '/tile.mp4' ? ['piece', 'head', ACCESS_CHECK_MARKER] : null;
  if (!fields || [...url.searchParams.keys()].some(key => !fields.includes(key))
      || fields.some(key => url.searchParams.getAll(key).length !== 1) || url.searchParams.get(ACCESS_CHECK_MARKER) !== '1'
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(url.searchParams.get('piece') ?? '')
      || (fields.includes('head') && !/^1f:[0-9a-f]{64}$/.test(url.searchParams.get('head') ?? ''))) return null;
  const query = new URLSearchParams(fields.map(key => [key, url.searchParams.get(key)]));
  return `${url.pathname}?${query}`;
}
