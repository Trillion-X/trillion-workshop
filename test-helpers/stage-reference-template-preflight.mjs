// Stage one reviewed tool for a separately named native preflight source.
// This helper only writes new files beneath the native checker's output folder.
// The account's original tools:place/tools:run owner registers and exercises it later.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const CANDIDATE = '393471d0325b0f21ed581e2f9d69c173453df1ea';
const CANONICAL = 'tool:check-a-script-keeps-its-word-template';
const SOURCE = 'word-template-preflight-393471d0325b';
const ALIAS = 'tool:check-a-script-keeps-its-word-template-preflight-393471d0325b';
const CARD = 'tools/fill-a-template-without-changing-its-words/what-this-tool-does-and-how-to-run-it.json';
const PINNED = 'pinned-files.json';
const PACKAGE_FILES = 'package-files.json';
const REVIEWED_BLOBS = {
  [CARD]: '52d3bbf3a20bff35c059b377cc8bb694983dbce0',
  [PINNED]: '53be59ae5174806ce28a9b00747962cd3ff676bd',
  [PACKAGE_FILES]: '04d0e27b899f92897501e2a6cdfaca6de7d9fb56',
  'tools/fill-a-template-without-changing-its-words/do-work/check-script-template.mjs': '09e750e2c6a22f1bc19c437a83e5bf79d56ca169',
  'tools/fill-a-template-without-changing-its-words/do-work/check_script_template.py': '3811f2f9fced29e63c3bd692f2805b048e241ee3',
  'tools/content-identity/read-data/identity.mjs': 'fbe042961182fd90117d7a7c78ce92c66cf81b56',
  'tools/content-identity/read-data/blake3.mjs': 'f5a55161c052ca5dfc598881e9e4e5fa6c52010e',
  'tools/check-a-port-against-its-source/do-work/validate-reference-adaptation-contract.mjs': '51a94b0c6b336b4790cbf43b8355e3776d4c60c2',
  'tools/settings/read-data/settings.py': '04752f29489205a000f65dec657c30ef60171ecf',
  'tools/workflows/do-work/pin-a-commit-by-its-files.mjs': '70beda5fc15fba2b3d0622eff19408056bcafad5',
  'tools/content-identity/read-data/manifest.mjs': 'e3f6526c0f2249b55200c8bf8c2bda3bff94c275',
};

const [askedOut, ...extra] = process.argv.slice(2);
assert.ok(isAbsolute(askedOut ?? '') && extra.length === 0, 'Supply only the native checker output folder.');
const out = await realpath(askedOut);
assert.ok((await stat(out)).isDirectory(), 'The native output folder must exist.');
const checkout = await realpath(process.cwd());
const git = (args, input) => execFileSync('git', ['--no-replace-objects', '-C', checkout, ...args], {
  ...(input === undefined ? {} : { input }), stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
});
assert.equal(await realpath(git(['rev-parse', '--show-toplevel']).toString('utf8').trim()), checkout);
const checkCommit = git(['rev-parse', 'HEAD']).toString('utf8').trim();
assert.match(checkCommit, /^[0-9a-f]{40}$/);
assert.equal(git(['rev-parse', CANDIDATE + '^{commit}']).toString('utf8').trim(), CANDIDATE);
git(['merge-base', '--is-ancestor', CANDIDATE, checkCommit]);
assert.equal(typeof constants.O_NOFOLLOW, 'number', 'This staging check requires no-follow file opens.');

const inside = (root, path) => {
  const remainder = relative(root, path);
  return remainder !== '..' && !remainder.startsWith('..' + sep) && !isAbsolute(remainder);
};
const ordinaryPath = name => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0 && !isAbsolute(name) && !name.includes('\\') && !name.includes('\0'));
  assert.ok(name.split('/').every(part => part && part !== '.' && part !== '..'), 'A package path must stay inside its source.');
  return name;
};
const blobOf = bytes => git(['hash-object', '--stdin'], bytes).toString('utf8').trim();
const listed = name => git(['ls-tree', '-r', '-z', CANDIDATE, '--', ordinaryPath(name)])
  .toString('utf8').split('\0').filter(Boolean).map(line => {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(line);
    assert.ok(match, 'Only ordinary tracked package files can be staged: ' + line);
    ordinaryPath(match[3]);
    return { mode: match[1], blob: match[2], path: match[3] };
  });
