#!/usr/bin/env node
/**
 * tools/build-a-linux-engine-archive/do-work/build-engine-archive.mjs
 *
 * Purpose
 *   The three program steps of a workflow that keeps one linux engine archive per main-line commit.
 *   Each reads one JSON object on standard input and writes one JSON object on standard output.
 *     plan    which commit gets an archive now (the checkout's origin/main head, or the one asked for),
 *             or why none does: not a commit, not on main, already kept, being built by another run.
 *     build   export that commit, build the linux x86_64 engine in a linux/amd64 container, refuse a
 *             binary whose embedded commit is not that commit, pack the archive, and hash both.
 *     verify  read the archive back from its public address (HEAD answers 200, same bytes, same
 *             BLAKE3 of archive and of the binary inside, same embedded commit).
 *   The upload and the record are not here: the workflow puts the archive with
 *   tool:put-an-object-in-an-s3-store and writes the row with tool:run-sql-in-my-database.
 *
 * Non-negotiable invariants
 *   - A commit is built only when it is an ancestor of the checkout's freshly fetched origin/main.
 *   - A binary is packed only when every 40-hex commit id the program repeats in its own bytes is the asked commit and
 *     at least one is there (the program records the commit it was built from in its own bytes).
 *   - A commit already recorded (kept or failed) is never built again unless the input says retry.
 *   - One build at a time: the lock folder names the commit being built; a second run answers busy.
 *   - Nothing here deletes a file. A finished build's folder is left for the folder's own budget.
 */
import { execFile, spawn } from 'node:child_process';
import { createReadStream, realpathSync } from 'node:fs';
import { copyFile, chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const COMMIT = /^[0-9a-f]{40}$/;
const BUILD_NAMES = ['package', 'binary', 'target', 'cache_folder', 'key_prefix'];
const VERIFY_NAMES = ['store_address', 'target', 'binary'];

/** The names this deployment gives, each required as input so the program carries none of its own. */
export function namesOf(input, wanted) {
  const missing = wanted.filter((name) => typeof input[name] !== 'string' || input[name].trim() === '');
  if (missing.length) throw new Error(`the input must name ${missing.join(', ')}`);
  return Object.fromEntries(wanted.map((name) => [name, input[name]]));
}

/**
 * The commits a program names as the one it was built from: the 40-digit ids that stand alone (not inside a
 * path such as /rustc/<id>/ and not part of a longer run of hex digits) and are repeated, because the release
 * is kept beside every refusal code and cause site of the program. [] when it names none.
 */
export function embeddedCommits(bytes) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString('latin1') : String(bytes);
  const counts = new Map();
  for (const found of text.matchAll(/(?<![0-9a-f/])[0-9a-f]{40}(?![0-9a-f])/g)) counts.set(found[0], (counts.get(found[0]) ?? 0) + 1);
  return [...counts].filter(([, count]) => count >= 3).map(([id]) => id);
}

/** Why this binary may not be packed as `commit`, or null when it may. */
export function embeddedCommitProblem(bytes, commit) {
  const found = embeddedCommits(bytes);
  if (found.length === 0) return `the binary names no commit it was built from, so it cannot be shown to be ${commit}`;
  const other = found.filter((one) => one !== commit);
  return other.length ? `the binary was built from ${other.join(', ')}, not ${commit}` : null;
}

/** What `plan` answers, from facts already read. Pure. */
export function decide({ commit, head, onMain, known, recorded, retry, busyWith }) {
  if (!COMMIT.test(commit ?? '')) return { action: 'refuse', reason: `${commit} is not a 40-digit lowercase commit id` };
  if (!known) return { action: 'refuse', reason: `${commit} is not a commit this repository has` };
  if (!onMain) return { action: 'refuse', reason: `${commit} is not on origin/main (head ${head})` };
  if (recorded.includes(commit) && !retry) return { action: 'skip', reason: `${commit} already has its record; nothing is built or put again` };
  if (busyWith) return { action: 'busy', reason: `${busyWith} is being built now; the next look builds the head again` };
  return { action: 'build', reason: commit === head ? 'origin/main head' : `asked for, on main (head is ${head})` };
}

async function git(repository, ...args) {
  return (await run('git', ['-C', repository, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

async function succeeds(repository, ...args) {
  try { await git(repository, ...args); return true; } catch { return false; }
}

export async function plan(input, { lockFolder }) {
  await git(input.repository, 'fetch', '--quiet', 'origin', 'main');
  const head = await git(input.repository, 'rev-parse', 'origin/main');
  const commit = input.commit ?? head;
  const known = COMMIT.test(commit) && await succeeds(input.repository, 'cat-file', '-e', `${commit}^{commit}`);
  const onMain = known && await succeeds(input.repository, 'merge-base', '--is-ancestor', commit, 'origin/main');
  const busyWith = await readFile(join(lockFolder, 'building'), 'utf8').then((text) => text.trim(), () => null);
  return { commit, head, ...decide({ commit, head, onMain, known, recorded: input.recorded ?? [], retry: input.retry === true, busyWith }) };
}

function hashFile(path) {
  return run('b3sum', ['--no-names', path]).then((out) => out.stdout.trim());
}

function dockerBuild(args, logPath) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', async (code) => {
      await writeFile(logPath, Buffer.concat(chunks));
      code === 0 ? resolve() : reject(new Error(`the container build ended with ${code}; its log is ${logPath}`));
    });
  });
}

