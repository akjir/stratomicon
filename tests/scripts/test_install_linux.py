# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Regression tests for scripts/build-linux.sh and scripts/install-linux.sh."""

from __future__ import annotations

import os
import pathlib
import platform
import shutil
import stat
import subprocess
import tempfile
import unittest

from tests.scripts.shell_helpers import resolve_bash_executable

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
BUILD_SCRIPT = REPO_ROOT / "scripts" / "build-linux.sh"
INSTALL_SCRIPT = REPO_ROOT / "scripts" / "install-linux.sh"
SHELL_COMMON_SCRIPT = REPO_ROOT / "scripts" / "_shell_common.sh"
APP_CONFIG_SOURCE = REPO_ROOT / "crates" / "stratomicon-app" / "tauri.conf.json"
APP_ICONS_SOURCE = REPO_ROOT / "crates" / "stratomicon-app" / "icons"

FAKE_CARGO_SCRIPT = """#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${STRATOMICON_FAKE_CARGO_LOG:-}" ]]; then
    printf '%s\\n' "$*" >> "${STRATOMICON_FAKE_CARGO_LOG}"
fi

profile="debug"
binary_name=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --release)
            profile="release"
            shift
            ;;
        --profile)
            profile="$2"
            shift 2
            ;;
        --bin)
            binary_name="$2"
            shift 2
            ;;
        *)
            shift
            ;;
    esac
done

target_dir="${CARGO_TARGET_DIR:?CARGO_TARGET_DIR must be set}"
output_dir="${target_dir}/${profile}"
mkdir -p "${output_dir}"
output_path="${output_dir}/${binary_name}"
cat > "${output_path}" <<EOF
#!/usr/bin/env bash
echo "fake:${binary_name}:${profile}"
EOF
chmod 0755 "${output_path}"
"""


