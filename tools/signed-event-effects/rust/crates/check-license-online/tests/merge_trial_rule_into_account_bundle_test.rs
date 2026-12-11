// /Users/brianakhtar/dev/architect/crates/check-license-online/tests/merge_trial_rule_into_account_bundle_test.rs
//
// PURPOSE: Prove `check_license_online::issuer_v2_trial_bundle::merge_trial_rule_into_bundle`
// (the mechanism behind the `merge-trial-rule-into-account-bundle` CLI) merges the SSOT
// v2 per-device trial `runtime_permission` rule + lifecycle attribute into an owner's
// EXISTING account bundle without dropping any account content, and that re-running the
// merge over an already-merged bundle is a true no-op (idempotent -- no duplicate rules,
// authorities, or attributes).
//
// This is the exact operational hazard the CLI exists to prevent: the live issuer loads
// ONE signed bundle serving BOTH account-access rules (license_access / account_plan /
// activation_count) AND the trial runtime_permission rule. Publishing the trial-ONLY
// bundle (issuer_v2_trial_lifecycle_bundle) over a live account bundle would silently
// drop every account rule and brick live accounts -- this merge is additive-only.

use std::collections::BTreeMap;

use check_license_online::issuer_v2_trial_bundle::merge_trial_rule_into_bundle;
use check_license_online::signed_event_effect_state::SignedEventEffectLifecycleBundle;
use entitlement::Signing;
use serde_json::json;
use signed_event_effects::{
    CapabilityEffectLifecycleGraph, EffectRule, EffectTemplate, FactSelector, RuleGraph,
    SignerAuthority, ValueSource,
};

fn operator_public_key_hex() -> String {
    Signing::public_key_from_private(&hex::encode([7u8; 32])).unwrap()
}

/// A minimal synthetic "account" bundle: one pre-existing account emit rule,
/// one pre-existing account-namespace authority, and one pre-existing
/// lifecycle attribute. Deliberately does NOT reuse any trial shape -- the
/// point is to prove the merge preserves account content untouched while
/// adding the trial rule alongside it, not to prove projection validity.
fn synthetic_account_bundle() -> SignedEventEffectLifecycleBundle {
    let mut lifecycle_attributes = BTreeMap::new();
    lifecycle_attributes.insert("existing_account_attr".to_string(), json!({"keep": "me"}));

    SignedEventEffectLifecycleBundle {
        schema: "signed-event-effects.lifecycle".to_string(),
        bundle_id: "test-account-bundle".to_string(),
        signed_at: "2026-01-01T00:00:00Z".to_string(),
        rule_graph: RuleGraph {
            authorities: vec![SignerAuthority {
                signer_id: "operator".to_string(),
                public_key_hex: "account-signer-key-hex".to_string(),
                namespaces: vec!["account".to_string()],
            }],
            reject: vec![],
            emit: vec![EffectRule {
                rule_id: "account-license-access-stub".to_string(),
                selectors: vec![FactSelector {
                    alias: "grant".to_string(),
                    subject: None,
                    relation: Some("account.license".to_string()),
                    object: None,
                    attributes: BTreeMap::new(),
                }],
                predicates: vec![],
                effects: vec![EffectTemplate { material_merge: Vec::new(),
                    effect_id: vec![ValueSource::Literal {
                        value: json!("account-license-access"),
                    }],
                    kind: "license_access".to_string(),
                    subject: None,
                    object: None,
                    material: BTreeMap::new(),
                }],
            }],
        },
        lifecycle_graph: CapabilityEffectLifecycleGraph {
            graph_id: "account-graph".to_string(),
            content_refs: Vec::new(),
            nodes: Vec::new(),
            dependencies: Vec::new(),
            proof_descriptors: Vec::new(),
            projection_descriptors: Vec::new(),
            attributes: lifecycle_attributes,
        },
    }
}

