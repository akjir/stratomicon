#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Unit tests for scripts/cargo-gc.py safe Cargo target-dir garbage collection."""

from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
CARGO_GC_SCRIPT = REPO_ROOT / "scripts" / "cargo-gc.py"


def load_cargo_gc_module():
    """Loads scripts/cargo-gc.py directly for lock and discovery unit tests."""
    spec = importlib.util.spec_from_file_location("stratomicon_cargo_gc_unit", CARGO_GC_SCRIPT)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {CARGO_GC_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CARGO_GC = load_cargo_gc_module()


def set_mtime_hours_ago(path: pathlib.Path, hours_ago: float) -> None:
    """Sets file or directory mtime to `hours_ago` before now."""
    target_time = time.time() - (hours_ago * 3600.0)
    os.utime(path, (target_time, target_time))


class CargoGcTests(unittest.TestCase):
    """Verifies scripts/cargo-gc.py prunes stale hashed workspace artifacts safely."""

    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-cargo-gc-")
        self.target_dir = pathlib.Path(self._temp_dir.name).resolve() / "cargo"
        self.target_dir.mkdir(parents=True, exist_ok=True)
        (self.target_dir / "CACHEDIR.TAG").write_text(
            "Signature: 8a477f597d28d172789f06886806bc55\n",
            encoding="utf-8",
            newline="\n",
        )

    def tearDown(self) -> None:
        self._temp_dir.cleanup()

    def _run_gc(self, *args: str) -> tuple[int, dict[str, object] | str, str]:
        proc = subprocess.run(
            [
                sys.executable,
                str(CARGO_GC_SCRIPT),
                "--target-dir",
                str(self.target_dir),
                "--json",
                *args,
            ],
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        parsed: dict[str, object] | str = proc.stdout
        if proc.returncode == 0 and proc.stdout.strip():
            parsed = json.loads(proc.stdout)
        return proc.returncode, parsed, proc.stderr

    def test_prunes_stale_incremental_build_and_workspace_deps_while_preserving_third_party(self) -> None:
        debug_dir = self.target_dir / "debug"
        inc_dir = debug_dir / "incremental"
        build_dir = debug_dir / "build"
        deps_dir = debug_dir / "deps"
        for sub in (inc_dir, build_dir, deps_dir):
            sub.mkdir(parents=True, exist_ok=True)

        # Incremental: 3 old + 1 newest for stratomicon_core.
        for idx, hours in enumerate((48.0, 24.0, 10.0, 0.1)):
            entry = inc_dir / f"stratomicon_core-hash000{idx}"
            entry.mkdir()
            payload = entry / "s-cache.bin"
            payload.write_bytes(b"x" * 4096)
            set_mtime_hours_ago(payload, hours)
            set_mtime_hours_ago(entry, hours)

        # Build: 3 old + 2 recent with out/ for stratomicon-app.
        for idx, hours in enumerate((72.0, 48.0, 24.0, 2.0, 0.05)):
            entry = build_dir / f"stratomicon-app-0123456789abcde{idx}"
            (entry / "out").mkdir(parents=True)
            blob = entry / "out" / "embedded.deflate"
            blob.write_bytes(b"y" * 8192)
            set_mtime_hours_ago(blob, hours)
            set_mtime_hours_ago(entry / "out", hours)
            set_mtime_hours_ago(entry, hours)

        # Deps: 3 old + 2 newest workspace rlibs, plus 3 old third-party rlibs (must survive!).
        for idx, hours in enumerate((72.0, 48.0, 24.0, 0.5, 0.05)):
            ws_rlib = deps_dir / f"libstratomicon_core-0123456789abcde{idx}.rlib"
            ws_rlib.write_bytes(b"z" * 2048)
            set_mtime_hours_ago(ws_rlib, hours)

        third_party = deps_dir / "libwasmi-abcdef0123456789.rlib"
        third_party.write_bytes(b"w" * 2048)
        set_mtime_hours_ago(third_party, 500.0)

        # Dry-run reports reclaimable bytes without deleting anything.
        rc_dry, dry_out, dry_err = self._run_gc("--dry-run", "--min-age-hours", "1")
        self.assertEqual(rc_dry, 0, dry_err)
        assert isinstance(dry_out, dict)
        self.assertGreater(dry_out["reclaimed_bytes"], 0)
        self.assertEqual(dry_out["removed_entries"], 9)  # 3 inc + 3 build + 3 deps
        self.assertTrue((inc_dir / "stratomicon_core-hash0000").exists())

        # Real run deletes only stale workspace artifacts and preserves newest + third-party deps.
        rc_real, real_out, real_err = self._run_gc("--min-age-hours", "1")
        self.assertEqual(rc_real, 0, real_err)
        assert isinstance(real_out, dict)
        self.assertEqual(real_out["removed_entries"], 9)
        self.assertFalse((inc_dir / "stratomicon_core-hash0000").exists())
        self.assertTrue((inc_dir / "stratomicon_core-hash0003").exists())
        self.assertFalse((build_dir / "stratomicon-app-0123456789abcde0").exists())
        self.assertTrue((build_dir / "stratomicon-app-0123456789abcde3").exists())
        self.assertTrue((build_dir / "stratomicon-app-0123456789abcde4").exists())
        self.assertFalse((deps_dir / "libstratomicon_core-0123456789abcde0.rlib").exists())
        self.assertTrue((deps_dir / "libstratomicon_core-0123456789abcde4.rlib").exists())
        self.assertTrue(third_party.exists(), "third-party crate artifacts must never be deleted")

    def test_refuses_non_cargo_directory_without_marker(self) -> None:
        unsafe_dir = pathlib.Path(self._temp_dir.name).resolve() / "plain-dir"
        unsafe_dir.mkdir()
        (unsafe_dir / "important.txt").write_text("keep\n", encoding="utf-8", newline="\n")
        proc = subprocess.run(
            [sys.executable, str(CARGO_GC_SCRIPT), "--target-dir", str(unsafe_dir), "--json"],
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0)
        data = json.loads(proc.stdout)
        self.assertEqual(data["removed_entries"], 0)
        self.assertTrue((unsafe_dir / "important.txt").exists())

    def test_prunes_cargo_nested_workspace_build_hashes_and_preserves_third_party_nested(self) -> None:
        nested_ws = self.target_dir / "debug" / "build" / "stratomicon-app"
        nested_tp = self.target_dir / "debug" / "build" / "tokio"
        nested_ws.mkdir(parents=True)
        nested_tp.mkdir(parents=True)

        # 6 workspace hash dirs (keep 4 newest, prune 2 oldest).
        for idx, hours in enumerate((96.0, 72.0, 48.0, 24.0, 2.0, 0.1)):
            hdir = nested_ws / f"0123456789abcde{idx}"
            (hdir / "out").mkdir(parents=True)
            blob = hdir / "out" / "artifact.bin"
            blob.write_bytes(b"b" * 4096)
            set_mtime_hours_ago(blob, hours)
            set_mtime_hours_ago(hdir / "out", hours)
            set_mtime_hours_ago(hdir, hours)

        # 6 old third-party nested build hash dirs (must NOT be touched).
        for idx in range(6):
            hdir = nested_tp / f"fedcba987654321{idx}"
            (hdir / "out").mkdir(parents=True)
            blob = hdir / "out" / "tp.bin"
            blob.write_bytes(b"t" * 1024)
            set_mtime_hours_ago(blob, 500.0)
            set_mtime_hours_ago(hdir / "out", 500.0)
            set_mtime_hours_ago(hdir, 500.0)

        rc, out, err = self._run_gc("--min-age-hours", "1")
        self.assertEqual(rc, 0, err)
        assert isinstance(out, dict)
        self.assertEqual(out["removed_entries"], 2)
        self.assertEqual(len(list(nested_ws.iterdir())), 4)
        self.assertEqual(len(list(nested_tp.iterdir())), 6)

    @unittest.skipIf(os.name == "nt", "POSIX symlink test")
    def test_refuses_symlinked_target_dir(self) -> None:
        inc_dir = self.target_dir / "debug" / "incremental"
        inc_dir.mkdir(parents=True)
        for idx in range(3):
            entry = inc_dir / f"stratomicon_core-deadbeef0{idx}"
            entry.mkdir()
            (entry / "data.bin").write_bytes(b"z" * 1024)
            set_mtime_hours_ago(entry, 48.0)

        link_dir = pathlib.Path(self._temp_dir.name).resolve() / "symlink-cargo"
        link_dir.symlink_to(self.target_dir)
        proc = subprocess.run(
            [sys.executable, str(CARGO_GC_SCRIPT), "--target-dir", str(link_dir), "--min-age-hours", "0", "--json"],
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["removed_entries"], 0)
        self.assertEqual(len(list(inc_dir.iterdir())), 3)

    def test_accepts_preexisting_cargo_target_with_rustc_info_marker(self) -> None:
        rustc_target = pathlib.Path(self._temp_dir.name).resolve() / "precreated-target"
        inc_dir = rustc_target / "debug" / "incremental"
        inc_dir.mkdir(parents=True)
        (rustc_target / ".rustc_info.json").write_text('{"rustc_fingerprint":1}\n', encoding="utf-8", newline="\n")
        for idx, hours in enumerate((48.0, 24.0, 0.1)):
            entry = inc_dir / f"stratomicon_core-deadbeef0{idx}"
            entry.mkdir()
            payload = entry / "s-cache.bin"
            payload.write_bytes(b"a" * 2048)
            set_mtime_hours_ago(payload, hours)
            set_mtime_hours_ago(entry, hours)

        proc = subprocess.run(
            [sys.executable, str(CARGO_GC_SCRIPT), "--target-dir", str(rustc_target), "--min-age-hours", "1", "--json"],
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["skipped_unmarked"], [])
        self.assertEqual(data["removed_entries"], 2)
        self.assertEqual(len(list(inc_dir.iterdir())), 1)

    @unittest.skipIf(os.name != "posix", "POSIX flock test")
    def test_skips_target_dir_when_profile_cargo_lock_is_held(self) -> None:
        import fcntl

        debug_dir = self.target_dir / "debug"
        inc_dir = debug_dir / "incremental"
        inc_dir.mkdir(parents=True)
        for idx in range(3):
            entry = inc_dir / f"stratomicon_core-cafe000{idx}"
            entry.mkdir()
            payload = entry / "s-cache.bin"
            payload.write_bytes(b"b" * 1024)
            set_mtime_hours_ago(payload, 48.0)
            set_mtime_hours_ago(entry, 48.0)

        lock_file = debug_dir / ".cargo-lock"
        lock_file.write_bytes(b"")
        with lock_file.open("rb+") as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                rc, out, err = self._run_gc("--min-age-hours", "0")
                self.assertEqual(rc, 0, err)
                assert isinstance(out, dict)
                self.assertEqual(out["removed_entries"], 0)
                self.assertEqual(len(out["skipped_locked"]), 1)
                self.assertEqual(len(list(inc_dir.iterdir())), 3)
            finally:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

    def test_is_lock_file_held_fails_closed_on_permission_and_os_errors(self) -> None:
        missing = self.target_dir / "missing.cargo-lock"
        self.assertFalse(CARGO_GC._is_lock_file_held(missing))

        lock_file = self.target_dir / ".cargo-lock"
        lock_file.write_bytes(b"")
        with mock.patch.object(CARGO_GC, "_open_lock_handle", side_effect=PermissionError("denied")):
            self.assertTrue(CARGO_GC._is_lock_file_held(lock_file))
        with mock.patch.object(CARGO_GC, "_open_lock_handle", side_effect=OSError("io error")):
            self.assertTrue(CARGO_GC._is_lock_file_held(lock_file))

        if os.name != "nt":
            symlink_lock = self.target_dir / "sym.cargo-lock"
            symlink_lock.symlink_to(lock_file)
            self.assertTrue(CARGO_GC._is_lock_file_held(symlink_lock))

    @unittest.skipIf(os.name != "posix", "POSIX flock hold test")
    def test_hold_cargo_target_locks_holds_exclusive_lock_until_exit(self) -> None:
        debug_dir = self.target_dir / "debug"
        debug_dir.mkdir(parents=True)
        with CARGO_GC.hold_cargo_target_locks(self.target_dir, [debug_dir], dry_run=False) as acquired:
            self.assertTrue(acquired)
            # While GC holds the context manager, another non-blocking probe sees the target as locked.
            self.assertTrue(CARGO_GC._is_lock_file_held(self.target_dir / ".cargo-lock"))
        self.assertFalse(CARGO_GC._is_lock_file_held(self.target_dir / ".cargo-lock"))

    def test_prunes_strat_plugin_and_cli_integration_deps_and_discovers_wasm_siblings(self) -> None:
        deps_dir = self.target_dir / "debug" / "deps"
        deps_dir.mkdir(parents=True)
        for prefix in ("strat_plugin", "cli_integration"):
            for idx, hours in enumerate((48.0, 24.0, 0.2, 0.05)):
                dep_file = deps_dir / f"{prefix}-0123456789abcde{idx}"
                dep_file.write_bytes(b"p" * 1024)
                set_mtime_hours_ago(dep_file, hours)

        rc, out, err = self._run_gc("--min-age-hours", "1")
        self.assertEqual(rc, 0, err)
        assert isinstance(out, dict)
        self.assertEqual(out["removed_entries"], 4)
        self.assertFalse((deps_dir / "strat_plugin-0123456789abcde0").exists())
        self.assertTrue((deps_dir / "strat_plugin-0123456789abcde3").exists())
        self.assertFalse((deps_dir / "cli_integration-0123456789abcde0").exists())
        self.assertTrue((deps_dir / "cli_integration-0123456789abcde3").exists())

        with tempfile.TemporaryDirectory(prefix="stratomicon-wt-disc-") as tmp:
            base = pathlib.Path(tmp)
            fake_repo = base / "stratomicon"
            fake_repo.mkdir()
            wt_dir = base / "stratomicon-wt"
            (wt_dir / ".target").mkdir(parents=True)
            (wt_dir / ".target-wasm").mkdir(parents=True)
            (wt_dir / "extra-wasm").mkdir(parents=True)
            discovered = CARGO_GC.default_target_dirs(fake_repo)
            self.assertIn(wt_dir / ".target", discovered)
            self.assertIn(wt_dir / ".target-wasm", discovered)
            self.assertIn(wt_dir / "extra-wasm", discovered)


if __name__ == "__main__":
    unittest.main()
