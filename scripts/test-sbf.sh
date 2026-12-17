#!/bin/bash
# Builds target/deploy/deal.so and runs the MagicSVM suite (spec verification step 2).
# Needs cargo-build-sbf and Rust >= 1.93 (MagicSVM pulls agave 4.2).
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build-sbf --manifest-path programs/deal/Cargo.toml
target="${CARGO_TARGET_DIR:-target}"
mkdir -p target/deploy
[ "$target" = target ] || cp "$target/deploy/deal.so" target/deploy/deal.so
cargo test -p deal-magicsvm
