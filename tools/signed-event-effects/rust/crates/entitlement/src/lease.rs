// crates/entitlement/src/lease.rs
//
// Runtime Lease — Cryptographic permission grant
//
// A Lease is distinct from a Manifest:
// - Manifest describes what's being distributed (SSOT for content)
// - Lease grants runtime permission to USE the Manifest (time-bounded, environment-gated)
//
// Leases are:
// - Signed with Ed25519 (detached signature)
// - Serialized to canonical bytes per RFC 8785 JCS
// - Verified at boot by WASM kernel
// - Never revoked once issued (but new leases replace old ones)
// - Bound to exact manifest_hash (prevents accidental usage with different artifacts)

use crate::error::{EntitlementError, Result};
use crate::jcs;
use crate::manifest::GrantConstraint;
use crate::signing::Signing;
use bitfield_crypto::Multihash;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use url::Url;

/// Runtime lease — time-bounded permission grant.
///
/// Leases bind runtime environments to exact manifests with time-bounded validity.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Lease {
    /// Shape identifier for this lease record.
    pub schema: String,

    /// Customer ID — who this lease is for
    pub license_account_id: String,

    /// Activation instance authorized by this lease.
    pub activation_id: String,

    /// Self-describing multihash of the device public key this lease is bound to.
    pub device_public_key_hash: String,

    /// Self-describing multihash of the manifest.json this lease applies to.
    /// Prevents lease from being used with different artifacts.
    pub manifest_hash: String,

    /// Self-describing multihash of the policy bundle that produced this lease.
    pub policy_hash: String,

    /// Revocation epoch observed when this lease was minted.
    pub revocation_epoch: u64,

    /// Generic grant id chosen by signed policy/agreement data.
    pub grant_id: String,

    /// Resource this lease permits.
    pub resource_id: String,

    /// Granted capabilities (e.g., "read", "write", "execute")
    pub capabilities: Vec<String>,

    /// Web origins allowed to boot this artifact
    /// Examples: ["https://app.acme.com", "http://localhost"]
    pub allowed_origins: Vec<String>,

    /// Environments where this artifact can run
    /// Valid: "web", "desktop", "ios", "android", "edge", "node", "ci"
    pub allowed_environments: Vec<String>,

    /// Native bundle IDs (iOS bundle ID, Android package name)
    /// Examples: ["com.acme.app.ios", "com.acme.app.android"]
    pub allowed_bundle_ids: Vec<String>,

    /// Constraints copied from signed policy/grant data.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lease_constraints: Vec<GrantConstraint>,

    /// Lease issued timestamp (ISO 8601, UTC)
    /// Serves as cryptographic floor for latest-accepted-activation-time clock tampering detection
    pub issued_at: String,

    /// Lease expiration timestamp (ISO 8601, UTC)
    /// None = no signed lease expiration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,

    /// Key ID for crypto agility — identifies which key was used to sign
    pub issuer_key_id: String,
}

impl Lease {
    /// Serialize Lease to RFC 8785 canonical bytes.
    ///
    /// This produces deterministic bytes regardless of field order.
    /// Used for signing and verification.
    pub fn to_canonical_bytes(&self) -> Result<Vec<u8>> {
        let value = serde_json::to_value(self).map_err(|e| {
            EntitlementError::invalid_format(format!("Failed to serialize lease: {}", e))
        })?;
        Ok(jcs::canonicalize_bytes(&value))
    }

    /// Serialize Lease to pretty-printed JSON string.
    pub fn to_json_string(&self) -> Result<String> {
        serde_json::to_string_pretty(self).map_err(|e| {
            EntitlementError::invalid_format(format!("Failed to serialize lease: {}", e))
        })
    }

    /// Serialize Lease to compact JSON string.
    pub fn to_json_compact(&self) -> Result<String> {
        serde_json::to_string(self).map_err(|e| {
            EntitlementError::invalid_format(format!("Failed to serialize lease: {}", e))
        })
    }

    /// Parse Lease from JSON string.
    pub fn from_json_str(json: &str) -> Result<Self> {
        serde_json::from_str(json)
            .map_err(|e| EntitlementError::invalid_format(format!("Failed to parse lease: {}", e)))
    }

    /// Sign the lease with a private key, returning hex-encoded signature.
    ///
    /// The signature is computed over canonical bytes (RFC 8785 JCS).
    pub fn sign(&self, private_key_hex: &str) -> Result<String> {
        let canonical_bytes = self.to_canonical_bytes()?;
        Signing::sign(&canonical_bytes, private_key_hex).map_err(|e| {
            EntitlementError::lease_signature_invalid(format!("Signing failed: {}", e.message))
        })
    }

