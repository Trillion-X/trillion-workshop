// crates/entitlement/src/signing.rs

use crate::error::{EntitlementError, Result};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};

/// Ed25519 digital signature operations.
///
/// All manifests and receipts are signed using Ed25519.
/// This module provides canonical signing and verification functions.
pub struct Signing;

impl Signing {
    /// Sign a message with an Ed25519 private key.
    ///
    /// # Arguments
    /// * `message` - The data to sign
    /// * `private_key_hex` - Private key in hex format (64 characters = 32 bytes)
    ///
    /// # Returns
    /// Signature in hex format (128 characters = 64 bytes), or error
    pub fn sign(message: &[u8], private_key_hex: &str) -> Result<String> {
        let key_bytes = hex::decode(private_key_hex)
            .map_err(|_| EntitlementError::signature_invalid("Invalid private key format"))?;

        if key_bytes.len() != 32 {
            return Err(EntitlementError::signature_invalid(
                "Private key must be 32 bytes",
            ));
        }

        let mut key_array = [0u8; 32];
        key_array.copy_from_slice(&key_bytes);

        let signing_key = SigningKey::from_bytes(&key_array);
        let signature = signing_key.sign(message);

        Ok(hex::encode(signature.to_bytes()))
    }

    /// Verify a signature with an Ed25519 public key.
    ///
    /// # Arguments
    /// * `message` - The original data that was signed
    /// * `signature_hex` - Signature in hex format (128 characters = 64 bytes)
    /// * `public_key_hex` - Public key in hex format (64 characters = 32 bytes)
    ///
    /// # Returns
    /// `Ok(())` if signature is valid, `Err` if invalid or verification fails
    pub fn verify(message: &[u8], signature_hex: &str, public_key_hex: &str) -> Result<()> {
        let signature_bytes = hex::decode(signature_hex)
            .map_err(|_| EntitlementError::signature_invalid("Invalid signature format"))?;

        if signature_bytes.len() != 64 {
            return Err(EntitlementError::signature_invalid(
                "Signature must be 64 bytes",
            ));
        }

        let mut sig_array = [0u8; 64];
        sig_array.copy_from_slice(&signature_bytes);
        let signature = Signature::from_bytes(&sig_array);

        let key_bytes = hex::decode(public_key_hex)
            .map_err(|_| EntitlementError::signature_invalid("Invalid public key format"))?;

        if key_bytes.len() != 32 {
            return Err(EntitlementError::signature_invalid(
                "Public key must be 32 bytes",
            ));
        }

        let mut key_array = [0u8; 32];
        key_array.copy_from_slice(&key_bytes);

        let verifying_key = VerifyingKey::from_bytes(&key_array)
            .map_err(|_| EntitlementError::signature_invalid("Invalid public key"))?;

        verifying_key
            .verify_strict(message, &signature)
            .map_err(|_| EntitlementError::signature_invalid("Signature verification failed"))?;

        Ok(())
    }

    /// Derive a public key from a private key.
    ///
    /// # Arguments
    /// * `private_key_hex` - Private key in hex format (64 characters = 32 bytes)
    ///
    /// # Returns
    /// Public key in hex format (64 characters = 32 bytes), or error
    pub fn public_key_from_private(private_key_hex: &str) -> Result<String> {
        let key_bytes = hex::decode(private_key_hex)
            .map_err(|_| EntitlementError::signature_invalid("Invalid private key format"))?;

        if key_bytes.len() != 32 {
            return Err(EntitlementError::signature_invalid(
                "Private key must be 32 bytes",
            ));
        }

        let mut key_array = [0u8; 32];
        key_array.copy_from_slice(&key_bytes);

        let signing_key = SigningKey::from_bytes(&key_array);
        let verifying_key = signing_key.verifying_key();

        Ok(hex::encode(verifying_key.to_bytes()))
    }

