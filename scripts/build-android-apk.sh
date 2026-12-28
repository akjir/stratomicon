#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Android APK builder for Stratomicon (Tauri v2 + Gradle).
# Auto-detects JDK 17+, Android SDK, NDK, and build-tools, initializes Tauri's
# disposable gen/android scratch project if absent, syncs tracked source overrides
# from platforms/android/, compiles Rust targets, builds APK(s), optionally signs,
# and writes finished package(s) into dist/android/ by default.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${ROOT_DIR}/crates/stratomicon-app"
ANDROID_OVERLAY_DIR="${ROOT_DIR}/platforms/android"
ANDROID_GEN_DIR="${APP_DIR}/gen/android"
APK_OUTPUT_ROOT="${ANDROID_GEN_DIR}/app/build/outputs/apk"

BUILD_PROFILE="release"
SPLIT_PER_ABI=false
SIGN_APK=false
CLEAN_GEN_AFTER=false
KEYSTORE_PATH=""
KEY_ALIAS=""
OUT_DIR="${ROOT_DIR}/dist/android"
BUILD_WASM=false
INSTALL_APK=false
VERBOSE_COUNT=0
RAW_TARGETS=()
TEMP_FILES=()

cleanup() {
    local file
    for file in "${TEMP_FILES[@]}"; do
        if [[ -n "$file" && -e "$file" ]]; then
            rm -f "$file"
        fi
    done
}
trap cleanup EXIT

usage() {
    cat <<'EOF'
Usage: scripts/build-android-apk.sh [OPTIONS]

Build Android APK(s) for Stratomicon into dist/android/ via `cargo tauri android build`.

Options:
  --release               Build optimized release APK (default).
  --debug                 Build debug APK (auto-signed by Gradle for local testing).
  --target <abi>          Target ABI: aarch64 (default), armv7, i686, x86_64, or all.
                          Repeat flag or pass comma-separated values for multiple ABIs.
  --split-per-abi         Emit separate APKs per selected ABI instead of a universal APK.
  --sign                  Align and sign release APK(s) with --keystore or local debug keystore.
  --keystore <path>       Keystore path for release signing (implies --sign).
  --key-alias <alias>     Key alias inside --keystore.
  --out <dir>             Destination directory for finished APK(s) (default: dist/android).
  --clean                 Remove disposable crates/stratomicon-app/gen/android after export.
  --with-wasm             Rebuild Core PDF plugin WASM before building the APK.
  --install               Install the single built APK onto a connected device via adb.
  -v, --verbose           Increase `cargo tauri` output verbosity (repeatable).
  -h, --help              Show this help message.

Environment overrides:
  JAVA_HOME                         JDK 17+ home (auto-detected, prefers Android Studio JBR).
  ANDROID_HOME                      Android SDK root (default: $HOME/Android/Sdk).
  NDK_HOME                          Android NDK root (default: latest under $ANDROID_HOME/ndk).
  STRATOMICON_ANDROID_KEYSTORE_PASS Keystore password for --keystore (read via apksigner env:).
  STRATOMICON_ANDROID_KEY_PASS      Optional key password for --keystore.
EOF
}

die() {
    echo "Error: $*" >&2
    exit 1
}

java_major_version() {
    local java_bin="$1"
    local version_line major
    version_line="$("$java_bin" -version 2>&1 | head -n 1)"
    major="$(printf '%s\n' "$version_line" | sed -n 's/.*"\([0-9][0-9]*\)\..*/\1/p')"
    if [[ -z "$major" ]]; then
        major="$(printf '%s\n' "$version_line" | sed -n 's/.*"\([0-9][0-9]*\)".*/\1/p')"
    fi
    printf '%s\n' "${major:-0}"
}

is_valid_jdk17() {
    local candidate="$1"
    [[ -x "${candidate}/bin/java" && -x "${candidate}/bin/javac" ]] || return 1
    local major
    major="$(java_major_version "${candidate}/bin/java")"
    [[ "$major" -ge 17 ]]
}

