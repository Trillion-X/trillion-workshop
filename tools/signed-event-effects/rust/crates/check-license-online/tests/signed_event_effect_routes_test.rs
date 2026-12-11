use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use bitfield_crypto::{Ed25519Signature, Multihash};
use check_license_online::config::CheckLicenseOnlineConfig;
use check_license_online::event_effect::{EffectQuery, SignedEventAdmissionRequest};
use check_license_online::event_effect_store::InMemoryAcceptedSignedEventStore;
use check_license_online::gate_event::InMemoryGateEventRecorder;
use check_license_online::handler::{
    admit_signed_events, issue_protected_runtime_permission, list_effects, CheckLicenseOnlineState,
};
use check_license_online::protected_runtime_permission::{
    device_public_key_hash_for_public_key, ensure_device_identity, write_local_permission_files,
    ProtectedRuntimePermissionRequest, WriteLocalPermissionFilesInput, PERMISSION_FILE,
    PERMISSION_MANIFEST_FILE, PERMISSION_SIGNATURE_FILE, THIS_DEVICE_KEY_FILE,
};
use check_license_online::rate_limit::RateLimiter;
use check_license_online::signed_event_effect_state::{
    LoadedSignedEventEffectState, SignedEventEffectLifecycleBundle,
    SignedEventEffectLifecycleFactSet,
};
use chrono::Utc;
use entitlement::Signing;
use object_store::{
    ObjectStore, ObjectStoreConfig, ObjectStoreError, ObjectStoreFuture, ObjectToWrite,
    ShortLivedReadUrl,
};
use serde_json::json;
use signed_event_effects::{
    project_capability_effect_lifecycle_graph, sign_event_payload, CapabilityEffectLifecycleGraph,
    CapabilityEffectLifecycleNode, CapabilityEffectLifecycleProjectionDescriptor, EffectRule,
    EffectTemplate, EventFact, EventPayload, FactField, FactSelector, RuleGraph, SignerAuthority,
    ValueRef, ValueSource,
};
use tokio::sync::RwLock;

#[path = "support/commerce_restoration.rs"]
mod commerce_restoration;

#[tokio::test]
async fn signed_events_admit_and_project_effects() {
    let state = test_state(rule_graph());
    let event = signed_purchase_event("event-1", "buyer-a", "plan-builder");

    let (_, Json(admission)) = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event],
        }),
    )
    .await
    .unwrap();

    assert_eq!(admission.receipts.len(), 1);
    assert_eq!(admission.evaluation.effects.len(), 1);
    assert_eq!(admission.evaluation.effects[0].kind, "discount");
    assert_eq!(
        admission.evaluation.effects[0].subject.as_deref(),
        Some("buyer-a")
    );

    let (_, Json(listed)) = list_effects(
        State(state),
        Query(EffectQuery {
            kind: Some("discount".to_string()),
            subject: Some("buyer-a".to_string()),
            object: None,
        }),
    )
    .await
    .unwrap();

    assert_eq!(listed.effects.len(), 1);
    assert_eq!(listed.effects[0].object.as_deref(), Some("plan-builder"));
}

#[tokio::test]
async fn effect_list_reuses_evaluated_signed_event_effect_projection_until_event_set_changes() {
    let state = test_state(rule_graph());
    let first_event = signed_purchase_event("event-1", "buyer-a", "plan-builder");

    let (_, Json(first_admission)) = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![first_event],
        }),
    )
    .await
    .unwrap();
    assert_eq!(first_admission.evaluation.effects.len(), 1);

    let first_evaluation_key = state
        .evaluated_signed_event_effects
        .read()
        .await
        .as_ref()
        .expect("first admission should populate evaluated signed event effects")
        .key
        .clone();

    let (_, Json(listed)) = list_effects(
        State(state.clone()),
        Query(EffectQuery {
            kind: Some("discount".to_string()),
            subject: Some("buyer-a".to_string()),
            object: None,
        }),
    )
    .await
    .unwrap();
    assert_eq!(listed.effects.len(), 1);

    let read_evaluation_key = state
        .evaluated_signed_event_effects
        .read()
        .await
        .as_ref()
        .expect("effect list should keep evaluated signed event effects")
        .key
        .clone();
    assert_eq!(read_evaluation_key, first_evaluation_key);

    let second_event = signed_purchase_event("event-2", "buyer-b", "plan-builder");
    let (_, Json(second_admission)) = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![second_event],
        }),
    )
    .await
    .unwrap();
    assert_eq!(second_admission.evaluation.effects.len(), 2);

    let second_evaluation_key = state
        .evaluated_signed_event_effects
        .read()
        .await
        .as_ref()
        .expect("second admission should refresh evaluated signed event effects")
        .key
        .clone();
    assert_ne!(
        second_evaluation_key.accepted_event_list_hash,
        first_evaluation_key.accepted_event_list_hash
    );
}

