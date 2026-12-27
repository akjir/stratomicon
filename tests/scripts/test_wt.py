#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Integration tests for scripts/wt.sh isolated wt/<slug> worktree management."""

from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
WT_SCRIPT = REPO_ROOT / "scripts" / "wt.sh"


def run_cmd(
    args: list[str],
    cwd: pathlib.Path,
    env: dict[str, str] | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    """Runs a subprocess with deterministic UTF-8 output capture and timeout."""
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    return subprocess.run(
        args,
        cwd=str(cwd),
        env=merged_env,
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=30,
        check=check,
    )


def parse_kv(output: str) -> dict[str, str]:
    """Parses key=value lines emitted by scripts/wt.sh commands."""
    parsed: dict[str, str] = {}
    for line in output.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            parsed[key.strip()] = value.strip()
    return parsed


class WorktreeScriptTests(unittest.TestCase):
    """Verifies scripts/wt.sh create, list, status, merge-squash, rollback, cleanup, and discard."""

    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-wt-test-")
        self.base_dir = pathlib.Path(self._temp_dir.name).resolve()
        self.repo_dir = self.base_dir / "demo-repo"
        self.repo_dir.mkdir(parents=True, exist_ok=True)
        self.wt_base = self.base_dir / "demo-repo-wt"

        run_cmd(["git", "init", "-b", "main"], cwd=self.repo_dir)
        run_cmd(["git", "config", "user.name", "Test User"], cwd=self.repo_dir)
        run_cmd(["git", "config", "user.email", "test@example.com"], cwd=self.repo_dir)

        (self.repo_dir / ".gitignore").write_text(
            "/build\n/target\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "shared.txt").write_text(
            "line 1\n",
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Initial commit"], cwd=self.repo_dir)

    def tearDown(self) -> None:
        self._temp_dir.cleanup()

    def run_wt(
        self,
        *args: str,
        cwd: pathlib.Path | None = None,
        check: bool = True,
    ) -> subprocess.CompletedProcess[str]:
        return run_cmd(
            ["bash", str(WT_SCRIPT), *args],
            cwd=cwd or self.repo_dir,
            check=check,
        )

    def test_create_list_and_status_from_dirty_main(self) -> None:
        """Creating a worktree ignores uncommitted main edits and configures shared target cache."""
        (self.repo_dir / "shared.txt").write_text(
            "dirty main edit\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "untracked_main.txt").write_text(
            "wip\n",
            encoding="utf-8",
            newline="\n",
        )

        created = self.run_wt("create", "fix-docs")
        meta = parse_kv(created.stdout)
        self.assertEqual(meta["slug"], "fix-docs")
        self.assertEqual(meta["branch"], "wt/fix-docs")
        self.assertEqual(meta["base_ref"], "main")

        wt_path = pathlib.Path(meta["worktree"])
        cache_dir = pathlib.Path(meta["cargo_target_dir"])
        self.assertEqual(wt_path, self.wt_base / "fix-docs")
        self.assertEqual(cache_dir, self.wt_base / ".target")
        self.assertTrue(wt_path.is_dir())
        self.assertTrue(cache_dir.is_dir())

        # Worktree has clean main HEAD contents, not dirty main edits.
        self.assertEqual(
            (wt_path / "shared.txt").read_text(encoding="utf-8"),
            "line 1\n",
        )
        self.assertFalse((wt_path / "untracked_main.txt").exists())

        # Primary main checkout retains its uncommitted edits untouched.
        self.assertEqual(
            (self.repo_dir / "shared.txt").read_text(encoding="utf-8"),
            "dirty main edit\n",
        )
        self.assertTrue((self.repo_dir / "untracked_main.txt").exists())

        # Branch has no upstream tracking configured.
        upstream = run_cmd(
            ["git", "rev-parse", "--abbrev-ref", "wt/fix-docs@{upstream}"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertNotEqual(upstream.returncode, 0)

        listed = self.run_wt("list", "--porcelain")
        lines = [line for line in listed.stdout.splitlines() if line.strip()]
        self.assertEqual(len(lines), 1)
        fields = lines[0].split("\t")
        self.assertEqual(fields[0], "fix-docs")
        self.assertEqual(fields[1], "wt/fix-docs")
        self.assertEqual(fields[3], "0")
        self.assertEqual(fields[4], "0")
        self.assertEqual(fields[5], "clean")

        status = self.run_wt("status", "wt/fix-docs")
        status_meta = parse_kv(status.stdout)
        self.assertEqual(status_meta["slug"], "fix-docs")
        self.assertEqual(status_meta["primary_dirty"], "dirty")
        self.assertEqual(status_meta["worktree_dirty"], "clean")
        self.assertEqual(status_meta["has_upstream"], "no")

    def test_slug_validation_and_prefix_isolation(self) -> None:
        """Invalid slugs are rejected and non-wt branches are never listed or deleted."""
        invalid_slugs = [
            "../escape",
            "feature/bad",
            "UpperCase",
            "-leading-dash",
            "trailing-dot.",
            "bad.lock",
            "two..dots",
            "has space",
            "",
        ]
        for bad_slug in invalid_slugs:
            result = self.run_wt("create", bad_slug, check=False)
            self.assertNotEqual(result.returncode, 0, f"Expected failure for slug {bad_slug!r}")

        # Duplicate creation must fail cleanly.
        self.run_wt("create", "dup-task")
        dup = self.run_wt("create", "dup-task", check=False)
        self.assertNotEqual(dup.returncode, 0)

        # Create a non-wt sibling branch/worktree and verify scripts/wt.sh ignores and protects it.
        other_wt = self.base_dir / "demo-repo-feature"
        run_cmd(
            ["git", "worktree", "add", "-b", "other-feature", str(other_wt), "main"],
            cwd=self.repo_dir,
        )
        listed = self.run_wt("list", "--porcelain")
        self.assertIn("dup-task", listed.stdout)
        self.assertNotIn("other-feature", listed.stdout)

        discard_other = self.run_wt("discard", "other-feature", check=False)
        self.assertNotEqual(discard_other.returncode, 0)
        self.assertTrue(other_wt.is_dir())

    def test_preflight_merge_squash_and_cleanup_happy_path(self) -> None:
        """Preflight enforces clean main/worktree, squash stages changes, cleanup preserves cache."""
        created = parse_kv(self.run_wt("create", "add-widget").stdout)
        wt_path = pathlib.Path(created["worktree"])
        cache_dir = pathlib.Path(created["cargo_target_dir"])
        cache_sentinel = cache_dir / "cached.bin"
        cache_sentinel.write_text("ok\n", encoding="utf-8", newline="\n")

        # Preflight fails with 0 commits ahead.
        zero_commits = self.run_wt("preflight-merge", "add-widget", check=False)
        self.assertNotEqual(zero_commits.returncode, 0)

        # Commit 1: implementation.
        (wt_path / "widget.txt").write_text("v1\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_path)
        run_cmd(["git", "commit", "-m", "Add widget"], cwd=wt_path)

        # Commit 2: audit/optimization pass.
        (wt_path / "widget.txt").write_text("v2\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_path)
        run_cmd(["git", "commit", "-m", "Optimize widget"], cwd=wt_path)

        # Dirty worktree blocks preflight.
        (wt_path / "scratch.txt").write_text("tmp\n", encoding="utf-8", newline="\n")
        dirty_wt = self.run_wt("preflight-merge", "add-widget", check=False)
        self.assertNotEqual(dirty_wt.returncode, 0)
        (wt_path / "scratch.txt").unlink()

        # Dirty main blocks preflight.
        (self.repo_dir / "shared.txt").write_text("dirty\n", encoding="utf-8", newline="\n")
        dirty_main = self.run_wt("preflight-merge", "add-widget", check=False)
        self.assertNotEqual(dirty_main.returncode, 0)
        run_cmd(["git", "checkout", "--", "shared.txt"], cwd=self.repo_dir)

        # Configured upstream on wt/* blocks preflight.
        run_cmd(["git", "config", "branch.wt/add-widget.remote", "."], cwd=self.repo_dir)
        run_cmd(
            ["git", "config", "branch.wt/add-widget.merge", "refs/heads/main"],
            cwd=self.repo_dir,
        )
        upstream_fail = self.run_wt("preflight-merge", "add-widget", check=False)
        self.assertNotEqual(upstream_fail.returncode, 0)
        run_cmd(
            ["git", "config", "--unset", "branch.wt/add-widget.remote"],
            cwd=self.repo_dir,
        )
        run_cmd(
            ["git", "config", "--unset", "branch.wt/add-widget.merge"],
            cwd=self.repo_dir,
        )

        # Happy-path squash merge into main.
        merged = self.run_wt("merge-squash", "add-widget")
        self.assertEqual(merged.returncode, 0)
        self.assertEqual(
            (self.repo_dir / "widget.txt").read_text(encoding="utf-8"),
            "v2\n",
        )

        # Cleanup refuses while main still has uncommitted squashed changes.
        premature_cleanup = self.run_wt("cleanup", "add-widget", check=False)
        self.assertNotEqual(premature_cleanup.returncode, 0)
        self.assertTrue(wt_path.is_dir())

        # Commit on main, then run cleanup.
        run_cmd(["git", "commit", "-m", "Add optimized widget"], cwd=self.repo_dir)
        cleaned = self.run_wt("cleanup", "add-widget")
        self.assertEqual(cleaned.returncode, 0)
        self.assertFalse(wt_path.exists())
        self.assertTrue(cache_sentinel.is_file())

        branch_check = run_cmd(
            ["git", "show-ref", "--verify", "refs/heads/wt/add-widget"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertNotEqual(branch_check.returncode, 0)
        self.assertIn("No active wt/* worktrees.", self.run_wt("list").stdout)

    def test_merge_squash_conflict_restores_clean_main(self) -> None:
        """Merge conflicts restore main cleanly and keep the wt/* branch intact."""
        created = parse_kv(self.run_wt("create", "conflict-task").stdout)
        wt_path = pathlib.Path(created["worktree"])

        (wt_path / "shared.txt").write_text("from worktree\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_path)
        run_cmd(["git", "commit", "-m", "Edit shared in worktree"], cwd=wt_path)

        (self.repo_dir / "shared.txt").write_text("from main\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Edit shared in main"], cwd=self.repo_dir)

        conflict = self.run_wt("merge-squash", "conflict-task", check=False)
        self.assertNotEqual(conflict.returncode, 0)
        self.assertIn("shared.txt", conflict.stderr + conflict.stdout)

        # Primary main checkout is completely clean after conflict rollback.
        main_status = run_cmd(["git", "status", "--porcelain"], cwd=self.repo_dir).stdout
        self.assertEqual(main_status.strip(), "")
        self.assertEqual(
            (self.repo_dir / "shared.txt").read_text(encoding="utf-8"),
            "from main\n",
        )
        self.assertTrue(wt_path.is_dir())

    def test_rollback_main_restores_head_and_preserves_ignored_and_worktree(self) -> None:
        """rollback-main discards squashed and bumped files while keeping ignored build dirs."""
        build_dir = self.repo_dir / "build"
        target_dir = self.repo_dir / "target"
        build_dir.mkdir(exist_ok=True)
        target_dir.mkdir(exist_ok=True)
        (build_dir / "stamp").write_text("keep\n", encoding="utf-8", newline="\n")
        (target_dir / "artifact").write_text("keep\n", encoding="utf-8", newline="\n")

        created = parse_kv(self.run_wt("create", "rollback-task").stdout)
        wt_path = pathlib.Path(created["worktree"])
        (wt_path / "shared.txt").write_text("changed\n", encoding="utf-8", newline="\n")
        (wt_path / "brand_new.txt").write_text("new file\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_path)
        run_cmd(["git", "commit", "-m", "Add new file"], cwd=wt_path)

        self.run_wt("merge-squash", "rollback-task")
        # Simulate extra uncommitted edits from a version bump step before verification fails.
        (self.repo_dir / "extra_untracked.txt").write_text(
            "temp\n",
            encoding="utf-8",
            newline="\n",
        )

        rolled_back = self.run_wt("rollback-main")
        self.assertEqual(rolled_back.returncode, 0)

        main_status = run_cmd(["git", "status", "--porcelain"], cwd=self.repo_dir).stdout
        self.assertEqual(main_status.strip(), "")
        self.assertEqual(
            (self.repo_dir / "shared.txt").read_text(encoding="utf-8"),
            "line 1\n",
        )
        self.assertFalse((self.repo_dir / "brand_new.txt").exists())
        self.assertFalse((self.repo_dir / "extra_untracked.txt").exists())
        self.assertTrue((build_dir / "stamp").is_file())
        self.assertTrue((target_dir / "artifact").is_file())
        self.assertTrue(wt_path.is_dir())

    def test_discard_guards_dirty_worktree_and_allows_force(self) -> None:
        """discard refuses dirty worktrees without --force and removes them with --force."""
        created = parse_kv(self.run_wt("create", "abort-task").stdout)
        wt_path = pathlib.Path(created["worktree"])
        (wt_path / "unsaved.txt").write_text("draft\n", encoding="utf-8", newline="\n")

        blocked = self.run_wt("discard", "abort-task", check=False)
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn("unsaved.txt", blocked.stderr + blocked.stdout)
        self.assertTrue(wt_path.is_dir())

        forced = self.run_wt("discard", "abort-task", "--force")
        self.assertEqual(forced.returncode, 0)
        self.assertFalse(wt_path.exists())
        branch_check = run_cmd(
            ["git", "show-ref", "--verify", "refs/heads/wt/abort-task"],
            cwd=self.repo_dir,
            check=False,
        )
        self.assertNotEqual(branch_check.returncode, 0)

        # Clean worktree discards without --force.
        clean_created = parse_kv(self.run_wt("create", "clean-abort").stdout)
        clean_path = pathlib.Path(clean_created["worktree"])
        self.assertEqual(self.run_wt("discard", "clean-abort").returncode, 0)
        self.assertFalse(clean_path.exists())

    def test_invocation_from_worktree_wrong_base_and_missing_dir_cleanup(self) -> None:
        """Handles calls from inside a worktree, non-main primary branch, and missing dirs."""
        created = parse_kv(self.run_wt("create", "inside-wt").stdout)
        wt_path = pathlib.Path(created["worktree"])

        # Running list/status from inside the worktree resolves primary root correctly.
        listed_from_wt = self.run_wt("list", "--porcelain", cwd=wt_path)
        self.assertIn("inside-wt\twt/inside-wt", listed_from_wt.stdout)

        (wt_path / "extra.txt").write_text("added\n", encoding="utf-8", newline="\n")
        (wt_path / "shared.txt").write_text("from inside-wt\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_path)
        run_cmd(["git", "commit", "-m", "Edit shared and add extra"], cwd=wt_path)

        # Primary checkout on non-main branch blocks preflight-merge.
        run_cmd(["git", "checkout", "-b", "temp-other"], cwd=self.repo_dir)
        wrong_branch = self.run_wt("preflight-merge", "inside-wt", check=False)
        self.assertNotEqual(wrong_branch.returncode, 0)
        run_cmd(["git", "checkout", "main"], cwd=self.repo_dir)
        run_cmd(["git", "branch", "-D", "temp-other"], cwd=self.repo_dir)

        # Conflict that also introduces a new file leaves zero stray untracked files on main.
        (self.repo_dir / "shared.txt").write_text("main change\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Conflicting main edit"], cwd=self.repo_dir)
        conflict = self.run_wt("merge-squash", "inside-wt", check=False)
        self.assertNotEqual(conflict.returncode, 0)
        self.assertFalse((self.repo_dir / "extra.txt").exists())
        self.assertEqual(
            run_cmd(["git", "status", "--porcelain"], cwd=self.repo_dir).stdout.strip(),
            "",
        )

        # Manually removing the worktree directory still allows clean discard and prune.
        for child in sorted(wt_path.rglob("*"), reverse=True):
            if child.is_file() or child.is_symlink():
                child.unlink()
            else:
                child.rmdir()
        wt_path.rmdir()
        self.assertEqual(self.run_wt("discard", "inside-wt").returncode, 0)
        self.assertIn("No active wt/* worktrees.", self.run_wt("list").stdout)

    def test_create_seeds_gitignored_cargo_locks_when_present(self) -> None:
        """create copies gitignored root and WASM Cargo.lock files into new worktrees."""
        (self.repo_dir / ".gitignore").write_text(
            "/build\n/target\nCargo.lock\n",
            encoding="utf-8",
            newline="\n",
        )
        wasm_dir = self.repo_dir / "plugins" / "core" / "app-pdf" / "wasm"
        wasm_dir.mkdir(parents=True, exist_ok=True)
        (wasm_dir / "Cargo.toml").write_text(
            '[package]\nname = "demo-wasm"\nversion = "0.1.0"\n',
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Add Cargo.lock ignore and wasm dir"], cwd=self.repo_dir)

        # Without primary Cargo.lock files, create still succeeds cleanly.
        no_lock = parse_kv(self.run_wt("create", "no-lock").stdout)
        self.assertEqual(no_lock["cargo_lock_seeded"], "no")
        self.assertFalse((pathlib.Path(no_lock["worktree"]) / "Cargo.lock").exists())

        # With primary root and WASM Cargo.lock files, create copies both and stays git-clean.
        (self.repo_dir / "Cargo.lock").write_text("# root lock v1\n", encoding="utf-8", newline="\n")
        (wasm_dir / "Cargo.lock").write_text("# wasm lock v1\n", encoding="utf-8", newline="\n")

        seeded = parse_kv(self.run_wt("create", "with-lock").stdout)
        wt_path = pathlib.Path(seeded["worktree"])
        self.assertEqual(seeded["cargo_lock_seeded"], "yes")
        self.assertEqual(
            (wt_path / "Cargo.lock").read_text(encoding="utf-8"),
            "# root lock v1\n",
        )
        self.assertEqual(
            (wt_path / "plugins" / "core" / "app-pdf" / "wasm" / "Cargo.lock").read_text(
                encoding="utf-8"
            ),
            "# wasm lock v1\n",
        )
        wt_status = run_cmd(["git", "status", "--porcelain"], cwd=wt_path).stdout
        self.assertEqual(wt_status.strip(), "")

    def test_mid_rebase_detached_worktree_stays_visible_and_discardable_and_guards_cwd(self) -> None:
        """Detached mid-rebase wt/* worktrees remain visible in list, refuse self-cwd delete, and discard cleanly."""
        created = parse_kv(self.run_wt("create", "rebase-case").stdout)
        wt_path = pathlib.Path(created["worktree"])

        (wt_path / "shared.txt").write_text("branch edit\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_path)
        run_cmd(["git", "commit", "-m", "Branch change"], cwd=wt_path)

        (self.repo_dir / "shared.txt").write_text("main edit\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Main conflict change"], cwd=self.repo_dir)

        # Trigger a real conflicted rebase inside the worktree (leaving detached HEAD + rebase-merge/).
        rebase_proc = run_cmd(["git", "rebase", "main"], cwd=wt_path, check=False)
        self.assertNotEqual(rebase_proc.returncode, 0)

        listed = self.run_wt("list", "--porcelain")
        self.assertIn("rebase-case\twt/rebase-case", listed.stdout)
        self.assertIn("\trebasing\t", listed.stdout)

        # Running discard from inside the worktree itself must fail closed with a clear message.
        inside_discard = self.run_wt("discard", "rebase-case", "--force", cwd=wt_path, check=False)
        self.assertNotEqual(inside_discard.returncode, 0)
        self.assertTrue(wt_path.is_dir())

        # Running discard --force from primary root removes the mid-rebase worktree and branch cleanly.
        discarded = self.run_wt("discard", "rebase-case", "--force")
        self.assertEqual(discarded.returncode, 0)
        self.assertFalse(wt_path.exists())
        self.assertIn("No active wt/* worktrees.", self.run_wt("list").stdout)


if __name__ == "__main__":
    unittest.main()
