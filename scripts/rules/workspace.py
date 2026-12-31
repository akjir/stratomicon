# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Workspace traversal, text caching, file/SPDX/script hygiene, cycle detection, and workspace config checks."""

from __future__ import annotations

import ast
import json
import os
import pathlib
import re
import sys
import tomllib

sys.dont_write_bytecode = True

ROOT = pathlib.Path(__file__).resolve().parent.parent.parent
SKIP_DIRS = {".git", "target", "node_modules", ".cargo", "gen", "build", "dist", "__pycache__"}
TEXT_EXTENSIONS = {
    ".rs",
    ".js",
    ".mjs",
    ".css",
    ".html",
    ".md",
    ".nom",
    ".sh",
    ".py",
    ".toml",
    ".json",
    ".ts",
    ".kt",
    ".svg",
    ".code-workspace",
    ".yml",
    ".yaml",
}
SPDX_SLASH_HEADER = "// SPDX-License-Identifier: GPL-3.0-or-later\n// Copyright (C) 2026 Stefan Stark\n"
SPDX_HASH_HEADER = "# SPDX-License-Identifier: GPL-3.0-or-later\n# Copyright (C) 2026 Stefan Stark\n"
SLASH_HEADER_EXTENSIONS = {".rs", ".js", ".mjs", ".ts", ".kt"}
HASH_HEADER_EXTENSIONS = {".sh", ".py"}
MAX_AGENTS_MD_BYTES = 24_000
ADVISORY_PROD_LINE_LIMIT = 900
CODE_WORKSPACE_FILENAME = "stratomicon.code-workspace"
VERSION_MATRIX_TRIGGER_PATHS = frozenset(
    {
        "Cargo.toml",
        "README.md",
        "crates/stratomicon-app/build.rs",
        "crates/stratomicon-app/tauri.conf.json",
        "docs/codebase-map.md",
        "frontend/index.html",
        "frontend/views/vault.js",
        "plugins/core/app-pdf/wasm/src/abi.rs",
    }
)

JS_URL_PATHNAME_RE = re.compile(r"\bnew\s+URL\s*\([^)]*import\.meta\.url[^)]*\)\.pathname\b")
SH_BARE_PYTHON3_RE = re.compile(r"(?m)^\s*python3\s+")
SH_RUST_VERSION_OR_TARGET_RE = re.compile(
    r"\b(?:rustup\s+target\s+list\s+--installed|rustc\s+--version)\b"
)
_SUBPROCESS_ATTR_METHODS = frozenset({"run", "Popen", "call", "check_call", "check_output"})
_PY_SIMPLE_READ_TEXT_RE = re.compile(
    r"""\.read_text\(\s*encoding\s*=\s*["']utf-8["'](?:\s*,\s*errors\s*=\s*(?:["'][^"']+["']|[A-Za-z_][A-Za-z0-9_]*))?\s*\)"""
)
_WORKSPACE_REL_CACHE: dict[pathlib.Path, str] = {}


def load_text(
    path: pathlib.Path,
    text_cache: dict[pathlib.Path, str] | None = None,
    errors_mode: str = "strict",
) -> str:
    """Reads UTF-8 text for `path`, reusing and populating `text_cache` when provided."""
    if text_cache is not None and path in text_cache:
        return text_cache[path]
    if errors_mode == "strict":
        text = path.read_text(encoding="utf-8")
        if text_cache is not None:
            text_cache[path] = text
        return text
    return path.read_text(encoding="utf-8", errors=errors_mode)


def _build_rel_lookup(
    files: list[pathlib.Path],
    root: pathlib.Path = ROOT,
) -> dict[pathlib.Path, str]:
    """Maps file paths to workspace-relative POSIX strings via fast prefix slicing."""
    root_posix = root.as_posix().rstrip("/") + "/"
    prefix_len = len(root_posix)
    use_ws_cache = root is ROOT
    lookup: dict[pathlib.Path, str] = {}
    for path in files:
        if use_ws_cache:
            cached = _WORKSPACE_REL_CACHE.get(path)
            if cached is not None:
                lookup[path] = cached
                continue
        posix = path.as_posix()
        if posix.startswith(root_posix):
            lookup[path] = posix[prefix_len:]
        else:
            lookup[path] = path.relative_to(root).as_posix()
    return lookup


