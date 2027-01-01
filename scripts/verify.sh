#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Unified verification gate runner for Stratomicon.
# Uses scripts/impact-scope.py for deterministic automated scoped verification (--changed,
# --since, --mode task|merge, --crate, --frontend, --plugin) and supports full pre-push
# (--push) and CI (--full) gates with quiet failure-only output by default.
# Run `scripts/verify.sh --help` for all options.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAST_MODE=false
FULL_MODE=false
PUSH_MODE=false
REQUIRE_TSC=true
ALLOW_MISSING_TSC=false
REQUIRE_WASM_TARGET=false
CHECK_APP_NO_DEFAULT_FEATURES=false
CROSS_MODE=false
CHANGED_MODE=false
STAGED_MODE=false
SINCE_REF=""
SCOPE_MODE="task"
EXPLAIN_SCOPE=false
PRINT_COMMANDS=false
FAIL_FAST_MODE=false
SUMMARY_JSON_PATH=""
MEMORY_CAP=""
SYSTEMD_RUN_AVAILABLE=false
QUIET_MODE=true
E2E_MODE=false
SERIAL_MODE=false
IF_DIRTY_MODE=false
SCOPED_CRATES=()
SCOPED_FRONTENDS=()
SCOPED_PLUGINS=()
SCOPED_PATHS=()

IS_WINDOWS_HOST=false
DEFAULT_STEP_TIMEOUT_SECS=300
DEFAULT_RULES_TIMEOUT_SECS=60
DEFAULT_SCRIPT_TESTS_TIMEOUT_SECS=120
DEFAULT_FRONTEND_SUITE_TIMEOUT_SECS=120
case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
        IS_WINDOWS_HOST=true
        DEFAULT_STEP_TIMEOUT_SECS=900
        DEFAULT_RULES_TIMEOUT_SECS=120
        DEFAULT_SCRIPT_TESTS_TIMEOUT_SECS=420
        DEFAULT_FRONTEND_SUITE_TIMEOUT_SECS=240
        ;;
esac
if [[ "${CI:-}" == "true" || "${CI:-}" == "1" ]]; then
    REQUIRE_TSC=true
    REQUIRE_WASM_TARGET=true
    CHECK_APP_NO_DEFAULT_FEATURES=true
    DEFAULT_STEP_TIMEOUT_SECS=900
    DEFAULT_RULES_TIMEOUT_SECS=120
    DEFAULT_SCRIPT_TESTS_TIMEOUT_SECS=420
    DEFAULT_FRONTEND_SUITE_TIMEOUT_SECS=240
fi
STEP_TIMEOUT_SECS="${STRATOMICON_STEP_TIMEOUT_SECS:-$DEFAULT_STEP_TIMEOUT_SECS}"
RULES_TIMEOUT_SECS="${STRATOMICON_RULES_TIMEOUT_SECS:-$DEFAULT_RULES_TIMEOUT_SECS}"
SCRIPT_TESTS_TIMEOUT_SECS="${STRATOMICON_SCRIPT_TESTS_TIMEOUT_SECS:-$DEFAULT_SCRIPT_TESTS_TIMEOUT_SECS}"
FRONTEND_SUITE_TIMEOUT_SECS="${STRATOMICON_FRONTEND_SUITE_TIMEOUT_SECS:-$DEFAULT_FRONTEND_SUITE_TIMEOUT_SECS}"
E2E_TIMEOUT_SECS="${STRATOMICON_E2E_TIMEOUT_SECS:-90}"
VERIFY_STAMP_FILE="build/.verify-stamp"
WASM_TARGET_DIR="${STRATOMICON_WASM_TARGET_DIR:-${CARGO_TARGET_DIR:+${CARGO_TARGET_DIR%/}-wasm}}"
WASM_TARGET_DIR="${WASM_TARGET_DIR:-build/wasm}"
PRE_VERIFY_STAMP_HASH=""
SKIP_WASM_IN_WORKSPACE_STEPS=false

print_usage() {
    cat <<'EOF'
Usage: scripts/verify.sh [options]

Full & Inner-Loop Modes:
  (default)             Run complete workspace verification (Rust + JS/Rules in parallel).
  --push                Run complete pre-push verification (reuses build/.verify-stamp if clean,
                        checks unpushed commits for cross-target Clippy).
  --fast                Run fast inner-loop checks (JS/rules/fmt/frontend/tsc, no Rust build).
  --full                Run all gates plus strict tsc/wasm32 enforcement, rustdoc, doctests,
                        and stratomicon-app --no-default-features Clippy.
  --changed             Auto-detect modified files via scripts/impact-scope.py and verify only
                        the exact impacted Cargo DAG, JS import graph, and script/doc cluster.
  --paths <path...>     Pass explicit relative workspace paths to scripts/impact-scope.py.
  --since <ref>         Include committed branch changes (<ref>...HEAD) with --changed (implies --changed).
  --staged              Inspect only staged Git changes (implies --changed).
  --mode <task|merge>   Scoped verification depth (task=inner loop, merge=pre-commit merge cluster;
                        implies --changed when no explicit scope is passed).
  --explain-scope       Print the resolved scripts/impact-scope.py cluster and exit without running tests.
  --print-commands      Print runnable verification commands via scripts/impact-scope.py --format commands and exit.
  --crate <name>        Verify one Rust crate (e.g. library, ruleset, plugin, core, protocol,
                        server, app, pdf-wasm, or full stratomicon-* name). Repeatable.
  --frontend <layer>    Verify one frontend layer (stratomicon-ui, transport, shared, declarative,
                        tiling, plugin-host, views, shell, root, styles, all). Repeatable.
  --plugin <id>         Verify one Core plugin (app-docs, app-gallery, app-graph, app-infobox,
                        app-log, app-media, app-pdf, app-screenshot, app-sync, app-table). Repeatable.

Modifiers:
  --verbose             Show full passing test output instead of quiet failure-only summaries.
  --e2e                 Also run headless Chromium CDP E2E smoke suite (scripts/run-frontend-e2e.mjs).
  --cross               Require cross-OS --all-targets Clippy checks.
  --require-tsc         Fail when an active tsc binary is unavailable (default).
  --allow-missing-tsc   Allow skipping static JS type check when tsc is unavailable (non-CI/non-full only).
  --serial              Run verification tracks sequentially instead of in parallel.
  --fail-fast           Terminate sibling parallel tracks immediately on the first track failure.
  --summary-json <path> Atomically write a structured JSON summary of track outcomes to <path>.
  --memory-cap <limit>  Wrap verification commands in systemd-run --user --scope MemoryMax=<limit> on Linux.
  --if-dirty            Skip full verification when working tree matches build/.verify-stamp.
  -h, --help            Show this help text and exit.

Environment:
  CI=true|1                                   Strict tsc/wasm32 + app --no-default-features Clippy.
  STRATOMICON_NODE_TEST_CONCURRENCY=N         Max parallel Node test workers (default: auto min(cores, 16); 2 on Windows).
  STRATOMICON_NODE_TEST_TIMEOUT_MS=MS         Per-test Node timeout in ms (default: 60000).
  STRATOMICON_SCRIPT_TEST_WORKERS=N           Max parallel Python script test workers (default: auto min(cores/2, 8); 2..4 on Windows).
  STRATOMICON_STEP_TIMEOUT_SECS=S             Per-step Cargo timeout in seconds (default: 300; 900 on Windows/CI).
  STRATOMICON_FRONTEND_SUITE_TIMEOUT_SECS=S   Frontend test suite timeout in seconds (default: 120; 240 on Windows/CI).
  STRATOMICON_RULES_TIMEOUT_SECS=S            Rule/tsc check timeout in seconds (default: 60; 120 on Windows/CI).
  STRATOMICON_SCRIPT_TESTS_TIMEOUT_SECS=S     Python script test suite timeout in seconds (default: 120; 420 on Windows/CI).
  STRATOMICON_E2E_TIMEOUT_SECS=S              Chromium E2E timeout in seconds (default: 90).
  STRATOMICON_WASM_TARGET_DIR=PATH            Override target directory for plugin WASM crates.
  STRATOMICON_DISABLE_TIMEOUT=1               Disable OS timeout wrapper around verification steps.
EOF
}

validate_positive_int() {
    local name="$1"
    local value="$2"
    if [[ ! "$value" =~ ^[1-9][0-9]*$ ]]; then
        echo "${name} must be a positive integer, got: ${value}" >&2
        exit 2
    fi
}

