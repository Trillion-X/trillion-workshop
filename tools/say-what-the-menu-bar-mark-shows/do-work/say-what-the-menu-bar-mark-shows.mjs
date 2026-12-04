import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
// tools/say-what-the-menu-bar-mark-shows/do-work/say-what-the-menu-bar-mark-shows.mjs
//
// tool:say-what-the-menu-bar-mark-shows, run as a function in the tool container:
//
//   node do-work/say-what-the-menu-bar-mark-shows.mjs < <the input as JSON>
//
// and prints { result } on its last line (or { error } with exit 1). It is what the Mac menu bar item's mark says: how
// many things are running, the newest running one with how far it has got, the unread count, and, when nothing is
// running, the next calendar line. The caller reads the person's running records and unread count and hands them over.
//
// Port of old trillion parts' alone-page glance (src/workspace/alone-page.tsx, the `glance` message built from the page's
// notification stream, commit cdb3894b25): the newest running record is "now", its progress rounded to two places when it
// has a numeric value, the list is the first eight running titles, and the "next" line stands in when nothing runs.
export { sayWhatTheMenuBarMarkShows } from '../show/menu-bar-mark.mjs';
import { sayWhatTheMenuBarMarkShows } from '../show/menu-bar-mark.mjs';

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const { readFileSync } = await import('node:fs');
  try {
    process.stdout.write(JSON.stringify({ result: sayWhatTheMenuBarMarkShows(JSON.parse(readFileSync(0, 'utf8') || '{}')) }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }) + '\n');
    process.exitCode = 1;
  }
}
