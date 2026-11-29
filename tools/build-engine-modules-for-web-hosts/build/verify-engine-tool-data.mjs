import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_REPOSITORY, TOOLS } from './build-crate-for-a-web-host.mjs';
import { readCanonicalSourceFile } from './compiled-modules.mjs';

const files = JSON.parse(readFileSync(new URL('engine-tool-data.json', import.meta.url), 'utf8'));

function projectEngineToolData(mode, revision, {
  source = ENGINE_REPOSITORY,
  distribution = join(TOOLS, '..'),
} = {}) {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('Give the full engine commit.');
  // The engine's own list of published tools names the folders it projects and the one script that projects them.
  const published = JSON.parse(execFileSync('git', ['-C', source, 'show', `${revision}:tools/published-tools.json`], { encoding: 'utf8' }));
  const projected = published.tools.map(tool => tool.folder);
  const canonical = path => typeof path === 'string' && path && !isAbsolute(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
  const paths = ['tools/published-tools.json', dirname(published.projection), ...projected, ...Object.values(files)];
  if (!canonical(published.projection) || !paths.every(canonical)) throw new Error('Invalid primary projection source paths.');
  const primary = realpathSync(source);
  if (realpathSync(execFileSync('git', ['-C', source, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()) !== primary) {
    throw new Error('The projection source must be its primary repository root.');
  }
  const qualify = () => {
    const git = args => execFileSync('git', ['--no-optional-locks', '-C', primary, ...args]);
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
      throw new Error(`Primary projection input file set differs from commit ${revision}`);
    }
    for (const path of names) {
      const expected = git(['show', `${revision}:${path}`]);
      if (!readCanonicalSourceFile(primary, path, path).equals(expected)) throw new Error(`Primary projection input differs from commit ${revision}: ${path}`);
    }
  };
  qualify();
  const outputs = Object.entries(files).map(([output, input]) => ({
    output, input, bytes: execFileSync('git', ['-C', source, 'show', `${revision}:${input}`]),
  }));
  for (const folder of projected) {
    const done = spawnSync(process.execPath, [join(primary, published.projection), mode, join(distribution, folder), '--source', join(primary, folder)], { encoding: 'utf8' });
    // The projection script says "<count> Workshop files match the source projection." when it ran; silence is never a pass.
    if (done.status !== 0 || !/ match the source projection\./.test(done.stdout)) {
      throw new Error(`The projection of ${folder} at engine commit ${revision} did not confirm the Workshop files: ${(done.stderr || done.stdout || 'no output').trim()}`);
    }
    process.stdout.write(done.stdout);
  }
  qualify();
  for (const { output, input, bytes } of outputs) {
    const path = join(distribution, output);
    if (mode === '--write') writeFileSync(path, bytes);
    else if (!bytes.equals(readFileSync(path))) {
      throw new Error(`${output} differs from engine commit ${revision}, at ${input}`);
    }
  }
}

/** Compare the shipped data with the exact source commit used by the compiler. */
export function verifyEngineToolData(revision, options) {
  projectEngineToolData('--check', revision, options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, revision, ...rest] = process.argv.slice(2);
  if (!['--check', '--write'].includes(mode) || !revision || rest.length) {
    throw new Error('Usage: node verify-engine-tool-data.mjs --check|--write <full engine commit>');
  }
  projectEngineToolData(mode, revision);
}
