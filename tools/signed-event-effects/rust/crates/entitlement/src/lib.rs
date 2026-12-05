// crates/entitlement/src/lib.rs
//
// Entitlement Crate — L069 Generative Primitive for Commercial Distribution
//
// This crate is the SSOT for generic commercial distribution primitives.
// It handles: bundle creation, validation, signing, encryption, licensing.
//
// Key architectural principles:
// - Physics only: no Society vocabulary (no customer names, product names)
// - L069 generative primitive: PayloadCodec trait is the interface, N implementations
// - SSOT: manifest.json is the canonical source of truth
// - Send + Sync: all types work with async and multi-threaded systems
// - Zero platform dependencies: works on native, WASM, embedded

pub mod activation_license_state;
pub mod activation_manifest;
pub mod activation_runtime_state;
pub mod activation_transport_signing;
pub mod activation_verification;
pub mod attestation_enrollment;
pub mod attestation_possession;
pub mod bundle;
pub mod canonical;
pub mod codec;
pub mod copy_manifest;
pub mod device_possession;
pub mod ecdsa_signature_format;
pub mod entitlements;
pub mod error;
pub mod generated_entitlement_wasm;
pub mod hashing;
pub use json_canonicalization as jcs;
pub mod lease;
pub mod license;
pub mod lockfile;
pub mod manifest;
pub mod migration;
pub mod permission_files;
pub mod rate_limit;
pub mod receipt;
pub mod revocation;
pub mod schema;
pub mod signature_verify;
pub mod signing;
pub mod sync_event;
pub mod telemetry;

// Re-export public API
pub use activation_license_state::{
    ActivationLicenseState, ActivationLicenseStateCode, ACTIVATION_LICENSE_STATE_CODES,
};
pub use activation_manifest::{
    ActivationManifest, SignedActivationManifestFile, ACTIVATION_MANIFEST_SCHEMA,
};
pub use activation_runtime_state::{
    check_activation_at_boundary, evaluate_current_activation_resource_constraints,
    get_activation_state, get_latest_accepted_activation_time, set_activation_booted,
};
pub use activation_transport_signing::{
    generate_activation_transport_keypair_json, sign_activation_envelope_json,
    verify_activation_envelope_json,
};
pub use activation_verification::{
    evaluate_activation_resource_constraints, validate_activation_lease_constraints,
    verify_activation_lease, verify_capabilities_json, ActivationLeaseVerificationInput,
    ActivationVerificationResult, BudgetRequest, ConstraintOutcome, ResourceConstraintCheck,
    ResourceConstraintDecision, ResourceConstraintRequest,
};
pub use attestation_enrollment::{
    build_attestation_enrollment_binding, build_attestation_enrollment_pop_binding,
    verify_attestation_key_enrollment, verify_attestation_key_enrollment_with,
    AttestationEnrollmentInput, AttestationEnrollmentProof, ATTESTATION_ENROLLMENT_DOMAIN,
    ATTESTATION_ENROLLMENT_POP_DOMAIN,
};
pub use attestation_possession::{
    build_attestation_possession_binding, verify_attestation_possession,
    verify_attestation_possession_with, AttestationPossessionInput, AttestationPossessionProof,
    ReattestationTuple, ATTESTATION_POSSESSION_DOMAIN,
};
pub use bundle::{BundleFiles, EntitlementBundle};
pub use canonical::Canonical;
pub use codec::{codec_for_name, AesGcm256Codec, PayloadCodec, PlaintextCodec};
pub use copy_manifest::{
    CopyFileRef, CopyManifestBytes, CopyManifestFile, NamedCopyFileBytes, SignedCopyManifestFile,
    SignedFilesToCopy, SignedFilesToCopyBytes, SignedFilesToCopyFile,
};
pub use device_possession::{
    verify_device_possession, verify_device_possession_with, DevicePossessionInput,
    DevicePossessionProof, DEVICE_POSSESSION_DOMAIN,
};
pub use ecdsa_signature_format::{
    normalize_der_to_rs_hex, normalize_p1363_to_rs_hex, normalize_scalar_pair_to_rs_hex,
    P256_RS_SIGNATURE_LEN, P256_SCALAR_LEN,
};
pub use entitlements::{EntitlementEntry, EntitlementsRegistry, HashRef, RevokedHash};
pub use error::{EntitlementError, EntitlementErrorCode, Result};
pub use generated_entitlement_wasm::{
    generated_entitlement_wasm_files, workspace_root_from_entitlement_manifest,
    write_generated_entitlement_wasm_crate, GeneratedFile,
};
pub use hashing::Hash;
pub use jcs::canonicalize;
pub use lease::Lease;
pub use license::{LicenseState, LicenseValidator};
pub use lockfile::{Lockfile, LockfileArtifact, LockfileDelivery};
pub use manifest::{
    ArtifactEntry, ArtifactKey, ArtifactMetadata, CustomerInfo, GrantConstraint, GrantDescriptor,
    MachineState, Manifest, PublisherInfo, RevocationAction, RevocationResponse, RevocationTable,
    TargetDescriptor,
};
pub use migration::{check_schema, MigrationRegistry, MigrationStep, SchemaCheck, SchemaVersion};
pub use rate_limit::{RateLimitConfig, RateLimitResult};
pub use receipt::DownloadReceipt;
pub use schema::{
    ENTITLEMENTS_SCHEMA, LEASE_SCHEMA, LOCKFILE_SCHEMA, MANIFEST_SCHEMA, RECEIPT_SCHEMA,
};
pub use signature_verify::{
    Ed25519Verifier, P256Verifier, SignatureVerifier, SignatureVerifierRegistry, ALG_ED25519,
    ALG_P256, DEFAULT_SIGNATURE_ALGORITHM,
};
pub use signing::{KeyEntry, KeyRing, Signing};
pub use sync_event::{ClientContext, SyncEvent, SyncOperation, SyncOutcome};
pub use telemetry::{TelemetryConfig, TelemetryEvent, TelemetrySendResult};

#[cfg(test)]
mod integration_tests {
    use super::*;

    #[test]
    fn test_public_api_available() {
        // Verify all public types are accessible
        let _codec = PlaintextCodec;
        let _hash = Hash;
        let _signing = Signing;
    }
}
