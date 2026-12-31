#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Helper subcommands backing scripts/verify.sh (script tests, v3 workspace stamp, failure logs)."""

from __future__ import annotations

import concurrent.futures
import hashlib
import io
import json
import os
import pathlib
import queue
import re
import shlex
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.dont_write_bytecode = True

RESULT_SENTINEL = "__STRATOMICON_SCRIPT_TEST_RESULT__:"
HEAVY_SCRIPT_TEST_PRIORITY = {
    "test_wt": 0,
    "test_verify": 1,
    "test_impact_scope": 2,
    "test_plugin_sdk": 3,
}
WORKER_BOOTSTRAP_CODE = """
import contextlib, io, json, os, sys, traceback, unittest
sys.dont_write_bytecode = True
quiet_mode = sys.argv[1] == "1"
sentinel = sys.argv[2]
proto_out = sys.stdout
orig_cwd = os.getcwd()
loader = unittest.TestLoader()
for raw_line in sys.stdin:
    test_id = raw_line.strip()
    if not test_id:
        continue
    buf = io.StringIO()
    ok = False
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            case = loader.loadTestsFromName(test_id)
            result = unittest.TextTestRunner(stream=buf, verbosity=1 if quiet_mode else 2).run(case)
            ok = result.wasSuccessful()
    except KeyboardInterrupt:
        raise
    except BaseException:
        buf.write(traceback.format_exc())
        ok = False
    finally:
        try:
            if os.getcwd() != orig_cwd:
                os.chdir(orig_cwd)
        except OSError:
            pass
    payload = json.dumps({"ok": ok, "output": buf.getvalue()})
    proto_out.write(f"{sentinel}{payload}\\n")
    proto_out.flush()
"""

RUST_HEADER_RE = re.compile(r"^\[(?:Rust|WASM|scope)\b")
RUST_DIAG_START_RE = re.compile(
    r"^(?:error(?:\[[^\]]+\])?:|warning(?:\[[^\]]+\])?:|fatal:|ERROR:|Caused by:|"
    r"thread '.*' panicked|test .+ \.\.\. FAILED$|test result: FAILED\.|"
    r"Target .+ is required|Cross target .+ is not installed|"
    r"Active rustc |Failed to parse |No requested crates |WARNING:|NOTE:)"
)
RUST_NOISE_RE = re.compile(
    r"^(?:running \d+ test|test result: ok\.|Compiling |Checking |Finished |Fresh |Documenting |Blocking )"
)
RUST_DOTS_RE = re.compile(r"^[.i]+$")
RUST_LINE_NO_RE = re.compile(r"^\d+\s*\|")


def _new_hasher(algorithm: str):
    """Returns a fresh hashlib object for the Git repository object format."""
    return hashlib.sha256() if algorithm == "sha256" else hashlib.sha1()


def _hash_git_blob_bytes(data: bytes, algorithm: str) -> bytes:
    """Computes raw Git blob digest bytes for an in-memory buffer."""
    hasher = _new_hasher(algorithm)
    hasher.update(f"blob {len(data)}\0".encode("ascii"))
    hasher.update(data)
    return hasher.digest()


def _hash_git_blob_file(path: pathlib.Path, size: int, algorithm: str) -> bytes:
    """Streams a file from disk into a raw Git blob digest."""
    hasher = _new_hasher(algorithm)
    hasher.update(f"blob {size}\0".encode("ascii"))
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.digest()


def _hash_virtual_git_tree(node: dict[bytes, object], algorithm: str) -> bytes:
    """Computes the exact Git tree digest for a nested mapping of path segments to leaves/subtrees."""
    entries: list[tuple[bytes, bytes, bytes, bytes]] = []
    for name, value in node.items():
        if isinstance(value, dict):
            if not value:
                continue
            child_oid = _hash_virtual_git_tree(value, algorithm)
            entries.append((name + b"/", b"40000", name, child_oid))
        else:
            mode_bytes, oid_bytes = value  # type: ignore[misc]
            entries.append((name, mode_bytes, name, oid_bytes))
    entries.sort(key=lambda item: item[0])
    body = b"".join(mode + b" " + name + b"\0" + oid for _, mode, name, oid in entries)
    hasher = _new_hasher(algorithm)
    hasher.update(f"tree {len(body)}\0".encode("ascii"))
    hasher.update(body)
    return hasher.digest()


