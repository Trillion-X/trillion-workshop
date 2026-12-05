// crates/entitlement/src/error.rs

use serde::{Deserialize, Serialize};
use std::error::Error;
use std::fmt;

/// Entitlement system errors with machine-readable codes and remediation hints.
///
/// Each error carries a structured code, message, and hint for automated recovery.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntitlementError {
    /// Product-neutral machine-readable error code.
    pub code: EntitlementErrorCode,
    /// Human-readable error message
    pub message: String,
    /// Remediation hint for automated recovery
    pub hint: String,
}

impl fmt::Display for EntitlementError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl Error for EntitlementError {}

/// Error codes for the entitlement system.
///
/// These are the canonical 6 codes covering all failure modes:
/// - License validation (missing, expired, tampered signature)
/// - Artifact integrity (tampering, decryption failure)
/// - Capability enforcement (denied)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Hash)]
pub enum EntitlementErrorCode {
    /// License file is missing from the bundle
    #[serde(rename = "ENTITLEMENT_MISSING")]
    LicenseMissing,

    /// Manifest signature verification failed or signature is invalid
    #[serde(rename = "ENTITLEMENT_SIGNATURE_INVALID")]
    SignatureInvalid,

    /// Artifact contents don't match the manifest hash
    #[serde(rename = "ENTITLEMENT_ARTIFACT_TAMPERED")]
    ArtifactTampered,

    /// License has expired (current time > expires_at)
    #[serde(rename = "ENTITLEMENT_EXPIRED")]
    LicenseExpired,

    /// Payload decryption failed (wrong key or corrupted data)
    #[serde(rename = "ENTITLEMENT_DECRYPTION_FAILED")]
    DecryptionFailed,

    /// Requested capability is not granted in the license
    #[serde(rename = "ENTITLEMENT_CAPABILITY_DENIED")]
    CapabilityDenied,

    /// Lease has expired
    #[serde(rename = "LEASE_EXPIRED")]
    LeaseExpired,

    /// Origin not in allowed_origins list
    #[serde(rename = "LEASE_ORIGIN_NOT_ALLOWED")]
    OriginNotAllowed,

    /// Environment not in allowed_environments list
    #[serde(rename = "LEASE_ENVIRONMENT_UNAUTHORIZED")]
    EnvironmentUnauthorized,

    /// Lease Ed25519 signature verification failed
    #[serde(rename = "LEASE_SIGNATURE_INVALID")]
    LeaseSignatureInvalid,

    /// Lease manifest_hash does not match actual manifest hash
    #[serde(rename = "LEASE_MANIFEST_BINDING_MISMATCH")]
    ManifestBindingMismatch,

    /// Lease policy_hash does not match the active policy hash
    #[serde(rename = "LEASE_POLICY_HASH_MISMATCH")]
    PolicyHashMismatch,

    /// Lease device_public_key_hash does not match the current device
    #[serde(rename = "LEASE_DEVICE_BINDING_MISMATCH")]
    DeviceBindingMismatch,

    /// Lease revocation_epoch is older than the active revocation epoch
    #[serde(rename = "LEASE_REVOKED_EPOCH_MISMATCH")]
    RevokedEpochMismatch,

    /// Clock tampering detected (current_time < latest accepted activation time)
    #[serde(rename = "LEASE_CLOCK_TAMPERING_DETECTED")]
    ClockTamperingDetected,

    /// Invalid format or structure
    #[serde(rename = "ENTITLEMENT_INVALID_FORMAT")]
    InvalidFormat,
}

impl EntitlementErrorCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::LicenseMissing => "ENTITLEMENT_MISSING",
            Self::SignatureInvalid => "ENTITLEMENT_SIGNATURE_INVALID",
            Self::ArtifactTampered => "ENTITLEMENT_ARTIFACT_TAMPERED",
            Self::LicenseExpired => "ENTITLEMENT_EXPIRED",
            Self::DecryptionFailed => "ENTITLEMENT_DECRYPTION_FAILED",
            Self::CapabilityDenied => "ENTITLEMENT_CAPABILITY_DENIED",
            Self::LeaseExpired => "LEASE_EXPIRED",
            Self::OriginNotAllowed => "LEASE_ORIGIN_NOT_ALLOWED",
            Self::EnvironmentUnauthorized => "LEASE_ENVIRONMENT_UNAUTHORIZED",
            Self::LeaseSignatureInvalid => "LEASE_SIGNATURE_INVALID",
            Self::ManifestBindingMismatch => "LEASE_MANIFEST_BINDING_MISMATCH",
            Self::PolicyHashMismatch => "LEASE_POLICY_HASH_MISMATCH",
            Self::DeviceBindingMismatch => "LEASE_DEVICE_BINDING_MISMATCH",
            Self::RevokedEpochMismatch => "LEASE_REVOKED_EPOCH_MISMATCH",
            Self::ClockTamperingDetected => "LEASE_CLOCK_TAMPERING_DETECTED",
            Self::InvalidFormat => "ENTITLEMENT_INVALID_FORMAT",
        }
    }
}

