// crates/entitlement/tests/attestation_enrollment_test.rs
//
// Adversarial tests for the device attestation-key enrollment linkage verifier.
//
// The primitive under test: before the server records a device's NON-EXTRACTABLE
// P-256 attestation key, the device's ed25519 IDENTITY key must have signed a
// domain-separated, algorithm-bound binding over that attestation pubkey. These
// tests attack the linkage: forged bindings, cross-domain replay, cross-curve
// confusion, wrong identity key, tampered attestation key, and absent material.
//
// All seeds/scalars here are LOCAL TEST VECTORS ONLY (never published as real
// operator/issuer/device keys).

use ed25519_dalek::{Signer, SigningKey};
use entitlement::{
    build_attestation_enrollment_binding, verify_attestation_key_enrollment,
    AttestationEnrollmentInput, AttestationEnrollmentProof, ATTESTATION_ENROLLMENT_DOMAIN,
    DEVICE_POSSESSION_DOMAIN,
};
use p256::ecdsa::SigningKey as P256SigningKey;

// --- Test-vector key material --------------------------------------------------

const IDENTITY_SEED: [u8; 32] = [11u8; 32];
const ATTACKER_IDENTITY_SEED: [u8; 32] = [13u8; 32];
const ATTESTATION_SCALAR: [u8; 32] = [9u8; 32];

fn identity(seed: [u8; 32]) -> (SigningKey, String) {
    let signing = SigningKey::from_bytes(&seed);
    let public_key_hex = hex::encode(signing.verifying_key().to_bytes());
    (signing, public_key_hex)
}

/// The non-extractable P-256 attestation key: returns its uncompressed SEC1 pubkey
/// hex. In production the private scalar never leaves the enclave; here it only
/// exists to produce a deterministic pubkey to enroll.
fn attestation_pubkey_hex() -> String {
    let signing =
        P256SigningKey::from_bytes((&ATTESTATION_SCALAR).into()).expect("valid p256 scalar");
    hex::encode(signing.verifying_key().to_encoded_point(false).as_bytes())
}

/// Produce the device-side SELF proof-of-possession: the P-256 attestation key held
/// under `att_scalar` signs the PoP binding — cross-bound to `identity_public_key_hex`
/// — with its OWN private key, normalized to canonical low-S `r||s` hex. This is
/// byte-identical to what the Runtime Kit provider's `sign_attestation` emits, and it
/// routes through the crate's SINGLE owner of the PoP layout so the format can never
/// silently drift (SSOT / L063).
fn self_pop_signature(
    att_scalar: [u8; 32],
    attestation_algorithm: &str,
    identity_public_key_hex: &str,
) -> String {
    use p256::ecdsa::{signature::Signer as _, Signature};
    let key = P256SigningKey::from_bytes((&att_scalar).into()).expect("valid p256 scalar");
    let att_pubkey_bytes = key
        .verifying_key()
        .to_encoded_point(false)
        .as_bytes()
        .to_vec();
    let identity_bytes = hex::decode(identity_public_key_hex).expect("valid identity pubkey hex");
    let binding = entitlement::build_attestation_enrollment_pop_binding(
        attestation_algorithm,
        &att_pubkey_bytes,
        &identity_bytes,
    );
    let signature: Signature = key.sign(&binding);
    entitlement::normalize_p1363_to_rs_hex(&signature.to_bytes()).expect("normalize self-pop")
}

/// Produce the bytes a test signs with the identity key.
///
/// For the real enrollment domain this routes through the crate's SINGLE owner of
/// the byte layout (`build_attestation_enrollment_binding`) — so if that format ever
/// changes, these tests break loudly instead of silently drifting out of sync (SSOT
/// / L063). The `domain` parameter exists ONLY so the cross-domain SP4 attack test
/// can forge the same field layout under `DEVICE_POSSESSION_DOMAIN`; that adversarial
/// path is hand-built on purpose (the production helper can never emit it).
fn linkage_binding(
    domain: &[u8],
    attestation_algorithm: &str,
    attestation_public_key_hex: &str,
) -> Vec<u8> {
    let pub_bytes = hex::decode(attestation_public_key_hex).expect("valid attestation pubkey hex");
    if domain == ATTESTATION_ENROLLMENT_DOMAIN {
        return build_attestation_enrollment_binding(attestation_algorithm, &pub_bytes);
    }
    // Adversarial-only: identical field layout under a DIFFERENT domain tag.
    let alg_bytes = attestation_algorithm.as_bytes();
    let mut binding = Vec::new();
    binding.extend_from_slice(domain);
    binding.extend_from_slice(&(alg_bytes.len() as u32).to_be_bytes());
    binding.extend_from_slice(alg_bytes);
    binding.extend_from_slice(&(pub_bytes.len() as u32).to_be_bytes());
    binding.extend_from_slice(&pub_bytes);
    binding
}

