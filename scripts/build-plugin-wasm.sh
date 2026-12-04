#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

REPOSITORY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST_PATH="${REPOSITORY_ROOT}/plugins/core/pdf/wasm/Cargo.toml"
WASM_TARGET_DIR="${REPOSITORY_ROOT}/build/wasm"
OUTPUT_WASM="${REPOSITORY_ROOT}/plugins/core/pdf/pdf_inspector.wasm"

cargo build \
    --manifest-path "${MANIFEST_PATH}" \
    --target wasm32-unknown-unknown \
    --target-dir "${WASM_TARGET_DIR}" \
    --release

cp "${WASM_TARGET_DIR}/wasm32-unknown-unknown/release/stratomicon_pdf_inspector.wasm" \
    "${OUTPUT_WASM}"

echo "Built ${OUTPUT_WASM} ($(wc -c < "${OUTPUT_WASM}") bytes)"
