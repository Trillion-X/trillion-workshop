// /Users/brianakhtar/dev/architect/crates/check-license-online/src/bin/emit_issuer_v2_trial_bundle.rs
//
// Purpose:
// Emit the v2 per-device `runtime_permission` trial-lease signed-event/effect
// lifecycle bundle + reference fact set to disk as plain JSON, ready to be fed
// into `publish_signed_event_effect_state` (dry-run for structural/projection
// proof, or a real publish once an owner supplies real keys and an object
// store).
//
// Invariants:
// - The binary is a generic carrier: it reads/writes the SAME data shape the
//   publisher and the live issuer already understand. No product, account,
//   package, or payment vocabulary.
// - The rule-graph/lifecycle-graph shape is owned by
//   check_license_online::issuer_v2_trial_bundle (SSOT) -- this binary never
//   redefines it.
// - `--print-pubkey-for-seed-hex-file` is an unrelated utility mode: it derives
//   the public key for an arbitrary signing seed and exits immediately,
//   without touching bundle emission. It exists so an operator (or this
//   binary's own de-risking run) can derive `--publisher-public-key-hex` for
//   `publish_signed_event_effect_state` from the same seed file it will pass
//   to `--signing-seed-hex-file`, without hand-computing curve math.

use std::path::PathBuf;

use anyhow::{Context, Result};
use clap::Parser;
use entitlement::Signing;

use check_license_online::issuer_v2_trial_bundle::{
    issuer_v2_trial_lifecycle_bundle, issuer_v2_trial_reference_fact_set,
};

#[derive(Debug, Parser)]
#[command(about = "Emit the v2 trial-lease signed-event/effect lifecycle bundle + fact set")]
struct Args {
    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ISSUER_V2_TRIAL_OUT_DIR",
        default_value = "crates/check-license-online/deploy/issuer-v2-trial"
    )]
    out_dir: PathBuf,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ISSUER_V2_TRIAL_BUNDLE_ID",
        default_value = "bitfield-runtime-trial-lease-v2"
    )]
    bundle_id: String,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ISSUER_V2_TRIAL_FACT_SET_ID",
        default_value = "bitfield-runtime-trial-lease-v2-facts"
    )]
    fact_set_id: String,

    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ISSUER_V2_TRIAL_OPERATOR_PUBLIC_KEY_HEX"
    )]
    operator_public_key_hex: Option<String>,

    /// Comma-separated `app_environment` values the boot gate
    /// (`entitlement::verify_activation_lease`) will accept for this lease.
    /// Defaults to the real production environment the boot gate presents
    /// (`bitfield-runtime-kit/bitfield-runner/src/main.rs`), never a test
    /// value -- this binary is the operator/composition-root tool, so it is
    /// the caller responsible for supplying real values.
    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ISSUER_V2_TRIAL_ALLOWED_ENVIRONMENTS",
        default_value = "production"
    )]
    allowed_environments: String,

    /// Comma-separated `app_bundle_id` values the boot gate will accept for
    /// this lease. Defaults to the real production bundle id.
    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ISSUER_V2_TRIAL_ALLOWED_BUNDLE_IDS",
        default_value = "bitfield"
    )]
    allowed_bundle_ids: String,

    /// Lease TTL in seconds before the device must renew online.
    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ISSUER_V2_TRIAL_LEASE_TTL_SECONDS",
        default_value_t = 86400
    )]
    lease_ttl_seconds: i64,

    /// The `issuer_key_id` recorded on the minted lease.
    #[arg(
        long,
        env = "CHECK_LICENSE_ONLINE_ISSUER_V2_TRIAL_ISSUER_KEY_ID",
        default_value = "bitfield-trial-issuer"
    )]
    issuer_key_id: String,

    /// Utility mode: read a signing seed hex file, print the derived public
    /// key hex, and exit -- does not emit the bundle/fact-set.
    #[arg(long)]
    print_pubkey_for_seed_hex_file: Option<PathBuf>,
}

/// Splits a comma-separated CLI flag into a trimmed, non-empty `Vec<String>`.
fn split_comma_separated(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(|entry| entry.trim().to_string())
        .filter(|entry| !entry.is_empty())
        .collect()
}

fn main() -> Result<()> {
    let args = Args::parse();

    if let Some(seed_hex_file) = args.print_pubkey_for_seed_hex_file {
        let seed_hex = read_trimmed_file(&seed_hex_file, "signing seed hex file")?;
        let public_key_hex = Signing::public_key_from_private(&seed_hex)
            .map_err(|error| anyhow::anyhow!("derive public key from seed: {}", error.message))?;
        println!("{public_key_hex}");
        return Ok(());
    }

    let operator_public_key_hex = args
        .operator_public_key_hex
        .unwrap_or_else(reference_operator_public_key_hex);

    let allowed_environments = split_comma_separated(&args.allowed_environments);
    let allowed_bundle_ids = split_comma_separated(&args.allowed_bundle_ids);

    let bundle = issuer_v2_trial_lifecycle_bundle(
        &args.bundle_id,
        &operator_public_key_hex,
        &allowed_environments,
        &allowed_bundle_ids,
        args.lease_ttl_seconds,
        &args.issuer_key_id,
    );
    let fact_set = issuer_v2_trial_reference_fact_set(&args.fact_set_id);

    std::fs::create_dir_all(&args.out_dir)
        .with_context(|| format!("create out-dir at {}", args.out_dir.display()))?;

    let bundle_path = args.out_dir.join("lifecycle-bundle.json");
    let fact_set_path = args.out_dir.join("lifecycle-fact-set.json");

    std::fs::write(&bundle_path, serde_json::to_vec_pretty(&bundle)?)
        .with_context(|| format!("write lifecycle bundle to {}", bundle_path.display()))?;
    std::fs::write(&fact_set_path, serde_json::to_vec_pretty(&fact_set)?)
        .with_context(|| format!("write lifecycle fact set to {}", fact_set_path.display()))?;

    println!("{}", bundle_path.display());
    println!("{}", fact_set_path.display());
    Ok(())
}

fn read_trimmed_file(path: &std::path::Path, label: &str) -> Result<String> {
    let value = std::fs::read_to_string(path)
        .with_context(|| format!("read {label} at {}", path.display()))?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(anyhow::anyhow!("{label} is empty: {}", path.display()));
    }
    Ok(trimmed.to_string())
}

/// The reference/dry-run operator key: derived from the same test seed
/// ([7u8; 32]) the crate's own trial-grant test suite proves end-to-end.
/// An owner MUST override this via `--operator-public-key-hex` for any real
/// (non-dry-run) publish -- see deploy/issuer-v2-trial/README.md.
fn reference_operator_public_key_hex() -> String {
    Signing::public_key_from_private(&hex::encode([7u8; 32]))
        .expect("reference seed must derive a valid public key")
}
