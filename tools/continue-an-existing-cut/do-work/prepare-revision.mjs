// Prepare a reviewed correction beside the original cut, without rewriting the original inputs or layout.
// Both jobs and the narrowly allowed changes are owner-committed data; a plan revision runs no child program.
// A correction can instead be a list of edit operations on the cut's saved edit (the EDL the compositor rendered):
// applyEditOperations changes only the spans, narration rows and overlays the operations name, measures that every other one is
// the same bytes, and runs only the media-composition renderer, and only when the operations ask for the render.
// Every file it pins or records is named by its Files identity (1f: and the BLAKE3 of its bytes, the declared identity
// owner tools/content-identity). A pin an owner committed before Dec 8 2026 may still name `sha256`; it is checked as written.
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants as fsConstants, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { jsonDigest, prepare, Refused } from './continue-cut.mjs';
import { makeHashCodeHexFromBytes, makeHashCodeHasher } from '../../content-identity/read-data/identity.mjs';
import { cutsOf, declaredFramesPerSecond } from '../../media-composition/do-work/edit-cuts.mjs';
import { FRAME_GRID_OWNER as APPEND_FRAME_GRID, FRAME_GRID_TOLERANCE_S as APPEND_GRID_TOLERANCE_S, readFrameGrid } from '../../read-a-videos-shape/do-work/read-frame-grid.mjs';
import { measureVideo, previewEncode } from '../../media-composition/do-work/render-an-edit.mjs';
import { dryRunDiff, namedFiles, pathResolver } from '../../play-an-edit-from-its-recipe/do-work/recipe.mjs';
import { readMadeFrom } from '../../content-identity/read-data/made-from.mjs';
import { accountCommandHere, keptBytesHere } from '../../live-namespace/do-work/kept-bytes-on-this-computer.mjs';

/** The folder this tool's relative paths are read from: the run's recorded work place, the folder wf hands every tool in WF_WORK_PLACE; the start folder only outside a run. */
export const workPlace = () => resolve(process.env.WF_WORK_PLACE ?? '.');
const HASH = /^[a-f0-9]{64}$/;
const IDENTITY = /^1f:[a-f0-9]{64}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const refuse = message => { throw new Refused(message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);

/**
 * A span's reframe on a piece cut from it. The compositor reads a reframe track's `t`, and a motion-blur range's `from` and
 * `to`, in seconds of the span's own picture from 0, so a piece that plays `from` to `to` seconds into the span carries the
 * track moved onto its own clock: the centre at its first and last frame read from the span's track, and every point
 * between them moved by `from`. Without it the piece after a cut point replayed the span's centres from the span's start
 * (Dec 15 2026, the inside-out short: after a cut-away at 2.5 s the window looked at the fence 1000 px from the coach).
 * A reframe with no track is the same on every piece.
 */
export function reframeOfPiece(reframe, from, to) {
  if (!object(reframe) || !Array.isArray(reframe.track)) return reframe;
  const points = reframe.track.filter(point => object(point) && finite(point.t)).sort((p, q) => p.t - q.t);
  if (!points.length) return reframe;
  const round = value => Math.round(value * 1e6) / 1e6;
  const keys = [...new Set(points.flatMap(point => Object.keys(point).filter(key => key !== 't' && finite(point[key]))))];
  const valueAt = (key, t) => {
    const known = points.filter(point => finite(point[key]));
    if (t <= known[0].t) return known[0][key];
    for (let k = 1; k < known.length; k += 1) {
      const p = known[k - 1], q = known[k];
      if (t <= q.t) return q.t === p.t ? q[key] : round(p[key] + (q[key] - p[key]) * (t - p.t) / (q.t - p.t));
    }
    return known[known.length - 1][key];
  };
  const pointAt = t => Object.fromEntries([['t', round(t - from)], ...keys.map(key => [key, valueAt(key, t)])]);
  const between = points.filter(point => point.t > from + 1e-9 && point.t < to - 1e-9).map(point => ({ ...point, t: round(point.t - from) }));
  const piece = { ...clone(reframe), track: [pointAt(from), ...between, pointAt(to)] };
  if (Array.isArray(reframe.blur)) {
    piece.blur = reframe.blur.filter(range => object(range) && finite(range.from) && finite(range.to) && range.to > from && range.from < to)
      .map(range => ({ ...range, from: round(Math.max(range.from, from) - from), to: round(Math.min(range.to, to) - from) }));
  }
  return piece;
}
const legacySha256 = bytes => createHash('sha256').update(bytes).digest('hex');
/** A pin names its bytes by `identity` (1f:<BLAKE3>), or, committed before BLAKE3 pins, by raw `sha256`; exactly one. */
const pinShaped = pin => (pin.identity !== undefined) !== (pin.sha256 !== undefined)
  && (pin.identity === undefined || IDENTITY.test(pin.identity)) && (pin.sha256 === undefined || HASH.test(pin.sha256));
const pinHolds = (pin, bytes) => pin.identity !== undefined ? pin.identity === makeHashCodeHexFromBytes(bytes) : pin.sha256 === legacySha256(bytes);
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
  return { path, bytes: bytes.length, identity: makeHashCodeHexFromBytes(bytes) };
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
    fields(pin, ['path', 'identity', 'sha256'], 'preserved_layout entry');
    if (!layout.includes(pin.path) || !pinShaped(pin) || pins.has(pin.path)) refuse('A preserved layout pin must name one unique original layout file and its Files identity.');
    pins.set(pin.path, pin);
  }
  if (layout.filter(existsSync).some(path => !pins.has(path))) refuse('Every existing edit, timeline and specification must have its own raw hash pin.');
  const files = [...paths].sort().map(evidence);
  if (files.reduce((sum, file) => sum + file.bytes, 0) > 1024 * 1024 * 1024) refuse('Preserved inputs exceed the one GiB evidence bound.');
  for (const file of files) if (pins.has(file.path) && !pinHolds(pins.get(file.path), readFileSync(file.path))) refuse(`Original layout changed: ${file.path}`);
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
        files.push({ path: companionName(relative(folder, path)), bytes: file.bytes, identity: file.identity });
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
    fields(pin, ['path', 'bytes', 'identity', 'sha256'], 'plan_companions entry');
    companionName(pin.path);
    if (!Number.isSafeInteger(pin.bytes) || pin.bytes < 0 || !pinShaped(pin)) refuse('Every plan companion needs its byte count and Files identity.');
  }
  const sorted = [...pins].sort((a, b) => a.path.localeCompare(b.path));
  if (sorted.length !== bundle.files.length || sorted.some((pin, k) => pin.path !== bundle.files[k].path || pin.bytes !== bundle.files[k].bytes
    || !(pin.identity !== undefined ? pin.identity === bundle.files[k].identity : pinHolds(pin, readFileSync(join(bundle.folder, pin.path))))))
    refuse('The complete plan companion bundle must match its reviewed raw hash pins. Inspect it before preparation or repair.');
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
    if (bytes.length !== pin.bytes || makeHashCodeHexFromBytes(bytes) !== pin.identity) refuse('An original companion changed before copying.');
    const target = join(destination, pin.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: 'wx' });
    const copied = evidence(target);
    if (copied.bytes !== pin.bytes || copied.identity !== pin.identity) refuse('A copied plan companion does not match its original bytes.');
  }
  return { folder: destination, files: bundle.files };
}

/** Derive only the declared source identities, recording scope, and isolated output paths. */
export function deriveRevision(sourceJob, request, plan, settings) {
  fields(settings, ['version', 'source_job', 'revision_job', 'name', 'sources', 'framing_scope', 'preserved_layout', 'plan_companions', 'revision_lineage_identity', 'revision_lineage_sha256'], 'revision settings');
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
    const lineageNamed = { identity: settings.revision_lineage_identity, sha256: settings.revision_lineage_sha256 };
    if (!lineagePin || !pinShaped(lineageNamed) || !pinHolds(lineageNamed, readFileSync(lineagePath))) refuse('Repair needs the existing revision lineage Files identity.');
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

// ---- A correction as edit operations on the cut's saved edit ---------------------------------------------------------
// The operations are DATA: each names the one span (spine segment id) or narration row it changes and says why. Every
// operation is validated before anything is written, and kept in the receipt with its span before and after. Adding a
// kind of change is one entry in EDIT_OPERATIONS.
const SPAN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const PIECE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const MAX_OPERATIONS = 64;
const finite = value => typeof value === 'number' && Number.isFinite(value);
/** The identity of one edit entry as the new edit file writes it (its JSON text, key order kept). */
export const identityOfEntry = value => makeHashCodeHexFromBytes(new TextEncoder().encode(JSON.stringify(value)));

/** A file's Files identity, read in 8 MiB pieces so a whole cut is never held in memory. */
export function identityOfFile(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink()) refuse(`${path} is not a plain file.`);
  const hasher = makeHashCodeHasher(), chunk = Buffer.alloc(8 * 1024 * 1024), fd = openSync(path, 'r');
  try {
    for (let read; (read = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hasher.update(chunk.subarray(0, read));
  } finally { closeSync(fd); }
  return hasher.identity();
}
const absoluteFile = (path, label) => {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\0\r\n]/.test(path) || path.split('/').includes('..')) refuse(`${label} must be an absolute path without parent traversal.`);
  return path;
};
/** A media file an operation brings in must be the exact bytes its identity names. */
/**
 * A file an operation names: bytes on this computer that are the identity it gives, or a name the prior edit already plays with that
 * same identity (`held`, heldByTheEdit), whose bytes the version holds in Files, so laying them again reads and copies nothing.
 * Why (Dec 15 2026): a music bed that ended with his voice could not be laid again from an earlier second, because its file, kept
 * only in Files, has no bytes on this computer, and copying a whole original to disk is not allowed.
 */
function pinnedMedia(path, identity, label, held = null) {
  if (IDENTITY.test(identity ?? '') && held?.get(path) === identity) return { path, identity };
  absoluteFile(path, label);
  if (!IDENTITY.test(identity ?? '')) refuse(`${label} needs its Files identity (1f:<64 hex>).`);
  if (!existsSync(path)) refuse(`${label} does not exist: ${path}`);
  const seen = identityOfFile(path);
  if (seen !== identity) refuse(`${label} is not the file its identity names: ${path} is ${seen}, not ${identity}.`);
  return { path, identity };
}
/** A file the operation reads must be the exact bytes its identity names. */
const pinnedFile = (path, identity, label) => pinnedMedia(path, identity, label);
/** Each file name the edit plays with the identity it names it by: its narration rows and its spans (heldByTheEdit). */
function heldByTheEdit(edl) {
  const held = new Map();
  for (const row of edl.audio_graph?.narration ?? []) if (typeof row?.artifact === 'string' && IDENTITY.test(row.artifact_identity ?? '')) held.set(row.artifact, row.artifact_identity);
  for (const span of edl.spine?.segments ?? []) {
    const identity = span?.source_identity ?? span?.identity;
    if (typeof span?.source === 'string' && IDENTITY.test(identity ?? '')) held.set(span.source, identity);
  }
  return held;
}
function spanAt(segments, id, index) {
  if (typeof id !== 'string' || !SPAN_ID.test(id)) refuse(`ops[${index}].span must name a span id.`);
  const found = segments.flatMap((segment, k) => segment.id === id ? [k] : []);
  if (found.length !== 1) refuse(found.length ? `span ${id} is not unique in this edit.` : `ops[${index}] names span ${id}, which this edit does not have.`);
  return found[0];
}
function seconds(op, keys, index) {
  for (const key of keys) if (op[key] !== undefined && !(finite(op[key]) && op[key] >= 0)) refuse(`ops[${index}].${key} must be seconds, zero or more.`);
}

/** The overlay a name points at: its index in video_overlays, or its id when the entries carry one. */
/** An overlay entry is shown only when it ends after it starts; an operation never leaves one that does not (an entry with no end plays to the cut's end). */
function shownFor(start, end, index) {
  if (end !== undefined && end !== null && !(end > start)) refuse(`ops[${index}] would leave an overlay from ${start} s to ${end} s, which is never shown: its end must come after its start.`);
}

/**
 * Refuse unless the overlay entry plays the file op.was_identity names: the identity the version holds for that name when it is read
 * through Files (resolveFile.identityOf), else the bytes where the edit's files are read on this computer.
 */
function overlayFileIs(entry, op, index, context) {
  if (!IDENTITY.test(op.was_identity ?? '')) refuse(`ops[${index}].was_identity must be a Files identity.`);
  const held = context?.resolveFile?.identityOf?.(entry.source_path) ?? null;
  const path = held ? null : entry.source_path && context?.resolveFile && !isAbsolute(entry.source_path) ? context.resolveFile(entry.source_path) : entry.source_path;
  const seen = held ?? (typeof path === 'string' && existsSync(path) ? identityOfFile(path) : null);
  if (seen !== op.was_identity) refuse(`ops[${index}]: overlay ${op.overlay} is ${seen ?? 'a missing file'}, not the ${op.was_identity} the operation names.`);
}

/** The prior edit's index of the overlay now at `at` (a remove takes entries out; with none it is `at`). */
const priorOverlay = (context, at) => context?.overlayOrigin?.[at] ?? at;

function overlayAt(rows, name, index) {
  if (Number.isSafeInteger(name) && name >= 0) {
    if (name >= rows.length) refuse(`ops[${index}].overlay ${name} is past the last of ${rows.length} overlays.`);
    return name;
  }
  if (typeof name !== 'string' || !name) refuse(`ops[${index}].overlay must be the index or the id of an overlay.`);
  const found = rows.flatMap((row, k) => row?.id === name ? [k] : []);
  if (found.length !== 1) refuse(found.length ? `overlay ${name} is not unique in this edit.` : `ops[${index}] names overlay ${name}, which this edit does not have.`);
  return found[0];
}

/** A span's length in seconds: its frames at the edit's rate, else its duration, else out minus in. */
function lengthOfSpan(segment, rate) {
  if (Number.isInteger(segment.frames) && rate) return segment.frames / rate;
  if (finite(segment.duration)) return segment.duration;
  if (finite(segment.out)) return segment.out - (finite(segment.in) ? segment.in : 0);
  return null;
}

/**
 * Draw the captions again with the installed overlay renderer (render-a-motion-graphics-overlay) from a pinned request:
 * {assets, root, settings, spec}. The renderer, the look and the caption style are the project's own; this adds the edit's
 * safe_zone, as spec.safe_zone, so every caption box is placed inside it, and the edit's clip geometry as it stands at this operation,
 * as spec.geometry (with geometry_at_s, where the layer starts on the cut), so each box is placed by the framing of the shot under it:
 * centred on the canvas always, and in a bar on a shot fitted with bars. Any pinned overlay request is drawn this way (captions, an end
 * card, a lower third), for the layer it fills on the cut ({start, end?}: where the entry plays from and, when it names one, to):
 * before drawing, every boxed_words caption must say as many words as it times, every event that names its end (out, else until)
 * must end inside the layer, and the spec's duration_s must last the layer when it has an end and fit the cut from its start.
 */
function drawCaptions(edl, captions, index, context, layer) {
  const label = `ops[${index}].captions`;
  fields(captions, ['workshop', 'request', 'request_identity'], label);
  if (!context?.out && !context?.dryRun) refuse(`${label} needs an output folder to draw into.`);
  const request = pinnedFile(captions.request, captions.request_identity, `${label}.request`);
  const asked = JSON.parse(readFileSync(request.path, 'utf8'));
  if (!object(asked) || !object(asked.spec) || !Array.isArray(asked.spec.events)) refuse(`${label}.request must be an overlay request with spec.events.`);
  const length = timelineOfEdit(edl).length_s, rate = declaredFramesPerSecond(edl.encode) ?? 30;
  if (!asked.spec.events.length) refuse(`${label}.request.spec.events is empty; there is nothing to draw.`);
  // The layer plays from layer.start, to layer.end when the entry names one (else to the end of the cut): its events end inside it.
  const until = finite(layer.end) ? layer.end : length, room = until - layer.start;
  const inside = finite(layer.end) ? `its layer (${layer.start}-${layer.end} s)` : `the cut (${length} s)`;
  for (const event of asked.spec.events) {
    if (!object(event)) refuse(`${label}.request.spec.events holds an entry that is not an event.`);
    if (event.type === 'boxed_words') {
      const words = typeof event.text === 'string' ? event.text.trim().split(/\s+/).length : -1;
      if (!Array.isArray(event.times) || !Array.isArray(event.ends) || event.times.length !== words || event.ends.length !== words) refuse(`${label}: caption ${event.id ?? '?'} must time each of its words (times and ends).`);
      if (!finite(event.out)) refuse(`${label}: caption ${event.id ?? '?'} names no out.`);
    }
    // The renderer ends an event at its out, or at its until for the events that hold until a time; one that names neither lasts the spec.
    const end = event.out ?? event.until;
    if (end === undefined) continue;
    if (!finite(end) || end > room + 1 / rate) refuse(`${label}: ${event.type === 'boxed_words' ? 'caption' : 'event'} ${event.id ?? '?'} ends after ${inside}.`);
  }
  if (finite(asked.spec.duration_s)) {
    if (finite(layer.end) && Math.abs(asked.spec.duration_s - room) > 1 / rate) refuse(`${label}: the spec lasts ${asked.spec.duration_s} s, its layer (${layer.start}-${layer.end} s) ${room} s.`);
    if (asked.spec.duration_s + layer.start > length + 1 / rate) refuse(`${label}: the spec lasts ${asked.spec.duration_s} s from ${layer.start} s, past the cut's ${length} s.`);
  }
  // The captions are placed inside the edit's own safe_zone (the rectangle the platforms leave clear of their interface): the renderer
  // is handed the edit's, so a caption request never carries a second zone of its own.
  if (asked.spec.safe_zone !== undefined && jsonDigest(asked.spec.safe_zone) !== jsonDigest(edl.safe_zone ?? null)) refuse(`${label}.request.spec.safe_zone differs from the edit's safe_zone; the captions are placed in the edit's (set it with set-edit-field), so leave it out of the request.`);
  const spec = edl.safe_zone ? { ...asked.spec, safe_zone: edl.safe_zone } : asked.spec;
  const renderer = join(absoluteFile(captions.workshop, `${label}.workshop`), 'tools', 'render-a-motion-graphics-overlay', 'do-work', 'render_a_motion_graphics_overlay.py');
  if (!existsSync(renderer)) refuse(`${label}: the Workshop named has no overlay renderer: ${renderer}`);
  // A dry run has checked everything the drawing would be held to; it draws nothing, so the overlay is named by the operation that will draw it.
  if (context.dryRun) return { overlay: { path: `(drawn by ops[${index}].captions)`, identity: null }, receipt: { request: { file: request.path, identity: request.identity }, renderer: { file: renderer, identity: identityOfFile(renderer) }, drawn: null } };
  const folder = join(context.out, `overlay-${index}`);
  mkdirSync(folder, { recursive: true });
  const geometry = (context.geometryOf ?? clipGeometryOf(context.resolveFile, label))(edl, join(folder, 'geometry.json'));
  const sent = { ...asked, spec: { ...spec, geometry, geometry_at_s: layer.start }, out: join(folder, 'drawn') };
  // A request drawn already in this batch's other order (context.drawings: the replay of plans applies them in both orders) is not
  // drawn again: its folder is copied (cloned where the disk can) and the paths in what the renderer answered name the new folder.
  // The renderer is named by its identity beside the request, so another renderer or another request draws afresh.
  const drawingKey = jsonDigest({ request: { ...sent, out: null }, renderer: identityOfFile(renderer) });
  const earlier = context.drawings?.get(drawingKey);
  const moved = text => text.replaceAll(earlier.folder, folder);
  let ran;
  if (earlier) {
    cpSync(earlier.folder, folder, { recursive: true, mode: fsConstants.COPYFILE_FICLONE });
    ran = { status: 0, stdout: moved(earlier.stdout), stderr: earlier.stderr };
    writeFileSync(join(folder, 'overlay-request.json'), moved(readFileSync(join(folder, 'overlay-request.json'), 'utf8')));
  } else {
    writeFileSync(join(folder, 'overlay-request.json'), `${JSON.stringify(sent, null, 2)}\n`);
    ran = spawnSync('python3', [renderer], { input: JSON.stringify(sent), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: asked.root ?? asked.assets });
  }
  writeFileSync(join(folder, 'overlay-stdout.txt'), ran.stdout ?? '');
  writeFileSync(join(folder, 'overlay-stderr.txt'), ran.stderr ?? '');
  let answer = null;
  try { answer = JSON.parse((ran.stdout ?? '').trim().split('\n').pop()); } catch { /* refused below */ }
  if (ran.status !== 0 || !answer?.result?.overlay) refuse(`${label}: the overlay render failed (exit ${ran.status}): ${answer?.error ?? (ran.stderr ?? '').slice(-300)}`);
  const overlay = pinnedFile(answer.result.overlay, identityOfFile(answer.result.overlay), `${label} result`);
  if (!earlier) context.drawings?.set(drawingKey, { folder, stdout: ran.stdout ?? '', stderr: ran.stderr ?? '' });
  if (!readMadeFrom(overlay.path, overlay.identity)) refuse(`${label}: the overlay renderer left no made-from record beside ${overlay.path}.`);
  return { overlay, receipt: { request: { file: request.path, identity: request.identity }, renderer: { file: renderer, identity: identityOfFile(renderer) }, result: answer.result, drawn: overlay } };
}

