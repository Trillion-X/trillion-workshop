// crates/entitlement/src/sync_event.rs
//
// SyncEvent — L069 Generative Primitive for Audit Logging
//
// Every gate interaction produces a SyncEvent — a structured, machine-readable record
// of what happened. These are append-only; once written, never modified or deleted.
//
// SyncEvent is the generative primitive:
// - Rate-limiting = count SyncEvents per license_key per window
// - Anomaly detection = statistical analysis of SyncEvent patterns
// - Usage billing = aggregate SyncEvents per customer per period
// - Compliance = query SyncEvents by customer_id for audit trail

use serde::{Deserialize, Serialize};

/// Machine-readable audit record of a gate sync operation.
///
/// Every gate interaction (success or failure) produces exactly one SyncEvent.
/// These are append-only — once written, never modified or deleted.
///
/// SyncEvent is the generative primitive (L069):
/// - Rate-limiting = count SyncEvents per license_key per window
/// - Anomaly detection = statistical analysis of SyncEvent patterns
/// - Usage billing = aggregate SyncEvents per customer per period
/// - Compliance = query SyncEvents by customer_id for audit trail
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncEvent {
    /// Unique event ID (UUID v4)
    pub event_id: String,
    /// ISO 8601 UTC timestamp
    pub timestamp: String,
    /// License key used (first 8 chars + "..." for privacy in logs)
    pub license_key_prefix: String,
    /// Customer ID from the license grant
    pub customer_id: String,
    /// What was requested
    pub operation: SyncOperation,
    /// Outcome of the operation
    pub outcome: SyncOutcome,
    /// Client context
    pub client: ClientContext,
}

/// What the client requested.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SyncOperation {
    /// Request to download an artifact
    FetchArtifact {
        artifact_name: String,
        artifact_version: String,
        target_triple: Option<String>,
    },
    /// Request to renew a lease
    RenewLease,
    /// Request to check license validity
    ValidateLicense,
}

/// What happened.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SyncOutcome {
    /// Presigned URL minted successfully
    Success {
        /// Presigned URL TTL in seconds
        url_ttl_secs: u64,
    },
    /// Rate limit exceeded
    RateLimited {
        /// Current count in window
        current_count: u64,
        /// Maximum allowed in window
        limit: u64,
        /// Window duration in seconds
        window_secs: u64,
        /// Seconds until window resets
        retry_after_secs: u64,
    },
    /// License validation failed
    Denied {
        error_code: String,
        error_message: String,
    },
    /// Internal error (gate bug, not client fault)
    InternalError { error_message: String },
}

/// Client context captured from request headers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientContext {
    pub ip_address: Option<String>,
    pub user_agent: Option<String>,
    /// Origin header (for web requests)
    pub origin: Option<String>,
    /// SDK version from the configured SDK-version request header.
    pub sdk_version: Option<String>,
}

