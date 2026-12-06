#!/bin/sh
# Build the original Rust owner. Inherit all compiler/admission/resource controls.
set -eu
signed_effects_tool=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
signed_effects_source="$signed_effects_tool/rust"
cargo build --locked --release --manifest-path "$signed_effects_source/Cargo.toml" --package check-license-online --bins
signed_effects_target=${CARGO_TARGET_DIR:-"$signed_effects_source/target"}
case "$signed_effects_target" in /*) ;; *) signed_effects_target="$PWD/$signed_effects_target" ;; esac
if [ -n "${CARGO_BUILD_TARGET:-}" ]; then
  signed_effects_release="$signed_effects_target/$CARGO_BUILD_TARGET/release"
else
  signed_effects_release="$signed_effects_target/release"
fi
signed_effects_output="$signed_effects_tool/built/native"
mkdir -p "$signed_effects_output"
for signed_effects_program in check-license-online admit-signed-event-effects publish_signed_event_effect_state merge_trial_rule_into_account_bundle emit_issuer_v2_trial_bundle write-protected-runtime-local-device-identity write-protected-runtime-permission-files signed-commerce merge_payment_policy_into_account_bundle audit-retained-signed-events
do
  install -m 0755 "$signed_effects_release/$signed_effects_program" "$signed_effects_output/$signed_effects_program"
done
