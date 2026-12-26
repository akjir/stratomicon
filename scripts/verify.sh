#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Unified verification gate runner for Stratomicon.
# Run `scripts/verify.sh --help` for supported flags and modes.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAST_MODE=false
FULL_MODE=false
REQUIRE_TSC=false
REQUIRE_WASM_TARGET=false
CHECK_APP_NO_DEFAULT_FEATURES=false
CROSS_MODE=false

print_usage() {
    cat <<'EOF'
Usage: scripts/verify.sh [options]

Options:
  --fast         Run fast inner-loop checks (rules, shell syntax, rustfmt, frontend tests, tsc).
  --full         Run all gates plus strict tsc/wasm32 enforcement and stratomicon-app no-default-features Clippy.
  --require-tsc  Fail instead of skipping when an active tsc binary is unavailable.
  --cross        Require cross-OS --all-targets Clippy checks (auto-enabled locally when opposite desktop target is installed).
  -h, --help     Show this help text and exit.

Environment:
  CI=true|1                              Enables strict tsc/wasm32 enforcement and stratomicon-app no-default-features Clippy.
  STRATOMICON_NODE_TEST_CONCURRENCY=N    Max parallel Node frontend test workers (default: 4).
  STRATOMICON_NODE_TEST_TIMEOUT_MS=MS    Per-test Node timeout in milliseconds (default: 60000).
EOF
}

if [[ "${CI:-}" == "true" || "${CI:-}" == "1" ]]; then
    REQUIRE_TSC=true
    REQUIRE_WASM_TARGET=true
    CHECK_APP_NO_DEFAULT_FEATURES=true
fi

for arg in "$@"; do
    case "$arg" in
        --fast)
            FAST_MODE=true
            ;;
        --full)
            FULL_MODE=true
            REQUIRE_TSC=true
            REQUIRE_WASM_TARGET=true
            CHECK_APP_NO_DEFAULT_FEATURES=true
            ;;
        --require-tsc)
            REQUIRE_TSC=true
            ;;
        --cross)
            CROSS_MODE=true
            ;;
        -h|--help)
            print_usage
            exit 0
            ;;
        *)
            echo "Unknown argument: $arg" >&2
            print_usage >&2
            exit 2
            ;;
    esac
done

if [[ "$FAST_MODE" == "true" && ( "$FULL_MODE" == "true" || "$CROSS_MODE" == "true" ) ]]; then
    echo "Cannot combine --fast with --full or --cross." >&2
    exit 2
fi

