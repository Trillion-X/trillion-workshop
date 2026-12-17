// test/support-site.mjs: a test's own home folder with the site installed in it, as every computer that runs these programs has
// one (the command's install writes {support}/cli/site.json), and where a place of this tool's programs is in that home.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { placeOf } from '../harness/support-place.mjs';

/** `home` with the trillion site installed where this platform's support folder is; answers `home`. */
export function installSite(home, platform = process.platform) {
  const folder = platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Trillion', 'cli') : join(home, '.local', 'state', 'trillion', 'cli');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'site.json'), JSON.stringify({ cli: 'trillion', site_name: 'Trillion' }));
  return home;
}

/** Where the place `{support}/<name>` of this tool's programs is for a program run with HOME=`home` and no support variable. */
export const placeIn = (home, name, platform = process.platform) => placeOf(`{support}/${name}`, { home, env: {}, platform });
