# Issuer v2 Trial-Lease Bundle — Emitted Artifacts

## Purpose

De-risks the "issuer v2" launch step: proves the per-device
`runtime_permission` trial-lease signed-event/effect bundle signs, verifies,
and passes projection validation through the REAL publisher (`--dry-run`
path, same loader the live issuer uses) — no S3 credentials required. What
remains for the owner is running the same command with real keys and a real
object store.

## Files

| File | Purpose |
|------|---------|
| `lifecycle-bundle.json` | `SignedEventEffectLifecycleBundle` — the rule-graph (who may sign, what `runtime_permission` effect a `runtime.permission` fact emits) + the lifecycle graph (the `admission` projection descriptor the loader must satisfy). |
| `lifecycle-fact-set.json` | `SignedEventEffectLifecycleFactSet` — the reference fact set published alongside the bundle. Empty (`facts: []`), matching the `admission` projection descriptor's empty selectors/predicates, so it is vacuously satisfied (proven by `publish_signed_event_effect_state`'s own unit test `publish_writes_bytes_that_the_service_loader_verifies`). |

Both files were emitted by:

```
cargo run -p check-license-online --bin emit_issuer_v2_trial_bundle
```

which reads the SSOT trial rule-graph/lifecycle-graph/fact-set shape from
`check_license_online::issuer_v2_trial_bundle` — the SAME shape proven
end-to-end (issue → write local permission files → boot gate) by
`tests/trial_grant_reference_test.rs`.

## IMPORTANT — these are REFERENCE / dry-run values, not production keys

- `lifecycle-bundle.json`'s `rule_graph.authorities[0].public_key_hex` is the
  **test** operator key derived from the reference private key
  `hex::encode([7u8; 32])` (`entitlement::Signing::public_key_from_private`).
  This is the SAME key the crate's committed test suite
  (`tests/trial_grant_reference_test.rs`) uses to prove the trial-grant flow.
  It is safe for `--dry-run` proof runs. **An owner MUST NOT publish this
  bundle to production** — it would let anyone holding the well-known
  `[7, 7, ..., 7]` seed forge `runtime_permission` grants.
- `signed_at` on both files is a placeholder (`1970-01-01T00:00:00Z`) —
  `publish_signed_event_effect_state` always overwrites it with the real
  publish timestamp at sign time.
- The `--publisher-public-key-hex` used below is derived from the SAME
  reference seed (`[7u8; 32]`), independent of the operator key baked into
  the bundle — the publisher signs the outer envelope; the operator
  authority inside the rule-graph signs/authorizes the events the issuer
  later emits. They are different roles and may use different keys.

## Proof run (already executed, dry-run, no object store needed)

```bash
cd /Users/brianakhtar/dev/architect

# 1. Emit the bundle + fact set (this directory's two JSON files).
cargo run -p check-license-online --bin emit_issuer_v2_trial_bundle

# 2. Write the reference seed hex to a file (same seed the test suite uses).
printf '%s' "$(python3 -c "print('07'*32)")" > /tmp/issuer-v2-ref-seed.hex

# 3. Derive the matching public key hex from that seed file.
PUBKEY=$(cargo run -q -p check-license-online --bin emit_issuer_v2_trial_bundle -- \
  --print-pubkey-for-seed-hex-file /tmp/issuer-v2-ref-seed.hex)

# 4. Run the REAL publisher's --dry-run path: full canonicalize + sign +
#    verify + structural/projection proof via the same loader the live
#    issuer uses. No object store credentials required in dry-run.
cargo run -p check-license-online --bin publish_signed_event_effect_state -- \
  --bundle crates/check-license-online/deploy/issuer-v2-trial/lifecycle-bundle.json \
  --fact-set crates/check-license-online/deploy/issuer-v2-trial/lifecycle-fact-set.json \
  --signing-seed-hex-file /tmp/issuer-v2-ref-seed.hex \
  --publisher-public-key-hex "$PUBKEY" \
  --object-store-method noop \
  --dry-run
```

Result: `{"ok": true, "dry_run": true, "report": {...}}` — the bundle signs,
canonicalizes, and passes `load_signed_event_effect_state_from_signed_bytes`
(structural checks + `project_capability_effect_lifecycle_graph_with_facts` +
`require_lifecycle_projection_set_satisfied`), proving the v2 trial-lease
shape is launch-ready.

## Owner publish command (real launch — NOT run by this proof)

The owner must:

1. Generate/hold a **real** operator signing key, and pass its public key hex
   as `--operator-public-key-hex` to `emit_issuer_v2_trial_bundle` (re-run
   emission — do NOT publish the reference bundle above).
2. Choose a real `--bundle-id` (the default
   `bitfield-runtime-trial-lease-v2` is a placeholder name).
3. Review/adjust the trial lease policy embedded in the lifecycle graph's
   `protected_runtime_permission_descriptors` attribute (lease TTL,
   `allowed_origins`, `allowed_environments`, `allowed_bundle_ids`) for the
   real trial product surface — these currently mirror the test suite's
   `test`/`com.test.app` values.
4. Publish for real (no `--dry-run`, real signing seed, real object store):

```bash
cd /Users/brianakhtar/dev/architect

# Re-emit with the REAL operator key and REAL bundle id first:
cargo run -p check-license-online --bin emit_issuer_v2_trial_bundle -- \
  --out-dir crates/check-license-online/deploy/issuer-v2-trial \
  --bundle-id <REAL_BUNDLE_ID> \
  --operator-public-key-hex <REAL_OPERATOR_PUBLIC_KEY_HEX>

cargo run -p check-license-online --bin publish_signed_event_effect_state -- \
  --bundle crates/check-license-online/deploy/issuer-v2-trial/lifecycle-bundle.json \
  --fact-set crates/check-license-online/deploy/issuer-v2-trial/lifecycle-fact-set.json \
  --signing-seed-hex-file /Users/brianakhtar/.bitfield/runtime-kit/machine-secrets/bitfield-account-portal-signed-event-signing-seed \
  --publisher-public-key-hex <REAL_PUBLISHER_PUBLIC_KEY_HEX> \
  --object-store-method sigv4 \
  --object-store-settings-json-file <OWNER_S3_OBJECT_STORE_SETTINGS_JSON_FILE>
```

Omit `--dry-run` for the real publish. `--publisher-public-key-hex` must be
derived from the SAME seed as
`--signing-seed-hex-file`, e.g. via:

```bash
cargo run -q -p check-license-online --bin emit_issuer_v2_trial_bundle -- \
  --print-pubkey-for-seed-hex-file /Users/brianakhtar/.bitfield/runtime-kit/machine-secrets/bitfield-account-portal-signed-event-signing-seed
```
