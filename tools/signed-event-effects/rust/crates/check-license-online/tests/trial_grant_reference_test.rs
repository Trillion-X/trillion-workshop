// /Users/brianakhtar/dev/architect/crates/check-license-online/tests/trial_grant_reference_test.rs
//
// PURPOSE: Prove the founder-onboarding TRIAL grant -> lease -> boot -> expiry chain.
//
// A "trial" is NOT a distinct primitive. It is a `runtime_permission` grant (the same
// signed-event-effect -> lease issuance path proven in signed_event_effect_routes_test.rs
// and boot_gate_roundtrip_test.rs) configured with a SHORT lease TTL that gets renewed
// online, whose trial WINDOW is enforced by the SP3 revocation-epoch high-water-mark
// (entitlement::verify_activation_lease: `lease.revocation_epoch < persisted_revocation_epoch`
// => RevocationEpochStale). There is no separate "trial" temporal predicate in the rule DSL
// (RuleGraph/EffectRule have no expiry/date fields) -- the trial window lives entirely in the
// revocation-epoch high-water mark that a scheduled +7d bump advances past the granted epoch.
//
// This file proves both ends of that chain with the SAME real issuer + gate code used in
// production (check_license_online::issue_protected_runtime_permission +
// entitlement::verify_activation_lease), never a hand-crafted fake lease:
//
// 1. trial_grant_issues_bootable_lease_then_boot_gate_accepts
//    A signed trial-start `runtime.permission` event is admitted, the issuer mints a
//    per-device lease, the lease is written to the 7 local permission files, and the SAME
//    verifier the boot gate uses (`entitlement::verify_activation_lease`) reports
//    `ActivationLicenseState::Valid` -- the studio boots.
//
// 2. trial_expiry_via_revocation_epoch_bump_denies_boot
//    The SAME issued lease (identical bytes read back from disk), re-verified with
//    `persisted_revocation_epoch` bumped ABOVE the lease's granted `revocation_epoch`, is
//    NO LONGER `Valid` -- this is trial expiry: the scheduled +7d revocation-epoch bump ends
//    the trial without needing any lease-level date field.

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;

use axum::extract::State;
use axum::Json;
use bitfield_crypto::Multihash;
use check_license_online::config::CheckLicenseOnlineConfig;
use check_license_online::event_effect::SignedEventAdmissionRequest;
use check_license_online::event_effect_store::InMemoryAcceptedSignedEventStore;
use check_license_online::gate_event::InMemoryGateEventRecorder;
use check_license_online::handler::{
    admit_signed_events, issue_protected_runtime_permission, CheckLicenseOnlineState,
};
use check_license_online::protected_runtime_permission::{
    ensure_device_identity, write_local_permission_files, ProtectedRuntimePermissionRequest,
    WriteLocalPermissionFilesInput, DEVICE_PUBLIC_KEY_HASH_FILE,
    LATEST_ACCEPTED_REVOCATION_EPOCH_FILE, PERMISSION_FILE, PERMISSION_MANIFEST_FILE,
    PERMISSION_MANIFEST_SIGNATURE_FILE, PERMISSION_SIGNATURE_FILE, PUBLISHER_KEY_FILE,
};
use check_license_online::rate_limit::RateLimiter;
use check_license_online::signed_event_effect_state::{
    LoadedSignedEventEffectState, SignedEventEffectLifecycleBundle,
    SignedEventEffectLifecycleFactSet,
};
use chrono::Utc;
use entitlement::{
    verify_activation_lease, ActivationLeaseVerificationInput, ActivationLicenseState, Lease,
    Signing,
};
use object_store::{
    ObjectStore, ObjectStoreConfig, ObjectStoreError, ObjectStoreFuture, ObjectToWrite,
    ShortLivedReadUrl,
};
use serde_json::json;
use signed_event_effects::{
    project_capability_effect_lifecycle_graph, sign_event_payload, EventFact, EventPayload,
    RuleGraph,
};
use tokio::sync::RwLock;

/// The verifier-side facts a booting device presents. Mirrors
/// boot_gate_roundtrip_test.rs so the Valid/RevocationEpochStale outcome is
/// attributable ONLY to the revocation-epoch high-water-mark under test.
const CURRENT_ENVIRONMENT: &str = "test";
const CURRENT_BUNDLE_ID: &str = "com.test.app";
const CURRENT_ORIGIN: &str = "test-origin";

