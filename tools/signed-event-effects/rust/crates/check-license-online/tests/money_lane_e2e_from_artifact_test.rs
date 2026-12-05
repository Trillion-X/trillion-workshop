// /Users/brianakhtar/dev/architect/crates/check-license-online/tests/money_lane_e2e_from_artifact_test.rs
//
// PURPOSE: Prove the MONEY-LANE CAPSTONE claim end-to-end: the DEPLOYABLE v2 trial
// signed-event/effect artifact, when PUBLISHED to and FETCHED BACK from a REAL object
// store (the exact `&dyn ObjectStore` contract the live S3 issuer deployment loads
// through -- `signed_event_effect_state::fetch_and_verify_signed_event_effect_state`),
// ISSUES a per-device `runtime_permission` trial lease that the SAME boot-gate verifier
// production uses (`entitlement::verify_activation_lease`) ACCEPTS as `Valid`. This is
// "license enforced at boot, from the artifact the owner publishes" -- proven from the
// bytes an operator actually ships, not from an in-process fixture.
//
// WHY NEITHER EXISTING TEST PROVES THIS:
// - `issuer_v2_object_store_roundtrip_test.rs` proves publish -> fetch through a real
//   `FilesystemObjectStore` round-trips the v2 bundle byte-for-byte (rule graph still
//   emits `runtime_permission`, lifecycle graph still carries the protected-runtime
//   descriptor) -- but it stops there. It never admits a device event, never issues a
//   lease, and never runs the boot gate.
// - `trial_grant_reference_test.rs` proves admit -> issue -> write local permission
//   files -> boot gate accepts `Valid` -- but its `test_state` builds the
//   `LoadedSignedEventEffectState` DIRECTLY in-process by hand
//   (`SignedEventEffectLifecycleBundle { ... }` struct literal) and its `NoopObjectStore`
//   always fails reads. It never touches a real `ObjectStore`.
//
// This test splices both proven chains together: publish the SAME v2 SSOT bundle
// (`issuer_v2_trial_bundle::issuer_v2_trial_lifecycle_bundle` /
// `issuer_v2_trial_reference_fact_set`) through a real `FilesystemObjectStore`, fetch it
// back through the EXACT production loader function, install the FETCHED state (not an
// in-process fixture) into `CheckLicenseOnlineState`, then run the identical
// admit -> issue -> write_local_permission_files -> verify_activation_lease flow
// `trial_grant_reference_test.rs` proves, and assert the boot gate still returns
// `ActivationLicenseState::Valid`.
//
// One consistent key throughout ([7u8; 32]): the v2 bundle's rule-graph signer authority
// is built from this key (`issuer_v2_trial_lifecycle_bundle(bundle_id, &public_key_hex())`
// bakes it in as the `operator` authority via `issuer_v2_trial_rule_graph`), the same key
// signs the admitted device event and the manifest, and the same key is configured as
// `publisher_key_hex` / `signing_key_hex` on `CheckLicenseOnlineConfig` -- exactly the
// invariant `trial_grant_reference_test.rs::test_state` / `signed_protected_runtime_permission_event`
// rely on.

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
use check_license_online::issuer_v2_trial_bundle::{
    issuer_v2_trial_lifecycle_bundle, issuer_v2_trial_reference_fact_set,
};
use check_license_online::protected_runtime_permission::{
    ensure_device_identity, write_local_permission_files, ProtectedRuntimePermissionRequest,
    WriteLocalPermissionFilesInput, DEVICE_PUBLIC_KEY_HASH_FILE,
    LATEST_ACCEPTED_REVOCATION_EPOCH_FILE, PERMISSION_FILE, PERMISSION_MANIFEST_FILE,
    PERMISSION_MANIFEST_SIGNATURE_FILE, PERMISSION_SIGNATURE_FILE, PUBLISHER_KEY_FILE,
};
use check_license_online::publish_signed_event_effect_state::publish_signed_event_effect_state;
use check_license_online::rate_limit::RateLimiter;
use check_license_online::signed_event_effect_state::{
    fetch_and_verify_signed_event_effect_state, SignedEventEffectStateObjectKeys,
};
use chrono::Utc;
use entitlement::{
    verify_activation_lease, ActivationLeaseVerificationInput, ActivationLicenseState, Lease,
    Signing,
};
use object_store::{
    filesystem_object_store_method, ObjectStore, ObjectStoreConfig, ObjectStoreError,
    ObjectStoreFuture, ObjectStoreRegistry, ObjectToWrite, ShortLivedReadUrl,
};
use serde_json::json;
use signed_event_effects::{sign_event_payload, EventFact, EventPayload};
use tokio::sync::RwLock;

