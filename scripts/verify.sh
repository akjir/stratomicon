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
QUIET_MODE=true
E2E_MODE=false
SERIAL_MODE=false
IF_DIRTY_MODE=false
SCOPED_CRATES=()
SCOPED_FRONTENDS=()
SCOPED_PLUGINS=()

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
WASM_TARGET_DIR="${STRATOMICON_WASM_TARGET_DIR:-${CARGO_TARGET_DIR:-build/wasm}}"
PRE_VERIFY_STAMP_HASH=""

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
  --since <ref>         Include committed branch changes (<ref>...HEAD) with --changed (implies --changed).
  --staged              Inspect only staged Git changes (implies --changed).
  --mode <task|merge>   Scoped verification depth (task=inner loop, merge=pre-commit merge cluster;
                        implies --changed when no explicit scope is passed).
  --explain-scope       Print the resolved scripts/impact-scope.py cluster and exit without running tests.
  --crate <name>        Verify one Rust crate (e.g. library, ruleset, plugin, core, protocol,
                        server, app, pdf-wasm, or full stratomicon-* name). Repeatable.
  --frontend <layer>    Verify one frontend layer (stratomicon-ui, transport, shared, declarative,
                        tiling, plugin-host, views, shell, root, styles, all). Repeatable.
  --plugin <id>         Verify one Core plugin (app-docs, app-gallery, app-graph, app-images,
                        app-log, app-pdf, app-sync, app-table). Repeatable.

Modifiers:
  --verbose             Show full passing test output instead of quiet failure-only summaries.
  --e2e                 Also run headless Chromium CDP E2E smoke suite (scripts/run-frontend-e2e.mjs).
  --cross               Require cross-OS --all-targets Clippy checks.
  --require-tsc         Fail when an active tsc binary is unavailable (default).
  --allow-missing-tsc   Allow skipping static JS type check when tsc is unavailable (non-CI/non-full only).
  --serial              Run verification tracks sequentially instead of in parallel.
  --if-dirty            Skip full verification when working tree matches build/.verify-stamp.
  -h, --help            Show this help text and exit.

Environment:
  CI=true|1                                   Strict tsc/wasm32 + app --no-default-features Clippy.
  STRATOMICON_NODE_TEST_CONCURRENCY=N         Max parallel Node test workers (default: auto 4..8; 2 on Windows).
  STRATOMICON_NODE_TEST_TIMEOUT_MS=MS         Per-test Node timeout in ms (default: 60000).
  STRATOMICON_SCRIPT_TEST_WORKERS=N           Max parallel Python script test workers (default: auto 2..4).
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

