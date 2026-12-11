import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_REPOSITORIES, TOOLS } from './build-crate-for-a-web-host.mjs';

/** A git read of one file: the default 1 MiB buffer ended a rebuild with ENOBUFS (Dec 3 2026). */
const GIT_OUTPUT_MOST = 1 << 30;
const files = JSON.parse(readFileSync(new URL('engine-tool-data.json', import.meta.url), 'utf8'));

/** The files of engine-tool-data.json are what the engine build embeds, so each Workshop file must be the bytes of its source
 *  file at `revision`, read from that commit's git objects. Nothing else of a tool the Workshop copied from that repository is
 *  compared: a copy may be edited in any place (the copy-sync rule, Dec 3 2026), and tool:offer-changes-between-a-copied-tool-and-its-source
 *  carries edits between a copy and its source. The push gate over the copied engine tools checks the same set. */
function projectOneRepository(mode, repository, source, revision, data, distribution) {
  if (typeof revision !== 'string' || !/^[0-9a-f]{40}$/.test(revision)) throw new Error(`Give the full ${repository} commit.`);
  const canonical = path => typeof path === 'string' && path && !isAbsolute(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
  if (![...Object.keys(data), ...Object.values(data)].every(canonical)) throw new Error(`Invalid ${repository} engine tool data paths.`);
  for (const [output, input] of Object.entries(data)) {
    const bytes = execFileSync('git', ['-C', source, 'show', `${revision}:${input}`], { maxBuffer: GIT_OUTPUT_MOST });
    const path = join(distribution, output);
    if (mode === '--write') writeFileSync(path, bytes);
    else if (!bytes.equals(readFileSync(path))) throw new Error(`${output} differs from ${repository} commit ${revision}, at ${input}`);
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
