import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_REPOSITORY, TOOLS } from './build-crate-for-a-web-host.mjs';

const files = JSON.parse(readFileSync(new URL('engine-tool-data.json', import.meta.url), 'utf8'));


/** The engine's files at `revision`, read from its git objects into a folder of their own: the checkout's working files and HEAD never matter. */
function engineFilesAt(source, revision, paths, into) {
  const archive = execFileSync('git', ['-C', source, 'archive', '--format=tar', revision, '--', ...paths], { maxBuffer: 1 << 30 });
  execFileSync('tar', ['-x', '-C', into], { input: archive });
}

function projectEngineToolData(mode, revision, {
  source = ENGINE_REPOSITORY,
  distribution = join(TOOLS, '..'),
} = {}) {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error('Give the full engine commit.');
  // The engine's own list of published tools names the folders it projects and the one script that projects them.
  const published = JSON.parse(execFileSync('git', ['-C', source, 'show', `${revision}:tools/published-tools.json`], { encoding: 'utf8' }));
  const projected = published.tools.map(tool => tool.folder);
  const outputs = Object.entries(files).map(([output, input]) => ({
    output, input, bytes: execFileSync('git', ['-C', source, 'show', `${revision}:${input}`]),
  }));
  const holder = mkdtempSync(join(tmpdir(), 'engine-tool-data-'));
  try {
    engineFilesAt(source, revision, ['tools/published-tools.json', dirname(published.projection), ...projected], holder);
    for (const folder of projected) {
      const done = spawnSync(process.execPath, [join(holder, published.projection), mode, join(distribution, folder), '--source', join(holder, folder)], { encoding: 'utf8' });
      // The projection script says "<count> Workshop files match the source projection." when it ran; silence is never a pass.
      if (done.status !== 0 || !/ match the source projection\./.test(done.stdout)) {
        throw new Error(`The projection of ${folder} at engine commit ${revision} did not confirm the Workshop files: ${(done.stderr || done.stdout || 'no output').trim()}`);
      }
      process.stdout.write(done.stdout);
    }
  } finally {
    rmSync(holder, { recursive: true, force: true });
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
