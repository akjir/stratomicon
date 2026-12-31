#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Linux installer, updater, and uninstaller for Stratomicon.
# Builds the release desktop binary (embedding frontend and SHA-256-verified Core plugins),
# installs or atomically updates the executable, desktop launcher entry, and hicolor icons,
# and keeps production user data ($XDG_DATA_HOME/stratomicon) isolated from local dev runs
# ($XDG_DATA_HOME/dev.stratomicon.app).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${ROOT_DIR}/crates/stratomicon-app"
ICONS_SRC_DIR="${APP_DIR}/icons"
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
RELEASE_BIN_DIR="${CARGO_TARGET_ROOT}/release"

INSTALL_SCOPE="user"
CUSTOM_PREFIX=""
ACTION="install"
NO_BUILD=false
WITH_SERVER=false
WITH_WASM=false
USE_SUDO=false
TEMP_FILES=()

cleanup() {
    local file
    for file in "${TEMP_FILES[@]}"; do
        if [[ -n "$file" && ( -e "$file" || -L "$file" ) ]]; then
            rm -f -- "$file" 2>/dev/null || run_privileged rm -f -- "$file" 2>/dev/null || true
        fi
    done
}
trap cleanup EXIT

usage() {
    cat <<'EOF'
Usage: scripts/install-linux.sh [OPTIONS]

Build and install or update Stratomicon on Linux with desktop launcher integration.
Installed release builds store config.nom, logs, caches, and materialized Core plugins under
${XDG_DATA_HOME:-$HOME/.local/share}/stratomicon, separated from development runs
(${XDG_DATA_HOME:-$HOME/.local/share}/dev.stratomicon.app).

Options:
  --user              Install or update for the current user in ~/.local (default; no sudo).
  --system            Install or update system-wide in /usr/local (builds as user, uses sudo to install).
  --prefix <dir>      Install or update into a custom prefix (<dir>/bin, <dir>/share/...).
  --with-server       Also build and install the standalone stratomicon-server binary.
  --with-wasm         Rebuild the optional Core PDF plugin WASM module before building.
  --dist              Build using the fat-LTO dist Cargo profile (smaller binary, slower build).
  --no-build          Skip cargo build and install existing binaries from build/cargo/<profile>/.
  --uninstall         Remove installed Stratomicon binaries, desktop entry, and icons (keeps user data and vaults).
  -h, --help          Show this help message.

Environment overrides:
  CARGO_TARGET_DIR    Override Cargo target directory (default: build/cargo from .cargo/config.toml).
  XDG_DATA_HOME       Standard XDG user data root used at runtime (default: $HOME/.local/share).
EOF
}

die() {
    echo "Error: $*" >&2
    exit 1
}

require_linux() {
    local os_name
    os_name="$(uname -s)"
    [[ "$os_name" == "Linux" ]] || die "scripts/install-linux.sh supports Linux only (detected: ${os_name})."
}

