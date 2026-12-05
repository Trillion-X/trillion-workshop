// crates/entitlement/tests/attestation_possession_test.rs
//
// Adversarial tests for the device RE-ATTESTATION possession verifier.
//
// The primitive under test: at grant (re)issuance time, the device proves it still
// holds its NON-EXTRACTABLE P-256 attestation key by signing a server-issued
// (account, device, grant, nonce, expiry) tuple with that key. The server verifies
// the signature against the P-256 pubkey it ENROLLED for the device (linked to the
// ed25519 identity) — NOT against the ed25519 lease hash. These tests attack the
// tuple binding: nonce/grant/account/device/expiry lift (replay onto a different
// context), verification against the wrong enrolled key, cross-domain replay,
// silent ed25519 downgrade, and absent material.
//
// All seeds/scalars here are LOCAL TEST VECTORS ONLY (never published as real
// operator/issuer/device keys).

use entitlement::{
    build_attestation_possession_binding, verify_attestation_possession,
    AttestationPossessionInput, AttestationPossessionProof, ReattestationTuple,
    ATTESTATION_ENROLLMENT_DOMAIN, ATTESTATION_POSSESSION_DOMAIN,
};
use p256::ecdsa::{
    signature::Signer as P256Signer, Signature as P256Signature, SigningKey as P256SigningKey,
};

// --- Test-vector key material --------------------------------------------------

const ENROLLED_SCALAR: [u8; 32] = [9u8; 32];
const ATTACKER_SCALAR: [u8; 32] = [10u8; 32];

/// A P-256 attestation key: returns its signer plus its uncompressed SEC1 pubkey
/// hex. In production the private scalar never leaves the enclave; here it exists
/// only to produce deterministic (RFC6979) signatures and a pubkey to enroll.
fn p256_key(scalar: [u8; 32]) -> (P256SigningKey, String) {
    let signing = P256SigningKey::from_bytes((&scalar).into()).expect("valid p256 scalar");
    let pubkey_hex = hex::encode(signing.verifying_key().to_encoded_point(false).as_bytes());
    (signing, pubkey_hex)
}

/// P-256 ECDSA signature as fixed 64-byte r||s hex — the exact shape
/// `signature_verify`'s P256Verifier expects (`Signature::from_slice` over 64 bytes).
/// The hardware providers (SE/TPM/CNG) that emit DER or P1363 normalize INTO this
/// shape before it reaches the verifier; these tests use the already-normalized form.
fn sign_p256(signing: &P256SigningKey, message: &[u8]) -> String {
    let sig: P256Signature = signing.sign(message);
    hex::encode(sig.to_bytes())
}

/// A canonical, valid re-attestation tuple used as the baseline; attacks mutate one
/// field at a time.
fn base_tuple() -> ReattestationTuple<'static> {
    ReattestationTuple {
        account_id: "acct_7f3a",
        device_public_key_hash: "z8mWaJ1dCcQ2identityhash", // the ed25519 identity hash from the lease
        grant_id: "grant_2026Q3_001",
        nonce: "nonce_server_issued_single_use_abcdef",
        expiry: "2026-07-19T09:15:00Z",
    }
}

/// Adversarial-only binding builder: identical field layout under an ARBITRARY
/// domain tag, so the SP4 cross-domain test can forge bytes the production helper
/// can never emit. The enrollment-domain branch proves the layout collides only if
/// the domain tag is ignored (it is not).
fn possession_binding_under(domain: &[u8], tuple: &ReattestationTuple<'_>) -> Vec<u8> {
    let fields: [&[u8]; 5] = [
        tuple.account_id.as_bytes(),
        tuple.device_public_key_hash.as_bytes(),
        tuple.grant_id.as_bytes(),
        tuple.nonce.as_bytes(),
        tuple.expiry.as_bytes(),
    ];
    let mut binding = Vec::new();
    binding.extend_from_slice(domain);
    for field in fields {
        binding.extend_from_slice(&(field.len() as u32).to_be_bytes());
        binding.extend_from_slice(field);
    }
    binding
}

// --- Happy path ----------------------------------------------------------------

#[test]
fn valid_when_enrolled_key_signs_the_full_tuple() {
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let tuple = base_tuple();

    // Device signs via the crate's SINGLE owner of the byte layout (SSOT / L063):
    // if the format drifts, this test breaks loudly rather than silently diverging
    // from the server issuer and device signer.
    let binding = build_attestation_possession_binding(&tuple);
    let signature_hex = sign_p256(&enrolled_signing, &binding);

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Valid);
}

// --- Replay / lift attacks (Codex P6 — the headline property) -------------------

#[test]
fn invalid_when_nonce_is_lifted_onto_a_different_signature() {
    // The device signed tuple A (nonce N). The server presents the SAME signature
    // but with a DIFFERENT nonce — a captured proof replayed under a fresh nonce.
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let signed_tuple = base_tuple();
    let binding = build_attestation_possession_binding(&signed_tuple);
    let signature_hex = sign_p256(&enrolled_signing, &binding);

    let mut replayed = base_tuple();
    replayed.nonce = "nonce_a_completely_different_challenge"; // server issued a fresh nonce

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple: replayed,
        signature_hex: &signature_hex, // signature is over the OLD nonce
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}

#[test]
fn invalid_when_grant_is_lifted_onto_a_different_signature() {
    // A proof produced for grant X must not reissue grant Y (nonce bound to grant).
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let signed_tuple = base_tuple();
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&signed_tuple),
    );

    let mut other_grant = base_tuple();
    other_grant.grant_id = "grant_2027Q1_999"; // different grant, same captured signature

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple: other_grant,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}

