#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Regression tests for cross-OS Rust test-helper and verify.sh parity checks."""

from __future__ import annotations

import importlib.util
import pathlib
import re
import subprocess
import sys
import tempfile
import tomllib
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
            root = pathlib.Path(temp_dir).resolve()
            target = root / relative_path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(source, encoding="utf-8", newline="\n")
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

    def test_detects_nested_cfg_test_mod_const_struct_and_os_imports(self) -> None:
        source = """\
#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    const UNIX_ONLY_CONST: usize = 7;

    struct UnixOnlyFixture {
        value: usize,
    }

    impl UnixOnlyFixture {
        fn new() -> Self {
            Self { value: UNIX_ONLY_CONST }
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_test() {
        let fixture = UnixOnlyFixture::new();
        assert_eq!(fixture.value, 7);
    }
}
"""
        errors = self._run_helper_check("crates/demo/src/nested.rs", source)
        joined = "\n".join(errors)
        self.assertIn("std::os::unix::*", joined)
        self.assertIn("UNIX_ONLY_CONST", joined)
        self.assertIn("UnixOnlyFixture", joined)

    def test_respects_external_path_module_os_gate_and_escaped_quote_char(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-rules-ext-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            parent = root / "crates" / "demo" / "src" / "lib.rs"
            child = root / "crates" / "demo" / "src" / "unix_tests.rs"
            parent.parent.mkdir(parents=True, exist_ok=True)
            parent.write_text(
                '#[cfg(all(test, unix))]\n#[path = "unix_tests.rs"]\nmod tests;\n',
                encoding="utf-8",
                newline="\n",
            )
            child.write_text(
                "fn only_linux() -> char { '\\'' }\n"
                "#[cfg(target_os = \"linux\")]\n"
                "#[test]\n"
                "fn run() { assert_eq!(only_linux(), '\\''); }\n",
                encoding="utf-8",
                newline="\n",
            )
            errors: list[str] = []
            CHECK_RULES.check_rust_platform_gated_test_helpers([parent, child], errors, root=root)
            self.assertEqual(errors, [], f"expected no errors, got: {errors}")

        masked = CHECK_RULES.mask_rust_non_code("let q = '\\''; let after = 1;")
        self.assertIn("let after = 1;", masked)


class RustCrossOsPortabilityTests(unittest.TestCase):
    """Verifies check_rust_cross_os_portability catches derivable Windows CI failure classes."""

    def _run_portability_check(self, relative_path: str, source: str) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-cross-os-test-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            target = root / relative_path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(source, encoding="utf-8", newline="\n")
            errors: list[str] = []
            CHECK_RULES.check_rust_cross_os_portability([target], errors, root=root)
            return errors

    def test_detects_canonical_vs_raw_path_comparison(self) -> None:
        bad = """\
#[cfg(test)]
mod tests {
    #[test]
    fn bad_canonical_eq() {
        assert_eq!(
            state.core().resolve_vault_file_path("a.txt").unwrap(),
            vault_dir.join("a.txt")
        );
    }
}
"""
        errors = self._run_portability_check("crates/demo/src/ipc_tests.rs", bad)
        self.assertTrue(any("CROSS-OS-CANONICAL" in err for err in errors), errors)

        good = """\
#[cfg(test)]
mod tests {
    #[test]
    fn good_canonical_eq() {
        assert_eq!(
            state.core().resolve_vault_file_path("a.txt").unwrap(),
            fs::canonicalize(vault_dir.join("a.txt")).unwrap()
        );
    }
}
"""
        self.assertEqual(
            self._run_portability_check("crates/demo/src/ipc_tests.rs", good), []
        )

    def test_detects_posix_file_url_and_posix_absolute_path_in_os_validators(self) -> None:
        bad = """\
#[cfg(test)]
mod tests {
    #[test]
    fn bad_posix_fixtures() {
        let u = FilePath::from_str("file:///home/alice/Welcome.nom").unwrap();
        let _ = validate_local_open_path(Path::new("/home/alice/paper.pdf"));
        let _ = validate_system_path("/tmp/../etc/passwd");
        let _ = read_bounded_external_import_file("/tmp/file.png", 128);
    }
}
"""
        errors = self._run_portability_check("crates/demo/src/platform_tests.rs", bad)
        self.assertEqual(len(errors), 4, f"expected 4 errors, got: {errors}")

        gated = """\
#[cfg(test)]
mod tests {
    #[test]
    fn gated_fixtures() {
        #[cfg(unix)]
        {
            let _ = FilePath::from_str("file:///home/alice/Welcome.nom").unwrap();
            let _ = validate_local_open_path(Path::new("/home/alice/paper.pdf"));
        }
        #[cfg(windows)]
        {
            let _ = FilePath::from_str("file:///C:/Users/alice/Welcome.nom").unwrap();
            let _ = validate_local_open_path(Path::new(r"C:\\Users\\alice\\paper.pdf"));
        }
    }
}
"""
        self.assertEqual(
            self._run_portability_check("crates/demo/src/platform_tests.rs", gated), []
        )

    def test_detects_ntfs_case_collision_and_windows_forbidden_filenames(self) -> None:
        bad = """\
#[cfg(test)]
mod tests {
    #[test]
    fn bad_ntfs_names() {
        fs::write(root.join("Apple.txt"), "a").unwrap();
        fs::write(root.join("apple.txt"), "b").unwrap();
        fs::write(root.join("CON.txt"), "c").unwrap();
        fs::write(root.join("note:ads.txt"), "d").unwrap();
    }
}
"""
        errors = self._run_portability_check("crates/demo/src/fs_tests.rs", bad)
        joined = "\n".join(errors)
        self.assertIn("case-colliding paths", joined)
        self.assertIn("CON.txt", joined)
        self.assertIn("note:ads.txt", joined)

    def test_detects_vault_path_vs_raw_os_path_str_comparison(self) -> None:
        bad = """\
#[test]
fn bad_slash_compare() {
    let vault_str = vault_dir.to_str().expect("utf8");
    assert_eq!(status.vault_path.as_deref(), Some(vault_str));
    assert_eq!(body["vaultPath"], json!(vault_dir.to_str().expect("utf8")));
    assert_eq!(core.preferred_startup_vault_path().as_deref(), Some(vault_dir.to_string_lossy().as_ref()));
}
"""
        errors = self._run_portability_check("crates/demo/tests/api.rs", bad)
        self.assertEqual(len(errors), 3, f"expected 3 errors, got: {errors}")

        good = """\
#[test]
fn good_slash_compare() {
    let expected = vault_dir.to_str().expect("utf8").replace('\\\\', "/");
    assert_eq!(status.vault_path.as_deref(), Some(expected.as_str()));
    let moved = state.move_vault(vault_dir.to_str().expect("utf8")).expect("move");
    assert_eq!(core.preferred_startup_vault_path().as_deref(), Some(moved.vault.path.as_str()));
}
"""
        self.assertEqual(self._run_portability_check("crates/demo/tests/api.rs", good), [])

    def test_detects_temp_helper_missing_atomic_counter(self) -> None:
        bad = """\
fn unique_temp_vault(label: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    std::env::temp_dir().join(format!("{label}-{nanos}"))
}
"""
        errors = self._run_portability_check("crates/demo/tests/common.rs", bad)
        self.assertTrue(any("CROSS-OS-TEMP-UNIQUE" in err for err in errors), errors)

        good = """\
fn unique_temp_vault(label: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("{label}-{}-{seq}", std::process::id()))
}
"""
        self.assertEqual(self._run_portability_check("crates/demo/tests/common.rs", good), [])

    def test_detects_unix_command_and_ungated_home_env_on_windows(self) -> None:
        bad = """\
fn run_unix_stuff() {
    let _ = Command::new("chmod").arg("600").status();
    let _ = env::var_os("HOME");
}
"""
        errors = self._run_portability_check("crates/demo/src/os.rs", bad)
        joined = "\n".join(errors)
        self.assertIn("CROSS-OS-UNIX-CMD", joined)
        self.assertIn("CROSS-OS-ENV-HOME", joined)

        good = """\
fn run_portable_stuff() {
    #[cfg(unix)]
    let _ = Command::new("chmod").arg("600").status();
    let _ = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"));
}
"""
        self.assertEqual(self._run_portability_check("crates/demo/src/os.rs", good), [])

    def test_inherits_os_gate_from_parent_mod_declaration(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-mod-cfg-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            mod_file = root / "crates" / "demo" / "src" / "mod.rs"
            linux_file = root / "crates" / "demo" / "src" / "linux_only.rs"
            mod_file.parent.mkdir(parents=True, exist_ok=True)
            mod_file.write_text(
                '#[cfg(target_os = "linux")]\nmod linux_only;\n',
                encoding="utf-8",
                newline="\n",
            )
            linux_file.write_text(
                'fn home() { let _ = env::var_os("HOME"); }\n',
                encoding="utf-8",
                newline="\n",
            )
            errors: list[str] = []
            CHECK_RULES.check_rust_cross_os_portability([mod_file, linux_file], errors, root=root)
            self.assertEqual(errors, [], f"expected no errors, got: {errors}")


class ScriptCrossOsHygieneTests(unittest.TestCase):
    """Verifies check_script_cross_os_hygiene catches CRLF Python writes and unportable shell calls."""

    def _run_script_check(self, relative_path: str, content: str) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-script-hygiene-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            target = root / relative_path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8", newline="\n")
            errors: list[str] = []
            CHECK_RULES.check_script_cross_os_hygiene([target], errors, root=root)
            return errors

    def test_rejects_python_write_text_without_lf_newline_or_utf8(self) -> None:
        errors = self._run_script_check(
            "scripts/gen.py",
            'path.write_text("hello", encoding="utf-8")\nother.read_text()\n',
        )
        self.assertEqual(len(errors), 2, f"expected 2 errors, got: {errors}")

        ok = self._run_script_check(
            "scripts/gen.py",
            'path.write_text("hello", encoding="utf-8", newline="\\n")\nother.read_text(encoding="utf-8")\n',
        )
        self.assertEqual(ok, [])

    def test_rejects_bare_python3_and_unstripped_rustup_in_cross_platform_shell(self) -> None:
        errors = self._run_script_check(
            "scripts/tool.sh",
            'installed="$(rustup target list --installed)"\npython3 scripts/check-rules.py\n',
        )
        self.assertEqual(len(errors), 2, f"expected 2 errors, got: {errors}")

        linux_only_ok = self._run_script_check(
            "scripts/install-linux.sh",
            "python3 -c 'print(1)'\n",
        )
        self.assertEqual(linux_only_ok, [])

    def test_rejects_url_pathname_in_frontend_tests(self) -> None:
        errors = self._run_script_check(
            "tests/frontend/sample.test.mjs",
            'const dir = new URL("./fixtures", import.meta.url).pathname;\n',
        )
        self.assertEqual(len(errors), 1, f"expected 1 error, got: {errors}")
        self.assertIn("CROSS-OS-JS-PATH", errors[0])

    def test_rejects_bare_bash_subprocess_in_python_scripts_and_tests(self) -> None:
        errors = self._run_script_check(
            "tests/scripts/test_demo.py",
            (
                "import subprocess\n"
                'subprocess.run(["bash", "scripts/verify.sh"], check=True)\n'
                'run_cmd(["sh", "scripts/wt.sh"], cwd=".")\n'
            ),
        )
        self.assertEqual(len(errors), 2, f"expected 2 errors, got: {errors}")
        for error in errors:
            self.assertIn("CROSS-OS-SCRIPT-HYGIENE", error)

        portable_ok = self._run_script_check(
            "tests/scripts/test_demo.py",
            (
                "import subprocess\n"
                'bash_bin = resolve_bash_executable()\n'
                'subprocess.run([bash_bin, "scripts/verify.sh"], check=True)\n'
                'run_cmd([bash_bin, "scripts/wt.sh"], cwd=".")\n'
            ),
        )
        self.assertEqual(portable_ok, [])


class VerifyScriptParityTests(unittest.TestCase):
    """Verifies check_verify_script_parity enforces --all-targets, -D warnings, and --no-fail-fast."""

    def _run_verify_check(self, script_text: str) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-verify-test-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            verify_path = root / "scripts" / "verify.sh"
            verify_path.parent.mkdir(parents=True, exist_ok=True)
            verify_path.write_text(script_text, encoding="utf-8", newline="\n")
            errors: list[str] = []
            CHECK_RULES.check_verify_script_parity(root, errors)
            return errors

    def test_rejects_cross_clippy_without_all_targets_and_tests_without_no_fail_fast(self) -> None:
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
run_rust_tests() {
    cargo test --workspace
}
"""
        errors = self._run_verify_check(script)
        self.assertEqual(len(errors), 2, f"expected 2 errors, got: {errors}")
        joined = "\n".join(errors)
        self.assertIn("--all-targets", joined)
        self.assertIn("--no-fail-fast", joined)

    def test_accepts_host_and_cross_clippy_with_all_targets_and_warnings_denied(self) -> None:
        script = """\
run_clippy_checks() {
    run_with_timeout 300 cargo clippy --workspace --all-targets -- -D warnings
    run_with_timeout 300 cargo clippy --manifest-path plugins/core/app-pdf/wasm/Cargo.toml --target wasm32-unknown-unknown -- -D warnings
}
run_cross_clippy_checks() {
    run_with_timeout 300 cargo clippy --workspace --all-targets --target "$target" -- -D warnings
    run_with_timeout 300 cargo clippy -p stratomicon-plugin --no-default-features --all-targets --target "$target" -- -D warnings
}
run_rust_tests() {
    run_with_timeout 300 cargo test --workspace --lib --tests --no-fail-fast
}
run_frontend_tests() {
    run_with_timeout 120 node --test --test-force-exit --test-concurrency="$concurrency" --test-timeout="$timeout_ms" "${test_files[@]}"
}
"""
        errors = self._run_verify_check(script)
        self.assertEqual(errors, [], f"expected no errors, got: {errors}")

    def test_rejects_frontend_tests_without_force_exit_or_timeout(self) -> None:
        script = """\
run_clippy_checks() {
    cargo clippy --workspace --all-targets -- -D warnings
}
run_cross_clippy_checks() {
    cargo clippy --workspace --all-targets --target "$target" -- -D warnings
}
run_rust_tests() {
    cargo test --workspace --no-fail-fast
}
run_frontend_tests() {
    node --test --test-concurrency="$concurrency" "${test_files[@]}"
}
"""
        errors = self._run_verify_check(script)
        joined = "\n".join(errors)
        self.assertIn("--test-force-exit", joined)
        self.assertIn("--test-timeout=", joined)

    def test_workspace_dev_profile_avoids_optimized_build_override(self) -> None:
        cargo_path = REPO_ROOT / "Cargo.toml"
        manifest = tomllib.loads(cargo_path.read_text(encoding="utf-8"))
        dev_profile = manifest.get("profile", {}).get("dev", {})
        build_override = dev_profile.get("build-override", {})
        opt_level = build_override.get("opt-level")
        self.assertIn(
            opt_level,
            (None, 0, "0"),
            f"Cargo.toml [profile.dev.build-override] opt-level={opt_level!r} slows cold CI builds",
        )

    def test_workspace_release_dist_profiles_and_frontend_types_layout(self) -> None:
        cargo_path = REPO_ROOT / "Cargo.toml"
        manifest = tomllib.loads(cargo_path.read_text(encoding="utf-8"))
        profiles = manifest.get("profile", {})
        release_profile = profiles.get("release", {})
        dist_profile = profiles.get("dist", {})

        self.assertEqual(release_profile.get("lto"), "thin")
        self.assertEqual(release_profile.get("opt-level"), "s")
        self.assertEqual(release_profile.get("panic"), "abort")
        self.assertEqual(release_profile.get("strip"), "symbols")
        self.assertEqual(dist_profile.get("inherits"), "release")
        self.assertEqual(dist_profile.get("lto"), "fat")
        self.assertEqual(dist_profile.get("codegen-units"), 1)

        self.assertFalse(
            (REPO_ROOT / "frontend" / "types").exists(),
            "frontend/types must stay outside frontend/ so Tauri frontendDist excludes .d.ts files",
        )
        self.assertFalse(
            (REPO_ROOT / "frontend" / "jsconfig.strict.json").exists(),
            "jsconfig.strict.json must stay at repository root outside frontend/",
        )
        self.assertTrue((REPO_ROOT / "types" / "frontend" / "runtime_transport.d.ts").is_file())
        self.assertTrue((REPO_ROOT / "jsconfig.strict.json").is_file())

    def test_verify_script_and_ci_use_cold_build_safe_step_timeout(self) -> None:
        verify_text = (REPO_ROOT / "scripts" / "verify.sh").read_text(encoding="utf-8")
        ci_text = (REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")

        ci_default_match = re.search(
            r'if\s+\[\[\s*"\$\{CI:-\}"\s*==\s*"true"\s*\|\|\s*"\$\{CI:-\}"\s*==\s*"1"\s*\]\];\s*then'
            r"[\s\S]*?DEFAULT_STEP_TIMEOUT_SECS=(\d+)",
            verify_text,
        )
        self.assertIsNotNone(
            ci_default_match,
            "scripts/verify.sh must raise DEFAULT_STEP_TIMEOUT_SECS when CI=true|1",
        )
        assert ci_default_match is not None
        self.assertGreaterEqual(int(ci_default_match.group(1)), 600)
        self.assertIn(
            'STEP_TIMEOUT_SECS="${STRATOMICON_STEP_TIMEOUT_SECS:-$DEFAULT_STEP_TIMEOUT_SECS}"',
            verify_text,
        )

        ci_step_match = re.search(
            r'^\s*STRATOMICON_STEP_TIMEOUT_SECS:\s*"?(\d+)"?\s*$',
            ci_text,
            re.MULTILINE,
        )
        self.assertIsNotNone(
            ci_step_match,
            ".github/workflows/ci.yml must explicitly set STRATOMICON_STEP_TIMEOUT_SECS",
        )
        job_timeout_match = re.search(r"^\s*timeout-minutes:\s*(\d+)\s*$", ci_text, re.MULTILINE)
        self.assertIsNotNone(job_timeout_match)
        assert ci_step_match is not None and job_timeout_match is not None
        ci_step_secs = int(ci_step_match.group(1))
        job_timeout_secs = int(job_timeout_match.group(1)) * 60
        self.assertGreaterEqual(ci_step_secs, 600)
        self.assertLess(ci_step_secs, job_timeout_secs)

    def test_detects_unmapped_and_stale_frontend_tests_in_verify_script(self) -> None:
        script = """\
run_clippy_checks() {
    cargo clippy --workspace --all-targets -- -D warnings
}
run_cross_clippy_checks() {
    cargo clippy --workspace --all-targets --target "$target" -- -D warnings
}
run_rust_tests() {
    cargo test --workspace --no-fail-fast
}
run_frontend_tests() {
    node --test --test-force-exit --test-timeout=60000 "${test_files[@]}"
}
run_scoped_verification() {
    python3 scripts/impact-scope.py --format shell
}
"""
        with tempfile.TemporaryDirectory(prefix="stratomicon-verify-fe-map-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            verify_path = root / "scripts" / "verify.sh"
            verify_path.parent.mkdir(parents=True, exist_ok=True)
            verify_path.write_text(script, encoding="utf-8", newline="\n")
            impact_src = REPO_ROOT / "scripts" / "impact-scope.py"
            (root / "scripts" / "impact-scope.py").write_text(
                impact_src.read_text(encoding="utf-8"),
                encoding="utf-8",
                newline="\n",
            )
            (root / "frontend" / "shell").mkdir(parents=True, exist_ok=True)
            (root / "frontend" / "shell" / "host.js").write_text(
                "export const host = 1;\n",
                encoding="utf-8",
                newline="\n",
            )
            fe_dir = root / "tests" / "frontend"
            fe_dir.mkdir(parents=True, exist_ok=True)
            (fe_dir / "mapped_shell.test.mjs").write_text(
                'import { host } from "../../frontend/shell/host.js";\nexport { host };\n',
                encoding="utf-8",
                newline="\n",
            )
            (fe_dir / "unmapped_new.test.mjs").write_text(
                "// orphan test with no imports or explicit binding\n",
                encoding="utf-8",
                newline="\n",
            )

            errors: list[str] = []
            CHECK_RULES.check_verify_script_parity(root, errors)
            joined = "\n".join(errors)
            self.assertIn("tests/frontend/unmapped_new.test.mjs", joined)
            self.assertIn("explicit test binding", joined)

    def test_real_repo_maps_every_frontend_test_in_verify_script(self) -> None:
        errors: list[str] = []
        CHECK_RULES.check_verify_script_parity(REPO_ROOT, errors)
        self.assertEqual(errors, [], f"real repo verify.sh parity errors: {errors}")


class MaskingAndScopingTests(unittest.TestCase):
    """Verifies fast Rust/JS comment+string maskers and CLI path/scope filtering."""

    def test_mask_rust_non_code_and_comments_only_handle_nested_comments_raw_strings_and_chars(
        self,
    ) -> None:
        sample = (
            "let a = /* outer /* inner */ still comment */ 1;\n"
            'let raw = r##"hello "/* not comment */" # world"##;\n'
            'let braw = br#"bytes // not comment"#;\n'
            'let ident_r = foo_r;\n'
            "let ch1 = '\\''; let ch2 = 'x'; let life: &'static str = \"ok // keep\";\n"
            "// trailing comment\n"
            "let end = 2;\n"
        )
        masked = CHECK_RULES.mask_rust_non_code(sample)
        self.assertEqual(len(masked), len(sample))
        self.assertEqual(masked.count("\n"), sample.count("\n"))
        self.assertNotIn("inner", masked)
        self.assertNotIn("still comment", masked)
        self.assertNotIn("hello", masked)
        self.assertNotIn("bytes", masked)
        self.assertIn("let ident_r = foo_r;", masked)
        self.assertIn("let life: &'static str =", masked)
        self.assertIn("let end = 2;", masked)
        self.assertNotIn("trailing comment", masked)

        comment_free = CHECK_RULES.mask_rust_comments_only(sample)
        self.assertEqual(len(comment_free), len(sample))
        self.assertEqual(comment_free.count("\n"), sample.count("\n"))
        self.assertNotIn("inner", comment_free)
        self.assertNotIn("trailing comment", comment_free)
        self.assertIn('r##"hello "/* not comment */" # world"##', comment_free)
        self.assertIn('"ok // keep"', comment_free)

    def test_strip_js_comments_preserves_strings_templates_and_newlines(self) -> None:
        sample = (
            'const url = "https://example.com//not-comment";\n'
            "const tpl = `line1\n/* not comment */\n// still template`;\n"
            "/* block\ncomment */\n"
            "const x = 1; // trailing\n"
        )
        stripped = CHECK_RULES.strip_js_comments(sample)
        self.assertEqual(stripped.count("\n"), sample.count("\n"))
        self.assertIn("https://example.com//not-comment", stripped)
        self.assertIn("/* not comment */", stripped)
        self.assertNotIn("block", stripped)
        self.assertNotIn("trailing", stripped)
        self.assertIn("const x = 1;", stripped)

    def test_filter_workspace_files_by_paths_matches_files_and_dirs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-scope-test-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            f1 = root / "frontend" / "tiling" / "stage.js"
            f2 = root / "crates" / "stratomicon-core" / "src" / "lib.rs"
            for item in (f1, f2):
                item.parent.mkdir(parents=True, exist_ok=True)
                item.write_text("x\n", encoding="utf-8", newline="\n")
            filtered = CHECK_RULES.filter_workspace_files(
                [f1, f2], ["frontend/tiling"], root=root
            )
            self.assertEqual(filtered, [f1])

    def test_filter_workspace_files_preserves_leading_dot_paths(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-scope-dot-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            dot_skill = root / ".agents" / "skills" / "demo" / "SKILL.md"
            dot_ci = root / ".github" / "workflows" / "ci.yml"
            for item in (dot_skill, dot_ci):
                item.parent.mkdir(parents=True, exist_ok=True)
                item.write_text("x\n", encoding="utf-8", newline="\n")
            filtered = CHECK_RULES.filter_workspace_files(
                [dot_skill, dot_ci],
                [".agents/skills/demo/SKILL.md", "./.github/workflows/ci.yml"],
                root=root,
            )
            self.assertEqual(filtered, [dot_skill, dot_ci])


class FrontendLayerBoundaryTests(unittest.TestCase):
    """Verifies check_frontend_layer_boundaries enforces the frontend folder DAG."""

    def _run_layer_check(self, file_map: dict[str, str]) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-fe-layers-test-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            paths: list[pathlib.Path] = []
            for rel_path, content in file_map.items():
                target = root / rel_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8", newline="\n")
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


class CrateAndPluginVersionMatrixTests(unittest.TestCase):
    """Verifies check_crate_and_plugin_version_matrix enforces 1:1 manifest and doc parity."""

    def _build_valid_workspace(self, root: pathlib.Path) -> list[pathlib.Path]:
        files_to_write = {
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
            "crates/stratomicon-app/Cargo.toml": (
                "[package]\n"
                'name = "stratomicon-app"\n'
                "version.workspace = true\n"
            ),
            "crates/stratomicon-app/tauri.conf.json": '{\n  "version": "0.10.0"\n}\n',
            "crates/stratomicon-app/build.rs": (
                'const ALLOWED_CORE_PLUGIN_IDS: &[&str] = &["app-docs", "app-pdf"];\n'
            ),
            "frontend/index.html": (
                '<div class="vault-manager-version" id="vault-manager-version">Version 0.10.0</div>\n'
            ),
            "frontend/views/vault.js": 'const state = { coreVersion: "0.10.0" };\n',
            "README.md": "> Stratomicon is in early development (`0.10.0`).\n",
            "plugins/core/app-docs/plugin.nom": (
                "NOM 1.0.0\n\n"
                "plugin 4bAsE1mN9p 2026-12-25T00:00:00Z {\n"
                "    plugin_spec 0.5.0\n"
                "    id app-docs\n"
                '    name "Documents"\n'
                "    version 0.10.0\n"
                "    origin core\n"
                "    required true\n"
                "    ui_slot slot-documents 2026-12-25T00:00:00Z {\n"
                "        id documents\n"
                '        title "Documents {nested}"\n'
                "    }\n"
                "}\n"
            ),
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
                'const PLUGIN_INFO_JSON: &str =\n'
                '    r#"{"abiVersion":2,"pluginId":"app-pdf","version":"0.10.0","commands":["inspect_pdf","plan_pdf_transform"],"hooks":[]}"#;\n'
            ),
            "plugins/examples/mock-external/plugin.nom": (
                "NOM 1.0.0\n\n"
                "plugin 8mCkExT4rN 2026-12-24T00:00:00Z {\n"
                "    plugin_spec 0.5.0\n"
                "    id mock-external\n"
                '    name "Mock external plugin"\n'
                "    version 0.1.0\n"
                "    origin external\n"
                "}\n"
            ),
            "docs/specs/nom-base-spec.md": (
                "# NOM Base Format Specification\n\n"
                "**Version:** 1.0.0\n"
                "**Status:** Final\n"
            ),
            "docs/specs/strat-plugin-spec.md": (
                "# Stratomicon Plugin Architecture Specification\n\n"
                "**Version:** 0.10.0\n"
                "**Status:** Active\n"
            ),
            "docs/specs/strat-logging-spec.md": (
                "# Stratomicon Diagnostic Logging Specification\n\n"
                "**Version:** 0.10.0\n"
                "**Status:** Active\n"
                "**Category:** Internal Architecture (Flexible)\n"
            ),
            "docs/codebase-map.md": (
                "# Stratomicon Codebase Map\n\n"
                "### 1.2 Crates, Plugins, and Specs Version Matrix\n\n"
                "| Crate | Version | Scope | Manifest |\n"
                "| :--- | :--- | :--- | :--- |\n"
                "| `stratomicon-core` | `0.10.0` | `workspace` | [`crates/stratomicon-core/Cargo.toml`](../crates/stratomicon-core/Cargo.toml) |\n"
                "| `stratomicon-app` | `0.10.0` | `workspace` | [`crates/stratomicon-app/Cargo.toml`](../crates/stratomicon-app/Cargo.toml) |\n"
                "| `stratomicon-pdf-toolkit` | `0.10.0` | `standalone` | [`plugins/core/app-pdf/wasm/Cargo.toml`](../plugins/core/app-pdf/wasm/Cargo.toml) |\n\n"
                "| Plugin ID | Name | Version | Origin | Required | Manifest |\n"
                "| :--- | :--- | :--- | :--- | :--- | :--- |\n"
                "| `app-docs` | Documents | `0.10.0` | `core` | `true` | [`plugins/core/app-docs/plugin.nom`](../plugins/core/app-docs/plugin.nom) |\n"
                "| `app-pdf` | PDF viewer | `0.10.0` | `core` | `false` | [`plugins/core/app-pdf/plugin.nom`](../plugins/core/app-pdf/plugin.nom) |\n"
                "| `mock-external` | Mock external plugin | `0.1.0` | `external` | `false` | [`plugins/examples/mock-external/plugin.nom`](../plugins/examples/mock-external/plugin.nom) |\n\n"
                "| Spec ID | Category | Version | Document |\n"
                "| :--- | :--- | :--- | :--- |\n"
                "| `nom-base-spec` | `category-1` | `1.0.0` | [`docs/specs/nom-base-spec.md`](specs/nom-base-spec.md) |\n"
                "| `strat-logging-spec` | `category-3` | `0.10.0` | [`docs/specs/strat-logging-spec.md`](specs/strat-logging-spec.md) |\n"
                "| `strat-plugin-spec` | `category-2` | `0.10.0` | [`docs/specs/strat-plugin-spec.md`](specs/strat-plugin-spec.md) |\n"
            ),
        }
        paths: list[pathlib.Path] = []
        for relative_path, content in files_to_write.items():
            full_path = root / relative_path
            full_path.parent.mkdir(parents=True, exist_ok=True)
            full_path.write_text(content, encoding="utf-8", newline="\n")
            paths.append(full_path)
        return paths

    def _run_matrix_check(self, overrides: dict[str, str | None] | None = None) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-version-matrix-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            paths = self._build_valid_workspace(root)
            path_by_rel = {path.relative_to(root).as_posix(): path for path in paths}
            if overrides:
                for relative_path, content in overrides.items():
                    target = root / relative_path
                    if content is None:
                        if target.exists():
                            target.unlink()
                        path_by_rel.pop(relative_path, None)
                    else:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_text(content, encoding="utf-8", newline="\n")
                        path_by_rel[relative_path] = target
            errors: list[str] = []
            CHECK_RULES.check_crate_and_plugin_version_matrix(
                sorted(path_by_rel.values()),
                errors,
                root=root,
            )
            return errors

    def test_accepts_synchronized_workspace_and_real_repo(self) -> None:
        self.assertEqual(self._run_matrix_check(), [])
        repo_errors: list[str] = []
        CHECK_RULES.check_crate_and_plugin_version_matrix(
            CHECK_RULES.iter_workspace_files(),
            repo_errors,
            root=REPO_ROOT,
        )
        self.assertEqual(repo_errors, [], f"real repo errors: {repo_errors}")

    def test_detects_crate_and_plugin_matrix_drift(self) -> None:
        stale_map = (
            "# Stratomicon Codebase Map\n\n"
            "### 1.2 Crates, Plugins, and Specs Version Matrix\n\n"
            "| Crate | Version | Scope | Manifest |\n"
            "| :--- | :--- | :--- | :--- |\n"
            "| `stratomicon-core` | `0.9.0` | `workspace` | [`crates/stratomicon-core/Cargo.toml`](../crates/stratomicon-core/Cargo.toml) |\n"
            "| `stratomicon-ghost` | `0.10.0` | `workspace` | [`crates/stratomicon-ghost/Cargo.toml`](../crates/stratomicon-ghost/Cargo.toml) |\n"
            "| `stratomicon-pdf-toolkit` | `0.10.0` | `standalone` | [`plugins/core/app-pdf/wasm/Cargo.toml`](../plugins/core/app-pdf/wasm/Cargo.toml) |\n\n"
            "| Plugin ID | Name | Version | Origin | Required | Manifest |\n"
            "| :--- | :--- | :--- | :--- | :--- | :--- |\n"
            "| `app-docs` | Documents | `0.1.0` | `core` | `false` | [`plugins/core/app-docs/plugin.nom`](../plugins/core/app-docs/plugin.nom) |\n"
            "| `stale-plugin` | Stale | `0.1.0` | `external` | `false` | [`plugins/examples/stale/plugin.nom`](../plugins/examples/stale/plugin.nom) |\n\n"
            "| Spec ID | Category | Version | Document |\n"
            "| :--- | :--- | :--- | :--- |\n"
            "| `nom-base-spec` | `category-1` | `1.0.0` | [`docs/specs/nom-base-spec.md`](specs/nom-base-spec.md) |\n"
            "| `strat-plugin-spec` | `category-2` | `0.11.0` | [`docs/specs/strat-plugin-spec.md`](specs/strat-plugin-spec.md) |\n"
            "| `strat-ghost-spec` | `category-2` | `0.10.0` | [`docs/specs/strat-ghost-spec.md`](specs/strat-ghost-spec.md) |\n"
        )
        errors = self._run_matrix_check({"docs/codebase-map.md": stale_map})
        joined = "\n".join(errors)
        self.assertIn("stratomicon-core", joined)
        self.assertIn("stratomicon-app", joined)
        self.assertIn("stratomicon-ghost", joined)
        self.assertIn("app-docs", joined)
        self.assertIn("app-pdf", joined)
        self.assertIn("stale-plugin", joined)
        self.assertIn("strat-plugin-spec", joined)
        self.assertIn("strat-logging-spec", joined)
        self.assertIn("strat-ghost-spec", joined)

    def test_detects_mirror_and_whitelist_drift(self) -> None:
        errors = self._run_matrix_check(
            {
                "crates/stratomicon-app/tauri.conf.json": '{\n  "version": "0.9.0"\n}\n',
                "frontend/index.html": (
                    '<div class="vault-manager-version" id="vault-manager-version">Version 0.9.0</div>\n'
                ),
                "frontend/views/vault.js": 'const state = { coreVersion: "0.9.0" };\n',
                "README.md": "> Stratomicon is in early development (`0.9.0`).\n",
                "crates/stratomicon-app/build.rs": (
                    'const ALLOWED_CORE_PLUGIN_IDS: &[&str] = &["app-docs"];\n'
                ),
                "plugins/core/app-pdf/wasm/src/abi.rs": (
                    'const PLUGIN_INFO_JSON: &str =\n'
                    '    r#"{"abiVersion":2,"pluginId":"app-pdf","version":"0.2.0","commands":["inspect_pdf"],"hooks":[]}"#;\n'
                ),
            }
        )
        joined = "\n".join(errors)
        self.assertIn("tauri.conf.json", joined)
        self.assertIn("frontend/index.html", joined)
        self.assertIn("frontend/views/vault.js", joined)
        self.assertIn("README.md", joined)
        self.assertIn("build.rs", joined)
        self.assertIn("abi.rs", joined)

    def test_enforces_workspace_metadata_version_when_no_member_inherits(self) -> None:
        """Accepts [workspace.metadata.stratomicon].version and rejects unused [workspace.package].version."""
        metadata_only_errors = self._run_matrix_check(
            {
                "Cargo.toml": (
                    "[workspace]\n"
                    'members = ["crates/stratomicon-core", "crates/stratomicon-app"]\n'
                    'exclude = ["plugins/core/app-pdf/wasm"]\n'
                    "\n"
                    "[workspace.package]\n"
                    'edition = "2021"\n'
                    "\n"
                    "[workspace.metadata.stratomicon]\n"
                    'version = "0.10.0"\n'
                ),
                "crates/stratomicon-core/Cargo.toml": (
                    "[package]\n"
                    'name = "stratomicon-core"\n'
                    'version = "0.10.0"\n'
                ),
                "crates/stratomicon-app/Cargo.toml": (
                    "[package]\n"
                    'name = "stratomicon-app"\n'
                    'version = "0.10.0"\n'
                ),
            }
        )
        self.assertEqual(metadata_only_errors, [])

        dangling_pkg_errors = self._run_matrix_check(
            {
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
                    'version = "0.10.0"\n'
                ),
                "crates/stratomicon-app/Cargo.toml": (
                    "[package]\n"
                    'name = "stratomicon-app"\n'
                    'version = "0.10.0"\n'
                ),
            }
        )
        self.assertIn("unused", "\n".join(dangling_pkg_errors).lower())

        mismatch_errors = self._run_matrix_check(
            {
                "Cargo.toml": (
                    "[workspace]\n"
                    'members = ["crates/stratomicon-core", "crates/stratomicon-app"]\n'
                    'exclude = ["plugins/core/app-pdf/wasm"]\n'
                    "\n"
                    "[workspace.package]\n"
                    'version = "0.10.0"\n'
                    "\n"
                    "[workspace.metadata.stratomicon]\n"
                    'version = "0.9.0"\n'
                ),
            }
        )
        self.assertIn("workspace.metadata.stratomicon", "\n".join(mismatch_errors))


class SpecVersioningTests(unittest.TestCase):
    """Verifies P-SPEC-VERSION rules: stable filenames, >= 0.10.0 floor, zero -draft, governance parity."""

    def _run_spec_check(self, files_to_write: dict[str, str]) -> list[str]:
        with tempfile.TemporaryDirectory(prefix="stratomicon-spec-ver-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            paths: list[pathlib.Path] = []
            for rel, content in files_to_write.items():
                full = root / rel
                full.parent.mkdir(parents=True, exist_ok=True)
                full.write_text(content, encoding="utf-8", newline="\n")
                paths.append(full)
            errors: list[str] = []
            CHECK_RULES.check_spec_versioning(sorted(paths), errors, root=root)
            return errors

    def test_accepts_versionless_specs_at_or_above_0_10_0(self) -> None:
        errors = self._run_spec_check(
            {
                "docs/specs/nom-base-spec.md": (
                    "# NOM Base Format Specification\n\n"
                    "**Version:** 1.0.0\n"
                    "**Status:** Final\n"
                ),
                "docs/specs/strat-plugin-spec.md": (
                    "# Stratomicon Plugin Architecture Specification\n\n"
                    "**Version:** 0.10.0\n"
                    "**Status:** Active\n"
                ),
                "docs/specs/strat-config-spec.md": (
                    "# Stratomicon Configuration Specification\n\n"
                    "**Version:** 0.11.0\n"
                    "**Status:** Active\n"
                ),
                "docs/spec-governance.md": (
                    "| [`docs/specs/nom-base-spec.md`](specs/nom-base-spec.md) | Category 1 |\n"
                    "| [`docs/specs/strat-plugin-spec.md`](specs/strat-plugin-spec.md) | Category 2 |\n"
                    "| [`docs/specs/strat-config-spec.md`](specs/strat-config-spec.md) | Category 2 |\n"
                ),
            }
        )
        self.assertEqual(errors, [])

    def test_rejects_draft_and_versioned_spec_filenames(self) -> None:
        errors = self._run_spec_check(
            {
                "docs/specs/strat-plugin-spec-0.10.0-draft.md": (
                    "# Plugin Spec (Working Draft)\n\n"
                    "**Version:** 0.10.0-draft\n"
                    "**Status:** Working Draft\n"
                ),
                "docs/specs/strat-config-spec-0.10.0.md": (
                    "# Config Spec\n\n"
                    "**Version:** 0.10.0\n"
                    "**Status:** Active\n"
                ),
            }
        )
        joined = "\n".join(errors)
        self.assertIn("strat-plugin-spec-0.10.0-draft.md", joined)
        self.assertIn("strat-config-spec-0.10.0.md", joined)

    def test_rejects_versions_below_0_10_0_and_draft_headers(self) -> None:
        errors = self._run_spec_check(
            {
                "docs/specs/strat-low-spec.md": (
                    "# Low Spec\n\n"
                    "**Version:** 0.9.0\n"
                    "**Status:** Active\n"
                ),
                "docs/specs/strat-leading-zero-spec.md": (
                    "# Leading Zero Spec\n\n"
                    "**Version:** 0.010.0\n"
                    "**Status:** Active\n"
                ),
                "docs/specs/strat-draft-header-spec.md": (
                    "# Draft Header Spec (Working Draft)\n\n"
                    "**Version:** 0.10.0-draft\n"
                    "**Status:** Working Draft\n"
                ),
                "docs/specs/drafts/strat-nested-spec.md": (
                    "# Nested Spec\n\n"
                    "**Version:** 0.10.0\n"
                    "**Status:** Active\n"
                ),
            }
        )
        joined = "\n".join(errors)
        self.assertIn("strat-low-spec.md", joined)
        self.assertIn("0.10.0", joined)
        self.assertIn("strat-leading-zero-spec.md", joined)
        self.assertIn("strat-draft-header-spec.md", joined)
        self.assertIn("docs/specs/drafts/strat-nested-spec.md", joined)

    def test_detects_spec_governance_matrix_drift(self) -> None:
        errors = self._run_spec_check(
            {
                "docs/specs/strat-plugin-spec.md": (
                    "# Plugin Spec\n\n"
                    "**Version:** 0.10.0\n"
                    "**Status:** Active\n"
                ),
                "docs/spec-governance.md": (
                    "| [`docs/specs/strat-stale-spec.md`](specs/strat-stale-spec.md) | Category 2 |\n"
                ),
            }
        )
        joined = "\n".join(errors)
        self.assertIn("strat-plugin-spec.md", joined)
        self.assertIn("strat-stale-spec.md", joined)


class AuditDiffTests(unittest.TestCase):
    """Verifies check-rules.py --audit-diff detects high-signal security, perf, and OOM test cues."""

    def test_audit_diff_flags_rust_js_and_test_antipatterns(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-audit-diff-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            rust_file = root / "crates" / "stratomicon-core" / "src" / "demo.rs"
            rust_file.parent.mkdir(parents=True, exist_ok=True)
            rust_file.write_text(
                "pub fn bad(file: &mut std::fs::File, items: &mut Vec<u8>) {\n"
                "    let mut buf = Vec::new();\n"
                "    let _ = file.read_to_end(&mut buf);\n"
                "    for _ in 0..3 {\n"
                "        let _ = format!(\"x\");\n"
                "    }\n"
                "    items.remove(0);\n"
                "}\n",
                encoding="utf-8",
                newline="\n",
            )
            js_file = root / "frontend" / "views" / "demo.js"
            js_file.parent.mkdir(parents=True, exist_ok=True)
            js_file.write_text(
                "export function demo(el, items) {\n"
                "    setInterval(() => {}, 100);\n"
                "    for (const item of items) {\n"
                "        const rect = el.getBoundingClientRect();\n"
                "        if (items.includes(item) && rect.width > 0) {}\n"
                "    }\n"
                "}\n",
                encoding="utf-8",
                newline="\n",
            )
            test_file = root / "tests" / "frontend" / "demo.test.mjs"
            test_file.parent.mkdir(parents=True, exist_ok=True)
            test_file.write_text(
                "assert.equal(document.getElementById('root'), null);\n",
                encoding="utf-8",
                newline="\n",
            )

            added = {
                "crates/stratomicon-core/src/demo.rs": [
                    (3, "    let _ = file.read_to_end(&mut buf);"),
                    (5, '        let _ = format!("x");'),
                    (7, "    items.remove(0);"),
                ],
                "frontend/views/demo.js": [
                    (2, "    setInterval(() => {}, 100);"),
                    (4, "        const rect = el.getBoundingClientRect();"),
                    (5, "        if (items.includes(item) && rect.width > 0) {}"),
                ],
                "tests/frontend/demo.test.mjs": [
                    (1, "assert.equal(document.getElementById('root'), null);"),
                ],
            }
            findings = CHECK_RULES.audit_diff_lines(root, added)
            joined = "\n".join(findings)
            self.assertIn("P-BOUND-ALLOC", joined)
            self.assertIn("P-ZERO-ALLOC", joined)
            self.assertIn("P-NO-QUADRATIC", joined)
            self.assertIn("P-DISPOSE-RESOURCES", joined)
            self.assertIn("P-BATCH-DOM", joined)
            self.assertIn("OOM-GUARDRAIL", joined)

    def test_collect_diff_added_lines_handles_mnemonic_prefix_on_working_tree_diff(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-audit-git-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            subprocess.run(["git", "init", "-q"], cwd=str(root), check=True, timeout=15)
            subprocess.run(
                ["git", "config", "user.email", "test@example.com"],
                cwd=str(root),
                check=True,
                timeout=15,
            )
            subprocess.run(
                ["git", "config", "user.name", "Test"],
                cwd=str(root),
                check=True,
                timeout=15,
            )
            subprocess.run(
                ["git", "config", "diff.mnemonicPrefix", "true"],
                cwd=str(root),
                check=True,
                timeout=15,
            )
            target = root / "frontend" / "views" / "demo.js"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("export const a = 1;\n", encoding="utf-8", newline="\n")
            subprocess.run(["git", "add", "."], cwd=str(root), check=True, timeout=15)
            subprocess.run(
                ["git", "commit", "-q", "-m", "init"], cwd=str(root), check=True, timeout=15
            )
            target.write_text(
                "export const a = 1;\nexport const b = Math.random();\n",
                encoding="utf-8",
                newline="\n",
            )
            added = CHECK_RULES._collect_diff_added_lines(root, "HEAD")
            self.assertIn("frontend/views/demo.js", added)
            findings = CHECK_RULES.audit_diff_lines(root, added)
            self.assertTrue(any("P-SECRET-HYGIENE" in item for item in findings), findings)

    def test_audit_diff_skips_file_type_and_metadata_is_file_but_flags_path_probes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-audit-ft-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            rust_file = root / "crates" / "stratomicon-core" / "src" / "probe.rs"
            rust_file.parent.mkdir(parents=True, exist_ok=True)
            rust_file.write_text(
                "pub fn check(file_type: std::fs::FileType, meta: std::fs::Metadata, path: &std::path::Path) -> bool {\n"
                "    let safe_a = file_type.is_file();\n"
                "    let safe_b = meta.is_dir();\n"
                "    let risky = path.is_file();\n"
                "    safe_a && safe_b && risky\n"
                "}\n",
                encoding="utf-8",
                newline="\n",
            )
            added = {
                "crates/stratomicon-core/src/probe.rs": [
                    (2, "    let safe_a = file_type.is_file();"),
                    (3, "    let safe_b = meta.is_dir();"),
                    (4, "    let risky = path.is_file();"),
                ],
            }
            findings = CHECK_RULES.audit_diff_lines(root, added)
            self.assertEqual(len(findings), 1, findings)
            self.assertIn(":4 | P-ATOMIC-STATE", findings[0])


class ModularDiagnosticsAndFastScanTests(unittest.TestCase):
    """Verifies assert_ne! cross-OS coverage, --json, --explain, fast JS specifiers, and FE-LAYER-001 hints."""

    def test_detects_cross_os_path_bugs_in_assert_ne(self) -> None:
        source = """\
#[cfg(test)]
mod tests {
    #[test]
    fn bad_assert_ne_paths() {
        let vault_str = vault_dir.to_str().expect("utf8");
        assert_ne!(
            state.core().resolve_vault_file_path("a.txt").unwrap(),
            vault_dir.join("a.txt")
        );
        assert_ne!(status.vault_path.as_deref(), Some(vault_str));
    }
}
"""
        with tempfile.TemporaryDirectory(prefix="stratomicon-assert-ne-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            target = root / "crates" / "demo" / "src" / "ne_tests.rs"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(source, encoding="utf-8", newline="\n")
            errors: list[str] = []
            CHECK_RULES.check_rust_cross_os_portability([target], errors, root=root)
        joined = "\n".join(errors)
        self.assertEqual(len(errors), 2, f"expected 2 errors, got: {errors}")
        self.assertIn("CROSS-OS-CANONICAL", joined)
        self.assertIn("CROSS-OS-VAULT-SLASH", joined)

    def test_frontend_layer_error_includes_rule_code_and_allowed_targets(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stratomicon-fe-hint-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            files = {
                "frontend/shell/host.js": 'import { createTransport } from "../transport/index.js";\nexport { createTransport };\n',
                "frontend/transport/index.js": "export const createTransport = () => ({});\n",
                "frontend/transport/bad.js": 'import { dom } from "../shared/dom.js";\nexport { dom };\n',
                "frontend/shared/dom.js": "export const dom = 1;\n",
            }
            paths: list[pathlib.Path] = []
            for rel, content in files.items():
                full = root / rel
                full.parent.mkdir(parents=True, exist_ok=True)
                full.write_text(content, encoding="utf-8", newline="\n")
                paths.append(full)
            errors: list[str] = []
            CHECK_RULES.check_frontend_layer_boundaries(paths, errors, root=root)

        self.assertEqual(len(errors), 2, errors)
        shell_err = next(err for err in errors if "frontend/shell/host.js" in err)
        self.assertIn("[FE-LAYER-001]", shell_err)
        self.assertIn("Fix:", shell_err)
        self.assertIn("declarative, plugin-host, shared, stratomicon-ui, tiling, views", shell_err)
        transport_err = next(err for err in errors if "frontend/transport/bad.js" in err)
        self.assertIn("[FE-LAYER-001]", transport_err)
        self.assertIn("none (leaf layer)", transport_err)

    def test_fast_js_import_specifier_extraction_matches_static_reexport_and_dynamic_cases(self) -> None:
        sample = (
            'import "./side_effect.js";\n'
            'import { a, b } from "./alpha.js";\n'
            'export { c } from "../shared/gamma.js";\n'
            'export * from "./barrel.js";\n'
            'export const val = 42;\n'
            'const fakeimport = fooimport("./ignored_prefix.js");\n'
            'const methodCall = loader.import("./ignored_method.js");\n'
            'export async function load() { return import("../tiling/stage.js"); }\n'
        )
        specs = CHECK_RULES.extract_js_import_specifiers(sample)
        self.assertEqual(
            specs,
            [
                "./side_effect.js",
                "./alpha.js",
                "../tiling/stage.js",
                "../shared/gamma.js",
                "./barrel.js",
            ],
        )

    def test_cli_explain_and_json_output_modes(self) -> None:
        explain_proc = subprocess.run(
            [sys.executable, "-B", str(CHECK_RULES_PATH), "--explain", "FE-LAYER-001"],
            cwd=str(REPO_ROOT),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(explain_proc.returncode, 0, explain_proc.stderr)
        self.assertIn("FE-LAYER-001", explain_proc.stdout)
        self.assertIn("Rationale:", explain_proc.stdout)
        self.assertIn("Fix:", explain_proc.stdout)

        bad_explain = subprocess.run(
            [sys.executable, "-B", str(CHECK_RULES_PATH), "--explain", "UNKNOWN-999"],
            cwd=str(REPO_ROOT),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(bad_explain.returncode, 2)
        self.assertIn("FE-LAYER-001", bad_explain.stderr)

        json_proc = subprocess.run(
            [
                sys.executable,
                "-B",
                str(CHECK_RULES_PATH),
                "--scope",
                "scripts",
                "--paths",
                "scripts/_lib.py",
                "--json",
            ],
            cwd=str(REPO_ROOT),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(json_proc.returncode, 0, json_proc.stderr)
        import json as json_mod

        payload = json_mod.loads(json_proc.stdout)
        self.assertTrue(payload["passed"])
        self.assertEqual(payload["scannedFiles"], 1)
        self.assertEqual(payload["errors"], [])
        self.assertIsInstance(payload["advisories"], list)

        parsed = CHECK_RULES.parse_error_record(
            "frontend/shell/host.js:12: [FE-LAYER-001] forbidden cross-layer import '../transport/index.js' (shell -> transport). Fix: 'shell' may only import from: shared"
        )
        self.assertEqual(parsed["code"], "FE-LAYER-001")
        self.assertEqual(parsed["path"], "frontend/shell/host.js")
        self.assertEqual(parsed["line"], 12)
        self.assertIn("shell -> transport", str(parsed["message"]))
        self.assertIn("only import from", str(parsed["fix"]))

    def test_storage_path_guardrail_rejects_direct_dot_stratomicon_and_legacy_paths(self) -> None:
        explain_proc = subprocess.run(
            [sys.executable, "-B", str(CHECK_RULES_PATH), "--explain", "STORAGE-PATH-001"],
            cwd=str(REPO_ROOT),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(explain_proc.returncode, 0, explain_proc.stderr)
        self.assertIn("STORAGE-PATH-001", explain_proc.stdout)

        with tempfile.TemporaryDirectory(prefix="stratomicon-storage-guard-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            bad_file = root / "crates" / "stratomicon-core" / "src" / "rogue.rs"
            bad_file.parent.mkdir(parents=True, exist_ok=True)
            bad_file.write_text(
                "\n".join(
                    [
                        "// SPDX-License-Identifier: GPL-3.0-or-later",
                        "// Copyright (C) 2026 Stefan Stark",
                        "",
                        "fn bypass(root: &std::path::Path) {",
                        '    // ".stratomicon" and "caches/thumbnails" and "workspace_state.json" in comments stay allowed',
                        '    /* multi-line comment ".stratomicon/config.nom" and root.join("caches").join("thumbnails") */',
                        '    let _ok_prefix = ".stratomicon-cache-";',
                        '    let _a = root.join(".stratomicon");',
                        '    let _a_sub = root.join(".stratomicon/config.nom");',
                        '    let _a_raw = r#".stratomicon\\cache"#;',
                        '    let _b = root.join("workspace_state.json");',
                        '    let _c = root.join("caches").join("thumbnails");',
                        "    let _d = root",
                        '        .join("caches")',
                        '        .join("thumbnails");',
                        '    let _e = root.join("caches/thumbnails");',
                        "}",
                        "",
                    ]
                ),
                encoding="utf-8",
                newline="\n",
            )
            errors: list[str] = []
            advisories: list[str] = []
            CHECK_RULES.check_rust_rules(
                [bad_file],
                errors,
                advisories,
                rel_map={bad_file: "crates/stratomicon-core/src/rogue.rs"},
            )
            dot_errors = [err for err in errors if "direct '.stratomicon' path literal" in err]
            ws_errors = [err for err in errors if "legacy workspace_state.json literal" in err]
            thumb_errors = [err for err in errors if "legacy caches/thumbnails path join" in err]
            self.assertEqual(len(dot_errors), 3, f"expected 3 .stratomicon errors, got: {errors}")
            self.assertEqual(len(ws_errors), 1, f"expected 1 workspace_state error, got: {errors}")
            self.assertEqual(len(thumb_errors), 3, f"expected 3 caches/thumbnails errors, got: {errors}")

    def test_plugin_contract_extractor_handles_jsdoc_comments_and_unmapped_namespaces(self) -> None:
        from scripts.rules import contracts as contracts_mod

        js_sample = """\
const settings = Object.freeze({
    get: getSandboxSettings,
    /** @param {PluginSettingsReadOptions | null} [readOptions] */
    getAll: (readOptions = null) => getSandboxSettings(null, readOptions),
    /**
     * Removes one key. Example { brace: "not real" } and 'quote'.
     * @param {string} key
     */
    remove: (key, writeOptions = null) => {
        return sendRpcRequest("settings.remove", { key });
    },
    // Line comment with { fake: 1 }
    set: (key, value) => sendRpcRequest("settings.set", { key, value }),
    setBatch: (entries) => sendRpcRequest("settings.setBatch", { entries }),
    watch: watchSandboxSettings,
});
"""
        extracted = contracts_mod._extract_js_object_top_level_keys(
            js_sample, "const settings = Object.freeze({"
        )
        self.assertEqual(extracted, {"get", "getAll", "remove", "set", "setBatch", "watch"})

        with tempfile.TemporaryDirectory(prefix="stratomicon-contract-unmapped-") as temp_dir:
            root = pathlib.Path(temp_dir).resolve()
            (root / "docs" / "contracts").mkdir(parents=True, exist_ok=True)
            (root / "frontend" / "plugin-host").mkdir(parents=True, exist_ok=True)
            (root / "docs" / "contracts" / "plugin-api-contract.json").write_text(
                '{\n'
                '  "sandboxContext": {\n'
                '    "topLevelKeys": ["settings"],\n'
                '    "namespaces": {\n'
                '      "settings": ["get", "set"],\n'
                '      "mysteryNs": ["foo"]\n'
                '    }\n'
                '  }\n'
                '}\n',
                encoding="utf-8",
                newline="\n",
            )
            (root / "frontend" / "plugin-host" / "sandbox_context.js").write_text(
                js_sample + "\nconst sandboxContext = Object.freeze({ settings });\n",
                encoding="utf-8",
                newline="\n",
            )
            errors: list[str] = []
            contracts_mod.check_plugin_api_contract_parity(errors, root=root)
            joined = "\n".join(errors)
            self.assertIn("unmapped sandboxContext namespace 'mysteryNs'", joined)
            self.assertIn("plugin-api sandboxContext.settings has undeclared entry 'getAll'", joined)


if __name__ == "__main__":
    unittest.main()
