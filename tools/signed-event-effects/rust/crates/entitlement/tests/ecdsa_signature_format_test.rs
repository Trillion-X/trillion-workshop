// crates/entitlement/tests/ecdsa_signature_format_test.rs
//
// Adversarial proof for the ECDSA-P256 signature encoding normalizer.
//
// The normalizer is the ONE seam that turns any hardware backend's native
// signature encoding (Secure Enclave DER, CNG P1363, TPM scalar pair) into the
// canonical 64-byte `r || s` the verifier accepts. These tests prove:
//   1. All three encodings of the SAME signature normalize to the SAME hex.
//   2. The normalized output actually verifies through `P256Verifier`.
//   3. High-S input is pinned to canonical low-S (non-malleability).
//   4. Short and 0x00-guarded TPM scalars fit to 32 bytes correctly.
//   5. Oversized scalars and malformed DER/P1363 are typed errors, never truncation.
//
// All key material here is a LOCAL DETERMINISTIC TEST VECTOR — never an operator,
// issuer, publisher, or device-identity key.

use entitlement::{
    normalize_der_to_rs_hex, normalize_p1363_to_rs_hex, normalize_scalar_pair_to_rs_hex,
    SignatureVerifierRegistry, ALG_P256,
};
use p256::ecdsa::{signature::Signer, Signature, SigningKey};

const SCALAR: [u8; 32] = [9u8; 32];
const MSG: &[u8] = b"bitfield.attestation-possession.v1\x00tuple-bytes";

fn signing_key() -> SigningKey {
    SigningKey::from_bytes((&SCALAR).into()).expect("valid p256 scalar")
}

fn public_key_hex() -> String {
    hex::encode(
        signing_key()
            .verifying_key()
            .to_encoded_point(false)
            .as_bytes(),
    )
}

/// Deterministic (RFC6979) signature over MSG, returned as a canonical low-S value.
fn base_signature() -> Signature {
    let sig: Signature = signing_key().sign(MSG);
    sig.normalize_s().unwrap_or(sig)
}

#[test]
fn der_p1363_and_scalar_pair_all_yield_the_same_canonical_rs() {
    let sig = base_signature();

    let der = sig.to_der();
    let p1363 = sig.to_bytes(); // fixed 64-byte r||s
    let (r, s) = (sig.r().to_bytes(), sig.s().to_bytes()); // 32-byte scalars

    let from_der = normalize_der_to_rs_hex(der.as_bytes()).expect("der normalizes");
    let from_p1363 = normalize_p1363_to_rs_hex(&p1363).expect("p1363 normalizes");
    let from_pair = normalize_scalar_pair_to_rs_hex(&r, &s).expect("scalar pair normalizes");

    assert_eq!(from_der, from_p1363, "DER and P1363 must agree");
    assert_eq!(from_der, from_pair, "DER and scalar-pair must agree");
    // And it is exactly the canonical r||s hex of the signature.
    assert_eq!(from_der, hex::encode(sig.to_bytes()));
}

#[test]
fn normalized_output_verifies_through_p256_verifier() {
    let sig = base_signature();
    let registry = SignatureVerifierRegistry::standard();
    let pubkey = public_key_hex();

    for normalized in [
        normalize_der_to_rs_hex(sig.to_der().as_bytes()).unwrap(),
        normalize_p1363_to_rs_hex(&sig.to_bytes()).unwrap(),
        normalize_scalar_pair_to_rs_hex(&sig.r().to_bytes(), &sig.s().to_bytes()).unwrap(),
    ] {
        assert!(
            registry.verify(ALG_P256, MSG, &normalized, &pubkey).is_ok(),
            "normalized signature must verify through the standard registry"
        );
    }
}