impl EntitlementError {
    pub fn missing_license(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::LicenseMissing,
            message: "License file not found in bundle".to_string(),
            hint: hint.into(),
        }
    }

    pub fn signature_invalid(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::SignatureInvalid,
            message: "Manifest signature verification failed".to_string(),
            hint: hint.into(),
        }
    }

    pub fn artifact_tampered(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::ArtifactTampered,
            message: "Artifact integrity check failed: hash mismatch".to_string(),
            hint: hint.into(),
        }
    }

    pub fn license_expired(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::LicenseExpired,
            message: "License has expired".to_string(),
            hint: hint.into(),
        }
    }

    pub fn decryption_failed(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::DecryptionFailed,
            message: "Failed to decrypt payload".to_string(),
            hint: hint.into(),
        }
    }

    pub fn capability_denied(capability: impl Into<String>, hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::CapabilityDenied,
            message: format!("Capability '{}' not granted", capability.into()),
            hint: hint.into(),
        }
    }

    pub fn lease_expired(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::LeaseExpired,
            message: "Lease has expired".to_string(),
            hint: hint.into(),
        }
    }

    pub fn origin_not_allowed(origin: impl Into<String>, hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::OriginNotAllowed,
            message: format!("Origin '{}' not in allowed_origins", origin.into()),
            hint: hint.into(),
        }
    }

    pub fn environment_unauthorized(env: impl Into<String>, hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::EnvironmentUnauthorized,
            message: format!("Environment '{}' not authorized", env.into()),
            hint: hint.into(),
        }
    }

    pub fn lease_signature_invalid(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::LeaseSignatureInvalid,
            message: "Lease signature verification failed".to_string(),
            hint: hint.into(),
        }
    }

    pub fn manifest_binding_mismatch(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::ManifestBindingMismatch,
            message: "Lease manifest_hash does not match actual manifest".to_string(),
            hint: hint.into(),
        }
    }

    pub fn policy_hash_mismatch(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::PolicyHashMismatch,
            message: "Lease policy_hash does not match active policy".to_string(),
            hint: hint.into(),
        }
    }

    pub fn device_binding_mismatch(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::DeviceBindingMismatch,
            message: "Lease device binding does not match current device".to_string(),
            hint: hint.into(),
        }
    }

    pub fn revoked_epoch_mismatch(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::RevokedEpochMismatch,
            message: "Lease revocation epoch is stale".to_string(),
            hint: hint.into(),
        }
    }

    pub fn clock_tampering_detected(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::ClockTamperingDetected,
            message:
                "Clock tampering detected: current time is before latest accepted activation time"
                    .to_string(),
            hint: hint.into(),
        }
    }

    pub fn invalid_format(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::InvalidFormat,
            message: "Invalid format or structure".to_string(),
            hint: hint.into(),
        }
    }

    pub fn validation(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::InvalidFormat,
            message: "Validation failed".to_string(),
            hint: hint.into(),
        }
    }

    pub fn schema_validation(hint: impl Into<String>) -> Self {
        Self {
            code: EntitlementErrorCode::InvalidFormat,
            message: "Schema validation failed".to_string(),
            hint: hint.into(),
        }
    }

    pub fn with_message(mut self, message: impl Into<String>) -> Self {
        self.message = message.into();
        self
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = hint.into();
        self
    }
}

