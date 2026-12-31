#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Deterministically applies commit-time architectural minor version bumps and mirror syncs."""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import tomllib

sys.dont_write_bytecode = True

DEFAULT_ROOT = pathlib.Path(__file__).resolve().parents[1]
SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
SECTION_HEADER_RE = re.compile(r"^\s*\[([^\]]+)\]\s*$")
TOML_VERSION_LINE_RE = re.compile(r'^(\s*version\s*=\s*")(\d+\.\d+\.\d+)(".*)$')
TOML_WORKSPACE_VERSION_RE = re.compile(r"^(\s*)version\.workspace\s*=\s*true(\s*(?:#.*)?)$")
TAURI_VERSION_RE = re.compile(r'("version"\s*:\s*")(\d+\.\d+\.\d+)(")')
VAULT_MANAGER_VERSION_RE = re.compile(r'(id="vault-manager-version"[^>]*>Version\s+)(\d+\.\d+\.\d+)(<)')
VAULT_JS_CORE_VERSION_RE = re.compile(r'(coreVersion\s*:\s*")(\d+\.\d+\.\d+)(")')
README_VERSION_RE = re.compile(r"(early development \(`)(\d+\.\d+\.\d+)(`\))")
PDF_WASM_ABI_VERSION_RE = re.compile(
    r'(const\s+PLUGIN_INFO_JSON\s*:\s*&str\s*=\s*r#"\{[^#]*"version"\s*:\s*")(\d+\.\d+\.\d+)("[^#]*\}"#;)',
    re.DOTALL,
)
PLUGIN_NOM_FIELD_RE = re.compile(r"^(\s*)(id|version)\s+(\S+)(\s*)$")
SPEC_FILENAME_RE = re.compile(r"^((?:nom|strat)-[a-z0-9]+(?:-[a-z0-9]+)*-spec)\.md$")
SPEC_VERSION_HEADER_RE = re.compile(
    r"^(\*\*Version:\*\*\s*)((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(\s*)$"
)
VERSION_MATRIX_HEADING = "### 1.2 Crates, Plugins, and Specs Version Matrix"
CRATE_MATRIX_HEADER = "| Crate | Version | Scope | Manifest |"
PLUGIN_MATRIX_HEADER = "| Plugin ID | Name | Version | Origin | Required | Manifest |"
SPEC_MATRIX_HEADER = "| Spec ID | Category | Version | Document |"
CRATE_MATRIX_ROW_RE = re.compile(
    r"^(\|\s*`([^`]+)`\s*\|\s*`)(\d+\.\d+\.\d+)(`\s*\|\s*`[^`]+`\s*\|\s*\[`[^`]+`\]\([^)]+\)\s*\|)$"
)
PLUGIN_MATRIX_ROW_RE = re.compile(
    r"^(\|\s*`([^`]+)`\s*\|\s*[^|]+?\s*\|\s*`)(\d+\.\d+\.\d+)(`\s*\|\s*`[^`]+`\s*\|\s*`[^`]+`\s*\|\s*\[`[^`]+`\]\([^)]+\)\s*\|)$"
)
SPEC_MATRIX_ROW_RE = re.compile(
    r"^(\|\s*`([^`]+)`\s*\|\s*`category-[123]`\s*\|\s*`)(\d+\.\d+\.\d+)(`\s*\|\s*\[`[^`]+`\]\([^)]+\)\s*\|)$"
)
FRONTEND_PROD_EXTENSIONS = frozenset({".js", ".css", ".html", ".svg"})
IGNORED_TOP_PREFIXES = (
    "docs/",
    "scripts/",
    "tests/",
    "types/",
    ".agents/",
    ".github/",
)
IGNORED_ROOT_FILES = frozenset(
    {
        "AGENTS.md",
        "CHANGELOG.md",
        "Cargo.toml",
        "README.md",
        "jsconfig.json",
        "jsconfig.strict.json",
        "rust-toolchain.toml",
        "stratomicon.code-workspace",
    }
)


@dataclasses.dataclass(frozen=True)
class CrateInfo:
    """Metadata for one Cargo crate managed in the version matrix."""

    name: str
    version: str
    scope: str
    manifest_rel: str
    uses_workspace_version: bool


@dataclasses.dataclass(frozen=True)
class PluginInfo:
    """Metadata for one bundled Core or example plugin."""

    plugin_id: str
    version: str
    tier: str
    manifest_rel: str


@dataclasses.dataclass(frozen=True)
class SpecInfo:
    """Metadata for one specification document under docs/specs/."""

    spec_id: str
    version: str
    doc_rel: str


def bump_minor_semver(version: str) -> str:
    """Increments the minor version component (`X.Y.Z` -> `X.(Y+1).0`)."""
    match = SEMVER_RE.match(version)
    if match is None:
        raise ValueError(f"Unsupported SemVer value: {version!r}")
    major, minor, _patch = match.groups()
    return f"{major}.{int(minor) + 1}.0"


def run_git(root: pathlib.Path, *args: str) -> subprocess.CompletedProcess[str]:
    """Runs a git subprocess inside `root` with UTF-8 output capture."""
    return subprocess.run(
        ["git", "-c", "core.quotepath=false", *args],
        cwd=str(root),
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=30,
        check=False,
    )


