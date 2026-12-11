// /Users/brianakhtar/dev/architect/crates/check-license-online/src/issuer_v2_trial_bundle.rs
//
// Purpose:
// Single canonical (SSOT) source for the v2 per-device `runtime_permission` trial-lease
// signed-event/effect bundle. This is the SAME rule-graph + lifecycle-graph shape proven
// end-to-end (issue -> write local permission files -> boot gate) by
// tests/trial_grant_reference_test.rs. Moving it here means the test module and the
// operator-facing emit binary (src/bin/emit_issuer_v2_trial_bundle.rs) both read the
// SAME data instead of maintaining two copies that could silently drift.
//
// Invariants:
// - The rule-graph's signer authority public key is caller-supplied DATA (a function
//   parameter), never a hardcoded literal -- the reference/dry-run key is a caller
//   choice, not a property of this module.
// - The lifecycle bundle's `signed_at` is a placeholder; the real publisher
//   (publish_signed_event_effect_state) overwrites it at sign time.
// - No product, account, package, or payment vocabulary -- `runtime_permission` is the
//   same generic effect kind the protected-runtime issuer already emits.

use std::collections::BTreeMap;

use serde_json::json;
use signed_event_effects::{
    CapabilityEffectLifecycleGraph, CapabilityEffectLifecycleNode,
    CapabilityEffectLifecycleProjectionDescriptor, EffectRule, EffectTemplate, FactField,
    FactSelector, RuleGraph, SignerAuthority, ValueRef, ValueSource,
};

use crate::signed_event_effect_state::{
    SignedEventEffectLifecycleBundle, SignedEventEffectLifecycleFactSet,
};

/// The proven v2 trial-lease lifecycle graph: a single `ready` node with an
/// `admission` projection descriptor and the `protected_runtime_permission_descriptors`
/// attribute the issuer route reads to mint a per-device lease with a short
/// (1 hour) TTL renewed online -- the trial window itself is enforced by the
/// SP3 revocation-epoch high-water-mark, not a date field on the lease.
pub fn issuer_v2_trial_lifecycle_graph(
    allowed_environments: &[String],
    allowed_bundle_ids: &[String],
    expires_after_seconds: i64,
    issuer_key_id: &str,
) -> CapabilityEffectLifecycleGraph {
    let mut attributes = BTreeMap::new();
    attributes.insert(
        "protected_runtime_permission_descriptors".to_string(),
        json!({
            "descriptors": [{
                // Distinct id so the merge can APPEND this into an account bundle whose
                // own (activation_count) descriptor is already "default" without an id
                // collision. Runtime selection is by effect_kind, so the id is just an
                // explicit-selection handle.
                "descriptor_id": "runtime-permission-trial",
                "effect_kind": "runtime_permission",
                "material_keys": {
                    "license_account_id": "license_account_id",
                    "activation_id": "activation_id",
                    "grant_id": "grant_id",
                    "device_public_key_hash": "device_public_key_hash",
                    "manifest_hash": "manifest_hash",
                    "resource_id": "resource_id",
                    "revocation_epoch": "revocation_epoch",
                    "max_devices": "max_devices"
                },
                "lease": {
                    "issuer_key_id": issuer_key_id,
                    // lease TTL renewed online; window enforced by revocation-epoch
                    "expires_after_seconds": expires_after_seconds,
                    "capabilities": ["open"],
                    "allowed_origins": [],
                    // Non-empty so a device presenting its environment/bundle id can
                    // actually reach a Valid verdict -- entitlement::verify_activation_lease
                    // denies boot outright when either allow-list is empty, independent of
                    // the revocation-epoch enforcement this bundle exists to prove.
                    "allowed_environments": allowed_environments,
                    "allowed_bundle_ids": allowed_bundle_ids
                }
            }]
        }),
    );
    CapabilityEffectLifecycleGraph {
        graph_id: "graph-a".to_string(),
        content_refs: Vec::new(),
        nodes: vec![CapabilityEffectLifecycleNode {
            node_id: "node-a".to_string(),
            kind: "ready".to_string(),
            content_ref_ids: Vec::new(),
            attributes: BTreeMap::new(),
        }],
        dependencies: Vec::new(),
        proof_descriptors: Vec::new(),
        projection_descriptors: vec![CapabilityEffectLifecycleProjectionDescriptor {
            projection_id: "projection-a".to_string(),
            kind: "admission".to_string(),
            node_ids: vec!["node-a".to_string()],
            selectors: Vec::new(),
            predicates: Vec::new(),
            effects: Vec::new(),
            attributes: BTreeMap::new(),
        }],
        attributes,
    }
}

