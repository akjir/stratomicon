#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Cross-OS subprocess and Bash resolution helpers shared by tests/scripts suites."""

from __future__ import annotations

from collections.abc import Callable, Mapping
import os
import pathlib
import shutil
import subprocess
import sys

sys.dont_write_bytecode = True

_WSL_SHIM_SUFFIXES = (
    "/windows/system32/bash.exe",
    "/windows/syswow64/bash.exe",
    "/system32/bash.exe",
    "/syswow64/bash.exe",
    "/microsoft/windowsapps/bash.exe",
    "/windowsapps/bash.exe",
)


class CommandExecutionError(subprocess.CalledProcessError):
    """CalledProcessError whose string representation includes captured stdout and stderr."""

    def __str__(self) -> str:
        base = super().__str__()
        details: list[str] = []
        if self.stdout:
            details.append(f"stdout:\n{self.stdout.rstrip()}")
        if self.stderr:
            details.append(f"stderr:\n{self.stderr.rstrip()}")
        if not details:
            return base
        return f"{base}\n" + "\n".join(details)


def _normalize_windows_candidate(raw_path: str) -> str:
    """Normalizes slashes and casing for Windows path comparisons."""
    return raw_path.strip().strip('"').replace("\\", "/").lower()


def _is_windows_wsl_bash_shim(candidate: str) -> bool:
    """Returns true when candidate targets a Windows WSL bash.exe stub instead of Git Bash."""
    normalized = _normalize_windows_candidate(candidate)
    return any(normalized.endswith(suffix) for suffix in _WSL_SHIM_SUFFIXES)


def _join_windows_path(base: str, *parts: str) -> str:
    """Joins Windows path segments deterministically even when unit-tested on POSIX."""
    cleaned = base.strip().strip('"').rstrip("\\/")
    if not cleaned:
        return ""
    return "\\".join([cleaned, *parts])


def _git_sibling_bash_candidates(git_executable: str) -> list[str]:
    """Derives Git for Windows bash.exe candidates relative to a discovered git.exe path."""
    cleaned = git_executable.strip().strip('"')
    if not cleaned:
        return []
    parts = [segment for segment in cleaned.replace("/", "\\").split("\\") if segment]
    if len(parts) < 3:
        return []
    candidates: list[str] = []
    # Typical layouts: ...\Git\cmd\git.exe, ...\Git\bin\git.exe, ...\Git\mingw64\bin\git.exe.
    for drop_count in (2, 3):
        if len(parts) <= drop_count:
            continue
        root = "\\".join(parts[:-drop_count])
        candidates.append(_join_windows_path(root, "bin", "bash.exe"))
        candidates.append(_join_windows_path(root, "usr", "bin", "bash.exe"))
    return candidates


def resolve_bash_executable(
    os_name: str | None = None,
    env: Mapping[str, str] | None = None,
    is_file: Callable[[str], bool] | None = None,
    which_fn: Callable[[str], str | None] | None = None,
) -> str:
    """Resolves a real Bash executable, skipping Windows System32/WindowsApps WSL stubs."""
    effective_os = os.name if os_name is None else os_name
    effective_env = os.environ if env is None else env
    file_exists = os.path.isfile if is_file is None else is_file
    locate = shutil.which if which_fn is None else which_fn

    override = effective_env.get("STRATOMICON_BASH", "").strip().strip('"')
    if override:
        override_candidates = [override]
        if effective_os == "nt" and not override.lower().endswith(".exe"):
            override_candidates.append(f"{override}.exe")
        for candidate in override_candidates:
            if file_exists(candidate) and (
                effective_os != "nt" or not _is_windows_wsl_bash_shim(candidate)
            ):
                return candidate

    if effective_os != "nt":
        return locate("bash") or "bash"

    candidates: list[str] = []
    raw_path = effective_env.get("PATH") or effective_env.get("Path") or ""
    for entry in raw_path.split(";"):
        joined = _join_windows_path(entry, "bash.exe")
        if joined:
            candidates.append(joined)

    git_executable = locate("git")
    if git_executable:
        candidates.extend(_git_sibling_bash_candidates(git_executable))

    for env_key, default_base in (
        ("ProgramFiles", r"C:\Program Files"),
        ("ProgramW6432", r"C:\Program Files"),
        ("ProgramFiles(x86)", r"C:\Program Files (x86)"),
    ):
        base = effective_env.get(env_key) or default_base
        candidates.append(_join_windows_path(base, "Git", "bin", "bash.exe"))
        candidates.append(_join_windows_path(base, "Git", "usr", "bin", "bash.exe"))

    seen: set[str] = set()
    for candidate in candidates:
        key = _normalize_windows_candidate(candidate)
        if not key or key in seen or _is_windows_wsl_bash_shim(candidate):
            continue
        seen.add(key)
        if file_exists(candidate):
            return candidate

    raise FileNotFoundError(
        "Unable to locate Git Bash (non-WSL bash.exe) on Windows; set STRATOMICON_BASH."
    )


def run_cmd(
    args: list[str],
    cwd: pathlib.Path,
    env: dict[str, str] | None = None,
    check: bool = True,
    timeout: int = 30,
) -> subprocess.CompletedProcess[str]:
    """Runs a subprocess with UTF-8 capture, timeout, and diagnostic failure output."""
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    completed = subprocess.run(
        args,
        cwd=str(cwd),
        env=merged_env,
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=timeout,
        check=False,
    )
    if check and completed.returncode != 0:
        raise CommandExecutionError(
            completed.returncode,
            args,
            output=completed.stdout,
            stderr=completed.stderr,
        )
    return completed
