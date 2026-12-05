// crates/check-license-online/tests/rate_limit_enforcement_test.rs
//
// Handler-boundary coverage for the contractual per-identity rate limit wired
// into the issuer routes (task 3e). Drives the real `admit_signed_events` and
// `issue_protected_runtime_permission` handlers and asserts:
//   1. Over-limit callers get HTTP 429 (RateLimited) — the limiter is no longer
//      dead code but actually gates the two write/issue routes.
//   2. The limit is per identity — distinct devices / signers have independent
//      windows.
//   3. A single signed-event batch counts ONE slot per DISTINCT signer (a batch
//      of many events from one signer cannot exhaust the window in one request,
//      nor be laundered to bypass it).
//   4. The device-key and signer identity spaces are namespaced apart — the same
//      string used as a device hash and as a signer id never shares a bucket.
//
// The rate check runs BEFORE any effect-state load, so these tests use a state
// with no loaded lifecycle bundle: an allowed call falls through to 503
// (SignedEventEffectsStateUnavailable), a blocked call short-circuits to 429.
// That 503-vs-429 split is exactly what proves the limiter gates first.

use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use chrono::Utc;
use tokio::sync::RwLock;

use check_license_online::config::CheckLicenseOnlineConfig;
use check_license_online::event_effect::SignedEventAdmissionRequest;
use check_license_online::event_effect_store::InMemoryAcceptedSignedEventStore;
use check_license_online::gate_event::InMemoryGateEventRecorder;
use check_license_online::handler::{
    admit_signed_events, issue_protected_runtime_permission, CheckLicenseOnlineState,
};
use check_license_online::protected_runtime_permission::ProtectedRuntimePermissionRequest;
use check_license_online::rate_limit::RateLimiter;
use object_store::{
    ObjectStore, ObjectStoreConfig, ObjectStoreError, ObjectStoreFuture, ObjectToWrite,
    ShortLivedReadUrl,
};
use signed_event_effects::{EventPayload, SignatureProof, SignedEvent};

// ---- helpers ---------------------------------------------------------------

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

/// A state whose lifecycle bundle is intentionally NOT loaded, so an allowed
/// request falls through to 503 while a rate-limited request short-circuits to
/// 429. `rpm` is the per-identity requests-per-minute limit under test.
fn state_with_limit(rpm: u32) -> CheckLicenseOnlineState {
    CheckLicenseOnlineState {
        signed_event_effect_state: Arc::new(RwLock::new(None)),
        signed_event_effect_state_load_error: Arc::new(RwLock::new(None)),
        evaluated_signed_event_effects: Arc::new(RwLock::new(None)),
        object_store: Arc::new(NoopObjectStore),
        config: CheckLicenseOnlineConfig {
            listen_addr: "127.0.0.1:0".to_string(),
            signed_event_effect_lifecycle_bundle_object_key: "unused".to_string(),
            signed_event_effect_lifecycle_bundle_signature_object_key: "unused".to_string(),
            signed_event_effect_lifecycle_fact_set_object_key: "unused".to_string(),
            signed_event_effect_lifecycle_fact_set_signature_object_key: "unused".to_string(),
            artifact_manifest_object_key_template: "{manifest_hash}".to_string(),
            artifact_manifest_signature_object_key_template: "{manifest_hash}.sig".to_string(),
            signed_event_effect_state_refresh_secs: 300,
            accepted_signed_events_file_path: "/tmp/not-used".to_string(),
            activation_handoffs_file_path: "/tmp/not-used-handoffs".to_string(),
            activation_handoff_ttl_secs: 120,
            quote_reservation_ttl_secs: 900,
            reattestation_nonce_ttl_secs: 120,
            signing_key_hex: "a".repeat(64),
            publisher_key_hex: "b".repeat(64),
            object_store: ObjectStoreConfig {
                method: "noop".to_string(),
                settings: serde_json::Value::Null,
            },
            rate_limit_rpm: rpm,
            presign_ttl_secs: 60,
            provisioning: None,
        },
        rate_limiter: RateLimiter::new(rpm),
        signed_event_effect_store: Arc::new(InMemoryAcceptedSignedEventStore::new()),
        gate_event_recorder: Arc::new(InMemoryGateEventRecorder::default()),
        activation_handoff_store: Arc::new(
            check_license_online::activation_handoff::InMemoryActivationHandoffStore::new(),
        ),
        provision_locks: Arc::new(dashmap::DashMap::new()),
    }
}