    /// Verify the lease signature with a public key.
    ///
    /// Recomputes canonical bytes and verifies the detached signature.
    pub fn verify(&self, signature_hex: &str, public_key_hex: &str) -> Result<()> {
        let canonical_bytes = self.to_canonical_bytes()?;
        Signing::verify(&canonical_bytes, signature_hex, public_key_hex)
            .map_err(|e| EntitlementError::lease_signature_invalid(e.message))
    }

    /// Check if lease has expired at the given time.
    ///
    /// Returns false when the lease has no signed expiration.
    pub fn is_expired(&self, current_time: &DateTime<Utc>) -> bool {
        match &self.expires_at {
            None => false,
            Some(expires_str) => {
                match DateTime::parse_from_rfc3339(expires_str) {
                    Ok(expires_dt) => current_time > &expires_dt.with_timezone(&Utc),
                    Err(_) => true, // Invalid expiry = assume expired
                }
            }
        }
    }

    /// Check if lease has expired right now.
    pub fn is_expired_now(&self) -> bool {
        self.is_expired(&Utc::now())
    }

    /// Verify the lease origin matches allowed_origins.
    ///
    /// For localhost/127.0.0.1, port is ignored to allow dev-server port auto-increment.
    /// For other origins, exact string match including port.
    pub fn verify_origin(&self, actual_origin: &str) -> Result<()> {
        // Parse the actual origin
        let actual_url = Url::parse(actual_origin).map_err(|_| {
            EntitlementError::origin_not_allowed(actual_origin, "Invalid origin URL format")
        })?;

        // Check each allowed origin
        for allowed_origin_str in &self.allowed_origins {
            let allowed_url = match Url::parse(allowed_origin_str) {
                Ok(url) => url,
                Err(_) => continue, // Skip malformed allowed origin
            };

            // Extract hostnames
            let actual_host = actual_url.host_str().unwrap_or("");
            let allowed_host = allowed_url.host_str().unwrap_or("");

            // Check if it's localhost/127.0.0.1 (port-insensitive matching)
            if (actual_host == "localhost" || actual_host == "127.0.0.1")
                && (allowed_host == "localhost" || allowed_host == "127.0.0.1")
            {
                // Localhost: match scheme and host only, ignore port
                if actual_url.scheme() == allowed_url.scheme() && actual_host == allowed_host {
                    return Ok(());
                }
            } else {
                // Non-localhost: exact string match (scheme + host + port)
                if actual_origin == allowed_origin_str {
                    return Ok(());
                }
            }
        }

        Err(EntitlementError::origin_not_allowed(
            actual_origin,
            format!(
                "Origin not in allowed_origins list. Allowed: {:?}",
                self.allowed_origins
            ),
        ))
    }

    /// Verify the environment is in allowed_environments.
    pub fn verify_environment(&self, actual_env: &str) -> Result<()> {
        if self.allowed_environments.contains(&actual_env.to_string()) {
            Ok(())
        } else {
            Err(EntitlementError::environment_unauthorized(
                actual_env,
                format!(
                    "Environment not authorized. Allowed: {:?}",
                    self.allowed_environments
                ),
            ))
        }
    }

    /// Verify the manifest hash matches.
    pub fn verify_manifest_binding(&self, actual_manifest_hash: &str) -> Result<()> {
        if self.manifest_hash == actual_manifest_hash {
            Ok(())
        } else {
            Err(EntitlementError::manifest_binding_mismatch(format!(
                "Expected manifest hash: {}, actual: {}",
                self.manifest_hash, actual_manifest_hash
            )))
        }
    }

    /// Verify clock hasn't been tampered with.
    ///
    /// The latest accepted activation time prevents rolling back time to re-use expired leases.
    /// Uses MAX(current_time, persisted latest accepted activation time, issued_at) as effective time floor.
    pub fn verify_clock(
        &self,
        current_time: &DateTime<Utc>,
        latest_accepted_activation_time: &DateTime<Utc>,
    ) -> Result<()> {
        // Parse issued_at as the cryptographic floor
        let issued_dt = DateTime::parse_from_rfc3339(&self.issued_at)
            .ok()
            .map(|dt| dt.with_timezone(&Utc))
            .unwrap_or(*current_time);

        // Effective time floor = MAX(issued_at, persisted latest accepted activation time)
        let effective_floor = if issued_dt > *latest_accepted_activation_time {
            issued_dt
        } else {
            *latest_accepted_activation_time
        };

        // Current time must be >= effective floor
        if current_time >= &effective_floor {
            Ok(())
        } else {
            Err(EntitlementError::clock_tampering_detected(format!(
                "Current time {} is before latest accepted activation time {}",
                current_time, effective_floor
            )))
        }
    }

