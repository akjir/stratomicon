#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Integration tests for scripts/verify.sh scoped --changed, --since, --mode, and quiet output."""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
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

    _template_temp_dir: tempfile.TemporaryDirectory[str]
    _template_repo_dir: pathlib.Path

    @classmethod
    def setUpClass(cls) -> None:
        cls._template_temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-verify-tpl-")
        template_repo = pathlib.Path(cls._template_temp_dir.name).resolve() / "repo"
        template_repo.mkdir(parents=True, exist_ok=True)
        cls._template_repo_dir = template_repo

        run_cmd(["git", "init", "-b", "main"], cwd=template_repo)
        run_cmd(["git", "config", "user.name", "Test User"], cwd=template_repo)
        run_cmd(["git", "config", "user.email", "test@example.com"], cwd=template_repo)

        scripts_dir = template_repo / "scripts"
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
        (template_repo / "Cargo.toml").write_text(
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
            crate_dir = template_repo / "crates" / crate_name
            crate_dir.mkdir(parents=True, exist_ok=True)
            (crate_dir / "Cargo.toml").write_text(
                f'[package]\nname = "{crate_name}"\nversion = "0.1.0"\n'
                f"[dependencies]\n{dep_lines}",
                encoding="utf-8",
                newline="\n",
            )

        tests_dir = template_repo / "tests" / "frontend"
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
        (template_repo / "tests" / "scripts").mkdir(parents=True, exist_ok=True)
        (template_repo / "tests" / "scripts" / "test_stub.py").write_text(
            "import unittest\n"
            "class StubTest(unittest.TestCase):\n"
            "    def test_ok(self):\n"
            "        self.assertTrue(True)\n",
            encoding="utf-8",
            newline="\n",
        )
        (template_repo / "docs").mkdir(parents=True, exist_ok=True)
        (template_repo / "docs" / "note.md").write_text("# Note\n", encoding="utf-8", newline="\n")

        run_cmd(["git", "add", "-A"], cwd=template_repo)
        run_cmd(["git", "commit", "-m", "Initial commit"], cwd=template_repo)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._template_temp_dir.cleanup()

    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-verify-since-")
        self.repo_dir = pathlib.Path(self._temp_dir.name).resolve() / "repo"
        shutil.copytree(self._template_repo_dir, self.repo_dir)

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

        bad_crate_ref = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--crate", "core", "--since", "nonexistent-ref"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(bad_crate_ref.returncode, 2)
        self.assertIn("nonexistent-ref", bad_crate_ref.stderr)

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

    def _make_stub_bin(self, scripts: dict[str, str]) -> pathlib.Path:
        """Creates an executable directory of stub commands and registers cleanup."""
        stub_dir = pathlib.Path(tempfile.mkdtemp(prefix="stratomicon-verify-stubs-"))
        self.addCleanup(shutil.rmtree, stub_dir, True)
        for name, body in scripts.items():
            target = stub_dir / name
            target.write_text(body, encoding="utf-8", newline="\n")
            target.chmod(target.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        return stub_dir

    def test_cli_validation_flags_staged_message_changed_with_crate_and_cross(self) -> None:
        """Validates mutually exclusive flags, empty values, timeout envs, --changed+--crate, and --cross."""
        for bad_args, extra_env in (
            (["--fast", "--e2e"], {}),
            (["--fast", "--if-dirty"], {}),
            (["--since", ""], {}),
            (["--crate", ""], {}),
            (["--frontend", ""], {}),
            (["--plugin", ""], {}),
            (["--changed"], {"STRATOMICON_STEP_TIMEOUT_SECS": "0"}),
            (["--changed"], {"STRATOMICON_RULES_TIMEOUT_SECS": "abc"}),
            (["--changed"], {"STRATOMICON_E2E_TIMEOUT_SECS": "-5"}),
        ):
            res = run_cmd(
                [BASH_EXECUTABLE, "scripts/verify.sh", *bad_args],
                cwd=self.repo_dir,
                env=extra_env,
                check=False,
            )
            self.assertEqual(
                res.returncode,
                2,
                f"expected exit 2 for {bad_args} env={extra_env}, got {res.returncode}:\n{res.stdout}\n{res.stderr}",
            )

        # --staged with only unstaged edits prints a --staged-specific message.
        (self.repo_dir / "docs" / "note.md").write_text("# Unstaged\n", encoding="utf-8", newline="\n")
        staged_empty = run_cmd([BASH_EXECUTABLE, "scripts/verify.sh", "--staged"], cwd=self.repo_dir)
        self.assertIn("--staged", staged_empty.stdout)

        # --changed combined with --crate keeps Git working-tree changes alongside the crate.
        (self.repo_dir / "tests" / "frontend" / "sample_branch.test.mjs").write_text(
            'import test from "node:test";\n'
            'import assert from "node:assert/strict";\n'
            'test("changed plus crate", () => { assert.equal(1, 1); });\n',
            encoding="utf-8",
            newline="\n",
        )
        merged_scope = run_cmd(
            [
                BASH_EXECUTABLE,
                "scripts/verify.sh",
                "--changed",
                "--crate",
                "core",
                "--explain-scope",
            ],
            cwd=self.repo_dir,
        )
        self.assertIn("rust-crates:  stratomicon-core", merged_scope.stdout)
        self.assertIn("js-tests:     1 file(s)", merged_scope.stdout)

        # --cross in scoped mode populates cross-clippy and fails when target is missing.
        cross_scope = run_cmd(
            [
                BASH_EXECUTABLE,
                "scripts/verify.sh",
                "--crate",
                "core",
                "--cross",
                "--explain-scope",
            ],
            cwd=self.repo_dir,
        )
        self.assertIn("cross-clippy: stratomicon-core", cross_scope.stdout)

        stub_bin = self._make_stub_bin(
            {
                "cargo": "#!/usr/bin/env bash\nexit 0\n",
                "rustc": "#!/usr/bin/env bash\necho 'rustc 1.101.0 (stub)'\n",
                "rustup": "#!/usr/bin/env bash\necho 'x86_64-unknown-linux-gnu'\n",
            }
        )
        stub_path = f"{stub_bin}{os.pathsep}{os.environ.get('PATH', '')}"
        missing_cross = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--crate", "core", "--cross"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path},
            check=False,
        )
        self.assertNotEqual(missing_cross.returncode, 0)
        self.assertIn("not installed", missing_cross.stderr)

    def test_changed_with_e2e_still_runs_e2e_on_clean_tree(self) -> None:
        """--changed --e2e runs E2E even when Git reports zero modified files."""
        e2e_script = self.repo_dir / "scripts" / "run-frontend-e2e.mjs"
        e2e_script.write_text('console.log("STUB_E2E_RAN");\n', encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "scripts/run-frontend-e2e.mjs"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Add stub e2e"], cwd=self.repo_dir)

        stub_bin = self._make_stub_bin({"cargo": "#!/usr/bin/env bash\nexit 0\n"})
        stub_path = f"{stub_bin}{os.pathsep}{os.environ.get('PATH', '')}"
        res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed", "--e2e"],
            cwd=self.repo_dir,
            env={"PATH": stub_path},
        )
        self.assertIn("STUB_E2E_RAN", res.stdout)

    def test_stamp_capability_matrix_toctou_and_git_error_fail_closed(self) -> None:
        """Stamp tracks full/cross/tsc/app_nodef/wasm32 independently, blocks mid-run TOCTOU, and fails on git error."""
        (self.repo_dir / ".gitignore").write_text("/build\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", ".gitignore"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Ignore build directory"], cwd=self.repo_dir)

        stub_log = self.repo_dir / "build" / "cargo-invocations.log"
        stub_log.parent.mkdir(parents=True, exist_ok=True)
        stub_bin = self._make_stub_bin(
            {
                "cargo": (
                    "#!/usr/bin/env bash\n"
                    f'echo "cargo $*" >> "{stub_log}"\n'
                    "exit 0\n"
                ),
                "rustc": "#!/usr/bin/env bash\necho 'rustc 1.101.0 (stub)'\n",
                "rustup": "#!/usr/bin/env bash\necho 'wasm32-unknown-unknown'\n",
                "tsc": (
                    "#!/usr/bin/env bash\n"
                    'if [[ "${1:-}" == "--version" ]]; then echo "Version 7.1.2"; exit 0; fi\n'
                    "exit 0\n"
                ),
            }
        )
        stub_path = f"{stub_bin}{os.pathsep}{os.environ.get('PATH', '')}"

        # 1. Run --full under CI=true (SHOULD_RUN_CROSS=false): writes full stamp with cross=0.
        run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--full", "--serial"],
            cwd=self.repo_dir,
            env={"CI": "true", "PATH": stub_path},
        )
        self.assertTrue((self.repo_dir / "build" / ".verify-stamp").is_file())

        # Subsequent --if-dirty --cross MUST NOT skip (cross did not run under CI --full).
        stub_log.write_text("", encoding="utf-8", newline="\n")
        cross_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--if-dirty", "--cross", "--serial"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path},
            check=False,
        )
        self.assertNotIn("Skipping full verify", cross_res.stdout)

        # 2. Default local run (app_nodef=0, wasm32_req=0) MUST NOT satisfy CI=true --if-dirty.
        run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--serial"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path},
        )
        ci_after_local = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--if-dirty", "--serial"],
            cwd=self.repo_dir,
            env={"CI": "true", "PATH": stub_path},
        )
        self.assertNotIn("Skipping full verify", ci_after_local.stdout)

        # 3. Same-capability --if-dirty DOES skip cleanly.
        ci_repeat = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--if-dirty", "--serial"],
            cwd=self.repo_dir,
            env={"CI": "true", "PATH": stub_path},
        )
        self.assertIn("Skipping full verify", ci_repeat.stdout)

        # 4. Mid-run edit suppresses stamp write (TOCTOU guard).
        stamp_file = self.repo_dir / "build" / ".verify-stamp"
        stamp_file.unlink(missing_ok=True)
        mutating_rules = self.repo_dir / "scripts" / "check-rules.py"
        mutating_rules.write_text(
            "#!/usr/bin/env python3\n"
            "import pathlib\n"
            'pathlib.Path("docs/note.md").write_text("# Mutated mid-run\\n", encoding="utf-8")\n',
            encoding="utf-8",
            newline="\n",
        )
        mid_run = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--serial"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path},
        )
        self.assertIn("Working tree changed during verification", f"{mid_run.stdout}\n{mid_run.stderr}")
        self.assertFalse(stamp_file.exists(), "mid-run mutation must not leave a verified stamp")

        # 5. write_verify_stamp fails closed when PRE_VERIFY_STAMP_HASH is empty.
        stamp_file.unlink(missing_ok=True)
        run_cmd(
            [
                BASH_EXECUTABLE,
                "-c",
                'VERIFY_STAMP_FILE="build/.verify-stamp"; PRE_VERIFY_STAMP_HASH=""; '
                'FULL_MODE=false; REQUIRE_TSC=true; CHECK_APP_NO_DEFAULT_FEATURES=false; '
                'PLUGIN_WASM_MANIFESTS=(); '
                'source <(sed -n \'/^resolve_python_cmd()/,/^}/p;/^compute_workspace_stamp()/,/^}/p;'
                '/^write_verify_stamp()/,/^}/p\' scripts/verify.sh) '
                '&& write_verify_stamp false',
            ],
            cwd=self.repo_dir,
        )
        self.assertFalse(stamp_file.exists(), "empty PRE_VERIFY_STAMP_HASH must not write a stamp")

        # 6. compute_workspace_stamp fails closed when git ls-files returns non-zero.
        non_git_dir = pathlib.Path(tempfile.mkdtemp(prefix="stratomicon-nogit-"))
        self.addCleanup(shutil.rmtree, non_git_dir, True)
        shutil.copy2(VERIFY_SCRIPT, non_git_dir / "verify.sh")
        bad_stamp = run_cmd(
            [
                BASH_EXECUTABLE,
                "-c",
                'source <(sed -n \'/^resolve_python_cmd()/,/^}/p;/^compute_workspace_stamp()/,/^}/p\' verify.sh) '
                "&& compute_workspace_stamp",
            ],
            cwd=non_git_dir,
            check=False,
        )
        self.assertNotEqual(bad_stamp.returncode, 0)

    def test_python_script_tests_avoid_pycache_consistent_serial_output_and_reject_missing_target(
        self,
    ) -> None:
        """run_python_script_tests writes zero __pycache__, prints serial summary, and rejects missing files."""
        second_test = self.repo_dir / "tests" / "scripts" / "test_second.py"
        second_test.write_text(
            "import unittest\n"
            "class SecondTest(unittest.TestCase):\n"
            "    def test_one(self): self.assertTrue(True)\n"
            "    def test_two(self): self.assertTrue(True)\n",
            encoding="utf-8",
            newline="\n",
        )
        parallel_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"STRATOMICON_SCRIPT_TEST_WORKERS": "2"},
        )
        self.assertIn("Ran 2 script test(s) across 2 worker(s)", parallel_res.stdout)
        pycache_hits = list((self.repo_dir / "tests" / "scripts").rglob("__pycache__"))
        pyc_hits = list((self.repo_dir / "tests" / "scripts").rglob("*.pyc"))
        self.assertEqual(pycache_hits, [], f"unexpected __pycache__ dirs: {pycache_hits}")
        self.assertEqual(pyc_hits, [], f"unexpected .pyc files: {pyc_hits}")

        serial_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed", "--serial"],
            cwd=self.repo_dir,
        )
        self.assertIn("Ran 2 script test(s) across 1 worker(s)", serial_res.stdout)

        missing_res = run_cmd(
            [
                BASH_EXECUTABLE,
                "-c",
                'TIMEOUT_BIN=timeout; SCRIPT_TESTS_TIMEOUT_SECS=30; SERIAL_MODE=false; QUIET_MODE=true; '
                'source <(sed -n \'/^run_with_timeout()/,/^}/p;/^resolve_python_cmd()/,/^}/p;'
                '/^resolve_bash_for_child_env()/,/^}/p;/^detect_cpu_cores()/,/^}/p;'
                '/^default_script_test_workers()/,/^}/p;/^run_python_script_tests()/,/^}/p\' scripts/verify.sh) '
                "&& run_python_script_tests tests/scripts/test_does_not_exist.py",
            ],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertNotEqual(missing_res.returncode, 0)
        self.assertIn("test_does_not_exist.py", missing_res.stderr)

    def test_has_rust_changes_in_git_handles_spaces_renames_untracked_dirs_and_diverged_upstream(
        self,
    ) -> None:
        """has_rust_changes_in_git handles quoted paths, renames, untracked dirs, config files, and 3-dot push diffs."""
        helper = (
            'source <(sed -n \'/^has_rust_changes_in_git()/,/^}/p\' scripts/verify.sh) '
            "&& has_rust_changes_in_git"
        )

        # Clean tree without upstream commit -> false (exit 1).
        clean = run_cmd(
            [BASH_EXECUTABLE, "-c", f"PUSH_MODE=false; {helper}"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(clean.returncode, 1)

        # Quoted path with spaces ending in .rs -> true (exit 0).
        spaced_dir = self.repo_dir / "crates" / "dir with spaces"
        spaced_dir.mkdir(parents=True, exist_ok=True)
        spaced_rs = spaced_dir / "sample.rs"
        spaced_rs.write_text("pub fn x() {}\n", encoding="utf-8", newline="\n")
        spaced = run_cmd(
            [BASH_EXECUTABLE, "-c", f"PUSH_MODE=false; {helper}"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(spaced.returncode, 0)
        shutil.rmtree(spaced_dir)

        # Untracked directory containing a nested .rs file -> true (exit 0).
        nested_dir = self.repo_dir / "crates" / "untracked-crate" / "src"
        nested_dir.mkdir(parents=True, exist_ok=True)
        (nested_dir / "lib.rs").write_text("pub fn y() {}\n", encoding="utf-8", newline="\n")
        untracked = run_cmd(
            [BASH_EXECUTABLE, "-c", f"PUSH_MODE=false; {helper}"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(untracked.returncode, 0)
        shutil.rmtree(self.repo_dir / "crates" / "untracked-crate")

        # .cargo/config.toml change -> true (exit 0).
        cargo_cfg = self.repo_dir / ".cargo" / "config.toml"
        cargo_cfg.parent.mkdir(parents=True, exist_ok=True)
        cargo_cfg.write_text('[build]\ntarget-dir = "build/cargo"\n', encoding="utf-8", newline="\n")
        cfg_res = run_cmd(
            [BASH_EXECUTABLE, "-c", f"PUSH_MODE=false; {helper}"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(cfg_res.returncode, 0)
        shutil.rmtree(cargo_cfg.parent)

        # Rename .rs -> .txt -> true (exit 0).
        src_rs = self.repo_dir / "crates" / "stratomicon-core" / "src" / "old.rs"
        src_rs.parent.mkdir(parents=True, exist_ok=True)
        src_rs.write_text("pub fn z() {}\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Add old.rs"], cwd=self.repo_dir)
        run_cmd(["git", "mv", "crates/stratomicon-core/src/old.rs", "docs/renamed.txt"], cwd=self.repo_dir)
        renamed = run_cmd(
            [BASH_EXECUTABLE, "-c", f"PUSH_MODE=false; {helper}"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(renamed.returncode, 0)
        run_cmd(["git", "reset", "--hard", "HEAD"], cwd=self.repo_dir)

        # Diverged origin/main with upstream Rust commit vs local docs-only commit -> false under 3-dot push diff.
        run_cmd(["git", "checkout", "-b", "feature-docs"], cwd=self.repo_dir)
        (self.repo_dir / "docs" / "note.md").write_text("# Feature doc\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "docs/note.md"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Doc only on feature"], cwd=self.repo_dir)

        run_cmd(["git", "checkout", "main"], cwd=self.repo_dir)
        (self.repo_dir / "crates" / "stratomicon-core" / "src" / "old.rs").write_text(
            "pub fn upstream_only() {}\n", encoding="utf-8", newline="\n"
        )
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Upstream rust commit"], cwd=self.repo_dir)
        run_cmd(["git", "update-ref", "refs/remotes/origin/main", "HEAD"], cwd=self.repo_dir)
        run_cmd(["git", "checkout", "feature-docs"], cwd=self.repo_dir)

        diverged = run_cmd(
            [BASH_EXECUTABLE, "-c", f"PUSH_MODE=true; {helper}"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(
            diverged.returncode,
            1,
            "3-dot push diff must ignore upstream-only Rust commits not introduced by HEAD",
        )

    def test_scoped_rust_batches_integration_filters_and_enforces_wasm32_under_ci(self) -> None:
        """Multiple integration test filters batch into one cargo test call and CI enforces wasm32."""
        core_tests = self.repo_dir / "crates" / "stratomicon-core" / "tests"
        core_tests.mkdir(parents=True, exist_ok=True)
        (core_tests / "integration.rs").write_text("mod alpha;\nmod beta;\n", encoding="utf-8", newline="\n")
        (core_tests / "alpha.rs").write_text("#[test] fn a() {}\n", encoding="utf-8", newline="\n")
        (core_tests / "beta.rs").write_text("#[test] fn b() {}\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Add core integration mods"], cwd=self.repo_dir)

        (core_tests / "alpha.rs").write_text("#[test] fn a() { assert!(true); }\n", encoding="utf-8", newline="\n")
        (core_tests / "beta.rs").write_text("#[test] fn b() { assert!(true); }\n", encoding="utf-8", newline="\n")

        cargo_log = self.repo_dir / "build" / "batched-cargo.log"
        cargo_log.parent.mkdir(parents=True, exist_ok=True)
        stub_bin = self._make_stub_bin(
            {
                "cargo": f'#!/usr/bin/env bash\necho "$*" >> "{cargo_log}"\nexit 0\n',
                "rustc": "#!/usr/bin/env bash\necho 'rustc 1.101.0 (stub)'\n",
                "rustup": "#!/usr/bin/env bash\necho 'x86_64-unknown-linux-gnu'\n",
            }
        )
        stub_path = f"{stub_bin}{os.pathsep}{os.environ.get('PATH', '')}"

        run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path},
        )
        cargo_calls = cargo_log.read_text(encoding="utf-8").splitlines()
        test_calls = [line for line in cargo_calls if line.startswith("test ")]
        self.assertEqual(
            len(test_calls),
            1,
            f"expected 1 batched cargo test call for alpha+beta, got: {test_calls}",
        )
        self.assertIn("--test integration", test_calls[0])
        self.assertIn("alpha::", test_calls[0])
        self.assertIn("beta::", test_calls[0])

        # Under CI=true, scoped wasm check must fail when wasm32-unknown-unknown is missing.
        run_cmd(["git", "reset", "--hard", "HEAD"], cwd=self.repo_dir)
        wasm_dir = self.repo_dir / "plugins" / "core" / "app-pdf" / "wasm"
        (wasm_dir / "src").mkdir(parents=True, exist_ok=True)
        (wasm_dir / "Cargo.toml").write_text(
            '[package]\nname = "pdf-wasm"\nversion = "0.1.0"\n',
            encoding="utf-8",
            newline="\n",
        )
        (wasm_dir / "src" / "lib.rs").write_text("pub fn pdf() {}\n", encoding="utf-8", newline="\n")

        wasm_ci_res = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--changed"],
            cwd=self.repo_dir,
            env={"CI": "true", "PATH": stub_path},
            check=False,
        )
        self.assertNotEqual(wasm_ci_res.returncode, 0)
        self.assertIn("wasm32-unknown-unknown", wasm_ci_res.stderr)

    def test_timeout_diagnostics_non_gnu_timeout_guard_and_fast_parallel_mode(self) -> None:
        """run_with_timeout prints timeout diagnostics, skips non-GNU timeout.exe stubs, and --fast runs parallel/serial."""
        timeout_res = run_cmd(
            [
                BASH_EXECUTABLE,
                "-c",
                'TIMEOUT_BIN=timeout; source <(sed -n \'/^run_with_timeout()/,/^}/p\' scripts/verify.sh) '
                "&& run_with_timeout 1 sleep 10",
            ],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertIn(timeout_res.returncode, (124, 137))
        self.assertIn("Command timed out after 1s", timeout_res.stderr)

        # Fake non-GNU timeout binary (emulating Windows System32/timeout.exe) must be ignored cleanly.
        stub_bin = self._make_stub_bin(
            {
                "timeout": "#!/usr/bin/env bash\necho 'ERROR: Invalid syntax' >&2\nexit 1\n",
                "cargo": "#!/usr/bin/env bash\nexit 0\n",
                "rustc": "#!/usr/bin/env bash\necho 'rustc 1.101.0 (stub)'\n",
                "tsc": (
                    "#!/usr/bin/env bash\n"
                    'if [[ "${1:-}" == "--version" ]]; then echo "Version 7.1.2"; exit 0; fi\n'
                    "exit 0\n"
                ),
            }
        )
        stub_path = f"{stub_bin}{os.pathsep}{os.environ.get('PATH', '')}"
        (self.repo_dir / "jsconfig.json").write_text("{}\n", encoding="utf-8", newline="\n")
        (self.repo_dir / "jsconfig.strict.json").write_text("{}\n", encoding="utf-8", newline="\n")

        fast_parallel = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--fast"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path},
        )
        self.assertIn("Fast verification passed", fast_parallel.stdout)

        fast_serial = run_cmd(
            [BASH_EXECUTABLE, "scripts/verify.sh", "--fast", "--serial"],
            cwd=self.repo_dir,
            env={"CI": "", "PATH": stub_path},
        )
        self.assertIn("Fast verification passed", fast_serial.stdout)

    @unittest.skipIf(os.name == "nt", "POSIX process tree signal test")
    def test_parallel_verify_terminates_grandchildren_on_sigterm(self) -> None:
        """SIGTERM to parallel verify.sh terminates multi-command subshell grandchildren with zero orphans."""
        pid_file = self.repo_dir / "build" / "grandchild.pid"
        pid_file.parent.mkdir(parents=True, exist_ok=True)
        (self.repo_dir / "scripts" / "check-rules.py").write_text(
            "#!/usr/bin/env python3\n"
            "import os, pathlib, time\n"
            f'pathlib.Path({str(pid_file)!r}).write_text(str(os.getpid()), encoding="utf-8")\n'
            "time.sleep(30)\n",
            encoding="utf-8",
            newline="\n",
        )
        stub_bin = self._make_stub_bin(
            {
                "cargo": "#!/usr/bin/env bash\nsleep 30\n",
                "rustc": "#!/usr/bin/env bash\necho 'rustc 1.101.0 (stub)'\n",
                "rustup": "#!/usr/bin/env bash\necho 'wasm32-unknown-unknown'\n",
                "tsc": "#!/usr/bin/env bash\necho 'Version 7.1.2'\n",
            }
        )
        env = os.environ.copy()
        env["CI"] = ""
        env["PATH"] = f"{stub_bin}{os.pathsep}{env.get('PATH', '')}"

        with subprocess.Popen(
            [BASH_EXECUTABLE, "scripts/verify.sh"],
            cwd=str(self.repo_dir),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as proc:
            try:
                deadline = time.monotonic() + 10.0
                while not pid_file.is_file() and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertTrue(pid_file.is_file(), "grandchild python rules process never started")
                grandchild_pid = int(pid_file.read_text(encoding="utf-8").strip())

                proc.terminate()
                proc.wait(timeout=10)
                time.sleep(0.3)

                still_alive = True
                try:
                    os.kill(grandchild_pid, 0)
                except ProcessLookupError:
                    still_alive = False
                if still_alive:
                    os.kill(grandchild_pid, signal.SIGKILL)
                self.assertFalse(
                    still_alive,
                    f"grandchild pid {grandchild_pid} leaked after SIGTERM to parallel verify.sh",
                )
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)

    def test_node_test_reporter_marks_cancelled_failed_and_emits_diagnostics_on_failure(self) -> None:
        """node-test-reporter.mjs marks cancelled-only runs FAILED and prints diagnostics only on failure."""
        probe = (
            'import reporter from "./scripts/node-test-reporter.mjs";\n'
            "async function collect(events) {\n"
            '  let out = "";\n'
            "  for await (const chunk of reporter((async function* () { for (const e of events) yield e; })())) {\n"
            "    out += chunk;\n"
            "  }\n"
            "  return out;\n"
            "}\n"
            "const cancelledOut = await collect([\n"
            '  { type: "test:diagnostic", data: { message: "WORKER_DIAG_MARKER" } },\n'
            '  { type: "test:fail", data: { file: "tests/frontend/a.test.mjs", name: "x", details: { error: { failureType: "cancelledByParent" } } } },\n'
            "]);\n"
            "const passOut = await collect([\n"
            '  { type: "test:diagnostic", data: { message: "QUIET_PASS_DIAG" } },\n'
            '  { type: "test:pass", data: { file: "tests/frontend/a.test.mjs", name: "ok", details: {} } },\n'
            "]);\n"
            'console.log(JSON.stringify({ cancelledOut, passOut }));\n'
        )
        res = run_cmd(["node", "--input-type=module", "-e", probe], cwd=self.repo_dir)
        payload = json.loads(res.stdout)
        self.assertIn("Frontend tests FAILED:", payload["cancelledOut"])
        self.assertIn("WORKER_DIAG_MARKER", payload["cancelledOut"])
        self.assertIn("Frontend tests PASSED:", payload["passOut"])
        self.assertNotIn("QUIET_PASS_DIAG", payload["passOut"])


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
