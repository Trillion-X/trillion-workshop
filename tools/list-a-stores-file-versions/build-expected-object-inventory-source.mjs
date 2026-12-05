// Build the temporary, single-tool source for the independently checked SSD object-inventory repair.
// This is a packaging operation. It never registers a source, runs inference, reads credentials,
// changes the installed Workshop, or grants a capability. The native engine still resolves the
// unchanged pinned-package entries and enforces the original held-value approvals and host fences.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const RUNTIME_COMMIT = 'def53c5f606265bee19d24151328ec9806377425';
export const ORIGINAL_TOOL = 'tool:list-a-stores-file-versions';
export const PROJECTED_TOOL = 'tool:verify-expected-stored-objects-recovery';
const CARD = 'what-this-tool-does-and-how-to-run-it.json';
const CARD_PATH = `tools/list-a-stores-file-versions/${CARD}`;
const PINS_PATH = 'pinned-files.json';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const blobSha = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const clone = value => JSON.parse(JSON.stringify(value));
const refuse = words => { throw new Error(`Source projection refused: ${words}`); };
const inside = (root, at) => at === root || at.startsWith(root + path.sep);
const ordinary = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(value);
const relative = value => typeof value === 'string' && value.length > 0 && !path.isAbsolute(value)
  && !/[\\\0]/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..');
const git = (root, args) => execFileSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

function treeAt(root, commit) {
  const entries = new Map();
  for (const item of git(root, ['ls-tree', '-rz', '--full-tree', commit]).toString('utf8').split('\0').filter(Boolean)) {
    const at = item.indexOf('\t');
    const [mode, kind, hash] = item.slice(0, at).split(' ');
    if (at < 0 || !/^[0-9a-f]{40}$/.test(hash)) refuse('the runtime commit has no readable Git tree');
    entries.set(item.slice(at + 1), { mode, kind, hash });
  }
  return entries;
}

function sourceFile(root, relativePath, tree) {
  const entry = tree.get(relativePath);
  if (!entry || entry.kind !== 'blob' || !['100644', '100755'].includes(entry.mode)) refuse('a declared source file is not an ordinary file in the runtime commit');
  const at = path.join(root, relativePath);
  if (!lstatSync(at).isFile() || realpathSync(at) !== at) refuse('a declared source file is a link or is not a regular file');
  const bytes = readFileSync(at);
  if (blobSha(bytes) !== entry.hash) refuse('declared source bytes differ from the independently checked runtime commit');
  return { bytes, git_blob: entry.hash, executable: entry.mode === '100755' };
}

function selectedFiles(root, packageName, selected, tree) {
  const result = [];
  const visit = relativePath => {
    const at = path.join(root, relativePath);
    let info;
    try { info = lstatSync(at); }
    catch (error) { if (error.code === 'ENOENT') refuse('a declared runtime path is missing from the checkout'); throw error; }
    if (info.isSymbolicLink() || realpathSync(at) !== at) refuse('a declared source path passes through a link');
    if (info.isDirectory()) {
      for (const name of readdirSync(at).sort(byBytes)) visit(`${relativePath}/${name}`);
    } else if (info.isFile()) {
      result.push({ path: relativePath, ...sourceFile(root, relativePath, tree) });
    } else refuse('a declared source path is not an ordinary file or directory');
  };
  for (const one of selected) {
    if (!relative(one)) refuse('a package path is not a bounded relative path');
    const selectedPath = `tools/${packageName}/${one}`;
    const expected = [...tree.keys()].filter(name => name === selectedPath || name.startsWith(selectedPath + '/'));
    if (!expected.length) refuse('a declared runtime path is absent from the pinned Git tree');
    const start = result.length;
    visit(selectedPath);
    const seen = new Set(result.slice(start).map(file => file.path));
    if (expected.some(name => !seen.has(name))) refuse('a tracked member of a declared runtime directory is missing from the checkout');
  }
  return result;
}

// The native catalog adds a source manifest's first-run-word program and named packages to a
// row only when that name is not already declared there. Project that same closure, including
// the target of a program alias, without adding a program or package to the raw tool payload.
// See trillion-rust tool_runs/tools/pinned_files.rs Manifest::apply and Manifest::program.
function projectPins(row, original) {
  const projected = { programs: {}, packages: {} };
  const first = row.invoke.run?.[0];
  const program = original.programs?.[first];
  if (typeof first !== 'string' || !program || typeof program !== 'object') refuse('the first run word has no shared pinned program');
  if (!Object.hasOwn(row.invoke.programs ?? {}, first)) {
    projected.programs[first] = clone(program);
    if (program.same_as !== undefined) {
      const target = original.programs?.[program.same_as];
      if (typeof program.same_as !== 'string' || !target || typeof target !== 'object' || target.same_as !== undefined) {
        refuse('the pinned program alias has no direct declared target');
      }
      projected.programs[program.same_as] = clone(target);
    }
  }
  for (const item of row.invoke.files.package_files) {
    for (const name of item.packages ?? []) {
      if (Object.hasOwn(row.invoke.packages ?? {}, name)) continue;
      const pkg = original.packages?.[name];
      if (!pkg || typeof pkg !== 'object') refuse('a named engine package has no shared pinned declaration');
      projected.packages[name] = clone(pkg);
    }
  }
  return projected;
}