if [[ "$MODE_EXPLICIT" == "true" || "$EXPLAIN_SCOPE" == "true" ]] && ((${#SCOPED_CRATES[@]} == 0 && ${#SCOPED_FRONTENDS[@]} == 0 && ${#SCOPED_PLUGINS[@]} == 0)); then
    CHANGED_MODE=true
fi

HAS_SCOPED_TARGETS=false
if [[ "$CHANGED_MODE" == "true" ]] || ((${#SCOPED_CRATES[@]} > 0)) || ((${#SCOPED_FRONTENDS[@]} > 0)) || ((${#SCOPED_PLUGINS[@]} > 0)); then
    HAS_SCOPED_TARGETS=true
fi

if [[ "$FAST_MODE" == "true" && ( "$FULL_MODE" == "true" || "$PUSH_MODE" == "true" || "$CROSS_MODE" == "true" || "$E2E_MODE" == "true" || "$IF_DIRTY_MODE" == "true" || "$HAS_SCOPED_TARGETS" == "true" ) ]]; then
    echo "Cannot combine --fast with --full, --push, --cross, --e2e, --if-dirty, or scoped flags." >&2
    exit 2
fi

if [[ "$HAS_SCOPED_TARGETS" == "true" && ( "$FULL_MODE" == "true" || "$PUSH_MODE" == "true" || "$IF_DIRTY_MODE" == "true" ) ]]; then
    echo "Cannot combine scoped flags (--changed/--since/--staged/--mode/--crate/--frontend/--plugin) with --full, --push, or --if-dirty." >&2
    exit 2
fi

if [[ "$ALLOW_MISSING_TSC" == "true" && ( "$FULL_MODE" == "true" || "${CI:-}" == "true" || "${CI:-}" == "1" ) ]]; then
    echo "Cannot combine --allow-missing-tsc with --full or CI." >&2
    exit 2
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
    if [[ "${STRATOMICON_DISABLE_TIMEOUT:-0}" == "1" || -z "$TIMEOUT_BIN" ]]; then
        "$@"
        return $?
    fi
    local rc=0
    "$TIMEOUT_BIN" --kill-after=10s "$seconds" "$@" || rc=$?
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
    case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*)
            if command -v python >/dev/null 2>&1 && python -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
                PYTHON_CMD=(python -B)
                return 0
            fi
            ;;
    esac
    if command -v python3 >/dev/null 2>&1 && python3 -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(python3 -B)
    elif command -v python >/dev/null 2>&1 && python -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
        PYTHON_CMD=(python -B)
    elif command -v py >/dev/null 2>&1 && py -3 -B -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >/dev/null 2>&1; then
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
    local target=$((cores / 2))
    if ((target < 4)); then
        target=4
    elif ((target > 8)); then
        target=8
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
    if [[ "$SERIAL_MODE" == "true" ]]; then
        workers=1
    fi
    local quiet_flag="1"
    if [[ "$QUIET_MODE" != "true" ]]; then
        quiet_flag="0"
    fi
    local bash_for_tests=""
    bash_for_tests="$(resolve_bash_for_child_env)"
    local test_targets=("$@")
    local runner_code
    runner_code='
import concurrent.futures, io, os, pathlib, signal, subprocess, sys, threading, time, unittest

sys.dont_write_bytecode = True
workers = max(1, int(sys.argv[1]))
quiet = sys.argv[2] == "1"
target_args = list(dict.fromkeys(sys.argv[3:]))
start_dir = pathlib.Path("tests/scripts")
if target_args:
    suite = unittest.TestSuite()
    for raw_target in target_args:
        target_path = pathlib.Path(raw_target)
        if not target_path.is_file():
            sys.stderr.write(f"Script test target not found: {raw_target}\n")
            raise SystemExit(1)
        loader = unittest.TestLoader()
        suite.addTests(loader.discover(str(target_path.parent), pattern=target_path.name, top_level_dir=str(start_dir)))
else:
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

started = time.monotonic()
if has_load_error or workers == 1 or len(test_ids) <= 1:
    buf = io.StringIO()
    result = unittest.TextTestRunner(stream=buf, verbosity=1 if quiet else 2).run(suite)
    elapsed = time.monotonic() - started
    if not result.wasSuccessful():
        sys.stderr.write(buf.getvalue())
        raise SystemExit(1)
    if not quiet:
        sys.stdout.write(buf.getvalue())
    print(f"Ran {len(test_ids)} script test(s) across 1 worker(s) in {elapsed:.2f}s.")
    raise SystemExit(0)

shard_count = min(workers, len(test_ids))
shards = [[] for _ in range(shard_count)]
for index, test_id in enumerate(test_ids):
    shards[index % shard_count].append(test_id)

active_lock = threading.Lock()
active_procs = set()

def signal_proc(proc, sig):
    if os.name == "posix":
        try:
            os.killpg(proc.pid, sig)
            return
        except OSError:
            pass
    try:
        if sig == signal.SIGTERM:
            proc.terminate()
        else:
            proc.kill()
    except OSError:
        pass

def terminate_active():
    with active_lock:
        snapshot = list(active_procs)
    for proc in snapshot:
        signal_proc(proc, signal.SIGTERM)
    deadline = time.monotonic() + 0.5
    for proc in snapshot:
        remaining = max(0.0, deadline - time.monotonic())
        try:
            proc.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            kill_sig = getattr(signal, "SIGKILL", signal.SIGTERM)
            signal_proc(proc, kill_sig)
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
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
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    existing_pythonpath = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = (
        f"{start_dir.resolve()}{os.pathsep}{existing_pythonpath}"
        if existing_pythonpath
        else str(start_dir.resolve())
    )
    cmd = [sys.executable, "-B", "-m", "unittest"]
    if not quiet:
        cmd.append("-v")
    cmd.extend(shard_ids)
    popen_kwargs = {}
    if os.name == "posix":
        popen_kwargs["start_new_session"] = True
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        **popen_kwargs,
    )
    with active_lock:
        active_procs.add(proc)
    try:
        output, _ = proc.communicate()
        return proc.returncode, output
    finally:
        with active_lock:
            active_procs.discard(proc)

failures = []
outputs = []
try:
    with concurrent.futures.ThreadPoolExecutor(max_workers=shard_count) as pool:
        for returncode, output in pool.map(run_shard, shards):
            if returncode != 0:
                failures.append(output)
            elif not quiet:
                outputs.append(output)
finally:
    terminate_active()

elapsed = time.monotonic() - started
if failures:
    for output in failures:
        sys.stderr.write(output)
    raise SystemExit(1)
if not quiet:
    for output in outputs:
        sys.stdout.write(output)
print(f"Ran {len(test_ids)} script test(s) across {shard_count} worker(s) in {elapsed:.2f}s.")
'
    if [[ -n "$bash_for_tests" ]]; then
        PYTHONDONTWRITEBYTECODE=1 STRATOMICON_BASH="$bash_for_tests" run_with_timeout "$SCRIPT_TESTS_TIMEOUT_SECS" "${PYTHON_CMD[@]}" -c "$runner_code" "$workers" "$quiet_flag" "${test_targets[@]}"
    else
        PYTHONDONTWRITEBYTECODE=1 run_with_timeout "$SCRIPT_TESTS_TIMEOUT_SECS" "${PYTHON_CMD[@]}" -c "$runner_code" "$workers" "$quiet_flag" "${test_targets[@]}"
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
                    stratomicon-library|stratomicon-ruleset|stratomicon-plugin)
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
    local manifest
    for manifest in "${PLUGIN_WASM_MANIFESTS[@]}"; do
        run_with_timeout "$STEP_TIMEOUT_SECS" cargo test "${quiet_args[@]}" --manifest-path "$manifest" --target-dir "$WASM_TARGET_DIR" --no-fail-fast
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
    check_pinned_typescript_version "$tsc_bin"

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

compute_workspace_stamp() {
    resolve_python_cmd
    "${PYTHON_CMD[@]}" - <<'PY'
import hashlib, os, pathlib, stat, subprocess, sys

try:
    proc = subprocess.run(
        ["git", "-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=30,
        check=False,
    )
except (OSError, subprocess.TimeoutExpired) as error:
    sys.stderr.write(f"compute_workspace_stamp: git ls-files failed: {error}\n")
    raise SystemExit(1)

if proc.returncode != 0:
    err_text = proc.stderr.decode("utf-8", errors="replace").strip()
    sys.stderr.write(f"compute_workspace_stamp: git ls-files exited {proc.returncode}: {err_text}\n")
    raise SystemExit(1)

raw_entries = proc.stdout.split(b"\0")
rel_paths = sorted(
    {
        item.decode("utf-8", errors="surrogateescape")
        for item in raw_entries
        if item and not item.startswith(b"build/.verify-stamp")
    }
)

h = hashlib.sha256()
h.update(b"tree-v2\n")
for rel in rel_paths:
    path = pathlib.Path(rel)
    try:
        st = path.lstat()
    except OSError:
        continue
    h.update(rel.encode("utf-8", errors="surrogateescape"))
    h.update(b"\0")
    if stat.S_ISLNK(st.st_mode):
        h.update(b"L\0")
        h.update(os.readlink(path).encode("utf-8", errors="surrogateescape"))
        h.update(b"\0")
    elif stat.S_ISREG(st.st_mode):
        mode_tag = b"X\0" if (st.st_mode & 0o111) else b"F\0"
        h.update(mode_tag)
        with path.open("rb") as handle:
            while True:
                chunk = handle.read(65536)
                if not chunk:
                    break
                h.update(chunk)
        h.update(b"\0")
print(h.hexdigest())
PY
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
    if [[ ! "$saved_line" =~ ^v2:full=([01]):cross=([01]):tsc=([01]):app_nodef=([01]):wasm32=([01]):([0-9a-f]{64})$ ]]; then
        return 1
    fi
    local saved_full="${BASH_REMATCH[1]}"
    local saved_cross="${BASH_REMATCH[2]}"
    local saved_tsc="${BASH_REMATCH[3]}"
    local saved_app_nodef="${BASH_REMATCH[4]}"
    local saved_wasm32="${BASH_REMATCH[5]}"
    local saved_hash="${BASH_REMATCH[6]}"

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

    local current_hash=""
    current_hash="$(compute_workspace_stamp 2>/dev/null || true)"
    if [[ -z "$current_hash" ]]; then
        return 1
    fi
    PRE_VERIFY_STAMP_HASH="$current_hash"
    if [[ "$saved_hash" == "$current_hash" ]]; then
        echo "Skipping full verify: working tree matches last verified stamp (full=${saved_full} cross=${saved_cross} tsc=${saved_tsc} app_nodef=${saved_app_nodef} wasm32=${saved_wasm32} ${current_hash:0:12})."
        return 0
    fi
    return 1
}

write_verify_stamp() {
    local ran_cross="$1"
    if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        return 0
    fi
    if [[ -z "$PRE_VERIFY_STAMP_HASH" ]]; then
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
    [[ "$FULL_MODE" == "true" ]] && full_bit="1"
    [[ "$ran_cross" == "true" ]] && cross_bit="1"
    if [[ "$REQUIRE_TSC" == "true" ]] || ensure_tsc_resolved; then
        tsc_bit="1"
    fi
    [[ "$CHECK_APP_NO_DEFAULT_FEATURES" == "true" ]] && app_nodef_bit="1"
    if ((${#PLUGIN_WASM_MANIFESTS[@]} == 0)) || has_rust_target "wasm32-unknown-unknown"; then
        wasm32_bit="1"
    fi

    local stamp_dir tmp_stamp
    stamp_dir="$(dirname "$VERIFY_STAMP_FILE")"
    mkdir -p "$stamp_dir"
    tmp_stamp="$(mktemp "${stamp_dir}/.verify-stamp-XXXXXX")"
    if ! printf 'v2:full=%s:cross=%s:tsc=%s:app_nodef=%s:wasm32=%s:%s\n' \
        "$full_bit" "$cross_bit" "$tsc_bit" "$app_nodef_bit" "$wasm32_bit" "$post_hash" > "$tmp_stamp" \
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

    if [[ "$EXPLAIN_SCOPE" == "true" ]]; then
        run_with_timeout "$RULES_TIMEOUT_SECS" "${PYTHON_CMD[@]}" scripts/impact-scope.py "${scope_args[@]}" --format summary
        return $?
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

    if [[ "$CHANGED_MODE" == "true" ]] && ((${#changed_paths[@]} == 0 && ${#SCOPED_CRATES[@]} == 0 && ${#SCOPED_FRONTENDS[@]} == 0 && ${#SCOPED_PLUGINS[@]} == 0)); then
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
    if [[ "$check_full_rules" == "true" || "$run_tsc" == "true" ]] || ((${#rule_paths[@]} > 0 || ${#shell_checks[@]} > 0 || ${#script_tests[@]} > 0 || ${#js_tests[@]} > 0)); then
        has_js_track=true
    fi
    local has_rust_track=false
    if [[ "$rust_wasm" == "true" ]] || ((${#rust_crates[@]} > 0)); then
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

    run_scoped_dynamic_js_tests() {
        if ((${#script_tests[@]} > 0)); then
            echo "[scope] Running ${#script_tests[@]} Python script test suite(s)..."
            run_python_script_tests "${script_tests[@]}"
        fi
        if ((${#js_tests[@]} > 0)); then
            echo "[scope] Running ${#js_tests[@]} targeted frontend test suite(s)..."
            run_frontend_tests "${js_tests[@]}"
        fi
    }

    run_scoped_js_rules_track() {
        run_scoped_static_checks
        run_scoped_dynamic_js_tests
    }

    run_scoped_rust_track() {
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

        if [[ "$rust_wasm" == "true" ]]; then
            local wasm_doc=false
            [[ "$SCOPE_MODE" == "merge" ]] && wasm_doc=true
            run_scoped_wasm_checks "$wasm_doc"
        fi
    }

    local has_static_js=false
    if [[ "$check_full_rules" == "true" || "$run_tsc" == "true" ]] || ((${#rule_paths[@]} > 0 || ${#shell_checks[@]} > 0)); then
        has_static_js=true
    fi
    local has_dynamic_js=false
    if ((${#script_tests[@]} > 0 || ${#js_tests[@]} > 0)); then
        has_dynamic_js=true
    fi

    if [[ "$has_js_track" == "true" && "$has_rust_track" == "true" && "$SERIAL_MODE" != "true" ]]; then
        local scope_log_dir
        scope_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-scope-XXXXXX")"
        local js_log="${scope_log_dir}/js.log"
        local rust_log="${scope_log_dir}/rust.log"
        local js_pid="" rust_pid=""
        cleanup_scoped_parallel() {
            kill_process_tree "${js_pid:-}"
            kill_process_tree "${rust_pid:-}"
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
        (
            set -euo pipefail
            run_scoped_js_rules_track
        ) >"$js_log" 2>&1 &
        js_pid=$!
        (
            set -euo pipefail
            run_scoped_rust_track
        ) >"$rust_log" 2>&1 &
        rust_pid=$!

        local js_rc=0 rust_rc=0
        wait "$js_pid" || js_rc=$?
        js_pid=""
        wait "$rust_pid" || rust_rc=$?
        rust_pid=""

        if ((js_rc != 0)); then
            echo "=== FAILED SCOPED JS/RULES TRACK (exit ${js_rc}) ===" >&2
            if [[ -f "$js_log" ]]; then
                cat "$js_log" >&2
            else
                echo "(scoped JS/Rules log unavailable: ${js_log})" >&2
            fi
        elif [[ -f "$js_log" ]]; then
            cat "$js_log"
        fi
        if ((rust_rc != 0)); then
            echo "=== FAILED SCOPED RUST TRACK (exit ${rust_rc}) ===" >&2
            if [[ -f "$rust_log" ]]; then
                cat "$rust_log" >&2
            else
                echo "(scoped Rust log unavailable: ${rust_log})" >&2
            fi
        elif [[ -f "$rust_log" ]]; then
            if [[ "$QUIET_MODE" != "true" ]]; then
                cat "$rust_log"
            else
                grep -E '^(\[scope\]|WARNING:|NOTE:|test result:)' "$rust_log" || true
            fi
        fi
        trap - EXIT INT TERM
        rm -rf "$scope_log_dir"
        if ((js_rc != 0 || rust_rc != 0)); then
            echo "Scoped verification failed in $((SECONDS - start_sec))s (JS/Rules exit=${js_rc}, Rust exit=${rust_rc})." >&2
            return 1
        fi
    elif [[ "$has_js_track" == "true" && "$has_rust_track" == "false" && "$has_static_js" == "true" && "$has_dynamic_js" == "true" && "$SERIAL_MODE" != "true" && "$IS_WINDOWS_HOST" != "true" ]]; then
        local scope_log_dir
        scope_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-scope-js-XXXXXX")"
        local static_log="${scope_log_dir}/static.log"
        local dynamic_log="${scope_log_dir}/dynamic.log"
        local static_pid="" dynamic_pid=""
        cleanup_scoped_js_parallel() {
            kill_process_tree "${static_pid:-}"
            kill_process_tree "${dynamic_pid:-}"
            if [[ -n "${scope_log_dir:-}" && -d "$scope_log_dir" ]]; then
                rm -rf "$scope_log_dir"
            fi
        }
        on_scoped_js_signal() {
            local exit_code="$1"
            trap - EXIT INT TERM
            cleanup_scoped_js_parallel
            exit "$exit_code"
        }
        trap cleanup_scoped_js_parallel EXIT
        trap 'on_scoped_js_signal 130' INT
        trap 'on_scoped_js_signal 143' TERM
        (
            set -euo pipefail
            run_scoped_static_checks
        ) >"$static_log" 2>&1 &
        static_pid=$!
        (
            set -euo pipefail
            run_scoped_dynamic_js_tests
        ) >"$dynamic_log" 2>&1 &
        dynamic_pid=$!

        local static_rc=0 dynamic_rc=0
        wait "$static_pid" || static_rc=$?
        static_pid=""
        wait "$dynamic_pid" || dynamic_rc=$?
        dynamic_pid=""

        if ((static_rc != 0)); then
            echo "=== FAILED SCOPED STATIC/RULES TRACK (exit ${static_rc}) ===" >&2
            [[ -f "$static_log" ]] && cat "$static_log" >&2
        elif [[ -f "$static_log" ]]; then
            cat "$static_log"
        fi
        if ((dynamic_rc != 0)); then
            echo "=== FAILED SCOPED JS/SCRIPT TESTS TRACK (exit ${dynamic_rc}) ===" >&2
            [[ -f "$dynamic_log" ]] && cat "$dynamic_log" >&2
        elif [[ -f "$dynamic_log" ]]; then
            cat "$dynamic_log"
        fi
        trap - EXIT INT TERM
        rm -rf "$scope_log_dir"
        if ((static_rc != 0 || dynamic_rc != 0)); then
            echo "Scoped verification failed in $((SECONDS - start_sec))s (Static exit=${static_rc}, Tests exit=${dynamic_rc})." >&2
            return 1
        fi
    else
        if [[ "$has_js_track" == "true" ]]; then
            run_scoped_js_rules_track
        fi
        if [[ "$has_rust_track" == "true" ]]; then
            run_scoped_rust_track
        fi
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
    if [[ ! -f "$log_file" ]]; then
        return 0
    fi
    if [[ "$QUIET_MODE" != "true" ]]; then
        cat "$log_file"
        return 0
    fi
    grep -E '^(\[(JS/Rules|Rust|Fast)|  -> OK|Track |Rule check |Frontend tests |Python script tests |Ran [0-9]+ script test|WARNING:|NOTE:|Skipping static JS type check)' "$log_file" || true
}

run_fast_parallel() {
    resolve_python_cmd
    ensure_tsc_resolved || true

    local fast_log_dir
    fast_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-fast-XXXXXX")"
    local static_log="${fast_log_dir}/static.log"
    local script_log="${fast_log_dir}/scripts.log"
    local frontend_log="${fast_log_dir}/frontend.log"
    local static_pid="" script_pid="" frontend_pid=""

    cleanup_fast_parallel() {
        kill_process_tree "${static_pid:-}"
        kill_process_tree "${script_pid:-}"
        kill_process_tree "${frontend_pid:-}"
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
        ) >"$static_log" 2>&1 &
        static_pid=$!
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 2/2] Frontend test suites..."
            run_frontend_tests
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"$frontend_log" 2>&1 &
        frontend_pid=$!

        local static_rc=0 frontend_rc=0
        wait "$static_pid" || static_rc=$?
        static_pid=""
        wait "$frontend_pid" || frontend_rc=$?
        frontend_pid=""

        print_track_summary "Static/Scripts" "$static_rc" "$static_log"
        print_track_summary "Frontend" "$frontend_rc" "$frontend_log"
        trap - EXIT INT TERM
        rm -rf "$fast_log_dir"
        if ((static_rc != 0 || frontend_rc != 0)); then
            echo "Fast verification failed in $((SECONDS - TOTAL_START))s (Static/Scripts exit=${static_rc}, Frontend exit=${frontend_rc})." >&2
            return 1
        fi
    else
        echo "Running fast verification (parallel tracks: Static + Scripts + Frontend)..."
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 1/3] Repository rules, shell syntax, Rust fmt, and static JS type check..."
            run_python_rules_check
            run_shell_syntax_check
            run_rust_fmt_checks
            run_js_typecheck
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"$static_log" 2>&1 &
        static_pid=$!
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 2/3] Python script tests..."
            run_python_script_tests
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"$script_log" 2>&1 &
        script_pid=$!
        (
            set -euo pipefail
            t0=$SECONDS
            echo "[Fast 3/3] Frontend test suites..."
            run_frontend_tests
            echo "  -> OK ($((SECONDS - t0))s)"
        ) >"$frontend_log" 2>&1 &
        frontend_pid=$!

        local static_rc=0 script_rc=0 frontend_rc=0
        wait "$static_pid" || static_rc=$?
        static_pid=""
        wait "$script_pid" || script_rc=$?
        script_pid=""
        wait "$frontend_pid" || frontend_rc=$?
        frontend_pid=""

        print_track_summary "Static" "$static_rc" "$static_log"
        print_track_summary "Scripts" "$script_rc" "$script_log"
        print_track_summary "Frontend" "$frontend_rc" "$frontend_log"
        trap - EXIT INT TERM
        rm -rf "$fast_log_dir"
        if ((static_rc != 0 || script_rc != 0 || frontend_rc != 0)); then
            echo "Fast verification failed in $((SECONDS - TOTAL_START))s (Static exit=${static_rc}, Scripts exit=${script_rc}, Frontend exit=${frontend_rc})." >&2
            return 1
        fi
    fi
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

if check_verify_stamp "$SHOULD_RUN_CROSS"; then
    if [[ "$E2E_MODE" == "true" ]]; then
        run_frontend_e2e
    fi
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
    echo "All verification gates passed in $((SECONDS - TOTAL_START))s."
    exit 0
fi

# Parallel final verification: run JS/Rules track concurrently with Rust track.
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/stratomicon-verify-XXXXXX")"
JS_PID=""
RUST_PID=""
cleanup_parallel_verify() {
    kill_process_tree "${JS_PID:-}"
    kill_process_tree "${RUST_PID:-}"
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
JS_PID=""
wait "$RUST_PID" || RUST_RC=$?
RUST_PID=""

print_track_summary "JS/Rules" "$JS_RC" "$JS_LOG"
print_track_summary "Rust" "$RUST_RC" "$RUST_LOG"

trap - EXIT INT TERM
if [[ -n "${LOG_DIR:-}" && -d "$LOG_DIR" ]]; then
    rm -rf "$LOG_DIR"
fi
LOG_DIR=""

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

write_verify_stamp "$SHOULD_RUN_CROSS"
echo "All verification gates passed in $((SECONDS - TOTAL_START))s."