const CLIP_GEOMETRY = fileURLToPath(new URL('../../assemble-a-plan-into-a-cut/do-work/clip_geometry.py', import.meta.url));
/**
 * The reader of an edit's clip geometry (clip_geometry.py, the cutter's one reading of where each clip's picture lands in the frame), its
 * sources read where `resolveFile` finds them; it writes the geometry to `out` and answers it.
 */
function clipGeometryOf(resolveFile, label) {
  return (edl, out) => {
    if (!resolveFile) refuse(`${label}: the captions are placed by the edit's clip geometry, and no reader of the edit's files was given.`);
    const addressed = `${out}.edit.json`;
    writeFileSync(addressed, JSON.stringify(withAddresses(edl, resolveFile)));
    const ran = spawnSync('python3', ['-I', CLIP_GEOMETRY, addressed], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (ran.status !== 0) refuse(`${label}: the edit's clip geometry could not be read: ${(ran.stderr ?? '').trim().split('\n').at(-1)}`);
    writeFileSync(out, ran.stdout);
    return JSON.parse(ran.stdout);
  };
}

const SWING_CONTACT = fileURLToPath(new URL('../../track-and-compare-movement/do-work/swing_contact.py', import.meta.url));
/** A stack's alignment: the phase (contact), the stretch [from, to] of the clip's source that holds its movement, and the pose reader's settings. */
function alignOf(align, index) {
  const label = `ops[${index}].align`;
  if (!object(align)) refuse(`${label} is needed: two movements stacked are lined up at their measured contact, never by a typed start ({at: "contact", search: [from, to], pose: {python, checkpoint, ...}}).`);
  fields(align, ['at', 'search', 'pose'], label);
  if (align.at !== 'contact') refuse(`${label}.at must be "contact" (the phase swing_contact.py reads).`);
  if (!(Array.isArray(align.search) && align.search.length === 2 && align.search.every(finite) && align.search[0] >= 0 && align.search[1] > align.search[0])) refuse(`${label}.search must be [from, to]: the seconds of the clip's file that hold its movement.`);
  fields(align.pose, ['python', 'checkpoint', 'shell', 'device', 'height', 'min_speed', 'min_arc'], `${label}.pose`);
  if (typeof align.pose.python !== 'string' || !align.pose.python || align.pose.checkpoint === undefined) refuse(`${label}.pose needs python (the interpreter with the pose model's libraries) and checkpoint (the pose model, a path or its kept row).`);
  return align;
}
/** The contact of the swing in a stretch of a video, by swing_contact.py: {contact_s, length_s, by}; refuses with the reader's words. */
function measureContact({ video, from, to, crop, pose }, label) {
  const argv = [SWING_CONTACT, '--video', video, '--from', String(from), '--to', String(to),
    '--checkpoint', typeof pose.checkpoint === 'string' ? pose.checkpoint : JSON.stringify(pose.checkpoint)];
  if (crop) argv.push('--crop', `${crop.w}:${crop.h}:${crop.x}:${crop.y}`);
  for (const key of ['shell', 'device', 'height', 'min_speed', 'min_arc']) if (pose[key] !== undefined && pose[key] !== null) argv.push(`--${key.replace('_', '-')}`, String(pose[key]));
  const ran = spawnSync(pose.python, argv, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  let answer = null;
  try { answer = JSON.parse((ran.stdout ?? '').trim().split('\n').pop()); } catch { /* refused below */ }
  if (ran.status !== 0 || !answer?.result) refuse(`${label}: its contact could not be measured (exit ${ran.status}): ${answer?.error ?? (ran.stderr ?? '').slice(-300)}`);
  return { contact_s: answer.result.contact_s, fps: answer.result.fps, length_s: secondsOfFile(video),
    by: { program: SWING_CONTACT, identity: identityOfFile(SWING_CONTACT), engine: answer.result.engine } };
}

// The edit's fields that change only through their own operations: the picture (spine), the sound (audio_graph) and the overlays.
const FIELDS_OF_THEIR_OWN_OPERATIONS = ['spine', 'audio_graph', 'video_overlays'];

// What a sound placement is for (voice, music, effect, room, or any later word): DATA the editor and the exports group by, never
// a list held here. A word in lower case, words joined by -.
function placementRole(role, index) {
  if (typeof role !== 'string' || !/^[a-z]+(-[a-z]+)*$/.test(role)) refuse(`ops[${index}].role must be one word for what the sound is (voice, music, effect, room ...), lower case.`);
  return role;
}

// ---- Narration is cut only between words -------------------------------------------------------------------------------
// Brian, Dec 9 2026, 9:12 PM CST: the v30 forehand cut ended a row at 16.47 s of its recording, inside "drags," (16.08-16.58 s), so
// it said "drag"; cutting a word must be impossible, not caught after. Every narration boundary an operation sets (a row's in and out,
// a removed range's from and to) is read against the saved words of the recording the row plays (the cutter's reader,
// assemble-a-plan-into-a-cut read-data/spans.py recording_words, over operations.words_folder): one inside a word is refused, naming
// the word, and a row whose words are not saved takes no boundary at all. A boundary can instead be given by the words themselves
// ({first, last, text}: the row's words from index first through last, which must say text), and the tool places it in the pause
// between words.
const WORD_EDGE_S = 0.01;
const SPANS_READER = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'assemble-a-plan-into-a-cut', 'read-data', 'spans.py');
const sayable = text => String(text).toLowerCase().replace(/’/g, "'").replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean).join(' ');

/** A media file's length in seconds (ffprobe's container duration), or null when it cannot be read. */
function secondsOfFile(path) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path], { encoding: 'utf8' });
  const length = Number.parseFloat(probe.stdout);
  return Number.isFinite(length) ? length : null;
}

/** Read the shared existing decoded-frame adapter; this caller retains its refusal label. */
function appendFrameGrid(file, label) {
  try { return readFrameGrid(file); }
  catch (error) { refuse(`${label}: ${error.message}`); }
}

/** A bounded append keeps the already counted, visible clip/split prefix on its existing clock. */
function appendClock(edl, label) {
  const rate = declaredFramesPerSecond(edl.encode), segments = edl.spine.segments;
  if (!rate) refuse(`${label}: appending requires the edit's declared encode.fps.`);
  if (edl.spine.transitions?.length) refuse(`${label}: append-clip does not change a transition timeline; its existing temporal owner must preserve that clock first.`);
  if (!segments.length || segments.some(span => !['clip', 'split'].includes(span.kind) || span.hidden === true || !Number.isSafeInteger(span.frames) || span.frames <= 0))
    refuse(`${label}: append-clip requires a nonempty visible clip/split timeline with an explicit positive frame count on every span; temporal transitions and uncounted spans need their existing timing owner.`);
  const clock = cutsOf(edl);
  if (!Number.isSafeInteger(clock.frames) || clock.frames <= 0) refuse(`${label}: the existing timeline has no safe total frame count.`);
  return { rate, frames: clock.frames, seconds: clock.frames / rate };
}

/** An append batch extends the end; its other operations cannot revise or cover the preserved prefix. */
function preserveAppendedPrefix(base, edl, { origin, added }) {
  const before = appendClock(base, 'append-clip'), after = appendClock(edl, 'append-clip');
  if (identityOfEntry(edl.spine.segments.slice(0, base.spine.segments.length)) !== identityOfEntry(base.spine.segments))
    refuse('An append-clip batch must keep every prior span byte-identical in its original position; correct an existing span through a separate existing correction.');
  const carried = carriedOver(base, edl, new Set(), new Set(), new Set(), { origin, added, fields: new Set() });
  for (const [index, row] of (edl.audio_graph?.narration ?? []).entries()) {
    if (index < (base.audio_graph?.narration ?? []).length) continue;
    const start = row.start, from = row.in ?? 0, to = row.out;
    if (!finite(start) || start < before.seconds - 1e-9 || !finite(from) || !finite(to) || to <= from || start + to - from > after.seconds + 1e-9)
      refuse('A sound placement added with append-clip needs an explicit in/out range wholly inside the new picture tail; the prior sound stays where it was.');
  }
  for (const row of (edl.video_overlays ?? []).slice((base.video_overlays ?? []).length)) {
    if (!finite(row.start) || row.start < before.seconds - 1e-9) refuse('An overlay added with append-clip must start after the preserved picture prefix.');
  }
  return carried;
}

