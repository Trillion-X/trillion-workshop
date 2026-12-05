# check-license-online

`check-license-online` is the online verifier for signed event/effect policy data.
It does not own product-specific deal, referral, meter, account, or activation
vocabulary. Callers submit signed events; the service verifies them against the
configured signed lifecycle bundle, appends accepted events to the
event-state-store accepted-events file, and exposes the derived effect projection.

## Active Surface

| Path | Purpose |
| --- | --- |
| `POST /signed-events` | Admit one or more signed events and return append receipts plus the current projection |
| `GET /effects` | Read derived effects, optionally filtered by `kind`, `subject`, and `object` |
| `POST /protected-runtime-permission` | Issue a verifier packet from already-derived signed effects for a device-bound, manifest-bound protected-runtime permission |
| `GET /health` | Report whether the signed event/effect lifecycle state and checked projection are loaded, including the last exact load/projection error when degraded |

## Source Files

| File | Purpose |
| --- | --- |
| `src/signed_event_effect_state.rs` | Loads, verifies, and adopts the signed lifecycle graph bundle plus signed observed fact set from object storage |
| `src/publish_signed_event_effect_state.rs` | Signs and publishes lifecycle state through the same object-store contract |
| `src/bin/publish_signed_event_effect_state.rs` | Generic CLI wrapper for lifecycle state publishing |
| `src/issuer_v2_trial_bundle.rs` | SSOT for the v2 per-device `runtime_permission` trial-lease rule-graph, lifecycle-graph, lifecycle bundle, and reference fact set. Shared by `tests/trial_grant_reference_test.rs` and `src/bin/emit_issuer_v2_trial_bundle.rs` so both read the same proven shape instead of maintaining two copies |
| `src/bin/emit_issuer_v2_trial_bundle.rs` | Generic CLI wrapper that writes the v2 trial-lease lifecycle bundle + fact set to disk as plain JSON, ready for `publish_signed_event_effect_state` (dry-run proof or a real publish); also derives a public key hex from a signing seed hex file via `--print-pubkey-for-seed-hex-file` |
| `src/signed_event_admission.rs` | Generic client helper that signs event payloads with `signed-event-effects` and submits them to the authority admission route |
| `src/bin/admit_signed_event_effects.rs` | Generic CLI wrapper for signing and admitting one signed-event-effects payload |
| `src/bin/write_protected_runtime_local_device_identity.rs` | Generic CLI wrapper that creates or reuses the local protected-runtime device identity |
| `src/bin/write_protected_runtime_permission_files.rs` | Generic CLI wrapper that verifies signed product parts, requests a verifier packet, and writes local permission files |
| `src/event_effect_store.rs` | Persists admitted signed events through `event-state-store` |
| `src/event_effect.rs` | Request and response DTOs for the generic route surface |
| `src/protected_runtime_permission.rs` | Turns signed effects into protected-runtime verifier packets and atomically writes local permission files after re-verification |
| `src/handler.rs` | HTTP route handlers for event admission and effect projection |
| `src/main.rs` | Axum composition root for the online verifier |

## Configuration

| Variable | Required | Default |
| --- | --- | --- |
| `CHECK_LICENSE_ONLINE_LISTEN_ADDR` | No | `0.0.0.0:8080` |
| `CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_BUNDLE_OBJECT_KEY` | No | `signed-event-effects/lifecycle-bundle.json` |
| `CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_BUNDLE_SIGNATURE_OBJECT_KEY` | No | `signed-event-effects/lifecycle-bundle.sig` |
| `CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_FACT_SET_OBJECT_KEY` | No | `signed-event-effects/lifecycle-fact-set.json` |
| `CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_FACT_SET_SIGNATURE_OBJECT_KEY` | No | `signed-event-effects/lifecycle-fact-set.sig` |
| `CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_STATE_REFRESH_SECS` | No | `300` |
| `CHECK_LICENSE_ONLINE_ACCEPTED_SIGNED_EVENTS_FILE_PATH` | No | `/data/check-license-online/accepted-signed-events.jsonl` |
| `CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX` | Yes | None |
| `CHECK_LICENSE_ONLINE_SIGNING_KEY_HEX` | Yes | None |
| `CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD` | Yes | None |
| `CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON` | Yes | None |

The active service and lifecycle-state publisher both use the same generic
object-store registry. The selected method is data, not code: `filesystem` and
`sigv4` are registered by default, and settings are supplied through the
object-store config JSON.

## Lifecycle State Publishing

Lifecycle bundle and fact-set records use a suffix-free `schema` field. Shape
validation and required fields define the active contract; numbered schema-name
forks are not an active compatibility path.

Publish signed lifecycle data with:

```bash
cargo run -p check-license-online --bin publish_signed_event_effect_state -- \
  --bundle /path/to/lifecycle-bundle.json \
  --fact-set /path/to/lifecycle-fact-set.json \
  --signing-seed-hex-file /path/to/signing-seed.hex \
  --publisher-public-key-hex "$CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX" \
  --object-store-method "$CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD" \
  --object-store-settings-json-file /path/to/object-store-settings.json
```

The publisher stamps the bundle and fact-set `signed_at` values at publish time,
reads private key material and object-store settings from files, signs both
canonical JSON documents with `entitlement::Signing`, verifies that the checked
lifecycle projection is satisfied by the separate fact set, writes both JSON
documents and signatures to configured object keys, and prints only hashes and
object keys. Private key material and object-store secrets are never accepted as
direct argv/env text by this publisher.

Lifecycle projections that declare selectors or predicates are satisfied only by
matching generic facts in the separately signed lifecycle fact set. Structure
alone is not readiness. The retired embedded `lifecycle_facts` bundle field is
rejected.

