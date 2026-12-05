// Prepare a reviewed correction beside the original cut, without rewriting the original inputs or layout.
// Both jobs and the narrowly allowed changes are owner-committed data; this helper runs no child program.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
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

function protectedInputs(ready, required) {
  const req = ready.request.value;
  const paths = new Set([ready.request.path, ready.plan.path, ...ready.job.supporting_json.map(pin => pin.path)]);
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

/** Derive only the declared source identities, recording scope, and isolated output paths. */
export function deriveRevision(sourceJob, request, plan, settings) {
  fields(settings, ['version', 'source_job', 'revision_job', 'name', 'sources', 'framing_scope', 'preserved_layout'], 'revision settings');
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
  if (!isAbsolute(out) || inside(ready.request.value.scratch, resolve(out))) refuse('The new preparation receipt must be outside the original run scratch.');
  const reportPath = join(resolve(out), 'revision-prepared.json');
  if (existsSync(reportPath)) refuse('A preparation receipt already exists; inspect it before another attempt.');
  if (existsSync(next.root)) refuse('The revision folder already exists; inspect its preserved inputs and result before another attempt.');
  const parent = dirname(next.root);
  const physicalScratch = realpathSync(ready.request.value.scratch);
  if (existsSync(parent) && (lstatSync(parent).isSymbolicLink() || realpathSync(parent) !== join(physicalScratch, 'revisions'))) refuse('The revisions folder leaves the original run scratch.');
  const before = protectedInputs(ready, settings.preserved_layout);
  mkdirSync(out, { recursive: true });
  if (!existsSync(parent)) mkdirSync(parent);
  mkdirSync(next.root);
  for (const name of ['plans', 'work', 'seen', 'specs']) mkdirSync(join(next.root, name));
  writeFileSync(next.job.request.path, `${JSON.stringify(next.request, null, 2)}\n`, { flag: 'wx' });
  writeFileSync(next.job.plan.path, `${JSON.stringify(next.plan, null, 2)}\n`, { flag: 'wx' });
  prepare(source.value);
  const revised = prepare(target.value);
  const after = protectedInputs(ready, settings.preserved_layout);
  if (!same(before, after)) refuse('An original input changed during revision preparation; preserve both states and inspect the change.');
  const result = {
    protocol: 'preserved-cut-revision/1', status: 'revision_prepared', ok: true, prepared_at: new Date().toISOString(),
    prepared_by: process.env.WF_ACTOR ?? null, run: source.value.run, slug: source.value.slug,
    source_job: { path: source.path, json_sha256: jsonDigest(source.value) }, revision_job: { path: target.path, json_sha256: jsonDigest(target.value) },
    settings: evidence(resolve(settingsFile)), helper: evidence(fileURLToPath(import.meta.url)),
    revision: { root: next.root, request: evidence(next.job.request.path), plan: evidence(next.job.plan.path) },
    changes: next.changes, originals_before: before, originals_after: after, original_inputs_unchanged: true,
    same_workflow_run: true, rendered: false, approved: false, runtime: revised.evidence.runtime
  };
  writeFileSync(join(next.root, 'revision-lineage.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  return { ...result, report: reportPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--settings' || args[2] !== '--out') refuse('Usage: prepare-revision.mjs --settings OWNER_REVISION_JSON --out NEW_REPORT_FOLDER');
    console.log(JSON.stringify({ result: prepareRevision({ settingsFile: resolve(args[1]), out: resolve(args[3]) }) }));
  } catch (error) { console.log(JSON.stringify({ error: error.message })); process.exitCode = 1; }
}