#[tokio::test]
async fn trial_grant_issues_bootable_lease_then_boot_gate_accepts() {
    let state = test_state(
        check_license_online::issuer_v2_trial_bundle::issuer_v2_trial_rule_graph(&public_key_hex()),
    );
    let temp = tempfile::tempdir().unwrap();
    let identity = ensure_device_identity(temp.path()).unwrap();

    let manifest_json = r#"{"artifact":"portable-runtime","schema":"test.manifest"}"#.to_string();
    let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();
    let manifest_signature =
        Signing::sign(manifest_json.as_bytes(), &manifest_private_key_hex()).unwrap();
    let manifest_public_key_hex = manifest_public_key_hex();

    // Trial-start event: revocation_epoch=1 is the epoch the trial grant is issued at.
    let event = signed_protected_runtime_permission_event(
        "event-trial-start",
        &identity.device_public_key_hash,
        &manifest_hash,
        1,
    );

    let _admission = admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest {
            events: vec![event],
        }),
    )
    .await
    .unwrap();

    // ISSUE: the same production issuer route mints a per-device lease from the
    // admitted trial-start effect (mirrors
    // protected_runtime_permission_route_writes_local_files_from_signed_effect).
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
            manifest_public_key_hex,
        }),
    )
    .await
    .unwrap();

    assert_eq!(response.verifier_input.revocation_epoch, 1);

    let report = write_local_permission_files(WriteLocalPermissionFilesInput {
        check_license_root: temp.path().to_path_buf(),
        verifier_input: response.verifier_input,
        minimum_revocation_epoch: Some(1),
    })
    .unwrap();
    assert!(report.success);
    assert_eq!(report.revocation_epoch, 1);

    // BOOT GATE: read the 7 local permission files back exactly as
    // bitfield-runner's license_gate.rs does, and verify with the SAME
    // verifier the boot gate calls (entitlement::verify_activation_lease).
    let read = read_local_permission_files(temp.path());

    let verification_input = ActivationLeaseVerificationInput {
        lease: &read.lease,
        lease_sig: &read.lease_signature,
        manifest_json: &read.manifest_json,
        manifest_sig: &read.manifest_signature,
        public_key_hex: &read.public_key_hex,
        nonce: &[],
        current_origin: CURRENT_ORIGIN,
        current_environment: CURRENT_ENVIRONMENT,
        current_bundle_id: CURRENT_BUNDLE_ID,
        device_public_key_hash: &read.device_public_key_hash,
        persisted_latest_accepted_activation_time: "",
        persisted_revocation_epoch: read.persisted_revocation_epoch,
        current_time: Utc::now(),
        clock_tolerance_secs: 300,
    };

    let result = verify_activation_lease(verification_input);
    assert_eq!(
        result.state,
        ActivationLicenseState::Valid,
        "a freshly issued trial lease, re-verified at its own granted revocation epoch, must boot"
    );
}

#[tokio::test]
async fn trial_expiry_via_revocation_epoch_bump_denies_boot() {
    let state = test_state(
        check_license_online::issuer_v2_trial_bundle::issuer_v2_trial_rule_graph(&public_key_hex()),
    );
    let temp = tempfile::tempdir().unwrap();
    let identity = ensure_device_identity(temp.path()).unwrap();

    let manifest_json = r#"{"artifact":"portable-runtime","schema":"test.manifest"}"#.to_string();
    let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();
    let manifest_signature =
        Signing::sign(manifest_json.as_bytes(), &manifest_private_key_hex()).unwrap();
    let manifest_public_key_hex = manifest_public_key_hex();

    let event = signed_protected_runtime_permission_event(
        "event-trial-start",
        &identity.device_public_key_hash,
        &manifest_hash,
        1,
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
            manifest_public_key_hex,
        }),
    )
    .await
    .unwrap();

    write_local_permission_files(WriteLocalPermissionFilesInput {
        check_license_root: temp.path().to_path_buf(),
        verifier_input: response.verifier_input,
        minimum_revocation_epoch: Some(1),
    })
    .unwrap();

    // SAME issued lease bytes, read back unchanged from disk.
    let read = read_local_permission_files(temp.path());
    assert_eq!(read.lease.revocation_epoch, 1);

    // TRIAL EXPIRY: the scheduled +7d revocation-epoch bump has advanced the
    // persisted high-water-mark to 2, strictly above the lease's granted
    // revocation_epoch of 1. No lease bytes changed and no date field exists
    // on the lease -- expiry is entirely the high-water-mark comparison.
    let expired_persisted_revocation_epoch = read.persisted_revocation_epoch + 1;
    assert!(expired_persisted_revocation_epoch > read.lease.revocation_epoch);

    let verification_input = ActivationLeaseVerificationInput {
        lease: &read.lease,
        lease_sig: &read.lease_signature,
        manifest_json: &read.manifest_json,
        manifest_sig: &read.manifest_signature,
        public_key_hex: &read.public_key_hex,
        nonce: &[],
        current_origin: CURRENT_ORIGIN,
        current_environment: CURRENT_ENVIRONMENT,
        current_bundle_id: CURRENT_BUNDLE_ID,
        device_public_key_hash: &read.device_public_key_hash,
        persisted_latest_accepted_activation_time: "",
        persisted_revocation_epoch: expired_persisted_revocation_epoch,
        current_time: Utc::now(),
        clock_tolerance_secs: 300,
    };

    let result = verify_activation_lease(verification_input);
    assert_ne!(
        result.state,
        ActivationLicenseState::Valid,
        "a trial lease must stop booting once the revocation-epoch high-water-mark passes its granted epoch"
    );
    assert_eq!(
        result.state,
        ActivationLicenseState::RevocationEpochStale,
        "trial expiry must surface as RevocationEpochStale, not a different failure mode"
    );
}