def _parse_porcelain_z(raw_stdout: bytes) -> list[tuple[bytes, bytes, bytes]]:
    """Parses `git status --porcelain=v1 -z` into (x_status, y_status, path_bytes) tuples."""
    tokens = raw_stdout.split(b"\0")
    records: list[tuple[bytes, bytes, bytes]] = []
    idx = 0
    count = len(tokens)
    while idx < count:
        token = tokens[idx]
        idx += 1
        if len(token) < 4:
            continue
        x_code = token[0:1]
        y_code = token[1:2]
        path_bytes = token[3:]
        if x_code in (b"R", b"C") or y_code in (b"R", b"C"):
            # Consume the NUL-terminated source path emitted after rename/copy entries.
            idx += 1
        records.append((x_code, y_code, path_bytes))
    return records


def _is_stamp_rel_bytes(path_bytes: bytes) -> bool:
    """Returns True for verify stamp files excluded from workspace tree hashing."""
    return path_bytes.startswith(b"build/.verify-stamp")


def cmd_workspace_stamp() -> int:
    """Computes a v3 workspace content digest with a <5ms clean-tree fast path."""
    try:
        status_proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        sys.stderr.write(f"compute_workspace_stamp: git status failed: {error}\n")
        return 1

    if status_proc.returncode != 0:
        err_text = status_proc.stderr.decode("utf-8", errors="replace").strip()
        sys.stderr.write(
            f"compute_workspace_stamp: git status exited {status_proc.returncode}: {err_text}\n"
        )
        return 1

    status_records = [
        record
        for record in _parse_porcelain_z(status_proc.stdout)
        if not _is_stamp_rel_bytes(record[2])
    ]

    if not status_records:
        try:
            head_proc = subprocess.run(
                ["git", "rev-parse", "--verify", "--quiet", "HEAD^{tree}"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=10,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            sys.stderr.write(f"compute_workspace_stamp: git rev-parse failed: {error}\n")
            return 1
        if head_proc.returncode == 0:
            tree_oid = head_proc.stdout.decode("ascii", errors="strict").strip()
            if tree_oid:
                digest = hashlib.sha256(f"tree-v3\n{tree_oid}\n".encode("ascii")).hexdigest()
                print(digest)
                return 0

    try:
        stage_proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", "ls-files", "--stage", "-z"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        sys.stderr.write(f"compute_workspace_stamp: git ls-files failed: {error}\n")
        return 1

    if stage_proc.returncode != 0:
        err_text = stage_proc.stderr.decode("utf-8", errors="replace").strip()
        sys.stderr.write(
            f"compute_workspace_stamp: git ls-files exited {stage_proc.returncode}: {err_text}\n"
        )
        return 1

    algorithm = "sha1"
    entries: dict[bytes, tuple[bytes, bytes]] = {}
    for raw_entry in stage_proc.stdout.split(b"\0"):
        if not raw_entry or b"\t" not in raw_entry:
            continue
        meta_bytes, rel_bytes = raw_entry.split(b"\t", 1)
        if not rel_bytes or _is_stamp_rel_bytes(rel_bytes):
            continue
        meta_parts = meta_bytes.split(b" ")
        if len(meta_parts) < 3:
            continue
        mode_bytes = meta_parts[0]
        oid_hex = meta_parts[1].decode("ascii", errors="ignore")
        if len(oid_hex) == 64:
            algorithm = "sha256"
        try:
            oid_bytes = bytes.fromhex(oid_hex)
        except ValueError:
            continue
        entries[rel_bytes] = (mode_bytes, oid_bytes)

    for x_code, y_code, rel_bytes in status_records:
        if y_code == b" " and x_code in (b"M", b"A", b"R", b"C"):
            # Working tree matches the staged index blob already loaded from ls-files --stage.
            continue
        if y_code == b" " and x_code == b"D":
            entries.pop(rel_bytes, None)
            continue

        fs_path = pathlib.Path(os.fsdecode(rel_bytes))
        try:
            st = fs_path.lstat()
        except OSError:
            entries.pop(rel_bytes, None)
            continue

        if stat.S_ISLNK(st.st_mode):
            target_bytes = os.fsencode(os.readlink(fs_path))
            entries[rel_bytes] = (b"120000", _hash_git_blob_bytes(target_bytes, algorithm))
        elif stat.S_ISREG(st.st_mode):
            existing = entries.get(rel_bytes)
            if os.name == "nt" and existing is not None and existing[0] in (b"100644", b"100755"):
                mode_bytes = existing[0]
            else:
                mode_bytes = b"100755" if (st.st_mode & 0o111) else b"100644"
            entries[rel_bytes] = (mode_bytes, _hash_git_blob_file(fs_path, st.st_size, algorithm))
        else:
            entries.pop(rel_bytes, None)

    tree_root: dict[bytes, object] = {}
    for rel_bytes, leaf in entries.items():
        parts = rel_bytes.split(b"/")
        cursor = tree_root
        for segment in parts[:-1]:
            child = cursor.get(segment)
            if not isinstance(child, dict):
                child = {}
                cursor[segment] = child
            cursor = child
        cursor[parts[-1]] = leaf

    tree_oid = _hash_virtual_git_tree(tree_root, algorithm).hex()
    digest = hashlib.sha256(f"tree-v3\n{tree_oid}\n".encode("ascii")).hexdigest()
    print(digest)
    return 0


def cmd_script_tests(argv: list[str]) -> int:
    """Runs Python unittest suites under tests/scripts with dynamic worker sharding."""
    if len(argv) < 2:
        sys.stderr.write("Usage: _verify_helpers.py script-tests <workers> <quiet_0_or_1> [target ...]\n")
        return 2
    workers = max(1, int(argv[0]))
    quiet = argv[1] == "1"
    target_args = list(dict.fromkeys(argv[2:]))
    repo_cwd = str(pathlib.Path.cwd().resolve())
    if repo_cwd not in sys.path:
        sys.path.insert(0, repo_cwd)
    start_dir = pathlib.Path("tests/scripts")

    if target_args:
        suite = unittest.TestSuite()
        for raw_target in target_args:
            target_path = pathlib.Path(raw_target)
            if not target_path.is_file():
                sys.stderr.write(f"Script test target not found: {raw_target}\n")
                return 1
            loader = unittest.TestLoader()
            suite.addTests(
                loader.discover(
                    str(target_path.parent),
                    pattern=target_path.name,
                    top_level_dir=str(start_dir),
                )
            )
    else:
        suite = unittest.defaultTestLoader.discover(str(start_dir), pattern="test_*.py")

    test_ids: list[str] = []
    has_load_error = False

    def collect_ids(node: object) -> None:
        nonlocal has_load_error
        if isinstance(node, unittest.TestSuite):
            for child in node:
                collect_ids(child)
            return
        if type(node).__name__ == "_FailedTest":
            has_load_error = True
        test_ids.append(node.id())  # type: ignore[attr-defined]

    collect_ids(suite)
    if not test_ids:
        sys.stderr.write("No script tests found under tests/scripts.\n")
        return 1

    started = time.monotonic()
    if has_load_error or workers == 1 or len(test_ids) <= 1:
        buf = io.StringIO()
        result = unittest.TextTestRunner(stream=buf, verbosity=1 if quiet else 2).run(suite)
        elapsed = time.monotonic() - started
        if not result.wasSuccessful():
            sys.stderr.write(buf.getvalue())
            return 1
        if not quiet:
            sys.stdout.write(buf.getvalue())
        print(f"Ran {len(test_ids)} script test(s) across 1 worker(s) in {elapsed:.2f}s.")
        return 0

    ordered_ids = sorted(
        test_ids,
        key=lambda test_id: HEAVY_SCRIPT_TEST_PRIORITY.get(test_id.split(".", 1)[0], 4),
    )
    worker_count = min(workers, len(ordered_ids))
    work_queue: queue.Queue[str] = queue.Queue()
    for test_id in ordered_ids:
        work_queue.put(test_id)

    active_lock = threading.Lock()
    active_procs: set[subprocess.Popen[str]] = set()
    results_lock = threading.Lock()
    failures: list[str] = []
    outputs: list[str] = []

    def signal_proc(proc: subprocess.Popen[str], sig: int) -> None:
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

    def terminate_active() -> None:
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

    def on_signal(signum: int, _frame: object) -> None:
        terminate_active()
        raise SystemExit(128 + signum)

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            signal.signal(sig, on_signal)

    def spawn_worker_proc() -> subprocess.Popen[str]:
        env = os.environ.copy()
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        existing_pythonpath = env.get("PYTHONPATH", "")
        base_paths = f"{start_dir.resolve()}{os.pathsep}{repo_cwd}"
        env["PYTHONPATH"] = (
            f"{base_paths}{os.pathsep}{existing_pythonpath}"
            if existing_pythonpath
            else base_paths
        )
        cmd = [
            sys.executable,
            "-B",
            "-c",
            WORKER_BOOTSTRAP_CODE,
            "1" if quiet else "0",
            RESULT_SENTINEL,
        ]
        popen_kwargs: dict[str, object] = {}
        if os.name == "posix":
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            **popen_kwargs,  # type: ignore[arg-type]
        )
        with active_lock:
            active_procs.add(proc)
        return proc

    def close_worker_proc(proc: subprocess.Popen[str] | None) -> None:
        if proc is None:
            return
        try:
            if proc.stdin is not None and not proc.stdin.closed:
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            signal_proc(proc, signal.SIGTERM)
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                signal_proc(proc, getattr(signal, "SIGKILL", signal.SIGTERM))
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    pass
        except OSError:
            pass
        finally:
            with active_lock:
                active_procs.discard(proc)

    def run_worker() -> None:
        proc: subprocess.Popen[str] | None = None
        try:
            while True:
                try:
                    test_id = work_queue.get_nowait()
                except queue.Empty:
                    break
                if proc is None or proc.poll() is not None:
                    close_worker_proc(proc)
                    proc = spawn_worker_proc()
                try:
                    assert proc.stdin is not None
                    assert proc.stdout is not None
                    proc.stdin.write(test_id + "\n")
                    proc.stdin.flush()
                except OSError as error:
                    with results_lock:
                        failures.append(f"Worker stdin failed while dispatching {test_id}: {error}\n")
                    close_worker_proc(proc)
                    proc = None
                    continue
                extra_lines: list[str] = []
                payload: dict[str, object] | None = None
                while True:
                    line = proc.stdout.readline()
                    if not line:
                        break
                    if line.startswith(RESULT_SENTINEL):
                        try:
                            payload = json.loads(line[len(RESULT_SENTINEL) :])
                        except json.JSONDecodeError as error:
                            extra_lines.append(f"Malformed worker result for {test_id}: {error}\n")
                        break
                    extra_lines.append(line)
                if payload is None:
                    rc = proc.wait()
                    detail = "".join(extra_lines)
                    with results_lock:
                        failures.append(
                            f"Worker exited unexpectedly while running {test_id} (exit {rc}):\n{detail}\n"
                        )
                    close_worker_proc(proc)
                    proc = None
                    continue
                combined_output = "".join(extra_lines) + str(payload.get("output", ""))
                with results_lock:
                    if not payload.get("ok"):
                        failures.append(combined_output)
                    elif not quiet:
                        outputs.append(combined_output)
        finally:
            close_worker_proc(proc)

    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=worker_count) as pool:
            worker_futures = [pool.submit(run_worker) for _ in range(worker_count)]
            for future in worker_futures:
                future.result()
    finally:
        terminate_active()

    elapsed = time.monotonic() - started
    if failures:
        for output in failures:
            sys.stderr.write(output)
        return 1
    if not quiet:
        for output in outputs:
            sys.stdout.write(output)
    print(f"Ran {len(test_ids)} script test(s) across {worker_count} worker(s) in {elapsed:.2f}s.")
    return 0


