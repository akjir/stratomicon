#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Runs Stratomicon's deterministic vault scale benchmarks and CoreBridge lock-contention suite.
# Usage: scripts/run-scale-benchmarks.sh [--profile ci|standard|full]

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PROFILE="standard"

print_usage() {
    cat <<'EOF'
Usage: scripts/run-scale-benchmarks.sh [--profile ci|standard|full]

Profiles:
  ci        Run fast 1k scale + 1k concurrent contention profiles in release mode.
  standard  Run ci + 10k vault, 3,000-block single doc, 5,000 attachments, and 10k MCP/UI contention.
  full      Run standard + 50k and 100k vault scale profiles.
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

run_ci_profiles() {
    cargo test --release -p stratomicon-core --test scale_benchmarks scale_ci_1k_documents_open_paginate_search_save -- --nocapture
    cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks concurrent_bridge_contention_1k_vault_reports_lock_telemetry -- --nocapture
}

run_standard_profiles() {
    run_ci_profiles
    cargo test --release -p stratomicon-core --test scale_benchmarks scale_10k_documents -- --ignored --nocapture
    cargo test --release -p stratomicon-core --test scale_benchmarks scale_large_single_document_3000_blocks -- --ignored --nocapture
    cargo test --release -p stratomicon-core --test scale_benchmarks scale_many_attachments_5000_files -- --ignored --nocapture
    cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks concurrent_bridge_contention_10k_vault_mcp_and_ui -- --ignored --nocapture
    cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks concurrent_bridge_contention_10k_with_index_rebuild -- --ignored --nocapture
}

case "$PROFILE" in
    ci)
        run_ci_profiles
        ;;
    standard)
        run_standard_profiles
        ;;
    full)
        run_standard_profiles
        cargo test --release -p stratomicon-core --test scale_benchmarks scale_50k_documents -- --ignored --nocapture
        cargo test --release -p stratomicon-core --test scale_benchmarks scale_100k_documents -- --ignored --nocapture
        ;;
    *)
        echo "Unsupported profile: $PROFILE" >&2
        print_usage >&2
        exit 2
        ;;
esac
