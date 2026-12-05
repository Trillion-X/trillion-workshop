use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::activation_handoff::{
    activation_code_rate_bucket, ActivationHandoffMaterial, ActivationHandoffStore,
    ExchangeRuntimeActivationRequest, ExchangeRuntimeActivationResponse,
    ProvisionRuntimeGrantHandoffResponse,
};
use crate::attestation::{
    build_attestation_enrollment_payload, derive_attestation_enrollment_ids,
    verify_enrollment_device_binding, verify_enrollment_envelope, EnrollAttestationKeyRequest,
    EnrollAttestationKeyResponse,
};
use crate::config::CheckLicenseOnlineConfig;
use crate::error::{CheckLicenseOnlineError, CheckLicenseOnlineErrorCode, ErrorResponse};
use crate::event_effect::{
    EffectQuery, EffectQueryResponse, SignedEventAdmissionRequest, SignedEventAdmissionResponse,
};
use crate::event_effect_store::{AcceptedSignedEventStore, AppendReceipt};
use crate::gate_event::{GateDecision, GateEventRecorder, GateRequestEvent};
use crate::protected_runtime_permission::{
    issue_protected_runtime_permission as issue_protected_runtime_permission_from_effects,
    ProtectedRuntimePermissionRequest, ProtectedRuntimePermissionResponse,
};
use crate::provisioning::{
    assert_signer_matches_rule_graph, build_grant_payload, derive_grant_ids,
    enforce_policy_scoped_device_limit, verify_eligibility, EligibilityAssertion,
    ProvisionRuntimeGrantRequest, ProvisionRuntimeGrantResponse,
};
use crate::rate_limit::RateLimiter;
use crate::reattestation::{
    build_attestation_verified_payload, derive_attestation_verified_ids,
    find_enrolled_attestation_key, sign_reattestation_nonce, verify_device_possession,
    verify_reattestation_nonce, ReattestationNonce, REATTESTATION_NONCE_SCHEMA,
};
use crate::revocation::{
    build_revocation_directive_payload, current_revocation_epoch, default_revoking_relations,
    derive_revocation_directive_ids, verify_revocation_assertion, RevocationEpochRequest,
    RevocationEpochResponse, RevokeRuntimeGrantRequest, RevokeRuntimeGrantResponse,
};
use crate::signed_event_admission::sign_admission_request;
use crate::signed_event_effect_state::LoadedSignedEventEffectState;
use bitfield_crypto::Multihash;
use chrono::Utc;
use entitlement::Signing;
use object_store::ObjectStore;
use serde::{Deserialize, Serialize};
use signed_event_effects::{
    canonical_hash, evaluate_signed_event_effects, EffectRecord, Evaluation, SignedEvent,
};

#[derive(Clone)]
pub struct CheckLicenseOnlineState {
    pub signed_event_effect_state: Arc<RwLock<Option<LoadedSignedEventEffectState>>>,
    pub signed_event_effect_state_load_error: Arc<RwLock<Option<CheckLicenseOnlineError>>>,
    pub evaluated_signed_event_effects: Arc<RwLock<Option<EvaluatedSignedEventEffects>>>,
    pub object_store: Arc<dyn ObjectStore>,
    pub config: CheckLicenseOnlineConfig,
    pub rate_limiter: RateLimiter,
    pub signed_event_effect_store: Arc<dyn AcceptedSignedEventStore>,
    pub gate_event_recorder: Arc<dyn GateEventRecorder>,
    pub activation_handoff_store: Arc<dyn ActivationHandoffStore>,
    /// Per-`license_account_id` in-process locks serializing the device-cap
    /// read-then-append in `provision_runtime_grant_inner`, closing in-process
    /// TOCTOU. Multi-instance TOCTOU closes via the admission-level `max_devices`
    /// reject rule (L063 follow-on), not this lock.
    pub provision_locks: Arc<dashmap::DashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedEventEffectEvaluationKey {
    pub rule_graph_hash: String,
    pub lifecycle_fact_set_hash: String,
    pub accepted_event_list_hash: String,
}

#[derive(Debug, Clone)]
pub struct EvaluatedSignedEventEffects {
    pub key: SignedEventEffectEvaluationKey,
    pub evaluation: Evaluation,
}

struct GateEventDraft {
    event: GateRequestEvent,
}

impl GateEventDraft {
    fn new(event_kind: &'static str) -> Self {
        Self {
            event: GateRequestEvent::new(Uuid::new_v4().to_string(), event_kind),
        }
    }

    fn signed_event_id(&mut self, event_id: &str) {
        self.event.event_ids.push(event_id.to_string());
    }

    fn append_receipt(&mut self, receipt: &AppendReceipt) {
        self.event.accepted_event_count_after_append =
            Some(receipt.accepted_event_count_after_append);
    }
}

// ---------------------------------------------------------------------------
// Re-attestation HTTP DTOs (3g)
//
// The device proves possession of its NON-EXTRACTABLE p256 attestation key TO
// THE SERVER, which re-attests it against the server-enrolled pubkey before
// reissuing a lease. Two routes: `/reattestation/nonce` (STATELESS mint) and
// `/reattestation/attest` (verify possession + reissue, single-use).
// ---------------------------------------------------------------------------

/// `POST /reattestation/nonce` request: the device presents the SAME portal-signed
/// eligibility assertion it used to enroll. The server mints a short-lived,
/// issuer-signed nonce bound to (account, device, policy, grant) — STATELESS, no
/// log write (Codex Q1: a nonce is only minted for a currently-eligible device).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReattestationNonceRequest {
    pub eligibility_assertion: EligibilityAssertion,
}

/// `POST /reattestation/nonce` response: the issuer-signed nonce plus its detached
/// signature (SP4). The device signs a possession proof over the nonce with its
/// non-extractable attestation key and returns both to `/reattestation/attest`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReattestationNonceResponse {
    pub nonce: ReattestationNonce,
    pub signature: String,
}

