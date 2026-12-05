// crates/entitlement/tests/device_possession_test.rs
//
// Verifies the pure boot-time device proof-of-possession verifier
// (`entitlement::verify_device_possession`). These are crate-boundary tests: they
// exercise ONLY the public API, prove the two independent checks (public-key ->
// committed-hash, and signature-over-domain-separated-challenge), and prove the
// three verdicts (Valid / Missing / Invalid) plus SP4 domain separation.

use bitfield_crypto::Multihash;
use ed25519_dalek::{Signer, SigningKey};
use entitlement::{
    verify_device_possession, DevicePossessionInput, DevicePossessionProof,
    DEVICE_POSSESSION_DOMAIN,
};

// Deterministic ed25519 seed for the "correct" device. Test-only; not a real key.
const DEVICE_SEED: [u8; 32] = [
    0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x00,
    0x0f, 0x1e, 0x2d, 0x3c, 0x4b, 0x5a, 0x69, 0x78, 0x87, 0x96, 0xa5, 0xb4, 0xc3, 0xd2, 0xe1, 0xf0,
];

// A different device the attacker/mismatch cases use.
const OTHER_SEED: [u8; 32] = [
    0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8,
    0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8,
];

const CHALLENGE: &[u8] = b"boot-nonce-2026-07-19-abcdef0123456789";

struct Device {
    public_key_hex: String,
    device_hash: String,
    signing: SigningKey,
}

fn device(seed: [u8; 32]) -> Device {
    let signing = SigningKey::from_bytes(&seed);
    let public_key_bytes = signing.verifying_key().to_bytes();
    let public_key_hex = hex::encode(public_key_bytes);
    let device_hash = Multihash::hash(&public_key_bytes).to_code_hex();
    Device {
        public_key_hex,
        device_hash,
        signing,
    }
}

/// Sign `DOMAIN || challenge` exactly as the verifier composes the message.
fn sign_domain(signing: &SigningKey, challenge: &[u8]) -> String {
    let mut message = Vec::new();
    message.extend_from_slice(DEVICE_POSSESSION_DOMAIN);
    message.extend_from_slice(challenge);
    hex::encode(signing.sign(&message).to_bytes())
}

#[test]
fn valid_when_key_matches_hash_and_signs_challenge() {
    let d = device(DEVICE_SEED);
    let signature_hex = sign_domain(&d.signing, CHALLENGE);

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &d.device_hash,
        device_public_key_hex: &d.public_key_hex,
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "",
    });

    assert_eq!(verdict, DevicePossessionProof::Valid);
}

#[test]
fn invalid_when_public_key_does_not_match_committed_hash() {
    // Presenter shows the OTHER device's key + a valid signature by it, but the
    // committed hash is the CORRECT device's hash — copying only the hash file
    // does not let a different key satisfy the binding.
    let correct = device(DEVICE_SEED);
    let other = device(OTHER_SEED);
    let signature_hex = sign_domain(&other.signing, CHALLENGE);

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &correct.device_hash,
        device_public_key_hex: &other.public_key_hex,
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "",
    });

    assert_eq!(verdict, DevicePossessionProof::Invalid);
}

#[test]
fn invalid_when_signature_is_by_wrong_key() {
    // Correct committed hash + correct public key, but the signature was made by
    // a different private key (attacker lacks the real seed).
    let correct = device(DEVICE_SEED);
    let attacker = device(OTHER_SEED);
    let signature_hex = sign_domain(&attacker.signing, CHALLENGE);

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &correct.device_hash,
        device_public_key_hex: &correct.public_key_hex,
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "",
    });

    assert_eq!(verdict, DevicePossessionProof::Invalid);
}

#[test]
fn invalid_when_signature_bytes_tampered() {
    let d = device(DEVICE_SEED);
    let mut signature_hex = sign_domain(&d.signing, CHALLENGE);
    // Flip the last hex nibble.
    let last = signature_hex.pop().unwrap();
    let flipped = if last == '0' { '1' } else { '0' };
    signature_hex.push(flipped);

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &d.device_hash,
        device_public_key_hex: &d.public_key_hex,
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "",
    });

    assert_eq!(verdict, DevicePossessionProof::Invalid);
}

#[test]
fn invalid_when_challenge_differs_from_signed_challenge() {
    // Signature over CHALLENGE, but verifier is handed a different challenge.
    let d = device(DEVICE_SEED);
    let signature_hex = sign_domain(&d.signing, CHALLENGE);

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &d.device_hash,
        device_public_key_hex: &d.public_key_hex,
        challenge: b"a-different-boot-nonce",
        signature_hex: &signature_hex,
        algorithm: "",
    });

    assert_eq!(verdict, DevicePossessionProof::Invalid);
}

#[test]
fn invalid_when_signature_omits_domain_tag() {
    // SP4: a signature over the bare challenge (no domain prefix) must NOT verify
    // — otherwise a possession signature could be forged from a signature made in
    // some other context over the same challenge bytes.
    let d = device(DEVICE_SEED);
    let signature_hex = hex::encode(d.signing.sign(CHALLENGE).to_bytes());

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &d.device_hash,
        device_public_key_hex: &d.public_key_hex,
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "",
    });

    assert_eq!(verdict, DevicePossessionProof::Invalid);
}

#[test]
fn invalid_when_public_key_hex_is_malformed() {
    let d = device(DEVICE_SEED);
    let signature_hex = sign_domain(&d.signing, CHALLENGE);

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &d.device_hash,
        device_public_key_hex: "not-hex-!!!",
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "",
    });

    assert_eq!(verdict, DevicePossessionProof::Invalid);
}

