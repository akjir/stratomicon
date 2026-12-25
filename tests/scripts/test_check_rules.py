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


if __name__ == "__main__":
    unittest.main()
