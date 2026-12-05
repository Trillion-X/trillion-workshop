// Read public metadata only. This never registers a client, signs in, issues tokens, changes settings,
// or follows a redirect. The same Better Auth transport used by the server enforces public DNS/IPs.
import { pathToFileURL } from 'node:url';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { cimdOptions } from './cimd-options.mjs';
import { readSettings } from './settings.mjs';

function httpsUrl(value, label, { originOnly = false, noQuery = false } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be an HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password || value.includes('#') || (noQuery && value.includes('?')) || (originOnly && value !== url.origin)) {
    throw new Error(`${label} must be an HTTPS ${originOnly ? 'origin' : 'URL'} without credentials, a fragment${noQuery ? ' or a query' : ''}`);
  }
  return url;
}

async function readPublicJson(url, fetchResource) {
  try {
    const response = await fetchResource(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
    const status = response.status;
    const isJson = /^(?:application\/json|application\/[^;]+\+json)(?:;|$)/i.test(response.headers.get('content-type') ?? '');
    if (status !== 200 || !isJson) {
      await response.body?.cancel();
      return { status, json: isJson };
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 65536) return { status, json: true, error: 'metadata_too_large' };
      chunks.push(chunk);
    }
    let document;
    try { document = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return { status, json: true, error: 'invalid_json' }; }
    return { status, json: true, document };
  } catch (error) {
    // Transport messages can include the full client ID; report only a bounded error code.
    const code = error.code ?? error.cause?.code;
    return { error: typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'fetch_failed' };
  }
}

const resultOnly = ({ document, ...result }) => result;
const publicOrigins = values => [...new Set((Array.isArray(values) ? values : []).flatMap(value => {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? [url.origin] : []; } catch { return []; }
}))];

export async function checkCimdClient({ clientId, serverOrigin, settings, fetchResource = fetchClientMetadataResource }) {
  const clientUrl = httpsUrl(clientId, 'client_id', { noQuery: true });
  const serverUrl = httpsUrl(serverOrigin, 'server_origin', { originOnly: true });
  const options = cimdOptions(settings, fetchResource);
  const paths = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server'];
  const [metadata, ...discovery] = await Promise.all([readPublicJson(clientUrl.href, fetchResource), ...paths.map(path => readPublicJson(`${serverUrl.origin}${path}`, fetchResource))]);
  const report = {
    checked_at: new Date().toISOString(),
    client: { origin: clientUrl.origin, ...resultOnly(metadata) },
    discovery: discovery.map((response, index) => ({ path: paths[index], ...resultOnly(response) })),
    policy_source: 'local_settings',
    oauth_sign_in_tested: false,
  };
  const authorizationServer = discovery[2].document;
  if (authorizationServer && typeof authorizationServer === 'object') {
    report.discovery[2].issuer_matches_server_origin = authorizationServer.issuer === serverUrl.origin;
    report.discovery[2].cimd_supported = authorizationServer.client_id_metadata_document_supported === true;
    report.discovery[2].private_key_jwt_supported = Array.isArray(authorizationServer.token_endpoint_auth_methods_supported) && authorizationServer.token_endpoint_auth_methods_supported.includes('private_key_jwt');
  }
  const document = metadata.document;
  if (!document || typeof document !== 'object') return report;
  report.client.client_id_matches = document.client_id === clientId;
  report.client.token_endpoint_auth_method = ['none', 'private_key_jwt', 'client_secret_basic', 'client_secret_post'].includes(document.token_endpoint_auth_method) ? document.token_endpoint_auth_method : 'other_or_absent';
  report.client.redirect_origins = publicOrigins(document.redirect_uris);
  if (!report.client.client_id_matches || typeof document.jwks_uri !== 'string') return report;
  let keyUrl;
  try { keyUrl = httpsUrl(document.jwks_uri, 'jwks_uri'); } catch { report.keys = { error: 'invalid_key_url' }; return report; }
  const sameOrigin = keyUrl.origin === clientUrl.origin;
  const appTrusted = (settings.trusted_origins ?? []).includes(keyUrl.origin);
  const paired = options.isCrossOriginJwksUriAllowed({ clientId, jwksUri: document.jwks_uri });
  report.keys = { origin: keyUrl.origin, allowed_by: sameOrigin ? 'same_client_origin' : appTrusted ? 'application_trusted_origin' : paired ? 'exact_cross_origin_pair' : null };
  if (!report.keys.allowed_by) return report;
  const keys = await readPublicJson(document.jwks_uri, fetchResource);
  Object.assign(report.keys, resultOnly(keys));
  if (keys.document) {
    const list = keys.document.keys;
    report.keys.jwk_set_present = Array.isArray(list) && list.length > 0;
    if (report.keys.jwk_set_present) {
      report.keys.key_count = list.length;
      report.keys.key_types = [...new Set(list.map(key => ['RSA', 'EC', 'OKP', 'oct'].includes(key?.kty) ? key.kty : 'unknown'))];
      report.keys.private_key_material_present = list.some(key => key && typeof key === 'object' && ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some(field => field in key));
    }
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--client-id' || args[2] !== '--server-origin') {
      throw new Error('Usage: node check-cimd-client.mjs --client-id HTTPS_METADATA_URL --server-origin HTTPS_SERVER_ORIGIN');
    }
    console.log(JSON.stringify(await checkCimdClient({ clientId: args[1], serverOrigin: args[3], settings: readSettings().settings }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
