#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Deterministic change-impact and test-cluster resolver for Stratomicon.

Computes minimal, sound verification clusters from Git changes or explicit paths
using the live Cargo workspace dependency DAG, static JS ES-module reverse-import
graph, manifest/contract/asset rules, and cross-OS platform triggers.
"""

from __future__ import annotations

import argparse
from collections import defaultdict, deque
import json
import os
import pathlib
import posixpath
import re
import shlex
import subprocess
import sys
import tomllib

sys.dont_write_bytecode = True

DEFAULT_ROOT = pathlib.Path(__file__).resolve().parents[1]

JS_COMMENT_OR_STRING_RE = re.compile(
    r"""//[^\n]*|/\*[\s\S]*?\*/|'[^'\\]*(?:\\[\s\S][^'\\]*)*'|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|`[^`\\]*(?:\\[\s\S][^`\\]*)*`"""
)
JS_STATIC_IMPORT_RE = re.compile(
    r"""import\s+(?:[^'";=]*?\s+from\s+)?['"](\.[^'"]+)['"]"""
)
JS_STATIC_EXPORT_RE = re.compile(
    r"""export(?!\s+(?:const|let|var|function|async|class|default)\b)\s+(?:[^'";=]*?\s+from\s+)?['"](\.[^'"]+)['"]"""
)
JS_DYNAMIC_IMPORT_RE = re.compile(
    r"""import\s*\(\s*['"](\.[^'"]+)['"]\s*\)"""
)
JS_GRAPH_SKIP_DIRS = frozenset({"vendor", "node_modules", "wasm", "target", ".git"})
SVG_MATRIX_HEADING_PREFIX = "### 1.1 "
SVG_ROW_LINK_RE = re.compile(r"\[\`(docs/assets/[^`]+\.svg)\`\]")
BACKTICK_TOKEN_RE = re.compile(r"`([^`]+)`")
GIT_DIFF_BATCH_SIZE = 200
RUST_MOD_DECL_RE = re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;", re.MULTILINE)
PLATFORM_CFG_RE = re.compile(
    r"""(?:\bcfg(?:_attr)?\s*\([^)]*\b(?:target_os|windows|unix|android|linux)\b|\bstd::os::)"""
)
PLUGIN_VERSION_LINE_RE = re.compile(r"^\s*version\s+\d+\.\d+\.\d+\s*$")

PLATFORM_SENSITIVE_PATH_PATTERNS = (
    "platforms/",
    "crates/stratomicon-app/Cargo.toml",
    "crates/stratomicon-app/build.rs",
    "/fs_util.rs",
    "/safe_fs.rs",
    "/platform_os.rs",
    "/platform_os_tests.rs",
    "/system_fs/",
    "/thumbnails/os_",
    "/window_state.rs",
    "/server_manager.rs",
    "/bootstrap.rs",
    "/core_plugins/",
)

FRONTEND_STYLE_TESTS = (
    "tests/frontend/styles.test.mjs",
)
FRONTEND_INDEX_HTML_TESTS = (
    "tests/frontend/styles.test.mjs",
    "tests/frontend/mock_dom.test.mjs",
    "tests/frontend/shell_framework.test.mjs",
    "tests/frontend/tile_shell_integration.test.mjs",
    "tests/frontend/workspace_session_state.test.mjs",
)
API_CONTRACT_JS_TESTS = (
    "tests/frontend/api_contract.test.mjs",
    "tests/frontend/transport.test.mjs",
)
PLUGIN_API_CONTRACT_JS_TESTS = (
    "tests/frontend/plugin_dev_sdk.test.mjs",
)
API_CONTRACT_RUST_CRATES = (
    "stratomicon-protocol",
    "stratomicon-server",
    "stratomicon-app",
)
CORE_PLUGIN_MANIFEST_RUST_CRATES = (
    "stratomicon-plugin",
    "stratomicon-core",
    "stratomicon-server",
    "stratomicon-app",
)
ROOT_TOOLCHAIN_FILES = frozenset(
    {
        "Cargo.toml",
        "rust-toolchain.toml",
        ".cargo/config.toml",
        "clippy.toml",
    }
)
FULL_RULES_FILES = frozenset(
    {
        "AGENTS.md",
        "README.md",
        "CHANGELOG.md",
        "stratomicon.code-workspace",
        ".github/workflows/ci.yml",
        ".github/workflows/plugin-verify.yml",
    }
)

CRATE_ALIASES: dict[str, str] = {
    "library": "stratomicon-library",
    "stratomicon-library": "stratomicon-library",
    "ruleset": "stratomicon-ruleset",
    "stratomicon-ruleset": "stratomicon-ruleset",
    "plugin": "stratomicon-plugin",
    "stratomicon-plugin": "stratomicon-plugin",
    "plugin-cli": "stratomicon-plugin-cli",
    "stratomicon-plugin-cli": "stratomicon-plugin-cli",
    "core": "stratomicon-core",
    "stratomicon-core": "stratomicon-core",
    "protocol": "stratomicon-protocol",
    "stratomicon-protocol": "stratomicon-protocol",
    "server": "stratomicon-server",
    "stratomicon-server": "stratomicon-server",
    "app": "stratomicon-app",
    "stratomicon-app": "stratomicon-app",
    "pdf-wasm": "pdf-wasm",
    "wasm": "pdf-wasm",
}


def run_git(root: pathlib.Path, *args: str) -> subprocess.CompletedProcess[str]:
    """Executes git inside `root` with UTF-8 output capture."""
    return subprocess.run(
        [
            "git",
            "-c",
            "core.quotepath=false",
            "-c",
            "diff.mnemonicPrefix=false",
            "-c",
            "diff.noprefix=false",
            *args,
        ],
        cwd=str(root),
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=30,
        check=False,
    )


def strip_js_comments(text: str) -> str:
    """Blanks JS comments while preserving string literals and newlines."""

    def replace_token(match: re.Match[str]) -> str:
        token = match.group(0)
        if token.startswith(("//", "/*")):
            return "\n" * token.count("\n")
        return token

    return JS_COMMENT_OR_STRING_RE.sub(replace_token, text)


def normalize_crate_name(raw_name: str) -> str:
    """Normalizes short or full crate aliases into canonical workspace crate names."""
    normalized = CRATE_ALIASES.get(raw_name)
    if normalized is None:
        raise ValueError(f"Unknown crate scope: {raw_name}")
    return normalized


