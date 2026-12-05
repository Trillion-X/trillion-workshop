// Signed files-to-copy file.
//
// Purpose: bind independently copied files without merging their
// ownership. The file signs identities and content hashes for the files that
// are allowed to work together.
//
// Invariants:
// - Signatures use the existing entitlement Signing primitive.
// - Signed bytes are canonical JSON produced by the existing Canonical helper.
// - Every content identity is a self-describing bitfield-crypto multihash.
// - Verification fails closed on missing bytes, mismatched bytes, malformed
//   refs, duplicate refs, or a signature that does not match the signed data.

use crate::canonical::Canonical;
use crate::error::{EntitlementError, Result};
use crate::signing::Signing;
use bitfield_crypto::Multihash;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const SIGNED_FILES_TO_COPY_SCHEMA: &str = "bitfield.signed_files_to_copy";
pub const LEGACY_COPY_MANIFEST_SCHEMA: &str = "bitfield.copy_manifest";

/// A content-addressed reference to one copied file or descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopyFileRef {
    /// Stable data-owned name for this referenced file.
    pub copy_file_id: String,
    /// Number of bytes hashed into `content_multihash`.
    pub byte_count: u64,
    /// Self-describing content hash in `code:hex` form.
    pub content_multihash: String,
}

impl CopyFileRef {
    /// Build a reference from exact bytes using the canonical multihash helper.
    pub fn from_bytes(copy_file_id: impl Into<String>, bytes: &[u8]) -> Self {
        Self {
            copy_file_id: copy_file_id.into(),
            byte_count: bytes.len() as u64,
            content_multihash: Multihash::hash(bytes).to_code_hex(),
        }
    }

    /// Validate the reference shape without interpreting business meaning.
    pub fn validate(&self) -> Result<()> {
        if self.copy_file_id.is_empty() {
            return Err(EntitlementError::validation(
                "copy_file_id must not be empty",
            ));
        }
        Multihash::from_code_hex(&self.content_multihash).map_err(|_| {
            EntitlementError::validation(
                "content_multihash must be a self-describing multihash in code:hex form",
            )
        })?;
        Ok(())
    }

    /// Verify exact bytes against this reference.
    pub fn verify_bytes(&self, bytes: &[u8]) -> Result<()> {
        self.validate()?;
        if bytes.len() as u64 != self.byte_count {
            return Err(EntitlementError::artifact_tampered(format!(
                "Byte count mismatch for {}: expected {}, got {}",
                self.copy_file_id,
                self.byte_count,
                bytes.len()
            )));
        }
        let actual = Multihash::hash(bytes).to_code_hex();
        if actual != self.content_multihash {
            return Err(EntitlementError::artifact_tampered(format!(
                "Content multihash mismatch for {}: expected {}, got {}",
                self.copy_file_id, self.content_multihash, actual
            )));
        }
        Ok(())
    }
}

/// The unsigned signed-files-to-copy payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopyManifestFile {
    pub schema: String,
    /// Signed grouping data only. Runtime identity and currentness are selected
    /// from the app-state log and `app_identity_ref`, never from this label.
    #[serde(rename = "files_to_copy_id")]
    pub files_to_copy_id: String,
    pub sequence: u64,
    pub created_at: String,
    pub engine_copy_files_ref: CopyFileRef,
    pub runtime_kit_copy_files_ref: CopyFileRef,
    #[serde(
        default,
        rename = "package_set_copy_file_refs",
        alias = "package_set_file_refs",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub package_set_file_refs: Vec<CopyFileRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub package_use_proof_refs: Vec<CopyFileRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub process_role_descriptor_refs: Vec<CopyFileRef>,
    pub app_identity_ref: CopyFileRef,
    pub activation_resource_ref: CopyFileRef,
    pub required_commands_before_this_bitfield_app_opens_ref: CopyFileRef,
    pub why_these_files_are_copied_ref: CopyFileRef,
    pub package_edit_policy_ref: CopyFileRef,
    pub redistribution_scope_ref: CopyFileRef,
    #[serde(
        rename = "records_kept_to_explain_these_files_to_copy_ref",
        alias = "records_kept_to_explain_this_copy_manifest_ref"
    )]
    pub records_kept_to_explain_these_files_to_copy_ref: CopyFileRef,
    pub terms_for_copying_files_ref: CopyFileRef,
}

