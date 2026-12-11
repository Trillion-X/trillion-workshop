// crates/entitlement/tests/signing_test.rs

use entitlement::{EntitlementErrorCode, Signing};
use rand::Rng;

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
fn test_sign_manifest_and_verify() {
    let manifest_json = r#"{"schema_version":"1.0.0","artifact":{"name":"test","version":"1.0.0","hash_algorithm":"multihash","hash":"1f:aaaa","payload_codec":"plaintext","size_bytes":1000},"customer":{"id":"c1","organization":"org","watermark_id":"w1"},"license":{"grant_id":"grant-test","resource_id":"resource-test","issued_at":"2025-01-01T00:00:00Z","expires_at":"2026-01-01T00:00:00Z","capabilities":["test"],"delivery_mode":"vault"},"publisher":{"public_key":"bbbb","signed_at":"2025-01-01T00:00:00Z"}}"#;

    let (private_key, public_key) = generate_test_keypair();

    // Sign the manifest
    let signature = Signing::sign(manifest_json.as_bytes(), &private_key).unwrap();

    // Verify signature
    assert!(Signing::verify(manifest_json.as_bytes(), &signature, &public_key).is_ok());
}

#[test]
fn test_sign_receipt_and_verify() {
    let receipt_json = r#"{"receipt_id":"r1","customer_id":"c1","artifact_hash":"1f:aaaa","artifact_version":"1.0.0","downloaded_at":"2025-01-01T00:00:00Z","ip_address":"192.168.1.1","user_agent":"test","receipt_sig":"cccc"}"#;

    let (private_key, public_key) = generate_test_keypair();

    let signature = Signing::sign(receipt_json.as_bytes(), &private_key).unwrap();
    assert!(Signing::verify(receipt_json.as_bytes(), &signature, &public_key).is_ok());
}

#[test]
fn test_tamper_detection_modified_message() {
    let original = b"important data";
    let tampered = b"tampered data";

    let (private_key, public_key) = generate_test_keypair();
    let signature = Signing::sign(original, &private_key).unwrap();

    let result = Signing::verify(tampered, &signature, &public_key);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::SignatureInvalid
    );
}

#[test]
fn test_tamper_detection_modified_signature() {
    let message = b"important data";

    let (private_key, public_key) = generate_test_keypair();
    let mut signature = Signing::sign(message, &private_key).unwrap();

    // Flip a bit in the signature
    let chars: Vec<char> = signature.chars().collect();
    if chars[0] == 'a' {
        signature = 'b'.to_string() + &signature[1..];
    } else {
        signature = 'a'.to_string() + &signature[1..];
    }

    let result = Signing::verify(message, &signature, &public_key);
    assert!(result.is_err());
}

#[test]
fn test_tamper_detection_wrong_key() {
    let message = b"important data";

    let (private_key1, _) = generate_test_keypair();
    let (_, public_key2) = generate_test_keypair();

    let signature = Signing::sign(message, &private_key1).unwrap();

    let result = Signing::verify(message, &signature, &public_key2);
    assert!(result.is_err());
}

#[test]
fn test_public_key_derivation() {
    let (private_key, expected_public_key) = generate_test_keypair();

    let derived_public_key = Signing::public_key_from_private(&private_key).unwrap();

    assert_eq!(derived_public_key, expected_public_key);
}

#[test]
fn test_signature_is_deterministic() {
    let message = b"deterministic test";
    let (private_key, _) = generate_test_keypair();

    let sig1 = Signing::sign(message, &private_key).unwrap();
    let sig2 = Signing::sign(message, &private_key).unwrap();

    assert_eq!(sig1, sig2);
}

#[test]
fn test_empty_message_signing() {
    let message = b"";
    let (private_key, public_key) = generate_test_keypair();

    let signature = Signing::sign(message, &private_key).unwrap();
    assert!(Signing::verify(message, &signature, &public_key).is_ok());
}

#[test]
fn test_large_message_signing() {
    let message = vec![42u8; 10_000_000];
    let (private_key, public_key) = generate_test_keypair();

    let signature = Signing::sign(&message, &private_key).unwrap();
    assert!(Signing::verify(&message, &signature, &public_key).is_ok());
}