def parse_cargo_workspace_dag(
    root: pathlib.Path,
) -> tuple[list[str], dict[str, str], dict[str, set[str]], dict[str, set[str]]]:
    """Parses workspace Cargo manifests into crate list, dir map, reverse DAG, and integration mods."""
    root_cargo = root / "Cargo.toml"
    if not root_cargo.is_file():
        return [], {}, {}, {}

    workspace_table = tomllib.loads(root_cargo.read_text(encoding="utf-8")).get("workspace", {})
    members = workspace_table.get("members", [])
    crate_names: list[str] = []
    dir_to_crate: dict[str, str] = {}
    raw_deps: dict[str, set[str]] = defaultdict(set)
    integration_mods: dict[str, set[str]] = {}

    for member in members:
        member_rel = str(member).strip("/")
        manifest_path = root / member_rel / "Cargo.toml"
        if not manifest_path.is_file():
            continue
        table = tomllib.loads(manifest_path.read_text(encoding="utf-8"))
        package_name = table.get("package", {}).get("name")
        if not isinstance(package_name, str) or not package_name:
            continue
        crate_names.append(package_name)
        dir_to_crate[member_rel] = package_name

        for dep_section in ("dependencies", "dev-dependencies", "build-dependencies"):
            deps_map = table.get(dep_section, {})
            if isinstance(deps_map, dict):
                raw_deps[package_name].update(deps_map.keys())

        target_tables = table.get("target", {})
        if isinstance(target_tables, dict):
            for target_cfg in target_tables.values():
                if not isinstance(target_cfg, dict):
                    continue
                for dep_section in ("dependencies", "dev-dependencies", "build-dependencies"):
                    deps_map = target_cfg.get(dep_section, {})
                    if isinstance(deps_map, dict):
                        raw_deps[package_name].update(deps_map.keys())

        integration_rs = root / member_rel / "tests" / "integration.rs"
        if integration_rs.is_file():
            integration_mods[package_name] = set(
                RUST_MOD_DECL_RE.findall(integration_rs.read_text(encoding="utf-8"))
            )
        else:
            integration_mods[package_name] = set()

    workspace_set = set(crate_names)
    reverse_deps: dict[str, set[str]] = {name: set() for name in crate_names}
    for crate_name, deps in raw_deps.items():
        for dep in deps:
            if dep in workspace_set and dep != crate_name:
                reverse_deps[dep].add(crate_name)

    return sorted(crate_names), dir_to_crate, reverse_deps, integration_mods


def compute_reverse_closure(
    seeds: set[str],
    reverse_deps: dict[str, set[str]],
) -> set[str]:
    """Computes the transitive set of downstream workspace crates depending on `seeds`."""
    visited: set[str] = set()
    queue: deque[str] = deque(seeds)
    while queue:
        current = queue.popleft()
        for dependent in reverse_deps.get(current, ()):
            if dependent not in visited:
                visited.add(dependent)
                queue.append(dependent)
    return visited


def _discover_js_graph_files(
    root: pathlib.Path,
) -> tuple[list[tuple[str, pathlib.Path]], set[str], set[str], set[str]]:
    """Discovers JS/MJS graph files via pruned os.scandir without descending into vendor/wasm/target."""
    candidates: list[tuple[str, pathlib.Path]] = []
    prod_sources: set[str] = set()
    helper_sources: set[str] = set()
    all_frontend_tests: set[str] = set()

    for base_rel, suffix in (
        ("frontend", ".js"),
        ("plugins/core", ".js"),
        ("sdk/plugin-test-host", ".mjs"),
        ("tests/frontend", ".mjs"),
    ):
        base_dir = root / base_rel
        if not base_dir.is_dir():
            continue
        is_prod_base = base_rel in ("frontend", "plugins/core")
        is_tests_base = base_rel == "tests/frontend"
        stack: list[tuple[str, str]] = [(str(base_dir), f"{base_rel}/")]
        while stack:
            current_dir, rel_prefix = stack.pop()
            with os.scandir(current_dir) as entries:
                for entry in entries:
                    name = entry.name
                    if entry.is_dir(follow_symlinks=True):
                        if name not in JS_GRAPH_SKIP_DIRS:
                            stack.append((entry.path, f"{rel_prefix}{name}/"))
                    elif name.endswith(suffix) and entry.is_file(follow_symlinks=True):
                        rel = f"{rel_prefix}{name}"
                        candidates.append((rel, pathlib.Path(entry.path)))
                        if is_prod_base:
                            prod_sources.add(rel)
                        elif is_tests_base:
                            if name.endswith(".test.mjs"):
                                all_frontend_tests.add(rel)
                            elif rel_prefix == "tests/frontend/helpers/":
                                helper_sources.add(rel)

    candidates.sort(key=lambda item: item[0])
    return candidates, prod_sources, helper_sources, all_frontend_tests


