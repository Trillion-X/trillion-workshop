// /Users/brianakhtar/dev/architect/crates/check-license-online/src/protected_runtime_permission.rs
//
// Purpose: issue protected-runtime verifier packets and write the local
// permission files consumed by offline runtime checks.
//
// Invariants:
// - Signed lifecycle data selects effect kinds and material keys.
// - Request bodies cannot supply lease fields directly.
// - Local file writes happen only after lease, manifest, device, and epoch
//   binding verification.
// - This module does not restore retired product-control routes.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use bitfield_crypto::Multihash;
use chrono::{Duration, Utc};
use entitlement::{Lease, SignedActivationManifestFile, SignedCopyManifestFile, Signing};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use signed_event_effects::{EffectRecord, Evaluation};
use thiserror::Error;
use uuid::Uuid;

use crate::error::CheckLicenseOnlineError;
use crate::signed_event_effect_state::LoadedSignedEventEffectState;

const DESCRIPTOR_ATTRIBUTE_KEY: &str = "protected_runtime_permission_descriptors";
const LOCAL_DEVICE_IDENTITY_SCHEMA: &str = "protected-runtime.local-device-key";
const LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA: &str =
    "protected-runtime.latest-accepted-revocation-epoch";
const PERMISSIONS_BLOCKED_BEFORE_LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA: &str =
    "protected-runtime.permissions-blocked-before-latest-accepted-revocation-epoch";
const RUNTIME_LEASE_SCHEMA: &str = "entitlement.runtime-lease";

pub const THIS_DEVICE_KEY_FILE: &str = "this-device.key";
// The 7 activation-permission file names are the writer/reader contract shared
// with the boot gate; they are defined ONCE in entitlement (SSOT / L063) and
// re-exported here so existing importers of this module path keep working.
pub use entitlement::permission_files::{
    DEVICE_PUBLIC_KEY_HASH_FILE, LATEST_ACCEPTED_REVOCATION_EPOCH_FILE, PERMISSION_FILE,
    PERMISSION_MANIFEST_FILE, PERMISSION_MANIFEST_SIGNATURE_FILE, PERMISSION_SIGNATURE_FILE,
    PUBLISHER_KEY_FILE,
};
const SCHEMA_LESS_ACCEPTED_REVOCATION_EPOCH_SOURCE_FILE: &str =
    "old-permissions-already-blocked.json";

pub type LocalResult<T> = std::result::Result<T, LocalProtectedRuntimePermissionError>;

