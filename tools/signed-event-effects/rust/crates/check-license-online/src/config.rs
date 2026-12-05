/// check-license-online program configuration parsed from environment variables.
use crate::provisioning::{EligibilityAuthority, ProvisionPolicy, ProvisioningConfig};
use crate::revocation::default_revoking_relations;
use object_store::ObjectStoreConfig;
use serde_json::Value;
use std::collections::BTreeMap;
use std::env;

#[derive(Debug, Clone)]
pub struct CheckLicenseOnlineConfig {
    pub listen_addr: String,
    pub signed_event_effect_lifecycle_bundle_object_key: String,
    pub signed_event_effect_lifecycle_bundle_signature_object_key: String,
    pub signed_event_effect_lifecycle_fact_set_object_key: String,
    pub signed_event_effect_lifecycle_fact_set_signature_object_key: String,
    pub artifact_manifest_object_key_template: String,
    pub artifact_manifest_signature_object_key_template: String,
    pub signed_event_effect_state_refresh_secs: u64,
    pub accepted_signed_events_file_path: String,
    /// Durable append-only state for opaque, PKCE-bound activation handoffs.
    pub activation_handoffs_file_path: String,
    /// Short validity window for a browser-returned handoff code.
    pub activation_handoff_ttl_secs: i64,
    pub quote_reservation_ttl_secs: i64,
    /// Lifetime of a server-issued re-attestation nonce (3g). The device must
    /// present a possession proof over the signed nonce before it expires; a
    /// short window bounds the replay surface. See `reattestation.rs`.
    pub reattestation_nonce_ttl_secs: i64,
    pub signing_key_hex: String,
    pub publisher_key_hex: String,
    pub object_store: ObjectStoreConfig,
    pub rate_limit_rpm: u32,
    pub presign_ttl_secs: u64,
    /// Self-service provisioning config. `Some` only when the provision signing
    /// seed AND at least one eligibility authority AND at least one policy are all
    /// configured; otherwise `None` keeps the `/provision-runtime-grant` route
    /// dormant (returns access_denied). See `provisioning.rs`.
    pub provisioning: Option<ProvisioningConfig>,
}

#[derive(Debug, Clone)]
pub struct CheckLicenseOnlineDefaults {
    pub listen_addr: &'static str,
    pub signed_event_effect_lifecycle_bundle_object_key: &'static str,
    pub signed_event_effect_lifecycle_bundle_signature_object_key: &'static str,
    pub signed_event_effect_lifecycle_fact_set_object_key: &'static str,
    pub signed_event_effect_lifecycle_fact_set_signature_object_key: &'static str,
    pub artifact_manifest_object_key_template: &'static str,
    pub artifact_manifest_signature_object_key_template: &'static str,
    pub signed_event_effect_state_refresh_secs: u64,
    pub accepted_signed_events_file_path: &'static str,
    pub activation_handoffs_file_path: &'static str,
    pub activation_handoff_ttl_secs: i64,
    pub quote_reservation_ttl_secs: i64,
    pub reattestation_nonce_ttl_secs: i64,
    pub rate_limit_rpm: u32,
    pub presign_ttl_secs: u64,
}

impl CheckLicenseOnlineDefaults {
    pub const fn local_development() -> Self {
        Self {
            listen_addr: "0.0.0.0:8080",
            signed_event_effect_lifecycle_bundle_object_key:
                "signed-event-effects/lifecycle-bundle.json",
            signed_event_effect_lifecycle_bundle_signature_object_key:
                "signed-event-effects/lifecycle-bundle.sig",
            signed_event_effect_lifecycle_fact_set_object_key:
                "signed-event-effects/lifecycle-fact-set.json",
            signed_event_effect_lifecycle_fact_set_signature_object_key:
                "signed-event-effects/lifecycle-fact-set.sig",
            artifact_manifest_object_key_template: "{manifest_hash}",
            artifact_manifest_signature_object_key_template: "{manifest_hash}.sig",
            signed_event_effect_state_refresh_secs: 300,
            accepted_signed_events_file_path:
                "/data/check-license-online/accepted-signed-events.jsonl",
            activation_handoffs_file_path: "/data/check-license-online/activation-handoffs.log",
            activation_handoff_ttl_secs: 120,
            quote_reservation_ttl_secs: 900,
            reattestation_nonce_ttl_secs: 120,
            rate_limit_rpm: 30,
            presign_ttl_secs: 60,
        }
    }
}