#[test]
fn invalid_when_account_is_lifted_onto_a_different_signature() {
    // Device A's proof must not authorize account B.
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&base_tuple()),
    );

    let mut other_account = base_tuple();
    other_account.account_id = "acct_victim_b";

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple: other_account,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}

#[test]
fn invalid_when_device_hash_is_lifted_onto_a_different_signature() {
    // A proof bound to enrolled device A must not stand in for enrolled device B,
    // even if both are legitimately enrolled — the identity hash is signed inside.
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&base_tuple()),
    );

    let mut other_device = base_tuple();
    other_device.device_public_key_hash = "zDIFFERENTdeviceidentityhash";

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple: other_device,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}

#[test]
fn invalid_when_expiry_is_extended_after_signing() {
    // The device committed to an expiry; an attacker cannot stretch the nonce's
    // validity window by presenting a later expiry with the same signature.
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&base_tuple()),
    );

    let mut extended = base_tuple();
    extended.expiry = "2027-12-31T23:59:59Z"; // stretched far into the future

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple: extended,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}

// --- Wrong key / wrong curve / cross-domain -------------------------------------

#[test]
fn invalid_when_verified_against_a_different_enrolled_key() {
    // The device signs with ITS key, but the server checks against a DIFFERENT
    // enrolled pubkey (attacker's) — proves the anchor is the enrolled key, and a
    // signature only validates against the exact enrolled key.
    let (device_signing, _device_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let (_attacker_signing, attacker_pubkey_hex) = p256_key(ATTACKER_SCALAR);
    let tuple = base_tuple();
    let signature_hex = sign_p256(
        &device_signing,
        &build_attestation_possession_binding(&tuple),
    );

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &attacker_pubkey_hex, // wrong anchor
        attestation_algorithm: "p256",
        tuple,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}

#[test]
fn invalid_when_signature_is_over_the_enrollment_domain() {
    // SP4: a signature the attestation key produced over the ENROLLMENT domain (or
    // any other context) must not validate as a re-attestation possession, even with
    // an identical trailing field layout.
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let tuple = base_tuple();
    let wrong_domain_binding = possession_binding_under(ATTESTATION_ENROLLMENT_DOMAIN, &tuple);
    let cross_domain_signature_hex = sign_p256(&enrolled_signing, &wrong_domain_binding);

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple,
        signature_hex: &cross_domain_signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}

#[test]
fn valid_only_under_the_possession_domain_confirms_domain_is_bound() {
    // Positive control for the SP4 test above: the SAME field layout under the
    // CORRECT possession domain validates — proving the failure above is the domain
    // tag, not the field bytes.
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let tuple = base_tuple();
    let right_domain_binding = possession_binding_under(ATTESTATION_POSSESSION_DOMAIN, &tuple);
    // Must be byte-identical to the SSOT helper's output.
    assert_eq!(
        right_domain_binding,
        build_attestation_possession_binding(&tuple)
    );
    let signature_hex = sign_p256(&enrolled_signing, &right_domain_binding);

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Valid);
}

#[test]
fn invalid_for_unknown_attestation_algorithm_never_silent_pass() {
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let tuple = base_tuple();
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&tuple),
    );

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "tpm-ecc-p521", // no such verifier -> typed error -> Invalid
        tuple,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}

// --- Downgrade & absent material -> Missing (never a silent pass) ---------------

#[test]
fn missing_when_attestation_algorithm_absent_no_ed25519_downgrade() {
    // Codex #6 (High): empty algorithm must NOT default to ed25519. For an enrolled
    // (attested) device an empty tag is treated as absence, so an attacker cannot
    // strip the p256 tag to fall back onto the copyable ed25519 identity path.
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let tuple = base_tuple();
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&tuple),
    );

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "   ", // whitespace-only = absent, NOT defaulted
        tuple,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Missing);
}

#[test]
fn missing_when_signature_absent() {
    let (_enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple: base_tuple(),
        signature_hex: "", // absent
    });
    assert_eq!(verdict, AttestationPossessionProof::Missing);
}

#[test]
fn missing_when_enrolled_pubkey_absent() {
    let (enrolled_signing, _enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let tuple = base_tuple();
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&tuple),
    );
    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: "", // no enrolled anchor
        attestation_algorithm: "p256",
        tuple,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Missing);
}

#[test]
fn missing_when_any_tuple_field_absent() {
    // Every field of the context must be present — a signature must commit to the
    // FULL tuple, so a blank nonce (or any field) is absence, not a partial pass.
    let (enrolled_signing, enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let mut tuple = base_tuple();
    tuple.nonce = "   "; // whitespace-only = absent
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&base_tuple()),
    );

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: &enrolled_pubkey_hex,
        attestation_algorithm: "p256",
        tuple,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Missing);
}

#[test]
fn invalid_when_enrolled_pubkey_is_not_hex() {
    let (enrolled_signing, _enrolled_pubkey_hex) = p256_key(ENROLLED_SCALAR);
    let tuple = base_tuple();
    let signature_hex = sign_p256(
        &enrolled_signing,
        &build_attestation_possession_binding(&tuple),
    );

    let verdict = verify_attestation_possession(AttestationPossessionInput {
        enrolled_attestation_public_key_hex: "zz-not-hex-zz",
        attestation_algorithm: "p256",
        tuple,
        signature_hex: &signature_hex,
    });
    assert_eq!(verdict, AttestationPossessionProof::Invalid);
}