#[tokio::test]
async fn signed_event_admission_is_idempotent_for_same_payload() {
    let state = test_state(rule_graph());
    let event = signed_purchase_event("event-1", "buyer-a", "plan-builder");

    let (_, Json(first)) = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event.clone()],
        }),
    )
    .await
    .unwrap();
    let (_, Json(second)) = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event],
        }),
    )
    .await
    .unwrap();

    assert_eq!(first.receipts.len(), 1);
    assert!(second.receipts.is_empty());
    assert_eq!(second.evaluation.effects.len(), 1);

    let (_, Json(listed)) = list_effects(
        State(state),
        Query(EffectQuery {
            kind: Some("discount".to_string()),
            subject: Some("buyer-a".to_string()),
            object: None,
        }),
    )
    .await
    .unwrap();
    assert_eq!(listed.effects.len(), 1);
}

#[tokio::test]
async fn signed_event_admission_is_idempotent_for_same_payload_with_new_valid_proof() {
    let state = test_state(rule_graph_with_second_operator());
    let event = signed_purchase_event("event-1", "buyer-a", "plan-builder");
    let resigned_event =
        sign_event_payload(&event.payload, "second-operator", &second_private_key_hex()).unwrap();

    let (_, Json(first)) = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event],
        }),
    )
    .await
    .unwrap();
    let (_, Json(second)) = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![resigned_event],
        }),
    )
    .await
    .unwrap();

    assert_eq!(first.receipts.len(), 1);
    assert!(second.receipts.is_empty());
    assert_eq!(second.evaluation.effects.len(), 1);
}

#[tokio::test]
async fn signed_event_admission_rejects_conflicting_payload_for_same_event_id() {
    let state = test_state(rule_graph());
    let event = signed_purchase_event("event-1", "buyer-a", "plan-builder");
    let conflict = signed_purchase_event("event-1", "buyer-a", "plan-personal");

    let _ = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event],
        }),
    )
    .await
    .unwrap();
    let (status, Json(error)) = admit_signed_events(
        State(state),
        Json(SignedEventAdmissionRequest {
            events: vec![conflict],
        }),
    )
    .await
    .unwrap_err();

    assert_eq!(status, axum::http::StatusCode::BAD_REQUEST);
    assert!(error
        .error
        .message
        .contains("event_id already exists with different payload"));
}

#[tokio::test]
async fn invalid_signed_event_is_rejected_before_append() {
    let state = test_state(rule_graph());
    let mut event = signed_purchase_event("event-1", "buyer-a", "plan-builder");
    event.payload.facts[0].object = "mutated-after-signing".to_string();

    let (status, Json(error)) = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event],
        }),
    )
    .await
    .unwrap_err();

    assert_eq!(status, axum::http::StatusCode::BAD_REQUEST);
    assert!(error.error.message.contains("EVENT_SIGNATURE_INVALID"));

    let (_, Json(listed)) = list_effects(
        State(state),
        Query(EffectQuery {
            kind: None,
            subject: None,
            object: None,
        }),
    )
    .await
    .unwrap();
    assert!(listed.effects.is_empty());
}

#[tokio::test]
async fn signed_event_idempotency_conflict_is_rejected_before_another_append() {
    let state = test_state(rule_graph());
    let first = signed_purchase_event("event-idem-a", "buyer-a", "plan-a");
    let mut conflict_payload = signed_purchase_event("event-idem-b", "buyer-a", "plan-b").payload;
    conflict_payload.idempotency_key = first.payload.idempotency_key.clone();
    let conflict = sign_event_payload(&conflict_payload, "operator", &private_key_hex()).unwrap();
    admit_signed_events(State(state.clone()), Json(SignedEventAdmissionRequest {
        events: vec![first],
    })).await.unwrap();

    let (_, Json(error)) = admit_signed_events(State(state.clone()), Json(SignedEventAdmissionRequest {
        events: vec![conflict],
    })).await.unwrap_err();
    assert!(error.error.message.contains("IDEMPOTENCY_CONFLICT"));
    let kept = state.signed_event_effect_store.load_signed_events().unwrap();
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].payload.event_id, "event-idem-a");
}