export async function build(input, { lockFolder, home = homedir() }) {
  const asked = await plan({ ...input, recorded: [], retry: true }, { lockFolder: join(lockFolder, 'none') });
  const { package: cargoPackage, binary: binaryName, target, cache_folder: cacheFolder, key_prefix: keyPrefix } = namesOf(input, BUILD_NAMES);
  if (asked.action !== 'build') throw new Error(asked.reason);
  const { commit } = asked;
  const started = Date.now();
  const folder = join(input.scratch, commit);
  const source = join(folder, 'src');
  const out = join(folder, 'out', target);
  const archiveName = `${target}.tar.xz`;
  await mkdir(lockFolder, { recursive: true });
  const lock = join(lockFolder, 'building');
  const holder = await readFile(lock, 'utf8').then((text) => text.trim(), () => '');
  if (holder) throw new Error(`${holder} is being built; another build holds the lock`);
  await writeFile(lock, commit);
  try {
    await mkdir(source, { recursive: true });
    await mkdir(out, { recursive: true });
    await run('sh', ['-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'export', input.repository, commit, source], { maxBuffer: 1024 * 1024 });
    const cache = join(home, cacheFolder);
    const log = join(folder, 'build.log');
    await dockerBuild([
      'run', '--name', `engine-archive-${commit.slice(0, 12)}-${started}`, '--platform', 'linux/amd64',
      '-e', `RELEASE_COMMIT=${commit}`, '-e', 'CARGO_HOME=/cargo-home', '-e', 'CARGO_TARGET_DIR=/target',
      '-v', `${source}:/src`, '-v', `${join(cache, 'x-target-amd64')}:/target`,
      '-v', `${join(cache, 'cargo-home-amd64')}:/cargo-home`, '-v', `${join(home, '.cargo', 'git', 'db')}:/cargo-home/git/db:ro`,
      '-w', '/src', input.image ?? 'rust:1.93-bookworm',
      'cargo', 'build', '--release', '--locked', '-p', cargoPackage, '--bin', binaryName,
    ], log);
    const built = join(cache, 'x-target-amd64', 'release', binaryName);
    if ((await stat(built)).mtimeMs < started) throw new Error('the build finished but left no new program');
    const problem = embeddedCommitProblem(await readFile(built), commit);
    if (problem) throw new Error(`refused to pack: ${problem}`);
    const packed = join(out, binaryName);
    await copyFile(built, packed);
    await chmod(packed, 0o755);
    const archive = join(folder, archiveName);
    await run('tar', ['-cJf', archive, '-C', join(folder, 'out'), target], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    return {
      commit, built_on: 'mac-docker-linux-amd64', granted_folder: folder, file: archiveName, key: `${keyPrefix}/${commit}/${archiveName}`,
      bytes: (await stat(archive)).size, archive_blake3: await hashFile(archive), binary_blake3: await hashFile(packed),
      build_seconds: Math.round((Date.now() - started) / 1000),
    };
  } finally {
    await writeFile(lock, '');
  }
}

export async function verify(input) {
  const { store_address: storeAddress, target, binary: binaryName } = namesOf(input, VERIFY_NAMES);
  const url = `${storeAddress}/${input.key}`;
  const head = await fetch(url, { method: 'HEAD' });
  if (head.status !== 200) throw new Error(`HEAD ${url} answered ${head.status}, not 200`);
  const folder = join(input.scratch, input.commit, 'readback');
  await mkdir(folder, { recursive: true });
  const got = join(folder, `${target}.tar.xz`);
  const body = await fetch(url);
  if (body.status !== 200) throw new Error(`GET ${url} answered ${body.status}`);
  await writeFile(got, Buffer.from(await body.arrayBuffer()));
  const archive = await hashFile(got);
  if (archive !== input.archive_blake3) throw new Error(`the stored archive is ${archive}, not ${input.archive_blake3}`);
  await run('tar', ['-xJf', got, '-C', folder]);
  const binary = join(folder, target, binaryName);
  const inside = await hashFile(binary);
  if (inside !== input.binary_blake3) throw new Error(`the binary inside is ${inside}, not ${input.binary_blake3}`);
  const problem = embeddedCommitProblem(await readFile(binary), input.commit);
  if (problem) throw new Error(`the stored binary fails its commit check: ${problem}`);
  return { url, head_status: head.status, archive_blake3: archive, binary_blake3: inside, bytes: (await stat(got)).size, embedded_commit: input.commit };
}

async function main() {
  const [asked] = process.argv.slice(2);
  const input = JSON.parse(await new Promise((resolve) => { let text = ''; process.stdin.on('data', (c) => { text += c; }).on('end', () => resolve(text)); }));
  const step = input.step ?? asked;
  const context = { lockFolder: join(input.scratch ?? '.', '.lock') };
  const steps = { plan, build, verify };
  if (!steps[step]) throw new Error('say plan, build or verify');
  process.stdout.write(`${JSON.stringify(await steps[step](input, context))}\n`);
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => { process.stdout.write(`${JSON.stringify({ refused: error.message })}\n`); process.exitCode = 1; });
}
