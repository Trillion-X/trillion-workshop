#!/usr/bin/env node
/**
 * live-namespace/do-work/send-a-local-folder.mjs
 *
 * Purpose
 *   Walk one local folder, hash every file it may read, hand the list to the one existing sender
 *   (send-files-from-this-computer.mjs, which starts `live-namespace send-files`), and print one manifest line per
 *   file. This program only builds the list and the manifest; it never uploads a byte itself. A file Files already
 *   holds (same identity) is only recorded (`sent` false); the sender keeps any other file by its identity, names it
 *   /{YYYY-MM-DD}/{original name}, and reads it back before it answers.
 *   From tool-registry 3398ecf241 (live-namespace sends a local folder into Files), re-made on the direct send road.
 *
 * Invariants
 *   - Walked with fs.opendir, never a shell. Symbolic links are not followed.
 *   - Never opened: files git tracks (git ls-files of the folder's repository), node_modules, .Trash and .git
 *     folders, and every name matching secret-file-names.json (a key file is never read, not even to hash it).
 *   - The identity is hashed while streaming from one handle per file; no copy of a file is ever written.
 *   - A file is recorded only when the sender answers `read_back` true or `held` true for its identity.
 *   - Placement is DATA: --rules is a list of standing_rule things ({id, facts: {match: {name_prefix | glob},
 *     place: {owner, kind, role, group}}}); the first rule whose match holds names owner, kind, role and group.
 *     With none, kind is 'unsorted' and owner is left for the account owner.
 *
 * Usage
 *   node send-a-local-folder.mjs --folder <abs> --run <id> --state <abs folder for the list and the sender's state>
 *        [--rules <json | @file>] [--program <live-namespace>]
 *   stdout: one JSON line per file {path, bytes, identity, inbox_name, sent, existing_names, owner, kind, role, group, rule}
 *           (`inbox_name` is the name Files keeps the bytes under)
 *   stderr: one JSON line {sent, recorded, skipped: {git, folder, secret, link, other}}
 */
import { opendir, open as openFile, readFile, realpath, mkdir, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, relative, sep, basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SKIP_FOLDERS = new Set(['node_modules', '.Trash', '.git']);
const HASH_CHUNK = 1 << 20;
const SENDER = fileURLToPath(new URL('./send-files-from-this-computer.mjs', import.meta.url));

/** A glob of the secret-name list (`*` any run of characters, `?` one) as a whole-name expression. */
export const globToRegExp = glob => new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');

export async function secretNamePatterns(file = new URL('./secret-file-names.json', import.meta.url)) {
  const { names } = JSON.parse(await readFile(file, 'utf8'));
  return names.map(globToRegExp);
}

/** Absolute paths git tracks in the repository holding `folder`; empty when the folder is in no repository. */
export async function gitTrackedFiles(folder, { run = promisify(execFile) } = {}) {
  let top;
  try { top = (await run('git', ['-C', folder, 'rev-parse', '--show-toplevel'])).stdout.trim(); } catch { return new Set(); }
  const { stdout } = await run('git', ['-C', top, 'ls-files', '-z'], { maxBuffer: 1 << 28 });
  const realTop = await realpath(top);
  return new Set(stdout.split('\0').filter(Boolean).map(name => join(realTop, name)));
}

/** Every file under `folder` with why each skipped one was skipped; nothing is opened here. */
export async function* walk(folder, { tracked, secrets }) {
  const pending = [folder];
  while (pending.length) {
    const here = pending.pop();
    for await (const entry of await opendir(here)) {
      const path = join(here, entry.name);
      if (entry.isSymbolicLink()) { yield { path, skip: 'link' }; continue; }
      if (entry.isDirectory()) {
        if (SKIP_FOLDERS.has(entry.name)) yield { path, skip: 'folder' };
        else pending.push(path);
        continue;
      }
      if (!entry.isFile()) { yield { path, skip: 'other' }; continue; }
      if (secrets.some(pattern => pattern.test(entry.name))) { yield { path, skip: 'secret' }; continue; }
      if (tracked.has(path)) { yield { path, skip: 'git' }; continue; }
      yield { path };
    }
  }
}

/** A streaming BLAKE3 hasher: the package's own blake3.mjs, else the b3sum program fed through stdin. */
export async function blake3Hasher() {
  try {
    const { blake3 } = await import('./blake3.mjs');
    return () => {
      const state = blake3.create({});
      return { update: bytes => state.update(bytes), digest: async () => Buffer.from(state.digest()).toString('hex') };
    };
  } catch {
    return () => {
      const child = spawn('b3sum', ['--no-names'], { stdio: ['pipe', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', part => { out += part; });
      const done = new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error('b3sum ended with ' + code))));
      });
      return {
        update: bytes => new Promise((resolve, reject) => child.stdin.write(bytes, error => (error ? reject(error) : resolve()))),
        digest: () => { child.stdin.end(); return done; },
      };
    };
  }
}