const entries = new Map();
const bytes = new Map();
async function verifiedFile(entry) {
  if (bytes.has(entry.path)) {
    assert.equal(entries.get(entry.path).blob, entry.blob, 'A repeated path must name the same candidate file.');
    return bytes.get(entry.path);
  }
  const path = resolve(checkout, entry.path);
  assert.ok(inside(checkout, path));
  assert.equal(await realpath(path), path, 'A candidate source file must not traverse a link.');
  const named = await lstat(path);
  assert.ok(named.isFile() && !named.isSymbolicLink(), 'A candidate source file must be regular.');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let content;
  try {
    const opened = await handle.stat();
    assert.equal(opened.dev, named.dev);
    assert.equal(opened.ino, named.ino);
    content = await handle.readFile();
    const after = await handle.stat();
    assert.equal(after.size, opened.size);
    assert.equal(after.mtimeMs, opened.mtimeMs);
  } finally { await handle.close(); }
  assert.equal(blobOf(content), entry.blob, entry.path + ' differs from the reviewed candidate.');
  if (Object.hasOwn(REVIEWED_BLOBS, entry.path)) assert.equal(entry.blob, REVIEWED_BLOBS[entry.path], entry.path);
  entries.set(entry.path, entry);
  bytes.set(entry.path, content);
  return content;
}
for (const [path, expected] of Object.entries(REVIEWED_BLOBS)) {
  const found = listed(path);
  assert.equal(found.length, 1, 'One reviewed source file must exist: ' + path);
  assert.equal(found[0].path, path);
  assert.equal(found[0].blob, expected);
  await verifiedFile(found[0]);
}

const card = JSON.parse(bytes.get(CARD).toString('utf8'));
assert.equal(card.kind, 'package-set-records');
const records = card.records.filter(record => record.payload?.id === CANONICAL);
assert.equal(records.length, 1);
assert.deepEqual(Object.keys(records[0]), ['payload'], 'Preserve the candidate payload-only record wrapper.');
const candidatePayload = records[0].payload;
const stagedPayload = structuredClone(candidatePayload);
stagedPayload.id = ALIAS;
assert.deepEqual({ ...stagedPayload, id: CANONICAL }, candidatePayload);
const stagedCard = { ...card, records: [{ payload: stagedPayload }] };
const candidateMap = JSON.parse(bytes.get(PACKAGE_FILES).toString('utf8'));
const closure = candidateMap[CANONICAL];
assert.ok(Array.isArray(closure) && closure.length > 0);
assert.deepEqual(closure, candidatePayload.invoke.files.package_files, 'Use the candidate root package map unchanged.');
const stagedMap = { [ALIAS]: structuredClone(closure) };
assert.deepEqual(stagedMap[ALIAS], candidateMap[CANONICAL]);
const pinned = JSON.parse(bytes.get(PINNED).toString('utf8'));
assert.deepEqual(candidatePayload.invoke.programs.python3, pinned.programs.python3);

const sourceFiles = new Map();
const packageRoots = [];
const deferredPackages = [];
for (const item of closure) {
  if (item.packages !== undefined) {
    assert.deepEqual(Object.keys(item).sort(), ['at', 'packages', 'paths']);
    assert.deepEqual(item.packages, ['node_modules/@noble/hashes'], 'Only the candidate declared fetched dependency is deferred.');
    for (const name of item.packages) {
      assert.ok(pinned.packages[name], 'The engine must have the unchanged package pin: ' + name);
      deferredPackages.push({ name, item: structuredClone(item), pin: structuredClone(pinned.packages[name]) });
    }
    continue;
  }
  assert.deepEqual(Object.keys(item).sort(), ['at', 'package', 'paths']);
  assert.ok(['fill-a-template-without-changing-its-words', 'content-identity', 'check-a-port-against-its-source', 'settings'].includes(item.package));
  assert.ok(Array.isArray(item.paths) && item.paths.length > 0);
  for (const member of item.paths) {
    const path = ordinaryPath('tools/' + item.package + '/' + ordinaryPath(member));
    const found = listed(path);
    assert.ok(found.length > 0, 'The candidate package member must exist: ' + path);
    packageRoots.push({ package: item.package, path, files: found.map(entry => entry.path) });
    for (const entry of found) {
      assert.ok(entry.path === path || entry.path.startsWith(path + '/'));
      assert.ok(!entry.path.endsWith('/what-this-tool-does-and-how-to-run-it.json'), 'Do not stage another tool card.');
      await verifiedFile(entry);
      sourceFiles.set(entry.path, entry);
    }
  }
}
assert.equal(deferredPackages.length, 1);
assert.deepEqual([...new Set(closure.filter(item => item.package).map(item => item.package))].sort(),
  ['check-a-port-against-its-source', 'content-identity', 'fill-a-template-without-changing-its-words', 'settings']);