validate_prefix() {
    local raw_prefix="$1"
    [[ -n "$raw_prefix" ]] || die "Install prefix must not be empty."
    if [[ "$raw_prefix" == *$'\n'* || "$raw_prefix" == *$'\r'* ]]; then
        die "Install prefix must not contain newline characters."
    fi
    local resolved
    if command -v realpath >/dev/null 2>&1; then
        resolved="$(realpath -m -- "$raw_prefix")"
    elif [[ "$raw_prefix" == /* ]]; then
        resolved="$raw_prefix"
    else
        resolved="${PWD}/${raw_prefix}"
    fi
    local normalized="${resolved%/}"
    [[ -n "$normalized" && "$normalized" != "/" ]] || die "Refusing to use '/' as install prefix."
    printf '%s\n' "$normalized"
}

resolve_prefix() {
    if [[ -n "$CUSTOM_PREFIX" ]]; then
        validate_prefix "$CUSTOM_PREFIX"
        return 0
    fi
    if [[ "$INSTALL_SCOPE" == "system" ]]; then
        printf '/usr/local\n'
        return 0
    fi
    printf '%s/.local\n' "$HOME"
}

read_app_version() {
    if command -v python3 >/dev/null 2>&1; then
        python3 - "${APP_DIR}/tauri.conf.json" <<'PY'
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

read_meta_field() {
    local meta_file="$1"
    local key="$2"
    if [[ ! -f "$meta_file" ]]; then
        return 0
    fi
    awk -F '=' -v target="$key" '$1 == target { print substr($0, index($0, "=") + 1); exit }' "$meta_file"
}

needs_sudo_for_prefix() {
    local prefix="$1"
    if [[ "$EUID" -eq 0 ]]; then
        return 1
    fi
    local probe="$prefix"
    while [[ ! -e "$probe" && "$probe" != "/" ]]; do
        probe="$(dirname "$probe")"
    done
    [[ ! -w "$probe" ]]
}

run_privileged() {
    if [[ "$USE_SUDO" == "true" ]]; then
        sudo "$@"
    else
        "$@"
    fi
}

escape_desktop_exec_arg() {
    local value="$1"
    if [[ "$value" =~ ^[A-Za-z0-9._/+:@-]+$ ]]; then
        printf '%s\n' "$value"
        return 0
    fi
    local escaped="$value"
    escaped="${escaped//\\/\\\\}"
    escaped="${escaped//\"/\\\"}"
    escaped="${escaped//\$/\\\$}"
    escaped="${escaped//\`/\\\`}"
    escaped="${escaped//%/%%}"
    printf '"%s"\n' "$escaped"
}

install_binary_atomically() {
    local source_bin="$1"
    local target_bin="$2"
    local target_dir target_name staged_bin

    [[ -f "$source_bin" && -x "$source_bin" ]] || die "Built binary not found or not executable: ${source_bin}"
    target_dir="$(dirname "$target_bin")"
    target_name="$(basename "$target_bin")"

    run_privileged install -d -m 0755 "$target_dir"
    staged_bin="$(run_privileged mktemp "${target_dir}/.${target_name}.install-XXXXXX")"
    TEMP_FILES+=("$staged_bin")
    if ! run_privileged install -m 0755 "$source_bin" "$staged_bin"; then
        die "Failed to stage binary at ${staged_bin}."
    fi
    if ! run_privileged mv -f -- "$staged_bin" "$target_bin"; then
        die "Failed to promote staged binary to ${target_bin}."
    fi
}

install_icons() {
    local icons_target_dir="$1"
    local entry src_name dest_rel
    local mappings=(
        "32x32.png:32x32/apps/stratomicon.png"
        "128x128.png:128x128/apps/stratomicon.png"
        "128x128@2x.png:256x256/apps/stratomicon.png"
        "icon.png:512x512/apps/stratomicon.png"
        "icon.svg:scalable/apps/stratomicon.svg"
    )

    for entry in "${mappings[@]}"; do
        src_name="${entry%%:*}"
        dest_rel="${entry#*:}"
        local src_path="${ICONS_SRC_DIR}/${src_name}"
        local dest_path="${icons_target_dir}/${dest_rel}"
        [[ -f "$src_path" ]] || die "Required icon asset missing: ${src_path}"
        run_privileged install -d -m 0755 "$(dirname "$dest_path")"
        run_privileged install -m 0644 "$src_path" "$dest_path"
    done
}

install_desktop_entry() {
    local bin_path="$1"
    local applications_dir="$2"
    local desktop_target="${applications_dir}/stratomicon.desktop"
    local escaped_exec tmp_desktop staged_desktop

    escaped_exec="$(escape_desktop_exec_arg "$bin_path")"
    tmp_desktop="$(mktemp)"
    TEMP_FILES+=("$tmp_desktop")

    cat >"$tmp_desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Stratomicon
GenericName=Knowledge Management System
Comment=Local-first knowledge management system built around plain-text .nom files
Exec=${escaped_exec} %U
Icon=stratomicon
Terminal=false
Categories=Office;
Keywords=notes;knowledge;nom;vault;mcp;
StartupNotify=true
StartupWMClass=stratomicon
EOF

    run_privileged install -d -m 0755 "$applications_dir"
    staged_desktop="$(run_privileged mktemp "${applications_dir}/.stratomicon.desktop-XXXXXX")"
    TEMP_FILES+=("$staged_desktop")
    run_privileged install -m 0644 "$tmp_desktop" "$staged_desktop"
    run_privileged mv -f -- "$staged_desktop" "$desktop_target"
}

write_install_metadata() {
    local meta_file="$1"
    local app_version="$2"
    local git_rev="$3"
    local prefix="$4"
    local meta_dir tmp_meta staged_meta installed_utc

    installed_utc="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
    tmp_meta="$(mktemp)"
    TEMP_FILES+=("$tmp_meta")

    cat >"$tmp_meta" <<EOF
version=${app_version}
revision=${git_rev}
scope=${INSTALL_SCOPE}
prefix=${prefix}
with_server=${WITH_SERVER}
installed_utc=${installed_utc}
EOF

    meta_dir="$(dirname "$meta_file")"
    run_privileged install -d -m 0755 "$meta_dir"
    staged_meta="$(run_privileged mktemp "${meta_dir}/.install-meta-XXXXXX")"
    TEMP_FILES+=("$staged_meta")
    run_privileged install -m 0644 "$tmp_meta" "$staged_meta"
    run_privileged mv -f -- "$staged_meta" "$meta_file"
}

refresh_desktop_caches() {
    local applications_dir="$1"
    local icons_target_dir="$2"

    if command -v update-desktop-database >/dev/null 2>&1 && [[ -d "$applications_dir" ]]; then
        run_privileged update-desktop-database -q "$applications_dir" 2>/dev/null || true
    fi
    if command -v gtk-update-icon-cache >/dev/null 2>&1 && [[ -d "$icons_target_dir" ]]; then
        run_privileged gtk-update-icon-cache -q -f -t "$icons_target_dir" 2>/dev/null || true
    fi
}

build_release_binaries() {
    if [[ "$EUID" -eq 0 ]]; then
        die "Do not build with cargo as root. Run './scripts/install-linux.sh --system' as your regular user."
    fi
    command -v cargo >/dev/null 2>&1 || die "cargo not found on PATH. Install the Rust toolchain first."

    if [[ "$WITH_WASM" == "true" ]]; then
        echo "[build] Rebuilding optional Core PDF plugin WASM module..."
        "${ROOT_DIR}/scripts/build-plugin-wasm.sh"
    fi

    local cargo_profile_args=(--release)
    if [[ "$BUILD_PROFILE" == "dist" ]]; then
        cargo_profile_args=(--profile dist)
    fi

    echo "[build] Compiling ${BUILD_PROFILE} Stratomicon desktop application..."
    (
        cd "$ROOT_DIR"
        cargo build "${cargo_profile_args[@]}" -p stratomicon-app --bin stratomicon
    )

    if [[ "$WITH_SERVER" == "true" ]]; then
        echo "[build] Compiling ${BUILD_PROFILE} stratomicon-server binary..."
        (
            cd "$ROOT_DIR"
            cargo build "${cargo_profile_args[@]}" -p stratomicon-server --bin stratomicon-server
        )
    fi
}

perform_uninstall() {
    local prefix="$1"
    local bin_dir="${prefix}/bin"
    local applications_dir="${prefix}/share/applications"
    local icons_dir="${prefix}/share/icons/hicolor"
    local meta_dir="${prefix}/share/stratomicon"
    local installed_data_dir="${XDG_DATA_HOME:-${HOME}/.local/share}/stratomicon"
    local dev_data_dir="${XDG_DATA_HOME:-${HOME}/.local/share}/dev.stratomicon.app"
    local removed_any=false
    local path

    local targets=(
        "${bin_dir}/stratomicon"
        "${bin_dir}/stratomicon-server"
        "${applications_dir}/stratomicon.desktop"
        "${icons_dir}/32x32/apps/stratomicon.png"
        "${icons_dir}/128x128/apps/stratomicon.png"
        "${icons_dir}/256x256/apps/stratomicon.png"
        "${icons_dir}/512x512/apps/stratomicon.png"
        "${icons_dir}/scalable/apps/stratomicon.svg"
        "${meta_dir}/install-meta.txt"
    )

    for path in "${targets[@]}"; do
        if [[ -e "$path" || -L "$path" ]]; then
            run_privileged rm -f "$path"
            removed_any=true
        fi
    done

    if [[ -d "$meta_dir" ]]; then
        run_privileged rmdir "$meta_dir" 2>/dev/null || true
    fi

    refresh_desktop_caches "$applications_dir" "$icons_dir"

    if [[ "$removed_any" == "true" ]]; then
        echo "[uninstall] Removed Stratomicon files from ${prefix}."
    else
        echo "[uninstall] No installed Stratomicon files found in ${prefix}."
    fi
    echo "User data (${installed_data_dir}), vaults, and dev settings (${dev_data_dir}) were preserved."
}

perform_install_or_update() {
    local prefix="$1"
    local bin_dir="${prefix}/bin"
    local applications_dir="${prefix}/share/applications"
    local icons_dir="${prefix}/share/icons/hicolor"
    local meta_file="${prefix}/share/stratomicon/install-meta.txt"
    local installed_bin="${bin_dir}/stratomicon"
    local app_version git_rev prev_version prev_rev mode_label
    local installed_data_dir="${XDG_DATA_HOME:-${HOME}/.local/share}/stratomicon"
    local dev_data_dir="${XDG_DATA_HOME:-${HOME}/.local/share}/dev.stratomicon.app"

    if [[ "$NO_BUILD" == "false" ]]; then
        build_release_binaries
    fi

    app_version="$(read_app_version)"
    git_rev="$(read_git_revision)"

    if [[ -e "$installed_bin" || -f "$meta_file" ]]; then
        prev_version="$(read_meta_field "$meta_file" "version")"
        prev_rev="$(read_meta_field "$meta_file" "revision")"
        mode_label="Updated"
        if [[ -n "$prev_version" ]]; then
            echo "[update] Updating Stratomicon ${prev_version} (${prev_rev:-unknown}) -> ${app_version} (${git_rev}) in ${prefix}..."
        else
            echo "[update] Updating Stratomicon to ${app_version} (${git_rev}) in ${prefix}..."
        fi
    else
        mode_label="Installed"
        echo "[install] Installing Stratomicon ${app_version} (${git_rev}) into ${prefix}..."
    fi

    install_binary_atomically "${RELEASE_BIN_DIR}/stratomicon" "$installed_bin"
    if [[ "$WITH_SERVER" == "true" ]]; then
        install_binary_atomically "${RELEASE_BIN_DIR}/stratomicon-server" "${bin_dir}/stratomicon-server"
    fi
    install_icons "$icons_dir"
    install_desktop_entry "$installed_bin" "$applications_dir"
    write_install_metadata "$meta_file" "$app_version" "$git_rev" "$prefix"
    refresh_desktop_caches "$applications_dir" "$icons_dir"

    echo ""
    echo "${mode_label} Stratomicon ${app_version} (${git_rev})."
    echo "  Binary:          ${installed_bin}"
    if [[ "$WITH_SERVER" == "true" ]]; then
        echo "  Server binary:   ${bin_dir}/stratomicon-server"
    fi
    echo "  Desktop entry:   ${applications_dir}/stratomicon.desktop"
    echo "  Installed data:  ${installed_data_dir}"
    echo "  Dev data:        ${dev_data_dir} (isolated from installed builds)"

    if [[ ":${PATH}:" != *":${bin_dir}:"* ]]; then
        echo ""
        echo "Note: ${bin_dir} is not on PATH. Add 'export PATH=\"${bin_dir}:\$PATH\"' to your shell profile."
    fi
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --user)
                INSTALL_SCOPE="user"
                CUSTOM_PREFIX=""
                shift
                ;;
            --system)
                INSTALL_SCOPE="system"
                CUSTOM_PREFIX=""
                shift
                ;;
            --prefix)
                [[ $# -ge 2 ]] || die "--prefix requires a directory argument."
                INSTALL_SCOPE="custom"
                CUSTOM_PREFIX="$2"
                shift 2
                ;;
            --with-server)
                WITH_SERVER=true
                shift
                ;;
            --with-wasm)
                WITH_WASM=true
                shift
                ;;
            --dist)
                BUILD_PROFILE="dist"
                RELEASE_BIN_DIR="${CARGO_TARGET_ROOT}/dist"
                shift
                ;;
            --no-build)
                NO_BUILD=true
                shift
                ;;
            --uninstall)
                ACTION="uninstall"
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

    local prefix
    prefix="$(resolve_prefix)"

    USE_SUDO=false
    if needs_sudo_for_prefix "$prefix"; then
        command -v sudo >/dev/null 2>&1 || die "Prefix ${prefix} is not writable and sudo is unavailable."
        USE_SUDO=true
    fi

    if [[ "$ACTION" == "uninstall" ]]; then
        perform_uninstall "$prefix"
    else
        perform_install_or_update "$prefix"
    fi
}

main "$@"