def cmd_rust_failure_log(argv: list[str]) -> int:
    """Extracts compact failure diagnostics from a captured Rust verification log."""
    if not argv:
        sys.stderr.write("Usage: _verify_helpers.py rust-failure-log <log_file>\n")
        return 2
    log_path = pathlib.Path(argv[0])
    raw_lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
    if not raw_lines:
        return 0

    sections: list[list[str]] = []
    current: list[str] = []
    for line in raw_lines:
        if RUST_HEADER_RE.match(line) and current:
            sections.append(current)
            current = [line]
        else:
            current.append(line)
    if current:
        sections.append(current)

    def section_passed(lines: list[str]) -> bool:
        for item in reversed(lines):
            stripped = item.strip()
            if not stripped:
                continue
            return stripped.startswith("-> OK (")
        return False

    failing_sections = [sec for sec in sections if not section_passed(sec)]
    if not failing_sections:
        failing_sections = [sections[-1]]

    emitted: list[str] = []
    for sec in failing_sections:
        body_start = 0
        if sec and RUST_HEADER_RE.match(sec[0]):
            emitted.append(sec[0])
            body_start = 1
        sec_diag: list[str] = []
        in_failures = False
        in_diag = False
        in_diff = False
        for line in sec[body_start:]:
            stripped = line.strip()
            if stripped == "failures:":
                in_failures = True
                in_diag = False
                in_diff = False
                sec_diag.append(line)
                continue
            if in_failures:
                sec_diag.append(line)
                if stripped.startswith("test result:"):
                    in_failures = False
                continue
            if stripped.startswith("Diff in "):
                in_diff = True
                in_diag = False
                sec_diag.append(line)
                continue
            if in_diff:
                if RUST_NOISE_RE.match(stripped):
                    in_diff = False
                else:
                    sec_diag.append(line)
                    continue
            if RUST_DIAG_START_RE.match(stripped):
                sec_diag.append(line)
                in_diag = not stripped.startswith(("WARNING:", "NOTE:", "test result: FAILED"))
                continue
            if in_diag:
                if not stripped or RUST_NOISE_RE.match(stripped):
                    in_diag = False
                    continue
                if (
                    line.startswith((" ", "\t"))
                    or stripped.startswith(("-->", "|", "=", "...", "note:", "help:"))
                    or RUST_LINE_NO_RE.match(stripped)
                ):
                    sec_diag.append(line)
                else:
                    in_diag = False
        if sec_diag:
            emitted.extend(sec_diag)
        else:
            fallback = [
                line
                for line in sec[body_start:]
                if line.strip() and not RUST_DOTS_RE.fullmatch(line.strip())
            ]
            emitted.extend(fallback[-80:])

    for line in emitted:
        print(line)
    if len(emitted) < len(raw_lines):
        print("(quiet failure summary; rerun with --verbose for full raw log)")
    return 0