#[tokio::test]
async fn signed_event_supersession_replaces_effects_without_retracting_history() {
    let state = test_state(rule_graph());
    let original = signed_purchase_event("event-before", "buyer-a", "plan-before");
    admit_signed_events(State(state.clone()), Json(SignedEventAdmissionRequest {
        events: vec![original.clone()],
    })).await.unwrap();
    let mut replacement_payload = signed_purchase_event("event-after", "buyer-a", "plan-after").payload;
    replacement_payload.supersedes = vec!["event-before".to_string()];
    let replacement = sign_event_payload(&replacement_payload, "operator", &private_key_hex()).unwrap();
    let (_, Json(answer)) = admit_signed_events(State(state.clone()), Json(SignedEventAdmissionRequest {
        events: vec![replacement],
    })).await.unwrap();

    assert_eq!(answer.evaluation.superseded_events.get("event-before").map(String::as_str), Some("event-after"));
    assert_eq!(answer.evaluation.effects.len(), 1);
    assert_eq!(answer.evaluation.effects[0].object.as_deref(), Some("plan-after"));
    assert_eq!(state.signed_event_effect_store.load_signed_events().unwrap().len(), 2);

    let (_, Json(replayed)) = admit_signed_events(State(state.clone()), Json(SignedEventAdmissionRequest {
        events: vec![original],
    })).await.unwrap();
    assert!(replayed.receipts.is_empty());
    assert_eq!(replayed.evaluation.effects.len(), 1);
    assert_eq!(replayed.evaluation.effects[0].object.as_deref(), Some("plan-after"));
}

#[tokio::test]
async fn one_signed_event_projects_each_fact_without_duplicating_the_event() {
    let mut graph = rule_graph();
    graph.emit[0].effects[0].effect_id.push(ValueSource::Field {
        value_ref: ValueRef { alias: "purchase".to_string(), field: FactField::Object },
    });
    let state = test_state(graph);
    let mut payload = signed_purchase_event("event-many", "buyer-a", "plan-a").payload;
    payload.facts.push(EventFact {
        fact_id: "event-many:second".to_string(),
        subject: "buyer-a".to_string(),
        relation: "purchase".to_string(),
        object: "plan-b".to_string(),
        attributes: BTreeMap::new(),
    });
    let event = sign_event_payload(&payload, "operator", &private_key_hex()).unwrap();
    let (_, Json(answer)) = admit_signed_events(State(state.clone()), Json(SignedEventAdmissionRequest {
        events: vec![event.clone()],
    })).await.unwrap();
    assert_eq!(answer.receipts.len(), 1);
    assert_eq!(answer.evaluation.effects.len(), 2);
    assert_ne!(answer.evaluation.effects[0].effect_id, answer.evaluation.effects[1].effect_id);
    assert_eq!(state.signed_event_effect_store.load_signed_events().unwrap().len(), 1);

    let (_, Json(replayed)) = admit_signed_events(State(state.clone()), Json(SignedEventAdmissionRequest {
        events: vec![event],
    })).await.unwrap();
    assert!(replayed.receipts.is_empty());
    assert_eq!(replayed.evaluation.effects.len(), 2);
}

#[tokio::test]
async fn a_mixed_valid_and_invalid_batch_appends_nothing() {
    let state = test_state(rule_graph());
    let valid = signed_purchase_event("event-valid", "buyer-a", "plan-a");
    let mut invalid = signed_purchase_event("event-invalid", "buyer-a", "plan-b");
    invalid.payload.facts[0].object = "changed-after-signing".to_string();
    let (_, Json(error)) = admit_signed_events(State(state.clone()), Json(SignedEventAdmissionRequest {
        events: vec![valid, invalid],
    })).await.unwrap_err();
    assert!(error.error.message.contains("EVENT_SIGNATURE_INVALID"));
    assert!(state.signed_event_effect_store.load_signed_events().unwrap().is_empty());
}