/// The proven v2 trial-lease rule-graph: a single `runtime.permission` fact selector
/// emitting a `runtime_permission` effect carrying the material keys the issuer route
/// (`check_license_online::handler::issue_protected_runtime_permission`) reads to mint
/// a per-device lease. `operator_public_key_hex` is the signer authority allowed to sign
/// `runtime.*` namespace events -- it is caller-supplied DATA, never baked into this
/// module, so callers can point the same rule shape at any real operator key.
pub fn issuer_v2_trial_rule_graph(operator_public_key_hex: &str) -> RuleGraph {
    RuleGraph {
        authorities: vec![SignerAuthority {
            signer_id: "operator".to_string(),
            public_key_hex: operator_public_key_hex.to_string(),
            namespaces: vec!["runtime".to_string()],
        }],
        reject: vec![],
        emit: vec![EffectRule {
            rule_id: "runtime-permission".to_string(),
            selectors: vec![FactSelector {
                alias: "grant".to_string(),
                subject: None,
                relation: Some("runtime.permission".to_string()),
                object: None,
                attributes: BTreeMap::new(),
            }],
            predicates: vec![],
            effects: vec![EffectTemplate { material_merge: Vec::new(),
                effect_id: vec![
                    ValueSource::Literal {
                        value: json!("runtime-permission"),
                    },
                    field_source(FactField::Subject),
                    field_source(FactField::Object),
                ],
                kind: "runtime_permission".to_string(),
                subject: Some(field_source(FactField::Subject)),
                object: Some(field_source(FactField::Object)),
                material: BTreeMap::from([
                    (
                        "license_account_id".to_string(),
                        field_source(FactField::Attribute {
                            key: "license_account_id".to_string(),
                        }),
                    ),
                    (
                        "activation_id".to_string(),
                        field_source(FactField::Attribute {
                            key: "activation_id".to_string(),
                        }),
                    ),
                    (
                        "grant_id".to_string(),
                        field_source(FactField::Attribute {
                            key: "grant_id".to_string(),
                        }),
                    ),
                    (
                        "device_public_key_hash".to_string(),
                        field_source(FactField::Attribute {
                            key: "device_public_key_hash".to_string(),
                        }),
                    ),
                    (
                        "manifest_hash".to_string(),
                        field_source(FactField::Attribute {
                            key: "manifest_hash".to_string(),
                        }),
                    ),
                    (
                        "resource_id".to_string(),
                        field_source(FactField::Attribute {
                            key: "resource_id".to_string(),
                        }),
                    ),
                    (
                        "revocation_epoch".to_string(),
                        field_source(FactField::Attribute {
                            key: "revocation_epoch".to_string(),
                        }),
                    ),
                    (
                        "max_devices".to_string(),
                        field_source(FactField::Attribute {
                            key: "max_devices".to_string(),
                        }),
                    ),
                ]),
            }],
        }],
    }
}

/// Assembles the full signed-event/effect lifecycle bundle the publisher
/// (`publish_signed_event_effect_state`) signs. `signed_at` is a placeholder --
/// the publisher overwrites it with the real publish timestamp before signing.
pub fn issuer_v2_trial_lifecycle_bundle(
    bundle_id: &str,
    operator_public_key_hex: &str,
    allowed_environments: &[String],
    allowed_bundle_ids: &[String],
    expires_after_seconds: i64,
    issuer_key_id: &str,
) -> SignedEventEffectLifecycleBundle {
    SignedEventEffectLifecycleBundle {
        schema: "signed-event-effects.lifecycle".to_string(),
        bundle_id: bundle_id.to_string(),
        signed_at: "1970-01-01T00:00:00Z".to_string(),
        rule_graph: issuer_v2_trial_rule_graph(operator_public_key_hex),
        lifecycle_graph: issuer_v2_trial_lifecycle_graph(
            allowed_environments,
            allowed_bundle_ids,
            expires_after_seconds,
            issuer_key_id,
        ),
    }
}

