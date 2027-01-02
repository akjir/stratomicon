#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Integration tests for scripts/wt.sh isolated wt/<slug> worktree management."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import pathlib
import shutil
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

    def __init__(
        self,
        initial_titles: dict[str, str],
        csrf_token: str = "test-csrf",
        run_states: dict[str, str] | None = None,
        oversized_ids: set[str] | None = None,
    ) -> None:
        self.titles: dict[str, str] = dict(initial_titles)
        self.run_states: dict[str, str] = dict(run_states or {})
        self.oversized_ids: set[str] = set(oversized_ids or set())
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
                        if conversation_id in owner.oversized_ids:
                            blob = json.dumps(
                                {
                                    "id": conversation_id,
                                    "annotations": {"title": "WT: REVIEW: " + ("x" * (1_100_000))},
                                    "state": {"runState": "RUN_STATE_IDLE"},
                                }
                            ).encode("utf-8")
                            self.send_response(200)
                            self.send_header("Content-Type", "application/json")
                            self.send_header("Content-Length", str(len(blob)))
                            self.end_headers()
                            self.wfile.write(blob)
                            return
                        if conversation_id not in owner.titles:
                            self._send_json(404, {"error": "not found"})
                            return
                        title = owner.titles[conversation_id]
                        run_state = owner.run_states.get(conversation_id, "RUN_STATE_IDLE")
                        self._send_json(
                            200,
                            {
                                "id": conversation_id,
                                "annotations": {"title": title} if title else {},
                                "state": {
                                    "summary": "fallback prompt summary",
                                    "runState": run_state,
                                },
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
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.005},
            daemon=True,
        )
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

    _template_temp_dir: tempfile.TemporaryDirectory[str]
    _template_repo_dir: pathlib.Path

    @classmethod
    def setUpClass(cls) -> None:
        cls._template_temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-wt-tpl-")
        template_repo = pathlib.Path(cls._template_temp_dir.name).resolve() / "demo-repo"
        template_repo.mkdir(parents=True, exist_ok=True)
        cls._template_repo_dir = template_repo

        run_cmd(["git", "init", "-b", "main"], cwd=template_repo)
        run_cmd(["git", "config", "user.name", "Test User"], cwd=template_repo)
        run_cmd(["git", "config", "user.email", "test@example.com"], cwd=template_repo)
        run_cmd(["git", "config", "gc.auto", "0"], cwd=template_repo)
        run_cmd(["git", "config", "maintenance.auto", "false"], cwd=template_repo)

        (template_repo / ".gitignore").write_text(
            "/build\n/target\n",
            encoding="utf-8",
            newline="\n",
        )
        (template_repo / "shared.txt").write_text(
            "line 1\n",
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "-A"], cwd=template_repo)
        run_cmd(["git", "commit", "-m", "Initial commit"], cwd=template_repo)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._template_temp_dir.cleanup()

    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-wt-test-")
        self.base_dir = pathlib.Path(self._temp_dir.name).resolve()
        self.repo_dir = self._clone_template_repo("demo-repo")
        self.wt_base = self.base_dir / "demo-repo-wt"

    def tearDown(self) -> None:
        self._temp_dir.cleanup()

    def _clone_template_repo(self, name: str) -> pathlib.Path:
        """Copies the initialized template Git repo into an isolated sibling directory."""
        target = self.base_dir / name
        shutil.copytree(
            self._template_repo_dir,
            target,
            ignore=shutil.ignore_patterns("*.lock"),
        )
        return target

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

        # Primary main checkout is completely clean after conflict rollback, including SQUASH_MSG cleanup.
        main_status = run_cmd(["git", "status", "--porcelain"], cwd=self.repo_dir).stdout
        self.assertEqual(main_status.strip(), "")
        self.assertFalse(
            (self.repo_dir / ".git" / "SQUASH_MSG").exists(),
            ".git/SQUASH_MSG must be cleaned up after conflicted squash rollback",
        )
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
        """title analyze/draft/building/review/merging/clear handles loops, fallbacks, UTF-8, bare WT:, and idempotency."""
        server = MockConversationServer(
            {
                "conv-a": "Aufgabe A",
                "conv-empty": "",
                "conv-utf8": "Umlaut-Änderung für Prüfung",
                "conv-plain": "Regular chat",
                "conv-bare": "WT: Legacy bare task",
                "conv-spaced": "WT: ALL : MERGING : WT: DRAFT : Aufgabe B",
                "conv-prefix-only": "WT: ALL: MERGING:   ",
                "conv-all-custom": "WT: ALL: Custom title",
            }
        )
        self.addCleanup(server.close)

        def count_updates(conv_id: str) -> int:
            with server._lock:
                return sum(
                    1
                    for path, payload in server.requests
                    if path.endswith("/UpdateConversation")
                    and payload.get("conversationId") == conv_id
                )

        def run_conv_a() -> None:
            # analyze prefixes an existing title even before any worktree exists.
            self.run_wt("title", "analyze", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: ANALYZE: Aufgabe A")

            # Repeated analyze is idempotent and avoids redundant UpdateConversation calls.
            updates_before = count_updates("conv-a")
            self.run_wt("title", "analyze", env=server.env_for("conv-a"))
            self.assertEqual(updates_before, count_updates("conv-a"))

            # Full analyze <-> draft -> building <-> review -> merging -> clear transitions.
            self.run_wt("title", "draft", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: DRAFT: Aufgabe A")
            self.run_wt("title", "analyze", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: ANALYZE: Aufgabe A")
            self.run_wt("title", "draft", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: DRAFT: Aufgabe A")

            self.run_wt("title", "building", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: BUILDING: Aufgabe A")
            self.run_wt("title", "review", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: REVIEW: Aufgabe A")
            self.run_wt("title", "building", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: BUILDING: Aufgabe A")
            self.run_wt("title", "review", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: REVIEW: Aufgabe A")

            self.run_wt("title", "merging", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: MERGING: Aufgabe A")
            self.run_wt("title", "merging-all", "--title", "Aufgabe A, Aufgabe B", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: ALL: MERGING: Aufgabe A, Aufgabe B")
            updates_before_all = count_updates("conv-a")
            self.run_wt("title", "merging-all", "--title", "WT: Aufgabe A, Aufgabe B", env=server.env_for("conv-a"))
            self.assertEqual(updates_before_all, count_updates("conv-a"))
            self.run_wt("title", "clear", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "Aufgabe A, Aufgabe B")
            self.run_wt("title", "analyze", "--title", "Aufgabe A", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "WT: ANALYZE: Aufgabe A")
            self.run_wt("title", "clear", env=server.env_for("conv-a"))
            self.assertEqual(server.titles["conv-a"], "Aufgabe A")

            for bad_mode in ("active", "ready", "running", "unknown"):
                rejected = self.run_wt("title", bad_mode, env=server.env_for("conv-a"), check=False)
                self.assertNotEqual(rejected.returncode, 0, f"Expected title rejection for mode {bad_mode!r}")

            # Validation guards for merging-all and --title.
            self.assertNotEqual(
                self.run_wt("title", "merging-all", "--prefix", "WTC", env=server.env_for("conv-a"), check=False).returncode,
                0,
            )
            self.assertNotEqual(
                self.run_wt("title", "clear", "--title", "Nope", env=server.env_for("conv-a"), check=False).returncode,
                0,
            )
            self.assertNotEqual(
                self.run_wt("create", "bad-all-state", "--state", "merging-all", check=False).returncode,
                0,
            )

        def run_conv_plain() -> None:
            updates_before_plain = count_updates("conv-plain")
            self.run_wt("title", "clear", env=server.env_for("conv-plain"))
            self.assertEqual(server.titles["conv-plain"], "Regular chat")
            self.assertEqual(updates_before_plain, count_updates("conv-plain"))

        def run_conv_bare() -> None:
            self.run_wt("title", "draft", env=server.env_for("conv-bare"))
            self.assertEqual(server.titles["conv-bare"], "WT: DRAFT: Legacy bare task")
            self.run_wt("title", "clear", env=server.env_for("conv-bare"))
            self.assertEqual(server.titles["conv-bare"], "Legacy bare task")

        def run_conv_empty() -> None:
            self.run_wt(
                "title",
                "analyze",
                "--fallback",
                "WT: DRAFT: Neue Aufgabe",
                env=server.env_for("conv-empty"),
            )
            self.assertEqual(server.titles["conv-empty"], "WT: ANALYZE: Neue Aufgabe")

        def run_conv_utf8() -> None:
            self.run_wt("title", "analyze", env=server.env_for("conv-utf8"))
            self.assertEqual(server.titles["conv-utf8"], "WT: ANALYZE: Umlaut-Änderung für Prüfung")
            self.run_wt("title", "draft", env=server.env_for("conv-utf8"))
            self.assertEqual(server.titles["conv-utf8"], "WT: DRAFT: Umlaut-Änderung für Prüfung")
            self.run_wt("title", "building", env=server.env_for("conv-utf8"))
            self.assertEqual(server.titles["conv-utf8"], "WT: BUILDING: Umlaut-Änderung für Prüfung")
            self.run_wt("title", "review", env=server.env_for("conv-utf8"))
            self.assertEqual(server.titles["conv-utf8"], "WT: REVIEW: Umlaut-Änderung für Prüfung")
            self.run_wt("title", "clear", env=server.env_for("conv-utf8"))
            self.assertEqual(server.titles["conv-utf8"], "Umlaut-Änderung für Prüfung")

        def run_conv_spaced() -> None:
            self.run_wt("title", "clear", env=server.env_for("conv-spaced"))
            self.assertEqual(server.titles["conv-spaced"], "Aufgabe B")

        def run_conv_prefix_only() -> None:
            self.run_wt("title", "clear", env=server.env_for("conv-prefix-only"))
            self.assertEqual(server.titles["conv-prefix-only"], "WT: ALL: MERGING:   ")

        def run_conv_all_custom() -> None:
            # Bare "WT: ALL: Custom title" without MERGING: preserves "ALL: Custom title" as base title.
            self.run_wt("title", "clear", env=server.env_for("conv-all-custom"))
            self.assertEqual(server.titles["conv-all-custom"], "ALL: Custom title")

        with ThreadPoolExecutor(max_workers=8) as pool:
            futures = [
                pool.submit(fn)
                for fn in (
                    run_conv_a,
                    run_conv_plain,
                    run_conv_bare,
                    run_conv_empty,
                    run_conv_utf8,
                    run_conv_spaced,
                    run_conv_prefix_only,
                    run_conv_all_custom,
                )
            ]
            for fut in futures:
                fut.result()

    def test_worktree_lifecycle_hooks_sync_and_restore_titles_across_conversations(self) -> None:
        """create/draft/building/review/merging/cleanup/discard sync titles in same and cross-conversation flows."""
        server = MockConversationServer(
            {
                "conv-task": "Aufgabe A",
                "conv-continue": "Follow-up chat",
                "conv-merge": "Merge runner",
                "conv-discard": "Aborted task",
            }
        )
        self.addCleanup(server.close)

        discard_repo = self._clone_template_repo("demo-repo-discard")
        offline_repo = self._clone_template_repo("demo-repo-offline")

        def run_task_a_flow() -> None:
            # Task conversation creates worktree -> defaults to WT: ANALYZE: and binds conv-task.
            created = parse_kv(
                self.run_wt("create", "task-a", env=server.env_for("conv-task")).stdout
            )
            wt_path = pathlib.Path(created["worktree"])
            self.assertEqual(server.titles["conv-task"], "WT: ANALYZE: Aufgabe A")

            # Plan drafted, confirmed -> building, committed -> review.
            self.run_wt("title", "draft", "--slug", "task-a", env=server.env_for("conv-task"))
            self.assertEqual(server.titles["conv-task"], "WT: DRAFT: Aufgabe A")
            self.run_wt("title", "building", "--slug", "task-a", env=server.env_for("conv-task"))
            self.assertEqual(server.titles["conv-task"], "WT: BUILDING: Aufgabe A")

            (wt_path / "feature.txt").write_text("done\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_path)
            run_cmd(["git", "commit", "-m", "Implement task A"], cwd=wt_path)
            self.run_wt("title", "review", "--slug", "task-a", env=server.env_for("conv-task"))
            self.assertEqual(server.titles["conv-task"], "WT: REVIEW: Aufgabe A")

            # Separate /wt-task continue conversation switches both bound conversations to BUILDING, then REVIEW.
            self.run_wt("title", "building", "--slug", "task-a", env=server.env_for("conv-continue"))
            self.assertEqual(server.titles["conv-continue"], "WT: BUILDING: Follow-up chat")
            self.assertEqual(server.titles["conv-task"], "WT: BUILDING: Aufgabe A")
            self.run_wt("title", "review", "--slug", "task-a", env=server.env_for("conv-continue"))
            self.assertEqual(server.titles["conv-continue"], "WT: REVIEW: Follow-up chat")
            self.assertEqual(server.titles["conv-task"], "WT: REVIEW: Aufgabe A")

            # Starting merge marks running merge conversation and bound task conversations WT: MERGING:.
            self.run_wt("title", "merging", "--slug", "task-a", env=server.env_for("conv-merge"))
            self.assertEqual(server.titles["conv-task"], "WT: MERGING: Aufgabe A")
            self.assertEqual(server.titles["conv-continue"], "WT: MERGING: Follow-up chat")
            self.assertEqual(server.titles["conv-merge"], "WT: MERGING: Merge runner")

            # Rollback returns bound conversations to WT: REVIEW: when downgraded via review, without clearing.
            self.run_wt("merge-squash", "task-a", env=server.env_for("conv-merge"))
            self.run_wt("rollback-main", env=server.env_for("conv-merge"))
            self.assertEqual(server.titles["conv-task"], "WT: MERGING: Aufgabe A")
            self.run_wt("title", "review", "--slug", "task-a", env=server.env_for("conv-task"))
            self.assertEqual(server.titles["conv-task"], "WT: REVIEW: Aufgabe A")
            self.assertEqual(server.titles["conv-continue"], "WT: REVIEW: Follow-up chat")
            self.assertEqual(server.titles["conv-merge"], "WT: REVIEW: Merge runner")

            # Successful merge + cleanup from separate conversation restores all conversations to base titles.
            self.run_wt("title", "merging", "--slug", "task-a", env=server.env_for("conv-merge"))
            self.assertEqual(server.titles["conv-task"], "WT: MERGING: Aufgabe A")
            self.assertEqual(server.titles["conv-merge"], "WT: MERGING: Merge runner")
            self.run_wt("merge-squash", "task-a", env=server.env_for("conv-merge"))
            run_cmd(["git", "commit", "-m", "Land task A"], cwd=self.repo_dir)
            self.run_wt("cleanup", "task-a", env=server.env_for("conv-merge"))
            self.assertEqual(server.titles["conv-task"], "Aufgabe A")
            self.assertEqual(server.titles["conv-continue"], "Follow-up chat")
            self.assertEqual(server.titles["conv-merge"], "Merge runner")

        def run_discard_flow() -> None:
            self.run_wt("create", "discard-a", cwd=discard_repo, env=server.env_for("conv-discard"))
            self.assertEqual(server.titles["conv-discard"], "WT: ANALYZE: Aborted task")
            self.run_wt("discard", "discard-a", cwd=discard_repo, env=server.env_for("conv-discard"))
            self.assertEqual(server.titles["conv-discard"], "Aborted task")

        def run_offline_flow() -> None:
            dead_env = {
                "ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:1",
                "ANTIGRAVITY_CSRF_TOKEN": "dead",
                "ANTIGRAVITY_CONVERSATION_ID": "conv-dead",
            }
            self.assertEqual(self.run_wt("title", "analyze", cwd=offline_repo, env=dead_env).returncode, 0)
            self.assertEqual(self.run_wt("create", "offline-wt", cwd=offline_repo, env=dead_env).returncode, 0)
            self.assertEqual(self.run_wt("discard", "offline-wt", cwd=offline_repo, env=dead_env).returncode, 0)

        with ThreadPoolExecutor(max_workers=3) as pool:
            for fut in (
                pool.submit(run_task_a_flow),
                pool.submit(run_discard_flow),
                pool.submit(run_offline_flow),
            ):
                fut.result()

    def test_title_command_wtc_prefix_transitions_escalation_and_validation(self) -> None:
        """title --prefix WTC handles full lifecycle, escalation, UTF-8, fallback stripping, and validation."""
        server = MockConversationServer(
            {
                "conv-campaign": "Kampagne A",
                "conv-escalate": "WT: ANALYZE: Escalated task",
                "conv-empty": "",
                "conv-utf8": "Umlaut-Änderung für Prüfung",
                "conv-unprefixed-word": "WTC migration plan",
                "conv-mixed": "WTC : MERGING : WT: DRAFT : Aufgabe C",
                "conv-prefix-only": "WTC: MERGING:   ",
            }
        )
        self.addCleanup(server.close)

        def count_updates(conv_id: str) -> int:
            with server._lock:
                return sum(
                    1
                    for path, payload in server.requests
                    if path.endswith("/UpdateConversation")
                    and payload.get("conversationId") == conv_id
                )

        def run_campaign() -> None:
            self.run_wt("title", "analyze", "--prefix", "WTC", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "WTC: ANALYZE: Kampagne A")

            updates_before = count_updates("conv-campaign")
            self.run_wt("title", "analyze", "--prefix", "WTC", env=server.env_for("conv-campaign"))
            self.run_wt("title", "analyze", env=server.env_for("conv-campaign"))
            self.assertEqual(updates_before, count_updates("conv-campaign"))

            self.run_wt("title", "draft", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "WTC: DRAFT: Kampagne A")
            self.run_wt("title", "building", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "WTC: BUILDING: Kampagne A")
            self.run_wt("title", "review", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "WTC: REVIEW: Kampagne A")
            self.run_wt("title", "merging", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "WTC: MERGING: Kampagne A")
            self.run_wt("title", "building", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "WTC: BUILDING: Kampagne A")

            self.run_wt("title", "merging", "--prefix", "WTC", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "WTC: MERGING: Kampagne A")
            self.run_wt("title", "clear", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "Kampagne A")

        def run_escalate() -> None:
            self.run_wt("title", "analyze", "--prefix", "WTC", env=server.env_for("conv-escalate"))
            self.assertEqual(server.titles["conv-escalate"], "WTC: ANALYZE: Escalated task")
            self.run_wt("title", "draft", "--prefix", "WT", env=server.env_for("conv-escalate"))
            self.assertEqual(server.titles["conv-escalate"], "WT: DRAFT: Escalated task")

        def run_empty() -> None:
            self.run_wt(
                "title",
                "analyze",
                "--prefix",
                "WTC",
                "--fallback",
                "WTC: REVIEW: Neue Kampagne",
                env=server.env_for("conv-empty"),
            )
            self.assertEqual(server.titles["conv-empty"], "WTC: ANALYZE: Neue Kampagne")

        def run_utf8() -> None:
            self.run_wt("title", "analyze", "--prefix", "WTC", env=server.env_for("conv-utf8"))
            self.assertEqual(server.titles["conv-utf8"], "WTC: ANALYZE: Umlaut-Änderung für Prüfung")
            self.run_wt("title", "review", "--prefix", "WTC", env=server.env_for("conv-utf8"))
            self.assertEqual(server.titles["conv-utf8"], "WTC: REVIEW: Umlaut-Änderung für Prüfung")
            self.run_wt("title", "clear", "--prefix", "WTC", env=server.env_for("conv-utf8"))
            self.assertEqual(server.titles["conv-utf8"], "Umlaut-Änderung für Prüfung")

        def run_edge_titles() -> None:
            self.run_wt("title", "clear", env=server.env_for("conv-unprefixed-word"))
            self.assertEqual(server.titles["conv-unprefixed-word"], "WTC migration plan")
            self.run_wt("title", "clear", env=server.env_for("conv-mixed"))
            self.assertEqual(server.titles["conv-mixed"], "Aufgabe C")
            self.run_wt("title", "clear", env=server.env_for("conv-prefix-only"))
            self.assertEqual(server.titles["conv-prefix-only"], "WTC: MERGING:   ")

        def run_bad_prefixes_and_states() -> None:
            for bad_prefix in ("FOO", "wtc", "WTC:", "WTCC"):
                bad_title = self.run_wt("title", "analyze", "--prefix", bad_prefix, check=False)
                self.assertNotEqual(bad_title.returncode, 0, f"Expected title rejection for {bad_prefix!r}")
                bad_create = self.run_wt("create", "bad-prefix-wt", "--prefix", bad_prefix, check=False)
                self.assertNotEqual(bad_create.returncode, 0, f"Expected create rejection for {bad_prefix!r}")
            for bad_state in ("clear", "active", "ready", "running", "bogus"):
                bad_create_state = self.run_wt("create", "bad-state-wt", "--state", bad_state, check=False)
                self.assertNotEqual(
                    bad_create_state.returncode, 0, f"Expected create rejection for --state {bad_state!r}"
                )

        with ThreadPoolExecutor(max_workers=6) as pool:
            for fut in (
                pool.submit(run_campaign),
                pool.submit(run_escalate),
                pool.submit(run_empty),
                pool.submit(run_utf8),
                pool.submit(run_edge_titles),
                pool.submit(run_bad_prefixes_and_states),
            ):
                fut.result()

    def test_campaign_wtc_lifecycle_preservation_and_cross_conversation_merge(self) -> None:
        """WTC: survives create/building/review/merging/rollback across same and separate merge conversations."""
        server = MockConversationServer(
            {
                "conv-campaign": "Big Campaign",
                "conv-campaign-pkg2": "Big Campaign",
                "conv-campaign-iso": "Big Campaign",
                "conv-merge": "Merge runner",
                "conv-wt-task": "WT: ANALYZE: Standalone task",
            }
        )
        self.addCleanup(server.close)

        pkg2_repo = self._clone_template_repo("demo-repo-pkg2")
        iso_repo = self._clone_template_repo("demo-repo-iso")

        def run_pkg1() -> None:
            # Setting WTC: before create keeps WTC: even when create omits --prefix.
            self.run_wt("title", "analyze", "--prefix", "WTC", env=server.env_for("conv-campaign"))
            created = parse_kv(
                self.run_wt("create", "pkg-1", "--state", "building", env=server.env_for("conv-campaign")).stdout
            )
            wt_path = pathlib.Path(created["worktree"])
            self.assertEqual(server.titles["conv-campaign"], "WTC: BUILDING: Big Campaign")

            (wt_path / "pkg1.txt").write_text("pkg1\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_path)
            run_cmd(["git", "commit", "-m", "Implement pkg 1"], cwd=wt_path)

            # Review preserves WTC:.
            self.run_wt("title", "review", "--slug", "pkg-1", env=server.env_for("conv-campaign"))
            self.assertEqual(server.titles["conv-campaign"], "WTC: REVIEW: Big Campaign")

            # Separate /wt-merge conversation gets WT: MERGING: while originating /wt-campaign stays WTC: MERGING:.
            self.run_wt("title", "merging", "--slug", "pkg-1", env=server.env_for("conv-merge"))
            self.assertEqual(server.titles["conv-merge"], "WT: MERGING: Merge runner")
            self.assertEqual(server.titles["conv-campaign"], "WTC: MERGING: Big Campaign")

            # Rollback + review restores each conversation with its own root prefix.
            self.run_wt("merge-squash", "pkg-1", env=server.env_for("conv-merge"))
            self.run_wt("rollback-main", env=server.env_for("conv-merge"))
            self.run_wt("title", "review", "--slug", "pkg-1", env=server.env_for("conv-merge"))
            self.assertEqual(server.titles["conv-merge"], "WT: REVIEW: Merge runner")
            self.assertEqual(server.titles["conv-campaign"], "WTC: REVIEW: Big Campaign")

            # Final merge + cleanup restores both conversations to plain base titles.
            self.run_wt("title", "merging", "--slug", "pkg-1", env=server.env_for("conv-merge"))
            self.run_wt("merge-squash", "pkg-1", env=server.env_for("conv-merge"))
            run_cmd(["git", "commit", "-m", "Land pkg 1"], cwd=self.repo_dir)
            self.run_wt("cleanup", "pkg-1", env=server.env_for("conv-merge"))
            self.assertEqual(server.titles["conv-campaign"], "Big Campaign")
            self.assertEqual(server.titles["conv-merge"], "Merge runner")

        def run_pkg2() -> None:
            # create --prefix WTC --state building sets WTC: BUILDING: from an unprefixed title, and discard clears it.
            self.run_wt(
                "create",
                "pkg-2",
                "--prefix",
                "WTC",
                "--state",
                "building",
                cwd=pkg2_repo,
                env=server.env_for("conv-campaign-pkg2"),
            )
            self.assertEqual(server.titles["conv-campaign-pkg2"], "WTC: BUILDING: Big Campaign")
            self.run_wt("discard", "pkg-2", cwd=pkg2_repo, env=server.env_for("conv-campaign-pkg2"))
            self.assertEqual(server.titles["conv-campaign-pkg2"], "Big Campaign")

        def run_wt_owned_isolation() -> None:
            # Caller passing --prefix WTC never overwrites an extra WT: conversation's root prefix.
            self.run_wt("create", "wt-owned", cwd=iso_repo, env=server.env_for("conv-wt-task"))
            self.assertEqual(server.titles["conv-wt-task"], "WT: ANALYZE: Standalone task")
            self.run_wt(
                "title",
                "review",
                "--prefix",
                "WTC",
                "--slug",
                "wt-owned",
                cwd=iso_repo,
                env=server.env_for("conv-campaign-iso"),
            )
            self.assertEqual(server.titles["conv-campaign-iso"], "WTC: REVIEW: Big Campaign")
            self.assertEqual(server.titles["conv-wt-task"], "WT: REVIEW: Standalone task")
            self.run_wt("discard", "wt-owned", cwd=iso_repo, env=server.env_for("conv-wt-task"))
            self.assertEqual(server.titles["conv-wt-task"], "Standalone task")

        with ThreadPoolExecutor(max_workers=3) as pool:
            for fut in (
                pool.submit(run_pkg1),
                pool.submit(run_pkg2),
                pool.submit(run_wt_owned_isolation),
            ):
                fut.result()

    def test_install_hooks_blocks_wt_push_and_gc_prunes_stale_target_entries(self) -> None:
        """install-hooks installs pre-push rejecting wt/* pushes, and gc prunes stale Cargo dirs."""
        installed = self.run_wt("install-hooks")
        self.assertIn("Installed Stratomicon pre-push hook", installed.stdout)

        hook_path = self.repo_dir / ".git" / "hooks" / "pre-push"
        self.assertTrue(hook_path.is_file())
        hook_text = hook_path.read_text(encoding="utf-8")
        self.assertIn("STRATOMICON-MANAGED-PRE-PUSH-HOOK", hook_text)
        self.assertIn("scripts/verify.sh --push", hook_text)
        self.assertIn("tr -d '\\r'", hook_text)

        # Repeated install-hooks is idempotent and does not rewrite the identical hook inode.
        first_stat = hook_path.stat()
        self.run_wt("install-hooks")
        second_stat = hook_path.stat()
        self.assertEqual(first_stat.st_ino, second_stat.st_ino)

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

        # gc also prunes ${CARGO_CACHE_DIR}-wasm when present.
        wasm_cache_dir = self.wt_base / ".target-wasm"
        wasm_inc_dir = wasm_cache_dir / "debug" / "incremental"
        wasm_inc_dir.mkdir(parents=True, exist_ok=True)
        (wasm_cache_dir / "CACHEDIR.TAG").write_text(
            "Signature: 8a477f597d28d172789f06886806bc55\n",
            encoding="utf-8",
            newline="\n",
        )
        for idx in range(3):
            d = wasm_inc_dir / f"stratomicon_pdf_toolkit-cafebabe0{idx}"
            d.mkdir()
            (d / "cache.bin").write_bytes(b"b" * 1024)
        self.run_wt("gc", "--min-age-hours", "0")
        self.assertEqual(len(list(wasm_inc_dir.iterdir())), 1)

    def test_create_rejects_reserved_subcommand_slugs(self) -> None:
        """create rejects reserved /wt-merge subcommand names so slugs never shadow commands."""
        for reserved in ("all", "list", "discard", "this"):
            result = self.run_wt("create", reserved, check=False)
            self.assertNotEqual(result.returncode, 0, f"Expected rejection for reserved slug {reserved!r}")
            self.assertIn("Reserved slug", result.stderr)

    def test_resolve_this_unambiguous_ambiguous_missing_and_mid_rebase(self) -> None:
        """resolve-this resolves strictly 1 bound active wt/* worktree and fails closed on 0, >1, or unset ID."""
        # Without ANTIGRAVITY_CONVERSATION_ID, resolve-this fails closed.
        missing_env = self.run_wt("resolve-this", check=False)
        self.assertNotEqual(missing_env.returncode, 0)
        self.assertIn("ANTIGRAVITY_CONVERSATION_ID", missing_env.stderr)

        conv_a = {"ANTIGRAVITY_CONVERSATION_ID": "conv-a", "STRATOMICON_WT_DISABLE_HOOKS": "1"}
        conv_b = {"ANTIGRAVITY_CONVERSATION_ID": "conv-b", "STRATOMICON_WT_DISABLE_HOOKS": "1"}

        # Worktree owned by conv-b must not resolve for conv-a.
        self.run_wt("create", "other-task", env=conv_b)
        not_bound = self.run_wt("resolve-this", env=conv_a, check=False)
        self.assertNotEqual(not_bound.returncode, 0)
        self.assertIn("No active wt/* worktree", not_bound.stderr)

        # Exactly 1 bound worktree resolves cleanly from primary root, inside worktree, and mid-rebase.
        created_one = parse_kv(self.run_wt("create", "task-one", env=conv_a).stdout)
        wt_one = pathlib.Path(created_one["worktree"])
        resolved = parse_kv(self.run_wt("resolve-this", env=conv_a).stdout)
        self.assertEqual(resolved["slug"], "task-one")
        self.assertEqual(resolved["branch"], "wt/task-one")
        self.assertEqual(pathlib.Path(resolved["worktree"]), wt_one)
        self.assertEqual(resolved["conversation_id"], "conv-a")

        resolved_from_wt = parse_kv(self.run_wt("resolve-this", cwd=wt_one, env=conv_a).stdout)
        self.assertEqual(resolved_from_wt["slug"], "task-one")

        (wt_one / "shared.txt").write_text("task one edit\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt_one)
        run_cmd(["git", "commit", "-m", "Edit shared in task-one"], cwd=wt_one)
        (self.repo_dir / "shared.txt").write_text("main edit\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Edit shared on main"], cwd=self.repo_dir)
        rebase_proc = run_cmd(["git", "rebase", "main"], cwd=wt_one, check=False)
        self.assertNotEqual(rebase_proc.returncode, 0)

        resolved_mid_rebase = parse_kv(self.run_wt("resolve-this", env=conv_a).stdout)
        self.assertEqual(resolved_mid_rebase["slug"], "task-one")
        run_cmd(["git", "rebase", "--abort"], cwd=wt_one)

        # Binding a second active worktree to conv-a makes resolve-this fail closed as ambiguous.
        self.run_wt("create", "task-two", env=conv_a)
        ambiguous = self.run_wt("resolve-this", env=conv_a, check=False)
        self.assertNotEqual(ambiguous.returncode, 0)
        self.assertIn("Ambiguous", ambiguous.stderr)
        self.assertIn("task-one", ambiguous.stderr)
        self.assertIn("task-two", ambiguous.stderr)

        # Removing task-two restores unambiguous resolution to task-one.
        self.run_wt("discard", "task-two", env=conv_a)
        resolved_again = parse_kv(self.run_wt("resolve-this", env=conv_a).stdout)
        self.assertEqual(resolved_again["slug"], "task-one")

    def test_preflight_merge_require_review_blocks_non_review_states_and_allows_review(self) -> None:
        """preflight-merge --require-review allows only REVIEW (WT/WTC) when Antigravity API is active."""
        server = MockConversationServer(
            initial_titles={
                "conv-merger": "Merge Runner",
                "conv-analyze": "WT: ANALYZE: Analyze Task",
                "conv-draft": "WT: DRAFT: Draft Task",
                "conv-building": "WT: BUILDING: Build Task",
                "conv-merging": "WT: MERGING: Active Merge",
                "conv-review": "WT: REVIEW: Ready Task",
                "conv-wtc-building": "WTC: BUILDING: Active Campaign",
                "conv-wtc-review": "WTC: REVIEW: Paused Campaign",
                "conv-plain": "Unmarked Chat",
                "conv-other-running": "WT: REVIEW: Busy Task",
            },
            run_states={
                "conv-merger": "RUN_STATE_RUNNING",
                "conv-review": "RUN_STATE_RUNNING",
                "conv-other-running": "RUN_STATE_RUNNING",
            },
        )
        self.addCleanup(server.close)

        def make_committed_wt(slug: str, conv_id: str | None) -> None:
            env = {
                **(server.env_for(conv_id) if conv_id else {}),
                "STRATOMICON_WT_DISABLE_TITLE": "1",
                "STRATOMICON_WT_DISABLE_HOOKS": "1",
            }
            wt_path = pathlib.Path(parse_kv(self.run_wt("create", slug, env=env).stdout)["worktree"])
            (wt_path / f"{slug}.txt").write_text(f"{slug}\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_path)
            run_cmd(["git", "commit", "-m", f"Commit {slug}"], cwd=wt_path)

        for slug, conv_id in (
            ("wt-analyze", "conv-analyze"),
            ("wt-draft", "conv-draft"),
            ("wt-building", "conv-building"),
            ("wt-merging", "conv-merging"),
            ("wt-review", "conv-review"),
            ("wt-wtc-building", "conv-wtc-building"),
            ("wt-wtc-review", "conv-wtc-review"),
            ("wt-plain", "conv-plain"),
            ("wt-other-running", "conv-other-running"),
            ("wt-unbound", None),
        ):
            make_committed_wt(slug, conv_id)

        # Blocked non-REVIEW and unsafe states fail closed when Antigravity API is active.
        blocked_expectations = {
            "wt-analyze": "conversation_analyzing",
            "wt-draft": "conversation_draft",
            "wt-building": "conversation_building",
            "wt-merging": "conversation_merging",
            "wt-wtc-building": "conversation_building",
            "wt-plain": "conversation_unmarked",
            "wt-other-running": "conversation_running",
            "wt-unbound": "no_conversation_binding",
        }
        for slug, expected_reason in blocked_expectations.items():
            rejected = self.run_wt(
                "preflight-merge",
                slug,
                "--require-review",
                env=server.env_for("conv-merger"),
                check=False,
            )
            self.assertNotEqual(rejected.returncode, 0, f"Expected preflight rejection for {slug}")
            self.assertIn("REVIEW", rejected.stderr)
            self.assertIn(expected_reason, rejected.stderr)

        # Self-owned WT: REVIEW: passes --require-review (even while current turn is RUNNING).
        self_ok = self.run_wt(
            "preflight-merge",
            "wt-review",
            "--require-review",
            env=server.env_for("conv-review"),
        )
        self.assertEqual(parse_kv(self_ok.stdout)["slug"], "wt-review")

        # Separate merge conversation also accepts WT: REVIEW: (once idle) and WTC: REVIEW:.
        server.run_states["conv-review"] = "RUN_STATE_IDLE"
        other_ok = self.run_wt(
            "preflight-merge",
            "wt-review",
            "--require-review",
            env=server.env_for("conv-merger"),
        )
        self.assertEqual(parse_kv(other_ok.stdout)["slug"], "wt-review")

        wtc_ok = self.run_wt(
            "preflight-merge",
            "wt-wtc-review",
            "--require-review",
            env=server.env_for("conv-merger"),
        )
        self.assertEqual(parse_kv(wtc_ok.stdout)["slug"], "wt-wtc-review")

        # ready-list without --allow-campaign still skips WTC: REVIEW: for /wt-merge all,
        # while --allow-campaign marks WTC: REVIEW: ready and still skips WTC: BUILDING:.
        batch_wtc = self.run_wt(
            "ready-list", "--slug", "wt-wtc-review", "--porcelain", env=server.env_for("conv-merger")
        ).stdout.strip().split("\t")
        self.assertEqual((batch_wtc[0], batch_wtc[1]), ("skip", "conversation_campaign"))
        single_wtc = self.run_wt(
            "ready-list",
            "--slug",
            "wt-wtc-review",
            "--allow-campaign",
            "--porcelain",
            env=server.env_for("conv-merger"),
        ).stdout.strip().split("\t")
        self.assertEqual((single_wtc[0], single_wtc[1]), ("ready", "ready"))
        single_wtc_building = self.run_wt(
            "ready-list",
            "--slug",
            "wt-wtc-building",
            "--allow-campaign",
            "--porcelain",
            env=server.env_for("conv-merger"),
        ).stdout.strip().split("\t")
        self.assertEqual((single_wtc_building[0], single_wtc_building[1]), ("skip", "conversation_building"))

        # Outside Antigravity (no ANTIGRAVITY_LS_ADDRESS), --require-review still validates Git preconditions.
        outside_ok = self.run_wt("preflight-merge", "wt-draft", "--require-review")
        self.assertEqual(parse_kv(outside_ok.stdout)["slug"], "wt-draft")

    def test_origin_only_title_and_cleanup_isolate_batch_runner_and_branch_config(self) -> None:
        """--origin-only mutates only recorded origin conversations without polluting branch config or batch runner."""
        server = MockConversationServer(
            {
                "conv-batch": "Batch Merge Runner",
                "conv-wt": "Task Alpha",
                "conv-wtc": "Campaign Beta",
                "conv-self": "Self Owned Task",
            }
        )
        self.addCleanup(server.close)

        self_repo = self._clone_template_repo("demo-repo-self")

        def run_batch_flow() -> None:
            # --origin-only requires --slug and rejects merging-all and --title.
            missing_slug = self.run_wt(
                "title",
                "merging",
                "--origin-only",
                env=server.env_for("conv-batch"),
                check=False,
            )
            self.assertNotEqual(missing_slug.returncode, 0)
            origin_all = self.run_wt(
                "title",
                "merging-all",
                "--slug",
                "task-alpha",
                "--origin-only",
                env=server.env_for("conv-batch"),
                check=False,
            )
            self.assertNotEqual(origin_all.returncode, 0)
            origin_title = self.run_wt(
                "title",
                "merging",
                "--slug",
                "task-alpha",
                "--origin-only",
                "--title",
                "Nope",
                env=server.env_for("conv-batch"),
                check=False,
            )
            self.assertNotEqual(origin_title.returncode, 0)

            # Prepare WT and WTC worktrees from their own conversations.
            wt_a = pathlib.Path(
                parse_kv(self.run_wt("create", "task-alpha", env=server.env_for("conv-wt")).stdout)["worktree"]
            )
            (wt_a / "alpha.txt").write_text("alpha\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_a)
            run_cmd(["git", "commit", "-m", "Add alpha"], cwd=wt_a)
            self.run_wt("title", "review", "--slug", "task-alpha", env=server.env_for("conv-wt"))

            wt_b = pathlib.Path(
                parse_kv(
                    self.run_wt(
                        "create", "camp-beta", "--prefix", "WTC", "--state", "building", env=server.env_for("conv-wtc")
                    ).stdout
                )["worktree"]
            )
            (wt_b / "beta.txt").write_text("beta\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_b)
            run_cmd(["git", "commit", "-m", "Add beta"], cwd=wt_b)
            self.run_wt("title", "review", "--prefix", "WTC", "--slug", "camp-beta", env=server.env_for("conv-wtc"))

            # Batch runner starts and marks itself WT: ALL: MERGING: <summary>.
            self.run_wt("title", "merging-all", "--title", "Task Alpha, Camp Beta", env=server.env_for("conv-batch"))
            self.assertEqual(server.titles["conv-batch"], "WT: ALL: MERGING: Task Alpha, Camp Beta")

            # Per-item --origin-only transitions only task-alpha and never records conv-batch on branch config.
            self.run_wt("title", "merging", "--slug", "task-alpha", "--origin-only", env=server.env_for("conv-batch"))
            self.assertEqual(server.titles["conv-wt"], "WT: MERGING: Task Alpha")
            self.assertEqual(server.titles["conv-wtc"], "WTC: REVIEW: Campaign Beta")
            self.assertEqual(server.titles["conv-batch"], "WT: ALL: MERGING: Task Alpha, Camp Beta")

            recorded_alpha = run_cmd(
                ["git", "config", "--get-all", "branch.wt/task-alpha.antigravityConversationId"],
                cwd=self.repo_dir,
            ).stdout.splitlines()
            self.assertEqual(recorded_alpha, ["conv-wt"])

            # Per-item review rollback restores only task-alpha while keeping batch runner merging.
            self.run_wt("title", "review", "--slug", "task-alpha", "--origin-only", env=server.env_for("conv-batch"))
            self.assertEqual(server.titles["conv-wt"], "WT: REVIEW: Task Alpha")
            self.assertEqual(server.titles["conv-batch"], "WT: ALL: MERGING: Task Alpha, Camp Beta")

            # Per-item cleanup --origin-only strips WTC origin back to plain title while keeping batch runner merging.
            self.run_wt("title", "merging", "--slug", "camp-beta", "--origin-only", env=server.env_for("conv-batch"))
            self.assertEqual(server.titles["conv-wtc"], "WTC: MERGING: Campaign Beta")
            self.run_wt("merge-squash", "camp-beta", env=server.env_for("conv-batch"))
            run_cmd(["git", "commit", "-m", "Land camp beta"], cwd=self.repo_dir)
            self.run_wt("cleanup", "camp-beta", "--origin-only", env=server.env_for("conv-batch"))
            self.assertEqual(server.titles["conv-wtc"], "Campaign Beta")
            self.assertEqual(server.titles["conv-batch"], "WT: ALL: MERGING: Task Alpha, Camp Beta")

            # --title with --slug overrides only the current caller's base title, never extra bound conversations.
            self.run_wt(
                "title",
                "review",
                "--slug",
                "task-alpha",
                "--title",
                "Custom Caller Title",
                env=server.env_for("conv-batch"),
            )
            self.assertEqual(server.titles["conv-batch"], "WT: REVIEW: Custom Caller Title")
            self.assertEqual(server.titles["conv-wt"], "WT: REVIEW: Task Alpha")

        def run_self_owned_flow() -> None:
            # Self-owned branch guard: even when current_conversation_id IS bound to the branch,
            # --origin-only never modifies current_conversation_id mid-batch.
            wt_self = pathlib.Path(
                parse_kv(
                    self.run_wt("create", "self-task", cwd=self_repo, env=server.env_for("conv-self")).stdout
                )["worktree"]
            )
            (wt_self / "self.txt").write_text("self\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_self)
            run_cmd(["git", "commit", "-m", "Add self"], cwd=wt_self)
            self.run_wt(
                "title",
                "merging-all",
                "--title",
                "Self Owned Task, Extra",
                cwd=self_repo,
                env=server.env_for("conv-self"),
            )
            self.assertEqual(server.titles["conv-self"], "WT: ALL: MERGING: Self Owned Task, Extra")
            self.run_wt("merge-squash", "self-task", cwd=self_repo, env=server.env_for("conv-self"))
            run_cmd(["git", "commit", "-m", "Land self task"], cwd=self_repo)
            self.run_wt("cleanup", "self-task", "--origin-only", cwd=self_repo, env=server.env_for("conv-self"))
            self.assertEqual(server.titles["conv-self"], "WT: ALL: MERGING: Self Owned Task, Extra")

        with ThreadPoolExecutor(max_workers=2) as pool:
            for fut in (pool.submit(run_batch_flow), pool.submit(run_self_owned_flow)):
                fut.result()

    def test_ready_list_fail_closed_classification_ordering_and_recheck(self) -> None:
        """ready-list classifies all skip conditions fail-closed, orders ready items oldest-first, and supports --slug."""
        server = MockConversationServer(
            initial_titles={
                "conv-runner": "Batch Runner",
                "conv-ready-old": "WT: REVIEW: Older Task",
                "conv-ready-new": "WT: REVIEW: Newer Task",
                "conv-wtc-ready": "WTC: REVIEW: Paused Campaign",
                "conv-prefix-only": "WT: REVIEW:   ",
                "conv-running": "WT: REVIEW: Still Running",
                "conv-analyze": "WT: ANALYZE: Analyzing Task",
                "conv-draft": "WT: DRAFT: Drafted Plan",
                "conv-building": "WT: BUILDING: Implementing Task",
                "conv-bare": "WT: Bare Prefix Task",
                "conv-merging": "WT: MERGING: Active Or Stale Merge",
                "conv-unmarked": "Plain Conversation",
                "conv-zero": "WT: REVIEW: Zero Commits",
                "conv-dirty": "WT: REVIEW: Dirty Tree",
                "conv-upstream": "WT: REVIEW: Has Upstream",
                "conv-rebasing": "WT: REVIEW: Mid Rebase",
                "conv-self-owned": "WT: REVIEW: Self Owned",
                "conv-oversized": "WT: REVIEW: Oversized",
            },
            run_states={
                "conv-runner": "RUN_STATE_RUNNING",
                "conv-running": "RUN_STATE_RUNNING",
                "conv-self-owned": "RUN_STATE_RUNNING",
            },
            oversized_ids={"conv-oversized"},
        )
        self.addCleanup(server.close)

        self_owned_repo = self._clone_template_repo("demo-repo-self-owned")

        def make_committed_wt(
            slug: str,
            conv_id: str | None,
            filename: str,
            commit_date: str,
            repo: pathlib.Path | None = None,
        ) -> pathlib.Path:
            env = {
                **(server.env_for(conv_id) if conv_id else {}),
                "STRATOMICON_WT_DISABLE_TITLE": "1",
                "STRATOMICON_WT_DISABLE_HOOKS": "1",
            }
            wt_path = pathlib.Path(
                parse_kv(self.run_wt("create", slug, cwd=repo, env=env).stdout)["worktree"]
            )
            (wt_path / filename).write_text(f"{slug}\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_path)
            run_cmd(
                ["git", "commit", "-m", f"Commit {slug}"],
                cwd=wt_path,
                env={
                    "GIT_AUTHOR_DATE": commit_date,
                    "GIT_COMMITTER_DATE": commit_date,
                },
            )
            return wt_path

        def run_self_owned_checks() -> None:
            # Self-owned WT: REVIEW: conversation is recognized as ready even though its own runState is RUNNING,
            # and passes re-check with --allow-current-merging after switching itself to WT: MERGING:.
            make_committed_wt(
                "self-owned",
                "conv-self-owned",
                "owned.txt",
                "2026-12-30T09:00:00Z",
                repo=self_owned_repo,
            )
            self_initial = self.run_wt(
                "ready-list",
                "--slug",
                "self-owned",
                "--porcelain",
                cwd=self_owned_repo,
                env=server.env_for("conv-self-owned"),
            ).stdout.strip().split("\t")
            self.assertEqual((self_initial[0], self_initial[1]), ("ready", "ready"))

            server.titles["conv-self-owned"] = "WT: ALL: MERGING: Self Owned, Other"
            with ThreadPoolExecutor(max_workers=2) as sub_pool:
                fut_strict = sub_pool.submit(
                    self.run_wt,
                    "ready-list",
                    "--slug",
                    "self-owned",
                    "--porcelain",
                    cwd=self_owned_repo,
                    env=server.env_for("conv-self-owned"),
                )
                fut_recheck = sub_pool.submit(
                    self.run_wt,
                    "ready-list",
                    "--slug",
                    "self-owned",
                    "--allow-current-merging",
                    "--porcelain",
                    cwd=self_owned_repo,
                    env=server.env_for("conv-self-owned"),
                )
                self_strict = fut_strict.result().stdout.strip().split("\t")
                self_recheck = fut_recheck.result().stdout.strip().split("\t")
            self.assertEqual((self_strict[0], self_strict[1]), ("skip", "conversation_merging"))
            self.assertEqual((self_recheck[0], self_recheck[1]), ("ready", "ready"))

        def run_main_classification() -> None:
            # Ready worktrees (strictly WT: REVIEW:; older tip timestamp must sort before newer tip timestamp).
            make_committed_wt("ready-new", "conv-ready-new", "new.txt", "2026-12-30T12:00:00Z")
            make_committed_wt("ready-old", "conv-ready-old", "old.txt", "2026-12-30T10:00:00Z")

            # WTC: REVIEW: campaign worktrees and empty-base "WT: REVIEW:   " titles must be excluded.
            make_committed_wt("skip-campaign", "conv-wtc-ready", "cmp.txt", "2026-12-30T10:30:00Z")
            make_committed_wt("skip-prefix-only", "conv-prefix-only", "pfx.txt", "2026-12-30T10:45:00Z")

            # Conversation-state skip cases.
            make_committed_wt("skip-running", "conv-running", "run.txt", "2026-12-30T11:00:00Z")
            make_committed_wt("skip-analyze", "conv-analyze", "anl.txt", "2026-12-30T11:00:00Z")
            make_committed_wt("skip-draft", "conv-draft", "drf.txt", "2026-12-30T11:00:00Z")
            make_committed_wt("skip-building", "conv-building", "bld.txt", "2026-12-30T11:00:00Z")
            make_committed_wt("skip-bare", "conv-bare", "bar.txt", "2026-12-30T11:00:00Z")
            make_committed_wt("skip-merging", "conv-merging", "mrg.txt", "2026-12-30T11:00:00Z")
            make_committed_wt("skip-unmarked", "conv-unmarked", "unm.txt", "2026-12-30T11:00:00Z")
            make_committed_wt("skip-oversized", "conv-oversized", "ovs.txt", "2026-12-30T11:00:00Z")
            make_committed_wt("skip-unbound", None, "unb.txt", "2026-12-30T11:00:00Z")

            # Deleted / 404 conversation binding.
            make_committed_wt("skip-missing-conv", None, "mis.txt", "2026-12-30T11:00:00Z")
            run_cmd(
                ["git", "config", "--add", "branch.wt/skip-missing-conv.antigravityConversationId", "conv-404"],
                cwd=self.repo_dir,
            )

            # Git-state skip cases.
            self.run_wt(
                "create",
                "skip-zero",
                env={
                    **server.env_for("conv-zero"),
                    "STRATOMICON_WT_DISABLE_TITLE": "1",
                    "STRATOMICON_WT_DISABLE_HOOKS": "1",
                },
            )

            wt_dirty = make_committed_wt("skip-dirty", "conv-dirty", "dir.txt", "2026-12-30T11:00:00Z")
            (wt_dirty / "untracked.txt").write_text("wip\n", encoding="utf-8", newline="\n")

            make_committed_wt("skip-upstream", "conv-upstream", "ups.txt", "2026-12-30T11:00:00Z")
            run_cmd(["git", "config", "branch.wt/skip-upstream.remote", "."], cwd=self.repo_dir)
            run_cmd(["git", "config", "branch.wt/skip-upstream.merge", "refs/heads/main"], cwd=self.repo_dir)

            wt_rebase = pathlib.Path(
                parse_kv(
                    self.run_wt(
                        "create",
                        "skip-rebasing",
                        env={
                            **server.env_for("conv-rebasing"),
                            "STRATOMICON_WT_DISABLE_TITLE": "1",
                            "STRATOMICON_WT_DISABLE_HOOKS": "1",
                        },
                    ).stdout
                )["worktree"]
            )
            (wt_rebase / "shared.txt").write_text("rebase branch\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_rebase)
            run_cmd(["git", "commit", "-m", "Edit shared for rebase"], cwd=wt_rebase)
            (self.repo_dir / "shared.txt").write_text("main edit\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
            run_cmd(["git", "commit", "-m", "Main conflict"], cwd=self.repo_dir)
            rebase_proc = run_cmd(["git", "rebase", "main"], cwd=wt_rebase, check=False)
            self.assertNotEqual(rebase_proc.returncode, 0)

            # Query read-only ready-list snapshots concurrently before mutating conv-ready-old.
            with ThreadPoolExecutor(max_workers=4) as query_pool:
                fut_porcelain = query_pool.submit(
                    self.run_wt, "ready-list", "--porcelain", env=server.env_for("conv-runner")
                )
                fut_table = query_pool.submit(
                    self.run_wt, "ready-list", env=server.env_for("conv-runner")
                )
                fut_offline = query_pool.submit(
                    self.run_wt, "ready-list", "--slug", "ready-old", "--porcelain"
                )
                fut_check_before = query_pool.submit(
                    self.run_wt,
                    "ready-list",
                    "--slug",
                    "ready-old",
                    "--porcelain",
                    env=server.env_for("conv-runner"),
                )
                porcelain = fut_porcelain.result()
                table = fut_table.result().stdout
                offline = fut_offline.result()
                check_before = fut_check_before.result().stdout.strip().split("\t")

            rows = [line.split("\t") for line in porcelain.stdout.splitlines() if line.strip()]
            by_slug = {row[2]: (row[0], row[1], row) for row in rows}

            # Ready rows come first and are sorted oldest-tip-first.
            ready_slugs = [row[2] for row in rows if row[0] == "ready"]
            self.assertEqual(ready_slugs, ["ready-old", "ready-new"])
            self.assertEqual(rows[0][2], "ready-old")
            self.assertEqual(rows[1][2], "ready-new")

            # Every skip reason matches fail-closed expectations.
            expected_reasons = {
                "ready-old": ("ready", "ready"),
                "ready-new": ("ready", "ready"),
                "skip-campaign": ("skip", "conversation_campaign"),
                "skip-prefix-only": ("skip", "conversation_unmarked"),
                "skip-running": ("skip", "conversation_running"),
                "skip-analyze": ("skip", "conversation_analyzing"),
                "skip-draft": ("skip", "conversation_draft"),
                "skip-building": ("skip", "conversation_building"),
                "skip-bare": ("skip", "conversation_unmarked"),
                "skip-merging": ("skip", "conversation_merging"),
                "skip-unmarked": ("skip", "conversation_unmarked"),
                "skip-oversized": ("skip", "conversation_unavailable"),
                "skip-unbound": ("skip", "no_conversation_binding"),
                "skip-missing-conv": ("skip", "conversation_unavailable"),
                "skip-zero": ("skip", "zero_commits"),
                "skip-dirty": ("skip", "dirty"),
                "skip-upstream": ("skip", "has_upstream"),
                "skip-rebasing": ("skip", "rebasing"),
            }
            for slug, (exp_status, exp_reason) in expected_reasons.items():
                self.assertIn(slug, by_slug, f"Missing slug {slug} in ready-list output")
                actual_status, actual_reason, _ = by_slug[slug]
                self.assertEqual((actual_status, actual_reason), (exp_status, exp_reason), f"Mismatch for {slug}")

            # Human-readable table includes headers and slugs.
            self.assertIn("STATUS", table)
            self.assertIn("ready-old", table)
            self.assertIn("conversation_running", table)

            # Without Antigravity API env, clean committed worktrees fail closed as title_api_unavailable.
            offline_fields = offline.stdout.strip().split("\t")
            self.assertEqual((offline_fields[0], offline_fields[1]), ("skip", "title_api_unavailable"))

            # Single-item TOCTOU re-check catches a concurrent review -> building edit.
            self.assertEqual((check_before[0], check_before[1]), ("ready", "ready"))
            server.titles["conv-ready-old"] = "WT: BUILDING: Older Task"
            check_after = self.run_wt(
                "ready-list", "--slug", "ready-old", "--porcelain", env=server.env_for("conv-runner")
            ).stdout.strip().split("\t")
            self.assertEqual((check_after[0], check_after[1]), ("skip", "conversation_building"))

        with ThreadPoolExecutor(max_workers=2) as pool:
            for fut in (pool.submit(run_main_classification), pool.submit(run_self_owned_checks)):
                fut.result()

    def test_batch_merge_all_end_to_end_lifecycle_and_partial_blocker_isolation(self) -> None:
        """Simulated /wt-merge all lands only WT: REVIEW: items, skips WTC: REVIEW:, and isolates partial blockers."""
        server = MockConversationServer(
            {
                "conv-batch": "Merge All Open Tasks",
                "conv-one": "Task One",
                "conv-two": "Task Two",
                "conv-three": "Task Three",
                "conv-campaign": "Campaign Four",
            },
            run_states={"conv-batch": "RUN_STATE_RUNNING"},
        )
        self.addCleanup(server.close)

        # Create 3 WT: REVIEW: worktrees (2 succeed, 1 blocked) plus 1 WTC: REVIEW: campaign (must stay skipped).
        no_title_hooks = {
            "STRATOMICON_WT_DISABLE_TITLE": "1",
            "STRATOMICON_WT_DISABLE_HOOKS": "1",
        }
        wt1 = pathlib.Path(
            parse_kv(self.run_wt("create", "wt-one", env={**server.env_for("conv-one"), **no_title_hooks}).stdout)["worktree"]
        )
        (wt1 / "one.txt").write_text("one\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt1)
        run_cmd(
            ["git", "commit", "-m", "Add one"],
            cwd=wt1,
            env={"GIT_AUTHOR_DATE": "2026-12-30T10:00:00Z", "GIT_COMMITTER_DATE": "2026-12-30T10:00:00Z"},
        )

        wt2 = pathlib.Path(
            parse_kv(self.run_wt("create", "wt-two", env={**server.env_for("conv-two"), **no_title_hooks}).stdout)["worktree"]
        )
        (wt2 / "two.txt").write_text("two\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt2)
        run_cmd(
            ["git", "commit", "-m", "Add two"],
            cwd=wt2,
            env={"GIT_AUTHOR_DATE": "2026-12-30T11:00:00Z", "GIT_COMMITTER_DATE": "2026-12-30T11:00:00Z"},
        )

        wt3 = pathlib.Path(
            parse_kv(
                self.run_wt("create", "wt-three", env={**server.env_for("conv-three"), **no_title_hooks}).stdout
            )["worktree"]
        )
        (wt3 / "three.txt").write_text("three\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt3)
        run_cmd(
            ["git", "commit", "-m", "Add three"],
            cwd=wt3,
            env={"GIT_AUTHOR_DATE": "2026-12-30T12:00:00Z", "GIT_COMMITTER_DATE": "2026-12-30T12:00:00Z"},
        )

        wt4 = pathlib.Path(
            parse_kv(
                self.run_wt(
                    "create", "wt-four-camp", "--prefix", "WTC", env={**server.env_for("conv-campaign"), **no_title_hooks}
                ).stdout
            )["worktree"]
        )
        (wt4 / "four.txt").write_text("four\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=wt4)
        run_cmd(
            ["git", "commit", "-m", "Add four"],
            cwd=wt4,
            env={"GIT_AUTHOR_DATE": "2026-12-30T09:00:00Z", "GIT_COMMITTER_DATE": "2026-12-30T09:00:00Z"},
        )

        with ThreadPoolExecutor(max_workers=4) as ready_pool:
            for fut in (
                ready_pool.submit(self.run_wt, "title", "review", env=server.env_for("conv-one")),
                ready_pool.submit(self.run_wt, "title", "review", env=server.env_for("conv-two")),
                ready_pool.submit(self.run_wt, "title", "review", env=server.env_for("conv-three")),
                ready_pool.submit(self.run_wt, "title", "review", "--prefix", "WTC", env=server.env_for("conv-campaign")),
            ):
                fut.result()

        # Batch step 1: snapshot queue -> only WT: REVIEW: items [wt-one, wt-two, wt-three]; wt-four-camp is skipped.
        queue_rows = [
            line.split("\t")
            for line in self.run_wt("ready-list", "--porcelain", env=server.env_for("conv-batch")).stdout.splitlines()
            if line.strip()
        ]
        self.assertEqual([r[2] for r in queue_rows if r[0] == "ready"], ["wt-one", "wt-two", "wt-three"])
        self.assertIn(("skip", "conversation_campaign", "wt-four-camp"), [(r[0], r[1], r[2]) for r in queue_rows])
        self.run_wt(
            "title",
            "merging-all",
            "--title",
            "Task One, Task Two, Task Three",
            env=server.env_for("conv-batch"),
        )
        self.assertEqual(server.titles["conv-batch"], "WT: ALL: MERGING: Task One, Task Two, Task Three")

        # Item 1 (wt-one): lands cleanly and strips conv-one while conv-batch stays ALL: MERGING:.
        self.run_wt("title", "merging", "--slug", "wt-one", "--origin-only", env=server.env_for("conv-batch"))
        self.assertEqual(server.titles["conv-one"], "WT: MERGING: Task One")
        self.run_wt("merge-squash", "wt-one", env=server.env_for("conv-batch"))
        run_cmd(["git", "commit", "-m", "Land one"], cwd=self.repo_dir)
        self.run_wt("cleanup", "wt-one", "--origin-only", env=server.env_for("conv-batch"))
        self.assertEqual(server.titles["conv-one"], "Task One")
        self.assertEqual(server.titles["conv-batch"], "WT: ALL: MERGING: Task One, Task Two, Task Three")

        # Item 2 (wt-two): hits blocker -> rollback-main + restore conv-two to WT: REVIEW:, keep wt-two intact.
        self.run_wt("title", "merging", "--slug", "wt-two", "--origin-only", env=server.env_for("conv-batch"))
        self.assertEqual(server.titles["conv-two"], "WT: MERGING: Task Two")
        self.run_wt("merge-squash", "wt-two", env=server.env_for("conv-batch"))
        self.run_wt("rollback-main", env=server.env_for("conv-batch"))
        self.run_wt("title", "review", "--slug", "wt-two", "--origin-only", env=server.env_for("conv-batch"))
        self.assertEqual(server.titles["conv-two"], "WT: REVIEW: Task Two")
        self.assertEqual(server.titles["conv-batch"], "WT: ALL: MERGING: Task One, Task Two, Task Three")
        self.assertTrue(wt2.is_dir())

        # Item 3 (wt-three): WT item lands cleanly and strips conv-three; WTC campaign remains untouched.
        self.run_wt("title", "merging", "--slug", "wt-three", "--origin-only", env=server.env_for("conv-batch"))
        self.assertEqual(server.titles["conv-three"], "WT: MERGING: Task Three")
        self.run_wt("merge-squash", "wt-three", env=server.env_for("conv-batch"))
        run_cmd(["git", "commit", "-m", "Land three"], cwd=self.repo_dir)
        self.run_wt("cleanup", "wt-three", "--origin-only", env=server.env_for("conv-batch"))
        self.assertEqual(server.titles["conv-three"], "Task Three")
        self.assertEqual(server.titles["conv-batch"], "WT: ALL: MERGING: Task One, Task Two, Task Three")

        # Batch completion: clear runner title -> leaves short merge summary; blocked wt-two and skipped wt-four-camp stay intact.
        self.run_wt("title", "clear", env=server.env_for("conv-batch"))
        self.assertEqual(server.titles["conv-batch"], "Task One, Task Two, Task Three")
        self.assertEqual(server.titles["conv-two"], "WT: REVIEW: Task Two")
        self.assertEqual(server.titles["conv-campaign"], "WTC: REVIEW: Campaign Four")
        self.assertTrue((self.repo_dir / "one.txt").is_file())
        self.assertFalse((self.repo_dir / "two.txt").exists())
        self.assertTrue((self.repo_dir / "three.txt").is_file())
        self.assertFalse((self.repo_dir / "four.txt").exists())
        self.assertTrue(wt4.is_dir())

    def test_wt_title_inspect_and_multi_conversation_precedence(self) -> None:
        """wt-title.py inspect returns structured JSON with size bounds, and multi-conv precedence stays fail-closed."""
        server = MockConversationServer(
            initial_titles={
                "conv-runner": "Batch Runner",
                "conv-ready": "WT: REVIEW: Ready Task",
                "conv-ready-partial": "WT: REVIEW: Ready Task",
                "conv-wtc-ready": "WTC: REVIEW: Paused Campaign",
                "conv-draft": "WT: DRAFT: Drafted Task",
                "conv-analyze": "WT: ANALYZE: Analyzed Task",
                "conv-building": "WT: BUILDING: Continued Task",
                "conv-plain": "Cleared Old Merge",
                "conv-oversized": "WT: REVIEW: Huge",
            },
            run_states={"conv-runner": "RUN_STATE_RUNNING"},
            oversized_ids={"conv-oversized"},
        )
        self.addCleanup(server.close)

        wt_title_script = REPO_ROOT / "scripts" / "wt-title.py"
        no_title_hooks = {
            "STRATOMICON_WT_DISABLE_TITLE": "1",
            "STRATOMICON_WT_DISABLE_HOOKS": "1",
        }
        camp_repo = self._clone_template_repo("demo-repo-mixed-camp")
        partial_repo = self._clone_template_repo("demo-repo-partial")

        def run_inspect_checks() -> None:
            inspect_ok = run_cmd(
                [
                    sys.executable,
                    str(wt_title_script),
                    "inspect",
                    "--conversation-id",
                    "conv-ready",
                    "--conversation-id",
                    "conv-404",
                    "--conversation-id",
                    "conv-oversized",
                ],
                cwd=self.repo_dir,
                env=server.env_for("conv-runner"),
            )
            payload = json.loads(inspect_ok.stdout)
            self.assertTrue(payload["available"])
            self.assertEqual(payload["conversations"]["conv-ready"]["state"], "review")
            self.assertEqual(payload["conversations"]["conv-ready"]["prefix"], "WT")
            self.assertEqual(payload["conversations"]["conv-ready"]["run_state"], "RUN_STATE_IDLE")
            self.assertFalse(payload["conversations"]["conv-404"]["found"])
            self.assertEqual(payload["conversations"]["conv-404"]["error"], "not_found")
            self.assertFalse(payload["conversations"]["conv-oversized"]["found"])
            self.assertEqual(payload["conversations"]["conv-oversized"]["error"], "request_failed")

        def run_inspect_disabled() -> None:
            inspect_disabled = run_cmd(
                [sys.executable, str(wt_title_script), "inspect", "--conversation-id", "conv-ready"],
                cwd=self.repo_dir,
                env={**server.env_for("conv-runner"), "STRATOMICON_WT_DISABLE_TITLE": "1"},
            )
            disabled_payload = json.loads(inspect_disabled.stdout)
            self.assertFalse(disabled_payload["available"])
            self.assertEqual(disabled_payload["reason"], "disabled")

        def run_dead_inspect() -> None:
            dead_env = {
                "ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:1",
                "ANTIGRAVITY_CSRF_TOKEN": "dead",
                "ANTIGRAVITY_CONVERSATION_ID": "conv-runner",
            }
            dead_inspect = run_cmd(
                [
                    sys.executable,
                    str(wt_title_script),
                    "inspect",
                    "--conversation-id",
                    "conv-a",
                    "--conversation-id",
                    "conv-b",
                    "--conversation-id",
                    "conv-c",
                    "--timeout",
                    "1.0",
                ],
                cwd=self.repo_dir,
                env=dead_env,
            )
            dead_payload = json.loads(dead_inspect.stdout)
            self.assertTrue(dead_payload["available"])
            for cid in ("conv-a", "conv-b", "conv-c"):
                self.assertFalse(dead_payload["conversations"][cid]["found"])
                self.assertEqual(dead_payload["conversations"][cid]["error"], "request_failed")

        def run_mixed_ready_and_active() -> None:
            # 1) [conv-plain (unmarked), conv-ready (review)] -> ready.
            wt_mixed_ready = pathlib.Path(
                parse_kv(
                    self.run_wt("create", "mixed-ready", env={**server.env_for("conv-plain"), **no_title_hooks}).stdout
                )["worktree"]
            )
            (wt_mixed_ready / "m1.txt").write_text("m1\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_mixed_ready)
            run_cmd(["git", "commit", "-m", "Commit mixed ready"], cwd=wt_mixed_ready)
            run_cmd(
                ["git", "config", "--add", "branch.wt/mixed-ready.antigravityConversationId", "conv-ready"],
                cwd=self.repo_dir,
            )
            mixed_ready_row = self.run_wt(
                "ready-list", "--slug", "mixed-ready", "--porcelain", env=server.env_for("conv-runner")
            ).stdout.strip().split("\t")
            self.assertEqual((mixed_ready_row[0], mixed_ready_row[1]), ("ready", "ready"))

            # 2) Adding draft -> conversation_draft overrides review.
            run_cmd(
                ["git", "config", "--add", "branch.wt/mixed-ready.antigravityConversationId", "conv-draft"],
                cwd=self.repo_dir,
            )
            mixed_draft_row = self.run_wt(
                "ready-list", "--slug", "mixed-ready", "--porcelain", env=server.env_for("conv-runner")
            ).stdout.strip().split("\t")
            self.assertEqual((mixed_draft_row[0], mixed_draft_row[1]), ("skip", "conversation_draft"))

            # 3) Adding analyze -> conversation_analyzing overrides draft/review.
            run_cmd(
                ["git", "config", "--add", "branch.wt/mixed-ready.antigravityConversationId", "conv-analyze"],
                cwd=self.repo_dir,
            )
            mixed_analyze_row = self.run_wt(
                "ready-list", "--slug", "mixed-ready", "--porcelain", env=server.env_for("conv-runner")
            ).stdout.strip().split("\t")
            self.assertEqual((mixed_analyze_row[0], mixed_analyze_row[1]), ("skip", "conversation_analyzing"))

            # 4) Adding building -> conversation_building overrides analyze/draft/review.
            run_cmd(
                ["git", "config", "--add", "branch.wt/mixed-ready.antigravityConversationId", "conv-building"],
                cwd=self.repo_dir,
            )
            mixed_building_row = self.run_wt(
                "ready-list", "--slug", "mixed-ready", "--porcelain", env=server.env_for("conv-runner")
            ).stdout.strip().split("\t")
            self.assertEqual((mixed_building_row[0], mixed_building_row[1]), ("skip", "conversation_building"))

        def run_mixed_campaign() -> None:
            # 2) [conv-ready (WT: REVIEW:), conv-wtc-ready (WTC: REVIEW:)] -> skip (conversation_campaign wins).
            wt_mixed_camp = pathlib.Path(
                parse_kv(
                    self.run_wt(
                        "create", "mixed-campaign", cwd=camp_repo, env={**server.env_for("conv-ready"), **no_title_hooks}
                    ).stdout
                )["worktree"]
            )
            (wt_mixed_camp / "mc.txt").write_text("mc\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_mixed_camp)
            run_cmd(["git", "commit", "-m", "Commit mixed campaign"], cwd=wt_mixed_camp)
            run_cmd(
                ["git", "config", "--add", "branch.wt/mixed-campaign.antigravityConversationId", "conv-wtc-ready"],
                cwd=camp_repo,
            )
            mixed_camp_row = self.run_wt(
                "ready-list", "--slug", "mixed-campaign", "--porcelain", cwd=camp_repo, env=server.env_for("conv-runner")
            ).stdout.strip().split("\t")
            self.assertEqual((mixed_camp_row[0], mixed_camp_row[1]), ("skip", "conversation_campaign"))

        def run_partial_conv() -> None:
            # 3) Deleted 404 sibling is ignored when a live review conversation exists,
            #    while request_failed (oversized/5xx) fails closed as conversation_unavailable.
            wt_partial = pathlib.Path(
                parse_kv(
                    self.run_wt(
                        "create", "partial-conv", cwd=partial_repo, env={**server.env_for("conv-ready-partial"), **no_title_hooks}
                    ).stdout
                )["worktree"]
            )
            (wt_partial / "p1.txt").write_text("p1\n", encoding="utf-8", newline="\n")
            run_cmd(["git", "add", "-A"], cwd=wt_partial)
            run_cmd(["git", "commit", "-m", "Commit partial"], cwd=wt_partial)
            run_cmd(
                ["git", "config", "--add", "branch.wt/partial-conv.antigravityConversationId", "conv-404"],
                cwd=partial_repo,
            )
            partial_404_row = self.run_wt(
                "ready-list", "--slug", "partial-conv", "--porcelain", cwd=partial_repo, env=server.env_for("conv-runner")
            ).stdout.strip().split("\t")
            self.assertEqual((partial_404_row[0], partial_404_row[1]), ("ready", "ready"))

            run_cmd(
                ["git", "config", "--add", "branch.wt/partial-conv.antigravityConversationId", "conv-oversized"],
                cwd=partial_repo,
            )
            partial_err_row = self.run_wt(
                "ready-list", "--slug", "partial-conv", "--porcelain", cwd=partial_repo, env=server.env_for("conv-runner")
            ).stdout.strip().split("\t")
            self.assertEqual((partial_err_row[0], partial_err_row[1]), ("skip", "conversation_unavailable"))

            # 4) --origin-only with mode=building updates only originating conversation, not caller.
            self.run_wt("title", "merging", cwd=partial_repo, env=server.env_for("conv-runner"))
            self.run_wt(
                "title", "building", "--slug", "partial-conv", "--origin-only", cwd=partial_repo, env=server.env_for("conv-runner")
            )
            self.assertEqual(server.titles["conv-ready-partial"], "WT: BUILDING: Ready Task")
            self.assertEqual(server.titles["conv-runner"], "WT: MERGING: Batch Runner")

        with ThreadPoolExecutor(max_workers=6) as pool:
            for fut in (
                pool.submit(run_inspect_checks),
                pool.submit(run_inspect_disabled),
                pool.submit(run_dead_inspect),
                pool.submit(run_mixed_ready_and_active),
                pool.submit(run_mixed_campaign),
                pool.submit(run_partial_conv),
            ):
                fut.result()


if __name__ == "__main__":
    unittest.main()