#[tokio::test]
async fn protected_runtime_permission_route_writes_local_files_from_signed_effect() {
    let state = test_state(protected_runtime_rule_graph());
    let temp = tempfile::tempdir().unwrap();
    let identity = ensure_device_identity(temp.path()).unwrap();
    let manifest_json = r#"{"artifact":"portable-runtime","schema":"test.manifest"}"#.to_string();
    let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();
    let manifest_signature =
        Signing::sign(manifest_json.as_bytes(), &manifest_private_key_hex()).unwrap();
    let manifest_public_key_hex = manifest_public_key_hex();
    let event = signed_protected_runtime_permission_event(
        "event-runtime-a",
        &identity.device_public_key_hash,
        &manifest_hash,
        7,
    );

    let _admission = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event],
        }),
    )
    .await
    .unwrap();

    let (_, Json(response)) = issue_protected_runtime_permission(
        State(state),
        Json(ProtectedRuntimePermissionRequest {
            descriptor_id: None,
            effect_kind: None,
            effect_id: None,
            subject: Some("principal-a".to_string()),
            object: Some("resource-a".to_string()),
            device_public_key_hash: identity.device_public_key_hash.clone(),
            manifest_json,
            manifest_signature,
            manifest_public_key_hex: manifest_public_key_hex.clone(),
        }),
    )
    .await
    .unwrap();

    assert_eq!(
        response.effect_id,
        "runtime-permission:principal-a:resource-a"
    );
    assert_eq!(
        response.verifier_input.device_public_key_hash,
        identity.device_public_key_hash
    );
    assert_eq!(response.verifier_input.manifest_hash, manifest_hash);
    assert_eq!(
        response.verifier_input.manifest_public_key_hex,
        manifest_public_key_hex
    );
    assert_eq!(response.verifier_input.public_key_hex, public_key_hex());

    let report = write_local_permission_files(WriteLocalPermissionFilesInput {
        check_license_root: temp.path().to_path_buf(),
        verifier_input: response.verifier_input,
        minimum_revocation_epoch: Some(7),
    })
    .unwrap();

    assert!(report.success);
    assert_eq!(report.revocation_epoch, 7);
    assert!(temp.path().join(PERMISSION_FILE).is_file());
    assert!(temp.path().join(PERMISSION_SIGNATURE_FILE).is_file());
    assert!(temp.path().join(PERMISSION_MANIFEST_FILE).is_file());
}

#[tokio::test]
async fn protected_runtime_permission_route_selects_effect_by_request_binding_before_cardinality() {
    let state = test_state(protected_runtime_rule_graph());
    let temp_a = tempfile::tempdir().unwrap();
    let temp_b = tempfile::tempdir().unwrap();
    let identity_a = ensure_device_identity(temp_a.path()).unwrap();
    let identity_b = ensure_device_identity(temp_b.path()).unwrap();
    let manifest_a_json = r#"{"artifact":"runtime-a","schema":"test.manifest"}"#;
    let manifest_b_json = r#"{"artifact":"runtime-b","schema":"test.manifest"}"#.to_string();
    let manifest_a_hash = Multihash::hash(manifest_a_json.as_bytes()).to_code_hex();
    let manifest_b_hash = Multihash::hash(manifest_b_json.as_bytes()).to_code_hex();
    let manifest_b_signature =
        Signing::sign(manifest_b_json.as_bytes(), &manifest_private_key_hex()).unwrap();
    let events = vec![
        signed_protected_runtime_permission_event(
            "event-runtime-device-a",
            &identity_a.device_public_key_hash,
            &manifest_a_hash,
            3,
        ),
        signed_protected_runtime_permission_event(
            "event-runtime-device-b",
            &identity_b.device_public_key_hash,
            &manifest_b_hash,
            11,
        ),
    ];

    let _admission = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest { events }),
    )
    .await
    .unwrap();

    let (_, Json(response)) = issue_protected_runtime_permission(
        State(state),
        Json(ProtectedRuntimePermissionRequest {
            descriptor_id: None,
            effect_kind: None,
            effect_id: None,
            subject: None,
            object: None,
            device_public_key_hash: identity_b.device_public_key_hash.clone(),
            manifest_json: manifest_b_json,
            manifest_signature: manifest_b_signature,
            manifest_public_key_hex: manifest_public_key_hex(),
        }),
    )
    .await
    .unwrap();

    assert_eq!(
        response.verifier_input.device_public_key_hash,
        identity_b.device_public_key_hash
    );
    assert_eq!(response.verifier_input.manifest_hash, manifest_b_hash);
    assert_eq!(response.verifier_input.revocation_epoch, 11);
}