def _resolve_rel_path(
    path: pathlib.Path,
    root: pathlib.Path,
    rel_map: dict[pathlib.Path, str] | None = None,
    root_posix: str | None = None,
) -> str:
    """Returns the workspace-relative POSIX path for `path` without calling Path.relative_to()."""
    if rel_map is not None:
        cached = rel_map.get(path)
        if cached is not None:
            return cached
    if root is ROOT:
        cached = _WORKSPACE_REL_CACHE.get(path)
        if cached is not None:
            return cached
    prefix = root_posix if root_posix is not None else root.as_posix().rstrip("/") + "/"
    posix = path.as_posix()
    if posix.startswith(prefix):
        return posix[len(prefix) :]
    return path.relative_to(root).as_posix()


def filter_workspace_files(
    files: list[pathlib.Path],
    raw_paths: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> list[pathlib.Path]:
    """Filters workspace files to those matching any relative file or directory prefix in `raw_paths`."""
    prefixes: list[str] = []
    for raw in raw_paths:
        normalized = raw.replace("\\", "/").strip()
        while normalized.startswith("./"):
            normalized = normalized[2:]
        normalized = normalized.lstrip("/").rstrip("/")
        if normalized:
            prefixes.append(normalized)
    if not prefixes:
        return files
    root_posix = root.as_posix().rstrip("/") + "/"
    matched: list[pathlib.Path] = []
    for path in files:
        rel = _resolve_rel_path(path, root, rel_map, root_posix)
        if any(rel == prefix or rel.startswith(f"{prefix}/") for prefix in prefixes):
            matched.append(path)
    return matched


def iter_workspace_files() -> list[pathlib.Path]:
    """Collects sorted regular workspace files while skipping build and VCS trees."""
    collected: list[tuple[str, pathlib.Path]] = []
    stack: list[tuple[str, str]] = [(str(ROOT), "")]
    while stack:
        current_dir, rel_prefix = stack.pop()
        with os.scandir(current_dir) as entries:
            for entry in entries:
                if entry.is_symlink():
                    continue
                name = entry.name
                if entry.is_dir(follow_symlinks=False):
                    if name not in SKIP_DIRS:
                        stack.append((entry.path, f"{rel_prefix}{name}/"))
                elif entry.is_file(follow_symlinks=False):
                    collected.append((f"{rel_prefix}{name}", pathlib.Path(entry.path)))
    collected.sort(key=lambda item: item[1])
    files: list[pathlib.Path] = []
    _WORKSPACE_REL_CACHE.clear()
    for rel, path in collected:
        files.append(path)
        _WORKSPACE_REL_CACHE[path] = rel
    return files


def is_plugin_vendor_path(rel: str) -> bool:
    """Returns true when `rel` lies inside `plugins/{core,examples}/<id>/vendor/`."""
    parts = rel.split("/")
    return (
        len(parts) >= 5
        and parts[0] == "plugins"
        and parts[1] in {"core", "examples"}
        and bool(parts[2])
        and parts[3] == "vendor"
    )


def is_safe_vendor_relative_path(raw_path: object) -> bool:
    """Returns true when `raw_path` is a clean forward-slash relative path inside `vendor/`."""
    if not isinstance(raw_path, str) or not raw_path or raw_path.strip() != raw_path:
        return False
    if raw_path.startswith(("/", "\\")) or raw_path.endswith(("/", "\\")) or "\\" in raw_path:
        return False
    segments = raw_path.split("/")
    return all(seg and seg not in {".", ".."} and not seg.startswith(".") for seg in segments)


def extract_brace_block(text: str, marker: str) -> str:
    """Extracts the balanced `{ ... }` block immediately following `marker`."""
    marker_pos = text.find(marker)
    if marker_pos < 0:
        return ""
    brace_start = text.find("{", marker_pos)
    if brace_start < 0:
        return ""
    depth = 0
    for idx in range(brace_start, len(text)):
        ch = text[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[brace_start : idx + 1]
    return ""


def load_toml_table(
    path: pathlib.Path,
    errors: list[str],
    root: pathlib.Path,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> dict[str, object] | None:
    """Loads a TOML file and appends an error on read or syntax failure."""
    relative_path = path.relative_to(root).as_posix()
    try:
        parsed = tomllib.loads(load_text(path, text_cache))
    except (OSError, tomllib.TOMLDecodeError) as error:
        errors.append(f"{relative_path}: invalid TOML ({error})")
        return None
    if not isinstance(parsed, dict):
        errors.append(f"{relative_path}: expected top-level TOML table")
        return None
    return parsed


def find_cycles(
    graph: dict[pathlib.Path, list[pathlib.Path]],
    errors: list[str],
    label: str,
    rel_map: dict[pathlib.Path, str] | None = None,
    code: str | None = None,
    fix: str | None = None,
) -> None:
    """Detects circular dependencies via iterative three-color DFS."""
    state: dict[pathlib.Path, int] = {}
    reported: set[tuple[str, ...]] = set()
    root_posix = ROOT.as_posix().rstrip("/") + "/"
    prefix = f"[{code}] " if code else ""
    suffix = f". Fix: {fix}" if fix else ""
    for start in sorted(graph.keys()):
        if state.get(start, 0) != 0:
            continue
        path_stack: list[pathlib.Path] = [start]
        iter_stack: list[int] = [0]
        state[start] = 1
        while path_stack:
            node = path_stack[-1]
            neighbors = graph.get(node, [])
            index = iter_stack[-1]
            if index < len(neighbors):
                iter_stack[-1] = index + 1
                nxt = neighbors[index]
                nxt_state = state.get(nxt, 0)
                if nxt_state == 1:
                    cycle_start = path_stack.index(nxt)
                    cycle = tuple(
                        _resolve_rel_path(p, ROOT, rel_map, root_posix)
                        for p in path_stack[cycle_start:] + [nxt]
                    )
                    if cycle not in reported:
                        reported.add(cycle)
                        errors.append(
                            f"{prefix}{label} circular import: {' -> '.join(cycle)}{suffix}"
                        )
                elif nxt_state == 0:
                    state[nxt] = 1
                    path_stack.append(nxt)
                    iter_stack.append(0)
            else:
                state[node] = 2
                path_stack.pop()
                iter_stack.pop()


def check_file_hygiene(
    files: list[pathlib.Path],
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces LF line endings, trailing EOF newline, and zero trailing whitespace."""
    root_posix = ROOT.as_posix().rstrip("/") + "/"
    for path in files:
        if path.suffix not in TEXT_EXTENSIONS:
            continue
        rel = _resolve_rel_path(path, ROOT, rel_map, root_posix)
        if is_plugin_vendor_path(rel):
            continue
        raw = path.read_bytes()
        if not raw:
            if text_cache is not None:
                text_cache[path] = ""
            continue
        has_cr = b"\r" in raw
        if has_cr and b"\r\n" in raw:
            errors.append(
                f"{rel}: [HYGIENE-EOL] contains CRLF line endings. "
                "Fix: convert line endings to LF (\\n)"
            )
        if raw[-1] != 10:
            errors.append(
                f"{rel}: [HYGIENE-EOL] missing trailing EOF newline. "
                "Fix: append a single trailing LF newline"
            )
        try:
            text = raw.decode("utf-8")
            if text_cache is not None:
                text_cache[path] = text
        except UnicodeDecodeError:
            text = raw.decode("utf-8", errors="replace")
        has_trailing_ws = (
            b" \n" in raw
            or (b"\t" in raw and b"\t\n" in raw)
            or (has_cr and (b" \r" in raw or (b"\t" in raw and b"\t\r" in raw)))
            or raw[-1] in (32, 9)
        )
        if has_trailing_ws:
            for line_no, line in enumerate(text.splitlines(), 1):
                if line.endswith((" ", "\t")):
                    errors.append(
                        f"{rel}:{line_no}: [HYGIENE-EOL] trailing whitespace. "
                        "Fix: strip trailing spaces/tabs"
                    )


def check_license_headers(
    files: list[pathlib.Path],
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces the 2-line SPDX GPL-3.0-or-later header on source and script files."""
    root_posix = ROOT.as_posix().rstrip("/") + "/"
    slash_prefix = SPDX_SLASH_HEADER + "\n"
    hash_prefix = SPDX_HASH_HEADER + "\n"
    for path in files:
        suffix = path.suffix
        if suffix not in SLASH_HEADER_EXTENSIONS and suffix not in HASH_HEADER_EXTENSIONS:
            continue
        rel = _resolve_rel_path(path, ROOT, rel_map, root_posix)
        if is_plugin_vendor_path(rel):
            continue
        text = load_text(path, text_cache)
        if suffix in SLASH_HEADER_EXTENSIONS:
            valid = text.startswith(slash_prefix)
        elif text.startswith("#!"):
            first_newline = text.find("\n")
            remainder = text[first_newline + 1 :] if first_newline >= 0 else ""
            valid = remainder.startswith(hash_prefix)
        else:
            valid = text.startswith(hash_prefix)
        if not valid:
            comment = "//" if suffix in SLASH_HEADER_EXTENSIONS else "#"
            errors.append(
                f"{rel}: [HYGIENE-SPDX] missing or invalid SPDX GPL-3.0-or-later license header "
                f"(P-LICENSE-HEADER). Fix: prepend '{comment} SPDX-License-Identifier: GPL-3.0-or-later' "
                f"and '{comment} Copyright (C) 2026 Stefan Stark' plus one blank line"
            )


def check_agents_budget(errors: list[str]) -> None:
    """Verifies AGENTS.md remains strictly below the 24,000-byte rule budget."""
    agents_path = ROOT / "AGENTS.md"
    if not agents_path.exists():
        errors.append("AGENTS.md: missing root agent rules file")
        return
    size = agents_path.stat().st_size
    if size >= MAX_AGENTS_MD_BYTES:
        errors.append(
            f"AGENTS.md: {size} bytes exceeds limit ({MAX_AGENTS_MD_BYTES} bytes)"
        )


class _ScriptHygieneCallVisitor(ast.NodeVisitor):
    """Lightweight AST visitor inspecting only Call nodes for cross-OS Python script hygiene."""

    def __init__(self, rel: str, errors: list[str], check_path_io: bool, check_shell: bool) -> None:
        self._rel = rel
        self._errors = errors
        self._check_path_io = check_path_io
        self._check_shell = check_shell

    def visit_Call(self, node: ast.Call) -> None:
        func = node.func
        if self._check_path_io and isinstance(func, ast.Attribute) and func.attr in {
            "write_text",
            "read_text",
        }:
            method = func.attr
            keywords = {kw.arg: kw.value for kw in node.keywords if kw.arg is not None}
            line_no = node.lineno
            if "encoding" not in keywords:
                self._errors.append(
                    f"{self._rel}:{line_no}: [CROSS-OS-001] Path.{method}() must specify "
                    'encoding="utf-8" (CROSS-OS-SCRIPT-HYGIENE)'
                )
            if method == "write_text":
                newline_val = keywords.get("newline")
                is_lf = isinstance(newline_val, ast.Constant) and newline_val.value == "\n"
                if not is_lf:
                    self._errors.append(
                        f"{self._rel}:{line_no}: [CROSS-OS-001] Path.write_text() must specify "
                        'newline="\\n" so Windows does not emit CRLF (CROSS-OS-SCRIPT-HYGIENE)'
                    )
        elif self._check_shell:
            is_subprocess_runner = (
                isinstance(func, ast.Attribute) and func.attr in _SUBPROCESS_ATTR_METHODS
            ) or (isinstance(func, ast.Name) and func.id == "run_cmd")
            if is_subprocess_runner:
                cmd_arg = node.args[0] if node.args else None
                if cmd_arg is None:
                    for kw in node.keywords:
                        if kw.arg == "args":
                            cmd_arg = kw.value
                            break
                if (
                    isinstance(cmd_arg, (ast.List, ast.Tuple))
                    and cmd_arg.elts
                    and isinstance(cmd_arg.elts[0], ast.Constant)
                    and cmd_arg.elts[0].value in {"bash", "sh"}
                ):
                    shell_name = cmd_arg.elts[0].value
                    self._errors.append(
                        f"{self._rel}:{node.lineno}: [CROSS-OS-001] bare '{shell_name}' subprocess "
                        "call resolves to Windows System32 WSL stub; use resolve_bash_executable() "
                        "instead (CROSS-OS-SCRIPT-HYGIENE)"
                    )
        self.generic_visit(node)


def check_script_cross_os_hygiene(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces cross-OS LF writes, explicit UTF-8 encoding, and portable shell/JS test idioms."""
    root_posix = root.as_posix().rstrip("/") + "/"
    for path in files:
        suffix = path.suffix
        if suffix not in {".py", ".mjs", ".sh"}:
            continue
        rel = _resolve_rel_path(path, root, rel_map, root_posix)
        if suffix == ".py" and rel.startswith(("scripts/", "tests/scripts/")):
            text = load_text(path, text_cache)
            has_write_text = ".write_text" in text
            has_read_text = ".read_text" in text
            has_path_io = has_write_text or has_read_text
            has_shell = (
                ('"bash"' in text or "'bash'" in text or '"sh"' in text or "'sh'" in text)
                and (
                    "run" in text
                    or "Popen" in text
                    or "call" in text
                    or "check_call" in text
                    or "check_output" in text
                    or "run_cmd" in text
                )
            )
            if not has_path_io and not has_shell:
                continue
            if (
                not has_shell
                and not has_write_text
                and has_read_text
                and text.count(".read_text") == len(_PY_SIMPLE_READ_TEXT_RE.findall(text))
            ):
                continue
            try:
                tree = ast.parse(text, filename=rel)
            except SyntaxError as error:
                errors.append(f"{rel}:{error.lineno or 1}: invalid Python syntax ({error.msg})")
                continue
            _ScriptHygieneCallVisitor(rel, errors, has_path_io, has_shell).visit(tree)
        elif suffix == ".mjs" and rel.startswith("tests/frontend/"):
            text = load_text(path, text_cache)
            if ".pathname" in text and "import.meta.url" in text:
                for match in JS_URL_PATHNAME_RE.finditer(text):
                    line_no = text.count("\n", 0, match.start()) + 1
                    errors.append(
                        f"{rel}:{line_no}: [CROSS-OS-001] new URL(..., import.meta.url).pathname "
                        "breaks on Windows drive paths (produces /C:/...); use fileURLToPath(...) "
                        "instead (CROSS-OS-JS-PATH)"
                    )
        elif suffix == ".sh" and rel.startswith("scripts/") and rel != "scripts/install-linux.sh":
            text = load_text(path, text_cache)
            if "python3" not in text and "rustup" not in text and "rustc" not in text:
                continue
            lines = text.splitlines()
            for line_no, line in enumerate(lines, 1):
                stripped = line.lstrip()
                if stripped.startswith("#"):
                    continue
                if "python3" in line and SH_BARE_PYTHON3_RE.match(line):
                    window = "\n".join(lines[max(0, line_no - 5) : line_no])
                    if "command -v python3" not in window:
                        errors.append(
                            f"{rel}:{line_no}: [CROSS-OS-001] bare 'python3' fails on Windows Git "
                            "Bash where setup-python provides 'python'; resolve Python portably "
                            "(CROSS-OS-SCRIPT-HYGIENE)"
                        )
                if (
                    ("rustup" in line or "rustc" in line)
                    and SH_RUST_VERSION_OR_TARGET_RE.search(line)
                    and "tr -d '\\r'" not in line
                    and 'tr -d "\\r"' not in line
                ):
                    errors.append(
                        f"{rel}:{line_no}: [CROSS-OS-001] rustc/rustup command output must pipe "
                        "through tr -d '\\r' for Windows CRLF safety (CROSS-OS-SCRIPT-HYGIENE)"
                    )


def extract_crate_binaries(
    member_root: pathlib.Path,
    member_table: dict[str, object],
    package_name: str,
) -> set[str]:
    """Collects explicit and default Cargo binary target names for one crate."""
    binary_names: set[str] = set()
    declared_binaries = member_table.get("bin")
    if isinstance(declared_binaries, list):
        for entry in declared_binaries:
            if isinstance(entry, dict) and isinstance(entry.get("name"), str):
                binary_names.add(entry["name"])
    if not binary_names and (member_root / "src" / "main.rs").is_file():
        binary_names.add(package_name)
    return binary_names


def collect_workspace_crates(
    members: object,
    root: pathlib.Path,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> dict[str, set[str]]:
    """Loads package names and binary targets for all Cargo workspace member crates."""
    workspace_crates: dict[str, set[str]] = {}
    if not isinstance(members, list):
        return workspace_crates
    for member in members:
        if not isinstance(member, str):
            continue
        member_root = root / member
        member_table = load_toml_table(member_root / "Cargo.toml", errors, root, text_cache)
        if member_table is None:
            continue
        package_table = member_table.get("package")
        package_name = package_table.get("name") if isinstance(package_table, dict) else None
        if isinstance(package_name, str) and package_name:
            workspace_crates[package_name] = extract_crate_binaries(
                member_root, member_table, package_name
            )
    return workspace_crates


def parse_cargo_workspace(
    root: pathlib.Path,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> tuple[dict[str, set[str]], list[str], list[str]]:
    """Extracts workspace crates, binary targets, and excluded Rust manifests from Cargo.toml."""
    root_table = load_toml_table(root / "Cargo.toml", errors, root, text_cache)
    workspace_table = root_table.get("workspace") if isinstance(root_table, dict) else None
    if not isinstance(workspace_table, dict):
        return {}, [], []

    workspace_crates = collect_workspace_crates(
        workspace_table.get("members"), root, errors, text_cache
    )
    excluded_manifests: list[str] = []
    excluded_target_dirs: list[str] = []
    excludes = workspace_table.get("exclude")
    if isinstance(excludes, list):
        for exclude in excludes:
            if not isinstance(exclude, str):
                continue
            normalized = exclude.strip("/")
            if (root / normalized / "Cargo.toml").is_file():
                excluded_manifests.append(f"{normalized}/Cargo.toml")
                excluded_target_dirs.append(f"{normalized}/target")
    return workspace_crates, sorted(excluded_manifests), sorted(excluded_target_dirs)


def discover_core_plugins_and_vendors(
    files: list[pathlib.Path],
    root: pathlib.Path,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> tuple[list[str], list[str]]:
    """Discovers bundled Core plugin directories and vendored plugin asset directories."""
    core_plugin_directories: set[str] = set()
    vendor_directories: set[str] = set()
    root_posix = root.as_posix().rstrip("/") + "/"
    for path in files:
        relative_path = _resolve_rel_path(path, root, rel_map, root_posix)
        if not relative_path.startswith("plugins/"):
            continue
        parts = relative_path.split("/")
        if len(parts) == 4 and parts[1] == "core" and parts[3] == "plugin.nom":
            core_plugin_directories.add(f"plugins/core/{parts[2]}")
        if is_plugin_vendor_path(relative_path):
            vendor_directories.add("/".join(parts[:4]))
    return sorted(core_plugin_directories), sorted(vendor_directories)


def check_option_set_parity(
    input_id: str,
    actual_options: list[str] | None,
    expected_values: set[str],
    errors: list[str],
) -> None:
    """Verifies a workspace task pickString input matches the live set of workspace targets."""
    if actual_options is None:
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: missing tasks.inputs entry '{input_id}'"
        )
        return
    actual_values = set(actual_options)
    for missing_item in sorted(expected_values - actual_values):
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: tasks.inputs '{input_id}' missing '{missing_item}'"
        )
    for stale_item in sorted(actual_values - expected_values):
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: tasks.inputs '{input_id}' has stale entry '{stale_item}'"
        )


def check_linked_projects(
    linked_projects: object,
    excluded_manifests: list[str],
    root: pathlib.Path,
    errors: list[str],
) -> None:
    """Verifies rust-analyzer.linkedProjects includes Cargo.toml and every excluded Rust manifest."""
    if not isinstance(linked_projects, list) or not all(
        isinstance(item, str) for item in linked_projects
    ):
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: 'rust-analyzer.linkedProjects' must be a string array"
        )
        return
    expected_linked = {"Cargo.toml", *excluded_manifests}
    actual_linked = set(linked_projects)
    for missing_manifest in sorted(expected_linked - actual_linked):
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: rust-analyzer.linkedProjects missing '{missing_manifest}'"
        )
    for manifest_path in linked_projects:
        if not (root / manifest_path).is_file():
            errors.append(
                f"{CODE_WORKSPACE_FILENAME}: rust-analyzer.linkedProjects references missing file '{manifest_path}'"
            )


def check_analyzer_excludes(
    excluded_paths: object,
    excluded_target_dirs: list[str],
    vendor_directories: list[str],
    errors: list[str],
) -> None:
    """Verifies rust-analyzer.files.exclude covers every vendored plugin and excluded crate target."""
    if not isinstance(excluded_paths, list) or not all(
        isinstance(item, str) for item in excluded_paths
    ):
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: 'rust-analyzer.files.exclude' must be a string array"
        )
        return
    actual_excluded = set(excluded_paths)
    expected_dynamic_excludes = set(vendor_directories) | set(excluded_target_dirs)
    for missing_directory in sorted(expected_dynamic_excludes - actual_excluded):
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: rust-analyzer.files.exclude missing '{missing_directory}'"
        )
    for excluded_entry in sorted(actual_excluded):
        parts = excluded_entry.split("/")
        is_vendor_entry = (
            len(parts) == 4
            and parts[0] == "plugins"
            and parts[1] in {"core", "examples"}
            and parts[3] == "vendor"
        )
        if is_vendor_entry and excluded_entry not in vendor_directories:
            errors.append(
                f"{CODE_WORKSPACE_FILENAME}: rust-analyzer.files.exclude references stale vendor dir '{excluded_entry}'"
            )


def check_workspace_settings(
    settings: object,
    excluded_manifests: list[str],
    excluded_target_dirs: list[str],
    vendor_directories: list[str],
    root: pathlib.Path,
    errors: list[str],
) -> None:
    """Verifies rust-analyzer linkedProjects and non-glob file exclusions match workspace state."""
    if not isinstance(settings, dict):
        errors.append(f"{CODE_WORKSPACE_FILENAME}: 'settings' must be a JSON object")
        return
    check_linked_projects(
        settings.get("rust-analyzer.linkedProjects"), excluded_manifests, root, errors
    )
    check_analyzer_excludes(
        settings.get("rust-analyzer.files.exclude"),
        excluded_target_dirs,
        vendor_directories,
        errors,
    )


def extract_cargo_target_flags(arguments: list[object]) -> tuple[str | None, str | None]:
    """Extracts literal --package/-p and --bin names from a Cargo argument list."""
    package_name: str | None = None
    binary_name: str | None = None
    for index, raw_argument in enumerate(arguments):
        if not isinstance(raw_argument, str) or "${" in raw_argument:
            continue
        next_argument = arguments[index + 1] if index + 1 < len(arguments) else None
        next_literal = (
            next_argument
            if isinstance(next_argument, str) and "${" not in next_argument
            else None
        )
        if raw_argument.startswith("--package="):
            package_name = raw_argument.split("=", 1)[1]
        elif raw_argument in {"-p", "--package"} and next_literal is not None:
            package_name = next_literal
        elif raw_argument.startswith("--bin="):
            binary_name = raw_argument.split("=", 1)[1]
        elif raw_argument == "--bin" and next_literal is not None:
            binary_name = next_literal
    return package_name, binary_name


def validate_task_arguments(
    task: dict[str, object],
    workspace_crates: dict[str, set[str]],
    root: pathlib.Path,
    errors: list[str],
) -> None:
    """Checks literal script/manifest paths and Cargo package flags inside one VS Code task."""
    label = task.get("label") if isinstance(task.get("label"), str) else "<unnamed>"
    arguments = task.get("args")
    if not isinstance(arguments, list):
        return
    for raw_argument in arguments:
        if not isinstance(raw_argument, str) or "${" in raw_argument:
            continue
        is_tracked_file = (
            raw_argument.startswith("scripts/")
            or raw_argument.endswith(".toml")
            or raw_argument in {"jsconfig.json", "jsconfig.strict.json"}
        )
        if is_tracked_file and not (root / raw_argument).exists():
            errors.append(
                f"{CODE_WORKSPACE_FILENAME}: task '{label}' references missing file '{raw_argument}'"
            )
    if task.get("command") != "cargo":
        return
    package_name, binary_name = extract_cargo_target_flags(arguments)
    if package_name is not None and package_name not in workspace_crates:
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: task '{label}' references unknown crate '{package_name}'"
        )
    elif (
        package_name is not None
        and binary_name is not None
        and binary_name not in workspace_crates[package_name]
    ):
        errors.append(
            f"{CODE_WORKSPACE_FILENAME}: task '{label}' references unknown binary "
            f"'{binary_name}' in crate '{package_name}'"
        )


def check_workspace_tasks(
    tasks_section: object,
    workspace_crates: dict[str, set[str]],
    core_plugin_directories: list[str],
    root: pathlib.Path,
    errors: list[str],
) -> None:
    """Verifies VS Code task inputs and task argument references match the repository."""
    if not isinstance(tasks_section, dict):
        errors.append(f"{CODE_WORKSPACE_FILENAME}: 'tasks' must be a JSON object")
        return

    input_options_by_id: dict[str, list[str]] = {}
    inputs = tasks_section.get("inputs")
    if isinstance(inputs, list):
        for item in inputs:
            if not isinstance(item, dict):
                continue
            input_id = item.get("id")
            options = item.get("options")
            if (
                isinstance(input_id, str)
                and isinstance(options, list)
                and all(isinstance(option, str) for option in options)
            ):
                input_options_by_id[input_id] = options

    check_option_set_parity(
        "rustCrate", input_options_by_id.get("rustCrate"), set(workspace_crates.keys()), errors
    )
    check_option_set_parity(
        "corePluginDir",
        input_options_by_id.get("corePluginDir"),
        set(core_plugin_directories),
        errors,
    )

    tasks = tasks_section.get("tasks")
    if isinstance(tasks, list):
        for task in tasks:
            if isinstance(task, dict):
                validate_task_arguments(task, workspace_crates, root, errors)


def validate_launch_configuration(
    configuration: dict[str, object],
    workspace_crates: dict[str, set[str]],
    root: pathlib.Path,
    errors: list[str],
) -> None:
    """Checks Cargo package/binary names and literal directory arguments in one launch config."""
    name = (
        configuration.get("name")
        if isinstance(configuration.get("name"), str)
        else "<unnamed>"
    )
    cargo_section = configuration.get("cargo")
    cargo_args = cargo_section.get("args") if isinstance(cargo_section, dict) else None
    if isinstance(cargo_args, list):
        package_name, binary_name = extract_cargo_target_flags(cargo_args)
        if package_name is not None and package_name not in workspace_crates:
            errors.append(
                f"{CODE_WORKSPACE_FILENAME}: launch '{name}' references unknown crate '{package_name}'"
            )
        elif (
            package_name is not None
            and binary_name is not None
            and binary_name not in workspace_crates[package_name]
        ):
            errors.append(
                f"{CODE_WORKSPACE_FILENAME}: launch '{name}' references unknown binary "
                f"'{binary_name}' in crate '{package_name}'"
            )

    launch_arguments = configuration.get("args")
    if not isinstance(launch_arguments, list):
        return
    for index, raw_argument in enumerate(launch_arguments):
        if raw_argument != "--frontend-dir" or index + 1 >= len(launch_arguments):
            continue
        directory_argument = launch_arguments[index + 1]
        if (
            isinstance(directory_argument, str)
            and "${" not in directory_argument
            and not (root / directory_argument).is_dir()
        ):
            errors.append(
                f"{CODE_WORKSPACE_FILENAME}: launch '{name}' references missing directory '{directory_argument}'"
            )


def check_workspace_launch(
    launch_section: object,
    workspace_crates: dict[str, set[str]],
    root: pathlib.Path,
    errors: list[str],
) -> None:
    """Verifies VS Code debug launch configurations reference valid crates, binaries, and paths."""
    if not isinstance(launch_section, dict):
        errors.append(f"{CODE_WORKSPACE_FILENAME}: 'launch' must be a JSON object")
        return
    configurations = launch_section.get("configurations")
    if isinstance(configurations, list):
        for configuration in configurations:
            if isinstance(configuration, dict):
                validate_launch_configuration(configuration, workspace_crates, root, errors)


def check_code_workspace(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Verifies stratomicon.code-workspace stays synchronized with crates, plugins, vendor dirs, and scripts."""
    workspace_path = root / CODE_WORKSPACE_FILENAME
    if not workspace_path.is_file():
        return
    try:
        parsed = json.loads(load_text(workspace_path, text_cache))
    except (OSError, json.JSONDecodeError) as error:
        errors.append(f"{CODE_WORKSPACE_FILENAME}: invalid JSON ({error})")
        return
    if not isinstance(parsed, dict):
        errors.append(f"{CODE_WORKSPACE_FILENAME}: top-level value must be a JSON object")
        return

    workspace_crates, excluded_manifests, excluded_target_dirs = parse_cargo_workspace(
        root, errors, text_cache
    )
    core_plugin_directories, vendor_directories = discover_core_plugins_and_vendors(
        files, root, rel_map=rel_map
    )
    check_workspace_settings(
        parsed.get("settings"),
        excluded_manifests,
        excluded_target_dirs,
        vendor_directories,
        root,
        errors,
    )
    check_workspace_tasks(
        parsed.get("tasks"),
        workspace_crates,
        core_plugin_directories,
        root,
        errors,
    )
    check_workspace_launch(parsed.get("launch"), workspace_crates, root, errors)
