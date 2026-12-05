// crates/entitlement/src/manifest.rs

use crate::error::Result;
use crate::hashing::Hash;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Manifest is the SSOT for an entitlement bundle.
///
/// Everything else (lockfile, receipt) derives from the manifest.
/// The manifest is signed with ed25519 and stored as manifest.json.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub schema_version: String,
    pub artifact: ArtifactMetadata,
    pub customer: CustomerInfo,
    pub license: GrantDescriptor,
    pub publisher: PublisherInfo,
}

/// Artifact metadata — describes what's being distributed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactMetadata {
    /// Artifact name (e.g., "composition-engine", "workflow-engine")
    pub name: String,
    /// Semantic version (e.g., "1.2.3")
    pub version: String,
    /// Hash encoding family (always "multihash"; the algorithm code lives
    /// inside the hash value itself)
    pub hash_algorithm: String,
    /// Multihash code-hex identity of the artifact
    pub hash: String,
    /// Codec used for payload (e.g., "plaintext", "aes-gcm-256")
    pub payload_codec: String,
    /// Size of the artifact file in bytes
    pub size_bytes: u64,
    /// Monotonic sequence number — incremented on every publish, prevents rollback attacks
    pub sequence: u64,
    /// ISO 8601 timestamp when this manifest version expires
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    /// Artifact endpoints for redundancy. Resolver tries endpoints in order until the identity matches.
    pub endpoints: Vec<String>,
    /// Multi-target artifact set. Key: "{triple}/{kind}", Value: per-target metadata.
    /// Present in schema_version >= "2.0.0". Empty/absent in "1.0.0".
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub targets: HashMap<String, ArtifactEntry>,
}

/// Target descriptor — identifies a specific build target.
/// Machine-readable (no string encoding like "wasm32-unknown-unknown/lib").
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct TargetDescriptor {
    /// Target triple (e.g., "wasm32-unknown-unknown", "aarch64-apple-darwin")
    pub triple: String,
    /// Artifact kind (e.g., "lib", "bin", "framework")
    pub kind: String,
}

impl TargetDescriptor {
    /// Create a new target descriptor.
    pub fn new(triple: impl Into<String>, kind: impl Into<String>) -> Self {
        Self {
            triple: triple.into(),
            kind: kind.into(),
        }
    }

    /// Convenience: WASM browser target
    pub fn wasm_browser() -> Self {
        Self::new("wasm32-unknown-unknown", "lib")
    }

    /// Convert to ArtifactKey for HashMap lookups
    pub fn to_key(&self) -> String {
        format!("{}/{}", self.triple, self.kind)
    }
}

/// Machine-readable artifact key — structured, not encoded string.
/// Used as HashMap key for targets. Serialized as "{triple}/{kind}" string.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct ArtifactKey {
    pub triple: String,
    pub kind: String,
}

impl ArtifactKey {
    /// Create a new artifact key.
    pub fn new(triple: impl Into<String>, kind: impl Into<String>) -> Self {
        Self {
            triple: triple.into(),
            kind: kind.into(),
        }
    }

    /// Convert from TargetDescriptor
    pub fn from_descriptor(desc: &TargetDescriptor) -> Self {
        Self {
            triple: desc.triple.clone(),
            kind: desc.kind.clone(),
        }
    }
}

/// A single artifact entry within an artifact set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ArtifactEntry {
    /// Hash encoding family (always "multihash")
    pub hash_algorithm: String,
    /// Multihash code-hex identity of this specific artifact
    pub hash: String,
    /// Codec used for this artifact's payload
    pub payload_codec: String,
    /// Size of this artifact in bytes
    pub size_bytes: u64,
}

/// Customer information — who this bundle is for.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomerInfo {
    pub id: String,
    pub organization: String,
    pub watermark_id: String,
}

/// Constraint attached to a grant.
///
/// The entitlement crate stores the constraint as signed data. Interpreting
/// constraint meaning belongs to the caller that owns that resource.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GrantConstraint {
    pub constraint_id: String,
    pub resource_id: String,
    pub predicate: String,
    pub value: serde_json::Value,
}

