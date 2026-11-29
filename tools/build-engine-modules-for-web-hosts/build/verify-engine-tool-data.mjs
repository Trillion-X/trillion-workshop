import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_REPOSITORY, TOOLS } from './build-crate-for-a-web-host.mjs';

const files = JSON.parse(readFileSync(new URL('engine-tool-data.json', import.meta.url), 'utf8'));


function projectEngineToolData(mode, revision, {
  source = ENGINE_REPOSITORY,
  distribution = join(TOOLS, '..'),
} = {}) {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('Give the full engine commit.');
  const head = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  // The engine's own list of published tools names the folders it projects and the one script that projects them.
  const published = JSON.parse(execFileSync('git', ['-C', source, 'show', `${revision}:tools/published-tools.json`], { encoding: 'utf8' }));
  const projected = published.tools.map(tool => tool.folder);
  const status = execFileSync('git', ['-C', source, 'status', '--porcelain', '--untracked-files=all', '--', ...projected, ':(exclude,glob)**/.DS_Store'], { encoding: 'utf8' }).trim();
  if (head !== revision || status) {
    throw new Error(`Build the projected distributions from the clean engine commit ${revision}.`);
  }
  const outputs = Object.entries(files).map(([output, input]) => ({
    output, input, bytes: execFileSync('git', ['-C', source, 'show', `${revision}:${input}`]),
  }));
  for (const folder of projected) {
    execFileSync(process.execPath, [join(source, published.projection), mode, join(distribution, folder), '--source', join(source, folder)], { stdio: 'inherit' });
  }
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
