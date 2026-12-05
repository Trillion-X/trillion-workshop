// /Users/brianakhtar/dev/architect/crates/check-license-online/src/bin/write_protected_runtime_local_device_identity.rs
//
// Purpose: ensure the protected-runtime local device identity exists and print
// the exact file/hash the caller can use for later admission or permission work.

use std::env;
use std::path::PathBuf;

use check_license_online::protected_runtime_permission::{
    ensure_device_identity, THIS_DEVICE_KEY_FILE,
};
use clap::Parser;
use serde::Serialize;

#[derive(Debug, Parser)]
struct Args {
    #[arg(long, env = "BITFIELD_CHECK_LICENSE_ROOT")]
    check_license_root: Option<PathBuf>,
}

#[derive(Debug, Serialize)]
struct CommandReport {
    success: bool,
    check_license_root: String,
    identity_file: String,
    device_public_key_hash: String,
}

#[derive(Debug, Serialize)]
struct CommandError {
    success: bool,
    code: &'static str,
    message: String,
}

fn main() {
    if let Err(error) = run(Args::parse()) {
        println!(
            "{}",
            serde_json::to_string_pretty(&CommandError {
                success: false,
                code: "WRITE_PROTECTED_RUNTIME_LOCAL_DEVICE_IDENTITY_FAILED",
                message: error.to_string(),
            })
            .expect("serialize command error")
        );
        std::process::exit(1);
    }
}

fn run(args: Args) -> anyhow::Result<()> {
    let check_license_root = args
        .check_license_root
        .unwrap_or_else(default_check_license_root);
    let identity = ensure_device_identity(&check_license_root)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&CommandReport {
            success: true,
            check_license_root: check_license_root.display().to_string(),
            identity_file: check_license_root
                .join(THIS_DEVICE_KEY_FILE)
                .display()
                .to_string(),
            device_public_key_hash: identity.device_public_key_hash,
        })?
    );
    Ok(())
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
