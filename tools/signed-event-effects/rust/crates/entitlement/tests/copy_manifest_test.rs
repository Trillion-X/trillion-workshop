use entitlement::{
    CopyFileRef, CopyManifestBytes, CopyManifestFile, EntitlementErrorCode, NamedCopyFileBytes,
    SignedCopyManifestFile,
};

fn keypair() -> (String, String) {
    let seed = [7_u8; 32];
    let signing_key = ed25519_dalek::SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    (hex::encode(seed), hex::encode(verifying_key.to_bytes()))
}

#[derive(Clone)]
struct FixtureBytes {
    engine: Vec<u8>,
    runtime_kit: Vec<u8>,
    package_set: Vec<u8>,
    package_use_proof: Vec<u8>,
    process_role_descriptor: Vec<u8>,
    app_identity: Vec<u8>,
    activation_resource: Vec<u8>,
    required_commands_before_this_bitfield_app_opens: Vec<u8>,
    update_channel: Vec<u8>,
    package_edit_policy: Vec<u8>,
    redistribution_scope: Vec<u8>,
    records_kept_to_explain_these_files_to_copy: Vec<u8>,
    copy_terms_pack: Vec<u8>,
}

impl FixtureBytes {
    fn new() -> Self {
        Self {
            engine: b"engine copied-file receipt bytes".to_vec(),
            runtime_kit: b"runtime-kit copied-file receipt bytes".to_vec(),
            package_set: b"example package-set copied-file receipt bytes".to_vec(),
            package_use_proof: b"package-use proof bytes".to_vec(),
            process_role_descriptor: b"app-open process role descriptor bytes".to_vec(),
            app_identity: br#"{"schema":"bitfield.app_identity","app_id":"example-app","app_name":"Example App"}"#.to_vec(),
            activation_resource: b"activation resource descriptor bytes".to_vec(),
            required_commands_before_this_bitfield_app_opens:
                b"required commands before this Bitfield app opens bytes".to_vec(),
            update_channel: b"why these files were copied descriptor bytes".to_vec(),
            package_edit_policy: b"package edit policy bytes".to_vec(),
            redistribution_scope: b"redistribution scope bytes".to_vec(),
            records_kept_to_explain_these_files_to_copy: b"records kept to explain these files bytes".to_vec(),
            copy_terms_pack: b"copy terms pack bytes".to_vec(),
        }
    }

    fn as_copy_manifest_bytes(&self) -> CopyManifestBytes<'_> {
        CopyManifestBytes {
            engine_copy_files: &self.engine,
            runtime_kit_copy_files: &self.runtime_kit,
            package_set_files: vec![NamedCopyFileBytes {
                copy_file_id: "package-set:example",
                bytes: &self.package_set,
            }],
            package_use_proofs: vec![NamedCopyFileBytes {
                copy_file_id: "package-use-proof:example",
                bytes: &self.package_use_proof,
            }],
            process_role_descriptors: vec![NamedCopyFileBytes {
                copy_file_id: "process-role:ready-contract-a",
                bytes: &self.process_role_descriptor,
            }],
            app_identity: &self.app_identity,
            activation_resource: &self.activation_resource,
            required_commands_before_this_bitfield_app_opens: &self
                .required_commands_before_this_bitfield_app_opens,
            why_these_files_are_copied: &self.update_channel,
            package_edit_policy: &self.package_edit_policy,
            redistribution_scope: &self.redistribution_scope,
            records_kept_to_explain_these_files_to_copy: &self
                .records_kept_to_explain_these_files_to_copy,
            copy_terms_pack: &self.copy_terms_pack,
        }
    }
}

fn copy_manifest_file(bytes: &FixtureBytes) -> CopyManifestFile {
    CopyManifestFile {
        schema: "bitfield.copy_manifest".to_string(),
        files_to_copy_id: "release:example".to_string(),
        sequence: 1,
        created_at: "2026-05-11T00:00:00Z".to_string(),
        engine_copy_files_ref: CopyFileRef::from_bytes("engine-copy-files", &bytes.engine),
        runtime_kit_copy_files_ref: CopyFileRef::from_bytes(
            "runtime-kit-copy-files",
            &bytes.runtime_kit,
        ),
        package_set_file_refs: vec![CopyFileRef::from_bytes(
            "package-set:example",
            &bytes.package_set,
        )],
        package_use_proof_refs: vec![CopyFileRef::from_bytes(
            "package-use-proof:example",
            &bytes.package_use_proof,
        )],
        process_role_descriptor_refs: vec![CopyFileRef::from_bytes(
            "process-role:ready-contract-a",
            &bytes.process_role_descriptor,
        )],
        app_identity_ref: CopyFileRef::from_bytes("example-app", &bytes.app_identity),
        activation_resource_ref: CopyFileRef::from_bytes(
            "activation-resource",
            &bytes.activation_resource,
        ),
        required_commands_before_this_bitfield_app_opens_ref: CopyFileRef::from_bytes(
            "required-commands-before-this-bitfield-app-opens",
            &bytes.required_commands_before_this_bitfield_app_opens,
        ),
        why_these_files_are_copied_ref: CopyFileRef::from_bytes(
            "why-these-files-are-copied",
            &bytes.update_channel,
        ),
        package_edit_policy_ref: CopyFileRef::from_bytes(
            "package-edit-policy",
            &bytes.package_edit_policy,
        ),
        redistribution_scope_ref: CopyFileRef::from_bytes(
            "redistribution-scope",
            &bytes.redistribution_scope,
        ),
        records_kept_to_explain_these_files_to_copy_ref: CopyFileRef::from_bytes(
            "records-kept-to-explain-these-files-to-copy",
            &bytes.records_kept_to_explain_these_files_to_copy,
        ),
        terms_for_copying_files_ref: CopyFileRef::from_bytes(
            "copy-terms-pack",
            &bytes.copy_terms_pack,
        ),
    }
}

