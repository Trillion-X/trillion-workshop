// tests/receipt_test.rs
//
// Integration tests for DownloadReceipt

use entitlement::{DownloadReceipt, EntitlementErrorCode};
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
fn test_receipt_create_and_verify() {
    let (private_key, public_key) = generate_test_keypair();
    let receipt_id = Uuid::new_v4().to_string();

    let receipt = DownloadReceipt::create(
        receipt_id,
        "cust-123".to_string(),
        "a".repeat(64),
        "1.0.0".to_string(),
        &private_key,
        Some("192.168.1.1".to_string()),
        Some("Mozilla/5.0".to_string()),
    )
    .expect("Failed to create receipt");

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
        None,
    )
    .unwrap();

    let result = receipt.verify(&wrong_public_key);
    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().code,
        EntitlementErrorCode::SignatureInvalid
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
fn test_receipt_without_optional_fields() {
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
