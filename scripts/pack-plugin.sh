#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
    echo "Usage: $0 <plugin-directory> [output.nomp]" >&2
    exit 1
fi

REPOSITORY_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DIR="$(cd "$1" && pwd)"
MANIFEST_PATH="${PLUGIN_DIR}/plugin.nom"

if [[ -L "${MANIFEST_PATH}" || ! -f "${MANIFEST_PATH}" ]]; then
    echo "Missing or symlinked plugin.nom at package root: ${MANIFEST_PATH}" >&2
    exit 1
fi

OUTPUT_PATH="${2:-}"

to_host_path() {
    local raw_path="$1"
    if [[ -n "${raw_path}" ]] && command -v cygpath >/dev/null 2>&1; then
        cygpath -w "${raw_path}"
    else
        printf '%s\n' "${raw_path}"
    fi
}

BIN_EXT=""
case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
        BIN_EXT=".exe"
        ;;
esac

resolve_strat_plugin_bin() {
    local candidates=()
    if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
        candidates+=(
            "${CARGO_TARGET_DIR}/release/strat-plugin${BIN_EXT}"
            "${CARGO_TARGET_DIR}/debug/strat-plugin${BIN_EXT}"
        )
    fi
    candidates+=(
        "${REPOSITORY_ROOT}/build/cargo/release/strat-plugin${BIN_EXT}"
        "${REPOSITORY_ROOT}/build/cargo/debug/strat-plugin${BIN_EXT}"
        "${REPOSITORY_ROOT}/target/release/strat-plugin${BIN_EXT}"
        "${REPOSITORY_ROOT}/target/debug/strat-plugin${BIN_EXT}"
    )

    local candidate
    for candidate in "${candidates[@]}"; do
        if [[ -x "${candidate}" && ! -d "${candidate}" ]]; then
            printf '%s\n' "${candidate}"
            return 0
        fi
    done
    return 1
}

HOST_PLUGIN_DIR="$(to_host_path "${PLUGIN_DIR}")"
PACK_ARGS=(pack "${HOST_PLUGIN_DIR}")

if [[ -n "${OUTPUT_PATH}" ]]; then
    HOST_OUTPUT_PATH="$(to_host_path "${OUTPUT_PATH}")"
    PACK_ARGS+=(--out "${HOST_OUTPUT_PATH}")
else
    HOST_OUT_DIR="$(to_host_path "${REPOSITORY_ROOT}/dist/plugins")"
    PACK_ARGS+=(--out-dir "${HOST_OUT_DIR}")
fi

if STRAT_PLUGIN_BIN="$(resolve_strat_plugin_bin)"; then
    exec "${STRAT_PLUGIN_BIN}" "${PACK_ARGS[@]}"
fi

cd "${REPOSITORY_ROOT}"
exec cargo run -q -p stratomicon-plugin-cli --bin strat-plugin -- "${PACK_ARGS[@]}"
