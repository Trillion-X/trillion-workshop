#!/bin/bash
# Build the Workflow Host from the Workshop against the optional engine in trillion-rust.
#   WF_HOME                       folder holding the build and the resulting binary
#   WF_WORKSHOP                   Workshop checkout whose origin/main is built
#   WF_INSTALLER                  optional host installer, named in the printed command
#   WF_CONTENT_CRYPTO_CHECKOUT    trillion-rust checkout holding the engine and its Rust dependencies
#   WF_TRILLION_RUST_REVISION    optional exact engine revision; defaults to origin/main
#
# This script prints the source revisions and installer command. It installs nothing.
set -euo pipefail
: "${WF_HOME:?set WF_HOME to the folder the build works in}"
: "${WF_WORKSHOP:?set WF_WORKSHOP to the Workshop checkout}"
: "${WF_CONTENT_CRYPTO_CHECKOUT:?set WF_CONTENT_CRYPTO_CHECKOUT to a trillion-rust checkout}"
mkdir -p "$WF_HOME/build"
R=$(cd "$WF_HOME/build" && pwd)
git -C "$WF_WORKSHOP" fetch -q origin
TIP=$(git -C "$WF_WORKSHOP" rev-parse --verify origin/main)
if [ -z "${WF_TRILLION_RUST_REVISION:-}" ]; then
    git -C "$WF_CONTENT_CRYPTO_CHECKOUT" fetch -q origin
fi
ENGINE=$(git -C "$WF_CONTENT_CRYPTO_CHECKOUT" rev-parse --verify "${WF_TRILLION_RUST_REVISION:-origin/main}^{commit}")
stage=$(mktemp -d "$R/wf-sources.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage/workshop" "$stage/trillion-rust"
git -C "$WF_WORKSHOP" archive "$TIP" tools/workflow-host | tar -xf - -C "$stage/workshop"
git -C "$WF_CONTENT_CRYPTO_CHECKOUT" archive "$ENGINE" crates tools/workflows tools/shared-code/crates |
    tar -xf - -C "$stage/trillion-rust"
TARGET="${CARGO_TARGET_DIR:-$R/target}"
case "$TARGET" in
    /*) ;;
    *) TARGET="$PWD/$TARGET" ;;
esac
(
    cd "$stage/workshop/tools/workflow-host"
    CARGO_TARGET_DIR="$TARGET" cargo build --locked --quiet --release
)
printf 'built %s/release/wf from Workshop %s with trillion-rust %s at %s\n' "$TARGET" "$TIP" "$ENGINE" "$(date '+%-I:%M %p %Z')"
printf 'to install: %s %s/release/wf %s\n' "${WF_INSTALLER:-the host installer}" "$TARGET" "$TIP"
