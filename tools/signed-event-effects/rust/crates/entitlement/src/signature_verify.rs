// crates/entitlement/src/signature_verify.rs
//
// Self-Describing Signature Verification — L090 enum-dissolution seam.
//
// Purpose:
//   A signature proof declares its OWN algorithm (`alg`). The verifier dispatches
//   through a capability keyed by that tag instead of hardcoding a single curve.
//   Adding a new algorithm = registering a leaf `SignatureVerifier`; it NEVER
//   edits a dispatcher, a `match`, or a per-platform `if` (enum-dissolution).
//
// Why this lives in `entitlement` (the pure, platform-neutral verifier crate):
//   Signature VERIFICATION is pure public-key math with no I/O and no private-key
//   handling — it belongs with the other verifiers here (`Signing`, lease/manifest
//   verification). Key GENERATION and SIGNING in secure hardware (Secure Enclave /
//   TPM / OS keychain) is the platform-specific PROVIDER; that lives OUTSIDE this
//   crate in the Runtime Kit. This module never touches a private key.
//
// Non-negotiable invariants:
//   - PURE: no filesystem, no network, no platform APIs. Works on native, WASM, embedded.
//   - ADDITIVE: the ed25519 path is byte-identical to the pre-3g `Signing::verify` call.
//   - SELF-DESCRIBING: the algorithm is DATA carried by the proof, not a code branch.
//   - The empty/absent `alg` defaults to ed25519 so pre-3g proofs verify unchanged.
//
// Key concepts:
//   - `SignatureVerifier`  — one leaf capability: (algorithm tag) + (verify math).
//   - `SignatureVerifierRegistry` — the capability map; `standard()` binds the
//      cryptographic set the platform actually produces (ed25519 identity, P-256
//      hardware-attestation). Callers MAY inject additional verifiers.
//
// Security considerations:
//   - Verifiers return the crate's structured `EntitlementError` and never panic
//     on malformed input (hostile bytes decode to a typed error, not a crash).
//   - ed25519 uses `verify_strict` (via `Signing::verify`) — no malleable/torsion
//     signatures. P-256 ECDSA verification uses RustCrypto's constant-time backend.

use crate::error::{EntitlementError, Result};

/// Canonical algorithm tag for Ed25519 (the portable device IDENTITY key).
pub const ALG_ED25519: &str = "ed25519";

/// Canonical algorithm tag for NIST P-256 / secp256r1 ECDSA (the non-extractable
/// hardware ATTESTATION key held by Secure Enclave / TPM / CNG).
pub const ALG_P256: &str = "p256";

/// Algorithm assumed when a proof carries no explicit `alg` tag. Pre-3g
/// device-possession proofs are ed25519-only and omit the field entirely; they
/// MUST keep verifying byte-identically, so absent/empty → ed25519.
pub const DEFAULT_SIGNATURE_ALGORITHM: &str = ALG_ED25519;

/// One leaf signature-verification capability.
///
/// Implementations perform PURE public-key verification only. They never generate
/// keys and never see private material — that is the platform provider's job,
/// outside this crate.
pub trait SignatureVerifier: Send + Sync {
    /// The self-describing algorithm tag this capability handles (e.g. `"ed25519"`).
    fn algorithm(&self) -> &str;

    /// Verify `signature_hex` over `message` under `public_key_hex`.
    /// Returns `Ok(())` iff the signature is valid; a typed error otherwise.
    fn verify(&self, message: &[u8], signature_hex: &str, public_key_hex: &str) -> Result<()>;
}

/// Ed25519 leaf capability — delegates to the existing `Signing::verify`
/// (`verify_strict`), so the ed25519 path is unchanged from pre-3g behavior.
pub struct Ed25519Verifier;

impl SignatureVerifier for Ed25519Verifier {
    fn algorithm(&self) -> &str {
        ALG_ED25519
    }

    fn verify(&self, message: &[u8], signature_hex: &str, public_key_hex: &str) -> Result<()> {
        crate::signing::Signing::verify(message, signature_hex, public_key_hex)
    }
}

/// NIST P-256 (secp256r1) ECDSA leaf capability.
///
/// Public key: SEC1 bytes as hex — compressed (33 bytes) or uncompressed (65 bytes,
/// `0x04 || x || y`). Signature: fixed-size `r || s` (64 bytes) as hex.
/// Verification hashes `message` with SHA-256 internally (standard ECDSA-P256).
pub struct P256Verifier;