MODE_EXPLICIT=false
while (($# > 0)); do
    case "$1" in
        --fast)
            FAST_MODE=true
            ;;
        --full)
            FULL_MODE=true
            REQUIRE_TSC=true
            REQUIRE_WASM_TARGET=true
            CHECK_APP_NO_DEFAULT_FEATURES=true
            ;;
        --push)
            PUSH_MODE=true
            IF_DIRTY_MODE=true
            ;;
        --require-tsc)
            REQUIRE_TSC=true
            ALLOW_MISSING_TSC=false
            ;;
        --allow-missing-tsc)
            ALLOW_MISSING_TSC=true
            REQUIRE_TSC=false
            ;;
        --cross)
            CROSS_MODE=true
            ;;
        --changed)
            CHANGED_MODE=true
            ;;
        --staged)
            CHANGED_MODE=true
            STAGED_MODE=true
            ;;
        --since)
            shift
            if (($# == 0)) || [[ -z "$1" ]]; then
                echo "Missing value for --since." >&2
                exit 2
            fi
            CHANGED_MODE=true
            SINCE_REF="$1"
            ;;
        --mode)
            shift
            if (($# == 0)) || [[ -z "$1" ]]; then
                echo "Missing value for --mode." >&2
                exit 2
            fi
            case "$1" in
                task|merge)
                    SCOPE_MODE="$1"
                    MODE_EXPLICIT=true
                    ;;
                *)
                    echo "Invalid --mode value: $1 (expected task or merge)." >&2
                    exit 2
                    ;;
            esac
            ;;
        --explain-scope)
            EXPLAIN_SCOPE=true
            ;;
        --print-commands)
            PRINT_COMMANDS=true
            ;;
        --fail-fast)
            FAIL_FAST_MODE=true
            ;;
        --summary-json)
            shift
            if (($# == 0)) || [[ -z "$1" ]]; then
                echo "Missing value for --summary-json." >&2
                exit 2
            fi
            SUMMARY_JSON_PATH="$1"
            ;;
        --memory-cap)
            shift
            if (($# == 0)) || [[ -z "$1" ]]; then
                echo "Missing value for --memory-cap." >&2
                exit 2
            fi
            if [[ ! "$1" =~ ^[1-9][0-9]*([KMGTP]|%)?$ ]]; then
                echo "Invalid --memory-cap value: $1 (expected e.g. 4G, 6G, 512M, or 80%)." >&2
                exit 2
            fi
            MEMORY_CAP="$1"
            ;;
        --paths)
            shift
            if (($# == 0)) || [[ -z "$1" || "$1" == -* ]]; then
                echo "Missing value for --paths." >&2
                exit 2
            fi
            while (($# > 0)) && [[ "$1" != -* ]]; do
                if [[ -z "$1" ]]; then
                    echo "Empty value for --paths." >&2
                    exit 2
                fi
                SCOPED_PATHS+=("$1")
                shift
            done
            continue
            ;;
        --verbose)
            QUIET_MODE=false
            ;;
        --e2e)
            E2E_MODE=true
            ;;
        --serial)
            SERIAL_MODE=true
            ;;
        --if-dirty)
            IF_DIRTY_MODE=true
            ;;
        --crate)
            shift
            if (($# == 0)) || [[ -z "$1" ]]; then
                echo "Missing value for --crate." >&2
                exit 2
            fi
            SCOPED_CRATES+=("$1")
            ;;
        --frontend)
            shift
            if (($# == 0)) || [[ -z "$1" ]]; then
                echo "Missing value for --frontend." >&2
                exit 2
            fi
            SCOPED_FRONTENDS+=("$1")
            ;;
        --plugin)
            shift
            if (($# == 0)) || [[ -z "$1" ]]; then
                echo "Missing value for --plugin." >&2
                exit 2
            fi
            SCOPED_PLUGINS+=("$1")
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

validate_positive_int "STRATOMICON_STEP_TIMEOUT_SECS" "$STEP_TIMEOUT_SECS"
validate_positive_int "STRATOMICON_RULES_TIMEOUT_SECS" "$RULES_TIMEOUT_SECS"
validate_positive_int "STRATOMICON_SCRIPT_TESTS_TIMEOUT_SECS" "$SCRIPT_TESTS_TIMEOUT_SECS"
validate_positive_int "STRATOMICON_FRONTEND_SUITE_TIMEOUT_SECS" "$FRONTEND_SUITE_TIMEOUT_SECS"
validate_positive_int "STRATOMICON_E2E_TIMEOUT_SECS" "$E2E_TIMEOUT_SECS"
if [[ -n "${STRATOMICON_SCRIPT_TEST_WORKERS:-}" ]]; then
    validate_positive_int "STRATOMICON_SCRIPT_TEST_WORKERS" "$STRATOMICON_SCRIPT_TEST_WORKERS"
fi
if [[ -n "${STRATOMICON_NODE_TEST_CONCURRENCY:-}" ]]; then
    validate_positive_int "STRATOMICON_NODE_TEST_CONCURRENCY" "$STRATOMICON_NODE_TEST_CONCURRENCY"
fi
if [[ -n "${STRATOMICON_NODE_TEST_TIMEOUT_MS:-}" ]]; then
    validate_positive_int "STRATOMICON_NODE_TEST_TIMEOUT_MS" "$STRATOMICON_NODE_TEST_TIMEOUT_MS"
fi

if [[ "$MODE_EXPLICIT" == "true" || "$EXPLAIN_SCOPE" == "true" || "$PRINT_COMMANDS" == "true" ]] && ((${#SCOPED_CRATES[@]} == 0 && ${#SCOPED_FRONTENDS[@]} == 0 && ${#SCOPED_PLUGINS[@]} == 0 && ${#SCOPED_PATHS[@]} == 0)); then
    CHANGED_MODE=true
fi

HAS_SCOPED_TARGETS=false
if [[ "$CHANGED_MODE" == "true" ]] || ((${#SCOPED_CRATES[@]} > 0)) || ((${#SCOPED_FRONTENDS[@]} > 0)) || ((${#SCOPED_PLUGINS[@]} > 0)) || ((${#SCOPED_PATHS[@]} > 0)); then
    HAS_SCOPED_TARGETS=true
fi

if [[ "$FAST_MODE" == "true" && ( "$FULL_MODE" == "true" || "$PUSH_MODE" == "true" || "$CROSS_MODE" == "true" || "$E2E_MODE" == "true" || "$IF_DIRTY_MODE" == "true" || "$HAS_SCOPED_TARGETS" == "true" ) ]]; then
    echo "Cannot combine --fast with --full, --push, --cross, --e2e, --if-dirty, or scoped flags." >&2
    exit 2
fi

if [[ "$HAS_SCOPED_TARGETS" == "true" && ( "$FULL_MODE" == "true" || "$PUSH_MODE" == "true" || "$IF_DIRTY_MODE" == "true" ) ]]; then
    echo "Cannot combine scoped flags (--changed/--paths/--since/--staged/--mode/--crate/--frontend/--plugin) with --full, --push, or --if-dirty." >&2
    exit 2
fi

if [[ "$ALLOW_MISSING_TSC" == "true" && ( "$FULL_MODE" == "true" || "${CI:-}" == "true" || "${CI:-}" == "1" ) ]]; then
    echo "Cannot combine --allow-missing-tsc with --full or CI." >&2
    exit 2
fi

if [[ -n "$MEMORY_CAP" ]]; then
    if [[ "$(uname -s)" == "Linux" ]] && command -v systemd-run >/dev/null 2>&1 \
        && systemd-run --user --scope --quiet -p "MemoryMax=${MEMORY_CAP}" -- true >/dev/null 2>&1; then
        SYSTEMD_RUN_AVAILABLE=true
    else
        echo "WARNING: --memory-cap ${MEMORY_CAP} requested, but systemd-run --user --scope is unavailable; running uncapped." >&2
    fi
fi

TIMEOUT_BIN=""
resolve_timeout_bin() {
    if [[ "${STRATOMICON_DISABLE_TIMEOUT:-0}" == "1" ]]; then
        TIMEOUT_BIN=""
        return 0
    fi
    local candidates=()
    if [[ "$IS_WINDOWS_HOST" == "true" && -x /usr/bin/timeout ]]; then
        candidates+=(/usr/bin/timeout)
    fi
    local found=""
    if found="$(command -v timeout 2>/dev/null)"; then
        candidates+=("$found")
    fi
    if found="$(command -v gtimeout 2>/dev/null)"; then
        candidates+=("$found")
    fi
    local candidate
    for candidate in "${candidates[@]}"; do
        if "$candidate" --kill-after=1s 1 true >/dev/null 2>&1; then
            TIMEOUT_BIN="$candidate"
            return 0
        fi
    done
    TIMEOUT_BIN=""
}
resolve_timeout_bin

run_with_timeout() {
    local seconds="$1"
    shift
    local prefix=()
    if [[ -n "${MEMORY_CAP:-}" && "${SYSTEMD_RUN_AVAILABLE:-false}" == "true" ]]; then
        prefix=(systemd-run --user --scope --quiet -p "MemoryMax=${MEMORY_CAP}" --)
    fi
    if [[ "${STRATOMICON_DISABLE_TIMEOUT:-0}" == "1" || -z "${TIMEOUT_BIN:-}" ]]; then
        "${prefix[@]}" "$@"
        return $?
    fi
    local rc=0
    "${prefix[@]}" "$TIMEOUT_BIN" --kill-after=10s "$seconds" "$@" || rc=$?
    if ((rc == 124 || rc == 137)); then
        echo "ERROR: Command timed out after ${seconds}s (exit ${rc}): $*" >&2
    fi
    return "$rc"
}

list_child_pids() {
    local parent_pid="$1"
    if command -v pgrep >/dev/null 2>&1; then
        pgrep -P "$parent_pid" 2>/dev/null || true
        return 0
    fi
    if command -v ps >/dev/null 2>&1; then
        ps -o pid=,ppid= 2>/dev/null | awk -v parent="$parent_pid" '$2 == parent { print $1 }' || true
    fi
}

collect_descendant_pids() {
    local parent_pid="$1"
    local depth="${2:-0}"
    if ((depth >= 16)); then
        return 0
    fi
    local child_pid=""
    while IFS= read -r child_pid; do
        child_pid="${child_pid//[[:space:]]/}"
        [[ -z "$child_pid" || "$child_pid" == "$parent_pid" ]] && continue
        collect_descendant_pids "$child_pid" $((depth + 1))
        printf '%s\n' "$child_pid"
    done < <(list_child_pids "$parent_pid")
}

kill_process_tree() {
    local root_pid="${1:-}"
    if [[ -z "$root_pid" ]] || ! kill -0 "$root_pid" 2>/dev/null; then
        return 0
    fi
    local pids=()
    local pid=""
    while IFS= read -r pid; do
        [[ -n "$pid" ]] && pids+=("$pid")
    done < <(collect_descendant_pids "$root_pid")
    pids+=("$root_pid")

    # Signal bottom-up so child commands terminate before their parent subshell exits.
    for pid in "${pids[@]}"; do
        kill -TERM "$pid" 2>/dev/null || true
    done

    local attempt alive
    for attempt in 1 2 3 4 5; do
        alive=false
        for pid in "${pids[@]}"; do
            if kill -0 "$pid" 2>/dev/null; then
                alive=true
                break
            fi
        done
        if [[ "$alive" != "true" ]]; then
            break
        fi
        sleep 0.05
    done

    for pid in "${pids[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
            kill -KILL "$pid" 2>/dev/null || true
        fi
    done
    wait "$root_pid" 2>/dev/null || true
}

PYTHON_CMD=()
resolve_python_cmd() {
    if ((${#PYTHON_CMD[@]} > 0)); then
        return 0
    fi
    local candidate_resolved=""
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            candidate_resolved="$(command -v python 2>/dev/null || true)"
            if [[ -n "$candidate_resolved" && "$candidate_resolved" != *WindowsApps* && "$candidate_resolved" != *windowsapps* ]] \
                && python -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
                PYTHON_CMD=(python -B)
                return 0
            fi
            ;;
    esac
    candidate_resolved="$(command -v python3 2>/dev/null || true)"
    if [[ -n "$candidate_resolved" && "$candidate_resolved" != *WindowsApps* && "$candidate_resolved" != *windowsapps* ]] \
        && python3 -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(python3 -B)
        return 0
    fi
    candidate_resolved="$(command -v python 2>/dev/null || true)"
    if [[ -n "$candidate_resolved" && "$candidate_resolved" != *WindowsApps* && "$candidate_resolved" != *windowsapps* ]] \
        && python -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(python -B)
        return 0
    fi
    candidate_resolved="$(command -v py 2>/dev/null || true)"
    if [[ -n "$candidate_resolved" && "$candidate_resolved" != *WindowsApps* && "$candidate_resolved" != *windowsapps* ]] \
        && py -3 -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(py -3 -B)
    else
        echo "Python 3.11+ is required to run verification scripts." >&2
        return 1
    fi
}

PLUGIN_WASM_MANIFESTS=()
discover_plugin_wasm_manifests() {
    shopt -s nullglob
    PLUGIN_WASM_MANIFESTS=(plugins/core/*/wasm/Cargo.toml)
    shopt -u nullglob
}

INSTALLED_RUST_TARGETS_LOADED=false
INSTALLED_RUST_TARGETS=""
load_installed_rust_targets() {
    if [[ "$INSTALLED_RUST_TARGETS_LOADED" == "true" ]]; then
        return 0
    fi
    INSTALLED_RUST_TARGETS_LOADED=true
    if command -v rustup >/dev/null 2>&1; then
        INSTALLED_RUST_TARGETS="$(rustup target list --installed 2>/dev/null | tr -d '\r' || true)"
    fi
}

has_rust_target() {
    local target="$1"
    load_installed_rust_targets
    [[ -n "$INSTALLED_RUST_TARGETS" ]] && printf '%s\n' "$INSTALLED_RUST_TARGETS" | grep -Fxq "$target"
}

check_pinned_rust_toolchain() {
    if [[ ! -f rust-toolchain.toml ]]; then
        return 0
    fi
    local expected_channel
    expected_channel="$(sed -n 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' rust-toolchain.toml | head -n 1 | tr -d '\r')"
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

detect_cpu_cores() {
    local cores=4
    if command -v nproc >/dev/null 2>&1; then
        cores="$(nproc 2>/dev/null | tr -d '\r' || echo 4)"
    elif [[ -n "${NUMBER_OF_PROCESSORS:-}" ]]; then
        cores="$(printf '%s' "$NUMBER_OF_PROCESSORS" | tr -d '\r')"
    fi
    if [[ ! "$cores" =~ ^[1-9][0-9]*$ ]]; then
        cores=4
    fi
    echo "$cores"
}

default_node_concurrency() {
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            echo "2"
            return 0
            ;;
    esac
    local cores
    cores="$(detect_cpu_cores)"
    local target="$cores"
    if ((target < 1)); then
        target=1
    elif ((target > 16)); then
        target=16
    fi
    echo "$target"
}

resolve_bash_for_child_env() {
    local candidate="${BASH:-}"
    if [[ -z "$candidate" ]]; then
        candidate="$(command -v bash 2>/dev/null || true)"
    fi
    if [[ -z "$candidate" ]]; then
        return 0
    fi
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            if command -v cygpath >/dev/null 2>&1; then
                local win_path
                win_path="$(cygpath -w "$candidate" | tr -d '\r')"
                if [[ "$win_path" != *.exe && "$win_path" != *.EXE && -f "${win_path}.exe" ]]; then
                    win_path="${win_path}.exe"
                fi
                printf '%s\n' "$win_path"
                return 0
            fi
            ;;
    esac
    printf '%s\n' "$candidate"
}

default_script_test_workers() {
    local cores
    cores="$(detect_cpu_cores)"
    local target=$((cores / 2))
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            if ((target < 2)); then
                target=2
            elif ((target > 4)); then
                target=4
            fi
            echo "$target"
            return 0
            ;;
    esac
    if ((target < 2)); then
        target=2
    elif ((target > 8)); then
        target=8
    fi
    echo "$target"
}

run_python_script_tests() {
    resolve_python_cmd
    local workers="${STRATOMICON_SCRIPT_TEST_WORKERS:-$(default_script_test_workers)}"
    if [[ ! "$workers" =~ ^[1-9][0-9]*$ ]]; then
        echo "STRATOMICON_SCRIPT_TEST_WORKERS must be a positive integer, got: ${workers}" >&2
        return 2
    fi
    if [[ "${SERIAL_MODE:-false}" == "true" ]]; then
        workers=1
    fi
    local quiet_flag="1"
    if [[ "${QUIET_MODE:-true}" != "true" ]]; then
        quiet_flag="0"
    fi
    local bash_for_tests=""
    bash_for_tests="$(resolve_bash_for_child_env)"
    local helper_script="${ROOT_DIR:-.}/scripts/_verify_helpers.py"
    if command -v cygpath >/dev/null 2>&1; then
        helper_script="$(cygpath -w "$helper_script" | tr -d '\r')"
    fi
    local test_targets=("$@")
    if [[ -n "$bash_for_tests" ]]; then
        PYTHONDONTWRITEBYTECODE=1 STRATOMICON_BASH="$bash_for_tests" run_with_timeout "$SCRIPT_TESTS_TIMEOUT_SECS" "${PYTHON_CMD[@]}" "$helper_script" script-tests "$workers" "$quiet_flag" "${test_targets[@]}"
    else
        PYTHONDONTWRITEBYTECODE=1 run_with_timeout "$SCRIPT_TESTS_TIMEOUT_SECS" "${PYTHON_CMD[@]}" "$helper_script" script-tests "$workers" "$quiet_flag" "${test_targets[@]}"
    fi
}

run_python_rules_check() {
    resolve_python_cmd
    run_with_timeout "$RULES_TIMEOUT_SECS" "${PYTHON_CMD[@]}" scripts/check-rules.py "$@"
}

run_shell_syntax_check() {
    local shell_scripts=("$@")
    if ((${#shell_scripts[@]} == 0)); then
        shopt -s nullglob
        shell_scripts=(scripts/*.sh)
        shopt -u nullglob
    fi
    if ((${#shell_scripts[@]} == 0)); then
        echo "No shell scripts found under scripts/." >&2
        return 1
    fi
    local script_path
    for script_path in "${shell_scripts[@]}"; do
        run_with_timeout "$RULES_TIMEOUT_SECS" "${BASH:-bash}" -n "$script_path"
    done
}

run_rules_and_shell_checks() {
    run_python_rules_check
    run_python_script_tests
    run_shell_syntax_check
}

run_rust_fmt_checks() {
    check_pinned_rust_toolchain
    run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt --all -- --check
    if [[ "${SKIP_WASM_IN_WORKSPACE_STEPS:-false}" == "true" ]]; then
        return 0
    fi
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt --manifest-path "$manifest" -- --check
    done
}

run_clippy_checks() {
    local quiet_args=()
    [[ "$QUIET_MODE" == "true" ]] && quiet_args=(-q)

    run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" --workspace --all-targets -- -D warnings
    run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-plugin --no-default-features --all-targets -- -D warnings
    if [[ "$CHECK_APP_NO_DEFAULT_FEATURES" == "true" ]]; then
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-app --no-default-features --all-targets -- -D warnings
    fi

    if [[ "${SKIP_WASM_IN_WORKSPACE_STEPS:-false}" == "true" ]] || ((${#PLUGIN_WASM_MANIFESTS[@]} == 0)); then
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
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --all-targets -- -D warnings
        if [[ "$has_wasm32" == "true" ]]; then
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --target wasm32-unknown-unknown -- -D warnings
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

has_rust_changes_in_git() {
    if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        return 0
    fi
    local rust_path_re='(^\.cargo/config\.toml$|^clippy\.toml$|^Cargo\.toml$|^rust-toolchain\.toml$|\.rs$|/Cargo\.toml$)'
    local line entry old_path new_path candidate
    while IFS= read -r line; do
        line="${line%$'\r'}"
        ((${#line} < 4)) && continue
        entry="${line:3}"
        if [[ "$entry" == *" -> "* ]]; then
            old_path="${entry%% -> *}"
            new_path="${entry#* -> }"
            for candidate in "$old_path" "$new_path"; do
                candidate="${candidate#\"}"
                candidate="${candidate%\"}"
                if [[ "$candidate" =~ $rust_path_re ]]; then
                    return 0
                fi
            done
        else
            candidate="${entry#\"}"
            candidate="${candidate%\"}"
            if [[ "$candidate" =~ $rust_path_re ]]; then
                return 0
            fi
        fi
    done < <(git -c core.quotepath=false status --porcelain=v1 -uall 2>/dev/null || true)

    if [[ "${PUSH_MODE:-false}" == "true" ]]; then
        local upstream_ref=""
        if git rev-parse --verify '@{upstream}' >/dev/null 2>&1; then
            upstream_ref='@{upstream}'
        elif git rev-parse --verify 'origin/main' >/dev/null 2>&1; then
            upstream_ref='origin/main'
        else
            return 0
        fi
        local unpushed=""
        unpushed="$(git -c core.quotepath=false diff --name-only "${upstream_ref}...HEAD" 2>/dev/null || true)"
        if [[ -n "$unpushed" ]] && printf '%s\n' "$unpushed" | grep -Eq "$rust_path_re"; then
            return 0
        fi
    fi
    return 1
}

run_cross_clippy_checks() {
    local quiet_args=()
    [[ "$QUIET_MODE" == "true" ]] && quiet_args=(-q)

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
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" --workspace --all-targets --target "$target" -- -D warnings
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-app --no-default-features --all-targets --target "$target" -- -D warnings
            elif command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" \
                    -p stratomicon-library \
                    -p stratomicon-ruleset \
                    -p stratomicon-plugin \
                    -p stratomicon-plugin-cli \
                    -p stratomicon-core \
                    -p stratomicon-protocol \
                    -p stratomicon-server \
                    --all-targets \
                    --target "$target" \
                    -- -D warnings
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                echo "NOTE: Skipping stratomicon-app ${target} check (x86_64-w64-mingw32-windres/llvm-rc not installed)." >&2
            else
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" \
                    -p stratomicon-library \
                    -p stratomicon-ruleset \
                    -p stratomicon-plugin \
                    -p stratomicon-plugin-cli \
                    --all-targets \
                    --target "$target" \
                    -- -D warnings
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                echo "NOTE: Skipping stratomicon-core/protocol/server/app ${target} check (x86_64-w64-mingw32-gcc not installed)." >&2
            fi
            ;;
        MINGW*|MSYS*|CYGWIN*)
            local target="x86_64-unknown-linux-gnu"
            if ! has_rust_target "$target"; then
                echo "Cross target ${target} is not installed. Install with: rustup target add ${target}" >&2
                return 1
            fi
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" \
                -p stratomicon-library \
                -p stratomicon-ruleset \
                -p stratomicon-plugin \
                -p stratomicon-plugin-cli \
                --all-targets \
                --target "$target" \
                -- -D warnings
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
            ;;
        *)
            echo "Cross-target Clippy is not configured for host OS: ${host_os}" >&2
            return 1
            ;;
    esac
}

run_scoped_cross_clippy_checks() {
    local requested=("$@")
    if ((${#requested[@]} == 0)); then
        return 0
    fi
    local target=""
    target="$(opposite_desktop_rust_target 2>/dev/null || true)"
    if [[ -z "$target" ]] || ! has_rust_target "$target"; then
        if [[ "$CROSS_MODE" == "true" ]]; then
            echo "Cross target ${target:-unsupported host} is not installed. Install with: rustup target add ${target:-<target>}" >&2
            return 1
        fi
        echo "NOTE: Skipping scoped cross-target Clippy (${target:-unsupported host} not installed)." >&2
        return 0
    fi

    local host_os
    host_os="$(uname -s)"
    local filtered=()
    local skipped_mingw=()
    local skipped_rc=()
    local skipped_host=()
    local has_plugin=false
    local has_app=false
    local crate
    for crate in "${requested[@]}"; do
        case "$host_os" in
            Linux)
                if [[ "$crate" == "stratomicon-app" ]]; then
                    if command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1 && has_windows_rc; then
                        filtered+=("$crate")
                        has_app=true
                    elif command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
                        skipped_rc+=("$crate")
                    else
                        skipped_mingw+=("$crate")
                    fi
                elif [[ "$crate" == "stratomicon-core" || "$crate" == "stratomicon-protocol" || "$crate" == "stratomicon-server" ]]; then
                    if command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
                        filtered+=("$crate")
                    else
                        skipped_mingw+=("$crate")
                    fi
                else
                    filtered+=("$crate")
                    [[ "$crate" == "stratomicon-plugin" ]] && has_plugin=true
                fi
                ;;
            MINGW*|MSYS*|CYGWIN*)
                case "$crate" in
                    stratomicon-library|stratomicon-ruleset|stratomicon-plugin|stratomicon-plugin-cli)
                        filtered+=("$crate")
                        [[ "$crate" == "stratomicon-plugin" ]] && has_plugin=true
                        ;;
                    *)
                        skipped_host+=("$crate")
                        ;;
                esac
                ;;
        esac
    done

    if ((${#skipped_mingw[@]} > 0)); then
        echo "NOTE: Skipping ${skipped_mingw[*]} ${target} check (x86_64-w64-mingw32-gcc not installed)." >&2
    fi
    if ((${#skipped_rc[@]} > 0)); then
        echo "NOTE: Skipping ${skipped_rc[*]} ${target} check (x86_64-w64-mingw32-windres/llvm-rc not installed)." >&2
    fi
    if ((${#skipped_host[@]} > 0)); then
        echo "NOTE: Skipping ${skipped_host[*]} ${target} check (native host linker required)." >&2
    fi

    if ((${#filtered[@]} == 0)); then
        if [[ "$CROSS_MODE" == "true" ]]; then
            echo "No requested crates could run cross-target Clippy for ${target} (missing cross-compilation toolchain)." >&2
            return 1
        fi
        return 0
    fi

    local quiet_args=()
    [[ "$QUIET_MODE" == "true" ]] && quiet_args=(-q)

    local pkg_args=()
    for crate in "${filtered[@]}"; do
        pkg_args+=(-p "$crate")
    done
    echo "[scope] Running cross-target (${target}) Clippy for: ${filtered[*]}..."
    run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" "${pkg_args[@]}" --all-targets --target "$target" -- -D warnings
    if [[ "$has_plugin" == "true" ]]; then
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
    fi
    if [[ "$has_app" == "true" ]]; then
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p stratomicon-app --no-default-features --all-targets --target "$target" -- -D warnings
    fi
}

run_rustdoc_checks() {
    local quiet_args=()
    [[ "$QUIET_MODE" == "true" ]] && quiet_args=(-q)

    RUSTDOCFLAGS="-D warnings" run_with_timeout "$STEP_TIMEOUT_SECS" cargo doc "${quiet_args[@]}" --workspace --no-deps
    if [[ "${SKIP_WASM_IN_WORKSPACE_STEPS:-false}" == "true" ]]; then
        return 0
    fi
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        RUSTDOCFLAGS="-D warnings" run_with_timeout "$STEP_TIMEOUT_SECS" cargo doc "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --no-deps
    done
}

run_rust_tests() {
    local quiet_args=()
    if [[ "$QUIET_MODE" == "true" ]]; then
        quiet_args=(-q)
    fi
    run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${quiet_args[@]}" --workspace --lib --tests --no-fail-fast
    if [[ "$FULL_MODE" == "true" ]]; then
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${quiet_args[@]}" --workspace --doc --no-fail-fast
    fi
    if [[ "${SKIP_WASM_IN_WORKSPACE_STEPS:-false}" == "true" ]]; then
        return 0
    fi
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --no-fail-fast
    done
}

sort_files_by_size_desc() {
    if [[ "$(uname -s)" == "Linux" ]] && command -v stat >/dev/null 2>&1; then
        local stat_out=""
        if stat_out="$(stat -c $'%s\t%n' -- "$@" 2>/dev/null)"; then
            printf '%s\n' "$stat_out" | sort -t $'\t' -k1,1nr -s | cut -f2-
            return 0
        fi
    fi
    resolve_python_cmd
    local helper_script="${ROOT_DIR:-.}/scripts/_verify_helpers.py"
    if command -v cygpath >/dev/null 2>&1; then
        helper_script="$(cygpath -w "$helper_script" | tr -d '\r')"
    fi
    "${PYTHON_CMD[@]}" "$helper_script" sort-by-size "$@"
}

run_frontend_tests() {
    require_node
    local test_files=()
    if (($# > 0)); then
        test_files=("$@")
    elif ((BASH_VERSINFO[0] >= 4)); then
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
    if ((${#test_files[@]} > 1)); then
        local sorted_files=()
        local sorted_path=""
        while IFS= read -r sorted_path; do
            sorted_path="${sorted_path%$'\r'}"
            [[ -n "$sorted_path" ]] && sorted_files+=("$sorted_path")
        done < <(sort_files_by_size_desc "${test_files[@]}")
        if ((${#sorted_files[@]} == ${#test_files[@]})); then
            test_files=("${sorted_files[@]}")
        fi
    fi
    local concurrency="${STRATOMICON_NODE_TEST_CONCURRENCY:-$(default_node_concurrency)}"
    local timeout_ms="${STRATOMICON_NODE_TEST_TIMEOUT_MS:-60000}"
    if [[ ! "$concurrency" =~ ^[1-9][0-9]*$ ]]; then
        echo "STRATOMICON_NODE_TEST_CONCURRENCY must be a positive integer, got: ${concurrency}" >&2
        return 2
    fi
    if [[ ! "$timeout_ms" =~ ^[1-9][0-9]*$ ]]; then
        echo "STRATOMICON_NODE_TEST_TIMEOUT_MS must be a positive integer, got: ${timeout_ms}" >&2
        return 2
    fi
    local reporter_args=()
    if [[ "$QUIET_MODE" == "true" && -f scripts/node-test-reporter.mjs ]]; then
        reporter_args=(--test-reporter=./scripts/node-test-reporter.mjs)
    fi
    run_with_timeout "$FRONTEND_SUITE_TIMEOUT_SECS" node --test --test-force-exit --test-concurrency="$concurrency" --test-timeout="$timeout_ms" "${reporter_args[@]}" "${test_files[@]}"
}

read_pinned_typescript_version() {
    if [[ ! -f .github/workflows/ci.yml ]]; then
        return 0
    fi
    sed -n 's/.*npm[[:space:]]\{1,\}install[[:space:]]\{1,\}-g[[:space:]]\{1,\}typescript@\([0-9][0-9A-Za-z._-]*\).*/\1/p' .github/workflows/ci.yml | head -n 1 | tr -d '\r'
}

RESOLVED_TSC_CHECKED=false
RESOLVED_TSC_BIN=""
RESOLVED_TSC_VERSION=""
ensure_tsc_resolved() {
    if [[ "$RESOLVED_TSC_CHECKED" == "true" ]]; then
        [[ -n "$RESOLVED_TSC_BIN" ]]
        return $?
    fi
    RESOLVED_TSC_CHECKED=true
    RESOLVED_TSC_BIN=""
    RESOLVED_TSC_VERSION=""
    local candidate version_output
    for candidate in tsc tsc.cmd; do
        if command -v "$candidate" >/dev/null 2>&1; then
            if version_output="$("$candidate" --version 2>/dev/null | tr -d '\r')"; then
                RESOLVED_TSC_BIN="$candidate"
                RESOLVED_TSC_VERSION="$(printf '%s\n' "$version_output" | awk 'NF { v=$NF } END { print v }')"
                return 0
            fi
        fi
    done
    return 1
}

resolve_tsc_binary() {
    if ensure_tsc_resolved; then
        printf '%s\n' "$RESOLVED_TSC_BIN"
        return 0
    fi
    return 1
}

check_pinned_typescript_version() {
    local tsc_bin="$1"
    local expected_version
    expected_version="$(read_pinned_typescript_version)"
    if [[ -z "$expected_version" ]]; then
        return 0
    fi
    local actual_version=""
    if [[ "$RESOLVED_TSC_CHECKED" == "true" && "$RESOLVED_TSC_BIN" == "$tsc_bin" && -n "$RESOLVED_TSC_VERSION" ]]; then
        actual_version="$RESOLVED_TSC_VERSION"
    else
        actual_version="$("$tsc_bin" --version | tr -d '\r' | awk 'NF { v=$NF } END { print v }')"
    fi
    if [[ -z "$actual_version" ]]; then
        echo "Failed to parse TypeScript version from ${tsc_bin} --version." >&2
        return 1
    fi
    if [[ "$actual_version" != "$expected_version" ]]; then
        if [[ "$FULL_MODE" == "true" || "${CI:-}" == "true" || "${CI:-}" == "1" ]]; then
            echo "Active tsc (${actual_version}) does not match pinned .github/workflows/ci.yml (${expected_version})." >&2
            return 1
        fi
        echo "WARNING: Active tsc (${actual_version}) differs from pinned .github/workflows/ci.yml (${expected_version}). Install with: npm install -g typescript@${expected_version}" >&2
    fi
}

run_js_typecheck() {
    if [[ ! -f jsconfig.json ]]; then
        echo "Skipping static JS type check (jsconfig.json not found)."
        return 0
    fi
    if ! ensure_tsc_resolved; then
        local pinned_version install_hint
        pinned_version="$(read_pinned_typescript_version)"
        if [[ -n "$pinned_version" ]]; then
            install_hint="Install with: npm install -g typescript@${pinned_version}"
        else
            install_hint="Install TypeScript globally via npm."
        fi
        if [[ "$REQUIRE_TSC" == "true" ]]; then
            echo "Static JS type check requires an active tsc binary. ${install_hint} (or pass --allow-missing-tsc for non-CI local runs)." >&2
            return 1
        fi
        echo "WARNING: Skipping static JS type check (active tsc binary not available). ${install_hint}" >&2
        return 0
    fi
    local tsc_bin="$RESOLVED_TSC_BIN"
    check_pinned_typescript_version "$tsc_bin" || return $?

    if [[ ! -f jsconfig.strict.json || "$SERIAL_MODE" == "true" ]]; then
        run_with_timeout "$RULES_TIMEOUT_SECS" "$tsc_bin" --noEmit -p jsconfig.json
        if [[ -f jsconfig.strict.json ]]; then
            run_with_timeout "$RULES_TIMEOUT_SECS" "$tsc_bin" --noEmit -p jsconfig.strict.json
        fi
        return 0
    fi

    (
        set -euo pipefail
        tsc_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-tsc-XXXXXX")"
        std_log="${tsc_log_dir}/std.log"
        strict_log="${tsc_log_dir}/strict.log"
        std_pid=""
        strict_pid=""
        cleanup_tsc_parallel() {
            kill_process_tree "${std_pid:-}"
            kill_process_tree "${strict_pid:-}"
            if [[ -n "${tsc_log_dir:-}" && -d "$tsc_log_dir" ]]; then
                rm -rf "$tsc_log_dir"
            fi
        }
        trap cleanup_tsc_parallel EXIT
        trap 'trap - EXIT INT TERM; cleanup_tsc_parallel; exit 130' INT
        trap 'trap - EXIT INT TERM; cleanup_tsc_parallel; exit 143' TERM

        run_with_timeout "$RULES_TIMEOUT_SECS" "$tsc_bin" --noEmit -p jsconfig.json >"$std_log" 2>&1 &
        std_pid=$!
        run_with_timeout "$RULES_TIMEOUT_SECS" "$tsc_bin" --noEmit -p jsconfig.strict.json >"$strict_log" 2>&1 &
        strict_pid=$!

        std_rc=0
        strict_rc=0
        wait "$std_pid" || std_rc=$?
        std_pid=""
        wait "$strict_pid" || strict_rc=$?
        strict_pid=""

        if ((std_rc != 0)); then
            [[ -s "$std_log" ]] && cat "$std_log" >&2
        elif [[ -s "$std_log" ]]; then
            cat "$std_log"
        fi
        if ((strict_rc != 0)); then
            [[ -s "$strict_log" ]] && cat "$strict_log" >&2
        elif [[ -s "$strict_log" ]]; then
            cat "$strict_log"
        fi
        if ((std_rc != 0 || strict_rc != 0)); then
            exit 1
        fi
    )
}

run_frontend_e2e() {
    require_node
    local quiet_args=()
    [[ "$QUIET_MODE" == "true" ]] && quiet_args=(-q)
    run_with_timeout "$STEP_TIMEOUT_SECS" cargo build "${quiet_args[@]}" -p stratomicon-server --bin stratomicon-server
    run_with_timeout "$E2E_TIMEOUT_SECS" node scripts/run-frontend-e2e.mjs
}

STAMP_TOOLCHAIN_LOADED=false
STAMP_RUSTC_VER=""
STAMP_TSC_VER=""
STAMP_NODE_VER=""
load_stamp_toolchain_versions() {
    if [[ "$STAMP_TOOLCHAIN_LOADED" == "true" ]]; then
        return 0
    fi
    STAMP_TOOLCHAIN_LOADED=true
    if command -v rustc >/dev/null 2>&1; then
        STAMP_RUSTC_VER="$(rustc --version 2>/dev/null | tr -d '\r' | awk '{print $2}')"
    fi
    STAMP_RUSTC_VER="${STAMP_RUSTC_VER//:/_}"
    STAMP_RUSTC_VER="${STAMP_RUSTC_VER:-none}"

    ensure_tsc_resolved || true
    STAMP_TSC_VER="${RESOLVED_TSC_VERSION:-none}"
    STAMP_TSC_VER="${STAMP_TSC_VER//:/_}"
    STAMP_TSC_VER="${STAMP_TSC_VER:-none}"

    if command -v node >/dev/null 2>&1; then
        STAMP_NODE_VER="$(node --version 2>/dev/null | tr -d '\r' | head -n 1)"
    fi
    STAMP_NODE_VER="${STAMP_NODE_VER//:/_}"
    STAMP_NODE_VER="${STAMP_NODE_VER:-none}"
}

compute_workspace_stamp() {
    resolve_python_cmd
    local helper_script="${ROOT_DIR:-.}/scripts/_verify_helpers.py"
    if command -v cygpath >/dev/null 2>&1; then
        helper_script="$(cygpath -w "$helper_script" | tr -d '\r')"
    fi
    "${PYTHON_CMD[@]}" "$helper_script" workspace-stamp
}

check_verify_stamp() {
    local need_cross="$1"
    if [[ "$IF_DIRTY_MODE" != "true" || ! -f "$VERIFY_STAMP_FILE" ]]; then
        return 1
    fi
    if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        return 1
    fi
    local saved_line=""
    saved_line="$(tr -d '\r' < "$VERIFY_STAMP_FILE" | head -n 1)"
    if [[ ! "$saved_line" =~ ^v3:full=([01]):cross=([01]):tsc=([01]):app_nodef=([01]):wasm32=([01]):rustc=([^:]*):tsc_ver=([^:]*):node=([^:]*):([0-9a-f]{64})$ ]]; then
        return 1
    fi
    local saved_full="${BASH_REMATCH[1]}"
    local saved_cross="${BASH_REMATCH[2]}"
    local saved_tsc="${BASH_REMATCH[3]}"
    local saved_app_nodef="${BASH_REMATCH[4]}"
    local saved_wasm32="${BASH_REMATCH[5]}"
    local saved_rustc="${BASH_REMATCH[6]}"
    local saved_tsc_ver="${BASH_REMATCH[7]}"
    local saved_node="${BASH_REMATCH[8]}"
    local saved_hash="${BASH_REMATCH[9]}"

    if [[ "$FULL_MODE" == "true" && "$saved_full" != "1" ]]; then
        return 1
    fi
    if [[ "$need_cross" == "true" && "$saved_cross" != "1" ]]; then
        return 1
    fi
    if [[ "$REQUIRE_TSC" == "true" && "$saved_tsc" != "1" ]]; then
        return 1
    fi
    if [[ "$CHECK_APP_NO_DEFAULT_FEATURES" == "true" && "$saved_app_nodef" != "1" ]]; then
        return 1
    fi
    if [[ "$REQUIRE_WASM_TARGET" == "true" && "$saved_wasm32" != "1" ]]; then
        return 1
    fi

    load_stamp_toolchain_versions
    if [[ "$saved_rustc" != "$STAMP_RUSTC_VER" || "$saved_tsc_ver" != "$STAMP_TSC_VER" || "$saved_node" != "$STAMP_NODE_VER" ]]; then
        return 1
    fi

    local current_hash=""
    current_hash="$(compute_workspace_stamp 2>/dev/null || true)"
    if [[ -z "$current_hash" ]]; then
        return 1
    fi
    PRE_VERIFY_STAMP_HASH="$current_hash"
    if [[ "$saved_hash" == "$current_hash" ]]; then
        echo "Skipping full verify: working tree matches last verified stamp (v3 full=${saved_full} cross=${saved_cross} tsc=${saved_tsc} app_nodef=${saved_app_nodef} wasm32=${saved_wasm32} rustc=${saved_rustc} tsc_ver=${saved_tsc_ver} node=${saved_node} ${current_hash:0:12})."
        return 0
    fi
    return 1
}

write_verify_stamp() {
    local ran_cross="$1"
    if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        return 0
    fi
    if [[ -z "${PRE_VERIFY_STAMP_HASH:-}" ]]; then
        return 0
    fi
    local post_hash=""
    post_hash="$(compute_workspace_stamp 2>/dev/null || true)"
    if [[ -z "$post_hash" ]]; then
        return 0
    fi
    if [[ "$post_hash" != "$PRE_VERIFY_STAMP_HASH" ]]; then
        echo "NOTE: Working tree changed during verification; skipping ${VERIFY_STAMP_FILE} write." >&2
        rm -f "$VERIFY_STAMP_FILE"
        return 0
    fi

    local full_bit="0"
    local cross_bit="0"
    local tsc_bit="0"
    local app_nodef_bit="0"
    local wasm32_bit="0"
    [[ "${FULL_MODE:-false}" == "true" ]] && full_bit="1"
    [[ "$ran_cross" == "true" ]] && cross_bit="1"
    if [[ "${REQUIRE_TSC:-false}" == "true" ]] || (declare -F ensure_tsc_resolved >/dev/null 2>&1 && ensure_tsc_resolved); then
        tsc_bit="1"
    fi
    [[ "${CHECK_APP_NO_DEFAULT_FEATURES:-false}" == "true" ]] && app_nodef_bit="1"
    if ((${#PLUGIN_WASM_MANIFESTS[@]} == 0)) || (declare -F has_rust_target >/dev/null 2>&1 && has_rust_target "wasm32-unknown-unknown"); then
        wasm32_bit="1"
    fi

    if declare -F load_stamp_toolchain_versions >/dev/null 2>&1; then
        load_stamp_toolchain_versions
    fi
    local rustc_ver="${STAMP_RUSTC_VER:-}"
    if [[ -z "$rustc_ver" ]] && command -v rustc >/dev/null 2>&1; then
        rustc_ver="$(rustc --version 2>/dev/null | tr -d '\r' | awk '{print $2}')"
    fi
    rustc_ver="${rustc_ver//:/_}"
    rustc_ver="${rustc_ver:-none}"

    local tsc_ver="${STAMP_TSC_VER:-${RESOLVED_TSC_VERSION:-none}}"
    tsc_ver="${tsc_ver//:/_}"
    tsc_ver="${tsc_ver:-none}"

    local node_ver="${STAMP_NODE_VER:-}"
    if [[ -z "$node_ver" ]] && command -v node >/dev/null 2>&1; then
        node_ver="$(node --version 2>/dev/null | tr -d '\r' | head -n 1)"
    fi
    node_ver="${node_ver//:/_}"
    node_ver="${node_ver:-none}"

    local stamp_dir tmp_stamp
    stamp_dir="$(dirname "$VERIFY_STAMP_FILE")"
    mkdir -p "$stamp_dir"
    tmp_stamp="$(mktemp "${stamp_dir}/.verify-stamp-XXXXXX")"
    if ! printf 'v3:full=%s:cross=%s:tsc=%s:app_nodef=%s:wasm32=%s:rustc=%s:tsc_ver=%s:node=%s:%s\n' \
        "$full_bit" "$cross_bit" "$tsc_bit" "$app_nodef_bit" "$wasm32_bit" \
        "$rustc_ver" "$tsc_ver" "$node_ver" "$post_hash" > "$tmp_stamp" \
        || ! mv -f "$tmp_stamp" "$VERIFY_STAMP_FILE"; then
        rm -f "$tmp_stamp"
        return 1
    fi
}

run_scoped_wasm_checks() {
    local include_doc="$1"
    if ((${#PLUGIN_WASM_MANIFESTS[@]} == 0)); then
        return 0
    fi
    local quiet_args=()
    [[ "$QUIET_MODE" == "true" ]] && quiet_args=(-q)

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
        echo "[scope] Checking ${manifest} fmt, Clippy, and tests..."
        run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt --manifest-path "$manifest" -- --check
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --all-targets -- -D warnings
        if [[ "$has_wasm32" == "true" ]]; then
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --target wasm32-unknown-unknown -- -D warnings
        fi
        if [[ "$include_doc" == "true" ]]; then
            RUSTDOCFLAGS="-D warnings" run_with_timeout "$STEP_TIMEOUT_SECS" cargo doc "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --no-deps
        fi
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --no-fail-fast
    done
}

run_scoped_verification() {
    local start_sec=$SECONDS
    resolve_python_cmd
    if [[ ! -f scripts/impact-scope.py ]]; then
        echo "Missing scripts/impact-scope.py required for scoped verification." >&2
        return 1
    fi

    local scope_args=(--mode "$SCOPE_MODE")
    if [[ "$CHANGED_MODE" == "true" ]]; then
        scope_args+=(--changed)
    fi
    if [[ "$CROSS_MODE" == "true" ]]; then
        scope_args+=(--cross)
    fi
    if [[ -n "$SINCE_REF" ]]; then
        scope_args+=(--since "$SINCE_REF")
    fi
    if [[ "$STAGED_MODE" == "true" ]]; then
        scope_args+=(--staged)
    fi
    local item
    for item in "${SCOPED_CRATES[@]}"; do
        scope_args+=(--crate "$item")
    done
    for item in "${SCOPED_FRONTENDS[@]}"; do
        scope_args+=(--frontend "$item")
    done
    for item in "${SCOPED_PLUGINS[@]}"; do
        scope_args+=(--plugin "$item")
    done
    if ((${#SCOPED_PATHS[@]} > 0)); then
        scope_args+=(--paths "${SCOPED_PATHS[@]}")
    fi

    if [[ "$EXPLAIN_SCOPE" == "true" ]]; then
        run_with_timeout "$RULES_TIMEOUT_SECS" "${PYTHON_CMD[@]}" scripts/impact-scope.py "${scope_args[@]}" --format summary
        return $?
    fi

    if [[ "$PRINT_COMMANDS" == "true" ]]; then
        local cmd_out="" cmd_err="" cmd_rc=0
        local cmd_err_file
        cmd_err_file="$(mktemp "${TMPDIR:-/tmp}/stratomicon-print-cmds-XXXXXX")"
        cmd_out="$(run_with_timeout "$RULES_TIMEOUT_SECS" "${PYTHON_CMD[@]}" scripts/impact-scope.py "${scope_args[@]}" --format commands 2>"$cmd_err_file")" || cmd_rc=$?
        cmd_err="$(cat "$cmd_err_file" 2>/dev/null || true)"
        rm -f "$cmd_err_file"
        if ((cmd_rc == 0)); then
            [[ -n "$cmd_out" ]] && printf '%s\n' "$cmd_out"
            return 0
        fi
        if [[ "$cmd_err" == *"invalid choice: 'commands'"* ]]; then
            local helper_script="${ROOT_DIR:-.}/scripts/_verify_helpers.py"
            if command -v cygpath >/dev/null 2>&1; then
                helper_script="$(cygpath -w "$helper_script" | tr -d '\r')"
            fi
            run_with_timeout "$RULES_TIMEOUT_SECS" "${PYTHON_CMD[@]}" scripts/impact-scope.py "${scope_args[@]}" --format json \
                | "${PYTHON_CMD[@]}" "$helper_script" render-commands
            return $?
        fi
        [[ -n "$cmd_err" ]] && printf '%s\n' "$cmd_err" >&2
        return "$cmd_rc"
    fi

    local scope_records=""
    scope_records="$(run_with_timeout "$RULES_TIMEOUT_SECS" "${PYTHON_CMD[@]}" scripts/impact-scope.py "${scope_args[@]}" --format shell)"

    local check_full_rules=false
    local run_tsc=false
    local rust_wasm=false
    local changed_paths=()
    local rust_crates=()
    local transitive_crates=()
    local rustdoc_crates=()
    local no_default_crates=()
    local cross_clippy_crates=()
    local js_tests=()
    local script_tests=()
    local shell_checks=()
    local rule_paths=()
    local reasons=()
    local filter_crates=()
    local filter_values=()

    local key val extra
    while IFS=$'\t' read -r key val extra; do
        val="${val%$'\r'}"
        extra="${extra%$'\r'}"
        case "$key" in
            CHECK_FULL_RULES)    check_full_rules="$val" ;;
            RUN_TSC)             run_tsc="$val" ;;
            RUST_WASM)           rust_wasm="$val" ;;
            CHANGED_PATH)        changed_paths+=("$val") ;;
            RUST_CRATE)          rust_crates+=("$val") ;;
            TRANSITIVE_CRATE)    transitive_crates+=("$val") ;;
            RUSTDOC_CRATE)       rustdoc_crates+=("$val") ;;
            NO_DEFAULT_CRATE)    no_default_crates+=("$val") ;;
            CROSS_CLIPPY_CRATE)  cross_clippy_crates+=("$val") ;;
            JS_TEST)             js_tests+=("$val") ;;
            SCRIPT_TEST)         script_tests+=("$val") ;;
            SHELL_CHECK)         shell_checks+=("$val") ;;
            RULE_PATH)           rule_paths+=("$val") ;;
            REASON)              reasons+=("$val") ;;
            RUST_TEST_FILTER)
                filter_crates+=("$val")
                filter_values+=("$extra")
                ;;
        esac
    done <<<"$scope_records"

    if [[ "$CHANGED_MODE" == "true" ]] && ((${#changed_paths[@]} == 0 && ${#SCOPED_CRATES[@]} == 0 && ${#SCOPED_FRONTENDS[@]} == 0 && ${#SCOPED_PLUGINS[@]} == 0 && ${#SCOPED_PATHS[@]} == 0)); then
        if [[ "$STAGED_MODE" == "true" && -n "$SINCE_REF" ]]; then
            echo "No modified files detected since '${SINCE_REF}' or in staged index (--staged --since)."
        elif [[ "$STAGED_MODE" == "true" ]]; then
            echo "No staged changes detected (--staged)."
        elif [[ -n "$SINCE_REF" ]]; then
            echo "No modified files detected since '${SINCE_REF}' or in working tree (--changed --since)."
        else
            echo "No modified or untracked workspace files detected (--changed)."
        fi
        if [[ "$E2E_MODE" == "true" ]]; then
            echo "[scope] Running Chromium E2E smoke checks..."
            run_frontend_e2e
        fi
        write_summary_json "scoped" "passed" 0 "$((SECONDS - start_sec))"
        return 0
    fi

    echo "Scoped verification (mode=${SCOPE_MODE}, changed=${#changed_paths[@]} path(s)):"
    if ((${#rust_crates[@]} > 0)); then
        if ((${#transitive_crates[@]} > 0)); then
            echo "  crates:       ${rust_crates[*]} (transitive: ${transitive_crates[*]})"
        else
            echo "  crates:       ${rust_crates[*]}"
        fi
    fi
    ((${#rustdoc_crates[@]} > 0)) && echo "  rustdoc:      ${rustdoc_crates[*]}"
    ((${#cross_clippy_crates[@]} > 0)) && echo "  cross-clippy: ${cross_clippy_crates[*]}"
    [[ "$rust_wasm" == "true" ]] && echo "  pdf-wasm:     enabled"
    [[ "$run_tsc" == "true" ]] && echo "  tsc:          enabled"
    ((${#js_tests[@]} > 0)) && echo "  js-tests:     ${#js_tests[@]} file(s)"
    ((${#script_tests[@]} > 0)) && echo "  script-tests: ${script_tests[*]}"
    [[ "$check_full_rules" == "true" ]] && echo "  rules:        full"
    for item in "${reasons[@]}"; do
        echo "  reason:       ${item}"
    done

    local has_js_track=false
    local has_static_track=false
    if [[ "$check_full_rules" == "true" || "$run_tsc" == "true" ]] || ((${#rule_paths[@]} > 0 || ${#shell_checks[@]} > 0)); then
        has_static_track=true
    fi
    local has_script_track=false
    if ((${#script_tests[@]} > 0)); then
        has_script_track=true
    fi
    local has_frontend_track=false
    if ((${#js_tests[@]} > 0)); then
        has_frontend_track=true
    fi
    local has_js_track=false
    if [[ "$has_static_track" == "true" || "$has_script_track" == "true" || "$has_frontend_track" == "true" ]]; then
        has_js_track=true
    fi
    local has_workspace_rust_track=false
    if ((${#rust_crates[@]} > 0)); then
        has_workspace_rust_track=true
    fi
    local has_wasm_track=false
    if [[ "$rust_wasm" == "true" ]] && ((${#PLUGIN_WASM_MANIFESTS[@]} > 0)); then
        has_wasm_track=true
    fi
    local has_rust_track=false
    if [[ "$has_workspace_rust_track" == "true" || "$has_wasm_track" == "true" ]]; then
        has_rust_track=true
    fi

    # Pre-warm cached tool probes before forking parallel subshells.
    if [[ "$run_tsc" == "true" ]]; then
        ensure_tsc_resolved || true
    fi
    if [[ "$has_rust_track" == "true" ]]; then
        load_installed_rust_targets
    fi

    run_scoped_static_checks() {
        if [[ "$check_full_rules" == "true" ]]; then
            echo "[scope] Running full repository rules check..."
            run_python_rules_check
        elif ((${#rule_paths[@]} > 0)); then
            echo "[scope] Checking rules for ${#rule_paths[@]} path(s)..."
            run_python_rules_check --paths "${rule_paths[@]}"
        fi
        if ((${#shell_checks[@]} > 0)); then
            echo "[scope] Checking shell syntax (${#shell_checks[@]} script(s))..."
            run_shell_syntax_check "${shell_checks[@]}"
        fi
        if [[ "$run_tsc" == "true" ]]; then
            echo "[scope] Running static JS type check..."
            run_js_typecheck
        fi
    }

    run_scoped_script_tests() {
        if ((${#script_tests[@]} > 0)); then
            echo "[scope] Running ${#script_tests[@]} Python script test suite(s)..."
            run_python_script_tests "${script_tests[@]}"
        fi
    }

    run_scoped_frontend_tests() {
        if ((${#js_tests[@]} > 0)); then
            echo "[scope] Running ${#js_tests[@]} targeted frontend test suite(s)..."
            run_frontend_tests "${js_tests[@]}"
        fi
    }

    run_scoped_js_rules_track() {
        run_scoped_static_checks
        run_scoped_script_tests
        run_scoped_frontend_tests
    }

    run_scoped_workspace_rust_track() {
        check_pinned_rust_toolchain
        local quiet_args=()
        [[ "$QUIET_MODE" == "true" ]] && quiet_args=(-q)

        if ((${#rust_crates[@]} > 0)); then
            local pkg_args=()
            local crate
            for crate in "${rust_crates[@]}"; do
                pkg_args+=(-p "$crate")
            done
            echo "[scope] Checking Rust fmt and Clippy for: ${rust_crates[*]}..."
            run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt "${pkg_args[@]}" -- --check
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" "${pkg_args[@]}" --all-targets -- -D warnings

            for crate in "${no_default_crates[@]}"; do
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${quiet_args[@]}" -p "$crate" --no-default-features --all-targets -- -D warnings
            done

            if ((${#cross_clippy_crates[@]} > 0)); then
                run_scoped_cross_clippy_checks "${cross_clippy_crates[@]}"
            fi

            if ((${#rustdoc_crates[@]} > 0)); then
                local doc_args=()
                for crate in "${rustdoc_crates[@]}"; do
                    doc_args+=(-p "$crate")
                done
                echo "[scope] Checking Rust documentation for: ${rustdoc_crates[*]}..."
                RUSTDOCFLAGS="-D warnings" run_with_timeout "$STEP_TIMEOUT_SECS" cargo doc "${quiet_args[@]}" "${doc_args[@]}" --no-deps
            fi

            local full_test_pkg_args=()
            local filtered_crates_unique=()
            local crate_has_filter
            local idx
            for crate in "${rust_crates[@]}"; do
                crate_has_filter=false
                for ((idx = 0; idx < ${#filter_crates[@]}; idx++)); do
                    if [[ "${filter_crates[$idx]}" == "$crate" ]]; then
                        crate_has_filter=true
                        break
                    fi
                done
                if [[ "$crate_has_filter" == "false" ]]; then
                    full_test_pkg_args+=(-p "$crate")
                else
                    filtered_crates_unique+=("$crate")
                fi
            done

            if ((${#full_test_pkg_args[@]} > 0)); then
                echo "[scope] Running Rust tests (${full_test_pkg_args[*]})..."
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${quiet_args[@]}" "${full_test_pkg_args[@]}" --lib --tests --no-fail-fast
            fi

            # Batch per-crate filters into one cargo test invocation per target kind (--lib vs --test integration).
            local target_crate lib_filters int_filters
            for target_crate in "${filtered_crates_unique[@]}"; do
                lib_filters=()
                int_filters=()
                for ((idx = 0; idx < ${#filter_crates[@]}; idx++)); do
                    if [[ "${filter_crates[$idx]}" != "$target_crate" ]]; then
                        continue
                    fi
                    if [[ "${filter_values[$idx]}" == "wasm_runtime::" ]]; then
                        lib_filters+=("${filter_values[$idx]}")
                    else
                        int_filters+=("${filter_values[$idx]}")
                    fi
                done
                if ((${#lib_filters[@]} > 0)); then
                    echo "[scope] Running filtered Rust lib tests (-p ${target_crate}: ${lib_filters[*]})..."
                    run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${quiet_args[@]}" -p "$target_crate" --lib --no-fail-fast -- "${lib_filters[@]}"
                fi
                if ((${#int_filters[@]} > 0)); then
                    echo "[scope] Running filtered Rust integration tests (-p ${target_crate}: ${int_filters[*]})..."
                    run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${quiet_args[@]}" -p "$target_crate" --test integration --no-fail-fast -- "${int_filters[@]}"
                fi
            done
        fi
    }

    run_scoped_wasm_track() {
        check_pinned_rust_toolchain
        local wasm_doc=false
        [[ "$SCOPE_MODE" == "merge" ]] && wasm_doc=true
        run_scoped_wasm_checks "$wasm_doc"
    }

    run_single_rust_scoped_track() {
        local track_title="$1"
        local track_fn="$2"
        if [[ "$QUIET_MODE" != "true" ]]; then
            local raw_rc=0
            set +e
            (
                set -euo pipefail
                "$track_fn"
            )
            raw_rc=$?
            set -e
            return "$raw_rc"
        fi
        local single_log_dir
        single_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-scope-rust-XXXXXX")"
        local single_log="${single_log_dir}/rust.log"
        local single_rc=0
        set +e
        (
            set -euo pipefail
            "$track_fn"
        ) >"$single_log" 2>&1
        single_rc=$?
        set -e
        if ((single_rc != 0)); then
            echo "=== FAILED SCOPED ${track_title} TRACK (exit ${single_rc}) ===" >&2
            print_rust_failure_log "$single_log"
            rm -rf "$single_log_dir"
            return "$single_rc"
        fi
        print_rust_pass_log "$single_log" '^(\[scope\]|WARNING:|NOTE:)'
        rm -rf "$single_log_dir"
        return 0
    }

    local track_names=()
    local track_fns=()
    local track_kinds=()
    local track_hints=()
    local summary_rows=()

    scoped_hint_for() {
        local tname="$1"
        case "$tname" in
            Static|JS/Rules)
                if [[ "$check_full_rules" == "true" ]]; then
                    printf 'scripts/verify.sh --fast --serial --verbose\n'
                elif ((${#rule_paths[@]} > 0)); then
                    printf 'python3 -B scripts/check-rules.py --paths %s\n' "${rule_paths[*]}"
                else
                    printf 'tsc --noEmit -p jsconfig.json && tsc --noEmit -p jsconfig.strict.json\n'
                fi
                ;;
            Scripts)
                printf 'python3 -B scripts/_verify_helpers.py script-tests 4 0 %s\n' "${script_tests[*]}"
                ;;
            Frontend)
                if ((${#js_tests[@]} <= 4)); then
                    printf 'node --test --test-force-exit --test-timeout=60000 %s\n' "${js_tests[*]}"
                else
                    printf 'scripts/verify.sh --changed --verbose\n'
                fi
                ;;
            Rust)
                local crate_flags=""
                local c
                for c in "${rust_crates[@]}"; do
                    crate_flags+=" --crate ${c}"
                done
                printf 'scripts/verify.sh%s --verbose\n' "$crate_flags"
                ;;
            WASM)
                printf 'scripts/verify.sh --crate pdf-wasm --verbose\n'
                ;;
            *)
                printf 'scripts/verify.sh --changed --verbose\n'
                ;;
        esac
    }

    if [[ "$SERIAL_MODE" == "true" ]]; then
        local serial_names=()
        local serial_fns=()
        local serial_kinds=()
        if [[ "$has_static_track" == "true" ]]; then
            serial_names+=("Static"); serial_fns+=("run_scoped_static_checks"); serial_kinds+=("js")
        fi
        if [[ "$has_script_track" == "true" ]]; then
            serial_names+=("Scripts"); serial_fns+=("run_scoped_script_tests"); serial_kinds+=("js")
        fi
        if [[ "$has_frontend_track" == "true" ]]; then
            serial_names+=("Frontend"); serial_fns+=("run_scoped_frontend_tests"); serial_kinds+=("js")
        fi
        if [[ "$has_workspace_rust_track" == "true" ]]; then
            serial_names+=("Rust"); serial_fns+=("run_scoped_workspace_rust_track"); serial_kinds+=("rust")
        fi
        if [[ "$has_wasm_track" == "true" ]]; then
            serial_names+=("WASM"); serial_fns+=("run_scoped_wasm_track"); serial_kinds+=("rust")
        fi
        local s_idx
        for ((s_idx = 0; s_idx < ${#serial_names[@]}; s_idx++)); do
            local s_name="${serial_names[$s_idx]}"
            local s_fn="${serial_fns[$s_idx]}"
            local s_kind="${serial_kinds[$s_idx]}"
            local s_hint
            s_hint="$(scoped_hint_for "$s_name")"
            local s_t0=$SECONDS
            local s_rc=0
            if [[ "$s_kind" == "rust" ]]; then
                set +e
                run_single_rust_scoped_track "${s_name^^}" "$s_fn"
                s_rc=$?
                set -e
            else
                set +e
                (
                    set -euo pipefail
                    "$s_fn"
                )
                s_rc=$?
                set -e
            fi
            local s_elapsed=$((SECONDS - s_t0))
            if ((s_rc != 0)); then
                echo "Rerun targeted: ${s_hint}" >&2
                summary_rows+=("${s_name}"$'\t'"failed"$'\t'"${s_rc}"$'\t'"${s_elapsed}"$'\t'"${s_hint}")
                write_summary_json "scoped" "failed" "$s_rc" "$((SECONDS - start_sec))" "${summary_rows[@]}"
                return "$s_rc"
            fi
            summary_rows+=("${s_name}"$'\t'"passed"$'\t'"0"$'\t'"${s_elapsed}"$'\t'"")
        done
    else
        if [[ "$IS_WINDOWS_HOST" == "true" ]]; then
            if [[ "$has_js_track" == "true" ]]; then
                track_names+=("JS/Rules")
                track_fns+=("run_scoped_js_rules_track")
                track_kinds+=("js")
            fi
        else
            if [[ "$has_static_track" == "true" ]]; then
                track_names+=("Static")
                track_fns+=("run_scoped_static_checks")
                track_kinds+=("js")
            fi
            if [[ "$has_script_track" == "true" ]]; then
                track_names+=("Scripts")
                track_fns+=("run_scoped_script_tests")
                track_kinds+=("js")
            fi
            if [[ "$has_frontend_track" == "true" ]]; then
                track_names+=("Frontend")
                track_fns+=("run_scoped_frontend_tests")
                track_kinds+=("js")
            fi
        fi
        if [[ "$has_workspace_rust_track" == "true" ]]; then
            track_names+=("Rust")
            track_fns+=("run_scoped_workspace_rust_track")
            track_kinds+=("rust")
        fi
        if [[ "$has_wasm_track" == "true" ]]; then
            track_names+=("WASM")
            track_fns+=("run_scoped_wasm_track")
            track_kinds+=("rust")
        fi

        local track_index
        for ((track_index = 0; track_index < ${#track_names[@]}; track_index++)); do
            track_hints+=("$(scoped_hint_for "${track_names[$track_index]}")")
        done

        if ((${#track_names[@]} == 1)); then
            local single_t0=$SECONDS
            local single_rc=0
            if [[ "${track_kinds[0]}" == "rust" ]]; then
                local upper_name="${track_names[0]^^}"
                set +e
                run_single_rust_scoped_track "$upper_name" "${track_fns[0]}"
                single_rc=$?
                set -e
            else
                set +e
                (
                    set -euo pipefail
                    "${track_fns[0]}"
                )
                single_rc=$?
                set -e
            fi
            local single_elapsed=$((SECONDS - single_t0))
            if ((single_rc != 0)); then
                echo "Rerun targeted: ${track_hints[0]}" >&2
                summary_rows+=("${track_names[0]}"$'\t'"failed"$'\t'"${single_rc}"$'\t'"${single_elapsed}"$'\t'"${track_hints[0]}")
                write_summary_json "scoped" "failed" "$single_rc" "$((SECONDS - start_sec))" "${summary_rows[@]}"
                return "$single_rc"
            fi
            summary_rows+=("${track_names[0]}"$'\t'"passed"$'\t'"0"$'\t'"${single_elapsed}"$'\t'"")
        elif ((${#track_names[@]} >= 2)); then
            local scope_log_dir
            scope_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-scope-XXXXXX")"
            local scope_logs=()
            WAIT_PIDS=()
            WAIT_START_SECS=()
            cleanup_scoped_parallel() {
                local pid
                for pid in "${WAIT_PIDS[@]:-}"; do
                    [[ -n "$pid" ]] && kill_process_tree "$pid"
                done
                if [[ -n "${scope_log_dir:-}" && -d "$scope_log_dir" ]]; then
                    rm -rf "$scope_log_dir"
                fi
            }
            on_scoped_parallel_signal() {
                local exit_code="$1"
                trap - EXIT INT TERM
                cleanup_scoped_parallel
                exit "$exit_code"
            }
            trap cleanup_scoped_parallel EXIT
            trap 'on_scoped_parallel_signal 130' INT
            trap 'on_scoped_parallel_signal 143' TERM

            local log_path
            for ((track_index = 0; track_index < ${#track_names[@]}; track_index++)); do
                log_path="${scope_log_dir}/track_${track_index}.log"
                scope_logs+=("$log_path")
                WAIT_START_SECS+=("$SECONDS")
                (
                    set -euo pipefail
                    "${track_fns[$track_index]}"
                ) >"$log_path" 2>&1 &
                WAIT_PIDS+=("$!")
            done

            await_parallel_tracks

            local summary_parts=()
            for ((track_index = 0; track_index < ${#track_names[@]}; track_index++)); do
                local rc="${WAIT_RCS[$track_index]}"
                local st="${WAIT_STATUSES[$track_index]}"
                local dur="${WAIT_ELAPSED[$track_index]}"
                local name="${track_names[$track_index]}"
                local kind="${track_kinds[$track_index]}"
                local hint="${track_hints[$track_index]}"
                local track_log="${scope_logs[$track_index]}"
                summary_parts+=("${name} exit=${rc}")
                if [[ "$st" == "cancelled" ]]; then
                    echo "=== CANCELLED SCOPED ${name^^} TRACK (--fail-fast) ===" >&2
                    summary_rows+=("${name}"$'\t'"cancelled"$'\t'"${rc}"$'\t'"${dur}"$'\t'"")
                elif ((rc != 0)); then
                    echo "=== FAILED SCOPED ${name^^} TRACK (exit ${rc}) ===" >&2
                    if [[ "$kind" == "rust" ]]; then
                        print_rust_failure_log "$track_log"
                    elif [[ -f "$track_log" ]]; then
                        cat "$track_log" >&2
                    else
                        echo "(scoped ${name} log unavailable: ${track_log})" >&2
                    fi
                    echo "Rerun targeted: ${hint}" >&2
                    summary_rows+=("${name}"$'\t'"failed"$'\t'"${rc}"$'\t'"${dur}"$'\t'"${hint}")
                else
                    if [[ -f "$track_log" ]]; then
                        if [[ "$kind" == "rust" ]]; then
                            print_rust_pass_log "$track_log" '^(\[scope\]|WARNING:|NOTE:)'
                        else
                            cat "$track_log"
                        fi
                    fi
                    summary_rows+=("${name}"$'\t'"passed"$'\t'"0"$'\t'"${dur}"$'\t'"")
                fi
            done

            trap - EXIT INT TERM
            rm -rf "$scope_log_dir"
            if [[ "$WAIT_ANY_FAILED" == "true" ]]; then
                local joined_summary=""
                joined_summary="$(printf '%s, ' "${summary_parts[@]}")"
                joined_summary="${joined_summary%, }"
                write_summary_json "scoped" "failed" 1 "$((SECONDS - start_sec))" "${summary_rows[@]}"
                echo "Scoped verification failed in $((SECONDS - start_sec))s (${joined_summary})." >&2
                return 1
            fi
        fi
    fi

    if [[ "$E2E_MODE" == "true" ]]; then
        echo "[scope] Running Chromium E2E smoke checks..."
        run_frontend_e2e
    fi

    write_summary_json "scoped" "passed" 0 "$((SECONDS - start_sec))" "${summary_rows[@]}"
    echo "Scoped verification passed in $((SECONDS - start_sec))s."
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

print_rust_pass_log() {
    local log_file="$1"
    local keep_re="$2"
    if [[ ! -f "$log_file" ]]; then
        return 0
    fi
    if [[ "$QUIET_MODE" != "true" ]]; then
        cat "$log_file"
        return 0
    fi
    KEEP_RE="$keep_re" awk '
        /^test result: ok\./ {
            suites += 1
            for (i = 1; i < NF; i++) {
                if ($(i + 1) ~ /^passed;?$/) passed += $i + 0
                else if ($(i + 1) ~ /^failed;?$/) failed += $i + 0
                else if ($(i + 1) ~ /^ignored;?$/) ignored += $i + 0
                else if ($(i + 1) ~ /^filtered$/) filtered += $i + 0
            }
            next
        }
        $0 ~ ENVIRON["KEEP_RE"] { print }
        END {
            if (suites > 0) {
                printf "test result: ok. %d passed; %d failed; %d ignored; %d filtered out (%d suite(s))\n", passed, failed, ignored, filtered, suites
            }
        }
    ' "$log_file"
}

print_rust_failure_log() {
    local log_file="$1"
    if [[ ! -f "$log_file" ]]; then
        echo "(Rust track log unavailable: ${log_file})" >&2
        return 0
    fi
    if [[ "$QUIET_MODE" != "true" ]]; then
        cat "$log_file" >&2
        return 0
    fi
    resolve_python_cmd
    local helper_script="${ROOT_DIR:-.}/scripts/_verify_helpers.py"
    local log_arg="$log_file"
    if command -v cygpath >/dev/null 2>&1; then
        helper_script="$(cygpath -w "$helper_script" | tr -d '\r')"
        log_arg="$(cygpath -w "$log_arg" | tr -d '\r')"
    fi
    "${PYTHON_CMD[@]}" "$helper_script" rust-failure-log "$log_arg" >&2
}

default_rerun_hint_for_track() {
    local title="$1"
    case "$title" in
        Static|Static/Scripts|JS/Rules)
            printf 'scripts/verify.sh --fast --serial --verbose\n'
            ;;
        Scripts)
            printf 'python3 -B scripts/_verify_helpers.py script-tests 4 0\n'
            ;;
        Frontend)
            printf 'scripts/verify.sh --frontend all --verbose\n'
            ;;
        Rust)
            printf 'scripts/verify.sh --changed --verbose\n'
            ;;
        WASM)
            printf 'scripts/verify.sh --crate pdf-wasm --verbose\n'
            ;;
        *)
            printf 'scripts/verify.sh --verbose\n'
            ;;
    esac
}

write_summary_json() {
    if [[ -z "$SUMMARY_JSON_PATH" ]]; then
        return 0
    fi
    local mode="$1"
    local status="$2"
    local exit_code="$3"
    local elapsed_secs="$4"
    shift 4
    resolve_python_cmd || return 0
    local helper_script="${ROOT_DIR:-.}/scripts/_verify_helpers.py"
    local out_path="$SUMMARY_JSON_PATH"
    if command -v cygpath >/dev/null 2>&1; then
        helper_script="$(cygpath -w "$helper_script" | tr -d '\r')"
        out_path="$(cygpath -w "$out_path" | tr -d '\r')"
    fi
    local fail_fast_bit="0"
    [[ "$FAIL_FAST_MODE" == "true" ]] && fail_fast_bit="1"
    "${PYTHON_CMD[@]}" "$helper_script" write-summary \
        "$out_path" "$mode" "$status" "$exit_code" "$elapsed_secs" "$fail_fast_bit" "$MEMORY_CAP" "$@"
}

WAIT_PIDS=()
WAIT_START_SECS=()
WAIT_RCS=()
WAIT_STATUSES=()
WAIT_ELAPSED=()
WAIT_ANY_FAILED=false

await_parallel_tracks() {
    local count="${#WAIT_PIDS[@]}"
    local idx
    WAIT_RCS=()
    WAIT_STATUSES=()
    WAIT_ELAPSED=()
    WAIT_ANY_FAILED=false
    for ((idx = 0; idx < count; idx++)); do
        WAIT_RCS+=(0)
        WAIT_STATUSES+=("running")
        WAIT_ELAPSED+=(0)
    done

    if [[ "$FAIL_FAST_MODE" != "true" ]]; then
        for ((idx = 0; idx < count; idx++)); do
            local rc=0
            wait "${WAIT_PIDS[$idx]}" || rc=$?
            WAIT_PIDS[$idx]=""
            WAIT_RCS[$idx]="$rc"
            WAIT_ELAPSED[$idx]=$((SECONDS - WAIT_START_SECS[idx]))
            if ((rc != 0)); then
                WAIT_STATUSES[$idx]="failed"
                WAIT_ANY_FAILED=true
            else
                WAIT_STATUSES[$idx]="passed"
            fi
        done
        return 0
    fi

    local remaining="$count"
    local use_wait_np=false
    if ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1))); then
        use_wait_np=true
    fi

    while ((remaining > 0)); do
        local done_idx=-1
        local done_rc=0
        if [[ "$use_wait_np" == "true" ]]; then
            local live_pids=()
            for ((idx = 0; idx < count; idx++)); do
                [[ -n "${WAIT_PIDS[$idx]}" ]] && live_pids+=("${WAIT_PIDS[$idx]}")
            done
            ((${#live_pids[@]} == 0)) && break
            local done_pid=""
            wait -n -p done_pid "${live_pids[@]}" || done_rc=$?
            for ((idx = 0; idx < count; idx++)); do
                if [[ "${WAIT_PIDS[$idx]}" == "$done_pid" ]]; then
                    done_idx="$idx"
                    break
                fi
            done
        else
            for ((idx = 0; idx < count; idx++)); do
                if [[ -n "${WAIT_PIDS[$idx]}" ]] && ! kill -0 "${WAIT_PIDS[$idx]}" 2>/dev/null; then
                    wait "${WAIT_PIDS[$idx]}" || done_rc=$?
                    done_idx="$idx"
                    break
                fi
            done
            if ((done_idx < 0)); then
                sleep 0.05
                continue
            fi
        fi

        if ((done_idx < 0)); then
            break
        fi
        WAIT_PIDS[$done_idx]=""
        WAIT_RCS[$done_idx]="$done_rc"
        WAIT_ELAPSED[$done_idx]=$((SECONDS - WAIT_START_SECS[done_idx]))
        remaining=$((remaining - 1))
        if ((done_rc == 0)); then
            WAIT_STATUSES[$done_idx]="passed"
            continue
        fi

        WAIT_STATUSES[$done_idx]="failed"
        WAIT_ANY_FAILED=true
        for ((idx = 0; idx < count; idx++)); do
            if [[ -n "${WAIT_PIDS[$idx]}" ]]; then
                kill_process_tree "${WAIT_PIDS[$idx]}"
                WAIT_PIDS[$idx]=""
                WAIT_RCS[$idx]=143
                WAIT_STATUSES[$idx]="cancelled"
                WAIT_ELAPSED[$idx]=$((SECONDS - WAIT_START_SECS[idx]))
                remaining=$((remaining - 1))
            fi
        done
        break
    done
}

print_track_summary() {
    local title="$1"
    local rc="$2"
    local log_file="$3"
    local kind="${4:-js}"
    local status="${5:-}"
    local hint="${6:-}"
    if [[ "$status" == "cancelled" ]]; then
        echo "=== CANCELLED TRACK (--fail-fast): ${title} ===" >&2
        return 0
    fi
    if ((rc != 0)); then
        echo "=== FAILED TRACK: ${title} (exit ${rc}) ===" >&2
        if [[ "$kind" == "rust" ]]; then
            print_rust_failure_log "$log_file"
        elif [[ -f "$log_file" ]]; then
            cat "$log_file" >&2
        else
            echo "(track log unavailable: ${log_file})" >&2
        fi
        if [[ -z "$hint" ]]; then
            hint="$(default_rerun_hint_for_track "$title")"
        fi
        echo "Rerun targeted: ${hint}" >&2
        return 0
    fi
    if [[ ! -f "$log_file" ]]; then
        return 0
    fi
    if [[ "$QUIET_MODE" != "true" ]]; then
        cat "$log_file"
        return 0
    fi
    if [[ "$kind" == "rust" ]]; then
        print_rust_pass_log "$log_file" '^(\[(Rust|WASM|scope)|  -> OK|Track |WARNING:|NOTE:)'
        return 0
    fi
    grep -E '^(\[(JS/Rules|Static|Scripts|Frontend|Rust|WASM|Fast|scope)|  -> OK|Track |Rule check |Frontend tests |Python script tests |Ran [0-9]+ script test|WARNING:|NOTE:|Skipping static JS type check)' "$log_file" || true
}

run_fast_parallel() {
    resolve_python_cmd
    ensure_tsc_resolved || true

    local fast_log_dir
    fast_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-fast-XXXXXX")"
    local fast_names=()
    local fast_logs=()
    WAIT_PIDS=()
    WAIT_START_SECS=()

    cleanup_fast_parallel() {
        local pid
        for pid in "${WAIT_PIDS[@]:-}"; do
            [[ -n "$pid" ]] && kill_process_tree "$pid"
        done
        if [[ -n "${fast_log_dir:-}" && -d "$fast_log_dir" ]]; then
            rm -rf "$fast_log_dir"
        fi
    }
    on_fast_parallel_signal() {
        local exit_code="$1"
        trap - EXIT INT TERM
        cleanup_fast_parallel
        exit "$exit_code"
    }
    trap cleanup_fast_parallel EXIT
    trap 'on_fast_parallel_signal 130' INT
    trap 'on_fast_parallel_signal 143' TERM

    if [[ "$IS_WINDOWS_HOST" == "true" ]]; then
        echo "Running fast verification (parallel tracks: Static/Scripts + Frontend)..."
        fast_names=("Static/Scripts" "Frontend")
        fast_logs=("${fast_log_dir}/static.log" "${fast_log_dir}/frontend.log")
        WAIT_START_SECS+=("$SECONDS")
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 1/2] Repository rules, shell syntax, Rust fmt, tsc, and script tests..."
            run_python_rules_check
            run_shell_syntax_check
            run_rust_fmt_checks
            run_js_typecheck
            run_python_script_tests
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"${fast_logs[0]}" 2>&1 &
        WAIT_PIDS+=("$!")
        WAIT_START_SECS+=("$SECONDS")
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 2/2] Frontend test suites..."
            run_frontend_tests
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"${fast_logs[1]}" 2>&1 &
        WAIT_PIDS+=("$!")
    else
        echo "Running fast verification (parallel tracks: Static + Scripts + Frontend)..."
        fast_names=("Static" "Scripts" "Frontend")
        fast_logs=("${fast_log_dir}/static.log" "${fast_log_dir}/scripts.log" "${fast_log_dir}/frontend.log")
        WAIT_START_SECS+=("$SECONDS")
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 1/3] Repository rules, shell syntax, Rust fmt, and static JS type check..."
            run_python_rules_check
            run_shell_syntax_check
            run_rust_fmt_checks
            run_js_typecheck
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"${fast_logs[0]}" 2>&1 &
        WAIT_PIDS+=("$!")
        WAIT_START_SECS+=("$SECONDS")
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 2/3] Python script tests..."
            run_python_script_tests
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"${fast_logs[1]}" 2>&1 &
        WAIT_PIDS+=("$!")
        WAIT_START_SECS+=("$SECONDS")
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 3/3] Frontend test suites..."
            run_frontend_tests
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"${fast_logs[2]}" 2>&1 &
        WAIT_PIDS+=("$!")
    fi

    await_parallel_tracks

    local summary_rows=()
    local summary_parts=()
    local idx
    for ((idx = 0; idx < ${#fast_names[@]}; idx++)); do
        local name="${fast_names[$idx]}"
        local rc="${WAIT_RCS[$idx]}"
        local st="${WAIT_STATUSES[$idx]}"
        local dur="${WAIT_ELAPSED[$idx]}"
        local hint=""
        if [[ "$st" == "failed" ]]; then
            hint="$(default_rerun_hint_for_track "$name")"
        fi
        print_track_summary "$name" "$rc" "${fast_logs[$idx]}" "js" "$st" "$hint"
        summary_parts+=("${name} exit=${rc}")
        summary_rows+=("${name}"$'\t'"${st}"$'\t'"${rc}"$'\t'"${dur}"$'\t'"${hint}")
    done

    trap - EXIT INT TERM
    rm -rf "$fast_log_dir"
    if [[ "$WAIT_ANY_FAILED" == "true" ]]; then
        local joined_summary=""
        joined_summary="$(printf '%s, ' "${summary_parts[@]}")"
        joined_summary="${joined_summary%, }"
        write_summary_json "fast" "failed" 1 "$((SECONDS - TOTAL_START))" "${summary_rows[@]}"
        echo "Fast verification failed in $((SECONDS - TOTAL_START))s (${joined_summary})." >&2
        return 1
    fi
    write_summary_json "fast" "passed" 0 "$((SECONDS - TOTAL_START))" "${summary_rows[@]}"
    echo "Fast verification passed in $((SECONDS - TOTAL_START))s."
}

discover_plugin_wasm_manifests

if [[ "$HAS_SCOPED_TARGETS" == "true" ]]; then
    run_scoped_verification
    exit 0
fi

if [[ "$FAST_MODE" == "true" ]]; then
    if [[ "$SERIAL_MODE" == "true" ]]; then
        TOTAL_STEPS=4
        run_step "Checking repository rules, hygiene, and shell syntax" run_rules_and_shell_checks
        run_step "Checking Rust formatting" run_rust_fmt_checks
        run_step "Running frontend tests" run_frontend_tests
        run_step "Running static JS type check" run_js_typecheck
        write_summary_json "fast" "passed" 0 "$((SECONDS - TOTAL_START))"
        echo "Fast verification passed in $((SECONDS - TOTAL_START))s."
    else
        run_fast_parallel
    fi
    exit 0
fi

# Pre-warm cached probes in parent shell before evaluating stamps or spawning tracks.
resolve_python_cmd
load_installed_rust_targets
ensure_tsc_resolved || true
load_stamp_toolchain_versions

SHOULD_RUN_CROSS=false
if [[ "$CROSS_MODE" == "true" ]]; then
    SHOULD_RUN_CROSS=true
elif [[ "${CI:-}" != "true" && "${CI:-}" != "1" ]]; then
    if OPPOSITE_TARGET="$(opposite_desktop_rust_target 2>/dev/null)" && has_rust_target "$OPPOSITE_TARGET"; then
        if [[ "$FULL_MODE" == "true" ]] || has_rust_changes_in_git; then
            SHOULD_RUN_CROSS=true
        fi
    fi
fi

VERIFY_MODE_NAME="full"
[[ "$PUSH_MODE" == "true" ]] && VERIFY_MODE_NAME="push"

if check_verify_stamp "$SHOULD_RUN_CROSS"; then
    if [[ "$E2E_MODE" == "true" ]]; then
        run_frontend_e2e
    fi
    write_summary_json "$VERIFY_MODE_NAME" "skipped" 0 "$((SECONDS - TOTAL_START))"
    exit 0
fi

if [[ -z "$PRE_VERIFY_STAMP_HASH" ]] && command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    PRE_VERIFY_STAMP_HASH="$(compute_workspace_stamp 2>/dev/null || true)"
fi

if [[ "$SERIAL_MODE" == "true" ]]; then
    TOTAL_STEPS=7
    [[ "$SHOULD_RUN_CROSS" == "true" ]] && TOTAL_STEPS=$((TOTAL_STEPS + 1))
    [[ "$E2E_MODE" == "true" ]] && TOTAL_STEPS=$((TOTAL_STEPS + 1))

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
    if [[ "$E2E_MODE" == "true" ]]; then
        run_step "Running headless Chromium E2E smoke checks" run_frontend_e2e
    fi

    write_verify_stamp "$SHOULD_RUN_CROSS"
    write_summary_json "$VERIFY_MODE_NAME" "passed" 0 "$((SECONDS - TOTAL_START))"
    echo "All verification gates passed in $((SECONDS - TOTAL_START))s."
    exit 0
fi

run_full_static_track() {
    local t0=$SECONDS
    local s=$SECONDS
    echo "[Static 1/3] Repository rules and hygiene..."
    run_python_rules_check
    echo "  -> OK ($((SECONDS - s))s)"

    echo "[Static 2/3] Shell syntax..."
    s=$SECONDS
    run_shell_syntax_check
    echo "  -> OK ($((SECONDS - s))s)"

    echo "[Static 3/3] Static JS type check (standard + strict)..."
    s=$SECONDS
    run_js_typecheck
    echo "  -> OK ($((SECONDS - s))s)"
    echo "Track Static passed in $((SECONDS - t0))s."
}

run_full_scripts_track() {
    local t0=$SECONDS
    echo "[Scripts 1/1] Python script tests..."
    local s=$SECONDS
    run_python_script_tests
    echo "  -> OK ($((SECONDS - s))s)"
    echo "Track Scripts passed in $((SECONDS - t0))s."
}

run_full_frontend_track() {
    local t0=$SECONDS
    echo "[Frontend 1/1] Frontend test suites..."
    local s=$SECONDS
    run_frontend_tests
    echo "  -> OK ($((SECONDS - s))s)"
    echo "Track Frontend passed in $((SECONDS - t0))s."
}

run_full_js_rules_track() {
    local t0=$SECONDS
    echo "[JS/Rules 1/3] Repository rules, hygiene, and shell syntax..."
    local s=$SECONDS
    run_rules_and_shell_checks
    echo "  -> OK ($((SECONDS - s))s)"

    echo "[JS/Rules 2/3] Static JS type check (standard + strict)..."
    s=$SECONDS
    run_js_typecheck
    echo "  -> OK ($((SECONDS - s))s)"

    echo "[JS/Rules 3/3] Frontend test suites..."
    s=$SECONDS
    run_frontend_tests
    echo "  -> OK ($((SECONDS - s))s)"
    echo "Track JS/Rules passed in $((SECONDS - t0))s."
}

run_full_rust_track() {
    local t0=$SECONDS
    local rust_total=4
    [[ "$SHOULD_RUN_CROSS" == "true" ]] && rust_total=5
    local step=0
    local s=0

    step=$((step + 1))
    echo "[Rust ${step}/${rust_total}] Rust formatting..."
    s=$SECONDS
    run_rust_fmt_checks
    echo "  -> OK ($((SECONDS - s))s)"

    step=$((step + 1))
    if [[ "${SKIP_WASM_IN_WORKSPACE_STEPS:-false}" == "true" ]]; then
        echo "[Rust ${step}/${rust_total}] Clippy across workspace and feature sets..."
    else
        echo "[Rust ${step}/${rust_total}] Clippy across workspace, feature sets, and plugin WASM..."
    fi
    s=$SECONDS
    run_clippy_checks
    echo "  -> OK ($((SECONDS - s))s)"

    if [[ "$SHOULD_RUN_CROSS" == "true" ]]; then
        step=$((step + 1))
        echo "[Rust ${step}/${rust_total}] Cross-target Clippy checks..."
        s=$SECONDS
        run_cross_clippy_checks
        echo "  -> OK ($((SECONDS - s))s)"
    fi

    step=$((step + 1))
    echo "[Rust ${step}/${rust_total}] Rust documentation..."
    s=$SECONDS
    run_rustdoc_checks
    echo "  -> OK ($((SECONDS - s))s)"

    step=$((step + 1))
    if [[ "${SKIP_WASM_IN_WORKSPACE_STEPS:-false}" == "true" ]]; then
        echo "[Rust ${step}/${rust_total}] Rust workspace tests..."
    else
        echo "[Rust ${step}/${rust_total}] Rust workspace and plugin WASM tests..."
    fi
    s=$SECONDS
    run_rust_tests
    echo "  -> OK ($((SECONDS - s))s)"
    echo "Track Rust passed in $((SECONDS - t0))s."
}

run_full_wasm_track() {
    local t0=$SECONDS
    echo "[WASM 1/1] Plugin WASM fmt, Clippy, docs, and tests..."
    local s=$SECONDS
    check_pinned_rust_toolchain
    run_scoped_wasm_checks true
    echo "  -> OK ($((SECONDS - s))s)"
    echo "Track WASM passed in $((SECONDS - t0))s."
}

# Parallel final verification: run independent Static/Scripts/Frontend (POSIX) or JS/Rules (Windows)
# concurrently with workspace Rust and isolated plugin WASM tracks.
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-verify-XXXXXX")"
FULL_TRACK_NAMES=()
FULL_TRACK_FNS=()
FULL_TRACK_KINDS=()
FULL_TRACK_LOGS=()
WAIT_PIDS=()
WAIT_START_SECS=()
HAS_CONCURRENT_WASM=false
if ((${#PLUGIN_WASM_MANIFESTS[@]} > 0)); then
    HAS_CONCURRENT_WASM=true
fi

if [[ "$IS_WINDOWS_HOST" == "true" ]]; then
    FULL_TRACK_NAMES+=("JS/Rules")
    FULL_TRACK_FNS+=("run_full_js_rules_track")
    FULL_TRACK_KINDS+=("js")
else
    FULL_TRACK_NAMES+=("Static" "Scripts" "Frontend")
    FULL_TRACK_FNS+=("run_full_static_track" "run_full_scripts_track" "run_full_frontend_track")
    FULL_TRACK_KINDS+=("js" "js" "js")
fi
FULL_TRACK_NAMES+=("Rust")
FULL_TRACK_FNS+=("run_full_rust_track")
FULL_TRACK_KINDS+=("rust")
if [[ "$HAS_CONCURRENT_WASM" == "true" ]]; then
    FULL_TRACK_NAMES+=("WASM")
    FULL_TRACK_FNS+=("run_full_wasm_track")
    FULL_TRACK_KINDS+=("rust")
fi

cleanup_parallel_verify() {
    local pid
    for pid in "${WAIT_PIDS[@]:-}"; do
        [[ -n "$pid" ]] && kill_process_tree "$pid"
    done
    if [[ -n "${LOG_DIR:-}" && -d "$LOG_DIR" ]]; then
        rm -rf "$LOG_DIR"
    fi
}
on_parallel_verify_signal() {
    local exit_code="$1"
    trap - EXIT INT TERM
    cleanup_parallel_verify
    exit "$exit_code"
}
trap cleanup_parallel_verify EXIT
trap 'on_parallel_verify_signal 130' INT
trap 'on_parallel_verify_signal 143' TERM

TRACK_BANNER="$(printf '%s + ' "${FULL_TRACK_NAMES[@]}")"
TRACK_BANNER="${TRACK_BANNER% + }"
echo "Running full verification (parallel tracks: ${TRACK_BANNER})..."

for ((TRACK_INDEX = 0; TRACK_INDEX < ${#FULL_TRACK_NAMES[@]}; TRACK_INDEX++)); do
    TRACK_LOG="${LOG_DIR}/track_${TRACK_INDEX}.log"
    FULL_TRACK_LOGS+=("$TRACK_LOG")
    WAIT_START_SECS+=("$SECONDS")
    (
        set -euo pipefail
        if [[ "${FULL_TRACK_NAMES[$TRACK_INDEX]}" == "Rust" && "$HAS_CONCURRENT_WASM" == "true" ]]; then
            SKIP_WASM_IN_WORKSPACE_STEPS=true
        fi
        "${FULL_TRACK_FNS[$TRACK_INDEX]}"
    ) >"$TRACK_LOG" 2>&1 &
    WAIT_PIDS+=("$!")
done

await_parallel_tracks

FULL_SUMMARY_PARTS=()
FULL_SUMMARY_ROWS=()
for ((TRACK_INDEX = 0; TRACK_INDEX < ${#FULL_TRACK_NAMES[@]}; TRACK_INDEX++)); do
    TRACK_NAME="${FULL_TRACK_NAMES[$TRACK_INDEX]}"
    TRACK_RC="${WAIT_RCS[$TRACK_INDEX]}"
    TRACK_STATUS="${WAIT_STATUSES[$TRACK_INDEX]}"
    TRACK_DUR="${WAIT_ELAPSED[$TRACK_INDEX]}"
    TRACK_HINT=""
    if [[ "$TRACK_STATUS" == "failed" ]]; then
        TRACK_HINT="$(default_rerun_hint_for_track "$TRACK_NAME")"
    fi
    print_track_summary \
        "$TRACK_NAME" \
        "$TRACK_RC" \
        "${FULL_TRACK_LOGS[$TRACK_INDEX]}" \
        "${FULL_TRACK_KINDS[$TRACK_INDEX]}" \
        "$TRACK_STATUS" \
        "$TRACK_HINT"
    FULL_SUMMARY_PARTS+=("${TRACK_NAME} exit=${TRACK_RC}")
    FULL_SUMMARY_ROWS+=("${TRACK_NAME}"$'\t'"${TRACK_STATUS}"$'\t'"${TRACK_RC}"$'\t'"${TRACK_DUR}"$'\t'"${TRACK_HINT}")
done

trap - EXIT INT TERM
if [[ -n "${LOG_DIR:-}" && -d "$LOG_DIR" ]]; then
    rm -rf "$LOG_DIR"
fi
LOG_DIR=""

if [[ "$WAIT_ANY_FAILED" == "true" ]]; then
    FAILED_SUMMARY="$(printf '%s, ' "${FULL_SUMMARY_PARTS[@]}")"
    FAILED_SUMMARY="${FAILED_SUMMARY%, }"
    write_summary_json "$VERIFY_MODE_NAME" "failed" 1 "$((SECONDS - TOTAL_START))" "${FULL_SUMMARY_ROWS[@]}"
    echo "Verification failed in $((SECONDS - TOTAL_START))s (${FAILED_SUMMARY})." >&2
    exit 1
fi

if [[ "$E2E_MODE" == "true" ]]; then
    echo "[E2E] Running headless Chromium E2E smoke checks..."
    e2e_start=$SECONDS
    run_frontend_e2e
    echo "  -> OK ($((SECONDS - e2e_start))s)"
fi

write_verify_stamp "$SHOULD_RUN_CROSS"
write_summary_json "$VERIFY_MODE_NAME" "passed" 0 "$((SECONDS - TOTAL_START))" "${FULL_SUMMARY_ROWS[@]}"
echo "All verification gates passed in $((SECONDS - TOTAL_START))s."