// Reproduce only the manifest's additive catalog projection, so the artifact proves that its
// smaller manifest gives this row exactly the same executable/package declarations as the
// checked source's full manifest. This does not replace the engine's own validation or hashes.
function withPins(row, pins) {
  const result = clone(row);
  const invoke = result.invoke;
  const first = invoke.run?.[0];
  const program = pins.programs?.[first];
  if (program) (invoke.programs ??= {})[first] ??= clone(program.same_as ? pins.programs[program.same_as] : program);
  for (const item of invoke.files.package_files) for (const name of item.packages ?? []) {
    if (pins.packages?.[name]) (invoke.packages ??= {})[name] ??= clone(pins.packages[name]);
  }
  return result;
}

export function buildScopedSource({ checkout, out, packagingCommit, runtimeCommit = RUNTIME_COMMIT }) {
  if (!/^[0-9a-f]{40}$/.test(runtimeCommit ?? '') || !/^[0-9a-f]{40}$/.test(packagingCommit ?? '')) refuse('give full runtime and packaging commit ids');
  if (!path.isAbsolute(checkout ?? '') || !path.isAbsolute(out ?? '')) refuse('the checkout and output must be absolute paths');
  const root = realpathSync(checkout);
  if (root !== path.resolve(checkout)) refuse('the checkout path must be its real path');
  const target = path.resolve(out);
  if (inside(root, target)) refuse('the source artifact must be outside the checked repository');
  if (realpathSync(path.dirname(target)) !== path.dirname(target)) refuse('the output parent must be an existing real directory');
  try { lstatSync(target); refuse('the output already exists; nothing is overwritten'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (git(root, ['rev-parse', 'HEAD']).toString().trim() !== packagingCommit) refuse('the checkout is not the declared packaging commit');
  git(root, ['merge-base', '--is-ancestor', runtimeCommit, packagingCommit]);
  const tree = treeAt(root, runtimeCommit);
  const originalCard = sourceFile(root, CARD_PATH, tree);
  const originalPins = sourceFile(root, PINS_PATH, tree);
  const fullPins = JSON.parse(originalPins.bytes.toString('utf8'));
  const card = JSON.parse(originalCard.bytes.toString('utf8'));
  const matches = card.records?.filter(record => record.payload?.id === ORIGINAL_TOOL) ?? [];
  if (matches.length !== 1) refuse('the runtime commit must hold exactly one original inventory row');
  const record = matches[0];
  const row = record.payload;
  const heldDeclarations = ['-key-id', '-secret', '-endpoint', '-bucket', '-region'].map((held_suffix, index) => ({
    secret_name_from_input: 'store', held_suffix, fd: index + 3,
  }));
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  if (row.invoke?.kind !== 'container' || row.read_only !== true
    || (row.stored?.length ?? 0) !== 0 || !same(row.invoke.key, heldDeclarations)
    || row.invoke.records || row.invoke.internet || !same(row.invoke.may_reach, [])
    || row.invoke.capabilities || row.invoke.capabilities_named_by_input
    || row.input_schema?.properties?.verify?.additionalProperties !== false
    || !row.output_schema?.oneOf?.some(shape => shape.properties?.mode?.const === 'expected_objects' && shape.additionalProperties === false)) {
    refuse('the inventory row is not the reviewed read-only row with its exact five held-value declarations and host fence');
  }
  const items = row.invoke.files?.package_files;
  if (!Array.isArray(items) || !items.length) refuse('the selected row has no declared package files');
  const projectedPins = projectPins(row, fullPins);
  const effectivePayload = withPins(row, fullPins);
  if (JSON.stringify(withPins(row, projectedPins)) !== JSON.stringify(effectivePayload)) refuse('the projected shared pins change the native catalog row');
  const pinnedBytes = Buffer.from(JSON.stringify(projectedPins, null, 2) + '\n');
  const all = new Map();
  const enginePackages = [];
  for (const item of items) {
    if (!item || !Array.isArray(item.paths) || !item.paths.length || typeof item.at !== 'string') refuse('a package declaration is incomplete');
    if ('packages' in item) {
      if ('package' in item || !Array.isArray(item.packages) || !item.packages.length
        || item.packages.some(name => !relative(name))) refuse('a pinned-package declaration is not supported');
      enginePackages.push(clone(item));
      continue;
    }
    if (!ordinary(item.package) || Object.keys(item).some(key => !['package', 'paths', 'at'].includes(key))) refuse('an ordinary package declaration is not supported');
    for (const file of selectedFiles(root, item.package, item.paths, tree)) {
      if (path.basename(file.path) === CARD) refuse('a declared runtime path would expose another tool card');
      const previous = all.get(file.path);
      if (previous && !previous.bytes.equals(file.bytes)) refuse('two declarations disagree about a source file');
      all.set(file.path, file);
    }
  }
  const projectedRecord = clone(record);
  projectedRecord.payload.id = PROJECTED_TOOL;
  const suffix = PROJECTED_TOOL.slice('tool:'.length);
  projectedRecord.id = `package::list-a-stores-file-versions::tool::${suffix}`;
  projectedRecord.address = projectedRecord.id;
  const unchanged = clone(projectedRecord.payload);
  unchanged.id = ORIGINAL_TOOL;
  if (JSON.stringify(unchanged) !== JSON.stringify(row)) refuse('projection changed the runtime row beyond its distinct id');
  const projectedCard = { ...clone(card), records: [projectedRecord] };
  const projectedBytes = Buffer.from(JSON.stringify(projectedCard, null, 2) + '\n');
  const files = [...all.values()].sort((a, b) => byBytes(a.path, b.path));
  const manifest = {
    schema: 'expected-object-inventory-source-v1',
    repository: 'Trillion-X/trillion-workshop', runtime_commit: runtimeCommit, packaging_commit: packagingCommit,
    original_tool_id: ORIGINAL_TOOL, projected_tool_id: PROJECTED_TOOL,
    source_card_git_blob: originalCard.git_blob, source_card_sha256: sha256(originalCard.bytes),
    source_pins_git_blob: originalPins.git_blob, source_pins_sha256: sha256(originalPins.bytes),
    original_payload_sha256: sha256(Buffer.from(JSON.stringify(row))),
    projected_payload_sha256: sha256(Buffer.from(JSON.stringify(projectedRecord.payload))),
    copied_files: files.map(file => ({ path: file.path, bytes: file.bytes.length, sha256: sha256(file.bytes), git_blob: file.git_blob })),
    projected_card: { path: CARD_PATH, bytes: projectedBytes.length, sha256: sha256(projectedBytes) },
    projected_pins: { path: PINS_PATH, bytes: pinnedBytes.length, sha256: sha256(pinnedBytes),
      programs: Object.keys(projectedPins.programs), packages: Object.keys(projectedPins.packages) },
    effective_payload_sha256: sha256(Buffer.from(JSON.stringify(effectivePayload))),
    engine_pinned_packages: enginePackages,
    dependency_note: 'The unchanged packages entries are fetched and verified by the native engine, not copied from npm or granted new rights by this artifact.',
    callable_tools: [PROJECTED_TOOL],
    grants_changed: false,
    preserved_held_declarations: clone(row.invoke.key),
    source_approval: { performed: false, required_for_new_source: true,
      note: 'A new account source receives no held-value approvals. tools:place seals the code; the native owner must separately approve only the existing exact held names for this new source before it can run. This build performs neither operation and changes no host fence.' },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  const temporary = path.join(path.dirname(target), `.inventory-source-${randomUUID()}`);
  mkdirSync(temporary, { mode: 0o700 });
  try {
    for (const file of files) {
      const at = path.join(temporary, file.path);
      mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 });
      writeFileSync(at, file.bytes, { flag: 'wx', mode: file.executable ? 0o555 : 0o444 });
      chmodSync(at, file.executable ? 0o555 : 0o444);
    }
    const cardAt = path.join(temporary, CARD_PATH);
    mkdirSync(path.dirname(cardAt), { recursive: true, mode: 0o700 });
    writeFileSync(cardAt, projectedBytes, { flag: 'wx', mode: 0o444 });
    writeFileSync(path.join(temporary, PINS_PATH), pinnedBytes, { flag: 'wx', mode: 0o444 });
    writeFileSync(path.join(temporary, 'source-manifest.json'), manifestBytes, { flag: 'wx', mode: 0o444 });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
  return { source: target, packages: 'tools', tool: PROJECTED_TOOL, runtime_commit: runtimeCommit, packaging_commit: packagingCommit,
    copied_files: files.length, copied_bytes: files.reduce((sum, file) => sum + file.bytes.length, 0),
    manifest: path.join(target, 'source-manifest.json'), manifest_sha256: sha256(manifestBytes), registered: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length !== 6 || args[0] !== '--checkout' || args[2] !== '--out' || args[4] !== '--packaging-commit') {
    console.error('Usage: build-expected-object-inventory-source.mjs --checkout ABSOLUTE --out ABSOLUTE --packaging-commit FULL_SHA');
    process.exitCode = 1;
  } else {
    try { console.log(JSON.stringify(buildScopedSource({ checkout: args[1], out: args[3], packagingCommit: args[5] }))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