pub type SignedFilesToCopy = CopyManifestFile;

impl CopyManifestFile {
    /// Validate structure and content refs before signing or verifying.
    pub fn validate(&self) -> Result<()> {
        if !signed_files_to_copy_schema_is_supported(&self.schema) {
            return Err(EntitlementError::validation(
                "CopyManifestFile schema must be bitfield.signed_files_to_copy",
            ));
        }
        if self.files_to_copy_id.is_empty() {
            return Err(EntitlementError::validation(
                "files_to_copy_id must not be empty",
            ));
        }
        if self.sequence == 0 {
            return Err(EntitlementError::validation("sequence must be >= 1"));
        }
        if self.created_at.is_empty() {
            return Err(EntitlementError::validation("created_at must not be empty"));
        }

        let mut seen_ids = BTreeSet::new();
        let mut seen_hashes = BTreeSet::new();
        for copy_file_ref in self.all_refs() {
            copy_file_ref.validate()?;
            if !seen_ids.insert(copy_file_ref.copy_file_id.as_str()) {
                return Err(EntitlementError::validation(format!(
                    "Duplicate copy_file_id: {}",
                    copy_file_ref.copy_file_id
                )));
            }
            if !seen_hashes.insert(copy_file_ref.content_multihash.as_str()) {
                return Err(EntitlementError::validation(format!(
                    "Duplicate content_multihash across copy files: {}",
                    copy_file_ref.content_multihash
                )));
            }
        }

        Ok(())
    }

    /// Canonical bytes signed by `SignedCopyManifestFile`.
    pub fn canonical_bytes(&self) -> Result<Vec<u8>> {
        self.validate()?;
        let json = serde_json::to_vec(self).map_err(|e| {
            EntitlementError::invalid_format(format!("Failed to serialize copy files: {}", e))
        })?;
        Canonical::canonicalize(&json)
    }

    /// Verify every supplied byte slice against the refs in this file.
    pub fn verify_copy_file_bytes(&self, bytes: &CopyManifestBytes<'_>) -> Result<()> {
        self.validate()?;
        self.engine_copy_files_ref
            .verify_bytes(bytes.engine_copy_files)?;
        self.runtime_kit_copy_files_ref
            .verify_bytes(bytes.runtime_kit_copy_files)?;
        self.app_identity_ref.verify_bytes(bytes.app_identity)?;
        self.activation_resource_ref
            .verify_bytes(bytes.activation_resource)?;
        self.required_commands_before_this_bitfield_app_opens_ref
            .verify_bytes(bytes.required_commands_before_this_bitfield_app_opens)?;
        self.why_these_files_are_copied_ref
            .verify_bytes(bytes.why_these_files_are_copied)?;
        self.package_edit_policy_ref
            .verify_bytes(bytes.package_edit_policy)?;
        self.redistribution_scope_ref
            .verify_bytes(bytes.redistribution_scope)?;
        self.records_kept_to_explain_these_files_to_copy_ref
            .verify_bytes(bytes.records_kept_to_explain_these_files_to_copy)?;
        self.terms_for_copying_files_ref
            .verify_bytes(bytes.copy_terms_pack)?;
        verify_named_bytes(&self.package_set_file_refs, &bytes.package_set_files)?;
        verify_named_bytes(&self.package_use_proof_refs, &bytes.package_use_proofs)?;
        verify_named_bytes(
            &self.process_role_descriptor_refs,
            &bytes.process_role_descriptors,
        )?;
        Ok(())
    }

    /// Return the signed reference for a copy file id without making callers
    /// know which field or repeated list currently stores that file.
    pub fn copy_file_ref(&self, copy_file_id: &str) -> Option<&CopyFileRef> {
        self.all_refs()
            .into_iter()
            .find(|copy_file_ref| copy_file_ref.copy_file_id == copy_file_id)
    }

    /// Return every signed copy-file reference in one generic list.
    pub fn copy_file_refs(&self) -> Vec<&CopyFileRef> {
        self.all_refs()
    }

    /// Return the signed files-to-copy id; callers must not use it as runtime identity.
    pub fn files_to_copy_id(&self) -> &str {
        &self.files_to_copy_id
    }

