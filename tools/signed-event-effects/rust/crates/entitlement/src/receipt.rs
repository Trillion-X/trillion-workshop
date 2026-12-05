// crates/entitlement/src/receipt.rs
//
// DownloadReceipt — Signed proof of download event
//
// Purpose: Records a download event with context (IP, user agent) and
// signs it with the same key that signed the manifest. Acts as proof
// that a specific customer downloaded a specific artifact at a specific time.
//
// Non-Negotiable Invariants:
// - Receipt is signed with same key that signed the bundle manifest
// - Receipt cannot be forged (signature verification prevents this)
// - All timestamps are ISO 8601 UTC
// - Artifact hash MUST match the manifest artifact hash
// - Receipt ID is globally unique (use uuid v4)

use crate::{
    error::{EntitlementError, Result},
    signing::Signing,
};
use serde::{Deserialize, Serialize};
use std::fmt;

/// DownloadReceipt is a signed proof of a download event.
///
/// Captured when a customer downloads an artifact. Includes context
/// (IP address, user agent) for audit trails.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadReceipt {
    pub receipt_id: String,         // UUID v4
    pub customer_id: String,        // From manifest
    pub artifact_hash: String,      // SHA-256 from manifest
    pub artifact_version: String,   // From manifest
    pub downloaded_at: String,      // ISO 8601
    pub ip_address: Option<String>, // Client IP, if available
    pub user_agent: Option<String>, // Client user agent, if available
    pub receipt_sig: String,        // ed25519 signature (hex-encoded)
}

impl fmt::Display for DownloadReceipt {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "DownloadReceipt(customer={}, artifact={}, id={})",
            self.customer_id, self.artifact_version, self.receipt_id
        )
    }
}