    /// Structural validation — check all fields are valid format.
    pub fn validate(&self) -> Result<()> {
        if self.schema.is_empty() {
            return Err(EntitlementError::invalid_format("schema is empty"));
        }

        // Account and activation bindings required.
        if self.license_account_id.is_empty() {
            return Err(EntitlementError::invalid_format(
                "license_account_id is empty",
            ));
        }
        if self.activation_id.is_empty() {
            return Err(EntitlementError::invalid_format("activation_id is empty"));
        }
        if !is_multihash_code_hex(&self.device_public_key_hash) {
            return Err(EntitlementError::invalid_format(
                "device_public_key_hash must be a self-describing multihash in code:hex form",
            ));
        }

        if !is_multihash_code_hex(&self.manifest_hash) {
            return Err(EntitlementError::invalid_format(
                "manifest_hash must be a self-describing multihash in code:hex form",
            ));
        }

        if !is_multihash_code_hex(&self.policy_hash) {
            return Err(EntitlementError::invalid_format(
                "policy_hash must be a self-describing multihash in code:hex form",
            ));
        }
        if self.grant_id.is_empty() {
            return Err(EntitlementError::invalid_format("grant_id is empty"));
        }
        if self.resource_id.is_empty() {
            return Err(EntitlementError::invalid_format("resource_id is empty"));
        }

        // Issued_at must be valid ISO 8601
        DateTime::parse_from_rfc3339(&self.issued_at)
            .map_err(|_| EntitlementError::invalid_format("issued_at must be valid ISO 8601"))?;

        // Expires_at (if present) must be valid ISO 8601
        if let Some(expires) = &self.expires_at {
            DateTime::parse_from_rfc3339(expires).map_err(|_| {
                EntitlementError::invalid_format("expires_at must be valid ISO 8601")
            })?;
        }

        // Issuer key ID required
        if self.issuer_key_id.is_empty() {
            return Err(EntitlementError::invalid_format("issuer_key_id is empty"));
        }

        Ok(())
    }

    /// Verify the lease is bound to the current device key hash.
    pub fn verify_device_binding(&self, actual_device_public_key_hash: &str) -> Result<()> {
        if self.device_public_key_hash == actual_device_public_key_hash {
            Ok(())
        } else {
            Err(EntitlementError::device_binding_mismatch(format!(
                "Expected device_public_key_hash: {}, actual: {}",
                self.device_public_key_hash, actual_device_public_key_hash
            )))
        }
    }

    /// Verify the lease was minted from the active policy hash.
    pub fn verify_policy_hash(&self, actual_policy_hash: &str) -> Result<()> {
        if self.policy_hash == actual_policy_hash {
            Ok(())
        } else {
            Err(EntitlementError::policy_hash_mismatch(format!(
                "Expected policy_hash: {}, actual: {}",
                self.policy_hash, actual_policy_hash
            )))
        }
    }

    /// Verify the lease has not fallen behind the active revocation epoch.
    pub fn verify_revocation_epoch(&self, active_revocation_epoch: u64) -> Result<()> {
        if self.revocation_epoch >= active_revocation_epoch {
            Ok(())
        } else {
            Err(EntitlementError::revoked_epoch_mismatch(format!(
                "Lease revocation_epoch {} is older than active {}",
                self.revocation_epoch, active_revocation_epoch
            )))
        }
    }

    /// Check whether a capability is present in the signed lease.
    pub fn has_capability(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|found| found == capability)
    }
}