/// The verifier-side facts a booting device presents. Mirrors
/// trial_grant_reference_test.rs / boot_gate_roundtrip_test.rs so the Valid verdict is
/// attributable ONLY to the money-lane chain under test (real object-store artifact ->
/// issue -> boot), not to any incidental mismatch in origin/environment/bundle id.
const CURRENT_ENVIRONMENT: &str = "test";
const CURRENT_BUNDLE_ID: &str = "com.test.app";
const CURRENT_ORIGIN: &str = "test-origin";

#[tokio::test]
async fn money_lane_e2e_from_published_artifact_issues_bootable_lease() {
    // ---------------------------------------------------------------------------
    // STEP 1: PUBLISH the deployable v2 trial artifact to a REAL object store, then
    // FETCH it back through the exact production loader
    // (`fetch_and_verify_signed_event_effect_state_from_object_store` wraps this same
    // function). Copied verbatim from issuer_v2_object_store_roundtrip_test.rs.
    // ---------------------------------------------------------------------------
    let seed = private_key_hex();
    let pubkey = public_key_hex();

    let bundle = issuer_v2_trial_lifecycle_bundle(
        "bitfield-runtime-trial-lease-v2",
        &pubkey,
        &["test".to_string()],
        &["com.test.app".to_string()],
        3600,
        "test-issuer",
    );
    let fact_set = issuer_v2_trial_reference_fact_set("bitfield-runtime-trial-lease-v2-facts");

    let keys = SignedEventEffectStateObjectKeys {
        lifecycle_bundle: "signed-event-effects/lifecycle-bundle.json".to_string(),
        lifecycle_bundle_signature: "signed-event-effects/lifecycle-bundle.sig".to_string(),
        lifecycle_fact_set: "signed-event-effects/lifecycle-fact-set.json".to_string(),
        lifecycle_fact_set_signature: "signed-event-effects/lifecycle-fact-set.sig".to_string(),
    };

    let root_dir = std::env::temp_dir().join(format!(
        "money-lane-e2e-object-store-{}",
        std::process::id()
    ));
    let store = ObjectStoreRegistry::new()
        .with_method(filesystem_object_store_method())
        .build(&ObjectStoreConfig {
            method: "filesystem".to_string(),
            settings: serde_json::json!({ "root_dir": root_dir }),
        })
        .expect("build filesystem object store");

    let publish_report = publish_signed_event_effect_state(
        store.as_ref(),
        &bundle,
        &fact_set,
        &keys,
        &seed,
        &pubkey,
    )
    .await
    .expect("real publish to filesystem object store");
    assert_eq!(publish_report.bundle_id, "bitfield-runtime-trial-lease-v2");

    let loaded = fetch_and_verify_signed_event_effect_state(store.as_ref(), &keys, &pubkey)
        .await
        .expect("fetch+verify the published v2 bundle back from the object store");
    assert_eq!(loaded.bundle.bundle_id, "bitfield-runtime-trial-lease-v2");

    let _ = std::fs::remove_dir_all(&root_dir);

    // ---------------------------------------------------------------------------
    // STEP 2: install the FETCHED state (not an in-process fixture) into
    // CheckLicenseOnlineState. Every other field mirrors
    // trial_grant_reference_test.rs::test_state verbatim.
    // ---------------------------------------------------------------------------
    let state = CheckLicenseOnlineState {
        signed_event_effect_state: Arc::new(RwLock::new(Some(loaded))),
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
    };

    // ---------------------------------------------------------------------------
    // STEP 3: admit -> issue -> write_local_permission_files -> verify_activation_lease,
    // copied from trial_grant_reference_test.rs::trial_grant_issues_bootable_lease_then_boot_gate_accepts.
    // ---------------------------------------------------------------------------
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
    // admitted trial-start effect, evaluated against the rule graph FETCHED back from
    // the real object store above.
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
    // bitfield-runner's license_gate.rs does, and verify with the SAME verifier the
    // boot gate calls (entitlement::verify_activation_lease).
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
        "a per-device trial lease issued from a v2 artifact published to and fetched back \
         from a REAL object store must boot -- this is the money-lane capstone claim: \
         license enforced at boot, from the artifact the owner publishes"
    );
}

/// Every local permission file the boot gate reads back, parsed exactly as
/// license_gate.rs / trial_grant_reference_test.rs do it.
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
    // `ManifestSignatureInvalid`. This mirrors trial_grant_reference_test.rs, where
    // the issuer key signs both. So the manifest key == the issuer key ([7u8; 32]).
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
