// A stand-in for the shell command's module in the stream's tests: one site is installed (`installed-site`), and only that site
// declares the local door, as on a computer where the command is installed and a tool is run as its own file.
import { basename } from 'node:path';
let spoken = null;
export const seen = [];
export function installedCli() { return 'installed-site'; }
export function siteOf({ invoked = process.argv[1] ?? '' } = {}) {
  seen.push(invoked);
  const cli = basename(invoked).replace(/\.m?js$/, '');
  return { cli, site_name: cli };
}
export function speakFor(site) { spoken ??= site; }
export function findLocalDoor() { return spoken?.cli === 'installed-site' ? 'http://127.0.0.1:8788/mcp' : null; }
export async function credentialFor() { return { bearer: 'stand-in' }; }
export function repliesOf() { return []; }
