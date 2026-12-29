#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

set -euo pipefail

# Unified verification gate runner for Stratomicon.
# Supports fast inner-loop scoped modes (--changed, --crate, --frontend, --plugin, --fast)
# and a parallelized, timeout-guarded full final gate (default / --full / --e2e).
# Run `scripts/verify.sh --help` for all options.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAST_MODE=false
FULL_MODE=false
REQUIRE_TSC=true
ALLOW_MISSING_TSC=false
REQUIRE_WASM_TARGET=false
CHECK_APP_NO_DEFAULT_FEATURES=false
CROSS_MODE=false
CHANGED_MODE=false
SINCE_REF=""
E2E_MODE=false
SERIAL_MODE=false
IF_DIRTY_MODE=false
SCOPED_CRATES=()
SCOPED_FRONTENDS=()
SCOPED_PLUGINS=()

DEFAULT_STEP_TIMEOUT_SECS=300
DEFAULT_RULES_TIMEOUT_SECS=60
DEFAULT_SCRIPT_TESTS_TIMEOUT_SECS=120
DEFAULT_FRONTEND_SUITE_TIMEOUT_SECS=120
case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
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
WASM_TARGET_DIR="${STRATOMICON_WASM_TARGET_DIR:-${CARGO_TARGET_DIR:-build/wasm}}"