fn is_multihash_code_hex(value: &str) -> bool {
    Multihash::from_code_hex(value).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::Rng;

    fn test_hash(label: &[u8]) -> String {
        Multihash::hash(label).to_code_hex()
    }

    fn test_lease() -> Lease {
        Lease {
            schema: "entitlement.runtime-lease".to_string(),
            license_account_id: "acct-001".to_string(),
            activation_id: "act-001".to_string(),
            device_public_key_hash: test_hash(b"device"),
            manifest_hash: test_hash(b"manifest"),
            policy_hash: test_hash(b"policy"),
            revocation_epoch: 7,
            grant_id: "runtime-grant".to_string(),
            resource_id: "runtime".to_string(),
            capabilities: vec!["read".to_string(), "write".to_string()],
            allowed_origins: vec![
                "https://app.acme.com".to_string(),
                "http://localhost".to_string(),
            ],
            allowed_environments: vec!["web".to_string(), "desktop".to_string()],
            allowed_bundle_ids: vec!["com.acme.app".to_string()],
            lease_constraints: Vec::new(),
            issued_at: "2026-01-01T00:00:00Z".to_string(),
            expires_at: Some("2027-01-01T00:00:00Z".to_string()),
            issuer_key_id: "key-001".to_string(),
        }
    }

    fn generate_test_keypair() -> (String, String) {
        let mut seed = [0u8; 32];
        rand::rng().fill_bytes(&mut seed);

        let signing_key = ed25519_dalek::SigningKey::from_bytes(&seed);
        let verifying_key = signing_key.verifying_key();

        let private_key_hex = hex::encode(seed);
        let public_key_hex = hex::encode(verifying_key.to_bytes());

        (private_key_hex, public_key_hex)
    }

    #[test]
    fn test_lease_create() {
        let lease = test_lease();
        assert_eq!(lease.license_account_id, "acct-001");
        assert_eq!(lease.activation_id, "act-001");
        assert_eq!(lease.device_public_key_hash, test_hash(b"device"));
        assert_eq!(lease.policy_hash, test_hash(b"policy"));
        assert_eq!(lease.revocation_epoch, 7);
    }

    #[test]
    fn test_lease_to_json_roundtrip() {
        let lease = test_lease();
        let json = lease.to_json_string().unwrap();
        let parsed = Lease::from_json_str(&json).unwrap();
        assert_eq!(lease, parsed);
    }

    #[test]
    fn test_lease_canonical_bytes_deterministic() {
        let lease = test_lease();
        let bytes1 = lease.to_canonical_bytes().unwrap();
        let bytes2 = lease.to_canonical_bytes().unwrap();
        assert_eq!(bytes1, bytes2);
    }

    #[test]
    fn test_lease_canonical_bytes_sorted_keys() {
        let lease = test_lease();
        let canonical = String::from_utf8(lease.to_canonical_bytes().unwrap()).unwrap();
        // Keys should appear in sorted order (lexicographically)
        // activation_id comes before allowed_* which comes before capabilities in ASCII order
        let activation_idx = canonical.find("activation_id").unwrap();
        let allowed_idx = canonical.find("allowed_environments").unwrap();
        let capabilities_idx = canonical.find("capabilities").unwrap();
        assert!(
            activation_idx < allowed_idx,
            "activation_id should come before allowed_environments"
        );
        assert!(
            allowed_idx < capabilities_idx,
            "allowed_environments should come before capabilities"
        );
    }

    #[test]
    fn test_lease_canonical_bytes_no_whitespace() {
        let lease = test_lease();
        let canonical = String::from_utf8(lease.to_canonical_bytes().unwrap()).unwrap();
        assert!(!canonical.contains(' '));
        assert!(!canonical.contains('\n'));
        assert!(!canonical.contains('\r'));
        assert!(!canonical.contains('\t'));
    }

    #[test]
    fn test_lease_canonical_bytes_without_expiration() {
        let mut lease = test_lease();
        lease.expires_at = None;
        let canonical = String::from_utf8(lease.to_canonical_bytes().unwrap()).unwrap();
        // expires_at should not appear in canonical form (skip_serializing_if)
        assert!(!canonical.contains("expires_at"));
    }

    #[test]
    fn test_lease_sign_and_verify() {
        let lease = test_lease();
        let (private_key, public_key) = generate_test_keypair();

        let signature = lease.sign(&private_key).unwrap();
        assert!(lease.verify(&signature, &public_key).is_ok());
    }

    #[test]
    fn test_lease_verify_wrong_key() {
        let lease = test_lease();
        let (private_key, _) = generate_test_keypair();
        let (_, wrong_public_key) = generate_test_keypair();

        let signature = lease.sign(&private_key).unwrap();
        assert!(lease.verify(&signature, &wrong_public_key).is_err());
    }

    #[test]
    fn test_lease_verify_tampered_lease() {
        let mut lease = test_lease();
        let (private_key, public_key) = generate_test_keypair();

        let signature = lease.sign(&private_key).unwrap();

        // Tamper with lease after signing
        lease.license_account_id = "acct-002".to_string();

        // Verification should fail
        assert!(lease.verify(&signature, &public_key).is_err());
    }

    #[test]
    fn test_lease_verify_tampered_signature() {
        let lease = test_lease();
        let (private_key, public_key) = generate_test_keypair();

        let mut signature = lease.sign(&private_key).unwrap();
        // Flip a bit in the signature
        if let Some(c) = signature.chars().next() {
            signature = if c == 'a' { 'b' } else { 'a' }.to_string() + &signature[1..];
        }

        assert!(lease.verify(&signature, &public_key).is_err());
    }

    #[test]
    fn test_lease_is_expired_not_yet() {
        let lease = test_lease();
        let current = DateTime::parse_from_rfc3339("2026-06-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(!lease.is_expired(&current));
    }

    #[test]
    fn test_lease_is_expired_already() {
        let lease = test_lease();
        let current = DateTime::parse_from_rfc3339("2027-06-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(lease.is_expired(&current));
    }

    #[test]
    fn test_lease_is_expired_without_expiration() {
        let mut lease = test_lease();
        lease.expires_at = None;
        let current = DateTime::parse_from_rfc3339("2099-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(!lease.is_expired(&current));
    }

    #[test]
    fn test_lease_verify_origin_exact_match() {
        let lease = test_lease();
        assert!(lease.verify_origin("https://app.acme.com").is_ok());
    }

    #[test]
    fn test_lease_verify_origin_no_match() {
        let lease = test_lease();
        assert!(lease.verify_origin("https://evil.com").is_err());
    }

    #[test]
    fn test_lease_verify_origin_localhost_port_ignored() {
        let lease = test_lease();
        // allowed has "http://localhost", actual is "http://localhost:5174"
        assert!(lease.verify_origin("http://localhost:5174").is_ok());
    }

    #[test]
    fn test_lease_verify_origin_localhost_any_port() {
        let lease = test_lease();
        assert!(lease.verify_origin("http://localhost:9999").is_ok());
    }

    #[test]
    fn test_lease_verify_origin_127001_port_ignored() {
        let mut lease = test_lease();
        lease.allowed_origins = vec!["http://127.0.0.1:5173".to_string()];
        assert!(lease.verify_origin("http://127.0.0.1:5174").is_ok());
    }

    #[test]
    fn test_lease_verify_origin_non_localhost_port_matters() {
        let lease = test_lease();
        assert!(lease.verify_origin("https://app.acme.com:8080").is_err());
    }

    #[test]
    fn test_lease_verify_environment_web() {
        let lease = test_lease();
        assert!(lease.verify_environment("web").is_ok());
    }

    #[test]
    fn test_lease_verify_environment_not_allowed() {
        let lease = test_lease();
        assert!(lease.verify_environment("edge").is_err());
    }

    #[test]
    fn test_lease_verify_manifest_binding_match() {
        let lease = test_lease();
        let hash = lease.manifest_hash.clone();
        assert!(lease.verify_manifest_binding(&hash).is_ok());
    }

    #[test]
    fn test_lease_verify_manifest_binding_mismatch() {
        let lease = test_lease();
        let hash = test_hash(b"other-manifest");
        assert!(lease.verify_manifest_binding(&hash).is_err());
    }

    #[test]
    fn test_lease_verify_clock_valid() {
        let lease = test_lease();
        let current = DateTime::parse_from_rfc3339("2026-06-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let latest_accepted_activation_time = DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(lease
            .verify_clock(&current, &latest_accepted_activation_time)
            .is_ok());
    }

    #[test]
    fn test_lease_verify_clock_tampering() {
        let lease = test_lease();
        let current = DateTime::parse_from_rfc3339("2025-12-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let latest_accepted_activation_time = DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(lease
            .verify_clock(&current, &latest_accepted_activation_time)
            .is_err());
    }

    #[test]
    fn test_lease_verify_clock_issued_at_floor() {
        let lease = test_lease();
        let current = DateTime::parse_from_rfc3339("2026-01-01T00:00:01Z")
            .unwrap()
            .with_timezone(&Utc);
        let latest_accepted_activation_time = DateTime::parse_from_rfc3339("2025-12-01T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        // issued_at is higher than latest accepted activation time, so current must be >= issued_at
        assert!(lease
            .verify_clock(&current, &latest_accepted_activation_time)
            .is_ok());
    }

    #[test]
    fn test_lease_validate_valid() {
        let lease = test_lease();
        assert!(lease.validate().is_ok());
    }

    #[test]
    fn test_lease_validate_empty_license_account_id() {
        let mut lease = test_lease();
        lease.license_account_id = "".to_string();
        assert!(lease.validate().is_err());
    }

    #[test]
    fn test_lease_validate_empty_grant_id() {
        let mut lease = test_lease();
        lease.grant_id.clear();
        assert!(lease.validate().is_err());
    }

    #[test]
    fn test_lease_validate_invalid_manifest_hash() {
        let mut lease = test_lease();
        lease.manifest_hash = "not-hex".to_string();
        assert!(lease.validate().is_err());
    }
}
