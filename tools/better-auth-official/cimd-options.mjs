// Better Auth owns client validation and key fetching. This only supplies its documented per-client
// cross-origin key exception; it never adds a key host to the application's trustedOrigins.
// https://www.better-auth.com/docs/plugins/cimd#key-set-origin
export function cimdOptions(settings, fetchClientMetadataResource) {
  const pairs = settings.cimd?.cross_origin_jwks ?? [];
  if (!Array.isArray(pairs)) throw new Error('settings.cimd.cross_origin_jwks must be a list of exact client_origin and jwks_origin pairs');
  for (const pair of pairs) {
    for (const field of ['client_origin', 'jwks_origin']) {
      const value = pair?.[field];
      let url;
      try { url = new URL(value); } catch { /* the named settings error below is enough */ }
      if (typeof value !== 'string' || !url || url.protocol !== 'https:' || url.origin !== value || value.includes('*')) {
        throw new Error(`settings.cimd.cross_origin_jwks ${field} must be an exact HTTPS origin without a path, credentials, query, fragment or wildcard`);
      }
    }
  }
  return {
    fetchClientMetadataResource,
    metadataProfile: 'mcp-2026-07-28',
    isCrossOriginJwksUriAllowed: ({ clientId, jwksUri }) => pairs.some(pair =>
      new URL(clientId).origin === pair.client_origin && new URL(jwksUri).origin === pair.jwks_origin),
  };
}
