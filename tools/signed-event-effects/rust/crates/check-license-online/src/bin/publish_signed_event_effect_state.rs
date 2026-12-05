// /Users/brianakhtar/dev/architect/crates/check-license-online/src/bin/publish_signed_event_effect_state.rs
//
// Purpose:
// Publish signed-event/effect graph data and separately signed observed lifecycle facts.
//
// Invariants:
// - The binary is a generic carrier for signed lifecycle data.
// - The binary has no product, account, package, or payment vocabulary.
// - Private key material is read only from process input and never printed.

use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use chrono::{SecondsFormat, Utc};
use clap::Parser;
use object_store::{filesystem_object_store_method, ObjectStoreConfig, ObjectStoreRegistry};
use object_store_sigv4::sigv4_object_store_method;
use serde::Serialize;
use serde_json::Value;

use check_license_online::publish_signed_event_effect_state::{
    publish_signed_event_effect_state, sign_signed_event_effect_state,
};
use check_license_online::signed_event_effect_state::{
    SignedEventEffectLifecycleBundle, SignedEventEffectLifecycleFactSet,
    SignedEventEffectStateObjectKeys,
};

#[derive(Debug, Parser)]
#[command(about = "Publish generic signed-event/effect lifecycle state")]
struct Args {
    #[arg(long, env = "CHECK_LICENSE_ONLINE_LIFECYCLE_BUNDLE_PATH")]
    bundle: PathBuf,

    #[arg(long, env = "CHECK_LICENSE_ONLINE_LIFECYCLE_FACT_SET_PATH")]
    fact_set: PathBuf,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_LIFECYCLE_STATE_SIGNING_SEED_HEX_FILE"
    )]
    signing_seed_hex_file: PathBuf,

    #[arg(long, env = "CHECK_LICENSE_ONLINE_PUBLISHER_KEY_HEX")]
    publisher_public_key_hex: String,

    #[arg(long, env = "CHECK_LICENSE_ONLINE_OBJECT_STORE_METHOD")]
    object_store_method: String,

    #[arg(long, env = "CHECK_LICENSE_ONLINE_OBJECT_STORE_SETTINGS_JSON_FILE")]
    object_store_settings_json_file: Option<PathBuf>,

    #[arg(long, env = "CHECK_LICENSE_ONLINE_LIFECYCLE_STATE_SIGNED_AT")]
    signed_at: Option<String>,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_BUNDLE_OBJECT_KEY",
        default_value = "signed-event-effects/lifecycle-bundle.json"
    )]
    lifecycle_bundle_object_key: String,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_BUNDLE_SIGNATURE_OBJECT_KEY",
        default_value = "signed-event-effects/lifecycle-bundle.sig"
    )]
    lifecycle_bundle_signature_object_key: String,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_FACT_SET_OBJECT_KEY",
        default_value = "signed-event-effects/lifecycle-fact-set.json"
    )]
    lifecycle_fact_set_object_key: String,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_SIGNED_EVENT_EFFECT_LIFECYCLE_FACT_SET_SIGNATURE_OBJECT_KEY",
        default_value = "signed-event-effects/lifecycle-fact-set.sig"
    )]
    lifecycle_fact_set_signature_object_key: String,

    #[arg(long)]
    dry_run: bool,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    let bundle_bytes = std::fs::read(&args.bundle)
        .with_context(|| format!("read lifecycle bundle at {}", args.bundle.display()))?;
    let fact_set_bytes = std::fs::read(&args.fact_set)
        .with_context(|| format!("read lifecycle fact set at {}", args.fact_set.display()))?;
    let mut bundle: SignedEventEffectLifecycleBundle =
        serde_json::from_slice(&bundle_bytes).context("parse lifecycle bundle JSON")?;
    let mut fact_set: SignedEventEffectLifecycleFactSet =
        serde_json::from_slice(&fact_set_bytes).context("parse lifecycle fact set JSON")?;
    let signed_at = args.signed_at.unwrap_or_else(publish_timestamp);
    bundle.signed_at = signed_at.clone();
    fact_set.signed_at = signed_at;
    let signing_seed_hex = read_trimmed_file(&args.signing_seed_hex_file, "signing seed hex file")?;
    let keys = SignedEventEffectStateObjectKeys {
        lifecycle_bundle: args.lifecycle_bundle_object_key,
        lifecycle_bundle_signature: args.lifecycle_bundle_signature_object_key,
        lifecycle_fact_set: args.lifecycle_fact_set_object_key,
        lifecycle_fact_set_signature: args.lifecycle_fact_set_signature_object_key,
    };

    let report = if args.dry_run {
        sign_signed_event_effect_state(
            &bundle,
            &fact_set,
            &keys,
            &signing_seed_hex,
            &args.publisher_public_key_hex,
        )
        .map_err(|error| anyhow!("sign and verify lifecycle state: {}", error.message))?
        .report
    } else {
        let settings_json_file =
            args.object_store_settings_json_file
                .as_ref()
                .ok_or_else(|| {
                    anyhow!("--object-store-settings-json-file is required when dry_run is false")
                })?;
        let settings_json =
            read_trimmed_file(settings_json_file, "object-store settings JSON file")?;
        let settings: Value =
            serde_json::from_str(&settings_json).context("parse object store settings JSON")?;
        let object_store = signed_event_effect_object_store_registry()
            .build(&ObjectStoreConfig {
                method: args.object_store_method,
                settings,
            })
            .context("build object store")?;
        publish_signed_event_effect_state(
            object_store.as_ref(),
            &bundle,
            &fact_set,
            &keys,
            &signing_seed_hex,
            &args.publisher_public_key_hex,
        )
        .await
        .map_err(|error| anyhow!("publish lifecycle state: {}", error.message))?
    };

    let output = PublishOutput {
        ok: true,
        dry_run: args.dry_run,
        report,
    };
    println!("{}", serde_json::to_string_pretty(&output)?);
    Ok(())
}

fn read_trimmed_file(path: &Path, label: &str) -> Result<String> {
    let value = std::fs::read_to_string(path)
        .with_context(|| format!("read {label} at {}", path.display()))?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("{label} is empty: {}", path.display()));
    }
    Ok(trimmed.to_string())
}

fn publish_timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn signed_event_effect_object_store_registry() -> ObjectStoreRegistry {
    ObjectStoreRegistry::new()
        .with_method(filesystem_object_store_method())
        .with_method(sigv4_object_store_method())
}

#[derive(Debug, Serialize)]
struct PublishOutput {
    ok: bool,
    dry_run: bool,
    report: check_license_online::publish_signed_event_effect_state::SignedEventEffectPublishReport,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publisher_registry_accepts_filesystem_object_store_method() {
        let root_dir = std::env::temp_dir().join(format!(
            "check-license-online-publisher-store-{}",
            std::process::id()
        ));
        signed_event_effect_object_store_registry()
            .build(&ObjectStoreConfig {
                method: "filesystem".to_string(),
                settings: serde_json::json!({ "root_dir": root_dir }),
            })
            .expect("publisher registry should build the configured filesystem object store");
    }
}