#[test]
fn protected_runtime_identity_canonicalizes_schema_less_local_key() {
    let temp = tempfile::tempdir().unwrap();
    let private_key_hex = hex::encode([5u8; 32]);
    let public_key_hex = Ed25519Signature::public_key_from_private(&private_key_hex).unwrap();
    let device_public_key_hash = device_public_key_hash_for_public_key(&public_key_hex).unwrap();
    let key_path = temp.path().join(THIS_DEVICE_KEY_FILE);
    fs::write(
        &key_path,
        serde_json::to_vec_pretty(&json!({
            "key_kind": "ed25519-private-seed-hex",
            "private_key_hex": private_key_hex,
            "public_key_hex": public_key_hex,
            "device_public_key_hash": device_public_key_hash
        }))
        .unwrap(),
    )
    .unwrap();

    let identity = ensure_device_identity(temp.path()).unwrap();
    assert_eq!(identity.schema, "protected-runtime.local-device-key");
    assert_eq!(identity.public_key_hex, public_key_hex);
    assert_eq!(identity.device_public_key_hash, device_public_key_hash);

    let canonical: serde_json::Value =
        serde_json::from_slice(&fs::read(key_path).unwrap()).unwrap();
    assert_eq!(canonical["schema"], "protected-runtime.local-device-key");
    assert_eq!(canonical["public_key_hex"], public_key_hex);
    assert_eq!(canonical["device_public_key_hash"], device_public_key_hash);
}

#[test]
fn protected_runtime_identity_rejects_mismatched_local_key_material() {
    let temp = tempfile::tempdir().unwrap();
    let private_key_hex = hex::encode([5u8; 32]);
    let wrong_public_key_hex =
        Ed25519Signature::public_key_from_private(&hex::encode([6u8; 32])).unwrap();
    let device_public_key_hash = device_public_key_hash_for_public_key(&wrong_public_key_hex)
        .expect("hash wrong public key");
    fs::write(
        temp.path().join(THIS_DEVICE_KEY_FILE),
        serde_json::to_vec_pretty(&json!({
            "key_kind": "ed25519-private-seed-hex",
            "private_key_hex": private_key_hex,
            "public_key_hex": wrong_public_key_hex,
            "device_public_key_hash": device_public_key_hash
        }))
        .unwrap(),
    )
    .unwrap();

    let error = ensure_device_identity(temp.path()).unwrap_err();
    assert!(error
        .to_string()
        .contains("public key does not match private key"));
}

#[tokio::test]
async fn protected_runtime_permission_route_rejects_manifest_not_bound_by_effect() {
    let state = test_state(protected_runtime_rule_graph());
    let temp = tempfile::tempdir().unwrap();
    let identity = ensure_device_identity(temp.path()).unwrap();
    let original_manifest_json = r#"{"artifact":"original","schema":"test.manifest"}"#;
    let original_manifest_hash = Multihash::hash(original_manifest_json.as_bytes()).to_code_hex();
    let changed_manifest_json = r#"{"artifact":"changed","schema":"test.manifest"}"#.to_string();
    let changed_manifest_signature = Signing::sign(
        changed_manifest_json.as_bytes(),
        &manifest_private_key_hex(),
    )
    .unwrap();
    let event = signed_protected_runtime_permission_event(
        "event-runtime-b",
        &identity.device_public_key_hash,
        &original_manifest_hash,
        3,
    );

    let _admission = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event],
        }),
    )
    .await
    .unwrap();

    let (status, Json(error)) = issue_protected_runtime_permission(
        State(state),
        Json(ProtectedRuntimePermissionRequest {
            descriptor_id: None,
            effect_kind: None,
            effect_id: None,
            subject: Some("principal-a".to_string()),
            object: Some("resource-a".to_string()),
            device_public_key_hash: identity.device_public_key_hash,
            manifest_json: changed_manifest_json,
            manifest_signature: changed_manifest_signature,
            manifest_public_key_hex: manifest_public_key_hex(),
        }),
    )
    .await
    .unwrap_err();

    assert_eq!(status, axum::http::StatusCode::FORBIDDEN);
    assert!(error
        .error
        .message
        .contains("not bound to the requested manifest"));
}