fn sign_ed25519(signing: &SigningKey, message: &[u8]) -> String {
    hex::encode(signing.sign(message).to_bytes())
}

// --- Happy path ----------------------------------------------------------------

#[test]
fn valid_when_identity_key_signs_the_attestation_binding() {
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();

    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "", // empty -> ed25519 default, byte-identical to today
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Valid);
}

#[test]
fn valid_with_explicit_ed25519_identity_algorithm_tag() {
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519", // explicit tag routes identically
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Valid);
}

// --- Attacks -------------------------------------------------------------------

#[test]
fn invalid_when_a_different_identity_key_signed_the_binding() {
    // Attacker knows the victim's device identity pubkey and wants to enroll a
    // P-256 key THEY control against it. They can only sign with THEIR identity key.
    let (_victim_signing, victim_public_key_hex) = identity(IDENTITY_SEED);
    let (attacker_signing, _attacker_public_key_hex) = identity(ATTACKER_IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();

    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let attacker_signature_hex = sign_ed25519(&attacker_signing, &binding);
    // A perfectly valid self-PoP over the presented (victim) identity — proving the
    // identity-linkage check is what rejects the attacker, not a missing self-PoP.
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &victim_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &victim_public_key_hex, // claims to be the victim
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: &attacker_signature_hex, // but signed with attacker key
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}

#[test]
fn invalid_when_attestation_key_is_tampered_after_signing() {
    // The identity signed a binding over pubkey A; the request presents pubkey B.
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let signed_pubkey_hex = attestation_pubkey_hex();
    let binding = linkage_binding(ATTESTATION_ENROLLMENT_DOMAIN, "p256", &signed_pubkey_hex);
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);

    // A different attestation key (flip a scalar) — same curve, different bytes.
    let other_pubkey_hex = {
        let s = P256SigningKey::from_bytes((&[10u8; 32]).into()).expect("valid p256 scalar");
        hex::encode(s.verifying_key().to_encoded_point(false).as_bytes())
    };
    assert_ne!(signed_pubkey_hex, other_pubkey_hex);
    // A perfectly valid self-PoP for the SWAPPED key — so the linkage mismatch (identity
    // signed over A, request presents B) is the sole reason for rejection.
    let self_pop_hex = self_pop_signature([10u8; 32], "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &other_pubkey_hex, // swapped
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}

#[test]
fn invalid_when_attestation_algorithm_tag_is_changed() {
    // Algorithm-bound binding: the identity signed (alg="p256", pubkey). Presenting
    // the SAME pubkey bytes under a different curve tag must fail — the tag is
    // signed inside the binding, so no cross-curve confusion.
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "tpm-ecc-p384", // tag changed after signing
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}

#[test]
fn invalid_when_signature_is_over_a_different_domain() {
    // SP4: a signature the identity produced for DEVICE POSSESSION (different
    // domain tag) must not validate as an enrollment linkage, even over identical
    // trailing bytes.
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();

    // Sign the SAME field layout but under the possession domain instead.
    let wrong_domain_binding = linkage_binding(
        DEVICE_POSSESSION_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let cross_domain_signature_hex = sign_ed25519(&identity_signing, &wrong_domain_binding);
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: &cross_domain_signature_hex,
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}

#[test]
fn invalid_for_unknown_identity_algorithm_never_silent_pass() {
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "dilithium5", // no such verifier -> typed error -> Invalid
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}

// --- Absent material -> Missing (non-error, never a silent pass) ----------------

#[test]
fn missing_when_linkage_signature_absent() {
    let (_identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();
    // A valid self-PoP is present — proving the ABSENT linkage signature (not a missing
    // self-PoP) is the reason for Missing.
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &identity_public_key_hex);
    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: "   ", // whitespace-only = absent
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Missing);
}

#[test]
fn missing_when_attestation_algorithm_absent() {
    // The attestation algorithm must be explicit — it is signed inside the binding.
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "", // absent -> Missing (not defaulted)
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Missing);
}