def cmd_sort_by_size(argv: list[str]) -> int:
    """Outputs file paths sorted descending by byte size (preserving input order on ties)."""
    sized: list[tuple[int, int, str]] = []
    for idx, file_path in enumerate(argv):
        try:
            size = pathlib.Path(file_path).stat().st_size
        except OSError:
            size = 0
        sized.append((-size, idx, file_path))
    sized.sort()
    for _, _, file_path in sized:
        print(file_path)
    return 0


def cmd_render_commands() -> int:
    """Renders runnable verification commands from impact-scope.py JSON read on stdin."""
    raw = sys.stdin.read()
    if not raw.strip():
        return 0
    plan = json.loads(raw)
    commands: list[str] = []
    if plan.get("check_full_rules"):
        commands.append("python3 -B scripts/check-rules.py")
    elif plan.get("rule_paths"):
        joined = " ".join(shlex.quote(path) for path in plan["rule_paths"])
        commands.append(f"python3 -B scripts/check-rules.py --paths {joined}")
    if plan.get("shell_check_files"):
        for script_path in plan["shell_check_files"]:
            commands.append(f"bash -n {shlex.quote(script_path)}")
    if plan.get("run_tsc"):
        commands.append("tsc --noEmit -p jsconfig.json")
        commands.append("tsc --noEmit -p jsconfig.strict.json")
    if plan.get("script_tests"):
        joined = " ".join(shlex.quote(path) for path in plan["script_tests"])
        commands.append(f"python3 -B scripts/_verify_helpers.py script-tests 4 1 {joined}")
    if plan.get("js_tests"):
        joined = " ".join(shlex.quote(path) for path in plan["js_tests"])
        commands.append(f"node --test --test-force-exit --test-timeout=60000 {joined}")
    rust_crates = plan.get("rust_crates") or []
    if rust_crates:
        pkg_flags = " ".join(f"-p {shlex.quote(crate)}" for crate in rust_crates)
        commands.append(f"cargo fmt {pkg_flags} -- --check")
        commands.append(f"cargo clippy {pkg_flags} --all-targets -- -D warnings")
        for crate in plan.get("no_default_features_crates") or []:
            commands.append(
                f"cargo clippy -p {shlex.quote(crate)} --no-default-features --all-targets -- -D warnings"
            )
        rustdoc_crates = plan.get("rustdoc_crates") or []
        if rustdoc_crates:
            doc_flags = " ".join(f"-p {shlex.quote(crate)}" for crate in rustdoc_crates)
            commands.append(f"RUSTDOCFLAGS='-D warnings' cargo doc {doc_flags} --no-deps")
        commands.append(f"cargo test {pkg_flags} --lib --tests --no-fail-fast")
    if plan.get("rust_wasm"):
        commands.append(
            "cargo test --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --no-fail-fast"
        )
    for command in commands:
        print(command)
    return 0


