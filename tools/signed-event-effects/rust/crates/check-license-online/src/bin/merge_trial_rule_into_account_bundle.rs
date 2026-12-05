// /Users/brianakhtar/dev/architect/crates/check-license-online/src/bin/merge_trial_rule_into_account_bundle.rs
//
// Purpose:
// The live license issuer (`bitfield-check-license`) loads a SINGLE signed
// signed-event/effect bundle and serves BOTH account-access rules (the
// owner's existing `license_access` / `account_plan` / `activation_count`
// emit rules) AND the per-device trial `runtime_permission` lease rule. This
// binary merges the SSOT trial rule + lifecycle attribute
// (`check_license_online::issuer_v2_trial_bundle`) into an owner's live
// account bundle, ADDITIVELY and IDEMPOTENTLY, so the deployable v2 bundle
// keeps every account rule instead of the bundle produced by
// `emit_issuer_v2_trial_bundle` (which is trial-ONLY and would drop every
// account rule if published over a live account).
//
// Invariants:
// - Never re-authors the trial rule/descriptor -- reads it from the SSOT
//   module (`issuer_v2_trial_bundle::merge_trial_rule_into_bundle`) so the
//   emitted shape can never silently drift from
//   tests/trial_grant_reference_test.rs.
// - Additive only: existing account rules, authorities, and lifecycle
//   attributes are preserved verbatim. A genuine collision on the
//   `protected_runtime_permission_descriptors` attribute key is a hard
//   failure (non-zero exit), never a silent overwrite.
// - `signed_at` is reset to a placeholder in the merged output -- the real
//   publisher (`publish_signed_event_effect_state`) overwrites it at sign
//   time, exactly as it does for a freshly emitted trial-only bundle.
// - This binary performs NO signing, NO object-store I/O, and NO dry-run
//   verification -- it produces a merged JSON file. The owner runs the
//   existing `publish_signed_event_effect_state --dry-run` over that output
//   to sign, verify, and project before publishing for real.

use std::path::PathBuf;

use anyhow::{Context, Result};
use clap::Parser;

use check_license_online::issuer_v2_trial_bundle::merge_trial_rule_into_bundle;
use check_license_online::signed_event_effect_state::SignedEventEffectLifecycleBundle;

#[derive(Debug, Parser)]
#[command(
    about = "Merge the v2 per-device trial runtime_permission rule into an owner's live account signed-event/effect bundle"
)]
struct Args {
    /// The owner's live v1 account bundle JSON (schema
    /// `signed-event-effects.lifecycle`) to merge the trial rule into.
    #[arg(long)]
    account_bundle: PathBuf,

    /// Where to write the merged bundle JSON.
    #[arg(long)]
    out: PathBuf,

    /// The signer authority allowed to sign `runtime.*` namespace events --
    /// the issuer operator key. Caller-supplied DATA, never hardcoded.
    #[arg(long)]
    operator_public_key_hex: String,

    /// Override the merged bundle's `bundle_id`. Defaults to keeping the
    /// account bundle's existing `bundle_id` unchanged, since the merged
    /// output stays the same object-store bundle.
    #[arg(long)]
    bundle_id: Option<String>,
}

fn main() -> Result<()> {
    let args = Args::parse();

    let account_bundle_json = std::fs::read(&args.account_bundle)
        .with_context(|| format!("read account bundle at {}", args.account_bundle.display()))?;
    let mut account_bundle: SignedEventEffectLifecycleBundle =
        serde_json::from_slice(&account_bundle_json).with_context(|| {
            format!(
                "parse account bundle JSON at {}",
                args.account_bundle.display()
            )
        })?;

    if let Some(bundle_id) = args.bundle_id {
        account_bundle.bundle_id = bundle_id;
    }
    // The publisher overwrites signed_at at sign time; placeholder here
    // keeps the merged file valid JSON without claiming a false signing
    // timestamp for content that has not been signed yet.
    account_bundle.signed_at = "1970-01-01T00:00:00Z".to_string();

    let report = merge_trial_rule_into_bundle(&mut account_bundle, &args.operator_public_key_hex)
        .map_err(|error| anyhow::anyhow!(error))?;

    if let Some(parent) = args.out.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create out directory at {}", parent.display()))?;
        }
    }
    std::fs::write(&args.out, serde_json::to_vec_pretty(&account_bundle)?)
        .with_context(|| format!("write merged bundle to {}", args.out.display()))?;

    println!("{}", args.out.display());
    println!(
        "merged: rules_added={} authority_added={} authority_namespace_merged={} descriptor_attribute_keys_added={}",
        report.rule_ids_added.len(),
        report.authority_added,
        report.authority_namespace_merged,
        report.descriptor_attribute_keys_added.len()
    );
    println!(
        "next: run `publish_signed_event_effect_state --dry-run --bundle {} --fact-set <account-fact-set> ...` to validate before publishing",
        args.out.display()
    );

    Ok(())
}
