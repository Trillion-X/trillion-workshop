// crates/entitlement/src/hashing.rs

use crate::error::{EntitlementError, Result};
use bitfield_crypto::Multihash;

/// Content-identity computation and verification.
///
/// All hashes in the entitlement system are self-describing multihashes in
/// code-hex form (Blake3 today, spelled `1f:<hex>`), minted through the one
/// identity owner: `bitfield_crypto::Multihash::hash`. The algorithm choice
/// lives there and nowhere else.
pub struct Hash;

impl Hash {
    /// Compute the content identity of arbitrary data.
    ///
    /// # Arguments
    /// * `data` - The data to hash
    ///
    /// # Returns
    /// Multihash code-hex string (e.g. `1f:<64 hex chars>` for Blake3)
    pub fn compute(data: &[u8]) -> String {
        Multihash::hash(data).to_code_hex()
    }

    /// Compute the content identity of a string.
    ///
    /// Equivalent to `compute(data.as_bytes())`.
    pub fn compute_string(data: &str) -> String {
        Self::compute(data.as_bytes())
    }

    /// Verify that data matches the expected identity.
    ///
    /// # Arguments
    /// * `data` - The data to verify
    /// * `expected_hash` - The expected identity (multihash code-hex)
    ///
    /// # Returns
    /// `Ok(())` if the identity matches, `Err` with remediation hint if not
    pub fn verify(data: &[u8], expected_hash: &str) -> Result<()> {
        let actual_hash = Self::compute(data);
        if actual_hash == expected_hash {
            Ok(())
        } else {
            Err(EntitlementError::artifact_tampered(format!(
                "Expected {}, got {}",
                expected_hash, actual_hash
            )))
        }
    }

    /// Verify that string data matches the expected identity.
    ///
    /// Equivalent to `verify(data.as_bytes(), expected_hash)`.
    pub fn verify_string(data: &str, expected_hash: &str) -> Result<()> {
        Self::verify(data.as_bytes(), expected_hash)
    }

    /// Check if a hash is a valid multihash code-hex string.
    pub fn is_valid_format(hash: &str) -> bool {
        Multihash::from_code_hex(hash).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_hash_compute_bytes() {
        let data = b"hello world";
        let hash = Hash::compute(data);

        assert_eq!(hash, Multihash::hash(data).to_code_hex());
        assert!(hash.starts_with("1f:"));
    }

    #[test]
    fn test_hash_compute_string() {
        let data = "hello world";
        let hash = Hash::compute_string(data);

        assert_eq!(hash, Hash::compute(data.as_bytes()));
    }

    #[test]
    fn test_hash_empty_data() {
        let hash = Hash::compute(b"");

        assert_eq!(hash, Multihash::hash(b"").to_code_hex());
        assert!(Hash::is_valid_format(&hash));
    }

    #[test]
    fn test_hash_verify_success() {
        let data = b"test data";
        let hash = Hash::compute(data);

        assert!(Hash::verify(data, &hash).is_ok());
    }

    #[test]
    fn test_hash_verify_failure_modified_data() {
        let original = b"test data";
        let modified = b"test data modified";
        let hash = Hash::compute(original);

        let result = Hash::verify(modified, &hash);
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert_eq!(
            err.code,
            crate::error::EntitlementErrorCode::ArtifactTampered
        );
    }

    #[test]
    fn test_hash_verify_failure_wrong_hash() {
        let data = b"test data";
        let wrong_hash = "1f:0000000000000000000000000000000000000000000000000000000000000000";

        let result = Hash::verify(data, wrong_hash);
        assert!(result.is_err());
    }

    #[test]
    fn test_hash_verify_string() {
        let data = "test string";
        let hash = Hash::compute_string(data);

        assert!(Hash::verify_string(data, &hash).is_ok());
    }

    #[test]
    fn test_hash_is_valid_format_correct() {
        let hash = Hash::compute(b"anything");
        assert!(Hash::is_valid_format(&hash));
    }

    #[test]
    fn test_hash_is_valid_format_bare_hex_rejected() {
        // A bare digest with no algorithm code is not self-describing.
        assert!(!Hash::is_valid_format(
            "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
        ));
    }

    #[test]
    fn test_hash_is_valid_format_empty_digest_rejected() {
        assert!(!Hash::is_valid_format("1f:"));
    }

    #[test]
    fn test_hash_is_valid_format_non_hex() {
        assert!(!Hash::is_valid_format(
            "1f:g94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
        ));
    }

    #[test]
    fn test_hash_deterministic() {
        let data = b"deterministic test";
        let hash1 = Hash::compute(data);
        let hash2 = Hash::compute(data);

        assert_eq!(hash1, hash2);
    }

    #[test]
    fn test_hash_different_data_different_hash() {
        let hash1 = Hash::compute(b"data1");
        let hash2 = Hash::compute(b"data2");

        assert_ne!(hash1, hash2);
    }

    #[test]
    fn test_hash_case_sensitivity() {
        let data = b"test";
        let hash_lower = Hash::compute(data);

        // Our implementation always uses lowercase (code, colon, hex digest)
        assert!(hash_lower
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == ':'));
    }
}
