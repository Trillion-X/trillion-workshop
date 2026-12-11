// crates/entitlement/src/codec.rs

use crate::error::{EntitlementError, Result};
use aes_gcm::{aead::Aead, Aes256Gcm, Key, KeyInit, Nonce};
use rand::Rng;

/// The generative primitive for payload codecs.
///
/// L069: One interface, N codecs. Adding aes-gcm-512, chacha20, or any future codec
/// means implementing one trait, zero changes elsewhere.
pub trait PayloadCodec: Send + Sync {
    /// Encode (and optionally encrypt) the payload.
    ///
    /// # Arguments
    /// * `plaintext` - The original data to encode
    /// * `key` - Optional encryption key (None for plaintext codec)
    ///
    /// # Returns
    /// Encoded/encrypted payload, or error
    fn encode(&self, plaintext: &[u8], key: Option<&[u8]>) -> Result<Vec<u8>>;

    /// Decode (and optionally decrypt) the payload.
    ///
    /// # Arguments
    /// * `ciphertext` - The encoded/encrypted data to decode
    /// * `key` - Optional decryption key (None for plaintext codec)
    ///
    /// # Returns
    /// Decoded/decrypted plaintext, or error
    fn decode(&self, ciphertext: &[u8], key: Option<&[u8]>) -> Result<Vec<u8>>;

    /// Codec name as stored in manifest.
    fn name(&self) -> &'static str;
}

/// Plaintext codec — pass-through, no encryption.
///
/// Used for non-sensitive artifacts or when encryption is handled separately.
#[derive(Debug, Clone)]
pub struct PlaintextCodec;

impl PayloadCodec for PlaintextCodec {
    fn encode(&self, plaintext: &[u8], _key: Option<&[u8]>) -> Result<Vec<u8>> {
        Ok(plaintext.to_vec())
    }

    fn decode(&self, ciphertext: &[u8], _key: Option<&[u8]>) -> Result<Vec<u8>> {
        Ok(ciphertext.to_vec())
    }

    fn name(&self) -> &'static str {
        "plaintext"
    }
}

/// AES-256-GCM codec — authenticated encryption.
///
/// Uses AES-256 in GCM mode for authenticated encryption.
/// The key must be exactly 32 bytes.
/// Nonce is randomly generated per encryption (stored in output).
/// Format: [nonce (12 bytes) | ciphertext | tag (16 bytes)]
#[derive(Debug, Clone)]
pub struct AesGcm256Codec;

impl AesGcm256Codec {
    /// Standard nonce size for GCM: 12 bytes
    const NONCE_SIZE: usize = 12;
}

impl PayloadCodec for AesGcm256Codec {
    fn encode(&self, plaintext: &[u8], key: Option<&[u8]>) -> Result<Vec<u8>> {
        let key_bytes =
            key.ok_or_else(|| EntitlementError::decryption_failed("AES-GCM codec requires a key"))?;

        if key_bytes.len() != 32 {
            return Err(EntitlementError::decryption_failed(
                "AES-256 key must be exactly 32 bytes",
            ));
        }

        // Generate random nonce
        let mut nonce_bytes = [0u8; Self::NONCE_SIZE];
        rand::rng().fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);

        // Create cipher
        let key_obj = Key::<Aes256Gcm>::from_slice(key_bytes);
        let cipher = Aes256Gcm::new(key_obj);

        // Encrypt
        let ciphertext = cipher
            .encrypt(nonce, plaintext)
            .map_err(|_| EntitlementError::decryption_failed("Encryption failed"))?;

        // Format: [nonce (12 bytes) | ciphertext + tag (variable)]
        let mut output = Vec::with_capacity(Self::NONCE_SIZE + ciphertext.len());
        output.extend_from_slice(&nonce_bytes);
        output.extend_from_slice(&ciphertext);

        Ok(output)
    }

    fn decode(&self, encoded: &[u8], key: Option<&[u8]>) -> Result<Vec<u8>> {
        let key_bytes =
            key.ok_or_else(|| EntitlementError::decryption_failed("AES-GCM codec requires a key"))?;

        if key_bytes.len() != 32 {
            return Err(EntitlementError::decryption_failed(
                "AES-256 key must be exactly 32 bytes",
            ));
        }

        if encoded.len() < Self::NONCE_SIZE + 16 {
            return Err(EntitlementError::decryption_failed(
                "Encoded data too short",
            ));
        }

        // Extract nonce
        let (nonce_bytes, ciphertext) = encoded.split_at(Self::NONCE_SIZE);
        let nonce = Nonce::from_slice(nonce_bytes);

        // Create cipher
        let key_obj = Key::<Aes256Gcm>::from_slice(key_bytes);
        let cipher = Aes256Gcm::new(key_obj);

        // Decrypt
        let plaintext = cipher.decrypt(nonce, ciphertext).map_err(|_| {
            EntitlementError::decryption_failed("Decryption failed or tag verification failed")
        })?;

        Ok(plaintext)
    }

    fn name(&self) -> &'static str {
        "aes-gcm-256"
    }
}

