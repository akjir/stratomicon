#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
    echo "Usage: $0 <plugin-directory> [output.nomp]" >&2
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPOSITORY_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=scripts/_shell_common.sh
source "${SCRIPT_DIR}/_shell_common.sh"
CALLER_PWD="$(pwd)"
PLUGIN_DIR="$(cd "$1" && pwd)"
MANIFEST_PATH="${PLUGIN_DIR}/plugin.nom"

if [[ -L "${MANIFEST_PATH}" || ! -f "${MANIFEST_PATH}" ]]; then
    echo "Missing or symlinked plugin.nom at package root: ${MANIFEST_PATH}" >&2
    exit 1
fi

OUTPUT_PATH="${2:-}"
if [[ -n "${OUTPUT_PATH}" && "${OUTPUT_PATH}" != /* && ! "${OUTPUT_PATH}" =~ ^[A-Za-z]:[/\\] ]]; then
    OUTPUT_PATH="${CALLER_PWD}/${OUTPUT_PATH#./}"
fi

to_host_path() {
    to_native_path "$1"
}

BIN_EXT=""
case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
        BIN_EXT=".exe"
        ;;
esac

is_prebuilt_bin_fresh() {
    local candidate="$1"
    local search_roots=()
    local root_candidate
    for root_candidate in \
        "${REPOSITORY_ROOT}/Cargo.toml" \
        "${REPOSITORY_ROOT}/crates/stratomicon-library" \
        "${REPOSITORY_ROOT}/crates/stratomicon-ruleset" \
        "${REPOSITORY_ROOT}/crates/stratomicon-plugin" \
        "${REPOSITORY_ROOT}/crates/stratomicon-plugin-cli"
    do
        if [[ -e "$root_candidate" ]]; then
            search_roots+=("$root_candidate")
        fi
    done
    if ((${#search_roots[@]} == 0)); then
        return 0
    fi
    local newer_source=""
    newer_source="$(find "${search_roots[@]}" -type f \( -name '*.rs' -o -name 'Cargo.toml' \) -newer "$candidate" -print -quit 2>/dev/null || true)"
    [[ -z "$newer_source" ]]
}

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
        if [[ -x "${candidate}" && ! -d "${candidate}" ]] && is_prebuilt_bin_fresh "${candidate}"; then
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
