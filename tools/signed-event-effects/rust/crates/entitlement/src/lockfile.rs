// crates/entitlement/src/lockfile.rs
//
// Lockfile — Immutable audit record of delivery
//
// Purpose: Records that a specific bundle was delivered to a specific customer
// at a specific time. Serves as proof of delivery and enables audit trails.
//
// Non-Negotiable Invariants:
// - Lockfile is created AFTER bundle validation succeeds
// - Lockfile.artifact_hash MUST match bundle.manifest.artifact.hash
// - Lockfile.manifest_hash MUST match bundle.manifest.compute_hash()
// - All timestamps are ISO 8601 UTC
// - Lockfile is immutable after creation (owned, not borrowed)

use crate::error::{EntitlementError, Result};
use serde::{Deserialize, Serialize};

/// Artifact metadata captured in lockfile.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LockfileArtifact {
    pub name: String,
    pub version: String,
    pub hash_algorithm: String,
    pub hash: String,
    pub payload_codec: String,
    pub size_bytes: u64,
    /// Target that was delivered (None for v1 single-target manifests)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

/// Delivery metadata captured in lockfile.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LockfileDelivery {
    pub mode: String, // "vault" or "offline"
    pub delivered_at: String,
    pub receipt_id: Option<String>,
}

/// Lockfile is an immutable audit record of bundle delivery.
///
/// Created when a bundle is delivered to a customer.
/// Captured values cannot be changed; lockfile is write-once.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Lockfile {
    pub schema_version: String,
    pub customer_id: String,
    pub artifact: LockfileArtifact,
    pub delivery: LockfileDelivery,
    pub manifest_hash: String, // multihash code-hex of manifest.json bytes
    pub locked_at: String,     // ISO 8601
}

impl Lockfile {
    /// Generate a lockfile from a validated bundle.
    ///
    /// # Arguments
    /// * `bundle` - The EntitlementBundle (assumed already validated)
    /// * `delivery_mode` - "vault" or "offline"
    /// * `receipt_id` - Optional receipt identifier for tracking
    ///
    /// # Returns
    /// Lockfile with captured bundle state
    pub fn generate(
        bundle: &crate::bundle::EntitlementBundle,
        delivery_mode: &str,
        receipt_id: Option<String>,
    ) -> Result<Self> {
        let manifest_hash = bundle.manifest.compute_hash()?;

        Ok(Self {
            schema_version: "1.0.0".to_string(),
            customer_id: bundle.manifest.customer.id.clone(),
            artifact: LockfileArtifact {
                name: bundle.manifest.artifact.name.clone(),
                version: bundle.manifest.artifact.version.clone(),
                hash_algorithm: bundle.manifest.artifact.hash_algorithm.clone(),
                hash: bundle.manifest.artifact.hash.clone(),
                payload_codec: bundle.manifest.artifact.payload_codec.clone(),
                size_bytes: bundle.manifest.artifact.size_bytes,
                target: None,
            },
            delivery: LockfileDelivery {
                mode: delivery_mode.to_string(),
                delivered_at: chrono::Utc::now().to_rfc3339(),
                receipt_id,
            },
            manifest_hash,
            locked_at: chrono::Utc::now().to_rfc3339(),
        })
    }

    /// Verify that a lockfile matches a bundle.
    ///
    /// # Checks:
    /// 1. Artifact name matches
    /// 2. Artifact version matches
    /// 3. Artifact hash matches
    /// 4. Manifest hash matches (multihash identity of manifest JSON)
    /// 5. Customer ID matches
    ///
    /// # Arguments
    /// * `bundle` - The bundle to verify against
    ///
    /// # Returns
    /// Ok(()) if all checks pass, Err if any diverges
    pub fn verify_against_bundle(&self, bundle: &crate::bundle::EntitlementBundle) -> Result<()> {
        // Check 1: Artifact name
        if self.artifact.name != bundle.manifest.artifact.name {
            return Err(EntitlementError::artifact_tampered(format!(
                "Lockfile artifact name mismatch: {} vs {}",
                self.artifact.name, bundle.manifest.artifact.name
            )));
        }

        // Check 2: Artifact version
        if self.artifact.version != bundle.manifest.artifact.version {
            return Err(EntitlementError::artifact_tampered(format!(
                "Lockfile version mismatch: {} vs {}",
                self.artifact.version, bundle.manifest.artifact.version
            )));
        }

        // Check 3: Artifact hash
        if self.artifact.hash != bundle.manifest.artifact.hash {
            return Err(EntitlementError::artifact_tampered(format!(
                "Lockfile hash mismatch: {} vs {}",
                self.artifact.hash, bundle.manifest.artifact.hash
            )));
        }

        // Check 4: Manifest hash
        let bundle_manifest_hash = bundle.manifest.compute_hash()?;
        if self.manifest_hash != bundle_manifest_hash {
            return Err(EntitlementError::signature_invalid(format!(
                "Lockfile manifest hash mismatch: {} vs {}",
                self.manifest_hash, bundle_manifest_hash
            )));
        }

        // Check 5: Customer ID
        if self.customer_id != bundle.manifest.customer.id {
            return Err(EntitlementError::signature_invalid(format!(
                "Lockfile customer ID mismatch: {} vs {}",
                self.customer_id, bundle.manifest.customer.id
            )));
        }

        Ok(())
    }