#[test]
fn high_s_input_is_pinned_to_canonical_low_s() {
    let low = base_signature();
    // Construct the malleable high-S twin: (r, n - s). It verifies the same message
    // but is NON-canonical; the normalizer must collapse it back to the low-S form.
    let high_der = {
        // p256 Signature is always stored low-S internally, so build the high-S DER by
        // hand from (r, n - s). Easiest: take the raw r||s, negate s mod n via the
        // scalar type, and re-encode.
        use p256::ecdsa::Signature as Sig;
        use p256::NonZeroScalar;
        let r = low.r();
        let s = low.s();
        let neg_s = -*s.as_ref(); // n - s
        let neg_s = NonZeroScalar::new(neg_s).expect("n - s is non-zero for a valid sig");
        Sig::from_scalars(r, neg_s)
            .expect("valid (r, n-s)")
            .to_der()
    };

    let from_low = normalize_der_to_rs_hex(low.to_der().as_bytes()).unwrap();
    let from_high = normalize_der_to_rs_hex(high_der.as_bytes()).unwrap();
    assert_eq!(
        from_low, from_high,
        "high-S must normalize to the same low-S canonical form"
    );

    // And the canonical result still verifies.
    let registry = SignatureVerifierRegistry::standard();
    assert!(registry
        .verify(ALG_P256, MSG, &from_high, &public_key_hex())
        .is_ok());
}

#[test]
fn short_tpm_scalar_is_left_padded_to_32() {
    let sig = base_signature();
    let r = sig.r().to_bytes();
    let s = sig.s().to_bytes();

    // Simulate a TPM that stripped leading zero bytes from r.
    let r_trimmed: Vec<u8> = {
        let mut start = 0;
        while start < r.len() && r[start] == 0 {
            start += 1;
        }
        r[start..].to_vec()
    };
    let from_full = normalize_scalar_pair_to_rs_hex(&r, &s).unwrap();
    let from_trimmed = normalize_scalar_pair_to_rs_hex(&r_trimmed, &s).unwrap();
    assert_eq!(
        from_full, from_trimmed,
        "stripped-leading-zero r must re-pad identically"
    );
}

#[test]
fn leading_zero_guard_byte_is_dropped() {
    let sig = base_signature();
    let r = sig.r().to_bytes();
    let s = sig.s().to_bytes();

    // Simulate a 33-byte sign-guarded scalar (0x00 || 32 bytes).
    let mut r_guarded = vec![0u8];
    r_guarded.extend_from_slice(&r);
    let from_full = normalize_scalar_pair_to_rs_hex(&r, &s).unwrap();
    let from_guarded = normalize_scalar_pair_to_rs_hex(&r_guarded, &s).unwrap();
    assert_eq!(
        from_full, from_guarded,
        "0x00-guarded r must drop the guard and match"
    );
}

#[test]
fn oversized_scalar_is_rejected_not_truncated() {
    let sig = base_signature();
    let s = sig.s().to_bytes();
    // 33 significant bytes (leading byte non-zero) cannot be a P-256 scalar.
    let r_oversized = vec![0xffu8; 33];
    assert!(
        normalize_scalar_pair_to_rs_hex(&r_oversized, &s).is_err(),
        "a scalar wider than 32 significant bytes must be rejected"
    );
}

#[test]
fn wrong_length_p1363_is_rejected() {
    assert!(
        normalize_p1363_to_rs_hex(&[0u8; 63]).is_err(),
        "63 bytes must fail"
    );
    assert!(
        normalize_p1363_to_rs_hex(&[0u8; 65]).is_err(),
        "65 bytes must fail"
    );
}

#[test]
fn malformed_der_is_typed_error_not_panic() {
    assert!(normalize_der_to_rs_hex(&[]).is_err(), "empty DER must fail");
    assert!(
        normalize_der_to_rs_hex(b"not-der-bytes").is_err(),
        "junk DER must fail"
    );
    // A truncated SEQUENCE header.
    assert!(normalize_der_to_rs_hex(&[0x30, 0x06, 0x02]).is_err());
}
