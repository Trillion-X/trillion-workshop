#!/bin/sh
# Build this tool's programs into built/native. Inherit all compiler/admission/resource controls.
# signed-event-effects: the stdin/stdout program, from its own workspace (core + crypto + program only).
# audit-retained-signed-events: the read-only audit of retained old-client logs, kept while such a log exists.
set -eu
signed_effects_tool=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
signed_effects_output="$signed_effects_tool/built/native"
mkdir -p "$signed_effects_output"
signed_effects_release_of() {
  signed_effects_target=${CARGO_TARGET_DIR:-"$1/target"}
  case "$signed_effects_target" in /*) ;; *) signed_effects_target="$PWD/$signed_effects_target" ;; esac
  if [ -n "${CARGO_BUILD_TARGET:-}" ]; then
    echo "$signed_effects_target/$CARGO_BUILD_TARGET/release"
  else
    echo "$signed_effects_target/release"
  fi
}
signed_effects_program_source="$signed_effects_tool/rust/vendor/signed-event-effects"
cargo build --locked --release --manifest-path "$signed_effects_program_source/Cargo.toml" --package signed-event-effects-program --bin signed-event-effects
install -m 0755 "$(signed_effects_release_of "$signed_effects_program_source")/signed-event-effects" "$signed_effects_output/signed-event-effects"
signed_effects_audit_source="$signed_effects_tool/rust"
cargo build --locked --release --manifest-path "$signed_effects_audit_source/Cargo.toml" --package check-license-online --bin audit-retained-signed-events
install -m 0755 "$(signed_effects_release_of "$signed_effects_audit_source")/audit-retained-signed-events" "$signed_effects_output/audit-retained-signed-events"
