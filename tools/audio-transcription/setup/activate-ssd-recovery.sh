#!/bin/sh
# Reviewed, one-time owner handoff. This registers two separate source artifacts
# and approves five existing held names to the inventory source. It runs no
# transcription, store request, upload, deletion, or model installation.
set -eu
exec '/Users/brianakhtar/Library/Application Support/Trillion/computer/persons/90bc0c6e3edc5cd6e795b5bc_jg1sSncvKhvipuILwQX7RFm51J1ByhOH/tool-programs/83953e43803ef8cc00a350d6bc55d5f466281ea51268c8d06740dde84b8e3333/bin/node' --input-type=module - <<'SSD_RECOVERY_NODE'
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const PIN = 'f596fa0076f6c620';
const RECEIPTS = '/Users/brianakhtar/.local/state/empty-a-drive/1tb-ssd/activation-receipts';
const EXPECTED_NAMES = ['files-store-key-id', 'files-store-secret', 'files-store-endpoint', 'files-store-bucket', 'files-store-region'].sort();
const SOURCES = [
  {
    label: 'ssd-transcription-recovery-20261205',
    root: '/Users/brianakhtar/.local/state/ssd-recovery/validation/source-projection-results/83afe0300e37-2026-12-05T03-21-47Z/source',
    runtime: 'abc2a256c817065115005b3f707625972a29ceb3',
    packaging: '83afe0300e37f0280d74ca404d00bafd45daf17e',
    manifest: 'da12c68cbd6d5b3ea8d0f9407d966f846b4ad4cd59b905beded27fc29f08b1b2',
    tool: 'tool:transcribe-a-staged-recording-recovery',
    request: 'ssd-transcription-place-83afe0300e37-20261205',
    names: [],
  },
  {
    label: 'ssd-inventory-recovery-20261205',
    root: '/Users/brianakhtar/.local/state/ssd-recovery/validation/inventory-source-results/342498fe3729-2026-12-05T03-30-15Z/source',
    runtime: 'def53c5f606265bee19d24151328ec9806377425',
    packaging: '342498fe37298ae169b99a321ea6a914a9d7a5f4',
    manifest: 'a749f97b685ddc817b6d2548655303f5b72823d852892f1ed1977e6cb49b3b2d',
    tool: 'tool:verify-expected-stored-objects-recovery',
    request: 'ssd-inventory-place-342498fe3729-20261205',
    names: EXPECTED_NAMES,
  },
];
const APPROVAL_KEY = 'ssd-inventory-approve-five-342498fe3729-20261205';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const attempt = `${stamp}-${randomUUID().slice(0, 8)}`;
let folder, lock, sequence = 0;
const observed = [];
const requireThat = (yes, message) => { if (!yes) throw new Error(message); };
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const namesOf = value => {
  requireThat(Array.isArray(value) && value.every(x => typeof x === 'string') && new Set(value).size === value.length, 'The source approval response has an invalid names list.');
  return [...value].sort();
};