const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const planned = new Map([...sourceFiles.keys()].sort().map(path => [path, bytes.get(path)]));
planned.set(CARD, encode(stagedCard));
planned.set(PACKAGE_FILES, encode(stagedMap));
planned.set(PINNED, bytes.get(PINNED));

// Reuse the public owner of package path/layout validation, not a second layout format.
const { layoutProblems } = await import(pathToFileURL(join(checkout, 'tools/workflows/do-work/pin-a-commit-by-its-files.mjs')).href);
const { makeHashCodeHexFromBytes } = await import(pathToFileURL(join(checkout, 'tools/content-identity/read-data/identity.mjs')).href);
assert.deepEqual(layoutProblems([...planned]), [], 'The original layout owner must accept every staged package path.');
const stage = join(out, 'staging');
await mkdir(stage); // Refuse an existing destination; never alter a previous source.
const copied = [];
for (const [path, content] of [...planned].sort(([a], [b]) => a.localeCompare(b))) {
  const target = resolve(stage, ordinaryPath(path));
  assert.ok(inside(stage, target));
  await mkdir(dirname(target), { recursive: true });
  const entry = sourceFiles.get(path) ?? entries.get(path);
  const mode = path === CARD || path === PACKAGE_FILES ? 0o644 : entry?.mode === '100755' ? 0o755 : 0o644;
  await writeFile(target, content, { flag: 'wx', mode });
  assert.equal(await realpath(target), target);
  const kept = await readFile(target);
  assert.ok(kept.equals(content), 'Staged bytes must equal the reviewed or narrowly transformed bytes: ' + path);
  copied.push({
    path, bytes: kept.length, mode: mode.toString(8), git_blob: blobOf(kept),
    identity: makeHashCodeHexFromBytes(kept),
    candidate_git_blob: entries.get(path)?.blob ?? null,
    transformation: path === CARD ? 'select one payload-only record; change only payload.id'
      : path === PACKAGE_FILES ? 'retain only the alias key; copy the canonical value exactly' : null,
  });
}
assert.equal(git(['rev-parse', 'HEAD']).toString('utf8').trim(), checkCommit);
const stagedCardRead = JSON.parse((await readFile(join(stage, CARD))).toString('utf8'));
const stagedMapRead = JSON.parse((await readFile(join(stage, PACKAGE_FILES))).toString('utf8'));
assert.deepEqual(Object.keys(stagedMapRead), [ALIAS]);
assert.deepEqual(stagedMapRead[ALIAS], closure);
assert.equal(stagedCardRead.records.length, 1);
assert.deepEqual({ ...stagedCardRead.records[0].payload, id: CANONICAL }, candidatePayload);
assert.ok((await readFile(join(stage, PINNED))).equals(bytes.get(PINNED)));
assert.deepEqual(layoutProblems(await Promise.all([...planned.keys()].map(async path => [path, await readFile(join(stage, path))]))), []);

const report = {
  protocol: 'reference-template-native-preflight-staging/1',
  observed_at: new Date().toISOString(), candidate_commit: CANDIDATE, native_check_commit: checkCommit,
  checkout, stage_path: stage, tools_path: join(stage, 'tools'),
  source: SOURCE, canonical_tool: CANONICAL, alias_tool: ALIAS,
  place_input: { source: SOURCE, place: { at: stage }, packages: 'tools' },
  expected_tool_key: SOURCE + '/' + ALIAS,
  candidate_reviewed_blobs: REVIEWED_BLOBS,
  payload_comparison: {
    before: candidatePayload, after: stagedCardRead.records[0].payload,
    allowed_changes: [{ path: 'id', before: CANONICAL, after: ALIAS }],
    equal_after_restoring_id: true,
  },
  package_files: { canonical_key: CANONICAL, staged_keys: Object.keys(stagedMapRead), unchanged_value: closure },
  package_roots: packageRoots, copied_files: copied, file_count: copied.length,
  engine_fetched_packages: deferredPackages,
  no_other_tool_cards: copied.filter(file => file.path.endsWith('/what-this-tool-does-and-how-to-run-it.json')).length === 1,
  layout_problems: [], registered: false, invoked: false,
};
const reportPath = join(out, 'reference-template-preflight-staging.json');
await writeFile(reportPath, encode(report), { flag: 'wx' });
console.log(JSON.stringify({ report: reportPath, stage_path: stage, source: SOURCE, alias: ALIAS,
  candidate: CANDIDATE, files: copied.length, registered: false, invoked: false }));

