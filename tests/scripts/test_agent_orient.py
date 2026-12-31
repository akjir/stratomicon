#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Unit and integration tests for scripts/agent-orient.py and malformed wt-title.py TSV guards."""

from __future__ import annotations

import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

SCRIPT_TESTS_DIR = str(pathlib.Path(__file__).resolve().parent)
if SCRIPT_TESTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_TESTS_DIR)

from shell_helpers import run_cmd

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
ORIENT_SCRIPT = REPO_ROOT / "scripts" / "agent-orient.py"
WT_TITLE_SCRIPT = REPO_ROOT / "scripts" / "wt-title.py"


def run_orient(root: pathlib.Path, *args: str, parse_json: bool = True):
    """Runs scripts/agent-orient.py against `root` and returns parsed JSON or stdout text."""
    cmd = [sys.executable, "-B", str(ORIENT_SCRIPT), "--root", str(root)]
    if parse_json:
        cmd.append("--json")
    cmd.extend(args)
    completed = subprocess.run(
        cmd,
        cwd=str(root),
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=30,
        check=False,
    )
    if completed.returncode != 0:
        raise AssertionError(
            f"agent-orient.py exited {completed.returncode}\n"
            f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}"
        )
    return json.loads(completed.stdout) if parse_json else completed.stdout


