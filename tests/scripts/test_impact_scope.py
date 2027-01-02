#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Unit and integration tests for scripts/impact-scope.py automated change-impact resolution."""

from __future__ import annotations

import importlib.util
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
IMPACT_SCRIPT = REPO_ROOT / "scripts" / "impact-scope.py"


def load_impact_scope_module():
    """Loads scripts/impact-scope.py directly for helper-level unit testing."""
    spec = importlib.util.spec_from_file_location("stratomicon_impact_scope_unit", IMPACT_SCRIPT)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {IMPACT_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


IMPACT_MOD = load_impact_scope_module()


def run_impact(root: pathlib.Path, *args: str) -> dict[str, object]:
    """Runs scripts/impact-scope.py in JSON mode against `root` and parses output."""
    completed = subprocess.run(
        [sys.executable, str(IMPACT_SCRIPT), "--root", str(root), "--format", "json", *args],
        cwd=str(root),
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=30,
        check=False,
    )
    if completed.returncode != 0:
        raise AssertionError(
            f"impact-scope.py exited {completed.returncode}\n"
            f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}"
        )
    return json.loads(completed.stdout)


class ImpactScopeLiveRepoTests(unittest.TestCase):
    """Validates automated dependency graph resolution against the live Stratomicon workspace."""

    def test_verify_coverage_reaches_every_frontend_test_without_stale_bindings(self) -> None:
        completed = subprocess.run(
            [
                sys.executable,
                str(IMPACT_SCRIPT),
                "--root",
                str(REPO_ROOT),
                "--verify-coverage",
            ],
            cwd=str(REPO_ROOT),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(
            completed.returncode,
            0,
            f"coverage verification failed:\n{completed.stdout}\n{completed.stderr}",
        )

    def test_cargo_reverse_dag_includes_downstream_crates_for_prod_edits_only(self) -> None:
        prod_core = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "crates/stratomicon-core/src/events.rs",
        )
        self.assertEqual(prod_core["direct_crates"], ["stratomicon-core"])
        self.assertEqual(
            prod_core["rust_crates"],
            [
                "stratomicon-app",
                "stratomicon-core",
                "stratomicon-protocol",
                "stratomicon-server",
            ],
        )
        self.assertEqual(prod_core["js_tests"], [])
        self.assertFalse(prod_core["run_tsc"])
        self.assertEqual(prod_core["cross_clippy_crates"], [])

        # Test-only edits stay strictly inside that crate and narrow integration filter in task mode.
        test_only = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "crates/stratomicon-core/tests/api_graph.rs",
        )
        self.assertEqual(test_only["rust_crates"], ["stratomicon-core"])
        self.assertEqual(
            test_only["rust_test_filters"],
            {"stratomicon-core": ["api_graph::"]},
        )

        # Leaf crate production edit touches only stratomicon-app.
        leaf_app = run_impact(
            REPO_ROOT,
            "--mode",
            "merge",
            "--paths",
            "crates/stratomicon-app/src/window_state.rs",
        )
        self.assertEqual(leaf_app["rust_crates"], ["stratomicon-app"])
        self.assertEqual(leaf_app["cross_clippy_crates"], ["stratomicon-app"])
        self.assertEqual(leaf_app["rustdoc_crates"], ["stratomicon-app"])

    def test_js_reverse_import_graph_is_sound_and_precise(self) -> None:
        # Leaf plugin module reaches only its direct and importing tests (no Rust builds).
        graph_leaf = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "plugins/core/app-graph/ui/graph_layout.js",
        )
        self.assertEqual(
            graph_leaf["js_tests"],
            [
                "tests/frontend/action_registry.test.mjs",
                "tests/frontend/app_graph_model.test.mjs",
                "tests/frontend/app_graph_ui.test.mjs",
            ],
        )
        self.assertTrue(graph_leaf["run_tsc"])
        self.assertEqual(graph_leaf["rust_crates"], [])

        # Shared DOM helper traces transitively into shell, tiling, and plugin tests (not just 7).
        shared_dom = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "frontend/shared/dom.js",
        )
        js_tests = shared_dom["js_tests"]
        self.assertIsInstance(js_tests, list)
        self.assertGreater(len(js_tests), 30)
        self.assertIn("tests/frontend/shell_framework.test.mjs", js_tests)
        self.assertIn("tests/frontend/app_workspace_blocks.test.mjs", js_tests)
        self.assertEqual(shared_dom["rust_crates"], [])

    def test_api_contract_and_core_plugin_manifests_fan_out_automatically(self) -> None:
        contract = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "docs/contracts/api-contract.json",
        )
        self.assertTrue(contract["check_full_rules"])
        self.assertTrue(contract["run_tsc"])
        self.assertIn("stratomicon-protocol", contract["rust_crates"])
        self.assertIn("stratomicon-server", contract["rust_crates"])
        self.assertIn("stratomicon-app", contract["rust_crates"])
        self.assertIn("tests/frontend/api_contract.test.mjs", contract["js_tests"])
        self.assertIn("tests/frontend/transport.test.mjs", contract["js_tests"])

        ruleset_change = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "plugins/core/app-docs/rulesets/document.nom",
        )
        self.assertIn("stratomicon-plugin", ruleset_change["rust_crates"])
        self.assertIn("stratomicon-core", ruleset_change["rust_crates"])
        self.assertIn("stratomicon-server", ruleset_change["rust_crates"])
        self.assertIn("stratomicon-app", ruleset_change["rust_crates"])
        self.assertGreater(len(ruleset_change["js_tests"]), 0)

    def test_pure_docs_and_scripts_stay_minimal(self) -> None:
        docs_only = run_impact(
            REPO_ROOT,
            "--mode",
            "merge",
            "--paths",
            "docs/architecture.md",
        )
        self.assertTrue(docs_only["check_full_rules"])
        self.assertEqual(docs_only["rust_crates"], [])
        self.assertEqual(docs_only["js_tests"], [])
        self.assertFalse(docs_only["run_tsc"])
        self.assertEqual(docs_only["script_tests"], [])

        plugin_spec_task = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "docs/specs/strat-plugin-spec.md",
        )
        self.assertTrue(plugin_spec_task["check_full_rules"])
        self.assertEqual(plugin_spec_task["rust_crates"], ["stratomicon-core"])
        self.assertEqual(
            plugin_spec_task["rust_test_filters"],
            {"stratomicon-core": ["api_plugins::"]},
        )

        other_spec = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "docs/specs/strat-logging-spec.md",
        )
        self.assertTrue(other_spec["check_full_rules"])
        self.assertEqual(other_spec["rust_crates"], [])

        wt_only = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "scripts/wt.sh",
        )
        self.assertEqual(wt_only["rust_crates"], [])
        self.assertEqual(wt_only["js_tests"], [])
        self.assertEqual(wt_only["script_tests"], ["tests/scripts/test_wt.py"])
        self.assertEqual(wt_only["shell_check_files"], ["scripts/wt.sh"])

    def test_dts_files_trigger_sdk_tests_and_merge_full_rules(self) -> None:
        task_dts = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "types/frontend/plugins_shell.d.ts",
        )
        self.assertTrue(task_dts["run_tsc"])
        self.assertIn("tests/scripts/test_plugin_sdk.py", task_dts["script_tests"])
        self.assertIn("tests/frontend/plugin_dev_sdk.test.mjs", task_dts["js_tests"])
        self.assertFalse(task_dts["check_full_rules"])

        merge_dts = run_impact(
            REPO_ROOT,
            "--mode",
            "merge",
            "--paths",
            "types/frontend/plugins_shell.d.ts",
        )
        self.assertTrue(merge_dts["check_full_rules"])
        self.assertIn("tests/scripts/test_plugin_sdk.py", merge_dts["script_tests"])
        self.assertIn("tests/frontend/plugin_dev_sdk.test.mjs", merge_dts["js_tests"])

    def test_extended_script_mappings_cover_helpers_rules_orient_and_shell_scripts(self) -> None:
        orient = run_impact(REPO_ROOT, "--mode", "task", "--paths", "scripts/agent-orient.py")
        self.assertIn("tests/scripts/test_agent_orient.py", orient["script_tests"])

        sync_overview = run_impact(
            REPO_ROOT, "--mode", "task", "--paths", "scripts/sync-api-overview.py"
        )
        self.assertIn("tests/scripts/test_check_rules.py", sync_overview["script_tests"])
        self.assertTrue(sync_overview["check_full_rules"])

        pack = run_impact(REPO_ROOT, "--mode", "task", "--paths", "scripts/pack-plugin.sh")
        self.assertIn("scripts/pack-plugin.sh", pack["shell_check_files"])
        self.assertIn("tests/scripts/test_plugin_sdk.py", pack["script_tests"])
        self.assertTrue(pack["check_full_rules"])

        wasm_sh = run_impact(REPO_ROOT, "--mode", "task", "--paths", "scripts/build-plugin-wasm.sh")
        self.assertIn("scripts/build-plugin-wasm.sh", wasm_sh["shell_check_files"])
        self.assertIn("tests/scripts/test_verify.py", wasm_sh["script_tests"])
        self.assertTrue(wasm_sh["check_full_rules"])

        install_linux = run_impact(REPO_ROOT, "--mode", "task", "--paths", "scripts/install-linux.sh")
        self.assertIn("scripts/install-linux.sh", install_linux["shell_check_files"])
        self.assertIn("tests/scripts/test_install_linux.py", install_linux["script_tests"])

        build_linux = run_impact(REPO_ROOT, "--mode", "task", "--paths", "scripts/build-linux.sh")
        self.assertIn("scripts/build-linux.sh", build_linux["shell_check_files"])
        self.assertIn("tests/scripts/test_install_linux.py", build_linux["script_tests"])

        # Synthetic paths for scripts/rules/*.py, _lib.py, _verify_helpers.py, _shell_common.sh.
        rules_sub = run_impact(REPO_ROOT, "--mode", "task", "--paths", "scripts/rules/js_rules.py")
        self.assertIn("tests/scripts/test_check_rules.py", rules_sub["script_tests"])
        self.assertTrue(rules_sub["check_full_rules"])

        lib_py = run_impact(REPO_ROOT, "--mode", "task", "--paths", "scripts/_lib.py")
        self.assertGreaterEqual(len(lib_py["script_tests"]), 5)
        self.assertTrue(lib_py["check_full_rules"])

        verify_helpers = run_impact(
            REPO_ROOT, "--mode", "task", "--paths", "scripts/_verify_helpers.py"
        )
        self.assertIn("tests/scripts/test_verify.py", verify_helpers["script_tests"])
        self.assertIn("tests/scripts/test_impact_scope.py", verify_helpers["script_tests"])
        self.assertTrue(verify_helpers["check_full_rules"])

        shell_common = run_impact(
            REPO_ROOT, "--mode", "task", "--paths", "scripts/_shell_common.sh"
        )
        self.assertIn("tests/scripts/test_verify.py", shell_common["script_tests"])
        self.assertIn("tests/scripts/test_wt.py", shell_common["script_tests"])
        self.assertTrue(shell_common["check_full_rules"])

    def test_triggered_svgs_summary_js_list_and_commands_format(self) -> None:
        events_plan = run_impact(
            REPO_ROOT,
            "--mode",
            "task",
            "--paths",
            "crates/stratomicon-core/src/events.rs",
        )
        self.assertIn(
            "docs/assets/mutation-pipeline-and-events.svg",
            events_plan["triggered_svgs"],
        )

        # Human summary includes triggered SVGs and actual js_tests filenames with overflow cap.
        summary_proc = subprocess.run(
            [
                sys.executable,
                str(IMPACT_SCRIPT),
                "--root",
                str(REPO_ROOT),
                "--format",
                "summary",
                "--paths",
                "frontend/shared/dom.js",
            ],
            cwd=str(REPO_ROOT),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(summary_proc.returncode, 0, summary_proc.stderr)
        self.assertIn("js-tests:", summary_proc.stdout)
        self.assertIn(".test.mjs", summary_proc.stdout)
        self.assertIn("... (+", summary_proc.stdout)
        self.assertIn("svgs:", summary_proc.stdout)
        self.assertIn("docs/assets/frontend-module-architecture.svg", summary_proc.stdout)

        # --format commands emits exact copy-pasteable inner-loop commands.
        cmd_proc = subprocess.run(
            [
                sys.executable,
                str(IMPACT_SCRIPT),
                "--root",
                str(REPO_ROOT),
                "--format",
                "commands",
                "--paths",
                "plugins/core/app-graph/ui/graph_layout.js",
                "crates/stratomicon-core/tests/api_graph.rs",
            ],
            cwd=str(REPO_ROOT),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(cmd_proc.returncode, 0, cmd_proc.stderr)
        self.assertIn("python3 -B scripts/check-rules.py --paths", cmd_proc.stdout)
        self.assertIn("tsc --noEmit -p jsconfig.json && tsc --noEmit -p jsconfig.strict.json", cmd_proc.stdout)
        self.assertIn("timeout 60 node --test --test-force-exit --test-timeout=30000", cmd_proc.stdout)
        self.assertIn("tests/frontend/app_graph_model.test.mjs", cmd_proc.stdout)
        self.assertIn("cargo test -q -p stratomicon-core --test integration api_graph::", cmd_proc.stdout)

    def test_literal_prefixed_js_regex_boundary_and_specifiers_by_rel_contract(self) -> None:
        sample = (
            'import { a } from "./alpha.js";\n'
            'export { b } from "../beta.js";\n'
            'const d = await import("./gamma.js");\n'
            'foo.import("./ignored_member.js");\n'
            'reimport("./ignored_ident.js");\n'
            'export const url = "./ignored_const.js";\n'
        )
        specs = IMPACT_MOD.extract_js_relative_specifiers(sample)
        self.assertEqual(specs, ["./alpha.js", "./gamma.js", "../beta.js"])

        # Verify pinned contract: verify_frontend_test_coverage(repo_root, preloaded_js=..., specifiers_by_rel=...)
        with tempfile.TemporaryDirectory(prefix="stratomicon-specifiers-contract-") as tmp:
            root = pathlib.Path(tmp)
            (root / "frontend" / "shared").mkdir(parents=True)
            (root / "tests" / "frontend").mkdir(parents=True)
            (root / "frontend" / "shared" / "util.js").write_text(
                "export const x = 1;\n", encoding="utf-8", newline="\n"
            )
            # Even if on-disk file is empty, pre-extracted specifiers_by_rel wires the graph cleanly.
            (root / "tests" / "frontend" / "util.test.mjs").write_text(
                "// empty on disk\n", encoding="utf-8", newline="\n"
            )
            for req_test in (
                "styles.test.mjs",
                "mock_dom.test.mjs",
                "shell_framework.test.mjs",
                "tile_shell_integration.test.mjs",
                "workspace_session_state.test.mjs",
                "api_contract.test.mjs",
                "transport.test.mjs",
                "plugin_dev_sdk.test.mjs",
            ):
                (root / "tests" / "frontend" / req_test).write_text(
                    "export {};\n", encoding="utf-8", newline="\n"
                )
            errors = IMPACT_MOD.verify_frontend_test_coverage(
                root,
                preloaded_js={},
                specifiers_by_rel={
                    "tests/frontend/util.test.mjs": ["../../frontend/shared/util.js"],
                },
            )
            self.assertEqual(errors, [])


class ImpactScopeGitDiffTests(unittest.TestCase):
    """Verifies git diff detection for version-only plugin.nom bumps and cfg(target_os) triggers."""

    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-impact-git-")
        self.repo_dir = pathlib.Path(self._temp_dir.name).resolve()
        run_cmd(["git", "init", "-b", "main"], cwd=self.repo_dir)
        run_cmd(["git", "config", "user.name", "Test User"], cwd=self.repo_dir)
        run_cmd(["git", "config", "user.email", "test@example.com"], cwd=self.repo_dir)

        (self.repo_dir / "Cargo.toml").write_text(
            '[workspace]\nmembers = ["crates/stratomicon-plugin", "crates/stratomicon-core"]\n',
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "crates" / "stratomicon-plugin" / "src").mkdir(parents=True)
        (self.repo_dir / "crates" / "stratomicon-plugin" / "Cargo.toml").write_text(
            '[package]\nname = "stratomicon-plugin"\nversion = "0.1.0"\n',
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "crates" / "stratomicon-plugin" / "src" / "lib.rs").write_text(
            "pub fn ok() -> bool { true }\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "crates" / "stratomicon-core" / "src").mkdir(parents=True)
        (self.repo_dir / "crates" / "stratomicon-core" / "Cargo.toml").write_text(
            '[package]\nname = "stratomicon-core"\nversion = "0.1.0"\n'
            '[dependencies]\nstratomicon-plugin = { path = "../stratomicon-plugin" }\n',
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "crates" / "stratomicon-core" / "src" / "lib.rs").write_text(
            "pub fn core_ok() -> bool { stratomicon_plugin::ok() }\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "plugins" / "core" / "app-graph" / "ui").mkdir(parents=True)
        (self.repo_dir / "plugins" / "core" / "app-graph" / "plugin.nom").write_text(
            "NOM 1.0.0\n\nplugin 1aPpGrApH1 {\n    id app-graph\n    version 0.2.0\n}\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "plugins" / "core" / "app-graph" / "ui" / "app-graph.js").write_text(
            "export const graph = 1;\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.repo_dir / "tests" / "frontend").mkdir(parents=True)
        (self.repo_dir / "tests" / "frontend" / "app_graph.test.mjs").write_text(
            'import { graph } from "../../plugins/core/app-graph/ui/app-graph.js";\n'
            "export const seen = graph;\n",
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Initial"], cwd=self.repo_dir)

    def tearDown(self) -> None:
        self._temp_dir.cleanup()

    def test_version_only_plugin_nom_bump_avoids_core_server_fanout(self) -> None:
        manifest = self.repo_dir / "plugins" / "core" / "app-graph" / "plugin.nom"
        manifest.write_text(
            "NOM 1.0.0\n\nplugin 1aPpGrApH1 {\n    id app-graph\n    version 0.3.0\n}\n",
            encoding="utf-8",
            newline="\n",
        )
        result = run_impact(self.repo_dir, "--mode", "merge")
        self.assertEqual(result["rust_crates"], ["stratomicon-plugin"])
        self.assertEqual(result["js_tests"], ["tests/frontend/app_graph.test.mjs"])
        self.assertEqual(result["cross_clippy_crates"], [])

        # Editing non-version manifest fields triggers full core/plugin fan-out.
        manifest.write_text(
            "NOM 1.0.0\n\nplugin 1aPpGrApH1 {\n    id app-graph\n    version 0.3.0\n    permissions file:read\n}\n",
            encoding="utf-8",
            newline="\n",
        )
        semantic = run_impact(self.repo_dir, "--mode", "merge")
        self.assertIn("stratomicon-plugin", semantic["rust_crates"])
        self.assertIn("stratomicon-core", semantic["rust_crates"])

    def test_cfg_target_os_diff_triggers_cross_clippy_on_impacted_crates_only(self) -> None:
        core_lib = self.repo_dir / "crates" / "stratomicon-core" / "src" / "lib.rs"
        core_lib.write_text(
            "#[cfg(target_os = \"windows\")]\npub fn core_ok() -> bool { true }\n"
            "#[cfg(not(target_os = \"windows\"))]\npub fn core_ok() -> bool { stratomicon_plugin::ok() }\n",
            encoding="utf-8",
            newline="\n",
        )
        result = run_impact(self.repo_dir, "--mode", "task")
        self.assertEqual(result["rust_crates"], ["stratomicon-core"])
        self.assertEqual(result["cross_clippy_crates"], ["stratomicon-core"])

        # Removing #[cfg(target_os = ...)] leaves clean on-disk Rust, yet batched git diff still detects it.
        run_cmd(["git", "add", "-A"], cwd=self.repo_dir)
        run_cmd(["git", "commit", "-m", "Add cfg"], cwd=self.repo_dir)
        core_lib.write_text(
            "pub fn core_ok() -> bool { stratomicon_plugin::ok() }\n",
            encoding="utf-8",
            newline="\n",
        )
        removed_cfg = run_impact(self.repo_dir, "--mode", "task")
        self.assertEqual(removed_cfg["rust_crates"], ["stratomicon-core"])
        self.assertEqual(removed_cfg["cross_clippy_crates"], ["stratomicon-core"])

    def test_explicit_paths_preserve_leading_dot_for_dotfiles(self) -> None:
        ci_scope = run_impact(REPO_ROOT, "--mode", "merge", "--paths", ".github/workflows/ci.yml")
        self.assertTrue(ci_scope["check_full_rules"])
        self.assertIn(".github/workflows/ci.yml", ci_scope["changed_paths"])
        self.assertIn("tests/scripts/test_verify.py", ci_scope["script_tests"])

        cargo_cfg_scope = run_impact(REPO_ROOT, "--mode", "merge", "--paths", "./.cargo/config.toml")
        self.assertEqual(cargo_cfg_scope["changed_paths"], [".cargo/config.toml"])
        self.assertTrue(cargo_cfg_scope["check_full_rules"])
        self.assertIn("stratomicon-core", cargo_cfg_scope["rust_crates"])

        agent_scope = run_impact(
            REPO_ROOT, "--mode", "task", "--paths", ".agents/skills/wt-task/SKILL.md"
        )
        self.assertEqual(agent_scope["changed_paths"], [".agents/skills/wt-task/SKILL.md"])
        self.assertEqual(agent_scope["rule_paths"], [".agents/skills/wt-task/SKILL.md"])

    def test_changed_flag_merges_git_changes_with_explicit_scope_and_cross_flag(self) -> None:
        graph_js = self.repo_dir / "plugins" / "core" / "app-graph" / "ui" / "app-graph.js"
        graph_js.write_text("export const graph = 2;\n", encoding="utf-8", newline="\n")

        # Without --changed, explicit --crate stays manual-only and omits working-tree edits.
        crate_only = run_impact(self.repo_dir, "--mode", "task", "--crate", "plugin")
        self.assertEqual(crate_only["changed_paths"], [])
        self.assertEqual(crate_only["js_tests"], [])
        self.assertEqual(crate_only["rust_crates"], ["stratomicon-plugin"])
        self.assertEqual(crate_only["cross_clippy_crates"], [])

        # With --changed, Git working-tree changes merge with explicit --crate.
        merged = run_impact(self.repo_dir, "--mode", "task", "--changed", "--crate", "plugin")
        self.assertIn("plugins/core/app-graph/ui/app-graph.js", merged["changed_paths"])
        self.assertEqual(merged["js_tests"], ["tests/frontend/app_graph.test.mjs"])
        self.assertEqual(merged["rust_crates"], ["stratomicon-plugin"])

        # With --cross, all impacted Rust crates enter cross_clippy_crates.
        cross = run_impact(self.repo_dir, "--mode", "task", "--crate", "plugin", "--cross")
        self.assertEqual(cross["cross_clippy_crates"], ["stratomicon-plugin"])


if __name__ == "__main__":
    unittest.main()