/// A signed event carrying `signer_id`. The signature is never verified in these
/// tests: the rate check runs before signature verification and before the
/// effect-state load, so the value is irrelevant to what is under test.
fn event_signed_by(event_id: &str, signer_id: &str) -> SignedEvent {
    SignedEvent {
        payload: EventPayload {
            event_id: event_id.to_string(),
            namespace: "test".to_string(),
            occurred_at: Utc::now(),
            idempotency_key: event_id.to_string(),
            supersedes: Vec::new(),
            facts: Vec::new(),
        },
        proof: SignatureProof {
            signer_id: signer_id.to_string(),
            signature_hex: "00".to_string(),
        },
    }
}

fn permission_request_for_device(
    device_public_key_hash: &str,
) -> ProtectedRuntimePermissionRequest {
    ProtectedRuntimePermissionRequest {
        descriptor_id: None,
        effect_kind: None,
        effect_id: None,
        subject: None,
        object: None,
        device_public_key_hash: device_public_key_hash.to_string(),
        manifest_json: String::new(),
        manifest_signature: String::new(),
        manifest_public_key_hex: String::new(),
    }
}

async fn admit_status(state: &CheckLicenseOnlineState, event: SignedEvent) -> StatusCode {
    admit_batch_status(state, vec![event]).await
}

async fn admit_batch_status(
    state: &CheckLicenseOnlineState,
    events: Vec<SignedEvent>,
) -> StatusCode {
    match admit_signed_events(
        State(state.clone()),
        Json(SignedEventAdmissionRequest { events }),
    )
    .await
    {
        Ok((status, _)) => status,
        Err((status, _)) => status,
    }
}

async fn issue_status(state: &CheckLicenseOnlineState, device_public_key_hash: &str) -> StatusCode {
    match issue_protected_runtime_permission(
        State(state.clone()),
        Json(permission_request_for_device(device_public_key_hash)),
    )
    .await
    {
        Ok((status, _)) => status,
        Err((status, _)) => status,
    }
}

// ---- tests -----------------------------------------------------------------

#[tokio::test]
async fn protected_runtime_permission_blocks_over_limit_per_device() {
    let state = state_with_limit(2);

    // Under the limit: fall through to 503 (no lifecycle bundle loaded), proving
    // the rate check let the request pass.
    assert_eq!(
        issue_status(&state, "device-1").await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        issue_status(&state, "device-1").await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // Third request for the same device exceeds rpm=2 -> 429.
    assert_eq!(
        issue_status(&state, "device-1").await,
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
async fn protected_runtime_permission_limit_is_independent_per_device() {
    let state = state_with_limit(1);

    assert_eq!(
        issue_status(&state, "device-a").await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // device-a is now over its window...
    assert_eq!(
        issue_status(&state, "device-a").await,
        StatusCode::TOO_MANY_REQUESTS
    );
    // ...but device-b has its own independent window.
    assert_eq!(
        issue_status(&state, "device-b").await,
        StatusCode::SERVICE_UNAVAILABLE
    );
}

#[tokio::test]
async fn signed_events_block_over_limit_per_signer() {
    let state = state_with_limit(2);

    assert_eq!(
        admit_status(&state, event_signed_by("e1", "signer-1")).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        admit_status(&state, event_signed_by("e2", "signer-1")).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        admit_status(&state, event_signed_by("e3", "signer-1")).await,
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
async fn signed_events_batch_counts_one_slot_per_distinct_signer() {
    let state = state_with_limit(1);

    // A single batch of THREE events from the same signer must consume exactly
    // ONE slot (distinct-signer dedup) — otherwise this first call would already
    // 429 on the 2nd/3rd event inside the batch. It falls through to 503 instead.
    let batch = vec![
        event_signed_by("b1", "signer-x"),
        event_signed_by("b2", "signer-x"),
        event_signed_by("b3", "signer-x"),
    ];
    assert_eq!(
        admit_batch_status(&state, batch).await,
        StatusCode::SERVICE_UNAVAILABLE
    );

    // The next request for that signer is over the rpm=1 window.
    assert_eq!(
        admit_status(&state, event_signed_by("b4", "signer-x")).await,
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
async fn device_and_signer_identity_spaces_are_namespaced_apart() {
    let state = state_with_limit(1);

    // Consume the sole slot for the device identity "collide".
    assert_eq!(
        issue_status(&state, "collide").await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // The SAME string used as a signer id has its own bucket — not rate limited.
    assert_eq!(
        admit_status(&state, event_signed_by("e1", "collide")).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // The device bucket for "collide" is still exhausted, proving the first call
    // was not clobbered by the signer call.
    assert_eq!(
        issue_status(&state, "collide").await,
        StatusCode::TOO_MANY_REQUESTS
    );
}
