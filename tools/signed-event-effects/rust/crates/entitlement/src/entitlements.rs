// crates/entitlement/src/entitlements.rs
//
// Entitlements Registry — Vendor-Signed Catalog of Customer Licenses
//
// The vendor publishes a single entitlements.json file (+ detached signature) that serves as the
// canonical registry for all active customer licenses. The gate loads this at startup, verifies
// the Ed25519 signature, and uses it for all license validation.
//
// Architecture:
// - SSOT: entitlements.json + entitlements.sig are the only source of truth
// - Physics: registry structure is generic; specific customer IDs/capabilities are data
// - Lookup: O(1) by license key hash via pre-computed index

use crate::canonical::Canonical;
use crate::error::{EntitlementError, Result};
use crate::hashing::Hash;
use crate::manifest::GrantConstraint;
use crate::signing::Signing;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A hash reference: encoding family plus the self-describing value.
/// Used for license_key_hash and revoked_manifest_hashes. The value is a
/// multihash code-hex string, so the algorithm travels inside the value
/// and new algorithms need no schema change.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HashRef {
    pub alg: String,
    pub hex: String,
}

impl HashRef {
    /// Verify that the hash reference has valid format.
    pub fn validate(&self) -> Result<()> {
        if self.alg != "multihash" {
            return Err(EntitlementError::validation(
                "Hash algorithm family must be 'multihash'",
            ));
        }
        if !Hash::is_valid_format(&self.hex) {
            return Err(EntitlementError::validation(
                "Hash value must be a multihash code-hex string",
            ));
        }
        Ok(())
    }
}

/// A revoked manifest hash entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevokedHash {
    pub alg: String,
    pub hex: String,
}

impl RevokedHash {
    /// Verify that the revoked hash has valid format.
    pub fn validate(&self) -> Result<()> {
        if self.alg != "multihash" {
            return Err(EntitlementError::validation(
                "Hash algorithm family must be 'multihash'",
            ));
        }
        if !Hash::is_valid_format(&self.hex) {
            return Err(EntitlementError::validation(
                "Hash value must be a multihash code-hex string",
            ));
        }
        Ok(())
    }
}

/// A single customer entitlement entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EntitlementEntry {
    pub customer_id: String,
    pub license_key_hash: HashRef,
    pub grant_id: String,
    pub resource_id: String,
    pub policy_hash: String,
    pub revocation_epoch: u64,
    pub capabilities: Vec<String>,
    pub allowed_origins: Vec<String>,
    pub allowed_environments: Vec<String>,
    pub allowed_bundle_ids: Vec<String>,
    pub expires_at: String,
    pub status: String,
    pub max_devices: u64,
    pub lease_duration_days: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lease_constraints: Vec<GrantConstraint>,
}

impl EntitlementEntry {
    /// Validate the entry structure.
    pub fn validate(&self) -> Result<()> {
        if self.customer_id.is_empty() {
            return Err(EntitlementError::validation(
                "customer_id must not be empty",
            ));
        }
        self.license_key_hash.validate()?;
        if self.grant_id.is_empty() {
            return Err(EntitlementError::validation("grant_id must not be empty"));
        }
        if self.resource_id.is_empty() {
            return Err(EntitlementError::validation(
                "resource_id must not be empty",
            ));
        }
        if !Hash::is_valid_format(&self.policy_hash) {
            return Err(EntitlementError::validation(
                "policy_hash must be a multihash code-hex string",
            ));
        }
        if self.capabilities.is_empty() {
            return Err(EntitlementError::validation(
                "capabilities must not be empty",
            ));
        }
        if self.allowed_origins.is_empty() {
            return Err(EntitlementError::validation(
                "allowed_origins must not be empty",
            ));
        }
        if self.allowed_environments.is_empty() {
            return Err(EntitlementError::validation(
                "allowed_environments must not be empty",
            ));
        }
        if self.allowed_bundle_ids.is_empty() {
            return Err(EntitlementError::validation(
                "allowed_bundle_ids must not be empty",
            ));
        }
        if self.expires_at.is_empty() {
            return Err(EntitlementError::validation("expires_at must not be empty"));
        }
        if self.status != "active" && self.status != "suspended" && self.status != "revoked" {
            return Err(EntitlementError::validation(
                "status must be 'active', 'suspended', or 'revoked'",
            ));
        }
        if self.max_devices == 0 {
            return Err(EntitlementError::validation("max_devices must be > 0"));
        }
        if self.lease_duration_days == 0 {
            return Err(EntitlementError::validation(
                "lease_duration_days must be > 0",
            ));
        }
        Ok(())
    }
}

