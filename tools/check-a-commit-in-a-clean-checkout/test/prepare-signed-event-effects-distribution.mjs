// Reproduce the signed-event-effects distribution through the original public add CLI.
// This is a bounded release preparation, not another copy/provenance implementation.
// All owner checks remain active; an ordinary add refusal ends the preparation.
// A fresh registry checkout is the only project written. No existing dev checkout,
// remote ref, hook, sandbox setting, or held credential is changed or inspected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest } from '../../content-identity/read-data/manifest.mjs';
import { gitEnv, runGit } from '../../add-a-tool-to-a-project/read-data/git-access.ts';

const REGISTRY = 'https://github.com/kngf222/registry-of-tools-we-use-from-trillion.git';
const REGISTRY_COMMIT = '11c4657705a755909c545a9db2c88fc48e920bf7';
const WORKSHOP = 'https://github.com/Trillion-X/trillion-workshop.git';
const WORKSHOP_COMMIT = '6bf0c47c53a5d093ac5264d7c8622b06468c0a29';
const CLI_BLOB = '586cf9df3c5d61c65a1142188a0154b88610db64';
const SOURCE_IDENTITY = '760ae9142121ca19112c9dfce9d26140db60104ae1308918378433c5e45baf47';
const SELECTED = [
  ".gitignore",
  "README.md",
  "checks/original-rust-linux.json",
  "checks/ported-rust-authority.json",
  "checks/refresh-commerce-lock.json",
  "checks/refresh-commerce-lock.mjs",
  "checks/verify-linux.mjs",
  "commerce-restoration.json",
  "do-work/build-native.sh",
  "do-work/native-commerce-client.mjs",
  "moved-from.json",
  "part.json",
  "read-data/authority.service",
  "read-data/programs.json",
  "rust/.cargo/config.toml",
  "rust/Cargo.lock",
  "rust/Cargo.toml",
  "rust/crates/buggify/Cargo.toml",
  "rust/crates/buggify/README.md",
  "rust/crates/buggify/src/lib.rs",
  "rust/crates/check-license-online/Cargo.toml",
  "rust/crates/check-license-online/Dockerfile",
  "rust/crates/check-license-online/README.md",
  "rust/crates/check-license-online/deploy/README.md",
  "rust/crates/check-license-online/deploy/docker-playbook.md",
  "rust/crates/check-license-online/deploy/issuer-v2-trial/README.md",
  "rust/crates/check-license-online/deploy/issuer-v2-trial/lifecycle-bundle.json",
  "rust/crates/check-license-online/deploy/issuer-v2-trial/lifecycle-fact-set.json",
  "rust/crates/check-license-online/docker-workspace.Cargo.toml",
  "rust/crates/check-license-online/src/activation_handoff.rs",
  "rust/crates/check-license-online/src/attestation.rs",
  "rust/crates/check-license-online/src/bin/admit_signed_event_effects.rs",
  "rust/crates/check-license-online/src/bin/emit_issuer_v2_trial_bundle.rs",
  "rust/crates/check-license-online/src/bin/merge_payment_policy_into_account_bundle.rs",
  "rust/crates/check-license-online/src/bin/merge_trial_rule_into_account_bundle.rs",
  "rust/crates/check-license-online/src/bin/publish_signed_event_effect_state.rs",
  "rust/crates/check-license-online/src/bin/signed_commerce.rs",
  "rust/crates/check-license-online/src/bin/write_protected_runtime_local_device_identity.rs",
  "rust/crates/check-license-online/src/bin/write_protected_runtime_permission_files.rs",
  "rust/crates/check-license-online/src/commerce_access.rs",
  "rust/crates/check-license-online/src/commerce_client.rs",
  "rust/crates/check-license-online/src/commerce_contract.rs",
  "rust/crates/check-license-online/src/commerce_policy.rs",
  "rust/crates/check-license-online/src/config.rs",
  "rust/crates/check-license-online/src/error.rs",
  "rust/crates/check-license-online/src/event_effect.rs",
  "rust/crates/check-license-online/src/event_effect_store.rs",
  "rust/crates/check-license-online/src/gate_event.rs",
  "rust/crates/check-license-online/src/handler.rs",
  "rust/crates/check-license-online/src/issuer_v2_trial_bundle.rs",
  "rust/crates/check-license-online/src/lib.rs",
  "rust/crates/check-license-online/src/main.rs",
  "rust/crates/check-license-online/src/protected_runtime_permission.rs",
  "rust/crates/check-license-online/src/provisioning.rs",
  "rust/crates/check-license-online/src/publish_signed_event_effect_state.rs",
  "rust/crates/check-license-online/src/rate_limit.rs",
  "rust/crates/check-license-online/src/reattestation.rs",
  "rust/crates/check-license-online/src/revocation.rs",
  "rust/crates/check-license-online/src/signed_event_admission.rs",
  "rust/crates/check-license-online/src/signed_event_effect_state.rs",
  "rust/crates/check-license-online/tests/boot_gate_roundtrip_test.rs",
  "rust/crates/check-license-online/tests/commerce_access_parity_test.rs",
  "rust/crates/check-license-online/tests/device_limit_test.rs",
  "rust/crates/check-license-online/tests/fixtures/agreement-bundles/sample-agreement.json",
  "rust/crates/check-license-online/tests/fixtures/artifact-revocations/sample-artifact-revocations.json",
  "rust/crates/check-license-online/tests/fixtures/commerce_access_parity.json",
  "rust/crates/check-license-online/tests/fixtures/deal-rules/bitfield-activation-policy-2026-05-05.json",
  "rust/crates/check-license-online/tests/fixtures/original-account-access-lifecycle-bundle.json",
  "rust/crates/check-license-online/tests/fixtures/payment-events-rules.json",
  "rust/crates/check-license-online/tests/generate_commerce_access_parity.mjs",
  "rust/crates/check-license-online/tests/issuer_v2_object_store_roundtrip_test.rs",
  "rust/crates/check-license-online/tests/merge_output_publishes_test.rs",
  "rust/crates/check-license-online/tests/merge_trial_rule_into_account_bundle_test.rs",
  "rust/crates/check-license-online/tests/money_lane_e2e_from_artifact_test.rs",
  "rust/crates/check-license-online/tests/provisioning_gate_test.rs",
  "rust/crates/check-license-online/tests/rate_limit_enforcement_test.rs",
  "rust/crates/check-license-online/tests/signed_event_effect_routes_test.rs",
  "rust/crates/check-license-online/tests/support/commerce_restoration.rs",
  "rust/crates/check-license-online/tests/trial_grant_reference_test.rs",
  "rust/crates/engine-io/Cargo.toml",
  "rust/crates/engine-io/README.md",
  "rust/crates/engine-io/src/error.rs",
  "rust/crates/engine-io/src/injection.rs",
  "rust/crates/engine-io/src/lib.rs",
  "rust/crates/engine-io/src/real.rs",
  "rust/crates/engine-io/src/writer_owner.rs",
  "rust/crates/entitlement-wasm/Cargo.toml",
  "rust/crates/entitlement-wasm/README.md",
  "rust/crates/entitlement-wasm/src/lib.rs",
  "rust/crates/entitlement-wasm/tests/generated_entitlement_wasm_contract.rs",
  "rust/crates/entitlement/Cargo.toml",
  "rust/crates/entitlement/README.md",
  "rust/crates/entitlement/build.rs",
  "rust/crates/entitlement/contracts/activation-license-state-codes.json",
  "rust/crates/entitlement/src/activation_license_state.rs",
  "rust/crates/entitlement/src/activation_manifest.rs",
  "rust/crates/entitlement/src/activation_runtime_state.rs",
  "rust/crates/entitlement/src/activation_transport_signing.rs",
  "rust/crates/entitlement/src/activation_verification.rs",
  "rust/crates/entitlement/src/attestation_enrollment.rs",
  "rust/crates/entitlement/src/attestation_possession.rs",
  "rust/crates/entitlement/src/bin/generate_entitlement_wasm.rs",
  "rust/crates/entitlement/src/bundle.rs",
  "rust/crates/entitlement/src/canonical.rs",
  "rust/crates/entitlement/src/codec.rs",
  "rust/crates/entitlement/src/copy_manifest.rs",
  "rust/crates/entitlement/src/device_possession.rs",
  "rust/crates/entitlement/src/ecdsa_signature_format.rs",
  "rust/crates/entitlement/src/entitlements.rs",
  "rust/crates/entitlement/src/error.rs",
  "rust/crates/entitlement/src/generated_entitlement_wasm.rs",
  "rust/crates/entitlement/src/hashing.rs",
  "rust/crates/entitlement/src/lease.rs",
  "rust/crates/entitlement/src/lib.rs",
  "rust/crates/entitlement/src/license.rs",
  "rust/crates/entitlement/src/lockfile.rs",
  "rust/crates/entitlement/src/manifest.rs",
  "rust/crates/entitlement/src/migration.rs",
  "rust/crates/entitlement/src/permission_files.rs",
  "rust/crates/entitlement/src/rate_limit.rs",
  "rust/crates/entitlement/src/receipt.rs",
  "rust/crates/entitlement/src/revocation.rs",
  "rust/crates/entitlement/src/schema.rs",
  "rust/crates/entitlement/src/signature_verify.rs",
  "rust/crates/entitlement/src/signing.rs",
  "rust/crates/entitlement/src/sync_event.rs",
  "rust/crates/entitlement/src/telemetry.rs",
  "rust/crates/entitlement/tests/activation_lease_test.rs",
  "rust/crates/entitlement/tests/activation_manifest_test.rs",
  "rust/crates/entitlement/tests/activation_verification_test.rs",
  "rust/crates/entitlement/tests/attestation_enrollment_test.rs",
  "rust/crates/entitlement/tests/attestation_possession_test.rs",
  "rust/crates/entitlement/tests/bundle_test.rs",
  "rust/crates/entitlement/tests/canonical_test.rs",
  "rust/crates/entitlement/tests/codec_test.rs",
  "rust/crates/entitlement/tests/copy_manifest_test.rs",
  "rust/crates/entitlement/tests/device_possession_test.rs",
  "rust/crates/entitlement/tests/ecdsa_signature_format_test.rs",
  "rust/crates/entitlement/tests/entitlements_test.rs",
  "rust/crates/entitlement/tests/error_test.rs",
  "rust/crates/entitlement/tests/fixtures/sample-entitlements.json",
  "rust/crates/entitlement/tests/fixtures/sample-entitlements.sig",
  "rust/crates/entitlement/tests/fixtures_test.rs",
  "rust/crates/entitlement/tests/lockfile_test.rs",
  "rust/crates/entitlement/tests/receipt_test.rs",
  "rust/crates/entitlement/tests/signing_test.rs",
  "rust/crates/event-state-store/Cargo.toml",
  "rust/crates/event-state-store/README.md",
  "rust/crates/event-state-store/src/lib.rs",
  "rust/crates/fault-event/Cargo.toml",
  "rust/crates/fault-event/README.md",
  "rust/crates/fault-event/src/lib.rs",
  "rust/crates/json-canonicalization/Cargo.toml",
  "rust/crates/json-canonicalization/src/lib.rs",
  "rust/crates/mmap-log/Cargo.toml",
  "rust/crates/mmap-log/README.md",
  "rust/crates/mmap-log/benches/raw_mmap_ceiling.rs",
  "rust/crates/mmap-log/benches/write_handle_scaling.rs",
  "rust/crates/mmap-log/src/lib.rs",
  "rust/crates/mmap-log/src/segment_mappings.rs",
  "rust/crates/mmap-log/src/varint.rs",
  "rust/crates/mmap-log/tests/mmap_log_basic.rs",
  "rust/crates/mmap-log/tests/mmap_log_concurrent.rs",
  "rust/crates/object-store-sigv4/Cargo.toml",
  "rust/crates/object-store-sigv4/README.md",
  "rust/crates/object-store-sigv4/src/lib.rs",
  "rust/crates/object-store/Cargo.toml",
  "rust/crates/object-store/README.md",
  "rust/crates/object-store/src/lib.rs",
  "rust/vendor/signed-event-effects/Cargo.lock",
  "rust/vendor/signed-event-effects/Cargo.toml",
  "rust/vendor/signed-event-effects/PROVENANCE.md",
  "rust/vendor/signed-event-effects/source-code-to-sign/bitfield-crypto/Cargo.toml",
  "rust/vendor/signed-event-effects/source-code-to-sign/bitfield-crypto/README.md",
  "rust/vendor/signed-event-effects/source-code-to-sign/bitfield-crypto/src/lib.rs",
  "rust/vendor/signed-event-effects/source-code-to-sign/bitfield-crypto/src/multihash.rs",
  "rust/vendor/signed-event-effects/source-code-to-sign/bitfield-crypto/src/signature.rs",
  "rust/vendor/signed-event-effects/source-code-to-sign/bitfield-crypto/src/varint.rs",
  "rust/vendor/signed-event-effects/source-code-to-sign/bitfield-crypto/src/verify.rs",
  "rust/vendor/signed-event-effects/source-code-to-sign/signed-event-effects/Cargo.toml",
  "rust/vendor/signed-event-effects/source-code-to-sign/signed-event-effects/README.md",
  "rust/vendor/signed-event-effects/source-code-to-sign/signed-event-effects/src/lib.rs",
  "rust/vendor/signed-event-effects/source-code-to-sign/signed-event-effects/tests/signed_event_effects.rs",
  "what-this-tool-does-and-how-to-run-it.json"
].sort();
const RECORD = 'tools/where-each-tool-comes-from.json';
const EXPECTED_PATHS = [RECORD, ...SELECTED.map(path => `tools/signed-event-effects/${path}`)].sort();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });

