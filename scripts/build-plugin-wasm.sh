#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

REPOSITORY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPOSITORY_ROOT}"

MANIFEST_PATH="plugins/core/app-pdf/wasm/Cargo.toml"
WASM_TARGET_DIR="${STRATOMICON_WASM_TARGET_DIR:-${CARGO_TARGET_DIR:-build/wasm}}"
OUTPUT_WASM="plugins/core/app-pdf/pdf_toolkit.wasm"

cargo build \
    --manifest-path "${MANIFEST_PATH}" \
    --lib \
    --target wasm32-unknown-unknown \
    --target-dir "${WASM_TARGET_DIR}" \
    --release

BUILT_WASM="${WASM_TARGET_DIR}/wasm32-unknown-unknown/release/stratomicon_pdf_toolkit.wasm"
if command -v wasm-opt >/dev/null 2>&1; then
    wasm-opt -Oz --strip-debug "${BUILT_WASM}" -o "${OUTPUT_WASM}"
else
    cp "${BUILT_WASM}" "${OUTPUT_WASM}"
fi

echo "Built ${OUTPUT_WASM} ($(wc -c < "${OUTPUT_WASM}") bytes)"
