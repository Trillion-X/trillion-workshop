// Run the declared task-worker package without the Workshop tree or an ambient module overlay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const tool = 'keep-and-wake-ai-sessions-on-this-computer';
const row = 'tool:take-given-tasks-on-this-computer';

function packed(t) {
  const there = realpathSync(tempFolder(join(tmpdir(), 'task-worker-package-')));
  t.after(() => rmSync(there, { recursive: true, force: true }));
  const items = JSON.parse(readFileSync(join(root, 'package-files.json'), 'utf8'))[row];
  assert.ok(Array.isArray(items), 'the installed catalogue must carry the existing worker row');
  for (const item of items) {
    assert.ok(item.at.startsWith('/opt/'));
    const bases = item.package ? [join(root, 'tools', item.package)]
      : item.packages.map(pin => join(root, 'node_modules', pin.replace(/^node_modules\//u, '')));
    for (const from of bases) for (const path of item.paths ?? ['.']) {
      const into = join(there, item.at.slice(1), path);
      mkdirSync(dirname(into), { recursive: true });
      cpSync(join(from, path), into, { recursive: true, dereference: true, errorOnExist: true, force: false });
    }
  }
  const env = { ...process.env };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  return { there, env, harness: join(there, 'opt', tool, 'harness') };
}

test('the independently packaged worker loads its complete continuation source without a Workshop checkout', t => {
  const { there, env, harness } = packed(t);
  const entry = pathToFileURL(join(harness, 'take-open-work.mjs')).href;
  const check = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '--eval', `
    const entry = new URL(process.argv[1]);
    const worker = await import(entry);
    const native = await import(new URL('./native-workflow-delivery.mjs', entry));
    const repair = await import(new URL('./native-parent-repair.mjs', entry));
    const budget = await import(new URL('./task-execution-budget.mjs', entry));
    const handler = await import(new URL('./wake-handlers/take-open-work.mjs', entry));
    const run = await import(new URL('./take-open-work-in-a-run.mjs', entry));
    process.stdout.write(JSON.stringify({ source: worker.taskExecutionSource(), native: native.NATIVE_DELIVERY_PROTOCOL,
      repair: typeof repair.inspectNativeParentRepair, budget: typeof budget.sourceConditionCredit,
      handler: typeof handler.start, run: typeof run.runSettings }));
  `, entry], { cwd: there, env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(check.error, undefined);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stderr, '');
  const observed = JSON.parse(check.stdout);
  assert.equal(observed.source.path, realpathSync(join(harness, 'take-open-work.mjs')));
  assert.equal(observed.source.protocol, 'task-execution-review-v1');
  assert.match(observed.source.identity, /^1f:[0-9a-f]{64}$/u);
  assert.match(observed.source.budget_identity, /^1f:[0-9a-f]{64}$/u);
  assert.deepEqual({ ...observed, source: undefined }, { source: undefined, native: 'native-task-answer-v1',
    repair: 'function', budget: 'function', handler: 'function', run: 'function' });
});

test('the package carries the existing inspector and its actual interface refuses an incomplete absence claim', t => {
  const { there, env, harness } = packed(t);
  const settings = JSON.parse(readFileSync(join(harness, 'take-open-work.json'), 'utf8'));
  const inspection = settings.tasks.execution_context.native_continuation.process_inspection;
  const script = resolve(harness, inspection.script);
  assert.equal(script, join(there, 'opt/running-programs/read-data/mac-process-inspection.py'));
  assert.deepEqual(readFileSync(script), readFileSync(join(root, 'tools/running-programs/read-data/mac-process-inspection.py')));
  const answer = spawnSync(inspection.program, [script, 'session-absent'], {
    cwd: there, env, input: '{}', encoding: 'utf8', timeout: inspection.timeout_ms, maxBuffer: inspection.most_bytes,
  });
  assert.equal(answer.error, undefined);
  assert.equal(answer.status, 2);
  assert.equal(answer.stdout, '', 'unqualified input must never become an absence proof');
  assert.match(answer.stderr, /session|SID|identity|positive|anchor/iu);
});
