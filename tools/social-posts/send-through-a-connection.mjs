import { makeComposioProxy } from '../composio-connection/read-data/composio-call.mjs';
import { sendAPost as send } from './read-data/send-a-post.mjs';

// Only the sender lays the relay connection reader. The other post tools share read-data without it.
export function sendAPost(input, { files } = {}) {
  return send(input, { files, relayProxy: makeComposioProxy() });
}
