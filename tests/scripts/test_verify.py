#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Integration tests for scripts/verify.sh scoped --changed, --since, --mode, and quiet output."""

from __future__ import annotations

import os
import pathlib
import shutil
import stat
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

SCRIPT_TESTS_DIR = str(pathlib.Path(__file__).resolve().parent)
if SCRIPT_TESTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_TESTS_DIR)

from shell_helpers import CommandExecutionError, resolve_bash_executable, run_cmd

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
VERIFY_SCRIPT = REPO_ROOT / "scripts" / "verify.sh"
IMPACT_SCRIPT = REPO_ROOT / "scripts" / "impact-scope.py"
REPORTER_SCRIPT = REPO_ROOT / "scripts" / "node-test-reporter.mjs"
BASH_EXECUTABLE = resolve_bash_executable()


class VerifySinceScopedTests(unittest.TestCase):
    """Verifies scripts/verify.sh automated impact scoping, modes, quiet output, and tsc checks."""

    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-verify-since-")
        self.repo_dir = pathlib.Path(self._temp_dir.name).resolve()

        run_cmd(["git", "init", "-b", "main"], cwd=self.repo_dir)
        run_cmd(["git", "config", "user.name", "Test User"], cwd=self.repo_dir)
        run_cmd(["git", "config", "user.email", "test@example.com"], cwd=self.repo_dir)

        scripts_dir = self.repo_dir / "scripts"
        scripts_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(VERIFY_SCRIPT, scripts_dir / "verify.sh")
        shutil.copy2(IMPACT_SCRIPT, scripts_dir / "impact-scope.py")
        shutil.copy2(REPORTER_SCRIPT, scripts_dir / "node-test-reporter.mjs")
        (scripts_dir / "check-rules.py").write_text(
            "#!/usr/bin/env python3\n"
            "import sys\n"
            'print("STUB_RULES_ARGS:" + " ".join(sys.argv[1:]))\n',
            encoding="utf-8",
            newline="\n",
        )
        # Minimal Cargo workspace manifests so impact-scope.py resolves the Cargo DAG.
        (self.repo_dir / "Cargo.toml").write_text(
            "[workspace]\n"
            'members = ["crates/stratomicon-plugin", "crates/stratomicon-core", "crates/stratomicon-protocol", "crates/stratomicon-server", "crates/stratomicon-app"]\n',
            encoding="utf-8",
            newline="\n",
        )
        for crate_name, dep_lines in (
            ("stratomicon-plugin", ""),
            ("stratomicon-core", 'stratomicon-plugin = { path = "../stratomicon-plugin" }\n'),
            ("stratomicon-protocol", 'stratomicon-core = { path = "../stratomicon-core" }\n'),
            ("stratomicon-server", 'stratomicon-protocol = { path = "../stratomicon-protocol" }\n'),
            ("stratomicon-app", 'stratomicon-server = { path = "../stratomicon-server" }\n'),
        ):
            crate_dir = self.repo_dir / "crates" / crate_name
            crate_dir.mkdir(parents=True, exist_ok=True)
            (crate_dir / "Cargo.toml").write_text(
                f'[package]\nname = "{crate_name}"\nversion = "0.1.0"\n'
                f"[dependencies]\n{dep_lines}",
                encoding="utf-8",
                newline="\n",
            )

        tests_dir = self.repo_dir / "tests" / "frontend"
        tests_dir.mkdir(parents=True, exist_ok=True)
        (tests_dir / "sample_branch.test.mjs").write_text(
            'import test from "node:test";\n'
            'import assert from "node:assert/strict";\n'
            'test("sample branch test passes", () => { assert.equal(1, 1); });\n',
            encoding="utf-8",
            newline="\n",
        )
        (tests_dir / "api_contract.test.mjs").write_text(
            'import test from "node:test";\n'
            'import assert from "node:assert/strict";\n'
            'test("api contract stub passes", () => { assert.equal(1, 1); });\n',
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "tests" / "scripts").mkdir(parents=True, exist_ok=True)
        (self.repo_dir / "tests" / "scripts" / "test_stub.py").write_text(
            "import unittest\n"
            "class StubTest(unittest.TestCase):\n"
            "    def test_ok(self):\n"
            "        self.assertTrue(True)\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "docs").mkdir(parents=True, exist_ok=True)
        (self.repo_dir / "docs" / "note.md").write_text("# Note\n", encoding="utf-8", newline="\n")

        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Initial commit"], cwd=self.repo_dir)

    def tearDown(self) -> None:
        self._temp_dir.cleanup()

    def test_since_detects_committed_branch_changes_and_quiet_vs_verbose_output(self) -> None:
        """--since main detects committed branch diffs and uses compact reporter unless --verbose."""
        run_cmd(["git", "checkout", "-b", "wt/demo"], cwd=self.repo_dir)
        (self.repo_dir / "tests" / "frontend" / "sample_branch.test.mjs").write_text(
            'import test from "node:test";\n'
            'import assert from "node:assert/strict";\n'
            'test("updated branch test passes", () => { assert.equal(2, 2); });\n',
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Update frontend test"], cwd=self.repo_dir)

        plain = run_cmd([BASH_EXECUTABLE, "scripts/verify.sh", "--changed"], cwd=self.repo_dir)
        self.assertIn("No modified or untracked workspace files detected", plain.stdout)

        # Default quiet mode uses compact 1-line summary reporter.
        since_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed", "--since", "main"],
            cwd=self.repo_dir,
        )
        self.assertIn("js-tests:     1 file(s)", since_res.stdout)
        self.assertIn("STUB_RULES_ARGS:--paths tests/frontend/sample_branch.test.mjs", since_res.stdout)
        self.assertIn("Frontend tests PASSED: 1 passed, 0 failed", since_res.stdout)

        # --verbose emits full passing test names.
        verbose_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed", "--since", "main", "--verbose"],
            cwd=self.repo_dir,
        )
        self.assertIn("updated branch test passes", verbose_res.stdout)

        # Standalone --since main implies --changed and picks up uncommitted doc edits too.
        (self.repo_dir / "docs" / "note.md").write_text("# Updated Note\n", encoding="utf-8", newline="\n")
        combined = run_cmd([BASH_EXECUTABLE, "scripts/verify.sh", "--since", "main"], cwd=self.repo_dir)
        self.assertIn("rules:        full", combined.stdout)
        self.assertIn("js-tests:     1 file(s)", combined.stdout)

    def test_compact_reporter_prints_full_failure_details(self) -> None:
        """Compact node-test-reporter.mjs prints failing file, test name, and assertion on failure."""
        failing = self.repo_dir / "tests" / "frontend" / "fail_demo.test.mjs"
        failing.write_text(
            'import test from "node:test";\n'
            'import assert from "node:assert/strict";\n'
            'test("intentional red check", () => { assert.equal(1, 2, "expected mismatch marker"); });\n',
            encoding="utf-8",
            newline="\n",
        )
        res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertNotEqual(res.returncode, 0)
        combined = f"{res.stdout}\n{res.stderr}"
        self.assertIn("FAIL tests/frontend/fail_demo.test.mjs :: intentional red check", combined)
        self.assertIn("expected mismatch marker", combined)
        self.assertIn("Frontend tests FAILED: 0 passed, 1 failed", combined)

    def test_since_rejects_invalid_ref_and_incompatible_modes(self) -> None:
        """--since and --mode validate arguments and reject incompatible flag combinations."""
        bad_ref = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed", "--since", "nonexistent-ref"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(bad_ref.returncode, 2)
        self.assertIn("nonexistent-ref", bad_ref.stderr)

        with_full = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--full", "--since", "main"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(with_full.returncode, 2)

        with_push = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--push", "--mode", "merge"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(with_push.returncode, 2)

        with_fast = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--fast", "--since", "main"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(with_fast.returncode, 2)

        bad_mode = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--mode", "unknown"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(bad_mode.returncode, 2)

    def test_explain_scope_maps_core_plugin_manifests_and_pure_ui_edits(self) -> None:
        """Pure plugin UI edits stay JS-scoped while rulesets/manifests/seeds fan out to Rust crates."""
        ui_file = self.repo_dir / "plugins" / "core" / "app-docs" / "ui" / "view.js"
        ui_file.parent.mkdir(parents=True, exist_ok=True)
        ui_file.write_text("export const ok = true;\n", encoding="utf-8", newline="\n")
        ui_res = run_cmd([BASH_EXECUTABLE, "scripts/verify.sh", "--explain-scope"], cwd=self.repo_dir)
        self.assertIn("tsc:          enabled", ui_res.stdout)
        self.assertNotIn("rust-crates:", ui_res.stdout)
        ui_file.unlink()

        for rel_path in (
            "plugins/core/app-docs/plugin.nom",
            "plugins/core/app-docs/rulesets/document.nom",
            "plugins/core/app-docs/assets/starter/Welcome.nom",
            "plugins/core/app-docs/views/summary.nom",
        ):
            target = self.repo_dir / rel_path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("NOM 1.0.0\n", encoding="utf-8", newline="\n")
            res = run_cmd(
                [BASH_EXECUTABLE, "scripts/verify.sh", "--explain-scope"],
                cwd=self.repo_dir,
            )
            self.assertIn(
                "rust-crates:  stratomicon-app stratomicon-core stratomicon-plugin stratomicon-server",
                res.stdout,
                f"expected Rust crates for {rel_path}, got:\n{res.stdout}\n{res.stderr}",
            )
            target.unlink()

    def test_changed_maps_relocated_frontend_types_and_strict_jsconfig(self) -> None:
        """Changes under types/frontend/ and root jsconfig.strict.json trigger tsc and contract tests."""
        dts_file = self.repo_dir / "types" / "frontend" / "runtime_transport.d.ts"
        dts_file.parent.mkdir(parents=True, exist_ok=True)
        dts_file.write_text("interface StratomiconTransport {}\n", encoding="utf-8", newline="\n")
        dts_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--explain-scope"],
            cwd=self.repo_dir,
        )
        self.assertIn("tsc:          enabled", dts_res.stdout)
        self.assertIn("js-tests:     1 file(s)", dts_res.stdout)
        dts_file.unlink()

        strict_cfg = self.repo_dir / "jsconfig.strict.json"
        strict_cfg.write_text('{"extends": "./jsconfig.json"}\n', encoding="utf-8", newline="\n")
        strict_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--explain-scope"],
            cwd=self.repo_dir,
        )
        self.assertIn("tsc:          enabled", strict_res.stdout)
        strict_cfg.unlink()

    def test_js_typecheck_requires_tsc_by_default_and_checks_pinned_version(self) -> None:
        """Static JS type check fails without tsc by default, honors --allow-missing-tsc locally, and checks CI-pinned version."""
        (self.repo_dir / "jsconfig.json").write_text("{}\n", encoding="utf-8", newline="\n")
        (self.repo_dir / "jsconfig.strict.json").write_text("{}\n", encoding="utf-8", newline="\n")
        ci_workflow = self.repo_dir / ".github" / "workflows" / "ci.yml"
        ci_workflow.parent.mkdir(parents=True, exist_ok=True)
        ci_workflow.write_text(
            "jobs:\n  verify:\n    steps:\n      - run: npm install -g typescript@7.1.2\n",
            encoding="utf-8",
            newline="\n",
        )
        frontend_entry = self.repo_dir / "frontend" / "app.js"
        frontend_entry.parent.mkdir(parents=True, exist_ok=True)
        frontend_entry.write_text("export const ok = true;\n", encoding="utf-8", newline="\n")

        path_entries = os.environ.get("PATH", "").split(os.pathsep)
        path_without_tsc = os.pathsep.join(
            entry
            for entry in path_entries
            if entry
            and not (pathlib.Path(entry) / "tsc").is_file()
            and not (pathlib.Path(entry) / "tsc.cmd").is_file()
        )
        local_no_tsc_env = {"CI": "", "PATH": path_without_tsc}

        missing_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env=local_no_tsc_env,
            check=False,
        )
        self.assertEqual(missing_res.returncode, 1)
        self.assertIn("npm install -g typescript@7.1.2", missing_res.stderr)
        self.assertIn("--allow-missing-tsc", missing_res.stderr)

        allowed_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed", "--allow-missing-tsc"],
            cwd=self.repo_dir,
            env=local_no_tsc_env,
        )
        self.assertIn("WARNING: Skipping static JS type check", allowed_res.stderr)

        rejected_full = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--full", "--allow-missing-tsc"],
            cwd=self.repo_dir,
            env=local_no_tsc_env,
            check=False,
        )
        self.assertEqual(rejected_full.returncode, 2)

        rejected_ci = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed", "--allow-missing-tsc"],
            cwd=self.repo_dir,
            env={"CI": "true", "PATH": path_without_tsc},
            check=False,
        )
        self.assertEqual(rejected_ci.returncode, 2)

        stub_bin = pathlib.Path(tempfile.mkdtemp(prefix="stratomicon-tsc-stub-"))
        self.addCleanup(shutil.rmtree, stub_bin, True)
        stub_tsc = stub_bin / "tsc"
        stub_tsc.write_text(
            "#!/usr/bin/env bash\n"
            'if [[ "${1:-}" == "--version" ]]; then\n'
            '    echo "Version ${STUB_TSC_VERSION:-7.1.2}"\n'
            "    exit 0\n"
            "fi\n"
            'echo "STUB_TSC_ARGS:$*"\n',
            encoding="utf-8",
            newline="\n",
        )
        stub_tsc.chmod(stub_tsc.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        stub_path = f"{stub_bin}{os.pathsep}{path_without_tsc}"

        matched_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path, "STUB_TSC_VERSION": "7.1.2"},
        )
        self.assertIn("STUB_TSC_ARGS:--noEmit -p jsconfig.json", matched_res.stdout)
        self.assertIn("STUB_TSC_ARGS:--noEmit -p jsconfig.strict.json", matched_res.stdout)
        self.assertNotIn("differs from pinned", matched_res.stderr)

        mismatch_local = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path, "STUB_TSC_VERSION": "6.9.0"},
        )
        self.assertIn(
            "WARNING: Active tsc (6.9.0) differs from pinned .github/workflows/ci.yml (7.1.2)",
            mismatch_local.stderr,
        )

        mismatch_ci = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"CI": "true", "PATH": stub_path, "STUB_TSC_VERSION": "6.9.0"},
            check=False,
        )
        self.assertEqual(mismatch_ci.returncode, 1)
        self.assertIn(
            "Active tsc (6.9.0) does not match pinned .github/workflows/ci.yml (7.1.2)",
            mismatch_ci.stderr,
        )

    def test_parallel_script_test_runner_passes_and_propagates_failures(self) -> None:
        """run_python_script_tests shards tests across workers, surfaces failures, and validates worker counts."""
        second_test = self.repo_dir / "tests" / "scripts" / "test_second.py"
        second_test.write_text(
            "import unittest\n"
            "class SecondStubTest(unittest.TestCase):\n"
            "    def test_passes_one(self):\n"
            "        self.assertEqual(2 + 2, 4)\n"
            "    def test_passes_two(self):\n"
            "        self.assertEqual(3 + 3, 6)\n",
            encoding="utf-8",
            newline="\n",
        )
        passed = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"STRATOMICON_SCRIPT_TEST_WORKERS": "2"},
        )
        self.assertIn("Ran 2 script test(s) across 2 worker(s)", passed.stdout)

        second_test.write_text(
            "import unittest\n"
            "class SecondStubTest(unittest.TestCase):\n"
            "    def test_fails(self):\n"
            '        self.fail("SCRIPT_TEST_FAIL_MARKER")\n',
            encoding="utf-8",
            newline="\n",
        )
        failed = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"STRATOMICON_SCRIPT_TEST_WORKERS": "2"},
            check=False,
        )
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("SCRIPT_TEST_FAIL_MARKER", failed.stderr)

        bad_workers = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"STRATOMICON_SCRIPT_TEST_WORKERS": "0"},
            check=False,
        )
        self.assertEqual(bad_workers.returncode, 2)
        second_test.unlink()

    def test_verify_script_defines_resolve_tsc_binary_and_windows_timeouts(self) -> None:
        """scripts/verify.sh defines resolve_tsc_binary, Windows-safe defaults, and signal-safe log cleanup."""
        verify_text = VERIFY_SCRIPT.read_text(encoding="utf-8")
        self.assertIn("resolve_tsc_binary()", verify_text)
        self.assertIn("MINGW*|MSYS*|CYGWIN*)", verify_text)
        self.assertIn("DEFAULT_SCRIPT_TESTS_TIMEOUT_SECS=420", verify_text)
        self.assertIn("on_parallel_verify_signal()", verify_text)
        self.assertIn("on_scoped_parallel_signal()", verify_text)

    def test_workspace_stamp_stays_stable_across_git_commit_and_invalidates_on_edit(self) -> None:
        """compute_workspace_stamp hashes workspace tree content so pre-push reuses Step 4 stamps after commit."""
        target = self.repo_dir / "docs" / "note.md"
        target.write_text("# Updated note\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "docs/note.md"], cwd=self.repo_dir)

        stamp_cmd = (
            'source <(sed -n \'/^resolve_python_cmd()/,/^}/p;/^compute_workspace_stamp()/,/^}/p\' scripts/verify.sh) '
            "&& compute_workspace_stamp"
        )
        before_commit = run_cmd([BASH_EXECUTABLE, "-c", stamp_cmd], cwd=self.repo_dir).stdout.strip()
        run_cmd(["git", "commit", "-m", "Update note"], cwd=self.repo_dir)
        after_commit = run_cmd([BASH_EXECUTABLE, "-c", stamp_cmd], cwd=self.repo_dir).stdout.strip()
        self.assertEqual(
            before_commit,
            after_commit,
            "identical workspace tree before and after git commit must share the same verify stamp",
        )

        target.write_text("# Changed again\n", encoding="utf-8", newline="\n")
        after_edit = run_cmd([BASH_EXECUTABLE, "-c", stamp_cmd], cwd=self.repo_dir).stdout.strip()
        self.assertNotEqual(after_commit, after_edit)

        untracked = self.repo_dir / "docs" / "extra.md"
        untracked.write_text("# Extra\n", encoding="utf-8", newline="\n")
        after_untracked = run_cmd([BASH_EXECUTABLE, "-c", stamp_cmd], cwd=self.repo_dir).stdout.strip()
        self.assertNotEqual(after_edit, after_untracked)


class ResolveBashExecutableTests(unittest.TestCase):
    """Verifies Windows Bash lookup skips System32/WindowsApps WSL stubs in favor of Git Bash."""

    def test_windows_lookup_skips_system32_and_windowsapps_wsl_shims(self) -> None:
        existing = {
            r"C:\Windows\System32\bash.exe",
            r"C:\Windows\SysWOW64\bash.exe",
            r"C:\Users\runneradmin\AppData\Local\Microsoft\WindowsApps\bash.exe",
            r"C:\Program Files\Git\bin\bash.exe",
        }
        resolved = resolve_bash_executable(
            os_name="nt",
            env={
                "PATH": (
                    r"C:\Windows\System32;"
                    r"C:\Windows\SysWOW64;"
                    r"C:\Users\runneradmin\AppData\Local\Microsoft\WindowsApps;"
                    r"C:\Program Files\Git\bin"
                ),
            },
            is_file=lambda candidate: candidate in existing,
            which_fn=lambda _: None,
        )
        self.assertEqual(resolved, r"C:\Program Files\Git\bin\bash.exe")

    def test_windows_lookup_falls_back_to_git_sibling_and_honors_non_wsl_override(self) -> None:
        existing = {
            r"C:\Windows\System32\bash.exe",
            r"D:\Tools\Git\usr\bin\bash.exe",
        }
        resolved = resolve_bash_executable(
            os_name="nt",
            env={
                "STRATOMICON_BASH": r"C:\Windows\System32\bash.exe",
                "PATH": r"C:\Windows\System32",
            },
            is_file=lambda candidate: candidate in existing,
            which_fn=lambda name: r"D:\Tools\Git\cmd\git.exe" if name == "git" else None,
        )
        self.assertEqual(resolved, r"D:\Tools\Git\usr\bin\bash.exe")

        for raw_override in (
            r"D:\Tools\Git\usr\bin\bash.exe",
            r"D:\Tools\Git\usr\bin\bash",
        ):
            override = resolve_bash_executable(
                os_name="nt",
                env={
                    "STRATOMICON_BASH": raw_override,
                    "PATH": r"C:\Windows\System32",
                },
                is_file=lambda candidate: candidate in existing,
                which_fn=lambda _: None,
            )
            self.assertEqual(override, r"D:\Tools\Git\usr\bin\bash.exe")

        rejected_stub = resolve_bash_executable(
            os_name="nt",
            env={
                "STRATOMICON_BASH": r"C:\Windows\System32\bash",
                "PATH": r"C:\Windows\System32",
            },
            is_file=lambda candidate: candidate in existing,
            which_fn=lambda name: r"D:\Tools\Git\cmd\git.exe" if name == "git" else None,
        )
        self.assertEqual(rejected_stub, r"D:\Tools\Git\usr\bin\bash.exe")

    def test_windows_lookup_fails_loudly_when_only_wsl_shim_exists(self) -> None:
        with self.assertRaises(FileNotFoundError):
            resolve_bash_executable(
                os_name="nt",
                env={"PATH": r"C:\Windows\System32"},
                is_file=lambda candidate: candidate == r"C:\Windows\System32\bash.exe",
                which_fn=lambda _: None,
            )

    def test_run_cmd_failure_includes_captured_stderr(self) -> None:
        with self.assertRaises(CommandExecutionError) as raised:
            run_cmd(
                [sys.executable, "-c", "import sys; sys.stderr.write('boom-detail\\n'); sys.exit(3)"],
                cwd=REPO_ROOT,
            )
        self.assertIn("boom-detail", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
