// Continue one existing cut from an owner's committed job file. The job is data: it pins the original request,
// plan and supporting JSON, the original run identity, and the installed cutter environment. It contains no
// command or argv field. A remote caller selects a declared continuation phase in a reviewed source step.
//
// This does not answer or restart a workflow, generate voice takes, change the request, or overwrite a final cut.
// `build` uses the existing cutter's build operation and its checks, keeper, Files caller and made_by_run unchanged.
// A source-pinned check-a-commit step can run this with that tool's explicit use-this-computer-as-you capability;
// this script does not add permissions to a workflow container or use an alternate route around its boundary.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dependencySettings, prepareNodeDependencies } from './prepare-dependencies.mjs';
// apply-operations lives with the other correction phases; the two modules import each other only for functions used at call time.
import { continueByOperations, makeVersionFromHead, renderFinalOfRevision, renderFinalOfVersion } from './prepare-revision.mjs';

const CUTTER = 'tools/assemble-a-plan-into-a-cut/do-work/assemble.py';
const PHASES = new Set(['inspect', 'prepare-runtime', 'inspect-streams', 'timeline', 'lay-out', 'storyboard', 'storyboard-samples', 'keep-storyboard', 'resume-quality', 'build', 'build-checkpoint', 'render-checkpoint', 'keep-checkpoint']);
const HASH = /^[a-f0-9]{64}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const RESULT_BYTES = 8 * 1024 * 1024;

export class Refused extends Error {}
const refuse = words => { throw new Refused(words); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const ordered = value => Array.isArray(value) ? value.map(ordered) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
export const jsonDigest = value => sha256(JSON.stringify(ordered(value)));

function fields(value, allowed, label) {
  if (!object(value)) refuse(`${label} must be an object.`);
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) refuse(`${label} has unsupported fields: ${unknown.join(', ')}.`);
}

function absolute(value, label) {
  if (typeof value !== 'string' || !isAbsolute(value) || /[\0\r\n]/.test(value) || value.split('/').includes('..')) {
    refuse(`${label} must be an absolute path without parent traversal.`);
  }
  return resolve(value);
}

function pinnedJson(pin, label) {
  fields(pin, ['path', 'json_sha256'], label);
  const path = absolute(pin.path, `${label}.path`);
  if (!HASH.test(pin.json_sha256 ?? '')) refuse(`${label} needs its canonical JSON SHA256.`);
  const value = JSON.parse(readFileSync(path, 'utf8'));
  const digest = jsonDigest(value);
  if (digest !== pin.json_sha256) refuse(`${label} changed: ${path}. Read the original work again before continuing.`);
  return { path, value, json_sha256: digest, bytes: statSync(path).size };
}

function storyboardSettings(value) {
  if (value === undefined) return;
  fields(value, ['manifest', 'keep_list', 'sample_edit', 'storyboard_entrypoint_sha256', 'artifacts'], 'job.storyboard');
  for (const key of ['manifest', 'keep_list', 'sample_edit']) {
    fields(value[key], ['path', 'sha256'], `job.storyboard.${key}`);
    absolute(value[key].path, `job.storyboard.${key}.path`);
    if (!HASH.test(value[key].sha256 ?? '')) refuse(`job.storyboard.${key} needs its raw SHA256.`);
  }
  if (!HASH.test(value.storyboard_entrypoint_sha256 ?? '')) refuse('job.storyboard needs the original reviewed storyboard source SHA256.');
  if (!Array.isArray(value.artifacts) || !value.artifacts.length || value.artifacts.length > 512) refuse('job.storyboard.artifacts must pin 1 to 512 reviewed files.');
  const paths = new Set();
  for (const [index, pin] of value.artifacts.entries()) {
    const label = `job.storyboard.artifacts[${index}]`;
    fields(pin, ['path', 'identity', 'bytes'], label);
    const path = absolute(pin.path, `${label}.path`);
    if (paths.has(path)) refuse('Each storyboard artifact must have its own path.');
    paths.add(path);
    if (!/^1f:[a-f0-9]{64}$/.test(pin.identity ?? '') || !Number.isSafeInteger(pin.bytes) || pin.bytes < 1) refuse(`${label} needs its observed Files identity and positive byte count.`);
  }
}

