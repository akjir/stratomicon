#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Unit and integration tests for scripts/agent-orient.py and malformed wt-title.py TSV guards."""

from __future__ import annotations

import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

SCRIPT_TESTS_DIR = str(pathlib.Path(__file__).resolve().parent)
if SCRIPT_TESTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_TESTS_DIR)

from shell_helpers import resolve_bash_executable, run_cmd

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
ORIENT_SCRIPT = REPO_ROOT / "scripts" / "agent-orient.py"
BENCH_SCRIPT = REPO_ROOT / "scripts" / "run-scale-benchmarks.sh"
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

        settings_slice = run_orient(REPO_ROOT, "--slice", "settings")
        joined_steps = "\n".join(settings_slice["steps"])
        self.assertIn("vault_storage_settings", joined_steps)
        self.assertIn("actions_overview", joined_steps)
        self.assertIn("switch_helpers.js", joined_steps)
        self.assertIn(".skit-toggle", joined_steps)
        self.assertIn('role="switch"', joined_steps)

    def test_brief_mode_and_auto_grouping_threshold(self) -> None:
        brief_paths = [
            "crates/stratomicon-core/src/events.rs",
            "crates/stratomicon-core/src/error.rs",
            "crates/stratomicon-core/src/lib.rs",
            "plugins/core/app-gallery/ui/gallery_view.js",
            "docs/contracts/api-contract.json",
        ]
        brief_text = run_orient(REPO_ROOT, "--brief", "--paths", *brief_paths, parse_json=False)
        self.assertIn("Agent orientation [brief]", brief_text)
        self.assertIn("crate stratomicon-core (3 files):", brief_text)
        self.assertIn("plugin app-gallery (1 file; requires: app-media):", brief_text)
        self.assertIn("SVGs (", brief_text)
        self.assertIn("Sync (", brief_text)
        self.assertIn("Refs (", brief_text)
        self.assertIn("Fast TDD commands:", brief_text)
        self.assertNotIn("-> crate", brief_text)

        brief_json = run_orient(REPO_ROOT, "--brief", "--paths", *brief_paths, parse_json=True)
        self.assertTrue(brief_json["brief"])
        self.assertEqual(brief_json["pathCount"], len(brief_paths))
        groups_by_owner = {grp["owner"]: grp for grp in brief_json["ownershipGroups"]}
        self.assertEqual(groups_by_owner["stratomicon-core"]["count"], 3)
        self.assertEqual(groups_by_owner["app-gallery"]["requires"], ["app-media"])

        # Boundary test: exactly 15 paths keeps exact per-file text output.
        fifteen_paths = [f"crates/stratomicon-core/src/mod_{index:02d}.rs" for index in range(15)]
        fifteen_text = run_orient(REPO_ROOT, "--paths", *fifteen_paths, parse_json=False)
        self.assertIn("crates/stratomicon-core/src/mod_00.rs -> crate `stratomicon-core`", fifteen_text)
        self.assertNotIn("(15 files", fifteen_text)

        # Boundary test: 16 paths (>15) auto-groups ownership in default text mode.
        sixteen_paths = fifteen_paths + ["crates/stratomicon-core/src/mod_15.rs"]
        sixteen_text = run_orient(REPO_ROOT, "--paths", *sixteen_paths, parse_json=False)
        self.assertIn("crate `stratomicon-core` (16 files;", sixteen_text)
        self.assertIn("... (+11 more)", sixteen_text)
        self.assertNotIn("-> crate `stratomicon-core`", sixteen_text)

    def test_symbols_extracts_rust_and_js_outlines_in_text_and_json(self) -> None:
        # Verify against real repo files first.
        real_text = run_orient(
            REPO_ROOT,
            "--symbols",
            "frontend/views/actions_overview.js",
            "crates/stratomicon-core/src/logging/trace.rs",
            parse_json=False,
        )
        self.assertIn("Symbols in frontend/views/actions_overview.js", real_text)
        self.assertIn("export function createActionsOverviewController", real_text)
        self.assertIn("Symbols in crates/stratomicon-core/src/logging/trace.rs", real_text)
        self.assertIn("pub struct PerfTraceSpan", real_text)
        self.assertIn("impl PerfTraceSpan", real_text)

        with tempfile.TemporaryDirectory(prefix="stratomicon-orient-symbols-") as tmp:
            root = pathlib.Path(tmp).resolve()
            (root / "src").mkdir(parents=True)
            rs_file = root / "src" / "sample.rs"
            rs_file.write_text(
                "\n".join(
                    [
                        "// pub fn commented_out() {}",
                        "/* nested /* pub struct Fake; */ still comment */",
                        'pub const LABEL: &str = "demo";',
                        "pub(crate) type ResultAlias<'a> = Result<&'a str, ()>;",
                        "pub mod child;",
                        "pub struct Alpha<'a> {",
                        "    pub field: &'a str,",
                        "}",
                        "pub(super) enum Mode {",
                        "    Fast,",
                        "}",
                        "pub trait Runner {",
                        "    fn run(&self);",
                        "}",
                        "impl<'a> Alpha<'a> {",
                        "    pub fn compute(",
                        "        &self,",
                        "        raw: &'a str,",
                        "    ) -> bool {",
                        '        let _fake = r#"',
                        "pub fn inside_raw_string() {}",
                        '"#;',
                        "        !raw.is_empty()",
                        "    }",
                        "}",
                        "",
                    ]
                ),
                encoding="utf-8",
                newline="\n",
            )
            js_file = root / "src" / "sample.mjs"
            js_file.write_text(
                "\n".join(
                    [
                        "/* export function ignoredInComment() {} */",
                        "const REGEX_TRAP = /[/*]/;",
                        "export const MAX_ITEMS = 42;",
                        "export let activeCount = 0;",
                        "export async function loadData(",
                        "    id,",
                        "    signal,",
                        ") {",
                        "    const tpl = `",
                        "export function ignoredInTemplate() {}",
                        "`;",
                        "    return { id, signal, tpl };",
                        "}",
                        "export class DemoView extends BaseView {",
                        "    render() {}",
                        "}",
                        "export {",
                        "    MAX_ITEMS,",
                        "    activeCount,",
                        "};",
                        "",
                    ]
                ),
                encoding="utf-8",
                newline="\n",
            )

            data = run_orient(
                root,
                "--symbols",
                "src/sample.rs",
                "src/sample.mjs",
                "src/missing.rs",
                parse_json=True,
            )
            by_path = {entry["path"]: entry for entry in data["files"]}

            rs_entry = by_path["src/sample.rs"]
            self.assertTrue(rs_entry["exists"])
            self.assertEqual(rs_entry["language"], "rust")
            rs_sigs = [(sym["line"], sym["kind"], sym["signature"]) for sym in rs_entry["symbols"]]
            rs_joined = "\n".join(sig for _, _, sig in rs_sigs)
            self.assertIn('pub const LABEL: &str = "demo";', rs_joined)
            self.assertIn("pub(crate) type ResultAlias<'a> = Result<&'a str, ()>;", rs_joined)
            self.assertIn("pub mod child", rs_joined)
            self.assertIn("pub struct Alpha<'a>", rs_joined)
            self.assertIn("pub(super) enum Mode", rs_joined)
            self.assertIn("pub trait Runner", rs_joined)
            self.assertIn("impl<'a> Alpha<'a>", rs_joined)
            self.assertIn("pub fn compute(&self, raw: &'a str) -> bool", rs_joined)
            self.assertNotIn("commented_out", rs_joined)
            self.assertNotIn("Fake", rs_joined)
            self.assertNotIn("inside_raw_string", rs_joined)

            js_entry = by_path["src/sample.mjs"]
            self.assertTrue(js_entry["exists"])
            self.assertEqual(js_entry["language"], "js")
            js_joined = "\n".join(sym["signature"] for sym in js_entry["symbols"])
            self.assertIn("export const MAX_ITEMS = 42;", js_joined)
            self.assertIn("export let activeCount = 0;", js_joined)
            self.assertIn("export async function loadData(id, signal)", js_joined)
            self.assertIn("export class DemoView extends BaseView", js_joined)
            self.assertIn("export { MAX_ITEMS, activeCount };", js_joined)
            self.assertNotIn("ignoredInComment", js_joined)
            self.assertNotIn("ignoredInTemplate", js_joined)

            missing_entry = by_path["src/missing.rs"]
            self.assertFalse(missing_entry["exists"])
            self.assertEqual(missing_entry["symbols"], [])

            text_out = run_orient(
                root,
                "--symbols",
                "src/sample.rs",
                "src/sample.mjs",
                "src/missing.rs",
                parse_json=False,
            )
            self.assertIn("3: pub const LABEL: &str = \"demo\";", text_out)
            self.assertIn("5: export async function loadData(id, signal)", text_out)
            self.assertIn("Symbols in src/missing.rs (missing)", text_out)

    def test_tests_flag_emits_only_mapped_test_files_and_commands(self) -> None:
        data = run_orient(
            REPO_ROOT,
            "--tests",
            "crates/stratomicon-core/src/events.rs",
            "plugins/core/app-graph/ui/graph_layout.js",
            "scripts/agent-orient.py",
            parse_json=True,
        )
        self.assertIn("stratomicon-core", data["rustCrates"])
        self.assertIn("tests/frontend/app_graph_model.test.mjs", data["jsTests"])
        self.assertIn("tests/scripts/test_agent_orient.py", data["scriptTests"])
        self.assertIn("tests/frontend/app_graph_model.test.mjs", data["testFiles"])
        self.assertIn("tests/scripts/test_agent_orient.py", data["testFiles"])
        self.assertTrue(any("cargo test" in cmd for cmd in data["commands"]))
        self.assertTrue(any("node --test" in cmd for cmd in data["commands"]))
        self.assertTrue(any("unittest" in cmd for cmd in data["commands"]))
        # Must NOT include non-test rule or tsc commands.
        self.assertFalse(any("check-rules.py" in cmd for cmd in data["commands"]))
        self.assertFalse(any("tsc --noEmit" in cmd for cmd in data["commands"]))

        text_out = run_orient(
            REPO_ROOT,
            "--tests",
            "plugins/core/app-graph/ui/graph_layout.js",
            "scripts/agent-orient.py",
            parse_json=False,
        )
        self.assertIn("files:", text_out)
        self.assertIn("commands:", text_out)
        self.assertIn("tests/frontend/app_graph_model.test.mjs", text_out)
        self.assertIn("tests/scripts/test_agent_orient.py", text_out)
        self.assertNotIn("Agent orientation", text_out)
        self.assertNotIn("Ownership:", text_out)
        self.assertNotIn("check-rules.py", text_out)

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


