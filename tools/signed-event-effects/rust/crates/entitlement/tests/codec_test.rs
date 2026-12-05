// crates/entitlement/tests/codec_test.rs

use entitlement::{
    codec_for_name, AesGcm256Codec, EntitlementErrorCode, PayloadCodec, PlaintextCodec,
};

#[test]
fn test_plaintext_codec_roundtrip() {
    let codec = PlaintextCodec;
    let data = b"hello world";

    let encoded = codec.encode(data, None).unwrap();
    let decoded = codec.decode(&encoded, None).unwrap();

    assert_eq!(decoded, data);
}

#[test]
fn test_plaintext_codec_large_data() {
    let codec = PlaintextCodec;
    let data = vec![123u8; 100_000_000]; // 100 MB

    let encoded = codec.encode(&data, None).unwrap();
    assert_eq!(encoded.len(), data.len());

    let decoded = codec.decode(&encoded, None).unwrap();
    assert_eq!(decoded.len(), data.len());
}

#[test]
fn test_plaintext_codec_name() {
    let codec = PlaintextCodec;
    assert_eq!(codec.name(), "plaintext");
}

#[test]
fn test_aesgcm256_codec_roundtrip() {
    let codec = AesGcm256Codec;
    let key = [42u8; 32];
    let data = b"secret message";

    let encoded = codec.encode(data, Some(&key)).unwrap();
    let decoded = codec.decode(&encoded, Some(&key)).unwrap();

    assert_eq!(decoded, data);
}

#[test]
fn test_aesgcm256_codec_large_data() {
    let codec = AesGcm256Codec;
    let key = [42u8; 32];
    let data = vec![123u8; 50_000_000]; // 50 MB

    let encoded = codec.encode(&data, Some(&key)).unwrap();
    let decoded = codec.decode(&encoded, Some(&key)).unwrap();

    assert_eq!(decoded, data);
}

#[test]
fn test_aesgcm256_codec_wrong_key_fails() {
    let codec = AesGcm256Codec;
    let key1 = [42u8; 32];
    let key2 = [99u8; 32];
    let data = b"secret";

    let encoded = codec.encode(data, Some(&key1)).unwrap();

    let result = codec.decode(&encoded, Some(&key2));
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::DecryptionFailed
    );
}

#[test]
fn test_aesgcm256_codec_no_key_encode_fails() {
    let codec = AesGcm256Codec;
    let data = b"secret";

    let result = codec.encode(data, None);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::DecryptionFailed
    );
}

#[test]
fn test_aesgcm256_codec_no_key_decode_fails() {
    let codec = AesGcm256Codec;
    let key = [42u8; 32];
    let data = b"secret";
    let encoded = codec.encode(data, Some(&key)).unwrap();

    let result = codec.decode(&encoded, None);
    assert!(result.is_err());
}

#[test]
fn test_aesgcm256_codec_wrong_key_size_encode() {
    let codec = AesGcm256Codec;
    let short_key = [42u8; 16];
    let data = b"secret";

    let result = codec.encode(data, Some(&short_key));
    assert!(result.is_err());
}

#[test]
fn test_aesgcm256_codec_wrong_key_size_decode() {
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
    if encoded.len() > 12 {
        encoded[12] ^= 0x01;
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

    // Flip a bit in the nonce (first 12 bytes)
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
    let codec = AesGcm256Codec;
    let key = [42u8; 32];
    let data = b"same data";

    let enc1 = codec.encode(data, Some(&key)).unwrap();
    let enc2 = codec.encode(data, Some(&key)).unwrap();

    // Ciphertexts should be different (different nonces)
    assert_ne!(enc1, enc2);

    // But both should decrypt correctly
    let dec1 = codec.decode(&enc1, Some(&key)).unwrap();
    let dec2 = codec.decode(&enc2, Some(&key)).unwrap();
    assert_eq!(dec1, dec2);
    assert_eq!(dec1, data);
}

#[test]
fn test_codec_for_name_plaintext() {
    let codec = codec_for_name("plaintext").unwrap();
    assert_eq!(codec.name(), "plaintext");

    let data = b"test";
    let encoded = codec.encode(data, None).unwrap();
    let decoded = codec.decode(&encoded, None).unwrap();
    assert_eq!(decoded, data);
}

#[test]
fn test_codec_for_name_aesgcm() {
    let codec = codec_for_name("aes-gcm-256").unwrap();
    assert_eq!(codec.name(), "aes-gcm-256");

    let key = [42u8; 32];
    let data = b"secret";
    let encoded = codec.encode(data, Some(&key)).unwrap();
    let decoded = codec.decode(&encoded, Some(&key)).unwrap();
    assert_eq!(decoded, data);
}

#[test]
fn test_codec_for_name_unknown() {
    let result = codec_for_name("unknown");
    assert!(result.is_err());
}

#[test]
fn test_codec_roundtrip_plaintext_medium() {
    let codec = Box::new(PlaintextCodec) as Box<dyn PayloadCodec>;
    let data = b"medium sized test data".repeat(1000);

    let encoded = codec.encode(&data, None).unwrap();
    let decoded = codec.decode(&encoded, None).unwrap();

    assert_eq!(decoded, data);
}

#[test]
fn test_codec_roundtrip_aesgcm_medium() {
    let codec = Box::new(AesGcm256Codec) as Box<dyn PayloadCodec>;
    let key = [42u8; 32];
    let data = b"medium sized test data".repeat(1000);

    let encoded = codec.encode(&data, Some(&key)).unwrap();
    let decoded = codec.decode(&encoded, Some(&key)).unwrap();

    assert_eq!(decoded, data);
}

#[test]
fn test_codec_trait_object_works() {
    let codecs: Vec<Box<dyn PayloadCodec>> =
        vec![Box::new(PlaintextCodec), Box::new(AesGcm256Codec)];

    let key = [42u8; 32];
    let data = b"test";

    for codec in codecs {
        if codec.name() == "plaintext" {
            let encoded = codec.encode(data, None).unwrap();
            let decoded = codec.decode(&encoded, None).unwrap();
            assert_eq!(decoded, data);
        } else if codec.name() == "aes-gcm-256" {
            let encoded = codec.encode(data, Some(&key)).unwrap();
            let decoded = codec.decode(&encoded, Some(&key)).unwrap();
            assert_eq!(decoded, data);
        }
    }
}