/// Every local permission file the boot gate reads back, parsed exactly as
/// license_gate.rs / boot_gate_roundtrip_test.rs do it.
struct ReadLocalPermissionFiles {
    lease: Lease,
    lease_signature: String,
    manifest_json: String,
    manifest_signature: String,
    public_key_hex: String,
    device_public_key_hash: String,
    persisted_revocation_epoch: u64,
}

fn read_local_permission_files(check_license_root: &std::path::Path) -> ReadLocalPermissionFiles {
    let lease_json = fs::read_to_string(check_license_root.join(PERMISSION_FILE))
        .expect("read permission-for-this-device.json");
    let lease_signature = fs::read_to_string(check_license_root.join(PERMISSION_SIGNATURE_FILE))
        .expect("read permission-for-this-device.sig")
        .trim()
        .to_string();
    let manifest_json = fs::read_to_string(check_license_root.join(PERMISSION_MANIFEST_FILE))
        .expect("read permission-manifest.json");
    let manifest_signature =
        fs::read_to_string(check_license_root.join(PERMISSION_MANIFEST_SIGNATURE_FILE))
            .expect("read permission-manifest.sig")
            .trim()
            .to_string();
    let public_key_hex = fs::read_to_string(check_license_root.join(PUBLISHER_KEY_FILE))
        .expect("read publisher-key.hex")
        .trim()
        .to_string();
    let device_public_key_hash =
        fs::read_to_string(check_license_root.join(DEVICE_PUBLIC_KEY_HASH_FILE))
            .expect("read device-public-key-hash.txt")
            .trim()
            .to_string();
    let revocation_epoch_json =
        fs::read_to_string(check_license_root.join(LATEST_ACCEPTED_REVOCATION_EPOCH_FILE))
            .unwrap_or_default();
    let persisted_revocation_epoch = parse_revocation_epoch(&revocation_epoch_json).unwrap_or(0);

    let lease = Lease::from_json_str(&lease_json).expect("parse lease json");

    ReadLocalPermissionFiles {
        lease,
        lease_signature,
        manifest_json,
        manifest_signature,
        public_key_hex,
        device_public_key_hash,
        persisted_revocation_epoch,
    }
}

fn parse_revocation_epoch(json_str: &str) -> Option<u64> {
    if json_str.is_empty() {
        return None;
    }
    serde_json::from_str::<serde_json::Value>(json_str)
        .ok()?
        .get("latest_accepted_revocation_epoch")?
        .as_u64()
}

fn test_state(rule_graph: RuleGraph) -> CheckLicenseOnlineState {
    let lifecycle_graph =
        check_license_online::issuer_v2_trial_bundle::issuer_v2_trial_lifecycle_graph(
            &[CURRENT_ENVIRONMENT.to_string()],
            &[CURRENT_BUNDLE_ID.to_string()],
            3600,
            "test-issuer",
        );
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
                // $20-plan trial device allowance (per-account cap enforced by
                // enforce_device_limit now that the trial descriptor declares the
                // max_devices material key).
                ("max_devices".to_string(), json!(6u64)),
            ]),
        }],
    };
    sign_event_payload(&payload, "operator", &private_key_hex()).unwrap()
}

fn private_key_hex() -> String {
    hex::encode([7u8; 32])
}

fn public_key_hex() -> String {
    Signing::public_key_from_private(&private_key_hex()).unwrap()
}

fn manifest_private_key_hex() -> String {
    // The manifest MUST be signed by the same key the boot-gate verifier checks
    // against: `entitlement::ActivationLeaseVerificationInput` carries a SINGLE
    // `public_key_hex` (the publisher/issuer key, written to PUBLISHER_KEY_FILE by
    // the issue route) and verifies BOTH the lease signature AND the manifest
    // signature against it. Signing the manifest with a different key yields
    // `ManifestSignatureInvalid`. This mirrors boot_gate_roundtrip_test, where the
    // issuer key signs both. So the manifest key == the issuer key ([7u8; 32]).
    private_key_hex()
}

fn manifest_public_key_hex() -> String {
    Signing::public_key_from_private(&manifest_private_key_hex()).unwrap()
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