class RunScaleBenchmarksRssTests(unittest.TestCase):
    """Validates backward-compatible CLI and `--rss` peak-RSS wrapper in run-scale-benchmarks.sh."""

    def test_help_documents_rss_option(self) -> None:
        bash_bin = resolve_bash_executable()
        completed = subprocess.run(
            [bash_bin, str(BENCH_SCRIPT), "--help"],
            cwd=str(REPO_ROOT),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("--rss", completed.stdout)
        self.assertIn("BENCH_PEAK_RSS_KIB", completed.stdout)

    @unittest.skipIf(os.name == "nt", "POSIX resource.getrusage wrapper test")
    def test_rss_flag_parses_cargo_json_and_emits_peak_rss_lines(self) -> None:
        bash_bin = resolve_bash_executable()
        with tempfile.TemporaryDirectory(prefix="stratomicon-bench-rss-") as tmp:
            bin_dir = pathlib.Path(tmp)
            fake_bin = bin_dir / "fake-bench-bin"
            fake_bin.write_text(
                "#!/usr/bin/env bash\n"
                'printf "[SCALE_BENCH] args=%s\\n" "$*"\n',
                encoding="utf-8",
                newline="\n",
            )
            fake_bin.chmod(fake_bin.stat().st_mode | stat.S_IXUSR)

            fake_cargo = bin_dir / "cargo"
            fake_cargo.write_text(
                "#!/usr/bin/env bash\n"
                'target=""\n'
                'prev=""\n'
                'for arg in "$@"; do\n'
                '  if [[ "$prev" == "--test" ]]; then target="$arg"; fi\n'
                '  prev="$arg"\n'
                "done\n"
                f'printf \'{{"reason":"compiler-artifact","target":{{"name":"%s"}},"profile":{{"test":true}},"executable":"{fake_bin}"}}\\n\' "$target"\n',
                encoding="utf-8",
                newline="\n",
            )
            fake_cargo.chmod(fake_cargo.stat().st_mode | stat.S_IXUSR)

            env = os.environ.copy()
            env["PATH"] = f"{bin_dir}{os.pathsep}{env.get('PATH', '')}"
            env["STRATOMICON_DISABLE_TIMEOUT"] = "1"
            completed = subprocess.run(
                [bash_bin, str(BENCH_SCRIPT), "--profile", "ci", "--rss"],
                cwd=str(REPO_ROOT),
                env=env,
                text=True,
                encoding="utf-8",
                capture_output=True,
                timeout=30,
                check=False,
            )
            self.assertEqual(
                completed.returncode,
                0,
                f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}",
            )
            self.assertIn(
                "[SCALE_BENCH] args=--nocapture --test-threads=1 scale_ci_1k_documents_open_paginate_search_save",
                completed.stdout,
            )
            self.assertIn(
                "BENCH_PEAK_RSS_KIB profile=scale_ci_1k_documents_open_paginate_search_save ru_maxrss_kib=",
                completed.stdout,
            )
            self.assertIn(
                "BENCH_PEAK_RSS_KIB profile=concurrent_bridge_contention_1k_vault_reports_lock_telemetry ru_maxrss_kib=",
                completed.stdout,
            )


if __name__ == "__main__":
    unittest.main()