/// Helper to select codec by name.
pub fn codec_for_name(name: &str) -> Result<Box<dyn PayloadCodec>> {
    match name {
        "plaintext" => Ok(Box::new(PlaintextCodec)),
        "aes-gcm-256" => Ok(Box::new(AesGcm256Codec)),
        other => Err(EntitlementError::decryption_failed(format!(
            "Unknown codec: {}",
            other
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_plaintext_codec_encode_decode() {
        let codec = PlaintextCodec;
        let data = b"hello world";

        let encoded = codec.encode(data, None).unwrap();
        assert_eq!(encoded, data);

        let decoded = codec.decode(&encoded, None).unwrap();
        assert_eq!(decoded, data);
    }

    #[test]
    fn test_plaintext_codec_large_data() {
        let codec = PlaintextCodec;
        let data = vec![0u8; 1_000_000];

        let encoded = codec.encode(&data, None).unwrap();
        assert_eq!(encoded.len(), data.len());

        let decoded = codec.decode(&encoded, None).unwrap();
        assert_eq!(decoded, data);
    }

    #[test]
    fn test_plaintext_codec_name() {
        let codec = PlaintextCodec;
        assert_eq!(codec.name(), "plaintext");
    }

    #[test]
    fn test_aesgcm256_codec_encode_decode() {
        let codec = AesGcm256Codec;
        let key = [42u8; 32];
        let data = b"secret message";

        let encoded = codec.encode(data, Some(&key)).unwrap();

        // Encoded should be larger than plaintext (nonce + tag overhead)
        assert!(encoded.len() > data.len());

        let decoded = codec.decode(&encoded, Some(&key)).unwrap();
        assert_eq!(decoded, data);
    }

    #[test]
    fn test_aesgcm256_codec_different_keys_fail() {
        let codec = AesGcm256Codec;
        let key1 = [42u8; 32];
        let key2 = [99u8; 32];
        let data = b"secret message";

        let encoded = codec.encode(data, Some(&key1)).unwrap();

        let result = codec.decode(&encoded, Some(&key2));
        assert!(result.is_err());
        assert_eq!(
            result.unwrap_err().code,
            crate::error::EntitlementErrorCode::DecryptionFailed
        );
    }

    #[test]
    fn test_aesgcm256_codec_no_key_fails() {
        let codec = AesGcm256Codec;
        let data = b"secret";

        let result = codec.encode(data, None);
        assert!(result.is_err());
    }

    #[test]
    fn test_aesgcm256_codec_wrong_key_size() {
        let codec = AesGcm256Codec;
        let short_key = [42u8; 16];
        let data = b"secret";

        let result = codec.encode(data, Some(&short_key));
        assert!(result.is_err());
    }

    #[test]
    fn test_aesgcm256_codec_decode_wrong_key_size() {
        let codec = AesGcm256Codec;
        let key = [42u8; 32];
        let data = b"secret";
        let encoded = codec.encode(data, Some(&key)).unwrap();

        let short_key = [99u8; 16];
        let result = codec.decode(&encoded, Some(&short_key));
        assert!(result.is_err());
    }

    #[test]
    fn test_aesgcm256_codec_tampered_ciphertext() {
        let codec = AesGcm256Codec;
        let key = [42u8; 32];
        let data = b"secret message";

        let mut encoded = codec.encode(data, Some(&key)).unwrap();

        // Flip a bit in the ciphertext (not the nonce)
        if encoded.len() > AesGcm256Codec::NONCE_SIZE {
            encoded[AesGcm256Codec::NONCE_SIZE] ^= 0x01;
        }

        let result = codec.decode(&encoded, Some(&key));
        assert!(result.is_err());
    }

    #[test]
    fn test_aesgcm256_codec_tampered_nonce() {
        let codec = AesGcm256Codec;
        let key = [42u8; 32];
        let data = b"secret message";

        let mut encoded = codec.encode(data, Some(&key)).unwrap();

        // Flip a bit in the nonce
        encoded[0] ^= 0x01;

        let result = codec.decode(&encoded, Some(&key));
        assert!(result.is_err());
    }

    #[test]
    fn test_aesgcm256_codec_name() {
        let codec = AesGcm256Codec;
        assert_eq!(codec.name(), "aes-gcm-256");
    }

    #[test]
    fn test_aesgcm256_codec_nondeterministic() {
        // Each encryption produces different output due to random nonce
        let codec = AesGcm256Codec;
        let key = [42u8; 32];
        let data = b"same data";

        let enc1 = codec.encode(data, Some(&key)).unwrap();
        let enc2 = codec.encode(data, Some(&key)).unwrap();

        // Ciphertexts should be different (different nonces)
        assert_ne!(enc1, enc2);

        // But both should decrypt to same plaintext
        let dec1 = codec.decode(&enc1, Some(&key)).unwrap();
        let dec2 = codec.decode(&enc2, Some(&key)).unwrap();
        assert_eq!(dec1, dec2);
        assert_eq!(dec1, data);
    }

    #[test]
    fn test_aesgcm256_codec_large_data() {
        let codec = AesGcm256Codec;
        let key = [42u8; 32];
        let data = vec![123u8; 10_000_000];

        let encoded = codec.encode(&data, Some(&key)).unwrap();
        let decoded = codec.decode(&encoded, Some(&key)).unwrap();

        assert_eq!(decoded, data);
    }

    #[test]
    fn test_codec_for_name_plaintext() {
        let codec = codec_for_name("plaintext").unwrap();
        assert_eq!(codec.name(), "plaintext");
    }

    #[test]
    fn test_codec_for_name_aesgcm() {
        let codec = codec_for_name("aes-gcm-256").unwrap();
        assert_eq!(codec.name(), "aes-gcm-256");
    }

    #[test]
    fn test_codec_for_name_unknown() {
        let result = codec_for_name("unknown-codec");
        assert!(result.is_err());
    }

    #[test]
    fn test_codec_trait_object_send_sync() {
        fn check_send_sync<T: Send + Sync>() {}

        check_send_sync::<PlaintextCodec>();
        check_send_sync::<AesGcm256Codec>();
    }
}
