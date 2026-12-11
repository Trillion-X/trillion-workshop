// crates/entitlement/src/bundle.rs
//
// EntitlementBundle — Orchestrating type for commercial distribution
//
// Purpose: Ties together manifest, artifact, license, and signature into one
// verifiable unit. The SSOT for an entitlement package.
//
// Non-Negotiable Invariants:
// - Bundle is immutable after creation
// - Signature is ALWAYS over manifest JSON bytes, never over artifact
// - Artifact hash in manifest MUST match actual artifact bytes
// - All timestamps are ISO 8601 UTC
// - Validation is deterministic (same bundle always validates to same result)

use crate::{
    codec::codec_for_name,
    error::{EntitlementError, Result},
    hashing::Hash,
    manifest::Manifest,
    signing::Signing,
};
use serde::{Deserialize, Serialize};
use std::fmt;

/// EntitlementBundle is the complete distribution unit.
///
/// Contains manifest (SSOT), artifact bytes (plaintext or encrypted),
/// license grant (what's permitted), and ed25519 signature (proof of authority).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntitlementBundle {
    /// Manifest: SSOT containing artifact metadata, customer info, license
    pub manifest: Manifest,
    /// Artifact bytes (plaintext or AES-256-GCM encrypted per manifest.payload_codec)
    pub artifact: Vec<u8>,
    /// Grant descriptor (redundant with manifest.license for convenience)
    pub license: crate::manifest::GrantDescriptor,
    /// Ed25519 signature over manifest.to_json_string() bytes
    pub signature: Vec<u8>,
}

impl fmt::Display for EntitlementBundle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "EntitlementBundle(artifact={}, version={}, customer={})",
            self.manifest.artifact.name, self.manifest.artifact.version, self.manifest.customer.id
        )
    }
}

/// File format for serialization: (manifest.json, artifact.bin, license.json, manifest.sig)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BundleFiles {
    pub manifest_json: String,
    pub artifact_bytes: Vec<u8>,
    pub license_json: String,
    pub manifest_sig: String, // hex-encoded signature
}

impl EntitlementBundle {
    /// Create a new EntitlementBundle.
    ///
    /// # Steps:
    /// 1. Compute the artifact bytes' multihash identity
    /// 2. Update manifest with hash
    /// 3. Sign manifest JSON with private key
    /// 4. Assemble bundle
    ///
    /// # Arguments
    /// * `manifest` - Manifest (artifact hash will be computed)
    /// * `artifact_bytes` - Artifact data (plaintext or to-be-encrypted)
    /// * `license` - Grant descriptor
    /// * `signing_key_hex` - Ed25519 private key (64 hex chars)
    ///
    /// # Returns
    /// Complete bundle, or error if signing fails
    pub fn create(
        mut manifest: Manifest,
        artifact_bytes: Vec<u8>,
        license: crate::manifest::GrantDescriptor,
        signing_key_hex: &str,
    ) -> Result<Self> {
        // Step 1: Compute artifact hash
        let artifact_hash = Hash::compute(&artifact_bytes);

        // Step 2: Update manifest with computed hash
        manifest.artifact.hash = artifact_hash;
        manifest.artifact.size_bytes = artifact_bytes.len() as u64;

        // Step 3: Validate manifest before signing
        manifest.validate()?;

        // Step 4: Sign manifest JSON
        let manifest_json = manifest.to_json_string()?;
        let signature_hex = Signing::sign(manifest_json.as_bytes(), signing_key_hex)?;
        let signature = hex::decode(&signature_hex).map_err(|_| {
            EntitlementError::signature_invalid("Failed to decode computed signature")
        })?;

        Ok(Self {
            manifest,
            artifact: artifact_bytes,
            license,
            signature,
        })
    }

