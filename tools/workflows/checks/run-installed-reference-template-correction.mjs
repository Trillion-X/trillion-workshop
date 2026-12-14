// Run the existing correction owner from the actual selected installed tree, never from this checker's checkout.
// Normal placement must have installed the exact reviewed main-line commit and its installer receipt first.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const REQUEST = 'tools/workflows/checks/requests/reference-template-repair-20261214.request.json';
const OWNER = 'tools/workflows/do-work/correct-a-stored-step-on-this-computer.mjs';

export async function selectedInstalledRoot() {
  const cli = await import('../../use-your-tools-from-a-shell/do-work/command.mjs');
  const { default: settings } = await import('../../use-your-tools-from-a-shell/do-work/command.json', { with: { type: 'json' } });
  cli.speakAsInstalledSite();
  // Import the genuine installed command at the path its owner declares. Its normal follow rule reads the
  // engine's current tool-place pointer and refuses ambiguous people; no pointer or source override is supplied.
  const installed = await import(pathToFileURL(join(cli.expand(settings.install.folder), 'command.mjs')).href);
  installed.speakAsInstalledSite();
  const program = installed.workshopProgram();
  if (!program) throw new Error('The existing installed command did not identify one current Workshop tree.');
  return realpathSync(resolve(dirname(program), '../../..'));
}

export async function runInstalledCorrection({ mode, commit, installedRoot }) {
  if (!['inspect', 'apply'].includes(mode) || !/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('An explicit inspect or apply and exact reviewed commit are required.');
  const owner = await import(pathToFileURL(join(installedRoot, OWNER)).href);
  // These are the original installer-receipt, request-location and exact-source checks. Do not replace them
  // with a clean checkout's HEAD or synthesize an installer receipt beside the checkout.
  const path = owner.requestInSource(installedRoot, REQUEST, commit);
  const bytes = readFileSync(path);
  if (bytes.length > 16384) throw new Error('correction_request_is_too_large');
  const input = owner.checkedRequest(JSON.parse(bytes.toString('utf8')));
  const source = owner.admittedSource(installedRoot, REQUEST, input.correction_name, commit);
  for (const file of source.files) {
    const expected = execFileSync('git', ['-C', ROOT, 'rev-parse', `${commit}:${file.path}`], { encoding: 'utf8' }).trim();
    assert.equal(file.git_blob, expected, `The selected installed bytes must equal the reviewed commit: ${file.path}`);
  }
  const result = await owner.runCorrection(mode, input, { source, ask: owner.nativeAsk() });
  return { ...result, installed_root: installedRoot, selected_installed_bytes_verified: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, commit, output, ...extra] = process.argv.slice(2);
  try {
    if (!isAbsolute(output ?? '') || extra.length) throw new Error('The absolute receipt path is required.');
    assert.equal(execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), commit);
    const installedRoot = await selectedInstalledRoot();
    const result = await runInstalledCorrection({ mode, commit, installedRoot });
    writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify(result) + '\n');
    if (mode === 'apply' && result.confirmed !== true) process.exitCode = 1;
  } catch (error) {
    const result = { protocol: 'installed-reference-template-correction/1', mode, commit, confirmed: false,
      error: String(error.message).slice(0, 1500),
      next_action: 'Inspect the same current task, normal placement receipt and canonical recipe; do not bypass installed-source or current-claim checks.' };
    if (isAbsolute(output ?? '')) try { writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); } catch { /* Preserve an earlier receipt. */ }
    process.stderr.write(JSON.stringify(result) + '\n');
    process.exitCode = 1;
  }
}
