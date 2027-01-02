#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Linux desktop builder for Stratomicon.
# Compiles the Linux desktop binary (embedding frontend and SHA-256-verified Core plugins)
# via Cargo in build/cargo/<profile>/ and atomically exports the finished executable(s)
# into dist/linux/ (or --out <dir>) for direct use or system installation via
# scripts/install-linux.sh.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=scripts/_shell_common.sh
source "${SCRIPT_DIR}/_shell_common.sh"
APP_DIR="${ROOT_DIR}/crates/stratomicon-app"

if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
    if [[ "${CARGO_TARGET_DIR}" != /* ]]; then
        if command -v realpath >/dev/null 2>&1; then
            CARGO_TARGET_ROOT="$(realpath -m -- "${CARGO_TARGET_DIR}")"
        else
            CARGO_TARGET_ROOT="${PWD}/${CARGO_TARGET_DIR#./}"
        fi
        export CARGO_TARGET_DIR="${CARGO_TARGET_ROOT}"
    else
        CARGO_TARGET_ROOT="${CARGO_TARGET_DIR}"
    fi
else
    CARGO_TARGET_ROOT="${ROOT_DIR}/build/cargo"
fi

BUILD_PROFILE="release"
OUT_DIR="${ROOT_DIR}/dist/linux"
CUSTOM_OUT_DIR=""
WITH_SERVER=false
WITH_WASM=false
TEMP_FILES=()

cleanup() {
    local file
    for file in "${TEMP_FILES[@]}"; do
        if [[ -n "$file" && ( -e "$file" || -L "$file" ) ]]; then
            rm -f -- "$file" 2>/dev/null || true
        fi
    done
}
trap cleanup EXIT

usage() {
    cat <<'EOF'
Usage: scripts/build-linux.sh [OPTIONS]

Build Stratomicon Linux binaries via Cargo (keeping intermediate artifacts in build/cargo/)
and export the finished executable(s) into dist/linux/ (or --out <dir>).

Options:
  --release           Build optimized release binaries (default).
  --dist              Build using the fat-LTO dist Cargo profile (smaller binary, slower build).
  --debug             Build debug binaries for local testing.
  --with-server       Also compile and export the standalone stratomicon-server binary.
  --with-wasm         Rebuild the optional Core PDF plugin WASM module before building.
  --out <dir>         Destination directory for finished binaries (default: dist/linux).
  -h, --help          Show this help message.

Environment overrides:
  CARGO_TARGET_DIR    Override Cargo target directory (default: build/cargo from .cargo/config.toml).
EOF
}

die() {
    echo "Error: $*" >&2
    exit 1
}

require_linux() {
    local os_name
    os_name="$(uname -s)"
    [[ "$os_name" == "Linux" ]] || die "scripts/build-linux.sh supports Linux only (detected: ${os_name})."
}

validate_out_dir() {
    local raw_dir="$1"
    [[ -n "$raw_dir" ]] || die "Output directory must not be empty."
    if [[ "$raw_dir" == *$'\n'* || "$raw_dir" == *$'\r'* ]]; then
        die "Output directory must not contain newline characters."
    fi
    local trimmed="${raw_dir%/}"
    if [[ -n "$trimmed" && -L "$trimmed" ]]; then
        die "Refusing to use symlinked output directory: ${raw_dir}"
    fi
    local resolved
    if command -v realpath >/dev/null 2>&1; then
        resolved="$(realpath -m -- "$raw_dir")"
    elif [[ "$raw_dir" == /* ]]; then
        resolved="$raw_dir"
    else
        resolved="${PWD}/${raw_dir}"
    fi
    local normalized="${resolved%/}"
    [[ -n "$normalized" && "$normalized" != "/" ]] || die "Refusing to use '/' as output directory."
    printf '%s\n' "$normalized"
}

read_app_version() {
    if resolve_python_cmd >/dev/null 2>&1; then
        local config_path
        config_path="$(to_native_path "${APP_DIR}/tauri.conf.json")"
        "${PYTHON_CMD[@]}" - "${config_path}" <<'PY' | tr -d '\r'
import json
import sys

with open(sys.argv[1], "r", encoding="utf-8") as handle:
    data = json.load(handle)
print(data.get("version", "0.0.0"))
PY
        return 0
    fi
    sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
        "${APP_DIR}/tauri.conf.json" | head -n 1
}

read_git_revision() {
    if ! command -v git >/dev/null 2>&1 || [[ ! -e "${ROOT_DIR}/.git" ]]; then
        printf 'unknown\n'
        return 0
    fi
    local short_hash
    short_hash="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || true)"
    if [[ -z "$short_hash" ]]; then
        printf 'unknown\n'
        return 0
    fi
    if ! git -C "$ROOT_DIR" diff --quiet --ignore-submodules HEAD -- 2>/dev/null; then
        printf '%s-dirty\n' "$short_hash"
    else
        printf '%s\n' "$short_hash"
    fi
}

stage_dist_binary() {
    local source_bin="$1"
    local dist_dir="$2"
    local target_name="$3"
    local target_bin="${dist_dir}/${target_name}"
    local staged_bin

    [[ -f "$source_bin" && ! -L "$source_bin" && -x "$source_bin" ]] \
        || die "Built binary not found or not executable: ${source_bin}"
    [[ ! -L "$dist_dir" ]] \
        || die "Refusing to write dist artifacts through symlink directory: ${dist_dir}"

    install -d -m 0755 "$dist_dir"
    staged_bin="$(mktemp "${dist_dir}/.${target_name}.dist-XXXXXX")"
    TEMP_FILES+=("$staged_bin")
    if ! install -m 0755 "$source_bin" "$staged_bin"; then
        die "Failed to stage dist binary at ${staged_bin}."
    fi
    if ! mv -f -- "$staged_bin" "$target_bin"; then
        die "Failed to promote staged dist binary to ${target_bin}."
    fi
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --release)
                BUILD_PROFILE="release"
                shift
                ;;
            --dist)
                BUILD_PROFILE="dist"
                shift
                ;;
            --debug)
                BUILD_PROFILE="debug"
                shift
                ;;
            --with-server)
                WITH_SERVER=true
                shift
                ;;
            --with-wasm)
                WITH_WASM=true
                shift
                ;;
            --out)
                [[ $# -ge 2 ]] || die "--out requires a directory argument."
                CUSTOM_OUT_DIR="$2"
                shift 2
                ;;
            --out=*)
                CUSTOM_OUT_DIR="${1#*=}"
                shift
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *)
                die "Unknown option: $1 (run with --help for usage)."
                ;;
        esac
    done
}

main() {
    parse_args "$@"
    require_linux

    if [[ "$EUID" -eq 0 ]]; then
        die "Do not build with cargo as root. Run './scripts/build-linux.sh' as your regular user."
    fi
    command -v cargo >/dev/null 2>&1 || die "cargo not found on PATH. Install the Rust toolchain first."

    local target_out_dir
    if [[ -n "$CUSTOM_OUT_DIR" ]]; then
        target_out_dir="$(validate_out_dir "$CUSTOM_OUT_DIR")"
    else
        target_out_dir="$(validate_out_dir "$OUT_DIR")"
    fi

    if [[ "$WITH_WASM" == "true" ]]; then
        echo "[build] Rebuilding optional Core PDF plugin WASM module..."
        "${BASH:-bash}" "${SCRIPT_DIR}/build-plugin-wasm.sh"
    fi

    local cargo_profile_args=()
    local target_bin_dir="${CARGO_TARGET_ROOT}/${BUILD_PROFILE}"
    case "$BUILD_PROFILE" in
        release)
            cargo_profile_args=(--release)
            ;;
        dist)
            cargo_profile_args=(--profile dist)
            ;;
        debug)
            cargo_profile_args=()
            ;;
        *)
            die "Unsupported build profile: ${BUILD_PROFILE}"
            ;;
    esac

    echo "[build] Compiling ${BUILD_PROFILE} Stratomicon desktop application..."
    (
        cd "$ROOT_DIR"
        cargo build "${cargo_profile_args[@]}" -p stratomicon-app --bin stratomicon
    )
    echo "[dist] Staging Stratomicon desktop binary into ${target_out_dir}..."
    stage_dist_binary "${target_bin_dir}/stratomicon" "$target_out_dir" "stratomicon"

    if [[ "$WITH_SERVER" == "true" ]]; then
        echo "[build] Compiling ${BUILD_PROFILE} stratomicon-server binary..."
        (
            cd "$ROOT_DIR"
            cargo build "${cargo_profile_args[@]}" -p stratomicon-server --bin stratomicon-server
        )
        echo "[dist] Staging stratomicon-server binary into ${target_out_dir}..."
        stage_dist_binary "${target_bin_dir}/stratomicon-server" "$target_out_dir" "stratomicon-server"
    fi

    local app_version git_rev
    app_version="$(read_app_version)"
    git_rev="$(read_git_revision)"

    echo ""
    echo "Built Stratomicon ${app_version} (${git_rev}) [${BUILD_PROFILE}] into ${target_out_dir}:"
    echo "  ${target_out_dir}/stratomicon ($(wc -c < "${target_out_dir}/stratomicon") bytes)"
    if [[ "$WITH_SERVER" == "true" ]]; then
        echo "  ${target_out_dir}/stratomicon-server ($(wc -c < "${target_out_dir}/stratomicon-server") bytes)"
    fi
}

main "$@"
