// /Users/brianakhtar/dev/architect/crates/check-license-online/src/bin/write_protected_runtime_permission_files.rs
//
// Purpose: verify a signed copy manifest, ask the online authority for
// a protected-runtime verifier packet, and atomically write the local permission
// files consumed by offline runtime checks.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use check_license_online::protected_runtime_permission::{
    ensure_device_identity, verifier_request_from_copy_manifest, verify_local_permission_files,
    write_local_permission_files, ProtectedRuntimePermissionResponse,
    VerifyLocalPermissionFilesReport, WriteLocalPermissionFilesInput,
    WriteLocalPermissionFilesReport,
};
use clap::Parser;
use entitlement::SignedCopyManifestFile;
use serde::Serialize;

#[derive(Debug, Parser)]
struct Args {
    #[arg(long, env = "CHECK_LICENSE_ONLINE_AUTHORITY_URL")]
    authority_url: String,

    #[arg(long, env = "BITFIELD_CHECK_LICENSE_ROOT")]
    check_license_root: Option<PathBuf>,

    #[arg(long)]
    signed_copy_manifest_file: PathBuf,

    #[arg(long)]
    copy_manifest_public_key_file: PathBuf,

    #[arg(long)]
    descriptor_id: Option<String>,

    /// Self-describing descriptor selector: when the bundle configures more than one
    /// protected-runtime descriptor and no `--descriptor-id` is given, pick the one whose
    /// signed `effect_kind` matches (e.g. `runtime_permission`).
    #[arg(long)]
    effect_kind: Option<String>,

    #[arg(long)]
    effect_id: Option<String>,

    #[arg(long)]
    subject: Option<String>,

    #[arg(long)]
    object: Option<String>,

    #[arg(long)]
    minimum_revocation_epoch: Option<u64>,
}

#[derive(Debug, Serialize)]
struct CommandReport {
    success: bool,
    authority_url: String,
    signed_copy_manifest_file: String,
    copy_manifest_public_key_file: String,
    used_existing_permission_files: bool,
    verified_permission_files: Option<VerifyLocalPermissionFilesReport>,
    written_permission_files: WriteLocalPermissionFilesReport,
}

#[derive(Debug, Serialize)]
struct CommandError {
    success: bool,
    code: &'static str,
    message: String,
}

#[tokio::main]
async fn main() {
    if let Err(error) = run(Args::parse()).await {
        println!(
            "{}",
            serde_json::to_string_pretty(&CommandError {
                success: false,
                code: "WRITE_PROTECTED_RUNTIME_PERMISSION_FILES_FAILED",
                message: error.to_string(),
            })
            .expect("serialize command error")
        );
        std::process::exit(1);
    }
}

async fn run(args: Args) -> anyhow::Result<()> {
    let authority_url = args.authority_url.trim_end_matches('/').to_string();
    let check_license_root = args
        .check_license_root
        .unwrap_or_else(default_check_license_root);
    let signed_copy_manifest =
        read_json::<SignedCopyManifestFile>(&args.signed_copy_manifest_file)?;
    let copy_manifest_public_key = read_text(&args.copy_manifest_public_key_file)?;
    signed_copy_manifest.verify_signature(copy_manifest_public_key.trim())?;

    let identity = ensure_device_identity(&check_license_root)?;
    let request = verifier_request_from_copy_manifest(
        &signed_copy_manifest,
        copy_manifest_public_key.trim(),
        &identity,
        args.descriptor_id,
        args.effect_kind,
        args.effect_id,
        args.subject,
        args.object,
    )?;

    if let Ok(verified_permission_files) = verify_local_permission_files(
        &check_license_root,
        copy_manifest_public_key.trim(),
        &request.manifest_json,
        args.minimum_revocation_epoch,
    ) {
        let written_permission_files = WriteLocalPermissionFilesReport {
            success: true,
            check_license_root: verified_permission_files.check_license_root.clone(),
            device_public_key_hash: verified_permission_files.device_public_key_hash.clone(),
            manifest_hash: verified_permission_files.manifest_hash.clone(),
            resource_id: verified_permission_files.resource_id.clone(),
            revocation_epoch: verified_permission_files.revocation_epoch,
            files_written: Vec::new(),
        };
        println!(
            "{}",
            serde_json::to_string_pretty(&CommandReport {
                success: true,
                authority_url,
                signed_copy_manifest_file: args.signed_copy_manifest_file.display().to_string(),
                copy_manifest_public_key_file: args
                    .copy_manifest_public_key_file
                    .display()
                    .to_string(),
                used_existing_permission_files: true,
                verified_permission_files: Some(verified_permission_files),
                written_permission_files,
            })?
        );
        return Ok(());
    }

    let response = reqwest::Client::new()
        .post(format!("{authority_url}/protected-runtime-permission"))
        .json(&request)
        .send()
        .await?;
    let status = response.status();
    let body = response.text().await?;
    if !status.is_success() {
        anyhow::bail!("authority returned http={status}: {body}");
    }
    let response: ProtectedRuntimePermissionResponse = serde_json::from_str(&body)?;
    let written_permission_files = write_local_permission_files(WriteLocalPermissionFilesInput {
        check_license_root: check_license_root.clone(),
        verifier_input: response.verifier_input,
        minimum_revocation_epoch: args.minimum_revocation_epoch,
    })?;

    println!(
        "{}",
        serde_json::to_string_pretty(&CommandReport {
            success: true,
            authority_url,
            signed_copy_manifest_file: args.signed_copy_manifest_file.display().to_string(),
            copy_manifest_public_key_file: args.copy_manifest_public_key_file.display().to_string(),
            used_existing_permission_files: false,
            verified_permission_files: None,
            written_permission_files,
        })?
    );
    Ok(())
}

fn read_json<T: for<'de> serde::Deserialize<'de>>(path: &Path) -> anyhow::Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

fn read_text(path: &Path) -> anyhow::Result<String> {
    Ok(fs::read_to_string(path)?)
}

fn default_check_license_root() -> PathBuf {
    if let Ok(root) = env::var("BITFIELD_ROOT") {
        return PathBuf::from(root).join("check-license");
    }
    env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(".bitfield/check-license")
}
