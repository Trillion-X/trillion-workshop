// crates/entitlement/tests/activation_manifest_test.rs
//
// Crate-boundary coverage for the small ISSUER-signed activation manifest.
// Exercises the PUBLIC surface a consumer (the runner / boot gate) uses to
// present and verify the manifest, and locks the two non-negotiable invariants:
//   1. The signed bytes are the EXACT `manifest_json` string, verbatim (73 bytes,
//      no trailing newline) — never a struct re-serialization that could drift
//      key order / whitespace and produce `ManifestSignatureInvalid` at boot.
//   2. One issuer key signs the manifest (SP4 — the same key that signs the
//      lease), and any tamper of body / signature / key fails verification.

use entitlement::{SignedActivationManifestFile, Signing, ACTIVATION_MANIFEST_SCHEMA};

// Deterministic issuer seed for tests — NOT a real key. No rng/clock, so the
// test is reproducible and cache-safe.
const TEST_ISSUER_SEED_HEX: &str =
    "1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f";

// The exact bytes the proven manual activation path signs (73 bytes, no newline).
const CANONICAL_MANIFEST_JSON: &str =
    r#"{"artifact":"bitfield-studio","schema":"bitfield.activation.manifest.v1"}"#;

#[test]
fn sign_then_verify_roundtrips() {
    let file = SignedActivationManifestFile::sign(CANONICAL_MANIFEST_JSON, TEST_ISSUER_SEED_HEX)
        .expect("sign");
    file.verify_signature().expect("verify");
}

#[test]
fn signed_bytes_are_preserved_verbatim() {
    let file = SignedActivationManifestFile::sign(CANONICAL_MANIFEST_JSON, TEST_ISSUER_SEED_HEX)
        .expect("sign");
    assert_eq!(file.manifest_json, CANONICAL_MANIFEST_JSON);
    assert_eq!(file.manifest_json.len(), 73);
    assert!(!file.manifest_json.ends_with('\n'));
}

#[test]
fn issuer_public_key_matches_signing_seed() {
    let file = SignedActivationManifestFile::sign(CANONICAL_MANIFEST_JSON, TEST_ISSUER_SEED_HEX)
        .expect("sign");
    let expected_pub = Signing::public_key_from_private(TEST_ISSUER_SEED_HEX).expect("derive pub");
    assert_eq!(file.issuer_public_key_hex, expected_pub);
}

#[test]
fn tampered_manifest_body_fails_verification() {
    let mut file =
        SignedActivationManifestFile::sign(CANONICAL_MANIFEST_JSON, TEST_ISSUER_SEED_HEX)
            .expect("sign");
    file.manifest_json =
        r#"{"artifact":"evil-artifact","schema":"bitfield.activation.manifest.v1"}"#.to_string();
    assert!(file.verify_signature().is_err());
}

#[test]
fn tampered_signature_fails_verification() {
    let mut file =
        SignedActivationManifestFile::sign(CANONICAL_MANIFEST_JSON, TEST_ISSUER_SEED_HEX)
            .expect("sign");
    let mut sig: Vec<char> = file.signature.chars().collect();
    sig[0] = if sig[0] == 'a' { 'b' } else { 'a' };
    file.signature = sig.into_iter().collect();
    assert!(file.verify_signature().is_err());
}

#[test]
fn wrong_issuer_key_fails_verification() {
    let mut file =
        SignedActivationManifestFile::sign(CANONICAL_MANIFEST_JSON, TEST_ISSUER_SEED_HEX)
            .expect("sign");
    let other_seed = "2222222222222222222222222222222222222222222222222222222222222222";
    file.issuer_public_key_hex =
        Signing::public_key_from_private(other_seed).expect("derive other pub");
    assert!(file.verify_signature().is_err());
}

#[test]
fn schema_constant_matches_canonical_manifest() {
    assert!(CANONICAL_MANIFEST_JSON.contains(ACTIVATION_MANIFEST_SCHEMA));
}