class AgentOrientTests(unittest.TestCase):
    """Validates ownership mapping, TDD command emission, slices, contract search, and JS import lookup."""

    def test_paths_orientation_maps_crates_layers_plugins_svgs_syncs_and_refs(self) -> None:
        data = run_orient(
            REPO_ROOT,
            "--paths",
            "crates/stratomicon-core/src/events.rs",
            "frontend/shell/host.js",
            "frontend/stratomicon-ui/index.js",
            "plugins/core/app-gallery/ui/gallery_view.js",
            "docs/contracts/api-contract.json",
            "types/frontend/plugins_shell.d.ts",
            "plugins/core/app-pdf/wasm/src/abi.rs",
        )
        by_path = {item["path"]: item for item in data["ownership"]}

        core_entry = by_path["crates/stratomicon-core/src/events.rs"]
        self.assertEqual(core_entry["kind"], "rust-crate")
        self.assertEqual(core_entry["owner"], "stratomicon-core")
        self.assertIn("stratomicon-library", core_entry["allowedDeps"])

        shell_entry = by_path["frontend/shell/host.js"]
        self.assertEqual(shell_entry["kind"], "frontend-layer")
        self.assertEqual(shell_entry["layer"], "shell")
        self.assertIn("tiling", shell_entry["allowedDeps"])
        self.assertNotIn("transport", shell_entry["allowedDeps"])

        ui_entry = by_path["frontend/stratomicon-ui/index.js"]
        self.assertEqual(ui_entry["allowedDeps"], [])

        gallery_entry = by_path["plugins/core/app-gallery/ui/gallery_view.js"]
        self.assertEqual(gallery_entry["kind"], "plugin")
        self.assertEqual(gallery_entry["owner"], "app-gallery")
        self.assertEqual(gallery_entry["requires"], ["app-media"])

        self.assertIn("docs/assets/mutation-pipeline-and-events.svg", data["triggeredSvgs"])
        self.assertIn("docs/assets/frontend-module-architecture.svg", data["triggeredSvgs"])
        self.assertIn("python3 -B scripts/sync-api-overview.py --write", data["syncCommands"])
        self.assertIn("python3 -B scripts/sync-plugin-api.py --write", data["syncCommands"])
        self.assertIn("bash scripts/build-plugin-wasm.sh", data["syncCommands"])
        self.assertTrue(len(data["skillReferences"]) >= 1)
        for ref_rel in data["skillReferences"]:
            self.assertTrue((REPO_ROOT / ref_rel).is_file(), f"Missing routed reference: {ref_rel}")
        self.assertTrue(any("cargo test" in cmd for cmd in data["commands"]))
        self.assertTrue(any("node --test" in cmd for cmd in data["commands"]))

        text_out = run_orient(
            REPO_ROOT,
            "--paths",
            "plugins/core/app-gallery/ui/gallery_view.js",
            parse_json=False,
        )
        self.assertIn("Agent orientation", text_out)
        self.assertIn("app-gallery", text_out)
        self.assertIn("requires: app-media", text_out)
        self.assertIn("Fast TDD commands:", text_out)

    def test_slice_checklists_support_all_five_vertical_slices(self) -> None:
        for slice_name in ("command", "settings", "nom-block", "plugin", "svg"):
            data = run_orient(REPO_ROOT, "--slice", slice_name)
            self.assertEqual(data["slice"], slice_name)
            self.assertTrue(data["title"])
            self.assertGreaterEqual(len(data["steps"]), 4)
            text_out = run_orient(REPO_ROOT, "--slice", slice_name, parse_json=False)
            self.assertIn(f"Vertical slice [{slice_name}]", text_out)

    def test_contracts_search_returns_summary_and_filtered_hits(self) -> None:
        summary = run_orient(REPO_ROOT, "--contracts")
        self.assertEqual(summary["query"], "")
        self.assertGreater(summary["summary"]["apiCommands"], 50)
        self.assertGreater(summary["summary"]["pluginBridgeRpcMethods"], 20)

        cmd_hits = run_orient(REPO_ROOT, "--contracts", "append_block")
        self.assertTrue(any(item["id"] == "append_block" for item in cmd_hits["commands"]))

        clip_hits = run_orient(REPO_ROOT, "--contracts", "clipboard")
        self.assertGreater(len(clip_hits["pluginPermissions"]), 0)
        self.assertGreater(len(clip_hits["pluginRpcMethods"]), 0)

        text_hits = run_orient(REPO_ROOT, "--contracts", "append_block", parse_json=False)
        self.assertIn("append_block", text_hits)

    def test_who_imports_reports_direct_transitive_and_test_importers(self) -> None:
        graph_res = run_orient(REPO_ROOT, "--who-imports", "plugins/core/app-graph/ui/graph_layout.js")
        self.assertTrue(graph_res["exists"])
        self.assertIn("tests/frontend/app_graph_model.test.mjs", graph_res["affectedTests"])
        self.assertIn("node --test", graph_res["testCommand"])

        dom_res = run_orient(REPO_ROOT, "--who-imports", "./frontend/shared/dom.js")
        self.assertEqual(dom_res["target"], "frontend/shared/dom.js")
        self.assertGreater(len(dom_res["directImporters"]), 5)
        self.assertGreater(len(dom_res["affectedTests"]), 30)

        text_out = run_orient(
            REPO_ROOT,
            "--who-imports",
            "plugins/core/app-graph/ui/graph_layout.js",
            parse_json=False,
        )
        self.assertIn("Importers of plugins/core/app-graph/ui/graph_layout.js", text_out)

    def test_changed_mode_works_in_temp_git_repo(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-orient-git-") as tmp:
            repo = pathlib.Path(tmp).resolve()
            run_cmd(["git", "init", "-b", "main"], cwd=repo)
            run_cmd(["git", "config", "user.name", "Test User"], cwd=repo)
            run_cmd(["git", "config", "user.email", "test@example.com"], cwd=repo)
            (repo / "frontend" / "shared").mkdir(parents=True)
            (repo / "frontend" / "shared" / "util.js").write_text(
                "export const v = 1;\n", encoding="utf-8", newline="\n"
            )
            run_cmd(["git", "add", "-A"], cwd=repo)
            run_cmd(["git", "commit", "-m", "Init"], cwd=repo)

            (repo / "frontend" / "shared" / "util.js").write_text(
                "export const v = 2;\n", encoding="utf-8", newline="\n"
            )
            data = run_orient(repo, "--changed")
            self.assertEqual(data["paths"], ["frontend/shared/util.js"])
            self.assertEqual(data["ownership"][0]["layer"], "shared")
            self.assertEqual(data["ownership"][0]["allowedDeps"], ["transport"])


class WtTitleMalformedTsvTests(unittest.TestCase):
    """Verifies wt-title.py ready-queue fails closed on empty or non-integer TSV fields."""

    def test_ready_queue_fails_closed_on_malformed_numeric_fields(self) -> None:
        malformed_tsv = (
            "bad-ahead\twt/bad-ahead\t/tmp/wt1\t\t0\tclean\tno\t1700000000\tconv-1\n"
            "bad-epoch\twt/bad-epoch\t/tmp/wt2\t1\t0\tclean\tno\tnot-an-int\tconv-2\n"
            "valid-zero\twt/valid-zero\t/tmp/wt3\t0\t0\tclean\tno\t1700000001\t\n"
        )
        completed = subprocess.run(
            [sys.executable, "-B", str(WT_TITLE_SCRIPT), "ready-queue", "--porcelain"],
            input=malformed_tsv,
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        rows = [line.split("\t") for line in completed.stdout.splitlines() if line.strip()]
        by_slug = {row[2]: row for row in rows}
        self.assertEqual(by_slug["bad-ahead"][0], "skip")
        self.assertEqual(by_slug["bad-ahead"][1], "malformed_row")
        self.assertEqual(by_slug["bad-epoch"][0], "skip")
        self.assertEqual(by_slug["bad-epoch"][1], "malformed_row")
        self.assertEqual(by_slug["valid-zero"][0], "skip")
        self.assertEqual(by_slug["valid-zero"][1], "zero_commits")


if __name__ == "__main__":
    unittest.main()
