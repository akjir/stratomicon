#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Regression tests for cross-OS Rust test-helper and verify.sh parity checks."""

from __future__ import annotations

import importlib.util
import pathlib
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
CHECK_RULES_PATH = REPO_ROOT / "scripts" / "check-rules.py"


def load_check_rules_module():
    """Loads scripts/check-rules.py dynamically without emitting bytecode."""
    spec = importlib.util.spec_from_file_location("stratomicon_check_rules", CHECK_RULES_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {CHECK_RULES_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CHECK_RULES = load_check_rules_module()


class PlatformGatedTestHelperTests(unittest.TestCase):
    """Verifies check_rust_platform_gated_test_helpers catches single-OS dead test helpers."""

    def _run_helper_check(self, relative_path: str, source: str) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-rules-test-") as temp_dir:
            root = pathlib.Path(temp_dir)
            target = root / relative_path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(source, encoding="utf-8")
            errors: list[str] = []
            CHECK_RULES.check_rust_platform_gated_test_helpers([target], errors, root=root)
            return errors

    def test_detects_ungated_helper_called_only_by_unix_test(self) -> None:
        source = """\
#[cfg(test)]
mod tests {
    fn unique_temp_dir(label: &str) -> String {
        label.to_owned()
    }

    #[test]
    fn cross_platform_test() {
        assert_eq!("unique_temp_dir", "unique_temp_dir");
        // unique_temp_dir mentioned only in comment and string literal
    }

    #[cfg(unix)]
    #[test]
    fn unix_only_test() {
        let _dir = unique_temp_dir("symlink");
    }
}
"""
        errors = self._run_helper_check("crates/demo/src/security.rs", source)
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("unique_temp_dir", errors[0])
        self.assertIn("Windows", errors[0])

    def test_detects_transitive_unix_only_helper_chain(self) -> None:
        source = """\
#[cfg(test)]
mod tests {
    fn leaf_helper() -> usize {
        1
    }

    fn middle_helper() -> usize {
        leaf_helper()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_only_test() {
        assert_eq!(middle_helper(), 1);
    }
}
"""
        errors = self._run_helper_check("crates/demo/src/lib.rs", source)
        names = "\n".join(errors)
        self.assertEqual(len(errors), 2, f"expected 2 errors, got: {errors}")
        self.assertIn("leaf_helper", names)
        self.assertIn("middle_helper", names)

    def test_detects_ungated_helper_called_only_by_windows_test(self) -> None:
        source = """\
fn windows_fixture() -> &'static str {
    "C:\\\\temp"
}

#[cfg(windows)]
#[test]
fn windows_only_integration_test() {
    assert!(!windows_fixture().is_empty());
}
"""
        errors = self._run_helper_check("crates/demo/tests/windows_case.rs", source)
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("windows_fixture", errors[0])
        self.assertIn("Unix/Linux", errors[0])

    def test_allows_matching_cfg_gate_and_cross_platform_callers(self) -> None:
        source = """\
#[cfg(test)]
mod tests {
    fn shared_helper() -> usize {
        42
    }

    fn dual_gated_helper() -> usize {
        7
    }

    #[cfg(unix)]
    fn unix_helper() -> usize {
        9
    }

    #[test]
    fn runs_everywhere() {
        assert_eq!(shared_helper(), 42);
    }

    #[cfg(unix)]
    #[test]
    fn runs_on_unix() {
        assert_eq!(unix_helper(), 9);
        assert_eq!(dual_gated_helper(), 7);
    }

    #[cfg(windows)]
    #[test]
    fn runs_on_windows() {
        assert_eq!(dual_gated_helper(), 7);
    }
}
"""
        errors = self._run_helper_check("crates/demo/src/ok.rs", source)
        self.assertEqual(errors, [], f"expected no errors, got: {errors}")

    def test_skips_module_that_is_itself_os_gated(self) -> None:
        source = """\
#[cfg(all(test, unix))]
mod unix_only_tests {
    fn helper_inside_unix_mod() -> usize {
        1
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_test() {
        assert_eq!(helper_inside_unix_mod(), 1);
    }
}
"""
        errors = self._run_helper_check("crates/demo/src/unix_mod.rs", source)
        self.assertEqual(errors, [], f"expected no errors, got: {errors}")


class VerifyScriptParityTests(unittest.TestCase):
    """Verifies check_verify_script_parity enforces --all-targets and -D warnings."""

    def _run_verify_check(self, script_text: str) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-verify-test-") as temp_dir:
            root = pathlib.Path(temp_dir)
            verify_path = root / "scripts" / "verify.sh"
            verify_path.parent.mkdir(parents=True, exist_ok=True)
            verify_path.write_text(script_text, encoding="utf-8")
            errors: list[str] = []
            CHECK_RULES.check_verify_script_parity(root, errors)
            return errors

    def test_rejects_cross_clippy_without_all_targets(self) -> None:
        script = """\
run_clippy_checks() {
    cargo clippy --workspace --all-targets -- -D warnings
}
run_cross_clippy_checks() {
    cargo clippy \\
        -p stratomicon-server \\
        --target x86_64-pc-windows-gnu \\
        -- -D warnings
}
"""
        errors = self._run_verify_check(script)
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("--all-targets", errors[0])

    def test_accepts_host_and_cross_clippy_with_all_targets_and_warnings_denied(self) -> None:
        script = """\
run_clippy_checks() {
    cargo clippy --workspace --all-targets -- -D warnings
    cargo clippy --manifest-path plugins/core/pdf/wasm/Cargo.toml --target wasm32-unknown-unknown -- -D warnings
}
run_cross_clippy_checks() {
    cargo clippy --workspace --all-targets --target "$target" -- -D warnings
    cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
}
"""
        errors = self._run_verify_check(script)
        self.assertEqual(errors, [], f"expected no errors, got: {errors}")


class FrontendLayerBoundaryTests(unittest.TestCase):
    """Verifies check_frontend_layer_boundaries enforces the frontend folder DAG."""

    def _run_layer_check(self, file_map: dict[str, str]) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-fe-layers-test-") as temp_dir:
            root = pathlib.Path(temp_dir)
            paths: list[pathlib.Path] = []
            for rel_path, content in file_map.items():
                target = root / rel_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
                paths.append(target)
            errors: list[str] = []
            CHECK_RULES.check_frontend_layer_boundaries(paths, errors, root=root)
            return errors

    def test_rejects_flat_js_file_outside_app_js_at_frontend_root(self) -> None:
        errors = self._run_layer_check(
            {
                "frontend/app.js": 'import { ok } from "./shell/host.js";\nexport { ok };\n',
                "frontend/orphan.js": "export const value = 1;\n",
                "frontend/shell/host.js": "export const ok = true;\n",
            }
        )
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("frontend/orphan.js", errors[0])

    def test_rejects_undeclared_frontend_subdirectory(self) -> None:
        errors = self._run_layer_check(
            {
                "frontend/misc/helper.js": "export const value = 1;\n",
            }
        )
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("frontend/misc/helper.js", errors[0])

    def test_rejects_forbidden_cross_layer_static_and_dynamic_imports(self) -> None:
        errors = self._run_layer_check(
            {
                "frontend/transport/shared.js": (
                    'import { x } from "../shared/clipboard.js";\nexport { x };\n'
                ),
                "frontend/shared/clipboard.js": "export const x = 1;\n",
                "frontend/stratomicon-ui/index.js": (
                    'import { x } from "../shared/clipboard.js";\nexport { x };\n'
                ),
                "frontend/tiling/stage.js": (
                    'export async function load() { return import("../shell/host.js"); }\n'
                ),
                "frontend/views/vault.js": (
                    'import { load } from "../tiling/stage.js";\nexport { load };\n'
                ),
                "frontend/shell/host.js": "export const ok = true;\n",
            }
        )
        self.assertEqual(len(errors), 4, f"expected 4 errors, got: {errors}")
        joined = "\n".join(errors)
        self.assertIn("frontend/transport/shared.js", joined)
        self.assertIn("frontend/stratomicon-ui/index.js", joined)
        self.assertIn("frontend/tiling/stage.js", joined)
        self.assertIn("frontend/views/vault.js", joined)

    def test_rejects_imports_escaping_frontend_root(self) -> None:
        errors = self._run_layer_check(
            {
                "frontend/shell/host.js": (
                    'import { boot } from "../../plugins/core/app-docs/ui/app-docs.js";\n'
                    "export { boot };\n"
                ),
                "plugins/core/app-docs/ui/app-docs.js": "export const boot = true;\n",
            }
        )
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("escaping frontend/", errors[0])

    def test_rejects_broken_relative_import_target(self) -> None:
        errors = self._run_layer_check(
            {
                "frontend/shell/host.js": 'import { missing } from "./does_not_exist.js";\nexport { missing };\n',
            }
        )
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("missing target", errors[0])

    def test_rejects_direct_shell_to_transport_import(self) -> None:
        errors = self._run_layer_check(
            {
                "frontend/shell/host.js": 'import { createTransport } from "../transport/index.js";\nexport { createTransport };\n',
                "frontend/transport/index.js": "export const createTransport = () => ({});\n",
            }
        )
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("shell -> transport", errors[0])

    def test_ignores_import_examples_inside_comments(self) -> None:
        errors = self._run_layer_check(
            {
                "frontend/tiling/stage.js": (
                    "/**\n"
                    ' * Example: import { host } from "../shell/host.js";\n'
                    ' * Dynamic: import("../shell/host.js");\n'
                    " */\n"
                    '// import { nope } from "../../plugins/core/app-docs/ui/app-docs.js";\n'
                    'import { dom } from "../shared/dom.js";\n'
                    "export const ok = dom;\n"
                ),
                "frontend/shared/dom.js": "export const dom = 1;\n",
            }
        )
        self.assertEqual(errors, [], f"expected no errors, got: {errors}")

    def test_accepts_valid_layered_frontend_dag(self) -> None:
        errors = self._run_layer_check(
            {
                "frontend/app.js": (
                    'import { host } from "./shell/host.js";\n'
                    'import { createTransport } from "./transport/index.js";\n'
                    "export { createTransport, host };\n"
                ),
                "frontend/stratomicon-ui/index.js": "export const ui = 1;\n",
                "frontend/transport/clipboard.js": "export const ok = true;\n",
                "frontend/transport/index.js": (
                    'import { ok } from "./clipboard.js";\nexport const createTransport = () => ok;\n'
                ),
                "frontend/shared/dom.js": (
                    'import { createTransport } from "../transport/index.js";\nexport { createTransport };\n'
                ),
                "frontend/declarative/controller.js": (
                    'import { ui } from "../stratomicon-ui/index.js";\nexport { ui };\n'
                ),
                "frontend/tiling/stage.js": (
                    'import { createTransport } from "../shared/dom.js";\nexport { createTransport };\n'
                ),
                "frontend/plugin-host/sandbox.js": (
                    'import { createTransport } from "../shared/dom.js";\n'
                    'import { ui } from "../stratomicon-ui/index.js";\n'
                    'import { ok } from "../transport/clipboard.js";\n'
                    "export { createTransport, ok, ui };\n"
                ),
                "frontend/views/vault.js": (
                    'import { createTransport } from "../shared/dom.js";\nexport { createTransport };\n'
                ),
                "frontend/shell/host.js": (
                    'import { ui } from "../declarative/controller.js";\n'
                    'import { ok } from "../plugin-host/sandbox.js";\n'
                    'import { createTransport } from "../tiling/stage.js";\n'
                    'import { createTransport as v } from "../views/vault.js";\n'
                    "export const host = { createTransport, ok, ui, v };\n"
                ),
            }
        )
        self.assertEqual(errors, [], f"expected no errors, got: {errors}")


if __name__ == "__main__":
    unittest.main()