/// Generic grant descriptor — what the customer is permitted to do.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrantDescriptor {
    /// Stable grant id chosen by signed policy data.
    pub grant_id: String,
    /// Resource this grant permits.
    pub resource_id: String,
    /// ISO 8601 timestamp when grant was issued.
    pub issued_at: String,
    /// ISO 8601 timestamp when grant expires. None means no signed expiry.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    /// List of granted capabilities
    pub capabilities: Vec<String>,
    /// Delivery mode data, interpreted outside this crate.
    pub delivery_mode: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub constraints: Vec<GrantConstraint>,
}

/// Machine states that a customer's installation can be in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MachineState {
    /// No local cache. First install or cache cleared.
    #[serde(rename = "new_install")]
    NewInstall,
    /// Has local lease, machine is online (can reach gate).
    #[serde(rename = "online")]
    Online,
    /// Has local lease, machine is offline (cannot reach gate).
    #[serde(rename = "offline")]
    Offline,
    /// Process was started before the event, still running.
    #[serde(rename = "long_running")]
    LongRunning,
}

/// The action that a component should take for a (event, state) pair.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum RevocationAction {
    /// Deny the operation entirely. Return error code.
    #[serde(rename = "deny")]
    Deny {
        /// Error code to return (e.g., "ENTITLEMENT_EXPIRED", "403")
        error_code: String,
        /// Human-readable reason
        reason: String,
    },
    /// Allow operation to continue until a boundary.
    #[serde(rename = "continue_until_expiry")]
    ContinueUntilExpiry {
        /// What triggers the stop (e.g., "lease_expiry", "operation_boundary")
        boundary: String,
        /// Whether renewal is denied going forward
        renewal_denied: bool,
    },
    /// Allow operation without a local expiry boundary.
    #[serde(rename = "continue_indefinitely")]
    ContinueIndefinitely {
        /// Enforcement mechanism chosen by signed policy data.
        enforcement: String,
    },
    /// Gracefully degrade: warn but allow if local state is valid.
    #[serde(rename = "graceful_degrade")]
    GracefulDegrade {
        /// What local state must be valid (e.g., "lease not expired")
        condition: String,
        /// Warning message to display
        warning: String,
    },
}

/// A single entry in the revocation response table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevocationResponse {
    /// Data-defined event identifier. This crate validates identity and routing;
    /// business meaning belongs to signed policy data.
    pub event_id: String,
    pub machine_state: MachineState,
    pub action: RevocationAction,
    /// Additional notes (e.g., "Lease TTL defines enforcement window")
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

/// The complete revocation response table — canonical source of truth.
///
/// This is the machine-readable version of the truth table in the
/// Security Enforcement doc Section 11.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RevocationTable {
    pub schema_version: String,
    pub responses: Vec<RevocationResponse>,
}

/// Publisher information — who signed this manifest.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublisherInfo {
    /// Ed25519 public key (hex-encoded, 64 characters = 32 bytes)
    pub public_key: String,
    /// ISO 8601 timestamp when manifest was signed
    pub signed_at: String,
    /// Key identifier for key rotation support (e.g., "k_2026_02_main")
    /// When present, verification targets this specific key in the KeyRing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issuer_key_id: Option<String>,
}

impl Manifest {
    /// Create a new manifest.
    pub fn new(
        artifact: ArtifactMetadata,
        customer: CustomerInfo,
        license: GrantDescriptor,
        publisher: PublisherInfo,
    ) -> Self {
        Self {
            schema_version: "1.0.0".to_string(),
            artifact,
            customer,
            license,
            publisher,
        }
    }

    /// Serialize manifest to JSON string.
    pub fn to_json_string(&self) -> Result<String> {
        serde_json::to_string(self).map_err(|e| {
            crate::error::EntitlementError::signature_invalid(format!(
                "Failed to serialize manifest: {}",
                e
            ))
        })
    }

    /// Serialize manifest to pretty JSON string (for debugging).
    pub fn to_json_pretty(&self) -> Result<String> {
        serde_json::to_string_pretty(self).map_err(|e| {
            crate::error::EntitlementError::signature_invalid(format!(
                "Failed to serialize manifest: {}",
                e
            ))
        })
    }

