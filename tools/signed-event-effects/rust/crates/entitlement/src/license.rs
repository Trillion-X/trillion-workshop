// crates/entitlement/src/license.rs

use crate::error::Result;
use crate::manifest::Manifest;

/// Runtime grant state — the output of signed grant validation.
///
/// This is what the WASM engine uses to determine execution behavior.
/// It is NOT a boolean. It carries the generic grant identity and resource.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LicenseState {
    /// Grant is valid. Engine may operate.
    Valid {
        grant_id: String,
        resource_id: String,
        expires_at: Option<String>,
    },
    /// Grant has expired. Engine must stop.
    Expired {
        grant_id: String,
        resource_id: String,
        expires_at: Option<String>,
    },
}

impl LicenseState {
    /// Whether the engine is permitted to operate.
    pub fn is_valid(&self) -> bool {
        matches!(self, Self::Valid { .. })
    }
}

/// License validation and capability checking.
pub struct LicenseValidator;

impl LicenseValidator {
    /// Validate a manifest's license is not expired.
    ///
    /// # Returns
    /// `Ok(())` if license is valid (not expired)
    /// `Err` with LicenseExpired code if license has expired
    pub fn validate_not_expired(manifest: &Manifest) -> Result<()> {
        if manifest.is_expired()? {
            return Err(crate::error::EntitlementError::license_expired(format!(
                "License expired at {}",
                manifest
                    .license
                    .expires_at
                    .as_ref()
                    .unwrap_or(&"N/A".to_string())
            )));
        }
        Ok(())
    }

    /// Check if a capability is granted in the license.
    ///
    /// # Returns
    /// `Ok(())` if capability is granted
    /// `Err` with CapabilityDenied code if not granted
    pub fn require_capability(manifest: &Manifest, capability: &str) -> Result<()> {
        if manifest.has_capability(capability) {
            Ok(())
        } else {
            Err(crate::error::EntitlementError::capability_denied(
                capability,
                format!(
                    "Granted capabilities: {}",
                    manifest.license.capabilities.join(", ")
                ),
            ))
        }
    }

    /// Check if the manifest has at least one of the given capabilities.
    ///
    /// # Returns
    /// `Ok(())` if at least one capability is granted
    /// `Err` with CapabilityDenied code if none are granted
    pub fn require_any_capability(manifest: &Manifest, capabilities: &[&str]) -> Result<()> {
        for cap in capabilities {
            if manifest.has_capability(cap) {
                return Ok(());
            }
        }
        Err(crate::error::EntitlementError::capability_denied(
            capabilities.join("|"),
            format!(
                "Granted capabilities: {}",
                manifest.license.capabilities.join(", ")
            ),
        ))
    }

    /// Check if the manifest has all of the given capabilities.
    ///
    /// # Returns
    /// `Ok(())` if all capabilities are granted
    /// `Err` with CapabilityDenied code if any are not granted
    pub fn require_all_capabilities(manifest: &Manifest, capabilities: &[&str]) -> Result<()> {
        for cap in capabilities {
            if !manifest.has_capability(cap) {
                return Err(crate::error::EntitlementError::capability_denied(
                    cap.to_string(),
                    format!(
                        "Granted capabilities: {}",
                        manifest.license.capabilities.join(", ")
                    ),
                ));
            }
        }
        Ok(())
    }

