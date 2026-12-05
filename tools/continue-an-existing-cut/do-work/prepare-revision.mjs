// Prepare a reviewed correction beside the original cut, without rewriting the original inputs or layout.
// Both jobs and the narrowly allowed changes are owner-committed data; this helper runs no child program.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { jsonDigest, prepare, Refused } from './continue-cut.mjs';

const HASH = /^[a-f0-9]{64}$/;
const IDENTITY = /^1f:[a-f0-9]{64}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const refuse = message => { throw new Refused(message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));
const same = (a, b) => jsonDigest(a) === jsonDigest(b);
const fields = (value, allowed, label) => {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) refuse(`${label} has unsupported fields or is not an object.`);
};
const inside = (root, path) => path === root || (!relative(root, path).startsWith('..') && !isAbsolute(relative(root, path)));

function ownerJob(folder, name) {
  if (typeof name !== 'string' || basename(name) !== name || !name.endsWith('.json')) refuse('Each owner job must be a JSON filename beside its revision settings.');
  const path = join(folder, name);
  if (!inside(realpathSync(folder), realpathSync(path))) refuse('The owner job leaves its settings folder.');
  return { path, value: JSON.parse(readFileSync(path, 'utf8')) };
}

function evidence(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 * 1024) refuse(`A preserved input must be a regular file no larger than 64 MiB: ${path}`);
  const bytes = readFileSync(path);
  return { path, bytes: bytes.length, sha256: sha256(bytes) };
}

function protectedInputs(ready, required, companions = { files: [] }) {
  const req = ready.request.value;
  const paths = new Set([ready.request.path, ready.plan.path, ...ready.job.supporting_json.map(pin => pin.path)]);
  for (const pin of companions.files) paths.add(join(companions.folder, pin.path));
  const layout = [join(req.folders.work, ready.job.slug, 'edit.json'), join(req.folders.work, ready.job.slug, 'timeline.json'), join(req.folders.specs, `${ready.job.slug}.json`)];
  layout.filter(existsSync).forEach(path => paths.add(path));
  const folders = [req.voice.folder, req.clips?.words_folder].filter(Boolean);
  const listings = {};
  for (const folder of folders) {
    const names = readdirSync(folder).sort();
    if (names.length > 2048) refuse('A preserved voice or words folder is too large for this bounded continuation.');
    listings[folder] = names;
    for (const name of names) {
      const path = join(folder, name);
      if (!lstatSync(path).isFile()) refuse(`The voice and words inputs must be plain files: ${path}`);
      paths.add(path);
    }
  }
  const lookFiles = value => {
    if (Array.isArray(value)) { value.forEach(lookFiles); return; }
    if (!object(value)) return;
    if (typeof value.file === 'string' && isAbsolute(value.file)) paths.add(value.file);
    Object.values(value).forEach(lookFiles);
  };
  lookFiles(req.looks);
  if (!Array.isArray(required)) refuse('preserved_layout must list the exact existing layout files, or be empty before any layout exists.');
  if (required.length !== layout.filter(existsSync).length) refuse('Every existing edit, timeline and specification must have an exact raw hash pin.');
  const pins = new Map();
  for (const pin of required) {
    fields(pin, ['path', 'sha256'], 'preserved_layout entry');
    if (!layout.includes(pin.path) || !HASH.test(pin.sha256 ?? '') || pins.has(pin.path)) refuse('A preserved layout pin must name one unique original layout file and its raw SHA256.');
    pins.set(pin.path, pin.sha256);
  }
  if (layout.filter(existsSync).some(path => !pins.has(path))) refuse('Every existing edit, timeline and specification must have its own raw hash pin.');
  const files = [...paths].sort().map(evidence);
  if (files.reduce((sum, file) => sum + file.bytes, 0) > 1024 * 1024 * 1024) refuse('Preserved inputs exceed the one GiB evidence bound.');
  for (const file of files) if (pins.has(file.path) && pins.get(file.path) !== file.sha256) refuse(`Original layout changed: ${file.path}`);
  return { files, listings };
}