function qualitySettings(value) {
  if (value === undefined) return;
  fields(value, ['wanted', 'entrypoint_sha256', 'worker_sha256'], 'job.quality');
  fields(value.wanted, ['path', 'sha256'], 'job.quality.wanted');
  absolute(value.wanted.path, 'job.quality.wanted.path');
  for (const [name, hash] of [['wanted', value.wanted.sha256], ['entrypoint', value.entrypoint_sha256], ['worker', value.worker_sha256]]) {
    if (!HASH.test(hash ?? '')) refuse(`job.quality.${name} needs its reviewed raw SHA256.`);
  }
}

function checkpointSettings(value) {
  if (value === undefined) return;
  fields(value, ['manifest', 'storyboard', 'render_receipt'], 'job.checkpoint');
  for (const key of ['manifest', ...(value.storyboard ? ['storyboard'] : []), ...(value.render_receipt ? ['render_receipt'] : [])]) {
    const pin = value[key];
    fields(pin, ['path', 'bytes', 'sha256'], `job.checkpoint.${key}`);
    absolute(pin.path, `job.checkpoint.${key}.path`);
    if (!HASH.test(pin.sha256 ?? '') || !Number.isSafeInteger(pin.bytes) || pin.bytes < 1) refuse(`job.checkpoint.${key} needs its exact byte count and raw SHA256.`);
    const bytes = readFileSync(pin.path);
    if (bytes.length !== pin.bytes || sha256(bytes) !== pin.sha256) refuse(`job.checkpoint.${key} changed.`);
  }
}

function sampleRecoverySettings(pin) {
  if (pin === undefined) return;
  fields(pin, ['path', 'bytes', 'sha256'], 'job.sample_recovery');
  absolute(pin.path, 'job.sample_recovery.path');
  if (!HASH.test(pin.sha256 ?? '') || !Number.isSafeInteger(pin.bytes) || pin.bytes < 1 || pin.bytes > RESULT_BYTES)
    refuse('job.sample_recovery needs its bounded reviewed manifest byte count and raw SHA256.');
  const bytes = readFileSync(pin.path);
  if (bytes.length !== pin.bytes || sha256(bytes) !== pin.sha256) refuse('The reviewed sample recovery manifest changed.');
}

const inside = (folder, path) => path === folder || (!relative(folder, path).startsWith('..') && !isAbsolute(relative(folder, path)));
const describe = path => existsSync(path) ? { path, exists: true, bytes: statSync(path).size, modified_at: statSync(path).mtime.toISOString(), directory: statSync(path).isDirectory() } : { path, exists: false };

/** A bounded inventory names existing artifacts; it never treats their existence as proof that a cut passed review. */
function inventory(folder) {
  if (!existsSync(folder)) return { folder, exists: false, entries: [] };
  if (!statSync(folder).isDirectory()) refuse(`Expected a folder: ${folder}.`);
  const names = readdirSync(folder).sort();
  return { folder, exists: true, entries: names.slice(0, 200).map(name => describe(join(folder, name))), truncated: names.length > 200 };
}

