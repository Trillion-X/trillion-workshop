// check-license-online — online license and device checker
//
// Purpose:
// This program verifies signed event/effect lifecycle state from configured object storage and
// keeps the active evaluation data plus checked lifecycle projection available for request handling.
//
// Non-Negotiable Invariants:
// 1. All security-critical operations use Ed25519 through the entitlement crate
// 2. Event/effect rules and meanings are signed data, not match arms
// 3. Object-store location and keys are config data
// 4. All errors return structured JSON with remediation hints
// 5. Program always starts — degraded mode if signed event/effect state is unavailable at boot

use axum::{
    extract::DefaultBodyLimit,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;

use check_license_online::activation_handoff::{
    derive_handoff_aead_key, handoff_key_id, DurableActivationHandoffStore,
};
use check_license_online::config::CheckLicenseOnlineConfig;
use check_license_online::error::CheckLicenseOnlineError;
use check_license_online::event_effect_store::FileAcceptedSignedEventStore;
use check_license_online::gate_event::TracingGateEventRecorder;
use check_license_online::handler::{
    admit_signed_events, enroll_attestation_key, exchange_runtime_activation,
    issue_protected_runtime_permission, list_effects, provision_runtime_grant,
    reattestation_attest, reattestation_nonce, revocation_epoch, revoke_runtime_grant,
    CheckLicenseOnlineState,
};
use check_license_online::rate_limit::RateLimiter;
use check_license_online::signed_event_effect_state::{
    fetch_and_verify_signed_event_effect_state_from_object_store, LoadedSignedEventEffectState,
};
use object_store::{filesystem_object_store_method, ObjectStoreRegistry};
use object_store_sigv4::sigv4_object_store_method;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: String,
    pub signed_event_effect_lifecycle_loaded: bool,
    pub lifecycle_bundle_id: String,
    pub lifecycle_fact_set_id: String,
    pub lifecycle_schema: String,
    pub lifecycle_signed_at: String,
    pub lifecycle_fact_set_signed_at: String,
    pub lifecycle_graph_hash: String,
    pub lifecycle_fact_count: usize,
    pub lifecycle_projection_count: usize,
    pub lifecycle_error_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_signed_event_effect_state_load_error: Option<CheckLicenseOnlineError>,
}

