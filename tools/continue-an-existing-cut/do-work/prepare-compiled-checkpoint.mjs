// The source-owned native entrypoint validates the existing job before calling
// the bounded checkpoint compiler. The settings contain data and file pins only.
import { readFileSync, writeFileSync, mkdirSync, existsSync, openSync, closeSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { prepare, jsonDigest } from './continue-cut.mjs';

export function prepareCompiledCheckpoint(settingsFile, out) {
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  if (settings.source_job?.checkpoint) throw new Error('The source must be the original saved layout job.');
  const ready = prepare(settings.source_job);
  out = resolve(out);
  const rel = relative(ready.request.value.scratch, out);
  if (!isAbsolute(settings.revision_root) || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error('Phase evidence must be outside the original scratch.');
  if (existsSync(out)) throw new Error('Checkpoint preparation requires a new evidence folder.');
  mkdirSync(out, { recursive: true });
  const stdoutPath = join(out, 'prepare.stdout.log'), stderrPath = join(out, 'prepare.stderr.log');
  const stdout = openSync(stdoutPath, 'wx'), stderr = openSync(stderrPath, 'wx');
  let ran;
  try {
    ran = spawnSync(ready.python, ['-I', join(dirname(fileURLToPath(import.meta.url)), 'compiled_checkpoint.py'),
      '--settings', resolve(settingsFile), '--out', out], {
      cwd: ready.workshop,
      env: { ...process.env, PATH: [...new Set([...settings.source_job.runtime.path_prefix,
        ...(process.env.PATH ?? '').split(':').filter(Boolean)])].join(':') },
      stdio: ['ignore', stdout, stderr]
    });
  } finally { closeSync(stdout); closeSync(stderr); }
  const lines = readFileSync(stdoutPath, 'utf8').trim().split('\n');
  let answer;
  try { answer = JSON.parse(lines.at(-1)); } catch { answer = { error: 'No complete checkpoint answer; inspect the retained logs.' }; }
  const report = { ok: ran.status === 0 && answer.result?.ok === true, settings_sha256: jsonDigest(settings),
    process: { exit: ran.status, signal: ran.signal, stdout: stdoutPath, stderr: stderrPath }, ...answer };
  prepare(settings.source_job);
  writeFileSync(join(out, 'checkpoint-prepared.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--settings' || args[2] !== '--out') throw new Error('Usage: prepare-compiled-checkpoint.mjs --settings OWNER_SETTINGS --out NEW_EVIDENCE');
    const result = prepareCompiledCheckpoint(args[1], args[3]);
    console.log(JSON.stringify({ result }));
    if (!result.ok) process.exitCode = 1;
  } catch (error) { console.log(JSON.stringify({ error: error.message })); process.exitCode = 1; }
}
