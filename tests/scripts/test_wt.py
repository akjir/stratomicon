#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Integration tests for scripts/wt.sh isolated wt/<slug> worktree management."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest

sys.dont_write_bytecode = True

SCRIPT_TESTS_DIR = str(pathlib.Path(__file__).resolve().parent)
if SCRIPT_TESTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_TESTS_DIR)

from shell_helpers import resolve_bash_executable, run_cmd

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
WT_SCRIPT = REPO_ROOT / "scripts" / "wt.sh"
BASH_EXECUTABLE = resolve_bash_executable()


def parse_kv(output: str) -> dict[str, str]:
    """Parses key=value lines emitted by scripts/wt.sh commands."""
    parsed: dict[str, str] = {}
    for line in output.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            parsed[key.strip()] = value.strip()
    return parsed


class MockConversationServer:
    """Loopback stub for Antigravity ConversationService Get/UpdateConversation."""

    def __init__(self, initial_titles: dict[str, str], csrf_token: str = "test-csrf") -> None:
        self.titles: dict[str, str] = dict(initial_titles)
        self.csrf_token = csrf_token
        self.requests: list[tuple[str, dict[str, object]]] = []
        self._lock = threading.Lock()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                content_length = int(self.headers.get("Content-Length", "0"))
                raw_body = self.rfile.read(content_length)
                try:
                    payload = json.loads(raw_body.decode("utf-8"))
                except json.JSONDecodeError:
                    self._send_json(400, {"error": "invalid json"})
                    return

                if self.headers.get("x-antigravity-csrf-token") != owner.csrf_token:
                    self._send_json(403, {"error": "invalid csrf"})
                    return
                if self.headers.get("Connect-Protocol-Version") != "1":
                    self._send_json(400, {"error": "missing connect header"})
                    return

                with owner._lock:
                    owner.requests.append((self.path, payload))
                    conversation_id = str(payload.get("conversationId", ""))
                    if self.path == "/product.v1.ConversationService/GetConversation":
                        if conversation_id not in owner.titles:
                            self._send_json(404, {"error": "not found"})
                            return
                        title = owner.titles[conversation_id]
                        self._send_json(
                            200,
                            {
                                "id": conversation_id,
                                "annotations": {"title": title} if title else {},
                                "state": {"summary": "fallback prompt summary"},
                            },
                        )
                        return

                    if self.path == "/product.v1.ConversationService/UpdateConversation":
                        if conversation_id not in owner.titles:
                            self._send_json(404, {"error": "not found"})
                            return
                        annotations = payload.get("annotations")
                        if not isinstance(annotations, dict) or "title" not in annotations:
                            self._send_json(400, {"error": "missing title"})
                            return
                        owner.titles[conversation_id] = str(annotations["title"])
                        self._send_json(
                            200,
                            {
                                "id": conversation_id,
                                "annotations": {"title": owner.titles[conversation_id]},
                            },
                        )
                        return

                self._send_json(404, {"error": "unknown method"})

            def _send_json(self, status_code: int, body: dict[str, object]) -> None:
                encoded = json.dumps(body).encode("utf-8")
                self.send_response(status_code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, _format: str, *_args: object) -> None:
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.address = f"127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def env_for(self, conversation_id: str) -> dict[str, str]:
        return {
            "ANTIGRAVITY_LS_ADDRESS": self.address,
            "ANTIGRAVITY_CSRF_TOKEN": self.csrf_token,
            "ANTIGRAVITY_CONVERSATION_ID": conversation_id,
        }

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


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
        env: dict[str, str] | None = None,
        check: bool = True,
    ) -> subprocess.CompletedProcess[str]:
        isolated_env = {
            "ANTIGRAVITY_LS_ADDRESS": "",
            "ANTIGRAVITY_CSRF_TOKEN": "",
            "ANTIGRAVITY_CONVERSATION_ID": "",
            "STRATOMICON_WT_DISABLE_TITLE": "",
        }
        if env:
            isolated_env.update(env)
        return run_cmd(
            [BASH_EXECUTABLE, str(WT_SCRIPT), *args],
            cwd=cwd or self.repo_dir,
            env=isolated_env,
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

    def test_title_command_transitions_without_worktree_and_idempotency(self) -> None:
        """title active/ready/clear works without any worktree, handles fallbacks, UTF-8, and idempotency."""
        server = MockConversationServer(
            {
                "conv-a": "Aufgabe A",
                "conv-empty": "",
                "conv-utf8": "Umlaut-Änderung für Prüfung",
                "conv-plain": "Regular chat",
                "conv-spaced": "WT: MERGE : RUN : WT: Aufgabe B",
                "conv-prefix-only": "WT: MERGE: RUN:   ",
            }
        )
        self.addCleanup(server.close)

        # active prefixes an existing title even before any worktree exists.
        self.run_wt("title", "active", env=server.env_for("conv-a"))
        self.assertEqual(server.titles["conv-a"], "WT: Aufgabe A")

        # Repeated active is idempotent and avoids redundant UpdateConversation calls.
        updates_before = sum(
            1 for path, _ in server.requests if path.endswith("/UpdateConversation")
        )
        self.run_wt("title", "active", env=server.env_for("conv-a"))
        updates_after = sum(
            1 for path, _ in server.requests if path.endswith("/UpdateConversation")
        )
        self.assertEqual(updates_before, updates_after)

        # ready switches WT: -> WT: MERGE:, merging -> WT: MERGE: RUN:, active -> WT:.
        self.run_wt("title", "ready", env=server.env_for("conv-a"))
        self.assertEqual(server.titles["conv-a"], "WT: MERGE: Aufgabe A")
        self.run_wt("title", "merging", env=server.env_for("conv-a"))
        self.assertEqual(server.titles["conv-a"], "WT: MERGE: RUN: Aufgabe A")
        self.run_wt("title", "active", env=server.env_for("conv-a"))
        self.assertEqual(server.titles["conv-a"], "WT: Aufgabe A")

        # clear strips WT:, WT: MERGE:, or WT: MERGE: RUN: back to base title.
        self.run_wt("title", "merging", env=server.env_for("conv-a"))
        self.assertEqual(server.titles["conv-a"], "WT: MERGE: RUN: Aufgabe A")
        self.run_wt("title", "clear", env=server.env_for("conv-a"))
        self.assertEqual(server.titles["conv-a"], "Aufgabe A")

        # clear leaves unrelated titles completely untouched.
        updates_before_plain = sum(
            1 for path, _ in server.requests if path.endswith("/UpdateConversation")
        )
        self.run_wt("title", "clear", env=server.env_for("conv-plain"))
        updates_after_plain = sum(
            1 for path, _ in server.requests if path.endswith("/UpdateConversation")
        )
        self.assertEqual(server.titles["conv-plain"], "Regular chat")
        self.assertEqual(updates_before_plain, updates_after_plain)

        # Empty title uses --fallback (stripping any accidental prefix in fallback).
        self.run_wt(
            "title",
            "active",
            "--fallback",
            "WT: Neue Aufgabe",
            env=server.env_for("conv-empty"),
        )
        self.assertEqual(server.titles["conv-empty"], "WT: Neue Aufgabe")

        # UTF-8 titles round-trip losslessly.
        self.run_wt("title", "active", env=server.env_for("conv-utf8"))
        self.assertEqual(server.titles["conv-utf8"], "WT: Umlaut-Änderung für Prüfung")
        self.run_wt("title", "ready", env=server.env_for("conv-utf8"))
        self.assertEqual(server.titles["conv-utf8"], "WT: MERGE: Umlaut-Änderung für Prüfung")
        self.run_wt("title", "clear", env=server.env_for("conv-utf8"))
        self.assertEqual(server.titles["conv-utf8"], "Umlaut-Änderung für Prüfung")

        # Repeated or irregularly spaced prefixes normalize cleanly, and prefix-only titles are never blanked.
        self.run_wt("title", "clear", env=server.env_for("conv-spaced"))
        self.assertEqual(server.titles["conv-spaced"], "Aufgabe B")
        self.run_wt("title", "clear", env=server.env_for("conv-prefix-only"))
        self.assertEqual(server.titles["conv-prefix-only"], "WT: MERGE: RUN:   ")

    def test_worktree_lifecycle_hooks_sync_and_restore_titles_across_conversations(self) -> None:
        """create/ready/cleanup/discard sync titles in same and cross-conversation flows without breaking on errors."""
        server = MockConversationServer(
            {
                "conv-task": "Aufgabe A",
                "conv-merge": "Merge runner",
                "conv-discard": "Aborted task",
            }
        )
        self.addCleanup(server.close)

        # Task conversation creates worktree -> title becomes WT: Aufgabe A and branch binds conv-task.
        created = parse_kv(
            self.run_wt("create", "task-a", env=server.env_for("conv-task")).stdout
        )
        wt_path = pathlib.Path(created["worktree"])
        self.assertEqual(server.titles["conv-task"], "WT: Aufgabe A")

        # Commit in worktree and mark ready for merge.
        (wt_path / "feature.txt").write_text("done\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_path)
        run_cmd(["git", "commit", "-m", "Implement task A"], cwd=wt_path)
        self.run_wt("title", "ready", "--slug", "task-a", env=server.env_for("conv-task"))
        self.assertEqual(server.titles["conv-task"], "WT: MERGE: Aufgabe A")

        # Starting merge marks both running merge conversation and originating task conversation WT: MERGE: RUN:.
        self.run_wt("title", "merging", "--slug", "task-a", env=server.env_for("conv-merge"))
        self.assertEqual(server.titles["conv-task"], "WT: MERGE: RUN: Aufgabe A")
        self.assertEqual(server.titles["conv-merge"], "WT: MERGE: RUN: Merge runner")

        # Rollback returns originating task to WT: MERGE: when downgraded via ready, without clearing to base.
        self.run_wt("merge-squash", "task-a", env=server.env_for("conv-merge"))
        self.run_wt("rollback-main", env=server.env_for("conv-merge"))
        self.assertEqual(server.titles["conv-task"], "WT: MERGE: RUN: Aufgabe A")
        self.run_wt("title", "ready", "--slug", "task-a", env=server.env_for("conv-task"))
        self.assertEqual(server.titles["conv-task"], "WT: MERGE: Aufgabe A")

        # Successful merge + cleanup from separate conversation restores both conversations to base titles.
        self.run_wt("title", "merging", "--slug", "task-a", env=server.env_for("conv-merge"))
        self.assertEqual(server.titles["conv-task"], "WT: MERGE: RUN: Aufgabe A")
        self.assertEqual(server.titles["conv-merge"], "WT: MERGE: RUN: Merge runner")
        self.run_wt("merge-squash", "task-a", env=server.env_for("conv-merge"))
        run_cmd(["git", "commit", "-m", "Land task A"], cwd=self.repo_dir)
        self.run_wt("cleanup", "task-a", env=server.env_for("conv-merge"))
        self.assertEqual(server.titles["conv-task"], "Aufgabe A")
        self.assertEqual(server.titles["conv-merge"], "Merge runner")

        # Discard clears WT: prefix back to base title.
        self.run_wt("create", "discard-a", env=server.env_for("conv-discard"))
        self.assertEqual(server.titles["conv-discard"], "WT: Aborted task")
        self.run_wt("discard", "discard-a", env=server.env_for("conv-discard"))
        self.assertEqual(server.titles["conv-discard"], "Aborted task")

        # Unreachable Antigravity server never fails worktree operations.
        dead_env = {
            "ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:1",
            "ANTIGRAVITY_CSRF_TOKEN": "dead",
            "ANTIGRAVITY_CONVERSATION_ID": "conv-dead",
        }
        self.assertEqual(self.run_wt("title", "active", env=dead_env).returncode, 0)
        self.assertEqual(self.run_wt("create", "offline-wt", env=dead_env).returncode, 0)
        self.assertEqual(self.run_wt("discard", "offline-wt", env=dead_env).returncode, 0)

    def test_title_command_wtc_prefix_transitions_escalation_and_validation(self) -> None:
        """title --prefix WTC handles full lifecycle, escalation, UTF-8, fallback stripping, and validation."""
        server = MockConversationServer(
            {
                "conv-campaign": "Kampagne A",
                "conv-escalate": "WT: Escalated task",
                "conv-empty": "",
                "conv-utf8": "Umlaut-Änderung für Prüfung",
                "conv-unprefixed-word": "WTC migration plan",
                "conv-mixed": "WTC : MERGE : RUN : WT: Aufgabe C",
                "conv-prefix-only": "WTC: MERGE: RUN:   ",
            }
        )
        self.addCleanup(server.close)

        # Explicit --prefix WTC sets WTC: and subsequent implicit transitions preserve WTC:.
        self.run_wt("title", "active", "--prefix", "WTC", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "WTC: Kampagne A")

        updates_before = sum(
            1 for path, _ in server.requests if path.endswith("/UpdateConversation")
        )
        self.run_wt("title", "active", "--prefix", "WTC", env=server.env_for("conv-campaign"))
        self.run_wt("title", "active", env=server.env_for("conv-campaign"))
        updates_after = sum(
            1 for path, _ in server.requests if path.endswith("/UpdateConversation")
        )
        self.assertEqual(updates_before, updates_after)

        self.run_wt("title", "ready", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "WTC: MERGE: Kampagne A")
        self.run_wt("title", "merging", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "WTC: MERGE: RUN: Kampagne A")
        self.run_wt("title", "active", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "WTC: Kampagne A")

        self.run_wt("title", "merging", "--prefix", "WTC", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "WTC: MERGE: RUN: Kampagne A")
        self.run_wt("title", "clear", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "Kampagne A")

        # Escalation from WT: to WTC: and explicit switch back to WT:.
        self.run_wt("title", "active", "--prefix", "WTC", env=server.env_for("conv-escalate"))
        self.assertEqual(server.titles["conv-escalate"], "WTC: Escalated task")
        self.run_wt("title", "active", "--prefix", "WT", env=server.env_for("conv-escalate"))
        self.assertEqual(server.titles["conv-escalate"], "WT: Escalated task")

        # Empty title uses --fallback while stripping any accidental WTC: MERGE: prefix.
        self.run_wt(
            "title",
            "active",
            "--prefix",
            "WTC",
            "--fallback",
            "WTC: MERGE: Neue Kampagne",
            env=server.env_for("conv-empty"),
        )
        self.assertEqual(server.titles["conv-empty"], "WTC: Neue Kampagne")

        # UTF-8 titles round-trip losslessly with WTC:.
        self.run_wt("title", "active", "--prefix", "WTC", env=server.env_for("conv-utf8"))
        self.assertEqual(server.titles["conv-utf8"], "WTC: Umlaut-Änderung für Prüfung")
        self.run_wt("title", "ready", "--prefix", "WTC", env=server.env_for("conv-utf8"))
        self.assertEqual(server.titles["conv-utf8"], "WTC: MERGE: Umlaut-Änderung für Prüfung")
        self.run_wt("title", "clear", "--prefix", "WTC", env=server.env_for("conv-utf8"))
        self.assertEqual(server.titles["conv-utf8"], "Umlaut-Änderung für Prüfung")

        # Titles merely starting with word "WTC" without colon are untouched on clear.
        self.run_wt("title", "clear", env=server.env_for("conv-unprefixed-word"))
        self.assertEqual(server.titles["conv-unprefixed-word"], "WTC migration plan")

        # Mixed irregular prefixes strip cleanly and prefix-only titles are never blanked.
        self.run_wt("title", "clear", env=server.env_for("conv-mixed"))
        self.assertEqual(server.titles["conv-mixed"], "Aufgabe C")
        self.run_wt("title", "clear", env=server.env_for("conv-prefix-only"))
        self.assertEqual(server.titles["conv-prefix-only"], "WTC: MERGE: RUN:   ")

        # Invalid --prefix values fail closed on both title and create.
        for bad_prefix in ("FOO", "wtc", "WTC:", "WTCC"):
            bad_title = self.run_wt("title", "active", "--prefix", bad_prefix, check=False)
            self.assertNotEqual(bad_title.returncode, 0, f"Expected title rejection for {bad_prefix!r}")
            bad_create = self.run_wt("create", "bad-prefix-wt", "--prefix", bad_prefix, check=False)
            self.assertNotEqual(bad_create.returncode, 0, f"Expected create rejection for {bad_prefix!r}")

    def test_campaign_wtc_lifecycle_preservation_and_cross_conversation_merge(self) -> None:
        """WTC: survives create/ready/merging/rollback across same and separate merge conversations."""
        server = MockConversationServer(
            {
                "conv-campaign": "Big Campaign",
                "conv-merge": "Merge runner",
                "conv-wt-task": "WT: Standalone task",
            }
        )
        self.addCleanup(server.close)

        # Setting WTC: before create keeps WTC: even when create omits --prefix.
        self.run_wt("title", "active", "--prefix", "WTC", env=server.env_for("conv-campaign"))
        created = parse_kv(
            self.run_wt("create", "pkg-1", env=server.env_for("conv-campaign")).stdout
        )
        wt_path = pathlib.Path(created["worktree"])
        self.assertEqual(server.titles["conv-campaign"], "WTC: Big Campaign")

        (wt_path / "pkg1.txt").write_text("pkg1\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_path)
        run_cmd(["git", "commit", "-m", "Implement pkg 1"], cwd=wt_path)

        # Ready preserves WTC:.
        self.run_wt("title", "ready", "--slug", "pkg-1", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "WTC: MERGE: Big Campaign")

        # Separate /wt-merge conversation gets WT: MERGE: RUN: while originating /wt-campaign stays WTC: MERGE: RUN:.
        self.run_wt("title", "merging", "--slug", "pkg-1", env=server.env_for("conv-merge"))
        self.assertEqual(server.titles["conv-merge"], "WT: MERGE: RUN: Merge runner")
        self.assertEqual(server.titles["conv-campaign"], "WTC: MERGE: RUN: Big Campaign")

        # Rollback + ready restores each conversation with its own root prefix.
        self.run_wt("merge-squash", "pkg-1", env=server.env_for("conv-merge"))
        self.run_wt("rollback-main", env=server.env_for("conv-merge"))
        self.run_wt("title", "ready", "--slug", "pkg-1", env=server.env_for("conv-merge"))
        self.assertEqual(server.titles["conv-merge"], "WT: MERGE: Merge runner")
        self.assertEqual(server.titles["conv-campaign"], "WTC: MERGE: Big Campaign")

        # Final merge + cleanup restores both conversations to plain base titles.
        self.run_wt("title", "merging", "--slug", "pkg-1", env=server.env_for("conv-merge"))
        self.run_wt("merge-squash", "pkg-1", env=server.env_for("conv-merge"))
        run_cmd(["git", "commit", "-m", "Land pkg 1"], cwd=self.repo_dir)
        self.run_wt("cleanup", "pkg-1", env=server.env_for("conv-merge"))
        self.assertEqual(server.titles["conv-campaign"], "Big Campaign")
        self.assertEqual(server.titles["conv-merge"], "Merge runner")

        # create --prefix WTC sets WTC: directly from an unprefixed title, and discard clears it.
        self.run_wt("create", "pkg-2", "--prefix", "WTC", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "WTC: Big Campaign")
        self.run_wt("discard", "pkg-2", env=server.env_for("conv-campaign"))
        self.assertEqual(server.titles["conv-campaign"], "Big Campaign")

        # Caller passing --prefix WTC never overwrites an extra WT: conversation's root prefix.
        self.run_wt("create", "wt-owned", env=server.env_for("conv-wt-task"))
        self.assertEqual(server.titles["conv-wt-task"], "WT: Standalone task")
        self.run_wt(
            "title",
            "ready",
            "--prefix",
            "WTC",
            "--slug",
            "wt-owned",
            env=server.env_for("conv-campaign"),
        )
        self.assertEqual(server.titles["conv-campaign"], "WTC: MERGE: Big Campaign")
        self.assertEqual(server.titles["conv-wt-task"], "WT: MERGE: Standalone task")
        self.run_wt("discard", "wt-owned", env=server.env_for("conv-wt-task"))
        self.assertEqual(server.titles["conv-wt-task"], "Standalone task")

    def test_install_hooks_blocks_wt_push_and_gc_prunes_stale_target_entries(self) -> None:
        """install-hooks installs pre-push rejecting wt/* pushes, and gc prunes stale Cargo dirs."""
        installed = self.run_wt("install-hooks")
        self.assertIn("Installed Stratomicon pre-push hook", installed.stdout)

        hook_path = self.repo_dir / ".git" / "hooks" / "pre-push"
        self.assertTrue(hook_path.is_file())
        hook_text = hook_path.read_text(encoding="utf-8")
        self.assertIn("STRATOMICON-MANAGED-PRE-PUSH-HOOK", hook_text)
        self.assertIn("scripts/verify.sh --push", hook_text)

        # Pushing a wt/* branch ref through the hook must fail closed.
        blocked = subprocess.run(
            [BASH_EXECUTABLE, str(hook_path)],
            cwd=str(self.repo_dir),
            input="refs/heads/wt/demo 1111111111111111111111111111111111111111 refs/heads/wt/demo 0000000000000000000000000000000000000000\n",
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn("Refusing to push local-only worktree branch", blocked.stderr)

        # Custom non-Stratomicon hook is not overwritten without --force.
        hook_path.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8", newline="\n")
        refused = self.run_wt("install-hooks", check=False)
        self.assertNotEqual(refused.returncode, 0)
        forced = self.run_wt("install-hooks", "--force")
        self.assertIn("Installed Stratomicon pre-push hook", forced.stdout)

        # gc --dry-run and real gc operate cleanly on repo build/cargo.
        cargo_dir = self.repo_dir / "build" / "cargo"
        inc_dir = cargo_dir / "debug" / "incremental"
        inc_dir.mkdir(parents=True, exist_ok=True)
        (cargo_dir / "CACHEDIR.TAG").write_text("Signature: 8a477f597d28d172789f06886806bc55\n", encoding="utf-8", newline="\n")
        for idx in range(3):
            d = inc_dir / f"stratomicon_core-deadbeef0{idx}"
            d.mkdir()
            (d / "cache.bin").write_bytes(b"a" * 1024)
        dry = self.run_wt("gc", "--dry-run", "--min-age-hours", "0")
        self.assertIn("Would reclaim", dry.stdout)
        real = self.run_wt("gc", "--min-age-hours", "0")
        self.assertIn("Reclaimed", real.stdout)
        self.assertEqual(len(list(inc_dir.iterdir())), 1)


if __name__ == "__main__":
    unittest.main()
