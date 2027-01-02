#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Runs Stratomicon's deterministic vault scale benchmarks and CoreBridge lock-contention suite.
# Usage: scripts/run-scale-benchmarks.sh [--profile ci|standard|full] [--timeout <secs>] [--rss]

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PROFILE="standard"
BENCH_TIMEOUT_SECS="${STRATOMICON_BENCH_TIMEOUT_SECS:-}"
MEASURE_RSS="0"

print_usage() {
    cat <<'EOF'
Usage: scripts/run-scale-benchmarks.sh [--profile ci|standard|full] [--timeout <secs>] [--rss]

Profiles:
  ci        Run fast 1k scale + 1k concurrent contention profiles in release mode.
  standard  Run ci + 10k vault, 3,000-block single doc, 5,000 attachments, and 10k MCP/UI contention.
  full      Run standard + 50k and 100k vault scale profiles.

Options:
  --rss     Build release benchmark binaries and run each selected profile inside a Python
            resource.getrusage(RUSAGE_CHILDREN) wrapper emitting BENCH_PEAK_RSS_KIB lines.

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
        --rss)
            MEASURE_RSS="1"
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

resolve_python_bin() {
    local candidate=""
    for candidate in "$(command -v python3 2>/dev/null || true)" "$(command -v python 2>/dev/null || true)"; do
        if [[ -n "$candidate" && -x "$candidate" ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    echo "ERROR: --rss requires Python (python3 or python) in PATH." >&2
    return 1
}

build_bench_binary() {
    local pkg="$1"
    local target="$2"
    local python_bin="$3"
    local bin_path=""
    bin_path="$(
        run_bench_cmd cargo test --release -p "$pkg" --test "$target" --no-run --message-format=json \
            | "$python_bin" -B -c '
import json, sys
target_name = sys.argv[1]
executable = ""
for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line.startswith("{"):
        continue
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    if (
        msg.get("reason") == "compiler-artifact"
        and msg.get("target", {}).get("name") == target_name
        and msg.get("profile", {}).get("test") is True
        and isinstance(msg.get("executable"), str)
        and msg["executable"]
    ):
        executable = msg["executable"]
if not executable:
    sys.stderr.write(f"ERROR: Could not locate compiled test binary for target {target_name!r}.\n")
    sys.exit(1)
sys.stdout.write(executable)
' "$target" | tr -d '\r'
    )"
    if [[ -z "$bin_path" || ! -x "$bin_path" ]]; then
        echo "ERROR: Compiled benchmark binary is missing or not executable: ${bin_path}" >&2
        return 1
    fi
    printf '%s\n' "$bin_path"
}

run_profiles_with_rss() {
    local pkg="$1"
    local target="$2"
    local include_ignored="$3"
    shift 3
    local python_bin=""
    python_bin="$(resolve_python_bin)"
    local bin_path=""
    bin_path="$(build_bench_binary "$pkg" "$target" "$python_bin")"

    local test_name=""
    for test_name in "$@"; do
        local -a test_args=("--nocapture" "--test-threads=1")
        if [[ "$include_ignored" == "1" ]]; then
            test_args=("--include-ignored" "${test_args[@]}")
        fi
        run_bench_cmd "$python_bin" -B -c '
import subprocess, sys
try:
    import resource
except ImportError:
    sys.stderr.write("ERROR: --rss requires POSIX Python resource.getrusage.\n")
    sys.exit(2)
profile_name = sys.argv[1]
cmd = sys.argv[2:]
completed = subprocess.run(cmd, check=False)
usage = resource.getrusage(resource.RUSAGE_CHILDREN)
peak_kib = usage.ru_maxrss // 1024 if sys.platform == "darwin" else usage.ru_maxrss
print(f"BENCH_PEAK_RSS_KIB profile={profile_name} ru_maxrss_kib={peak_kib}", flush=True)
sys.exit(completed.returncode)
' "$test_name" "$bin_path" "${test_args[@]}" "$test_name"
    done
}

run_ci_profiles() {
    if [[ "$MEASURE_RSS" == "1" ]]; then
        run_profiles_with_rss stratomicon-core scale_benchmarks 0 \
            scale_ci_1k_documents_open_paginate_search_save
        run_profiles_with_rss stratomicon-protocol lock_contention_benchmarks 0 \
            concurrent_bridge_contention_1k_vault_reports_lock_telemetry
        return 0
    fi
    run_bench_cmd cargo test --release -p stratomicon-core --test scale_benchmarks -- \
        --nocapture --test-threads=1 \
        scale_ci_1k_documents_open_paginate_search_save
    run_bench_cmd cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks -- \
        --nocapture --test-threads=1 \
        concurrent_bridge_contention_1k_vault_reports_lock_telemetry
}

run_standard_profiles() {
    if [[ "$MEASURE_RSS" == "1" ]]; then
        run_profiles_with_rss stratomicon-core scale_benchmarks 1 \
            scale_ci_1k_documents_open_paginate_search_save \
            scale_10k_documents \
            scale_large_single_document_3000_blocks \
            scale_many_attachments_5000_files
        run_profiles_with_rss stratomicon-protocol lock_contention_benchmarks 1 \
            concurrent_bridge_contention_1k_vault_reports_lock_telemetry \
            concurrent_bridge_contention_10k_vault_mcp_and_ui \
            concurrent_bridge_contention_10k_with_index_rebuild
        return 0
    fi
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
    if [[ "$MEASURE_RSS" == "1" ]]; then
        run_profiles_with_rss stratomicon-core scale_benchmarks 1 \
            scale_ci_1k_documents_open_paginate_search_save \
            scale_10k_documents \
            scale_large_single_document_3000_blocks \
            scale_many_attachments_5000_files \
            scale_50k_documents \
            scale_100k_documents
        run_profiles_with_rss stratomicon-protocol lock_contention_benchmarks 1 \
            concurrent_bridge_contention_1k_vault_reports_lock_telemetry \
            concurrent_bridge_contention_10k_vault_mcp_and_ui \
            concurrent_bridge_contention_10k_with_index_rebuild
        return 0
    fi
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