/// GET /health — Always 200. Reports degraded if signed event/effect state is unavailable.
async fn health(
    axum::extract::State(state): axum::extract::State<CheckLicenseOnlineState>,
) -> Json<HealthResponse> {
    let guard = state.signed_event_effect_state.read().await;
    let last_load_error = state
        .signed_event_effect_state_load_error
        .read()
        .await
        .clone();
    match guard.as_ref() {
        Some(signed_event_effect_state) => Json(HealthResponse {
            status: if last_load_error.is_some() {
                "degraded".to_string()
            } else {
                "healthy".to_string()
            },
            signed_event_effect_lifecycle_loaded: true,
            lifecycle_bundle_id: signed_event_effect_state.bundle.bundle_id.clone(),
            lifecycle_fact_set_id: signed_event_effect_state.fact_set.fact_set_id.clone(),
            lifecycle_schema: signed_event_effect_state.bundle.schema.clone(),
            lifecycle_signed_at: signed_event_effect_state.bundle.signed_at.clone(),
            lifecycle_fact_set_signed_at: signed_event_effect_state.fact_set.signed_at.clone(),
            lifecycle_graph_hash: signed_event_effect_state
                .lifecycle_projection_set()
                .graph_hash
                .clone(),
            lifecycle_fact_count: signed_event_effect_state.fact_set.facts.len(),
            lifecycle_projection_count: signed_event_effect_state
                .lifecycle_projection_set()
                .projections
                .len(),
            lifecycle_error_count: signed_event_effect_state
                .lifecycle_projection_set()
                .errors
                .len(),
            last_signed_event_effect_state_load_error: last_load_error,
        }),
        None => Json(HealthResponse {
            status: "degraded".to_string(),
            signed_event_effect_lifecycle_loaded: false,
            lifecycle_bundle_id: String::new(),
            lifecycle_fact_set_id: String::new(),
            lifecycle_schema: String::new(),
            lifecycle_signed_at: String::new(),
            lifecycle_fact_set_signed_at: String::new(),
            lifecycle_graph_hash: String::new(),
            lifecycle_fact_count: 0,
            lifecycle_projection_count: 0,
            lifecycle_error_count: 0,
            last_signed_event_effect_state_load_error: last_load_error,
        }),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_target(false)
        .with_level(true)
        .init();

    let config = CheckLicenseOnlineConfig::from_env().map_err(|e| {
        eprintln!("[check-license-online] Configuration error: {}", e);
        e
    })?;

    tracing::info!(
        "[check-license-online] Starting — listen_addr={}",
        config.listen_addr
    );

    // Initial signed event/effect state load from object storage (non-fatal — degraded mode if unavailable)
    let signed_event_effect_state: Arc<RwLock<Option<LoadedSignedEventEffectState>>> =
        Arc::new(RwLock::new(None));
    let signed_event_effect_state_load_error: Arc<RwLock<Option<CheckLicenseOnlineError>>> =
        Arc::new(RwLock::new(None));

    let object_store = signed_event_effect_object_store_registry()
        .build(&config.object_store)
        .map_err(|e| std::io::Error::other(e.to_string()))?;

    match fetch_and_verify_signed_event_effect_state_from_object_store(
        object_store.as_ref(),
        &config,
    )
    .await
    {
        Ok(loaded) => {
            tracing::info!(
                lifecycle_bundle_id = %loaded.bundle.bundle_id,
                lifecycle_fact_set_id = %loaded.fact_set.fact_set_id,
                lifecycle_schema = %loaded.bundle.schema,
                lifecycle_signed_at = %loaded.bundle.signed_at,
                lifecycle_fact_set_signed_at = %loaded.fact_set.signed_at,
                lifecycle_graph_hash = %loaded.lifecycle_projection_set().graph_hash,
                "[check-license-online] Signed event/effect state loaded"
            );
            *signed_event_effect_state.write().await = Some(loaded);
            *signed_event_effect_state_load_error.write().await = None;
        }
        Err(e) => {
            tracing::warn!(
                "[check-license-online] Starting degraded — signed event/effect state unavailable: {}",
                e.message
            );
            *signed_event_effect_state_load_error.write().await = Some(e);
        }
    }

    // Background refresh task — atomically replaces signed event/effect state on interval.
    {
        let refresh_signed_event_effect_state = signed_event_effect_state.clone();
        let refresh_signed_event_effect_state_load_error =
            signed_event_effect_state_load_error.clone();
        let refresh_config = config.clone();
        let refresh_object_store = object_store.clone();
        tokio::spawn(async move {
            let interval =
                Duration::from_secs(refresh_config.signed_event_effect_state_refresh_secs);
            loop {
                tokio::time::sleep(interval).await;
                match fetch_and_verify_signed_event_effect_state_from_object_store(
                    refresh_object_store.as_ref(),
                    &refresh_config,
                )
                .await
                {
                    Ok(loaded) => {
                        tracing::info!(
                            lifecycle_bundle_id = %loaded.bundle.bundle_id,
                            lifecycle_fact_set_id = %loaded.fact_set.fact_set_id,
                            lifecycle_schema = %loaded.bundle.schema,
                            lifecycle_signed_at = %loaded.bundle.signed_at,
                            lifecycle_fact_set_signed_at = %loaded.fact_set.signed_at,
                            lifecycle_graph_hash = %loaded.lifecycle_projection_set().graph_hash,
                            "[check-license-online] Signed event/effect state refreshed"
                        );
                        *refresh_signed_event_effect_state.write().await = Some(loaded);
                        *refresh_signed_event_effect_state_load_error.write().await = None;
                    }
                    Err(e) => {
                        tracing::warn!(
                            "[check-license-online] Signed event/effect state refresh failed: {}",
                            e.message
                        );
                        *refresh_signed_event_effect_state_load_error.write().await = Some(e);
                    }
                }
            }
        });
    }

    let listen_addr = config.listen_addr.clone();
    let signed_event_effect_store = Arc::new(
        FileAcceptedSignedEventStore::open(config.accepted_signed_events_file_path.clone())
            .map_err(|e| std::io::Error::other(e.message))?,
    );
    let activation_handoff_key = derive_handoff_aead_key(&config.signing_key_hex)
        .map_err(|e| std::io::Error::other(e.message))?;
    let activation_handoff_store = Arc::new(
        DurableActivationHandoffStore::open(
            config.activation_handoffs_file_path.clone(),
            activation_handoff_key,
            handoff_key_id(&activation_handoff_key),
        )
        .map_err(|e| std::io::Error::other(e.message))?,
    );
    let state = CheckLicenseOnlineState {
        signed_event_effect_state,
        signed_event_effect_state_load_error,
        evaluated_signed_event_effects: Arc::new(RwLock::new(None)),
        object_store,
        rate_limiter: RateLimiter::new(config.rate_limit_rpm),
        signed_event_effect_store,
        gate_event_recorder: Arc::new(TracingGateEventRecorder::new()),
        activation_handoff_store,
        provision_locks: Arc::new(dashmap::DashMap::new()),
        config,
    };

    let app = Router::new()
        .route("/health", get(health))
        .route("/signed-events", post(admit_signed_events))
        .route("/effects", get(list_effects))
        .route(
            "/protected-runtime-permission",
            post(issue_protected_runtime_permission),
        )
        .route("/provision-runtime-grant", post(provision_runtime_grant))
        .route("/revoke-runtime-grant", post(revoke_runtime_grant))
        .route("/revocation-epoch", post(revocation_epoch))
        .route(
            "/exchange-runtime-activation",
            post(exchange_runtime_activation).layer(DefaultBodyLimit::max(4 * 1024)),
        )
        .route("/enroll-attestation-key", post(enroll_attestation_key))
        .route("/reattestation/nonce", post(reattestation_nonce))
        .route("/reattestation/attest", post(reattestation_attest))
        .layer(DefaultBodyLimit::max(1024 * 100))
        .with_state(state);

    let addr: SocketAddr = listen_addr.parse().map_err(|e: std::net::AddrParseError| {
        eprintln!("[check-license-online] Invalid listen address: {}", e);
        e.to_string()
    })?;

    tracing::info!("[check-license-online] Listening on {}", addr);

    let listener = tokio::net::TcpListener::bind(&addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;

    Ok(())
}

fn signed_event_effect_object_store_registry() -> ObjectStoreRegistry {
    ObjectStoreRegistry::new()
        .with_method(filesystem_object_store_method())
        .with_method(sigv4_object_store_method())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("Failed to install CTRL+C signal handler");
    };

    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{signal, SignalKind};
        signal(SignalKind::terminate())
            .expect("Failed to install SIGTERM signal handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => { tracing::info!("[check-license-online] Received CTRL+C, shutting down"); }
        _ = terminate => { tracing::info!("[check-license-online] Received SIGTERM, shutting down"); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_registry_accepts_filesystem_object_store_method() {
        let root_dir = std::env::temp_dir().join(format!(
            "check-license-online-service-store-{}",
            std::process::id()
        ));
        signed_event_effect_object_store_registry()
            .build(&object_store::ObjectStoreConfig {
                method: "filesystem".to_string(),
                settings: serde_json::json!({ "root_dir": root_dir }),
            })
            .expect("service registry should build the configured filesystem object store");
    }

    #[test]
    fn test_health_response_serialization() {
        let resp = HealthResponse {
            status: "healthy".to_string(),
            signed_event_effect_lifecycle_loaded: true,
            lifecycle_bundle_id: "lifecycle-bundle".to_string(),
            lifecycle_fact_set_id: "lifecycle-fact-set".to_string(),
            lifecycle_schema: "signed-event-effects.lifecycle".to_string(),
            lifecycle_signed_at: "2026-05-14T00:00:00Z".to_string(),
            lifecycle_fact_set_signed_at: "2026-05-14T00:00:00Z".to_string(),
            lifecycle_graph_hash: "1f:abc".to_string(),
            lifecycle_fact_count: 3,
            lifecycle_projection_count: 2,
            lifecycle_error_count: 0,
            last_signed_event_effect_state_load_error: None,
        };

        let json = serde_json::to_string(&resp).unwrap();
        let parsed: HealthResponse = serde_json::from_str(&json).unwrap();

        assert_eq!(parsed.status, "healthy");
        assert_eq!(parsed.lifecycle_bundle_id, "lifecycle-bundle");
        assert_eq!(parsed.lifecycle_fact_set_id, "lifecycle-fact-set");
        assert_eq!(parsed.lifecycle_fact_count, 3);
    }

    #[test]
    fn health_response_carries_exact_last_lifecycle_load_error() {
        let resp = HealthResponse {
            status: "degraded".to_string(),
            signed_event_effect_lifecycle_loaded: false,
            lifecycle_bundle_id: String::new(),
            lifecycle_fact_set_id: String::new(),
            lifecycle_schema: String::new(),
            lifecycle_signed_at: String::new(),
            lifecycle_fact_set_signed_at: String::new(),
            lifecycle_graph_hash: String::new(),
            lifecycle_fact_count: 0,
            lifecycle_projection_count: 0,
            lifecycle_error_count: 0,
            last_signed_event_effect_state_load_error: Some(
                CheckLicenseOnlineError::policy_data_invalid(
                    "signed event effect lifecycle graph has unsatisfied facts: code=missing_fact subject=projection-a relation=requires object=node-a proof=1f:abc",
                ),
            ),
        };

        let json = serde_json::to_string(&resp).unwrap();
        let parsed: HealthResponse = serde_json::from_str(&json).unwrap();

        let error = parsed
            .last_signed_event_effect_state_load_error
            .expect("load error");
        assert_eq!(parsed.status, "degraded");
        assert!(error
            .message
            .contains("code=missing_fact subject=projection-a"));
    }
}
