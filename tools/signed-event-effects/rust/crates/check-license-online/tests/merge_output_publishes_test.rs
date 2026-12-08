// /Users/brianakhtar/dev/architect/crates/check-license-online/tests/merge_output_publishes_test.rs
//
// PURPOSE: Prove `check_license_online::issuer_v2_trial_bundle::merge_trial_rule_into_bundle`
// PRESERVES publisher-validity -- given an account bundle that itself already passes the
// publisher's full sign -> verify -> project gate (`sign_signed_event_effect_state`), the
// MERGED bundle (account rule/attribute content + the trial `runtime_permission` rule and
// descriptor) STILL passes that same gate.
//
// This closes a gap left by `merge_trial_rule_into_account_bundle_test.rs`: that test proves
// the merge is additive, idempotent, and round-trips through JSON, but it never runs the
// merged bundle through `sign_signed_event_effect_state` -- the exact function the
// `merge-trial-rule-into-account-bundle` CLI's owner-facing dry-run step relies on. A merge
// that is structurally additive but happens to produce a lifecycle graph the projection gate
// rejects would still brick the owner's publish step; this test is the proof that cannot
// happen for a bundle that was valid going in.
//
// The synthetic account bundle here deliberately reuses the SAME projection-valid shape as
// `issuer_v2_trial_lifecycle_graph` (one `ready` node, one `admission` projection descriptor
// with no selectors/predicates -- trivially satisfied with zero facts, the same shape proven
// satisfied by `publish_signed_event_effect_state::tests::publish_writes_bytes_that_the_service_loader_verifies`),
// with the trial's `protected_runtime_permission_descriptors` attribute swapped out for a
// benign `account_marker` attribute. That gives the merge a clean, conflict-free slot to add
// the descriptor back into -- proving preservation of an already-valid bundle, not merge
// "fixing" an invalid one.

use std::collections::BTreeMap;

use check_license_online::issuer_v2_trial_bundle::{
    issuer_v2_trial_lifecycle_graph, merge_trial_rule_into_bundle,
};
use check_license_online::publish_signed_event_effect_state::sign_signed_event_effect_state;
use check_license_online::signed_event_effect_state::{
    SignedEventEffectLifecycleBundle, SignedEventEffectLifecycleFactSet,
    SignedEventEffectStateObjectKeys,
};
use entitlement::Signing;
use serde_json::json;
use signed_event_effects::{
    EffectRule, EffectTemplate, FactSelector, RuleGraph, SignerAuthority, ValueSource,
};

/// A synthetic "account" bundle built on the proven-valid trial lifecycle graph shape
/// (satisfied with zero facts), but with the trial's own descriptor attribute removed and
/// replaced by a benign account-only attribute -- so the graph is projection-valid on its
/// own AND has a clean slot for the merge to add `protected_runtime_permission_descriptors`
/// into (never hitting the merge's "different value already present" conflict path).
fn synthetic_account_bundle() -> SignedEventEffectLifecycleBundle {
    let mut lifecycle_graph = issuer_v2_trial_lifecycle_graph(
        &["test".to_string()],
        &["com.test.app".to_string()],
        3600,
        "test-issuer",
    );
    lifecycle_graph
        .attributes
        .remove("protected_runtime_permission_descriptors");
    lifecycle_graph
        .attributes
        .insert("account_marker".to_string(), json!({"account": "v1"}));

    SignedEventEffectLifecycleBundle {
        schema: "signed-event-effects.lifecycle".to_string(),
        bundle_id: "test-account-bundle".to_string(),
        signed_at: "1970-01-01T00:00:00Z".to_string(),
        rule_graph: RuleGraph {
            authorities: vec![SignerAuthority {
                signer_id: "operator".to_string(),
                public_key_hex: "account-signer-key-hex".to_string(),
                namespaces: vec!["account".to_string()],
            }],
            reject: vec![],
            emit: vec![EffectRule {
                rule_id: "account-license-access".to_string(),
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
        lifecycle_graph,
    }
}

fn synthetic_account_fact_set() -> SignedEventEffectLifecycleFactSet {
    SignedEventEffectLifecycleFactSet {
        schema: "signed-event-effects.lifecycle-facts".to_string(),
        fact_set_id: "test-account-facts".to_string(),
        signed_at: "1970-01-01T00:00:00Z".to_string(),
        facts: Vec::new(),
    }
}

#[test]
fn merge_output_still_passes_the_sign_verify_project_gate() {
    let seed = hex::encode([7u8; 32]);
    let pubkey = Signing::public_key_from_private(&seed).unwrap();
    let keys = SignedEventEffectStateObjectKeys {
        lifecycle_bundle: "lifecycle.json".to_string(),
        lifecycle_bundle_signature: "lifecycle.sig".to_string(),
        lifecycle_fact_set: "facts.json".to_string(),
        lifecycle_fact_set_signature: "facts.sig".to_string(),
    };

    let mut account = synthetic_account_bundle();
    let fact_set = synthetic_account_fact_set();

    // PRE-CHECK: the synthetic account bundle must itself pass the full
    // sign -> verify -> project gate BEFORE any merge happens -- otherwise this
    // test would only prove "merge fixes an invalid bundle", not the property the
    // owner actually relies on: "merge preserves an already-valid bundle's validity".
    sign_signed_event_effect_state(&account, &fact_set, &keys, &seed, &pubkey)
        .expect("synthetic account bundle must itself pass the sign+verify+project gate");

    let report = merge_trial_rule_into_bundle(&mut account, &pubkey).expect("merge must succeed");
    assert!(
        !report.rule_ids_added.is_empty(),
        "merge must add the trial runtime_permission rule"
    );
    assert!(
        !report.descriptor_attribute_keys_added.is_empty(),
        "merge must add the protected_runtime_permission_descriptors attribute"
    );

    // THE PROOF: the MERGED bundle must STILL pass the exact same gate the owner's
    // publish/dry-run step runs. This is the actual reliance the merge tool exists to
    // serve -- a valid account bundle must stay publishable after the per-device trial
    // rule is merged in.
    sign_signed_event_effect_state(&account, &fact_set, &keys, &seed, &pubkey).expect(
        "MERGED bundle must STILL pass the sign+verify+project gate -- merge preserves publisher-validity",
    );

    let emits_license_access = account.rule_graph.emit.iter().any(|rule| {
        rule.effects
            .iter()
            .any(|effect| effect.kind == "license_access")
    });
    let emits_runtime_permission = account.rule_graph.emit.iter().any(|rule| {
        rule.effects
            .iter()
            .any(|effect| effect.kind == "runtime_permission")
    });
    assert!(
        emits_license_access,
        "merged bundle must still emit license_access (the pre-existing account rule)"
    );
    assert!(
        emits_runtime_permission,
        "merged bundle must now also emit runtime_permission (the merged-in trial rule)"
    );
}