/// A pluggable revocation-epoch floor (CF4): given `(license_account_id, resource_id)`
/// it returns the current revocation high-water mark for that scope. Injected as a
/// capability so this crypto module stays agnostic of the signed-event ledger that
/// computes it (`revocation::current_revocation_epoch`).
pub type RevocationEpochFloor<'a> = &'a dyn Fn(&str, &str) -> u64;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProtectedRuntimeVerifierInput {
    pub lease: Lease,
    pub lease_signature: String,
    pub manifest_json: String,
    pub manifest_signature: String,
    pub manifest_public_key_hex: String,
    pub public_key_hex: String,
    pub device_public_key_hash: String,
    pub manifest_hash: String,
    pub revocation_epoch: u64,
    pub resource_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtectedRuntimePermissionRequest {
    #[serde(default)]
    pub descriptor_id: Option<String>,
    /// Self-describing selector (L090): when `descriptor_id` is None and more than one
    /// protected-runtime descriptor is configured, the request names the effect kind it
    /// needs (e.g. the runtime-lease caller asks for its `runtime_permission` descriptor)
    /// so the issuer can disambiguate without the caller pinning a bundle-specific
    /// `descriptor_id`. `None` preserves the historical single-descriptor behaviour. The
    /// value only *selects* among issuer-signed descriptors — it can never inject one — so
    /// it grants no privilege the bundle did not already sign.
    #[serde(default)]
    pub effect_kind: Option<String>,
    #[serde(default)]
    pub effect_id: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub object: Option<String>,
    pub device_public_key_hash: String,
    pub manifest_json: String,
    pub manifest_signature: String,
    pub manifest_public_key_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtectedRuntimePermissionResponse {
    pub effect_id: String,
    pub verifier_input: ProtectedRuntimeVerifierInput,
}

#[derive(Debug, Clone, Deserialize)]
struct ProtectedRuntimePermissionDescriptorSet {
    descriptors: Vec<ProtectedRuntimePermissionDescriptor>,
}

#[derive(Debug, Clone, Deserialize)]
struct ProtectedRuntimePermissionDescriptor {
    descriptor_id: String,
    effect_kind: String,
    material_keys: ProtectedRuntimeLeaseMaterialKeys,
    lease: ProtectedRuntimeLeaseSettings,
}

#[derive(Debug, Clone, Deserialize)]
struct ProtectedRuntimeLeaseMaterialKeys {
    license_account_id: String,
    activation_id: String,
    grant_id: String,
    device_public_key_hash: String,
    manifest_hash: String,
    resource_id: String,
    revocation_epoch: String,
    // Device-cap enforcement is OPT-IN per descriptor (A5). A descriptor sets this material key only
    // when it wants to cap devices; absent => no cap configured => unlimited (pre-A5 behavior). Making it
    // required would break every descriptor authored before the device-count feature (L083/L089).
    #[serde(default)]
    max_devices: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct ProtectedRuntimeLeaseSettings {
    issuer_key_id: String,
    expires_after_seconds: i64,
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default)]
    allowed_origins: Vec<String>,
    #[serde(default)]
    allowed_environments: Vec<String>,
    #[serde(default)]
    allowed_bundle_ids: Vec<String>,
}

#[derive(Debug, Error)]
pub enum LocalProtectedRuntimePermissionError {
    #[error("I/O failed for {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("local protected-runtime data is invalid: {0}")]
    Invalid(String),
    #[error("local protected-runtime verification failed: {0}")]
    Verification(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalDeviceIdentity {
    pub schema: String,
    pub key_kind: String,
    pub private_key_hex: String,
    pub public_key_hex: String,
    pub device_public_key_hash: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
struct LocalDeviceIdentityFileContents {
    #[serde(default)]
    schema: Option<String>,
    key_kind: String,
    private_key_hex: String,
    public_key_hex: String,
    device_public_key_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LatestAcceptedRevocationEpoch {
    pub schema: String,
    pub latest_accepted_revocation_epoch: u64,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
struct PreviousAcceptedRevocationEpochSourceFileContents {
    #[serde(default)]
    schema: Option<String>,
    persisted_revocation_epoch: u64,
}

#[derive(Debug, Clone)]
pub struct WriteLocalPermissionFilesInput {
    pub check_license_root: PathBuf,
    pub verifier_input: ProtectedRuntimeVerifierInput,
    pub minimum_revocation_epoch: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WriteLocalPermissionFilesReport {
    pub success: bool,
    pub check_license_root: String,
    pub device_public_key_hash: String,
    pub manifest_hash: String,
    pub resource_id: String,
    pub revocation_epoch: u64,
    pub files_written: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VerifyLocalPermissionFilesReport {
    pub success: bool,
    pub check_license_root: String,
    pub device_public_key_hash: String,
    pub manifest_hash: String,
    pub resource_id: String,
    pub revocation_epoch: u64,
}

pub fn issue_protected_runtime_permission(
    state: &LoadedSignedEventEffectState,
    evaluation: &Evaluation,
    request: ProtectedRuntimePermissionRequest,
    signing_key_hex: &str,
    // CF4 (SP3 at issuance): when `Some`, the minted lease's revocation_epoch is raised
    // to `max(effect_epoch, floor(license_account_id, resource_id))`, so a re-subscribed
    // lease is never below the account+resource revocation high-water mark a client has
    // already advanced to. `None` reproduces the historical byte-for-byte behavior.
    revocation_epoch_floor: Option<RevocationEpochFloor>,
) -> Result<ProtectedRuntimePermissionResponse, CheckLicenseOnlineError> {
    let descriptor = select_descriptor(
        state,
        request.descriptor_id.as_deref(),
        request.effect_kind.as_deref(),
    )?;
    require_hash("device_public_key_hash", &request.device_public_key_hash)?;
    let manifest_hash = Multihash::hash(request.manifest_json.as_bytes()).to_code_hex();
    let public_key_hex = Signing::public_key_from_private(signing_key_hex).map_err(|error| {
        CheckLicenseOnlineError::internal_error(format!(
            "protected-runtime public key derivation failed: {}",
            error
        ))
    })?;
    require_public_key("manifest_public_key_hex", &request.manifest_public_key_hex)?;
    Signing::verify(
        request.manifest_json.as_bytes(),
        request.manifest_signature.trim(),
        request.manifest_public_key_hex.trim(),
    )
    .map_err(|error| {
        CheckLicenseOnlineError::policy_data_invalid(format!(
            "protected-runtime manifest signature verification failed: {}",
            error
        ))
    })?;

    let effect = select_effect(&descriptor, evaluation, &request, &manifest_hash)?;
    let device_public_key_hash =
        material_string(effect, &descriptor.material_keys.device_public_key_hash)?;
    if device_public_key_hash != request.device_public_key_hash {
        return Err(CheckLicenseOnlineError::access_denied(
            "protected-runtime effect is not bound to the requesting device",
        ));
    }
    let effect_manifest_hash = material_string(effect, &descriptor.material_keys.manifest_hash)?;
    if effect_manifest_hash != manifest_hash {
        return Err(CheckLicenseOnlineError::access_denied(
            "protected-runtime effect is not bound to the requested manifest",
        ));
    }

    let license_account_id = material_string(effect, &descriptor.material_keys.license_account_id)?;

    // Check device limit ONLY when the descriptor opts into a cap (configures the max_devices material
    // key). Descriptors without it predate the device-count feature => unlimited (no cap check), so an
    // A5-enabled issuer still issues leases for existing cap-less descriptors instead of 400-ing.
    if let Some(max_devices_key) = descriptor.material_keys.max_devices.as_deref() {
        let max_devices = material_u64(effect, max_devices_key, "max_devices")?;
        enforce_device_limit(
            evaluation,
            &descriptor.effect_kind,
            &license_account_id,
            &request.device_public_key_hash,
            max_devices,
        )?;
    }

    let base_revocation_epoch = material_u64(
        effect,
        &descriptor.material_keys.revocation_epoch,
        "revocation_epoch",
    )?;
    let resource_id = material_string(effect, &descriptor.material_keys.resource_id)?;
    // SP3 at issuance: floor the epoch to the account+resource revocation high-water
    // mark. When no floor is provided the effect's own epoch is used unchanged (L101).
    let revocation_epoch = match revocation_epoch_floor {
        Some(floor) => base_revocation_epoch.max(floor(&license_account_id, &resource_id)),
        None => base_revocation_epoch,
    };
    let issued_at = Utc::now();
    let expires_after =
        Duration::try_seconds(descriptor.lease.expires_after_seconds).ok_or_else(|| {
            CheckLicenseOnlineError::policy_data_invalid("expires_after_seconds is out of range")
        })?;
    if descriptor.lease.expires_after_seconds <= 0 {
        return Err(CheckLicenseOnlineError::policy_data_invalid(
            "expires_after_seconds must be greater than zero",
        ));
    }
    let lease = Lease {
        schema: RUNTIME_LEASE_SCHEMA.to_string(),
        license_account_id: license_account_id.clone(),
        activation_id: material_string(effect, &descriptor.material_keys.activation_id)?,
        device_public_key_hash,
        manifest_hash,
        policy_hash: state.lifecycle_projection_set.graph_hash.clone(),
        revocation_epoch,
        grant_id: material_string(effect, &descriptor.material_keys.grant_id)?,
        resource_id: resource_id.clone(),
        capabilities: descriptor.lease.capabilities.clone(),
        allowed_origins: descriptor.lease.allowed_origins.clone(),
        allowed_environments: descriptor.lease.allowed_environments.clone(),
        allowed_bundle_ids: descriptor.lease.allowed_bundle_ids.clone(),
        lease_constraints: Vec::new(),
        issued_at: issued_at.to_rfc3339(),
        expires_at: Some((issued_at + expires_after).to_rfc3339()),
        issuer_key_id: descriptor.lease.issuer_key_id.clone(),
    };
    lease
        .validate()
        .map_err(|error| CheckLicenseOnlineError::policy_data_invalid(error.message))?;
    let lease_signature = lease.sign(signing_key_hex).map_err(|error| {
        CheckLicenseOnlineError::internal_error(format!(
            "protected-runtime lease signing failed: {}",
            error
        ))
    })?;
    Ok(ProtectedRuntimePermissionResponse {
        effect_id: effect.effect_id.clone(),
        verifier_input: ProtectedRuntimeVerifierInput {
            lease,
            lease_signature,
            manifest_json: request.manifest_json,
            manifest_signature: request.manifest_signature.trim().to_string(),
            manifest_public_key_hex: request.manifest_public_key_hex.trim().to_string(),
            public_key_hex,
            device_public_key_hash: request.device_public_key_hash,
            manifest_hash: effect_manifest_hash,
            revocation_epoch,
            resource_id: resource_id.clone(),
        },
    })
}

pub fn verifier_request_from_copy_manifest(
    signed_copy_manifest: &SignedCopyManifestFile,
    copy_manifest_public_key_hex: &str,
    identity: &LocalDeviceIdentity,
    descriptor_id: Option<String>,
    effect_kind: Option<String>,
    effect_id: Option<String>,
    subject: Option<String>,
    object: Option<String>,
) -> LocalResult<ProtectedRuntimePermissionRequest> {
    require_local_public_key("copy-manifest public key", copy_manifest_public_key_hex)?;
    let manifest_json = String::from_utf8(
        signed_copy_manifest
            .copy_manifest
            .canonical_bytes()
            .map_err(|error| LocalProtectedRuntimePermissionError::Invalid(error.message))?,
    )
    .map_err(|error| LocalProtectedRuntimePermissionError::Invalid(error.to_string()))?;
    Ok(ProtectedRuntimePermissionRequest {
        descriptor_id,
        effect_kind,
        effect_id,
        subject,
        object,
        device_public_key_hash: identity.device_public_key_hash.clone(),
        manifest_json,
        manifest_signature: signed_copy_manifest.signature.clone(),
        manifest_public_key_hex: copy_manifest_public_key_hex.trim().to_string(),
    })
}

/// Build a permission request that presents the small, ISSUER-signed activation
/// manifest — NOT the distributor-signed app-open copy manifest.
///
/// This is the correct manifest source for self-service runtime activation: the
/// boot gate verifies the manifest signature against the issuer key (the same key
/// that signs the lease, SP4), so a copy-manifest-derived request would fail with
/// `ManifestSignatureInvalid`. The manifest JSON is passed through verbatim so its
/// signed bytes are reproduced exactly (the issue route and boot gate both hash
/// and verify `manifest_json.as_bytes()` directly).
///
/// `descriptor_id` selects among issuer-signed descriptors (e.g.
/// `runtime-permission-trial`); it can only *select* a descriptor the bundle
/// already signed, never inject one, so it grants no privilege on its own.
pub fn verifier_request_from_activation_manifest(
    signed_activation_manifest: &SignedActivationManifestFile,
    identity: &LocalDeviceIdentity,
    descriptor_id: Option<String>,
    effect_kind: Option<String>,
    effect_id: Option<String>,
    subject: Option<String>,
    object: Option<String>,
) -> LocalResult<ProtectedRuntimePermissionRequest> {
    require_local_public_key(
        "activation-manifest issuer public key",
        &signed_activation_manifest.issuer_public_key_hex,
    )?;
    // Fail fast locally if the shipped artifact is internally inconsistent, so a
    // tampered/stale manifest is rejected before any issuer round-trip.
    signed_activation_manifest
        .verify_signature()
        .map_err(|error| LocalProtectedRuntimePermissionError::Invalid(error.message))?;
    Ok(ProtectedRuntimePermissionRequest {
        descriptor_id,
        effect_kind,
        effect_id,
        subject,
        object,
        device_public_key_hash: identity.device_public_key_hash.clone(),
        manifest_json: signed_activation_manifest.manifest_json.clone(),
        manifest_signature: signed_activation_manifest.signature.trim().to_string(),
        manifest_public_key_hex: signed_activation_manifest
            .issuer_public_key_hex
            .trim()
            .to_string(),
    })
}

pub fn ensure_device_identity(check_license_root: &Path) -> LocalResult<LocalDeviceIdentity> {
    fs::create_dir_all(check_license_root).map_err(|source| {
        LocalProtectedRuntimePermissionError::Io {
            path: check_license_root.display().to_string(),
            source,
        }
    })?;
    let path = check_license_root.join(THIS_DEVICE_KEY_FILE);
    if path.exists() {
        let (identity, requires_canonical_write) = read_existing_device_identity(&path)?;
        if requires_canonical_write {
            write_json_atomically(&path, &identity)?;
        }
        return Ok(identity);
    }

    let private_key_hex = hex::encode(new_device_seed());
    let public_key_hex = Signing::public_key_from_private(&private_key_hex)
        .map_err(|error| LocalProtectedRuntimePermissionError::Invalid(error.message))?;
    let device_public_key_hash = device_public_key_hash_for_public_key(&public_key_hex)?;
    let identity = LocalDeviceIdentity {
        schema: LOCAL_DEVICE_IDENTITY_SCHEMA.to_string(),
        key_kind: "ed25519-private-seed-hex".to_string(),
        private_key_hex,
        public_key_hex,
        device_public_key_hash,
    };
    validate_device_identity(&identity)?;
    write_json_atomically(&path, &identity)?;
    Ok(identity)
}

pub fn write_local_permission_files(
    input: WriteLocalPermissionFilesInput,
) -> LocalResult<WriteLocalPermissionFilesReport> {
    fs::create_dir_all(&input.check_license_root).map_err(|source| {
        LocalProtectedRuntimePermissionError::Io {
            path: input.check_license_root.display().to_string(),
            source,
        }
    })?;
    let identity = ensure_device_identity(&input.check_license_root)?;
    let accepted_revocation_epoch =
        read_latest_accepted_revocation_epoch(&input.check_license_root)?;
    verify_verifier_input(
        &input.verifier_input,
        &identity.device_public_key_hash,
        accepted_revocation_epoch.latest_accepted_revocation_epoch,
        input.minimum_revocation_epoch,
    )?;

    let next_revocation_epoch = accepted_revocation_epoch
        .latest_accepted_revocation_epoch
        .max(input.verifier_input.revocation_epoch);
    let next_accepted_revocation_epoch = LatestAcceptedRevocationEpoch {
        schema: LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA.to_string(),
        latest_accepted_revocation_epoch: next_revocation_epoch,
    };

    let lease_json = input
        .verifier_input
        .lease
        .to_json_string()
        .map_err(|error| LocalProtectedRuntimePermissionError::Invalid(error.message))?;
    let files = [
        (PERMISSION_FILE, lease_json),
        (
            PERMISSION_SIGNATURE_FILE,
            input.verifier_input.lease_signature.trim().to_string(),
        ),
        (
            PERMISSION_MANIFEST_FILE,
            input.verifier_input.manifest_json.clone(),
        ),
        (
            PERMISSION_MANIFEST_SIGNATURE_FILE,
            input.verifier_input.manifest_signature.trim().to_string(),
        ),
        (
            PUBLISHER_KEY_FILE,
            input.verifier_input.public_key_hex.trim().to_string(),
        ),
        (
            DEVICE_PUBLIC_KEY_HASH_FILE,
            input
                .verifier_input
                .device_public_key_hash
                .trim()
                .to_string(),
        ),
    ];

    let mut files_written = Vec::new();
    for (name, contents) in files {
        write_text_atomically(&input.check_license_root.join(name), &contents)?;
        files_written.push(name.to_string());
    }
    write_json_atomically(
        &input
            .check_license_root
            .join(LATEST_ACCEPTED_REVOCATION_EPOCH_FILE),
        &next_accepted_revocation_epoch,
    )?;
    files_written.push(LATEST_ACCEPTED_REVOCATION_EPOCH_FILE.to_string());

    Ok(WriteLocalPermissionFilesReport {
        success: true,
        check_license_root: input.check_license_root.display().to_string(),
        device_public_key_hash: input.verifier_input.device_public_key_hash,
        manifest_hash: input.verifier_input.manifest_hash,
        resource_id: input.verifier_input.resource_id,
        revocation_epoch: input.verifier_input.revocation_epoch,
        files_written,
    })
}

pub fn verify_local_permission_files(
    check_license_root: &Path,
    manifest_public_key_hex: &str,
    expected_manifest_json: &str,
    minimum_revocation_epoch: Option<u64>,
) -> LocalResult<VerifyLocalPermissionFilesReport> {
    let identity = ensure_device_identity(check_license_root)?;
    let accepted_revocation_epoch = read_latest_accepted_revocation_epoch(check_license_root)?;
    let lease: Lease = read_json(&check_license_root.join(PERMISSION_FILE))?;
    let lease_signature = read_text(&check_license_root.join(PERMISSION_SIGNATURE_FILE))?;
    let manifest_json = read_text(&check_license_root.join(PERMISSION_MANIFEST_FILE))?;
    if manifest_json != expected_manifest_json {
        return Err(LocalProtectedRuntimePermissionError::Verification(
            "local permission manifest does not match requested manifest".to_string(),
        ));
    }
    let manifest_signature =
        read_text(&check_license_root.join(PERMISSION_MANIFEST_SIGNATURE_FILE))?;
    let public_key_hex = read_text(&check_license_root.join(PUBLISHER_KEY_FILE))?;
    let device_public_key_hash = read_text(&check_license_root.join(DEVICE_PUBLIC_KEY_HASH_FILE))?
        .trim()
        .to_string();
    let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();
    let verifier_input = ProtectedRuntimeVerifierInput {
        resource_id: lease.resource_id.clone(),
        revocation_epoch: lease.revocation_epoch,
        lease,
        lease_signature: lease_signature.trim().to_string(),
        manifest_json,
        manifest_signature: manifest_signature.trim().to_string(),
        manifest_public_key_hex: manifest_public_key_hex.trim().to_string(),
        public_key_hex: public_key_hex.trim().to_string(),
        device_public_key_hash,
        manifest_hash,
    };
    verify_verifier_input(
        &verifier_input,
        &identity.device_public_key_hash,
        accepted_revocation_epoch.latest_accepted_revocation_epoch,
        minimum_revocation_epoch,
    )?;
    Ok(VerifyLocalPermissionFilesReport {
        success: true,
        check_license_root: check_license_root.display().to_string(),
        device_public_key_hash: verifier_input.device_public_key_hash,
        manifest_hash: verifier_input.manifest_hash,
        resource_id: verifier_input.resource_id,
        revocation_epoch: verifier_input.revocation_epoch,
    })
}

pub fn device_public_key_hash_for_public_key(public_key_hex: &str) -> LocalResult<String> {
    let public_key_bytes = hex::decode(public_key_hex.trim()).map_err(|_| {
        LocalProtectedRuntimePermissionError::Invalid(
            "public key must be hex-encoded bytes".to_string(),
        )
    })?;
    Ok(Multihash::hash(&public_key_bytes).to_code_hex())
}

fn enforce_device_limit(
    evaluation: &Evaluation,
    effect_kind: &str,
    license_account_id: &str,
    requesting_device_hash: &str,
    max_devices: u64,
) -> Result<(), CheckLicenseOnlineError> {
    // Count distinct active device hashes for this account and effect kind
    let active_device_hashes =
        count_active_device_hashes(evaluation, effect_kind, license_account_id)?;

    // Check if the requesting device is already in the active set (idempotent)
    let is_existing_device = active_device_hashes.contains(requesting_device_hash);

    if !is_existing_device && active_device_hashes.len() >= max_devices as usize {
        return Err(CheckLicenseOnlineError::device_limit_exceeded(max_devices));
    }

    Ok(())
}

fn count_active_device_hashes(
    evaluation: &Evaluation,
    effect_kind: &str,
    license_account_id: &str,
) -> Result<HashSet<String>, CheckLicenseOnlineError> {
    let mut device_hashes = std::collections::HashSet::new();

    for effect in &evaluation.effects {
        // Only consider effects of the matching kind
        if effect.kind != effect_kind {
            continue;
        }

        // Extract the license_account_id from the effect material
        if !matches!(effect.material.get("license_account_id"), Some(Value::String(id)) if id == license_account_id)
        {
            continue;
        }

        // Extract the device_public_key_hash from the effect material
        let device_hash = match effect.material.get("device_public_key_hash") {
            Some(Value::String(hash)) if !hash.trim().is_empty() => hash.trim().to_string(),
            _ => continue,
        };

        device_hashes.insert(device_hash);
    }

    Ok(device_hashes)
}

fn select_descriptor(
    state: &LoadedSignedEventEffectState,
    descriptor_id: Option<&str>,
    effect_kind: Option<&str>,
) -> Result<ProtectedRuntimePermissionDescriptor, CheckLicenseOnlineError> {
    let value = state
        .bundle
        .lifecycle_graph
        .attributes
        .get(DESCRIPTOR_ATTRIBUTE_KEY)
        .ok_or_else(|| {
            CheckLicenseOnlineError::policy_data_invalid(format!(
                "lifecycle graph missing {DESCRIPTOR_ATTRIBUTE_KEY}"
            ))
        })?;
    let set: ProtectedRuntimePermissionDescriptorSet = serde_json::from_value(value.clone())
        .map_err(|error| {
            CheckLicenseOnlineError::policy_data_invalid(format!(
                "{DESCRIPTOR_ATTRIBUTE_KEY} is invalid: {error}"
            ))
        })?;
    select_descriptor_from_set(set, descriptor_id, effect_kind)
}

/// Pure descriptor selection — extracted so the disambiguation rules are unit-testable
/// without a full `LoadedSignedEventEffectState`. Precedence: explicit `descriptor_id` >
/// self-describing `effect_kind` filter > the historical single-descriptor default.
fn select_descriptor_from_set(
    set: ProtectedRuntimePermissionDescriptorSet,
    descriptor_id: Option<&str>,
    effect_kind: Option<&str>,
) -> Result<ProtectedRuntimePermissionDescriptor, CheckLicenseOnlineError> {
    if set.descriptors.is_empty() {
        return Err(CheckLicenseOnlineError::policy_data_invalid(format!(
            "{DESCRIPTOR_ATTRIBUTE_KEY}.descriptors must not be empty"
        )));
    }
    if let Some(descriptor_id) = descriptor_id {
        return set
            .descriptors
            .into_iter()
            .find(|descriptor| descriptor.descriptor_id == descriptor_id)
            .ok_or_else(|| {
                CheckLicenseOnlineError::policy_data_invalid(format!(
                    "protected-runtime descriptor not found: {descriptor_id}"
                ))
            });
    }
    // Self-describing disambiguation (L090): when the caller did not pin a
    // descriptor_id but named the effect kind it needs, select the descriptor whose
    // signed effect_kind matches. This lets one bundle carry both an account
    // `activation_count` descriptor and a per-device `runtime_permission` descriptor
    // while the runtime-lease caller (which sends effect_kind = "runtime_permission")
    // still resolves unambiguously. The request only *selects* among issuer-signed
    // descriptors — it cannot introduce one — so no privilege is granted that the
    // bundle did not already sign.
    if let Some(effect_kind) = effect_kind {
        let mut matches: Vec<ProtectedRuntimePermissionDescriptor> = set
            .descriptors
            .into_iter()
            .filter(|descriptor| descriptor.effect_kind == effect_kind)
            .collect();
        return match matches.len() {
            1 => Ok(matches.remove(0)),
            0 => Err(CheckLicenseOnlineError::policy_data_invalid(format!(
                "no protected-runtime descriptor with effect_kind: {effect_kind}"
            ))),
            _ => Err(CheckLicenseOnlineError::invalid_request(
                "descriptor_id is required when multiple descriptors share the requested effect_kind",
            )),
        };
    }
    if set.descriptors.len() != 1 {
        return Err(CheckLicenseOnlineError::invalid_request(
            "descriptor_id is required when multiple protected-runtime descriptors are configured",
        ));
    }
    Ok(set.descriptors.into_iter().next().expect("descriptor"))
}

fn select_effect<'a>(
    descriptor: &ProtectedRuntimePermissionDescriptor,
    evaluation: &'a Evaluation,
    request: &ProtectedRuntimePermissionRequest,
    manifest_hash: &str,
) -> Result<&'a EffectRecord, CheckLicenseOnlineError> {
    let selector_matches = evaluation
        .effects
        .iter()
        .filter(|effect| effect.kind == descriptor.effect_kind)
        .filter(|effect| {
            request
                .effect_id
                .as_ref()
                .is_none_or(|effect_id| &effect.effect_id == effect_id)
        })
        .filter(|effect| {
            request
                .subject
                .as_ref()
                .is_none_or(|subject| effect.subject.as_ref() == Some(subject))
        })
        .filter(|effect| {
            request
                .object
                .as_ref()
                .is_none_or(|object| effect.object.as_ref() == Some(object))
        })
        .collect::<Vec<_>>();

    let mut device_matches = Vec::new();
    for effect in selector_matches {
        let device_public_key_hash =
            material_string(effect, &descriptor.material_keys.device_public_key_hash)?;
        if device_public_key_hash == request.device_public_key_hash {
            device_matches.push(effect);
        }
    }
    if device_matches.is_empty() {
        return Err(CheckLicenseOnlineError::access_denied(
            "protected-runtime effect is not bound to the requesting device",
        ));
    }

    let mut matches = Vec::new();
    for effect in device_matches {
        let effect_manifest_hash =
            material_string(effect, &descriptor.material_keys.manifest_hash)?;
        if effect_manifest_hash == manifest_hash {
            matches.push(effect);
        }
    }
    match matches.as_slice() {
        [effect] => Ok(*effect),
        [] => Err(CheckLicenseOnlineError::access_denied(
            "protected-runtime effect is not bound to the requested manifest",
        )),
        _ => Err(CheckLicenseOnlineError::invalid_request(
            "protected-runtime effect selector matched multiple effects",
        )),
    }
}

fn material_string(effect: &EffectRecord, key: &str) -> Result<String, CheckLicenseOnlineError> {
    match effect.material.get(key) {
        Some(Value::String(value)) if !value.trim().is_empty() => Ok(value.trim().to_string()),
        Some(Value::Number(value)) => Ok(value.to_string()),
        Some(Value::Bool(value)) => Ok(value.to_string()),
        _ => Err(CheckLicenseOnlineError::policy_data_invalid(format!(
            "effect {} material key {key} must be a scalar",
            effect.effect_id
        ))),
    }
}

fn material_u64(
    effect: &EffectRecord,
    key: &str,
    field: &'static str,
) -> Result<u64, CheckLicenseOnlineError> {
    let value = material_string(effect, key)?;
    value.parse::<u64>().map_err(|_| {
        CheckLicenseOnlineError::policy_data_invalid(format!(
            "effect {} material key {key} must parse as {field}",
            effect.effect_id
        ))
    })
}

fn require_hash(field: &'static str, value: &str) -> Result<(), CheckLicenseOnlineError> {
    Multihash::from_code_hex(value)
        .map(|_| ())
        .map_err(|_| CheckLicenseOnlineError::invalid_request(format!("{field} is invalid")))
}

fn require_public_key(field: &'static str, value: &str) -> Result<(), CheckLicenseOnlineError> {
    if Signing::is_valid_public_key_format(value.trim()) {
        Ok(())
    } else {
        Err(CheckLicenseOnlineError::invalid_request(format!(
            "{field} is invalid"
        )))
    }
}

fn require_local_public_key(field: &'static str, value: &str) -> LocalResult<()> {
    if Signing::is_valid_public_key_format(value.trim()) {
        Ok(())
    } else {
        Err(LocalProtectedRuntimePermissionError::Invalid(format!(
            "{field} is invalid"
        )))
    }
}

fn verify_verifier_input(
    input: &ProtectedRuntimeVerifierInput,
    actual_device_public_key_hash: &str,
    latest_accepted_revocation_epoch: u64,
    minimum_revocation_epoch: Option<u64>,
) -> LocalResult<()> {
    input
        .lease
        .validate()
        .map_err(|error| LocalProtectedRuntimePermissionError::Verification(error.message))?;
    input
        .lease
        .verify(input.lease_signature.trim(), input.public_key_hex.trim())
        .map_err(|error| LocalProtectedRuntimePermissionError::Verification(error.message))?;
    Signing::verify(
        input.manifest_json.as_bytes(),
        input.manifest_signature.trim(),
        input.manifest_public_key_hex.trim(),
    )
    .map_err(|error| LocalProtectedRuntimePermissionError::Verification(error.message))?;

    let actual_manifest_hash = Multihash::hash(input.manifest_json.as_bytes()).to_code_hex();
    if actual_manifest_hash != input.manifest_hash {
        return Err(LocalProtectedRuntimePermissionError::Verification(format!(
            "manifest_hash mismatch: packet {}, actual {}",
            input.manifest_hash, actual_manifest_hash
        )));
    }
    if input.lease.manifest_hash != input.manifest_hash {
        return Err(LocalProtectedRuntimePermissionError::Verification(
            "lease manifest_hash does not match verifier_input manifest_hash".to_string(),
        ));
    }
    if input.lease.device_public_key_hash != input.device_public_key_hash {
        return Err(LocalProtectedRuntimePermissionError::Verification(
            "lease device_public_key_hash does not match verifier_input device_public_key_hash"
                .to_string(),
        ));
    }
    if input.device_public_key_hash != actual_device_public_key_hash {
        return Err(LocalProtectedRuntimePermissionError::Verification(
            "verifier_input device_public_key_hash does not match this-device.key".to_string(),
        ));
    }
    if input.lease.revocation_epoch != input.revocation_epoch {
        return Err(LocalProtectedRuntimePermissionError::Verification(
            "lease revocation_epoch does not match verifier_input revocation_epoch".to_string(),
        ));
    }
    if input.lease.resource_id != input.resource_id {
        return Err(LocalProtectedRuntimePermissionError::Verification(
            "lease resource_id does not match verifier_input resource_id".to_string(),
        ));
    }
    if input.revocation_epoch < latest_accepted_revocation_epoch {
        return Err(LocalProtectedRuntimePermissionError::Verification(format!(
            "revocation_epoch {} is older than latest accepted revocation epoch {}",
            input.revocation_epoch, latest_accepted_revocation_epoch
        )));
    }
    if let Some(minimum) = minimum_revocation_epoch {
        if input.revocation_epoch < minimum {
            return Err(LocalProtectedRuntimePermissionError::Verification(format!(
                "revocation_epoch {} is older than required {}",
                input.revocation_epoch, minimum
            )));
        }
    }
    Ok(())
}

fn read_existing_device_identity(path: &Path) -> LocalResult<(LocalDeviceIdentity, bool)> {
    let file_contents: LocalDeviceIdentityFileContents = read_json(path)?;
    let requires_canonical_write = file_contents.schema.is_none();
    let schema = match file_contents.schema {
        Some(schema) if schema == LOCAL_DEVICE_IDENTITY_SCHEMA => schema,
        Some(_) => {
            return Err(LocalProtectedRuntimePermissionError::Invalid(
                "this-device.key schema is not the active local device identity schema".to_string(),
            ));
        }
        None => LOCAL_DEVICE_IDENTITY_SCHEMA.to_string(),
    };
    let identity = LocalDeviceIdentity {
        schema,
        key_kind: file_contents.key_kind,
        private_key_hex: file_contents.private_key_hex,
        public_key_hex: file_contents.public_key_hex,
        device_public_key_hash: file_contents.device_public_key_hash,
    };
    validate_device_identity(&identity)?;
    Ok((identity, requires_canonical_write))
}

fn validate_device_identity(identity: &LocalDeviceIdentity) -> LocalResult<()> {
    if identity.schema != LOCAL_DEVICE_IDENTITY_SCHEMA {
        return Err(LocalProtectedRuntimePermissionError::Invalid(
            "this-device.key schema is not the active local device identity schema".to_string(),
        ));
    }
    if identity.key_kind != "ed25519-private-seed-hex" {
        return Err(LocalProtectedRuntimePermissionError::Invalid(
            "this-device.key key_kind must be ed25519-private-seed-hex".to_string(),
        ));
    }
    let public_key_hex = Signing::public_key_from_private(&identity.private_key_hex)
        .map_err(|error| LocalProtectedRuntimePermissionError::Invalid(error.message))?;
    if public_key_hex != identity.public_key_hex {
        return Err(LocalProtectedRuntimePermissionError::Invalid(
            "this-device.key public key does not match private key".to_string(),
        ));
    }
    let expected_hash = device_public_key_hash_for_public_key(&identity.public_key_hex)?;
    if expected_hash != identity.device_public_key_hash {
        return Err(LocalProtectedRuntimePermissionError::Invalid(
            "this-device.key device_public_key_hash does not match public key".to_string(),
        ));
    }
    Ok(())
}

fn read_latest_accepted_revocation_epoch(
    check_license_root: &Path,
) -> LocalResult<LatestAcceptedRevocationEpoch> {
    let path = check_license_root.join(LATEST_ACCEPTED_REVOCATION_EPOCH_FILE);
    let previous_source_path =
        check_license_root.join(SCHEMA_LESS_ACCEPTED_REVOCATION_EPOCH_SOURCE_FILE);
    if path.exists() {
        let active_file_contents: LatestAcceptedRevocationEpoch = read_json(&path)?;
        if active_file_contents.schema != LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA {
            return Err(LocalProtectedRuntimePermissionError::Invalid(
                "latest-accepted-revocation-epoch.json schema is not the active schema".to_string(),
            ));
        }
        delete_previous_accepted_revocation_epoch_source_file_if_present(&previous_source_path)?;
        return Ok(active_file_contents);
    }

    if !previous_source_path.exists() {
        return Ok(LatestAcceptedRevocationEpoch {
            schema: LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA.to_string(),
            latest_accepted_revocation_epoch: 0,
        });
    }

    let previous_source_file_contents: PreviousAcceptedRevocationEpochSourceFileContents =
        read_json(&previous_source_path)?;
    match previous_source_file_contents.schema.as_deref() {
        None | Some(PERMISSIONS_BLOCKED_BEFORE_LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA) => {}
        Some(_) => {
            return Err(LocalProtectedRuntimePermissionError::Invalid(
                "previous accepted revocation epoch source has an unknown schema".to_string(),
            ));
        }
    }
    let active_file_contents = LatestAcceptedRevocationEpoch {
        schema: LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA.to_string(),
        latest_accepted_revocation_epoch: previous_source_file_contents.persisted_revocation_epoch,
    };
    write_json_atomically(&path, &active_file_contents)?;
    delete_previous_accepted_revocation_epoch_source_file_if_present(&previous_source_path)?;
    Ok(active_file_contents)
}

fn delete_previous_accepted_revocation_epoch_source_file_if_present(
    path: &Path,
) -> LocalResult<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(source) if source.kind() == ErrorKind::NotFound => Ok(()),
        Err(source) => Err(LocalProtectedRuntimePermissionError::Io {
            path: path.display().to_string(),
            source,
        }),
    }
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> LocalResult<T> {
    serde_json::from_slice(&read_bytes(path)?).map_err(Into::into)
}

fn read_text(path: &Path) -> LocalResult<String> {
    String::from_utf8(read_bytes(path)?)
        .map_err(|source| LocalProtectedRuntimePermissionError::Invalid(source.to_string()))
}

fn read_bytes(path: &Path) -> LocalResult<Vec<u8>> {
    fs::read(path).map_err(|source| LocalProtectedRuntimePermissionError::Io {
        path: path.display().to_string(),
        source,
    })
}

fn write_json_atomically<T: Serialize>(path: &Path, value: &T) -> LocalResult<()> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    write_bytes_atomically(path, &bytes)
}

fn write_text_atomically(path: &Path, value: &str) -> LocalResult<()> {
    write_bytes_atomically(path, value.as_bytes())
}

fn write_bytes_atomically(path: &Path, bytes: &[u8]) -> LocalResult<()> {
    let parent = path.parent().ok_or_else(|| {
        LocalProtectedRuntimePermissionError::Invalid(format!(
            "path has no parent: {}",
            path.display()
        ))
    })?;
    fs::create_dir_all(parent).map_err(|source| LocalProtectedRuntimePermissionError::Io {
        path: parent.display().to_string(),
        source,
    })?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            LocalProtectedRuntimePermissionError::Invalid("path has no file name".to_string())
        })?;
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4()));
    fs::write(&tmp_path, bytes).map_err(|source| LocalProtectedRuntimePermissionError::Io {
        path: tmp_path.display().to_string(),
        source,
    })?;
    fs::rename(&tmp_path, path).map_err(|source| LocalProtectedRuntimePermissionError::Io {
        path: format!("{} -> {}", tmp_path.display(), path.display()),
        source,
    })
}