/// `POST /reattestation/attest` request: the signed nonce, the device's possession
/// proof over it, and the activation-manifest material needed to reissue the lease.
/// The attest response REUSES `ProtectedRuntimePermissionResponse` (DRY).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReattestationAttestRequest {
    pub nonce: ReattestationNonce,
    pub nonce_signature: String,
    pub possession_signature: String,
    pub manifest_json: String,
    pub manifest_signature: String,
    pub manifest_public_key_hex: String,
}

pub async fn admit_signed_events(
    State(state): State<CheckLicenseOnlineState>,
    Json(request): Json<SignedEventAdmissionRequest>,
) -> Result<(StatusCode, Json<SignedEventAdmissionResponse>), (StatusCode, Json<ErrorResponse>)> {
    let mut draft = GateEventDraft::new("signed_event_admit");
    for event in &request.events {
        draft.signed_event_id(&event.payload.event_id);
    }
    let result = admit_signed_events_inner(&state, request, &mut draft).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

pub async fn provision_runtime_grant(
    State(state): State<CheckLicenseOnlineState>,
    Json(request): Json<ProvisionRuntimeGrantRequest>,
) -> Result<
    (StatusCode, Json<ProvisionRuntimeGrantHandoffResponse>),
    (StatusCode, Json<ErrorResponse>),
> {
    let mut draft = GateEventDraft::new("provision_runtime_grant");
    let result = provision_runtime_grant_inner(&state, request, &mut draft).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

pub async fn exchange_runtime_activation(
    State(state): State<CheckLicenseOnlineState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(request): Json<ExchangeRuntimeActivationRequest>,
) -> Response {
    let draft = GateEventDraft::new("exchange_runtime_activation");
    let result = enforce_rate_limit(
        &state,
        "exchange_runtime_activation_ip",
        &peer.ip().to_string(),
    )
    .and_then(|_| {
        enforce_rate_limit(
            &state,
            "exchange_runtime_activation_code",
            &activation_code_rate_bucket(&request.code),
        )
    })
    .and_then(|_| {
        state
            .activation_handoff_store
            .consume(&request, Utc::now().timestamp())
    })
    .map(|material| ExchangeRuntimeActivationResponse {
        schema: "bitfield.runtime-activation-handoff.v1".to_string(),
        eligibility_assertion: material.eligibility_assertion,
        provisioning_receipt: material.provisioning_receipt,
    });
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    match finish_gate_request(&state, draft, result) {
        Ok(response) => (StatusCode::OK, headers, Json(response)).into_response(),
        Err((status, body)) => (status, headers, body).into_response(),
    }
}

pub async fn enroll_attestation_key(
    State(state): State<CheckLicenseOnlineState>,
    Json(request): Json<EnrollAttestationKeyRequest>,
) -> Result<(StatusCode, Json<EnrollAttestationKeyResponse>), (StatusCode, Json<ErrorResponse>)> {
    let mut draft = GateEventDraft::new("enroll_attestation_key");
    let result = enroll_attestation_key_inner(&state, request, &mut draft).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

pub async fn list_effects(
    State(state): State<CheckLicenseOnlineState>,
    Query(query): Query<EffectQuery>,
) -> Result<(StatusCode, Json<EffectQueryResponse>), (StatusCode, Json<ErrorResponse>)> {
    let draft = GateEventDraft::new("effect_list");
    let result = list_effects_inner(&state, query).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

pub async fn issue_protected_runtime_permission(
    State(state): State<CheckLicenseOnlineState>,
    Json(request): Json<ProtectedRuntimePermissionRequest>,
) -> Result<(StatusCode, Json<ProtectedRuntimePermissionResponse>), (StatusCode, Json<ErrorResponse>)>
{
    let draft = GateEventDraft::new("protected_runtime_permission");
    let result = issue_protected_runtime_permission_inner(&state, request).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

pub async fn reattestation_nonce(
    State(state): State<CheckLicenseOnlineState>,
    Json(request): Json<ReattestationNonceRequest>,
) -> Result<(StatusCode, Json<ReattestationNonceResponse>), (StatusCode, Json<ErrorResponse>)> {
    let draft = GateEventDraft::new("reattestation_nonce");
    let result = reattestation_nonce_inner(&state, request).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

pub async fn reattestation_attest(
    State(state): State<CheckLicenseOnlineState>,
    Json(request): Json<ReattestationAttestRequest>,
) -> Result<(StatusCode, Json<ProtectedRuntimePermissionResponse>), (StatusCode, Json<ErrorResponse>)>
{
    let mut draft = GateEventDraft::new("reattestation_attest");
    let result = reattestation_attest_inner(&state, request, &mut draft).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

/// `POST /revoke-runtime-grant` (CF4): a portal-authorized revocation directive raises
/// the monotonic revocation epoch for a (account, resource) scope. Symmetric with
/// `/provision-runtime-grant`: the portal authorizes, the server admits with the
/// operator seed. Any lease-revoking event (subscription.ended, refund, dispute, ban)
/// arrives here as the same generic directive; the reason is opaque DATA.
pub async fn revoke_runtime_grant(
    State(state): State<CheckLicenseOnlineState>,
    Json(request): Json<RevokeRuntimeGrantRequest>,
) -> Result<(StatusCode, Json<RevokeRuntimeGrantResponse>), (StatusCode, Json<ErrorResponse>)> {
    let mut draft = GateEventDraft::new("revoke_runtime_grant");
    let result = revoke_runtime_grant_inner(&state, request, &mut draft).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

/// `POST /revocation-epoch` (CF4): the unprivileged read the client polls during its
/// online liveness check. It returns the current minimum revocation epoch for a scope,
/// which the runner passes as `minimum_revocation_epoch` to its local boot check so a
/// still-valid but revoked lease is rejected (SP3). Discloses only a monotonic counter.
pub async fn revocation_epoch(
    State(state): State<CheckLicenseOnlineState>,
    Json(request): Json<RevocationEpochRequest>,
) -> Result<(StatusCode, Json<RevocationEpochResponse>), (StatusCode, Json<ErrorResponse>)> {
    let draft = GateEventDraft::new("revocation_epoch");
    let result = revocation_epoch_inner(&state, request).await;
    finish_gate_request(&state, draft, result).map(|response| (StatusCode::OK, Json(response)))
}

async fn admit_signed_events_inner(
    state: &CheckLicenseOnlineState,
    request: SignedEventAdmissionRequest,
    draft: &mut GateEventDraft,
) -> Result<SignedEventAdmissionResponse, CheckLicenseOnlineError> {
    if request.events.is_empty() {
        return Err(CheckLicenseOnlineError::invalid_request(
            "events must not be empty",
        ));
    }
    // Contractual (not security) rate limit, keyed by each distinct signing
    // identity in the batch. In-memory sliding window; no store dependency, so
    // it never fails-closed on store unavailability. A single over-limit signer
    // rejects the whole batch as 429 (recorded as a Denied gate event).
    enforce_rate_limit_for_signers(state, &request.events)?;

    let signed_event_effect_state = loaded_signed_event_effect_state(state).await?;
    let existing_events = state.signed_event_effect_store.load_signed_events()?;
    let events_to_append = filter_already_admitted_events(&existing_events, request.events)?;
    let mut candidate_events = existing_events;
    candidate_events.extend(events_to_append.iter().cloned());
    evaluate_signed_event_effects(signed_event_effect_state.rule_graph(), &candidate_events)
        .map_err(signed_event_effect_error)?;

    let mut receipts = Vec::new();
    for event in events_to_append {
        let receipt = state
            .signed_event_effect_store
            .append_signed_event(event.clone())?;
        draft.signed_event_id(&event.payload.event_id);
        draft.append_receipt(&receipt);
        receipts.push(receipt);
    }

    let events = if receipts.is_empty() {
        candidate_events
    } else {
        state.signed_event_effect_store.load_signed_events()?
    };
    let evaluation =
        evaluated_signed_event_effects_for_events(state, &signed_event_effect_state, &events)
            .await?;
    Ok(SignedEventAdmissionResponse {
        receipts,
        evaluation,
    })
}

fn filter_already_admitted_events(
    existing_events: &[SignedEvent],
    requested_events: Vec<SignedEvent>,
) -> Result<Vec<SignedEvent>, CheckLicenseOnlineError> {
    let mut accepted_payload_hash_by_event_id = BTreeMap::new();
    for event in existing_events {
        require_non_empty("event_id", &event.payload.event_id)?;
        accepted_payload_hash_by_event_id.insert(
            event.payload.event_id.clone(),
            signed_event_payload_hash(event)?,
        );
    }

    let mut events_to_append = Vec::new();
    for event in requested_events {
        require_non_empty("event_id", &event.payload.event_id)?;
        let payload_hash = signed_event_payload_hash(&event)?;
        match accepted_payload_hash_by_event_id.get(&event.payload.event_id) {
            Some(existing_hash) if existing_hash == &payload_hash => {}
            Some(_) => {
                return Err(CheckLicenseOnlineError::invalid_request(format!(
                    "signed event event_id already exists with different payload: {}",
                    event.payload.event_id
                )));
            }
            None => {
                accepted_payload_hash_by_event_id
                    .insert(event.payload.event_id.clone(), payload_hash);
                events_to_append.push(event);
            }
        }
    }
    Ok(events_to_append)
}

fn signed_event_payload_hash(event: &SignedEvent) -> Result<String, CheckLicenseOnlineError> {
    canonical_hash(&event.payload).map_err(signed_event_effect_error)
}

async fn list_effects_inner(
    state: &CheckLicenseOnlineState,
    query: EffectQuery,
) -> Result<EffectQueryResponse, CheckLicenseOnlineError> {
    let signed_event_effect_state = loaded_signed_event_effect_state(state).await?;
    let evaluation = evaluated_signed_event_effects(state, &signed_event_effect_state).await?;
    let effects = evaluation
        .effects
        .into_iter()
        .filter(|effect| effect_matches_query(effect, &query))
        .collect::<Vec<_>>();
    let sources = effects.iter().flat_map(|effect| effect.source_event_ids.iter().cloned()).collect::<BTreeSet<_>>();
    let event_hashes = evaluation.event_hashes.into_iter().filter(|(id, _)| sources.contains(id)).collect();
    Ok(EffectQueryResponse { effects, event_hashes })
}

async fn issue_protected_runtime_permission_inner(
    state: &CheckLicenseOnlineState,
    request: ProtectedRuntimePermissionRequest,
) -> Result<ProtectedRuntimePermissionResponse, CheckLicenseOnlineError> {
    // Contractual rate limit keyed by the requesting device identity, before any
    // effect evaluation work. Over-limit devices get a 429 Denied gate event.
    enforce_rate_limit(
        state,
        "protected_runtime_permission",
        &request.device_public_key_hash,
    )?;

    let signed_event_effect_state = loaded_signed_event_effect_state(state).await?;
    let evaluation = evaluated_signed_event_effects(state, &signed_event_effect_state).await?;
    // CF4 SP3 floor: raise the minted epoch to the account+resource revocation
    // high-water mark. Dormant (no floor) unless provisioning/revocation is configured.
    let revoking_relations = state
        .config
        .provisioning
        .as_ref()
        .map(|p| p.revoking_relations.clone());
    let signed_events = match &revoking_relations {
        Some(_) => state.signed_event_effect_store.load_signed_events()?,
        None => Vec::new(),
    };
    let floor = revoking_relations.map(|relations| {
        move |account: &str, resource_id: &str| -> u64 {
            current_revocation_epoch(&signed_events, &relations, account, resource_id)
        }
    });
    issue_protected_runtime_permission_from_effects(
        &signed_event_effect_state,
        &evaluation,
        request,
        &state.config.signing_key_hex,
        floor.as_ref().map(|f| f as &dyn Fn(&str, &str) -> u64),
    )
}

async fn provision_runtime_grant_inner(
    state: &CheckLicenseOnlineState,
    request: ProvisionRuntimeGrantRequest,
    draft: &mut GateEventDraft,
) -> Result<ProvisionRuntimeGrantHandoffResponse, CheckLicenseOnlineError> {
    // Dormant unless the operator explicitly configured provisioning (seed +
    // eligibility authorities + policies). No config → 403 access_denied.
    let provision = state.config.provisioning.as_ref().ok_or_else(|| {
        CheckLicenseOnlineError::access_denied("self-service provisioning is not enabled")
    })?;

    // Finding 1: the device_public_key_hash is bound INSIDE the portal-signed
    // assertion; verify the signature against a trusted authority and the validity
    // window. A captured assertion cannot be replayed for a different device.
    let now_unix = Utc::now().timestamp();
    let assertion = verify_eligibility(
        &request.eligibility_assertion,
        &provision.eligibility_authorities,
        now_unix,
    )?;

    // The server owns every grant field except (account, device). Resolve the
    // policy the verified assertion names; unknown policy → not authorized.
    let policy = provision
        .policies
        .get(&assertion.manifest_policy_id)
        .ok_or_else(CheckLicenseOnlineError::account_not_authorized)?;

    // Finding 2: rate-limit on the VERIFIED license_account_id, never the
    // caller-supplied (farmable) device hash.
    enforce_rate_limit(
        state,
        "provision_runtime_grant",
        &assertion.license_account_id,
    )?;

    // Finding 4: serialize the device-cap read-then-append per account in-process.
    let account_lock = state
        .provision_locks
        .entry(assertion.license_account_id.clone())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone();
    let _account_guard = account_lock.lock().await;

    let signed_event_effect_state = loaded_signed_event_effect_state(state).await?;
    // Finding 7: the provision seed's pubkey MUST equal the deployed rule-graph
    // operator authority, checked against currently-loaded state (fail closed).
    assert_signer_matches_rule_graph(
        signed_event_effect_state.rule_graph(),
        &provision.signer_id,
        &provision.signing_seed_hex,
    )?;

    // Finding 3: policy-scoped device cap, PRE-checked under the account lock.
    let evaluation = evaluated_signed_event_effects(state, &signed_event_effect_state).await?;
    enforce_policy_scoped_device_limit(
        &evaluation,
        policy,
        &assertion.license_account_id,
        &assertion.device_public_key_hash,
    )?;

    // Findings 5/6: fully deterministic ids + occurred_at → re-provisioning the
    // same (account, device, policy) dedups to a no-op instead of a payload-hash
    // rejection.
    let ids = derive_grant_ids(
        &assertion.license_account_id,
        &assertion.device_public_key_hash,
        &assertion.manifest_policy_id,
    );
    let payload = build_grant_payload(assertion, policy, &ids)?;
    let admission_request =
        sign_admission_request(&payload, &provision.signer_id, &provision.signing_seed_hex)
            .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;

    // Reuse the SSOT internal admission path (append + evaluate), NOT the HTTP
    // client. Gate-event ids/receipts flow through the shared draft.
    let admission = admit_signed_events_inner(state, admission_request, draft).await?;
    let accepted_event_count_after_append = admission
        .receipts
        .first()
        .map(|receipt| receipt.accepted_event_count_after_append);

    let provisioning_receipt = ProvisionRuntimeGrantResponse {
        license_account_id: assertion.license_account_id.clone(),
        device_public_key_hash: assertion.device_public_key_hash.clone(),
        manifest_policy_id: assertion.manifest_policy_id.clone(),
        grant_id: ids.grant_id,
        activation_id: ids.activation_id,
        event_id: ids.event_id,
        accepted_event_count_after_append,
    };
    let handoff = state.activation_handoff_store.issue(
        &request.handoff,
        ActivationHandoffMaterial {
            eligibility_assertion: request.eligibility_assertion,
            provisioning_receipt: provisioning_receipt.clone(),
        },
        now_unix,
        state.config.activation_handoff_ttl_secs,
    )?;

    Ok(ProvisionRuntimeGrantHandoffResponse { handoff })
}

async fn enroll_attestation_key_inner(
    state: &CheckLicenseOnlineState,
    request: EnrollAttestationKeyRequest,
    draft: &mut GateEventDraft,
) -> Result<EnrollAttestationKeyResponse, CheckLicenseOnlineError> {
    // Dormant unless self-service provisioning is configured — enrollment reuses the
    // exact provisioning authorization surface (eligibility authorities + policies +
    // operator signer), so it shares the same enablement gate as the grant.
    let provision = state.config.provisioning.as_ref().ok_or_else(|| {
        CheckLicenseOnlineError::access_denied("self-service provisioning is not enabled")
    })?;

    // The device_public_key_hash is bound inside the portal-signed assertion; verify
    // the signature against a trusted authority and the validity window. A captured
    // assertion cannot be replayed for a different device.
    let now_unix = Utc::now().timestamp();
    let assertion = verify_eligibility(
        &request.eligibility_assertion,
        &provision.eligibility_authorities,
        now_unix,
    )?;

    // Resolve the policy the verified assertion names; unknown policy → not authorized.
    // The policy supplies the admission namespace + deterministic occurred_at.
    let policy = provision
        .policies
        .get(&assertion.manifest_policy_id)
        .ok_or_else(CheckLicenseOnlineError::account_not_authorized)?;

    // Rate-limit on the VERIFIED license_account_id, never the caller-supplied
    // (farmable) device hash.
    enforce_rate_limit(
        state,
        "enroll_attestation_key",
        &assertion.license_account_id,
    )?;

    // Serialize the read-then-append per account in-process, matching provisioning —
    // enrollment appends a durable fact, so the same account lock keeps concurrent
    // enrollments from racing the admission dedup.
    let account_lock = state
        .provision_locks
        .entry(assertion.license_account_id.clone())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone();
    let _account_guard = account_lock.lock().await;

    let signed_event_effect_state = loaded_signed_event_effect_state(state).await?;
    // The provision seed's pubkey MUST equal the deployed rule-graph operator
    // authority, checked against currently-loaded state (fail closed) — the same
    // signer signs the enrollment event.
    assert_signer_matches_rule_graph(
        signed_event_effect_state.rule_graph(),
        &provision.signer_id,
        &provision.signing_seed_hex,
    )?;

    // The enrollment's ed25519 identity key MUST hash to the eligible device — a
    // device cannot enroll an attestation key against another device's eligibility.
    verify_enrollment_device_binding(&request.enrollment, &assertion.device_public_key_hash)?;

    // Cryptographically verify the envelope through the pure `entitlement` verifier:
    // identity linkage (the device vouches for the attestation pubkey) AND self-PoP
    // (the device actually holds the attestation private key), both required.
    verify_enrollment_envelope(&request.enrollment)?;

    // Deterministic ids + occurred_at → re-enrolling the SAME key dedups to a no-op;
    // enrolling a DIFFERENT key for a device that already enrolled is a hard admission
    // reject (same event_id, different payload) — no silent attestation-key swap.
    let ids = derive_attestation_enrollment_ids(
        &assertion.license_account_id,
        &assertion.device_public_key_hash,
        &assertion.manifest_policy_id,
    );
    let payload =
        build_attestation_enrollment_payload(assertion, &request.enrollment, policy, &ids)?;
    let admission_request =
        sign_admission_request(&payload, &provision.signer_id, &provision.signing_seed_hex)
            .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;

    // Reuse the SSOT internal admission path (append + evaluate), NOT the HTTP client.
    let admission = admit_signed_events_inner(state, admission_request, draft).await?;
    let accepted_event_count_after_append = admission
        .receipts
        .first()
        .map(|receipt| receipt.accepted_event_count_after_append);

    Ok(EnrollAttestationKeyResponse {
        license_account_id: assertion.license_account_id.clone(),
        device_public_key_hash: assertion.device_public_key_hash.clone(),
        manifest_policy_id: assertion.manifest_policy_id.clone(),
        attestation_public_key_hex: request
            .enrollment
            .attestation_public_key_hex
            .trim()
            .to_string(),
        attestation_algorithm: request.enrollment.attestation_algorithm.trim().to_string(),
        enrollment_id: ids.enrollment_id,
        event_id: ids.event_id,
        accepted_event_count_after_append,
    })
}

async fn reattestation_nonce_inner(
    state: &CheckLicenseOnlineState,
    request: ReattestationNonceRequest,
) -> Result<ReattestationNonceResponse, CheckLicenseOnlineError> {
    // Dormant unless self-service provisioning is configured — re-attestation reuses
    // the exact provisioning authorization surface (eligibility authorities + policies
    // + operator/issuer signer). No config → 403 access_denied.
    let provision = state.config.provisioning.as_ref().ok_or_else(|| {
        CheckLicenseOnlineError::access_denied("self-service provisioning is not enabled")
    })?;

    // Codex Q1: the nonce is minted ONLY for a device that presents a currently-valid
    // portal-signed eligibility assertion binding (account, device, policy). The
    // device_public_key_hash is bound INSIDE the assertion; a captured assertion
    // cannot be replayed for a different device.
    let now_unix = Utc::now().timestamp();
    let assertion = verify_eligibility(
        &request.eligibility_assertion,
        &provision.eligibility_authorities,
        now_unix,
    )?;

    // Resolve the policy the verified assertion names; unknown policy → not authorized.
    let _policy = provision
        .policies
        .get(&assertion.manifest_policy_id)
        .ok_or_else(CheckLicenseOnlineError::account_not_authorized)?;

    // Rate-limit on the VERIFIED license_account_id, never a caller-supplied value.
    enforce_rate_limit(state, "reattestation_nonce", &assertion.license_account_id)?;

    // MUST-FIX #6: bounded, positive TTL (config.rs enforces the ceiling). Overflow →
    // internal error. Cancellation semantics: a live nonce cannot be revoked mid-window;
    // tighter cancellation = the portal issues SHORTER eligibility assertions (a DATA
    // lever), keeping this surface stateless.
    let ttl = state.config.reattestation_nonce_ttl_secs;
    let expires_at = now_unix
        .checked_add(ttl)
        .ok_or_else(|| CheckLicenseOnlineError::internal_error("nonce expiry overflow"))?;

    // Codex Q4: 256-bit CSPRNG nonce (two v4 UUIDs). The grant_id binds the nonce to the
    // deterministic (account, device, policy) grant identity, mirroring provisioning.
    let nonce_value = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let issuer_key_id = Signing::public_key_from_private(&state.config.signing_key_hex)
        .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;
    let ids = derive_grant_ids(
        &assertion.license_account_id,
        &assertion.device_public_key_hash,
        &assertion.manifest_policy_id,
    );

    let nonce = ReattestationNonce {
        schema: REATTESTATION_NONCE_SCHEMA.to_string(),
        license_account_id: assertion.license_account_id.clone(),
        device_public_key_hash: assertion.device_public_key_hash.clone(),
        manifest_policy_id: assertion.manifest_policy_id.clone(),
        grant_id: ids.grant_id,
        nonce: nonce_value,
        issued_at: now_unix,
        expires_at,
        issuer_key_id,
    };
    let signature = sign_reattestation_nonce(&nonce, &state.config.signing_key_hex)?;

    // STATELESS: no log write. Single-use is enforced at /attest via a deterministic
    // nonce-scoped consumption fact.
    Ok(ReattestationNonceResponse { nonce, signature })
}

async fn reattestation_attest_inner(
    state: &CheckLicenseOnlineState,
    request: ReattestationAttestRequest,
    draft: &mut GateEventDraft,
) -> Result<ProtectedRuntimePermissionResponse, CheckLicenseOnlineError> {
    // Dormant unless self-service provisioning is configured.
    let provision = state.config.provisioning.as_ref().ok_or_else(|| {
        CheckLicenseOnlineError::access_denied("self-service provisioning is not enabled")
    })?;

    let ReattestationAttestRequest {
        nonce,
        nonce_signature,
        possession_signature,
        manifest_json,
        manifest_signature,
        manifest_public_key_hex,
    } = request;

    // The issuer signs the nonce with the SAME key it uses for leases; recover its
    // pubkey to both bind and verify the nonce (SP4 keeps the domains separate).
    let issuer_public_key_hex = Signing::public_key_from_private(&state.config.signing_key_hex)
        .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;

    // Schema + issuer-key binding: reject a nonce that isn't ours before any crypto.
    if nonce.schema != REATTESTATION_NONCE_SCHEMA {
        return Err(CheckLicenseOnlineError::access_denied(
            "unexpected reattestation nonce schema",
        ));
    }
    if nonce.issuer_key_id != issuer_public_key_hex {
        return Err(CheckLicenseOnlineError::access_denied(
            "reattestation nonce issuer key mismatch",
        ));
    }

    // Verify the issuer signature over the nonce, then its expiry window.
    verify_reattestation_nonce(&nonce, &nonce_signature, &issuer_public_key_hex)?;
    if Utc::now().timestamp() > nonce.expires_at {
        return Err(CheckLicenseOnlineError::access_denied(
            "reattestation nonce expired",
        ));
    }

    // Rate-limit on the nonce's VERIFIED license_account_id.
    enforce_rate_limit(state, "reattestation_attest", &nonce.license_account_id)?;

    // Serialize the possession-check → single-use-append per account, matching the
    // provisioning/enrollment lock discipline.
    let account_lock = state
        .provision_locks
        .entry(nonce.license_account_id.clone())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone();
    let _account_guard = account_lock.lock().await;

    // Codex Q7: read the ENROLLED p256 attestation pubkey from the SSOT facts (raw
    // signed events), not the lease. No enrollment → access_denied.
    let signed_events = state.signed_event_effect_store.load_signed_events()?;
    let enrolled = find_enrolled_attestation_key(
        &signed_events,
        &nonce.license_account_id,
        &nonce.device_public_key_hash,
    )
    .ok_or_else(|| {
        CheckLicenseOnlineError::access_denied("no enrolled attestation key for device")
    })?;

    // Codex Q6: verify possession of the enrolled key over the (account, device, grant,
    // nonce, expiry) tuple. Rejects an ed25519 downgrade (must be p256).
    verify_device_possession(&enrolled, &nonce, &possession_signature)?;

    // Resolve the policy the nonce names.
    let policy = provision
        .policies
        .get(&nonce.manifest_policy_id)
        .ok_or_else(CheckLicenseOnlineError::account_not_authorized)?;

    // MUST-FIX #1: the client-supplied manifest MUST hash to the policy's pinned
    // manifest_hash before it is admitted (same Multihash form as the issuer path).
    if Multihash::hash(manifest_json.as_bytes()).to_code_hex() != policy.manifest_hash {
        return Err(CheckLicenseOnlineError::access_denied(
            "manifest hash does not match policy",
        ));
    }

    let signed_event_effect_state = loaded_signed_event_effect_state(state).await?;
    // MUST-FIX #5: the operator/issuer signer MUST equal the deployed rule-graph
    // authority BEFORE signing anything (fail closed).
    assert_signer_matches_rule_graph(
        signed_event_effect_state.rule_graph(),
        &provision.signer_id,
        &provision.signing_seed_hex,
    )?;

    // MUST-FIX #4 ordering: compute the lease WITHOUT durably admitting yet. The
    // protected-runtime issuer verifies manifest/device/epoch binding and produces the
    // signed verifier packet. MUST-FIX #2: pass POLICY-DERIVED selectors only.
    let evaluation = evaluated_signed_event_effects(state, &signed_event_effect_state).await?;
    let permission_request = ProtectedRuntimePermissionRequest {
        descriptor_id: Some(policy.descriptor_id.clone()),
        effect_kind: Some(policy.effect_kind.clone()),
        effect_id: None,
        subject: None,
        object: None,
        device_public_key_hash: nonce.device_public_key_hash.clone(),
        manifest_json,
        manifest_signature,
        manifest_public_key_hex,
    };
    // CF4 SP3 floor: reuse the signed events loaded above so a renewed lease can never
    // drop below the account+resource revocation high-water mark. A revoked account
    // cannot reach here anyway (its portal eligibility assertion is gone), so this
    // keeps re-subscription correct rather than being the primary lock.
    let reattest_floor = |account: &str, resource_id: &str| -> u64 {
        current_revocation_epoch(
            &signed_events,
            &provision.revoking_relations,
            account,
            resource_id,
        )
    };
    let response = issue_protected_runtime_permission_from_effects(
        &signed_event_effect_state,
        &evaluation,
        permission_request,
        &state.config.signing_key_hex,
        Some(&reattest_floor),
    )?;

    // MUST-FIX #3: the produced lease MUST bind to the nonce's (account, grant) before
    // we durably consume the nonce.
    if response.verifier_input.lease.license_account_id != nonce.license_account_id
        || response.verifier_input.lease.grant_id != nonce.grant_id
    {
        return Err(CheckLicenseOnlineError::access_denied(
            "reissued lease does not bind to the nonce",
        ));
    }

    // Single-use consumption: a deterministic nonce-scoped verified fact. Replay of the
    // same nonce dedups to receipts.is_empty() → access_denied (Codex Q2). Durable
    // admission is the LAST step, AFTER all client-supplied validation (MUST-FIX #4), so
    // a transient reissue failure never permanently burns a legitimate device's nonce.
    let ids = derive_attestation_verified_ids(
        &nonce.license_account_id,
        &nonce.device_public_key_hash,
        &nonce.manifest_policy_id,
        &nonce.nonce,
    );
    let payload = build_attestation_verified_payload(&nonce, policy, &ids)?;
    let admission_request =
        sign_admission_request(&payload, &provision.signer_id, &provision.signing_seed_hex)
            .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;
    let admission = admit_signed_events_inner(state, admission_request, draft).await?;
    if admission.receipts.is_empty() {
        return Err(CheckLicenseOnlineError::access_denied(
            "reattestation nonce already consumed",
        ));
    }

    Ok(response)
}

async fn revoke_runtime_grant_inner(
    state: &CheckLicenseOnlineState,
    request: RevokeRuntimeGrantRequest,
    draft: &mut GateEventDraft,
) -> Result<RevokeRuntimeGrantResponse, CheckLicenseOnlineError> {
    // Dormant unless self-service provisioning is configured (seed + eligibility
    // authorities + policies). No config -> 403 access_denied, exactly like grant.
    let provision = state.config.provisioning.as_ref().ok_or_else(|| {
        CheckLicenseOnlineError::access_denied("self-service provisioning is not enabled")
    })?;

    // The portal authorizes the revoke; verify its signature against a trusted
    // authority and the validity window (SP4 domain-separated from eligibility).
    let now_unix = Utc::now().timestamp();
    let assertion = verify_revocation_assertion(
        &request.revocation_assertion,
        &provision.eligibility_authorities,
        now_unix,
    )?;

    // Resolve the policy the verified assertion names; unknown policy -> not authorized.
    let policy = provision
        .policies
        .get(&assertion.manifest_policy_id)
        .ok_or_else(CheckLicenseOnlineError::account_not_authorized)?;

    // The revoked resource MUST match the policy's pinned resource, so a portal cannot
    // revoke a scope the policy does not own.
    if assertion.resource_id != policy.resource_id {
        return Err(CheckLicenseOnlineError::access_denied(
            "revocation assertion resource_id does not match policy",
        ));
    }

    // Rate-limit on the VERIFIED license_account_id, never a caller-supplied value.
    enforce_rate_limit(state, "revoke_runtime_grant", &assertion.license_account_id)?;

    // Serialize the read-then-append per account in-process, matching provisioning.
    let account_lock = state
        .provision_locks
        .entry(assertion.license_account_id.clone())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone();
    let _account_guard = account_lock.lock().await;

    let signed_event_effect_state = loaded_signed_event_effect_state(state).await?;
    // The operator seed's pubkey MUST equal the deployed rule-graph authority before
    // signing the directive (fail closed, SP5).
    assert_signer_matches_rule_graph(
        signed_event_effect_state.rule_graph(),
        &provision.signer_id,
        &provision.signing_seed_hex,
    )?;

    // Deterministic, epoch-scoped ids: a distinct epoch admits a new directive; a
    // replay of the same epoch dedups to a no-op in the SSOT admission path.
    let ids = derive_revocation_directive_ids(
        &assertion.license_account_id,
        &assertion.resource_id,
        assertion.revocation_epoch,
    );
    let payload = build_revocation_directive_payload(assertion, &policy.namespace, &ids)?;
    let admission_request =
        sign_admission_request(&payload, &provision.signer_id, &provision.signing_seed_hex)
            .map_err(|error| CheckLicenseOnlineError::internal_error(error.to_string()))?;
    let admission = admit_signed_events_inner(state, admission_request, draft).await?;
    let accepted_event_count_after_append = admission
        .receipts
        .first()
        .map(|receipt| receipt.accepted_event_count_after_append);

    // Report the scope-current epoch after admission (monotonic MAX over the ledger).
    let signed_events = state.signed_event_effect_store.load_signed_events()?;
    let current_revocation_epoch = current_revocation_epoch(
        &signed_events,
        &provision.revoking_relations,
        &assertion.license_account_id,
        &assertion.resource_id,
    );

    Ok(RevokeRuntimeGrantResponse {
        license_account_id: assertion.license_account_id.clone(),
        resource_id: assertion.resource_id.clone(),
        manifest_policy_id: assertion.manifest_policy_id.clone(),
        current_revocation_epoch,
        directive_event_id: ids.event_id,
        accepted_event_count_after_append,
    })
}

async fn revocation_epoch_inner(
    state: &CheckLicenseOnlineState,
    request: RevocationEpochRequest,
) -> Result<RevocationEpochResponse, CheckLicenseOnlineError> {
    if request.license_account_id.trim().is_empty() || request.resource_id.trim().is_empty() {
        return Err(CheckLicenseOnlineError::invalid_request(
            "license_account_id and resource_id are required",
        ));
    }
    // Contractual rate limit keyed by the queried account.
    enforce_rate_limit(state, "revocation_epoch", &request.license_account_id)?;

    // The scanned relations are DATA; default to the canonical relation when
    // provisioning is not configured (the read still works, returning 0).
    let revoking_relations = state
        .config
        .provisioning
        .as_ref()
        .map(|p| p.revoking_relations.clone())
        .unwrap_or_else(default_revoking_relations);
    let signed_events = state.signed_event_effect_store.load_signed_events()?;
    let current_revocation_epoch = current_revocation_epoch(
        &signed_events,
        &revoking_relations,
        &request.license_account_id,
        &request.resource_id,
    );
    Ok(RevocationEpochResponse {
        license_account_id: request.license_account_id,
        resource_id: request.resource_id,
        current_revocation_epoch,
    })
}

async fn evaluated_signed_event_effects(
    state: &CheckLicenseOnlineState,
    signed_event_effect_state: &LoadedSignedEventEffectState,
) -> Result<Evaluation, CheckLicenseOnlineError> {
    let events = state.signed_event_effect_store.load_signed_events()?;
    evaluated_signed_event_effects_for_events(state, signed_event_effect_state, &events).await
}

async fn evaluated_signed_event_effects_for_events(
    state: &CheckLicenseOnlineState,
    signed_event_effect_state: &LoadedSignedEventEffectState,
    events: &[SignedEvent],
) -> Result<Evaluation, CheckLicenseOnlineError> {
    let key = signed_event_effect_evaluation_key(signed_event_effect_state, events)?;
    if let Some(evaluated) = state.evaluated_signed_event_effects.read().await.clone() {
        if evaluated.key == key {
            return Ok(evaluated.evaluation);
        }
    }

    let evaluation = evaluate_signed_event_effects(signed_event_effect_state.rule_graph(), events)
        .map_err(signed_event_effect_error)?;
    *state.evaluated_signed_event_effects.write().await = Some(EvaluatedSignedEventEffects {
        key,
        evaluation: evaluation.clone(),
    });
    Ok(evaluation)
}

fn signed_event_effect_evaluation_key(
    signed_event_effect_state: &LoadedSignedEventEffectState,
    events: &[SignedEvent],
) -> Result<SignedEventEffectEvaluationKey, CheckLicenseOnlineError> {
    let accepted_events = events.to_vec();
    Ok(SignedEventEffectEvaluationKey {
        rule_graph_hash: canonical_hash(&signed_event_effect_state.bundle.rule_graph)
            .map_err(signed_event_effect_error)?,
        lifecycle_fact_set_hash: canonical_hash(&signed_event_effect_state.fact_set.facts)
            .map_err(signed_event_effect_error)?,
        accepted_event_list_hash: canonical_hash(&accepted_events)
            .map_err(signed_event_effect_error)?,
    })
}

async fn loaded_signed_event_effect_state(
    state: &CheckLicenseOnlineState,
) -> Result<LoadedSignedEventEffectState, CheckLicenseOnlineError> {
    state
        .signed_event_effect_state
        .read()
        .await
        .clone()
        .ok_or_else(CheckLicenseOnlineError::signed_event_effects_state_unavailable)
}

fn require_non_empty(field: &'static str, value: &str) -> Result<(), CheckLicenseOnlineError> {
    if value.trim().is_empty() {
        Err(CheckLicenseOnlineError::policy_data_invalid(format!(
            "{field} must not be empty"
        )))
    } else {
        Ok(())
    }
}

fn effect_matches_query(effect: &EffectRecord, query: &EffectQuery) -> bool {
    query.kind.as_ref().is_none_or(|kind| &effect.kind == kind)
        && query
            .subject
            .as_ref()
            .is_none_or(|subject| effect.subject.as_ref() == Some(subject))
        && query
            .object
            .as_ref()
            .is_none_or(|object| effect.object.as_ref() == Some(object))
}

fn signed_event_effect_error(
    error: signed_event_effects::EventEffectError,
) -> CheckLicenseOnlineError {
    CheckLicenseOnlineError::invalid_request(error.to_string())
}

/// Enforce the per-identity contractual rate limit. `namespace` isolates the
/// identity spaces (a device key hash and a signer id can never share a bucket),
/// and an over-limit key maps to a `RateLimited` error (HTTP 429).
fn enforce_rate_limit(
    state: &CheckLicenseOnlineState,
    namespace: &str,
    identity: &str,
) -> Result<(), CheckLicenseOnlineError> {
    let key = format!("{namespace}:{identity}");
    state
        .rate_limiter
        .check_and_record(&key)
        .map_err(|_| CheckLicenseOnlineError::rate_limited())
}

/// Rate-limit a signed-event batch against each DISTINCT signing identity it
/// carries, so one abusive signer cannot be laundered through a batch of many.
/// Empty signer ids are skipped here and rejected later by validation.
fn enforce_rate_limit_for_signers(
    state: &CheckLicenseOnlineState,
    events: &[SignedEvent],
) -> Result<(), CheckLicenseOnlineError> {
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for event in events {
        let signer = event.proof.signer_id.trim();
        if signer.is_empty() {
            continue;
        }
        if seen.insert(signer) {
            enforce_rate_limit(state, "signed_event", signer)?;
        }
    }
    Ok(())
}

fn finish_gate_request<T>(
    state: &CheckLicenseOnlineState,
    mut draft: GateEventDraft,
    result: Result<T, CheckLicenseOnlineError>,
) -> Result<T, (StatusCode, Json<ErrorResponse>)> {
    match result {
        Ok(value) => {
            draft.event.decision = GateDecision::Granted;
            state.gate_event_recorder.record(draft.event);
            Ok(value)
        }
        Err(error) => {
            draft.event.decision = GateDecision::Denied;
            draft.event.denial_code = Some(format!("{:?}", error.code));
            state.gate_event_recorder.record(draft.event);
            Err(error_to_response(error))
        }
    }
}

fn error_to_response(error: CheckLicenseOnlineError) -> (StatusCode, Json<ErrorResponse>) {
    let status = match error.code {
        CheckLicenseOnlineErrorCode::InvalidRequest
        | CheckLicenseOnlineErrorCode::InvalidGrant
        | CheckLicenseOnlineErrorCode::PolicyDataInvalid => StatusCode::BAD_REQUEST,
        CheckLicenseOnlineErrorCode::SignedEventEffectsStateUnavailable => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        CheckLicenseOnlineErrorCode::ActivationHandoffUnavailable => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        CheckLicenseOnlineErrorCode::RateLimited => StatusCode::TOO_MANY_REQUESTS,
        CheckLicenseOnlineErrorCode::AccessDenied
        | CheckLicenseOnlineErrorCode::AccountNotAuthorized
        | CheckLicenseOnlineErrorCode::LicenseExpired
        | CheckLicenseOnlineErrorCode::LicenseRevoked
        | CheckLicenseOnlineErrorCode::ReleaseRevoked
        | CheckLicenseOnlineErrorCode::DeviceLimitExceeded => StatusCode::FORBIDDEN,
        CheckLicenseOnlineErrorCode::InternalError => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, Json(ErrorResponse::new(error)))
}
