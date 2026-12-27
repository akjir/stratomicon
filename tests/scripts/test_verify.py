#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Integration tests for scripts/verify.sh scoped --changed and --since <ref> modes."""

from __future__ import annotations

import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
VERIFY_SCRIPT = REPO_ROOT / "scripts" / "verify.sh"


def run_cmd(
    args: list[str],
    cwd: pathlib.Path,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    """Runs a subprocess with deterministic UTF-8 output capture and timeout."""
    return subprocess.run(
        args,
        cwd=str(cwd),
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=30,
        check=check,
    )


class VerifySinceScopedTests(unittest.TestCase):
    """Verifies scripts/verify.sh --changed --since <ref> detects committed branch diffs."""

    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-verify-since-")
        self.repo_dir = pathlib.Path(self._temp_dir.name).resolve()

        run_cmd(["git", "init", "-b", "main"], cwd=self.repo_dir)
        run_cmd(["git", "config", "user.name", "Test User"], cwd=self.repo_dir)
        run_cmd(["git", "config", "user.email", "test@example.com"], cwd=self.repo_dir)

        scripts_dir = self.repo_dir / "scripts"
        scripts_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(VERIFY_SCRIPT, scripts_dir / "verify.sh")
        (scripts_dir / "check-rules.py").write_text(
            "#!/usr/bin/env python3\n"
            "import sys\n"
            'print("STUB_RULES_ARGS:" + " ".join(sys.argv[1:]))\n',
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

    def test_since_detects_committed_branch_changes_and_uncommitted_edits(self) -> None:
        """--since main detects committed branch changes even when working tree is clean."""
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

        # Plain --changed on a clean tree reports no uncommitted files.
        plain = run_cmd(["bash", "scripts/verify.sh", "--changed"], cwd=self.repo_dir)
        self.assertIn("No modified or untracked workspace files detected", plain.stdout)

        # --changed --since main detects the committed branch test and executes it.
        since_res = run_cmd(
            ["bash", "scripts/verify.sh", "--changed", "--since", "main"],
            cwd=self.repo_dir,
        )
        self.assertIn("js-tests: 1 file(s)", since_res.stdout)
        self.assertIn("STUB_RULES_ARGS:--paths tests/frontend/sample_branch.test.mjs", since_res.stdout)
        self.assertIn("updated branch test passes", since_res.stdout)

        # Standalone --since main implies --changed and also picks up uncommitted edits.
        (self.repo_dir / "docs" / "note.md").write_text("# Updated Note\n", encoding="utf-8", newline="\n")
        combined = run_cmd(["bash", "scripts/verify.sh", "--since", "main"], cwd=self.repo_dir)
        self.assertIn("docs:     enabled", combined.stdout)
        self.assertIn("js-tests: 1 file(s)", combined.stdout)

    def test_since_rejects_invalid_ref_and_incompatible_modes(self) -> None:
        """--since validates git ref existence and rejects incompatible full/fast flags."""
        bad_ref = run_cmd(
            ["bash", "scripts/verify.sh", "--changed", "--since", "nonexistent-ref"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(bad_ref.returncode, 2)
        self.assertIn("nonexistent-ref", bad_ref.stderr)

        with_full = run_cmd(
            ["bash", "scripts/verify.sh", "--full", "--since", "main"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(with_full.returncode, 2)

        with_fast = run_cmd(
            ["bash", "scripts/verify.sh", "--fast", "--since", "main"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertEqual(with_fast.returncode, 2)


if __name__ == "__main__":
    unittest.main()