    /// Check if a public key is valid format (64 hex characters).
    pub fn is_valid_public_key_format(public_key_hex: &str) -> bool {
        public_key_hex.len() == 64 && public_key_hex.chars().all(|c| c.is_ascii_hexdigit())
    }

    /// Check if a signature is valid format (128 hex characters).
    pub fn is_valid_signature_format(signature_hex: &str) -> bool {
        signature_hex.len() == 128 && signature_hex.chars().all(|c| c.is_ascii_hexdigit())
    }

    /// Check if a private key is valid format (64 hex characters).
    pub fn is_valid_private_key_format(private_key_hex: &str) -> bool {
        private_key_hex.len() == 64 && private_key_hex.chars().all(|c| c.is_ascii_hexdigit())
    }
}

/// A single signing key with metadata for rotation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyEntry {
    /// Unique identifier for this key (e.g., "k_2026_02_main")
    pub key_id: String,
    /// Ed25519 public key (hex-encoded, 64 characters = 32 bytes)
    pub public_key_hex: String,
    /// ISO 8601 timestamp when this key became valid
    pub valid_from: String,
    /// ISO 8601 timestamp when this key expires (None = no expiry)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_until: Option<String>,
    /// Whether this key is the current primary signing key
    pub is_primary: bool,
}

/// A ring of signing keys supporting rotation with overlap.
///
/// During rotation, both old and new keys are valid simultaneously.
/// The overlap period allows existing signed artifacts to remain verifiable
/// while new artifacts are signed with the new key.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyRing {
    /// All keys in the ring, ordered by valid_from (newest first)
    pub keys: Vec<KeyEntry>,
}

impl KeyRing {
    /// Create a new KeyRing with a single primary key.
    pub fn new(key_id: String, public_key_hex: String, valid_from: String) -> Self {
        Self {
            keys: vec![KeyEntry {
                key_id,
                public_key_hex,
                valid_from,
                valid_until: None,
                is_primary: true,
            }],
        }
    }

    /// Add a rotated key. The previous primary key gets a valid_until timestamp.
    ///
    /// # Arguments
    /// * `key_id` - Unique ID for the new key
    /// * `public_key_hex` - New Ed25519 public key
    /// * `valid_from` - When the new key becomes valid
    /// * `overlap_until` - When the OLD key stops being valid (overlap period end)
    pub fn rotate(
        &mut self,
        key_id: String,
        public_key_hex: String,
        valid_from: String,
        overlap_until: String,
    ) {
        // Demote current primary
        for key in &mut self.keys {
            if key.is_primary {
                key.is_primary = false;
                key.valid_until = Some(overlap_until.clone());
            }
        }
        // Add new primary
        self.keys.insert(
            0,
            KeyEntry {
                key_id,
                public_key_hex,
                valid_from,
                valid_until: None,
                is_primary: true,
            },
        );
    }

    /// Get the current primary key.
    pub fn primary(&self) -> Option<&KeyEntry> {
        self.keys.iter().find(|k| k.is_primary)
    }

    /// Get a key by its ID.
    pub fn get_by_id(&self, key_id: &str) -> Option<&KeyEntry> {
        self.keys.iter().find(|k| k.key_id == key_id)
    }

    /// Get all currently valid keys (valid_from <= now, valid_until is None or > now).
    pub fn valid_keys(&self, now: &str) -> Vec<&KeyEntry> {
        self.keys
            .iter()
            .filter(|k| {
                // key.valid_from <= now
                let from_ok = k.valid_from.as_str() <= now;
                // key.valid_until is None OR > now
                let until_ok = match &k.valid_until {
                    None => true,
                    Some(until) => until.as_str() > now,
                };
                from_ok && until_ok
            })
            .collect()
    }