function companionName(name) {
  if (typeof name !== 'string' || !name || isAbsolute(name) || name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..')) refuse('A plan companion must have a plain relative path inside its plan folder.');
  return name;
}

/** Inventory the complete existing per-plan bundle, including already graded audio. */
export function planCompanions(ready) {
  const folder = join(ready.request.value.plans.folder, ready.job.slug), files = [];
  const walk = at => {
    if (lstatSync(at).isSymbolicLink() || !lstatSync(at).isDirectory()) refuse('A plan companion folder must be a real directory.');
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name), info = lstatSync(path);
      if (info.isSymbolicLink()) refuse('A plan companion cannot be a symlink.');
      if (info.isDirectory()) walk(path);
      else {
        const file = evidence(path);
        files.push({ path: companionName(relative(folder, path)), bytes: file.bytes, sha256: file.sha256 });
        if (files.length > 2048 || files.reduce((sum, row) => sum + row.bytes, 0) > 1024 * 1024 * 1024) refuse('The plan companion bundle exceeds its file or byte bound.');
      }
    }
  };
  if (existsSync(folder)) {
    if (realpathSync(folder) !== join(realpathSync(ready.request.value.plans.folder), ready.job.slug)) refuse('The plan companion folder leaves its source plans folder.');
    walk(folder);
  }
  const grade = ready.request.value.grades;
  if (grade) {
    const name = companionName(grade.file ?? 'grades.json');
    if (!files.some(file => file.path === name)) refuse('The existing grade manifest is missing from the plan companions.');
    const manifest = JSON.parse(readFileSync(join(folder, name), 'utf8'));
    if (!object(manifest.spans)) refuse('The original grade manifest needs its existing span rows.');
    for (const [span, row] of Object.entries(manifest.spans)) {
      if (row.treatment === (grade.as_is ?? 'as-is')) continue;
      const audio = companionName(row.audio);
      if (!files.some(file => file.path === audio)) refuse(`The already graded audio is missing: ${span}.`);
    }
  }
  return { folder, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}

function pinnedCompanions(ready, settings) {
  const bundle = planCompanions(ready), pins = settings.plan_companions ?? [];
  if (!Array.isArray(pins)) refuse('plan_companions must list the observed raw file pins.');
  for (const pin of pins) {
    fields(pin, ['path', 'bytes', 'sha256'], 'plan_companions entry');
    companionName(pin.path);
    if (!Number.isSafeInteger(pin.bytes) || pin.bytes < 0 || !HASH.test(pin.sha256 ?? '')) refuse('Every plan companion needs its byte count and raw SHA256.');
  }
  if (!same([...pins].sort((a, b) => a.path.localeCompare(b.path)), bundle.files)) refuse('The complete plan companion bundle must match its reviewed raw hash pins. Inspect it before preparation or repair.');
  if (ready.request.value.grades) {
    const grades = JSON.parse(readFileSync(join(bundle.folder, ready.request.value.grades.file ?? 'grades.json'), 'utf8'));
    for (const changed of settings.sources) if (Object.keys(grades.spans).some(span => span.replace(/_[+-]?\d+\.\d+_[+-]?\d+\.\d+$/, '') === changed.key)) refuse(`A replaced recording has graded companion audio; its dependencies need separate review: ${changed.key}.`);
  }
  return bundle;
}

function copyCompanions(bundle, destination) {
  if (!bundle.files.length) return { folder: destination, files: [] };
  if (existsSync(destination)) refuse('The revision companion folder already exists; it will never be replaced.');
  mkdirSync(destination);
  for (const pin of bundle.files) {
    const path = join(bundle.folder, pin.path), bytes = readFileSync(path);
    if (bytes.length !== pin.bytes || sha256(bytes) !== pin.sha256) refuse('An original companion changed before copying.');
    const target = join(destination, pin.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: 'wx' });
    const copied = evidence(target);
    if (copied.bytes !== pin.bytes || copied.sha256 !== pin.sha256) refuse('A copied plan companion does not match its original bytes.');
  }
  return { folder: destination, files: bundle.files };
}

