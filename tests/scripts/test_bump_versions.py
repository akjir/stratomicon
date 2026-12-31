#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Unit and integration tests for scripts/bump-versions.py commit-time version bumping."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
BUMP_SCRIPT = REPO_ROOT / "scripts" / "bump-versions.py"
CHECK_RULES_PATH = REPO_ROOT / "scripts" / "check-rules.py"


def load_check_rules_module():
    """Loads scripts/check-rules.py dynamically without emitting bytecode."""
    spec = importlib.util.spec_from_file_location("stratomicon_check_rules_bump", CHECK_RULES_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {CHECK_RULES_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CHECK_RULES = load_check_rules_module()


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


def build_mock_workspace(root: pathlib.Path) -> None:
    """Writes a minimal valid Stratomicon workspace matching check-rules.py version checks."""
    files = {
        "Cargo.toml": (
            "[workspace]\n"
            'members = ["crates/stratomicon-core", "crates/stratomicon-app"]\n'
            'exclude = ["plugins/core/app-pdf/wasm"]\n'
            "\n"
            "[workspace.package]\n"
            'version = "0.10.0"\n'
        ),
        "crates/stratomicon-core/Cargo.toml": (
            "[package]\n"
            'name = "stratomicon-core"\n'
            "version.workspace = true\n"
        ),
        "crates/stratomicon-core/src/lib.rs": "pub fn ok() -> bool { true }\n",
        "crates/stratomicon-core/src/unit_tests.rs": "#[test] fn t() {}\n",
        "crates/stratomicon-app/Cargo.toml": (
            "[package]\n"
            'name = "stratomicon-app"\n'
            'version = "0.12.0"\n'
        ),
        "crates/stratomicon-app/src/lib.rs": "pub fn app() {}\n",
        "crates/stratomicon-app/tauri.conf.json": '{\n  "productName": "Stratomicon",\n  "version": "0.12.0"\n}\n',
        "crates/stratomicon-app/build.rs": (
            'const ALLOWED_CORE_PLUGIN_IDS: &[&str] = &["app-docs", "app-pdf"];\n'
        ),
        "crates/stratomicon-plugin/tests/plugin_system.rs": (
            "fn assertions() {\n"
            '    assert_eq!(info.version, "0.10.0");\n'
            '    assert_eq!(app_docs.version, "0.15.0");\n'
            '    assert_eq!(app_pdf.version, "0.10.0");\n'
            "}\n"
        ),
        "frontend/index.html": (
            '<div class="vault-manager-version" id="vault-manager-version">Version 0.10.0</div>\n'
        ),
        "frontend/views/vault.js": 'const state = { coreVersion: "0.10.0" };\n',
        "frontend/shell/host.js": "export const host = true;\n",
        "README.md": "> Stratomicon is in early development (`0.10.0`).\n",
        "plugins/core/app-docs/plugin.nom": (
            "NOM 1.0.0\n\n"
            "plugin 4bAsE1mN9p 2026-12-25T00:00:00Z {\n"
            "    plugin_spec 0.5.0\n"
            "    id app-docs\n"
            '    name "Documents"\n'
            "    version 0.15.0\n"
            "    origin core\n"
            "    required true\n"
            "    ui_slot slot-documents 2026-12-25T00:00:00Z {\n"
            "        id documents\n"
            "        version 0.15.0\n"
            "    }\n"
            "}\n"
        ),
        "plugins/core/app-docs/ui/app-docs.js": "export const docs = true;\n",
        "plugins/core/app-pdf/plugin.nom": (
            "NOM 1.0.0\n\n"
            "plugin 7pDfApP100 2026-12-27T00:00:00Z {\n"
            "    plugin_spec 0.5.0\n"
            "    id app-pdf\n"
            '    name "PDF viewer"\n'
            "    version 0.10.0\n"
            "    origin core\n"
            "}\n"
        ),
        "plugins/core/app-pdf/wasm/Cargo.toml": (
            "[package]\n"
            'name = "stratomicon-pdf-toolkit"\n'
            'version = "0.10.0"\n'
        ),
        "plugins/core/app-pdf/wasm/src/abi.rs": (
            "const PLUGIN_INFO_JSON: &str =\n"
            '    r#"{"abiVersion":2,"pluginId":"app-pdf","version":"0.10.0","commands":["inspect_pdf"],"hooks":[]}"#;\n'
        ),
        "docs/specs/nom-base-spec.md": (
            "# NOM Base Format Specification\n\n"
            "**Version:** 1.0.0\n"
            "**Status:** Final\n\n"
            "## 1. Scope\n\n"
            "**Version:** 0.1.0\n"
        ),
        "docs/specs/strat-plugin-spec.md": (
            "# Stratomicon Plugin Architecture Specification\n\n"
            "**Version:** 0.10.0\n"
            "**Status:** Active\n\n"
            "## 1. Scope\n\n"
            "Body.\n"
        ),
        "docs/codebase-map.md": (
            "# Stratomicon Codebase Map\n\n"
            "### 1.2 Crates, Plugins, and Specs Version Matrix\n\n"
            "| Crate | Version | Scope | Manifest |\n"
            "| :--- | :--- | :--- | :--- |\n"
            "| `stratomicon-core` | `0.10.0` | `workspace` | [`crates/stratomicon-core/Cargo.toml`](../crates/stratomicon-core/Cargo.toml) |\n"
            "| `stratomicon-app` | `0.12.0` | `workspace` | [`crates/stratomicon-app/Cargo.toml`](../crates/stratomicon-app/Cargo.toml) |\n"
            "| `stratomicon-pdf-toolkit` | `0.10.0` | `standalone` | [`plugins/core/app-pdf/wasm/Cargo.toml`](../plugins/core/app-pdf/wasm/Cargo.toml) |\n\n"
            "| Plugin ID | Name | Version | Origin | Required | Manifest |\n"
            "| :--- | :--- | :--- | :--- | :--- | :--- |\n"
            "| `app-docs` | Documents | `0.15.0` | `core` | `true` | [`plugins/core/app-docs/plugin.nom`](../plugins/core/app-docs/plugin.nom) |\n"
            "| `app-pdf` | PDF viewer | `0.10.0` | `core` | `false` | [`plugins/core/app-pdf/plugin.nom`](../plugins/core/app-pdf/plugin.nom) |\n\n"
            "| Spec ID | Category | Version | Document |\n"
            "| :--- | :--- | :--- | :--- |\n"
            "| `nom-base-spec` | `category-1` | `1.0.0` | [`docs/specs/nom-base-spec.md`](specs/nom-base-spec.md) |\n"
            "| `strat-plugin-spec` | `category-2` | `0.10.0` | [`docs/specs/strat-plugin-spec.md`](specs/strat-plugin-spec.md) |\n"
        ),
    }
    for rel, content in files.items():
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8", newline="\n")


def all_workspace_files(root: pathlib.Path) -> list[pathlib.Path]:
    """Lists non-git files under root for check_crate_and_plugin_version_matrix."""
    return sorted(
        path
        for path in root.rglob("*")
        if path.is_file() and ".git" not in path.relative_to(root).parts
    )


class BumpVersionsScriptTests(unittest.TestCase):
    """Verifies scripts/bump-versions.py detection, mirror updates, and check-rules parity."""

    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory(prefix="stratomicon-bump-test-")
        self.root = pathlib.Path(self._temp_dir.name).resolve()
        build_mock_workspace(self.root)
        run_cmd(["git", "init", "-b", "main"], cwd=self.root)
        run_cmd(["git", "config", "user.name", "Test User"], cwd=self.root)
        run_cmd(["git", "config", "user.email", "test@example.com"], cwd=self.root)
        run_cmd(["git", "add", "-A"], cwd=self.root)
        run_cmd(["git", "commit", "-m", "Initial mock workspace"], cwd=self.root)

    def tearDown(self) -> None:
        self._temp_dir.cleanup()

    def run_bump(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        return run_cmd(
            [sys.executable, str(BUMP_SCRIPT), "--root", str(self.root), *args],
            cwd=self.root,
            check=check,
        )

    def assert_matrix_valid(self) -> None:
        errors: list[str] = []
        CHECK_RULES.check_crate_and_plugin_version_matrix(
            all_workspace_files(self.root),
            errors,
            root=self.root,
        )
        self.assertEqual(errors, [], f"version matrix errors after bump: {errors}")

    def test_frontend_only_change_bumps_only_stratomicon_app(self) -> None:
        """Pure frontend edits bump stratomicon-app and tauri.conf.json without bumping core."""
        (self.root / "frontend" / "shell" / "host.js").write_text(
            "export const host = false;\n",
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "frontend/shell/host.js"], cwd=self.root)

        # Dry run must not mutate files.
        dry = self.run_bump("--staged")
        self.assertIn("Versions: stratomicon-app 0.13.0", dry.stdout)
        self.assertNotIn("stratomicon-core", dry.stdout)
        self.assertIn('version = "0.12.0"', (self.root / "crates/stratomicon-app/Cargo.toml").read_text(encoding="utf-8"))

        # Apply updates app Cargo.toml, tauri.conf.json, and codebase-map.md while keeping core untouched.
        applied = self.run_bump("--staged", "--apply")
        self.assertIn("Versions: stratomicon-app 0.13.0", applied.stdout)
        self.assertIn('version = "0.13.0"', (self.root / "crates/stratomicon-app/Cargo.toml").read_text(encoding="utf-8"))
        self.assertIn('"version": "0.13.0"', (self.root / "crates/stratomicon-app/tauri.conf.json").read_text(encoding="utf-8"))
        self.assertIn("version.workspace = true", (self.root / "crates/stratomicon-core/Cargo.toml").read_text(encoding="utf-8"))
        self.assert_matrix_valid()

    def test_core_and_plugin_change_updates_explicit_version_and_plugin_system_test(self) -> None:
        """Touching core and app-docs converts workspace version, bumps plugin, and syncs tests."""
        (self.root / "crates/stratomicon-core/src/lib.rs").write_text(
            "pub fn ok() -> bool { false }\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.root / "plugins/core/app-docs/ui/app-docs.js").write_text(
            "export const docs = false;\n",
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "-A"], cwd=self.root)

        applied = self.run_bump("--staged", "--apply")
        self.assertIn("Versions: stratomicon-core 0.11.0, app-docs 0.16.0", applied.stdout)
        self.assertIn('version = "0.11.0"', (self.root / "crates/stratomicon-core/Cargo.toml").read_text(encoding="utf-8"))
        plugin_nom = (self.root / "plugins/core/app-docs/plugin.nom").read_text(encoding="utf-8")
        self.assertIn("    version 0.16.0\n", plugin_nom)
        # Nested block version line must remain untouched.
        self.assertIn("        version 0.15.0\n", plugin_nom)
        plugin_tests = (self.root / "crates/stratomicon-plugin/tests/plugin_system.rs").read_text(
            encoding="utf-8"
        )
        self.assertIn('assert_eq!(app_docs.version, "0.16.0");', plugin_tests)
        self.assert_matrix_valid()

    def test_ignores_docs_tests_and_new_plugins(self) -> None:
        """Pure docs, test files, and newly added 0.1.0 plugins do not trigger bumps."""
        (self.root / "crates/stratomicon-core/src/unit_tests.rs").write_text(
            "#[test] fn t() { assert!(true); }\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.root / "README.md").write_text(
            "> Stratomicon is in early development (`0.10.0`).\nMore docs.\n",
            encoding="utf-8",
            newline="\n",
        )
        new_plugin_dir = self.root / "plugins" / "examples" / "brand-new"
        new_plugin_dir.mkdir(parents=True, exist_ok=True)
        (new_plugin_dir / "plugin.nom").write_text(
            "NOM 1.0.0\n\n"
            "plugin 9nEwPlUg1n 2026-12-27T00:00:00Z {\n"
            "    plugin_spec 0.5.0\n"
            "    id brand-new\n"
            '    name "Brand new"\n'
            "    version 0.1.0\n"
            "    origin external\n"
            "}\n",
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "-A"], cwd=self.root)

        result = self.run_bump("--staged", "--apply")
        self.assertIn("No crate, plugin, or spec version bumps required.", result.stdout)
        self.assertIn("version 0.1.0", (new_plugin_dir / "plugin.nom").read_text(encoding="utf-8"))

    def test_pdf_wasm_bump_syncs_abi_and_test_and_emits_rebuild_note(self) -> None:
        """Standalone PDF WASM crate updates Cargo.toml, abi.rs, plugin_system.rs, and matrix."""
        (self.root / "plugins/core/app-pdf/wasm/src/abi.rs").write_text(
            "const PLUGIN_INFO_JSON: &str =\n"
            '    r#"{"abiVersion":2,"pluginId":"app-pdf","version":"0.10.0","commands":["inspect_pdf"],"hooks":[]}"#;\n'
            "// updated\n",
            encoding="utf-8",
            newline="\n",
        )
        run_cmd(["git", "add", "-A"], cwd=self.root)

        applied = self.run_bump("--staged", "--apply")
        self.assertIn("Versions: stratomicon-pdf-toolkit 0.11.0", applied.stdout)
        self.assertIn("scripts/build-plugin-wasm.sh", applied.stdout)
        self.assertIn('"version":"0.11.0"', (self.root / "plugins/core/app-pdf/wasm/src/abi.rs").read_text(encoding="utf-8"))
        self.assertIn(
            'assert_eq!(info.version, "0.11.0");',
            (self.root / "crates/stratomicon-plugin/tests/plugin_system.rs").read_text(encoding="utf-8"),
        )
        self.assert_matrix_valid()

    def test_all_workspace_and_exclude_flags(self) -> None:
        """--all-workspace syncs workspace mirrors; --exclude skips specified targets."""
        excluded = self.run_bump(
            "--paths",
            "crates/stratomicon-core/src/lib.rs",
            "plugins/core/app-docs/ui/app-docs.js",
            "--exclude",
            "stratomicon-core",
        )
        self.assertIn("Versions: app-docs 0.16.0", excluded.stdout)
        self.assertNotIn("stratomicon-core", excluded.stdout)

        ws = self.run_bump("--all-workspace", "--apply")
        self.assertIn("stratomicon-core 0.11.0", ws.stdout)
        self.assertIn("stratomicon-app 0.13.0", ws.stdout)
        self.assertIn('version = "0.11.0"', (self.root / "Cargo.toml").read_text(encoding="utf-8"))
        self.assertIn("Version 0.11.0<", (self.root / "frontend/index.html").read_text(encoding="utf-8"))
        self.assertIn('coreVersion: "0.11.0"', (self.root / "frontend/views/vault.js").read_text(encoding="utf-8"))
        self.assertIn("(`0.11.0`)", (self.root / "README.md").read_text(encoding="utf-8"))
        self.assert_matrix_valid()

    def test_explicit_targets_and_unknown_target_rejection(self) -> None:
        """Explicit --crates/--plugins override detection and reject unknown identifiers."""
        explicit = self.run_bump("--crates", "stratomicon-app", "--plugins", "app-pdf")
        self.assertIn("Versions: stratomicon-app 0.13.0, app-pdf 0.11.0", explicit.stdout)

        bad_crate = self.run_bump("--crates", "stratomicon-missing", check=False)
        self.assertEqual(bad_crate.returncode, 2)
        self.assertIn("stratomicon-missing", bad_crate.stderr)

        bad_plugin = self.run_bump("--plugins", "unknown-plugin", check=False)
        self.assertEqual(bad_plugin.returncode, 2)
        self.assertIn("unknown-plugin", bad_plugin.stderr)

    def test_android_changes_packaging_tests_and_comment_braces_sync_cleanly(self) -> None:
        """platforms/android/ bumps stratomicon-app, app-pdf syncs plugin_packaging.rs, and // braces stay ignored."""
        # Add plugin_packaging.rs mirror assertions and // comment with unmatched brace in plugin.nom.
        packaging_path = self.root / "crates/stratomicon-plugin/tests/plugin_packaging.rs"
        packaging_path.write_text(
            'fn sample() {\n'
            '    let _ = temp.join("app-pdf-0.10.0.NOMP");\n'
            '    assert_eq!(list[0].id, "app-pdf");\n'
            '    assert_eq!(list[0].version, "0.10.0");\n'
            '    assert_eq!(info.version, "0.10.0");\n'
            '}\n',
            encoding="utf-8",
            newline="\n",
        )
        wasmi_engine_path = self.root / "crates/stratomicon-plugin/src/wasm_runtime/wasmi_engine.rs"
        wasmi_engine_path.parent.mkdir(parents=True, exist_ok=True)
        wasmi_engine_path.write_text(
            'fn wasmi_sample() {\n'
            '    assert_eq!(info.plugin_id, "app-pdf");\n'
            '    assert_eq!(info.version, "0.10.0");\n'
            '}\n',
            encoding="utf-8",
            newline="\n",
        )
        pdf_manifest = self.root / "plugins/core/app-pdf/plugin.nom"
        pdf_manifest.write_text(
            pdf_manifest.read_text(encoding="utf-8").replace(
                "    origin core\n",
                '    // trailing comment with unmatched } brace\n    description "Handles {braces}"\n    origin core\n',
            ),
            encoding="utf-8",
            newline="\n",
        )
        android_file = self.root / "platforms/android/MainActivity.kt"
        android_file.parent.mkdir(parents=True, exist_ok=True)
        android_file.write_text("class MainActivity\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.root)
        run_cmd(["git", "commit", "-m", "Seed android and packaging fixture"], cwd=self.root)

        android_file.write_text("class MainActivity { /* updated */ }\n", encoding="utf-8", newline="\n")
        (self.root / "plugins/core/app-pdf/wasm/src/abi.rs").write_text(
            "const PLUGIN_INFO_JSON: &str =\n"
            '    r#"{"abiVersion":2,"pluginId":"app-pdf","version":"0.10.0","commands":["inspect_pdf"],"hooks":[]}"#;\n'
            "// updated2\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.root / "plugins/core/app-pdf/ui/app-pdf.js").parent.mkdir(parents=True, exist_ok=True)
        (self.root / "plugins/core/app-pdf/ui/app-pdf.js").write_text(
            "export const pdf = true;\n", encoding="utf-8", newline="\n"
        )
        run_cmd(["git", "add", "-A"], cwd=self.root)

        applied = self.run_bump("--staged", "--apply")
        self.assertIn("stratomicon-app 0.13.0", applied.stdout)
        self.assertIn("stratomicon-pdf-toolkit 0.11.0", applied.stdout)
        self.assertIn("app-pdf 0.11.0", applied.stdout)
        updated_packaging = packaging_path.read_text(encoding="utf-8")
        self.assertIn("app-pdf-0.11.0.NOMP", updated_packaging)
        self.assertIn('assert_eq!(list[0].version, "0.11.0");', updated_packaging)
        self.assertIn('assert_eq!(info.version, "0.11.0");', updated_packaging)
        self.assertIn(
            'assert_eq!(info.version, "0.11.0");',
            wasmi_engine_path.read_text(encoding="utf-8"),
        )
        self.assert_matrix_valid()

    def test_last_inherited_crate_migrates_workspace_version_to_metadata_and_all_workspace_works(self) -> None:
        """Bumping the last version.workspace crate drops [workspace.package].version and updates metadata."""
        applied = self.run_bump("--crates", "stratomicon-core", "--apply")
        self.assertIn("Versions: stratomicon-core 0.11.0", applied.stdout)
        root_cargo = (self.root / "Cargo.toml").read_text(encoding="utf-8")
        self.assertIn("[workspace.metadata.stratomicon]", root_cargo)
        self.assertIn('version = "0.10.0"', root_cargo)
        self.assertNotIn('[workspace.package]\nversion = "0.10.0"', root_cargo)
        self.assert_matrix_valid()

        all_ws = self.run_bump("--all-workspace", "--apply")
        self.assertIn("stratomicon-core 0.12.0", all_ws.stdout)
        self.assertIn("stratomicon-app 0.13.0", all_ws.stdout)
        updated_cargo = (self.root / "Cargo.toml").read_text(encoding="utf-8")
        self.assertIn("[workspace.metadata.stratomicon]\nversion = \"0.11.0\"", updated_cargo)
        self.assertNotIn("[workspace.package]\nversion =", updated_cargo)
        self.assertIn("Version 0.11.0<", (self.root / "frontend/index.html").read_text(encoding="utf-8"))
        self.assertIn('coreVersion: "0.11.0"', (self.root / "frontend/views/vault.js").read_text(encoding="utf-8"))
        self.assertIn("(`0.11.0`)", (self.root / "README.md").read_text(encoding="utf-8"))
        self.assert_matrix_valid()

    def test_type_declarations_and_strict_jsconfig_do_not_trigger_bumps(self) -> None:
        """Changes under types/frontend/ or jsconfig.strict.json must not bump stratomicon-app."""
        types_file = self.root / "types/frontend/runtime_transport.d.ts"
        types_file.parent.mkdir(parents=True, exist_ok=True)
        types_file.write_text("interface StratomiconTransport {}\n", encoding="utf-8", newline="\n")
        (self.root / "jsconfig.strict.json").write_text('{"extends": "./jsconfig.json"}\n', encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.root)
        preview = self.run_bump("--staged")
        self.assertNotIn("stratomicon-app", preview.stdout)

    def test_explicit_paths_preserve_leading_dots_and_strip_only_dot_slash(self) -> None:
        """--paths strips leading './' without corrupting dotfiles like .github/workflows/ci.yml."""
        preview_dot = self.run_bump("--paths", ".github/workflows/ci.yml", "./.cargo/config.toml")
        self.assertIn("No crate, plugin, or spec version bumps required.", preview_dot.stdout)
        preview_core = self.run_bump("--paths", "./crates/stratomicon-core/src/lib.rs")
        self.assertIn("stratomicon-core 0.11.0", preview_core.stdout)

    def test_spec_changes_bump_existing_specs_skip_new_specs_and_sync_matrix(self) -> None:
        """Modified existing specs bump +1 minor in header and matrix; newly added 0.10.0 specs do not."""
        plugin_spec = self.root / "docs/specs/strat-plugin-spec.md"
        plugin_spec.write_text(
            plugin_spec.read_text(encoding="utf-8") + "Added clause.\n",
            encoding="utf-8",
            newline="\n",
        )
        nom_spec = self.root / "docs/specs/nom-base-spec.md"
        nom_spec.write_text(
            nom_spec.read_text(encoding="utf-8") + "Added base note.\n",
            encoding="utf-8",
            newline="\n",
        )
        new_spec = self.root / "docs/specs/strat-new-spec.md"
        new_spec.write_text(
            "# New Specification\n\n**Version:** 0.10.0\n**Status:** Active\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.root / "docs/architecture.md").write_text("# Architecture\n", encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.root)

        dry = self.run_bump("--staged")
        self.assertIn("Versions: nom-base-spec 1.1.0, strat-plugin-spec 0.11.0", dry.stdout)
        self.assertNotIn("strat-new-spec", dry.stdout)

        applied = self.run_bump("--staged", "--apply")
        self.assertIn("Versions: nom-base-spec 1.1.0, strat-plugin-spec 0.11.0", applied.stdout)
        self.assertIn("**Version:** 0.11.0\n", plugin_spec.read_text(encoding="utf-8"))
        nom_text = nom_spec.read_text(encoding="utf-8")
        self.assertIn("**Version:** 1.1.0\n", nom_text)
        # Body text after section heading must remain untouched.
        self.assertIn("## 1. Scope\n\n**Version:** 0.1.0\n", nom_text)
        self.assertIn("**Version:** 0.10.0\n", new_spec.read_text(encoding="utf-8"))
        # Remove the unregistered new spec before verifying Section 1.2 parity on existing specs.
        new_spec.unlink()
        self.assert_matrix_valid()

        # Explicit --specs, --exclude, and unknown spec ID rejection.
        explicit = self.run_bump("--specs", "strat-plugin-spec")
        self.assertIn("Versions: strat-plugin-spec 0.12.0", explicit.stdout)
        excluded = self.run_bump("--specs", "strat-plugin-spec", "--exclude", "strat-plugin-spec")
        self.assertIn("No crate, plugin, or spec version bumps required.", excluded.stdout)
        bad_spec = self.run_bump("--specs", "strat-missing-spec", check=False)
        self.assertEqual(bad_spec.returncode, 2)
        self.assertIn("strat-missing-spec", bad_spec.stderr)

    def test_app_capabilities_and_icons_bump_app_and_json_mode_works(self) -> None:
        """Changes under capabilities/ and icons/ bump stratomicon-app; --json emits structured plan."""
        cap_file = self.root / "crates/stratomicon-app/capabilities/default.json"
        cap_file.parent.mkdir(parents=True, exist_ok=True)
        cap_file.write_text('{"identifier": "default"}\n', encoding="utf-8", newline="\n")
        icon_file = self.root / "crates/stratomicon-app/icons/icon.png"
        icon_file.parent.mkdir(parents=True, exist_ok=True)
        icon_file.write_bytes(b"\x89PNG\r\n\x1a\n")
        run_cmd(["git", "add", "-A"], cwd=self.root)
        run_cmd(["git", "commit", "-m", "Add capabilities and icons"], cwd=self.root)

        # No-op --json emits valid empty JSON payload.
        empty_json = self.run_bump("--staged", "--json")
        empty_data = json.loads(empty_json.stdout)
        self.assertEqual(empty_data["bumpedCrates"], {})
        self.assertEqual(empty_data["bumpedPlugins"], {})
        self.assertEqual(empty_data["bumpedSpecs"], {})
        self.assertEqual(empty_data["modifiedFiles"], [])
        self.assertEqual(empty_data["versionsTrailer"], "")

        # Editing capabilities/ triggers stratomicon-app bump and atomic write leaves no temp files.
        cap_file.write_text('{"identifier": "default", "windows": ["main"]}\n', encoding="utf-8", newline="\n")
        run_cmd(["git", "add", "-A"], cwd=self.root)
        cap_json = self.run_bump("--staged", "--json", "--apply")
        cap_data = json.loads(cap_json.stdout)
        self.assertTrue(cap_data["applied"])
        self.assertEqual(cap_data["bumpedCrates"], {"stratomicon-app": {"from": "0.12.0", "to": "0.13.0"}})
        self.assertEqual(cap_data["bumpedPlugins"], {})
        self.assertEqual(cap_data["bumpedSpecs"], {})
        self.assertIn("crates/stratomicon-app/Cargo.toml", cap_data["modifiedFiles"])
        self.assertEqual(cap_data["versionsTrailer"], "Versions: stratomicon-app 0.13.0")
        leftover_tmps = list((self.root / "crates/stratomicon-app").glob("*.tmp"))
        self.assertEqual(leftover_tmps, [])
        self.assert_matrix_valid()

        # Editing icons/ also triggers stratomicon-app bump.
        icon_preview = self.run_bump("--paths", "crates/stratomicon-app/icons/icon.png", "--json")
        icon_data = json.loads(icon_preview.stdout)
        self.assertEqual(icon_data["bumpedCrates"], {"stratomicon-app": {"from": "0.13.0", "to": "0.14.0"}})


if __name__ == "__main__":
    unittest.main()