#[test]
fn retired_referral_route_and_request_surface_stays_deleted() {
    let mut source = String::new();
    collect_rust_source(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src").as_path(),
        &mut source,
    );
    let forbidden = [
        ["Referral", "Code", "Request"].join(""),
        ["Referral", "Apply", "Request"].join(""),
        ["Referral", "Query"].join(""),
        ["list", "referrals"].join("_"),
        ["create", "referral", "code"].join("_"),
        ["apply", "referral", "code"].join("_"),
        ["append", "referral", "event"].join("_"),
        ["/", "referrals"].join(""),
        ["referral", "event"].join("-"),
        ["referral", "reward"].join("-"),
        ["referral", "code"].join("-"),
    ];

    assert!(source.contains("SignedEventAdmissionRequest"));
    assert!(source.contains("EffectQuery"));
    for retired in forbidden {
        assert!(
            !source.contains(&retired),
            "retired check-license-online referral surface is active again: {retired}"
        );
    }
}

#[tokio::test]
async fn protected_runtime_permission_route_denies_device_without_admitted_entitlement_event() {
    // Fail-closed onboarding (SP5): a device that has NO admitted purchase/trial
    // entitlement event MUST be refused a runtime permission. No signed effect exists
    // for it, so the issuer mints no lease and writes no permission files -> A1's boot
    // gate has nothing to verify and cannot boot. Proves the issuer grants ONLY on an
    // admitted signed entitlement effect; absence => refusal, never a silent free lease.
    // The request's manifest is constructed identically to the granting route test above,
    // so the ONLY differing variable is the absent admission -> the refusal is attributable
    // to missing entitlement, not to an unrelated manifest/validation error.
    let state = test_state(protected_runtime_rule_graph());
    let temp = tempfile::tempdir().unwrap();
    let identity = ensure_device_identity(temp.path()).unwrap();
    let manifest_json = r#"{"artifact":"portable-runtime","schema":"test.manifest"}"#.to_string();
    let manifest_signature =
        Signing::sign(manifest_json.as_bytes(), &manifest_private_key_hex()).unwrap();
    let manifest_public_key_hex = manifest_public_key_hex();

    // Deliberately DO NOT admit any signed entitlement event for this device.
    let result = issue_protected_runtime_permission(
        State(state),
        Json(ProtectedRuntimePermissionRequest {
            descriptor_id: None,
            effect_kind: None,
            effect_id: None,
            subject: Some("principal-a".to_string()),
            object: Some("resource-a".to_string()),
            device_public_key_hash: identity.device_public_key_hash.clone(),
            manifest_json,
            manifest_signature,
            manifest_public_key_hex,
        }),
    )
    .await;

    assert!(
        result.is_err(),
        "a device with no admitted entitlement event must be refused a runtime permission (fail-closed onboarding, SP5)"
    );
    assert!(
        !temp.path().join(PERMISSION_FILE).is_file(),
        "no permission file must be written when the device has no entitlement -> A1 boot gate cannot boot"
    );
}

fn collect_rust_source(path: &Path, source: &mut String) {
    for entry in fs::read_dir(path).expect("read source directory") {
        let path = entry.expect("source directory entry").path();
        if path.is_dir() {
            collect_rust_source(&path, source);
            continue;
        }
        if path.extension().and_then(|extension| extension.to_str()) == Some("rs") {
            source.push_str(&fs::read_to_string(&path).expect("read Rust source"));
            source.push('\n');
        }
    }
}

