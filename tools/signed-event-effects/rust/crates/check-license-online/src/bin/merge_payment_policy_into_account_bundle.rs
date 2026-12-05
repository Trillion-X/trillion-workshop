//! Prepare the original bundle for commerce; the existing publisher performs
//! signing, observed-fact verification and object-store publication afterwards.
use std::path::PathBuf;
use anyhow::{Context, Result};
use clap::Parser;
use check_license_online::commerce_policy::merge_payment_policy;
use check_license_online::signed_event_effect_state::SignedEventEffectLifecycleBundle;
#[derive(Parser)]
struct Args {
    #[arg(long)] account_bundle: PathBuf,
    #[arg(long)] payment_rules: PathBuf,
    #[arg(long)] namespace: String,
    #[arg(long)] out: PathBuf,
}
fn main() -> Result<()> {
    let args = Args::parse();
    let mut bundle: SignedEventEffectLifecycleBundle = serde_json::from_slice(
        &std::fs::read(&args.account_bundle).context("read original account bundle")?)?;
    let rules = serde_json::from_slice(&std::fs::read(&args.payment_rules).context("read canonical payment rules")?)?;
    let report = merge_payment_policy(&mut bundle, &rules, &args.namespace)?;
    std::fs::write(&args.out, serde_json::to_vec_pretty(&bundle)?).context("write reviewed unsigned merged bundle")?;
    println!("{}", serde_json::to_string(&report)?);
    Ok(())
}