fn new_device_seed() -> [u8; 32] {
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(first.as_bytes());
    seed[16..].copy_from_slice(second.as_bytes());
    seed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn latest_accepted_revocation_epoch_canonicalizes_schema_less_source_file_contents() {
        let temp = tempfile::tempdir().unwrap();
        let schema_less_source_path = temp
            .path()
            .join(SCHEMA_LESS_ACCEPTED_REVOCATION_EPOCH_SOURCE_FILE);
        fs::write(
            &schema_less_source_path,
            serde_json::to_vec_pretty(&json!({
                "schema_version": "1.0.0",
                "persisted_revocation_epoch": 17
            }))
            .unwrap(),
        )
        .unwrap();

        let accepted = read_latest_accepted_revocation_epoch(temp.path()).unwrap();
        assert_eq!(accepted.schema, LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA);
        assert_eq!(accepted.latest_accepted_revocation_epoch, 17);

        let canonical_path = temp.path().join(LATEST_ACCEPTED_REVOCATION_EPOCH_FILE);
        let canonical: serde_json::Value =
            serde_json::from_slice(&fs::read(canonical_path).unwrap()).unwrap();
        assert_eq!(canonical["schema"], LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA);
        assert_eq!(canonical["latest_accepted_revocation_epoch"], 17);
        assert!(canonical.get("schema_version").is_none());
        assert!(!schema_less_source_path.exists());
    }

    #[test]
    fn latest_accepted_revocation_epoch_canonicalizes_previous_schema_source_file_contents() {
        let temp = tempfile::tempdir().unwrap();
        let previous_source_path = temp
            .path()
            .join(SCHEMA_LESS_ACCEPTED_REVOCATION_EPOCH_SOURCE_FILE);
        fs::write(
            &previous_source_path,
            serde_json::to_vec_pretty(&json!({
                "schema": PERMISSIONS_BLOCKED_BEFORE_LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA,
                "persisted_revocation_epoch": 19
            }))
            .unwrap(),
        )
        .unwrap();

        let accepted = read_latest_accepted_revocation_epoch(temp.path()).unwrap();
        assert_eq!(accepted.schema, LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA);
        assert_eq!(accepted.latest_accepted_revocation_epoch, 19);

        let canonical_path = temp.path().join(LATEST_ACCEPTED_REVOCATION_EPOCH_FILE);
        let canonical: serde_json::Value =
            serde_json::from_slice(&fs::read(canonical_path).unwrap()).unwrap();
        assert_eq!(canonical["schema"], LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA);
        assert_eq!(canonical["latest_accepted_revocation_epoch"], 19);
        assert!(!previous_source_path.exists());
    }

    #[test]
    fn latest_accepted_revocation_epoch_rejects_wrong_explicit_schema() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join(LATEST_ACCEPTED_REVOCATION_EPOCH_FILE),
            serde_json::to_vec_pretty(&json!({
                "schema": "protected-runtime.other-accepted-revocation-epoch",
                "latest_accepted_revocation_epoch": 17
            }))
            .unwrap(),
        )
        .unwrap();

        let error = read_latest_accepted_revocation_epoch(temp.path()).unwrap_err();
        assert!(error
            .to_string()
            .contains("schema is not the active schema"));
    }

    #[test]
    fn latest_accepted_revocation_epoch_deletes_schema_less_source_when_active_file_exists() {
        let temp = tempfile::tempdir().unwrap();
        let schema_less_source_path = temp
            .path()
            .join(SCHEMA_LESS_ACCEPTED_REVOCATION_EPOCH_SOURCE_FILE);
        fs::write(
            temp.path().join(LATEST_ACCEPTED_REVOCATION_EPOCH_FILE),
            serde_json::to_vec_pretty(&json!({
                "schema": LATEST_ACCEPTED_REVOCATION_EPOCH_SCHEMA,
                "latest_accepted_revocation_epoch": 22
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            &schema_less_source_path,
            serde_json::to_vec_pretty(&json!({
                "schema_version": "1.0.0",
                "persisted_revocation_epoch": 17
            }))
            .unwrap(),
        )
        .unwrap();

        let accepted = read_latest_accepted_revocation_epoch(temp.path()).unwrap();
        assert_eq!(accepted.latest_accepted_revocation_epoch, 22);
        assert!(!schema_less_source_path.exists());
    }

    #[test]
    fn verify_local_permission_files_accepts_matching_cached_permission() {
        let temp = tempfile::tempdir().unwrap();
        let identity = ensure_device_identity(temp.path()).unwrap();
        let issuer_private_key = hex::encode([7u8; 32]);
        let issuer_public_key = Signing::public_key_from_private(&issuer_private_key).unwrap();
        let manifest_private_key = hex::encode([9u8; 32]);
        let manifest_public_key = Signing::public_key_from_private(&manifest_private_key).unwrap();
        let manifest_json = serde_json::to_string(&json!({
            "schema": "test.product-parts",
            "product_release_id": "test-product"
        }))
        .unwrap();
        let manifest_signature =
            Signing::sign(manifest_json.as_bytes(), &manifest_private_key).unwrap();
        let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();
        let issued_at = Utc::now();
        let lease = Lease {
            schema: RUNTIME_LEASE_SCHEMA.to_string(),
            license_account_id: "test-account".to_string(),
            activation_id: "test-activation".to_string(),
            device_public_key_hash: identity.device_public_key_hash.clone(),
            manifest_hash: manifest_hash.clone(),
            policy_hash: Multihash::hash(b"policy").to_code_hex(),
            revocation_epoch: 3,
            grant_id: "test-grant".to_string(),
            resource_id: "test-product".to_string(),
            capabilities: vec!["open".to_string()],
            allowed_origins: Vec::new(),
            allowed_environments: Vec::new(),
            allowed_bundle_ids: Vec::new(),
            lease_constraints: Vec::new(),
            issued_at: issued_at.to_rfc3339(),
            expires_at: Some((issued_at + Duration::hours(1)).to_rfc3339()),
            issuer_key_id: "test-issuer".to_string(),
        };
        let lease_signature = lease.sign(&issuer_private_key).unwrap();
        write_local_permission_files(WriteLocalPermissionFilesInput {
            check_license_root: temp.path().to_path_buf(),
            verifier_input: ProtectedRuntimeVerifierInput {
                lease,
                lease_signature,
                manifest_json: manifest_json.clone(),
                manifest_signature,
                manifest_public_key_hex: manifest_public_key.clone(),
                public_key_hex: issuer_public_key,
                device_public_key_hash: identity.device_public_key_hash,
                manifest_hash: manifest_hash.clone(),
                revocation_epoch: 3,
                resource_id: "test-product".to_string(),
            },
            minimum_revocation_epoch: None,
        })
        .unwrap();

        let verified =
            verify_local_permission_files(temp.path(), &manifest_public_key, &manifest_json, None)
                .unwrap();
        assert_eq!(verified.manifest_hash, manifest_hash);
        assert_eq!(verified.resource_id, "test-product");
        assert_eq!(verified.revocation_epoch, 3);
    }

    #[test]
    fn verify_local_permission_files_rejects_different_manifest() {
        let temp = tempfile::tempdir().unwrap();
        let identity = ensure_device_identity(temp.path()).unwrap();
        let issuer_private_key = hex::encode([7u8; 32]);
        let issuer_public_key = Signing::public_key_from_private(&issuer_private_key).unwrap();
        let manifest_private_key = hex::encode([9u8; 32]);
        let manifest_public_key = Signing::public_key_from_private(&manifest_private_key).unwrap();
        let manifest_json = serde_json::to_string(&json!({
            "schema": "test.product-parts",
            "product_release_id": "test-product"
        }))
        .unwrap();
        let manifest_signature =
            Signing::sign(manifest_json.as_bytes(), &manifest_private_key).unwrap();
        let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();
        let issued_at = Utc::now();
        let lease = Lease {
            schema: RUNTIME_LEASE_SCHEMA.to_string(),
            license_account_id: "test-account".to_string(),
            activation_id: "test-activation".to_string(),
            device_public_key_hash: identity.device_public_key_hash.clone(),
            manifest_hash: manifest_hash.clone(),
            policy_hash: Multihash::hash(b"policy").to_code_hex(),
            revocation_epoch: 3,
            grant_id: "test-grant".to_string(),
            resource_id: "test-product".to_string(),
            capabilities: vec!["open".to_string()],
            allowed_origins: Vec::new(),
            allowed_environments: Vec::new(),
            allowed_bundle_ids: Vec::new(),
            lease_constraints: Vec::new(),
            issued_at: issued_at.to_rfc3339(),
            expires_at: Some((issued_at + Duration::hours(1)).to_rfc3339()),
            issuer_key_id: "test-issuer".to_string(),
        };
        let lease_signature = lease.sign(&issuer_private_key).unwrap();
        write_local_permission_files(WriteLocalPermissionFilesInput {
            check_license_root: temp.path().to_path_buf(),
            verifier_input: ProtectedRuntimeVerifierInput {
                lease,
                lease_signature,
                manifest_json: manifest_json.clone(),
                manifest_signature,
                manifest_public_key_hex: manifest_public_key.clone(),
                public_key_hex: issuer_public_key,
                device_public_key_hash: identity.device_public_key_hash,
                manifest_hash,
                revocation_epoch: 3,
                resource_id: "test-product".to_string(),
            },
            minimum_revocation_epoch: None,
        })
        .unwrap();

        let error = verify_local_permission_files(temp.path(), &manifest_public_key, "{}", None)
            .unwrap_err()
            .to_string();
        assert!(error.contains("local permission manifest does not match requested manifest"));
    }

    /// Build + write a valid permission-file set at `revocation_epoch` for the device
    /// identity under `root`. Returns (manifest_public_key_hex, manifest_json) so a
    /// later verify can present the exact manifest. `minimum` is passed through to the
    /// write-time check.
    fn write_lease_at_epoch(
        root: &Path,
        revocation_epoch: u64,
        minimum: Option<u64>,
    ) -> LocalResult<(String, String)> {
        let identity = ensure_device_identity(root)?;
        let issuer_private_key = hex::encode([7u8; 32]);
        let issuer_public_key = Signing::public_key_from_private(&issuer_private_key).unwrap();
        let manifest_private_key = hex::encode([9u8; 32]);
        let manifest_public_key = Signing::public_key_from_private(&manifest_private_key).unwrap();
        let manifest_json = serde_json::to_string(&json!({
            "schema": "test.product-parts",
            "product_release_id": "cf4-product"
        }))
        .unwrap();
        let manifest_signature =
            Signing::sign(manifest_json.as_bytes(), &manifest_private_key).unwrap();
        let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();
        let issued_at = Utc::now();
        let lease = Lease {
            schema: RUNTIME_LEASE_SCHEMA.to_string(),
            license_account_id: "cf4-account".to_string(),
            activation_id: "cf4-activation".to_string(),
            device_public_key_hash: identity.device_public_key_hash.clone(),
            manifest_hash: manifest_hash.clone(),
            policy_hash: Multihash::hash(b"policy").to_code_hex(),
            revocation_epoch,
            grant_id: "cf4-grant".to_string(),
            resource_id: "cf4-product".to_string(),
            capabilities: vec!["open".to_string()],
            allowed_origins: Vec::new(),
            allowed_environments: Vec::new(),
            allowed_bundle_ids: Vec::new(),
            lease_constraints: Vec::new(),
            issued_at: issued_at.to_rfc3339(),
            expires_at: Some((issued_at + Duration::hours(1)).to_rfc3339()),
            issuer_key_id: "cf4-issuer".to_string(),
        };
        let lease_signature = lease.sign(&issuer_private_key).unwrap();
        write_local_permission_files(WriteLocalPermissionFilesInput {
            check_license_root: root.to_path_buf(),
            verifier_input: ProtectedRuntimeVerifierInput {
                lease,
                lease_signature,
                manifest_json: manifest_json.clone(),
                manifest_signature,
                manifest_public_key_hex: manifest_public_key.clone(),
                public_key_hex: issuer_public_key,
                device_public_key_hash: identity.device_public_key_hash,
                manifest_hash,
                revocation_epoch,
                resource_id: "cf4-product".to_string(),
            },
            minimum_revocation_epoch: minimum,
        })?;
        Ok((manifest_public_key, manifest_json))
    }

    #[test]
    fn cf4_pushed_minimum_epoch_rejects_an_otherwise_valid_in_window_lease() {
        // The cancel-to-stop lock: the client caches a still-valid lease at epoch 3,
        // then the server-pushed minimum revocation epoch rises to 4. The SAME cached,
        // unexpired, cryptographically valid lease is now rejected.
        let temp = tempfile::tempdir().unwrap();
        let (manifest_public_key, manifest_json) =
            write_lease_at_epoch(temp.path(), 3, None).unwrap();
        // Without the pushed minimum it still verifies (nothing else changed).
        verify_local_permission_files(temp.path(), &manifest_public_key, &manifest_json, None)
            .unwrap();
        // With the pushed minimum above the lease epoch it is rejected.
        let err = verify_local_permission_files(
            temp.path(),
            &manifest_public_key,
            &manifest_json,
            Some(4),
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("older than required"), "got: {err}");
    }

    #[test]
    fn cf4_persisted_high_water_mark_blocks_a_lower_epoch_lease_sp3() {
        // SP3 durability: once a client accepts epoch 5, the high-water mark persists,
        // so a later lease minted at a LOWER epoch 3 is refused even offline, with no
        // pushed minimum and regardless of the lease clock/issued_at.
        let temp = tempfile::tempdir().unwrap();
        write_lease_at_epoch(temp.path(), 5, None).unwrap();
        let err = write_lease_at_epoch(temp.path(), 3, None)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("older than latest accepted revocation epoch"),
            "got: {err}"
        );
    }

    // --- descriptor selection (issuer-v2 two-descriptor disambiguation) ---

    fn descriptor_json(descriptor_id: &str, effect_kind: &str) -> serde_json::Value {
        json!({
            "descriptor_id": descriptor_id,
            "effect_kind": effect_kind,
            "material_keys": {
                "license_account_id": "", "activation_id": "", "grant_id": "",
                "device_public_key_hash": "", "manifest_hash": "", "resource_id": "",
                "revocation_epoch": ""
            },
            "lease": { "issuer_key_id": "", "expires_after_seconds": 3600 }
        })
    }

    fn descriptor_set(descriptors: serde_json::Value) -> ProtectedRuntimePermissionDescriptorSet {
        serde_json::from_value(json!({ "descriptors": descriptors })).unwrap()
    }

    fn account_plus_runtime_set() -> ProtectedRuntimePermissionDescriptorSet {
        // Mirrors the issuer-v2 merged account bundle: an account `activation_count`
        // descriptor coexisting with the per-device `runtime_permission` trial descriptor.
        descriptor_set(json!([
            descriptor_json("default", "activation_count"),
            descriptor_json("runtime-permission-trial", "runtime_permission"),
        ]))
    }

    #[test]
    fn effect_kind_disambiguates_two_descriptor_bundle_for_the_runtime_lease() {
        // The A3 runtime-lease caller sends effect_kind = "runtime_permission" with a None
        // descriptor_id; it must resolve to the runtime_permission descriptor even though a
        // second (activation_count) descriptor coexists in the same bundle.
        let descriptor = select_descriptor_from_set(
            account_plus_runtime_set(),
            None,
            Some("runtime_permission"),
        )
        .expect("runtime_permission descriptor resolves");
        assert_eq!(descriptor.descriptor_id, "runtime-permission-trial");
        assert_eq!(descriptor.effect_kind, "runtime_permission");
    }

    #[test]
    fn none_selector_still_errors_on_a_two_descriptor_bundle() {
        // Regression lock: with neither descriptor_id nor effect_kind, a >1-descriptor bundle
        // is genuinely ambiguous and must fail closed rather than pick arbitrarily.
        let error = select_descriptor_from_set(account_plus_runtime_set(), None, None)
            .unwrap_err()
            .message;
        assert!(error.contains("descriptor_id is required"), "got: {error}");
    }

    #[test]
    fn effect_kind_with_no_matching_descriptor_fails_closed() {
        let error =
            select_descriptor_from_set(account_plus_runtime_set(), None, Some("no_such_kind"))
                .unwrap_err()
                .message;
        assert!(
            error.contains("no protected-runtime descriptor with effect_kind"),
            "got: {error}"
        );
    }

    #[test]
    fn explicit_descriptor_id_takes_precedence_over_effect_kind() {
        let descriptor = select_descriptor_from_set(
            account_plus_runtime_set(),
            Some("default"),
            Some("runtime_permission"),
        )
        .expect("explicit descriptor_id wins");
        assert_eq!(descriptor.descriptor_id, "default");
        assert_eq!(descriptor.effect_kind, "activation_count");
    }

    #[test]
    fn single_descriptor_bundle_still_resolves_without_any_selector() {
        // The historical single-descriptor path is unchanged (backward compatibility).
        let set = descriptor_set(json!([descriptor_json("only", "runtime_permission")]));
        let descriptor =
            select_descriptor_from_set(set, None, None).expect("lone descriptor resolves");
        assert_eq!(descriptor.descriptor_id, "only");
    }

    #[test]
    fn two_descriptors_sharing_an_effect_kind_stay_ambiguous() {
        // If a future bundle has two runtime_permission descriptors, effect_kind alone is not
        // enough — the caller must pin a descriptor_id. Fail closed, do not pick arbitrarily.
        let set = descriptor_set(json!([
            descriptor_json("trial", "runtime_permission"),
            descriptor_json("paid", "runtime_permission"),
        ]));
        let error = select_descriptor_from_set(set, None, Some("runtime_permission"))
            .unwrap_err()
            .message;
        assert!(error.contains("descriptor_id is required"), "got: {error}");
    }
}