/** Validate every continuity condition before a subprocess or build lock can have an effect. */
export function prepare(job) {
  fields(job, ['version', 'run', 'slug', 'request', 'plan', 'supporting_json', 'runtime', 'storyboard', 'quality', 'checkpoint', 'sample_recovery', 'runtime_revision'], 'job');
  storyboardSettings(job.storyboard);
  qualitySettings(job.quality);
  checkpointSettings(job.checkpoint);
  sampleRecoverySettings(job.sample_recovery);
  if (job.runtime_revision !== undefined) {
    if (!job.checkpoint) refuse('A runtime source revision requires an existing compiled checkpoint.');
    fields(job.runtime_revision, ['path', 'bytes', 'sha256'], 'job.runtime_revision');
    absolute(job.runtime_revision.path, 'job.runtime_revision.path');
    const bytes = readFileSync(job.runtime_revision.path);
    if (!Number.isSafeInteger(job.runtime_revision.bytes) || job.runtime_revision.bytes < 1 || bytes.length > RESULT_BYTES
        || bytes.length !== job.runtime_revision.bytes || !HASH.test(job.runtime_revision.sha256 ?? '')
        || sha256(bytes) !== job.runtime_revision.sha256) refuse('The reviewed runtime source-revision receipt changed.');
  }
  if (job.version !== 1 || !SLUG.test(job.slug ?? '')) refuse('The job needs version 1 and one plan slug.');
  fields(job.run, ['run', 'recipe', 'step'], 'job.run');
  if (Object.values(job.run).length !== 3 || Object.values(job.run).some(value => typeof value !== 'string' || !value.trim())) refuse('The job needs its original run, recipe and step.');
  fields(job.runtime, ['python', 'workshop', 'path_prefix', 'entrypoint_sha256', 'offline_models', 'node_dependencies'], 'job.runtime');
  if (job.runtime.offline_models !== undefined && typeof job.runtime.offline_models !== 'boolean') refuse('runtime.offline_models must be a boolean.');
  const nodeDependencies = dependencySettings(job.runtime);
  const python = absolute(job.runtime.python, 'runtime.python');
  const workshop = absolute(job.runtime.workshop, 'runtime.workshop');
  if (!Array.isArray(job.runtime.path_prefix) || job.runtime.path_prefix.some(path => typeof path !== 'string' || path.includes(':'))) refuse('runtime.path_prefix must list program folders.');
  job.runtime.path_prefix.forEach(path => absolute(path, 'runtime.path_prefix'));
  const entrypoint = join(workshop, CUTTER);
  if (!statSync(python).isFile() || !statSync(entrypoint).isFile()) refuse('The existing Python and cutter entrypoint must be files.');
  if (!inside(realpathSync(workshop), realpathSync(entrypoint))) refuse('The cutter entrypoint leaves its Workshop place.');
  const entrypoint_sha256 = sha256(readFileSync(entrypoint));
  if (job.runtime.entrypoint_sha256 !== undefined && (!HASH.test(job.runtime.entrypoint_sha256) || job.runtime.entrypoint_sha256 !== entrypoint_sha256)) refuse('The installed cutter entrypoint changed since this job was reviewed.');
  const request = pinnedJson(job.request, 'request');
  const plan = pinnedJson(job.plan, 'plan');
  if (!Array.isArray(job.supporting_json)) refuse('supporting_json must list every JSON file the request reads.');
  const support = job.supporting_json.map((pin, index) => pinnedJson(pin, `supporting_json[${index}]`));
  if (jsonDigest(request.value.made_by_run) !== jsonDigest(job.run)) refuse('The request belongs to a different run, recipe or step.');
  if (plan.value.slug !== job.slug) refuse('The plan slug is not the original selected slug.');
  const req = request.value;
  if (absolute(join(absolute(req.plans?.folder, 'request.plans.folder'), `${job.slug}.json`), 'selected plan') !== plan.path) refuse('The selected plan is not the plan in the original request folder.');
  const pins = new Map([request, plan, ...support].map(file => [file.path, file]));
  if (pins.size !== 2 + support.length) refuse('Each pinned JSON file must have its own path.');
  const readRefs = (value, base) => {
    if (Array.isArray(value)) { value.forEach(one => readRefs(one, base)); return; }
    if (!object(value)) return;
    if (typeof value.read_json === 'string') {
      const path = resolve(base, value.read_json);
      if (!pins.has(path)) refuse(`The request reads unpinned JSON: ${path}.`);
    }
    Object.values(value).forEach(one => readRefs(one, base));
  };
  for (const file of [request, ...support]) readRefs(file.value, dirname(file.path));
  // build is intentionally a single-plan operation. Refuse a latent generator in either request layer as evidence
  // that this is not the already voiced request the owner intended to continue.
  for (const file of [request, ...support]) if (file.value.voice?.say) refuse('A continuation request must use existing voice takes; voice.say is present.');
  const scratch = absolute(req.scratch, 'request.scratch');
  const folders = {};
  for (const name of ['work', 'seen', 'specs']) {
    const path = absolute(req.folders?.[name], `request.folders.${name}`);
    if (!inside(scratch, path)) refuse(`The ${name} folder is outside the original run scratch.`);
    folders[name] = path;
  }
  const name = req.cut_file ?? `${job.slug}.mp4`;
  if (typeof name !== 'string' || name !== name.split('/').at(-1) || name === '.' || name === '..') refuse('cut_file must be a filename inside the original seen folder.');
  const final = join(folders.seen, name);
  const lock = join(scratch, `.continue-${job.slug}.lock.json`);
  const evidence = {
    run: job.run, slug: job.slug, request: { path: request.path, json_sha256: request.json_sha256 },
    plan: { path: plan.path, json_sha256: plan.json_sha256 }, supporting_json: support.map(({ path, json_sha256 }) => ({ path, json_sha256 })),
    runtime: { python, workshop, entrypoint, entrypoint_sha256, offline_models: job.runtime.offline_models === true,
      ...(nodeDependencies ? { node_dependencies: nodeDependencies } : {}) }, final: describe(final), lock: describe(lock),
    existing: { work: inventory(join(folders.work, job.slug)), seen: inventory(folders.seen), specs: inventory(folders.specs), voice: inventory(absolute(req.voice?.folder, 'request.voice.folder')) }
  };
  return { job, request, plan, python, workshop, entrypoint, final, lock, evidence };
}