#[test]
fn missing_when_any_material_absent() {
    let d = device(DEVICE_SEED);
    let signature_hex = sign_domain(&d.signing, CHALLENGE);

    // Empty hash.
    assert_eq!(
        verify_device_possession(DevicePossessionInput {
            device_public_key_hash: "",
            device_public_key_hex: &d.public_key_hex,
            challenge: CHALLENGE,
            signature_hex: &signature_hex,
            algorithm: "",
        }),
        DevicePossessionProof::Missing
    );

    // Empty public key.
    assert_eq!(
        verify_device_possession(DevicePossessionInput {
            device_public_key_hash: &d.device_hash,
            device_public_key_hex: "   ",
            challenge: CHALLENGE,
            signature_hex: &signature_hex,
            algorithm: "",
        }),
        DevicePossessionProof::Missing
    );

    // Empty signature.
    assert_eq!(
        verify_device_possession(DevicePossessionInput {
            device_public_key_hash: &d.device_hash,
            device_public_key_hex: &d.public_key_hex,
            challenge: CHALLENGE,
            signature_hex: "",
            algorithm: "",
        }),
        DevicePossessionProof::Missing
    );

    // Empty challenge.
    assert_eq!(
        verify_device_possession(DevicePossessionInput {
            device_public_key_hash: &d.device_hash,
            device_public_key_hex: &d.public_key_hex,
            challenge: b"",
            signature_hex: &signature_hex,
            algorithm: "",
        }),
        DevicePossessionProof::Missing
    );
}

// -----------------------------------------------------------------------------
// L069 EMERGENCE PROOF (crate boundary): a P-256 (secp256r1) device — the curve
// the non-extractable hardware keys hold (Secure Enclave / TPM 2.0 / Windows
// CNG) — proves possession through the EXACT SAME public `verify_device_possession`
// API, selected purely by the self-describing `algorithm: "p256"` data field.
// No dispatcher branch, no new public function, no per-curve `if`. This is the
// whole point of task 3g's buildable-now seam: the verifier gained a second REAL
// signature capability with ZERO change to the possession-verify control flow,
// while every ed25519 test above stays byte-identical.
// -----------------------------------------------------------------------------

use p256::ecdsa::{Signature as P256Signature, SigningKey as P256SigningKey};

// Deterministic P-256 scalar for the "correct" hardware device. Test-only.
const P256_DEVICE_SCALAR: [u8; 32] = [
    0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09,
    0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09, 0x09,
];

struct P256Device {
    public_key_hex: String,
    device_hash: String,
    signing: P256SigningKey,
}

fn p256_device(scalar: [u8; 32]) -> P256Device {
    let signing = P256SigningKey::from_bytes((&scalar).into()).expect("valid p256 scalar");
    // SEC1 uncompressed public-key bytes (0x04 || X || Y) — what a hardware
    // provider exports and what `Multihash::hash` fingerprints.
    let verifying = signing.verifying_key();
    let encoded = verifying.to_encoded_point(false);
    let public_key_bytes = encoded.as_bytes();
    let public_key_hex = hex::encode(public_key_bytes);
    let device_hash = Multihash::hash(public_key_bytes).to_code_hex();
    P256Device {
        public_key_hex,
        device_hash,
        signing,
    }
}

/// Sign `DOMAIN || challenge` with the P-256 device key (ECDSA/SHA-256), fixed
/// 64-byte r||s hex — exactly what a hardware provider's `sign()` would return.
fn p256_sign_domain(signing: &P256SigningKey, challenge: &[u8]) -> String {
    let mut message = Vec::new();
    message.extend_from_slice(DEVICE_POSSESSION_DOMAIN);
    message.extend_from_slice(challenge);
    let sig: P256Signature = signing.sign(&message);
    hex::encode(sig.to_bytes())
}

#[test]
fn valid_for_p256_hardware_curve_through_same_api() {
    let d = p256_device(P256_DEVICE_SCALAR);
    let signature_hex = p256_sign_domain(&d.signing, CHALLENGE);

    // Same function, same struct — only `algorithm` changed from "" to "p256".
    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &d.device_hash,
        device_public_key_hex: &d.public_key_hex,
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "p256",
    });

    assert_eq!(verdict, DevicePossessionProof::Valid);
}

#[test]
fn invalid_when_p256_key_declared_as_ed25519_default() {
    // Cross-algorithm confusion fails closed: a real P-256 key + signature
    // declared as the ed25519 default must NOT verify — the wrong verifier is
    // selected. Proves `algorithm` genuinely routes the capability rather than
    // being ignored.
    let d = p256_device(P256_DEVICE_SCALAR);
    let signature_hex = p256_sign_domain(&d.signing, CHALLENGE);

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &d.device_hash,
        device_public_key_hex: &d.public_key_hex,
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "", // ed25519 default — wrong verifier for a p256 key
    });

    assert_eq!(verdict, DevicePossessionProof::Invalid);
}

#[test]
fn invalid_for_unknown_algorithm_never_silent_pass() {
    // An algorithm with no registered capability fails closed (Invalid), never a
    // silent pass — guards against a typo'd/spoofed alg string bypassing the
    // possession check.
    let d = p256_device(P256_DEVICE_SCALAR);
    let signature_hex = p256_sign_domain(&d.signing, CHALLENGE);

    let verdict = verify_device_possession(DevicePossessionInput {
        device_public_key_hash: &d.device_hash,
        device_public_key_hex: &d.public_key_hex,
        challenge: CHALLENGE,
        signature_hex: &signature_hex,
        algorithm: "totally-unknown-alg",
    });

    assert_eq!(verdict, DevicePossessionProof::Invalid);
}
