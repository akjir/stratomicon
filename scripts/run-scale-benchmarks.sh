#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Runs Stratomicon's deterministic vault scale benchmarks and CoreBridge lock-contention suite.
# Usage: scripts/run-scale-benchmarks.sh [--profile ci|standard|full] [--timeout <secs>]

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PROFILE="standard"
BENCH_TIMEOUT_SECS="${STRATOMICON_BENCH_TIMEOUT_SECS:-}"

print_usage() {
    cat <<'EOF'
Usage: scripts/run-scale-benchmarks.sh [--profile ci|standard|full] [--timeout <secs>]

Profiles:
  ci        Run fast 1k scale + 1k concurrent contention profiles in release mode.
  standard  Run ci + 10k vault, 3,000-block single doc, 5,000 attachments, and 10k MCP/UI contention.
  full      Run standard + 50k and 100k vault scale profiles.

Environment:
  STRATOMICON_BENCH_TIMEOUT_SECS  Per-binary timeout in seconds (default: 900 for ci/standard, 1800 for full).
  STRATOMICON_DISABLE_TIMEOUT     Set to 1 to disable timeout wrapper.
EOF
}

while (($# > 0)); do
    case "$1" in
        --profile)
            shift
            if (($# == 0)); then
                echo "Missing value for --profile." >&2
                print_usage >&2
                exit 2
            fi
            PROFILE="$1"
            ;;
        --timeout)
            shift
            if (($# == 0)); then
                echo "Missing value for --timeout." >&2
                print_usage >&2
                exit 2
            fi
            BENCH_TIMEOUT_SECS="$1"
            ;;
        -h|--help)
            print_usage
            exit 0
            ;;
        *)
            echo "Unknown argument: $1" >&2
            print_usage >&2
            exit 2
            ;;
    esac
    shift
done

if [[ -z "$BENCH_TIMEOUT_SECS" ]]; then
    if [[ "$PROFILE" == "full" ]]; then
        BENCH_TIMEOUT_SECS=1800
    else
        BENCH_TIMEOUT_SECS=900
    fi
fi
if [[ ! "$BENCH_TIMEOUT_SECS" =~ ^[1-9][0-9]*$ ]]; then
    echo "Benchmark timeout must be a positive integer, got: ${BENCH_TIMEOUT_SECS}" >&2
    exit 2
fi

TIMEOUT_BIN=""
if [[ "${STRATOMICON_DISABLE_TIMEOUT:-0}" != "1" ]]; then
    for candidate in /usr/bin/timeout "$(command -v timeout 2>/dev/null || true)" "$(command -v gtimeout 2>/dev/null || true)"; do
        if [[ -n "$candidate" && -x "$candidate" ]] && "$candidate" --kill-after=1s 1 true >/dev/null 2>&1; then
            TIMEOUT_BIN="$candidate"
            break
        fi
    done
fi

run_bench_cmd() {
    if [[ "${STRATOMICON_DISABLE_TIMEOUT:-0}" == "1" || -z "$TIMEOUT_BIN" ]]; then
        "$@"
        return $?
    fi
    local rc=0
    "$TIMEOUT_BIN" --kill-after=10s "$BENCH_TIMEOUT_SECS" "$@" || rc=$?
    if ((rc == 124 || rc == 137)); then
        echo "ERROR: Benchmark timed out after ${BENCH_TIMEOUT_SECS}s (exit ${rc}): $*" >&2
    fi
    return "$rc"
}

run_ci_profiles() {
    run_bench_cmd cargo test --release -p stratomicon-core --test scale_benchmarks -- \
        --nocapture --test-threads=1 \
        scale_ci_1k_documents_open_paginate_search_save
    run_bench_cmd cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks -- \
        --nocapture --test-threads=1 \
        concurrent_bridge_contention_1k_vault_reports_lock_telemetry
}

run_standard_profiles() {
    run_bench_cmd cargo test --release -p stratomicon-core --test scale_benchmarks -- \
        --include-ignored --nocapture --test-threads=1 \
        scale_ci_1k_documents_open_paginate_search_save \
        scale_10k_documents \
        scale_large_single_document_3000_blocks \
        scale_many_attachments_5000_files
    run_bench_cmd cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks -- \
        --include-ignored --nocapture --test-threads=1 \
        concurrent_bridge_contention_1k_vault_reports_lock_telemetry \
        concurrent_bridge_contention_10k_vault_mcp_and_ui \
        concurrent_bridge_contention_10k_with_index_rebuild
}

run_full_profiles() {
    run_bench_cmd cargo test --release -p stratomicon-core --test scale_benchmarks -- \
        --include-ignored --nocapture --test-threads=1 \
        scale_ci_1k_documents_open_paginate_search_save \
        scale_10k_documents \
        scale_large_single_document_3000_blocks \
        scale_many_attachments_5000_files \
        scale_50k_documents \
        scale_100k_documents
    run_bench_cmd cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks -- \
        --include-ignored --nocapture --test-threads=1 \
        concurrent_bridge_contention_1k_vault_reports_lock_telemetry \
        concurrent_bridge_contention_10k_vault_mcp_and_ui \
        concurrent_bridge_contention_10k_with_index_rebuild
}

case "$PROFILE" in
    ci)
        run_ci_profiles
        ;;
    standard)
        run_standard_profiles
        ;;
    full)
        run_full_profiles
        ;;
    *)
        echo "Unsupported profile: $PROFILE" >&2
        print_usage >&2
        exit 2
        ;;
esac
