import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { runRow, select } from '../../../test-helpers/run-a-row.mjs';
import { SSH_START_FIELDS } from '../do-work/contained-ssh-worker.mjs';
import { PROBE_START_FIELDS } from '../do-work/contained-probe.mjs';

const ids = ['tool:prepare-a-computer-renderer', 'tool:apply-a-computer-row', 'tool:run-a-held-engine-phase', 'tool:measure-an-engine-apply', 'tool:verify-a-computer-row-hold'];
const all = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url), 'utf8')).records.map(record => record.payload);
const cards = new Map(ids.map(id => [id, all.find(card => card.id === id)]));
const packageFiles = JSON.parse(readFileSync(new URL('../../../package-files.json', import.meta.url), 'utf8'));

// Native runs fetch the card's immutable archives. Packed sample runs use
// already-installed test dependencies. The SQL owner keeps its pg installation
// under its own folder, so use that exact name/version when the root installation
// does not match. Only the fixture's source folder changes: every declared path
// and /opt destination remains identical, and no installed directory is written.
function installedFixturePackages(card, specs) {
  return specs.map(spec => {
    if (spec.packages === undefined) return spec;
    assert.equal(spec.packages.length, 1, 'each reviewed npm mount names one pinned package');
    const pinned = spec.packages[0];
    assert.match(pinned, /^node_modules\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
    const name = pinned.slice('node_modules/'.length), declaration = card.invoke.packages[pinned];
    assert.ok(declaration, card.id + ' declares ' + pinned);
    const checked = new URL(declaration.fetch.any.checked_against);
    assert.equal(checked.origin, 'https://registry.npmjs.org');
    assert.equal(checked.search + checked.hash, '');
    const prefix = '/' + name + '/', checkedPath = decodeURIComponent(checked.pathname);
    assert.ok(checkedPath.startsWith(prefix));
    const version = checkedPath.slice(prefix.length);
    assert.match(version, /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/);
    if (declaration.version !== undefined) assert.equal(declaration.version, version);
    assert.equal(declaration.fetch.any.url, 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz');
    const matches = file => {
      if (!existsSync(file)) return false;
      const installed = JSON.parse(readFileSync(file, 'utf8'));
      return installed.name === name && installed.version === version;
    };
    const rootPackage = new URL('../../../node_modules/' + name + '/package.json', import.meta.url);
    if (matches(rootPackage)) return spec;
    const scopedPackage = new URL('../../run-sql-in-my-database/node_modules/' + name + '/package.json', import.meta.url);
    assert.ok(matches(scopedPackage), pinned + '@' + version + ' must already be installed at root or under the SQL owner');
    // runRow copies a package source below tools/ to exactly spec.at/spec.paths.
    // This fixture uses the SQL owner's existing installation without changing
    // the authoritative production package map or its native archive declaration.
    const projected = { ...spec, package: 'run-sql-in-my-database/node_modules/' + name };
    delete projected.packages;
    return projected;
  });
}

// The deployed native catalog (e311828c, catalog.rs apply_package_files) treats
// the central map as authoritative: an absent ID removes the card's package
// files. runRow's older fallback would hide that defect. Give the effective row
// a fixture-only ID so the sample runner uses exactly this projected layout.
function effectiveCatalogRow(card, map = packageFiles) {
  const row = structuredClone(card);
  row.id = 'tool:contained-catalog-fixture-' + card.id.slice('tool:'.length);
  assert.equal(Object.hasOwn(packageFiles, row.id), false, 'the fixture cannot select a second central-map entry');
  row.invoke.files = { ...row.invoke.files };
  delete row.invoke.files.package_files;
  if (Object.hasOwn(map, card.id)) row.invoke.files.package_files = installedFixturePackages(card, structuredClone(map[card.id]));
  return row;
}

const under = (path, prefix) => typeof prefix === 'string' && (path === prefix || path.startsWith(prefix.replace(/\/$/, '') + '/'));
const packaged = (path, specs) => specs.some(spec => (spec.paths ?? []).some(part => under(path, posix.join(spec.at, part))));

test('the authoritative catalog lays every adapter entry, workdir and output under its declared package prefix', () => {
  for (const [id, card] of cards) {
    assert.ok(card, 'the owner offers its bounded executable row');
    assert.ok(Array.isArray(packageFiles[id]) && packageFiles[id].length, id + ' must exist in the central map');
    assert.deepEqual(packageFiles[id], card.invoke.files.package_files, id + ' keeps the reviewed package closure');
    const scripts = card.invoke.run.filter(word => typeof word === 'string' && /^\/opt\/.*\.(mjs|js|cjs)$/.test(word));
    assert.ok(scripts.length, id + ' has a packaged entry script');
    for (const script of scripts) assert.ok(packaged(script, packageFiles[id]), id + ' lays ' + script);
    assert.ok(packageFiles[id].some(spec => under(card.invoke.workdir, spec.at)), id + ' maps its workdir');
    for (const output of card.invoke.outputs ?? []) {
      assert.ok(packageFiles[id].some(spec => under(output.path, spec.at)), id + ' maps its output destination');
      assert.ok(card.invoke.run.includes(output.path), id + ' hands its program that same mapped output');
    }
  }
});

for (const [id, card] of cards) test(id + ' executes its effective catalog process and selects its own JSON answer', async () => {
  assert.ok(card, 'the owner offers its bounded executable row');
  const sample = structuredClone(card.verify.find(item => item.kind === 'sample-run'));
  if (id === 'tool:prepare-a-computer-renderer') {
    // The stand-in creates only local fixture bytes. It additionally refuses an
    // output argument outside the privately mapped workdir, catching a bundle
    // path that would not be translated with the entry script.
    const marker = 'if [ "$1" = bundle ] && [ "$2" = create ]; then ';
    assert.ok(sample.stand_in_programs.git.includes(marker));
    sample.stand_in_programs.git = sample.stand_in_programs.git.replace(marker, marker + '[ "$3" = "$PWD/renderer.bundle" ] || exit 86; ');
  }
  const answer = await runRow(effectiveCatalogRow(card), sample.input, sample);
  assert.equal(answer.cannot, undefined); assert.equal(answer.code, 0, answer.stderr); assert.deepEqual(answer.unanswered, []);
  const result = select(answer.last, card.result_selector);
  assert.ok(result && typeof result === 'object');
  if (id === 'tool:prepare-a-computer-renderer') {
    assert.equal(result.ancestry_verified, true); assert.match(result.source_identity, /^1f:[0-9a-f]{64}$/);
    assert.equal(result.source_bytes, Buffer.byteLength('synthetic source bundle fixture\n'));
  } else assert.equal(result.contract, true);
});

test('an absent central-map entry cannot be rescued by the descriptor package list', async () => {
  const card = cards.get('tool:measure-an-engine-apply');
  assert.ok(card.invoke.files.package_files.length, 'the descriptor still has its original files');
  const effective = effectiveCatalogRow(card, {});
  assert.equal(effective.invoke.files.package_files, undefined, 'the native catalog removes an absent entry');
  const sample = card.verify.find(item => item.kind === 'sample-run');
  const answer = await runRow(effective, sample.input, sample);
  assert.equal(answer.cannot, undefined); assert.notEqual(answer.code, 0);
  assert.match(answer.stderr, /MODULE_NOT_FOUND/);
  assert.ok(answer.stderr.includes('/opt/start-a-computer/do-work/contained-probe.mjs'));
  assert.equal(answer.last, undefined);
});

for (const [id, name] of [[ids[2], 'held-engine-phase'], [ids[3], 'engine-probe-phase']]) {
  test(id + ' starts MCP initialize and tools/list from its effective catalog files', async () => {
    const card = cards.get(id), sample = card.verify.find(item => item.kind === 'sample-run');
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ];
    const answer = await runRow(effectiveCatalogRow(card), { operation: 'contract' }, {
      ...sample, stdin: messages.map(message => JSON.stringify(message)).join('\n') + '\n',
    });
    assert.equal(answer.cannot, undefined); assert.equal(answer.code, 0, answer.stderr);
    const replies = answer.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(replies.map(reply => reply.id), [1, 2]);
    assert.equal(replies[0].result.protocolVersion, '2025-06-18');
    assert.equal(replies[0].result.serverInfo.name, name);
    assert.deepEqual(replies[1].result.tools.map(tool => tool.name), [name]);
    assert.deepEqual(answer.unanswered, []);
  });
}

test('fixed delegated runs use the native runs-only records grammar', () => {
  // Rights::declared in deployed e311828c run_capability.rs accepts omitted
  // rights with fixed runs. An explicit empty rights array is refused before
  // any child starts, even though the sample records door accepts that array.
  const owner = cards.get(ids[1]), worker = cards.get(ids[2]);
  for (const card of [owner, worker]) {
    assert.deepEqual(Object.keys(card.invoke.records).sort(), ['fd', 'runs']);
    assert.equal(card.invoke.records.fd, 4);
    assert.equal(Object.hasOwn(card.invoke.records, 'rights'), false);
  }
  assert.deepEqual(owner.invoke.records.runs, ['tool:run-a-held-engine-phase', 'tool:measure-an-engine-apply']);
  assert.deepEqual(worker.invoke.records.runs, ['tool:verify-a-computer-row-hold']);
});

test('the installed cards preserve separate credentials, fixed runs and original-owner Files transport', () => {
  const owner = cards.get(ids[1]), worker = cards.get(ids[2]), probe = cards.get(ids[3]), verifier = cards.get(ids[4]), source = cards.get(ids[0]);
  assert.deepEqual(owner.invoke.key.map(item => item.secret_name_from_input), ['credential_name']);
  assert.deepEqual(worker.invoke.key.map(item => item.secret_name_from_input), ['ssh_credential_name']);
  assert.deepEqual(verifier.invoke.key.map(item => item.secret_name_from_input), ['credential_name']);
  assert.equal(source.invoke.key, undefined); assert.equal(probe.invoke.key, undefined);
  assert.equal(source.invoke.public_read, true); assert.equal(probe.invoke.public_read, true);
  for (const card of [owner, worker, verifier]) { assert.deepEqual(card.invoke.may_reach, []); assert.equal(card.invoke.public_read, undefined); }
  assert.deepEqual(owner.invoke.records.runs, ['tool:run-a-held-engine-phase', 'tool:measure-an-engine-apply']);
  assert.deepEqual(worker.invoke.records.runs, ['tool:verify-a-computer-row-hold']);
  assert.equal(owner.input_schema.properties.source_bundle.format, 'namespace-file');
  assert.equal(owner.input_schema.properties.artifact.format, undefined, 'the database process receives only an artifact identity');
  assert.equal(worker.input_schema.properties.artifact.format, 'namespace-file');
  assert.equal(source.invoke.outputs[0].keep_in, 'files');
  assert.ok(source.invoke.programs['git-remote-https'], 'the fixed public fetch helper is an admitted companion');
});

test('session source, targets, snapshots and absolute deadlines are immutable native start fields', () => {
  for (const [id, fields] of [[ids[2], SSH_START_FIELDS], [ids[3], PROBE_START_FIELDS]]) {
    const card = cards.get(id), invoke = card.invoke;
    assert.equal(invoke.session.keep_open, false); assert.equal(invoke.session.calls, true); assert.equal(invoke.stdin, undefined);
    assert.deepEqual(new Set(invoke.session.runs.start_on), new Set(['operation', ...fields]));
    assert.ok(invoke.max_run_ms <= 13 * 60000); assert.equal(invoke.programs_named_by_input, undefined);
    assert.ok(invoke.files.package_files.some(spec => spec.package === 'start-a-computer' && spec.paths.includes('read-data')), 'the sealed renderer allowlist is included');
  }
  assert.deepEqual(cards.get(ids[2]).invoke.request_file, { fields: ['snapshots'] });
});

test('every fetched dependency has an explicit immutable native package declaration', () => {
  for (const card of cards.values()) for (const item of card.invoke.files.package_files) for (const name of item.packages ?? []) {
    const declaration = card.invoke.packages[name]; assert.ok(declaration, card.id + ' declares ' + name);
    assert.equal(declaration.archive, 'tgz'); assert.match(declaration.fetch.any.blake3, /^[0-9a-f]{64}$/);
    assert.ok(declaration.fetch.any.url.startsWith('https://registry.npmjs.org/'));
  }
});