impl SyncEvent {
    /// Create a new SyncEvent.
    pub fn new(
        event_id: String,
        timestamp: String,
        license_key_prefix: String,
        customer_id: String,
        operation: SyncOperation,
        outcome: SyncOutcome,
        client: ClientContext,
    ) -> Self {
        Self {
            event_id,
            timestamp,
            license_key_prefix,
            customer_id,
            operation,
            outcome,
            client,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sync_event_new() {
        let event = SyncEvent::new(
            "evt-001".to_string(),
            "2026-02-24T10:00:00Z".to_string(),
            "lic_abcd...".to_string(),
            "cust-123".to_string(),
            SyncOperation::ValidateLicense,
            SyncOutcome::Success { url_ttl_secs: 3600 },
            ClientContext {
                ip_address: Some("192.0.2.1".to_string()),
                user_agent: Some("Bitfield/1.0".to_string()),
                origin: Some("https://example.com".to_string()),
                sdk_version: Some("1.0.0".to_string()),
            },
        );

        assert_eq!(event.event_id, "evt-001");
        assert_eq!(event.customer_id, "cust-123");
    }

    #[test]
    fn test_sync_event_serialization_roundtrip() {
        let original = SyncEvent::new(
            "evt-002".to_string(),
            "2026-02-24T11:00:00Z".to_string(),
            "lic_efgh...".to_string(),
            "cust-456".to_string(),
            SyncOperation::FetchArtifact {
                artifact_name: "composition-engine".to_string(),
                artifact_version: "1.2.3".to_string(),
                target_triple: Some("wasm32-unknown-unknown".to_string()),
            },
            SyncOutcome::Success { url_ttl_secs: 7200 },
            ClientContext {
                ip_address: Some("192.0.2.2".to_string()),
                user_agent: None,
                origin: None,
                sdk_version: Some("1.1.0".to_string()),
            },
        );

        let json = serde_json::to_string(&original).unwrap();
        let parsed: SyncEvent = serde_json::from_str(&json).unwrap();

        assert_eq!(parsed.event_id, original.event_id);
        assert_eq!(parsed.customer_id, original.customer_id);
        assert_eq!(parsed.license_key_prefix, original.license_key_prefix);
    }

    #[test]
    fn test_sync_outcome_success() {
        let outcome = SyncOutcome::Success { url_ttl_secs: 3600 };

        let json = serde_json::to_string(&outcome).unwrap();
        let parsed: SyncOutcome = serde_json::from_str(&json).unwrap();

        match parsed {
            SyncOutcome::Success { url_ttl_secs } => {
                assert_eq!(url_ttl_secs, 3600);
            }
            _ => panic!("Expected Success outcome"),
        }
    }

    #[test]
    fn test_sync_outcome_rate_limited() {
        let outcome = SyncOutcome::RateLimited {
            current_count: 101,
            limit: 100,
            window_secs: 3600,
            retry_after_secs: 300,
        };

        let json = serde_json::to_string(&outcome).unwrap();
        let parsed: SyncOutcome = serde_json::from_str(&json).unwrap();

        match parsed {
            SyncOutcome::RateLimited {
                current_count,
                limit,
                window_secs,
                retry_after_secs,
            } => {
                assert_eq!(current_count, 101);
                assert_eq!(limit, 100);
                assert_eq!(window_secs, 3600);
                assert_eq!(retry_after_secs, 300);
            }
            _ => panic!("Expected RateLimited outcome"),
        }
    }

    #[test]
    fn test_sync_outcome_denied() {
        let outcome = SyncOutcome::Denied {
            error_code: "LICENSE_EXPIRED".to_string(),
            error_message: "License has expired".to_string(),
        };

        let json = serde_json::to_string(&outcome).unwrap();
        let parsed: SyncOutcome = serde_json::from_str(&json).unwrap();

        match parsed {
            SyncOutcome::Denied {
                error_code,
                error_message,
            } => {
                assert_eq!(error_code, "LICENSE_EXPIRED");
                assert_eq!(error_message, "License has expired");
            }
            _ => panic!("Expected Denied outcome"),
        }
    }

    #[test]
    fn test_sync_outcome_internal_error() {
        let outcome = SyncOutcome::InternalError {
            error_message: "Database connection failed".to_string(),
        };

        let json = serde_json::to_string(&outcome).unwrap();
        let parsed: SyncOutcome = serde_json::from_str(&json).unwrap();

        match parsed {
            SyncOutcome::InternalError { error_message } => {
                assert_eq!(error_message, "Database connection failed");
            }
            _ => panic!("Expected InternalError outcome"),
        }
    }

    #[test]
    fn test_sync_operation_fetch_artifact() {
        let op = SyncOperation::FetchArtifact {
            artifact_name: "test-artifact".to_string(),
            artifact_version: "1.0.0".to_string(),
            target_triple: Some("aarch64-apple-darwin".to_string()),
        };

        let json = serde_json::to_string(&op).unwrap();
        let parsed: SyncOperation = serde_json::from_str(&json).unwrap();

        match parsed {
            SyncOperation::FetchArtifact {
                artifact_name,
                artifact_version,
                target_triple,
            } => {
                assert_eq!(artifact_name, "test-artifact");
                assert_eq!(artifact_version, "1.0.0");
                assert_eq!(target_triple, Some("aarch64-apple-darwin".to_string()));
            }
            _ => panic!("Expected FetchArtifact operation"),
        }
    }

    #[test]
    fn test_sync_operation_renew_lease() {
        let op = SyncOperation::RenewLease;

        let json = serde_json::to_string(&op).unwrap();
        let parsed: SyncOperation = serde_json::from_str(&json).unwrap();

        match parsed {
            SyncOperation::RenewLease => {}
            _ => panic!("Expected RenewLease operation"),
        }
    }

    #[test]
    fn test_sync_operation_validate_license() {
        let op = SyncOperation::ValidateLicense;

        let json = serde_json::to_string(&op).unwrap();
        let parsed: SyncOperation = serde_json::from_str(&json).unwrap();

        match parsed {
            SyncOperation::ValidateLicense => {}
            _ => panic!("Expected ValidateLicense operation"),
        }
    }

    #[test]
    fn test_client_context_full() {
        let ctx = ClientContext {
            ip_address: Some("203.0.113.42".to_string()),
            user_agent: Some("Mozilla/5.0".to_string()),
            origin: Some("https://app.example.com".to_string()),
            sdk_version: Some("2.0.0".to_string()),
        };

        let json = serde_json::to_string(&ctx).unwrap();
        let parsed: ClientContext = serde_json::from_str(&json).unwrap();

        assert_eq!(parsed.ip_address, Some("203.0.113.42".to_string()));
        assert_eq!(parsed.user_agent, Some("Mozilla/5.0".to_string()));
        assert_eq!(parsed.origin, Some("https://app.example.com".to_string()));
        assert_eq!(parsed.sdk_version, Some("2.0.0".to_string()));
    }

    #[test]
    fn test_client_context_sparse() {
        let ctx = ClientContext {
            ip_address: None,
            user_agent: None,
            origin: Some("https://example.com".to_string()),
            sdk_version: None,
        };

        let json = serde_json::to_string(&ctx).unwrap();
        let parsed: ClientContext = serde_json::from_str(&json).unwrap();

        assert_eq!(parsed.ip_address, None);
        assert_eq!(parsed.origin, Some("https://example.com".to_string()));
        assert_eq!(parsed.sdk_version, None);
    }
}