/// The vendor-signed entitlements registry.
///
/// This is the SSOT for all customer entitlements.
/// The gate loads this at startup, verifies the detached Ed25519 signature,
/// and uses it for all license validation.
///
/// The registry is deserialized from entitlements.json and pairs with a detached
/// signature in entitlements.sig (hex-encoded Ed25519 signature over RFC 8785 canonical JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntitlementsRegistry {
    pub schema_version: String,
    pub issuer_key_id: String,
    pub signed_at: String,
    pub revoked_manifest_hashes: Vec<RevokedHash>,
    pub entries: Vec<EntitlementEntry>,

    /// Pre-computed lookup index (not serialized).
    /// Maps license_key_hash hex -> entry index.
    #[serde(skip)]
    lookup: HashMap<String, usize>,
}

impl EntitlementsRegistry {
    /// Load from JSON bytes + verify detached signature.
    ///
    /// # Process:
    /// 1. Verify Ed25519 signature over raw JSON bytes
    /// 2. Deserialize JSON
    /// 3. Validate structure
    /// 4. Build lookup index
    ///
    /// # Arguments
    /// * `json_bytes` - Raw entitlements.json bytes
    /// * `signature_hex` - Hex-encoded Ed25519 signature
    /// * `publisher_key_hex` - Hex-encoded Ed25519 public key
    ///
    /// # Returns
    /// Verified and indexed registry, or error
    pub fn load_and_verify(
        json_bytes: &[u8],
        signature_hex: &str,
        publisher_key_hex: &str,
    ) -> Result<Self> {
        // Canonicalize the JSON bytes (RFC 8785 JCS)
        let canonical_bytes = Canonical::canonicalize(json_bytes)?;

        // Verify signature over canonical bytes
        Signing::verify(&canonical_bytes, signature_hex, publisher_key_hex)?;

        // Deserialize JSON
        let mut registry: EntitlementsRegistry =
            serde_json::from_slice(json_bytes).map_err(|e| {
                EntitlementError::schema_validation(format!(
                    "Failed to deserialize entitlements: {}",
                    e
                ))
            })?;

        // Validate structure
        registry.validate()?;

        // Build lookup index
        registry.build_lookup_index();

        Ok(registry)
    }

    /// Load from JSON bytes + verify detached signature via canonical bytes.
    ///
    /// This is the standard path: signature was computed over RFC 8785 canonical JSON,
    /// so we canonicalize and verify.
    ///
    /// # Arguments
    /// * `json_bytes` - Raw entitlements.json bytes (any formatting)
    /// * `signature_hex` - Hex-encoded Ed25519 signature
    /// * `publisher_key_hex` - Hex-encoded Ed25519 public key
    ///
    /// # Returns
    /// Verified registry or error
    pub fn load_and_verify_canonical(
        json_bytes: &[u8],
        signature_hex: &str,
        publisher_key_hex: &str,
    ) -> Result<Self> {
        Self::load_and_verify(json_bytes, signature_hex, publisher_key_hex)
    }

    /// Look up an entitlement by license key (raw key, not hash).
    ///
    /// # Process:
    /// 1. Compute the multihash identity of the raw license key
    /// 2. Look up by hash in index
    ///
    /// # Arguments
    /// * `license_key` - The raw, unhashed license key
    ///
    /// # Returns
    /// Reference to entry if found, None otherwise
    pub fn lookup_by_license_key(&self, license_key: &str) -> Option<&EntitlementEntry> {
        let license_key_hash = Hash::compute(license_key.as_bytes());
        self.lookup_by_hash(&license_key_hash)
    }

    /// Look up an entitlement by license key hash (already hashed).
    ///
    /// O(1) lookup via pre-computed index.
    ///
    /// # Arguments
    /// * `license_key_hash` - The multihash code-hex identity of the license key
    ///
    /// # Returns
    /// Reference to entry if found, None otherwise
    pub fn lookup_by_hash(&self, license_key_hash: &str) -> Option<&EntitlementEntry> {
        self.lookup
            .get(license_key_hash)
            .and_then(|&idx| self.entries.get(idx))
    }