    /// Parse manifest from JSON string.
    pub fn from_json_string(json: &str) -> Result<Self> {
        serde_json::from_str(json).map_err(|e| {
            crate::error::EntitlementError::signature_invalid(format!(
                "Failed to parse manifest: {}",
                e
            ))
        })
    }

    /// Compute the multihash identity of this manifest (as JSON).
    ///
    /// Used for lockfile.manifest_hash to ensure manifest integrity.
    pub fn compute_hash(&self) -> Result<String> {
        let json = self.to_json_string()?;
        Ok(Hash::compute_string(&json))
    }

    /// Check if the license has expired.
    ///
    /// Returns true if expires_at is in the past (or current time).
    pub fn is_expired(&self) -> Result<bool> {
        if let Some(expires_at_str) = &self.license.expires_at {
            let expires_at = DateTime::parse_from_rfc3339(expires_at_str).map_err(|_| {
                crate::error::EntitlementError::license_expired(
                    "Invalid expires_at timestamp format",
                )
            })?;
            let now = Utc::now();
            Ok(expires_at.with_timezone(&Utc) <= now)
        } else {
            // No expiry = never expires
            Ok(false)
        }
    }

    /// Check if a capability is granted.
    pub fn has_capability(&self, capability: &str) -> bool {
        self.license.capabilities.iter().any(|c| c == capability)
    }