fn signed_fixture() -> (SignedCopyManifestFile, String, FixtureBytes) {
    let bytes = FixtureBytes::new();
    let copy_manifest = copy_manifest_file(&bytes);
    let (private_key, public_key) = keypair();
    let signed = SignedCopyManifestFile::sign(copy_manifest, &private_key).unwrap();
    (signed, public_key, bytes)
}

#[test]
fn signed_copy_manifest_file_verifies_with_existing_signing_primitive() {
    let (signed, public_key, bytes) = signed_fixture();
    signed
        .verify(&public_key, &bytes.as_copy_manifest_bytes())
        .unwrap();
}

#[test]
fn signed_files_to_copy_serializes_generic_field_names() {
    let bytes = FixtureBytes::new();
    let mut copy_manifest = copy_manifest_file(&bytes);
    copy_manifest.schema = "bitfield.signed_files_to_copy".to_string();
    copy_manifest.files_to_copy_id = "files-to-copy:example:sequence:1".to_string();
    let (private_key, public_key) = keypair();
    let signed = SignedCopyManifestFile::sign(copy_manifest, &private_key).unwrap();

    let value = serde_json::to_value(&signed).unwrap();
    assert!(value.get("copy_manifest").is_none());
    assert_eq!(
        value["signed_files_to_copy"]["schema"],
        "bitfield.signed_files_to_copy"
    );
    assert!(value["signed_files_to_copy"]
        .get("engine_copy_files_ref")
        .is_some());
    assert!(value["signed_files_to_copy"]
        .get("why_these_files_are_copied_ref")
        .is_some());

    let parsed: SignedCopyManifestFile = serde_json::from_value(value).unwrap();
    parsed
        .verify(&public_key, &bytes.as_copy_manifest_bytes())
        .unwrap();
}

#[test]
fn builder_copy_manifest_file_is_not_product_specific() {
    let bytes = FixtureBytes::new();
    let mut copy_manifest = copy_manifest_file(&bytes);
    copy_manifest.files_to_copy_id = "release:voice-note-studio:2026-05-12".to_string();
    copy_manifest.package_set_file_refs = vec![CopyFileRef::from_bytes(
        "package-set:voice-note-studio",
        &bytes.package_set,
    )];
    copy_manifest.package_use_proof_refs = vec![CopyFileRef::from_bytes(
        "package-use-proof:voice-note-studio",
        &bytes.package_use_proof,
    )];
    copy_manifest.process_role_descriptor_refs = vec![CopyFileRef::from_bytes(
        "process-role:voice-note-open",
        &bytes.process_role_descriptor,
    )];
    copy_manifest.redistribution_scope_ref = CopyFileRef::from_bytes(
        "redistribution-scope:builder-grant",
        &bytes.redistribution_scope,
    );
    let (private_key, public_key) = keypair();
    let signed = SignedCopyManifestFile::sign(copy_manifest, &private_key).unwrap();
    let mut supplied = bytes.as_copy_manifest_bytes();
    supplied.package_set_files = vec![NamedCopyFileBytes {
        copy_file_id: "package-set:voice-note-studio",
        bytes: &bytes.package_set,
    }];
    supplied.package_use_proofs = vec![NamedCopyFileBytes {
        copy_file_id: "package-use-proof:voice-note-studio",
        bytes: &bytes.package_use_proof,
    }];
    supplied.process_role_descriptors = vec![NamedCopyFileBytes {
        copy_file_id: "process-role:voice-note-open",
        bytes: &bytes.process_role_descriptor,
    }];

    signed.verify(&public_key, &supplied).unwrap();
    assert!(signed
        .copy_manifest
        .copy_file_ref("redistribution-scope:builder-grant")
        .is_some());
}

#[test]
fn files_to_copy_id_is_signed_explanation_not_app_open_identity() {
    let bytes = FixtureBytes::new();
    let mut copy_manifest = copy_manifest_file(&bytes);
    copy_manifest.files_to_copy_id = "release:canary-copy".to_string();

    assert_eq!(copy_manifest.files_to_copy_id(), "release:canary-copy");
    assert_eq!(copy_manifest.app_identity_copy_file_id(), "example-app");
    assert!(copy_manifest.copy_file_ref("release:canary-copy").is_none());
    assert!(copy_manifest.copy_file_ref("example-app").is_some());

    let (private_key, public_key) = keypair();
    let signed = SignedCopyManifestFile::sign(copy_manifest, &private_key).unwrap();
    signed
        .verify(&public_key, &bytes.as_copy_manifest_bytes())
        .unwrap();
}