    /// Return the copy file id selected by signed app identity data.
    pub fn app_identity_copy_file_id(&self) -> &str {
        self.app_identity_ref.copy_file_id.as_str()
    }

    fn all_refs(&self) -> Vec<&CopyFileRef> {
        let mut refs = vec![
            &self.engine_copy_files_ref,
            &self.runtime_kit_copy_files_ref,
            &self.app_identity_ref,
            &self.activation_resource_ref,
            &self.required_commands_before_this_bitfield_app_opens_ref,
            &self.why_these_files_are_copied_ref,
            &self.package_edit_policy_ref,
            &self.redistribution_scope_ref,
            &self.records_kept_to_explain_these_files_to_copy_ref,
            &self.terms_for_copying_files_ref,
        ];
        refs.extend(self.package_set_file_refs.iter());
        refs.extend(self.package_use_proof_refs.iter());
        refs.extend(self.process_role_descriptor_refs.iter());
        refs
    }
}

/// The signed files-to-copy file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedCopyManifestFile {
    #[serde(rename = "signed_files_to_copy", alias = "copy_manifest")]
    pub copy_manifest: CopyManifestFile,
    pub signature: String,
}

pub type SignedFilesToCopyFile = SignedCopyManifestFile;

impl SignedCopyManifestFile {
    /// Create a signed files-to-copy file using the existing entitlement signer.
    pub fn sign(copy_manifest: CopyManifestFile, private_key_hex: &str) -> Result<Self> {
        let canonical_bytes = copy_manifest.canonical_bytes()?;
        let signature = Signing::sign(&canonical_bytes, private_key_hex)?;
        Ok(Self {
            copy_manifest,
            signature,
        })
    }

    /// Verify the signature over canonical signed-files-to-copy bytes.
    pub fn verify_signature(&self, public_key_hex: &str) -> Result<()> {
        let canonical_bytes = self.copy_manifest.canonical_bytes()?;
        Signing::verify(&canonical_bytes, &self.signature, public_key_hex)
    }

    /// Verify the signature and all copy-file byte identities.
    pub fn verify(&self, public_key_hex: &str, bytes: &CopyManifestBytes<'_>) -> Result<()> {
        self.verify_signature(public_key_hex)?;
        self.copy_manifest.verify_copy_file_bytes(bytes)
    }
}

/// Bytes supplied at verification time for refs that can occur many times.
#[derive(Debug, Clone, Copy)]
pub struct NamedCopyFileBytes<'a> {
    pub copy_file_id: &'a str,
    pub bytes: &'a [u8],
}

/// Bytes supplied at verification time for one signed files-to-copy file.
#[derive(Debug)]
pub struct CopyManifestBytes<'a> {
    pub engine_copy_files: &'a [u8],
    pub runtime_kit_copy_files: &'a [u8],
    pub package_set_files: Vec<NamedCopyFileBytes<'a>>,
    pub package_use_proofs: Vec<NamedCopyFileBytes<'a>>,
    pub process_role_descriptors: Vec<NamedCopyFileBytes<'a>>,
    pub app_identity: &'a [u8],
    pub activation_resource: &'a [u8],
    pub required_commands_before_this_bitfield_app_opens: &'a [u8],
    pub why_these_files_are_copied: &'a [u8],
    pub package_edit_policy: &'a [u8],
    pub redistribution_scope: &'a [u8],
    pub records_kept_to_explain_these_files_to_copy: &'a [u8],
    pub copy_terms_pack: &'a [u8],
}

pub type SignedFilesToCopyBytes<'a> = CopyManifestBytes<'a>;

fn signed_files_to_copy_schema_is_supported(schema: &str) -> bool {
    schema == SIGNED_FILES_TO_COPY_SCHEMA || schema == LEGACY_COPY_MANIFEST_SCHEMA
}

