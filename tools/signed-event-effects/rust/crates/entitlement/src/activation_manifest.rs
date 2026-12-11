// /Users/brianakhtar/dev/architect/crates/entitlement/src/activation_manifest.rs
//
// Purpose: the small, device-independent activation manifest that binds a
// runtime lease to a named artifact. It is signed by the ISSUER lease-signing
// key (the SAME key that signs the lease — SP4), so the boot gate can verify
// both against a single `public_key_hex`.
//
// Invariants:
// - The signed bytes are the EXACT `manifest_json` string, verbatim. The issuer
//   route and the boot gate both hash/verify `manifest_json.as_bytes()` DIRECTLY
//   (never a re-serialization), so this type MUST preserve the signed string
//   byte-for-byte. Reconstructing JSON from a struct would risk key-order or
//   whitespace drift and a `ManifestSignatureInvalid` at boot.
// - This manifest is device-independent and static: it names the artifact and
//   schema only. Device binding lives in the LEASE, not here.
// - The bundled `issuer_public_key_hex` is public verification material, not a
//   secret. It only lets the ISSUE-time check pass; final boot trust flows from
//   the issuer's own signing key in the issuer response, not this artifact.

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::signing::Signing;

/// Schema tag carried inside the activation manifest JSON.
pub const ACTIVATION_MANIFEST_SCHEMA: &str = "bitfield.activation.manifest.v1";

/// The structured content of an activation manifest. Provided for typed
/// construction/inspection ONLY — the signed bytes are always the verbatim
/// `SignedActivationManifestFile::manifest_json` string, never a re-serialization
/// of this struct.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivationManifest {
    /// The named artifact this lease authorizes (e.g. `bitfield-studio`).
    pub artifact: String,
    /// Schema tag; equals [`ACTIVATION_MANIFEST_SCHEMA`].
    pub schema: String,
}

/// A signed activation manifest, shipped as a static engine artifact and loaded
/// by the runner to build a `/protected-runtime-permission` request that
/// presents the ISSUER-signed manifest (not the distributor copy manifest).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedActivationManifestFile {
    /// The EXACT canonical JSON string that was signed, stored verbatim (SSOT for
    /// the signed bytes). Example: `{"artifact":"bitfield-studio","schema":"bitfield.activation.manifest.v1"}`.
    pub manifest_json: String,
    /// Detached signature over `manifest_json.as_bytes()` by the issuer key.
    pub signature: String,
    /// Issuer lease-signing public key that produced `signature`. Public material.
    pub issuer_public_key_hex: String,
}

impl SignedActivationManifestFile {
    /// Sign a manifest JSON string verbatim with the issuer private key.
    ///
    /// The `manifest_json` bytes are signed exactly as given — the caller is
    /// responsible for supplying the canonical string (this preserves the
    /// signed-bytes SSOT invariant).
    pub fn sign(manifest_json: impl Into<String>, issuer_private_key_hex: &str) -> Result<Self> {
        let manifest_json = manifest_json.into();
        let signature = Signing::sign(manifest_json.as_bytes(), issuer_private_key_hex)?;
        let issuer_public_key_hex = Signing::public_key_from_private(issuer_private_key_hex)?;
        Ok(Self {
            manifest_json,
            signature,
            issuer_public_key_hex,
        })
    }

    /// Verify the detached signature over the verbatim manifest bytes.
    pub fn verify_signature(&self) -> Result<()> {
        Signing::verify(
            self.manifest_json.as_bytes(),
            self.signature.trim(),
            self.issuer_public_key_hex.trim(),
        )
    }
}

// Crate-boundary coverage lives in `tests/activation_manifest_test.rs` (the
// consumer surface a runner / boot gate actually uses).
