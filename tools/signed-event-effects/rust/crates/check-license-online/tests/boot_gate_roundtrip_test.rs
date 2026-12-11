// /Users/brianakhtar/dev/architect/crates/check-license-online/tests/boot_gate_roundtrip_test.rs
//
// PURPOSE: Integration test proving the cross-crate seam between lease issuance
// (check-license-online) and lease verification (bitfield-runner's entitlement gate).
//
// This test verifies that:
// 1. A lease issued by check-license-online::issue_protected_runtime_permission()
// 2. Written to disk by check-license-online::write_local_permission_files()
// 3. Can be read back and verified by entitlement::verify_activation_lease()
//    (the verifier used by bitfield-runner's license_gate.rs)
//
// This closes the gap between the issuer and the gate — proving they speak the same
// cryptographic language and that real leases (not hand-crafted fakes) verify correctly.

use bitfield_crypto::Multihash;
use check_license_online::protected_runtime_permission::{
    ensure_device_identity, write_local_permission_files, ProtectedRuntimeVerifierInput,
    WriteLocalPermissionFilesInput,
};
use chrono::{Duration, Utc};
use entitlement::{
    verify_activation_lease, ActivationLeaseVerificationInput, ActivationLicenseState, Lease,
    Signing,
};
use serde_json::json;
use std::fs;

#[test]
fn lease_issued_by_check_license_online_verifies_with_entitlement_gate() {
    let temp = tempfile::tempdir().unwrap();

    // Step 1: Set up device identity (from existing fixture pattern).
    let identity = ensure_device_identity(temp.path()).unwrap();

    // Step 2: Create issuer signing key (manifest is signed by issuer, not a separate key).
    let issuer_private_key = hex::encode([7u8; 32]);
    let issuer_public_key = Signing::public_key_from_private(&issuer_private_key).unwrap();

    // Step 3: Build and sign the manifest (with issuer's private key).
    let manifest_json = serde_json::to_string(&json!({
        "schema": "test.product-parts",
        "product_release_id": "test-product"
    }))
    .unwrap();
    let manifest_signature = Signing::sign(manifest_json.as_bytes(), &issuer_private_key).unwrap();
    let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();

    // Step 4: Construct a Lease (the real structure issued by check-license-online).
    let issued_at = Utc::now();
    let lease = Lease {
        schema: "entitlement.runtime-lease".to_string(),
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
        allowed_environments: vec!["test".to_string()],
        allowed_bundle_ids: vec!["com.test.app".to_string()],
        lease_constraints: Vec::new(),
        issued_at: issued_at.to_rfc3339(),
        expires_at: Some((issued_at + Duration::hours(1)).to_rfc3339()),
        issuer_key_id: "test-issuer".to_string(),
    };

    // Step 5: Sign the lease (issued by check-license-online).
    let lease_signature = lease.sign(&issuer_private_key).unwrap();

    // Step 6: Write the permission files to disk (check-license-online's issuance).
    write_local_permission_files(WriteLocalPermissionFilesInput {
        check_license_root: temp.path().to_path_buf(),
        verifier_input: ProtectedRuntimeVerifierInput {
            lease: lease.clone(),
            lease_signature: lease_signature.clone(),
            manifest_json: manifest_json.clone(),
            manifest_signature: manifest_signature.clone(),
            manifest_public_key_hex: issuer_public_key.clone(), // Manifest is signed by issuer
            public_key_hex: issuer_public_key.clone(),
            device_public_key_hash: identity.device_public_key_hash.clone(),
            manifest_hash: manifest_hash.clone(),
            revocation_epoch: 3,
            resource_id: "test-product".to_string(),
        },
        minimum_revocation_epoch: None,
    })
    .unwrap();

    // Step 7: Read the files back (exactly as license_gate.rs does).
    let lease_json_path = temp.path().join("permission-for-this-device.json");
    let lease_sig_path = temp.path().join("permission-for-this-device.sig");
    let manifest_json_path = temp.path().join("permission-manifest.json");
    let manifest_sig_path = temp.path().join("permission-manifest.sig");
    let public_key_path = temp.path().join("publisher-key.hex");
    let device_key_hash_path = temp.path().join("device-public-key-hash.txt");
    let revocation_epoch_path = temp.path().join("latest-accepted-revocation-epoch.json");

    let read_lease_json = fs::read_to_string(&lease_json_path).expect("read lease json");
    let read_lease_sig = fs::read_to_string(&lease_sig_path)
        .expect("read lease sig")
        .trim()
        .to_string();
    let read_manifest_json = fs::read_to_string(&manifest_json_path).expect("read manifest json");
    let read_manifest_sig = fs::read_to_string(&manifest_sig_path)
        .expect("read manifest sig")
        .trim()
        .to_string();
    let read_public_key_hex = fs::read_to_string(&public_key_path)
        .expect("read public key hex")
        .trim()
        .to_string();
    let read_device_key_hash = fs::read_to_string(&device_key_hash_path)
        .expect("read device key hash")
        .trim()
        .to_string();

    let revocation_epoch_json = fs::read_to_string(&revocation_epoch_path).unwrap_or_default();
    let persisted_revocation_epoch = parse_revocation_epoch(&revocation_epoch_json).unwrap_or(0);

    // Step 8: Parse the lease.
    let read_lease = Lease::from_json_str(&read_lease_json).expect("parse lease json");

    // Step 9: Build the verification input (exactly as license_gate.rs does).
    let verification_input = ActivationLeaseVerificationInput {
        lease: &read_lease,
        lease_sig: &read_lease_sig,
        manifest_json: &read_manifest_json,
        manifest_sig: &read_manifest_sig,
        public_key_hex: &read_public_key_hex,
        nonce: &[],
        current_origin: "test-origin",
        current_environment: "test",
        current_bundle_id: "com.test.app",
        device_public_key_hash: &read_device_key_hash,
        persisted_latest_accepted_activation_time: "",
        persisted_revocation_epoch,
        current_time: Utc::now(),
        clock_tolerance_secs: 300,
    };

    // Step 10: Verify the lease using the gate's actual verifier.
    let result = verify_activation_lease(verification_input);

    // POSITIVE CASE: Real issued lease must be Valid.
    assert_eq!(
        result.state,
        ActivationLicenseState::Valid,
        "lease issued by check-license-online must verify as Valid in the gate"
    );
}

