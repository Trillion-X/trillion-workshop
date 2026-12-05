// crates/entitlement/src/ecdsa_signature_format.rs
//
// ECDSA-P256 Signature Encoding Normalizer — the single pure seam that turns any
// hardware signer's native output into the ONE canonical wire form the verifier
// (`signature_verify::P256Verifier`) accepts: fixed 64-byte `r || s` hex.
//
// Why this exists (the Codex-confirmed "DER trap"):
//   A P-256 ECDSA signature is mathematically the integer pair `(r, s)`. Every
//   secure-hardware backend serializes that pair DIFFERENTLY:
//     - Apple Secure Enclave (security-framework) → ASN.1 DER / X9.62 SEQUENCE.
//     - Windows CNG (BCryptSignHash)             → IEEE P1363 fixed `r || s` (64 B).
//     - TPM 2.0 (tss-esapi `Signature::EcDsa`)   → two TPM2B_ECC_PARAMETER buffers,
//                                                   i.e. big-endian `r` and `s` that
//                                                   may be short (leading zeros
//                                                   stripped) or 33 bytes (leading
//                                                   0x00 guard).
//   `P256Verifier::verify` calls `Signature::from_slice` which requires EXACTLY a
//   64-byte `r || s`. Feeding it DER or a short TPM scalar fails. This module is
//   where each provider normalizes ONCE, so the trap is solved in a single tested
//   place shared by SE / TPM / CNG — not re-solved (and re-broken) per platform.
//
// Why it lives in `entitlement` and not in the Runtime Kit provider:
//   This is PURE public-key encoding math — no private key, no filesystem, no
//   platform API. It belongs with `signature_verify` in the zero-platform-dependency
//   verifier crate (lib.rs: "works on native, WASM, embedded"). The platform PROVIDER
//   (Secure Enclave / TPM / CNG key generation + signing) lives in the Runtime Kit and
//   CALLS this to translate its output (L098: the provider serves the verifier in the
//   verifier's language — canonical `r || s` — never leaking its native DER/TPM shape).
//
// Non-negotiable invariants:
//   - PURE: no I/O, no platform APIs, no panics on hostile bytes (typed errors only).
//   - CANONICAL: output is always low-S (`s <= n/2`). ECDSA is malleable — `(r, s)` and
//     `(r, n - s)` both verify the same message — so we pin the canonical low-S form so
//     the presented proof bytes are stable and non-malleable regardless of which
//     hardware backend produced them.
//   - EXACT: output hex decodes to exactly 64 bytes (`32-byte r || 32-byte s`,
//     big-endian, left zero-padded). Any input with a scalar wider than 32
//     significant bytes is rejected, never truncated.
//   - The three input encodings (DER, P1363, scalar-pair) are the CLOSED-BY-PHYSICS
//     set of ECDSA serializations of one `(r, s)`; each provider statically knows its
//     own encoding, so there is no runtime data-dispatch here (no enum violation).

use crate::error::{EntitlementError, Result};
use p256::ecdsa::Signature;

/// Canonical output length: `32-byte r || 32-byte s`.
pub const P256_RS_SIGNATURE_LEN: usize = 64;

/// Width of a single P-256 scalar (`r` or `s`) in canonical big-endian form.
pub const P256_SCALAR_LEN: usize = 32;

/// Normalize an ASN.1 **DER / X9.62** ECDSA signature (Apple Secure Enclave form)
/// into canonical low-S `r || s` hex (64 bytes).
///
/// `der` is the raw `SEQUENCE { r INTEGER, s INTEGER }` bytes as returned by
/// `SecKeyCreateSignature` with `ecdsaSignatureMessageX962SHA256`.
pub fn normalize_der_to_rs_hex(der: &[u8]) -> Result<String> {
    let signature = Signature::from_der(der)
        .map_err(|_| EntitlementError::invalid_format("p256 signature is not valid ASN.1 DER"))?;
    Ok(canonical_rs_hex(signature))
}

/// Normalize an IEEE **P1363** fixed `r || s` signature (Windows CNG form) into
/// canonical low-S `r || s` hex (64 bytes).
///
/// `p1363` MUST be exactly 64 bytes (`32-byte r || 32-byte s`, big-endian). This is
/// already the verifier's shape, but we still route it through canonicalization so a
/// high-S signature from CNG is pinned to low-S like every other backend.
pub fn normalize_p1363_to_rs_hex(p1363: &[u8]) -> Result<String> {
    if p1363.len() != P256_RS_SIGNATURE_LEN {
        return Err(EntitlementError::invalid_format(format!(
            "p256 P1363 signature must be {P256_RS_SIGNATURE_LEN} bytes, got {}",
            p1363.len()
        )));
    }
    let signature = Signature::from_slice(p1363).map_err(|_| {
        EntitlementError::invalid_format("p256 P1363 bytes are not a valid r||s pair")
    })?;
    Ok(canonical_rs_hex(signature))
}

/// Normalize a raw **scalar pair** `(r, s)` (TPM 2.0 `Signature::EcDsa` form) into
/// canonical low-S `r || s` hex (64 bytes).
///
/// Each of `r` and `s` is a big-endian integer that may be:
///   - shorter than 32 bytes (TPM strips leading zeros), or
///   - 33 bytes with a leading `0x00` (a sign guard on some stacks).
///     Both are left-zero-padded (or the redundant leading zero dropped) to exactly 32
///     bytes. A scalar with more than 32 SIGNIFICANT bytes is rejected, never truncated.
pub fn normalize_scalar_pair_to_rs_hex(r: &[u8], s: &[u8]) -> Result<String> {
    let r32 = fit_scalar_to_32("r", r)?;
    let s32 = fit_scalar_to_32("s", s)?;
    let mut rs = [0u8; P256_RS_SIGNATURE_LEN];
    rs[..P256_SCALAR_LEN].copy_from_slice(&r32);
    rs[P256_SCALAR_LEN..].copy_from_slice(&s32);
    let signature = Signature::from_slice(&rs).map_err(|_| {
        EntitlementError::invalid_format("p256 scalar pair is not a valid r||s signature")
    })?;
    Ok(canonical_rs_hex(signature))
}

/// Pin a parsed signature to canonical low-S form and hex-encode its fixed 64-byte
/// `r || s`. `normalize_s()` returns `Some(low_s)` iff the signature was high-S;
/// either way the resulting bytes verify the same message and are now canonical.
fn canonical_rs_hex(signature: Signature) -> String {
    let canonical = signature.normalize_s().unwrap_or(signature);
    hex::encode(canonical.to_bytes())
}

/// Reduce a big-endian scalar to exactly 32 bytes: strip redundant leading zero
/// bytes, reject if more than 32 significant bytes remain, then left-pad.
fn fit_scalar_to_32(which: &str, scalar: &[u8]) -> Result<[u8; P256_SCALAR_LEN]> {
    // Drop redundant leading zeros (TPM/DER sign-guard bytes).
    let significant = {
        let mut start = 0;
        while start < scalar.len() && scalar[start] == 0 {
            start += 1;
        }
        &scalar[start..]
    };
    if significant.len() > P256_SCALAR_LEN {
        return Err(EntitlementError::invalid_format(format!(
            "p256 scalar {which} has {} significant bytes, exceeds {P256_SCALAR_LEN}",
            significant.len()
        )));
    }
    let mut out = [0u8; P256_SCALAR_LEN];
    out[P256_SCALAR_LEN - significant.len()..].copy_from_slice(significant);
    Ok(out)
}