    /// Validate the bundle completely.
    ///
    /// # 9-Step Validation:
    /// 1. Verify signature over manifest JSON
    /// 2. Compute artifact hash (multihash code-hex)
    /// 3. Compare computed hash with manifest.artifact.hash
    /// 4. Check license expiry
    /// 5. Validate manifest schema
    /// 6. Verify artifact size matches manifest
    /// 7. Check payload codec is supported
    /// 8. Verify customer ID is present
    /// 9. Ensure license has at least one capability
    ///
    /// # Arguments
    /// * `publisher_public_key_hex` - Ed25519 public key (64 hex chars)
    ///
    /// # Returns
    /// Ok(()) if all checks pass, Err with specific code if any fail
    pub fn validate(&self, publisher_public_key_hex: &str) -> Result<()> {
        // Step 1: Verify signature
        let manifest_json = self.manifest.to_json_string()?;
        let signature_hex = hex::encode(&self.signature);
        Signing::verify(
            manifest_json.as_bytes(),
            &signature_hex,
            publisher_public_key_hex,
        )?;

        // Step 2-3: Compute and verify artifact hash
        Hash::verify(&self.artifact, &self.manifest.artifact.hash)?;

        // Step 4: Check license expiry
        crate::license::LicenseValidator::validate_not_expired(&self.manifest)?;

        // Step 5: Validate manifest schema
        self.manifest.validate()?;

        // Step 6: Verify artifact size
        if self.artifact.len() as u64 != self.manifest.artifact.size_bytes {
            return Err(EntitlementError::artifact_tampered(format!(
                "Artifact size mismatch: expected {}, got {}",
                self.manifest.artifact.size_bytes,
                self.artifact.len()
            )));
        }

        // Step 7: Check codec is supported
        let _ = codec_for_name(&self.manifest.artifact.payload_codec)?;

        // Step 8: Verify customer ID
        if self.manifest.customer.id.is_empty() {
            return Err(EntitlementError::signature_invalid("Customer ID is empty"));
        }

        // Step 9: Verify license has capabilities
        if self.manifest.license.capabilities.is_empty() {
            return Err(EntitlementError::signature_invalid(
                "License has no capabilities",
            ));
        }

        Ok(())
    }