    /// Verify a signature against any valid key in the ring.
    ///
    /// If `issuer_key_id` is provided, only that specific key is tried.
    /// If `issuer_key_id` is None, all currently valid keys are tried in order.
    ///
    /// Returns Ok(key_id) on success (which key verified), or Err if none match.
    pub fn verify(
        &self,
        message: &[u8],
        signature_hex: &str,
        issuer_key_id: Option<&str>,
        now: &str,
    ) -> crate::error::Result<String> {
        if let Some(kid) = issuer_key_id {
            // Targeted verification: only try the specified key
            let key = self.get_by_id(kid).ok_or_else(|| {
                crate::error::EntitlementError::signature_invalid(format!(
                    "Unknown issuer_key_id: {}",
                    kid
                ))
            })?;
            Signing::verify(message, signature_hex, &key.public_key_hex)?;
            Ok(key.key_id.clone())
        } else {
            // Try all valid keys
            let valid = self.valid_keys(now);
            if valid.is_empty() {
                return Err(crate::error::EntitlementError::signature_invalid(
                    "No valid keys in key ring",
                ));
            }
            for key in &valid {
                if Signing::verify(message, signature_hex, &key.public_key_hex).is_ok() {
                    return Ok(key.key_id.clone());
                }
            }
            Err(crate::error::EntitlementError::signature_invalid(
                "Signature does not match any valid key in the ring",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::Rng;

    fn generate_test_keypair() -> (String, String) {
        let mut seed = [0u8; 32];
        rand::rng().fill_bytes(&mut seed);

        let signing_key = SigningKey::from_bytes(&seed);
        let verifying_key = signing_key.verifying_key();

        let private_key_hex = hex::encode(seed);
        let public_key_hex = hex::encode(verifying_key.to_bytes());

        (private_key_hex, public_key_hex)
    }

    #[test]
    fn test_sign_and_verify() {
        let message = b"test message";
        let (private_key, public_key) = generate_test_keypair();

        let signature = Signing::sign(message, &private_key).unwrap();

        assert!(Signing::verify(message, &signature, &public_key).is_ok());
    }

    #[test]
    fn test_verify_with_wrong_message() {
        let message1 = b"test message 1";
        let message2 = b"test message 2";
        let (private_key, public_key) = generate_test_keypair();

        let signature = Signing::sign(message1, &private_key).unwrap();

        let result = Signing::verify(message2, &signature, &public_key);
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::SignatureInvalid
        );
    }

    #[test]
    fn test_verify_with_wrong_key() {
        let message = b"test message";
        let (private_key, _) = generate_test_keypair();
        let (_, wrong_public_key) = generate_test_keypair();

        let signature = Signing::sign(message, &private_key).unwrap();

        let result = Signing::verify(message, &signature, &wrong_public_key);
        assert!(result.is_err());
    }

    #[test]
    fn test_verify_with_tampered_signature() {
        let message = b"test message";
        let (private_key, public_key) = generate_test_keypair();

        let mut signature = Signing::sign(message, &private_key).unwrap();
        // Flip a bit in the signature
        if let Some(c) = signature.chars().next() {
            signature = if c == 'a' { 'b' } else { 'a' }.to_string() + &signature[1..];
        }

        let result = Signing::verify(message, &signature, &public_key);
        assert!(result.is_err());
    }

    #[test]
    fn test_public_key_from_private() {
        let (private_key, expected_public_key) = generate_test_keypair();

        let derived_public_key = Signing::public_key_from_private(&private_key).unwrap();

        assert_eq!(derived_public_key, expected_public_key);
    }

    #[test]
    fn test_invalid_private_key_format() {
        let result = Signing::sign(b"test", "invalid");
        assert!(result.is_err());
    }

    #[test]
    fn test_invalid_private_key_length() {
        let short_key = "00".repeat(16); // 32 hex chars = 16 bytes
        let result = Signing::sign(b"test", &short_key);
        assert!(result.is_err());
    }

    #[test]
    fn test_invalid_public_key_format() {
        let (private_key, _) = generate_test_keypair();
        let signature = Signing::sign(b"test", &private_key).unwrap();

        let result = Signing::verify(b"test", &signature, "invalid");
        assert!(result.is_err());
    }

    #[test]
    fn test_invalid_signature_format() {
        let (_, public_key) = generate_test_keypair();

        let result = Signing::verify(b"test", "invalid", &public_key);
        assert!(result.is_err());
    }

    #[test]
    fn test_deterministic_signing() {
        // Note: Ed25519 signatures are deterministic
        let message = b"deterministic test";
        let (private_key, public_key) = generate_test_keypair();

        let sig1 = Signing::sign(message, &private_key).unwrap();
        let sig2 = Signing::sign(message, &private_key).unwrap();

        assert_eq!(sig1, sig2);
        assert!(Signing::verify(message, &sig1, &public_key).is_ok());
    }

    #[test]
    fn test_is_valid_public_key_format_correct() {
        let (_, public_key) = generate_test_keypair();
        assert!(Signing::is_valid_public_key_format(&public_key));
    }

    #[test]
    fn test_is_valid_public_key_format_wrong_length() {
        assert!(!Signing::is_valid_public_key_format("ab"));
    }

    #[test]
    fn test_is_valid_public_key_format_non_hex() {
        let invalid_key = "g".repeat(64);
        assert!(!Signing::is_valid_public_key_format(&invalid_key));
    }

    #[test]
    fn test_is_valid_signature_format_correct() {
        let (private_key, _) = generate_test_keypair();
        let signature = Signing::sign(b"test", &private_key).unwrap();

        assert!(Signing::is_valid_signature_format(&signature));
    }

    #[test]
    fn test_is_valid_signature_format_wrong_length() {
        assert!(!Signing::is_valid_signature_format("ab"));
    }

    #[test]
    fn test_is_valid_private_key_format_correct() {
        let (private_key, _) = generate_test_keypair();
        assert!(Signing::is_valid_private_key_format(&private_key));
    }

    // === KeyRing tests ===

    #[test]
    fn test_keyring_new_single_key() {
        let ring = KeyRing::new(
            "k_001".to_string(),
            generate_test_keypair().1,
            "2026-01-01T00:00:00Z".to_string(),
        );
        assert_eq!(ring.keys.len(), 1);
        assert!(ring.primary().unwrap().is_primary);
        assert_eq!(ring.primary().unwrap().key_id, "k_001");
    }

    #[test]
    fn test_keyring_rotate_demotes_old_primary() {
        let (_, pk1) = generate_test_keypair();
        let (_, pk2) = generate_test_keypair();

        let mut ring = KeyRing::new("k_001".to_string(), pk1, "2026-01-01T00:00:00Z".to_string());
        ring.rotate(
            "k_002".to_string(),
            pk2,
            "2026-02-01T00:00:00Z".to_string(),
            "2026-03-01T00:00:00Z".to_string(), // old key valid for 1 month overlap
        );

        assert_eq!(ring.keys.len(), 2);
        assert_eq!(ring.primary().unwrap().key_id, "k_002");

        let old = ring.get_by_id("k_001").unwrap();
        assert!(!old.is_primary);
        assert_eq!(old.valid_until, Some("2026-03-01T00:00:00Z".to_string()));
    }

    #[test]
    fn test_keyring_valid_keys_during_overlap() {
        let (_, pk1) = generate_test_keypair();
        let (_, pk2) = generate_test_keypair();

        let mut ring = KeyRing::new("k_001".to_string(), pk1, "2026-01-01T00:00:00Z".to_string());
        ring.rotate(
            "k_002".to_string(),
            pk2,
            "2026-02-01T00:00:00Z".to_string(),
            "2026-04-01T00:00:00Z".to_string(),
        );

        // During overlap: both keys valid
        let valid = ring.valid_keys("2026-03-01T00:00:00Z");
        assert_eq!(valid.len(), 2);

        // After overlap: only new key valid
        let valid = ring.valid_keys("2026-05-01T00:00:00Z");
        assert_eq!(valid.len(), 1);
        assert_eq!(valid[0].key_id, "k_002");
    }

    #[test]
    fn test_keyring_verify_with_issuer_key_id() {
        let (sk, pk) = generate_test_keypair();
        let ring = KeyRing::new("k_001".to_string(), pk, "2026-01-01T00:00:00Z".to_string());

        let message = b"test message";
        let sig = Signing::sign(message, &sk).unwrap();

        let result = ring.verify(message, &sig, Some("k_001"), "2026-02-01T00:00:00Z");
        assert!(result.is_ok());
        assert_eq!(result.unwrap(), "k_001");
    }

    #[test]
    fn test_keyring_verify_wrong_issuer_key_id() {
        let (sk, pk) = generate_test_keypair();
        let ring = KeyRing::new("k_001".to_string(), pk, "2026-01-01T00:00:00Z".to_string());

        let message = b"test message";
        let sig = Signing::sign(message, &sk).unwrap();

        let result = ring.verify(message, &sig, Some("k_999"), "2026-02-01T00:00:00Z");
        assert!(result.is_err());
    }

    #[test]
    fn test_keyring_verify_without_issuer_tries_all() {
        let (sk1, pk1) = generate_test_keypair();
        let (_, pk2) = generate_test_keypair();

        let mut ring = KeyRing::new("k_001".to_string(), pk1, "2026-01-01T00:00:00Z".to_string());
        ring.rotate(
            "k_002".to_string(),
            pk2,
            "2026-02-01T00:00:00Z".to_string(),
            "2026-04-01T00:00:00Z".to_string(),
        );

        // Sign with old key
        let message = b"old signed message";
        let sig = Signing::sign(message, &sk1).unwrap();

        // Verify without specifying key_id — should find k_001
        let result = ring.verify(message, &sig, None, "2026-03-01T00:00:00Z");
        assert!(result.is_ok());
        assert_eq!(result.unwrap(), "k_001");
    }

    #[test]
    fn test_keyring_verify_after_overlap_old_key_fails() {
        let (sk1, pk1) = generate_test_keypair();
        let (_, pk2) = generate_test_keypair();

        let mut ring = KeyRing::new("k_001".to_string(), pk1, "2026-01-01T00:00:00Z".to_string());
        ring.rotate(
            "k_002".to_string(),
            pk2,
            "2026-02-01T00:00:00Z".to_string(),
            "2026-03-01T00:00:00Z".to_string(),
        );

        // Sign with old key
        let message = b"old signed message";
        let sig = Signing::sign(message, &sk1).unwrap();

        // After overlap: old key expired, verification fails
        let result = ring.verify(message, &sig, None, "2026-04-01T00:00:00Z");
        assert!(result.is_err());
    }

    #[test]
    fn test_keyring_verify_no_valid_keys() {
        let ring = KeyRing { keys: vec![] };
        let result = ring.verify(b"msg", "sig", None, "2026-01-01T00:00:00Z");
        assert!(result.is_err());
    }

    #[test]
    fn test_keyring_serialize_deserialize() {
        let (_, pk) = generate_test_keypair();
        let ring = KeyRing::new("k_001".to_string(), pk, "2026-01-01T00:00:00Z".to_string());

        let json = serde_json::to_string(&ring).unwrap();
        let deserialized: KeyRing = serde_json::from_str(&json).unwrap();

        assert_eq!(deserialized.keys.len(), 1);
        assert_eq!(deserialized.keys[0].key_id, "k_001");
    }

    #[test]
    fn test_keyring_get_by_id() {
        let (_, pk) = generate_test_keypair();
        let ring = KeyRing::new("k_001".to_string(), pk, "2026-01-01T00:00:00Z".to_string());

        assert!(ring.get_by_id("k_001").is_some());
        assert!(ring.get_by_id("k_999").is_none());
    }
}
