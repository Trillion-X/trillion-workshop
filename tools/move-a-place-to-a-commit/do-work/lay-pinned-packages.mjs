#!/usr/bin/env node
// tools/move-a-place-to-a-commit/do-work/lay-pinned-packages.mjs
//
// Usage: node tools/move-a-place-to-a-commit/do-work/lay-pinned-packages.mjs PLACE [--kept FOLDER] [--dry]
// Lays every npm package a Workshop checkout pins (its own pinned-files.json, each `node_modules/...` key) into that
// checkout's node_modules, so a program run straight from the checkout (a plain process, no engine) finds what its tools
// import, the same files an engine run gets (the engine's src/tool_runs/tools/package_fetch.rs puts the same pins into
// each run's folder). workflow:move-a-place-to-a-commit runs it each time it moves a place to a commit. No npm and no package manager.
//
// How each package is laid, at PLACE/KEY (KEY is `node_modules/NAME`, or `node_modules/A/node_modules/B` for a nested
// one, the lockfile's own folder, so Node finds it by its own rules):
//   - already laid at its pin (the `.pinned.json` this program wrote beside it names the same BLAKE3): left as it is;
//   - else from FOLDER/BLAKE3, a folder an engine keeps for that pin (its `.program.json` listing names each file's
//     BLAKE3 and size): every listed file is checked against the listing, then cloned (an APFS clone where the disk
//     makes one, else a copy), never linked, so the checkout never depends on an engine's own folders;
//   - else the archive at the pin's fetch.any url, checked against the pin's BLAKE3, unpacked with its top folder left out.
// A package is made beside its place and renamed into it, so a reader sees the old one or the new one, never half.
//
// Non-Negotiable Invariants:
//   1. Nothing is laid that is not checked against its pin first: an archive by the pin's BLAKE3, a kept folder by its
//      listing, file by file. A mismatch refuses that package by name and lays nothing for it.
//   2. The BLAKE3 is the checkout's own content-identity (tools/content-identity/read-data/identity.mjs), which needs
//      the pinned @noble/hashes. That one package is laid first from its archive, checked against the SHA-512 the
//      checkout's package-lock.json gives it (Node's own crypto), and then against its BLAKE3 pin as well.
//   3. A package nothing pins any more, and that this program laid (it holds `.pinned.json`), is removed. A folder this
//      program did not lay is never touched.
//   4. --dry says what would be laid and from where, and writes nothing.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareWorkspacePages } from './prepare-workspace-pages.mjs';

export const MARK = '.pinned.json';
export const LISTING = '.program.json';
const BOOTSTRAP = 'node_modules/@noble/hashes';
const IDENTITY = 'tools/content-identity/read-data/identity.mjs';
const AT_ONCE = 8;

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const markOf = folder => { try { return readJson(join(folder, MARK)); } catch { return null; } };

/** The npm packages a checkout pins: [{ key, version, url, blake3 }], parents before the packages nested in them. */
export function pinnedPackages(place) {
  const { packages } = readJson(join(place, 'pinned-files.json'));
  return Object.entries(packages).filter(([key]) => key.startsWith('node_modules/')).map(([key, row]) => {
    const pin = row.fetch?.any;
    if (row.archive !== 'tgz' || !pin?.url || !/^[0-9a-f]{64}$/.test(pin.blake3 ?? '')) throw new Error(`${key}: its pin is not one tgz archive with a BLAKE3`);
    return { key, version: row.version, url: pin.url, blake3: pin.blake3 };
  }).sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key));
}

/** Where one package comes from: laid already, an engine's kept folder, or its archive. */
export function sourceOf(place, kept, pin) {
  if (markOf(join(place, pin.key))?.blake3 === pin.blake3) return 'laid';
  return kept && existsSync(join(kept, pin.blake3, LISTING)) ? 'kept' : 'fetch';
}

const fresh = folder => { rmSync(folder, { recursive: true, force: true }); mkdirSync(folder, { recursive: true }); };
/** Puts `staging` at `at`, keeping the packages nested in the one it replaces (their own pins lay them again if needed). */
function swapIn(staging, at) {
  const nested = join(at, 'node_modules');
  if (existsSync(nested) && !existsSync(join(staging, 'node_modules'))) renameSync(nested, join(staging, 'node_modules'));
  rmSync(at, { recursive: true, force: true });
  mkdirSync(dirname(at), { recursive: true });
  renameSync(staging, at);
}