impl SignatureVerifier for P256Verifier {
    fn algorithm(&self) -> &str {
        ALG_P256
    }

    fn verify(&self, message: &[u8], signature_hex: &str, public_key_hex: &str) -> Result<()> {
        use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};

        let public_key_bytes = hex::decode(public_key_hex.trim())
            .map_err(|_| EntitlementError::invalid_format("p256 public key is not valid hex"))?;
        let verifying_key = VerifyingKey::from_sec1_bytes(&public_key_bytes).map_err(|_| {
            EntitlementError::invalid_format("p256 public key is not a valid SEC1 point")
        })?;

        let signature_bytes = hex::decode(signature_hex.trim())
            .map_err(|_| EntitlementError::invalid_format("p256 signature is not valid hex"))?;
        let signature = Signature::from_slice(&signature_bytes).map_err(|_| {
            EntitlementError::invalid_format("p256 signature is not a valid r||s pair")
        })?;

        verifying_key
            .verify(message, &signature)
            .map_err(|_| EntitlementError::signature_invalid("p256 ECDSA verification failed"))
    }
}

/// The capability map from algorithm tag → leaf verifier.
///
/// `standard()` binds the cryptographic set the platform actually produces.
/// Adding a future algorithm is `register(Box::new(MyVerifier))` at the wiring
/// layer — ZERO change to any dispatcher (the L090 emergence property).
pub struct SignatureVerifierRegistry {
    verifiers: Vec<Box<dyn SignatureVerifier>>,
}

impl SignatureVerifierRegistry {
    /// The standard set: ed25519 (device identity) + P-256 (hardware attestation).
    pub fn standard() -> Self {
        Self {
            verifiers: vec![Box::new(Ed25519Verifier), Box::new(P256Verifier)],
        }
    }

    /// An empty registry — for callers that inject an exact, closed capability set.
    pub fn empty() -> Self {
        Self {
            verifiers: Vec::new(),
        }
    }

    /// Register (or extend with) a leaf verifier. Later registrations shadow
    /// earlier ones for the same tag (last-wins), enabling override in tests/wiring.
    pub fn register(&mut self, verifier: Box<dyn SignatureVerifier>) -> &mut Self {
        self.verifiers.push(verifier);
        self
    }

    /// Resolve the verifier for `algorithm`. Empty/whitespace → the default
    /// algorithm (ed25519). Last-registered wins on tag collision.
    pub fn get(&self, algorithm: &str) -> Option<&dyn SignatureVerifier> {
        let tag = {
            let trimmed = algorithm.trim();
            if trimmed.is_empty() {
                DEFAULT_SIGNATURE_ALGORITHM
            } else {
                trimmed
            }
        };
        self.verifiers
            .iter()
            .rev()
            .map(|boxed| boxed.as_ref())
            .find(|verifier| verifier.algorithm() == tag)
    }

    /// Verify through the capability keyed by `algorithm`. Unknown algorithm →
    /// typed `InvalidFormat` error (never a silent pass).
    pub fn verify(
        &self,
        algorithm: &str,
        message: &[u8],
        signature_hex: &str,
        public_key_hex: &str,
    ) -> Result<()> {
        match self.get(algorithm) {
            Some(verifier) => verifier.verify(message, signature_hex, public_key_hex),
            None => Err(EntitlementError::invalid_format(format!(
                "unknown signature algorithm: {}",
                algorithm.trim()
            ))
            // Name the failure class in the Display message (which renders
            // `code: message`) so the error is self-identifying even when the
            // hint is not surfaced; the hint keeps the specific offending tag.
            .with_message("unknown signature algorithm")),
        }
    }
}