    /// Evaluate the full grant state.
    ///
    /// This is the canonical method for runtime enforcement.
    /// Expiry is driven only by signed `expires_at` data, never by a policy class.
    pub fn evaluate(manifest: &Manifest) -> Result<LicenseState> {
        if manifest.is_expired()? {
            Ok(LicenseState::Expired {
                grant_id: manifest.license.grant_id.clone(),
                resource_id: manifest.license.resource_id.clone(),
                expires_at: manifest.license.expires_at.clone(),
            })
        } else {
            Ok(LicenseState::Valid {
                grant_id: manifest.license.grant_id.clone(),
                resource_id: manifest.license.resource_id.clone(),
                expires_at: manifest.license.expires_at.clone(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    fn create_test_manifest(expires_in_days: i64) -> Manifest {
        Manifest {
            schema_version: "1.0.0".to_string(),
            artifact: crate::manifest::ArtifactMetadata {
                name: "test".to_string(),
                version: "1.0.0".to_string(),
                hash_algorithm: "multihash".to_string(),
                hash: format!("1f:{}", "a".repeat(64)),
                payload_codec: "plaintext".to_string(),
                size_bytes: 1000,
                sequence: 1,
                expires_at: Some(
                    (Utc::now() + chrono::Duration::days(expires_in_days)).to_rfc3339(),
                ),
                endpoints: vec!["https://object-store.example.test/artifact-bucket".to_string()],
                targets: std::collections::HashMap::new(),
            },
            customer: crate::manifest::CustomerInfo {
                id: "cust-123".to_string(),
                organization: "Test Corp".to_string(),
                watermark_id: "wm-123".to_string(),
            },
            license: crate::manifest::GrantDescriptor {
                grant_id: "test-runtime-grant".to_string(),
                resource_id: "test.runtime".to_string(),
                issued_at: Utc::now().to_rfc3339(),
                expires_at: Some(
                    (Utc::now() + chrono::Duration::days(expires_in_days)).to_rfc3339(),
                ),
                capabilities: vec!["governance".to_string(), "interaction".to_string()],
                delivery_mode: "vault".to_string(),
                constraints: Vec::new(),
            },
            publisher: crate::manifest::PublisherInfo {
                public_key: "b".repeat(64),
                signed_at: Utc::now().to_rfc3339(),
                issuer_key_id: None,
            },
        }
    }

    #[test]
    fn test_validate_not_expired_valid() {
        let manifest = create_test_manifest(365);
        assert!(LicenseValidator::validate_not_expired(&manifest).is_ok());
    }

    #[test]
    fn test_validate_not_expired_expired() {
        let manifest = create_test_manifest(-1);
        assert!(LicenseValidator::validate_not_expired(&manifest).is_err());
    }

    #[test]
    fn test_validate_not_expired_without_expires_at() {
        let mut manifest = create_test_manifest(365);
        manifest.license.expires_at = None;

        assert!(LicenseValidator::validate_not_expired(&manifest).is_ok());
    }

    #[test]
    fn test_require_capability_granted() {
        let manifest = create_test_manifest(365);
        assert!(LicenseValidator::require_capability(&manifest, "governance").is_ok());
    }

    #[test]
    fn test_require_capability_not_granted() {
        let manifest = create_test_manifest(365);
        let result = LicenseValidator::require_capability(&manifest, "nonexistent");

        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::CapabilityDenied
        );
    }

    #[test]
    fn test_require_any_capability_all_granted() {
        let manifest = create_test_manifest(365);
        let caps = vec!["governance", "interaction"];

        assert!(LicenseValidator::require_any_capability(&manifest, &caps).is_ok());
    }

    #[test]
    fn test_require_any_capability_one_granted() {
        let manifest = create_test_manifest(365);
        let caps = vec!["governance", "nonexistent"];

        assert!(LicenseValidator::require_any_capability(&manifest, &caps).is_ok());
    }

    #[test]
    fn test_require_any_capability_none_granted() {
        let manifest = create_test_manifest(365);
        let caps = vec!["nonexistent1", "nonexistent2"];

        assert!(LicenseValidator::require_any_capability(&manifest, &caps).is_err());
    }

    #[test]
    fn test_require_all_capabilities_all_granted() {
        let manifest = create_test_manifest(365);
        let caps = vec!["governance", "interaction"];

        assert!(LicenseValidator::require_all_capabilities(&manifest, &caps).is_ok());
    }

    #[test]
    fn test_require_all_capabilities_some_missing() {
        let manifest = create_test_manifest(365);
        let caps = vec!["governance", "nonexistent"];

        assert!(LicenseValidator::require_all_capabilities(&manifest, &caps).is_err());
    }

    #[test]
    fn test_require_all_capabilities_none_granted() {
        let manifest = create_test_manifest(365);
        let caps = vec!["nonexistent1", "nonexistent2"];

        assert!(LicenseValidator::require_all_capabilities(&manifest, &caps).is_err());
    }

    #[test]
    fn test_require_all_capabilities_empty_list() {
        let manifest = create_test_manifest(365);
        assert!(LicenseValidator::require_all_capabilities(&manifest, &[]).is_ok());
    }

    // === LicenseState tests ===

    #[test]
    fn test_evaluate_without_expires_at_is_valid() {
        let mut manifest = create_test_manifest(365);
        manifest.license.expires_at = None;

        let state = LicenseValidator::evaluate(&manifest).unwrap();
        assert!(matches!(
            state,
            LicenseState::Valid {
                ref grant_id,
                ref resource_id,
                expires_at: None,
            } if grant_id == "test-runtime-grant" && resource_id == "test.runtime"
        ));
        assert!(state.is_valid());
    }

    #[test]
    fn test_evaluate_expiring_grant_valid() {
        let manifest = create_test_manifest(365);

        let state = LicenseValidator::evaluate(&manifest).unwrap();
        assert!(matches!(state, LicenseState::Valid { .. }));
        assert!(state.is_valid());
    }

    #[test]
    fn test_evaluate_expiring_grant_expired() {
        let manifest = create_test_manifest(-1);

        let state = LicenseValidator::evaluate(&manifest).unwrap();
        assert!(matches!(
            state,
            LicenseState::Expired {
                ref grant_id,
                ref resource_id,
                expires_at: Some(_),
            } if grant_id == "test-runtime-grant" && resource_id == "test.runtime"
        ));
        assert!(!state.is_valid());
    }

    #[test]
    fn test_empty_grant_id_fails_manifest_validation_not_policy_type_matching() {
        let mut manifest = create_test_manifest(365);
        manifest.license.grant_id.clear();

        let result = manifest.validate();
        assert!(result.is_err());
    }
}
