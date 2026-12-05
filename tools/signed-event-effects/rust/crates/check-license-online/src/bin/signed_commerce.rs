//! Private JSON-stdin server adapter. This is not a public checkout endpoint.
use std::{io::{self, Read}, path::PathBuf};
use anyhow::{bail, Context, Result};
use clap::Parser;
use serde_json::json;
use check_license_online::commerce_client::{CommerceClient, CommerceClientConfig, CommerceRequest, SigningCredential, error_code};

#[derive(Debug, Parser)]
#[command(about = "Reserve server quotes and admit verified payments through the original Rust authority")]
struct Args {
    #[arg(long, env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_SIGNING_SEED_HEX_FILE",
        required_unless_present = "signing_seed_env_name", conflicts_with = "signing_seed_env_name")]
    signing_seed_hex_file: Option<PathBuf>,
    #[arg(long, required_unless_present = "signing_seed_hex_file", conflicts_with = "signing_seed_hex_file")]
    signing_seed_env_name: Option<String>,
    #[arg(long, env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_SIGNER_ID")]
    signer_id: String,
    #[arg(long, env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_NAMESPACE")]
    namespace: String,
    #[arg(long, env = "CHECK_LICENSE_ONLINE_AUTHORITY_URL")]
    authority_url: String,
    #[arg(long, env = "CHECK_LICENSE_ONLINE_ADMISSION_TIMEOUT_MS", default_value_t = 30000)]
    timeout_ms: u64,
}

async fn run(args: Args) -> Result<serde_json::Value> {
    const MAX_REQUEST: u64 = 1024 * 1024;
    let mut bytes = Vec::new();
    io::stdin().take(MAX_REQUEST + 1).read_to_end(&mut bytes).context("read private commerce request")?;
    if bytes.len() as u64 > MAX_REQUEST { bail!("the private commerce request exceeds its bounded input size"); }
    let request: CommerceRequest = serde_json::from_slice(&bytes).context("parse private commerce request")?;
    let credential = match (args.signing_seed_hex_file, args.signing_seed_env_name) {
        (Some(path), None) => SigningCredential::File(path),
        (None, Some(name)) => SigningCredential::EnvironmentField(name),
        _ => bail!("bind exactly one original credential source"),
    };
    let client = CommerceClient::new(CommerceClientConfig {
        authority_url: args.authority_url, signer_id: args.signer_id, namespace: args.namespace,
        credential, timeout_ms: args.timeout_ms,
    })?;
    client.dispatch(request).await
}

#[tokio::main]
async fn main() {
    match run(Args::parse()).await {
        Ok(result) => println!("{}", json!({ "ok": true, "result": result })),
        Err(error) => {
            // No seed values or raw request bodies are part of this envelope.
            println!("{}", json!({ "ok": false, "error": { "code": error_code(&error), "message": error.to_string() } }));
            std::process::exit(1);
        },
    }
}