/** Parse the cutter's last JSON answer without discarding its full stdout/stderr logs. */
function lastAnswer(path) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, RESULT_BYTES));
    readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    const lines = buffer.toString('utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try { const value = JSON.parse(lines[i]); if (object(value) && ('result' in value || 'error' in value)) return value; } catch { /* progress line */ }
    }
    refuse(`The cutter left no complete JSON answer; inspect ${path}.`);
  } finally { closeSync(fd); }
}

/** Each phase leaves its exact continuity evidence and result in the check's new output folder. */
export function continueCut({ jobFile, phase, out }) {
  if (!PHASES.has(phase)) refuse('phase must be inspect, prepare-runtime, inspect-streams, timeline, lay-out, storyboard, storyboard-samples, keep-storyboard, resume-quality, build, build-checkpoint, render-checkpoint or keep-checkpoint.');
  const job = JSON.parse(readFileSync(jobFile, 'utf8'));
  let ready = prepare(job);
  if (['build-checkpoint', 'render-checkpoint', 'keep-checkpoint'].includes(phase) && !job.checkpoint) refuse('Checkpoint phases require the preserved compiled checkpoint manifest.');
  if (phase === 'keep-checkpoint' && !job.checkpoint?.render_receipt) refuse('keep-checkpoint requires the exact existing render receipt.');
  if (job.checkpoint && ['timeline', 'lay-out', 'build', 'resume-quality'].includes(phase)) refuse('A compiled checkpoint must not replan or relayout its missing source inputs; use storyboard and build-checkpoint.');
  if (phase === 'keep-storyboard' && !job.storyboard) refuse('keep-storyboard requires reviewed storyboard file pins in the owner job.');
  if (phase === 'resume-quality' && !job.quality) refuse('resume-quality requires the reviewed wanted file and worker source pins.');
  out = absolute(out, 'out');
  if (inside(ready.request.value.scratch, out)) refuse('Phase evidence belongs in a separate check output folder, outside the original run scratch.');
  mkdirSync(out, { recursive: true });
  const report = { phase, status: 'inspected', ok: true, checked_at: new Date().toISOString(), job_sha256: jsonDigest(job), ...ready.evidence };
  const reportFile = join(out, `${phase}.json`);
  let token;
  try {
    if (phase === 'prepare-runtime') {
      if (existsSync(ready.lock)) refuse(`A continuation already holds ${ready.lock}; inspect its owner before preparing its runtime.`);
      report.runtime.node_dependencies = prepareNodeDependencies(job.runtime, { linkIfMissing: true });
      prepare(job);
      report.status = 'runtime_prepared';
    } else if (phase !== 'inspect') {
      if (existsSync(ready.lock)) refuse(`A continuation already holds ${ready.lock}; inspect its owner before another pass.`);
      if (['build', 'build-checkpoint', 'render-checkpoint', 'keep-checkpoint', 'lay-out', 'storyboard', 'storyboard-samples', 'keep-storyboard', 'resume-quality'].includes(phase)) {
        if (existsSync(ready.final)) refuse(`The final already exists: ${ready.final}. Review it before deciding whether another build is needed.`);
        token = randomUUID();
        writeFileSync(ready.lock, JSON.stringify({ token, pid: process.pid, run: job.run, job_sha256: jsonDigest(job), started_at: report.checked_at }), { flag: 'wx' });
        ready = prepare(job);
        if (existsSync(ready.final)) refuse('A final appeared before this build acquired its claim.');
      }
      if (job.runtime.node_dependencies) report.runtime.node_dependencies = prepareNodeDependencies(job.runtime);
      writeFileSync(join(out, `${phase}-started.json`), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
      const stdoutPath = join(out, `${phase}.stdout.log`);
      const stderrPath = join(out, `${phase}.stderr.log`);
      const stdout = openSync(stdoutPath, 'wx');
      const stderr = openSync(stderrPath, 'wx');
      let ran;
      try {
        const path = [...new Set([...job.runtime.path_prefix, ...(process.env.PATH ?? '').split(':').filter(Boolean)])].join(':');
        const offline = job.runtime.offline_models ? { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_DATASETS_OFFLINE: '1' } : {};
        const helper = { storyboard: 'storyboard.py', 'storyboard-samples': 'storyboard.py', 'keep-storyboard': 'keep-storyboard.py', 'resume-quality': 'resume-quality.py', 'inspect-streams': 'inspect-streams.py', 'build-checkpoint': 'compiled_checkpoint.py', 'render-checkpoint': 'compiled_checkpoint.py', 'keep-checkpoint': 'compiled_checkpoint.py' }[phase];
        const args = helper
          ? ['-I', join(dirname(fileURLToPath(import.meta.url)), helper), '--job', resolve(jobFile), '--out', join(out, `${phase}-artifacts`)]
          : ['-I', ready.entrypoint, phase, '--request', ready.request.path, job.slug];
        if (phase === 'keep-checkpoint') args.push('--keep-only');
        if (['storyboard-samples', 'render-checkpoint'].includes(phase)) args.push('--render-only');
        ran = spawnSync(ready.python, args, {
          cwd: ready.workshop, env: { ...process.env, PATH: path, ...offline }, stdio: ['ignore', stdout, stderr]
        });
      } finally { closeSync(stdout); closeSync(stderr); }
      report.process = { exit: ran.status, signal: ran.signal, ...(ran.error ? { error: ran.error.message } : {}), stdout: stdoutPath, stderr: stderrPath };
      const answered = lastAnswer(stdoutPath);
      report.answer = answered;
      report.ok = ran.status === 0 && !answered.error && object(answered.result);
      if (report.ok && ['build', 'build-checkpoint', 'keep-checkpoint'].includes(phase)) {
        const result = answered.result;
        report.ok = result.slug === job.slug && result.cut === ready.final && existsSync(ready.final)
          && statSync(ready.final).size > 0 && (result.checks ?? []).every(check => check.passed === true || (check.advisory === true && !ready.request.value.advisory_stops));
      }
      if (report.ok && phase === 'render-checkpoint') {
        const result = answered.result;
        const unfinished = join(ready.request.value.folders.work, job.slug, basename(ready.final));
        const receiptFile = join(out, 'render-checkpoint-artifacts', 'render-receipt.json');
        report.ok = result.slug === job.slug && result.rendered === true && result.kept === false && result.approved === false
          && result.next_phase === 'keep-checkpoint' && result.unfinished === unfinished && !('cut' in result)
          && existsSync(unfinished) && statSync(unfinished).size > 0 && !existsSync(ready.final)
          && result.render_receipt === receiptFile && existsSync(receiptFile) && statSync(receiptFile).size <= RESULT_BYTES;
        if (report.ok) {
          const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
          report.ok = receipt.protocol === 'compiled-cut-render/1' && receipt.slug === job.slug
            && jsonDigest(receipt.run) === jsonDigest(job.run) && jsonDigest(receipt.checkpoint) === jsonDigest(job.checkpoint.manifest)
            && receipt.unfinished === unfinished && receipt.final === ready.final && receipt.wholeness?.whole === true;
        }
      }
      if (report.ok && ['storyboard', 'keep-storyboard'].includes(phase)) {
        const result = answered.result;
        report.ok = result.slug === job.slug && result.before_full_render === true && !existsSync(ready.final)
          && Array.isArray(result.kept) && result.kept.length > 0 && result.kept.every(file => /^1f:[a-f0-9]{64}$/.test(file.identity ?? ''))
          && result.kept.some(file => file.path === result.storyboard)
          && Array.isArray(result.sheets) && result.sheets.length > 0 && result.sheets.every(path => result.kept.some(file => file.path === path));
        if (phase === 'keep-storyboard') report.ok &&= result.rerendered === false && result.approved === false
          && result.kept.length === job.storyboard.artifacts.length
          && job.storyboard.artifacts.every(pin => result.kept.some(file => file.path === pin.path && file.identity === pin.identity));
      }
      if (report.ok && phase === 'storyboard-samples') {
        const result = answered.result;
        report.ok = result.slug === job.slug && result.before_full_render === true && !existsSync(ready.final)
          && result.rendered === true && result.kept === false && result.approved === false && result.next_phase === 'keep-storyboard'
          && Number.isSafeInteger(result.samples) && result.samples > 0
          && typeof result.storyboard === 'string' && existsSync(result.storyboard)
          && typeof result.keep_list === 'string' && existsSync(result.keep_list)
          && Array.isArray(result.sheets) && result.sheets.length > 0 && result.sheets.every(path => existsSync(path));
      }
      if (report.ok && phase === 'resume-quality') {
        const result = answered.result;
        report.ok = result.slug === job.slug && result.layout_unchanged === true && result.full_render_started === false
          && ['quality_started', 'quality_already_kept'].includes(result.status);
      }
      report.status = report.ok ? ({ build: 'built', 'build-checkpoint': 'checkpoint_built', 'render-checkpoint': 'checkpoint_rendered_not_kept', 'keep-checkpoint': 'checkpoint_kept', 'lay-out': 'laid_out', storyboard: 'storyboard_kept', 'storyboard-samples': 'storyboard_rendered', 'keep-storyboard': 'storyboard_kept', 'resume-quality': answered.result.status, timeline: 'timeline_measured', 'inspect-streams': 'stream_evidence_collected' }[phase]) : 'failed';
      // The immutable request is the continuity boundary. Detect drift even if another writer raced the command.
      prepare(job);
      if (job.runtime.node_dependencies) prepareNodeDependencies(job.runtime);
      report.final = describe(ready.final);
    }
  } catch (error) {
    report.ok = false;
    report.status = 'refused';
    report.error = error.message;
  } finally {
    if (token && existsSync(ready.lock)) {
      const held = JSON.parse(readFileSync(ready.lock, 'utf8'));
      if (held.token === token) unlinkSync(ready.lock);
    }
    writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  }
  return { ...report, report: reportFile };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 6 || args[0] !== '--job' || args[2] !== '--phase' || args[4] !== '--out') refuse('Usage: continue-cut.mjs --job <committed job.json | operations.json> --phase inspect|prepare-runtime|inspect-streams|timeline|lay-out|storyboard|storyboard-samples|keep-storyboard|resume-quality|build|build-checkpoint|render-checkpoint|keep-checkpoint|apply-operations|make-a-version|render-final|render-final-of-version --out <new check output folder>');
    // apply-operations: the job is an operations file on the cut's saved edit (prepare-revision.mjs continueByOperations).
    // render-final: the job is the operations-applied.json of a previewed revision the person accepted (renderFinalOfRevision).
    const result = args[3] === 'apply-operations'
      ? continueByOperations({ operationsFile: resolve(args[1]), out: resolve(args[5]) })
      : args[3] === 'render-final' ? renderFinalOfRevision({ receiptFile: resolve(args[1]), out: resolve(args[5]) })
      // render-final-of-version: the job is {database, piece, ref, cache, limits, accepted_at_s?}; the version is read as the player reads it.
      : args[3] === 'render-final-of-version' ? await renderFinalOfVersion({ ...JSON.parse(readFileSync(resolve(args[1]), 'utf8')), out: resolve(args[5]) })
      // make-a-version: the job is {database, piece, head, run, by, rules_from, corrections: [{name, operations}]}; each correction is
      // branched, applied, kept and recorded at once, then merged into main in one merge (prepare-revision.mjs makeVersionFromHead).
      : args[3] === 'make-a-version' ? await makeVersionFromHead({ request: JSON.parse(readFileSync(resolve(args[1]), 'utf8')), out: resolve(args[5]) })
      : continueCut({ jobFile: args[1], phase: args[3], out: args[5] });
    console.log(JSON.stringify({ result }));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}
