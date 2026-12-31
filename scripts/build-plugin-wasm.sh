#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

REPOSITORY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPOSITORY_ROOT}"

MANIFEST_PATH="plugins/core/app-pdf/wasm/Cargo.toml"
WASM_TARGET_DIR="${STRATOMICON_WASM_TARGET_DIR:-${CARGO_TARGET_DIR:+${CARGO_TARGET_DIR%/}-wasm}}"
WASM_TARGET_DIR="${WASM_TARGET_DIR:-build/wasm}"
OUTPUT_WASM="plugins/core/app-pdf/pdf_toolkit.wasm"
TMP_WASM=""

cleanup() {
    if [[ -n "${TMP_WASM}" && -e "${TMP_WASM}" ]]; then
        rm -f -- "${TMP_WASM}"
    fi
}
trap cleanup EXIT

cargo build \
    --manifest-path "${MANIFEST_PATH}" \
    --lib \
    --target wasm32-unknown-unknown \
    --target-dir "${WASM_TARGET_DIR}" \
    --release

BUILT_WASM="${WASM_TARGET_DIR}/wasm32-unknown-unknown/release/stratomicon_pdf_toolkit.wasm"
TMP_WASM="$(mktemp "$(dirname "${OUTPUT_WASM}")/.pdf_toolkit.wasm.tmp-XXXXXX")"
if command -v wasm-opt >/dev/null 2>&1; then
    wasm-opt -Oz --strip-debug "${BUILT_WASM}" -o "${TMP_WASM}"
else
    cp "${BUILT_WASM}" "${TMP_WASM}"
fi
chmod 0644 "${TMP_WASM}"
mv -f -- "${TMP_WASM}" "${OUTPUT_WASM}"
TMP_WASM=""

echo "Built ${OUTPUT_WASM} ($(wc -c < "${OUTPUT_WASM}") bytes)"
