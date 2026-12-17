// harness/support-place.mjs
//
// PURPOSE
//   The one way this tool's programs turn a place in their settings into a path: `{support}/<name>` is <name> in this computer's
//   support folder (the copy support-folder-of-keep-and-wake-ai-sessions of tool:use-your-tools-from-a-shell's resolver), and `~`
//   is the home folder. Before Dec 17 2026 the places were in the home dot-folder ~/.trillion; the first time a place is asked for,
//   what an older install kept at ~/.trillion/<name> is moved into it once, by rename (supportPlaceMovedFrom), so no cursor, held
//   task or inbox is lost or begun again.
//
// NON-NEGOTIABLE INVARIANTS
//   1. One rule for every place of this tool: the older place of `{support}/<name>` is `~/.trillion/<name>` (OLDER_ROOT), and no
//      program names a home dot-folder of its own.
//   2. A place is resolved, and its older one moved, once per process: the answer is kept, so a program that asks for a place
//      for each of thousands of sessions reads the file system once.
//   3. An absolute path, or one in the home folder's notation, is answered as written (a test's own folder, a person's ~/.claude).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { supportPlaceMovedFrom } from './support-folder-of-keep-and-wake-ai-sessions/read-data/support-folder.mjs';

/** Where an older install kept every place this tool now keeps under {support}. It goes once every computer's move is read back. */
export const OLDER_ROOT = '~/.trillion';

const resolved = new Map();

/** A place from settings as an absolute path: {support}/<name> in the support folder (its older place moved in first), ~ the home folder. */
export function placeOf(path, { home = homedir(), env = process.env, platform = process.platform } = {}) {
  const text = String(path);
  if (text === '~' || text.startsWith('~/')) return join(home, text.slice(1));
  if (!text.startsWith('{support}/')) return text;
  const ways = Object.entries(env).filter(([name]) => name.endsWith('_SUPPORT') || name === 'XDG_STATE_HOME' || name === 'LOCALAPPDATA').sort();
  const key = JSON.stringify([home, platform, ways, text]);
  if (!resolved.has(key)) {
    const name = text.slice('{support}/'.length);
    resolved.set(key, supportPlaceMovedFrom(text, `${OLDER_ROOT}/${name}`, { home, env, platform }).place);
  }
  return resolved.get(key);
}