/** Every file under `folder` as the engine unpacks one (kept_files.rs): 0755 for a file that runs, else 0644; folders 0755.
 *  An archive's own modes are not kept, so a file packed unreadable is read like any other. */
function settleModes(folder) {
  chmodSync(folder, 0o755);
  for (const name of readdirSync(folder)) {
    const path = join(folder, name), facts = lstatSync(path);
    if (facts.isDirectory()) settleModes(path);
    else if (facts.isFile()) chmodSync(path, facts.mode & 0o111 ? 0o755 : 0o644);
    else throw new Error(`${path} is neither a file nor a folder`);
  }
}

function unpack(archive, staging) {
  fresh(staging);
  execFileSync('tar', ['-xzf', '-', '--strip-components', '1', '-C', staging], { input: archive, stdio: ['pipe', 'ignore', 'pipe'] });
  settleModes(staging);
}

async function fetchArchive(pin, fetchBytes) {
  const bytes = await fetchBytes(pin.url);
  if (!bytes?.length) throw new Error(`${pin.key}: ${pin.url} answered nothing`);
  return bytes;
}

/** Lays one package from an engine's kept folder: each listed file checked against the listing, then cloned. */
function layKept(pin, folder, staging, hash) {
  const listing = readJson(join(folder, LISTING));
  fresh(staging);
  for (const [path, [blake3, size]] of Object.entries(listing)) {
    const from = join(folder, path);
    if (path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(`${pin.key}: its kept listing names ${path}`);
    if (statSync(from).size !== size || hash(readFileSync(from)) !== blake3) throw new Error(`${pin.key}: kept file ${path} is not the file its listing names`);
    mkdirSync(dirname(join(staging, path)), { recursive: true });
    copyFileSync(from, join(staging, path), constants.COPYFILE_FICLONE);
  }
  settleModes(staging);
}

/** The keys of every package this program laid under `place` (folders holding its mark). */
export function laidKeys(place) {
  const found = [];
  const walk = folder => {
    let names = [];
    try { names = readdirSync(join(place, folder)); } catch { return; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const key = `${folder}/${name}`;
      if (name.startsWith('@')) { walk(key); continue; }
      if (existsSync(join(place, key, MARK))) found.push(key);
      walk(`${key}/node_modules`);
    }
  };
  walk('node_modules');
  return found;
}

/** Lays every pinned package of `place`. Answers { laid: [{ key, from }], kept_as_is, removed, refused: [{ key, why }] }. */
export async function layPinnedPackages(place, { kept = null, dry = false, fetchBytes = async url => new Uint8Array(await (await fetch(url)).arrayBuffer()) } = {}) {
  place = resolve(place);
  const pins = pinnedPackages(place);
  const answer = { laid: [], kept_as_is: 0, removed: [], refused: [] };
  const plan = pins.map(pin => ({ pin, from: sourceOf(place, kept, pin) }));
  answer.kept_as_is = plan.filter(row => row.from === 'laid').length;
  const todo = plan.filter(row => row.from !== 'laid');
  const pinnedKeys = new Set(pins.map(pin => pin.key));
  const stale = laidKeys(place).filter(key => !pinnedKeys.has(key));
  if (dry) return { ...answer, laid: todo.map(row => ({ key: row.pin.key, from: row.from })), removed: stale };
  const staging = key => join(place, dirname(key), `.${key.split('/').pop()}.laying-${process.pid}`);
  const lay = (pin, from, fill) => {
    const at = join(place, pin.key), into = staging(pin.key);
    try {
      fill(into);
      writeFileSync(join(into, MARK), `${JSON.stringify({ key: pin.key, version: pin.version, blake3: pin.blake3, from })}\n`);
      swapIn(into, at);
      answer.laid.push({ key: pin.key, from });
    } catch (error) { rmSync(into, { recursive: true, force: true }); answer.refused.push({ key: pin.key, why: error.message }); }
  };
  // The BLAKE3 owner's own package first, checked by the lockfile's SHA-512, then by its BLAKE3 pin once it can hash.
  const boot = plan.find(row => row.pin.key === BOOTSTRAP);
  let bootArchive = null;
  if (boot && boot.from !== 'laid') {
    const integrity = readJson(join(place, 'package-lock.json')).packages?.[BOOTSTRAP]?.integrity ?? '';
    const [algorithm, digest] = integrity.split('-');
    bootArchive = await fetchArchive(boot.pin, fetchBytes);
    if (algorithm !== 'sha512' || createHash('sha512').update(bootArchive).digest('base64') !== digest) {
      answer.refused.push({ key: BOOTSTRAP, why: 'its archive is not the one package-lock.json names' });
      return answer;
    }
    lay(boot.pin, 'fetch', into => unpack(bootArchive, into));
    if (answer.refused.length) return answer;
  }
  // A pin is the plain BLAKE3 of the bytes, in hex (the identity's own hasher, without its `1f:` identity prefix).
  const { blake3 } = await import(pathToFileURL(join(place, IDENTITY)).href);
  const hash = bytes => Buffer.from(blake3(bytes)).toString('hex');
  if (bootArchive && hash(bootArchive) !== boot.pin.blake3) {
    rmSync(join(place, BOOTSTRAP), { recursive: true, force: true });
    answer.laid = answer.laid.filter(row => row.key !== BOOTSTRAP);
    answer.refused.push({ key: BOOTSTRAP, why: 'its archive is not its BLAKE3 pin' });
    return answer;
  }
  const rest = todo.filter(row => row.pin.key !== BOOTSTRAP);
  // Fetches run a few at a time; each package is laid in key order (a parent before the packages nested in it).
  for (let at = 0; at < rest.length; at += AT_ONCE) {
    const batch = rest.slice(at, at + AT_ONCE);
    const archives = new Map(await Promise.all(batch.filter(row => row.from === 'fetch').map(async row => {
      try { return [row.pin.key, await fetchArchive(row.pin, fetchBytes)]; } catch (error) { return [row.pin.key, error]; }
    })));
    for (const { pin, from } of batch) {
      if (from === 'kept') { lay(pin, from, into => layKept(pin, join(kept, pin.blake3), into, hash)); continue; }
      const archive = archives.get(pin.key);
      lay(pin, from, into => {
        if (archive instanceof Error) throw archive;
        if (hash(archive) !== pin.blake3) throw new Error(`${pin.key}: its archive is not its BLAKE3 pin`);
        unpack(archive, into);
      });
    }
  }
  for (const key of stale) { rmSync(join(place, key), { recursive: true, force: true }); answer.removed.push(key); }
  return answer;
}

const entry = process.argv[1] && startedAsThisProgram();
if (entry) {
  const [place, ...rest] = process.argv.slice(2);
  const flag = name => { const at = rest.indexOf(name); return at >= 0 ? rest[at + 1] : null; };
  if (!place || place.startsWith('--')) {
    process.stderr.write('usage: node tools/move-a-place-to-a-commit/do-work/lay-pinned-packages.mjs PLACE [--kept FOLDER] [--dry]\n');
    process.exit(2);
  }
  const answer = await layPinnedPackages(place, { kept: flag('--kept'), dry: rest.includes('--dry') });
  if (!answer.refused.length && !rest.includes('--dry')) {
    answer.pages = await prepareWorkspacePages(resolve(place));
  }
  const counts = answer.laid.reduce((all, row) => ({ ...all, [row.from]: (all[row.from] ?? 0) + 1 }), {});
  process.stdout.write(`${JSON.stringify({ laid: counts, kept_as_is: answer.kept_as_is, removed: answer.removed, refused: answer.refused, pages: answer.pages }, null, 2)}\n`);
  process.exit(answer.refused.length ? 1 : 0);
}

// Whether node was started with this file, compared by real path: a run through a linked folder (the Workshop place is a link to
// its tree) is this program too. A string compare of argv[1] with this file's URL made such runs exit 0 having done nothing.
function startedAsThisProgram() {
  const fs = process.getBuiltinModule('node:fs');
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)); } catch { return false; }
}