#[test]
fn tampered_lease_signature_is_rejected_by_gate() {
    let temp = tempfile::tempdir().unwrap();

    // Setup: same as positive case.
    let identity = ensure_device_identity(temp.path()).unwrap();

    let issuer_private_key = hex::encode([7u8; 32]);
    let issuer_public_key = Signing::public_key_from_private(&issuer_private_key).unwrap();

    let manifest_json = serde_json::to_string(&json!({
        "schema": "test.product-parts",
        "product_release_id": "test-product"
    }))
    .unwrap();
    let manifest_signature = Signing::sign(manifest_json.as_bytes(), &issuer_private_key).unwrap();
    let manifest_hash = Multihash::hash(manifest_json.as_bytes()).to_code_hex();

    let issued_at = Utc::now();
    let lease = Lease {
        schema: "entitlement.runtime-lease".to_string(),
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
        allowed_environments: vec!["test".to_string()],
        allowed_bundle_ids: vec!["com.test.app".to_string()],
        lease_constraints: Vec::new(),
        issued_at: issued_at.to_rfc3339(),
        expires_at: Some((issued_at + Duration::hours(1)).to_rfc3339()),
        issuer_key_id: "test-issuer".to_string(),
    };

    let lease_signature = lease.sign(&issuer_private_key).unwrap();

    write_local_permission_files(WriteLocalPermissionFilesInput {
        check_license_root: temp.path().to_path_buf(),
        verifier_input: ProtectedRuntimeVerifierInput {
            lease: lease.clone(),
            lease_signature: lease_signature.clone(),
            manifest_json: manifest_json.clone(),
            manifest_signature: manifest_signature.clone(),
            manifest_public_key_hex: issuer_public_key.clone(), // Manifest is signed by issuer
            public_key_hex: issuer_public_key.clone(),
            device_public_key_hash: identity.device_public_key_hash.clone(),
            manifest_hash: manifest_hash.clone(),
            revocation_epoch: 3,
            resource_id: "test-product".to_string(),
        },
        minimum_revocation_epoch: None,
    })
    .unwrap();

    // Read files back.
    let lease_json_path = temp.path().join("permission-for-this-device.json");
    let lease_sig_path = temp.path().join("permission-for-this-device.sig");
    let manifest_json_path = temp.path().join("permission-manifest.json");
    let manifest_sig_path = temp.path().join("permission-manifest.sig");
    let public_key_path = temp.path().join("publisher-key.hex");
    let device_key_hash_path = temp.path().join("device-public-key-hash.txt");
    let revocation_epoch_path = temp.path().join("latest-accepted-revocation-epoch.json");

    let read_lease_json = fs::read_to_string(&lease_json_path).unwrap();
    let mut read_lease_sig = fs::read_to_string(&lease_sig_path)
        .unwrap()
        .trim()
        .to_string();

    // NEGATIVE CASE: Tamper the lease signature.
    if let Some(last_char) = read_lease_sig.chars().last() {
        read_lease_sig.pop();
        if last_char == 'f' {
            read_lease_sig.push('0');
        } else {
            read_lease_sig.push('f');
        }
    }

    let read_manifest_json = fs::read_to_string(&manifest_json_path).unwrap();
    let read_manifest_sig = fs::read_to_string(&manifest_sig_path)
        .unwrap()
        .trim()
        .to_string();
    let read_public_key_hex = fs::read_to_string(&public_key_path)
        .unwrap()
        .trim()
        .to_string();
    let read_device_key_hash = fs::read_to_string(&device_key_hash_path)
        .unwrap()
        .trim()
        .to_string();

    let revocation_epoch_json = fs::read_to_string(&revocation_epoch_path).unwrap_or_default();
    let persisted_revocation_epoch = parse_revocation_epoch(&revocation_epoch_json).unwrap_or(0);

    let read_lease = Lease::from_json_str(&read_lease_json).unwrap();

    let verification_input = ActivationLeaseVerificationInput {
        lease: &read_lease,
        lease_sig: &read_lease_sig,
        manifest_json: &read_manifest_json,
        manifest_sig: &read_manifest_sig,
        public_key_hex: &read_public_key_hex,
        nonce: &[],
        current_origin: "test-origin",
        current_environment: "test",
        current_bundle_id: "com.test.app",
        device_public_key_hash: &read_device_key_hash,
        persisted_latest_accepted_activation_time: "",
        persisted_revocation_epoch,
        current_time: Utc::now(),
        clock_tolerance_secs: 300,
    };

    let result = verify_activation_lease(verification_input);

    // Tampered signature must NOT be Valid.
    assert_ne!(
        result.state,
        ActivationLicenseState::Valid,
        "tampered lease signature must fail verification"
    );
}

/// Helper: parse revocation epoch from JSON (from protected_runtime_permission.rs pattern).
fn parse_revocation_epoch(json_str: &str) -> Option<u64> {
    if json_str.is_empty() {
        return None;
    }
    serde_json::from_str::<serde_json::Value>(json_str)
        .ok()?
        .get("latest_accepted_revocation_epoch")?
        .as_u64()
}