/// Helper type for Result<T, EntitlementError>
pub type Result<T> = std::result::Result<T, EntitlementError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_error_missing_license() {
        let err = EntitlementError::missing_license("Bundle incomplete");
        assert_eq!(err.code, EntitlementErrorCode::LicenseMissing);
        assert!(err.message.contains("not found"));
        assert_eq!(err.hint, "Bundle incomplete");
    }

    #[test]
    fn test_error_signature_invalid() {
        let err = EntitlementError::signature_invalid("Key mismatch");
        assert_eq!(err.code, EntitlementErrorCode::SignatureInvalid);
        assert!(err.message.contains("verification failed"));
    }

    #[test]
    fn test_error_artifact_tampered() {
        let err = EntitlementError::artifact_tampered("SHA-256 mismatch");
        assert_eq!(err.code, EntitlementErrorCode::ArtifactTampered);
        assert!(err.message.contains("hash mismatch"));
    }

    #[test]
    fn test_error_license_expired() {
        let err = EntitlementError::license_expired("2025-01-01");
        assert_eq!(err.code, EntitlementErrorCode::LicenseExpired);
        assert!(err.message.contains("expired"));
    }

    #[test]
    fn test_error_decryption_failed() {
        let err = EntitlementError::decryption_failed("Invalid nonce");
        assert_eq!(err.code, EntitlementErrorCode::DecryptionFailed);
        assert!(err.message.contains("decrypt"));
    }

    #[test]
    fn test_error_capability_denied() {
        let err = EntitlementError::capability_denied("governance", "Limited edition");
        assert_eq!(err.code, EntitlementErrorCode::CapabilityDenied);
        assert!(err.message.contains("governance"));
    }

    #[test]
    fn test_error_code_as_str() {
        assert_eq!(
            EntitlementErrorCode::LicenseMissing.as_str(),
            "ENTITLEMENT_MISSING"
        );
        assert_eq!(
            EntitlementErrorCode::SignatureInvalid.as_str(),
            "ENTITLEMENT_SIGNATURE_INVALID"
        );
        assert_eq!(
            EntitlementErrorCode::ArtifactTampered.as_str(),
            "ENTITLEMENT_ARTIFACT_TAMPERED"
        );
        assert_eq!(
            EntitlementErrorCode::LicenseExpired.as_str(),
            "ENTITLEMENT_EXPIRED"
        );
        assert_eq!(
            EntitlementErrorCode::DecryptionFailed.as_str(),
            "ENTITLEMENT_DECRYPTION_FAILED"
        );
        assert_eq!(
            EntitlementErrorCode::CapabilityDenied.as_str(),
            "ENTITLEMENT_CAPABILITY_DENIED"
        );
        assert_eq!(EntitlementErrorCode::LeaseExpired.as_str(), "LEASE_EXPIRED");
        assert_eq!(
            EntitlementErrorCode::OriginNotAllowed.as_str(),
            "LEASE_ORIGIN_NOT_ALLOWED"
        );
        assert_eq!(
            EntitlementErrorCode::EnvironmentUnauthorized.as_str(),
            "LEASE_ENVIRONMENT_UNAUTHORIZED"
        );
        assert_eq!(
            EntitlementErrorCode::LeaseSignatureInvalid.as_str(),
            "LEASE_SIGNATURE_INVALID"
        );
        assert_eq!(
            EntitlementErrorCode::ManifestBindingMismatch.as_str(),
            "LEASE_MANIFEST_BINDING_MISMATCH"
        );
        assert_eq!(
            EntitlementErrorCode::PolicyHashMismatch.as_str(),
            "LEASE_POLICY_HASH_MISMATCH"
        );
        assert_eq!(
            EntitlementErrorCode::DeviceBindingMismatch.as_str(),
            "LEASE_DEVICE_BINDING_MISMATCH"
        );
        assert_eq!(
            EntitlementErrorCode::RevokedEpochMismatch.as_str(),
            "LEASE_REVOKED_EPOCH_MISMATCH"
        );
        assert_eq!(
            EntitlementErrorCode::ClockTamperingDetected.as_str(),
            "LEASE_CLOCK_TAMPERING_DETECTED"
        );
        assert_eq!(
            EntitlementErrorCode::InvalidFormat.as_str(),
            "ENTITLEMENT_INVALID_FORMAT"
        );
    }

    #[test]
    fn test_error_serialization() {
        let err = EntitlementError::missing_license("Test");
        let json = serde_json::to_string(&err).unwrap();
        assert!(json.contains("ENTITLEMENT_MISSING"));

        let deserialized: EntitlementError = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized.code, EntitlementErrorCode::LicenseMissing);
    }

    #[test]
    fn test_error_builder_pattern() {
        let err = EntitlementError::missing_license("Original")
            .with_message("Updated message")
            .with_hint("Updated hint");
        assert_eq!(err.message, "Updated message");
        assert_eq!(err.hint, "Updated hint");
    }
}