#[test]
fn zero_package_sets_are_valid() {
    let bytes = FixtureBytes::new();
    let mut copy_manifest = copy_manifest_file(&bytes);
    copy_manifest.package_set_file_refs.clear();
    copy_manifest.package_use_proof_refs.clear();
    let (private_key, public_key) = keypair();
    let signed = SignedCopyManifestFile::sign(copy_manifest, &private_key).unwrap();
    let mut supplied = bytes.as_copy_manifest_bytes();
    supplied.package_set_files.clear();
    supplied.package_use_proofs.clear();
    signed.verify(&public_key, &supplied).unwrap();
}

#[test]
fn wrong_signature_key_fails() {
    let (signed, _, bytes) = signed_fixture();
    let (_, wrong_public_key) = keypair_with_seed(8);
    let err = signed
        .verify(&wrong_public_key, &bytes.as_copy_manifest_bytes())
        .unwrap_err();
    assert_eq!(err.code, EntitlementErrorCode::SignatureInvalid);
}

#[test]
fn tampering_engine_copy_files_fails() {
    assert_tamper_fails(|bytes| bytes.engine.push(b'!'));
}

#[test]
fn tampering_runtime_kit_copy_files_fails() {
    assert_tamper_fails(|bytes| bytes.runtime_kit.push(b'!'));
}

#[test]
fn tampering_package_set_product_files_fails() {
    assert_tamper_fails(|bytes| bytes.package_set.push(b'!'));
}

#[test]
fn tampering_package_use_proof_fails() {
    assert_tamper_fails(|bytes| bytes.package_use_proof.push(b'!'));
}

#[test]
fn tampering_process_role_descriptor_fails() {
    assert_tamper_fails(|bytes| bytes.process_role_descriptor.push(b'!'));
}

#[test]
fn tampering_required_commands_before_this_bitfield_app_opens_fails() {
    assert_tamper_fails(|bytes| {
        bytes
            .required_commands_before_this_bitfield_app_opens
            .push(b'!')
    });
}

#[test]
fn tampering_terms_pack_fails() {
    assert_tamper_fails(|bytes| bytes.copy_terms_pack.push(b'!'));
}

#[test]
fn malformed_multihash_fails_closed() {
    let bytes = FixtureBytes::new();
    let mut copy_manifest = copy_manifest_file(&bytes);
    copy_manifest.terms_for_copying_files_ref.content_multihash = "not-a-multihash".to_string();
    let (private_key, _) = keypair();
    let err = SignedCopyManifestFile::sign(copy_manifest, &private_key).unwrap_err();
    assert_eq!(err.code, EntitlementErrorCode::InvalidFormat);
}

#[test]
fn missing_named_package_set_bytes_fails_closed() {
    let (signed, public_key, bytes) = signed_fixture();
    let mut supplied = bytes.as_copy_manifest_bytes();
    supplied.package_set_files.clear();
    let err = signed.verify(&public_key, &supplied).unwrap_err();
    assert_eq!(err.code, EntitlementErrorCode::InvalidFormat);
}

#[test]
fn missing_named_process_role_descriptor_bytes_fails_closed() {
    let (signed, public_key, bytes) = signed_fixture();
    let mut supplied = bytes.as_copy_manifest_bytes();
    supplied.process_role_descriptors.clear();
    let err = signed.verify(&public_key, &supplied).unwrap_err();
    assert_eq!(err.code, EntitlementErrorCode::InvalidFormat);
}

#[test]
fn duplicate_cross_copy_file_content_hash_fails_closed() {
    let bytes = FixtureBytes::new();
    let mut copy_manifest = copy_manifest_file(&bytes);
    copy_manifest.runtime_kit_copy_files_ref.content_multihash = copy_manifest
        .engine_copy_files_ref
        .content_multihash
        .clone();
    let (private_key, _) = keypair();
    let err = SignedCopyManifestFile::sign(copy_manifest, &private_key).unwrap_err();
    assert_eq!(err.code, EntitlementErrorCode::InvalidFormat);
}

fn assert_tamper_fails(change: impl FnOnce(&mut FixtureBytes)) {
    let (signed, public_key, mut bytes) = signed_fixture();
    change(&mut bytes);
    let err = signed
        .verify(&public_key, &bytes.as_copy_manifest_bytes())
        .unwrap_err();
    assert_eq!(err.code, EntitlementErrorCode::ArtifactTampered);
}

fn keypair_with_seed(seed_byte: u8) -> (String, String) {
    let seed = [seed_byte; 32];
    let signing_key = ed25519_dalek::SigningKey::from_bytes(&seed);
    let verifying_key = signing_key.verifying_key();
    (hex::encode(seed), hex::encode(verifying_key.to_bytes()))
}