function verifySource(source) {
  requireThat(fs.lstatSync(source.root).isDirectory() && !fs.lstatSync(source.root).isSymbolicLink(), `The source is not an ordinary directory: ${source.label}`);
  const manifestPath = path.join(source.root, 'source-manifest.json');
  requireThat(fs.lstatSync(manifestPath).isFile() && !fs.lstatSync(manifestPath).isSymbolicLink(), 'The source manifest is not an ordinary file.');
  const bytes = fs.readFileSync(manifestPath);
  requireThat(hash(bytes) === source.manifest, `The source manifest changed: ${source.label}`);
  const manifest = JSON.parse(bytes);
  requireThat(manifest.runtime_commit === source.runtime && manifest.packaging_commit === source.packaging && manifest.projected_tool_id === source.tool && manifest.grants_changed === false, 'The source manifest does not describe the reviewed artifact.');
  const entries = [...manifest.copied_files, manifest.projected_card, manifest.projected_pins];
  const expected = new Set(['source-manifest.json']);
  for (const entry of entries) {
    requireThat(typeof entry.path === 'string' && !path.isAbsolute(entry.path) && entry.path.split('/').every(part => part !== '' && part !== '.' && part !== '..') && !expected.has(entry.path), 'The source manifest contains an unsafe or repeated path.');
    expected.add(entry.path);
  }
  const actual = [];
  function walk(directory, relative = '') {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${item.name}` : item.name;
      requireThat(!item.isSymbolicLink(), `A source entry became a symbolic link: ${source.label}/${rel}`);
      if (item.isDirectory()) walk(path.join(directory, item.name), rel);
      else { requireThat(item.isFile(), 'A source contains a non-file entry.'); actual.push(rel); }
    }
  }
  walk(source.root);
  requireThat(same(actual.sort(), [...expected].sort()), `The source file inventory changed: ${source.label}`);
  for (const entry of entries) {
    const data = fs.readFileSync(path.join(source.root, entry.path));
    requireThat(data.length === entry.bytes && hash(data) === entry.sha256, `A reviewed source file changed: ${source.label}/${entry.path}`);
  }
  return manifest;
}

function operation(name, method, input, requestKey = `ssd-activation-${attempt}-${name}`) {
  const prefix = path.join(folder, `${String(++sequence).padStart(2, '0')}-${name}`);
  const args = ['run-an-engine-operation', method, '-', '--json', '--pin', PIN, '--request-key', requestKey];
  fs.writeFileSync(`${prefix}.request.json`, JSON.stringify({ method, input, pins: [PIN], request_key: requestKey }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const result = spawnSync('trillion', args, { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  fs.writeFileSync(`${prefix}.stdout.json`, result.stdout ?? '', { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(`${prefix}.stderr.log`, result.stderr ?? '', { flag: 'wx', mode: 0o600 });
  observed.push({ method, request_key: requestKey, status: result.status, signal: result.signal ?? null, receipt: prefix });
  requireThat(!result.error && result.status === 0, `${method} did not succeed. Its request key and refusal are in ${prefix}.stderr.log. Do not use a new mutation key for an unknown outcome.`);
  let answer;
  try { answer = JSON.parse(result.stdout); } catch { throw new Error(`${method} did not return the documented JSON answer. See ${prefix}.stdout.json.`); }
  requireThat(answer && typeof answer === 'object' && !Array.isArray(answer) && !answer.error && !answer.code && !answer.pending, `${method} returned a refusal or pending answer.`);
  return answer;
}

function readNames(source, label) {
  const answer = operation(label, 'secrets:sources', { source: source.label });
  requireThat(answer.source === source.label, 'The approval response names a different source.');
  const names = namesOf(answer.names);
  requireThat(names.length === 0 || same(names, source.names), `The source already has unexpected approvals: ${source.label}. Nothing will replace or merge them.`);
  return names;
}

function activate() {
  // Both complete artifacts are checked before the first native operation.
  const manifests = SOURCES.map(verifySource);
  fs.mkdirSync(RECEIPTS, { recursive: true, mode: 0o700 });
  requireThat(!fs.lstatSync(RECEIPTS).isSymbolicLink(), 'The receipt directory must not be a symbolic link.');
  const lockPath = path.join(RECEIPTS, 'activation.lock');
  lock = fs.openSync(lockPath, 'wx', 0o600);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, attempt }) + '\n');
  folder = path.join(RECEIPTS, attempt);
  fs.mkdirSync(folder, { mode: 0o700 });
  const started = path.join(RECEIPTS, 'mutation-started.json');
  requireThat(!fs.existsSync(started), 'A previous activation reached the mutation phase. Inspect its saved request receipts before taking further action; this handoff will not rerun it.');
  const before = SOURCES.map((source, i) => readNames(source, `before-approvals-${i}`));
  requireThat(before.every(names => names.length === 0), 'A proposed new source already has approvals. They are preserved; choose no replacement or merge.');

  for (let i = 0; i < SOURCES.length; i++) {
    const source = SOURCES[i];
    // Native non-search listing is strictly ordered by key, greater than after.
    // The first key after this exact prefix either belongs to this source or
    // is past its whole range. Ranked search is not used as an inventory.
    const prefix = `${source.label}/`;
    const found = operation(`before-source-${i}`, 'tools:list', { after: prefix, runs_here: false, fields: ['key'], limit: 1 });
    requireThat(Array.isArray(found.tools) && found.tools.length <= 1 && !Object.hasOwn(found, 'more') && found.tools.every(row => typeof row.key === 'string' && row.key > prefix), 'The catalogue did not follow its ordered-key contract.');
    requireThat(!found.tools.some(row => row.key.startsWith(prefix)), `The new source label is already in use: ${source.label}`);
    requireThat(found.unavailable === undefined || (Array.isArray(found.unavailable) && found.unavailable.every(row => typeof row.source === 'string' && row.source !== source.label)), `The catalogue could not establish the proposed new source label: ${source.label}`);
  }

  // A placement replay proves a past result, not the current code binding.
  // Keep this marker even on failure and require inspection before any retry.
  fs.writeFileSync(started, JSON.stringify({ attempt, receipt_directory: folder, created_at: new Date().toISOString(), placement_keys: SOURCES.map(s => s.request), approval_key: APPROVAL_KEY }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  for (let i = 0; i < SOURCES.length; i++) {
    const source = SOURCES[i];
    console.error(`Registering ${source.label} on the Mac.`);
    verifySource(source);
    const placed = operation(`place-${i}`, 'tools:place', { source: source.label, place: { at: source.root }, packages: 'tools' }, source.request);
    requireThat(placed.source === source.label && placed.place?.at === source.root && placed.packages === 'tools' && placed.tools === 1 && placed.sealed === true && !placed.before && !placed.left_out?.length, 'The registration did not seal exactly the reviewed new source.');
    const keptNames = namesOf(placed.approvals_kept ?? []);
    requireThat(same(keptNames, before[i]), 'The approval list changed during registration.');
    const live = operation(`read-tool-${i}`, 'tools:list', { tool: `${source.label}/${source.tool}`, on_your_computer: true });
    const card = JSON.parse(fs.readFileSync(path.join(source.root, manifests[i].projected_card.path), 'utf8'));
    const row = card.records[0].payload;
    requireThat(live.key === `${source.label}/${source.tool}` && live.source?.label === source.label && live.runs_here === true && same(live.input_schema, row.input_schema) && same(live.output_schema, row.output_schema) && same(live.credential_mounts ?? [], row.invoke.key ?? []), 'The live tool contract or availability does not match the reviewed source.');
  }

  const inventory = SOURCES[1];
  const current = readNames(inventory, 'immediate-before-approval');
  if (current.length === 0) {
    console.error('Approving only the five existing Files-store aliases for the inventory source.');
    const approved = operation('approve-inventory', 'secrets:sources', { source: inventory.label, names: EXPECTED_NAMES }, APPROVAL_KEY);
    const wasEmpty = Object.hasOwn(approved, 'before_names') && (approved.before_names === null || same(namesOf(approved.before_names), []));
    requireThat(approved.source === inventory.label && wasEmpty && same(namesOf(approved.names), EXPECTED_NAMES), 'The approval write did not have the expected before/after names. Stop here; do not rewrite approvals.');
  }
  for (let i = 0; i < SOURCES.length; i++) {
    requireThat(same(readNames(SOURCES[i], `after-approvals-${i}`), SOURCES[i].names), 'The final source approval readback did not match.');
  }
  const receipt = { status: 'activated', finished_at: new Date().toISOString(), computer: PIN, sources: SOURCES.map(s => ({ source: s.label, tool: `${s.label}/${s.tool}`, manifest_sha256: s.manifest, approved_names: s.names })), receipt_directory: folder, operations: observed, inference_run: false, store_verification_run: false };
  fs.writeFileSync(path.join(folder, 'activation-result.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ status: receipt.status, receipt: path.join(folder, 'activation-result.json'), next: 'The prepared transcription and store-verification checks can now run.' }, null, 2));
}

// The operation API has no conditional expected-names field. Its returned
// before_names detects a concurrent approval change, but is not atomic CAS.
// Run once as the signed-in owner, with no other source-registration or approval
// editor for these labels; neither placement nor approval has a CAS contract.
try {
  activate();
} catch (error) {
  if (folder) fs.writeFileSync(path.join(folder, 'activation-result.json'), JSON.stringify({ status: 'stopped', stopped_at: new Date().toISOString(), message: error.message, operations: observed }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.error(`Activation stopped: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (lock !== undefined) { fs.closeSync(lock); fs.unlinkSync(path.join(RECEIPTS, 'activation.lock')); }
}
SSD_RECOVERY_NODE
