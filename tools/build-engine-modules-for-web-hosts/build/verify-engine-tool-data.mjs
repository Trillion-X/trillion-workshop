import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_REPOSITORIES, TOOLS } from './build-crate-for-a-web-host.mjs';
import { readCanonicalSourceFile } from './compiled-modules.mjs';

/** A git read of a whole published tool folder's file list or one file: the default 1 MiB buffer ended a rebuild with ENOBUFS (Dec 3 2026). */
const GIT_OUTPUT_MOST = 1 << 30;
const files = JSON.parse(readFileSync(new URL('engine-tool-data.json', import.meta.url), 'utf8'));

/** The engine repository's own list of published tools names the folders it projects and the one script that projects them; the
 *  Workshop's copy of each folder must be what that script projects at `revision`. Optional: a repository publishes no tool. */
function projectOneRepository(mode, repository, source, revision, data, distribution) {
  if (typeof revision !== 'string' || !/^[0-9a-f]{40}$/.test(revision)) throw new Error(`Give the full ${repository} commit.`);
  const canonical = path => typeof path === 'string' && path && !isAbsolute(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
  const list = spawnSync('git', ['-C', source, 'show', `${revision}:tools/published-tools.json`], { encoding: 'utf8' });
  const published = list.status === 0 ? JSON.parse(list.stdout) : { projection: null, tools: [] };
  const projected = published.tools.map(tool => tool.folder);
  const paths = published.projection ? ['tools/published-tools.json', dirname(published.projection), ...projected, ...Object.values(data)] : [...Object.values(data)];
  if ((published.projection && !canonical(published.projection)) || !paths.every(canonical) || ![...Object.keys(data)].every(canonical)) {
    throw new Error(`Invalid ${repository} projection source paths.`);
  }
  const primary = realpathSync(source);
  if (realpathSync(execFileSync('git', ['-C', source, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()) !== primary) {
    throw new Error(`The ${repository} projection source must be its primary repository root.`);
  }
  const qualify = () => {
    if (!paths.length) return; // nothing is read from this repository: an empty path list would name its whole tree
    const git = args => execFileSync('git', ['--no-optional-locks', '-C', primary, ...args], { maxBuffer: GIT_OUTPUT_MOST });
    const names = git(['ls-tree', '-r', '-z', '--name-only', revision, '--', ...paths]).toString('utf8').split('\0').filter(path => path && !path.split('/').includes('.DS_Store'));
    const actual = new Set();
    const visit = path => {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return;
      if (info.isDirectory() && !info.isSymbolicLink()) {
        for (const name of readdirSync(path)) if (name !== '.DS_Store') visit(join(path, name));
      } else actual.add(relative(primary, path));
    };
    for (const path of paths) visit(join(primary, path));
    if (JSON.stringify([...actual].sort()) !== JSON.stringify([...names].sort())) {
      throw new Error(`${repository} projection input file set differs from commit ${revision}`);
    }
    for (const path of names) {
      const expected = git(['show', `${revision}:${path}`]);
      if (!readCanonicalSourceFile(primary, path, path).equals(expected)) throw new Error(`${repository} projection input differs from commit ${revision}: ${path}`);
    }
  };
  qualify();
  const outputs = Object.entries(data).map(([output, input]) => ({
    output, input, bytes: execFileSync('git', ['-C', source, 'show', `${revision}:${input}`], { maxBuffer: GIT_OUTPUT_MOST }),
  }));
  for (const folder of projected) {
    const done = spawnSync(process.execPath, [join(primary, published.projection), mode, join(distribution, folder), '--source', join(primary, folder)], { encoding: 'utf8' });
    // The projection script says "<count> Workshop files match the source projection." when it ran; silence is never a pass.
    if (done.status !== 0 || !/ match the source projection\./.test(done.stdout)) {
      throw new Error(`The projection of ${folder} at ${repository} commit ${revision} did not confirm the Workshop files: ${(done.stderr || done.stdout || 'no output').trim()}`);
    }
    process.stdout.write(done.stdout);
  }
  qualify();
  for (const { output, input, bytes } of outputs) {
    const path = join(distribution, output);
    if (mode === '--write') writeFileSync(path, bytes);
    else if (!bytes.equals(readFileSync(path))) {
      throw new Error(`${output} differs from ${repository} commit ${revision}, at ${input}`);
    }
  }
}

/** `commits` is { repository name: full commit }, one for every repository of `sources` ({ name: its checkout }, by default the
 *  siblings engine-repositories.json declares). engine-tool-data.json is { repository: { Workshop path: that repository's file } }. */
function projectEngineToolData(mode, commits, {
  sources = Object.fromEntries(ENGINE_REPOSITORIES.map(({ name, root }) => [name, root])),
  distribution = join(TOOLS, '..'),
} = {}) {
  for (const repository of Object.keys(files)) {
    if (!(repository in sources)) throw new Error(`engine-tool-data.json names ${repository}, which engine-repositories.json does not declare.`);
  }
  for (const [repository, source] of Object.entries(sources)) {
    projectOneRepository(mode, repository, source, commits?.[repository], files[repository] ?? {}, distribution);
  }
}

/** Compare the shipped data with the exact source commits used by the compiler. */
export function verifyEngineToolData(commits, options) {
  projectEngineToolData('--check', commits, options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...pairs] = process.argv.slice(2);
  if (!['--check', '--write'].includes(mode) || !pairs.length || pairs.some(pair => !/^[^=]+=[0-9a-f]{40}$/.test(pair))) {
    throw new Error('Usage: node verify-engine-tool-data.mjs --check|--write <repository>=<full commit> ...');
  }
  projectEngineToolData(mode, Object.fromEntries(pairs.map(pair => pair.split('='))));
}