fn test_state(rule_graph: RuleGraph) -> CheckLicenseOnlineState {
    let lifecycle_graph = lifecycle_graph();
    let lifecycle_projection_set =
        project_capability_effect_lifecycle_graph(&lifecycle_graph).unwrap();
    CheckLicenseOnlineState {
        signed_event_effect_state: Arc::new(RwLock::new(Some(LoadedSignedEventEffectState {
            bundle: SignedEventEffectLifecycleBundle {
                schema: "signed-event-effects.lifecycle".to_string(),
                bundle_id: "test-lifecycle-bundle".to_string(),
                signed_at: "2026-05-14T00:00:00Z".to_string(),
                rule_graph,
                lifecycle_graph,
            },
            fact_set: SignedEventEffectLifecycleFactSet {
                schema: "signed-event-effects.lifecycle-facts".to_string(),
                fact_set_id: "test-lifecycle-fact-set".to_string(),
                signed_at: "2026-05-14T00:00:00Z".to_string(),
                facts: Vec::new(),
            },
            lifecycle_projection_set,
        }))),
        signed_event_effect_state_load_error: Arc::new(RwLock::new(None)),
        evaluated_signed_event_effects: Arc::new(RwLock::new(None)),
        object_store: Arc::new(NoopObjectStore),
        config: CheckLicenseOnlineConfig {
            listen_addr: "127.0.0.1:0".to_string(),
            signed_event_effect_lifecycle_bundle_object_key:
                "signed-event-effects/lifecycle-bundle.json".to_string(),
            signed_event_effect_lifecycle_bundle_signature_object_key:
                "signed-event-effects/lifecycle-bundle.sig".to_string(),
            signed_event_effect_lifecycle_fact_set_object_key:
                "signed-event-effects/lifecycle-fact-set.json".to_string(),
            signed_event_effect_lifecycle_fact_set_signature_object_key:
                "signed-event-effects/lifecycle-fact-set.sig".to_string(),
            artifact_manifest_object_key_template: "{manifest_hash}".to_string(),
            artifact_manifest_signature_object_key_template: "{manifest_hash}.sig".to_string(),
            signed_event_effect_state_refresh_secs: 300,
            accepted_signed_events_file_path: "/tmp/not-used".to_string(),
            activation_handoffs_file_path: "/tmp/not-used-handoffs".to_string(),
            activation_handoff_ttl_secs: 120,
            quote_reservation_ttl_secs: 900,
            reattestation_nonce_ttl_secs: 120,
            signing_key_hex: private_key_hex(),
            publisher_key_hex: public_key_hex(),
            object_store: ObjectStoreConfig {
                method: "noop".to_string(),
                settings: serde_json::Value::Null,
            },
            rate_limit_rpm: 30,
            presign_ttl_secs: 60,
            provisioning: None,
        },
        rate_limiter: RateLimiter::new(30),
        signed_event_effect_store: Arc::new(InMemoryAcceptedSignedEventStore::new()),
        gate_event_recorder: Arc::new(InMemoryGateEventRecorder::default()),
        activation_handoff_store: Arc::new(
            check_license_online::activation_handoff::InMemoryActivationHandoffStore::new(),
        ),
        provision_locks: Arc::new(dashmap::DashMap::new()),
    }
}

