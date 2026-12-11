// crates/entitlement/tests/error_test.rs

use entitlement::{EntitlementError, EntitlementErrorCode};

#[test]
fn test_error_license_missing_code() {
    let err = EntitlementError::missing_license("Bundle incomplete");
    assert_eq!(err.code, EntitlementErrorCode::LicenseMissing);
    assert_eq!(err.code.as_str(), "ENTITLEMENT_MISSING");
}

#[test]
fn test_error_signature_invalid_code() {
    let err = EntitlementError::signature_invalid("Key mismatch");
    assert_eq!(err.code, EntitlementErrorCode::SignatureInvalid);
    assert_eq!(err.code.as_str(), "ENTITLEMENT_SIGNATURE_INVALID");
}

#[test]
fn test_error_artifact_tampered_code() {
    let err = EntitlementError::artifact_tampered("SHA-256 mismatch");
    assert_eq!(err.code, EntitlementErrorCode::ArtifactTampered);
    assert_eq!(err.code.as_str(), "ENTITLEMENT_ARTIFACT_TAMPERED");
}

#[test]
fn test_error_license_expired_code() {
    let err = EntitlementError::license_expired("2025-01-01");
    assert_eq!(err.code, EntitlementErrorCode::LicenseExpired);
    assert_eq!(err.code.as_str(), "ENTITLEMENT_EXPIRED");
}

#[test]
fn test_error_decryption_failed_code() {
    let err = EntitlementError::decryption_failed("Invalid nonce");
    assert_eq!(err.code, EntitlementErrorCode::DecryptionFailed);
    assert_eq!(err.code.as_str(), "ENTITLEMENT_DECRYPTION_FAILED");
}

#[test]
fn test_error_capability_denied_code() {
    let err = EntitlementError::capability_denied("governance", "Limited edition");
    assert_eq!(err.code, EntitlementErrorCode::CapabilityDenied);
    assert_eq!(err.code.as_str(), "ENTITLEMENT_CAPABILITY_DENIED");
}

#[test]
fn test_error_message_is_set() {
    let err = EntitlementError::missing_license("test hint");
    assert!(!err.message.is_empty());
    assert!(err.message.contains("not found"));
}

#[test]
fn test_error_hint_is_set() {
    let hint = "This is the hint";
    let err = EntitlementError::missing_license(hint);
    assert_eq!(err.hint, hint);
}

#[test]
fn test_error_with_message() {
    let err = EntitlementError::missing_license("original").with_message("new message");
    assert_eq!(err.message, "new message");
}

#[test]
fn test_error_with_hint() {
    let err = EntitlementError::missing_license("original").with_hint("new hint");
    assert_eq!(err.hint, "new hint");
}

#[test]
fn test_error_builder_chain() {
    let err = EntitlementError::missing_license("hint1")
        .with_message("message1")
        .with_hint("hint2")
        .with_message("message2");

    assert_eq!(err.message, "message2");
    assert_eq!(err.hint, "hint2");
}

#[test]
fn test_error_display_format() {
    let err = EntitlementError::missing_license("test");
    let display_str = format!("{}", err);

    assert!(display_str.contains("ENTITLEMENT_MISSING"));
    assert!(display_str.contains("not found"));
}

#[test]
fn test_error_serialization_missing_license() {
    let err = EntitlementError::missing_license("test");
    let json = serde_json::to_string(&err).unwrap();

    assert!(json.contains("ENTITLEMENT_MISSING"));
    assert!(json.contains("not found"));
    assert!(json.contains("test"));
}

#[test]
fn test_error_serialization_signature_invalid() {
    let err = EntitlementError::signature_invalid("Key mismatch");
    let json = serde_json::to_string(&err).unwrap();

    assert!(json.contains("ENTITLEMENT_SIGNATURE_INVALID"));
}

#[test]
fn test_error_serialization_artifact_tampered() {
    let err = EntitlementError::artifact_tampered("Hash mismatch");
    let json = serde_json::to_string(&err).unwrap();

    assert!(json.contains("ENTITLEMENT_ARTIFACT_TAMPERED"));
}

#[test]
fn test_error_serialization_license_expired() {
    let err = EntitlementError::license_expired("2025-01-01");
    let json = serde_json::to_string(&err).unwrap();

    assert!(json.contains("ENTITLEMENT_EXPIRED"));
}

#[test]
fn test_error_serialization_decryption_failed() {
    let err = EntitlementError::decryption_failed("Wrong key");
    let json = serde_json::to_string(&err).unwrap();

    assert!(json.contains("ENTITLEMENT_DECRYPTION_FAILED"));
}

#[test]
fn test_error_serialization_capability_denied() {
    let err = EntitlementError::capability_denied("governance", "Limited");
    let json = serde_json::to_string(&err).unwrap();

    assert!(json.contains("ENTITLEMENT_CAPABILITY_DENIED"));
    assert!(json.contains("governance"));
}

#[test]
fn test_error_deserialization() {
    let original = EntitlementError::missing_license("test hint");
    let json = serde_json::to_string(&original).unwrap();
    let deserialized: EntitlementError = serde_json::from_str(&json).unwrap();

    assert_eq!(deserialized.code, original.code);
    assert_eq!(deserialized.message, original.message);
    assert_eq!(deserialized.hint, original.hint);
}

#[test]
fn test_all_error_codes_have_str_representation() {
    assert!(!EntitlementErrorCode::LicenseMissing.as_str().is_empty());
    assert!(!EntitlementErrorCode::SignatureInvalid.as_str().is_empty());
    assert!(!EntitlementErrorCode::ArtifactTampered.as_str().is_empty());
    assert!(!EntitlementErrorCode::LicenseExpired.as_str().is_empty());
    assert!(!EntitlementErrorCode::DecryptionFailed.as_str().is_empty());
    assert!(!EntitlementErrorCode::CapabilityDenied.as_str().is_empty());
}

#[test]
fn test_error_code_equality() {
    assert_eq!(
        EntitlementErrorCode::LicenseMissing,
        EntitlementErrorCode::LicenseMissing
    );
    assert_ne!(
        EntitlementErrorCode::LicenseMissing,
        EntitlementErrorCode::SignatureInvalid
    );
}

#[test]
fn test_error_code_hash_consistency() {
    use std::collections::HashSet;

    let mut set = HashSet::new();
    set.insert(EntitlementErrorCode::LicenseMissing);
    set.insert(EntitlementErrorCode::SignatureInvalid);
    set.insert(EntitlementErrorCode::LicenseMissing); // Duplicate

    // Duplicates should not increase set size
    assert_eq!(set.len(), 2);
}

#[test]
fn test_error_code_copy_trait() {
    let code1 = EntitlementErrorCode::LicenseMissing;
    let code2 = code1; // Copy should work

    assert_eq!(code1, code2);
}
