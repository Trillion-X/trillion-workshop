// tools/better-auth-official/share-request-paths.mjs
//
// The routes of the share requests (share-requests.mjs serves them under settings.base_path) and the states a request is in, read by
// the server plugin and by the /grants page's script (pages/sign-in-client.mjs), which cannot load the server's modules.
export const SHARE_REQUEST_PATHS = { ask: '/share-request/ask', list: '/share-request/list', decide: '/share-request/decide' };
export const STATUS = { waiting: 'waiting', allowed: 'allowed', refused: 'refused' };