fn lifecycle_graph() -> CapabilityEffectLifecycleGraph {
    let mut attributes = BTreeMap::new();
    attributes.insert(
        "protected_runtime_permission_descriptors".to_string(),
        json!({
            "descriptors": [{
                "descriptor_id": "default",
                "effect_kind": "runtime_permission",
                "material_keys": {
                    "license_account_id": "license_account_id",
                    "activation_id": "activation_id",
                    "grant_id": "grant_id",
                    "device_public_key_hash": "device_public_key_hash",
                    "manifest_hash": "manifest_hash",
                    "resource_id": "resource_id",
                    "revocation_epoch": "revocation_epoch"
                },
                "lease": {
                    "issuer_key_id": "test-issuer",
                    "expires_after_seconds": 3600,
                    "capabilities": ["open"],
                    "allowed_origins": [],
                    "allowed_environments": [],
                    "allowed_bundle_ids": []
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

fn rule_graph() -> RuleGraph {
    RuleGraph {
        authorities: vec![SignerAuthority {
            signer_id: "operator".to_string(),
            public_key_hex: public_key_hex(),
            namespaces: vec!["commerce".to_string()],
        }],
        reject: vec![],
        emit: vec![EffectRule {
            rule_id: "purchase-discount".to_string(),
            selectors: vec![FactSelector {
                alias: "purchase".to_string(),
                subject: None,
                relation: Some("purchase".to_string()),
                object: None,
                attributes: BTreeMap::new(),
            }],
            predicates: vec![],
            effects: vec![EffectTemplate { material_merge: Vec::new(),
                effect_id: vec![
                    ValueSource::Literal {
                        value: json!("discount"),
                    },
                    ValueSource::Field {
                        value_ref: ValueRef {
                            alias: "purchase".to_string(),
                            field: FactField::Subject,
                        },
                    },
                ],
                kind: "discount".to_string(),
                subject: Some(ValueSource::Field {
                    value_ref: ValueRef {
                        alias: "purchase".to_string(),
                        field: FactField::Subject,
                    },
                }),
                object: Some(ValueSource::Field {
                    value_ref: ValueRef {
                        alias: "purchase".to_string(),
                        field: FactField::Object,
                    },
                }),
                material: BTreeMap::from([(
                    "percent".to_string(),
                    ValueSource::Literal { value: json!(25) },
                )]),
            }],
        }],
    }
}

fn rule_graph_with_second_operator() -> RuleGraph {
    let mut graph = rule_graph();
    graph.authorities.push(SignerAuthority {
        signer_id: "second-operator".to_string(),
        public_key_hex: second_public_key_hex(),
        namespaces: vec!["commerce".to_string()],
    });
    graph
}

fn protected_runtime_rule_graph() -> RuleGraph {
    RuleGraph {
        authorities: vec![SignerAuthority {
            signer_id: "operator".to_string(),
            public_key_hex: public_key_hex(),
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
                ]),
            }],
        }],
    }
}

fn signed_purchase_event(
    event_id: &str,
    subject: &str,
    object: &str,
) -> signed_event_effects::SignedEvent {
    let payload = EventPayload {
        event_id: event_id.to_string(),
        namespace: "commerce".to_string(),
        occurred_at: Utc::now(),
        idempotency_key: event_id.to_string(),
        supersedes: vec![],
        facts: vec![EventFact {
            fact_id: format!("{event_id}:fact"),
            subject: subject.to_string(),
            relation: "purchase".to_string(),
            object: object.to_string(),
            attributes: BTreeMap::new(),
        }],
    };
    sign_event_payload(&payload, "operator", &private_key_hex()).unwrap()
}

fn signed_protected_runtime_permission_event(
    event_id: &str,
    device_public_key_hash: &str,
    manifest_hash: &str,
    revocation_epoch: u64,
) -> signed_event_effects::SignedEvent {
    let payload = EventPayload {
        event_id: event_id.to_string(),
        namespace: "runtime".to_string(),
        occurred_at: Utc::now(),
        idempotency_key: event_id.to_string(),
        supersedes: vec![],
        facts: vec![EventFact {
            fact_id: format!("{event_id}:fact"),
            subject: "principal-a".to_string(),
            relation: "runtime.permission".to_string(),
            object: "resource-a".to_string(),
            attributes: BTreeMap::from([
                ("license_account_id".to_string(), json!("principal-a")),
                ("activation_id".to_string(), json!("activation-a")),
                ("grant_id".to_string(), json!("grant-a")),
                (
                    "device_public_key_hash".to_string(),
                    json!(device_public_key_hash),
                ),
                ("manifest_hash".to_string(), json!(manifest_hash)),
                ("resource_id".to_string(), json!("resource-a")),
                ("revocation_epoch".to_string(), json!(revocation_epoch)),
            ]),
        }],
    };
    sign_event_payload(&payload, "operator", &private_key_hex()).unwrap()
}

fn field_source(field: FactField) -> ValueSource {
    ValueSource::Field {
        value_ref: ValueRef {
            alias: "grant".to_string(),
            field,
        },
    }
}

fn private_key_hex() -> String {
    hex::encode([7u8; 32])
}

fn public_key_hex() -> String {
    Ed25519Signature::public_key_from_private(&private_key_hex()).unwrap()
}

fn second_private_key_hex() -> String {
    hex::encode([9u8; 32])
}

fn second_public_key_hex() -> String {
    Ed25519Signature::public_key_from_private(&second_private_key_hex()).unwrap()
}

fn manifest_private_key_hex() -> String {
    hex::encode([8u8; 32])
}

fn manifest_public_key_hex() -> String {
    Ed25519Signature::public_key_from_private(&manifest_private_key_hex()).unwrap()
}

struct NoopObjectStore;

impl ObjectStore for NoopObjectStore {
    fn read_object<'a>(&'a self, object_key: &'a str) -> ObjectStoreFuture<'a, Vec<u8>> {
        Box::pin(async move {
            Err(ObjectStoreError::NotFound {
                object_key: object_key.to_string(),
            })
        })
    }

    fn write_object<'a>(
        &'a self,
        _object: ObjectToWrite,
        _bytes: Vec<u8>,
    ) -> ObjectStoreFuture<'a, ()> {
        Box::pin(async move { Ok(()) })
    }

    fn build_read_url(
        &self,
        object_key: &str,
        _ttl_secs: u64,
    ) -> Result<ShortLivedReadUrl, ObjectStoreError> {
        Err(ObjectStoreError::NotFound {
            object_key: object_key.to_string(),
        })
    }
}