#[test]
fn merge_preserves_account_content_and_adds_trial_rule() {
    let mut account = synthetic_account_bundle();

    let report = merge_trial_rule_into_bundle(&mut account, &operator_public_key_hex())
        .expect("first merge over a fresh account bundle must succeed");

    // (a) The pre-existing account rule is STILL present.
    assert!(
        account
            .rule_graph
            .emit
            .iter()
            .any(|rule| rule.rule_id == "account-license-access-stub"),
        "merge must preserve the account's existing emit rule"
    );

    // (b) A rule emitting kind "runtime_permission" is NOW present.
    let runtime_permission_rules: Vec<_> = account
        .rule_graph
        .emit
        .iter()
        .filter(|rule| {
            rule.effects
                .iter()
                .any(|effect| effect.kind == "runtime_permission")
        })
        .collect();
    assert_eq!(
        runtime_permission_rules.len(),
        1,
        "merge must add exactly one runtime_permission emit rule"
    );
    assert_eq!(
        report.rule_ids_added,
        vec!["runtime-permission".to_string()]
    );

    // (c) The pre-existing lifecycle attribute is STILL present with its
    // original value, untouched.
    assert_eq!(
        account
            .lifecycle_graph
            .attributes
            .get("existing_account_attr"),
        Some(&json!({"keep": "me"})),
        "merge must preserve the account's existing lifecycle attribute"
    );

    // (d) `protected_runtime_permission_descriptors` is NOW present.
    assert!(
        account
            .lifecycle_graph
            .attributes
            .contains_key("protected_runtime_permission_descriptors"),
        "merge must add the trial descriptor attribute"
    );
    assert_eq!(
        report.descriptor_attribute_keys_added,
        vec!["protected_runtime_permission_descriptors".to_string()]
    );

    // (e) An authority with the operator key covering namespace "runtime" is
    // present, and the pre-existing account authority is untouched.
    let operator_authority = account
        .rule_graph
        .authorities
        .iter()
        .find(|authority| authority.public_key_hex == operator_public_key_hex())
        .expect("merge must add an authority for the operator key");
    assert!(
        operator_authority
            .namespaces
            .iter()
            .any(|namespace| namespace == "runtime"),
        "operator authority must cover the runtime namespace"
    );
    assert!(
        report.authority_added,
        "operator key was new, so it must be added (not merged into an existing authority)"
    );
    assert!(
        account
            .rule_graph
            .authorities
            .iter()
            .any(
                |authority| authority.public_key_hex == "account-signer-key-hex"
                    && authority.namespaces == vec!["account".to_string()]
            ),
        "merge must preserve the account's existing signer authority untouched"
    );

    // Round-trip: the merged bundle serializes and re-parses as valid JSON.
    let merged_bytes = serde_json::to_vec(&account).expect("merged bundle must serialize");
    let reparsed: SignedEventEffectLifecycleBundle =
        serde_json::from_slice(&merged_bytes).expect("merged bundle must re-parse");
    assert_eq!(reparsed.bundle_id, "test-account-bundle");
}

#[test]
fn merge_is_idempotent_on_a_second_run() {
    let mut account = synthetic_account_bundle();

    merge_trial_rule_into_bundle(&mut account, &operator_public_key_hex())
        .expect("first merge must succeed");
    let emit_count_after_first = account.rule_graph.emit.len();
    let authority_count_after_first = account.rule_graph.authorities.len();
    let attribute_count_after_first = account.lifecycle_graph.attributes.len();

    let second_report = merge_trial_rule_into_bundle(&mut account, &operator_public_key_hex())
        .expect("second merge over an already-merged bundle must succeed, not conflict");

    assert_eq!(
        account.rule_graph.emit.len(),
        emit_count_after_first,
        "re-running the merge must not duplicate emit rules"
    );
    assert_eq!(
        account.rule_graph.authorities.len(),
        authority_count_after_first,
        "re-running the merge must not duplicate authorities"
    );
    assert_eq!(
        account.lifecycle_graph.attributes.len(),
        attribute_count_after_first,
        "re-running the merge must not duplicate lifecycle attributes"
    );
    assert!(
        second_report.rule_ids_added.is_empty(),
        "second merge must report zero newly-added rules"
    );
    assert!(
        !second_report.authority_added,
        "second merge must not add a duplicate authority"
    );
    assert!(
        second_report.descriptor_attribute_keys_added.is_empty(),
        "second merge must report zero newly-added attributes"
    );

    // Round-trip after the idempotent second merge too.
    let merged_bytes = serde_json::to_vec(&account).expect("merged bundle must serialize");
    let _reparsed: SignedEventEffectLifecycleBundle =
        serde_json::from_slice(&merged_bytes).expect("merged bundle must re-parse");
}