impl DownloadReceipt {
    /// Create and sign a new DownloadReceipt.
    ///
    /// # Arguments
    /// * `receipt_id` - UUID v4 (unique identifier)
    /// * `customer_id` - Customer ID from manifest
    /// * `artifact_hash` - SHA-256 hash from manifest
    /// * `artifact_version` - Semantic version from manifest
    /// * `signing_key_hex` - Ed25519 private key (64 hex chars)
    /// * `ip_address` - Optional client IP
    /// * `user_agent` - Optional client user agent
    ///
    /// # Returns
    /// Signed receipt, or error if signing fails
    pub fn create(
        receipt_id: String,
        customer_id: String,
        artifact_hash: String,
        artifact_version: String,
        signing_key_hex: &str,
        ip_address: Option<String>,
        user_agent: Option<String>,
    ) -> Result<Self> {
        // Create unsigned receipt
        let receipt = Self {
            receipt_id,
            customer_id,
            artifact_hash,
            artifact_version,
            downloaded_at: chrono::Utc::now().to_rfc3339(),
            ip_address,
            user_agent,
            receipt_sig: String::new(), // Placeholder
        };

        // Serialize without signature for signing
        let receipt_json = serde_json::to_string(&receipt).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to serialize receipt: {}", e))
        })?;

        // Sign the JSON
        let signature_hex = Signing::sign(receipt_json.as_bytes(), signing_key_hex)?;

        // Create final signed receipt
        Ok(Self {
            receipt_sig: signature_hex,
            ..receipt
        })
    }

    /// Verify the receipt signature.
    ///
    /// # Arguments
    /// * `public_key_hex` - Ed25519 public key (64 hex chars)
    ///
    /// # Returns
    /// Ok(()) if signature is valid, Err if verification fails
    pub fn verify(&self, public_key_hex: &str) -> Result<()> {
        // Serialize unsigned receipt for verification
        let mut unsigned = self.clone();
        unsigned.receipt_sig = String::new();

        let receipt_json = serde_json::to_string(&unsigned).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to serialize receipt: {}", e))
        })?;

        Signing::verify(receipt_json.as_bytes(), &self.receipt_sig, public_key_hex)
    }

    /// Serialize receipt to JSON string.
    pub fn to_json_string(&self) -> Result<String> {
        serde_json::to_string(self).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to serialize receipt: {}", e))
        })
    }

    /// Parse receipt from JSON string.
    pub fn from_json_string(json: &str) -> Result<Self> {
        serde_json::from_str(json).map_err(|e| {
            EntitlementError::signature_invalid(format!("Failed to parse receipt: {}", e))
        })
    }

    /// Check if receipt is for a specific customer.
    pub fn is_for_customer(&self, customer_id: &str) -> bool {
        self.customer_id == customer_id
    }

    /// Check if receipt is for a specific artifact.
    pub fn is_for_artifact(&self, artifact_hash: &str) -> bool {
        self.artifact_hash == artifact_hash
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::Rng;
    use uuid::Uuid;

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

    #[test]
    fn test_receipt_create() {
        let (private_key, _) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let receipt = DownloadReceipt::create(
            receipt_id.clone(),
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            Some("192.168.1.1".to_string()),
            Some("Mozilla/5.0".to_string()),
        );

        assert!(receipt.is_ok());
        let receipt = receipt.unwrap();
        assert_eq!(receipt.receipt_id, receipt_id);
        assert_eq!(receipt.customer_id, "cust-123");
        assert!(!receipt.receipt_sig.is_empty());
    }

    #[test]
    fn test_receipt_verify_success() {
        let (private_key, public_key) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let receipt = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            Some("192.168.1.1".to_string()),
            None,
        )
        .unwrap();

        assert!(receipt.verify(&public_key).is_ok());
    }

    #[test]
    fn test_receipt_verify_wrong_key() {
        let (private_key, _) = generate_test_keypair();
        let (_, wrong_public_key) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let receipt = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            None,
            Some("Mozilla/5.0".to_string()),
        )
        .unwrap();

        let result = receipt.verify(&wrong_public_key);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::SignatureInvalid
        );
    }

    #[test]
    fn test_receipt_verify_tampered_customer_id() {
        let (private_key, public_key) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let mut receipt = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            None,
            None,
        )
        .unwrap();

        receipt.customer_id = "cust-999".to_string();

        let result = receipt.verify(&public_key);
        assert!(result.is_err());
    }

    #[test]
    fn test_receipt_verify_tampered_artifact_hash() {
        let (private_key, public_key) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let mut receipt = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            None,
            None,
        )
        .unwrap();

        receipt.artifact_hash = "b".repeat(64);

        let result = receipt.verify(&public_key);
        assert!(result.is_err());
    }

    #[test]
    fn test_receipt_is_for_customer() {
        let (private_key, _) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let receipt = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            None,
            None,
        )
        .unwrap();

        assert!(receipt.is_for_customer("cust-123"));
        assert!(!receipt.is_for_customer("cust-999"));
    }

    #[test]
    fn test_receipt_is_for_artifact() {
        let (private_key, _) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();
        let artifact_hash = "a".repeat(64);

        let receipt = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            artifact_hash.clone(),
            "1.0.0".to_string(),
            &private_key,
            None,
            None,
        )
        .unwrap();

        assert!(receipt.is_for_artifact(&artifact_hash));
        assert!(!receipt.is_for_artifact("b".repeat(64).as_str()));
    }

    #[test]
    fn test_receipt_serialize_deserialize() {
        let (private_key, public_key) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let receipt1 = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            Some("192.168.1.1".to_string()),
            Some("Mozilla/5.0".to_string()),
        )
        .unwrap();

        let json = receipt1.to_json_string().unwrap();
        let receipt2 = DownloadReceipt::from_json_string(&json).unwrap();

        assert_eq!(receipt1.receipt_id, receipt2.receipt_id);
        assert_eq!(receipt1.customer_id, receipt2.customer_id);
        assert_eq!(receipt1.receipt_sig, receipt2.receipt_sig);

        assert!(receipt2.verify(&public_key).is_ok());
    }

    #[test]
    fn test_receipt_without_ip_and_user_agent() {
        let (private_key, public_key) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let receipt = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            None,
            None,
        )
        .unwrap();

        assert!(receipt.ip_address.is_none());
        assert!(receipt.user_agent.is_none());
        assert!(receipt.verify(&public_key).is_ok());
    }

    #[test]
    fn test_receipt_deterministic() {
        // Receipt ID is the same, so signature should be deterministic
        let (private_key, public_key) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        // Note: timestamps will differ slightly, so signatures won't match
        // This test just verifies both signatures are valid
        let receipt1 = DownloadReceipt::create(
            receipt_id.clone(),
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            None,
            None,
        )
        .unwrap();

        let receipt2 = DownloadReceipt::create(
            receipt_id,
            "cust-123".to_string(),
            "a".repeat(64),
            "1.0.0".to_string(),
            &private_key,
            None,
            None,
        )
        .unwrap();

        // Both should be verifiable
        assert!(receipt1.verify(&public_key).is_ok());
        assert!(receipt2.verify(&public_key).is_ok());
    }

    #[test]
    fn test_receipt_display() {
        let (private_key, _) = generate_test_keypair();
        let receipt_id = Uuid::new_v4().to_string();

        let receipt = DownloadReceipt::create(
            receipt_id.clone(),
            "cust-123".to_string(),
            "a".repeat(64),
            "2.5.1".to_string(),
            &private_key,
            None,
            None,
        )
        .unwrap();

        let display_str = format!("{}", receipt);
        assert!(display_str.contains("cust-123"));
        assert!(display_str.contains("2.5.1"));
    }
}
