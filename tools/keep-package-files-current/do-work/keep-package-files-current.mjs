import { fileURLToPath } from 'node:url';
import { existsSync, realpathSync } from 'node:fs';
// tools/keep-package-files-current/do-work/keep-package-files-current.mjs
//
// Purpose: keeps the Workshop's package-files.json able to start every tool row. The file is generated, never written by hand
// (team-lead, 11:03 PM CST Dec 9 2026): one pass regenerates it from origin/main (the generator is
// test-helpers/write-package-files.mjs) and, when origin's file is not those exact bytes, lands the generator's output whole. What
// the landing adds and removes is returned row by row; a removal the generator makes without its tool's folder changing is refused
// by the push gate (push-time-package-files-never-drop-silently.py), which judges this landing like any other push. A file origin
// holds that is not JSON (git conflict markers, PR 778 cc49fbde3) is replaced too.
//
//   node --no-warnings do-work/keep-package-files-current.mjs --root <workshop checkout>
//
// Landing: the commit is built on a private index inside the checkout's git folder (origin/main plus the new file only), judged by
// the gates (gate_chain_body.py --judge), and pushed under the landing lease (landing_lease.py) after origin is checked unchanged.
// Every git call goes through the shared git module, in the granted folder only.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git, gitPathIn } from '../../keep-the-shared-checkout-current/do-work/git-in-a-declared-folder.mjs';
import { canonicalJson } from '../../content-identity/read-data/identity.mjs';

export const PACKAGE_FILES = 'package-files.json';
const LANE = 'keep-package-files-current';
const MESSAGE = 'package-files.json: the generator\'s output at origin/main (the file is generated, never written by hand)\n';
// The landing owners live in the ai-command-center checkout beside the Workshop on this Mac.
const OWNERS = join(homedir(), 'dev', 'ai-command-center', '.claude', 'hooks');
const JUDGE = join(OWNERS, 'gate_chain_body.py');
const LEASE = join(OWNERS, 'lib', 'landing_lease.py');
const PYTHON = '/usr/bin/python3';
// Object key order is formatting, not a different layout: items are compared by the shared canonical identity.
const itemKey = canonicalJson;

// Under the lease: origin is checked unchanged, then the commit is pushed with the lease held (the pre-push gates see
// LANDING_LEASE_HELD=1). Prints one verdict line: LANDED, MOVED, REFUSED or PUSHED-NOT-ANCESTOR.
const PUSH_UNDER_LEASE = `
import importlib.util, os, subprocess, sys
repo, commit, tip = sys.argv[1], sys.argv[2], sys.argv[3]
spec = importlib.util.spec_from_file_location("landing_lease", ${JSON.stringify(LEASE)})
lease_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lease_module)
lease = lease_module.acquire(repo, owner_pid=os.getpid(), lane=${JSON.stringify(LANE)}, parent_alive=lambda: True, via=${JSON.stringify(LANE)})
try:
    subprocess.run(["git", "-C", repo, "fetch", "-q", "origin"], check=True)
    now = subprocess.run(["git", "-C", repo, "rev-parse", "origin/main"], capture_output=True, text=True).stdout.strip()
    if now != tip:
        print("MOVED " + now); sys.exit(0)
    env = dict(os.environ, LANDING_LEASE_HELD="1")
    pushed = subprocess.run(["git", "-C", repo, "push", "origin", commit + ":refs/heads/main"], capture_output=True, text=True, env=env)
    if pushed.returncode:
        print("REFUSED " + pushed.stderr.strip()[-400:]); sys.exit(1)
    subprocess.run(["git", "-C", repo, "fetch", "-q", "origin"], check=True)
    landed = subprocess.run(["git", "-C", repo, "merge-base", "--is-ancestor", commit, "origin/main"]).returncode == 0
    print(("LANDED " if landed else "PUSHED-NOT-ANCESTOR ") + commit)
finally:
    lease_module.release(lease)
`;

/** What the generator's rows change against origin's rows, item by item: each item or row it adds, and each origin item or row it
 *  no longer finds (removed). Object key order is not a change. */
export function classify({ oldRows, newRows }) {
  const added = [];
  const removed = [];
  for (const row of Object.keys(newRows)) {
    const before = new Set((oldRows[row] ?? []).map(itemKey));
    for (const item of newRows[row]) if (!before.has(itemKey(item))) added.push({ row, item });
  }
  for (const row of Object.keys(oldRows)) {
    if (!(row in newRows)) { removed.push({ row }); continue; }
    const after = new Set(newRows[row].map(itemKey));
    for (const item of oldRows[row]) if (!after.has(itemKey(item))) removed.push({ row, item });
  }
  return { added, removed };
}