def configure_utf8_stdio() -> None:
    """Configures UTF-8 stdout/stderr encoding with replacement fallback on Windows/POSIX."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")


def atomic_write_text(target: pathlib.Path, content: str) -> None:
    """Writes UTF-8 LF text atomically via same-directory temp file and `os.replace`."""
    tmp_path: pathlib.Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="\n",
            dir=str(target.parent),
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            tmp_path = pathlib.Path(handle.name)
            handle.write(content)
            handle.flush()
        os.replace(tmp_path, target)
    except BaseException:
        if tmp_path is not None:
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def collect_head_files(root: pathlib.Path) -> set[str] | None:
    """Returns all normalized file paths tracked in `HEAD` in one git call, or None outside git."""
    ls_res = run_git(root, "ls-tree", "-r", "--name-only", "HEAD")
    if ls_res.returncode == 0:
        return {
            line.strip().replace("\\", "/")
            for line in ls_res.stdout.splitlines()
            if line.strip()
        }
    inside = run_git(root, "rev-parse", "--is-inside-work-tree")
    if inside.returncode != 0:
        return None
    return set()


def file_exists_in_head(
    root: pathlib.Path,
    rel_path: str,
    head_files: set[str] | None = None,
) -> bool:
    """Returns True when `rel_path` exists in `HEAD` (or when `root` is not a git repo)."""
    if head_files is not None:
        return rel_path in head_files
    cached = collect_head_files(root)
    if cached is None:
        return True
    return rel_path in cached


def discover_crates(root: pathlib.Path) -> tuple[str | None, list[CrateInfo]]:
    """Loads workspace crates (in manifest order) plus standalone PDF WASM crate."""
    root_cargo = root / "Cargo.toml"
    if not root_cargo.is_file():
        raise FileNotFoundError(f"Missing workspace manifest: {root_cargo}")
    root_table = tomllib.loads(root_cargo.read_text(encoding="utf-8"))
    workspace_table = root_table.get("workspace", {})
    workspace_pkg = workspace_table.get("package", {})
    package_version = workspace_pkg.get("version") if isinstance(workspace_pkg, dict) else None
    if package_version is not None and not isinstance(package_version, str):
        raise ValueError("Cargo.toml [workspace.package].version must be a string")
    workspace_meta = workspace_table.get("metadata", {})
    stratomicon_meta = (
        workspace_meta.get("stratomicon", {}) if isinstance(workspace_meta, dict) else {}
    )
    metadata_version = (
        stratomicon_meta.get("version") if isinstance(stratomicon_meta, dict) else None
    )
    if metadata_version is not None and not isinstance(metadata_version, str):
        raise ValueError("Cargo.toml [workspace.metadata.stratomicon].version must be a string")
    workspace_version = package_version if package_version is not None else metadata_version

    crates: list[CrateInfo] = []
    members = workspace_table.get("members", [])
    for member in members:
        manifest_rel = f"{member.strip('/')}/Cargo.toml"
        manifest_path = root / manifest_rel
        if not manifest_path.is_file():
            continue
        table = tomllib.loads(manifest_path.read_text(encoding="utf-8"))
        package = table.get("package", {})
        name = package.get("name")
        version_entry = package.get("version")
        uses_workspace = isinstance(version_entry, dict) and version_entry.get("workspace") is True
        if uses_workspace:
            if package_version is None:
                raise ValueError(f"{manifest_rel}: inherits missing [workspace.package].version")
            version = package_version
        elif isinstance(version_entry, str):
            version = version_entry
        else:
            raise ValueError(f"{manifest_rel}: unsupported package.version")
        if not isinstance(name, str) or not name:
            raise ValueError(f"{manifest_rel}: missing package.name")
        crates.append(
            CrateInfo(
                name=name,
                version=version,
                scope="workspace",
                manifest_rel=manifest_rel,
                uses_workspace_version=uses_workspace,
            )
        )

    pdf_wasm_rel = "plugins/core/app-pdf/wasm/Cargo.toml"
    pdf_wasm_path = root / pdf_wasm_rel
    if pdf_wasm_path.is_file():
        table = tomllib.loads(pdf_wasm_path.read_text(encoding="utf-8"))
        package = table.get("package", {})
        name = package.get("name")
        version = package.get("version")
        if isinstance(name, str) and isinstance(version, str):
            crates.append(
                CrateInfo(
                    name=name,
                    version=version,
                    scope="standalone",
                    manifest_rel=pdf_wasm_rel,
                    uses_workspace_version=False,
                )
            )
    return workspace_version, crates


def count_nom_braces(line: str) -> tuple[int, int]:
    """Counts unquoted `{` and `}` characters on a `.nom` line, ignoring `//` comments and strings."""
    open_count = 0
    close_count = 0
    in_string = False
    escaped = False
    index = 0
    length = len(line)
    while index < length:
        character = line[index]
        if escaped:
            escaped = False
            index += 1
            continue
        if in_string:
            if character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
            index += 1
            continue
        if character == '"':
            in_string = True
        elif character == "/" and index + 1 < length and line[index + 1] == "/":
            break
        elif character == "{":
            open_count += 1
        elif character == "}":
            close_count += 1
        index += 1
    return open_count, close_count


def parse_plugin_manifest_header(manifest_path: pathlib.Path) -> tuple[str, str]:
    """Extracts top-level (depth 1) `id` and `version` from a `plugin.nom` manifest."""
    lines = manifest_path.read_text(encoding="utf-8").splitlines()
    depth = 0
    in_plugin = False
    plugin_id: str | None = None
    version: str | None = None

    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("//"):
            continue
        open_count, close_count = count_nom_braces(line)
        if not in_plugin:
            if stripped.startswith("plugin ") and open_count > 0:
                in_plugin = True
                depth = open_count - close_count
            continue
        if depth == 1:
            field_match = PLUGIN_NOM_FIELD_RE.match(line)
            if field_match is not None:
                key, value = field_match.group(2), field_match.group(3)
                if key == "id" and plugin_id is None:
                    plugin_id = value
                elif key == "version" and version is None:
                    version = value
        depth += open_count - close_count
        if depth <= 0:
            break

    if not plugin_id or not version:
        raise ValueError(f"{manifest_path}: unable to parse top-level plugin id and version")
    return plugin_id, version


def discover_plugins(root: pathlib.Path) -> list[PluginInfo]:
    """Discovers bundled Core and example plugins sorted by plugin ID."""
    plugins: list[PluginInfo] = []
    for tier in ("core", "examples"):
        tier_dir = root / "plugins" / tier
        if not tier_dir.is_dir():
            continue
        for manifest_path in sorted(tier_dir.glob("*/plugin.nom")):
            if not manifest_path.is_file():
                continue
            plugin_id, version = parse_plugin_manifest_header(manifest_path)
            manifest_rel = manifest_path.relative_to(root).as_posix()
            plugins.append(
                PluginInfo(
                    plugin_id=plugin_id,
                    version=version,
                    tier=tier,
                    manifest_rel=manifest_rel,
                )
            )
    plugins.sort(key=lambda item: item.plugin_id)
    return plugins


def parse_spec_header_version(spec_path: pathlib.Path) -> str:
    """Extracts the exact SemVer `**Version:**` header from the top of a spec document."""
    with spec_path.open("r", encoding="utf-8") as handle:
        for _ in range(20):
            raw = handle.readline()
            if not raw:
                break
            line = raw.rstrip("\r\n")
            if line.startswith("## "):
                break
            match = SPEC_VERSION_HEADER_RE.match(line)
            if match is not None:
                return match.group(2)
    raise ValueError(f"{spec_path}: unable to parse '**Version:** X.Y.Z' header")


def discover_specs(root: pathlib.Path) -> list[SpecInfo]:
    """Discovers specification documents under docs/specs/*.md sorted by spec ID."""
    specs_dir = root / "docs" / "specs"
    if not specs_dir.is_dir():
        return []
    specs: list[SpecInfo] = []
    for spec_path in sorted(specs_dir.glob("*.md")):
        if not spec_path.is_file():
            continue
        match = SPEC_FILENAME_RE.match(spec_path.name)
        if match is None:
            continue
        spec_id = match.group(1)
        version = parse_spec_header_version(spec_path)
        doc_rel = spec_path.relative_to(root).as_posix()
        specs.append(SpecInfo(spec_id=spec_id, version=version, doc_rel=doc_rel))
    specs.sort(key=lambda item: item.spec_id)
    return specs


def collect_changed_paths(root: pathlib.Path, args: argparse.Namespace) -> list[str]:
    """Collects normalized relative paths from explicit flags or Git status/diff."""
    if args.paths:
        normalized_paths: set[str] = set()
        for path in args.paths:
            cleaned = path.strip().replace("\\", "/")
            while cleaned.startswith("./"):
                cleaned = cleaned[2:]
            cleaned = cleaned.lstrip("/").rstrip("/")
            if cleaned:
                normalized_paths.add(cleaned)
        return sorted(normalized_paths)

    paths: set[str] = set()
    if args.since:
        verify_ref = run_git(root, "rev-parse", "--verify", f"{args.since}^{{commit}}")
        if verify_ref.returncode != 0:
            raise ValueError(f"Invalid --since ref: {args.since}")
        diff_res = run_git(root, "diff", "--name-only", f"{args.since}...HEAD")
        if diff_res.returncode != 0:
            raise RuntimeError(f"git diff --name-only failed: {diff_res.stderr.strip()}")
        for line in diff_res.stdout.splitlines():
            cleaned = line.strip().replace("\\", "/")
            if cleaned:
                paths.add(cleaned)

    if args.staged:
        staged_res = run_git(root, "diff", "--cached", "--name-only")
        if staged_res.returncode != 0:
            raise RuntimeError(f"git diff --cached failed: {staged_res.stderr.strip()}")
        for line in staged_res.stdout.splitlines():
            cleaned = line.strip().replace("\\", "/")
            if cleaned:
                paths.add(cleaned)
        return sorted(paths)

    # Default auto mode combines staged, unstaged, and untracked changes.
    status_res = run_git(root, "status", "--porcelain=v1", "-uall")
    if status_res.returncode != 0:
        raise RuntimeError(f"git status failed: {status_res.stderr.strip()}")
    for line in status_res.stdout.splitlines():
        if len(line) < 4:
            continue
        rel = line[3:].strip()
        if " -> " in rel:
            old_rel, new_rel = rel.split(" -> ", 1)
            for endpoint in (old_rel, new_rel):
                cleaned = endpoint.strip().strip('"').replace("\\", "/")
                if cleaned:
                    paths.add(cleaned)
            continue
        rel = rel.strip('"').replace("\\", "/")
        if rel:
            paths.add(rel)
    return sorted(paths)


def is_test_or_doc_path(rel_path: str) -> bool:
    """Returns True for docs, scripts, and test files that never trigger minor version bumps."""
    if rel_path in IGNORED_ROOT_FILES or rel_path.startswith(IGNORED_TOP_PREFIXES):
        return True
    lower = rel_path.lower()
    if lower.endswith(".md"):
        return True
    parts = rel_path.split("/")
    if "tests" in parts:
        return True
    filename = parts[-1]
    if filename in {"tests.rs"} or filename.endswith(("_tests.rs", "_test.rs", ".test.mjs")):
        return True
    return False


def classify_changed_paths(
    root: pathlib.Path,
    changed_paths: list[str],
    crates_by_name: dict[str, CrateInfo],
    plugins_by_id: dict[str, PluginInfo],
    specs_by_id: dict[str, SpecInfo],
) -> tuple[set[str], set[str], set[str]]:
    """Maps changed paths to existing crates, plugins, and specs requiring a minor bump."""
    bumped_crates: set[str] = set()
    bumped_plugins: set[str] = set()
    bumped_specs: set[str] = set()
    crate_by_dir = {
        pathlib.PurePosixPath(info.manifest_rel).parent.as_posix(): info
        for info in crates_by_name.values()
    }
    plugin_by_dir = {
        pathlib.PurePosixPath(info.manifest_rel).parent.as_posix(): info
        for info in plugins_by_id.values()
    }
    spec_by_rel = {info.doc_rel: info for info in specs_by_id.values()}
    head_files = collect_head_files(root)

    def tracked_in_head(manifest_rel: str) -> bool:
        return head_files is None or manifest_rel in head_files

    for rel_path in changed_paths:
        spec_info = spec_by_rel.get(rel_path)
        if spec_info is not None:
            if tracked_in_head(spec_info.doc_rel):
                bumped_specs.add(spec_info.spec_id)
            continue

        if is_test_or_doc_path(rel_path):
            continue

        if rel_path.startswith("frontend/"):
            if pathlib.PurePosixPath(rel_path).suffix.lower() in FRONTEND_PROD_EXTENSIONS:
                if "stratomicon-app" in crates_by_name and tracked_in_head(
                    crates_by_name["stratomicon-app"].manifest_rel
                ):
                    bumped_crates.add("stratomicon-app")
            continue

        if rel_path.startswith("platforms/android/"):
            if "stratomicon-app" in crates_by_name and tracked_in_head(
                crates_by_name["stratomicon-app"].manifest_rel
            ):
                bumped_crates.add("stratomicon-app")
            continue

        if rel_path.startswith("plugins/core/app-pdf/wasm/"):
            pdf_crate = crates_by_name.get("stratomicon-pdf-toolkit")
            if pdf_crate is not None and (
                rel_path.startswith("plugins/core/app-pdf/wasm/src/")
                or rel_path == "plugins/core/app-pdf/wasm/Cargo.toml"
            ):
                if tracked_in_head(pdf_crate.manifest_rel):
                    bumped_crates.add(pdf_crate.name)
            continue

        if rel_path.startswith("crates/"):
            parts = rel_path.split("/")
            if len(parts) >= 3:
                crate_dir = f"crates/{parts[1]}"
                crate_info = crate_by_dir.get(crate_dir)
                if crate_info is not None:
                    sub_path = "/".join(parts[2:])
                    if (
                        sub_path.startswith("src/")
                        or sub_path in {"build.rs", "Cargo.toml", "tauri.conf.json"}
                        or (
                            crate_info.name == "stratomicon-app"
                            and sub_path.startswith(("capabilities/", "icons/"))
                        )
                    ):
                        if tracked_in_head(crate_info.manifest_rel):
                            bumped_crates.add(crate_info.name)
            continue

        if rel_path.startswith(("plugins/core/", "plugins/examples/")):
            parts = rel_path.split("/")
            if len(parts) >= 4:
                plugin_dir = f"{parts[0]}/{parts[1]}/{parts[2]}"
                plugin_info = plugin_by_dir.get(plugin_dir)
                if plugin_info is not None and tracked_in_head(plugin_info.manifest_rel):
                    bumped_plugins.add(plugin_info.plugin_id)

    return bumped_crates, bumped_plugins, bumped_specs


def update_toml_section_version(
    content: str,
    target_section: str,
    new_version: str,
    keep_workspace_inherit: bool,
) -> str:
    """Updates `version` inside one TOML section (`[package]` or `[workspace.package]`)."""
    lines = content.splitlines(keepends=True)
    current_section: str | None = None
    replaced = False
    updated_lines: list[str] = []

    for line in lines:
        stripped_nl = line.rstrip("\r\n")
        line_ending = "\n" if line.endswith("\n") else ""
        sec_match = SECTION_HEADER_RE.match(stripped_nl)
        if sec_match is not None:
            current_section = sec_match.group(1).strip()
            updated_lines.append(line)
            continue

        if current_section == target_section and not replaced:
            ver_match = TOML_VERSION_LINE_RE.match(stripped_nl)
            if ver_match is not None:
                updated_lines.append(
                    f"{ver_match.group(1)}{new_version}{ver_match.group(3)}{line_ending}"
                )
                replaced = True
                continue
            ws_match = TOML_WORKSPACE_VERSION_RE.match(stripped_nl)
            if ws_match is not None:
                if keep_workspace_inherit:
                    updated_lines.append(line)
                else:
                    updated_lines.append(
                        f'{ws_match.group(1)}version = "{new_version}"{ws_match.group(2)}{line_ending}'
                    )
                replaced = True
                continue
        updated_lines.append(line)

    if not replaced:
        raise ValueError(f"Could not locate version field in [{target_section}]")
    return "".join(updated_lines)


def remove_toml_section_version(content: str, target_section: str) -> str:
    """Removes the `version = "..."` line from `target_section` when present."""
    lines = content.splitlines(keepends=True)
    current_section: str | None = None
    updated_lines: list[str] = []

    for line in lines:
        stripped_nl = line.rstrip("\r\n")
        sec_match = SECTION_HEADER_RE.match(stripped_nl)
        if sec_match is not None:
            current_section = sec_match.group(1).strip()
            updated_lines.append(line)
            continue
        if current_section == target_section and TOML_VERSION_LINE_RE.match(stripped_nl) is not None:
            continue
        updated_lines.append(line)
    return "".join(updated_lines)


def upsert_toml_section_version(
    content: str,
    target_section: str,
    new_version: str,
    insert_after_section: str | None = None,
) -> str:
    """Updates `version` in `target_section` or inserts `[target_section]` cleanly."""
    lines = content.splitlines(keepends=True)
    current_section: str | None = None
    section_exists = False
    section_insert_index: int | None = None
    after_section_end: int | None = None

    for line_index, line in enumerate(lines):
        stripped_nl = line.rstrip("\r\n")
        sec_match = SECTION_HEADER_RE.match(stripped_nl)
        if sec_match is not None:
            previous_section = current_section
            current_section = sec_match.group(1).strip()
            if previous_section == target_section and section_insert_index is None:
                section_insert_index = line_index
            if previous_section == insert_after_section and after_section_end is None:
                after_section_end = line_index
            if current_section == target_section:
                section_exists = True
            continue
        if current_section == target_section and TOML_VERSION_LINE_RE.match(stripped_nl) is not None:
            return update_toml_section_version(
                content,
                target_section,
                new_version,
                keep_workspace_inherit=False,
            )

    if section_exists:
        insert_at = section_insert_index if section_insert_index is not None else len(lines)
        while insert_at > 0 and lines[insert_at - 1].strip() == "":
            insert_at -= 1
        lines.insert(insert_at, f'version = "{new_version}"\n')
        return "".join(lines)

    block = f'[{target_section}]\nversion = "{new_version}"\n'
    if after_section_end is not None:
        insert_at = after_section_end
        while insert_at > 0 and lines[insert_at - 1].strip() == "":
            insert_at -= 1
        prefix = "\n" if insert_at > 0 else ""
        lines.insert(insert_at, f"{prefix}{block}")
        return "".join(lines)

    separator = "" if not content or content.endswith("\n\n") else ("\n" if content.endswith("\n") else "\n\n")
    return f"{content}{separator}{block}"


def update_plugin_nom_version(content: str, new_version: str) -> str:
    """Replaces only the depth-1 `version` directive inside the top-level `plugin` block."""
    lines = content.splitlines(keepends=True)
    depth = 0
    in_plugin = False
    replaced = False
    updated_lines: list[str] = []

    for line in lines:
        stripped = line.strip()
        line_ending = "\n" if line.endswith("\n") else ""
        open_count, close_count = count_nom_braces(line)
        if not in_plugin:
            if stripped.startswith("plugin ") and open_count > 0:
                in_plugin = True
                depth = open_count - close_count
            updated_lines.append(line)
            continue

        if depth == 1 and not replaced:
            raw_no_nl = line.rstrip("\r\n")
            field_match = PLUGIN_NOM_FIELD_RE.match(raw_no_nl)
            if field_match is not None and field_match.group(2) == "version":
                updated_lines.append(
                    f"{field_match.group(1)}version {new_version}{field_match.group(4)}{line_ending}"
                )
                replaced = True
                depth += open_count - close_count
                continue

        updated_lines.append(line)
        depth += open_count - close_count
        if depth <= 0:
            in_plugin = False

    if not replaced:
        raise ValueError("Could not locate top-level plugin version directive")
    return "".join(updated_lines)


def update_spec_header_version(content: str, new_version: str) -> str:
    """Replaces the top-level `**Version:** X.Y.Z` header before the first section heading."""
    lines = content.splitlines(keepends=True)
    replaced = False
    in_header = True
    updated_lines: list[str] = []

    for index, line in enumerate(lines):
        raw_no_nl = line.rstrip("\r\n")
        line_ending = "\n" if line.endswith("\n") else ""
        if in_header and (index >= 20 or raw_no_nl.startswith("## ")):
            in_header = False
        if in_header and not replaced:
            match = SPEC_VERSION_HEADER_RE.match(raw_no_nl)
            if match is not None:
                updated_lines.append(
                    f"{match.group(1)}{new_version}{match.group(3)}{line_ending}"
                )
                replaced = True
                continue
        updated_lines.append(line)

    if not replaced:
        raise ValueError("Could not locate '**Version:** X.Y.Z' header in spec")
    return "".join(updated_lines)


def update_codebase_map_versions(
    content: str,
    crate_updates: dict[str, str],
    plugin_updates: dict[str, str],
    spec_updates: dict[str, str],
) -> str:
    """Updates matching crate, plugin, and spec version cells in docs/codebase-map.md Section 1.2."""
    lines = content.splitlines(keepends=True)
    in_section = False
    active_table: str | None = None
    updated_crates: set[str] = set()
    updated_plugins: set[str] = set()
    updated_specs: set[str] = set()
    output: list[str] = []

    for line in lines:
        stripped = line.strip()
        line_ending = "\n" if line.endswith("\n") else ""
        if stripped == VERSION_MATRIX_HEADING:
            in_section = True
            active_table = None
            output.append(line)
            continue
        if in_section and stripped.startswith(("## ", "### ")):
            in_section = False
            active_table = None
            output.append(line)
            continue
        if not in_section:
            output.append(line)
            continue

        if stripped == CRATE_MATRIX_HEADER:
            active_table = "crates"
            output.append(line)
            continue
        if stripped == PLUGIN_MATRIX_HEADER:
            active_table = "plugins"
            output.append(line)
            continue
        if stripped == SPEC_MATRIX_HEADER:
            active_table = "specs"
            output.append(line)
            continue

        if active_table == "crates":
            row_match = CRATE_MATRIX_ROW_RE.match(stripped)
            if row_match is not None and row_match.group(2) in crate_updates:
                crate_name = row_match.group(2)
                new_ver = crate_updates[crate_name]
                output.append(f"{row_match.group(1)}{new_ver}{row_match.group(4)}{line_ending}")
                updated_crates.add(crate_name)
                continue
        elif active_table == "plugins":
            row_match = PLUGIN_MATRIX_ROW_RE.match(stripped)
            if row_match is not None and row_match.group(2) in plugin_updates:
                plugin_id = row_match.group(2)
                new_ver = plugin_updates[plugin_id]
                output.append(f"{row_match.group(1)}{new_ver}{row_match.group(4)}{line_ending}")
                updated_plugins.add(plugin_id)
                continue
        elif active_table == "specs":
            row_match = SPEC_MATRIX_ROW_RE.match(stripped)
            if row_match is not None and row_match.group(2) in spec_updates:
                spec_id = row_match.group(2)
                new_ver = spec_updates[spec_id]
                output.append(f"{row_match.group(1)}{new_ver}{row_match.group(4)}{line_ending}")
                updated_specs.add(spec_id)
                continue
        output.append(line)

    missing_crates = sorted(set(crate_updates) - updated_crates)
    missing_plugins = sorted(set(plugin_updates) - updated_plugins)
    missing_specs = sorted(set(spec_updates) - updated_specs)
    if missing_crates or missing_plugins or missing_specs:
        raise ValueError(
            f"docs/codebase-map.md Section 1.2 missing rows for crates={missing_crates}, "
            f"plugins={missing_plugins}, specs={missing_specs}"
        )
    return "".join(output)


def replace_single_pattern(
    content: str,
    pattern: re.Pattern[str],
    new_version: str,
    label: str,
) -> str:
    """Replaces group 2 of a 3-group regex with `new_version`, failing if absent."""
    updated, count = pattern.subn(
        lambda match: f"{match.group(1)}{new_version}{match.group(3)}",
        content,
        count=1,
    )
    if count != 1:
        raise ValueError(f"Could not locate expected version pattern in {label}")
    return updated


def compute_planned_edits(
    root: pathlib.Path,
    workspace_version: str | None,
    crates: list[CrateInfo],
    plugins: list[PluginInfo],
    specs: list[SpecInfo],
    selected_crates: set[str],
    selected_plugins: set[str],
    selected_specs: set[str],
    all_workspace: bool,
) -> tuple[dict[str, str], dict[str, str], dict[str, str], dict[str, str], list[str]]:
    """Computes exact file contents for all version bumps and companion mirrors."""
    file_cache: dict[str, str] = {}
    notes: list[str] = []

    def read_rel(rel_path: str) -> str:
        if rel_path not in file_cache:
            file_cache[rel_path] = (root / rel_path).read_text(encoding="utf-8")
        return file_cache[rel_path]

    def write_rel(rel_path: str, content: str) -> None:
        file_cache[rel_path] = content

    crate_updates: dict[str, str] = {}
    plugin_updates: dict[str, str] = {}
    spec_updates: dict[str, str] = {}

    root_cargo_text = read_rel("Cargo.toml")
    root_cargo_table = tomllib.loads(root_cargo_text)
    workspace_table = root_cargo_table.get("workspace", {})
    workspace_pkg = workspace_table.get("package", {})
    current_pkg_version = workspace_pkg.get("version") if isinstance(workspace_pkg, dict) else None
    workspace_meta = workspace_table.get("metadata", {})
    stratomicon_meta = (
        workspace_meta.get("stratomicon", {}) if isinstance(workspace_meta, dict) else {}
    )
    has_meta_version = isinstance(stratomicon_meta, dict) and isinstance(
        stratomicon_meta.get("version"), str
    )

    any_inheriting_after = any(
        crate.scope == "workspace"
        and crate.uses_workspace_version
        and (all_workspace or crate.name not in selected_crates)
        for crate in crates
    )

    if all_workspace:
        if workspace_version is None:
            raise ValueError(
                "--all-workspace requires [workspace.package].version or [workspace.metadata.stratomicon].version in Cargo.toml"
            )
        new_ws_ver = bump_minor_semver(workspace_version)
        updated_root_cargo = root_cargo_text
        if any_inheriting_after:
            updated_root_cargo = update_toml_section_version(
                updated_root_cargo,
                "workspace.package",
                new_ws_ver,
                keep_workspace_inherit=False,
            )
            if has_meta_version:
                updated_root_cargo = upsert_toml_section_version(
                    updated_root_cargo,
                    "workspace.metadata.stratomicon",
                    new_ws_ver,
                    insert_after_section="workspace.package",
                )
        else:
            updated_root_cargo = remove_toml_section_version(updated_root_cargo, "workspace.package")
            updated_root_cargo = upsert_toml_section_version(
                updated_root_cargo,
                "workspace.metadata.stratomicon",
                new_ws_ver,
                insert_after_section="workspace.package",
            )
        write_rel("Cargo.toml", updated_root_cargo)
        for rel_path, pattern in (
            ("frontend/index.html", VAULT_MANAGER_VERSION_RE),
            ("frontend/views/vault.js", VAULT_JS_CORE_VERSION_RE),
            ("README.md", README_VERSION_RE),
        ):
            if (root / rel_path).is_file():
                write_rel(rel_path, replace_single_pattern(read_rel(rel_path), pattern, new_ws_ver, rel_path))
    elif isinstance(current_pkg_version, str) and not any_inheriting_after:
        migrated_root_cargo = remove_toml_section_version(root_cargo_text, "workspace.package")
        migrated_root_cargo = upsert_toml_section_version(
            migrated_root_cargo,
            "workspace.metadata.stratomicon",
            current_pkg_version,
            insert_after_section="workspace.package",
        )
        write_rel("Cargo.toml", migrated_root_cargo)

    for crate in crates:
        if crate.name not in selected_crates:
            continue
        new_ver = bump_minor_semver(crate.version)
        crate_updates[crate.name] = new_ver
        keep_inherit = all_workspace and crate.scope == "workspace" and crate.uses_workspace_version
        updated_cargo = update_toml_section_version(
            read_rel(crate.manifest_rel),
            "package",
            new_ver,
            keep_workspace_inherit=keep_inherit,
        )
        write_rel(crate.manifest_rel, updated_cargo)

        if crate.name == "stratomicon-app":
            tauri_rel = "crates/stratomicon-app/tauri.conf.json"
            if (root / tauri_rel).is_file():
                write_rel(
                    tauri_rel,
                    replace_single_pattern(read_rel(tauri_rel), TAURI_VERSION_RE, new_ver, tauri_rel),
                )
        elif crate.name == "stratomicon-pdf-toolkit":
            abi_rel = "plugins/core/app-pdf/wasm/src/abi.rs"
            if (root / abi_rel).is_file():
                write_rel(
                    abi_rel,
                    replace_single_pattern(
                        read_rel(abi_rel), PDF_WASM_ABI_VERSION_RE, new_ver, abi_rel
                    ),
                )
            info_re = re.compile(r'(assert_eq!\(info\.version,\s*")(\d+\.\d+\.\d+)("\);)')
            for mirror_rel in (
                "crates/stratomicon-plugin/tests/plugin_system.rs",
                "crates/stratomicon-plugin/tests/plugin_packaging.rs",
                "crates/stratomicon-plugin/src/wasm_runtime/wasmi_engine.rs",
            ):
                if (root / mirror_rel).is_file():
                    text = read_rel(mirror_rel)
                    if info_re.search(text):
                        write_rel(
                            mirror_rel,
                            replace_single_pattern(text, info_re, new_ver, mirror_rel),
                        )
            notes.append(
                "Note: Run scripts/build-plugin-wasm.sh to rebuild plugins/core/app-pdf/pdf_toolkit.wasm."
            )

    plugin_tests_rel = "crates/stratomicon-plugin/tests/plugin_system.rs"
    has_plugin_tests = (root / plugin_tests_rel).is_file()
    packaging_tests_rel = "crates/stratomicon-plugin/tests/plugin_packaging.rs"
    has_packaging_tests = (root / packaging_tests_rel).is_file()
    for plugin in plugins:
        if plugin.plugin_id not in selected_plugins:
            continue
        new_ver = bump_minor_semver(plugin.version)
        plugin_updates[plugin.plugin_id] = new_ver
        write_rel(
            plugin.manifest_rel,
            update_plugin_nom_version(read_rel(plugin.manifest_rel), new_ver),
        )
        if plugin.tier == "core" and has_plugin_tests:
            var_name = plugin.plugin_id.replace("-", "_")
            test_re = re.compile(
                rf'(assert_eq!\({re.escape(var_name)}\.version,\s*")(\d+\.\d+\.\d+)("\);)'
            )
            test_text = read_rel(plugin_tests_rel)
            if test_re.search(test_text):
                write_rel(
                    plugin_tests_rel,
                    replace_single_pattern(test_text, test_re, new_ver, plugin_tests_rel),
                )
        if plugin.plugin_id == "app-pdf" and has_packaging_tests:
            packaging_text = read_rel(packaging_tests_rel)
            nomp_re = re.compile(r'(app-pdf-)(\d+\.\d+\.\d+)(\.NOMP)')
            if nomp_re.search(packaging_text):
                packaging_text = replace_single_pattern(
                    packaging_text, nomp_re, new_ver, packaging_tests_rel
                )
            list_ver_re = re.compile(
                r'(assert_eq!\(list\[0\]\.id,\s*"app-pdf"\);\s*\n\s*assert_eq!\(list\[0\]\.version,\s*")(\d+\.\d+\.\d+)("\);)'
            )
            if list_ver_re.search(packaging_text):
                packaging_text = replace_single_pattern(
                    packaging_text, list_ver_re, new_ver, packaging_tests_rel
                )
            write_rel(packaging_tests_rel, packaging_text)

    for spec in specs:
        if spec.spec_id not in selected_specs:
            continue
        new_ver = bump_minor_semver(spec.version)
        spec_updates[spec.spec_id] = new_ver
        write_rel(
            spec.doc_rel,
            update_spec_header_version(read_rel(spec.doc_rel), new_ver),
        )

    map_rel = "docs/codebase-map.md"
    if (crate_updates or plugin_updates or spec_updates) and (root / map_rel).is_file():
        write_rel(
            map_rel,
            update_codebase_map_versions(
                read_rel(map_rel), crate_updates, plugin_updates, spec_updates
            ),
        )

    # Filter out files whose content did not actually change.
    changed_files: dict[str, str] = {}
    for rel_path, new_content in file_cache.items():
        original = (root / rel_path).read_text(encoding="utf-8")
        if new_content != original:
            changed_files[rel_path] = new_content

    return crate_updates, plugin_updates, spec_updates, changed_files, notes


def build_arg_parser() -> argparse.ArgumentParser:
    """Builds the CLI parser for scripts/bump-versions.py."""
    parser = argparse.ArgumentParser(
        description="Compute or apply Stratomicon commit-time minor version bumps and mirror syncs."
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Write updated version manifests and mirrors (default is dry-run).",
    )
    parser.add_argument(
        "--staged",
        action="store_true",
        help="Detect changed files from staged Git index only (ideal after wt.sh merge-squash).",
    )
    parser.add_argument(
        "--since",
        default=None,
        help="Include committed branch diff (<ref>...HEAD) alongside working-tree changes.",
    )
    parser.add_argument(
        "--paths",
        nargs="*",
        default=None,
        help="Explicit relative changed paths instead of querying Git.",
    )
    parser.add_argument(
        "--crates",
        nargs="*",
        default=None,
        help="Explicit crate names to bump (disables path auto-detection).",
    )
    parser.add_argument(
        "--plugins",
        nargs="*",
        default=None,
        help="Explicit plugin IDs to bump (disables path auto-detection).",
    )
    parser.add_argument(
        "--specs",
        nargs="*",
        default=None,
        help="Explicit spec IDs to bump (disables path auto-detection).",
    )
    parser.add_argument(
        "--exclude",
        nargs="*",
        default=None,
        help="Crate names, plugin IDs, or spec IDs to exclude from bumping.",
    )
    parser.add_argument(
        "--all-workspace",
        action="store_true",
        help="Bump [workspace.package].version, all workspace crates, and workspace version mirrors.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit structured JSON bump plan instead of human-readable summary.",
    )
    parser.add_argument(
        "--root",
        default=str(DEFAULT_ROOT),
        help="Repository root directory (defaults to parent of scripts/).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    """Entry point for scripts/bump-versions.py."""
    configure_utf8_stdio()
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    root = pathlib.Path(args.root).resolve()

    workspace_version, crates = discover_crates(root)
    plugins = discover_plugins(root)
    specs = discover_specs(root)
    crates_by_name = {info.name: info for info in crates}
    plugins_by_id = {info.plugin_id: info for info in plugins}
    specs_by_id = {info.spec_id: info for info in specs}

    selected_crates: set[str] = set()
    selected_plugins: set[str] = set()
    selected_specs: set[str] = set()

    if args.all_workspace:
        selected_crates.update(info.name for info in crates if info.scope == "workspace")
    elif args.crates is None and args.plugins is None and args.specs is None:
        changed_paths = collect_changed_paths(root, args)
        detected_crates, detected_plugins, detected_specs = classify_changed_paths(
            root, changed_paths, crates_by_name, plugins_by_id, specs_by_id
        )
        selected_crates.update(detected_crates)
        selected_plugins.update(detected_plugins)
        selected_specs.update(detected_specs)

    for crate_name in args.crates or []:
        if crate_name not in crates_by_name:
            print(f"Error: unknown crate '{crate_name}'", file=sys.stderr)
            return 2
        selected_crates.add(crate_name)

    for plugin_id in args.plugins or []:
        if plugin_id not in plugins_by_id:
            print(f"Error: unknown plugin '{plugin_id}'", file=sys.stderr)
            return 2
        selected_plugins.add(plugin_id)

    for spec_id in args.specs or []:
        if spec_id not in specs_by_id:
            print(f"Error: unknown spec '{spec_id}'", file=sys.stderr)
            return 2
        selected_specs.add(spec_id)

    for excluded in args.exclude or []:
        selected_crates.discard(excluded)
        selected_plugins.discard(excluded)
        selected_specs.discard(excluded)

    if not selected_crates and not selected_plugins and not selected_specs and not args.all_workspace:
        if args.json:
            print(
                json.dumps(
                    {
                        "applied": bool(args.apply),
                        "bumpedCrates": {},
                        "bumpedPlugins": {},
                        "bumpedSpecs": {},
                        "modifiedFiles": [],
                        "notes": [],
                        "versionsTrailer": "",
                    },
                    indent=2,
                    sort_keys=True,
                )
            )
            return 0
        print("No crate, plugin, or spec version bumps required.")
        return 0

    crate_updates, plugin_updates, spec_updates, changed_files, notes = compute_planned_edits(
        root,
        workspace_version,
        crates,
        plugins,
        specs,
        selected_crates,
        selected_plugins,
        selected_specs,
        args.all_workspace,
    )

    if args.apply:
        for rel_path, content in sorted(changed_files.items()):
            atomic_write_text(root / rel_path, content)

    ordered_crates = [info.name for info in crates if info.name in crate_updates]
    ordered_plugins = [info.plugin_id for info in plugins if info.plugin_id in plugin_updates]
    ordered_specs = [info.spec_id for info in specs if info.spec_id in spec_updates]
    trailer_parts: list[str] = [
        *(f"{name} {crate_updates[name]}" for name in ordered_crates),
        *(f"{pid} {plugin_updates[pid]}" for pid in ordered_plugins),
        *(f"{sid} {spec_updates[sid]}" for sid in ordered_specs),
    ]
    versions_trailer = f"Versions: {', '.join(trailer_parts)}" if trailer_parts else ""

    if args.json:
        payload = {
            "applied": bool(args.apply),
            "bumpedCrates": {
                name: {"from": crates_by_name[name].version, "to": crate_updates[name]}
                for name in ordered_crates
            },
            "bumpedPlugins": {
                pid: {"from": plugins_by_id[pid].version, "to": plugin_updates[pid]}
                for pid in ordered_plugins
            },
            "bumpedSpecs": {
                sid: {"from": specs_by_id[sid].version, "to": spec_updates[sid]}
                for sid in ordered_specs
            },
            "modifiedFiles": sorted(changed_files),
            "notes": notes,
            "versionsTrailer": versions_trailer,
        }
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    mode = "Applied" if args.apply else "Dry-run"
    if ordered_crates:
        summary = ", ".join(
            f"{name} ({crates_by_name[name].version} -> {crate_updates[name]})"
            for name in ordered_crates
        )
        print(f"{mode} crate bumps: {summary}")

    if ordered_plugins:
        summary = ", ".join(
            f"{pid} ({plugins_by_id[pid].version} -> {plugin_updates[pid]})"
            for pid in ordered_plugins
        )
        print(f"{mode} plugin bumps: {summary}")

    if ordered_specs:
        summary = ", ".join(
            f"{sid} ({specs_by_id[sid].version} -> {spec_updates[sid]})"
            for sid in ordered_specs
        )
        print(f"{mode} spec bumps: {summary}")

    label = "Modified files" if args.apply else "Would modify"
    print(f"{label} ({len(changed_files)}): {', '.join(sorted(changed_files))}")
    for note in notes:
        print(note)
    if versions_trailer:
        print(versions_trailer)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