def cmd_write_summary(argv: list[str]) -> int:
    """Atomically writes a structured JSON verification summary from CLI metadata and track rows."""
    if len(argv) < 7:
        sys.stderr.write(
            "Usage: _verify_helpers.py write-summary <out_path> <mode> <status> <exit_code> "
            "<elapsed_secs> <fail_fast_0_or_1> <memory_cap> [name|status|rc|elapsed|hint ...]\n"
        )
        return 2
    out_path = pathlib.Path(argv[0])
    mode = argv[1]
    status = argv[2]
    exit_code = int(argv[3])
    elapsed_secs = float(argv[4])
    fail_fast = argv[5] in ("1", "true")
    memory_cap = argv[6] or None
    tracks: list[dict[str, object]] = []
    for raw_row in argv[7:]:
        parts = raw_row.split("\t", 4)
        while len(parts) < 5:
            parts.append("")
        name, track_status, rc_text, dur_text, hint = parts
        track_obj: dict[str, object] = {
            "elapsed_secs": float(dur_text) if dur_text else 0.0,
            "exit_code": int(rc_text) if rc_text else 0,
            "name": name,
            "status": track_status,
        }
        if hint:
            track_obj["rerun_hint"] = hint
        tracks.append(track_obj)

    payload = {
        "elapsed_secs": elapsed_secs,
        "exit_code": exit_code,
        "fail_fast": fail_fast,
        "memory_cap": memory_cap,
        "mode": mode,
        "schema_version": 1,
        "status": status,
        "tracks": tracks,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{out_path.name}.",
        suffix=".tmp",
        dir=str(out_path.parent),
    )
    tmp_path = pathlib.Path(tmp_name)
    try:
        os.close(fd)
        tmp_path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
        os.replace(tmp_path, out_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return 0


def main(argv: list[str] | None = None) -> int:
    """Dispatches scripts/_verify_helpers.py subcommands."""
    args = sys.argv[1:] if argv is None else argv
    if not args:
        sys.stderr.write(
            "Usage: _verify_helpers.py <workspace-stamp|script-tests|rust-failure-log|"
            "sort-by-size|render-commands|write-summary> [args...]\n"
        )
        return 2
    subcommand = args[0]
    rest = args[1:]
    if subcommand == "workspace-stamp":
        return cmd_workspace_stamp()
    if subcommand == "script-tests":
        return cmd_script_tests(rest)
    if subcommand == "rust-failure-log":
        return cmd_rust_failure_log(rest)
    if subcommand == "sort-by-size":
        return cmd_sort_by_size(rest)
    if subcommand == "render-commands":
        return cmd_render_commands()
    if subcommand == "write-summary":
        return cmd_write_summary(rest)
    sys.stderr.write(f"Unknown _verify_helpers.py subcommand: {subcommand}\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