/** origin's rows, or null when origin's file is not JSON. */
function rowsOf(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/** One pass. The seams do the git, generator and landing work; the tests pass fakes and the command line passes the real ones. */
export async function keepPackageFilesCurrent({ root, seams }) {
  // One ref read decides whether there is anything to read: the generator runs only on an origin main this lane has not
  // already judged to need nothing.
  const remote = await seams.remoteMain(root);
  if (remote !== null && remote === await seams.lastSettled(root)) return { outcome: 'unchanged', at: remote };
  const tip = await seams.fetchOriginMain(root);
  const held = await seams.fileAt(root, tip);
  const made = await seams.generate(root, tip);
  const oldRows = rowsOf(held);
  const change = oldRows ? classify({ oldRows, newRows: JSON.parse(made) }) : null;
  const summary = { at: tip, origin_is_json: oldRows !== null, added: change?.added ?? null, removed: change?.removed ?? null };
  if (made === held) {
    await seams.settle(root, tip);
    return { outcome: 'nothing-to-do', ...summary };
  }
  // Origin may have moved while the generator ran. The output was made from `tip`'s whole tree, so a newer tip lands nothing; the
  // next pass generates again from it.
  if (await seams.fetchOriginMain(root) !== tip) return { outcome: 'origin-moved', ...summary };
  const landed = await seams.land(root, { tip, text: made });
  return { outcome: landed.ok ? 'landed' : 'error', ...summary, commit: landed.commit ?? null, why: landed.why ?? null };
}

// The real seams: git through the shared module, the generator run from an export of the tip, and the landing under the lease.
export const realSeams = {
  // origin's main as the remote reports it (one ref read, no fetch); null when the remote cannot be reached.
  async remoteMain(root) {
    try {
      return git(root, ['ls-remote', 'origin', 'refs/heads/main']).split('\t')[0].trim() || null;
    } catch {
      return null;
    }
  },
  // The origin main the last pass found nothing to add for.
  async lastSettled(root) {
    try {
      return readFileSync(gitPathIn(root, `${LANE}.settled`), 'utf8').trim();
    } catch {
      return null;
    }
  },
  async settle(root, tip) {
    writeFileSync(gitPathIn(root, `${LANE}.settled`), `${tip}\n`);
  },
  async fetchOriginMain(root) {
    git(root, ['fetch', '-q', 'origin']);
    return git(root, ['rev-parse', 'origin/main']).trim();
  },
  async fileAt(root, tip) {
    return git(root, ['show', `${tip}:${PACKAGE_FILES}`]);
  },
  async generate(root, tip) {
    const folder = mkdtempSync(join(tmpdir(), 'keep-package-files-'));
    try {
      const archive = spawnSync('git', ['-C', root, 'archive', tip], { maxBuffer: 2 ** 31 });
      if (archive.status !== 0) throw new Error(`git archive ${tip} failed`);
      spawnSync('tar', ['-x', '-C', folder], { input: archive.stdout });
      symlinkSync(join(root, 'node_modules'), join(folder, 'node_modules'));
      const generator = await import(pathToFileURL(join(folder, 'test-helpers', 'write-package-files.mjs')).href);
      return generator.packageFilesText({ repo: root, ref: tip });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
  async land(root, { tip, text }) {
    // The commit is built on a private index in the checkout's git folder: origin/main, then the new file only.
    const index = gitPathIn(root, `${LANE}.index`);
    const scratch = gitPathIn(root, `${LANE}.json`);
    writeFileSync(scratch, text);
    try {
      const env = { GIT_INDEX_FILE: index };
      git(root, ['read-tree', tip], { env });
      const blob = git(root, ['hash-object', '-w', scratch]).trim();
      git(root, ['update-index', '--add', '--cacheinfo', `100644,${blob},${PACKAGE_FILES}`], { env });
      const tree = git(root, ['write-tree'], { env }).trim();
      const commit = git(root, ['commit-tree', tree, '-p', tip, '-m', MESSAGE]).trim();
      const judged = spawnSync(PYTHON, [JUDGE, '--judge', root, commit], { encoding: 'utf8' });
      if (judged.status !== 0) return { ok: false, why: `the gates did not pass ${commit.slice(0, 10)}: ${(judged.stderr || judged.stdout).trim().slice(-400)}` };
      const pushed = spawnSync(PYTHON, ['-c', PUSH_UNDER_LEASE, root, commit, tip], { encoding: 'utf8' });
      const verdict = (pushed.stdout || '').trim().split('\n').pop() ?? '';
      if (pushed.status !== 0 || !verdict.startsWith('LANDED ')) return { ok: false, why: verdict || (pushed.stderr || '').trim().slice(-400) };
      return { ok: true, commit };
    } finally {
      for (const path of [index, scratch]) { try { unlinkSync(path); } catch { /* already gone */ } }
    }
  },
};

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const root = process.argv[process.argv.indexOf('--root') + 1];
  // A pass that throws reports an error outcome: the next pass starts again from origin/main.
  const result = await keepPackageFilesCurrent({ root, seams: realSeams }).catch(error => ({ outcome: 'error', why: error.message }));
  console.log(JSON.stringify(result));
}
