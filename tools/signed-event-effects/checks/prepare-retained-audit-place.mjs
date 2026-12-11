// Package one reviewed audit program for the original tools:place source owner.
// The existing verify-linux.mjs or native Darwin gate must first pass and export its own artifact.
// This step reads no retained store or key and performs no placement or activation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

const PACKAGE = 'signed-event-effects';
const TOOL = 'tool:audit-retained-signed-events';
const PROGRAM = 'audit-retained-signed-events';
const LABEL = 'workshop-retained-event-audit-20261206';
const [checkoutInput, outInput, commit, mode = 'linux'] = process.argv.slice(2);
assert(['linux', 'host'].includes(mode), 'Unknown audit artifact platform');
assert(checkoutInput && outInput && /^[a-f0-9]{40}$/.test(commit ?? ''),
  'Usage: prepare-retained-audit-place.mjs CHECKED_OUT_SOURCE OUT EXACT_COMMIT [linux|host]');
const checkout = realpathSync(checkoutInput);
const out = realpathSync(outInput);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function git(args) {
  const result = spawnSync('git', ['-C', checkout, ...args], { cwd: checkout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'utf8', timeout: 30000, maxBuffer: 4 << 20 });
  if (result.error || result.status !== 0) {
    throw new Error('git ' + args[0] + ' refused: ' +
      String(result.error?.message ?? (result.stderr || ('exit ' + result.status))).slice(0, 1200));
  }
  return result.stdout.trim();
}
function readOnly(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    assert(!entry.isSymbolicLink(), 'The isolated source must not follow mutable links');
    if (entry.isDirectory()) readOnly(path);
    else { assert(entry.isFile()); chmodSync(path, lstatSync(path).mode & ~0o222); }
  }
  chmodSync(folder, lstatSync(folder).mode & ~0o222);
}
function prepare() {
  assert.equal(git(['rev-parse', 'HEAD']), commit, 'The checked source commit changed');
  assert.equal(git(['status', '--porcelain', '--untracked-files=no', '--', 'tools/' + PACKAGE]), '',
    'The canonical owner has tracked edits');
  const cardRelative = 'tools/' + PACKAGE + '/what-this-tool-does-and-how-to-run-it.json';
  const cardPath = join(checkout, cardRelative);
  const cardBytes = readFileSync(cardPath);
  const cardBlob = git(['rev-parse', commit + ':' + cardRelative]);
  assert.equal(git(['hash-object', '--no-filters', cardPath]), cardBlob);
  const canonical = JSON.parse(cardBytes.toString('utf8'));
  const rows = canonical.records.filter(row => row.payload?.id === TOOL);
  assert.equal(rows.length, 1, 'Exactly one canonical audit registration is required');
  const tool = rows[0].payload;
  // The committed card runs the program built on your computer: no commit holds the
  // binary, so the committed card never lays it. The place this check prepares does
  // hold it, so the place's card copy (below) is the small-container registration.
  assert.equal(tool.invoke.kind, 'on-your-computer');
  assert.equal(tool.invoke.run, 'tools/' + PACKAGE + '/built/native/' + PROGRAM + ' < {input}');
  assert.equal(tool.result_selector, '$.result');
  assert.deepEqual(tool.placements, ['placement:your-computer']);
  assert.equal(tool.credential_mounts, undefined);
  const placed = { ...tool, placements: ['placement:small-container'],
    invoke: { kind: 'container',
      files: { package_files: [{ package: PACKAGE, paths: ['built/native/' + PROGRAM], at: '/opt/' + PACKAGE }] },
      workdir: '/opt/' + PACKAGE, stdout: 'json', run: ['/opt/' + PACKAGE + '/built/native/' + PROGRAM],
      stdin: { fill: { from: 'input' } }, max_run_ms: 30000 },
    needs: { expected_seconds: 10, network_egress: false, memory_mb: 128 } };
  assert.equal(tool.input_schema.additionalProperties, false);
  assert.deepEqual([...tool.input_schema.required].sort(), ['public_keys', 'store']);
  assert.deepEqual(Object.keys(tool.input_schema.properties).sort(), ['public_keys', 'store']);

  const proofPath = join(out, mode === 'host' ? 'original-rust-host' : 'original-rust-linux', 'verification.json');
  const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
  assert.equal(proof.commit, commit);
  assert.equal(proof.ok, true, 'The original Rust proof did not pass');
  assert.equal(proof.activated, false);
  if (mode === 'host') {
    assert.equal(process.platform, 'darwin');
    assert(['darwin/arm64', 'darwin/x64'].includes(proof.platform));
    for (const id of ['host-audit-tests', 'host-audit-build', 'host-audit-fixture']) {
      assert(proof.steps.some(step => step.id === id && step.status === 0), 'Host proof is missing ' + id);
    }
  } else {
    assert.equal(proof.platform, 'linux/amd64');
    assert(proof.steps.some(step => step.id === 'linux-rust-tests' && step.status === 0));
    assert(/^sha256:[a-f0-9]{64}$/.test(proof.verified_image ?? ''));
    assert(/^sha256:[a-f0-9]{64}$/.test(proof.runtime_image ?? ''));
  }
  const artifact = proof.audit_program;
  const expectedArtifact = join(checkout, '.proof', PACKAGE, 'built', 'native', PROGRAM);
  assert(artifact && typeof artifact === 'object', 'The original gate did not export an audit artifact');
  assert.equal(artifact.path, expectedArtifact);
  assert.equal(realpathSync(expectedArtifact), expectedArtifact, 'The audit artifact must not follow a link');
  assert(lstatSync(expectedArtifact).isFile());
  assert(/^[a-f0-9]{64}$/.test(artifact.sha256 ?? ''));
  assert.equal(typeof (mode === 'host' ? artifact.runtime_libraries : artifact.ldd), 'string');
  assert(artifact.fixture_result && typeof artifact.fixture_result === 'object' &&
    !Array.isArray(artifact.fixture_result), 'The original runtime fixture result is required');
  const binary = readFileSync(expectedArtifact);
  assert.equal(binary.length, artifact.bytes);
  assert.equal(sha256(binary), artifact.sha256, 'The exported program differs from its original gate receipt');
  if (mode === 'host') {
    assert(binary.length >= 32 && binary.readUInt32LE(0) === 0xfeedfacf, 'The verified Darwin artifact is not Mach-O 64');
    assert.equal(binary.readUInt32LE(4), proof.platform === 'darwin/arm64' ? 0x0100000c : 0x01000007);
  } else {
    assert(binary.length >= 20 && binary.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46])),
      'The verified artifact is not an ELF program');
    assert.equal(binary[4], 2, 'The original Linux artifact must be ELF64');
    assert.equal(binary[5], 1, 'The original Linux artifact must be little endian');
    assert.equal(binary.readUInt16LE(18), 62, 'The original Linux artifact must be x86-64');
  }

  // The checker cleans its checkouts. This new source stays beside that managed
  // directory, outside returned artifacts. No prior source is overwritten.
  const workspace = mkdtempSync(join(dirname(dirname(checkout)), 'retained-event-audit-source-'));
  assert(!(workspace === out || workspace.startsWith(out + sep)));
  const place = join(workspace, 'source');
  const packageDir = join(place, 'tools', PACKAGE);
  const binaryDir = join(packageDir, 'built', 'native');
  mkdirSync(binaryDir, { recursive: true, mode: 0o700 });
  const binaryPath = join(binaryDir, PROGRAM);
  copyFileSync(expectedArtifact, binaryPath);
  assert.equal(sha256(readFileSync(binaryPath)), artifact.sha256);
  chmodSync(binaryPath, 0o555);
  // Select the one audit registration, laid as the small container this place
  // holds the program for. This is a distribution of the canonical card's row.
  const distribution = { ...canonical, records: [{ ...rows[0], payload: placed }] };
  const distributionBytes = Buffer.from(JSON.stringify(distribution, null, 2) + '\n');
  writeFileSync(join(packageDir, 'what-this-tool-does-and-how-to-run-it.json'), distributionBytes, { mode: 0o400 });
  assert.deepEqual(JSON.parse(distributionBytes.toString('utf8')).records[0].payload, placed);
  readOnly(place);

  const placement = { source: LABEL, place: { at: place }, packages: 'tools' };
  const receipt = {
    state: 'prepared_for_original_tools_place', commit, source: LABEL, package: PACKAGE, tool: TOOL,
    canonical_card: { path: cardRelative, blob: cardBlob, sha256: sha256(cardBytes),
      selected_record_sha256: sha256(JSON.stringify(rows[0])) },
    distributed_card_sha256: sha256(distributionBytes),
    ...(mode === 'host'
      ? { original_host_proof: { path: proofPath, rust_host: proof.rust_host } }
      : { original_linux_proof: { path: proofPath, verified_image: proof.verified_image,
          runtime_image: proof.runtime_image } }),
    program: { path: 'tools/' + PACKAGE + '/built/native/' + PROGRAM, bytes: binary.length,
      sha256: artifact.sha256, platform: proof.platform,
      ...(mode === 'host'
        ? { mach_cpu_type: binary.readUInt32LE(4), runtime_libraries: artifact.runtime_libraries }
        : { elf_machine: 62, ldd: artifact.ldd }) },
    synthetic_fixture_result: artifact.fixture_result, placement,
    source_is_read_only: true, placement_performed: false, retained_input_read: false,
    credential_values_read: false, active_sources_changed: false, activated: false
  };
  writeFileSync(join(out, 'audit-tool-placement-input.json'), JSON.stringify(placement, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(out, 'audit-tool-preparation.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ state: receipt.state, commit, source: LABEL,
    tool: TOOL, program_sha256: artifact.sha256, placement_performed: false, retained_input_read: false }) + '\n');
}
try { prepare(); }
catch (error) { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exitCode = 1; }