PLUGIN_WASM_MANIFESTS=()
discover_plugin_wasm_manifests() {
    shopt -s nullglob
    PLUGIN_WASM_MANIFESTS=(plugins/core/*/wasm/Cargo.toml)
    shopt -u nullglob
}

has_rust_target() {
    local target="$1"
    if ! command -v rustup >/dev/null 2>&1; then
        return 1
    fi
    rustup target list --installed 2>/dev/null | tr -d '\r' | grep -Fxq "$target"
}

check_pinned_rust_toolchain() {
    if [[ ! -f rust-toolchain.toml ]]; then
        return 0
    fi
    local expected_channel
    expected_channel="$(sed -n 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' rust-toolchain.toml | tr -d '\r')"
    if [[ -z "$expected_channel" ]]; then
        echo "Failed to parse toolchain channel from rust-toolchain.toml." >&2
        return 1
    fi
    local actual_version
    actual_version="$(rustc --version | tr -d '\r' | awk '{print $2}')"
    if [[ "$actual_version" != "$expected_channel" ]]; then
        if [[ "$FULL_MODE" == "true" || "${CI:-}" == "true" || "${CI:-}" == "1" ]]; then
            echo "Active rustc (${actual_version}) does not match pinned rust-toolchain.toml (${expected_channel})." >&2
            return 1
        fi
        echo "WARNING: Active rustc (${actual_version}) differs from pinned rust-toolchain.toml (${expected_channel})." >&2
    fi
}

require_node() {
    if ! command -v node >/dev/null 2>&1 || ! node --version >/dev/null 2>&1; then
        echo "Node.js is required to run frontend tests." >&2
        return 1
    fi
}

run_python_rules_check() {
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            if command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
                python scripts/check-rules.py
                python -m unittest discover -s tests/scripts -p "test_*.py"
                return 0
            fi
            ;;
    esac
    if command -v python3 >/dev/null 2>&1 && python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        python3 scripts/check-rules.py
        python3 -m unittest discover -s tests/scripts -p "test_*.py"
    elif command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        python scripts/check-rules.py
        python -m unittest discover -s tests/scripts -p "test_*.py"
    elif command -v py >/dev/null 2>&1 && py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        py -3 scripts/check-rules.py
        py -3 -m unittest discover -s tests/scripts -p "test_*.py"
    else
        echo "Python 3.11+ is required to run scripts/check-rules.py." >&2
        return 1
    fi
}

run_shell_syntax_check() {
    shopt -s nullglob
    local shell_scripts=(scripts/*.sh)
    shopt -u nullglob
    if ((${#shell_scripts[@]} == 0)); then
        echo "No shell scripts found under scripts/." >&2
        return 1
    fi
    local script_path
    for script_path in "${shell_scripts[@]}"; do
        bash -n "$script_path"
    done
}

run_rules_and_shell_checks() {
    run_python_rules_check
    run_shell_syntax_check
}

run_rust_fmt_checks() {
    check_pinned_rust_toolchain
    cargo fmt --all -- --check
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        cargo fmt --manifest-path "$manifest" -- --check
    done
}

run_clippy_checks() {
    cargo clippy --workspace --all-targets -- -D warnings
    cargo clippy -p stratomicon-plugin --no-default-features --all-targets -- -D warnings
    if [[ "$CHECK_APP_NO_DEFAULT_FEATURES" == "true" ]]; then
        cargo clippy -p stratomicon-app --no-default-features --all-targets -- -D warnings
    fi

    if ((${#PLUGIN_WASM_MANIFESTS[@]} == 0)); then
        return 0
    fi

    local has_wasm32=false
    if has_rust_target "wasm32-unknown-unknown"; then
        has_wasm32=true
    elif [[ "$REQUIRE_WASM_TARGET" == "true" ]]; then
        echo "Target wasm32-unknown-unknown is required (--full / CI). Install with: rustup target add wasm32-unknown-unknown" >&2
        return 1
    else
        echo "WARNING: Skipping wasm32-unknown-unknown Clippy checks (target not installed)." >&2
    fi

    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        cargo clippy --manifest-path "$manifest" --all-targets -- -D warnings
        if [[ "$has_wasm32" == "true" ]]; then
            cargo clippy --manifest-path "$manifest" --target wasm32-unknown-unknown -- -D warnings
        fi
    done
}

opposite_desktop_rust_target() {
    local host_os
    host_os="$(uname -s)"
    case "$host_os" in
        Linux)
            echo "x86_64-pc-windows-gnu"
            ;;
        MINGW*|MSYS*|CYGWIN*)
            echo "x86_64-unknown-linux-gnu"
            ;;
        *)
            return 1
            ;;
    esac
}

has_windows_rc() {
    command -v x86_64-w64-mingw32-windres >/dev/null 2>&1 \
        || command -v windres >/dev/null 2>&1 \
        || command -v llvm-rc >/dev/null 2>&1
}

run_cross_clippy_checks() {
    local host_os
    host_os="$(uname -s)"
    case "$host_os" in
        Linux)
            local target="x86_64-pc-windows-gnu"
            if ! has_rust_target "$target"; then
                echo "Cross target ${target} is not installed. Install with: rustup target add ${target}" >&2
                return 1
            fi
            if command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1 && has_windows_rc; then
                cargo clippy --workspace --all-targets --target "$target" -- -D warnings
                cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                cargo clippy -p stratomicon-app --no-default-features --all-targets --target "$target" -- -D warnings
            elif command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
                cargo clippy \
                    -p stratomicon-library \
                    -p stratomicon-ruleset \
                    -p stratomicon-plugin \
                    -p stratomicon-core \
                    -p stratomicon-protocol \
                    -p stratomicon-server \
                    --all-targets \
                    --target "$target" \
                    -- -D warnings
                cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                echo "NOTE: Skipping stratomicon-app ${target} check (x86_64-w64-mingw32-windres/llvm-rc not installed)." >&2
            else
                cargo clippy \
                    -p stratomicon-library \
                    -p stratomicon-ruleset \
                    -p stratomicon-plugin \
                    --all-targets \
                    --target "$target" \
                    -- -D warnings
                cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                echo "NOTE: Skipping stratomicon-core/protocol/server/app ${target} check (x86_64-w64-mingw32-gcc not installed)." >&2
            fi
            ;;
        MINGW*|MSYS*|CYGWIN*)
            local target="x86_64-unknown-linux-gnu"
            if ! has_rust_target "$target"; then
                echo "Cross target ${target} is not installed. Install with: rustup target add ${target}" >&2
                return 1
            fi
            cargo clippy \
                -p stratomicon-library \
                -p stratomicon-ruleset \
                -p stratomicon-plugin \
                --all-targets \
                --target "$target" \
                -- -D warnings
            cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
            ;;
        *)
            echo "Cross-target Clippy is not configured for host OS: ${host_os}" >&2
            return 1
            ;;
    esac
}

run_rustdoc_checks() {
    RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        RUSTDOCFLAGS="-D warnings" cargo doc --manifest-path "$manifest" --no-deps
    done
}

run_rust_tests() {
    cargo test --workspace --no-fail-fast
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        cargo test --manifest-path "$manifest" --no-fail-fast
    done
}

run_frontend_tests() {
    require_node
    local test_files=()
    if ((BASH_VERSINFO[0] >= 4)); then
        shopt -s globstar nullglob
        test_files=(tests/frontend/**/*.test.mjs)
        shopt -u globstar nullglob
    else
        shopt -s nullglob
        test_files=(tests/frontend/*.test.mjs)
        shopt -u nullglob
    fi
    if ((${#test_files[@]} == 0)); then
        echo "No frontend test files found under tests/frontend." >&2
        return 1
    fi
    local concurrency="${STRATOMICON_NODE_TEST_CONCURRENCY:-4}"
    local timeout_ms="${STRATOMICON_NODE_TEST_TIMEOUT_MS:-60000}"
    if [[ ! "$concurrency" =~ ^[1-9][0-9]*$ ]]; then
        echo "STRATOMICON_NODE_TEST_CONCURRENCY must be a positive integer, got: ${concurrency}" >&2
        return 2
    fi
    if [[ ! "$timeout_ms" =~ ^[1-9][0-9]*$ ]]; then
        echo "STRATOMICON_NODE_TEST_TIMEOUT_MS must be a positive integer, got: ${timeout_ms}" >&2
        return 2
    fi
    node --test --test-concurrency="$concurrency" --test-timeout="$timeout_ms" "${test_files[@]}"
}

run_js_typecheck() {
    if [[ ! -f jsconfig.json ]]; then
        echo "Skipping static JS type check (jsconfig.json not found)."
        return 0
    fi
    if command -v tsc >/dev/null 2>&1 && tsc --version >/dev/null 2>&1; then
        tsc --noEmit -p jsconfig.json
        return 0
    fi
    if command -v tsc.cmd >/dev/null 2>&1 && tsc.cmd --version >/dev/null 2>&1; then
        tsc.cmd --noEmit -p jsconfig.json
        return 0
    fi
    if [[ "$REQUIRE_TSC" == "true" ]]; then
        echo "Static JS type check requires an active tsc binary (--require-tsc / --full / CI)." >&2
        return 1
    fi
    echo "WARNING: Skipping static JS type check (active tsc binary not available). Install TypeScript or pass --require-tsc to enforce." >&2
}

CURRENT_STEP=0
TOTAL_STEPS=0
TOTAL_START=$SECONDS

run_step() {
    local label="$1"
    shift
    CURRENT_STEP=$((CURRENT_STEP + 1))
    echo "[${CURRENT_STEP}/${TOTAL_STEPS}] ${label}..."
    local step_start=$SECONDS
    "$@"
    local elapsed=$((SECONDS - step_start))
    echo "  -> OK (${elapsed}s)"
}

discover_plugin_wasm_manifests

if [[ "$FAST_MODE" == "true" ]]; then
    TOTAL_STEPS=4
    run_step "Checking repository rules, hygiene, and shell syntax" run_rules_and_shell_checks
    run_step "Checking Rust formatting" run_rust_fmt_checks
    run_step "Running frontend tests" run_frontend_tests
    run_step "Running static JS type check" run_js_typecheck
    echo "Fast verification passed in $((SECONDS - TOTAL_START))s."
    exit 0
fi

SHOULD_RUN_CROSS=false
if [[ "$CROSS_MODE" == "true" ]]; then
    SHOULD_RUN_CROSS=true
elif [[ "${CI:-}" != "true" && "${CI:-}" != "1" ]]; then
    if OPPOSITE_TARGET="$(opposite_desktop_rust_target 2>/dev/null)" && has_rust_target "$OPPOSITE_TARGET"; then
        SHOULD_RUN_CROSS=true
    fi
fi

TOTAL_STEPS=7
if [[ "$SHOULD_RUN_CROSS" == "true" ]]; then
    TOTAL_STEPS=8
fi

run_step "Checking repository rules, hygiene, and shell syntax" run_rules_and_shell_checks
run_step "Checking Rust formatting" run_rust_fmt_checks
run_step "Running Clippy across workspace, feature sets, and plugin WASM crates" run_clippy_checks
if [[ "$SHOULD_RUN_CROSS" == "true" ]]; then
    run_step "Running cross-target Clippy checks" run_cross_clippy_checks
fi
run_step "Checking Rust documentation" run_rustdoc_checks
run_step "Running Rust workspace and plugin WASM tests" run_rust_tests
run_step "Running frontend tests" run_frontend_tests
run_step "Running static JS type check" run_js_typecheck

echo "All verification gates passed in $((SECONDS - TOTAL_START))s."