/** {recording identity: [{text, start, end}]} of every <clip>.words.json in wordsFolder, read by the cutter's own reader; {} for none. */
export function savedWords(wordsFolder) {
  if (!wordsFolder) return {};
  const ran = spawnSync('python3', ['-I', SPANS_READER, 'recording-words'], { input: JSON.stringify({ words_folder: wordsFolder }), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (ran.status !== 0) refuse(`The saved words in ${wordsFolder} could not be read by ${SPANS_READER}: ${(ran.stderr || ran.stdout || '').trim().slice(-400)}`);
  return JSON.parse(ran.stdout);
}

/** Where a narration row's words are: the recording it plays ({identity, offset}: recording second = file second + offset), from the
 * row's recording ({identity, in}: the recording second its own in plays), else its file's own words; null when neither is saved. */
function wordsOfRow(row, words) {
  if (object(row.recording) && typeof row.recording.identity === 'string' && finite(row.recording.in)) {
    const list = words[row.recording.identity];
    return list ? { identity: row.recording.identity, offset: row.recording.in - (finite(row.in) ? row.in : 0), list } : null;
  }
  const list = typeof row.artifact_identity === 'string' ? words[row.artifact_identity] : undefined;
  return list ? { identity: row.artifact_identity, offset: 0, list } : null;
}

/** Refuse a boundary (a second of the row's file) that falls inside a saved word, naming the word. */
function refuseInsideAWord(said, fileSecond, label, index) {
  if (!said) refuse(`ops[${index}].${label}: operations.words_folder holds no <clip>.words.json naming it (the recording the row plays) as its source, so where its words start and end is not known; save its words there.`);
  const at = fileSecond + said.offset, word = said.list.find(w => w.start + WORD_EDGE_S < at && at < w.end - WORD_EDGE_S);
  if (word) refuse(`ops[${index}].${label} cuts the word "${String(word.text).trim()}" (${word.start}-${word.end} s of its recording, the cut at ${Math.round(at * 1000) / 1000} s): a cut lands between words. Address the words ({first, last, text}) or move ${label} into a pause.`);
}

/** The file seconds that hold the row's words first..last (indexes into the words it plays from fileIn to fileOut), cut in the pauses
 * around them: the middle of the pause before first (the row's own in for its first word) and after last (its own out for its last). */
function wordsBoundaries(said, address, fileIn, fileOut, index) {
  if (!said) refuse(`ops[${index}].words: operations.words_folder holds no <clip>.words.json naming it (the recording the row plays) as its source; save its words there.`);
  fields(address, ['first', 'last', 'text'], `ops[${index}].words`);
  const a = fileIn + said.offset, b = (finite(fileOut) ? fileOut : Infinity) + said.offset;
  const played = said.list.filter(w => w.start >= a - WORD_EDGE_S && w.end <= b + WORD_EDGE_S);
  const { first, last, text } = address;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first || last >= played.length) {
    refuse(`ops[${index}].words first and last must index the ${played.length} words the row plays (0 to ${played.length - 1}), first <= last.`);
  }
  const named = played.slice(first, last + 1).map(w => String(w.text).trim()).join(' ');
  if (typeof text !== 'string' || sayable(text) !== sayable(named)) refuse(`ops[${index}].words ${first}-${last} say "${named}", not "${text}".`);
  const before = played[first - 1], after = played[last + 1];
  return {
    from: before ? (before.end + played[first].start) / 2 - said.offset : fileIn,
    to: after ? (played[last].end + after.start) / 2 - said.offset : fileOut,
    words: named,
  };
}

const EDIT_OPERATIONS = {
  /** Append one measured, byte-pinned 1x clip after the intact existing timeline. */
  'append-clip': {
    fields: ['op', 'why', 'span', 'source', 'identity', 'in', 'out', 'muted'],
    apply(edl, op, index, context = {}) {
      const label = `ops[${index}]`, before = appendClock(edl, label);
      if (typeof op.span !== 'string' || !SPAN_ID.test(op.span) || edl.spine.segments.some(span => span.id === op.span))
        refuse(`${label}.span must be a new, unique span id.`);
      seconds(op, ['in', 'out'], index);
      if (!finite(op.in) || !finite(op.out) || op.out <= op.in) refuse(`${label}: append-clip needs an explicit positive source window in/out.`);
      if (op.muted !== undefined && typeof op.muted !== 'boolean') refuse(`${label}.muted must be true or false when explicitly requested.`);
      const media = pinnedMedia(op.source, op.identity, `${label}.source`);
      const grid = (context.measureAppendGrid ?? appendFrameGrid)(media.path, label);
      if (identityOfFile(media.path) !== media.identity) refuse(`${label}: the source bytes changed while its decoded frame grid was read.`);
      if (!object(grid) || !finite(grid.fps) || grid.fps <= 0 || !Number.isSafeInteger(grid.frames) || grid.frames <= 0 ||
          !Array.isArray(grid.timestamps_s) || grid.timestamps_s.length !== grid.frames)
        refuse(`${label}: the decoded-frame reader did not supply a complete measured source clock.`);
      if (Math.abs(grid.fps - before.rate) > 1e-9 * Math.max(grid.fps, before.rate))
        refuse(`${label}: the source's measured ${grid.fps} fps differs from the edit's ${before.rate} fps; prepare a checked clip at the edit's rate through the existing renderer first.`);
      if (!finite(grid.first_timestamp_s) || !finite(grid.container_start_s) ||
          Math.abs(grid.first_timestamp_s) > APPEND_GRID_TOLERANCE_S || Math.abs(grid.container_start_s) > APPEND_GRID_TOLERANCE_S)
        refuse(`${label}: append-clip requires a source whose decoded video and container start at zero; use the existing source-window owner to prepare a checked rebased clip.`);
      const fromFrame = op.in * grid.fps, toFrame = op.out * grid.fps;
      if (![fromFrame, toFrame].every(frame => Number.isSafeInteger(Math.round(frame)) && Math.abs(frame - Math.round(frame)) <= 1e-6))
        refuse(`${label}: in/out must lie on the measured source and output frame grid; append-clip never rounds or stretches a take.`);
      const startFrame = Math.round(fromFrame), endFrame = Math.round(toFrame), frames = endFrame - startFrame;
      if (startFrame < 0 || endFrame > grid.frames || frames <= 0) refuse(`${label}: the requested source window exceeds the ${grid.frames} decoded frames.`);
      const after = { id: op.span, kind: 'clip', source: media.path, identity: media.identity, source_identity: media.identity,
        in: op.in, out: op.out, frames, ...(op.muted !== undefined ? { muted: op.muted } : {}) };
      edl.spine.segments.push(after);
      return { target: { span: op.span, appended: true }, before: null, after,
        appended_at: { frame: before.frames, seconds: before.seconds },
        source_window: { from_frame: startFrame, to_frame: endFrame, frames, fps: grid.fps, decoded_frames: grid.frames,
          first_timestamp_s: grid.first_timestamp_s, container_start_s: grid.container_start_s,
          grid_identity: identityOfEntry(grid), reader: APPEND_FRAME_GRID, reader_identity: identityOfFile(APPEND_FRAME_GRID) } };
    },
  },
  /** Replace a narration row's audio and the words it says. */
  'replace-narration': {
    fields: ['op', 'why', 'row', 'artifact', 'artifact_identity', 'text', 'start', 'in', 'out', 'role', 'recording', 'words'],
    apply(edl, op, index, context) {
      const rows = edl.audio_graph?.narration;
      if (!Array.isArray(rows) || !Number.isSafeInteger(op.row) || op.row < 0 || op.row >= rows.length) refuse(`ops[${index}].row must be the index of an existing narration row.`);
      if (typeof op.text !== 'string' || !op.text.trim()) refuse(`ops[${index}].text must be the words the new audio says.`);
      if (op.role !== undefined) placementRole(op.role, index);
      const media = pinnedMedia(op.artifact, op.artifact_identity, `ops[${index}].artifact`, context?.held);
      seconds(op, ['start', 'in', 'out'], index);
      if (finite(op.in) && finite(op.out) && op.out <= op.in) refuse(`ops[${index}].out must come after in.`);
      if (op.words !== undefined && (op.in !== undefined || op.out !== undefined)) refuse(`ops[${index}] gives words or in/out, not both: words place in and out between words.`);
      const before = rows[op.row], after = clone(before);
      // The new file's place in its recording: the op's recording ({identity, in}: the recording second its in plays, the file's start
      // when the op gives words), else the prior
      // row's when the file is the same bytes, else the file's own saved words.
      if (op.recording !== undefined) {
        fields(op.recording, ['identity', 'in'], `ops[${index}].recording`);
        if (!IDENTITY.test(op.recording.identity ?? '') || !finite(op.recording.in)) refuse(`ops[${index}].recording must be {identity: the recording's Files identity, in: the recording second the op's in plays}.`);
      }
      const priorFile = !before.artifact_identity && context.resolveFile ? context.resolveFile(before.artifact) : null;
      const sameFile = media.identity === before.artifact_identity || (priorFile !== null && identityOfFile(priorFile) === media.identity);
      const placed = op.recording !== undefined ? { recording: op.recording, in: op.in ?? 0 }
        : sameFile && object(before.recording) ? { recording: { identity: before.recording.identity, in: before.recording.in - (finite(before.in) ? before.in : 0) }, in: 0 }
          : { artifact_identity: media.identity };
      const said = wordsOfRow(placed, context.words ?? {});
      Object.assign(after, { artifact: media.path, artifact_identity: media.identity, name: op.text, ...(op.role !== undefined ? { role: op.role } : {}) });
      // The pictures-under, trims and recording place of the old audio described the old words; they go with it unless given again.
      for (const key of ['picture_over', 'in', 'out', 'recording']) delete after[key];
      if (op.words !== undefined) {
        const cut = wordsBoundaries(said, op.words, 0, secondsOfFile(media.path) ?? undefined, index);
        after.in = Math.round(cut.from * 1e6) / 1e6;
        if (finite(cut.to)) after.out = Math.round(cut.to * 1e6) / 1e6;
      } else {
        for (const key of ['in', 'out']) if (op[key] !== undefined) refuseInsideAWord(said, op[key], key, index);
        for (const key of ['in', 'out']) if (op[key] !== undefined) after[key] = op[key];
      }
      if (op.start !== undefined) after.start = op.start;
      if (placed.recording) {
        const offset = placed.recording.in - placed.in;
        after.recording = { identity: placed.recording.identity, in: Math.round((offset + (finite(after.in) ? after.in : 0)) * 1e6) / 1e6 };
      }
      rows[op.row] = after;
      // The target is the row's index in the prior edit, so a row an earlier remove moved up is still named as itself.
      return { target: { narration: context?.origin ? context.origin[op.row] : op.row }, before, after };
    },
  },
  /**
   * Stack a clip above or below a span for a range inside it: the span becomes up to three spans, the middle a vertical split.
   * Two movements shown at once are a comparison, so the stacked clip's start is never typed: `align` names the stretch of the
   * clip's source that holds its movement, and the contact of each (the frame its hands are fastest, track-and-compare-movement
   * swing_contact.py, the reading check-a-rendered-video's comparison-sync measures the delivered cut by) is measured in the span's
   * own range and in that stretch; the clip starts where its contact lands on the span's contact frame (the owner's correction, Dec 9 2026: "the
   * bottom swing (the good one) is way ahead the contact is way earlier like it doesnt make sense").
   */
  stack: {
    fields: ['op', 'why', 'span', 'position', 'clip', 'own', 'from', 'to', 'weights', 'align'],
    apply(edl, op, index, context = {}) {
      const segments = edl.spine.segments, at = spanAt(segments, op.span, index), span = segments[at];
      if (span.kind !== 'clip' || typeof span.source !== 'string') refuse(`ops[${index}]: only a clip span can have a clip stacked on it (${op.span} is ${span.kind}).`);
      if (!['above', 'below'].includes(op.position)) refuse(`ops[${index}].position must be above or below.`);
      const cell = ['crop', 'flip', 'fit', 'grade', 'label'];
      fields(op.clip, ['source', 'identity', 'out', ...cell], `ops[${index}].clip`);
      if (op.own !== undefined) fields(op.own, cell, `ops[${index}].own`);
      const align = alignOf(op.align, index);
      const media = pinnedMedia(op.clip.source, op.clip.identity, `ops[${index}].clip.source`, context?.held);
      const rate = declaredFramesPerSecond(edl.encode), spanIn = finite(span.in) ? span.in : 0;
      const counted = Number.isInteger(span.frames) && rate ? span.frames : null;
      const length = counted ? counted / rate : finite(span.out) ? span.out - spanIn : null;
      if (!(length > 0)) refuse(`ops[${index}]: span ${op.span} has no length (frames, or in and out).`);
      if (!rate) refuse(`ops[${index}]: the edit has no encode.fps, so a contact cannot be placed on an output frame.`);
      const from = op.from ?? 0, to = op.to ?? length;
      if (!finite(from) || !finite(to) || from < 0 || to > length + 1e-9 || to <= from) refuse(`ops[${index}] from/to must be a range inside span ${op.span} (0 to ${length} s).`);
      if (op.weights !== undefined && !(Array.isArray(op.weights) && op.weights.length === 2 && op.weights.every(w => finite(w) && w > 0))) refuse(`ops[${index}].weights must be two positive numbers.`);
      // A span that counts frames is cut on frames, so the cut keeps its length to the frame.
      const frameOf = s => counted ? Math.round(s * rate) : null;
      const timeOf = (f, s) => counted ? f / rate : s;
      const fromF = frameOf(from), toF = frameOf(to), a = timeOf(fromF, from), b = timeOf(toF, to), duration = b - a;
      if (!(duration > 0)) refuse(`ops[${index}] from/to cover no frame of span ${op.span}.`);
      const ownSource = isAbsolute(span.source) ? span.source : resolve(workPlace(), span.source);
      const measure = context.measureContact ?? measureContact;
      const ownContact = measure({ video: ownSource, from: spanIn + a, to: spanIn + b, crop: op.own?.crop, pose: align.pose }, `ops[${index}] span ${op.span}`);
      const clipContact = measure({ video: media.path, from: align.search[0], to: align.search[1], crop: op.clip.crop, pose: align.pose }, `ops[${index}].clip`);
      // the span's contact frame in the split, and the clip started so its contact lands on that same frame
      const frame = Math.round((ownContact.contact_s - (spanIn + a)) * rate);
      // on the clip's own frame grid, so the renderer starts the cell on the very frame planned and the cell keeps every frame
      const clipFps = clipContact.fps ?? rate;
      const clipIn = Math.round(Math.round((clipContact.contact_s - frame / rate) * clipFps) / clipFps * 1e6) / 1e6;
      if (clipIn < 0) refuse(`ops[${index}]: the clip's contact (${clipContact.contact_s} s) is ${frame / rate} s into the split, so the clip would start before its file does; stack a range whose contact comes earlier.`);
      if (finite(clipContact.length_s) && clipIn + duration > clipContact.length_s + 1e-6) refuse(`ops[${index}]: lined up at contact the clip plays ${clipIn} to ${clipIn + duration} s, past its file's ${clipContact.length_s} s.`);
      if (finite(op.clip.out) && Math.abs(op.clip.out - clipIn - duration) > 1 / rate) refuse(`ops[${index}].clip.out ${op.clip.out} is not where the lined-up clip ends (${clipIn + duration} s).`);
      const own = { source: span.source, in: spanIn + a, out: spanIn + b, ...(op.own ?? {}) };
      const inserted = { source: media.path, identity: media.identity, in: clipIn, out: Math.round((clipIn + duration) * 1e6) / 1e6 };
      for (const key of cell) if (op.clip[key] !== undefined) inserted[key] = op.clip[key];
      const split = { id: `${span.id}:stacked`, kind: 'split', layout: 'v', duration, sources: op.position === 'above' ? [inserted, own] : [own, inserted], stacked_on: span.id,
        alignment: { at: 'contact', output_frame: frame, span: { contact_s: ownContact.contact_s }, clip: { contact_s: clipContact.contact_s, search: align.search }, by: ownContact.by } };
      if (span.muted === true) split.muted = true;
      if (op.weights) split.weights = op.weights;
      if (counted) split.frames = toF - fromF;
      const part = (suffix, f0, f1, s0, s1) => {
        const piece = clone(span);
        Object.assign(piece, { id: `${span.id}:${suffix}`, in: spanIn + timeOf(f0, s0), out: spanIn + timeOf(f1, s1) });
        if (counted) piece.frames = f1 - f0;
        if (span.reframe !== undefined) piece.reframe = reframeOfPiece(span.reframe, timeOf(f0, s0), timeOf(f1, s1));
        return piece;
      };
      const replaced = [];
      if (a > 1e-9) replaced.push(part('before', 0, fromF, 0, from));
      replaced.push(split);
      if (b < length - 1e-9) replaced.push(part('after', toF, counted, to, length));
      segments.splice(at, 1, ...replaced);
      return { target: { span: span.id }, before: span, after: replaced, aligned: split.alignment };
    },
  },
  /**
   * Re-align one cell of an existing split against another at measured contact. Only that cell's source window moves;
   * the split keeps its uniform speed and length, its other cells, and every spatial and audio decision. An optional
   * replacement source is pinned like replace-source. A held or ramped cell needs its own timing model and is refused.
   */
  'realign-split': {
    fields: ['op', 'why', 'span', 'cell', 'against', 'align', 'source', 'identity'],
    apply(edl, op, index, context = {}) {
      const label = `ops[${index}]`, segments = edl.spine.segments, at = spanAt(segments, op.span, index), before = segments[at];
      if (before.kind !== 'split' || !Array.isArray(before.sources) || before.sources.length < 2) refuse(`${label}: span ${op.span} must be an existing split with at least two cells.`);
      for (const field of ['cell', 'against']) if (!Number.isSafeInteger(op[field]) || op[field] < 0 || op[field] >= before.sources.length) refuse(`${label}.${field} must be the index of an existing split cell.`);
      if (op.cell === op.against) refuse(`${label}: cell and against must name different split cells.`);
      const align = alignOf(op.align, index), rate = declaredFramesPerSecond(edl.encode), speed = before.speed ?? 1;
      if (!rate) refuse(`${label}: the edit has no encode.fps, so a contact cannot be placed on an output frame.`);
      if (!finite(speed) || speed <= 0) refuse(`${label}: the split's uniform speed must be positive.`);
      const cells = before.sources.map((cell, n) => {
        const spec = typeof cell === 'string' ? { source: cell } : cell;
        if (!object(spec) || typeof spec.source !== 'string' || !spec.source) refuse(`${label}: split cell ${n} has no source.`);
        return spec;
      });
      if (before.still != null || cells.some(cell => Array.isArray(cell.speed_ramp) && cell.speed_ramp.length)) refuse(`${label}: a held or ramped split cannot be re-aligned by a uniform source-window shift; its timing stays unchanged.`);
      const frames = Number.isSafeInteger(before.frames) && before.frames > 0 ? before.frames
        : finite(before.duration) && before.duration > 0 ? Math.round(before.duration * rate) : null;
      if (!(frames > 0)) refuse(`${label}: split ${op.span} has no positive length in frames or duration.`);
      const windows = cells.map((cell, n) => {
        const from = cell.in ?? 0, length = cell.out === undefined ? before.duration : cell.out - from;
        if (!finite(from) || from < 0 || !finite(length) || length <= 0) refuse(`${label}: split cell ${n} has no valid source window.`);
        if (Math.round(length / speed * rate) !== frames) refuse(`${label}: split cell ${n} does not play the split's ${frames} frames at its existing ${speed}x speed.`);
        return { from, to: from + length, length };
      });
      if (op.source === undefined && op.identity !== undefined) refuse(`${label}.identity goes with source.`);
      const replacement = op.source === undefined ? null : pinnedMedia(op.source, op.identity, `${label}.source`, context?.held);
      const resolveSource = source => context.resolveFile ? context.resolveFile(source) : isAbsolute(source) ? source : resolve(workPlace(), source);
      const cell = cells[op.cell], anchor = cells[op.against], window = windows[op.cell], anchorWindow = windows[op.against];
      // At 1x the existing compositor mixes each unmuted source's own audio, independently of audio_graph. Moving even
      // one such source changes its speech/sound. Read both the old and replacement source before measuring or writing;
      // existing mute decisions stay as they are, and an unreadable probe never means that a source is silent.
      if (speed === 1 && before.muted !== true && before.silent_audio !== true) {
        const audioFiles = new Set([resolveSource(cell.source), ...(replacement ? [replacement.path] : [])]);
        for (const file of audioFiles) {
          let audible;
          try { audible = measureVideo(file).has_audio; }
          catch { refuse(`${label}.cell: its source audio could not be verified; an unmuted 1x split cannot be re-aligned without knowing whether its sound would change.`); }
          if (audible) refuse(`${label}.cell: an unmuted 1x split plays this source's audio, so re-aligning it would change the sound. Preserve the original audio through the existing full content workflow's audio_graph placements and explicitly muted or silent_audio split before requesting this correction; this operation never mutes or moves audio for you.`);
        }
      }
      const measure = context.measureContact ?? measureContact;
      const anchorContact = measure({ video: resolveSource(anchor.source), from: anchorWindow.from, to: anchorWindow.to, crop: anchor.crop, pose: align.pose }, `${label}.against`);
      const cellContact = measure({ video: replacement?.path ?? resolveSource(cell.source), from: align.search[0], to: align.search[1], crop: cell.crop, pose: align.pose }, `${label}.cell`);
      for (const [contact, from, to, name] of [[anchorContact, anchorWindow.from, anchorWindow.to, 'against'], [cellContact, align.search[0], align.search[1], 'cell']]) {
        if (!finite(contact?.contact_s) || contact.contact_s < from || contact.contact_s >= to) refuse(`${label}.${name}: the measured contact must fall inside its measured source window.`);
        if (!finite(contact.length_s) || contact.length_s <= 0 || to > contact.length_s + 1e-6) refuse(`${label}.${name}: the measured source window is not known to fit inside its file.`);
        if (!finite(contact.fps) || contact.fps <= 0) refuse(`${label}.${name}: the measured source needs its frame rate to place contact on its own frame grid.`);
      }
      // Seeking half a source frame into a plain slowed split can shorten its actual render by one output frame even when
      // its declared length is unchanged. Re-align only windows whose frame count is already defined on their source grid.
      const onGrid = (seconds, fps) => Math.abs(seconds * fps - Math.round(seconds * fps)) <= 1e-4;
      if (![anchorWindow.from, anchorWindow.to].every(time => onGrid(time, anchorContact.fps)) ||
        !onGrid(window.length, cellContact.fps) || (!replacement && ![window.from, window.to].every(time => onGrid(time, cellContact.fps))))
        refuse(`${label}: the existing source windows and preserved length must land on their source-frame grids; an off-grid seek can change the rendered frame count.`);
      const anchorFrame = Math.round((anchorContact.contact_s - anchorWindow.from) / speed * rate);
      if (anchorFrame < 0 || anchorFrame >= frames) refuse(`${label}.against: its contact falls outside the split's output frames.`);
      const desiredIn = cellContact.contact_s - anchorFrame / rate * speed;
      const sourceIn = Math.round(Math.round(desiredIn * cellContact.fps) / cellContact.fps * 1e6) / 1e6;
      const sourceOut = Math.round((sourceIn + window.length) * 1e6) / 1e6;
      if (sourceIn < 0 || sourceOut > cellContact.length_s + 1e-6) refuse(`${label}.cell: lined up at contact the cell would play ${sourceIn} to ${sourceOut} s outside its ${cellContact.length_s} s file; the split keeps its length.`);
      const cellFrame = Math.round((cellContact.contact_s - sourceIn) / speed * rate), difference = Math.abs(cellFrame - anchorFrame);
      if (cellFrame < 0 || cellFrame >= frames || difference > 1) refuse(`${label}.cell: its source-frame grid leaves contact ${difference} output frames apart at ${speed}x; the split keeps its speed, so this alignment is refused.`);
      const after = clone(before), changed = clone(cell);
      Object.assign(changed, { in: sourceIn, out: sourceOut });
      if (replacement) {
        Object.assign(changed, { source: replacement.path, identity: replacement.identity });
        if (changed.source_identity !== undefined) changed.source_identity = replacement.identity;
      }
      if (jsonDigest(changed) === jsonDigest(cell)) refuse(`${label}: split cell ${op.cell} is already aligned on the requested source-frame grid; nothing changes.`);
      after.sources[op.cell] = changed;
      after.alignment = { at: 'contact', output_frame: anchorFrame, difference_frames: difference, speed,
        cell: { index: op.cell, contact_s: cellContact.contact_s, search: align.search, source_fps: cellContact.fps, output_frame: cellFrame },
        against: { index: op.against, contact_s: anchorContact.contact_s, search: [anchorWindow.from, anchorWindow.to] },
        by: { cell: cellContact.by, against: anchorContact.by } };
      segments[at] = after;
      return { target: { span: before.id }, before, after, aligned: after.alignment };
    },
  },
  /**
   * Cut away for a range inside a span and come back, the cut keeping its length: the span becomes up to three spans
   * (`<id>:before`, `<id>:cut-away`, `<id>:after`, cut on the span's own frames). The middle shows `clip` for exactly the
   * range's frames: another file (source with its identity, and in), or, with no source, the span's own file on the span's
   * own clock (in defaults to where the range starts in it) framed anew by the clip's crop, reframe, framing and grade.
   * With `fit` (the compositor's fitted cell: {fill: 'blur', cell: [W, H], inner: {x, y, w, h}, sigma?, dim?}) the middle is
   * a one-cell split that lays the cropped picture at `inner` over a blurred copy of itself, so a picture can stay exactly
   * where it already sat on screen (one panel of a stacked comparison shown alone).
   * Narration, overlays and every other span are untouched, so the words and their times stay where they were.
   */
  'cut-away': {
    fields: ['op', 'why', 'span', 'from', 'to', 'clip'],
    apply(edl, op, index, context) {
      const segments = edl.spine.segments, at = spanAt(segments, op.span, index), span = segments[at];
      if (span.kind !== 'clip' || typeof span.source !== 'string') refuse(`ops[${index}]: only a clip span can cut away (${op.span} is ${span.kind}).`);
      const look = ['crop', 'reframe', 'framing', 'grade', 'flip', 'fit'];
      // How another file's recording was encoded (recording-colour facts), so its grade reads it as the cut's other spans of it are read.
      const colour = ['transfer', 'gamut', 'matrix', 'range', 'bits'];
      fields(op.clip, ['source', 'identity', 'in', ...look, ...colour], `ops[${index}].clip`);
      for (const key of colour) if (op.clip[key] !== undefined && !(key === 'bits' ? Number.isInteger(op.clip[key]) : typeof op.clip[key] === 'string')) refuse(`ops[${index}].clip.${key} must be ${key === 'bits' ? 'a whole number' : 'a word'}.`);
      for (const key of look) if (op.clip[key] !== undefined && !['grade', 'flip'].includes(key) && !object(op.clip[key])) refuse(`ops[${index}].clip.${key} must be an object.`);
      if (op.clip.grade !== undefined && typeof op.clip.grade !== 'string') refuse(`ops[${index}].clip.grade must be a filter string.`);
      if (op.clip.flip !== undefined && !['h', 'v', 'hv'].includes(op.clip.flip)) refuse(`ops[${index}].clip.flip must be h, v or hv.`);
      if (op.clip.fit !== undefined && op.clip.reframe !== undefined) refuse(`ops[${index}].clip gives fit or reframe, not both: a fitted cell places its own picture.`);
      const own = op.clip.source === undefined;
      if (own && op.clip.identity !== undefined) refuse(`ops[${index}].clip.identity goes with clip.source.`);
      if (own && !look.some(key => op.clip[key] !== undefined)) refuse(`ops[${index}].clip shows the span's own picture unchanged; give a source or a new crop, reframe, framing or grade.`);
      const media = own ? null : pinnedMedia(op.clip.source, op.clip.identity, `ops[${index}].clip.source`, context?.held);
      seconds(op, ['from', 'to'], index);
      seconds(op.clip, ['in'], index);
      const rate = declaredFramesPerSecond(edl.encode), spanIn = finite(span.in) ? span.in : 0;
      const counted = Number.isInteger(span.frames) && rate ? span.frames : null;
      const length = lengthOfSpan(span, rate);
      if (!(length > 0)) refuse(`ops[${index}]: span ${op.span} has no length (frames, or in and out).`);
      const from = op.from ?? 0, to = op.to ?? length;
      if (to > length + 1e-9 || to <= from) refuse(`ops[${index}] from/to must be a range inside span ${op.span} (0 to ${length} s).`);
      if (from <= 1e-9 && to >= length - 1e-9) refuse(`ops[${index}] cuts away for the whole of span ${op.span}; use replace-source or change-framing.`);
      const frameOf = s => counted ? Math.round(s * rate) : null;
      const timeOf = (f, s) => counted ? f / rate : s;
      const fromF = frameOf(from), toF = frameOf(to), a = timeOf(fromF, from), b = timeOf(toF, to), duration = b - a;
      if (!(duration > 0)) refuse(`ops[${index}] from/to cover no frame of span ${op.span}.`);
      if (!own && !finite(op.clip.in)) refuse(`ops[${index}].clip.in must be the source second the cut-away starts at.`);
      const start = finite(op.clip.in) ? op.clip.in : spanIn + a;
      const source = own ? span.source : media.path;
      let away;
      if (op.clip.fit !== undefined) {
        // A fitted cell: one source of a split, which the compositor draws full frame (its cell is the whole canvas).
        const cell = { source, ...(media ? { identity: media.identity } : {}), in: start, out: start + duration };
        for (const key of ['crop', 'flip', 'fit', 'grade']) if (op.clip[key] !== undefined) cell[key] = op.clip[key];
        away = { id: `${span.id}:cut-away`, kind: 'split', layout: 'v', duration, sources: [cell], ...(span.muted === true ? { muted: true } : {}) };
        if (op.clip.framing !== undefined) away.framing = op.clip.framing;
      } else {
        // The span's own file keeps the span's own fields (its look, bits, colour facts) under the new framing; another file starts bare.
        away = own ? clone(span) : { kind: 'clip', ...(span.muted === true ? { muted: true } : {}) };
        Object.assign(away, { id: `${span.id}:cut-away`, source, in: start, out: start + duration });
        if (media) away.source_identity = media.identity;
        if (own && op.clip.reframe === undefined && span.reframe !== undefined) away.reframe = reframeOfPiece(span.reframe, a, b);
        for (const key of [...look, ...colour]) if (op.clip[key] !== undefined) away[key] = op.clip[key];
      }
      if (counted) away.frames = toF - fromF; else delete away.frames;
      const part = (suffix, f0, f1, s0, s1) => {
        const piece = clone(span);
        Object.assign(piece, { id: `${span.id}:${suffix}`, in: spanIn + timeOf(f0, s0), out: spanIn + timeOf(f1, s1) });
        if (counted) piece.frames = f1 - f0;
        if (span.reframe !== undefined) piece.reframe = reframeOfPiece(span.reframe, timeOf(f0, s0), timeOf(f1, s1));
        return piece;
      };
      const replaced = [];
      if (a > 1e-9) replaced.push(part('before', 0, fromF, 0, from));
      replaced.push(away);
      if (b < length - 1e-9) replaced.push(part('after', toF, counted, to, length));
      segments.splice(at, 1, ...replaced);
      return { target: { span: span.id }, before: span, after: replaced };
    },
  },
  /** Show a different recording in a span: its source file and, when given, its in and out. */
  'replace-source': {
    fields: ['op', 'why', 'span', 'source', 'identity', 'in', 'out'],
    apply(edl, op, index, context) {
      const segments = edl.spine.segments, at = spanAt(segments, op.span, index), before = segments[at];
      if (typeof before.source !== 'string') refuse(`ops[${index}]: span ${op.span} has no source to replace.`);
      const media = pinnedMedia(op.source, op.identity, `ops[${index}].source`, context?.held);
      seconds(op, ['in', 'out'], index);
      const after = clone(before);
      Object.assign(after, { source: media.path, source_identity: media.identity });
      if (after.identity !== undefined) after.identity = media.identity;
      for (const key of ['in', 'out']) if (op[key] !== undefined) after[key] = op[key];
      if (finite(after.in) && finite(after.out) && after.out <= after.in) refuse(`ops[${index}].out must come after in.`);
      const rate = declaredFramesPerSecond(edl.encode);
      if (Number.isInteger(before.frames) && rate && finite(after.in) && finite(after.out) && Math.round((after.out - after.in) * rate) !== before.frames)
        refuse(`ops[${index}]: span ${op.span} keeps its ${before.frames} frames; the new in and out play ${Math.round((after.out - after.in) * rate)}.`);
      segments[at] = after;
      return { target: { span: before.id }, before, after };
    },
  },
  /** Change how a span is framed: its framing record and, when given, the compositor's reframe and crop for it. */
  'change-framing': {
    fields: ['op', 'why', 'span', 'framing', 'reframe', 'crop'],
    apply(edl, op, index) {
      const segments = edl.spine.segments, at = spanAt(segments, op.span, index), before = segments[at], after = clone(before);
      for (const key of ['framing', 'reframe', 'crop']) {
        if (op[key] === undefined) continue;
        if (op[key] !== null && !object(op[key])) refuse(`ops[${index}].${key} must be an object, or null to remove it.`);
        if (op[key] === null) delete after[key]; else after[key] = op[key];
      }
      if (JSON.stringify(after) === JSON.stringify(before)) refuse(`ops[${index}] changes nothing in span ${op.span}.`);
      segments[at] = after;
      return { target: { span: before.id }, before, after };
    },
  },
  /**
   * Change how a span is graded: its `grade`, the ffmpeg filter chain the compositor runs on its picture after its recording's
   * colour facts are read; with `cell`, the grade of that cell of a split. `grade` is the whole chain the span is to have, so the
   * cut's own LUTs stay named in it and an adjustment is laid after them; null removes it. Every other field stays the same bytes.
   * Why (Dec 11 2026): two opening spans of the Ethos forehand short measured skin hue 42.46 and 42.18 against the format's
   * 45.7-65.7 (required check picture-exposure-and-colour), and no operation could set a span's grade (change-framing refused it).
   */
  'change-grade': {
    fields: ['op', 'why', 'span', 'cell', 'grade'],
    apply(edl, op, index) {
      const segments = edl.spine.segments, at = spanAt(segments, op.span, index), before = segments[at], after = clone(before);
      if (op.grade !== null && !(typeof op.grade === 'string' && op.grade.trim())) refuse(`ops[${index}].grade must be the filter chain the span is to have, or null to remove it.`);
      let graded = after;
      if (op.cell !== undefined) {
        if (before.kind !== 'split' || !Array.isArray(before.sources)) refuse(`ops[${index}].cell names a cell of a split; span ${op.span} is ${before.kind}.`);
        if (!Number.isSafeInteger(op.cell) || op.cell < 0 || op.cell >= before.sources.length) refuse(`ops[${index}].cell must be a cell of span ${op.span} (0 to ${before.sources.length - 1}).`);
        if (typeof after.sources[op.cell] === 'string') after.sources[op.cell] = { source: after.sources[op.cell] };
        graded = after.sources[op.cell];
      } else if (before.kind === 'split') refuse(`ops[${index}]: span ${op.span} is a split; name the cell whose grade changes.`);
      const grade = op.grade === null ? undefined : op.grade.trim();
      if (graded.grade === grade) refuse(`ops[${index}] changes nothing in the grade of span ${op.span}.`);
      if (grade === undefined) delete graded.grade; else graded.grade = grade;
      segments[at] = after;
      return { target: { span: before.id }, before, after };
    },
  },
  /** Replace one overlay entry's file: a given file by its identity, or a caption overlay drawn again by the installed overlay renderer. */
  /**
   * Remove a span, or a range inside it, from the cut. Narration rows that start in the removed time go with it when the op
   * names them (narration: their indexes as the edit stands at this op); a row starting there that the op does not name is
   * refused. Every row that starts after the removed time starts that much earlier (reported as shifted). Overlays are not
   * moved: a caption overlay that spans the cut is replaced (replace-overlay) or covered for the changed parts (add-overlay).
   */
  remove: {
    fields: ['op', 'why', 'span', 'from', 'to', 'narration'],
    apply(edl, op, index, context) {
      const segments = edl.spine.segments, at = spanAt(segments, op.span, index), span = segments[at];
      const rate = declaredFramesPerSecond(edl.encode), spanIn = finite(span.in) ? span.in : 0;
      const counted = Number.isInteger(span.frames) && rate ? span.frames : null;
      const length = lengthOfSpan(span, rate);
      if (!(length > 0)) refuse(`ops[${index}]: span ${op.span} has no length (frames, duration, or in and out).`);
      seconds(op, ['from', 'to'], index);
      const from = op.from ?? 0, to = op.to ?? length;
      if (to > length + 1e-9 || to <= from) refuse(`ops[${index}] from/to must be a range inside span ${op.span} (0 to ${length} s).`);
      const frameOf = s => counted ? Math.round(s * rate) : null;
      const timeOf = (f, s) => counted ? f / rate : s;
      const fromF = frameOf(from), toF = frameOf(to), a = timeOf(fromF, from), b = timeOf(toF, to), removed = b - a;
      if (!(removed > 0)) refuse(`ops[${index}] from/to cover no frame of span ${op.span}.`);
      const spanStart = segments.slice(0, at).filter(segment => segment.hidden !== true).reduce((sum, segment) => sum + lengthOfSpan(segment, rate), 0);
      const cutFrom = spanStart + a, cutTo = spanStart + b, eps = rate ? 0.5 / rate : 1e-6;
      const rows = edl.audio_graph?.narration ?? [];
      const named = op.narration ?? [];
      if (!Array.isArray(named) || new Set(named).size !== named.length || named.some(k => !Number.isSafeInteger(k) || k < 0 || k >= rows.length))
        refuse(`ops[${index}].narration must list distinct indexes of existing narration rows.`);
      const startOf = row => finite(row.start) ? row.start : 0;
      const inside = row => startOf(row) >= cutFrom - eps && startOf(row) < cutTo - eps;
      for (const k of named) if (!inside(rows[k])) refuse(`ops[${index}].narration names row ${k}, which starts at ${startOf(rows[k])} s, outside the removed ${cutFrom}-${cutTo} s.`);
      const stray = rows.flatMap((row, k) => inside(row) && !named.includes(k) ? [k] : []);
      if (stray.length) refuse(`ops[${index}] removes ${cutFrom}-${cutTo} s, where narration row(s) ${stray.join(', ')} start; name them in narration to remove them with it.`);
      const shifted = [], kept = [];
      rows.forEach((row, k) => {
        if (named.includes(k)) return;
        if (startOf(row) >= cutTo - eps) {
          const after = clone(row);
          after.start = Math.round((startOf(row) - removed) * 1e6) / 1e6;
          shifted.push({ row: context.origin[k], before: row, after });
          kept.push(after);
        } else kept.push(row);
      });
      const removedRows = named.map(k => ({ row: context.origin[k], before: rows[k] }));
      if (edl.audio_graph?.narration) edl.audio_graph.narration = kept;
      context.origin.splice(0, context.origin.length, ...context.origin.filter((_, k) => !named.includes(k)));
      const part = (suffix, f0, f1, s0, s1) => {
        const piece = clone(span);
        Object.assign(piece, { id: `${span.id}:${suffix}`, in: spanIn + timeOf(f0, s0), out: spanIn + timeOf(f1, s1) });
        if (counted) piece.frames = f1 - f0;
        if (span.reframe !== undefined) piece.reframe = reframeOfPiece(span.reframe, timeOf(f0, s0), timeOf(f1, s1));
        else if (finite(span.duration)) piece.duration = timeOf(f1, s1) - timeOf(f0, s0);
        return piece;
      };
      const replaced = [];
      if (a > 1e-9) replaced.push(part('before', 0, fromF, 0, from));
      if (b < length - 1e-9) replaced.push(part('after', toF, counted, to, length));
      segments.splice(at, 1, ...replaced);
      return { target: { span: span.id, narration_removed: removedRows.map(r => r.row), narration_shifted: shifted.map(r => r.row) },
        before: span, after: replaced, removed_seconds: Math.round(removed * 1e6) / 1e6, removed_narration: removedRows, shifted };
    },
  },
  /**
   * Put one new clip span into the cut before span `before` (at the end when before is not given): a part the cut never had,
   * such as a hook in front of the recorded footage. The clip is the before span's own picture from clip.in to clip.out (its
   * look kept) or another file by its identity. It plays muted unless clip.muted is false, so a line laid over it (add-placement)
   * never talks over the person's recorded words. Every narration row that starts at or after the insertion point starts that
   * much later (reported as shifted); overlays are not moved, as a remove does not move them: a caption or a mark that should
   * follow is replaced (replace-overlay) or added for the new part (add-overlay). The part it changes is "span new".
   */
  'insert-span': {
    fields: ['op', 'why', 'before', 'id', 'clip'],
    apply(edl, op, index, context) {
      const segments = edl.spine.segments, rate = declaredFramesPerSecond(edl.encode);
      const at = op.before === undefined ? segments.length : spanAt(segments, op.before, index);
      if (typeof op.id !== 'string' || !/^[a-z0-9][a-z0-9:_-]{0,80}$/.test(op.id)) refuse(`ops[${index}].id must name the new span (lower-case letters, digits, - _ :).`);
      if (segments.some(segment => segment.id === op.id)) refuse(`ops[${index}].id ${op.id} already names a span of the cut.`);
      const look = ['crop', 'reframe', 'framing', 'grade', 'flip'];
      fields(op.clip, ['source', 'identity', 'in', 'out', 'muted', ...look], `ops[${index}].clip`);
      for (const key of look) if (op.clip[key] !== undefined && !['grade', 'flip'].includes(key) && !object(op.clip[key])) refuse(`ops[${index}].clip.${key} must be an object.`);
      if (op.clip.grade !== undefined && typeof op.clip.grade !== 'string') refuse(`ops[${index}].clip.grade must be a filter string.`);
      if (op.clip.flip !== undefined && !['h', 'v', 'hv'].includes(op.clip.flip)) refuse(`ops[${index}].clip.flip must be h, v or hv.`);
      if (op.clip.muted !== undefined && typeof op.clip.muted !== 'boolean') refuse(`ops[${index}].clip.muted must be true or false.`);
      seconds(op.clip, ['in', 'out'], index);
      if (!finite(op.clip.in) || !finite(op.clip.out) || op.clip.out <= op.clip.in) refuse(`ops[${index}].clip needs in and out, the source seconds it plays, out after in.`);
      const own = op.clip.source === undefined;
      if (own && op.clip.identity !== undefined) refuse(`ops[${index}].clip.identity goes with clip.source.`);
      const neighbour = segments[at] ?? segments[at - 1];
      if (own && (!neighbour || neighbour.kind !== 'clip' || typeof neighbour.source !== 'string')) refuse(`ops[${index}]: the clip names no source, and span ${op.before ?? '(the last)'} is not a clip span whose picture it could play.`);
      const media = own ? null : pinnedMedia(op.clip.source, op.clip.identity, `ops[${index}].clip.source`, context?.held);
      // The span's own file keeps its own fields (its look, bits, colour facts); another file starts bare.
      const span = own ? clone(neighbour) : { kind: 'clip' };
      for (const key of ['frames', 'duration', 'hidden']) delete span[key];
      Object.assign(span, { id: op.id, source: own ? neighbour.source : media.path, in: op.clip.in, out: op.clip.out });
      if (media) span.source_identity = media.identity;
      for (const key of look) if (op.clip[key] !== undefined) span[key] = op.clip[key];
      if (op.clip.muted === false) delete span.muted; else span.muted = true;
      const frames = rate ? Math.round((op.clip.out - op.clip.in) * rate) : null;
      if (rate && !(frames > 0)) refuse(`ops[${index}].clip in/out cover no frame.`);
      if (rate) span.frames = frames;
      const inserted = rate ? frames / rate : op.clip.out - op.clip.in;
      const insertAt = segments.slice(0, at).filter(segment => segment.hidden !== true).reduce((sum, segment) => sum + lengthOfSpan(segment, rate), 0);
      const eps = rate ? 0.5 / rate : 1e-6, rows = edl.audio_graph?.narration ?? [], shifted = [];
      const startOf = row => finite(row.start) ? row.start : 0;
      rows.forEach((row, k) => {
        if (startOf(row) < insertAt - eps) return;
        const before = row, after = clone(row);
        after.start = Math.round((startOf(row) + inserted) * 1e6) / 1e6;
        rows[k] = after;
        shifted.push({ row: context.origin[k], before, after });
      });
      segments.splice(at, 0, span);
      return { target: { span: span.id, span_added: true, narration_shifted: shifted.map(r => r.row) },
        before: null, after: span, inserted_seconds: Math.round(inserted * 1e6) / 1e6, at_seconds: Math.round(insertAt * 1e6) / 1e6, shifted };
    },
  },
  /** Take one narration row out of the cut (its index as the edit stands at this op); the picture and every other row stay. */
  'remove-narration': {
    fields: ['op', 'why', 'row'],
    apply(edl, op, index, context) {
      const rows = edl.audio_graph?.narration;
      if (!Array.isArray(rows) || !Number.isSafeInteger(op.row) || op.row < 0 || op.row >= rows.length) refuse(`ops[${index}].row must be the index of an existing narration row.`);
      const before = rows[op.row], prior = context.origin[op.row];
      rows.splice(op.row, 1);
      context.origin.splice(op.row, 1);
      return { target: { narration_removed: [prior] }, before, after: null };
    },
  },
  /**
   * Lay one more sound placement over the cut: a file by its identity, what it is for (role: voice, music, effect, room ...),
   * where it starts in the cut, and the part of the file it plays (in, out). Music and sound effects are placements of their own,
   * never mixed into another placement or file. Every row already there stays the same bytes.
   */
  'add-placement': {
    fields: ['op', 'why', 'role', 'artifact', 'artifact_identity', 'text', 'start', 'in', 'out', 'volume', 'duck', 'fade_in', 'fade_out'],
    apply(edl, op, index, context) {
      const role = placementRole(op.role, index);
      const media = pinnedMedia(op.artifact, op.artifact_identity, `ops[${index}].artifact`, context?.held);
      seconds(op, ['start', 'in', 'out', 'fade_in', 'fade_out'], index);
      if (!finite(op.start)) refuse(`ops[${index}].start must be the cut second the placement starts at.`);
      if (finite(op.in) && finite(op.out) && op.out <= op.in) refuse(`ops[${index}].out must come after in.`);
      if (op.text !== undefined && (typeof op.text !== 'string' || !op.text.trim())) refuse(`ops[${index}].text must be the words the placement says, when it says any.`);
      if (op.volume !== undefined && !(finite(op.volume) && op.volume >= 0)) refuse(`ops[${index}].volume must be a number of 0 or more.`);
      if (op.duck !== undefined && typeof op.duck !== 'boolean') refuse(`ops[${index}].duck must be true or false.`);
      if (!edl.audio_graph) edl.audio_graph = {};
      if (!Array.isArray(edl.audio_graph.narration)) edl.audio_graph.narration = [];
      const after = { artifact: media.path, artifact_identity: media.identity, role, start: op.start };
      for (const key of ['in', 'out', 'volume', 'duck', 'fade_in', 'fade_out']) if (op[key] !== undefined) after[key] = op[key];
      if (op.text !== undefined) after.name = op.text;
      edl.audio_graph.narration.push(after);
      context.origin.push(null);
      return { target: { narration_added: edl.audio_graph.narration.length - 1 }, before: null, after };
    },
  },
  /**
   * Take a range of cut seconds (from, to) out of one narration row, inside the time it plays: a range at its start or end trims
   * it, a range inside it splits it into two rows of the same file, the second starting at `to` where the file had reached it.
   * A breath or a sound between two words goes this way; the picture and every other row stay.
   */
  'remove-narration-range': {
    fields: ['op', 'why', 'row', 'from', 'to', 'words'],
    apply(edl, op, index, context) {
      const rows = edl.audio_graph?.narration;
      if (!Array.isArray(rows) || !Number.isSafeInteger(op.row) || op.row < 0 || op.row >= rows.length) refuse(`ops[${index}].row must be the index of an existing narration row.`);
      seconds(op, ['from', 'to'], index);
      const before = rows[op.row], start = finite(before.start) ? before.start : 0, inAt = finite(before.in) ? before.in : 0;
      if (!finite(before.out)) refuse(`ops[${index}]: narration row ${op.row} names no out, so the time it plays is not known; give it one with replace-narration first.`);
      const end = start + before.out - inAt, said = wordsOfRow(before, context.words ?? {});
      if (op.words !== undefined) {
        if (op.from !== undefined || op.to !== undefined) refuse(`ops[${index}] gives words or from/to, not both: words place the range between words.`);
        const cut = wordsBoundaries(said, op.words, inAt, before.out, index);
        op = { ...op, from: start + cut.from - inAt, to: start + cut.to - inAt };
      } else {
        for (const key of ['from', 'to']) if (finite(op[key])) refuseInsideAWord(said, inAt + (op[key] - start), key, index);
      }
      if (!finite(op.from) || !finite(op.to) || op.from < start - 1e-9 || op.to > end + 1e-9 || op.to <= op.from) refuse(`ops[${index}] from/to must be a range inside the ${start}-${end} s narration row ${op.row} plays.`);
      if (op.from <= start + 1e-9 && op.to >= end - 1e-9) refuse(`ops[${index}] covers all of narration row ${op.row}; remove it with remove-narration.`);
      const head = clone(before), tail = clone(before);
      const micro = s => Math.round(s * 1e6) / 1e6;
      head.out = micro(inAt + (op.from - start));
      Object.assign(tail, { start: op.to, in: micro(inAt + (op.to - start)) });
      // the recording second a row's own in plays moves with that in
      if (object(tail.recording) && finite(tail.recording.in)) tail.recording.in = micro(tail.recording.in + (tail.in - inAt));
      const kept = op.from <= start + 1e-9 ? [tail] : op.to >= end - 1e-9 ? [head] : [head, tail];
      rows.splice(op.row, 1, ...kept);
      if (kept.length === 2) context.origin.splice(op.row + 1, 0, null);
      return { target: { narration: context.origin[op.row] }, before, after: kept };
    },
  },
  /** Add one overlay entry (a file by its identity, or captions drawn by the installed renderer) from start, to end when given, over part of the cut. */
  'add-overlay': {
    fields: ['op', 'why', 'artifact', 'artifact_identity', 'start', 'end', 'captions'],
    apply(edl, op, index, context) {
      if ((op.captions === undefined) === (op.artifact === undefined)) refuse(`ops[${index}] gives either artifact (with artifact_identity) or captions, one of them.`);
      if (!finite(op.start) || op.start < 0) refuse(`ops[${index}].start must be the cut second the overlay starts at.`);
      const length = timelineOfEdit(edl).length_s;
      if (finite(length) && op.start >= length) refuse(`ops[${index}].start ${op.start} s is at or after the end of the cut (${length} s).`);
      seconds(op, ['end'], index);
      shownFor(op.start, op.end, index);
      let source = null, drawn = null;
      if (op.captions !== undefined) {
        if (op.artifact_identity !== undefined) refuse(`ops[${index}].artifact_identity goes with artifact, not captions.`);
        drawn = drawCaptions(edl, op.captions, index, context, { start: op.start, end: op.end });
        source = drawn.overlay;
      } else source = pinnedMedia(op.artifact, op.artifact_identity, `ops[${index}].artifact`);
      if (!Array.isArray(edl.video_overlays)) edl.video_overlays = [];
      const after = { source_path: source.path, start: op.start, ...(op.end !== undefined ? { end: op.end } : {}) };
      edl.video_overlays.push(after);
      context.overlayOrigin?.push(null);
      return { target: { overlay: edl.video_overlays.length - 1, added: true }, before: null, after, overlay_identity: { before: null, after: source.identity }, ...(drawn ? { captions: drawn.receipt } : {}) };
    },
  },
  'replace-overlay': {
    fields: ['op', 'why', 'overlay', 'was_identity', 'artifact', 'artifact_identity', 'start', 'end', 'captions'],
    apply(edl, op, index, context) {
      const rows = edl.video_overlays;
      if (!Array.isArray(rows)) refuse(`ops[${index}]: this edit has no video_overlays.`);
      const at = overlayAt(rows, op.overlay, index), before = rows[at];
      if (op.was_identity !== undefined) overlayFileIs(before, op, index, context);
      if ((op.captions === undefined) === (op.artifact === undefined)) refuse(`ops[${index}] gives either artifact (with artifact_identity) or captions, one of them.`);
      seconds(op, ['start', 'end'], index);
      // The entry it leaves is shown: it ends after it starts (Dec 17 2026: an entry left at start 20.833333, end 18.5 was never shown)
      const start = op.start ?? before.start ?? 0, end = op.end ?? before.end;
      shownFor(start, end, index);
      let source = null, drawn = null;
      if (op.captions !== undefined) {
        if (op.artifact_identity !== undefined) refuse(`ops[${index}].artifact_identity goes with artifact, not captions.`);
        // The layer is drawn for where it sits on the cut: from the start given (else the entry's), to the end given (else the entry's).
        drawn = drawCaptions(edl, op.captions, index, context, { start, end });
        source = drawn.overlay;
      } else source = pinnedMedia(op.artifact, op.artifact_identity, `ops[${index}].artifact`);
      const after = clone(before);
      after.source_path = source.path;
      if (op.start !== undefined) after.start = op.start;
      if (op.end !== undefined) after.end = op.end;
      if (same(after, before)) refuse(`ops[${index}] changes nothing in overlay ${op.overlay}.`);
      rows[at] = after;
      return { target: { overlay: priorOverlay(context, at) }, before, after, overlay_identity: { before: op.was_identity ?? null, after: source.identity }, ...(drawn ? { captions: drawn.receipt } : {}) };
    },
  },
  /**
   * Take one entry out of video_overlays, named by its index (or id), with was_identity: the Files identity of the file it plays, so
   * only that layer can go. Every other overlay stays the same bytes. Why (Dec 17 2026): with no operation that removes an overlay,
   * the retired white-pill captions of a short were hidden by a replace-overlay that started them past their own
   * end (20.833333 s to 18.5 s), an entry that is never shown and that every check reading the caption layer then failed on.
   */
  'remove-overlay': {
    fields: ['op', 'why', 'overlay', 'was_identity'],
    apply(edl, op, index, context) {
      const rows = edl.video_overlays;
      if (!Array.isArray(rows)) refuse(`ops[${index}]: this edit has no video_overlays.`);
      const at = overlayAt(rows, op.overlay, index), before = rows[at];
      if (op.was_identity === undefined) refuse(`ops[${index}] needs was_identity: the Files identity of the overlay file it takes out.`);
      overlayFileIs(before, op, index, context);
      if (context.overlayOrigin?.[at] === null) refuse(`ops[${index}]: overlay ${op.overlay} was added by this batch; leave its add-overlay out instead.`);
      const prior = priorOverlay(context, at);
      rows.splice(at, 1);
      context.overlayOrigin?.splice(at, 1);
      return { target: { overlay: prior, removed: true }, before, after: null, overlay_identity: { before: op.was_identity, after: null } };
    },
  },
  /**
   * Set one top-level field of the edit to a value (null removes it): any field the edit's readers take, such as safe_zone, the
   * rectangle media-composition's safe-zone.mjs holds text and graphics inside. The picture, sound and overlay lists change
   * only through their own operations. The value is read by the field's own reader when the revision renders (a safe_zone that
   * is not a rectangle inside its frame refuses there), so this operation holds no copy of any field's shape.
   */
  'set-edit-field': {
    fields: ['op', 'why', 'field', 'value'],
    apply(edl, op, index) {
      if (typeof op.field !== 'string' || !/^[a-z][a-z0-9_]*$/.test(op.field)) refuse(`ops[${index}].field must name one top-level field of the edit (lower case words joined by _).`);
      if (FIELDS_OF_THEIR_OWN_OPERATIONS.includes(op.field)) refuse(`ops[${index}]: the edit's ${op.field} changes only through its own operations (${EDIT_OPERATION_KINDS.filter(kind => kind !== 'set-edit-field').join(', ')}).`);
      if (op.value === undefined) refuse(`ops[${index}] needs value: the field's new value, or null to remove it.`);
      const had = Object.hasOwn(edl, op.field), before = had ? clone(edl[op.field]) : null;
      if (op.value === null ? !had : had && same(edl[op.field], op.value)) refuse(`ops[${index}] changes nothing in the edit's ${op.field}.`);
      if (op.value === null) delete edl[op.field]; else edl[op.field] = clone(op.value);
      return { target: { field: op.field }, before, after: op.value };
    },
  },
  /**
   * Put a part back as an earlier approved version of the cut holds it: `from` pins that version's edit ({edl, edl_identity,
   * version}); `rows` are narration row indices in it, laid again unchanged except their start, carried from the span each started in
   * there to the same span here (a row whose span this edit no longer has, or that started after that cut's end and so was never
   * heard, is refused); or `span` is a span id both edits hold with the same frames, laid again as that version holds it. A restore
   * only undoes a change the person never asked for (grade_rule:an-approved-part-changes-only-when-the-persons-words-ask-for-it:
   * a part not asked to change keeps its last approved picture and sound), so it needs no cite of the person's words. Why (Dec 10
   * 2026, 1:14 AM CST): v32 dropped the room over 26.08-27.12 s unasked, and the cite lock refused putting it back.
   */
  restore: {
    fields: ['op', 'why', 'from', 'rows', 'span'],
    apply(edl, op, index, context) {
      fields(op.from, ['edl', 'edl_identity', 'version'], `ops[${index}].from`);
      if (!IDENTITY.test(op.from.version ?? '')) refuse(`ops[${index}].from.version must be the id of the approved version the part is put back from.`);
      const approved = pinnedMedia(op.from.edl, op.from.edl_identity, `ops[${index}].from.edl`);
      const was = JSON.parse(readFileSync(approved.path, 'utf8'));
      if ((op.rows === undefined) === (op.span === undefined)) refuse(`ops[${index}] restores either rows (narration rows of the approved edit) or span, one of them.`);
      if (op.span !== undefined) {
        const at = spanAt(edl.spine.segments, op.span, index), now = edl.spine.segments[at];
        const then = (was.spine?.segments ?? []).filter(segment => segment.id === op.span);
        if (then.length !== 1) refuse(`ops[${index}]: the approved edit ${op.from.version} has no single span ${op.span} to put back.`);
        if (then[0].frames !== now.frames) refuse(`ops[${index}]: span ${op.span} is ${now.frames} frames here and ${then[0].frames} in ${op.from.version}; laying it back would move every later part.`);
        if (same(then[0], now)) refuse(`ops[${index}]: span ${op.span} is already as ${op.from.version} holds it.`);
        edl.spine.segments[at] = clone(then[0]);
        return { target: { span: op.span }, before: now, after: then[0], restored_from: { version: op.from.version, edl_identity: approved.identity } };
      }
      const rows = was.audio_graph?.narration ?? [];
      if (!Array.isArray(op.rows) || !op.rows.length || op.rows.some(row => !Number.isSafeInteger(row) || row < 0 || row >= rows.length) || new Set(op.rows).size !== op.rows.length) {
        refuse(`ops[${index}].rows must list distinct narration rows of ${op.from.version} (0 to ${rows.length - 1}).`);
      }
      const thenLine = timelineOfEdit(was), nowLine = timelineOfEdit(edl);
      if (!edl.audio_graph) edl.audio_graph = {};
      if (!Array.isArray(edl.audio_graph.narration)) edl.audio_graph.narration = [];
      const laid = op.rows.map(k => {
        const row = rows[k], start = finite(row.start) ? row.start : 0;
        if (start >= thenLine.length_s) refuse(`ops[${index}]: row ${k} of ${op.from.version} starts at ${start} s, after that cut's ${thenLine.length_s} s end, so it was never heard; there is nothing to put back.`);
        const span = thenLine.segments.find(segment => start >= segment.start - 1e-9 && start < segment.start + segment.dur);
        const here = nowLine.segments.find(segment => segment.span === span.span);
        if (!here) refuse(`ops[${index}]: row ${k} of ${op.from.version} starts in span ${span.span}, which this edit no longer has, so where it belongs is not known.`);
        const after = { ...clone(row), start: Math.round((here.start + start - span.start) * 1e6) / 1e6 };
        if ((edl.audio_graph.narration).some(existing => same(existing, after))) refuse(`ops[${index}]: row ${k} of ${op.from.version} is already in this edit.`);
        edl.audio_graph.narration.push(after);
        context.origin.push(null);
        return { row: k, span: span.span, start: { then: start, now: after.start } };
      });
      return { target: { narration_added: edl.audio_graph.narration.length - 1, added_rows: laid.length }, before: null, after: laid,
        restored_from: { version: op.from.version, edl_identity: approved.identity } };
    },
  },
};
export const EDIT_OPERATION_KINDS = Object.keys(EDIT_OPERATIONS);

// ---- Which part each operation changes, and whether the person's own words asked for that part ----------------------------
// An approved part of a cut changes only when the person's own words ask for that part (grade_rule:an-approved-part-changes-only-
// when-the-persons-words-ask-for-it; Brian, Dec 9 2026, 9:10 PM CST: "the structure that locks shit in, that locks it so that y'all
// don't go fucking something up that was fine"). Known bad: v30 of the Ethos forehand short laid a cut-away on span 02, the approved
// Federer comparison, because a lead's brief listed "federer"; the person never asked. carriedOver already refuses a change to a part
// no operation names; this refuses an operation that names a part the person's words never asked for.

/** The part of the cut one change targets, in the words a correction row records it with ("span 03", "narration 2", "overlay
 * new", "field safe_zone"). A range removal that takes narration with it is the span's change. */
export function partOfChange({ target }) {
  if (target.span_added) return 'span new';
  if (target.span !== undefined) return `span ${target.span}`;
  if (target.field !== undefined) return `field ${target.field}`;
  if (target.overlay !== undefined) return target.added ? 'overlay new' : `overlay ${target.overlay}`;
  if (target.narration_added !== undefined) return 'narration new';
  if (target.narration !== undefined) return `narration ${target.narration}`;
  return `narration ${target.narration_removed[0]}`;
}

const plainWords = text => text.normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Refuse every operation nothing allows. The lock covers the approved parts of the cut only. `approved` is {parts: ["span 03", ...]}:
 * the parts an approval record covers (the step reads them from the piece's approvals: piece_gate_decisions, the accepted version's
 * release ref); a part not listed was never approved. A run that gives no `approved` locks every part, so a caller that did not read
 * the approvals can never unlock one. `said` is {person, rows: [{id, by, words, parts?}]}: the rows of the person's own words the
 * operations cite, `person` naming who the piece answers to. `checks` is [{id, verdict, parts}]: the verdicts of the piece's required
 * checks, as the step read them (piece_check_verdicts). Each op carries `cites`, each cite either {row, words} (`words` quoted exactly
 * from that row of the person's words) or {check} (a check row whose verdict is FAIL and whose `parts` name the part). An op is refused
 * when it cites nothing; when a cited row is not in `said`, or is by anyone but the person (a builder's brief or a lead's message is
 * not the person's words); when its quoted words are not in the row; when no cited row records the part the op changes in its `parts`
 * (the part a correction asks for is decided once, when its row is kept, by the grade rule's judge; quoted words alone never name a
 * part); when a cited check did not fail or does not name the part; and when it cites a failed check for an approved part (only the
 * person's words change an approved part). `reviews` is [{id, version, passed, reviewer, misses: [{words, parts}]}]: the independent
 * reviews of a version as the step read them (piece_gate_decisions, or the run's edit#answer/review answer), each miss with the parts
 * of the cut it names. A part no approval covers also changes on a cite {review, miss} (the miss's index): refused for an approved
 * part, when the review passed, when it reviewed another version than `base.version` (the version this edit changes), when its
 * reviewer is one of `base.makers` (who made that version), and when the miss does not name the part. A review never names the
 * person's own words to remove: refuseRemovedSpeechThePersonDidNotName reads only the person's rows. Answers [{index, part, rows,
 * checks?, reviews?}] for the receipt ([] for a revision with no operation, which only lays the room again by the room rule).
 */
export function refuseWhatThePersonDidNotAsk(said, ops, changes, { approved, checks, reviews, base } = {}) {
  if (!changes.length) return [];
  if (approved !== undefined && !(object(approved) && Array.isArray(approved.parts) && approved.parts.every(part => typeof part === 'string' && part.trim()))) {
    refuse('operations.approved must be {parts: [...]}: the parts of the cut an approval record covers ("span 03").');
  }
  const approvedParts = approved ? new Set(approved.parts) : null;
  const isApproved = part => approvedParts === null || approvedParts.has(part);
  const restoreOnly = change => ops[change.index].op === 'restore' && !ops[change.index].cites?.length;
  // a batch of restores only cites no one, so it needs no said
  if (changes.every(restoreOnly)) {
    return changes.map(change => ({ index: change.index, part: partOfChange(change), rows: [], restores: change.restored_from }));
  }
  const verdicts = new Map();
  (checks ?? []).forEach((check, at) => {
    fields(check, ['id', 'verdict', 'parts'], `operations.checks[${at}]`);
    if (typeof check.id !== 'string' || !check.id || verdicts.has(check.id)) refuse(`operations.checks[${at}].id must name one verdict of the piece's required checks, once.`);
    if (typeof check.verdict !== 'string' || !Array.isArray(check.parts) || !check.parts.every(part => typeof part === 'string' && part.trim())) refuse(`operations.checks[${at}] needs verdict and parts: the parts of the cut the check judged ("span 03").`);
    verdicts.set(check.id, check);
  });
  const reviewed = new Map();
  (reviews ?? []).forEach((review, at) => {
    fields(review, ['id', 'version', 'passed', 'reviewer', 'misses'], `operations.reviews[${at}]`);
    if (typeof review.id !== 'string' || !review.id || reviewed.has(review.id)) refuse(`operations.reviews[${at}].id must name one review of the version, once.`);
    if (!IDENTITY.test(review.version ?? '') || typeof review.passed !== 'boolean' || typeof review.reviewer !== 'string' || !review.reviewer.trim()) {
      refuse(`operations.reviews[${at}] needs version (the Files identity of the version reviewed), passed (true or false) and reviewer (who reviewed it).`);
    }
    if (!Array.isArray(review.misses)) refuse(`operations.reviews[${at}].misses must list the review's misses, each {words, parts}.`);
    review.misses.forEach((miss, m) => {
      fields(miss, ['words', 'parts'], `operations.reviews[${at}].misses[${m}]`);
      if (typeof miss.words !== 'string' || !miss.words.trim() || !Array.isArray(miss.parts) || !miss.parts.every(part => typeof part === 'string' && part.trim())) {
        refuse(`operations.reviews[${at}].misses[${m}] needs words (the miss as the review holds it) and parts (the parts of the cut it names, "span 03").`);
      }
    });
    reviewed.set(review.id, review);
  });
  // the person's own words are needed when an op cites a row, or changes an approved part (which only they can ask for)
  const needsSaid = changes.some(change => {
    const op = ops[change.index];
    if (restoreOnly(change)) return false;
    return op.cites?.length ? op.cites.some(cite => object(cite) && cite.row !== undefined) : isApproved(partOfChange(change));
  });
  const rows = new Map();
  if (needsSaid || said !== undefined) {
    if (!object(said) || typeof said.person !== 'string' || !said.person.trim() || !Array.isArray(said.rows)) {
      refuse('operations.said must be {person, rows}: who the piece answers to, and the rows of their own words the operations cite.');
    }
    said.rows.forEach((row, at) => {
      fields(row, ['id', 'by', 'at', 'words', 'parts'], `operations.said.rows[${at}]`);
      if (typeof row.id !== 'string' || !row.id || rows.has(row.id)) refuse(`operations.said.rows[${at}].id must name one row of the person's store, once.`);
      if (typeof row.by !== 'string' || !row.by.trim() || typeof row.words !== 'string' || !row.words.trim()) refuse(`operations.said.rows[${at}] needs by (who said it) and words (what they said, as the row holds them).`);
      if (row.parts !== undefined && !(Array.isArray(row.parts) && row.parts.every(part => typeof part === 'string' && part.trim()))) refuse(`operations.said.rows[${at}].parts must list the parts of the cut the row asks to change ("span 03").`);
      rows.set(row.id, row);
    });
  }
  return changes.map(change => {
    const { index } = change, op = ops[index], part = partOfChange(change);
    const label = `ops[${index}] (${op.op} on ${part})`, locked = isApproved(part);
    // a restore lays a part back exactly as an approved version holds it: it undoes an unasked change, so no words need ask for it
    if (restoreOnly(change)) return { index, part, rows: [], restores: change.restored_from };
    if (!Array.isArray(op.cites) || !op.cites.length) {
      refuse(locked
        ? `${label} cites nothing: every operation cites the person's own words that ask for it (a correction or review row, by id, with the words quoted).`
        : `${label} cites nothing: a part no approval covers changes for a reason, so cite the person's words ({row, words}), a failed required check ({check}) or a miss of a failed independent review ({review, miss}).`);
    }
    const asking = [], failing = [], missed = [];
    op.cites.forEach((cite, at) => {
      if (!object(cite)) refuse(`ops[${index}].cites[${at}] must be {row, words}, {check} or {review, miss}.`);
      if (cite.review !== undefined) {
        fields(cite, ['review', 'miss'], `ops[${index}].cites[${at}]`);
        if (locked) refuse(`${label} cites the review ${cite.review} for an approved part: a review does not unlock an approved part, and an approved part changes only when the person's own words ask for that part.`);
        const review = reviewed.get(cite.review);
        if (!review) refuse(`${label} cites ${cite.review}, which is not among the reviews of the version (operations.reviews).`);
        if (review.passed) refuse(`${label} cites ${review.id}, which passed: only a failed review is a reason to change a part no approval covers.`);
        if (!object(base) || !IDENTITY.test(base.version ?? '') || !Array.isArray(base.makers) || !base.makers.length || !base.makers.every(maker => typeof maker === 'string' && maker.trim())) {
          refuse(`${label} cites a review, so operations.base needs version (the Files identity of the version this edit changes) and makers (who made it), to know the review is of this version and independent.`);
        }
        if (review.version !== base.version) refuse(`${label} cites ${review.id}, a review of ${review.version}, not of ${base.version}, the version this edit changes.`);
        if (base.makers.includes(review.reviewer)) refuse(`${label} cites ${review.id}, reviewed by ${review.reviewer}, who made ${base.version}: a maker's own review is not independent.`);
        const miss = Number.isInteger(cite.miss) ? review.misses[cite.miss] : undefined;
        if (!miss) refuse(`${label} cites miss ${cite.miss} of ${review.id}, which has ${review.misses.length} misses (miss is the index of one).`);
        if (!miss.parts.includes(part)) refuse(`${label}: miss ${cite.miss} of ${review.id} names ${miss.parts.join(', ') || 'no part'}, not ${part}.`);
        missed.push(`${review.id}#${cite.miss}`);
        return;
      }
      if (cite.check !== undefined) {
        fields(cite, ['check'], `ops[${index}].cites[${at}]`);
        if (locked) refuse(`${label} cites the check ${cite.check} for an approved part: a failed check does not unlock an approved part, and an approved part changes only when the person's own words ask for that part.`);
        const check = verdicts.get(cite.check);
        if (!check) refuse(`${label} cites ${cite.check ?? 'no check'}, which is not among the verdicts of the piece's required checks (operations.checks).`);
        if (String(check.verdict).toUpperCase() !== 'FAIL') refuse(`${label} cites ${check.id}, whose verdict is ${check.verdict}: only a failed check is a reason to change a part no approval covers.`);
        if (!check.parts.includes(part)) refuse(`${label}: the check ${check.id} judged ${check.parts.join(', ') || 'no part'}, not ${part}.`);
        failing.push(check);
        return;
      }
      fields(cite, ['row', 'words'], `ops[${index}].cites[${at}]`);
      const row = rows.get(cite.row);
      if (!row) refuse(`${label} cites ${cite.row ?? 'no row'}, which is not among the rows of the person's words (operations.said.rows).`);
      if (row.by !== said.person) refuse(`${label} cites ${row.id}, words of ${row.by}, not of ${said.person}: a brief or a lead's message is not the person's own words, and an approved part changes only when the person's own words ask for it.`);
      if (typeof cite.words !== 'string' || plainWords(cite.words).length < 3 || !plainWords(row.words).includes(plainWords(cite.words))) refuse(`${label} quotes words that are not in ${row.id}: quote the person's words exactly as the row holds them.`);
      asking.push(row);
    });
    if (!failing.length && !missed.length && !asking.some(row => row.parts?.includes(part))) {
      const recorded = [...new Set(asking.flatMap(row => row.parts ?? []))];
      refuse(`${label}: the person's cited words do not ask for ${part}${recorded.length ? `; they ask for ${recorded.join(', ')}` : ', and no cited row records the part it asks for (its parts, decided once by the grade rule\'s judge when the row is kept)'}. An approved part changes only when the person's own words ask for that part.`);
    }
    return { index, part, rows: asking.map(row => row.id), ...(failing.length ? { checks: failing.map(check => check.id) } : {}), ...(missed.length ? { reviews: missed } : {}) };
  });
}

// ---- Every word the person said stays unless the person names it (grade_rule:speech-the-person-said-stays-unless-they-name-it) --
// Brian, Dec 9 2026: "why did you remove the so,... i NEVETR said that ... ITS A HUMAN FUCKING THIGN". Known bad: v31 of the Ethos
// forehand short removed the "So" he says before "then" (15.55-15.82 s of the cut), on a reviewer's finding. A narration row cut from a
// recording ({recording: {identity, in}}, its in/out seconds into its own file) plays the recording's seconds [rec.in + in, rec.in +
// out]; the words heard are the recording's saved words (operations.words_folder) whose middle falls there. A word played before the
// batch and not after it is removed speech, and is refused unless a row of the person's that an operation cites names that word in
// its parts as `word <text> at <seconds> s of <recording identity>`. Silence, breaths and room between words are never words, so
// closing a gap the person asked to close passes.

/** {recording identity: [{text, start, end}]} in the recording's own seconds, read by the cutter's one reader (savedWords:
 * assemble-a-plan-into-a-cut read-data/spans.py recording_words), as a Map. A words file that names no recording (a made voice's) is
 * no recording's words. */
function savedWordsOfFolder(folder) {
  if (typeof folder !== 'string' || !isAbsolute(folder) || !existsSync(folder) || !lstatSync(folder).isDirectory()) return new Map();
  return new Map(Object.entries(savedWords(folder)).map(([identity, words]) => [identity, words.map(word => ({ ...word, text: String(word.text).trim() }))]));
}

/** Each heard word, by recording and start, that a narration row of `edl` plays. lengthOf(row) answers a row's file length. A row's
 * recording.in is the recording second its own in plays (assemble-a-plan-into-a-cut converted_original.recording). */
function wordsPlayed(edl, heard, lengthOf) {
  const played = new Map();
  (edl.audio_graph?.narration ?? []).forEach((row, index) => {
    const recording = row.recording;
    if (!object(recording) || typeof recording.identity !== 'string') return;
    const words = heard.get(recording.identity);
    if (!words) refuse(`narration row ${index} plays recording ${recording.identity}, and operations.words_folder holds no <clip>.words.json naming it as its source, so the words it plays are not known.`);
    const rowIn = finite(row.in) ? row.in : 0, from = finite(recording.in) ? recording.in : 0;
    const to = from + (finite(row.out) ? row.out : lengthOf(row, index)) - rowIn;
    for (const word of words) {
      const middle = (word.start + word.end) / 2;
      if (middle >= from && middle <= to) played.set(`${recording.identity} ${word.start}`, { ...word, recording: recording.identity, row: index });
    }
  });
  return played;
}

/** A narration row's file length in seconds, read by ffprobe from the file the renderer would read (`resolveName`, the edit's
 * path resolver), for a row that names no out. */
export const fileLengthOfRow = resolveName => (row, index) => {
  const file = resolveName(row.artifact);
  if (!file) refuse(`narration row ${index} names no out and its file ${row.artifact} is not found, so the words it plays are not known.`);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
  const length = Number.parseFloat(probe.stdout);
  if (!Number.isFinite(length)) refuse(`narration row ${index}: ffprobe could not read the length of ${file}.`);
  return length;
};

export const wordPart = word => `word ${word.text.toLowerCase().replace(/[^\p{L}\p{N}'-]/gu, '')} at ${word.start} s of ${word.recording}`;

/**
 * Refuse a batch that removes a word the person said that their own cited words do not name. `wordsFolder` is operations.words_folder,
 * the folder of <clip>.words.json holding the saved words of each recording a narration row plays (the same folder the room is judged
 * against). Answers [{word, at, recording, row}] of the words removed (each named by the person), [] when none is.
 */
export function refuseRemovedSpeechThePersonDidNotName({ wordsFolder, base, edl, said, ops, lengthOf }) {
  const plays = rows => rows.some(row => object(row.recording));
  if (!plays(base.audio_graph?.narration ?? []) && !plays(edl.audio_graph?.narration ?? [])) return [];
  if (typeof wordsFolder !== 'string' || !isAbsolute(wordsFolder) || !existsSync(wordsFolder)) refuse('operations.words_folder must be the absolute folder of <clip>.words.json for the recordings the narration plays, so the words the person said are kept.');
  const byRecording = savedWordsOfFolder(wordsFolder);
  const before = wordsPlayed(base, byRecording, lengthOf), after = wordsPlayed(edl, byRecording, lengthOf);
  const removed = [...before.entries()].filter(([key]) => !after.has(key)).map(([, word]) => word);
  if (!removed.length) return [];
  const rows = new Map((said?.rows ?? []).filter(row => row.by === said.person).map(row => [row.id, row]));
  const named = new Set(ops.flatMap(op => (op.cites ?? []).flatMap(cite => rows.get(cite.row)?.parts ?? [])));
  const unnamed = removed.filter(word => !named.has(wordPart(word)));
  if (unnamed.length) {
    refuse(`The batch removes words the person said that their own words do not name: ${unnamed.map(word => `"${word.text}" at ${word.start} s of ${word.recording} (narration row ${word.row})`).join('; ')}. Every word or sound the person said stays unless they name it (grade_rule:speech-the-person-said-stays-unless-they-name-it); take out only what the edit made, or cite their row whose parts name ${unnamed.map(wordPart).map(part => `"${part}"`).join(', ')}.`);
  }
  return removed.map(word => ({ word: word.text, at: word.start, recording: word.recording, row: word.row }));
}

/** Apply operations (none, when the revision only lays room again) to a copy of the edit. Pure: returns the new edit, each
 * change, and what was carried over unchanged. */
export function applyEditOperations(base, ops, context = {}) {
  if (!object(base) || !object(base.spine) || !Array.isArray(base.spine.segments)) refuse('The prior edit must have spine.segments.');
  if (!Array.isArray(ops) || ops.length > MAX_OPERATIONS) refuse(`ops must list at most ${MAX_OPERATIONS} operations.`);
  const edl = clone(base), changes = [], spans = new Set(), rows = new Set(), overlays = new Set(), named = new Set();
  // origin[k] is the prior edit's index of the narration row now at k (a remove takes rows out); shifted rows only moved.
  const origin = (base.audio_graph?.narration ?? []).map((_, k) => k), shifted = new Set();
  // overlayOrigin[k] is the prior edit's index of the overlay now at k (null for one this batch adds); a remove-overlay takes entries out.
  const overlayOrigin = (base.video_overlays ?? []).map((_, k) => k);
  let added = 0;
  const ctx = { ...context, origin, overlayOrigin, held: heldByTheEdit(base) };
  ops.forEach((op, index) => {
    if (!object(op) || !EDIT_OPERATIONS[op.op]) refuse(`ops[${index}].op must be one of ${EDIT_OPERATION_KINDS.join(', ')}.`);
    // every operation may carry cites: the person's words that ask for it (refuseWhatThePersonDidNotAsk reads them)
    fields(op, [...EDIT_OPERATIONS[op.op].fields, 'cites'], `ops[${index}]`);
    if (typeof op.why !== 'string' || !op.why.trim()) refuse(`ops[${index}] needs why: the correction it carries, in words.`);
    const change = EDIT_OPERATIONS[op.op].apply(edl, op, index, ctx);
    const [seen, key, name] = change.target.span !== undefined ? [spans, change.target.span, 'span']
      : change.target.overlay !== undefined ? [overlays, change.target.overlay, 'overlay']
      : change.target.field !== undefined ? [named, change.target.field, 'field'] : [rows, change.target.narration, 'narration row'];
    // an overlay this batch adds has no prior entry to name twice
    if (key !== undefined && !(seen === overlays && change.target.added)) {
      if (seen.has(key)) refuse(`${name} ${key} is named by more than one operation; give one operation each.`);
      seen.add(key);
    }
    for (const row of change.target.narration_removed ?? []) {
      if (rows.has(row)) refuse(`narration row ${row} is named by more than one operation; give one operation each.`);
      rows.add(row);
    }
    for (const row of change.target.narration_shifted ?? []) shifted.add(row);
    if (change.target.added) added += 1;
    changes.push({ index, op: op.op, why: op.why, ...change });
  });
  const carried_over = changes.some(change => change.op === 'append-clip')
    ? preserveAppendedPrefix(base, edl, { origin, added })
    : carriedOver(base, edl, spans, rows, overlays, { origin, overlayOrigin, shifted, added, fields: named });
  return { edl, changes, carried_over };
}

/** Measure that every span, narration row and other field no operation names is the same bytes, and the spans keep their order. */
export function carriedOver(base, edl, spans, rows, overlays = new Set(), moved = {}) {
  // The top-level fields a set-edit-field operation names (moved.fields); every other field must be the same bytes.
  const named = moved.fields ?? new Set();
  const now = new Map(edl.spine.segments.map(segment => [segment.id, segment]));
  const kept = base.spine.segments.filter(segment => !spans.has(segment.id)).map(segment => {
    const identity = identityOfEntry(segment);
    if (!now.has(segment.id) || identityOfEntry(now.get(segment.id)) !== identity) refuse(`span ${segment.id} changed though no operation names it.`);
    return { span: segment.id, identity };
  });
  const order = edl.spine.segments.map(segment => segment.id).filter(id => kept.some(row => row.span === id));
  if (order.join('\n') !== kept.map(row => row.span).join('\n')) refuse('The spans no operation names are no longer in their order.');
  const before = base.audio_graph?.narration ?? [], after = edl.audio_graph?.narration ?? [];
  // origin maps each row now in the edit to its index in the prior edit; without a remove it is the identity.
  const origin = moved.origin ?? before.map((_, k) => k), shifted = moved.shifted ?? new Set();
  if (origin.length !== after.length) refuse('The narration has a different number of rows than the operations account for.');
  const removedHere = before.flatMap((_, k) => origin.includes(k) ? [] : [k]);
  for (const k of removedHere) if (!rows.has(k)) refuse(`narration row ${k} is gone though no operation removes it.`);
  const narration = before.flatMap((row, index) => {
    if (rows.has(index)) return [];
    const identity = identityOfEntry(row), now = after[origin.indexOf(index)];
    // A row a remove moved earlier differs only in its start.
    const compared = shifted.has(index) && now ? { ...now, start: row.start } : now;
    if (identityOfEntry(compared) !== identity) refuse(`narration row ${index} changed though no operation names it.`);
    return [{ narration: index, identity, ...(shifted.has(index) ? { start: { before: row.start, after: now.start } } : {}) }];
  });
  const equal = (a, b) => identityOfEntry(a ?? null) === identityOfEntry(b ?? null);
  const overlaysBefore = base.video_overlays ?? [], overlaysAfter = edl.video_overlays ?? [];
  // overlayOrigin maps each overlay now in the edit to its prior index (null: added); without a remove it is the prior order, then the added.
  const overlayOrigin = moved.overlayOrigin ?? [...overlaysBefore.map((_, k) => k), ...Array(moved.added ?? 0).fill(null)];
  if (overlayOrigin.length !== overlaysAfter.length) refuse('The edit has a different number of video overlays.');
  const kept_overlays = overlaysBefore.flatMap((row, index) => {
    if (overlays.has(index)) return [];
    const identity = identityOfEntry(row), at = overlayOrigin.indexOf(index);
    if (at < 0) refuse(`overlay ${index} is gone though no operation removes it.`);
    if (identityOfEntry(overlaysAfter[at]) !== identity) refuse(`overlay ${index} changed though no operation names it.`);
    return [{ overlay: index, identity }];
  });
  for (const key of new Set([...Object.keys(base), ...Object.keys(edl)])) if (!FIELDS_OF_THEIR_OWN_OPERATIONS.includes(key) && !named.has(key) && !equal(base[key], edl[key])) refuse(`the edit's ${key} changed though no operation names it.`);
  for (const key of new Set([...Object.keys(base.spine), ...Object.keys(edl.spine)])) if (key !== 'segments' && !equal(base.spine[key], edl.spine[key])) refuse(`spine.${key} changed though no operation names it.`);
  for (const key of new Set([...Object.keys(base.audio_graph ?? {}), ...Object.keys(edl.audio_graph ?? {})])) if (key !== 'narration' && !equal(base.audio_graph?.[key], edl.audio_graph?.[key])) refuse(`audio_graph.${key} changed though no operation names it.`);
  return { spans: kept, narration, overlays: kept_overlays, fields: Object.keys(base).filter(key => !FIELDS_OF_THEIR_OWN_OPERATIONS.includes(key) && !named.has(key)) };
}

/** The cut's picture spans and narration placements in cut seconds, read from the edit: the timeline the edit step hands in. */
export function timelineOfEdit(edl) {
  const rate = declaredFramesPerSecond(edl.encode);
  let at = 0;
  const segments = edl.spine.segments.filter(segment => segment.hidden !== true).map(segment => {
    const dur = Number.isInteger(segment.frames) && rate ? segment.frames / rate
      : finite(segment.duration) ? segment.duration : finite(segment.out) ? segment.out - (finite(segment.in) ? segment.in : 0) : null;
    if (!(dur > 0)) refuse(`span ${segment.id} has no length to place on the timeline.`);
    const row = { start: Math.round(at * 1000) / 1000, dur: Math.round(dur * 1000) / 1000, span: segment.id, kind: segment.kind };
    at += dur;
    return row;
  });
  const audio_segments = (edl.audio_graph?.narration ?? []).flatMap((row, index) => {
    const dur = finite(row.out) ? row.out - (finite(row.in) ? row.in : 0) : null;
    return dur > 0 ? [{ start: finite(row.start) ? row.start : 0, dur: Math.round(dur * 1000) / 1000, narration: index, text: row.name ?? null }] : [];
  });
  return { segments, audio_segments, length_s: Math.round(at * 1000) / 1000 };
}

const rendererOf = (workshop, label) => {
  const renderer = join(absoluteFile(workshop, label), 'tools', 'media-composition', 'do-work', 'render-an-edit.mjs');
  if (!existsSync(renderer)) refuse(`The Workshop named to render has no media-composition renderer: ${renderer}`);
  return renderer;
};

/**
 * Render one edit into `out` with the named media-composition renderer and measure it. Not final: out/preview.mp4 at the preview
 * budget (the renderer's --preview, which refuses a file over 2 Mbps). Final: out/cut.mp4 at the edit's own size.
 * The answer names the file, its identity, the edit identity it came from and what the renderer measured.
 */
function renderEdit({ edl, renderer, out, final }) {
  const output = join(out, final ? 'cut.mp4' : 'preview.mp4'), work = join(out, final ? 'render-work' : 'preview-work');
  mkdirSync(work);
  const started = Date.now();
  const ran = spawnSync(process.execPath, [renderer, '--edl', JSON.stringify(edl), '--output', output, '--workdir', work, ...(final ? [] : ['--preview', 'true'])], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  writeFileSync(join(out, final ? 'render-stdout.txt' : 'preview-stdout.txt'), ran.stdout ?? '');
  writeFileSync(join(out, final ? 'render-stderr.txt' : 'preview-stderr.txt'), ran.stderr ?? '');
  if (ran.status !== 0 || !existsSync(output)) refuse(`The ${final ? 'render' : 'preview'} failed (exit ${ran.status}); its words are in ${join(out, final ? 'render-stderr.txt' : 'preview-stderr.txt')}.`);
  return { file: output, identity: identityOfFile(output), role: final ? 'final' : 'preview', edl_identity: makeHashCodeHexFromBytes(Buffer.from(`${JSON.stringify(edl, null, 2)}\n`)),
    seconds: Math.round((Date.now() - started) / 10) / 100, measured: JSON.parse((ran.stdout ?? '').trim().split('\n').pop()).result, renderer: { file: renderer, identity: identityOfFile(renderer) } };
}

/**
 * Refuse, before anything is rendered, an edit that shows a viewer something too briefly to see and understand: a freeze, a
 * held frame, a slowed stretch or a picture laid over the cut shorter than the person's limits' `seen` minimum for its kind
 * (standing_rule:each-shown-thing-stays-long-enough-to-understand; the person, Dec 9 2026, about a 0.4 s slowed contact and 0.4 s
 * arrows: "no one can even tell what ... one is trying to demonstrate"). The measure is the render check's own
 * (check-a-rendered-video `shown`, the reader its dwell check fails with), run from the same Workshop that renders, so what is
 * refused here and what the check fails are one measure. Answers {limits: {file, identity}, shown}.
 */
function refuseBriefShowing({ edlPath, workshop, limits }) {
  const checker = join(workshop, 'tools', 'check-a-rendered-video', 'do-work', 'check_a_rendered_video.py');
  if (!existsSync(checker)) refuse(`The Workshop named to render has no render check to measure the edit with: ${checker}`);
  const ran = spawnSync('python3', ['-I', checker, 'shown', '--edit', edlPath, '--limits', limits], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  let answer = null;
  try { answer = JSON.parse((ran.stdout ?? '').trim().split('\n').pop()); } catch { answer = null; }
  if (!object(answer) || ![0, 1].includes(ran.status)) refuse(`The render check could not measure what ${edlPath} shows (exit ${ran.status}): ${(answer?.error ?? ran.stderr ?? '').slice(-400)}`);
  if (ran.status === 1) {
    const said = answer.result.short.map((t) => `${t.what} for ${t.seconds.toFixed(2)} s at ${t.at.toFixed(2)} s (a ${t.kind} needs ${t.need} s)`).join('; ');
    refuse(`The edit shows something too briefly to see: ${said}. Hold it at least its kind's minimum (the limits' seen table), or take it out.`);
  }
  return { limits: { file: limits, identity: identityOfFile(limits) }, shown: answer.result.shown };
}

/**
 * Hear the rendered cut against the piece's accepted script with the render check's final-words-match-the-outline (the words heard in
 * its final mix diffed word by word against the script; Brian, Dec 9 2026: a cut said "drag" for "drags" and passed a review that read
 * the words). Any difference refuses the revision before its receipt is written, naming each word, its time and its script line; a
 * check that could not run refuses too, so a cut with a known script is never kept unheard. Answers {verdict, findings, file}.
 */
function refuseWordsNotInTheScript({ video, workshop, limits, script, out }) {
  const checker = join(workshop, 'tools', 'check-a-rendered-video', 'do-work', 'check_a_rendered_video.py');
  if (!existsSync(checker)) refuse(`The Workshop named to render has no render check to hear the cut with: ${checker}`);
  const file = join(out, 'final-words.json');
  const ran = spawnSync('python3', ['-I', checker, 'check', video, '--limits', limits, '--only', 'final-words-match-the-outline', '--script', script, '--json', file],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  let findings = null;
  try { findings = JSON.parse(readFileSync(file, 'utf8'))[video]?.['final-words-match-the-outline'] ?? null; } catch { findings = null; }
  if (!Array.isArray(findings) || !findings.length) refuse(`The words of ${video} were not heard against ${script} (exit ${ran.status}): ${(ran.stdout || ran.stderr || '').trim().slice(-500)}`);
  if (findings.some(f => f.status === 'FAIL')) {
    const words = findings.filter(f => f.status === 'FAIL' && f.data?.kind).map(f => `${f.message} at ${f.t} s`);
    refuse(`The cut does not say its script: ${words.join('; ') || findings.map(f => f.message).join('; ')}. Nothing was kept; change the operations so every word of the script is said.`);
  }
  return { verdict: 'PASS', findings, file };
}

/**
 * Lay the edit's room again, after its operations, by the cutter's one room rule (assemble-a-plan-into-a-cut room_fill.py relay, the
 * one owner): across all the edit's room rows (an ffmpeg aloop of a short room sample, a row marked role "room", or a row laid from a
 * recording's room, ambient_from) no recorded second of room plays twice and none plays past the cut's end. `wordsFolder` (a folder of
 * <clip>.words.json, as the cutter's clips.words_folder) gives each recording's saved words, so its room is judged against them. A row that loops, or plays room an earlier
 * row already plays, is laid again from the room the cut has not played; a row past the end is cut to it or dropped; the edit is
 * refused, naming the shortfall, when the room left cannot fill a row. Why (Dec 9 2026): a 0.31 s sample looped for 11.87 s read as
 * 'hh hh hh hh'; then three relaid rows each drew on the same ranked stretches, so the same room order repeated at 0.00, 23.79 and
 * 28.93 s, and ran to 36.3 s of a 33.5 s cut. Each changed row is replaced in place by the rows that lay it; files named relative to
 * the edit are read from this process's folder, as the renderer reads them. Returns what was laid again ([] when nothing changed).
 */
export function relayRoom(edl, { wordsFolder } = {}) {
  const rows = edl.audio_graph?.narration ?? [];
  if (!rows.some(row => /aloop=/.test(row.audio_filters ?? '') || row.role === 'room' || row.ambient_from)) return [];
  const program = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'assemble-a-plan-into-a-cut', 'do-work', 'room_fill.py');
  const asked = { rows, root: workPlace(), length_s: timelineOfEdit(edl).length_s, ...(wordsFolder ? { words_folder: wordsFolder } : {}) };
  // Keep the existing row-test interpreter handoff separate from production's declared companion.
  const python = process.env.WORKSHOP_TEST_PYTHON ?? 'python3';
  const ran = spawnSync(python, ['-I', program, 'relay'], { input: JSON.stringify(asked), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (ran.error || ran.status !== 0) refuse(`The room rows could not be laid again by ${program}: ${(ran.stderr || ran.error?.message || ran.stdout || '').trim().slice(-600)}`);
  const answer = JSON.parse(ran.stdout.trim().split('\n').pop());
  edl.audio_graph.narration = rows.flatMap((row, k) => answer.rows[k] ?? [row]);
  return answer.relaid.map(item => ({ ...item, before: rows[item.row] }));
}

/**
 * Whether the person's Files holds these bytes, asked through their account command on this computer (tool:your-files find_file):
 * true or false; a Files that cannot be asked refuses, naming the identity, so a source is never let in on a guess.
 */
export function filesHoldsHere(identity, command = accountCommandHere()) {
  const asked = JSON.stringify({ tool: 'tool:your-files', call: { name: 'find_file', arguments: { name_or_identity: identity } } });
  const ran = spawnSync(command, ['run-an-engine-operation', 'tools:run', asked], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
  const said = ran.stdout ?? '';
  let answer = null;
  try { answer = JSON.parse(said.slice(said.indexOf('{'))); } catch { /* refused below */ }
  const found = answer?.result?.structuredContent;
  if (Array.isArray(found?.names) && found.identity === identity) return true;
  if (found?.code === 'namespace_not_found') return false;
  refuse(`Files could not be asked whether it holds ${identity}: ${(ran.stderr || said).trim().slice(-300) || `exit ${ran.status}`}`);
}

/**
 * Every file the revised edit names that the prior edit did not is either made by a tool (its made-from record, written beside it
 * when it was made, is valid for its bytes) or an original Files holds; any other is refused here, by name, when it is brought in,
 * not later when the version is kept (Brian, Dec 9 2026: nobody declares what made a file). Returns the files brought in.
 */
export function refuseUnrecordedSources(baseEdl, edl, resolveFile, held = filesHoldsHere) {
  const local = entries => entries.filter(([, path]) => path && !/^https?:\/\//.test(path));
  const before = new Set(local(namedFiles(baseEdl, resolveFile)).map(([, path]) => resolve(path)));
  const brought = new Map();
  for (const [name, path] of local(namedFiles(edl, resolveFile))) {
    if (!before.has(resolve(path)) && !brought.has(resolve(path))) brought.set(resolve(path), name);
  }
  const loose = [];
  for (const [path, name] of brought) {
    const identity = identityOfFile(path);
    if (readMadeFrom(path, identity)) continue;
    if (!held(identity)) loose.push(`${name} (${identity})`);
  }
  if (loose.length) refuse(`${loose.join(', ')}: neither made by a tool (no valid made-from record beside it) nor an original in Files. Make it with the tool that does that job, or keep it in Files as an original; nothing was applied.`);
  return [...brought.keys()];
}

/**
 * Apply an operations file into a new folder: the new edit, its timeline, the render when asked, and a receipt naming
 * every identity. The file: {version: 1, piece, kind, base: {edl, edl_identity, cut_identity?}, ops: [...],
 * render?: {workshop, limits, final?}, words_folder?, script?}; render names the Workshop whose media-composition render-an-edit.mjs renders the new
 * edit, and the person's render-check limits (a file, or their list:settings row) whose seen minimums the edit must meet first;
 * words_folder is the folder of <clip>.words.json the edit's room is judged against (relayRoom) and every narration boundary is held
 * to (no operation cuts inside a saved word); script, the piece's accepted script lines, is heard against the render
 * (refuseWordsNotInTheScript) before the receipt is written.
 *
 * The batch is atomic: every operation is applied to a copy in memory first, and a refusal by any of them leaves nothing in `out`
 * (a caption an earlier operation drew goes with it). With `dryRun` nothing is written at all and the answer is what the batch
 * would do: its changes and the diff from the prior edit (dryRunDiff: each operation's time range, the fields that differ, and
 * which preview segments would render again). A batch that changes nothing answers an empty diff.
 */
export function continueByOperations({ operationsFile, out, measureContact: measured, geometryOf, dryRun = false, heldInFiles = filesHoldsHere, remote = null }) {
  absoluteFile(operationsFile, 'the operations file');
  absoluteFile(out, 'the output folder');
  const receiptPath = join(out, 'operations-applied.json');
  if (!dryRun && existsSync(receiptPath)) refuse('This folder already holds an operations receipt; give a new folder.');
  const raw = readFileSync(operationsFile), operations = JSON.parse(raw.toString('utf8'));
  fields(operations, ['version', 'piece', 'kind', 'base', 'said', 'approved', 'checks', 'reviews', 'ops', 'render', 'words_folder', 'script'], 'operations');
  if (operations.script !== undefined) absoluteFile(operations.script, 'operations.script (the piece\'s accepted script lines, read from its script row)');
  if (operations.script !== undefined && operations.render === undefined) refuse('operations.script is heard against a render: give render too, or leave script out.');
  if (operations.version !== 1) refuse('operations.version must be 1.');
  if (operations.words_folder !== undefined && !lstatSync(absoluteFile(operations.words_folder, 'operations.words_folder (the folder of <clip>.words.json its room is judged against)'), { throwIfNoEntry: false })?.isDirectory()) {
    refuse(`operations.words_folder ${operations.words_folder} is not a folder.`);
  }
  if (typeof operations.piece !== 'string' || !PIECE.test(operations.piece)) refuse('operations.piece must be the stable id of the piece across its versions.');
  if (typeof operations.kind !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(operations.kind)) refuse('operations.kind must be the kind of piece the cut is (for example Video).');
  let renderer = null;
  if (operations.render !== undefined) {
    fields(operations.render, ['workshop', 'limits', 'final'], 'operations.render');
    if (operations.render.final !== undefined && typeof operations.render.final !== 'boolean') refuse('operations.render.final must be true or false.');
    // a dry run renders nothing, so the Workshop and the limits it would render with are checked when the batch is applied for real
    if (!dryRun) {
      absoluteFile(operations.render.limits, 'operations.render.limits (the person\'s render-check limits: what is shown is measured against their seen minimums before it is rendered)');
      renderer = rendererOf(operations.render.workshop, 'operations.render.workshop');
    }
  }
  fields(operations.base, ['edl', 'edl_identity', 'cut_identity', 'version', 'makers'], 'operations.base');
  absoluteFile(operations.base.edl, 'operations.base.edl');
  if (!IDENTITY.test(operations.base.edl_identity ?? '')) refuse('operations.base.edl_identity must be the Files identity of the prior edit file.');
  if (operations.base.cut_identity !== undefined && !IDENTITY.test(operations.base.cut_identity)) refuse('operations.base.cut_identity must be a Files identity.');
  const baseBytes = readFileSync(operations.base.edl), baseIdentity = makeHashCodeHexFromBytes(baseBytes);
  if (baseIdentity !== operations.base.edl_identity) refuse(`The prior edit changed: ${operations.base.edl} is ${baseIdentity}, not ${operations.base.edl_identity}.`);
  const baseEdl = JSON.parse(baseBytes.toString('utf8')), outExisted = existsSync(out);
  let applied, room_relaid, asked, speech_removed;
  try {
    applied = applyEditOperations(baseEdl, operations.ops, { out, words: savedWords(operations.words_folder), resolveFile: pathResolver(operations.base.edl, process.cwd(), remote),...(dryRun ? { dryRun: true } : {}), ...(measured ? { measureContact: measured } : {}), ...(geometryOf ? { geometryOf } : {}) });
    asked = refuseWhatThePersonDidNotAsk(operations.said, operations.ops, applied.changes, { approved: operations.approved, checks: operations.checks, reviews: operations.reviews, base: operations.base });
    // after the operations, the room is laid so none repeats or runs past the end (room_relaid names each row changed, as the operations left it)
    const appendRows = applied.changes.some(change => change.op === 'append-clip') ? identityOfEntry(applied.edl.audio_graph?.narration ?? []) : null;
    room_relaid = relayRoom(applied.edl, { wordsFolder: operations.words_folder });
    if (appendRows !== null && identityOfEntry(applied.edl.audio_graph?.narration ?? []) !== appendRows)
      refuse('append-clip would automatically re-lay sound rows; prepare those rows through their existing owner before extending, so the original sound and pauses stay unchanged.');
    // every word the person said that the batch would take out is named by their own cited words, or the batch is refused
    speech_removed = refuseRemovedSpeechThePersonDidNotName({ wordsFolder: operations.words_folder, base: baseEdl, edl: applied.edl, said: operations.said,
      ops: operations.ops, lengthOf: fileLengthOfRow(pathResolver(operations.base.edl, workPlace())) });
    if (!dryRun) refuseUnrecordedSources(baseEdl, applied.edl, pathResolver(operations.base.edl, workPlace()), heldInFiles);
  } catch (error) {
    if (!outExisted) rmSync(out, { recursive: true, force: true });
    throw error;
  }
  const { edl, changes, carried_over } = applied;
  if (dryRun) {
    return {
      protocol: 'cut-edit-operations-dry-run/1', status: 'dry_run', ok: true, written: false, piece: operations.piece, kind: operations.kind,
      base: { edl: operations.base.edl, identity: baseIdentity },
      changes: changes.map(({ index, op, why, target }) => ({ index, op, why, target })), asked, speech_removed, room_relaid: room_relaid.map(item => item.row),
      carried_over: { spans: carried_over.spans.length, narration: carried_over.narration.length, overlays: carried_over.overlays.length },
      diff: dryRunDiff(baseEdl, edl, pathResolver(operations.base.edl, workPlace()), previewEncode),
    };
  }
  if (!changes.length && !room_relaid.length) refuse(`ops must list 1 to ${MAX_OPERATIONS} operations: with none, and no room row in the prior edit to lay again, this revision would change nothing.`);
  mkdirSync(out, { recursive: true });
  const edlPath = join(out, 'edit.json'), edlBytes = Buffer.from(`${JSON.stringify(edl, null, 2)}\n`);
  writeFileSync(edlPath, edlBytes, { flag: 'wx' });
  const timeline = timelineOfEdit(edl);
  writeFileSync(join(out, 'timeline.json'), `${JSON.stringify(timeline, null, 2)}\n`, { flag: 'wx' });
  // A revision is shown as a preview (540 rows, at most 2 Mbps; grade_rule:previews-are-played-not-exported) and is not kept in Files:
  // its recipe is the edit. The full-size cut is made once, when the person accepts, by render-final (or render.final: true here).
  const final = operations.render?.final === true;
  const seen = renderer ? refuseBriefShowing({ edlPath, workshop: operations.render.workshop, limits: operations.render.limits }) : null;
  const rendered = renderer ? renderEdit({ edl, renderer, out, final }) : null;
  const final_words = rendered && operations.script ? refuseWordsNotInTheScript({ video: rendered.file, workshop: operations.render.workshop, limits: operations.render.limits, script: operations.script, out }) : null;
  const made = final && rendered ? [{ file_identity: rendered.identity, kind: operations.kind, piece: operations.piece }] : [];
  const helper = fileURLToPath(import.meta.url);
  const receipt = {
    protocol: 'cut-edit-operations/1', status: !rendered ? 'edit_written' : final ? 'rendered' : 'preview_rendered', ok: true, applied_at: new Date().toISOString(), applied_by: process.env.WF_ACTOR ?? null,
    piece: operations.piece, kind: operations.kind, operations: { file: operationsFile, identity: makeHashCodeHexFromBytes(raw) },
    base: { edl: operations.base.edl, edl_identity: baseIdentity, cut_identity: operations.base.cut_identity ?? null },
    edl: { file: edlPath, identity: makeHashCodeHexFromBytes(edlBytes) }, timeline_file: join(out, 'timeline.json'),
    helper: { file: helper, identity: identityOfFile(helper) }, changes, asked, speech_removed, carried_over, room_relaid, timeline, render_workshop: operations.render?.workshop ?? null,
    render_limits: seen?.limits ?? null, shown: seen?.shown ?? null, rendered, final_words, made, approved: false,
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' });
  return { ...receipt, receipt: receiptPath };
}

// make-a-version: the piece's next version from its head and the operations files its corrections were written as, in one call.
// It is the mechanical tail of workflow:make-one-piece-edit's edit#continue that an AI ran by hand, call by call (Dec 11 2026:
// 110 tool calls and 42 of 179 active minutes across five Dec 4 shorts, measured in run 1797043831-40339320676000). It decides
// nothing: every operation, cite and said row comes from the operations files, judged by continueByOperations as when it runs alone.
// Each correction goes on its own try/<name> ref (branch from the head, apply with no render, keep the edit and the applied
// operations in Files, record), all at the same time (lesson L232); then one merge of every try ref into main. Nothing is rendered:
// the version is played and measured from its preview by the player and the checks.
const KEPT_ASSETS = 'assets/kept';
const EDIT_UNIT = 'src/rebuild/timeline/edit.json';
const fileKey = path => `files["${path}"]`;
const secondsSince = since => Math.round((Date.now() - since) / 100) / 10;

/** The identity each artifact path of an operations file names, from every op that brings a file in. */
export function identitiesOfOperations(operations) {
  const named = new Map();
  for (const op of operations.ops ?? []) {
    if (typeof op.artifact === 'string' && typeof op.artifact_identity === 'string') named.set(op.artifact, op.artifact_identity);
    if (op.op === 'append-clip' && typeof op.source === 'string' && typeof op.identity === 'string') named.set(op.source, op.identity);
  }
  return named;
}

/**
 * The edit as a version records it: every narration artifact and overlay source_path given as an absolute path is named
 * assets/kept/<its file name>. Newly appended picture spans explicitly named by the operation caller are recorded there too,
 * with their required pinned identity; prior picture references remain unchanged. Answers { edit, assets: [{ path, name,
 * identity | null }] }; one name for two files is refused.
 */
export function recordedEdit(edit, identities, appendedSpans = []) {
  const out = structuredClone(edit);
  const assets = new Map();
  const preservedNames = new Set();
  // Use the recipe owner's same direct/file= name reader without resolving or opening a file: these names belong to the
  // version being recorded. pathResolver joins a relative name to its root, so compare the same normalized path while
  // leaving every original reference byte unchanged (./ and sub/../ must not hide a replaced prefix asset).
  if (appendedSpans.length) namedFiles(edit, name => {
    if (typeof name === 'string' && name && !isAbsolute(name)) preservedNames.add(join(name));
    return null;
  });
  const rename = (path, identity) => {
    const name = `${KEPT_ASSETS}/${basename(path)}`;
    if (appendedSpans.length && preservedNames.has(join(name)))
      refuse(`An appended asset would replace the preserved relative file ${name}; give the new asset a noncolliding filename through its existing keeper before recording this version.`);
    const held = assets.get(name);
    if (held && held.path !== path) refuse(`Two files would be recorded as ${name}: ${held.path} and ${path}.`);
    assets.set(name, { path, name, identity: identity ?? identities.get(path) ?? null });
    return name;
  };
  for (const id of appendedSpans) {
    const matching = (out.spine?.segments ?? []).filter(span => span.id === id);
    const span = matching[0], identity = identities.get(span?.source);
    if (matching.length !== 1 || typeof span?.source !== 'string' || !isAbsolute(span.source) || !IDENTITY.test(identity ?? '') ||
        span.identity !== identity || span.source_identity !== identity)
      refuse(`Appended span ${id} cannot be recorded without its unique source and matching operation/EDL byte identity.`);
    span.source = rename(span.source, identity);
  }
  for (const row of out.audio_graph?.narration ?? []) {
    if (typeof row.artifact === 'string' && isAbsolute(row.artifact)) row.artifact = rename(row.artifact, row.artifact_identity);
  }
  for (const overlay of out.video_overlays ?? []) {
    if (typeof overlay.source_path === 'string' && isAbsolute(overlay.source_path)) overlay.source_path = rename(overlay.source_path, null);
  }
  return { edit: out, assets: [...assets.values()] };
}

/** The request with its thing filled in; refused when it names no head, run, rule database or correction. */
export function versionRequest(request) {
  for (const field of ['database', 'piece', 'head', 'run', 'by']) if (typeof request[field] !== 'string' || !request[field]) refuse(`make-a-version needs ${field}.`);
  if (!Array.isArray(request.rules_from) || !request.rules_from.length) refuse('make-a-version needs rules_from: the databases whose merge_rule rows the merge reads.');
  if (!Array.isArray(request.corrections) || !request.corrections.length) refuse('make-a-version needs at least one correction {name, operations}.');
  const names = new Set();
  for (const correction of request.corrections) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(correction.name ?? '')) refuse(`A correction's name is lowercase words joined by -, not ${JSON.stringify(correction.name)}.`);
    if (names.has(correction.name)) refuse(`Two corrections are named ${correction.name}.`);
    names.add(correction.name);
    absoluteFile(correction.operations ?? '', `correction ${correction.name}'s operations file`);
  }
  return { ...request, thing: request.thing ?? `project_folder:${request.piece.split(':').pop()}` };
}

/** One merge-changes-from-branches operation, run directly; its first JSON line is its answer, and anything but done refuses. */
function mergeOperation(request, toolCall) {
  const program = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'merge-changes-from-branches', 'do-work', 'merge.ts');
  return new Promise((resolveAnswer, reject) => {
    const child = spawn(process.execPath, [program], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TOOL_CALL_COMMAND: JSON.stringify(toolCall) } });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', () => {
      const line = stdout.split('\n').find(text => text.trim().startsWith('{'));
      let answer = null;
      try { answer = line ? JSON.parse(line) : null; } catch { answer = null; }
      if (answer?.status === 'done') resolveAnswer(answer);
      else reject(new Refused(`merge-changes-from-branches ${request.op} answered ${(line ?? stderr).trim().slice(0, 1500)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

/**
 * The files of the version a correction is applied to, read through Files, for an apply that reads a source the edit names (the clip
 * geometry a drawn layer is placed by, a split's or a stack's picture) where this computer does not hold it: the request's head is
 * opened as the player opens a version (openVersion), under the run's own Files read label, and each name it holds is answered as a
 * stream address, read as byte ranges and never copied. Null when this computer holds every source the prior edit names, so nothing
 * is opened. Why (Dec 16 2026): an end card drawn over dec04-forehand-inside-out-release refused because ffprobe could not read
 * sources/C0224.MP4, which the version holds in Files and this computer does not.
 */
export async function baseThroughFiles(request, operationsFile, cache) {
  const { base } = JSON.parse(readFileSync(operationsFile, 'utf8'));
  const edit = JSON.parse(readFileSync(base.edl, 'utf8')), here = pathResolver(base.edl, process.cwd());
  const named = [...(edit.spine?.segments ?? []).flatMap(span => [span.source, ...(span.sources ?? []).map(part => part.source)]),
    ...(edit.audio_graph?.narration ?? []).map(row => row.artifact), ...(edit.video_overlays ?? []).map(layer => layer.source_path)];
  if (!named.some(name => typeof name === 'string' && name && !here(name))) return null;
  const { openVersion } = await import('../../play-an-edit-from-its-recipe/do-work/play-an-edit.mjs');
  const { stopReading } = await import('../../play-an-edit-from-its-recipe/do-work/head.mjs');
  const { runFolderOfThisStep, runReadLabel } = await import('../../play-an-edit-from-its-recipe/do-work/files-road.mjs');
  const opened = await openVersion({ database: request.database, piece: request.thing.split(':').pop(), ref: request.head, cache,
    filesCaller: runReadLabel(runFolderOfThisStep({ ...process.env, WF_RUN: request.run })) });
  return { remote: opened.remote, stop: () => { opened.stream?.stop(); stopReading(); } };
}

/** One correction on its own try ref: branch from the head, apply with no render, keep, record. */
async function versionOfCorrection(request, correction, out, { keeper, toolCall, merge, heldInFiles, openBase }) {
  const ref = `try/${correction.name}`;
  const folder = join(out, correction.name);
  mkdirSync(folder, { recursive: true });
  const who = { database: request.database, thing: request.thing, by: request.by, run: request.run };
  const why = correction.why ?? request.why ?? `correction ${correction.name}`;
  await merge({ ...who, op: 'branch', from: request.head, names: [ref], why }, toolCall);
  const { render, ...operations } = JSON.parse(readFileSync(correction.operations, 'utf8'));
  const job = join(folder, 'operations.json');
  writeFileSync(job, `${JSON.stringify(operations, null, 2)}\n`);
  const applying = Date.now();
  const base = await openBase(request, job, join(folder, 'base-version'));
  try {
    continueByOperations({ operationsFile: job, out: join(folder, 'applied'), heldInFiles, remote: base?.remote ?? null });
  } finally { base?.stop(); }
  const applySeconds = secondsSince(applying);
  const recording = Date.now();
  const { edit, assets } = recordedEdit(JSON.parse(readFileSync(join(folder, 'applied', 'edit.json'), 'utf8')), identitiesOfOperations(operations),
    (operations.ops ?? []).filter(op => op.op === 'append-clip').map(op => op.span));
  const editFile = join(folder, 'edit.json'), planFile = join(folder, 'operations-applied.json');
  writeFileSync(editFile, `${JSON.stringify(edit, null, 2)}\n`);
  cpSync(join(folder, 'applied', 'operations-applied.json'), planFile);
  const [editIdentity, planIdentity, ...assetIdentities] = await Promise.all([
    keeper.keepBytes(new Uint8Array(readFileSync(editFile))),
    keeper.keepBytes(new Uint8Array(readFileSync(planFile))),
    ...assets.map(asset => asset.identity ?? keeper.keepBytes(new Uint8Array(readFileSync(asset.path)))),
  ]);
  const set = { [fileKey(EDIT_UNIT)]: editIdentity, [fileKey(`src/rebuild/timeline/plans/${ref}.json`)]: planIdentity };
  assets.forEach((asset, index) => { set[fileKey(asset.name)] = assetIdentities[index]; });
  const note = { step: 'edit#continue', piece_id: request.piece, operations: correction.note ?? (operations.ops ?? []).map(op => op.op) };
  const recorded = await merge({ ...who, op: 'record', ref, parent: request.head, set, note, why }, toolCall);
  return { name: correction.name, ref, version: recorded.version, edit: editFile, plan_file: planFile,
    timeline: join(folder, 'applied', 'timeline.json'), apply_seconds: applySeconds, record_seconds: secondsSince(recording) };
}

/**
 * make-a-version: request {database, piece, thing?, head, run, by, rules_from, why?, corrections: [{name, operations, note?, why?}]};
 * out is a new folder of the run's own. Answers {version, ref: main, fast_forward, corrections, merge_seconds, seconds, edit,
 * receipt, plan_file, timeline} (the last four only for a single correction, whose edit is the merged one).
 */
export async function makeVersionFromHead({ request: given, out }, {
  keeper = keptBytesHere(), toolCall = [accountCommandHere(), 'run-a-tool'], merge = mergeOperation, heldInFiles = filesHoldsHere, openBase = baseThroughFiles,
} = {}) {
  const request = versionRequest(given);
  absoluteFile(out, 'the output folder');
  if (existsSync(out) && readdirSync(out).length) refuse('The output folder is not empty; give a new folder.');
  const started = Date.now();
  const made = await Promise.all(request.corrections.map(correction => versionOfCorrection(request, correction, out, { keeper, toolCall, merge, heldInFiles, openBase })));
  const only = made.length === 1 ? made[0] : null;
  const refs = made.map(correction => correction.ref);
  // An experiment stays on its try ref and main does not move (merge: false): one correction answers its own version on it.
  if (request.merge === false) {
    return {
      ok: true, status: 'versions_made_on_try_refs', version: only?.version ?? null, ref: only?.ref ?? null, fast_forward: null,
      corrections: made.map(({ timeline, ...rest }) => rest), merge_seconds: 0, seconds: secondsSince(started),
      edit: only?.edit ?? null, receipt: only?.plan_file ?? null, plan_file: only?.plan_file ?? null, timeline: only?.timeline ?? null,
    };
  }
  const merging = Date.now();
  const merged = await merge({ database: request.database, thing: request.thing, by: request.by, run: request.run, op: 'merge', from: refs,
    into: 'main', required: refs, rules_from: request.rules_from, why: request.why ?? `corrections ${refs.join(', ')} onto main` }, toolCall);
  return {
    ok: true, status: 'version_made', version: merged.version, ref: 'main', fast_forward: merged.fast_forward ?? null,
    corrections: made.map(({ timeline, ...rest }) => rest), merge_seconds: secondsSince(merging), seconds: secondsSince(started),
    edit: only?.edit ?? null, receipt: only?.plan_file ?? null, plan_file: only?.plan_file ?? null, timeline: only?.timeline ?? null,
  };
}

const secondsNow = () => Math.round(Date.now()) / 1000;

/**
 * The four facts of an accept, which grade_rule:an-accepted-cut-was-rendered-once-after-accept-from-540p-previews reads and the version
 * of the piece that was accepted carries in its note: accepted_at_s (when the person accepted), full_render_count (every full-size render
 * of the piece up to and with this one), first_full_render_at_s (when the first of them began) and largest_review_height (the tallest
 * picture the person looked at before accepting). They are read from the revisions' receipts, never typed: a revision whose render was
 * a preview counts its measured height; one rendered full size counts as a full render at its own time.
 */
export function acceptFacts({ receipts, acceptedAtS, thisRenderAtS }) {
  const previews = receipts.filter(receipt => receipt.rendered?.role === 'preview');
  const full = receipts.filter(receipt => receipt.rendered?.role === 'final').map(receipt => Date.parse(receipt.applied_at) / 1000);
  return acceptFactsOf({
    acceptedAtS, thisRenderAtS, earlierFullRenders: full.length, firstEarlierFullRenderAtS: full.length ? Math.min(...full) : null,
    largestReviewHeight: Math.max(0, ...previews.map(receipt => receipt.rendered.measured?.height ?? 0)),
  });
}

/** The four facts from their counts: the one place they are named, for a revision (receipts) and for a version (its earlier versions' notes). */
export function acceptFactsOf({ acceptedAtS, thisRenderAtS, earlierFullRenders, firstEarlierFullRenderAtS, largestReviewHeight }) {
  return {
    accepted_at_s: acceptedAtS,
    full_render_count: earlierFullRenders + 1,
    first_full_render_at_s: Math.min(firstEarlierFullRenderAtS ?? thisRenderAtS, thisRenderAtS),
    largest_review_height: largestReviewHeight,
  };
}

/**
 * Accept a previewed revision: render its saved edit once at the edit's own size. The job is that revision's operations-applied.json,
 * or {version: 1, receipt, reviewed?: [every earlier revision's operations-applied.json the person looked at], accepted_at_s?} (when the
 * person accepted, in seconds; default the moment this render is asked for). The revision's edit is checked against the identity its
 * receipt recorded, nothing is applied again. Writes cut.mp4 and final-rendered.json (cut-render-final/1) with made [{file_identity,
 * kind, piece}] for the step that keeps it, and `accept` (acceptFacts) for the note of the accepted version.
 */
export function renderFinalOfRevision({ receiptFile, out }) {
  absoluteFile(receiptFile, 'the revision receipt');
  absoluteFile(out, 'the output folder');
  const finalPath = join(out, 'final-rendered.json');
  if (existsSync(finalPath)) refuse('This folder already holds a final render receipt; give a new folder.');
  const asked = JSON.parse(readFileSync(receiptFile, 'utf8'));
  let acceptedAtS = null, reviewedFiles = [];
  if (asked.protocol !== 'cut-edit-operations/1') {
    fields(asked, ['version', 'receipt', 'reviewed', 'accepted_at_s'], 'the accept job');
    if (asked.version !== 1) refuse('The accept job version must be 1.');
    receiptFile = absoluteFile(asked.receipt, 'the accept job receipt');
    reviewedFiles = (asked.reviewed ?? []).map((file, at) => absoluteFile(file, `the accept job reviewed[${at}]`));
    if (asked.accepted_at_s !== undefined && !(Number.isFinite(asked.accepted_at_s) && asked.accepted_at_s > 0)) refuse('accepted_at_s must be the seconds the person accepted at.');
    acceptedAtS = asked.accepted_at_s ?? null;
  }
  const raw = readFileSync(receiptFile), receipt = JSON.parse(raw.toString('utf8'));
  if (receipt.protocol !== 'cut-edit-operations/1' || !object(receipt.edl) || typeof receipt.render_workshop !== 'string') refuse('The file is not a revision receipt that named a Workshop to render with.');
  const edlBytes = readFileSync(receipt.edl.file), edlIdentity = makeHashCodeHexFromBytes(edlBytes);
  if (edlIdentity !== receipt.edl.identity) refuse(`The revision's edit changed: ${receipt.edl.file} is ${edlIdentity}, not ${receipt.edl.identity}.`);
  if (!object(receipt.render_limits) || typeof receipt.render_limits.file !== 'string') refuse('The revision receipt names no render_limits: its edit was never measured against the seen minimums, so it is not rendered.');
  refuseBriefShowing({ edlPath: receipt.edl.file, workshop: receipt.render_workshop, limits: receipt.render_limits.file });
  const reviewed = [...new Set([receiptFile, ...reviewedFiles])].map(file => {
    const held = JSON.parse(readFileSync(file, 'utf8'));
    if (held.protocol !== 'cut-edit-operations/1' || held.piece !== receipt.piece) refuse(`${file} is not a revision receipt of the piece ${receipt.piece}.`);
    return held;
  });
  const thisRenderAtS = secondsNow();
  if (acceptedAtS !== null && acceptedAtS > thisRenderAtS) refuse('accepted_at_s is later than now: the person cannot have accepted after this render was asked for.');
  mkdirSync(out, { recursive: true });
  const rendered = renderEdit({ edl: JSON.parse(edlBytes.toString('utf8')), renderer: rendererOf(receipt.render_workshop, 'the receipt render_workshop'), out, final: true });
  const result = {
    protocol: 'cut-render-final/1', status: 'rendered', ok: true, rendered_at: new Date().toISOString(), piece: receipt.piece, kind: receipt.kind,
    revision: { receipt: receiptFile, identity: makeHashCodeHexFromBytes(raw) }, edl: receipt.edl, rendered,
    accept: acceptFacts({ receipts: reviewed, acceptedAtS: acceptedAtS ?? thisRenderAtS, thisRenderAtS }),
    made: [{ file_identity: rendered.identity, kind: receipt.kind, piece: receipt.piece }], approved: false,
  };
  writeFileSync(finalPath, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  return { ...result, receipt: finalPath };
}

/**
 * Refuse an edit that names a file by where it lives. Every file a version's edit uses (a source, a layer, a voice take, a look,
 * words, a geometry table) is named by what its version's file map holds for it, a Files identity or the saved text itself, so
 * the version renders the same from any folder on any computer. A name that is a file only on the computer that made the edit is
 * refused with the field it is in.
 */
export function refuseFilesNamedByLocation(edit, resolveFile, heldNames) {
  const bare = filesNamedByLocation(edit, resolveFile, heldNames);
  if (bare.length) refuse(`The version names ${bare.length} file${bare.length === 1 ? '' : 's'} by where it lives, not by its Files identity in the version's file map, so it would not render the same elsewhere: ${[...new Set(bare)].slice(0, 8).join('; ')}. Keep each file in Files and name it by identity in the edit's version.`);
}

/** Each file the edit names by where it lives, as "field: name"; [] when every file is named by what the version's file map holds. */
export function filesNamedByLocation(edit, resolveFile, heldNames) {
  const bare = [];
  const walk = (value, field) => {
    if (typeof value === 'string') {
      for (const [name] of namedFiles(value, resolveFile)) if (!resolveFile.identityOf(name) && !heldNames.has(name)) bare.push(`${field || 'edit'}: ${name}`);
    } else if (Array.isArray(value)) value.forEach((item, at) => walk(item, `${field}[${at}]`));
    else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) walk(inner, field ? `${field}.${key}` : key);
  };
  walk(edit, '');
  return [...new Set(bare)];
}

/** The names an edit holds replaced by where each is read: a stream address for a recording Files holds, a path for a saved table. */
function withAddresses(value, resolveFile) {
  const walk = item => {
    if (typeof item === 'string') return resolveFile(item) ?? item;
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]));
    return item;
  };
  return walk(value);
}

/**
 * Accept a version of a piece: render its saved edit once at the edit's own size. The version is read the way the player reads it
 * (openVersion: the edit by its Files identity, the recordings it names as Files stream addresses), so nothing is rendered from a
 * receipt or a path, and the same version always renders the same cut. The edit is measured against the person's limits first,
 * as renderFinalOfRevision does. The four accept facts come from the piece's earlier final render things (kind render, facts.piece_id
 * naming the piece: their facts.full_render_count and facts.first_full_render_at_s) and from the preview height the player plays
 * (previewEncode), not from receipts or version notes. A render thing already made of this version (facts.version_head) is adopted:
 * its bytes are the render, nothing is rendered again. Writes cut.mp4 (unless adopted) and final-rendered.json (cut-render-final/1,
 * as renderFinalOfRevision writes it, with `version` naming the version rendered and `facts`, what keep-a-thing writes on the render
 * thing in the run that keeps the bytes) for the step that keeps it.
 */
export async function renderFinalOfVersion({ database, piece, ref, cache, out, limits, acceptedAtS = null, renderedAtS = null }, reads) {
  absoluteFile(out, 'the output folder');
  absoluteFile(limits, 'the render limits file');
  absoluteFile(cache, 'the cache folder');
  const finalPath = join(out, 'final-rendered.json');
  if (existsSync(finalPath)) refuse('This folder already holds a final render receipt; give a new folder.');
  const { askDatabase } = await import('../../play-an-edit-from-its-recipe/do-work/head.mjs');
  const { openVersion } = await import('../../play-an-edit-from-its-recipe/do-work/play-an-edit.mjs');
  const { renderEdlAsync } = await import('../../media-composition/do-work/render-an-edit.mjs');
  const { stopReading } = await import('../../play-an-edit-from-its-recipe/do-work/head.mjs');
  const asks = reads?.ask ?? askDatabase;
  const opened = await openVersion({ database, piece, ref, cache }, reads);
  try {
    const workshop = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    refuseBriefShowing({ edlPath: opened.editFile, workshop, limits });
    const thing = `project_folder:${piece}`;
    // The piece's earlier final renders are things of kind render whose facts.piece_id names the piece; the version a render is of
    // is facts.version_head (the 11 characters 1f: and 8 hex). A render already made of this version is adopted, never made again.
    const pieceThings = (await asks(database, "select facts from things where kind = 'render' and facts->>'role' = 'final' and facts->>'piece_id' like $1", [`thing:%:piece:${piece}`])).map(row => row.facts ?? {});
    const versionHead = opened.head.head.slice(0, 11);
    const adopted = pieceThings.find(facts => facts.version_head === versionHead && IDENTITY.test(facts.file_identity ?? '')) ?? null;
    const counted = pieceThings.filter(facts => facts.version_head !== versionHead);
    const counts = counted.map(facts => Number(facts.full_render_count)).filter(Number.isFinite);
    const firsts = counted.map(facts => Number(facts.first_full_render_at_s)).filter(Number.isFinite);
    // An adopted render was made earlier: renderedAtS (seconds, from the receipt that made it) is when, else now.
    const thisRenderAtS = adopted && Number.isFinite(renderedAtS) && renderedAtS > 0 && renderedAtS <= secondsNow() ? renderedAtS : secondsNow();
    if (acceptedAtS !== null && !(Number.isFinite(acceptedAtS) && acceptedAtS > 0 && acceptedAtS <= secondsNow())) refuse('accepted_at_s must be the seconds the person accepted at, not later than now.');
    const resolveFile = pathResolver(opened.editFile, opened.root, opened.remote);
    // An adopted render already exists, so what the edit names by location cannot stop it; it is reported so the version can be fixed.
    const heldNames = new Set(Object.keys(opened.head.files ?? {}));
    if (!adopted) refuseFilesNamedByLocation(opened.edit, resolveFile, heldNames);
    const byLocation = adopted ? filesNamedByLocation(opened.edit, resolveFile, heldNames) : [];
    const editIdentity = opened.head.editIdentity;
    let render;
    if (adopted) {
      render = { identity: adopted.file_identity, role: 'final', edl_identity: editIdentity, adopted: true, seconds: 0, measured: { duration_seconds: adopted.duration_s ?? null, width: adopted.width ?? null, height: adopted.height ?? null } };
    } else {
      mkdirSync(join(out, 'render-work'), { recursive: true });
      const edl = withAddresses(opened.edit, resolveFile);
      const started = Date.now();
      const measured = await renderEdlAsync(edl, join(out, 'cut.mp4'), { workdir: join(out, 'render-work'), cwd: opened.root });
      render = { file: join(out, 'cut.mp4'), identity: identityOfFile(join(out, 'cut.mp4')), role: 'final', edl_identity: editIdentity, adopted: false, seconds: Math.round((Date.now() - started) / 10) / 100, measured };
    }
    mkdirSync(out, { recursive: true });
    const accept = acceptFactsOf({
      acceptedAtS: acceptedAtS ?? adopted?.accepted_at_s ?? thisRenderAtS, thisRenderAtS, earlierFullRenders: counts.length ? Math.max(...counts) : 0,
      firstEarlierFullRenderAtS: firsts.length ? Math.min(...firsts) : null,
      largestReviewHeight: previewEncode(opened.edit.encode?.width ?? 1080, opened.edit.encode?.height ?? 1920).height,
    });
    const result = {
      protocol: 'cut-render-final/1', status: 'rendered', ok: true, rendered_at: new Date().toISOString(), piece: thing, kind: 'Video',
      version: { ref, id: opened.head.head, generation: opened.head.generation },
      edl: { identity: editIdentity },
      rendered: render,
      names_by_location: byLocation,
      accept,
      // What keep-a-thing writes on the render thing in the same run that keeps the bytes: the four accept facts and the version.
      facts: { ...accept, version_head: versionHead, file_identity: render.identity, role: 'final' },
      made: [], approved: false,
    };
    result.made = [{ file_identity: result.rendered.identity, kind: result.kind, piece: result.piece }];
    writeFileSync(finalPath, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
    return { ...result, receipt: finalPath };
  } finally {
    opened.stream?.stop();
    if (!reads?.ask) stopReading();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (![4, 6].includes(args.length) || args[0] !== '--settings' || args[2] !== '--out' || (args.length === 6 && (args[4] !== '--phase' || !['prepare', 'inspect-companions', 'repair-companions', 'apply-operations', 'dry-run-operations', 'render-final'].includes(args[5])))) refuse('Usage: prepare-revision.mjs --settings OWNER_REVISION_JSON|OPERATIONS_JSON --out NEW_REPORT_FOLDER [--phase prepare|inspect-companions|repair-companions|apply-operations|dry-run-operations|render-final]');
    const options = { settingsFile: resolve(args[1]), out: resolve(args[3]) };
    const result = args[5] === 'apply-operations' ? continueByOperations({ operationsFile: options.settingsFile, out: options.out })
      : args[5] === 'dry-run-operations' ? continueByOperations({ operationsFile: options.settingsFile, out: options.out, dryRun: true })
      : args[5] === 'render-final' ? renderFinalOfRevision({ receiptFile: options.settingsFile, out: options.out })
      : args.length === 4 || args[5] === 'prepare' ? prepareRevision(options) : revisionCompanions({ ...options, repair: args[5] === 'repair-companions' });
    console.log(JSON.stringify({ result }));
  } catch (error) { console.log(JSON.stringify({ error: error.message })); process.exitCode = 1; }
}