    /// Serialize bundle to 4-file format.
    ///
    /// Returns (manifest.json, artifact.bin, license.json, manifest.sig)
    pub fn to_files(&self) -> Result<BundleFiles> {
        let manifest_json = self.manifest.to_json_string()?;
        let license_json = serde_json::to_string(&self.manifest.license).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to serialize license: {}", e))
        })?;
        let manifest_sig = hex::encode(&self.signature);

        Ok(BundleFiles {
            manifest_json,
            artifact_bytes: self.artifact.clone(),
            license_json,
            manifest_sig,
        })
    }

    /// Deserialize bundle from 4-file format.
    pub fn from_files(files: &BundleFiles) -> Result<Self> {
        let manifest = Manifest::from_json_string(&files.manifest_json)?;
        let license = serde_json::from_str(&files.license_json).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to parse license: {}", e))
        })?;

        let signature = hex::decode(&files.manifest_sig)
            .map_err(|_| EntitlementError::signature_invalid("Invalid signature hex format"))?;

        Ok(Self {
            manifest,
            artifact: files.artifact_bytes.clone(),
            license,
            signature,
        })
    }

    /// Check if the license has expired.
    pub fn is_expired(&self) -> Result<bool> {
        self.manifest.is_expired()
    }

    /// Check if a capability is granted.
    pub fn has_capability(&self, capability: &str) -> bool {
        self.manifest.has_capability(capability)
    }

    /// Decrypt artifact if codec is AES-GCM-256.
    ///
    /// # Arguments
    /// * `key` - 32-byte AES-256 key (required if codec is aes-gcm-256)
    ///
    /// # Returns
    /// Decrypted plaintext, or error if decryption fails
    pub fn decrypt_artifact(&self, key: Option<&[u8]>) -> Result<Vec<u8>> {
        let codec = codec_for_name(&self.manifest.artifact.payload_codec)?;
        codec.decode(&self.artifact, key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::PayloadCodec;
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

    fn create_test_manifest() -> Manifest {
        Manifest {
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
                public_key: "b".repeat(64),
                signed_at: Utc::now().to_rfc3339(),
                issuer_key_id: None,
            },
        }
    }

    #[test]
    fn test_bundle_create() {
        let (private_key, public_key) = generate_test_keypair();
        let manifest = create_test_manifest();
        let artifact = b"test artifact content".to_vec();
        let license = manifest.license.clone();

        // Update manifest public key to match
        let mut manifest = manifest;
        manifest.publisher.public_key = public_key.clone();

        let bundle = EntitlementBundle::create(manifest, artifact.clone(), license, &private_key);
        assert!(bundle.is_ok());

        let bundle = bundle.unwrap();
        assert_eq!(bundle.artifact, artifact);
        assert_eq!(bundle.manifest.artifact.size_bytes, artifact.len() as u64);
    }

    #[test]
    fn test_bundle_validate_success() {
        let (private_key, public_key) = generate_test_keypair();
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();

        let artifact = b"test artifact content".to_vec();
        let license = manifest.license.clone();

        let bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

        assert!(bundle.validate(&public_key).is_ok());
    }

    #[test]
    fn test_bundle_validate_tampered_artifact() {
        let (private_key, public_key) = generate_test_keypair();
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();

        let artifact = b"test artifact content".to_vec();
        let license = manifest.license.clone();

        let mut bundle =
            EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

        // Tamper with artifact
        bundle.artifact[0] ^= 0xFF;

        let result = bundle.validate(&public_key);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::ArtifactTampered
        );
    }

    #[test]
    fn test_bundle_validate_bad_signature() {
        let (private_key, public_key) = generate_test_keypair();
        let (_, wrong_public_key) = generate_test_keypair();

        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();

        let artifact = b"test artifact content".to_vec();
        let license = manifest.license.clone();

        let bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

        let result = bundle.validate(&wrong_public_key);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::SignatureInvalid
        );
    }

    #[test]
    fn test_bundle_validate_expired_license() {
        let (private_key, public_key) = generate_test_keypair();
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();
        manifest.license.expires_at = Some((Utc::now() - chrono::Duration::days(1)).to_rfc3339());

        let artifact = b"test artifact content".to_vec();
        let license = manifest.license.clone();

        let bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

        let result = bundle.validate(&public_key);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::LicenseExpired
        );
    }

    #[test]
    fn test_bundle_to_files_from_files_roundtrip() {
        let (private_key, public_key) = generate_test_keypair();
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();

        let artifact = b"test artifact content".to_vec();
        let license = manifest.license.clone();

        let bundle1 = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

        let files = bundle1.to_files().unwrap();
        let bundle2 = EntitlementBundle::from_files(&files).unwrap();

        assert_eq!(bundle1.artifact, bundle2.artifact);
        assert_eq!(bundle1.manifest.customer.id, bundle2.manifest.customer.id);
        assert_eq!(bundle1.signature, bundle2.signature);
    }

    #[test]
    fn test_bundle_encrypted_roundtrip() {
        let (private_key, public_key) = generate_test_keypair();
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();
        manifest.artifact.payload_codec = "aes-gcm-256".to_string();

        let plaintext = b"secret artifact content".to_vec();
        let codec = crate::codec::AesGcm256Codec;
        let key = [42u8; 32];

        let encrypted_artifact = codec.encode(&plaintext, Some(&key)).unwrap();
        let license = manifest.license.clone();

        let bundle =
            EntitlementBundle::create(manifest, encrypted_artifact, license, &private_key).unwrap();

        assert!(bundle.validate(&public_key).is_ok());

        let decrypted = bundle.decrypt_artifact(Some(&key)).unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn test_bundle_has_capability() {
        let (private_key, public_key) = generate_test_keypair();
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();
        manifest.license.capabilities = vec!["governance".to_string(), "interaction".to_string()];

        let artifact = b"test".to_vec();
        let license = manifest.license.clone();

        let bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();

        assert!(bundle.has_capability("governance"));
        assert!(bundle.has_capability("interaction"));
        assert!(!bundle.has_capability("nonexistent"));
    }

    #[test]
    fn test_bundle_is_expired() {
        let (private_key, public_key) = generate_test_keypair();

        // Test non-expired
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();
        manifest.license.expires_at = Some((Utc::now() + chrono::Duration::days(1)).to_rfc3339());

        let artifact = b"test".to_vec();
        let license = manifest.license.clone();

        let bundle =
            EntitlementBundle::create(manifest, artifact.clone(), license, &private_key).unwrap();
        assert!(!bundle.is_expired().unwrap());

        // Test expired
        let mut manifest = create_test_manifest();
        manifest.publisher.public_key = public_key.clone();
        manifest.license.expires_at = Some((Utc::now() - chrono::Duration::days(1)).to_rfc3339());

        let license = manifest.license.clone();
        let bundle = EntitlementBundle::create(manifest, artifact, license, &private_key).unwrap();
        assert!(bundle.is_expired().unwrap());
    }
}