detect_java_home() {
    if [[ -n "${JAVA_HOME:-}" ]]; then
        if is_valid_jdk17 "$JAVA_HOME"; then
            printf '%s\n' "$JAVA_HOME"
            return 0
        fi
        die "JAVA_HOME (${JAVA_HOME}) does not point to a JDK 17+ installation."
    fi

    local candidates=(
        "/opt/android-studio/jbr"
        "${HOME}/android-studio/jbr"
        "/usr/lib/jvm/java-25-openjdk"
        "/usr/lib/jvm/java-21-openjdk"
        "/usr/lib/jvm/java-17-openjdk"
    )
    local candidate
    for candidate in "${candidates[@]}"; do
        if is_valid_jdk17 "$candidate"; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    if [[ -d "/usr/lib/jvm" ]]; then
        for candidate in /usr/lib/jvm/*; do
            if [[ -d "$candidate" ]] && is_valid_jdk17 "$candidate"; then
                printf '%s\n' "$candidate"
                return 0
            fi
        done
    fi

    if command -v javac >/dev/null 2>&1; then
        candidate="$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")"
        if is_valid_jdk17 "$candidate"; then
            printf '%s\n' "$candidate"
            return 0
        fi
    fi

    die "No JDK 17+ found. Set JAVA_HOME to a JDK 17+ directory (for example /opt/android-studio/jbr)."
}

detect_android_home() {
    local candidate
    for candidate in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "${HOME}/Android/Sdk" "/opt/android-sdk"; do
        if [[ -n "$candidate" && -d "$candidate" ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    die "Android SDK not found. Set ANDROID_HOME (for example ${HOME}/Android/Sdk)."
}

detect_ndk_home() {
    local sdk_root="$1"
    local candidate
    for candidate in "${NDK_HOME:-}" "${ANDROID_NDK_HOME:-}"; do
        if [[ -n "$candidate" && -d "$candidate" ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    if [[ -d "${sdk_root}/ndk" ]]; then
        candidate="$(find "${sdk_root}/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
        if [[ -n "$candidate" && -d "$candidate" ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    fi
    die "Android NDK not found under ${sdk_root}/ndk. Install an NDK or set NDK_HOME."
}

detect_build_tools_dir() {
    local sdk_root="$1"
    if [[ -d "${sdk_root}/build-tools" ]]; then
        local latest
        latest="$(find "${sdk_root}/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
        if [[ -n "$latest" && -d "$latest" ]]; then
            printf '%s\n' "$latest"
            return 0
        fi
    fi
    return 1
}

rust_triple_for_target() {
    case "$1" in
        aarch64) printf 'aarch64-linux-android\n' ;;
        armv7) printf 'armv7-linux-androideabi\n' ;;
        i686) printf 'i686-linux-android\n' ;;
        x86_64) printf 'x86_64-linux-android\n' ;;
        *) die "Unsupported Android target: $1 (expected aarch64, armv7, i686, x86_64, or all)." ;;
    esac
}

gradle_flavor_for_target() {
    case "$1" in
        aarch64) printf 'arm64\n' ;;
        armv7) printf 'arm\n' ;;
        i686) printf 'x86\n' ;;
        x86_64) printf 'x86_64\n' ;;
        *) die "Unsupported Android target: $1" ;;
    esac
}

read_app_version() {
    local python_cmd=()
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            if command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
                python_cmd=(python)
            fi
            ;;
    esac
    if ((${#python_cmd[@]} == 0)); then
        if command -v python3 >/dev/null 2>&1 && python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
            python_cmd=(python3)
        elif command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
            python_cmd=(python)
        elif command -v py >/dev/null 2>&1 && py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
            python_cmd=(py -3)
        else
            die "Python 3.11+ is required to read app version from tauri.conf.json."
        fi
    fi
    local config_path="${APP_DIR}/tauri.conf.json"
    if command -v cygpath >/dev/null 2>&1; then
        config_path="$(cygpath -w "${config_path}")"
    fi
    "${python_cmd[@]}" - "${config_path}" <<'PY' | tr -d '\r'
import json
import sys

with open(sys.argv[1], "r", encoding="utf-8") as handle:
    data = json.load(handle)
print(data.get("version", "0.0.0"))
PY
}

ensure_android_scaffold() {
    if [[ -d "$ANDROID_GEN_DIR" ]]; then
        return 0
    fi
    echo "[init] Initializing disposable Android scaffold at ${ANDROID_GEN_DIR}..."
    (
        cd "$ROOT_DIR"
        cargo tauri android init --ci --skip-targets-install
    )
}

sync_android_source_overlay() {
    [[ -d "$ANDROID_OVERLAY_DIR" ]] || die "Android source overlay missing: ${ANDROID_OVERLAY_DIR}"
    local main_dir="${ANDROID_GEN_DIR}/app/src/main"
    local kotlin_dir="${main_dir}/java/dev/stratomicon/app"

    mkdir -p "$main_dir" "$kotlin_dir"
    cp "${ANDROID_OVERLAY_DIR}/AndroidManifest.xml" "${main_dir}/AndroidManifest.xml"
    local kt_file
    for kt_file in "${ANDROID_OVERLAY_DIR}"/*.kt; do
        if [[ -f "$kt_file" ]]; then
            cp "$kt_file" "${kotlin_dir}/$(basename "$kt_file")"
        fi
    done

    if [[ -d "${ANDROID_OVERLAY_DIR}/res" ]]; then
        cp -R "${ANDROID_OVERLAY_DIR}/res/." "${main_dir}/res/"
    fi
}

ensure_debug_keystore() {
    local keystore_file="$1"
    if [[ -f "$keystore_file" ]]; then
        return 0
    fi
    mkdir -p "$(dirname "$keystore_file")"
    local debug_pass="android"
    STRATOMICON_INTERNAL_DEBUG_PASS="$debug_pass" \
        keytool -genkeypair \
            -v \
            -keystore "$keystore_file" \
            -storetype PKCS12 \
            -storepass:env STRATOMICON_INTERNAL_DEBUG_PASS \
            -keypass:env STRATOMICON_INTERNAL_DEBUG_PASS \
            -alias androiddebugkey \
            -keyalg RSA \
            -keysize 2048 \
            -validity 10000 \
            -dname "CN=Android Debug,O=Android,C=US" >/dev/null
    chmod 600 "$keystore_file"
}

align_and_sign_apk() {
    local unsigned_apk="$1"
    local signed_apk="$2"
    local build_tools_dir="$3"
    local zipalign_bin="${build_tools_dir}/zipalign"
    local apksigner_bin="${build_tools_dir}/apksigner"

    [[ -x "$zipalign_bin" ]] || die "zipalign not found in ${build_tools_dir}."
    [[ -x "$apksigner_bin" ]] || die "apksigner not found in ${build_tools_dir}."

    local aligned_apk
    aligned_apk="$(mktemp "${TMPDIR:-/tmp}/stratomicon-aligned-XXXXXX.apk")"
    TEMP_FILES+=("$aligned_apk")

    if "$zipalign_bin" 2>&1 | grep -q -- '-P <pagesize_kb>'; then
        "$zipalign_bin" -f -P 16 4 "$unsigned_apk" "$aligned_apk"
    else
        "$zipalign_bin" -f -p 4 "$unsigned_apk" "$aligned_apk"
    fi

    local sign_args=(--v4-signing-enabled false)
    if [[ -n "$KEYSTORE_PATH" ]]; then
        [[ -f "$KEYSTORE_PATH" ]] || die "Keystore file not found: ${KEYSTORE_PATH}"
        sign_args+=(--ks "$KEYSTORE_PATH")
        if [[ -n "$KEY_ALIAS" ]]; then
            sign_args+=(--ks-key-alias "$KEY_ALIAS")
        fi
        if [[ -n "${STRATOMICON_ANDROID_KEYSTORE_PASS:-}" ]]; then
            sign_args+=(--ks-pass "env:STRATOMICON_ANDROID_KEYSTORE_PASS")
        fi
        if [[ -n "${STRATOMICON_ANDROID_KEY_PASS:-}" ]]; then
            sign_args+=(--key-pass "env:STRATOMICON_ANDROID_KEY_PASS")
        fi
        "$apksigner_bin" sign "${sign_args[@]}" --out "$signed_apk" "$aligned_apk"
    else
        local debug_keystore="${HOME}/.android/debug.keystore"
        ensure_debug_keystore "$debug_keystore"
        local debug_alias="${KEY_ALIAS:-androiddebugkey}"
        STRATOMICON_INTERNAL_DEBUG_PASS="android" \
            "$apksigner_bin" sign \
                --v4-signing-enabled false \
                --ks "$debug_keystore" \
                --ks-key-alias "$debug_alias" \
                --ks-pass "env:STRATOMICON_INTERNAL_DEBUG_PASS" \
                --key-pass "env:STRATOMICON_INTERNAL_DEBUG_PASS" \
                --out "$signed_apk" \
                "$aligned_apk"
    fi

    "$apksigner_bin" verify "$signed_apk"
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --release)
                BUILD_PROFILE="release"
                shift
                ;;
            --debug)
                BUILD_PROFILE="debug"
                shift
                ;;
            --target)
                [[ $# -ge 2 ]] || die "Missing value for --target."
                RAW_TARGETS+=("$2")
                shift 2
                ;;
            --target=*)
                RAW_TARGETS+=("${1#*=}")
                shift
                ;;
            --split-per-abi)
                SPLIT_PER_ABI=true
                shift
                ;;
            --sign)
                SIGN_APK=true
                shift
                ;;
            --keystore)
                [[ $# -ge 2 ]] || die "Missing value for --keystore."
                KEYSTORE_PATH="$2"
                SIGN_APK=true
                shift 2
                ;;
            --keystore=*)
                KEYSTORE_PATH="${1#*=}"
                SIGN_APK=true
                shift
                ;;
            --key-alias)
                [[ $# -ge 2 ]] || die "Missing value for --key-alias."
                KEY_ALIAS="$2"
                shift 2
                ;;
            --key-alias=*)
                KEY_ALIAS="${1#*=}"
                shift
                ;;
            --out)
                [[ $# -ge 2 ]] || die "Missing value for --out."
                OUT_DIR="$2"
                shift 2
                ;;
            --out=*)
                OUT_DIR="${1#*=}"
                shift
                ;;
            --clean)
                CLEAN_GEN_AFTER=true
                shift
                ;;
            --with-wasm)
                BUILD_WASM=true
                shift
                ;;
            --install)
                INSTALL_APK=true
                shift
                ;;
            -v|--verbose)
                VERBOSE_COUNT=$((VERBOSE_COUNT + 1))
                shift
                ;;
            -h|--help)
                usage
                exit 0
                ;;
            *)
                die "Unknown argument: $1 (use --help for usage)."
                ;;
        esac
    done
}

resolve_targets() {
    local expanded=()
    if [[ ${#RAW_TARGETS[@]} -eq 0 ]]; then
        expanded=("aarch64")
    else
        local item part
        for item in "${RAW_TARGETS[@]}"; do
            IFS=',' read -r -a parts <<<"$item"
            for part in "${parts[@]}"; do
                case "$part" in
                    all)
                        expanded+=("aarch64" "armv7" "i686" "x86_64")
                        ;;
                    aarch64|armv7|i686|x86_64)
                        expanded+=("$part")
                        ;;
                    *)
                        die "Unsupported target ABI: ${part} (expected aarch64, armv7, i686, x86_64, or all)."
                        ;;
                esac
            done
        done
    fi

    TARGETS=()
    local candidate existing duplicate
    for candidate in "${expanded[@]}"; do
        duplicate=false
        for existing in "${TARGETS[@]+"${TARGETS[@]}"}"; do
            if [[ "$existing" == "$candidate" ]]; then
                duplicate=true
                break
            fi
        done
        if [[ "$duplicate" == "false" ]]; then
            TARGETS+=("$candidate")
        fi
    done
}

check_rust_targets() {
    local installed
    installed="$(rustup target list --installed | tr -d '\r')"
    local missing=()
    local target triple
    for target in "${TARGETS[@]}"; do
        triple="$(rust_triple_for_target "$target")"
        if ! printf '%s\n' "$installed" | grep -qx "$triple"; then
            missing+=("$triple")
        fi
    done
    if [[ ${#missing[@]} -gt 0 ]]; then
        die "Missing Rust Android target(s): ${missing[*]}. Run: rustup target add ${missing[*]}"
    fi
}

main() {
    parse_args "$@"
    resolve_targets

    if [[ "$BUILD_PROFILE" == "release" && "$INSTALL_APK" == "true" && "$SIGN_APK" == "false" ]]; then
        die "Cannot install an unsigned release APK. Pass --sign, --keystore <path>, or --debug."
    fi

    local java_home android_home ndk_home
    java_home="$(detect_java_home)"
    android_home="$(detect_android_home)"
    ndk_home="$(detect_ndk_home "$android_home")"
    export JAVA_HOME="$java_home"
    export ANDROID_HOME="$android_home"
    export ANDROID_SDK_ROOT="$android_home"
    export NDK_HOME="$ndk_home"
    export ANDROID_NDK_HOME="$ndk_home"

    local build_tools_dir=""
    if build_tools_dir="$(detect_build_tools_dir "$ANDROID_HOME")"; then
        export PATH="${JAVA_HOME}/bin:${HOME}/.cargo/bin:${ANDROID_HOME}/platform-tools:${build_tools_dir}:${PATH}"
    else
        export PATH="${JAVA_HOME}/bin:${HOME}/.cargo/bin:${ANDROID_HOME}/platform-tools:${PATH}"
    fi

    if ! cargo tauri --version >/dev/null 2>&1; then
        die "cargo-tauri is not installed. Run: cargo install tauri-cli --version '^2'"
    fi

    check_rust_targets
    ensure_android_scaffold
    sync_android_source_overlay

    if [[ "$BUILD_WASM" == "true" ]]; then
        echo "[pre] Rebuilding Core PDF plugin WASM..."
        "${ROOT_DIR}/scripts/build-plugin-wasm.sh"
    fi

    local tauri_args=(tauri android build --apk)
    if [[ "$BUILD_PROFILE" == "debug" ]]; then
        tauri_args+=(--debug)
    fi
    if [[ "$SPLIT_PER_ABI" == "true" ]]; then
        tauri_args+=(--split-per-abi)
    fi
    local target
    for target in "${TARGETS[@]}"; do
        tauri_args+=(--target "$target")
    done
    local verbose_idx=0
    while [[ "$verbose_idx" -lt "$VERBOSE_COUNT" ]]; do
        tauri_args+=(-v)
        verbose_idx=$((verbose_idx + 1))
    done

    echo "Toolchain:"
    echo "  JAVA_HOME:    ${JAVA_HOME}"
    echo "  ANDROID_HOME: ${ANDROID_HOME}"
    echo "  NDK_HOME:     ${NDK_HOME}"
    echo "  Profile:      ${BUILD_PROFILE}"
    echo "  Targets:      ${TARGETS[*]}"
    echo "  Output dir:   ${OUT_DIR}"
    echo "Running: cargo ${tauri_args[*]}"

    (
        cd "$ROOT_DIR"
        cargo "${tauri_args[@]}"
    )

    local flavors=()
    if [[ "$SPLIT_PER_ABI" == "true" ]]; then
        for target in "${TARGETS[@]}"; do
            flavors+=("$(gradle_flavor_for_target "$target")")
        done
    else
        flavors=("universal")
    fi

    mkdir -p "$OUT_DIR"
    local app_version
    app_version="$(read_app_version)"
    local final_apks=()
    local flavor apk_dir candidate_apk output_apk label

    for flavor in "${flavors[@]}"; do
        apk_dir="${APK_OUTPUT_ROOT}/${flavor}/${BUILD_PROFILE}"
        if [[ "$SPLIT_PER_ABI" == "false" && ${#TARGETS[@]} -eq 1 ]]; then
            label="$(gradle_flavor_for_target "${TARGETS[0]}")"
        else
            label="$flavor"
        fi

        if [[ "$BUILD_PROFILE" == "debug" ]]; then
            candidate_apk="${apk_dir}/app-${flavor}-debug.apk"
            [[ -f "$candidate_apk" ]] || die "Expected debug APK not found: ${candidate_apk}"
            output_apk="${OUT_DIR}/stratomicon-${app_version}-${label}-debug.apk"
            cp "$candidate_apk" "$output_apk"
            final_apks+=("$output_apk")
        else
            candidate_apk="${apk_dir}/app-${flavor}-release-unsigned.apk"
            if [[ ! -f "$candidate_apk" ]]; then
                candidate_apk="${apk_dir}/app-${flavor}-release.apk"
            fi
            [[ -f "$candidate_apk" ]] || die "Expected release APK not found in ${apk_dir}."

            if [[ "$SIGN_APK" == "true" ]]; then
                [[ -n "$build_tools_dir" ]] || die "Android SDK build-tools not found under ${ANDROID_HOME}/build-tools."
                output_apk="${OUT_DIR}/stratomicon-${app_version}-${label}-signed.apk"
                echo "Aligning and signing ${candidate_apk}..."
                align_and_sign_apk "$candidate_apk" "$output_apk" "$build_tools_dir"
                final_apks+=("$output_apk")
            else
                output_apk="${OUT_DIR}/stratomicon-${app_version}-${label}-unsigned.apk"
                cp "$candidate_apk" "$output_apk"
                final_apks+=("$output_apk")
            fi
        fi
    done

    if [[ "$CLEAN_GEN_AFTER" == "true" ]]; then
        rm -rf "$ANDROID_GEN_DIR"
    fi

    echo "Built APK artifact(s):"
    local apk
    for apk in "${final_apks[@]}"; do
        echo "  ${apk} ($(wc -c < "$apk") bytes)"
    done

    if [[ "$BUILD_PROFILE" == "release" && "$SIGN_APK" == "false" ]]; then
        echo "Note: Release APK is unsigned. Pass --sign (local sideload) or --keystore <path> to sign."
    elif [[ "$BUILD_PROFILE" == "release" && "$SIGN_APK" == "true" && -z "$KEYSTORE_PATH" ]]; then
        echo "Note: Signed with local debug keystore (${HOME}/.android/debug.keystore) for sideload testing only."
    fi

    if [[ "$INSTALL_APK" == "true" ]]; then
        if [[ ${#final_apks[@]} -ne 1 ]]; then
            die "--install requires exactly one APK artifact, found ${#final_apks[@]}."
        fi
        command -v adb >/dev/null 2>&1 || die "adb not found in PATH or ${ANDROID_HOME}/platform-tools."
        echo "Installing ${final_apks[0]} via adb..."
        adb install -r "${final_apks[0]}"
    fi
}

main "$@"