/// The reference fact set published alongside the bundle. Empty: the lifecycle
/// graph's single `admission` projection descriptor has no selectors/predicates,
/// so it is satisfied with zero observed facts (the same shape proven satisfied
/// by `publish_signed_event_effect_state::tests::publish_writes_bytes_that_the_service_loader_verifies`).
pub fn issuer_v2_trial_reference_fact_set(fact_set_id: &str) -> SignedEventEffectLifecycleFactSet {
    SignedEventEffectLifecycleFactSet {
        schema: "signed-event-effects.lifecycle-facts".to_string(),
        fact_set_id: fact_set_id.to_string(),
        signed_at: "1970-01-01T00:00:00Z".to_string(),
        facts: Vec::new(),
    }
}

/// Report describing what a call to `merge_trial_rule_into_bundle` added.
/// Every field defaults to "nothing changed" so a second (idempotent) call
/// over an already-merged bundle reports zero additions instead of silently
/// duplicating rows.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MergeReport {
    pub rule_ids_added: Vec<String>,
    pub authority_added: bool,
    pub authority_namespace_merged: bool,
    pub descriptor_attribute_keys_added: Vec<String>,
    /// descriptor_ids appended INTO an account's pre-existing
    /// `protected_runtime_permission_descriptors.descriptors` array (the account
    /// already carries its own, e.g. an activation_count descriptor).
    pub descriptor_ids_appended: Vec<String>,
}