    /// Check if a manifest hash is revoked.
    ///
    /// # Arguments
    /// * `engine_hash` - The multihash code-hex identity of the manifest/engine
    ///
    /// # Returns
    /// true if the hash is in the revoked list, false otherwise
    pub fn is_hash_revoked(&self, engine_hash: &str) -> bool {
        self.revoked_manifest_hashes
            .iter()
            .any(|h| h.hex == engine_hash)
    }

    /// Validate the registry structure.
    ///
    /// Checks:
    /// - schema_version is non-empty
    /// - issuer_key_id is non-empty
    /// - signed_at is non-empty
    /// - All revoked hashes are valid
    /// - All entries are valid
    /// - No duplicate license key hashes
    pub fn validate(&self) -> Result<()> {
        if self.schema_version.is_empty() {
            return Err(EntitlementError::validation(
                "schema_version must not be empty",
            ));
        }
        if self.issuer_key_id.is_empty() {
            return Err(EntitlementError::validation(
                "issuer_key_id must not be empty",
            ));
        }
        if self.signed_at.is_empty() {
            return Err(EntitlementError::validation("signed_at must not be empty"));
        }

        // Validate all revoked hashes
        for revoked in &self.revoked_manifest_hashes {
            revoked.validate()?;
        }

        // Validate all entries and check for duplicate hashes
        let mut seen_hashes = std::collections::HashSet::new();
        for entry in &self.entries {
            entry.validate()?;
            let hash = &entry.license_key_hash.hex;
            if seen_hashes.contains(hash) {
                return Err(EntitlementError::validation(
                    "Duplicate license_key_hash in entries",
                ));
            }
            seen_hashes.insert(hash);
        }

        Ok(())
    }