## Issuer v2 Trial-Lease De-Risking Artifact

`deploy/issuer-v2-trial/` holds the emitted v2 per-device `runtime_permission`
trial-lease lifecycle bundle + reference fact set, proven end-to-end through
the real `publish_signed_event_effect_state --dry-run` path (full
canonicalize + sign + verify + structural/projection proof, no object-store
credentials required). See `deploy/issuer-v2-trial/README.md` for the exact
proof-run and owner-launch publish commands. Emit fresh artifacts with:

```bash
cargo run -p check-license-online --bin emit_issuer_v2_trial_bundle
```

## Signed Event Admission CLI

Admit a generic event payload with:

```bash
cargo run -p check-license-online --bin admit-signed-event-effects -- \
  --payload /path/to/event-payload.json \
  --signing-seed-hex-file /path/to/signing-seed.hex \
  --signer-id operator \
  --authority-url "$CHECK_LICENSE_ONLINE_AUTHORITY_URL"
```

The command reads an already-authored `signed-event-effects` payload, signs it
with the existing `signed-event-effects::sign_event_payload` primitive, then
submits `{ "events": [...] }` to the normal `/signed-events` route. It does not
own product vocabulary, account policy, payment providers, runtime routing, or
package deployment. Product-specific publish workflows supply event payload data
and process inputs; this binary only performs generic signing and authority
admission.

Payload templates may use generic `signed-event-effects.value-source` entries
for late-bound process data: exact file multihashes, JSON pointer values, JSON
pointer canonical multihashes, canonical multihashes of explicit resolved
objects, and string joins. These sources are generic payload material resolvers;
they do not add product-specific policy to the verifier.

## Protected Runtime Permission Files

Ensure the local protected-runtime device identity without contacting the
online authority with:

```bash
cargo run -p check-license-online --bin write-protected-runtime-local-device-identity -- \
  --check-license-root /path/to/protected-runtime/local-device-identity
```

The command only creates or reuses the standard `this-device.key` and prints the
device hash. It does not admit events, request permissions, read product data,
or know which product or package store is using the identity.

Write local protected-runtime permission files with:

```bash
cargo run -p check-license-online --bin write-protected-runtime-permission-files -- \
  --authority-url "$CHECK_LICENSE_ONLINE_AUTHORITY_URL" \
  --signed-copy-manifest-file /path/to/signed-copy-manifest.json \
  --copy-manifest-public-key-file /path/to/copy-manifest-public-key.hex
```

The command verifies the signed copy manifest before contacting the online
authority, creates or reuses the local `this-device.key`, sends the copy
manifest signature plus the copy manifest public key, asks
`/protected-runtime-permission` for a device-bound verifier packet, verifies
the returned lease, copy manifest signature, copy manifest hash, device hash,
and revocation epoch locally, then writes only the standard protected-runtime
permission files. The copy manifest key and lease issuer key are separate trust
facts. It does not control caller domains, routes,
delivery systems, commercial screens, policy meanings, or package behavior.

Signed copy-manifest inputs name the provenance-record bytes as
`records_kept_to_explain_these_files_to_copy_ref`. The protected-runtime writer accepts only the
copy-manifest field names because they describe why these files were copied and byte
membership, not runtime currentness.

The local `this-device.key`, `latest-accepted-revocation-epoch.json`, and
generated runtime lease also use suffix-free `schema` fields. The file writer
writes the active shape only; it does not keep numbered schema forks alive. A
persisted local device key that predates the `schema` field is canonicalized
once only after the private seed, public key, and device hash verify against
each other. A previous accepted-revocation-epoch source, either schema-less or
carrying the exact previous schema, is consumed once by preserving only its
monotonic `persisted_revocation_epoch`, writing
`latest_accepted_revocation_epoch` into the active file, and deleting the old
source file. Invalid identity file contents and wrong explicit accepted
revocation epoch schemas still fail closed.

Protected-runtime effect selection is bound before cardinality. The online
verifier first narrows effects by the descriptor-declared material keys for the
requesting device hash and computed product manifest hash, then requires the
remaining candidate set to contain exactly one effect. Optional `effect_id`,
`subject`, and `object` are additional exact selectors, not replacements for
device/manifest binding. This lets many devices and many manifests share the
same generic permission primitive without turning the authority into a
single-device singleton.

The online verifier and local permission-file writer depend on the generic `entitlement` crate,
not the generated `entitlement-wasm` product package. Generated WASM artifacts
remain generated by the entitlement code-generation path and are not part of
this native product-build closure.

## L030 Replacement

The prior product evaluator, signer binary, referral endpoints, activation
endpoints, meter endpoints, account endpoints, quote endpoints, and broad
product-control commands are not kept as compatibility surfaces. Their
replacement is the generic signed event/effect primitive plus the narrow
protected-runtime permission-file writer:

1. Society-specific facts are event data.
2. Society-specific meanings are signed lifecycle/rule data.
3. The Rust service only verifies signatures, appends events, replays rules, and
   serves derived effects.
4. The local permission-file writer only turns an already-derived protected-runtime effect
   into the standard offline permission files after verifying all bindings.

## Forbidden Regression Guard

`tests/signed_event_effect_routes_test.rs` walks active Rust source and rejects
the retired domain-specific route/request surface. The test constructs the
retired names from pieces so the source tree cannot accidentally reintroduce
them as active type names, functions, or routes.

Plain English: caller programs can express domain-specific facts and meanings
as signed event/rule data. Those meanings must not come back as Rust route
families or request types in this service.