async function identityOf(path, { open, hasher }) {
  const handle = await open(path, 'r');
  try {
    const hash = hasher();
    const buffer = Buffer.alloc(HASH_CHUNK);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, HASH_CHUNK, null);
      if (bytesRead === 0) break;
      await hash.update(Buffer.from(buffer.subarray(0, bytesRead)));
      bytes += bytesRead;
    }
    const hex = await hash.digest();
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('BLAKE3 of ' + path + ' is not 64 hex digits');
    return { identity: '1f:' + hex, bytes };
  } finally { await handle.close(); }
}

/** The first standing rule whose match holds for this file (relative path or absolute path). */
export function placementOf(rules, { path, rel }) {
  for (const rule of rules) {
    const match = rule?.facts?.match ?? {};
    const prefixHolds = typeof match.name_prefix === 'string' && (rel.startsWith(match.name_prefix) || path.startsWith(match.name_prefix));
    const globHolds = typeof match.glob === 'string' && (globToRegExp(match.glob).test(rel) || globToRegExp(match.glob).test(basename(path)));
    if (prefixHolds || globHolds) {
      const place = rule.facts.place ?? {};
      return { owner: place.owner ?? null, kind: place.kind ?? 'unsorted', role: place.role ?? null, group: place.group ?? null, rule: rule.id ?? null };
    }
  }
  return { owner: null, kind: 'unsorted', role: null, group: null, rule: null };
}

/**
 * The direct send road: write the list, run send-files-from-this-computer.mjs on it, and answer the sender's answer
 * lines. `state` is the folder the list and the sender's state live in (a declared scratch place).
 */
export function sendByTheSendRoad({ state, program = join(homedir(), '.local', 'share', 'live-namespace', 'current', 'live-namespace'), sender = SENDER }) {
  return async entries => {
    await mkdir(state, { recursive: true });
    const list = join(state, 'list.jsonl');
    await writeFile(list, entries.map(({ path, identity, bytes }) => JSON.stringify({ path, identity, bytes })).join('\n') + '\n');
    const stdout = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [sender, '--program', program, '--state', join(state, 'send-files'), '--list', list, '--priority', 'bulk'], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', part => { out += part; });
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve(out) : reject(new Error('the sender ended with ' + code + ': ' + out.slice(-300)))));
    });
    return stdout.split('\n').filter(text => text.startsWith('{')).map(text => JSON.parse(text));
  };
}

/**
 * Send one folder. `send(entries)` answers the sender's answer lines for `entries` ({path, identity, bytes}); an answer
 * line names `path`, `identity`, `name` (or `names`), and `held` or `read_back`. Answers {lines, counts}; each line is
 * also handed to `print`.
 */
export async function sendLocalFolder({ folder, run, rules = [], send, open = openFile, hasher, tracked, secrets, print = () => {} }) {
  if (!isAbsolute(folder)) throw new Error('--folder must be an absolute path');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(run ?? ''))) throw new Error('--run must be one word of letters, digits, . _ -');
  const root = await realpath(folder);
  hasher ??= await blake3Hasher();
  tracked ??= await gitTrackedFiles(root);
  secrets ??= await secretNamePatterns();
  const counts = { sent: 0, recorded: 0, skipped: { git: 0, folder: 0, secret: 0, link: 0, other: 0 } };
  const found = [];
  for await (const item of walk(root, { tracked, secrets })) {
    if (item.skip) { counts.skipped[item.skip] += 1; continue; }
    const { identity, bytes } = await identityOf(item.path, { open, hasher });
    found.push({ path: item.path, rel: relative(root, item.path).split(sep).join('/'), identity, bytes });
  }
  const answers = found.length ? await send(found) : [];
  const answered = new Map(answers.map(answer => [answer.path, answer]));
  const lines = [];
  for (const file of found) {
    const answer = answered.get(file.path);
    const names = [answer?.names ?? answer?.name].flat().filter(Boolean);
    if (!answer || answer.refused || answer.identity !== file.identity || !(answer.held || answer.read_back) || !names.length) {
      throw new Error(`the send road kept no ${file.path}: ${JSON.stringify(answer ?? null).slice(0, 300)}`);
    }
    if (answer.held) counts.recorded += 1; else counts.sent += 1;
    const line = { path: file.path, bytes: file.bytes, identity: file.identity, inbox_name: names[0], sent: !answer.held,
      existing_names: answer.held ? names : [], ...placementOf(rules, file) };
    lines.push(line);
    print(line);
  }
  return { lines, counts };
}

function argsOf(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error('Unexpected word ' + argv[i]);
    flags[argv[i].slice(2)] = argv[i + 1];
  }
  return flags;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === await realpath(process.argv[1]).catch(() => process.argv[1])) {
  try {
    const flags = argsOf(process.argv.slice(2));
    if (!flags.state || !isAbsolute(flags.state)) throw new Error('Give --state: an absolute folder for the list and the sender state');
    const rulesText = flags.rules?.startsWith('@') ? await readFile(flags.rules.slice(1), 'utf8') : (flags.rules ?? '[]');
    const { counts } = await sendLocalFolder({ folder: flags.folder, run: flags.run, rules: JSON.parse(rulesText),
      send: sendByTheSendRoad({ state: flags.state, ...(flags.program ? { program: flags.program } : {}) }),
      print: line => process.stdout.write(JSON.stringify(line) + '\n') });
    process.stderr.write(JSON.stringify(counts) + '\n');
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exit(1);
  }
}