#[test]
fn invalid_when_attestation_pubkey_is_not_hex() {
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    // Sign a valid binding, but present non-hex attestation material.
    let attestation_public_key_hex = attestation_pubkey_hex();
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);
    // Non-empty self-PoP so the input is not classified Missing before the pubkey
    // hex-decode fails -> the malformed pubkey (Invalid) is the sole rejection reason.
    let self_pop_hex = self_pop_signature(ATTESTATION_SCALAR, "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: "zz-not-hex-zz",
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &self_pop_hex,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}

// --- Self proof-of-possession (the second proof: the device holds the P-256 key) ---
//
// The identity linkage proves the ed25519 identity VOUCHES for the P-256 pubkey. It
// does NOT prove the enrolling device actually HOLDS the P-256 private key — a device
// could enroll a pubkey it copied from elsewhere. The self-PoP closes that gap
// (WebAuthn/FIDO registration-time proof-of-possession, L078 floor): the P-256 key
// must itself sign a binding cross-bound to the identity it is being linked to.

#[test]
fn missing_when_self_possession_signature_absent() {
    // Linkage is perfectly valid, but the device supplied no self-PoP. This must be
    // Missing (never a silent pass), so old enrollment payloads that predate the
    // self-PoP field are classified honestly rather than accepted.
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: "   ", // whitespace-only = absent
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Missing);
}

#[test]
fn invalid_when_self_possession_signed_by_wrong_key() {
    // The identity vouches for the enrolled P-256 pubkey A (linkage is valid), but the
    // self-PoP is produced by a DIFFERENT P-256 key B. Since the self-PoP is verified
    // against the ENROLLED pubkey A, a signature from B cannot validate -> the device
    // has not proven possession of A's private key. Invalid.
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex(); // key A ([9])
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);
    // Self-PoP from key B ([10]) — a key the device does NOT enroll.
    let wrong_key_self_pop = self_pop_signature([10u8; 32], "p256", &identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex, // enrolled key A
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &wrong_key_self_pop,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}

#[test]
fn invalid_when_self_possession_is_over_a_different_identity() {
    // The device holds P-256 key A and proves it — but binds the PoP to a DIFFERENT
    // identity than the one enrolling. The verifier rebuilds the PoP binding with the
    // PRESENTED identity, so a PoP cross-bound to another identity fails. This stops a
    // valid PoP captured during one identity's enrollment from being replayed to bind
    // key A under a second identity.
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let (_other_signing, other_identity_public_key_hex) = identity(ATTACKER_IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);
    // Correct key A, but cross-bound to the OTHER identity.
    let mismatched_self_pop =
        self_pop_signature(ATTESTATION_SCALAR, "p256", &other_identity_public_key_hex);

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex, // enrolling identity
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &mismatched_self_pop,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}

#[test]
fn invalid_when_self_possession_is_over_a_different_domain() {
    // SP4 domain separation for the second proof: a P-256 signature the device made
    // over the ENROLLMENT-LINKAGE binding (different domain tag + layout) must not be
    // accepted as a self-PoP, even though it is a genuine signature by the enrolled
    // key. Only a signature over the POP domain counts as possession proof.
    use p256::ecdsa::{signature::Signer as _, Signature};
    let (identity_signing, identity_public_key_hex) = identity(IDENTITY_SEED);
    let attestation_public_key_hex = attestation_pubkey_hex();
    let binding = linkage_binding(
        ATTESTATION_ENROLLMENT_DOMAIN,
        "p256",
        &attestation_public_key_hex,
    );
    let linkage_signature_hex = sign_ed25519(&identity_signing, &binding);

    // The enrolled P-256 key signs the LINKAGE binding (wrong domain for a PoP).
    let att_key =
        P256SigningKey::from_bytes((&ATTESTATION_SCALAR).into()).expect("valid p256 scalar");
    let att_pubkey_bytes = hex::decode(&attestation_public_key_hex).expect("valid att pubkey hex");
    let wrong_domain_binding = build_attestation_enrollment_binding("p256", &att_pubkey_bytes);
    let wrong_domain_sig: Signature = att_key.sign(&wrong_domain_binding);
    let wrong_domain_self_pop =
        entitlement::normalize_p1363_to_rs_hex(&wrong_domain_sig.to_bytes()).expect("normalize");

    let verdict = verify_attestation_key_enrollment(AttestationEnrollmentInput {
        identity_public_key_hex: &identity_public_key_hex,
        identity_algorithm: "ed25519",
        attestation_public_key_hex: &attestation_public_key_hex,
        attestation_algorithm: "p256",
        linkage_signature_hex: &linkage_signature_hex,
        attestation_self_possession_signature_hex: &wrong_domain_self_pop,
    });
    assert_eq!(verdict, AttestationEnrollmentProof::Invalid);
}