    /// Build the lookup index (HashMap from license_key_hash -> entry index).
    ///
    /// This is called automatically by `load_and_verify`, but can be called manually
    /// if the registry is deserialized directly (e.g., in tests).
    pub fn build_lookup_index(&mut self) {
        self.lookup.clear();
        for (idx, entry) in self.entries.iter().enumerate() {
            self.lookup.insert(entry.license_key_hash.hex.clone(), idx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_registry() -> EntitlementsRegistry {
        EntitlementsRegistry {
            schema_version: "1.0.0".to_string(),
            issuer_key_id: "k_2026_02_main".to_string(),
            signed_at: "2026-02-23T00:00:00Z".to_string(),
            revoked_manifest_hashes: vec![],
            entries: vec![
                EntitlementEntry {
                    customer_id: "cust-acme".to_string(),
                    license_key_hash: HashRef {
                        alg: "multihash".to_string(),
                        hex: format!("1f:{}", "a".repeat(64)),
                    },
                    grant_id: "runtime-grant-a".to_string(),
                    resource_id: "runtime".to_string(),
                    policy_hash: format!("1f:{}", "1".repeat(64)),
                    revocation_epoch: 0,
                    capabilities: vec!["full".to_string()],
                    allowed_origins: vec!["https://acme.com".to_string()],
                    allowed_environments: vec!["web".to_string(), "desktop".to_string()],
                    allowed_bundle_ids: vec!["com.acme.app".to_string()],
                    expires_at: "2027-02-23T00:00:00Z".to_string(),
                    status: "active".to_string(),
                    max_devices: 50,
                    lease_duration_days: 30,
                    lease_constraints: Vec::new(),
                },
                EntitlementEntry {
                    customer_id: "cust-beta".to_string(),
                    license_key_hash: HashRef {
                        alg: "multihash".to_string(),
                        hex: format!("1f:{}", "b".repeat(64)),
                    },
                    grant_id: "runtime-grant-b".to_string(),
                    resource_id: "runtime".to_string(),
                    policy_hash: format!("1f:{}", "2".repeat(64)),
                    revocation_epoch: 0,
                    capabilities: vec!["full".to_string()],
                    allowed_origins: vec!["https://beta.com".to_string()],
                    allowed_environments: vec!["web".to_string()],
                    allowed_bundle_ids: vec!["com.beta.app".to_string()],
                    expires_at: "2099-12-31T23:59:59Z".to_string(),
                    status: "active".to_string(),
                    max_devices: 100,
                    lease_duration_days: 90,
                    lease_constraints: Vec::new(),
                },
            ],
            lookup: Default::default(),
        }
    }

    #[test]
    fn test_deserialize_valid_entitlements() {
        let json = serde_json::to_string(&sample_registry()).unwrap();
        let mut registry: EntitlementsRegistry = serde_json::from_str(&json).unwrap();
        registry.build_lookup_index();

        assert_eq!(registry.schema_version, "1.0.0");
        assert_eq!(registry.entries.len(), 2);
    }

    #[test]
    fn test_lookup_by_hash() {
        let mut registry = sample_registry();
        registry.build_lookup_index();

        let hash = format!("1f:{}", "a".repeat(64));
        let entry = registry.lookup_by_hash(&hash);
        assert!(entry.is_some());
        assert_eq!(entry.unwrap().customer_id, "cust-acme");
    }

    #[test]
    fn test_lookup_by_hash_not_found() {
        let mut registry = sample_registry();
        registry.build_lookup_index();

        let hash = "z".repeat(64);
        let entry = registry.lookup_by_hash(&hash);
        assert!(entry.is_none());
    }

    #[test]
    fn test_is_hash_revoked() {
        let mut registry = sample_registry();
        registry.revoked_manifest_hashes.push(RevokedHash {
            alg: "multihash".to_string(),
            hex: "revoked_hash_1".to_string() + &"0".repeat(50),
        });

        let revoked_hash = "revoked_hash_1".to_string() + &"0".repeat(50);
        assert!(registry.is_hash_revoked(&revoked_hash));

        let not_revoked = "a".repeat(64);
        assert!(!registry.is_hash_revoked(&not_revoked));
    }

    #[test]
    fn test_validate_valid_registry() {
        let registry = sample_registry();
        assert!(registry.validate().is_ok());
    }

    #[test]
    fn test_validate_empty_schema_version() {
        let mut registry = sample_registry();
        registry.schema_version = String::new();
        assert!(registry.validate().is_err());
    }

    #[test]
    fn test_validate_empty_entries() {
        let registry = EntitlementsRegistry {
            schema_version: "1.0.0".to_string(),
            issuer_key_id: "k_2026_02_main".to_string(),
            signed_at: "2026-02-23T00:00:00Z".to_string(),
            revoked_manifest_hashes: vec![],
            entries: vec![],
            lookup: Default::default(),
        };
        assert!(registry.validate().is_ok());
    }

    #[test]
    fn test_lookup_multiple_entries() {
        let mut registry = sample_registry();
        registry.build_lookup_index();

        // Verify both entries are findable
        let hash1 = format!("1f:{}", "a".repeat(64));
        let hash2 = format!("1f:{}", "b".repeat(64));

        let entry1 = registry.lookup_by_hash(&hash1).unwrap();
        let entry2 = registry.lookup_by_hash(&hash2).unwrap();

        assert_eq!(entry1.customer_id, "cust-acme");
        assert_eq!(entry2.customer_id, "cust-beta");
    }

    #[test]
    fn test_hash_ref_validate() {
        let valid = HashRef {
            alg: "multihash".to_string(),
            hex: format!("1f:{}", "a".repeat(64)),
        };
        assert!(valid.validate().is_ok());

        let invalid_alg = HashRef {
            alg: "md5".to_string(),
            hex: format!("1f:{}", "a".repeat(64)),
        };
        assert!(invalid_alg.validate().is_err());

        let invalid_hex = HashRef {
            alg: "multihash".to_string(),
            hex: "x".repeat(64),
        };
        assert!(invalid_hex.validate().is_err());
    }

    #[test]
    fn test_entry_validate_empty_customer_id() {
        let mut entry = sample_registry().entries[0].clone();
        entry.customer_id = String::new();
        assert!(entry.validate().is_err());
    }

    #[test]
    fn test_entry_validate_bad_status() {
        let mut entry = sample_registry().entries[0].clone();
        entry.status = "unknown".to_string();
        assert!(entry.validate().is_err());
    }

    #[test]
    fn test_entry_validate_zero_max_devices() {
        let mut entry = sample_registry().entries[0].clone();
        entry.max_devices = 0;
        assert!(entry.validate().is_err());
    }
}