/** Derive only the declared source identities, recording scope, and isolated output paths. */
export function deriveRevision(sourceJob, request, plan, settings) {
  fields(settings, ['version', 'source_job', 'revision_job', 'name', 'sources', 'framing_scope', 'preserved_layout', 'plan_companions', 'revision_lineage_sha256'], 'revision settings');
  if (settings.version !== 1 || !NAME.test(settings.name ?? '')) refuse('A revision needs version 1 and a simple, unique name.');
  if (sourceJob.storyboard || sourceJob.quality) refuse('The source job must not carry old storyboard or quality recovery settings into a new revision.');
  const root = join(request.scratch, 'revisions', settings.name);
  const nextRequest = clone(request), nextPlan = clone(plan), nextJob = clone(sourceJob);
  const changes = [];
  if (!Array.isArray(settings.sources) || settings.sources.length > 32) refuse('sources must list at most 32 reviewed replacements.');
  const seen = new Set();
  for (const source of settings.sources) {
    fields(source, ['key', 'from', 'to'], 'source replacement');
    if (typeof source.key !== 'string' || seen.has(source.key) || !IDENTITY.test(source.from ?? '') || !IDENTITY.test(source.to ?? '') || source.from === source.to) refuse('Each source replacement must name one unique key and two different Files identities.');
    seen.add(source.key);
    if (plan.sources?.[source.key] !== source.from) refuse(`The original source changed: ${source.key}`);
    nextPlan.sources[source.key] = source.to;
    changes.push({ file: 'plan', path: `/sources/${source.key}`, from: source.from, to: source.to });
  }
  if (settings.framing_scope !== undefined) {
    fields(settings.framing_scope, ['from', 'to', 'why'], 'framing_scope');
    const scope = settings.framing_scope, framing = nextRequest.rows?.format?.framing;
    if (!object(framing) || ![null, 'window'].includes(scope.from) || scope.to !== 'recording' || typeof scope.why !== 'string' || !scope.why.trim()) refuse('A scope correction must explicitly move an existing window rule to recording scope, with its accepted reason.');
    if ((framing.scope ?? null) !== scope.from) refuse('The original framing scope changed.');
    framing.scope = scope.to;
    framing.scope_why = scope.why;
    changes.push({ file: 'request', path: '/rows/format/framing/scope', from: scope.from, to: scope.to },
      { file: 'request', path: '/rows/format/framing/scope_why', from: request.rows.format.framing.scope_why ?? null, to: scope.why });
  }
  nextRequest.scratch = root;
  nextRequest.plans.folder = join(root, 'plans');
  for (const name of ['work', 'seen', 'specs']) nextRequest.folders[name] = join(root, name);
  changes.push({ file: 'request', path: '/scratch', from: request.scratch, to: root },
    { file: 'request', path: '/plans/folder', from: request.plans.folder, to: nextRequest.plans.folder },
    ...['work', 'seen', 'specs'].map(name => ({ file: 'request', path: `/folders/${name}`, from: request.folders[name], to: nextRequest.folders[name] })));
  nextJob.request = { path: join(root, 'request.json'), json_sha256: jsonDigest(nextRequest) };
  nextJob.plan = { path: join(root, 'plans', `${sourceJob.slug}.json`), json_sha256: jsonDigest(nextPlan) };
  return { root, request: nextRequest, plan: nextPlan, job: nextJob, changes };
}