impl CheckLicenseOnlineConfig {
    pub fn from_env() -> Result<Self, String> {
        let defaults = CheckLicenseOnlineDefaults::local_development();
        Ok(Self {
            listen_addr: env::var("CHECK_LICENSE_ONLINE_LISTEN_ADDR")
                .unwrap_or_else(|_| defaults.listen_addr.to_string()),
            signed_event_effect_lifecycle_bundle_object_key: env::var(
                "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_BUNDLE_OBJECT_KEY",
            )
            .unwrap_or_else(|_| {
                defaults
                    .signed_event_effect_lifecycle_bundle_object_key
                    .to_string()
            }),
            signed_event_effect_lifecycle_bundle_signature_object_key: env::var(
                "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_BUNDLE_SIGNATURE_OBJECT_KEY",
            )
            .unwrap_or_else(|_| {
                defaults
                    .signed_event_effect_lifecycle_bundle_signature_object_key
                    .to_string()
            }),
            signed_event_effect_lifecycle_fact_set_object_key: env::var(
                "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_FACT_SET_OBJECT_KEY",
            )
            .unwrap_or_else(|_| {
                defaults
                    .signed_event_effect_lifecycle_fact_set_object_key
                    .to_string()
            }),
            signed_event_effect_lifecycle_fact_set_signature_object_key: env::var(
                "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_FACT_SET_SIGNATURE_OBJECT_KEY",
            )
            .unwrap_or_else(|_| {
                defaults
                    .signed_event_effect_lifecycle_fact_set_signature_object_key
                    .to_string()
            }),
            artifact_manifest_object_key_template: env::var(
                "CHECK_LICENSE_ONLINE_ARTIFACT_MANIFEST_OBJECT_KEY_TEMPLATE",
            )
            .unwrap_or_else(|_| defaults.artifact_manifest_object_key_template.to_string()),
            artifact_manifest_signature_object_key_template: env::var(
                "CHECK_LICENSE_ONLINE_ARTIFACT_MANIFEST_SIGNATURE_OBJECT_KEY_TEMPLATE",
            )
            .unwrap_or_else(|_| {
                defaults
                    .artifact_manifest_signature_object_key_template
                    .to_string()
            }),
            signed_event_effect_state_refresh_secs: env::var(
                "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_STATE_REFRESH_SECS",
            )
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(defaults.signed_event_effect_state_refresh_secs),
            accepted_signed_events_file_path: env::var(
                "CHECK_LICENSE_ONLINE_ACCEPTED_SIGNED_EVENTS_FILE_PATH",
            )
            .unwrap_or_else(|_| defaults.accepted_signed_events_file_path.to_string()),
            activation_handoffs_file_path: env::var(
                "CHECK_LICENSE_ONLINE_ACTIVATION_HANDOFFS_FILE_PATH",
            )
            .unwrap_or_else(|_| defaults.activation_handoffs_file_path.to_string()),
            activation_handoff_ttl_secs: {
                let ttl = env::var("CHECK_LICENSE_ONLINE_ACTIVATION_HANDOFF_TTL_SECS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(defaults.activation_handoff_ttl_secs);
                if (30..=600).contains(&ttl) {
                    ttl
                } else {
                    defaults.activation_handoff_ttl_secs
                }
            },
            quote_reservation_ttl_secs: env::var("CHECK_LICENSE_ONLINE_QUOTE_RESERVATION_TTL_SECS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(defaults.quote_reservation_ttl_secs),
            reattestation_nonce_ttl_secs: {
                // MUST-FIX #6: the nonce TTL is the entire replay/cancellation window, so it
                // must be positive and bounded. A hostile or fat-fingered env value (0,
                // negative, or an hour+) falls back to the safe default rather than minting
                // a nonce that never expires or expires instantly.
                const REATTESTATION_NONCE_TTL_MAX_SECS: i64 = 3_600;
                let ttl = env::var("CHECK_LICENSE_ONLINE_REATTESTATION_NONCE_TTL_SECS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(defaults.reattestation_nonce_ttl_secs);
                if ttl > 0 && ttl <= REATTESTATION_NONCE_TTL_MAX_SECS {
                    ttl
                } else {
                    defaults.reattestation_nonce_ttl_secs
                }
            },
            signing_key_hex: env::var("CHECK_LICENSE_ONLINE_SIGNING_KEY_HEX")
                .map_err(|_| "CHECK_LICENSE_ONLINE_SIGNING_KEY_HEX is required".to_string())?,
            publisher_key_hex: env::var("CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX")
                .map_err(|_| "CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX is required".to_string())?,
            object_store: object_store_config_from_env()?,
            rate_limit_rpm: env::var("CHECK_LICENSE_ONLINE_RATE_LIMIT_RPM")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(defaults.rate_limit_rpm),
            presign_ttl_secs: {
                let ttl = env::var("CHECK_LICENSE_ONLINE_PRESIGN_TTL_SECS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(defaults.presign_ttl_secs);
                ttl.min(defaults.presign_ttl_secs)
            },
            provisioning: provisioning_config_from_env()?,
        })
    }
}

/// Parse the self-service provisioning config. Returns `Ok(None)` when the
/// provision signing seed is absent (route stays dormant). Returns `Err` — fail
/// loud at startup — when the seed IS present but the trusted eligibility
/// authorities or the policy set is missing/empty/malformed, so a half-configured
/// provisioner can never boot.
fn provisioning_config_from_env() -> Result<Option<ProvisioningConfig>, String> {
    let signing_seed_hex = match env::var("CHECK_LICENSE_ONLINE_PROVISION_SIGNING_SEED_HEX") {
        Ok(v) if !v.trim().is_empty() => v,
        _ => return Ok(None),
    };

    let signer_id = env::var("CHECK_LICENSE_ONLINE_PROVISION_SIGNER_ID")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "operator".to_string());

    let authorities_json = env::var("CHECK_LICENSE_ONLINE_PROVISION_ELIGIBILITY_AUTHORITIES_JSON")
        .map_err(|_| {
            "CHECK_LICENSE_ONLINE_PROVISION_ELIGIBILITY_AUTHORITIES_JSON is required when \
             CHECK_LICENSE_ONLINE_PROVISION_SIGNING_SEED_HEX is set"
                .to_string()
        })?;
    let eligibility_authorities: Vec<EligibilityAuthority> =
        serde_json::from_str(&authorities_json).map_err(|e| {
            format!("CHECK_LICENSE_ONLINE_PROVISION_ELIGIBILITY_AUTHORITIES_JSON invalid: {e}")
        })?;
    if eligibility_authorities.is_empty() {
        return Err(
            "CHECK_LICENSE_ONLINE_PROVISION_ELIGIBILITY_AUTHORITIES_JSON must list at least one \
             trusted authority"
                .to_string(),
        );
    }

    let policies_json = env::var("CHECK_LICENSE_ONLINE_PROVISION_POLICIES_JSON").map_err(|_| {
        "CHECK_LICENSE_ONLINE_PROVISION_POLICIES_JSON is required when \
         CHECK_LICENSE_ONLINE_PROVISION_SIGNING_SEED_HEX is set"
            .to_string()
    })?;
    let policies: BTreeMap<String, ProvisionPolicy> = serde_json::from_str(&policies_json)
        .map_err(|e| format!("CHECK_LICENSE_ONLINE_PROVISION_POLICIES_JSON invalid: {e}"))?;
    if policies.is_empty() {
        return Err(
            "CHECK_LICENSE_ONLINE_PROVISION_POLICIES_JSON must define at least one policy"
                .to_string(),
        );
    }

    // CF4 revoking-relation DATA set. Optional: an unset/blank/empty-array value keeps
    // the single canonical `runtime.access-revoked` relation. A malformed JSON value
    // fails loud at startup, matching the rest of provisioning config parsing.
    let revoking_relations = match env::var("CHECK_LICENSE_ONLINE_REVOCATION_RELATIONS_JSON") {
        Ok(v) if !v.trim().is_empty() => {
            let parsed: Vec<String> = serde_json::from_str(&v).map_err(|e| {
                format!("CHECK_LICENSE_ONLINE_REVOCATION_RELATIONS_JSON invalid: {e}")
            })?;
            let cleaned: Vec<String> = parsed
                .into_iter()
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty())
                .collect();
            if cleaned.is_empty() {
                default_revoking_relations()
            } else {
                cleaned
            }
        }
        _ => default_revoking_relations(),
    };

    Ok(Some(ProvisioningConfig {
        signer_id,
        signing_seed_hex,
        eligibility_authorities,
        policies,
        revoking_relations,
    }))
}

fn object_store_config_from_env() -> Result<ObjectStoreConfig, String> {
    let method = env::var("CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD")
        .map_err(|_| "CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD is required".to_string())?;
    let settings_json = env::var("CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON")
        .map_err(|_| "CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON is required".to_string())?;
    let settings: Value = serde_json::from_str(&settings_json).map_err(|e| {
        format!(
            "CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON invalid: {}",
            e
        )
    })?;
    Ok(ObjectStoreConfig { method, settings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // Lock to ensure test isolation since env vars are global
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn setup_test_env() {
        std::env::set_var("CHECK_LICENSE_ONLINE_SIGNING_KEY_HEX", "a".repeat(64));
        std::env::set_var("CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX", "b".repeat(64));
        std::env::set_var("CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD", "sigv4");
        std::env::set_var(
            "CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON",
            r#"{"access_key_id":"test","secret_access_key":"test","bucket":"test-bucket","region":"test-region","endpoint":"https://object-store.example.test"}"#,
        );
    }

    #[test]
    fn test_config_defaults() {
        let _guard = TEST_LOCK.lock().unwrap();
        setup_test_env();

        let config = CheckLicenseOnlineConfig::from_env().unwrap();
        assert_eq!(config.listen_addr, "0.0.0.0:8080");
        assert_eq!(
            config.signed_event_effect_lifecycle_bundle_object_key,
            "signed-event-effects/lifecycle-bundle.json"
        );
        assert_eq!(
            config.signed_event_effect_lifecycle_bundle_signature_object_key,
            "signed-event-effects/lifecycle-bundle.sig"
        );
        assert_eq!(
            config.signed_event_effect_lifecycle_fact_set_object_key,
            "signed-event-effects/lifecycle-fact-set.json"
        );
        assert_eq!(
            config.signed_event_effect_lifecycle_fact_set_signature_object_key,
            "signed-event-effects/lifecycle-fact-set.sig"
        );
        assert_eq!(
            config.artifact_manifest_object_key_template,
            "{manifest_hash}"
        );
        assert_eq!(
            config.artifact_manifest_signature_object_key_template,
            "{manifest_hash}.sig"
        );
        assert_eq!(config.signed_event_effect_state_refresh_secs, 300);
        assert_eq!(
            config.accepted_signed_events_file_path,
            "/data/check-license-online/accepted-signed-events.jsonl"
        );
        assert_eq!(config.quote_reservation_ttl_secs, 900);
        assert_eq!(config.reattestation_nonce_ttl_secs, 120);
        assert_eq!(config.object_store.method, "sigv4");
        assert_eq!(config.object_store.settings["bucket"], "test-bucket");
        assert_eq!(config.rate_limit_rpm, 30);
        assert_eq!(config.presign_ttl_secs, 60);
    }

    #[test]
    fn test_config_presign_ttl_capped() {
        let _guard = TEST_LOCK.lock().unwrap();
        setup_test_env();
        std::env::set_var("CHECK_LICENSE_ONLINE_PRESIGN_TTL_SECS", "120");

        let config = CheckLicenseOnlineConfig::from_env().unwrap();
        assert_eq!(config.presign_ttl_secs, 60); // Capped at 60
    }

    #[test]
    fn test_config_reattestation_nonce_ttl_bounded() {
        let _guard = TEST_LOCK.lock().unwrap();
        setup_test_env();

        // Zero / non-positive → falls back to the safe default.
        std::env::set_var("CHECK_LICENSE_ONLINE_REATTESTATION_NONCE_TTL_SECS", "0");
        let config = CheckLicenseOnlineConfig::from_env().unwrap();
        assert_eq!(config.reattestation_nonce_ttl_secs, 120);

        // Above the 3600s ceiling → falls back to the safe default.
        std::env::set_var(
            "CHECK_LICENSE_ONLINE_REATTESTATION_NONCE_TTL_SECS",
            "100000",
        );
        let config = CheckLicenseOnlineConfig::from_env().unwrap();
        assert_eq!(config.reattestation_nonce_ttl_secs, 120);

        // In-range positive value → honored.
        std::env::set_var("CHECK_LICENSE_ONLINE_REATTESTATION_NONCE_TTL_SECS", "300");
        let config = CheckLicenseOnlineConfig::from_env().unwrap();
        assert_eq!(config.reattestation_nonce_ttl_secs, 300);

        std::env::remove_var("CHECK_LICENSE_ONLINE_REATTESTATION_NONCE_TTL_SECS");
    }

    #[test]
    fn test_config_missing_required_vars() {
        let _guard = TEST_LOCK.lock().unwrap();
        let keys = [
            "CHECK_LICENSE_ONLINE_SIGNING_KEY_HEX",
            "CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX",
            "CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD",
            "CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON",
        ];
        let saved: Vec<_> = keys.iter().map(|k| (k, std::env::var(k).ok())).collect();
        for k in &keys {
            std::env::remove_var(k);
        }
        let result = CheckLicenseOnlineConfig::from_env();
        assert!(
            result.is_err(),
            "from_env() must return Err when required vars are missing"
        );
        let err = result.unwrap_err();
        assert!(!err.is_empty(), "Error message should not be empty");
        // Restore env vars
        for (k, v) in saved {
            if let Some(val) = v {
                std::env::set_var(k, val);
            }
        }
    }
}