/// Merges the SSOT v2 per-device trial `runtime_permission` rule + lifecycle
/// attribute into an owner's existing account bundle, IN PLACE, additively
/// and idempotently -- re-running this over an already-merged bundle is a
/// no-op (an empty `MergeReport`).
///
/// This is the mechanism the `merge-trial-rule-into-account-bundle` CLI
/// (`src/bin/merge_trial_rule_into_account_bundle.rs`) wraps: the live
/// issuer loads ONE signed bundle that must serve BOTH account-access
/// effects (already in `account.rule_graph` / `account.lifecycle_graph`)
/// AND the per-device trial-lease effect this function adds. Never publish
/// the trial-only bundle produced by `issuer_v2_trial_lifecycle_bundle` over
/// a live account bundle -- that would drop every account rule and brick
/// live accounts.
///
/// Merge semantics (additive, idempotent, never clobbering existing account
/// content):
/// 1. Emit rules: pushed only if no existing rule shares the trial rule's
///    `rule_id`.
/// 2. Signer authorities: deduped by `public_key_hex`. An existing authority
///    for that key has the trial's namespaces UNIONED in (e.g. "runtime"
///    added alongside "account") instead of a duplicate authority being
///    appended.
/// 3. Lifecycle attributes (`protected_runtime_permission_descriptors`):
///    inserted only if the key is absent. If the key is already present
///    with an IDENTICAL value, the call is a no-op re-run. If present with a
///    DIFFERENT value, this returns `Err` -- a real owner-visible collision
///    that must be resolved by hand, never silently overwritten.
pub fn merge_trial_rule_into_bundle(
    account: &mut SignedEventEffectLifecycleBundle,
    operator_public_key_hex: &str,
) -> Result<MergeReport, String> {
    let trial_rule_graph = issuer_v2_trial_rule_graph(operator_public_key_hex);
    // Production trial values: 7-day lease TTL (604800 seconds), production environment,
    // production bundle ID, production issuer key ID. These values match the emit bin's
    // production defaults (emit_issuer_v2_trial_bundle.rs --allowed-environments production
    // --allowed-bundle-ids bitfield --lease-ttl-seconds 604800 --issuer-key-id bitfield-trial-issuer).
    // The lifecycle graph's lease.expires_after_seconds is enforced at runtime by the boot gate
    // (entitlement::verify_activation_lease); the SP3 high-water-mark revocation-epoch floor
    // provides the per-device trial window enforcement independent of this TTL.
    let trial_lifecycle_graph = issuer_v2_trial_lifecycle_graph(
        &["production".to_string()],
        &["bitfield".to_string()],
        604800, // 7 days in seconds
        "bitfield-trial-issuer",
    );
    let mut report = MergeReport::default();

    // 1. Emit rules: additive, deduped by rule_id.
    for rule in trial_rule_graph.emit {
        let already_present = account
            .rule_graph
            .emit
            .iter()
            .any(|existing| existing.rule_id == rule.rule_id);
        if !already_present {
            report.rule_ids_added.push(rule.rule_id.clone());
            account.rule_graph.emit.push(rule);
        }
    }

    // 2. Signer authorities: dedup by public_key_hex; union namespaces into
    //    an existing authority for the same key instead of duplicating it.
    for trial_authority in trial_rule_graph.authorities {
        let existing = account
            .rule_graph
            .authorities
            .iter_mut()
            .find(|existing| existing.public_key_hex == trial_authority.public_key_hex);
        match existing {
            Some(existing_authority) => {
                for namespace in trial_authority.namespaces {
                    if !existing_authority.namespaces.contains(&namespace) {
                        existing_authority.namespaces.push(namespace);
                        report.authority_namespace_merged = true;
                    }
                }
            }
            None => {
                account.rule_graph.authorities.push(trial_authority);
                report.authority_added = true;
            }
        }
    }

    // 3. Lifecycle attributes: additive-only -- never clobber a live
    //    account's existing key, but tolerate an identical-value re-run.
    const DESCRIPTORS_KEY: &str = "protected_runtime_permission_descriptors";
    for (key, value) in trial_lifecycle_graph.attributes {
        match account.lifecycle_graph.attributes.get_mut(&key) {
            None => {
                report.descriptor_attribute_keys_added.push(key.clone());
                account.lifecycle_graph.attributes.insert(key, value);
            }
            Some(existing_value) if existing_value == &value => {
                // Idempotent re-run: identical value already present, no-op.
            }
            // The account bundle already carries its OWN
            // protected_runtime_permission_descriptors (e.g. an activation_count
            // descriptor). Do NOT refuse -- APPEND the trial descriptor(s) into the
            // existing `.descriptors` array, deduped by descriptor_id, so one bundle
            // serves both the account model and the per-device runtime lease.
            Some(existing_value) if key == DESCRIPTORS_KEY => {
                let existing_arr = existing_value
                    .get_mut("descriptors")
                    .and_then(|v| v.as_array_mut())
                    .ok_or_else(|| format!(
                        "account lifecycle_graph.attributes[\"{key}\"] has no `descriptors` array to append into"
                    ))?;
                let existing_ids: Vec<String> = existing_arr
                    .iter()
                    .filter_map(|d| {
                        d.get("descriptor_id")
                            .and_then(|v| v.as_str())
                            .map(String::from)
                    })
                    .collect();
                let trial_arr = value
                    .get("descriptors")
                    .and_then(|v| v.as_array())
                    .ok_or_else(|| {
                        format!(
                        "trial lifecycle_graph.attributes[\"{key}\"] has no `descriptors` array"
                    )
                    })?;
                for trial_descriptor in trial_arr {
                    let trial_id = trial_descriptor
                        .get("descriptor_id")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "trial descriptor is missing descriptor_id".to_string())?;
                    if existing_ids.iter().any(|id| id == trial_id) {
                        // Idempotent: this trial descriptor is already merged in.
                        continue;
                    }
                    existing_arr.push(trial_descriptor.clone());
                    report.descriptor_ids_appended.push(trial_id.to_string());
                }
            }
            Some(_) => {
                return Err(format!(
                    "lifecycle_graph.attributes[\"{key}\"] already exists with a different value; refusing to overwrite a live account attribute -- resolve the conflict by hand before merging"
                ));
            }
        }
    }

    Ok(report)
}

fn field_source(field: FactField) -> ValueSource {
    ValueSource::Field {
        value_ref: ValueRef {
            alias: "grant".to_string(),
            field,
        },
    }
}