def configure_utf8_stdio() -> None:
    """Configures UTF-8 stdout/stderr encoding with replacement fallback on Windows/POSIX."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")


def _has_js_keyword_boundary(text: str, start: int) -> bool:
    """Returns True when `start` is not preceded by an identifier or member-access character."""
    if start <= 0:
        return True
    prev = text[start - 1]
    return not (prev.isalnum() or prev in "_$.")


def extract_js_relative_specifiers(code_text: str) -> list[str]:
    """Extracts relative ES-module static/export/dynamic import specifiers from comment-free JS."""
    has_import = "import" in code_text
    has_export = "export" in code_text
    if not has_import and not has_export:
        return []
    specifiers: list[str] = []
    if has_import:
        for pattern in (JS_STATIC_IMPORT_RE, JS_DYNAMIC_IMPORT_RE):
            for match in pattern.finditer(code_text):
                if _has_js_keyword_boundary(code_text, match.start()):
                    specifiers.append(match.group(1))
    if has_export and "from" in code_text:
        for match in JS_STATIC_EXPORT_RE.finditer(code_text):
            if _has_js_keyword_boundary(code_text, match.start()):
                specifiers.append(match.group(1))
    return specifiers


def _extract_js_specifiers_from_raw(raw: str) -> list[str]:
    """Extracts relative ES-module specifiers from raw JS, stripping only the prefix when comments precede matches."""
    has_import = "import" in raw
    has_export = "export" in raw
    if not has_import and not has_export:
        return []
    matches: list[tuple[int, int, str]] = []
    if has_import:
        for pattern in (JS_STATIC_IMPORT_RE, JS_DYNAMIC_IMPORT_RE):
            for match in pattern.finditer(raw):
                if _has_js_keyword_boundary(raw, match.start()):
                    matches.append((match.start(), match.end(), match.group(1)))
    if has_export and "from" in raw:
        for match in JS_STATIC_EXPORT_RE.finditer(raw):
            if _has_js_keyword_boundary(raw, match.start()):
                matches.append((match.start(), match.end(), match.group(1)))
    if not matches:
        return []

    first_block = raw.find("/*")
    needs_strip = False
    max_end = 0
    for start, end, _spec in matches:
        if end > max_end:
            max_end = end
        if first_block != -1 and first_block < start:
            needs_strip = True
        else:
            line_start = raw.rfind("\n", 0, start) + 1
            if "//" in raw[line_start:start]:
                needs_strip = True
    if not needs_strip:
        return [spec for _start, _end, spec in matches]

    cut = raw.find("\n", max_end)
    if cut == -1:
        prefix = raw
    else:
        if first_block != -1 and first_block < cut and raw.rfind("/*", 0, cut) > raw.rfind("*/", 0, cut):
            close_block = raw.find("*/", cut)
            cut = (close_block + 2) if close_block != -1 else len(raw)
        prefix = raw[:cut]
    return extract_js_relative_specifiers(strip_js_comments(prefix))


def _build_js_import_graph_with_inventory(
    root: pathlib.Path,
    preloaded_js: dict[str, str] | None = None,
    specifiers_by_rel: dict[str, list[str]] | None = None,
) -> tuple[dict[str, set[str]], dict[str, set[str]], set[str], set[str], set[str]]:
    """Builds static forward/reverse ES-module import maps and returns file inventory sets."""
    rev_deps: dict[str, set[str]] = defaultdict(set)
    fwd_deps: dict[str, set[str]] = defaultdict(set)
    candidates, prod_sources, helper_sources, all_frontend_tests = _discover_js_graph_files(root)

    for rel, file_path in candidates:
        if specifiers_by_rel is not None and rel in specifiers_by_rel:
            specifiers = [spec for spec in specifiers_by_rel[rel] if spec.startswith(".")]
        elif preloaded_js is not None and rel in preloaded_js:
            specifiers = extract_js_relative_specifiers(preloaded_js[rel])
        else:
            raw = file_path.read_text(encoding="utf-8", errors="replace")
            specifiers = _extract_js_specifiers_from_raw(raw)

        if not specifiers:
            continue
        rel_dir = posixpath.dirname(rel)
        for spec in specifiers:
            joined = f"{rel_dir}/{spec}" if rel_dir else spec
            target_rel = posixpath.normpath(joined)
            if target_rel == ".." or target_rel.startswith("../"):
                continue
            fwd_deps[rel].add(target_rel)
            rev_deps[target_rel].add(rel)

    return rev_deps, fwd_deps, all_frontend_tests, prod_sources, helper_sources


def build_js_import_graph(
    root: pathlib.Path,
    preloaded_js: dict[str, str] | None = None,
    specifiers_by_rel: dict[str, list[str]] | None = None,
) -> tuple[dict[str, set[str]], dict[str, set[str]], set[str]]:
    """Builds static forward/reverse ES-module import maps for frontend, Core plugins, and tests."""
    rev_deps, fwd_deps, all_frontend_tests, _prod_sources, _helper_sources = (
        _build_js_import_graph_with_inventory(
            root,
            preloaded_js=preloaded_js,
            specifiers_by_rel=specifiers_by_rel,
        )
    )
    return rev_deps, fwd_deps, all_frontend_tests


def js_tests_reaching(
    seeds: set[str],
    rev_deps: dict[str, set[str]],
    all_frontend_tests: set[str],
) -> set[str]:
    """Returns all `tests/frontend/*.test.mjs` files transitively importing any file in `seeds`."""
    visited: set[str] = set(seeds)
    queue: deque[str] = deque(seeds)
    matched: set[str] = set()
    while queue:
        current = queue.popleft()
        if current in all_frontend_tests:
            matched.add(current)
        for importer in rev_deps.get(current, ()):
            if importer not in visited:
                visited.add(importer)
                queue.append(importer)
    return matched


def collect_git_changed_paths(
    root: pathlib.Path,
    since_ref: str | None,
    staged_only: bool,
) -> list[str]:
    """Collects changed workspace-relative paths from Git diff and status."""
    inside = run_git(root, "rev-parse", "--is-inside-work-tree")
    if inside.returncode != 0:
        raise RuntimeError("--changed requires a git repository.")

    paths: set[str] = set()
    if since_ref:
        verify_ref = run_git(root, "rev-parse", "--verify", f"{since_ref}^{{commit}}")
        if verify_ref.returncode != 0:
            raise ValueError(f"Invalid --since ref: {since_ref}")
        diff_res = run_git(root, "diff", "--name-only", f"{since_ref}...HEAD")
        if diff_res.returncode != 0:
            raise RuntimeError(f"git diff --name-only failed: {diff_res.stderr.strip()}")
        for line in diff_res.stdout.splitlines():
            cleaned = line.strip().replace("\\", "/")
            if cleaned:
                paths.add(cleaned)

    if staged_only:
        staged_res = run_git(root, "diff", "--cached", "--name-only")
        if staged_res.returncode != 0:
            raise RuntimeError(f"git diff --cached failed: {staged_res.stderr.strip()}")
        for line in staged_res.stdout.splitlines():
            cleaned = line.strip().replace("\\", "/")
            if cleaned:
                paths.add(cleaned)
        return sorted(paths)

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
        cleaned = rel.strip('"').replace("\\", "/")
        if cleaned:
            paths.add(cleaned)
    return sorted(paths)


def git_diff_text_for_files(
    root: pathlib.Path,
    rel_paths: list[str],
    since_ref: str | None,
    staged_only: bool,
    inside_git: bool | None = None,
) -> str | None:
    """Returns batched unified diff lines across `rel_paths` inside a Git repository, or None."""
    if not rel_paths:
        return None
    if inside_git is None:
        inside = run_git(root, "rev-parse", "--is-inside-work-tree")
        if inside.returncode != 0:
            return None
    elif not inside_git:
        return None

    chunks: list[str] = []
    for offset in range(0, len(rel_paths), GIT_DIFF_BATCH_SIZE):
        batch = rel_paths[offset : offset + GIT_DIFF_BATCH_SIZE]
        if since_ref:
            res = run_git(
                root, "diff", "--no-ext-diff", "--no-color", "-U0", f"{since_ref}...HEAD", "--", *batch
            )
            if res.returncode == 0 and res.stdout:
                chunks.append(res.stdout)
        if staged_only:
            res = run_git(root, "diff", "--no-ext-diff", "--no-color", "-U0", "--cached", "--", *batch)
            if res.returncode == 0 and res.stdout:
                chunks.append(res.stdout)
        else:
            res = run_git(root, "diff", "--no-ext-diff", "--no-color", "-U0", "HEAD", "--", *batch)
            if res.returncode == 0 and res.stdout:
                chunks.append(res.stdout)
    return "\n".join(chunks) if chunks else None


def git_diff_text_for_file(
    root: pathlib.Path,
    rel_path: str,
    since_ref: str | None,
    staged_only: bool,
    inside_git: bool | None = None,
) -> str | None:
    """Returns unified diff lines for `rel_path` when inside a Git repository, or None."""
    return git_diff_text_for_files(root, [rel_path], since_ref, staged_only, inside_git=inside_git)


def _split_batched_diff_changed_lines(diff_text: str) -> dict[str, list[str]]:
    """Parses batched `git diff` text into changed content lines keyed by target relative path."""
    changed_by_path: dict[str, list[str]] = defaultdict(list)
    current_path: str | None = None
    for line in diff_text.splitlines():
        if line.startswith("diff --git "):
            current_path = None
            marker = " b/"
            idx = line.rfind(marker)
            if idx != -1:
                current_path = line[idx + len(marker) :].strip().strip('"').replace("\\", "/")
            continue
        if line.startswith(("+++", "---", "@@")) or current_path is None:
            continue
        if line.startswith(("+", "-")):
            changed_by_path[current_path].append(line[1:])
    return changed_by_path


def is_plugin_manifest_version_only_diff(
    root: pathlib.Path,
    rel_path: str,
    since_ref: str | None,
    staged_only: bool,
    from_git: bool,
    inside_git: bool | None = None,
    precomputed_changed_lines: list[str] | None = None,
) -> bool:
    """Returns True when a tracked `plugin.nom` diff only modifies its `version X.Y.Z` line."""
    if not from_git:
        return False
    if precomputed_changed_lines is not None:
        changed_content_lines = precomputed_changed_lines
    else:
        diff_text = git_diff_text_for_file(
            root, rel_path, since_ref, staged_only, inside_git=inside_git
        )
        if not diff_text:
            return False
        changed_content_lines = [
            line[1:]
            for line in diff_text.splitlines()
            if line.startswith(("+", "-")) and not line.startswith(("+++", "---", "@@"))
        ]
    if not changed_content_lines:
        return False
    return all(PLUGIN_VERSION_LINE_RE.match(content) is not None for content in changed_content_lines)


def _is_platform_sensitive_path_or_disk(root: pathlib.Path, rel_path: str) -> bool:
    """Checks path patterns and on-disk `.rs` content for OS-conditional code without invoking git."""
    normalized = f"/{rel_path.lstrip('/')}"
    for pattern in PLATFORM_SENSITIVE_PATH_PATTERNS:
        if pattern.startswith("/"):
            if pattern in normalized:
                return True
        elif rel_path.startswith(pattern):
            return True

    if not rel_path.endswith(".rs"):
        return False
    file_path = root / rel_path
    if file_path.is_file():
        content = file_path.read_text(encoding="utf-8", errors="replace")
        if PLATFORM_CFG_RE.search(content):
            return True
    return False


def is_platform_sensitive_rust_change(
    root: pathlib.Path,
    rel_path: str,
    since_ref: str | None,
    staged_only: bool,
    from_git: bool,
    inside_git: bool | None = None,
) -> bool:
    """Returns True when a changed Rust/platform path touches OS-conditional code."""
    if _is_platform_sensitive_path_or_disk(root, rel_path):
        return True
    if not rel_path.endswith(".rs"):
        return False
    if from_git:
        diff_text = git_diff_text_for_file(
            root, rel_path, since_ref, staged_only, inside_git=inside_git
        )
        if diff_text and PLATFORM_CFG_RE.search(diff_text):
            return True
    return False


def plugin_js_seeds(root: pathlib.Path, plugin_id: str) -> set[str]:
    """Returns all JS source files under `plugins/core/<plugin_id>/ui/`."""
    ui_dir = root / "plugins" / "core" / plugin_id / "ui"
    if not ui_dir.is_dir():
        return set()
    return {
        path.relative_to(root).as_posix()
        for path in ui_dir.rglob("*.js")
        if path.is_file() and "vendor" not in path.relative_to(root).parts
    }


def frontend_layer_seeds(
    root: pathlib.Path,
    layer: str,
    all_frontend_tests: set[str],
) -> tuple[set[str], set[str]]:
    """Returns `(js_source_seeds, extra_tests)` for one `--frontend <layer>` selector."""
    extra_tests: set[str] = set()
    if layer == "all":
        return set(), set(all_frontend_tests)
    if layer == "styles":
        for test_rel in FRONTEND_STYLE_TESTS:
            if test_rel in all_frontend_tests:
                extra_tests.add(test_rel)
        return set(), extra_tests
    if layer == "root":
        seeds: set[str] = set()
        if (root / "frontend" / "app.js").is_file():
            seeds.add("frontend/app.js")
        for test_rel in FRONTEND_INDEX_HTML_TESTS:
            if test_rel in all_frontend_tests:
                extra_tests.add(test_rel)
        return seeds, extra_tests

    layer_dir = root / "frontend" / layer
    if not layer_dir.is_dir():
        raise ValueError(f"Unknown frontend layer: {layer}")
    seeds = {
        path.relative_to(root).as_posix()
        for path in layer_dir.rglob("*.js")
        if path.is_file()
    }
    if layer == "stratomicon-ui":
        for test_rel in FRONTEND_STYLE_TESTS:
            if test_rel in all_frontend_tests:
                extra_tests.add(test_rel)
    return seeds, extra_tests


def discover_all_script_tests(root: pathlib.Path) -> list[str]:
    """Lists all `tests/scripts/test_*.py` relative paths once per resolution run."""
    scripts_test_dir = root / "tests" / "scripts"
    if not scripts_test_dir.is_dir():
        return []
    return sorted(
        path.relative_to(root).as_posix()
        for path in scripts_test_dir.glob("test_*.py")
        if path.is_file()
    )


def parse_svg_trigger_matrix(root: pathlib.Path) -> list[tuple[str, list[str]]]:
    """Parses `docs/codebase-map.md` Section 1.1 into `(svg_rel, trigger_prefixes)` entries."""
    map_path = root / "docs" / "codebase-map.md"
    if not map_path.is_file():
        return []
    text = map_path.read_text(encoding="utf-8", errors="replace")
    entries: list[tuple[str, list[str]]] = []
    in_section = False
    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if stripped.startswith(SVG_MATRIX_HEADING_PREFIX):
            in_section = True
            continue
        if in_section and stripped.startswith(("## ", "### ")):
            break
        if not in_section or not stripped.startswith("|"):
            continue
        svg_match = SVG_ROW_LINK_RE.search(stripped)
        if svg_match is None:
            continue
        svg_rel = svg_match.group(1)
        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        if len(cells) < 4:
            continue
        triggers = [token.strip() for token in BACKTICK_TOKEN_RE.findall(cells[-1]) if token.strip()]
        if triggers:
            entries.append((svg_rel, triggers))
    return entries


def match_triggered_svgs(root: pathlib.Path, changed_paths: list[str]) -> list[str]:
    """Returns sorted `docs/assets/*.svg` paths whose Section 1.1 triggers match `changed_paths`."""
    if not changed_paths:
        return []
    matched: set[str] = set()
    for svg_rel, triggers in parse_svg_trigger_matrix(root):
        for trigger in triggers:
            is_dir_trigger = trigger.endswith("/")
            dir_prefix = trigger if is_dir_trigger else f"{trigger}/"
            stripped_trigger = trigger.rstrip("/")
            for rel_path in changed_paths:
                if is_dir_trigger:
                    if rel_path.startswith(trigger) or rel_path == stripped_trigger:
                        matched.add(svg_rel)
                        break
                elif rel_path == trigger or rel_path.startswith(dir_prefix):
                    matched.add(svg_rel)
                    break
            if svg_rel in matched:
                break
    return sorted(matched)


def resolve_script_tests_for_path(
    root: pathlib.Path,
    rel_path: str,
    all_script_tests: list[str] | set[str] | None = None,
) -> tuple[set[str], set[str]]:
    """Maps a changed script or script test file to matching Python unittests and bash -n targets."""
    if all_script_tests is None:
        all_script_tests = discover_all_script_tests(root)
    script_tests: set[str] = set()
    shell_checks: set[str] = set()

    if rel_path.startswith("scripts/") and rel_path.endswith(".sh"):
        shell_checks.add(rel_path)

    if rel_path in {"scripts/wt.sh", "scripts/wt-title.py"}:
        script_tests.add("tests/scripts/test_wt.py")
    elif rel_path == "scripts/cargo-gc.py":
        script_tests.update({"tests/scripts/test_cargo_gc.py", "tests/scripts/test_wt.py"})
    elif rel_path in {
        "scripts/verify.sh",
        "scripts/_verify_helpers.py",
        "scripts/impact-scope.py",
        "scripts/node-test-reporter.mjs",
    }:
        script_tests.update(
            {
                "tests/scripts/test_verify.py",
                "tests/scripts/test_impact_scope.py",
                "tests/scripts/test_check_rules.py",
            }
        )
    elif rel_path == "scripts/_lib.py":
        script_tests.update(all_script_tests)
    elif rel_path == "scripts/_shell_common.sh":
        script_tests.update(
            {
                "tests/scripts/test_verify.py",
                "tests/scripts/test_wt.py",
                "tests/scripts/test_install_linux.py",
                "tests/scripts/test_plugin_sdk.py",
            }
        )
    elif rel_path == "scripts/bump-versions.py":
        script_tests.add("tests/scripts/test_bump_versions.py")
    elif rel_path == "scripts/check-rules.py" or (
        rel_path.startswith("scripts/rules/") and rel_path.endswith(".py")
    ):
        script_tests.add("tests/scripts/test_check_rules.py")
    elif rel_path == "scripts/sync-api-overview.py":
        script_tests.add("tests/scripts/test_check_rules.py")
    elif rel_path in {"scripts/sync-plugin-api.py", "scripts/build-plugin-sdk.sh"}:
        script_tests.add("tests/scripts/test_plugin_sdk.py")
    elif rel_path == "scripts/agent-orient.py":
        script_tests.add("tests/scripts/test_agent_orient.py")
    elif rel_path == "scripts/pack-plugin.sh":
        script_tests.update({"tests/scripts/test_check_rules.py", "tests/scripts/test_plugin_sdk.py"})
    elif rel_path == "scripts/build-plugin-wasm.sh":
        script_tests.update({"tests/scripts/test_check_rules.py", "tests/scripts/test_verify.py"})
    elif rel_path in {"scripts/build-linux.sh", "scripts/install-linux.sh"}:
        script_tests.add("tests/scripts/test_install_linux.py")
    elif rel_path == "tests/scripts/shell_helpers.py":
        script_tests.update(all_script_tests)
    elif rel_path.startswith("tests/scripts/test_") and rel_path.endswith(".py"):
        script_tests.add(rel_path)

    existing_tests = {test_rel for test_rel in script_tests if (root / test_rel).is_file()}
    existing_shells = {shell_rel for shell_rel in shell_checks if (root / shell_rel).is_file()}
    return existing_tests, existing_shells


def verify_frontend_test_coverage(
    repo_root: pathlib.Path,
    preloaded_js: dict[str, str] | None = None,
    specifiers_by_rel: dict[str, list[str]] | None = None,
) -> list[str]:
    """Verifies every `tests/frontend/*.test.mjs` is reachable via graph or explicit bindings."""
    rev_deps, fwd_deps, all_frontend_tests, prod_sources, helper_sources = (
        _build_js_import_graph_with_inventory(
            repo_root,
            preloaded_js=preloaded_js,
            specifiers_by_rel=specifiers_by_rel,
        )
    )
    errors: list[str] = []

    explicit_tests = (
        set(FRONTEND_STYLE_TESTS)
        | set(FRONTEND_INDEX_HTML_TESTS)
        | set(API_CONTRACT_JS_TESTS)
        | set(PLUGIN_API_CONTRACT_JS_TESTS)
    )
    for explicit_test in sorted(explicit_tests):
        if explicit_test not in all_frontend_tests:
            errors.append(
                f"scripts/impact-scope.py: explicit test binding '{explicit_test}' does not exist on disk"
            )

    reachable = js_tests_reaching(prod_sources | helper_sources, rev_deps, all_frontend_tests)
    reachable |= explicit_tests & all_frontend_tests

    for orphan in sorted(all_frontend_tests - reachable):
        if not fwd_deps.get(orphan):
            errors.append(
                f"scripts/impact-scope.py: frontend test '{orphan}' has no reachable JS import or explicit binding"
            )
    return errors


def resolve_impact_plan(
    root: pathlib.Path,
    mode: str,
    changed_paths: list[str],
    manual_crates: list[str],
    manual_frontends: list[str],
    manual_plugins: list[str],
    since_ref: str | None,
    staged_only: bool,
    from_git: bool,
    force_cross: bool = False,
) -> dict[str, object]:
    """Resolves the complete automated verification plan for the given inputs."""
    workspace_crates, dir_to_crate, reverse_deps, integration_mods = parse_cargo_workspace_dag(root)
    workspace_crate_set = set(workspace_crates)
    all_script_tests = discover_all_script_tests(root)
    inside_git: bool | None = True if from_git else None
    rev_js_deps: dict[str, set[str]] | None = None
    all_frontend_tests: set[str] | None = None

    def ensure_js_graph() -> tuple[dict[str, set[str]], set[str]]:
        nonlocal rev_js_deps, all_frontend_tests
        if rev_js_deps is None or all_frontend_tests is None:
            rev_js_deps, _fwd_js_deps, all_frontend_tests = build_js_import_graph(root)
        return rev_js_deps, all_frontend_tests

    direct_crates: set[str] = set()
    prod_changed_crates: set[str] = set()
    full_test_crates: set[str] = set()
    crate_test_filters: dict[str, set[str]] = defaultdict(set)
    platform_triggered = False
    pending_platform_rs_paths: list[str] = []
    pending_plugin_manifests: list[tuple[str, str]] = []
    rust_wasm = False

    js_source_seeds: set[str] = set()
    extra_js_tests: set[str] = set()
    run_tsc = False

    script_tests: set[str] = set()
    shell_check_files: set[str] = set()
    check_full_rules = False
    rule_paths: set[str] = set()
    reasons: list[str] = []

    def add_existing_crates(names: tuple[str, ...] | list[str], full_tests: bool = True) -> None:
        for name in names:
            if name in workspace_crate_set:
                direct_crates.add(name)
                if full_tests:
                    full_test_crates.add(name)

    def add_existing_js_tests(names: tuple[str, ...] | list[str] | set[str]) -> None:
        for name in names:
            if (all_frontend_tests is not None and name in all_frontend_tests) or (root / name).is_file():
                extra_js_tests.add(name)

    # 1. Process explicit manual overrides (--crate, --frontend, --plugin).
    for raw_crate in manual_crates:
        normalized = normalize_crate_name(raw_crate)
        if normalized == "pdf-wasm":
            rust_wasm = True
            rule_paths.add("plugins/core/app-pdf/wasm")
        else:
            direct_crates.add(normalized)
            full_test_crates.add(normalized)
            if mode == "merge":
                prod_changed_crates.add(normalized)
            rule_paths.add(f"crates/{normalized}")

    for layer in manual_frontends:
        _rev, frontend_tests = ensure_js_graph()
        seeds, layer_tests = frontend_layer_seeds(root, layer, frontend_tests)
        js_source_seeds.update(seeds)
        add_existing_js_tests(layer_tests)
        run_tsc = True
        if layer == "all":
            rule_paths.add("frontend")
        elif layer == "root":
            rule_paths.update({"frontend/app.js", "frontend/index.html"})
        else:
            rule_paths.add(f"frontend/{layer}")

    for plugin_id in manual_plugins:
        plugin_dir = root / "plugins" / "core" / plugin_id
        if not plugin_dir.is_dir():
            raise ValueError(f"Unknown Core plugin: {plugin_id}")
        js_source_seeds.update(plugin_js_seeds(root, plugin_id))
        run_tsc = True
        rule_paths.add(f"plugins/core/{plugin_id}")
        if plugin_id == "app-pdf" and (root / "plugins/core/app-pdf/wasm/Cargo.toml").is_file():
            rust_wasm = True
            rule_paths.add("plugins/core/app-pdf/wasm")

    # 2. Process changed file paths.
    for rel_path in changed_paths:
        if rel_path in ROOT_TOOLCHAIN_FILES:
            add_existing_crates(workspace_crates, full_tests=True)
            prod_changed_crates.update(workspace_crates)
            check_full_rules = True
            if rel_path == "Cargo.toml":
                reasons.append("Cargo.toml -> all workspace crates")
            continue

        if rel_path == "docs/contracts/api-contract.json":
            check_full_rules = True
            run_tsc = True
            add_existing_crates(API_CONTRACT_RUST_CRATES, full_tests=True)
            add_existing_js_tests(API_CONTRACT_JS_TESTS)
            rule_paths.add(rel_path)
            reasons.append("api-contract.json -> protocol/server/app + frontend contract tests")
            continue

        if rel_path in {
            "docs/contracts/plugin-api-contract.json",
            "docs/contracts/plugin-api-overview.md",
        } or rel_path.startswith("sdk/"):
            check_full_rules = True
            run_tsc = True
            add_existing_js_tests(PLUGIN_API_CONTRACT_JS_TESTS)
            if (root / "tests/scripts/test_plugin_sdk.py").is_file():
                script_tests.add("tests/scripts/test_plugin_sdk.py")
            if rel_path.startswith("sdk/plugin-test-host/") and rel_path.endswith(".mjs"):
                js_source_seeds.add(rel_path)
            rule_paths.add(rel_path)
            sdk_reason = "plugin-api-contract / sdk -> plugin_dev_sdk.test.mjs + test_plugin_sdk.py"
            if sdk_reason not in reasons:
                reasons.append(sdk_reason)
            continue

        if rel_path.startswith("platforms/android/"):
            add_existing_crates(("stratomicon-app",), full_tests=True)
            platform_triggered = True
            rule_paths.add(rel_path)
            continue

        if rel_path.startswith("crates/"):
            parts = rel_path.split("/")
            if len(parts) >= 3:
                crate_dir = f"crates/{parts[1]}"
                crate_name = dir_to_crate.get(crate_dir, parts[1])
                if crate_name in workspace_crate_set:
                    direct_crates.add(crate_name)
                    rule_paths.add(rel_path)
                    sub_path = "/".join(parts[2:])
                    is_integration_mod = (
                        len(parts) == 4
                        and parts[2] == "tests"
                        and parts[3].endswith(".rs")
                        and parts[3][:-3] in integration_mods.get(crate_name, set())
                    )
                    is_test_only = (
                        sub_path.startswith("tests/")
                        or sub_path.endswith("_tests.rs")
                        or sub_path.endswith("/tests.rs")
                    )
                    if is_test_only:
                        if is_integration_mod and mode == "task":
                            crate_test_filters[crate_name].add(f"{parts[3][:-3]}::")
                        else:
                            full_test_crates.add(crate_name)
                    else:
                        prod_changed_crates.add(crate_name)
                        full_test_crates.add(crate_name)
                    if not platform_triggered:
                        if _is_platform_sensitive_path_or_disk(root, rel_path):
                            platform_triggered = True
                        elif from_git and rel_path.endswith(".rs"):
                            pending_platform_rs_paths.append(rel_path)
            continue

        if rel_path.startswith("plugins/core/app-pdf/wasm/"):
            rust_wasm = True
            add_existing_crates(("stratomicon-plugin",), full_tests=False)
            if mode == "task":
                crate_test_filters["stratomicon-plugin"].add("wasm_runtime::")
            else:
                full_test_crates.add("stratomicon-plugin")
            add_existing_js_tests(("tests/frontend/app_pdf.test.mjs",))
            rule_paths.add(rel_path)
            continue

        if rel_path.startswith("plugins/core/"):
            parts = rel_path.split("/")
            if len(parts) >= 4:
                plugin_id = parts[2]
                sub_path = "/".join(parts[3:])
                rule_paths.add(rel_path)
                if sub_path == "plugin.nom":
                    js_source_seeds.update(plugin_js_seeds(root, plugin_id))
                    run_tsc = True
                    pending_plugin_manifests.append((rel_path, plugin_id))
                elif sub_path.startswith(("rulesets/", "assets/starter/", "views/")):
                    js_source_seeds.update(plugin_js_seeds(root, plugin_id))
                    add_existing_crates(CORE_PLUGIN_MANIFEST_RUST_CRATES, full_tests=True)
                    run_tsc = True
                    reasons.append(f"{rel_path} -> plugin/core/server/app + {plugin_id} JS")
                elif sub_path.endswith(".js"):
                    js_source_seeds.add(rel_path)
                    run_tsc = True
                elif sub_path.endswith(".css"):
                    js_source_seeds.update(plugin_js_seeds(root, plugin_id))
                    add_existing_js_tests(FRONTEND_STYLE_TESTS)
                else:
                    js_source_seeds.update(plugin_js_seeds(root, plugin_id))
            continue

        if rel_path.startswith("plugins/examples/"):
            rule_paths.add(rel_path)
            _rev, frontend_tests = ensure_js_graph()
            example_tests = [
                test_rel
                for test_rel in sorted(frontend_tests)
                if test_rel.startswith("tests/frontend/plugin_iframe_sandbox")
                or test_rel
                in {
                    "tests/frontend/declarative_views.test.mjs",
                    "tests/frontend/sandbox_modules_and_nom_parity.test.mjs",
                }
            ]
            add_existing_js_tests(example_tests)
            continue

        if rel_path in {"jsconfig.json", "jsconfig.strict.json"}:
            run_tsc = True
            rule_paths.add(rel_path)
            continue

        if rel_path.startswith("types/frontend/"):
            run_tsc = True
            rule_paths.add(rel_path)
            if rel_path.endswith(".d.ts"):
                add_existing_js_tests(PLUGIN_API_CONTRACT_JS_TESTS)
                if (root / "tests/scripts/test_plugin_sdk.py").is_file():
                    script_tests.add("tests/scripts/test_plugin_sdk.py")
                if mode == "merge":
                    check_full_rules = True
            if rel_path == "types/frontend/runtime_transport.d.ts":
                add_existing_js_tests(API_CONTRACT_JS_TESTS)
            continue

        if rel_path == "frontend/index.html":
            add_existing_js_tests(FRONTEND_INDEX_HTML_TESTS)
            rule_paths.add(rel_path)
            continue

        if rel_path.startswith("frontend/") and rel_path.endswith(".css"):
            add_existing_js_tests(FRONTEND_STYLE_TESTS)
            rule_paths.add(rel_path)
            continue

        if rel_path.startswith("frontend/") and rel_path.endswith(".js"):
            js_source_seeds.add(rel_path)
            run_tsc = True
            rule_paths.add(rel_path)
            continue

        if rel_path.startswith("tests/frontend/helpers/"):
            js_source_seeds.add(rel_path)
            rule_paths.add(rel_path)
            continue

        if rel_path.startswith("tests/frontend/") and rel_path.endswith(".test.mjs"):
            add_existing_js_tests((rel_path,))
            rule_paths.add(rel_path)
            continue

        if rel_path.startswith(("scripts/", "tests/scripts/")):
            matched_tests, matched_shells = resolve_script_tests_for_path(
                root, rel_path, all_script_tests=all_script_tests
            )
            script_tests.update(matched_tests)
            shell_check_files.update(matched_shells)
            rule_paths.add(rel_path)
            if rel_path in {
                "scripts/check-rules.py",
                "scripts/_lib.py",
                "scripts/_verify_helpers.py",
                "scripts/_shell_common.sh",
                "scripts/sync-api-overview.py",
                "scripts/sync-plugin-api.py",
                "scripts/pack-plugin.sh",
                "scripts/build-plugin-wasm.sh",
            } or (rel_path.startswith("scripts/rules/") and rel_path.endswith(".py")):
                check_full_rules = True
            continue

        if rel_path == "docs/specs/strat-plugin-spec.md":
            check_full_rules = True
            rule_paths.add(rel_path)
            add_existing_crates(("stratomicon-core",), full_tests=(mode != "task"))
            if mode == "task" and "stratomicon-core" in workspace_crate_set:
                crate_test_filters["stratomicon-core"].add("api_plugins::")
            reasons.append("strat-plugin-spec.md -> stratomicon-core (Appendix B.4 manifest ruleset)")
            continue

        if rel_path.startswith("docs/") or rel_path in FULL_RULES_FILES:
            check_full_rules = True
            rule_paths.add(rel_path)
            if rel_path == ".github/workflows/ci.yml" and (root / "tests/scripts/test_verify.py").is_file():
                script_tests.add("tests/scripts/test_verify.py")
            continue

        if rel_path.startswith(".agents/"):
            rule_paths.add(rel_path)
            continue

        rule_paths.add(rel_path)

    # 2b. Batch git-diff checks for changed Core plugin manifests and remaining `.rs` files.
    if pending_plugin_manifests:
        manifest_diff_map: dict[str, list[str]] = {}
        if from_git:
            manifest_diff_text = git_diff_text_for_files(
                root,
                [item[0] for item in pending_plugin_manifests],
                since_ref,
                staged_only,
                inside_git=inside_git,
            )
            if manifest_diff_text:
                manifest_diff_map = _split_batched_diff_changed_lines(manifest_diff_text)
        for rel_path, plugin_id in pending_plugin_manifests:
            if is_plugin_manifest_version_only_diff(
                root,
                rel_path,
                since_ref,
                staged_only,
                from_git,
                inside_git=inside_git,
                precomputed_changed_lines=manifest_diff_map.get(rel_path, []),
            ):
                add_existing_crates(("stratomicon-plugin",), full_tests=(mode != "task"))
                if mode == "task":
                    crate_test_filters["stratomicon-plugin"].update(
                        {"plugin_system::", "plugin_packaging::"}
                    )
                reasons.append(f"{rel_path} (version-only bump) -> stratomicon-plugin + {plugin_id} JS")
            else:
                add_existing_crates(CORE_PLUGIN_MANIFEST_RUST_CRATES, full_tests=True)
                reasons.append(f"{rel_path} -> plugin/core/server/app + {plugin_id} JS")

    if not platform_triggered and from_git and pending_platform_rs_paths:
        diff_text = git_diff_text_for_files(
            root,
            pending_platform_rs_paths,
            since_ref,
            staged_only,
            inside_git=inside_git,
        )
        if diff_text and PLATFORM_CFG_RE.search(diff_text):
            platform_triggered = True

    # 3. Expand Rust reverse-DAG for crates with production changes.
    transitive_crates = compute_reverse_closure(prod_changed_crates, reverse_deps)
    all_rust_crates = sorted(direct_crates | transitive_crates)
    full_test_crates.update(transitive_crates)

    resolved_filters: dict[str, list[str]] = {}
    if mode == "task":
        for crate_name in all_rust_crates:
            if crate_name not in full_test_crates and crate_test_filters.get(crate_name):
                resolved_filters[crate_name] = sorted(crate_test_filters[crate_name])

    no_default_features_crates: list[str] = []
    if "stratomicon-plugin" in all_rust_crates:
        no_default_features_crates.append("stratomicon-plugin")
    if mode == "merge" and "stratomicon-app" in all_rust_crates:
        no_default_features_crates.append("stratomicon-app")

    rustdoc_crates = list(all_rust_crates) if mode == "merge" else []
    cross_clippy_crates = list(all_rust_crates) if (platform_triggered or force_cross) else []

    # 4. Expand JS reverse-import graph only when JS source seeds are present.
    if js_source_seeds:
        rev_deps, frontend_tests = ensure_js_graph()
        resolved_js_tests = sorted(
            js_tests_reaching(js_source_seeds, rev_deps, frontend_tests) | extra_js_tests
        )
    else:
        resolved_js_tests = sorted(extra_js_tests)

    existing_rule_paths = sorted(
        path for path in rule_paths if (root / path).exists()
    )
    triggered_svgs = match_triggered_svgs(root, changed_paths)

    return {
        "changed_paths": changed_paths,
        "check_full_rules": check_full_rules,
        "cross_clippy_crates": cross_clippy_crates,
        "direct_crates": sorted(direct_crates),
        "js_tests": resolved_js_tests,
        "mode": mode,
        "no_default_features_crates": no_default_features_crates,
        "reasons": reasons,
        "rule_paths": existing_rule_paths,
        "run_tsc": run_tsc,
        "rust_crates": all_rust_crates,
        "rust_test_filters": resolved_filters,
        "rust_wasm": rust_wasm,
        "rustdoc_crates": rustdoc_crates,
        "script_tests": sorted(script_tests),
        "shell_check_files": sorted(shell_check_files),
        "transitive_crates": sorted(transitive_crates - direct_crates),
        "triggered_svgs": triggered_svgs,
    }


def emit_shell_records(plan: dict[str, object]) -> None:
    """Emits tab-delimited KEY<TAB>VALUE records safe for `IFS=$'\\t' read` in Bash."""
    print(f"MODE\t{plan['mode']}")
    print(f"CHECK_FULL_RULES\t{'true' if plan['check_full_rules'] else 'false'}")
    print(f"RUN_TSC\t{'true' if plan['run_tsc'] else 'false'}")
    print(f"RUST_WASM\t{'true' if plan['rust_wasm'] else 'false'}")
    list_fields = (
        ("CHANGED_PATH", "changed_paths"),
        ("RUST_CRATE", "rust_crates"),
        ("DIRECT_CRATE", "direct_crates"),
        ("TRANSITIVE_CRATE", "transitive_crates"),
        ("RUSTDOC_CRATE", "rustdoc_crates"),
        ("NO_DEFAULT_CRATE", "no_default_features_crates"),
        ("CROSS_CLIPPY_CRATE", "cross_clippy_crates"),
        ("JS_TEST", "js_tests"),
        ("SCRIPT_TEST", "script_tests"),
        ("SHELL_CHECK", "shell_check_files"),
        ("RULE_PATH", "rule_paths"),
        ("TRIGGERED_SVG", "triggered_svgs"),
        ("REASON", "reasons"),
    )
    for tag, key in list_fields:
        for item in plan[key]:  # type: ignore[index]
            print(f"{tag}\t{item}")
    filters = plan["rust_test_filters"]
    if isinstance(filters, dict):
        for crate_name, mod_filters in sorted(filters.items()):
            for mod_filter in mod_filters:
                print(f"RUST_TEST_FILTER\t{crate_name}\t{mod_filter}")


def format_inner_loop_commands(plan: dict[str, object]) -> list[str]:
    """Builds exact copy-pasteable minimal inner-loop verification commands for `plan`."""
    commands: list[str] = []
    if plan["check_full_rules"]:
        commands.append("python3 -B scripts/check-rules.py")
    elif plan["rule_paths"]:
        rule_paths = list(plan["rule_paths"])  # type: ignore[arg-type]
        if len(rule_paths) <= 25:
            quoted_paths = " ".join(shlex.quote(path) for path in rule_paths)
            commands.append(f"python3 -B scripts/check-rules.py --paths {quoted_paths}")
        else:
            commands.append("python3 -B scripts/check-rules.py")

    if plan["run_tsc"]:
        commands.append("tsc --noEmit -p jsconfig.json && tsc --noEmit -p jsconfig.strict.json")

    js_tests = list(plan["js_tests"])  # type: ignore[arg-type]
    if js_tests:
        quoted_tests = " ".join(shlex.quote(item) for item in js_tests)
        commands.append(
            f"timeout 60 node --test --test-force-exit --test-timeout=30000 {quoted_tests}"
        )

    script_tests = list(plan["script_tests"])  # type: ignore[arg-type]
    if script_tests:
        quoted_script_tests = " ".join(shlex.quote(item) for item in script_tests)
        commands.append(f"python3 -B -m unittest {quoted_script_tests}")

    shell_files = list(plan["shell_check_files"])  # type: ignore[arg-type]
    if shell_files:
        quoted_shells = " ".join(shlex.quote(item) for item in shell_files)
        commands.append(f"bash -n {quoted_shells}")

    rust_crates = list(plan["rust_crates"])  # type: ignore[arg-type]
    rust_filters = plan["rust_test_filters"]
    filtered_crates = set(rust_filters.keys()) if isinstance(rust_filters, dict) else set()
    if isinstance(rust_filters, dict):
        for crate_name, mod_filters in sorted(rust_filters.items()):
            for mod_filter in mod_filters:
                commands.append(
                    f"cargo test -q -p {shlex.quote(crate_name)} --test integration {shlex.quote(mod_filter)}"
                )
    unfiltered_crates = [crate for crate in rust_crates if crate not in filtered_crates]
    if unfiltered_crates:
        pkg_flags = " ".join(f"-p {shlex.quote(crate)}" for crate in unfiltered_crates)
        commands.append(f"cargo test -q {pkg_flags}")

    if plan["rust_wasm"]:
        commands.append("cargo test -q --manifest-path plugins/core/app-pdf/wasm/Cargo.toml")

    no_default_crates = list(plan["no_default_features_crates"])  # type: ignore[arg-type]
    if no_default_crates:
        pkg_flags = " ".join(f"-p {shlex.quote(crate)}" for crate in no_default_crates)
        commands.append(f"cargo check --no-default-features {pkg_flags}")

    cross_crates = list(plan["cross_clippy_crates"])  # type: ignore[arg-type]
    if cross_crates:
        pkg_flags = " ".join(f"-p {shlex.quote(crate)}" for crate in cross_crates)
        commands.append(f"cargo clippy {pkg_flags} --all-targets -- -D warnings")

    return commands


def emit_commands(plan: dict[str, object]) -> None:
    """Prints minimal inner-loop commands one per line."""
    commands = format_inner_loop_commands(plan)
    if not commands:
        print("# No verification commands required for this scope.")
        return
    for command in commands:
        print(command)


def emit_human_summary(plan: dict[str, object]) -> None:
    """Prints a concise human-readable scope explanation."""
    print(f"Impact scope (mode={plan['mode']}, changed={len(plan['changed_paths'])} path(s)):")  # type: ignore[arg-type]
    if plan["rust_crates"]:
        extra = ""
        if plan["transitive_crates"]:
            extra = f" (transitive: {', '.join(plan['transitive_crates'])})"  # type: ignore[arg-type]
        print(f"  rust-crates:  {' '.join(plan['rust_crates'])}{extra}")  # type: ignore[arg-type]
    if plan["rust_test_filters"]:
        parts = [
            f"{crate}[{','.join(mods)}]"
            for crate, mods in sorted(plan["rust_test_filters"].items())  # type: ignore[union-attr]
        ]
        print(f"  rust-filters: {' '.join(parts)}")
    if plan["rustdoc_crates"]:
        print(f"  rustdoc:      {' '.join(plan['rustdoc_crates'])}")  # type: ignore[arg-type]
    if plan["cross_clippy_crates"]:
        print(f"  cross-clippy: {' '.join(plan['cross_clippy_crates'])}")  # type: ignore[arg-type]
    if plan["rust_wasm"]:
        print("  pdf-wasm:     enabled")
    if plan["run_tsc"]:
        print("  tsc:          enabled (standard + strict)")
    if plan["js_tests"]:
        js_tests = list(plan["js_tests"])  # type: ignore[arg-type]
        shown = [posixpath.basename(item) for item in js_tests[:12]]
        overflow = f", ... (+{len(js_tests) - 12} more)" if len(js_tests) > 12 else ""
        print(f"  js-tests:     {len(js_tests)} file(s) ({', '.join(shown)}{overflow})")
    if plan["script_tests"]:
        print(f"  script-tests: {' '.join(plan['script_tests'])}")  # type: ignore[arg-type]
    if plan["shell_check_files"]:
        print(f"  shell-syntax: {' '.join(plan['shell_check_files'])}")  # type: ignore[arg-type]
    if plan.get("triggered_svgs"):
        print(f"  svgs:         {', '.join(plan['triggered_svgs'])}")  # type: ignore[arg-type]
    if plan["check_full_rules"]:
        print("  rules:        full")
    elif plan["rule_paths"]:
        print(f"  rules:        scoped ({len(plan['rule_paths'])} path(s))")  # type: ignore[arg-type]
    for reason in plan["reasons"]:  # type: ignore[attr-defined]
        print(f"  note:         {reason}")


def build_arg_parser() -> argparse.ArgumentParser:
    """Builds CLI argument parser for scripts/impact-scope.py."""
    parser = argparse.ArgumentParser(
        description="Compute deterministic Stratomicon verification clusters from changed paths."
    )
    parser.add_argument("--root", default=str(DEFAULT_ROOT), help="Repository root directory.")
    parser.add_argument(
        "--mode",
        choices=("task", "merge"),
        default="task",
        help="Verification depth mode (task=fast inner loop, merge=pre-commit merge cluster).",
    )
    parser.add_argument(
        "--changed",
        action="store_true",
        help="Include Git working-tree changes even when explicit --crate/--frontend/--plugin flags are set.",
    )
    parser.add_argument(
        "--cross",
        action="store_true",
        help="Require cross-target Clippy for all impacted Rust crates.",
    )
    parser.add_argument(
        "--since",
        default=None,
        help="Include committed changes in <ref>...HEAD alongside working-tree edits.",
    )
    parser.add_argument(
        "--staged",
        action="store_true",
        help="Inspect only staged Git changes (plus --since if provided).",
    )
    parser.add_argument(
        "--paths",
        nargs="*",
        default=None,
        help="Explicit relative paths instead of querying Git.",
    )
    parser.add_argument(
        "--crate",
        action="append",
        default=[],
        help="Explicit Rust crate to include (repeatable).",
    )
    parser.add_argument(
        "--frontend",
        action="append",
        default=[],
        help="Explicit frontend layer to include (repeatable).",
    )
    parser.add_argument(
        "--plugin",
        action="append",
        default=[],
        help="Explicit Core plugin ID to include (repeatable).",
    )
    parser.add_argument(
        "--format",
        choices=("summary", "json", "shell", "commands"),
        default="summary",
        help="Output format.",
    )
    parser.add_argument(
        "--verify-coverage",
        action="store_true",
        help="Verify every tests/frontend/*.test.mjs file is reachable with zero stale bindings.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    """Entry point for scripts/impact-scope.py."""
    configure_utf8_stdio()

    parser = build_arg_parser()
    args = parser.parse_args(argv)
    root = pathlib.Path(args.root).resolve()

    if args.verify_coverage:
        errors = verify_frontend_test_coverage(root)
        if errors:
            for item in errors:
                print(f"[error] {item}", file=sys.stderr)
            return 1
        print("Impact scope coverage verified: all frontend tests are reachable.")
        return 0

    from_git = False
    if args.paths is not None:
        normalized_paths: set[str] = set()
        for item in args.paths:
            cleaned = item.strip().replace("\\", "/")
            while cleaned.startswith("./"):
                cleaned = cleaned[2:]
            cleaned = cleaned.lstrip("/").rstrip("/")
            if cleaned:
                normalized_paths.add(cleaned)
        changed_paths = sorted(normalized_paths)
    elif args.crate or args.frontend or args.plugin:
        if args.changed or args.since or args.staged:
            from_git = True
            try:
                changed_paths = collect_git_changed_paths(root, args.since, args.staged)
            except (ValueError, RuntimeError) as error:
                print(str(error), file=sys.stderr)
                return 2
        else:
            changed_paths = []
    else:
        from_git = True
        try:
            changed_paths = collect_git_changed_paths(root, args.since, args.staged)
        except (ValueError, RuntimeError) as error:
            print(str(error), file=sys.stderr)
            return 2

    try:
        plan = resolve_impact_plan(
            root=root,
            mode=args.mode,
            changed_paths=changed_paths,
            manual_crates=args.crate,
            manual_frontends=args.frontend,
            manual_plugins=args.plugin,
            since_ref=args.since,
            staged_only=args.staged,
            from_git=from_git,
            force_cross=args.cross,
        )
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2

    if args.format == "json":
        print(json.dumps(plan, indent=2, sort_keys=True))
    elif args.format == "shell":
        emit_shell_records(plan)
    elif args.format == "commands":
        emit_commands(plan)
    else:
        emit_human_summary(plan)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