def write_executable_script(path: pathlib.Path, content: str) -> None:
    """Writes an executable script file with LF newlines."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8", newline="\n")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def create_isolated_repo_copy(temp_root: pathlib.Path) -> pathlib.Path:
    """Creates a minimal repo layout containing Linux build/install scripts and app icons."""
    repo_copy = temp_root / "repo"
    scripts_dir = repo_copy / "scripts"
    scripts_dir.mkdir(parents=True, exist_ok=True)

    for source_script in (SHELL_COMMON_SCRIPT, BUILD_SCRIPT, INSTALL_SCRIPT):
        if source_script.is_file():
            target_script = scripts_dir / source_script.name
            shutil.copy2(source_script, target_script)
            target_script.chmod(target_script.stat().st_mode | stat.S_IXUSR)

    app_dir = repo_copy / "crates" / "stratomicon-app"
    app_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(APP_CONFIG_SOURCE, app_dir / "tauri.conf.json")
    shutil.copytree(APP_ICONS_SOURCE, app_dir / "icons")
    return repo_copy


class LinuxBuildAndInstallScriptTests(unittest.TestCase):
    """Verifies scripts/build-linux.sh dist/linux output and scripts/install-linux.sh installation."""

    def _require_linux_and_bash(self) -> str:
        if platform.system() != "Linux":
            self.skipTest("Linux build/install scripts support Linux only")
        bash_bin = resolve_bash_executable()
        if not bash_bin:
            self.skipTest("bash executable not available")
        return bash_bin

    def _run_script(
        self,
        bash_bin: str,
        script_path: pathlib.Path,
        arguments: list[str],
        extra_env: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        process_env = os.environ.copy()
        if extra_env:
            process_env.update(extra_env)
        return subprocess.run(
            [bash_bin, str(script_path), *arguments],
            cwd=str(script_path.parent.parent),
            env=process_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )

    def test_help_documents_build_linux_and_install_linux_roles(self) -> None:
        bash_bin = resolve_bash_executable()
        if not bash_bin:
            self.skipTest("bash executable not available")

        self.assertTrue(BUILD_SCRIPT.is_file(), "scripts/build-linux.sh must exist")

        build_help = self._run_script(bash_bin, BUILD_SCRIPT, ["--help"])
        self.assertEqual(build_help.returncode, 0, build_help.stderr)
        self.assertIn("dist/linux", build_help.stdout)
        self.assertIn("--out <dir>", build_help.stdout)
        self.assertIn("--dist", build_help.stdout)
        self.assertIn("--debug", build_help.stdout)

        install_help = self._run_script(bash_bin, INSTALL_SCRIPT, ["--help"])
        self.assertEqual(install_help.returncode, 0, install_help.stderr)
        self.assertIn("dist/linux", install_help.stdout)
        self.assertIn("--dist-dir <dir>", install_help.stdout)
        self.assertIn("build-linux.sh", install_help.stdout)
        self.assertNotIn("--build-only", install_help.stdout)

    def test_build_linux_exports_release_dist_and_debug_binaries_into_dist_linux(self) -> None:
        bash_bin = self._require_linux_and_bash()
        self.assertTrue(BUILD_SCRIPT.is_file(), "scripts/build-linux.sh must exist")

        with tempfile.TemporaryDirectory(prefix="stratomicon-build-linux-") as temp_dir:
            temp_root = pathlib.Path(temp_dir)
            repo_copy = create_isolated_repo_copy(temp_root)
            fake_bin_dir = temp_root / "fake-bin"
            write_executable_script(fake_bin_dir / "cargo", FAKE_CARGO_SCRIPT)
            cargo_log = temp_root / "cargo.log"
            target_dir = temp_root / "cargo-target"
            script_path = repo_copy / "scripts" / "build-linux.sh"

            release_result = self._run_script(
                bash_bin,
                script_path,
                ["--with-server"],
                extra_env={
                    "CARGO_TARGET_DIR": str(target_dir),
                    "PATH": f"{fake_bin_dir}:{os.environ.get('PATH', '')}",
                    "STRATOMICON_FAKE_CARGO_LOG": str(cargo_log),
                },
            )
            self.assertEqual(
                release_result.returncode,
                0,
                f"build-linux.sh failed:\nstdout:\n{release_result.stdout}\nstderr:\n{release_result.stderr}",
            )

            default_dist_dir = repo_copy / "dist" / "linux"
            dist_app = default_dist_dir / "stratomicon"
            dist_server = default_dist_dir / "stratomicon-server"
            self.assertTrue(dist_app.is_file() and not dist_app.is_symlink())
            self.assertTrue(dist_server.is_file() and not dist_server.is_symlink())
            self.assertTrue(os.access(dist_app, os.X_OK))
            self.assertTrue(os.access(dist_server, os.X_OK))
            self.assertIn("fake:stratomicon:release", dist_app.read_text(encoding="utf-8"))
            self.assertIn("fake:stratomicon-server:release", dist_server.read_text(encoding="utf-8"))

            custom_out = temp_root / "dist-custom"
            dist_result = self._run_script(
                bash_bin,
                script_path,
                ["--dist", f"--out={custom_out}"],
                extra_env={
                    "CARGO_TARGET_DIR": str(target_dir),
                    "PATH": f"{fake_bin_dir}:{os.environ.get('PATH', '')}",
                    "STRATOMICON_FAKE_CARGO_LOG": str(cargo_log),
                },
            )
            self.assertEqual(dist_result.returncode, 0, dist_result.stderr)
            self.assertIn("fake:stratomicon:dist", (custom_out / "stratomicon").read_text(encoding="utf-8"))

            debug_result = self._run_script(
                bash_bin,
                script_path,
                ["--debug", "--out", str(custom_out)],
                extra_env={
                    "CARGO_TARGET_DIR": str(target_dir),
                    "PATH": f"{fake_bin_dir}:{os.environ.get('PATH', '')}",
                    "STRATOMICON_FAKE_CARGO_LOG": str(cargo_log),
                },
            )
            self.assertEqual(debug_result.returncode, 0, debug_result.stderr)
            self.assertIn("fake:stratomicon:debug", (custom_out / "stratomicon").read_text(encoding="utf-8"))

            self.assertEqual(
                cargo_log.read_text(encoding="utf-8").splitlines(),
                [
                    "build --release -p stratomicon-app --bin stratomicon",
                    "build --release -p stratomicon-server --bin stratomicon-server",
                    "build --profile dist -p stratomicon-app --bin stratomicon",
                    "build -p stratomicon-app --bin stratomicon",
                ],
            )

    def test_install_linux_delegates_build_to_build_linux_and_installs_from_dist_linux(self) -> None:
        bash_bin = self._require_linux_and_bash()
        self.assertTrue(BUILD_SCRIPT.is_file(), "scripts/build-linux.sh must exist")

        with tempfile.TemporaryDirectory(prefix="stratomicon-install-linux-") as temp_dir:
            temp_root = pathlib.Path(temp_dir)
            repo_copy = create_isolated_repo_copy(temp_root)
            fake_bin_dir = temp_root / "fake-bin"
            write_executable_script(fake_bin_dir / "cargo", FAKE_CARGO_SCRIPT)
            cargo_log = temp_root / "cargo.log"
            target_dir = temp_root / "cargo-target"
            prefix_dir = temp_root / "install-prefix"

            result = self._run_script(
                bash_bin,
                repo_copy / "scripts" / "install-linux.sh",
                ["--prefix", str(prefix_dir), "--with-server"],
                extra_env={
                    "CARGO_TARGET_DIR": str(target_dir),
                    "PATH": f"{fake_bin_dir}:{os.environ.get('PATH', '')}",
                    "STRATOMICON_FAKE_CARGO_LOG": str(cargo_log),
                },
            )
            self.assertEqual(
                result.returncode,
                0,
                f"install-linux.sh failed:\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}",
            )

            dist_dir = repo_copy / "dist" / "linux"
            dist_app = dist_dir / "stratomicon"
            dist_server = dist_dir / "stratomicon-server"
            installed_app = prefix_dir / "bin" / "stratomicon"
            installed_server = prefix_dir / "bin" / "stratomicon-server"
            desktop_entry = prefix_dir / "share" / "applications" / "stratomicon.desktop"
            meta_file = prefix_dir / "share" / "stratomicon" / "install-meta.txt"

            self.assertEqual(installed_app.read_bytes(), dist_app.read_bytes())
            self.assertEqual(installed_server.read_bytes(), dist_server.read_bytes())
            self.assertTrue(desktop_entry.is_file())
            self.assertIn(f"Exec={installed_app} %U", desktop_entry.read_text(encoding="utf-8"))
            self.assertIn(f"dist_dir={dist_dir}", meta_file.read_text(encoding="utf-8"))
            self.assertIn(f"Dist binary:     {dist_app}", result.stdout)
            self.assertIn(f"Dist server:     {dist_server}", result.stdout)

            self.assertEqual(
                cargo_log.read_text(encoding="utf-8").splitlines(),
                [
                    "build --release -p stratomicon-app --bin stratomicon",
                    "build --release -p stratomicon-server --bin stratomicon-server",
                ],
            )

    def test_install_linux_no_build_uses_only_dist_linux_artifact(self) -> None:
        bash_bin = self._require_linux_and_bash()

        with tempfile.TemporaryDirectory(prefix="stratomicon-install-nobuild-") as temp_dir:
            temp_root = pathlib.Path(temp_dir)
            repo_copy = create_isolated_repo_copy(temp_root)
            dist_dir = temp_root / "custom-dist"
            target_dir = temp_root / "cargo-target"
            prefix_dir = temp_root / "install-prefix"

            write_executable_script(
                target_dir / "release" / "stratomicon",
                "#!/usr/bin/env bash\necho from-cargo-target\n",
            )

            missing_result = self._run_script(
                bash_bin,
                repo_copy / "scripts" / "install-linux.sh",
                ["--no-build", "--dist-dir", str(dist_dir), "--prefix", str(prefix_dir)],
                extra_env={"CARGO_TARGET_DIR": str(target_dir)},
            )
            self.assertNotEqual(missing_result.returncode, 0)
            self.assertIn(str(dist_dir / "stratomicon"), missing_result.stderr)
            self.assertIn("build-linux.sh", missing_result.stderr)

            write_executable_script(
                dist_dir / "stratomicon",
                "#!/usr/bin/env bash\necho from-dist-linux\n",
            )

            install_result = self._run_script(
                bash_bin,
                repo_copy / "scripts" / "install-linux.sh",
                ["--no-build", f"--dist-dir={dist_dir}", "--prefix", str(prefix_dir)],
                extra_env={"CARGO_TARGET_DIR": str(target_dir)},
            )
            self.assertEqual(
                install_result.returncode,
                0,
                f"--no-build install failed:\nstdout:\n{install_result.stdout}\nstderr:\n{install_result.stderr}",
            )
            installed_text = (prefix_dir / "bin" / "stratomicon").read_text(encoding="utf-8")
            self.assertIn("from-dist-linux", installed_text)
            self.assertNotIn("from-cargo-target", installed_text)

    def test_build_linux_rejects_root_out_and_symlinked_out_dir(self) -> None:
        bash_bin = self._require_linux_and_bash()
        self.assertTrue(BUILD_SCRIPT.is_file(), "scripts/build-linux.sh must exist")

        with tempfile.TemporaryDirectory(prefix="stratomicon-build-errors-") as temp_dir:
            temp_root = pathlib.Path(temp_dir)
            repo_copy = create_isolated_repo_copy(temp_root)
            build_script = repo_copy / "scripts" / "build-linux.sh"

            root_out = self._run_script(bash_bin, build_script, ["--out", "/"])
            self.assertNotEqual(root_out.returncode, 0)

            real_dir = temp_root / "real-dist"
            real_dir.mkdir()
            symlink_dist = temp_root / "symlink-dist"
            os.symlink(real_dir, symlink_dist)
            fake_bin_dir = temp_root / "fake-bin"
            write_executable_script(fake_bin_dir / "cargo", FAKE_CARGO_SCRIPT)
            target_dir = temp_root / "cargo-target"

            symlink_result = self._run_script(
                bash_bin,
                build_script,
                ["--out", str(symlink_dist)],
                extra_env={
                    "CARGO_TARGET_DIR": str(target_dir),
                    "PATH": f"{fake_bin_dir}:{os.environ.get('PATH', '')}",
                },
            )
            self.assertNotEqual(symlink_result.returncode, 0)
            self.assertIn("symlink", symlink_result.stderr.lower())


if __name__ == "__main__":
    unittest.main()
