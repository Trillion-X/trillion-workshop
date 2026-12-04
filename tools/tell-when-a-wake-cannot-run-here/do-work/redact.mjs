// tools/tell-when-a-wake-cannot-run-here/do-work/redact.mjs
//
// The one place a share link's key is taken out of words. A share URL (`/share/<id>/<key>`) or a bare key (`shr_...`) opens
// the shared file for whoever holds it, so no output of either tool of this package carries one: not its answer, not a
// refusal's words, not a thrown error, not stderr, not a finding's text. The pattern is DATA (read-data/settings.json
// `share_key_pattern`); ports ai-command-center .claude/hooks/lib/runs_here_alarm.py `redact`.
import { readFileSync } from 'node:fs';

const SETTINGS = JSON.parse(readFileSync(new URL('../read-data/settings.json', import.meta.url), 'utf8'));
const SHARE_KEY = new RegExp(SETTINGS.share_key_pattern, 'g');

/** `value` as text with every share link's key replaced: the key of `/share/<id>/<key>` becomes `<key>`, and a bare
 *  `shr_...` becomes `shr_<key>`. */
export const redact = value => String(value).replace(SHARE_KEY, (found, start) => (start ? `${start}<key>` : 'shr_<key>'));