/// The real launch case: the live account bundle ALREADY carries its own
/// `protected_runtime_permission_descriptors` (an activation_count device-counting
/// descriptor). The merge must APPEND the trial runtime_permission descriptor INTO
/// that existing array (not refuse, not overwrite), keeping both — so one signed
/// bundle serves the account model AND the per-device runtime lease.
#[test]
fn merge_appends_trial_descriptor_into_a_pre_existing_descriptors_array() {
    let mut account = synthetic_account_bundle();
    // Give the account its own activation_count "default" descriptor, mirroring the
    // live bitfield-account-portal-signed-event-effects-v1 bundle.
    account.lifecycle_graph.attributes.insert(
        "protected_runtime_permission_descriptors".to_string(),
        json!({
            "descriptors": [{
                "descriptor_id": "default",
                "effect_kind": "activation_count",
                "material_keys": {
                    "license_account_id": "license_account_id", "activation_id": "activation_id",
                    "grant_id": "grant_id", "device_public_key_hash": "device_public_key_hash",
                    "manifest_hash": "manifest_hash", "resource_id": "resource_id",
                    "revocation_epoch": "revocation_epoch"
                },
                "lease": { "issuer_key_id": "account-issuer", "expires_after_seconds": 3600 }
            }]
        }),
    );

    let report = merge_trial_rule_into_bundle(&mut account, &operator_public_key_hex())
        .expect("merge must APPEND into the existing descriptors array, not refuse");

    // The trial descriptor was appended (not inserted as a whole new attribute).
    assert_eq!(
        report.descriptor_ids_appended,
        vec!["runtime-permission-trial".to_string()],
        "merge must report the appended trial descriptor_id"
    );
    assert!(
        report.descriptor_attribute_keys_added.is_empty(),
        "the descriptors attribute already existed, so nothing is added as a whole key"
    );

    // Both descriptors now coexist in the one array — account's + the trial's.
    let descriptors = account
        .lifecycle_graph
        .attributes
        .get("protected_runtime_permission_descriptors")
        .and_then(|v| v.get("descriptors"))
        .and_then(|v| v.as_array())
        .expect("descriptors array present");
    assert_eq!(descriptors.len(), 2, "account + trial descriptors coexist");
    let ids: Vec<&str> = descriptors
        .iter()
        .filter_map(|d| d.get("descriptor_id").and_then(|v| v.as_str()))
        .collect();
    assert!(
        ids.contains(&"default"),
        "account activation_count descriptor preserved"
    );
    assert!(
        ids.contains(&"runtime-permission-trial"),
        "trial runtime_permission descriptor appended"
    );
    let kinds: Vec<&str> = descriptors
        .iter()
        .filter_map(|d| d.get("effect_kind").and_then(|v| v.as_str()))
        .collect();
    assert!(kinds.contains(&"activation_count") && kinds.contains(&"runtime_permission"));

    // Idempotent: a second merge appends nothing.
    let second = merge_trial_rule_into_bundle(&mut account, &operator_public_key_hex())
        .expect("second merge must succeed");
    assert!(
        second.descriptor_ids_appended.is_empty(),
        "re-running the merge must not duplicate the trial descriptor"
    );
    let count_after = account
        .lifecycle_graph
        .attributes
        .get("protected_runtime_permission_descriptors")
        .and_then(|v| v.get("descriptors"))
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap();
    assert_eq!(
        count_after, 2,
        "idempotent second merge keeps exactly 2 descriptors"
    );
}