print_usage() {
    cat <<'EOF'
Usage: scripts/verify.sh [options]

Full & Inner-Loop Modes:
  (default)             Run complete workspace verification (Rust + JS/Rules in parallel).
  --fast                Run fast inner-loop checks (JS/rules/fmt/frontend/tsc, no Rust build).
  --full                Run all gates plus strict tsc/wasm32 enforcement, rustdoc, doctests,
                        and stratomicon-app --no-default-features Clippy.
  --changed             Auto-detect modified files via git and test only affected crates/modules/plugins.
  --since <ref>         Include committed branch changes (<ref>...HEAD) with --changed (implies --changed).
  --crate <name>        Verify one Rust crate (e.g. library, ruleset, plugin, core, protocol,
                        server, app, pdf-wasm, or full stratomicon-* name). Repeatable.
  --frontend <layer>    Verify one frontend layer (stratomicon-ui, transport, shared, declarative,
                        tiling, plugin-host, views, shell, root, all). Repeatable.
  --plugin <id>         Verify one Core plugin (app-docs, app-gallery, app-graph, app-images,
                        app-log, app-pdf, app-sync, app-table). Repeatable.

Modifiers:
  --e2e                 Also run headless Chromium CDP E2E smoke suite (scripts/run-frontend-e2e.mjs).
  --cross               Require cross-OS --all-targets Clippy checks.
  --require-tsc         Fail when an active tsc binary is unavailable (default).
  --allow-missing-tsc   Allow skipping static JS type check when tsc is unavailable (non-CI/non-full only).
  --serial              Run Rust and JS/Rules tracks sequentially instead of in parallel.
  --if-dirty            Skip full verification when working tree matches build/.verify-stamp.
  -h, --help            Show this help text and exit.

Environment:
  CI=true|1                                   Strict tsc/wasm32 + app --no-default-features Clippy.
  STRATOMICON_NODE_TEST_CONCURRENCY=N         Max parallel Node test workers (default: auto 4..12).
  STRATOMICON_NODE_TEST_TIMEOUT_MS=MS         Per-test Node timeout in ms (default: 60000).
  STRATOMICON_SCRIPT_TEST_WORKERS=N           Max parallel Python script test workers (default: auto 2..4).
  STRATOMICON_STEP_TIMEOUT_SECS=S             Per-step Cargo timeout in seconds (default: 300; 900 on Windows/CI).
  STRATOMICON_FRONTEND_SUITE_TIMEOUT_SECS=S   Frontend test suite timeout in seconds (default: 120; 240 on Windows/CI).
  STRATOMICON_RULES_TIMEOUT_SECS=S            Rule/tsc check timeout in seconds (default: 60; 120 on Windows/CI).
  STRATOMICON_SCRIPT_TESTS_TIMEOUT_SECS=S     Python script test suite timeout in seconds (default: 120; 420 on Windows/CI).
  STRATOMICON_E2E_TIMEOUT_SECS=S              Chromium E2E timeout in seconds (default: 90).
EOF
}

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
        --since)
            shift
            if (($# == 0)); then
                echo "Missing value for --since." >&2
                exit 2
            fi
            CHANGED_MODE=true
            SINCE_REF="$1"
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
            if (($# == 0)); then
                echo "Missing value for --crate." >&2
                exit 2
            fi
            SCOPED_CRATES+=("$1")
            ;;
        --frontend)
            shift
            if (($# == 0)); then
                echo "Missing value for --frontend." >&2
                exit 2
            fi
            SCOPED_FRONTENDS+=("$1")
            ;;
        --plugin)
            shift
            if (($# == 0)); then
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

HAS_SCOPED_TARGETS=false
if [[ "$CHANGED_MODE" == "true" ]] || ((${#SCOPED_CRATES[@]} > 0)) || ((${#SCOPED_FRONTENDS[@]} > 0)) || ((${#SCOPED_PLUGINS[@]} > 0)); then
    HAS_SCOPED_TARGETS=true
fi

if [[ "$FAST_MODE" == "true" && ( "$FULL_MODE" == "true" || "$CROSS_MODE" == "true" || "$HAS_SCOPED_TARGETS" == "true" ) ]]; then
    echo "Cannot combine --fast with --full, --cross, or scoped flags." >&2
    exit 2
fi

if [[ "$HAS_SCOPED_TARGETS" == "true" && ( "$FULL_MODE" == "true" || "$IF_DIRTY_MODE" == "true" ) ]]; then
    echo "Cannot combine scoped flags (--changed/--crate/--frontend/--plugin) with --full or --if-dirty." >&2
    exit 2
fi

if [[ "$ALLOW_MISSING_TSC" == "true" && ( "$FULL_MODE" == "true" || "${CI:-}" == "true" || "${CI:-}" == "1" ) ]]; then
    echo "Cannot combine --allow-missing-tsc with --full or CI." >&2
    exit 2
fi

TIMEOUT_BIN=""
if command -v timeout >/dev/null 2>&1; then
    TIMEOUT_BIN="timeout"
elif command -v gtimeout >/dev/null 2>&1; then
    TIMEOUT_BIN="gtimeout"
fi

run_with_timeout() {
    local seconds="$1"
    shift
    if [[ "${STRATOMICON_DISABLE_TIMEOUT:-0}" == "1" || -z "$TIMEOUT_BIN" ]]; then
        "$@"
        return $?
    fi
    "$TIMEOUT_BIN" --kill-after=10s "$seconds" "$@"
}

PYTHON_CMD=()
resolve_python_cmd() {
    if ((${#PYTHON_CMD[@]} > 0)); then
        return 0
    fi
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            if command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
                PYTHON_CMD=(python)
                return 0
            fi
            ;;
    esac
    if command -v python3 >/dev/null 2>&1 && python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(python3)
    elif command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(python)
    elif command -v py >/dev/null 2>&1 && py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(py -3)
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

default_node_concurrency() {
    local cores=4
    if command -v nproc >/dev/null 2>&1; then
        cores="$(nproc 2>/dev/null | tr -d '\r' || echo 4)"
    elif [[ -n "${NUMBER_OF_PROCESSORS:-}" ]]; then
        cores="$(printf '%s' "$NUMBER_OF_PROCESSORS" | tr -d '\r')"
    fi
    if [[ ! "$cores" =~ ^[1-9][0-9]*$ ]]; then
        cores=4
    fi
    local target=$((cores / 2))
    if ((target < 4)); then
        target=4
    elif ((target > 12)); then
        target=12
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
    local cores=4
    if command -v nproc >/dev/null 2>&1; then
        cores="$(nproc 2>/dev/null | tr -d '\r' || echo 4)"
    elif [[ -n "${NUMBER_OF_PROCESSORS:-}" ]]; then
        cores="$(printf '%s' "$NUMBER_OF_PROCESSORS" | tr -d '\r')"
    fi
    if [[ ! "$cores" =~ ^[1-9][0-9]*$ ]]; then
        cores=4
    fi
    local target=$((cores / 2))
    if ((target < 2)); then
        target=2
    elif ((target > 4)); then
        target=4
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
    local bash_for_tests=""
    bash_for_tests="$(resolve_bash_for_child_env)"
    local runner_code
    runner_code='
import concurrent.futures, os, pathlib, signal, subprocess, sys, threading, time, unittest

sys.dont_write_bytecode = True
workers = max(1, int(sys.argv[1]))
start_dir = pathlib.Path("tests/scripts")
suite = unittest.defaultTestLoader.discover(str(start_dir), pattern="test_*.py")

test_ids = []
has_load_error = False

def collect_ids(node):
    global has_load_error
    if isinstance(node, unittest.TestSuite):
        for child in node:
            collect_ids(child)
        return
    if type(node).__name__ == "_FailedTest":
        has_load_error = True
    test_ids.append(node.id())

collect_ids(suite)
if not test_ids:
    sys.stderr.write("No script tests found under tests/scripts.\n")
    raise SystemExit(1)

if has_load_error or workers == 1 or len(test_ids) <= 1:
    result = unittest.TextTestRunner(verbosity=1).run(suite)
    raise SystemExit(0 if result.wasSuccessful() else 1)

shard_count = min(workers, len(test_ids))
shards = [[] for _ in range(shard_count)]
for index, test_id in enumerate(test_ids):
    shards[index % shard_count].append(test_id)

active_lock = threading.Lock()
active_procs = set()

def terminate_active():
    with active_lock:
        snapshot = list(active_procs)
    for proc in snapshot:
        try:
            proc.terminate()
        except OSError:
            pass

def on_signal(signum, _frame):
    terminate_active()
    raise SystemExit(128 + signum)

for sig_name in ("SIGINT", "SIGTERM"):
    sig = getattr(signal, sig_name, None)
    if sig is not None:
        signal.signal(sig, on_signal)

def run_shard(shard_ids):
    env = os.environ.copy()
    existing_pythonpath = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        f"{start_dir.resolve()}{os.pathsep}{existing_pythonpath}"
        if existing_pythonpath
        else str(start_dir.resolve())
    )
    proc = subprocess.Popen(
        [sys.executable, "-m", "unittest", *shard_ids],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )
    with active_lock:
        active_procs.add(proc)
    try:
        output, _ = proc.communicate()
        return proc.returncode, output
    finally:
        with active_lock:
            active_procs.discard(proc)

started = time.monotonic()
failures = []
try:
    with concurrent.futures.ThreadPoolExecutor(max_workers=shard_count) as pool:
        for returncode, output in pool.map(run_shard, shards):
            if returncode != 0:
                failures.append(output)
finally:
    terminate_active()

elapsed = time.monotonic() - started
if failures:
    for output in failures:
        sys.stderr.write(output)
    raise SystemExit(1)
print(f"Ran {len(test_ids)} script test(s) across {shard_count} worker(s) in {elapsed:.2f}s.")
'
    if [[ -n "$bash_for_tests" ]]; then
        STRATOMICON_BASH="$bash_for_tests" run_with_timeout "$SCRIPT_TESTS_TIMEOUT_SECS" "${PYTHON_CMD[@]}" -c "$runner_code" "$workers"
    else
        run_with_timeout "$SCRIPT_TESTS_TIMEOUT_SECS" "${PYTHON_CMD[@]}" -c "$runner_code" "$workers"
    fi
}

run_python_rules_check() {
    resolve_python_cmd
    run_with_timeout "$RULES_TIMEOUT_SECS" "${PYTHON_CMD[@]}" scripts/check-rules.py "$@"
    if (($# == 0)); then
        run_python_script_tests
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
        "${BASH:-bash}" -n "$script_path"
    done
}

run_rules_and_shell_checks() {
    run_python_rules_check
    run_shell_syntax_check
}

run_rust_fmt_checks() {
    check_pinned_rust_toolchain
    run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt --all -- --check
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt --manifest-path "$manifest" -- --check
    done
}

run_clippy_checks() {
    run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy --workspace --all-targets -- -D warnings
    run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy -p stratomicon-plugin --no-default-features --all-targets -- -D warnings
    if [[ "$CHECK_APP_NO_DEFAULT_FEATURES" == "true" ]]; then
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy -p stratomicon-app --no-default-features --all-targets -- -D warnings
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
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --all-targets -- -D warnings
        if [[ "$has_wasm32" == "true" ]]; then
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --target wasm32-unknown-unknown -- -D warnings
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
    local changed
    changed="$(git status --porcelain 2>/dev/null | awk '{print $NF}')"
    if [[ -z "$changed" ]]; then
        return 1
    fi
    printf '%s\n' "$changed" | grep -Eq '(^Cargo\.toml$|^rust-toolchain\.toml$|\.rs$|/Cargo\.toml$)'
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
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy --workspace --all-targets --target "$target" -- -D warnings
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy -p stratomicon-app --no-default-features --all-targets --target "$target" -- -D warnings
            elif command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy \
                    -p stratomicon-library \
                    -p stratomicon-ruleset \
                    -p stratomicon-plugin \
                    -p stratomicon-core \
                    -p stratomicon-protocol \
                    -p stratomicon-server \
                    --all-targets \
                    --target "$target" \
                    -- -D warnings
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                echo "NOTE: Skipping stratomicon-app ${target} check (x86_64-w64-mingw32-windres/llvm-rc not installed)." >&2
            else
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy \
                    -p stratomicon-library \
                    -p stratomicon-ruleset \
                    -p stratomicon-plugin \
                    --all-targets \
                    --target "$target" \
                    -- -D warnings
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
                echo "NOTE: Skipping stratomicon-core/protocol/server/app ${target} check (x86_64-w64-mingw32-gcc not installed)." >&2
            fi
            ;;
        MINGW*|MSYS*|CYGWIN*)
            local target="x86_64-unknown-linux-gnu"
            if ! has_rust_target "$target"; then
                echo "Cross target ${target} is not installed. Install with: rustup target add ${target}" >&2
                return 1
            fi
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy \
                -p stratomicon-library \
                -p stratomicon-ruleset \
                -p stratomicon-plugin \
                --all-targets \
                --target "$target" \
                -- -D warnings
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
            ;;
        *)
            echo "Cross-target Clippy is not configured for host OS: ${host_os}" >&2
            return 1
            ;;
    esac
}

run_rustdoc_checks() {
    RUSTDOCFLAGS="-D warnings" run_with_timeout "$STEP_TIMEOUT_SECS" cargo doc --workspace --no-deps
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        RUSTDOCFLAGS="-D warnings" run_with_timeout "$STEP_TIMEOUT_SECS" cargo doc --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --no-deps
    done
}

run_rust_tests() {
    run_with_timeout "$STEP_TIMEOUT_SECS" cargo test --workspace --lib --tests --no-fail-fast
    if [[ "$FULL_MODE" == "true" ]]; then
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo test --workspace --doc --no-fail-fast
    fi
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo test --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --no-fail-fast
    done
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
    run_with_timeout "$FRONTEND_SUITE_TIMEOUT_SECS" node --test --test-force-exit --test-concurrency="$concurrency" --test-timeout="$timeout_ms" "${test_files[@]}"
}

read_pinned_typescript_version() {
    if [[ ! -f .github/workflows/ci.yml ]]; then
        return 0
    fi
    sed -n 's/.*npm[[:space:]]\{1,\}install[[:space:]]\{1,\}-g[[:space:]]\{1,\}typescript@\([0-9][0-9A-Za-z._-]*\).*/\1/p' .github/workflows/ci.yml | head -n 1 | tr -d '\r'
}

check_pinned_typescript_version() {
    local tsc_bin="$1"
    local expected_version
    expected_version="$(read_pinned_typescript_version)"
    if [[ -z "$expected_version" ]]; then
        return 0
    fi
    local actual_version
    actual_version="$("$tsc_bin" --version | tr -d '\r' | awk '{print $NF}')"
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

resolve_tsc_binary() {
    if command -v tsc >/dev/null 2>&1 && tsc --version >/dev/null 2>&1; then
        printf '%s\n' "tsc"
        return 0
    fi
    if command -v tsc.cmd >/dev/null 2>&1 && tsc.cmd --version >/dev/null 2>&1; then
        printf '%s\n' "tsc.cmd"
        return 0
    fi
    return 1
}

run_js_typecheck() {
    if [[ ! -f jsconfig.json ]]; then
        echo "Skipping static JS type check (jsconfig.json not found)."
        return 0
    fi
    local tsc_bin=""
    tsc_bin="$(resolve_tsc_binary || true)"
    if [[ -z "$tsc_bin" ]]; then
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
    check_pinned_typescript_version "$tsc_bin"
    run_with_timeout "$RULES_TIMEOUT_SECS" "$tsc_bin" --noEmit -p jsconfig.json
    if [[ -f jsconfig.strict.json ]]; then
        run_with_timeout "$RULES_TIMEOUT_SECS" "$tsc_bin" --noEmit -p jsconfig.strict.json
    fi
}

run_frontend_e2e() {
    require_node
    run_with_timeout "$STEP_TIMEOUT_SECS" cargo build -p stratomicon-server --bin stratomicon-server
    run_with_timeout "$E2E_TIMEOUT_SECS" node scripts/run-frontend-e2e.mjs
}

normalize_crate_name() {
    case "$1" in
        library|stratomicon-library) echo "stratomicon-library" ;;
        ruleset|stratomicon-ruleset) echo "stratomicon-ruleset" ;;
        plugin|stratomicon-plugin) echo "stratomicon-plugin" ;;
        core|stratomicon-core) echo "stratomicon-core" ;;
        protocol|stratomicon-protocol) echo "stratomicon-protocol" ;;
        server|stratomicon-server) echo "stratomicon-server" ;;
        app|stratomicon-app) echo "stratomicon-app" ;;
        pdf-wasm|wasm) echo "pdf-wasm" ;;
        *)
            echo "Unknown crate scope: $1" >&2
            return 2
            ;;
    esac
}

tests_for_frontend_layer() {
    case "$1" in
        stratomicon-ui)
            printf '%s\n' \
                tests/frontend/stratomicon_ui.test.mjs \
                tests/frontend/styles.test.mjs \
                tests/frontend/app_sync.test.mjs
            ;;
        transport)
            printf '%s\n' \
                tests/frontend/transport.test.mjs \
                tests/frontend/api_contract.test.mjs \
                tests/frontend/query_transport.test.mjs \
                tests/frontend/app_occ_revisions.test.mjs \
                tests/frontend/pagination_lazy_ui.test.mjs \
                tests/frontend/thumbnails.test.mjs
            ;;
        shared)
            printf '%s\n' \
                tests/frontend/clipboard_model.test.mjs \
                tests/frontend/shell_clipboard.test.mjs \
                tests/frontend/shell_i18n_and_a11y.test.mjs \
                tests/frontend/host_api_extensions.test.mjs \
                tests/frontend/tile_workspace_store.test.mjs \
                tests/frontend/window_data_transfer.test.mjs \
                tests/frontend/mock_dom.test.mjs
            ;;
        declarative)
            printf '%s\n' tests/frontend/declarative_views.test.mjs
            ;;
        tiling)
            printf '%s\n' \
                tests/frontend/tile_bsp_tree.test.mjs \
                tests/frontend/tile_layout_solver.test.mjs \
                tests/frontend/tile_responsive_policy.test.mjs \
                tests/frontend/tile_workspace_store.test.mjs \
                tests/frontend/tile_shell_integration.test.mjs \
                tests/frontend/window_data_transfer.test.mjs
            ;;
        plugin-host)
            printf '%s\n' \
                tests/frontend/plugin_iframe_sandbox.test.mjs \
                tests/frontend/sandbox_clipboard.test.mjs \
                tests/frontend/sandbox_modules_and_nom_parity.test.mjs \
                tests/frontend/plugin_permissions.test.mjs \
                tests/frontend/nom_plugin_views.test.mjs \
                tests/frontend/plugins_and_files.test.mjs \
                tests/frontend/host_api_extensions.test.mjs \
                tests/frontend/shell_plugin_lifecycle.test.mjs \
                tests/frontend/window_data_transfer.test.mjs \
                tests/frontend/thumbnails.test.mjs \
                tests/frontend/styles.test.mjs
            ;;
        views)
            printf '%s\n' \
                tests/frontend/shell_vaults_and_files.test.mjs \
                tests/frontend/shell_overlays.test.mjs \
                tests/frontend/shell_i18n_and_a11y.test.mjs \
                tests/frontend/plugins_and_files.test.mjs \
                tests/frontend/tile_workspace_store.test.mjs \
                tests/frontend/vault_exclusions.test.mjs \
                tests/frontend/thumbnails.test.mjs
            ;;
        shell|root|styles)
            printf '%s\n' \
                tests/frontend/shell_framework.test.mjs \
                tests/frontend/shell_overlays.test.mjs \
                tests/frontend/shell_plugins.test.mjs \
                tests/frontend/shell_plugin_lifecycle.test.mjs \
                tests/frontend/shell_reactive_events.test.mjs \
                tests/frontend/shell_vaults_and_files.test.mjs \
                tests/frontend/shell_clipboard.test.mjs \
                tests/frontend/clipboard_broker.test.mjs \
                tests/frontend/shell_i18n_and_a11y.test.mjs \
                tests/frontend/frontend_0_10_integration.test.mjs \
                tests/frontend/tile_shell_integration.test.mjs \
                tests/frontend/window_data_transfer.test.mjs \
                tests/frontend/workspace_session_state.test.mjs \
                tests/frontend/vault_exclusions.test.mjs \
                tests/frontend/thumbnails.test.mjs \
                tests/frontend/styles.test.mjs
            ;;
        all)
            shopt -s nullglob
            printf '%s\n' tests/frontend/*.test.mjs
            shopt -u nullglob
            ;;
        *)
            echo "Unknown frontend layer: $1" >&2
            return 2
            ;;
    esac
}

tests_for_core_plugin() {
    case "$1" in
        app-docs)
            printf '%s\n' \
                tests/frontend/app_display_edit_modes.test.mjs \
                tests/frontend/app_docs_bookmarks_tags.test.mjs \
                tests/frontend/app_docs_clipboard.test.mjs \
                tests/frontend/app_docs_finalization.test.mjs \
                tests/frontend/app_entity_aliases.test.mjs \
                tests/frontend/app_inline_editing.test.mjs \
                tests/frontend/app_occ_revisions.test.mjs \
                tests/frontend/app_stub_templates.test.mjs \
                tests/frontend/app_workspace_blocks.test.mjs \
                tests/frontend/app_workspace_navigation.test.mjs \
                tests/frontend/block_drag.test.mjs \
                tests/frontend/block_insert_picker.test.mjs \
                tests/frontend/bookmarks_model.test.mjs \
                tests/frontend/document_split_sync.test.mjs \
                tests/frontend/document_state_machine.test.mjs \
                tests/frontend/editor_model.test.mjs \
                tests/frontend/file_tree_drag.test.mjs \
                tests/frontend/hover_preview.test.mjs \
                tests/frontend/incremental_catalog.test.mjs \
                tests/frontend/pagination_lazy_ui.test.mjs \
                tests/frontend/raw_editor.test.mjs \
                tests/frontend/raw_editor_editing.test.mjs \
                tests/frontend/sandbox_modules_and_nom_parity.test.mjs \
                tests/frontend/schema_and_components.test.mjs \
                tests/frontend/tags_model.test.mjs \
                tests/frontend/template_ux.test.mjs \
                tests/frontend/vault_exclusions.test.mjs \
                tests/frontend/wiki_authoring_aids.test.mjs \
                tests/frontend/window_data_transfer.test.mjs \
                tests/frontend/workspace_model.test.mjs
            ;;
        app-gallery)
            printf '%s\n' tests/frontend/app_gallery.test.mjs
            ;;
        app-graph)
            printf '%s\n' \
                tests/frontend/app_graph_model.test.mjs \
                tests/frontend/app_graph_ui.test.mjs
            ;;
        app-images)
            printf '%s\n' tests/frontend/app_images.test.mjs
            ;;
        app-log)
            printf '%s\n' \
                tests/frontend/app_log.test.mjs \
                tests/frontend/tile_shell_integration.test.mjs \
                tests/frontend/workspace_session_state.test.mjs
            ;;
        app-sync)
            printf '%s\n' \
                tests/frontend/app_sync.test.mjs \
                tests/frontend/conflict_resolution_ui.test.mjs \
                tests/frontend/app_docs_finalization.test.mjs
            ;;
        app-pdf)
            printf '%s\n' \
                tests/frontend/app_pdf.test.mjs \
                tests/frontend/plugins_and_files.test.mjs
            ;;
        app-table)
            printf '%s\n' \
                tests/frontend/app_table_model.test.mjs \
                tests/frontend/app_table_ui.test.mjs
            ;;
        *)
            echo "Unknown Core plugin: $1" >&2
            return 2
            ;;
    esac
}

compute_workspace_stamp() {
    resolve_python_cmd
    "${PYTHON_CMD[@]}" - <<'PY'
import hashlib, pathlib, subprocess

def git_out(*args: str) -> bytes:
    proc = subprocess.run(["git", *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    return proc.stdout if proc.returncode == 0 else b""

h = hashlib.sha256()
h.update(b"head:")
h.update(git_out("rev-parse", "HEAD"))
h.update(b"\nstatus:")
status = git_out("-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall")
h.update(status)
h.update(b"\ndiff:")
h.update(git_out("diff", "HEAD"))
for line in status.decode("utf-8", errors="replace").splitlines():
    if line.startswith("?? "):
        rel = line[3:].strip()
        p = pathlib.Path(rel)
        if p.is_file():
            h.update(b"\nuntracked:")
            h.update(rel.encode("utf-8"))
            h.update(b"\0")
            h.update(p.read_bytes())
print(h.hexdigest())
PY
}

check_verify_stamp() {
    if [[ "$IF_DIRTY_MODE" != "true" || ! -f "$VERIFY_STAMP_FILE" ]]; then
        return 1
    fi
    if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        return 1
    fi
    local saved_line saved_mode saved_rest saved_tsc saved_hash current_hash
    saved_line="$(tr -d '\r' < "$VERIFY_STAMP_FILE" | head -n 1)"
    saved_mode="${saved_line%%:*}"
    saved_rest="${saved_line#*:}"
    if [[ "$saved_rest" == *:* ]]; then
        saved_tsc="${saved_rest%%:*}"
        saved_hash="${saved_rest#*:}"
    else
        saved_tsc="tsc_opt"
        saved_hash="$saved_rest"
    fi
    if [[ -z "$saved_hash" ]]; then
        return 1
    fi
    if [[ "$FULL_MODE" == "true" && "$saved_mode" != "full" ]]; then
        return 1
    fi
    if [[ "$CROSS_MODE" == "true" && "$saved_mode" != "full" && "$saved_mode" != "cross" ]]; then
        return 1
    fi
    if [[ "$REQUIRE_TSC" == "true" && "$saved_tsc" != "tsc_req" ]]; then
        return 1
    fi
    current_hash="$(compute_workspace_stamp)"
    if [[ "$saved_hash" == "$current_hash" ]]; then
        echo "Skipping full verify: working tree matches last verified stamp (${saved_mode}:${saved_tsc}:${current_hash:0:12})."
        return 0
    fi
    return 1
}

write_verify_stamp() {
    if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        return 0
    fi
    local mode="default"
    if [[ "$FULL_MODE" == "true" ]]; then
        mode="full"
    elif [[ "$CROSS_MODE" == "true" ]]; then
        mode="cross"
    fi
    local tsc_tag="tsc_opt"
    if [[ "$REQUIRE_TSC" == "true" ]] || resolve_tsc_binary >/dev/null 2>&1; then
        tsc_tag="tsc_req"
    fi
    local current_hash
    current_hash="$(compute_workspace_stamp)"
    mkdir -p "$(dirname "$VERIFY_STAMP_FILE")"
    printf '%s:%s:%s\n' "$mode" "$tsc_tag" "$current_hash" > "$VERIFY_STAMP_FILE"
}

run_scoped_verification() {
    local start_sec=$SECONDS
    local crates=()
    local frontends=()
    local plugins=()
    local extra_js_tests=()
    local check_scripts=false
    local check_docs=false
    local check_contracts=false
    local rule_paths=()

    local item
    for item in "${SCOPED_CRATES[@]}"; do
        crates+=("$(normalize_crate_name "$item")")
    done
    for item in "${SCOPED_FRONTENDS[@]}"; do
        frontends+=("$item")
    done
    for item in "${SCOPED_PLUGINS[@]}"; do
        plugins+=("$item")
    done

    if [[ "$CHANGED_MODE" == "true" ]]; then
        if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
            echo "--changed requires a git repository." >&2
            return 2
        fi
        local changed_files=()
        local line file_path
        if [[ -n "$SINCE_REF" ]]; then
            if ! git rev-parse --verify "${SINCE_REF}^{commit}" >/dev/null 2>&1; then
                echo "Invalid --since ref: ${SINCE_REF}" >&2
                return 2
            fi
            while IFS= read -r file_path; do
                file_path="${file_path%$'\r'}"
                [[ -z "$file_path" ]] && continue
                changed_files+=("$file_path")
            done < <(git diff --name-only "${SINCE_REF}...HEAD" 2>/dev/null)
        fi
        while IFS= read -r line; do
            line="${line%$'\r'}"
            [[ -z "$line" ]] && continue
            file_path="${line:3}"
            file_path="${file_path##* -> }"
            file_path="${file_path%\"}"
            file_path="${file_path#\"}"
            changed_files+=("$file_path")
        done < <(git -c core.quotepath=false status --porcelain=v1 -uall 2>/dev/null)

        if ((${#changed_files[@]} > 0)); then
            local deduped_changed=()
            mapfile -t deduped_changed < <(printf '%s\n' "${changed_files[@]}" | sort -u)
            changed_files=("${deduped_changed[@]}")
        fi

        if ((${#changed_files[@]} == 0)); then
            if [[ -n "$SINCE_REF" ]]; then
                echo "No modified files detected since '${SINCE_REF}' or in working tree (--changed --since)."
            else
                echo "No modified or untracked workspace files detected (--changed)."
            fi
            return 0
        fi

        for file_path in "${changed_files[@]}"; do
            case "$file_path" in
                Cargo.toml|rust-toolchain.toml)
                    crates+=(stratomicon-library stratomicon-ruleset stratomicon-plugin stratomicon-core stratomicon-protocol stratomicon-server stratomicon-app)
                    ;;
                crates/*/*)
                    local crate_dir="${file_path#crates/}"
                    crate_dir="${crate_dir%%/*}"
                    crates+=("$crate_dir")
                    ;;
                platforms/android/*)
                    crates+=(stratomicon-app)
                    rule_paths+=("$file_path")
                    ;;
                plugins/core/app-pdf/wasm/*)
                    crates+=(pdf-wasm)
                    plugins+=(app-pdf)
                    ;;
                plugins/core/*/plugin.nom|plugins/core/*/rulesets/*|plugins/core/*/assets/starter/*|plugins/core/*/views/*)
                    local plugin_id="${file_path#plugins/core/}"
                    plugin_id="${plugin_id%%/*}"
                    plugins+=("$plugin_id")
                    crates+=(stratomicon-plugin stratomicon-core stratomicon-server)
                    ;;
                plugins/core/*/*)
                    local plugin_id="${file_path#plugins/core/}"
                    plugin_id="${plugin_id%%/*}"
                    plugins+=("$plugin_id")
                    ;;
                plugins/examples/*/*)
                    extra_js_tests+=(tests/frontend/plugin_iframe_sandbox.test.mjs tests/frontend/declarative_views.test.mjs)
                    rule_paths+=("$file_path")
                    ;;
                frontend/app.js|frontend/index.html|jsconfig.strict.json|jsconfig.json)
                    frontends+=(root)
                    ;;
                types/frontend/*)
                    frontends+=(transport shell)
                    ;;
                frontend/*/*)
                    local fe_layer="${file_path#frontend/}"
                    fe_layer="${fe_layer%%/*}"
                    frontends+=("$fe_layer")
                    ;;
                tests/frontend/helpers/*)
                    frontends+=(all)
                    ;;
                tests/frontend/*.test.mjs)
                    extra_js_tests+=("$file_path")
                    rule_paths+=("$file_path")
                    ;;
                scripts/*|tests/scripts/*)
                    check_scripts=true
                    rule_paths+=("$file_path")
                    ;;
                docs/contracts/*)
                    check_contracts=true
                    rule_paths+=("$file_path")
                    ;;
                docs/*|AGENTS.md|README.md|CHANGELOG.md|stratomicon.code-workspace)
                    check_docs=true
                    rule_paths+=("$file_path")
                    ;;
                *)
                    rule_paths+=("$file_path")
                    ;;
            esac
        done
    fi

    # Deduplicate target lists.
    local unique_crates=() unique_frontends=() unique_plugins=()
    if ((${#crates[@]} > 0)); then
        mapfile -t unique_crates < <(printf '%s\n' "${crates[@]}" | sort -u)
    fi
    if ((${#frontends[@]} > 0)); then
        mapfile -t unique_frontends < <(printf '%s\n' "${frontends[@]}" | sort -u)
    fi
    if ((${#plugins[@]} > 0)); then
        mapfile -t unique_plugins < <(printf '%s\n' "${plugins[@]}" | sort -u)
    fi

    echo "Scoped verification:"
    ((${#unique_crates[@]} > 0)) && echo "  crates:   ${unique_crates[*]}"
    ((${#unique_frontends[@]} > 0)) && echo "  frontend: ${unique_frontends[*]}"
    ((${#unique_plugins[@]} > 0)) && echo "  plugins:  ${unique_plugins[*]}"
    ((${#extra_js_tests[@]} > 0)) && echo "  js-tests: ${#extra_js_tests[@]} file(s)"
    [[ "$check_scripts" == "true" ]] && echo "  scripts:  enabled"
    [[ "$check_docs" == "true" ]] && echo "  docs:     enabled"
    [[ "$check_contracts" == "true" ]] && echo "  contracts: enabled"

    # 1. Scoped rule & hygiene checks.
    for item in "${unique_crates[@]}"; do
        if [[ "$item" == "pdf-wasm" ]]; then
            rule_paths+=("plugins/core/app-pdf/wasm")
        else
            rule_paths+=("crates/${item}")
        fi
    done
    for item in "${unique_frontends[@]}"; do
        case "$item" in
            all) rule_paths+=("frontend") ;;
            root) rule_paths+=("frontend/app.js" "frontend/index.html") ;;
            *) rule_paths+=("frontend/${item}") ;;
        esac
    done
    for item in "${unique_plugins[@]}"; do
        rule_paths+=("plugins/core/${item}")
    done

    if [[ "$check_contracts" == "true" || "$check_docs" == "true" ]]; then
        echo "[scope] Running full repository rules check (docs/contracts touched)..."
        run_python_rules_check
    elif ((${#rule_paths[@]} > 0)); then
        local unique_paths=() existing_paths=()
        mapfile -t unique_paths < <(printf '%s\n' "${rule_paths[@]}" | sort -u)
        for item in "${unique_paths[@]}"; do
            [[ -e "$item" ]] && existing_paths+=("$item")
        done
        if ((${#existing_paths[@]} > 0)); then
            echo "[scope] Checking rules for ${#existing_paths[@]} path(s)..."
            run_python_rules_check --paths "${existing_paths[@]}"
        fi
    fi

    if [[ "$check_scripts" == "true" ]]; then
        echo "[scope] Running shell syntax and Python script unit tests..."
        run_shell_syntax_check
        run_python_script_tests
    fi

    # 2. Scoped Rust crate checks.
    if ((${#unique_crates[@]} > 0)); then
        check_pinned_rust_toolchain
        local run_wasm=false
        local ws_crates=()
        for item in "${unique_crates[@]}"; do
            if [[ "$item" == "pdf-wasm" ]]; then
                run_wasm=true
            else
                ws_crates+=("$item")
            fi
        done
        if ((${#ws_crates[@]} > 0)); then
            local pkg_args=()
            for item in "${ws_crates[@]}"; do
                pkg_args+=(-p "$item")
            done
            echo "[scope] Checking Rust fmt, Clippy, and tests for: ${ws_crates[*]}..."
            run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt "${pkg_args[@]}" -- --check
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy "${pkg_args[@]}" --all-targets -- -D warnings
            for item in "${ws_crates[@]}"; do
                if [[ "$item" == "stratomicon-plugin" ]]; then
                    run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy -p stratomicon-plugin --no-default-features --all-targets -- -D warnings
                fi
            done
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${pkg_args[@]}" --lib --tests --no-fail-fast
        fi
        if [[ "$run_wasm" == "true" && -f plugins/core/app-pdf/wasm/Cargo.toml ]]; then
            echo "[scope] Checking app-pdf/wasm fmt, Clippy, and tests..."
            run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt --manifest-path plugins/core/app-pdf/wasm/Cargo.toml -- --check
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --target-dir "$WASM_TARGET_DIR" --all-targets -- -D warnings
            if has_rust_target "wasm32-unknown-unknown"; then
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --target-dir "$WASM_TARGET_DIR" --target wasm32-unknown-unknown -- -D warnings
            fi
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo test --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --target-dir "$WASM_TARGET_DIR" --no-fail-fast
        fi
    fi

    # 3. Scoped frontend & plugin JS checks.
    local collected_js_tests=()
    for item in "${unique_frontends[@]}"; do
        while IFS= read -r test_file; do
            [[ -f "$test_file" ]] && collected_js_tests+=("$test_file")
        done < <(tests_for_frontend_layer "$item")
    done
    for item in "${unique_plugins[@]}"; do
        while IFS= read -r test_file; do
            [[ -f "$test_file" ]] && collected_js_tests+=("$test_file")
        done < <(tests_for_core_plugin "$item")
        if [[ "$item" == "app-pdf" && -f plugins/core/app-pdf/wasm/Cargo.toml ]] && ! printf '%s\n' "${unique_crates[@]:-}" | grep -Fxq "pdf-wasm"; then
            echo "[scope] Checking app-pdf/wasm fmt, Clippy, and tests..."
            run_with_timeout "$RULES_TIMEOUT_SECS" cargo fmt --manifest-path plugins/core/app-pdf/wasm/Cargo.toml -- --check
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --target-dir "$WASM_TARGET_DIR" --all-targets -- -D warnings
            if has_rust_target "wasm32-unknown-unknown"; then
                run_with_timeout "$STEP_TIMEOUT_SECS" cargo clippy --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --target-dir "$WASM_TARGET_DIR" --target wasm32-unknown-unknown -- -D warnings
            fi
            run_with_timeout "$STEP_TIMEOUT_SECS" cargo test --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --target-dir "$WASM_TARGET_DIR" --no-fail-fast
        fi
    done
    for item in "${extra_js_tests[@]}"; do
        [[ -f "$item" ]] && collected_js_tests+=("$item")
    done

    if ((${#unique_frontends[@]} > 0 || ${#unique_plugins[@]} > 0 || ${#collected_js_tests[@]} > 0)); then
        echo "[scope] Running static JS type check..."
        run_js_typecheck
    fi
    if ((${#collected_js_tests[@]} > 0)); then
        local unique_js_tests=()
        mapfile -t unique_js_tests < <(printf '%s\n' "${collected_js_tests[@]}" | sort -u)
        echo "[scope] Running ${#unique_js_tests[@]} targeted frontend test suite(s)..."
        run_frontend_tests "${unique_js_tests[@]}"
    fi

    if [[ "$E2E_MODE" == "true" ]]; then
        echo "[scope] Running Chromium E2E smoke checks..."
        run_frontend_e2e
    fi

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

discover_plugin_wasm_manifests

if [[ "$HAS_SCOPED_TARGETS" == "true" ]]; then
    run_scoped_verification
    exit 0
fi

if [[ "$FAST_MODE" == "true" ]]; then
    TOTAL_STEPS=4
    run_step "Checking repository rules, hygiene, and shell syntax" run_rules_and_shell_checks
    run_step "Checking Rust formatting" run_rust_fmt_checks
    run_step "Running frontend tests" run_frontend_tests
    run_step "Running static JS type check" run_js_typecheck
    echo "Fast verification passed in $((SECONDS - TOTAL_START))s."
    exit 0
fi

if check_verify_stamp; then
    if [[ "$E2E_MODE" == "true" ]]; then
        run_frontend_e2e
    fi
    exit 0
fi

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

    write_verify_stamp
    echo "All verification gates passed in $((SECONDS - TOTAL_START))s."
    exit 0
fi

# Parallel final verification: run JS/Rules track concurrently with Rust track.
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-verify-XXXXXX")"
JS_PID=""
RUST_PID=""
cleanup_parallel_verify() {
    if [[ -n "$JS_PID" ]] && kill -0 "$JS_PID" 2>/dev/null; then
        kill "$JS_PID" 2>/dev/null || true
    fi
    if [[ -n "$RUST_PID" ]] && kill -0 "$RUST_PID" 2>/dev/null; then
        kill "$RUST_PID" 2>/dev/null || true
    fi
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
JS_LOG="${LOG_DIR}/js_rules.log"
RUST_LOG="${LOG_DIR}/rust.log"

echo "Running full verification (parallel tracks: JS/Rules + Rust)..."

(
    set -euo pipefail
    t0=$SECONDS
    echo "[JS/Rules 1/3] Repository rules, hygiene, and shell syntax..."
    s=$SECONDS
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
) >"$JS_LOG" 2>&1 &
JS_PID=$!

(
    set -euo pipefail
    t0=$SECONDS
    rust_total=4
    [[ "$SHOULD_RUN_CROSS" == "true" ]] && rust_total=5
    step=0

    step=$((step + 1))
    echo "[Rust ${step}/${rust_total}] Rust formatting..."
    s=$SECONDS
    run_rust_fmt_checks
    echo "  -> OK ($((SECONDS - s))s)"

    step=$((step + 1))
    echo "[Rust ${step}/${rust_total}] Clippy across workspace, feature sets, and plugin WASM..."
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
    echo "[Rust ${step}/${rust_total}] Rust workspace and plugin WASM tests..."
    s=$SECONDS
    run_rust_tests
    echo "  -> OK ($((SECONDS - s))s)"
    echo "Track Rust passed in $((SECONDS - t0))s."
) >"$RUST_LOG" 2>&1 &
RUST_PID=$!

JS_RC=0
RUST_RC=0
wait "$JS_PID" || JS_RC=$?
wait "$RUST_PID" || RUST_RC=$?

print_track_summary() {
    local title="$1"
    local rc="$2"
    local log_file="$3"
    if ((rc != 0)); then
        echo "=== FAILED TRACK: ${title} (exit ${rc}) ===" >&2
        if [[ -f "$log_file" ]]; then
            cat "$log_file" >&2
        else
            echo "(track log unavailable: ${log_file})" >&2
        fi
        return 0
    fi
    if [[ -f "$log_file" ]]; then
        grep -E '^(\[(JS/Rules|Rust)|  -> OK|Track |Rule check |WARNING:|NOTE:)' "$log_file" || true
    fi
}

print_track_summary "JS/Rules" "$JS_RC" "$JS_LOG"
print_track_summary "Rust" "$RUST_RC" "$RUST_LOG"

if ((JS_RC != 0 || RUST_RC != 0)); then
    echo "Verification failed in $((SECONDS - TOTAL_START))s (JS/Rules exit=${JS_RC}, Rust exit=${RUST_RC})." >&2
    exit 1
fi

if [[ "$E2E_MODE" == "true" ]]; then
    echo "[E2E] Running headless Chromium E2E smoke checks..."
    e2e_start=$SECONDS
    run_frontend_e2e
    echo "  -> OK ($((SECONDS - e2e_start))s)"
fi

write_verify_stamp
echo "All verification gates passed in $((SECONDS - TOTAL_START))s."