    /// Validate manifest structure (schema conformance).
    pub fn validate(&self) -> Result<()> {
        // Validate schema version
        match self.schema_version.as_str() {
            "1.0.0" => {
                // v1.0.0 manifests must NOT have targets
                if !self.artifact.targets.is_empty() {
                    return Err(crate::error::EntitlementError::signature_invalid(
                        "Schema version 1.0.0 manifests cannot have targets",
                    ));
                }
            }
            "2.0.0" => {
                // v2.0.0 manifests MUST have non-empty targets
                if self.artifact.targets.is_empty() {
                    return Err(crate::error::EntitlementError::signature_invalid(
                        "Schema version 2.0.0 manifests must have non-empty targets",
                    ));
                }
            }
            _ => {
                return Err(crate::error::EntitlementError::signature_invalid(
                    "Invalid schema_version (must be 1.0.0 or 2.0.0)",
                ));
            }
        }

        // Validate artifact
        if self.artifact.name.is_empty() {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Artifact name is empty",
            ));
        }
        if self.artifact.hash_algorithm != "multihash" {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Only the multihash encoding family is supported",
            ));
        }
        if !crate::hashing::Hash::is_valid_format(&self.artifact.hash) {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Invalid artifact hash format",
            ));
        }
        if self.artifact.payload_codec != "plaintext"
            && self.artifact.payload_codec != "aes-gcm-256"
        {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Invalid payload codec",
            ));
        }

        // Validate anti-rollback sequence
        if self.artifact.sequence == 0 {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Sequence must be >= 1",
            ));
        }

        // Validate endpoints
        if self.artifact.endpoints.is_empty() {
            return Err(crate::error::EntitlementError::signature_invalid(
                "At least one endpoint is required",
            ));
        }
        for endpoint in &self.artifact.endpoints {
            if endpoint.is_empty() {
                return Err(crate::error::EntitlementError::signature_invalid(
                    "Endpoint cannot be empty",
                ));
            }
        }

        // Validate customer
        if self.customer.id.is_empty() {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Customer id is empty",
            ));
        }

        // Validate grant
        if self.license.grant_id.is_empty() {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Grant id is empty",
            ));
        }
        if self.license.resource_id.is_empty() {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Grant resource_id is empty",
            ));
        }
        if self.license.capabilities.is_empty() {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Grant capabilities are empty",
            ));
        }
        if self.license.delivery_mode.is_empty() {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Grant delivery_mode is empty",
            ));
        }
        DateTime::parse_from_rfc3339(&self.license.issued_at).map_err(|_| {
            crate::error::EntitlementError::signature_invalid(
                "Grant issued_at must be valid ISO 8601",
            )
        })?;
        if let Some(expires_at) = &self.license.expires_at {
            DateTime::parse_from_rfc3339(expires_at).map_err(|_| {
                crate::error::EntitlementError::signature_invalid(
                    "Grant expires_at must be valid ISO 8601",
                )
            })?;
        }
        for constraint in &self.license.constraints {
            if constraint.constraint_id.is_empty()
                || constraint.resource_id.is_empty()
                || constraint.predicate.is_empty()
            {
                return Err(crate::error::EntitlementError::signature_invalid(
                    "Grant constraint id, resource_id, and predicate must be non-empty",
                ));
            }
        }

        // Validate publisher
        if !crate::signing::Signing::is_valid_public_key_format(&self.publisher.public_key) {
            return Err(crate::error::EntitlementError::signature_invalid(
                "Invalid public key format",
            ));
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_test_manifest() -> Manifest {
        Manifest {
            schema_version: "1.0.0".to_string(),
            artifact: ArtifactMetadata {
                name: "test-artifact".to_string(),
                version: "1.0.0".to_string(),
                hash_algorithm: "multihash".to_string(),
                hash: format!("1f:{}", "a".repeat(64)),
                payload_codec: "plaintext".to_string(),
                size_bytes: 1000,
                sequence: 1,
                expires_at: Some((Utc::now() + chrono::Duration::days(365)).to_rfc3339()),
                endpoints: vec!["https://object-store.example.test/artifact-bucket".to_string()],
                targets: HashMap::new(),
            },
            customer: CustomerInfo {
                id: "cust-123".to_string(),
                organization: "ACME Corp".to_string(),
                watermark_id: "wm-456".to_string(),
            },
            license: GrantDescriptor {
                grant_id: "test-runtime-grant".to_string(),
                resource_id: "test.runtime".to_string(),
                issued_at: Utc::now().to_rfc3339(),
                expires_at: Some((Utc::now() + chrono::Duration::days(365)).to_rfc3339()),
                capabilities: vec!["governance".to_string()],
                delivery_mode: "vault".to_string(),
                constraints: Vec::new(),
            },
            publisher: PublisherInfo {
                public_key: "b".repeat(64),
                signed_at: Utc::now().to_rfc3339(),
                issuer_key_id: None,
            },
        }
    }

    #[test]
    fn test_manifest_create() {
        let manifest = create_test_manifest();
        assert_eq!(manifest.schema_version, "1.0.0");
        assert_eq!(manifest.artifact.name, "test-artifact");
    }

    #[test]
    fn test_manifest_to_json_string() {
        let manifest = create_test_manifest();
        let json = manifest.to_json_string().unwrap();

        assert!(json.contains("test-artifact"));
        assert!(json.contains("1.0.0"));
    }

    #[test]
    fn test_manifest_from_json_string() {
        let original = create_test_manifest();
        let json = original.to_json_string().unwrap();
        let parsed = Manifest::from_json_string(&json).unwrap();

        assert_eq!(parsed.artifact.name, original.artifact.name);
        assert_eq!(parsed.customer.id, original.customer.id);
    }

    #[test]
    fn test_manifest_roundtrip() {
        let original = create_test_manifest();
        let json = original.to_json_string().unwrap();
        let parsed = Manifest::from_json_string(&json).unwrap();
        let json2 = parsed.to_json_string().unwrap();

        assert_eq!(json, json2);
    }

    #[test]
    fn test_manifest_compute_hash() {
        let manifest = create_test_manifest();
        let hash = manifest.compute_hash().unwrap();

        assert!(crate::hashing::Hash::is_valid_format(&hash));
        assert!(hash.starts_with("1f:"));
    }

    #[test]
    fn test_manifest_compute_hash_deterministic() {
        let manifest = create_test_manifest();
        let hash1 = manifest.compute_hash().unwrap();
        let hash2 = manifest.compute_hash().unwrap();

        assert_eq!(hash1, hash2);
    }

    #[test]
    fn test_manifest_is_expired_not_yet() {
        let mut manifest = create_test_manifest();
        manifest.license.expires_at = Some((Utc::now() + chrono::Duration::days(1)).to_rfc3339());

        assert!(!manifest.is_expired().unwrap());
    }

    #[test]
    fn test_manifest_is_expired_already() {
        let mut manifest = create_test_manifest();
        manifest.license.expires_at = Some((Utc::now() - chrono::Duration::days(1)).to_rfc3339());

        assert!(manifest.is_expired().unwrap());
    }

    #[test]
    fn test_manifest_without_expiry_is_not_expired() {
        let mut manifest = create_test_manifest();
        manifest.license.expires_at = None;

        assert!(!manifest.is_expired().unwrap());
    }

    #[test]
    fn test_manifest_has_capability() {
        let manifest = create_test_manifest();
        assert!(manifest.has_capability("governance"));
        assert!(!manifest.has_capability("nonexistent"));
    }

    #[test]
    fn test_manifest_validate_success() {
        let manifest = create_test_manifest();
        assert!(manifest.validate().is_ok());
    }

    #[test]
    fn test_manifest_validate_empty_artifact_name() {
        let mut manifest = create_test_manifest();
        manifest.artifact.name = String::new();

        assert!(manifest.validate().is_err());
    }

    #[test]
    fn test_manifest_validate_invalid_hash_format() {
        let mut manifest = create_test_manifest();
        manifest.artifact.hash = "invalid".to_string();

        assert!(manifest.validate().is_err());
    }

    #[test]
    fn test_manifest_validate_empty_grant_id() {
        let mut manifest = create_test_manifest();
        manifest.license.grant_id.clear();

        assert!(manifest.validate().is_err());
    }

    #[test]
    fn test_manifest_validate_empty_delivery_mode() {
        let mut manifest = create_test_manifest();
        manifest.license.delivery_mode.clear();

        assert!(manifest.validate().is_err());
    }

    #[test]
    fn test_manifest_validate_invalid_public_key_format() {
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = "short".to_string();

        assert!(manifest.validate().is_err());
    }

    #[test]
    fn test_manifest_anti_rollback_sequence_zero() {
        let mut manifest = create_test_manifest();
        manifest.artifact.sequence = 0;

        assert!(manifest.validate().is_err());
    }

    #[test]
    fn test_manifest_anti_rollback_sequence_valid() {
        let mut manifest = create_test_manifest();
        manifest.artifact.sequence = 1;

        assert!(manifest.validate().is_ok());
    }

    #[test]
    fn test_manifest_expiry_validation() {
        let mut manifest = create_test_manifest();
        manifest.artifact.expires_at = Some((Utc::now() - chrono::Duration::days(1)).to_rfc3339());

        // Manifest itself should still validate (expires_at is optional)
        assert!(manifest.validate().is_ok());
    }

    #[test]
    fn test_manifest_endpoints_empty_fails() {
        let mut manifest = create_test_manifest();
        manifest.artifact.endpoints.clear();

        assert!(manifest.validate().is_err());
    }

    #[test]
    fn test_manifest_endpoints_single() {
        let mut manifest = create_test_manifest();
        manifest.artifact.endpoints =
            vec!["https://object-store.example.test/artifact-bucket".to_string()];

        assert!(manifest.validate().is_ok());
    }

    #[test]
    fn test_manifest_endpoints_multiple_fallback() {
        let mut manifest = create_test_manifest();
        manifest.artifact.endpoints = vec![
            "https://object-store-a.example.test/artifact-bucket".to_string(),
            "https://object-store-b.example.test/artifact-bucket".to_string(),
        ];

        assert!(manifest.validate().is_ok());
    }

    #[test]
    fn test_manifest_roundtrip_with_sequence() {
        let mut manifest = create_test_manifest();
        manifest.artifact.sequence = 42;

        let json = manifest.to_json_string().unwrap();
        let parsed = Manifest::from_json_string(&json).unwrap();

        assert_eq!(parsed.artifact.sequence, 42);
    }

    #[test]
    fn test_target_descriptor_new() {
        let desc = TargetDescriptor::new("wasm32-unknown-unknown", "lib");
        assert_eq!(desc.triple, "wasm32-unknown-unknown");
        assert_eq!(desc.kind, "lib");
    }

    #[test]
    fn test_target_descriptor_wasm_browser() {
        let desc = TargetDescriptor::wasm_browser();
        assert_eq!(desc.triple, "wasm32-unknown-unknown");
        assert_eq!(desc.kind, "lib");
    }

    #[test]
    fn test_target_descriptor_to_key() {
        let desc = TargetDescriptor::new("aarch64-apple-darwin", "bin");
        assert_eq!(desc.to_key(), "aarch64-apple-darwin/bin");
    }

    #[test]
    fn test_artifact_key_new() {
        let key = ArtifactKey::new("wasm32-unknown-unknown", "lib");
        assert_eq!(key.triple, "wasm32-unknown-unknown");
        assert_eq!(key.kind, "lib");
    }

    #[test]
    fn test_artifact_key_from_descriptor() {
        let desc = TargetDescriptor::new("x86_64-unknown-linux-gnu", "bin");
        let key = ArtifactKey::from_descriptor(&desc);
        assert_eq!(key.triple, desc.triple);
        assert_eq!(key.kind, desc.kind);
    }

    #[test]
    fn test_manifest_v2_with_targets() {
        let mut manifest = create_test_manifest();
        manifest.schema_version = "2.0.0".to_string();

        // Add a target
        let mut targets = HashMap::new();
        targets.insert(
            "wasm32-unknown-unknown/lib".to_string(),
            ArtifactEntry {
                hash_algorithm: "multihash".to_string(),
                hash: format!("1f:{}", "b".repeat(64)),
                payload_codec: "plaintext".to_string(),
                size_bytes: 2000,
            },
        );
        manifest.artifact.targets = targets;

        assert!(manifest.validate().is_ok());
    }

    #[test]
    fn test_manifest_v2_empty_targets_fails() {
        let mut manifest = create_test_manifest();
        manifest.schema_version = "2.0.0".to_string();
        manifest.artifact.targets = HashMap::new();

        let result = manifest.validate();
        assert!(result.is_err());
        assert!(result.unwrap_err().code == crate::error::EntitlementErrorCode::SignatureInvalid);
    }

    #[test]
    fn test_manifest_v1_with_targets_fails() {
        let mut manifest = create_test_manifest();
        manifest.schema_version = "1.0.0".to_string();

        // Try to add a target (should fail validation)
        let mut targets = HashMap::new();
        targets.insert(
            "wasm32-unknown-unknown/lib".to_string(),
            ArtifactEntry {
                hash_algorithm: "multihash".to_string(),
                hash: format!("1f:{}", "b".repeat(64)),
                payload_codec: "plaintext".to_string(),
                size_bytes: 2000,
            },
        );
        manifest.artifact.targets = targets;

        let result = manifest.validate();
        assert!(result.is_err());
        assert!(result.unwrap_err().code == crate::error::EntitlementErrorCode::SignatureInvalid);
    }

    #[test]
    fn test_manifest_v2_roundtrip_json() {
        let mut manifest = create_test_manifest();
        manifest.schema_version = "2.0.0".to_string();

        // Add targets
        let mut targets = HashMap::new();
        targets.insert(
            "wasm32-unknown-unknown/lib".to_string(),
            ArtifactEntry {
                hash_algorithm: "multihash".to_string(),
                hash: format!("1f:{}", "b".repeat(64)),
                payload_codec: "plaintext".to_string(),
                size_bytes: 2000,
            },
        );
        targets.insert(
            "aarch64-apple-darwin/bin".to_string(),
            ArtifactEntry {
                hash_algorithm: "multihash".to_string(),
                hash: format!("1f:{}", "c".repeat(64)),
                payload_codec: "aes-gcm-256".to_string(),
                size_bytes: 3000,
            },
        );
        manifest.artifact.targets = targets.clone();

        // Roundtrip
        let json = manifest.to_json_string().unwrap();
        let parsed = Manifest::from_json_string(&json).unwrap();

        assert_eq!(parsed.artifact.targets, targets);
        assert!(parsed.validate().is_ok());
    }
}