impl Default for SignatureVerifierRegistry {
    fn default() -> Self {
        Self::standard()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use p256::ecdsa::{Signature as P256Signature, SigningKey as P256SigningKey};

    const MSG: &[u8] = b"bitfield.device-possession.v1\x00challenge-bytes";

    fn ed25519_keypair() -> (String, String) {
        // Deterministic seed — test vector only.
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let public_key_hex = hex::encode(signing.verifying_key().to_bytes());
        let signature_hex = hex::encode(signing.sign(MSG).to_bytes());
        (public_key_hex, signature_hex)
    }

    fn p256_keypair() -> (String, String) {
        // Deterministic scalar — test vector only.
        let signing = P256SigningKey::from_bytes((&[9u8; 32]).into()).expect("valid p256 scalar");
        let verifying = signing.verifying_key();
        // Uncompressed SEC1 point (0x04 || x || y).
        let public_key_hex = hex::encode(verifying.to_encoded_point(false).as_bytes());
        let signature: P256Signature = signing.sign(MSG);
        let signature_hex = hex::encode(signature.to_bytes());
        (public_key_hex, signature_hex)
    }

    #[test]
    fn standard_registry_resolves_both_algorithms() {
        let registry = SignatureVerifierRegistry::standard();
        assert_eq!(
            registry.get("ed25519").map(|v| v.algorithm()),
            Some("ed25519")
        );
        assert_eq!(registry.get("p256").map(|v| v.algorithm()), Some("p256"));
    }

    #[test]
    fn empty_algorithm_defaults_to_ed25519() {
        let registry = SignatureVerifierRegistry::standard();
        assert_eq!(registry.get("").map(|v| v.algorithm()), Some("ed25519"));
        assert_eq!(registry.get("   ").map(|v| v.algorithm()), Some("ed25519"));
    }

    #[test]
    fn ed25519_path_verifies_through_registry() {
        let (public_key_hex, signature_hex) = ed25519_keypair();
        let registry = SignatureVerifierRegistry::standard();
        // Explicit tag and empty tag both route to ed25519 and both pass.
        assert!(registry
            .verify("ed25519", MSG, &signature_hex, &public_key_hex)
            .is_ok());
        assert!(registry
            .verify("", MSG, &signature_hex, &public_key_hex)
            .is_ok());
    }

    #[test]
    fn ed25519_rejects_tampered_message() {
        let (public_key_hex, signature_hex) = ed25519_keypair();
        let registry = SignatureVerifierRegistry::standard();
        assert!(registry
            .verify(
                "ed25519",
                b"different message",
                &signature_hex,
                &public_key_hex
            )
            .is_err());
    }

    // L069 EMERGENCE PROOF: a P-256 signature — an algorithm the dispatcher has
    // ZERO special-case code for — verifies through the SAME generic path as
    // ed25519, purely because the proof's `alg` DATA selects the p256 capability.
    #[test]
    fn p256_path_verifies_through_same_generic_dispatcher() {
        let (public_key_hex, signature_hex) = p256_keypair();
        let registry = SignatureVerifierRegistry::standard();
        assert!(registry
            .verify("p256", MSG, &signature_hex, &public_key_hex)
            .is_ok());
    }

    #[test]
    fn p256_rejects_tampered_message() {
        let (public_key_hex, signature_hex) = p256_keypair();
        let registry = SignatureVerifierRegistry::standard();
        assert!(registry
            .verify(
                "p256",
                b"different message",
                &signature_hex,
                &public_key_hex
            )
            .is_err());
    }

    #[test]
    fn cross_algorithm_signature_is_rejected() {
        // A p256 signature presented under the ed25519 tag (and vice versa) fails —
        // no algorithm confusion.
        let (ed_pub, ed_sig) = ed25519_keypair();
        let (p_pub, p_sig) = p256_keypair();
        let registry = SignatureVerifierRegistry::standard();
        assert!(registry.verify("p256", MSG, &ed_sig, &ed_pub).is_err());
        assert!(registry.verify("ed25519", MSG, &p_sig, &p_pub).is_err());
    }

    #[test]
    fn unknown_algorithm_is_typed_error_not_pass() {
        let registry = SignatureVerifierRegistry::standard();
        let err = registry
            .verify("dilithium5", MSG, "00", "00")
            .expect_err("unknown algorithm must not verify");
        assert!(err
            .to_string()
            .to_lowercase()
            .contains("unknown signature algorithm"));
    }

    #[test]
    fn injected_capability_extends_without_dispatcher_change() {
        // The extensibility contract: a new tag becomes verifiable by registering
        // a leaf capability — no change to any dispatch code.
        struct AlwaysValid;
        impl SignatureVerifier for AlwaysValid {
            fn algorithm(&self) -> &str {
                "test-alg"
            }
            fn verify(&self, _m: &[u8], _s: &str, _p: &str) -> Result<()> {
                Ok(())
            }
        }
        let mut registry = SignatureVerifierRegistry::empty();
        registry.register(Box::new(AlwaysValid));
        assert!(registry.verify("test-alg", MSG, "", "").is_ok());
    }
}
