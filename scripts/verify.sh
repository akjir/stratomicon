#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Unified verification gate runner for Stratomicon.
# Usage:
#   scripts/verify.sh          Run all workspace verification gates.
#   scripts/verify.sh --fast   Run fast inner-loop checks (rules, fmt, node tests, tsc).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAST_MODE=false
for arg in "$@"; do
    case "$arg" in
        --fast)
            FAST_MODE=true
            ;;
        *)
            echo "Unknown argument: $arg" >&2
            echo "Usage: scripts/verify.sh [--fast]" >&2
            exit 2
            ;;
    esac
done

run_js_typecheck() {
    if [[ ! -f jsconfig.json ]]; then
        return 0
    fi
    if command -v tsc >/dev/null 2>&1 && tsc --version >/dev/null 2>&1; then
        echo "[extra] Running static JS type check..."
        tsc --noEmit -p jsconfig.json
    else
        echo "[extra] Skipping static JS type check (active tsc binary not available)."
    fi
}

run_python_rules_check() {
    if command -v python3 >/dev/null 2>&1 && python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        python3 scripts/check-rules.py
    elif command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        python scripts/check-rules.py
    elif command -v py >/dev/null 2>&1 && py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        py -3 scripts/check-rules.py
    else
        echo "Python 3.11+ is required to run scripts/check-rules.py." >&2
        exit 1
    fi
}

echo "[1/5] Checking repository rules and hygiene..."
run_python_rules_check

echo "[2/5] Checking Rust formatting..."
cargo fmt --all -- --check
cargo fmt --manifest-path plugins/core/pdf/wasm/Cargo.toml -- --check

if [[ "$FAST_MODE" == "true" ]]; then
    echo "[3/5] Running frontend tests..."
    node --test tests/frontend/*.test.mjs
    run_js_typecheck
    echo "Fast verification passed."
    exit 0
fi

echo "[3/5] Running Clippy across workspace and plugin WASM crates..."
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy --manifest-path plugins/core/pdf/wasm/Cargo.toml --all-targets -- -D warnings

echo "[4/5] Running Rust workspace and plugin WASM tests..."
cargo test --workspace
cargo test --manifest-path plugins/core/pdf/wasm/Cargo.toml

echo "[5/5] Running frontend tests..."
node --test tests/frontend/*.test.mjs

run_js_typecheck

echo "All verification gates passed."