fn verify_named_bytes(refs: &[CopyFileRef], bytes: &[NamedCopyFileBytes<'_>]) -> Result<()> {
    if refs.len() != bytes.len() {
        return Err(EntitlementError::validation(format!(
            "Expected {} named copy files, got {}",
            refs.len(),
            bytes.len()
        )));
    }

    let mut by_id = BTreeMap::new();
    for item in bytes {
        if item.copy_file_id.is_empty() {
            return Err(EntitlementError::validation(
                "named copy file bytes copy_file_id must not be empty",
            ));
        }
        if by_id.insert(item.copy_file_id, item.bytes).is_some() {
            return Err(EntitlementError::validation(format!(
                "Duplicate supplied copy file bytes for {}",
                item.copy_file_id
            )));
        }
    }

    for copy_file_ref in refs {
        let bytes = by_id
            .get(copy_file_ref.copy_file_id.as_str())
            .ok_or_else(|| {
                EntitlementError::validation(format!(
                    "Missing copy file bytes for {}",
                    copy_file_ref.copy_file_id
                ))
            })?;
        copy_file_ref.verify_bytes(bytes)?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copy_file_ref(id: &str, bytes: &[u8]) -> CopyFileRef {
        CopyFileRef::from_bytes(id, bytes)
    }

    fn copy_manifest() -> CopyManifestFile {
        CopyManifestFile {
            schema: "bitfield.copy_manifest".to_string(),
            files_to_copy_id: "release-a".to_string(),
            sequence: 1,
            created_at: "2026-05-11T00:00:00Z".to_string(),
            engine_copy_files_ref: copy_file_ref("engine-files", b"engine"),
            runtime_kit_copy_files_ref: copy_file_ref("runtime-kit-files", b"runtime-kit"),
            package_set_file_refs: vec![copy_file_ref("package-set-files", b"package-set")],
            package_use_proof_refs: vec![copy_file_ref("package-use-proof", b"proof")],
            process_role_descriptor_refs: vec![copy_file_ref(
                "process-role:ready-contract-a",
                b"role",
            )],
            app_identity_ref: copy_file_ref("bitfield-studio", b"app identity"),
            activation_resource_ref: copy_file_ref("activation-resource", b"activation"),
            required_commands_before_this_bitfield_app_opens_ref: copy_file_ref(
                "required-commands-before-this-bitfield-app-opens",
                b"boot",
            ),
            why_these_files_are_copied_ref: copy_file_ref("why-these-files-are-copied", b"update"),
            package_edit_policy_ref: copy_file_ref("package-edit-policy", b"edit"),
            redistribution_scope_ref: copy_file_ref("redistribution-scope", b"redistribution"),
            records_kept_to_explain_these_files_to_copy_ref: copy_file_ref(
                "records-kept-to-explain-these-files-to-copy",
                b"records",
            ),
            terms_for_copying_files_ref: copy_file_ref("copy-terms-pack", b"terms"),
        }
    }

    #[test]
    fn copy_file_ref_resolves_fixed_and_repeated_copy_file_refs_by_id() {
        let copy_manifest = copy_manifest();

        assert_eq!(
            copy_manifest
                .copy_file_ref("engine-files")
                .expect("engine ref")
                .content_multihash,
            copy_manifest.engine_copy_files_ref.content_multihash
        );
        assert_eq!(
            copy_manifest
                .copy_file_ref("package-set-files")
                .expect("package-set ref")
                .content_multihash,
            copy_manifest.package_set_file_refs[0].content_multihash
        );
        assert!(copy_manifest.copy_file_ref("missing-part").is_none());
    }

    #[test]
    fn copy_file_refs_lists_every_signed_copy_file_ref_once() {
        let copy_manifest = copy_manifest();

        let ids: BTreeSet<_> = copy_manifest
            .copy_file_refs()
            .into_iter()
            .map(|copy_file_ref| copy_file_ref.copy_file_id.as_str())
            .collect();

        assert_eq!(ids.len(), 13);
        assert!(ids.contains("engine-files"));
        assert!(ids.contains("bitfield-studio"));
        assert!(ids.contains("package-use-proof"));
        assert!(ids.contains("process-role:ready-contract-a"));
        assert!(ids.contains("copy-terms-pack"));
    }

    #[test]
    fn files_to_copy_id_is_signed_explanation_not_runtime_identity() {
        let mut copy_manifest = copy_manifest();
        copy_manifest.files_to_copy_id = "release:other-copy".to_string();

        assert_eq!(copy_manifest.files_to_copy_id(), "release:other-copy");
        assert_eq!(copy_manifest.app_identity_copy_file_id(), "bitfield-studio");
        assert!(copy_manifest.copy_file_ref("release:other-copy").is_none());
        assert!(copy_manifest.copy_file_ref("bitfield-studio").is_some());
    }
}
