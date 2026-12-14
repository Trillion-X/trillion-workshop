// Read only the known generated-copy declaration and instruction consumers.
// This helper never regenerates a file, executes a declared command, or accepts a source path.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const PROJECT = join(homedir(), 'dev', 'ai-command-center');
const FILES = [
  `${PROJECT}/.ai-orchestra/data/generated-copies.json`,
  `${PROJECT}/AGENTS.md`,
  `${PROJECT}/CLAUDE.md`,
  `${PROJECT}/.claude/CLAUDE.md`,
];
const MAX_BYTES_PER_FILE = 131072;

const [commit, output, ...extra] = process.argv.slice(2);
try {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(output ?? '') || extra.length) {
    throw new Error('An exact reviewed commit and absolute receipt path are required.');
  }
  assert.equal(execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), commit);
  const files = FILES.map(path => {
    try {
      const real_path = realpathSync(path);
      const bytes = readFileSync(path);
      return {
        path,
        real_path,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        truncated: bytes.length > MAX_BYTES_PER_FILE,
        text: bytes.subarray(0, MAX_BYTES_PER_FILE).toString('utf8'),
      };
    } catch (error) {
      return { path, error: String(error.code ?? error.message).slice(0, 500) };
    }
  });
  const result = {
    protocol: 'current-bootstrap-owner-inspection/1',
    commit,
    read_only: true,
    project: PROJECT,
    files,
    regeneration_performed: false,
  };
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  process.stdout.write(JSON.stringify({ protocol: result.protocol, commit, read_only: true,
    files: files.map(({ text, ...metadata }) => metadata), regeneration_performed: false }) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ protocol: 'current-bootstrap-owner-inspection/1',
    read_only: true, error: String(error.message).slice(0, 1500), regeneration_performed: false }) + '\n');
  process.exitCode = 1;
}