function git(cwd, args, extra = {}) {
  const result = runGit(['-C', cwd, ...args], {
    env: gitEnv(extra), maxBuffer: 16 << 20, timeout: 120000,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? result.stderr.toString('utf8').trim();
    throw new Error(`Git ${args[0]} failed: ${detail.slice(0, 1400)}`);
  }
  return result.stdout;
}

async function prepare() {
  const [checkoutInput, outInput] = process.argv.slice(2);
  assert(checkoutInput && outInput, 'Usage: node prepare-signed-event-effects-distribution.mjs CHECKOUT OUT');
  const checkout = realpathSync(checkoutInput);
  const out = realpathSync(outInput);
  assert.equal(resolve(fileURLToPath(import.meta.url)), join(checkout, 'tools/check-a-commit-in-a-clean-checkout/test/prepare-signed-event-effects-distribution.mjs'));
  const cli = join(checkout, 'tools/add-a-tool-to-a-project/do-work/add.ts');
  assert.equal(git(checkout, ['hash-object', '--no-filters', cli]).toString('utf8').trim(), CLI_BLOB,
    'The original public add CLI must match the reviewed unchanged public owner');

  // Keep the Git working tree outside checker artifacts and its managed checkouts directory.
  // The original CLI confines both the project and its optional source clone to this grant.
  const grant = dirname(dirname(checkout));
  const workspace = mkdtempSync(join(grant, 'signed-event-effects-distribution-'));
  assert(!(workspace === out || workspace.startsWith(`${out}${sep}`)), 'Working tree must stay outside artifacts');
  const project = join(workspace, 'registry');
  mkdirSync(project);
  git(project, ['init', '--quiet']);
  git(project, ['remote', 'add', 'origin', REGISTRY]);
  git(project, ['fetch', '--quiet', '--no-tags', '--depth=1', 'origin', REGISTRY_COMMIT]);
  assert.equal(git(project, ['rev-parse', 'FETCH_HEAD']).toString('utf8').trim(), REGISTRY_COMMIT);
  git(project, ['checkout', '--quiet', '--detach', REGISTRY_COMMIT]);
  assert.equal(git(project, ['status', '--porcelain', '--untracked-files=all']).length, 0, 'Target must begin clean');
  const before = JSON.parse(readFileSync(join(project, RECORD), 'utf8'));
  assert.equal(before.tools['signed-event-effects'], undefined, 'This preparation only adds a missing copy');
  assert(!existsSync(join(project, 'tools/signed-event-effects')), 'No unrecorded folder may be overwritten');

  const input = {
    project: relative(grant, project),
    tool: 'signed-event-effects',
    from: { repo: WORKSHOP, path: 'tools/signed-event-effects', commit: WORKSHOP_COMMIT },
    into: 'tools',
    prepare: false,
    clones: [relative(grant, checkout)],
  };
  writeJson(join(out, 'signed-event-effects-add-input.json'), input);
  const added = spawnSync(process.execPath, [cli, 'add', grant], {
    cwd: checkout, input: `${JSON.stringify(input)}\n`, env: gitEnv(),
    maxBuffer: 16 << 20, timeout: 180000, encoding: 'utf8',
  });
  writeFileSync(join(out, 'signed-event-effects-add-stdout.json'), added.stdout ?? '', { mode: 0o600 });
  writeFileSync(join(out, 'signed-event-effects-add-stderr.txt'), added.stderr ?? '', { mode: 0o600 });
  const receipt = JSON.parse(added.stdout || '{}');
  if (added.error || added.status !== 0 || receipt.refused?.length) {
    writeJson(join(out, 'signed-event-effects-distribution-result.json'), {
      state: 'refused', registry_commit: REGISTRY_COMMIT, workshop_commit: WORKSHOP_COMMIT,
      workspace, exit: added.status, error: added.error?.message ?? receipt.error ?? null,
      refused: receipt.refused ?? [], publication_performed: false,
    });
    throw new Error(`The original add CLI refused; inspect signed-event-effects-add-stdout.json (exit ${added.status})`);
  }
  assert.deepEqual(receipt.added.map(item => item.tool), ['signed-event-effects']);
  assert.deepEqual(receipt.already, []);
  assert.deepEqual(receipt.tests_left_out, [], 'The full Rust closure must retain every test and fixture');
  assert.equal(receipt.added[0].files_blake3, SOURCE_IDENTITY);
  assert.equal(receipt.added[0].files, SELECTED.length);

  // Validate the result; the original owner alone created every byte of the record.
  const after = JSON.parse(readFileSync(join(project, RECORD), 'utf8'));
  const owner = after.tools['signed-event-effects'];
  assert.equal(owner.at, 'tools/signed-event-effects');
  assert.equal(owner.copied_at_commit, WORKSHOP_COMMIT);
  assert.equal(owner.copied_at_files_blake3, SOURCE_IDENTITY);
  assert.deepEqual(Object.keys(owner.files).sort(), SELECTED);
  assert.deepEqual(owner.needs_tools, [], 'This native owner imports only Node built-ins outside its own source');
  writeFileSync(join(out, 'signed-event-effects-distribution-record.json'), readFileSync(join(project, RECORD)), { mode: 0o600 });
  writeJson(join(out, 'signed-event-effects-record.json'), owner);
  const previousOnly = structuredClone(after);
  delete previousOnly.tools['signed-event-effects'];
  assert.deepEqual(previousOnly, before, 'Existing provenance must remain exactly unchanged');
  for (const path of SELECTED) {
    const bytes = readFileSync(join(project, 'tools/signed-event-effects', path));
    assert.equal(fileDigest(bytes), owner.projected_files?.[path] ?? owner.files[path], `Owner baseline for ${path}`);
  }

  // Stage only the allowed output in a private temporary index. This leaves the checkout's
  // actual index alone and includes untracked source files in the transportable patch.
  const indexEnv = { GIT_INDEX_FILE: join(workspace, 'patch.index') };
  git(project, ['read-tree', REGISTRY_COMMIT], indexEnv);
  git(project, ['add', '--', ...EXPECTED_PATHS], indexEnv);
  const changed = git(project, ['diff', '--cached', '--name-only', '-z', REGISTRY_COMMIT], indexEnv)
    .toString('utf8').split('\0').filter(Boolean).sort();
  assert.deepEqual(changed, EXPECTED_PATHS);
  const remaining = git(project, ['ls-files', '--others', '--exclude-standard', '-z'], indexEnv)
    .toString('utf8').split('\0').filter(Boolean);
  assert.deepEqual(remaining, [], 'The owner must leave no unrelated untracked outputs');
  assert.equal(git(project, ['diff', '--name-only'], indexEnv).length, 0, 'The owner must leave no other tracked changes');
  const patch = git(project, ['diff', '--cached', '--binary', '--full-index', '--no-ext-diff', REGISTRY_COMMIT], indexEnv);
  const patchName = 'signed-event-effects-distribution.patch';
  writeFileSync(join(out, patchName), patch, { mode: 0o600 });
  const files = EXPECTED_PATHS.map(path => {
    const file = join(project, path);
    assert(lstatSync(file).isFile(), 'Only regular source/record files are exported');
    const bytes = readFileSync(file);
    return { path, bytes: bytes.length, sha256: sha256(bytes), blake3: fileDigest(bytes) };
  });
  const result = {
    state: 'prepared', registry_commit: REGISTRY_COMMIT, workshop_commit: WORKSHOP_COMMIT,
    public_cli_blob: CLI_BLOB, workspace, patch: { name: patchName, bytes: patch.length, sha256: sha256(patch), blake3: fileDigest(patch) },
    files, generated_record: 'signed-event-effects-distribution-record.json', owner_record: 'signed-event-effects-record.json',
    added: receipt.added, already: receipt.already, source_record_generated_by_original_owner: true,
    internal_reuse_option_used: false, publication_performed: false,
  };
  writeJson(join(out, 'signed-event-effects-distribution-result.json'), result);
  process.stdout.write(`${JSON.stringify({ state: result.state, files: files.length, patch_bytes: patch.length, result: 'signed-event-effects-distribution-result.json', publication_performed: false })}\n`);
}

prepare().catch(error => {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
});
