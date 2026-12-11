# check-license-online deploy

The deployment runs the generic signed event/effect verifier.

Deploy from the dev root so the Architect source and the checked
signed-event-effects source are both present in the Docker context:

```bash
fly deploy /Users/brianakhtar/dev \
  --config /Users/brianakhtar/dev/architect/fly.toml \
  --dockerfile architect/crates/check-license-online/Dockerfile \
  --ignorefile architect/crates/check-license-online/deploy/dockerignore.dev-root \
  --remote-only
```

Required secret/config material:

| Variable | Purpose |
| --- | --- |
| `CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX` | Verifies the signed lifecycle bundle and signed lifecycle fact set |
| `CHECK_LICENSE_ONLINE_SIGNING_KEY_HEX` | Reserved service signing key material |
| `CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD` | Object-store adapter method |
| `CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON` | Object-store adapter settings |

Publication inputs are intentionally stricter than service boot inputs:

| Input | Purpose |
| --- | --- |
| `--signing-seed-hex-file` | File containing the lifecycle state signing seed hex |
| `--object-store-settings-json-file` | File containing the object-store settings JSON used by the publisher |

The publisher process must not receive private keys or object-store secret JSON
as direct argv/env text. It stamps lifecycle document `signed_at` values at
publish time and fails before writing objects when the lifecycle graph projection
is unsatisfied by the signed fact set.

Object-store records:

| Object key | Purpose |
| --- | --- |
| `signed-event-effects/lifecycle-bundle.json` | Signed event/effect lifecycle bundle |
| `signed-event-effects/lifecycle-bundle.sig` | Signature over the canonical lifecycle bundle |
| `signed-event-effects/lifecycle-fact-set.json` | Signed observed lifecycle fact set |
| `signed-event-effects/lifecycle-fact-set.sig` | Signature over the canonical lifecycle fact set |

Runtime accepted signed-event file:

| Path | Purpose |
| --- | --- |
| `/data/check-license-online/accepted-signed-events.jsonl` | File used to persist accepted signed events |

Health response fields:

| Field | Meaning |
| --- | --- |
| `signed_event_effect_lifecycle_loaded` | Whether the signed lifecycle state and checked projection are active |
| `lifecycle_bundle_id` | Active bundle identifier |
| `lifecycle_fact_set_id` | Active fact-set identifier |
| `lifecycle_schema` | Active bundle schema |
| `lifecycle_signed_at` | Signed timestamp from the active bundle |
| `lifecycle_fact_set_signed_at` | Signed timestamp from the active fact set |
| `lifecycle_graph_hash` | Canonical hash of the active lifecycle graph |
| `lifecycle_fact_count` | Number of active lifecycle facts |
| `lifecycle_projection_count` | Number of checked lifecycle projections |
| `lifecycle_error_count` | Number of lifecycle error facts in the active projection |
