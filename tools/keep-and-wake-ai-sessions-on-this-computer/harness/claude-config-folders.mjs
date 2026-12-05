// The accounts inventory shared by the Claude Cloud controller and its native check.
// Inspect only directory names immediately under home and the presence of each account marker.
// A configured folder does not prove a valid login or available quota. No file contents, credentials,
// Keychain entries, sessions or network endpoints are read here.
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function claudeConfigFolders({ home = homedir() } = {}) {
  const folders = readdirSync(home, { withFileTypes: true })
    .filter(item => item.isDirectory() && /^\.claude(?:[-_][A-Za-z0-9_-]+)?$/.test(item.name)
      && (existsSync(join(home, item.name, '.claude.json'))
        || (item.name === '.claude' && existsSync(join(home, '.claude.json')))))
    .map(item => item.name).sort();
  return { folders, count: folders.length };
}

// The committed accounts-only check invokes this credential-free owner directly.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = process.argv[2];
  if (process.argv.length !== 3 || !isAbsolute(output) || !output.endsWith('.json')) {
    process.stderr.write('Give one absolute JSON output path through the committed accounts check.\n');
    process.exitCode = 1;
  } else {
    const accounts = claudeConfigFolders();
    writeFileSync(output, `${JSON.stringify({ ...accounts, credentials_read: false, availability_observed: false }, null, 2)}\n`,
      { mode: 0o600, flag: 'wx' });
    process.stdout.write(`${JSON.stringify({ configured_folders: accounts.count, credentials_read: false, availability_observed: false })}\n`);
  }
}