export function prepareRevision({ settingsFile, out }) {
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  const source = ownerJob(dirname(resolve(settingsFile)), settings.source_job);
  const target = ownerJob(dirname(resolve(settingsFile)), settings.revision_job);
  const ready = prepare(source.value);
  const next = deriveRevision(source.value, ready.request.value, ready.plan.value, settings);
  if (!same(target.value, next.job)) refuse('The reviewed revision job differs from the exact permitted correction.');
  const companions = pinnedCompanions(ready, settings);
  if (!isAbsolute(out) || inside(ready.request.value.scratch, resolve(out))) refuse('The new preparation receipt must be outside the original run scratch.');
  const reportPath = join(resolve(out), 'revision-prepared.json');
  if (existsSync(reportPath)) refuse('A preparation receipt already exists; inspect it before another attempt.');
  if (existsSync(next.root)) refuse('The revision folder already exists; inspect its preserved inputs and result before another attempt.');
  const parent = dirname(next.root);
  const physicalScratch = realpathSync(ready.request.value.scratch);
  if (existsSync(parent) && (lstatSync(parent).isSymbolicLink() || realpathSync(parent) !== join(physicalScratch, 'revisions'))) refuse('The revisions folder leaves the original run scratch.');
  const before = protectedInputs(ready, settings.preserved_layout, companions);
  mkdirSync(out, { recursive: true });
  if (!existsSync(parent)) mkdirSync(parent);
  mkdirSync(next.root);
  for (const name of ['plans', 'work', 'seen', 'specs']) mkdirSync(join(next.root, name));
  writeFileSync(next.job.request.path, `${JSON.stringify(next.request, null, 2)}\n`, { flag: 'wx' });
  writeFileSync(next.job.plan.path, `${JSON.stringify(next.plan, null, 2)}\n`, { flag: 'wx' });
  const copied = copyCompanions(companions, join(next.request.plans.folder, next.job.slug));
  prepare(source.value);
  const revised = prepare(target.value);
  const afterCompanions = pinnedCompanions(ready, settings);
  const after = protectedInputs(ready, settings.preserved_layout, afterCompanions);
  if (!same(before, after)) refuse('An original input changed during revision preparation; preserve both states and inspect the change.');
  const result = {
    protocol: 'preserved-cut-revision/1', status: 'revision_prepared', ok: true, prepared_at: new Date().toISOString(),
    prepared_by: process.env.WF_ACTOR ?? null, run: source.value.run, slug: source.value.slug,
    source_job: { path: source.path, json_sha256: jsonDigest(source.value) }, revision_job: { path: target.path, json_sha256: jsonDigest(target.value) },
    settings: evidence(resolve(settingsFile)), helper: evidence(fileURLToPath(import.meta.url)),
    revision: { root: next.root, request: evidence(next.job.request.path), plan: evidence(next.job.plan.path), companions: copied },
    changes: next.changes, originals_before: before, originals_after: after, original_inputs_unchanged: true,
    same_workflow_run: true, rendered: false, approved: false, runtime: revised.evidence.runtime
  };
  writeFileSync(join(next.root, 'revision-lineage.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  return { ...result, report: reportPath };
}

/** Observe dependencies first, or append a pinned missing bundle to an existing prepared revision. */
export function revisionCompanions({ settingsFile, out, repair = false }) {
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  const source = ownerJob(dirname(resolve(settingsFile)), settings.source_job);
  const target = ownerJob(dirname(resolve(settingsFile)), settings.revision_job);
  const ready = prepare(source.value), next = deriveRevision(source.value, ready.request.value, ready.plan.value, settings);
  if (!same(target.value, next.job)) refuse('The reviewed revision job differs from the exact permitted correction.');
  if (!isAbsolute(out) || inside(ready.request.value.scratch, resolve(out))) refuse('The new companion receipt must be outside the original run scratch.');
  const report = join(resolve(out), repair ? 'companions-repaired.json' : 'companions-inspected.json');
  if (existsSync(report)) refuse('A companion receipt already exists; inspect it before another attempt.');
  const bundle = repair ? pinnedCompanions(ready, settings) : planCompanions(ready);
  const observed = current => repair ? protectedInputs(ready, settings.preserved_layout, current)
    : { files: [ready.request.path, ready.plan.path, ...ready.job.supporting_json.map(pin => pin.path), ...current.files.map(pin => join(current.folder, pin.path))].sort().map(evidence) };
  const before = observed(bundle);
  const lineagePath = join(next.root, 'revision-lineage.json');
  const lineagePin = existsSync(lineagePath) ? evidence(lineagePath) : null;
  let copied = null, revisionBefore = null, revisionAfter = null;
  if (repair) {
    const revised = prepare(target.value);
    if (!lineagePin || !HASH.test(settings.revision_lineage_sha256 ?? '') || lineagePin.sha256 !== settings.revision_lineage_sha256) refuse('Repair needs the existing revision lineage raw SHA256.');
    if (realpathSync(next.root) !== join(realpathSync(ready.request.value.scratch), 'revisions', settings.name)) refuse('The existing revision leaves the original run scratch.');
    if (existsSync(revised.final) || existsSync(revised.lock)) refuse('A final or active revision claim prevents companion repair.');
    const lineage = JSON.parse(readFileSync(lineagePath, 'utf8'));
    if (lineage.protocol !== 'preserved-cut-revision/1' || !lineage.ok || !same(lineage.run, source.value.run) || lineage.slug !== source.value.slug || lineage.source_job?.json_sha256 !== jsonDigest(source.value) || lineage.revision_job?.json_sha256 !== jsonDigest(target.value)) refuse('The existing lineage does not belong to these exact reviewed jobs.');
    for (const pin of lineage.originals_before?.files ?? []) if (!same(evidence(pin.path), pin)) refuse('A historical original input changed since the revision was prepared.');
    revisionBefore = [next.job.request.path, next.job.plan.path, lineagePath].map(evidence);
    const manifest = join(next.root, 'revision-companions.json');
    if (existsSync(manifest) || existsSync(join(next.request.plans.folder, next.job.slug))) refuse('An existing companion manifest or bundle will never be overwritten.');
    const token = randomUUID();
    writeFileSync(revised.lock, JSON.stringify({ token, pid: process.pid, run: source.value.run, operation: 'repair-plan-companions' }), { flag: 'wx' });
    try {
      copied = copyCompanions(bundle, join(next.request.plans.folder, next.job.slug));
      prepare(target.value);
      revisionAfter = revisionBefore.map(pin => evidence(pin.path));
      if (!same(revisionBefore, revisionAfter)) refuse('An existing revision input changed during companion repair.');
    } finally {
      if (JSON.parse(readFileSync(revised.lock, 'utf8')).token === token) unlinkSync(revised.lock);
    }
  }
  prepare(source.value);
  const afterBundle = planCompanions(ready), after = observed(afterBundle);
  if (!same(bundle, afterBundle) || !same(before, after)) refuse('An original input changed during companion recovery.');
  const result = { protocol: 'preserved-cut-companions/1', status: repair ? 'companions_repaired' : 'companions_inspected', ok: true,
    run: source.value.run, slug: source.value.slug, checked_at: new Date().toISOString(), checked_by: process.env.WF_ACTOR ?? null,
    settings: evidence(resolve(settingsFile)), helper: evidence(fileURLToPath(import.meta.url)), source: bundle, copied,
    revision_lineage: lineagePin, revision_before: revisionBefore, revision_after: revisionAfter,
    originals_before: before, originals_after: after, inspected_inputs_unchanged: true, original_inputs_unchanged: repair ? true : null,
    evidence_scope: repair ? 'all original inputs and existing revision' : 'pinned request, plan, supporting JSON and complete plan companion bundle only', rendered: false, approved: false };
  if (repair) writeFileSync(join(next.root, 'revision-companions.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  mkdirSync(out, { recursive: true });
  writeFileSync(report, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  return { ...result, report };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (![4, 6].includes(args.length) || args[0] !== '--settings' || args[2] !== '--out' || (args.length === 6 && (args[4] !== '--phase' || !['prepare', 'inspect-companions', 'repair-companions'].includes(args[5])))) refuse('Usage: prepare-revision.mjs --settings OWNER_REVISION_JSON --out NEW_REPORT_FOLDER [--phase prepare|inspect-companions|repair-companions]');
    const options = { settingsFile: resolve(args[1]), out: resolve(args[3]) };
    const result = args.length === 4 || args[5] === 'prepare' ? prepareRevision(options) : revisionCompanions({ ...options, repair: args[5] === 'repair-companions' });
    console.log(JSON.stringify({ result }));
  } catch (error) { console.log(JSON.stringify({ error: error.message })); process.exitCode = 1; }
}