    /// Serialize lockfile to JSON string.
    pub fn to_json_string(&self) -> Result<String> {
        serde_json::to_string(self).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to serialize lockfile: {}", e))
        })
    }

    /// Parse lockfile from JSON string.
    pub fn from_json_string(json: &str) -> Result<Self> {
        serde_json::from_str(json).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to parse lockfile: {}", e))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use rand::Rng;

    fn generate_test_keypair() -> (String, String) {
        use ed25519_dalek::SigningKey;
        let mut seed = [0u8; 32];
        rand::rng().fill_bytes(&mut seed);
        let signing_key = SigningKey::from_bytes(&seed);
        let verifying_key = signing_key.verifying_key();
        let private_key_hex = hex::encode(seed);
        let public_key_hex = hex::encode(verifying_key.to_bytes());
        (private_key_hex, public_key_hex)
    }

    fn create_test_bundle() -> (crate::bundle::EntitlementBundle, String) {
        let (private_key, public_key) = generate_test_keypair();

        let manifest = crate::manifest::Manifest {
            schema_version: "1.0.0".to_string(),
            artifact: crate::manifest::ArtifactMetadata {
                name: "test-artifact".to_string(),
                version: "1.0.0".to_string(),
                hash_algorithm: "multihash".to_string(),
                hash: format!("1f:{}", "a".repeat(64)),
                payload_codec: "plaintext".to_string(),
                size_bytes: 1000,
                sequence: 1,
                expires_at: Some((Utc::now() + chrono::Duration::days(365)).to_rfc3339()),
                endpoints: vec!["https://object-store.example.test/artifact-bucket".to_string()],
                targets: std::collections::HashMap::new(),
            },
            customer: crate::manifest::CustomerInfo {
                id: "cust-123".to_string(),
                organization: "Test Corp".to_string(),
                watermark_id: "wm-456".to_string(),
            },
            license: crate::manifest::GrantDescriptor {
                grant_id: "test-runtime-grant".to_string(),
                resource_id: "test.runtime".to_string(),
                issued_at: Utc::now().to_rfc3339(),
                expires_at: Some((Utc::now() + chrono::Duration::days(365)).to_rfc3339()),
                capabilities: vec!["governance".to_string()],
                delivery_mode: "vault".to_string(),
                constraints: Vec::new(),
            },
            publisher: crate::manifest::PublisherInfo {
                public_key: public_key.clone(),
                signed_at: Utc::now().to_rfc3339(),
                issuer_key_id: None,
            },
        };

        let artifact = b"test artifact content".to_vec();
        let license = manifest.license.clone();

        let bundle =
            crate::bundle::EntitlementBundle::create(manifest, artifact, license, &private_key)
                .unwrap();

        (bundle, public_key)
    }

    #[test]
    fn test_lockfile_generate() {
        let (bundle, _) = create_test_bundle();
        let lockfile = Lockfile::generate(&bundle, "vault", Some("receipt-001".to_string()));

        assert!(lockfile.is_ok());
        let lockfile = lockfile.unwrap();
        assert_eq!(lockfile.customer_id, "cust-123");
        assert_eq!(lockfile.artifact.name, "test-artifact");
        assert_eq!(lockfile.delivery.mode, "vault");
        assert_eq!(
            lockfile.delivery.receipt_id,
            Some("receipt-001".to_string())
        );
    }

    #[test]
    fn test_lockfile_verify_against_bundle_success() {
        let (bundle, _) = create_test_bundle();
        let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

        assert!(lockfile.verify_against_bundle(&bundle).is_ok());
    }

    #[test]
    fn test_lockfile_verify_artifact_name_mismatch() {
        let (mut bundle, _) = create_test_bundle();
        let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

        bundle.manifest.artifact.name = "different-artifact".to_string();

        let result = lockfile.verify_against_bundle(&bundle);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::ArtifactTampered
        );
    }

    #[test]
    fn test_lockfile_verify_artifact_version_mismatch() {
        let (mut bundle, _) = create_test_bundle();
        let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

        bundle.manifest.artifact.version = "2.0.0".to_string();

        let result = lockfile.verify_against_bundle(&bundle);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::ArtifactTampered
        );
    }

    #[test]
    fn test_lockfile_verify_artifact_hash_mismatch() {
        let (mut bundle, _) = create_test_bundle();
        let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

        // Tamper with artifact hash in manifest
        bundle.manifest.artifact.hash = "b".repeat(64);

        let result = lockfile.verify_against_bundle(&bundle);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::ArtifactTampered
        );
    }

    #[test]
    fn test_lockfile_verify_customer_id_mismatch() {
        let (mut bundle, _) = create_test_bundle();
        let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

        bundle.manifest.customer.id = "cust-999".to_string();

        let result = lockfile.verify_against_bundle(&bundle);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::SignatureInvalid
        );
    }

    #[test]
    fn test_lockfile_serialize_deserialize() {
        let (bundle, _) = create_test_bundle();
        let lockfile1 =
            Lockfile::generate(&bundle, "offline", Some("receipt-123".to_string())).unwrap();

        let json = lockfile1.to_json_string().unwrap();
        let lockfile2 = Lockfile::from_json_string(&json).unwrap();

        assert_eq!(lockfile1.customer_id, lockfile2.customer_id);
        assert_eq!(lockfile1.artifact.name, lockfile2.artifact.name);
        assert_eq!(lockfile1.artifact.hash, lockfile2.artifact.hash);
        assert_eq!(lockfile1.manifest_hash, lockfile2.manifest_hash);
        assert_eq!(lockfile1.delivery.receipt_id, lockfile2.delivery.receipt_id);
    }

    #[test]
    fn test_lockfile_schema_version() {
        let (bundle, _) = create_test_bundle();
        let lockfile = Lockfile::generate(&bundle, "vault", None).unwrap();

        assert_eq!(lockfile.schema_version, "1.0.0");
    }
}
