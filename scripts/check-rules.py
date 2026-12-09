#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Automated Stratomicon hygiene, boundary, DAG, and contract parity checker.

Enforces mechanical AGENTS.md, rust-standards, and javascript-standards rules
in a single fast pass using Python stdlib only.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
import hashlib
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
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
}
SPDX_SLASH_HEADER = "// SPDX-License-Identifier: GPL-3.0-or-later\n// Copyright (C) 2026 Stefan Stark\n"
SPDX_HASH_HEADER = "# SPDX-License-Identifier: GPL-3.0-or-later\n# Copyright (C) 2026 Stefan Stark\n"
SLASH_HEADER_EXTENSIONS = {".rs", ".js", ".mjs", ".ts", ".kt"}
HASH_HEADER_EXTENSIONS = {".sh", ".py"}
CORE_LIB_CRATES = (
    "crates/stratomicon-library/src",
    "crates/stratomicon-plugin/src",
    "crates/stratomicon-ruleset/src",
    "crates/stratomicon-core/src",
    "crates/stratomicon-protocol/src",
)
MAX_AGENTS_MD_BYTES = 24_000
ADVISORY_PROD_LINE_LIMIT = 900
APPROVED_VENDOR_SPDX_LICENSES = frozenset(
    {"0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MIT", "MPL-2.0"}
)
MAX_PLUGIN_ARCHIVE_ENTRIES = 512
MAX_PLUGIN_ASSET_BYTES = 4_194_304
PLUGIN_EXCLUDED_TOP_DIRS = frozenset({"node_modules", "target", "tests", "wasm"})
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
VENDOR_MANIFEST_FILENAME = "THIRD_PARTY_NOTICES.json"

RUST_DEBUG_MACRO_RE = re.compile(r"\b(?:println|eprintln|dbg)!")
RUST_ALLOW_ATTR_RE = re.compile(r"#!?\[allow\(")
RUST_INTERNAL_PATH_RE = re.compile(r"\b((?:crate|self|super)(?:::[A-Za-z_][A-Za-z0-9_]*)+)")
JS_FORBIDDEN_SINKS = (
    (re.compile(r"\.innerHTML\b"), "forbidden DOM sink .innerHTML"),
    (re.compile(r"\.outerHTML\b"), "forbidden DOM sink .outerHTML"),
    (re.compile(r"\.insertAdjacentHTML\s*\("), "forbidden DOM sink .insertAdjacentHTML"),
    (re.compile(r"\bdocument\.write(?:ln)?\s*\("), "forbidden DOM sink document.write"),
    (re.compile(r"\beval\s*\("), "forbidden dynamic code eval()"),
    (re.compile(r"\bnew\s+Function\s*\("), "forbidden dynamic code new Function()"),
    (re.compile(r"^\s*export\s+\*\s+from\b", re.MULTILINE), "forbidden barrel export * from"),
    (re.compile(r"\bconsole\.(?:log|info)\s*\("), "forbidden console.log/console.info"),
)
JS_TRANSPORT_LEAKS = (
    (re.compile(r"__TAURI(?:_INTERNALS)?__"), "direct Tauri global outside frontend/transport*.js"),
    (re.compile(r"(?<![.\w])fetch\s*\("), "direct fetch() outside frontend/transport*.js"),
)
JS_IMPORT_RE = re.compile(
    r"""(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]"""
)
TAURI_COMMAND_RE = re.compile(
    r"#\[tauri::command\][\s\S]{0,240}?(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\("
)
TRANSPORT_TAURI_CALL_RE = re.compile(r"""(?:invoke|invokeTauri|dispatchTransportCall)\s*\([\s\S]{0,120}?['"]([a-z0-9_]+)['"]""")
TRANSPORT_INVOKE_CMD_RE = re.compile(r"""invoke\s*\(\s*['"]([a-z0-9_]+)['"]""")
SPEC_VERSIONED_RE = re.compile(
    r"^(?P<family>[a-z0-9]+(?:-[a-z0-9]+)*)-(?P<version>\d+\.\d+\.\d+)(?P<draft>-draft)?\.md$"
)
SPEC_LEGACY_FINAL_RE = re.compile(r"^(?P<family>[a-z0-9]+(?:-[a-z0-9]+)*)\.md$")
SPEC_FORBIDDEN_V_PREFIX_RE = re.compile(r"-v\d+(?:\.\d+)*(?:-draft)?\.md$")
SPEC_VERSION_HEADER_RE = re.compile(r"^\*\*Version:\*\*\s*(.+?)\s*$")
SPEC_STATUS_HEADER_RE = re.compile(r"^\*\*Status:\*\*\s*(.+?)\s*$")
SPEC_TITLE_DRAFT_RE = re.compile(r"(?i)\((?:working\s+)?draft\)")
SPEC_STATUS_DRAFT_WORD_RE = re.compile(r"(?i)\bdraft\b")
SPEC_STATUS_DRAFT_PREFIX_RE = re.compile(r"(?i)^(?:working\s+)?draft\b")
SPEC_STATUS_FINAL_PREFIX_RE = re.compile(r"(?i)^final\b")


def iter_workspace_files() -> list[pathlib.Path]:
    """Collects sorted regular workspace files while skipping build and VCS trees."""
    collected: list[pathlib.Path] = []
    stack = [ROOT]
    while stack:
        current = stack.pop()
        for entry in sorted(current.iterdir()):
            if entry.is_symlink():
                continue
            if entry.is_dir():
                if entry.name not in SKIP_DIRS:
                    stack.append(entry)
            elif entry.is_file():
                collected.append(entry)
    collected.sort()
    return collected


def split_rust_production_lines(text: str) -> list[str]:
    """Returns lines before the first top-level #[cfg(test)] or #[cfg(all(test, ...))] block."""
    match = re.search(r"(?m)^#\[cfg\((?:test|all\(test\b)", text)
    prod_text = text[: match.start()] if match else text
    return prod_text.splitlines()


def strip_js_comments_and_strings(line: str) -> str:
    """Removes single-line comments to reduce false positives on prose comments."""
    idx = line.find("//")
    if idx >= 0 and "://" not in line[max(0, idx - 5) : idx + 3]:
        return line[:idx]
    return line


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


def check_file_hygiene(files: list[pathlib.Path], errors: list[str]) -> None:
    """Enforces LF line endings, trailing EOF newline, and zero trailing whitespace."""
    for path in files:
        if path.suffix not in TEXT_EXTENSIONS:
            continue
        rel = path.relative_to(ROOT).as_posix()
        if is_plugin_vendor_path(rel):
            continue
        raw = path.read_bytes()
        if not raw:
            continue
        if b"\r\n" in raw:
            errors.append(f"{rel}: contains CRLF line endings")
        if not raw.endswith(b"\n"):
            errors.append(f"{rel}: missing trailing EOF newline")
        text = raw.decode("utf-8", errors="replace")
        for line_no, line in enumerate(text.splitlines(), 1):
            if line.endswith((" ", "\t")):
                errors.append(f"{rel}:{line_no}: trailing whitespace")


def check_license_headers(files: list[pathlib.Path], errors: list[str]) -> None:
    """Enforces the 2-line SPDX GPL-3.0-or-later header on source and script files."""
    for path in files:
        suffix = path.suffix
        if suffix not in SLASH_HEADER_EXTENSIONS and suffix not in HASH_HEADER_EXTENSIONS:
            continue
        rel = path.relative_to(ROOT).as_posix()
        if is_plugin_vendor_path(rel):
            continue
        text = path.read_text(encoding="utf-8")
        if suffix in SLASH_HEADER_EXTENSIONS:
            valid = text.startswith(SPDX_SLASH_HEADER + "\n")
        elif text.startswith("#!"):
            first_newline = text.find("\n")
            remainder = text[first_newline + 1 :] if first_newline >= 0 else ""
            valid = remainder.startswith(SPDX_HASH_HEADER + "\n")
        else:
            valid = text.startswith(SPDX_HASH_HEADER + "\n")
        if not valid:
            errors.append(
                f"{rel}: missing or invalid SPDX GPL-3.0-or-later license header (P-LICENSE-HEADER)"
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


def parse_spec_filename(filename: str) -> tuple[str, str | None, bool] | None:
    """Parses a docs/specs/*.md filename into (family, semver_or_none, is_draft)."""
    versioned = SPEC_VERSIONED_RE.match(filename)
    if versioned is not None:
        return (
            versioned.group("family"),
            versioned.group("version"),
            versioned.group("draft") is not None,
        )
    if filename.endswith("-draft.md") or SPEC_FORBIDDEN_V_PREFIX_RE.search(filename):
        return None
    legacy = SPEC_LEGACY_FINAL_RE.match(filename)
    if legacy is not None:
        return (legacy.group("family"), None, False)
    return None


def extract_spec_header(lines: list[str]) -> tuple[str | None, str | None, str | None]:
    """Extracts the title line and Version/Status metadata before the first section heading."""
    title_line: str | None = None
    version_value: str | None = None
    status_value: str | None = None
    for line in lines[:20]:
        if line.startswith("## "):
            break
        if title_line is None and line.startswith("# "):
            title_line = line
            continue
        version_match = SPEC_VERSION_HEADER_RE.match(line)
        if version_match is not None and version_value is None:
            version_value = version_match.group(1)
            continue
        status_match = SPEC_STATUS_HEADER_RE.match(line)
        if status_match is not None and status_value is None:
            status_value = status_match.group(1)
    return title_line, version_value, status_value


def check_versioned_spec_header(
    path: pathlib.Path,
    relative_path: str,
    version: str,
    is_draft: bool,
    errors: list[str],
) -> None:
    """Verifies versioned spec header metadata matches its final or -draft filename."""
    lines = path.read_text(encoding="utf-8").splitlines()
    title_line, version_value, status_value = extract_spec_header(lines)
    expected_version = f"{version}-draft" if is_draft else version
    if version_value != expected_version:
        errors.append(
            f"{relative_path}: expected '**Version:** {expected_version}' header "
            f"(found {version_value!r}) (P-SPEC-DRAFT)"
        )
    if is_draft:
        if status_value is None or not SPEC_STATUS_DRAFT_WORD_RE.search(status_value):
            errors.append(
                f"{relative_path}: draft spec must declare a draft '**Status:**' header "
                "(P-SPEC-DRAFT)"
            )
        elif SPEC_STATUS_FINAL_PREFIX_RE.match(status_value):
            errors.append(
                f"{relative_path}: draft spec must not declare Final status (P-SPEC-DRAFT)"
            )
        return
    if title_line is not None and SPEC_TITLE_DRAFT_RE.search(title_line):
        errors.append(
            f"{relative_path}: finalized spec title must not contain '(Working Draft)' or "
            "'(Draft)' (P-SPEC-DRAFT)"
        )
    if status_value is not None and SPEC_STATUS_DRAFT_PREFIX_RE.match(status_value):
        errors.append(
            f"{relative_path}: finalized spec must not declare draft status (P-SPEC-DRAFT)"
        )


def check_spec_family_rules(
    family: str,
    finals: list[tuple[str, str | None]],
    drafts: list[tuple[str, str]],
    errors: list[str],
) -> None:
    """Enforces at-most-one final and no same-version final/draft collisions per spec family."""
    if len(finals) > 1:
        names = ", ".join(relative_path for relative_path, _ in sorted(finals))
        errors.append(
            f"docs/specs/: spec family '{family}' has multiple final versions ({names}); "
            "only one final version is allowed (P-SPEC-DRAFT)"
        )
    final_versions = {version for _, version in finals if version is not None}
    for draft_path, draft_version in sorted(drafts):
        if draft_version in final_versions:
            errors.append(
                f"{draft_path}: draft version '{draft_version}-draft' collides with finalized "
                f"'{family}-{draft_version}.md'; use a new version (P-SPEC-DRAFT)"
            )


def check_spec_versioning(
    files: list[pathlib.Path], errors: list[str], root: pathlib.Path = ROOT
) -> None:
    """Enforces P-SPEC-DRAFT naming, cardinality, and header metadata under docs/specs/."""
    specs_dir = root / "docs" / "specs"
    finals_by_family: dict[str, list[tuple[str, str | None]]] = defaultdict(list)
    drafts_by_family: dict[str, list[tuple[str, str]]] = defaultdict(list)
    families: set[str] = set()

    for path in files:
        if path.suffix != ".md" or path.parent != specs_dir:
            continue
        relative_path = path.relative_to(root).as_posix()
        parsed = parse_spec_filename(path.name)
        if parsed is None:
            errors.append(
                f"{relative_path}: invalid spec filename; expected '<name>-<X.Y.Z>-draft.md' "
                "or '<name>-<X.Y.Z>.md' without leading 'v' (P-SPEC-DRAFT)"
            )
            continue
        family, version, is_draft = parsed
        families.add(family)
        if is_draft and version is not None:
            drafts_by_family[family].append((relative_path, version))
        else:
            finals_by_family[family].append((relative_path, version))
        if version is not None:
            check_versioned_spec_header(path, relative_path, version, is_draft, errors)

    for family in sorted(families):
        check_spec_family_rules(
            family,
            finals_by_family[family],
            drafts_by_family[family],
            errors,
        )


def check_rust_rules(files: list[pathlib.Path], errors: list[str], advisories: list[str]) -> None:
    """Checks core I/O isolation, #[allow] discipline, import order, unsafe forbids, and sizes."""
    for path in files:
        if path.suffix != ".rs":
            continue
        rel = path.relative_to(ROOT).as_posix()
        is_workspace_crate = rel.startswith("crates/")
        is_plugin_crate = rel.startswith("plugins/")
        if not is_workspace_crate and not is_plugin_crate:
            continue
        text = path.read_text(encoding="utf-8")
        if is_workspace_crate and (
            (path.name in {"lib.rs", "main.rs"} and "/src/" in f"/{rel}")
            or path.name == "build.rs"
        ):
            if "#![forbid(unsafe_code)]" not in text:
                errors.append(f"{rel}: missing #![forbid(unsafe_code)]")
        if "/tests/" in f"/{rel}":
            continue
        prod_lines = split_rust_production_lines(text)
        if len(prod_lines) > ADVISORY_PROD_LINE_LIMIT:
            advisories.append(
                f"{rel}: {len(prod_lines)} production lines (> {ADVISORY_PROD_LINE_LIMIT})"
            )
        forbid_debug_macros = is_plugin_crate or any(
            rel.startswith(prefix) for prefix in CORE_LIB_CRATES
        )
        seen_relative_use = False
        for idx, line in enumerate(prod_lines, 1):
            stripped = line.lstrip()
            if stripped.startswith("//"):
                continue
            if line.startswith(("use super::", "use self::")):
                seen_relative_use = True
            elif line.startswith("use crate::") and seen_relative_use:
                errors.append(
                    f"{rel}:{idx}: use crate:: must precede use super::/self:: (P-DIRECTIVES-ORDER)"
                )
            if forbid_debug_macros and RUST_DEBUG_MACRO_RE.search(line):
                errors.append(f"{rel}:{idx}: forbidden stdout/stderr debug macro in library/plugin crate")
            if RUST_ALLOW_ATTR_RE.search(line):
                prev_line = prod_lines[idx - 2].strip() if idx >= 2 else ""
                is_tauri_pass_by_value = (
                    "clippy::needless_pass_by_value" in line
                    and prev_line == "#[tauri::command]"
                )
                if not is_tauri_pass_by_value:
                    errors.append(f"{rel}:{idx}: forbidden lint suppression {stripped}")

    check_rust_module_cycles(files, errors)


def resolve_rust_import_target(
    raw_path: str,
    source_mod: tuple[str, ...],
    module_to_file: dict[tuple[str, ...], pathlib.Path],
) -> pathlib.Path | None:
    """Resolves a crate::, self::, or super:: path to its target internal Rust module file."""
    segments = raw_path.split("::")
    head = segments[0]
    rest = segments[1:]
    if head == "crate":
        base: tuple[str, ...] = ()
    elif head == "self":
        base = source_mod
    else:
        up_levels = 1
        while rest and rest[0] == "super":
            up_levels += 1
            rest = rest[1:]
        if len(source_mod) < up_levels:
            return None
        base = source_mod[:-up_levels]

    for prefix_len in range(len(rest), 0, -1):
        candidate = base + tuple(rest[:prefix_len])
        if candidate in module_to_file:
            return module_to_file[candidate]
    return module_to_file.get(base)


def check_rust_module_cycles(files: list[pathlib.Path], errors: list[str]) -> None:
    """Enforces an acyclic internal Rust module DAG (0 circular SCCs) inside every crate."""
    crates_files: dict[pathlib.Path, list[pathlib.Path]] = defaultdict(list)
    for path in files:
        if path.suffix != ".rs":
            continue
        rel_parts = path.relative_to(ROOT).parts
        if len(rel_parts) < 4 or rel_parts[0] not in {"crates", "plugins"}:
            continue
        if "src" not in rel_parts:
            continue
        src_idx = rel_parts.index("src")
        if src_idx + 1 >= len(rel_parts):
            continue
        crate_src_root = ROOT.joinpath(*rel_parts[: src_idx + 1])
        crates_files[crate_src_root].append(path)

    for crate_src_root, rs_files in sorted(crates_files.items()):
        module_to_file: dict[tuple[str, ...], pathlib.Path] = {}
        file_to_module: dict[pathlib.Path, tuple[str, ...]] = {}
        for path in rs_files:
            rel_parts = path.relative_to(crate_src_root).parts
            if rel_parts in {("lib.rs",), ("main.rs",)}:
                continue
            if rel_parts[-1] == "mod.rs":
                mod_key = tuple(rel_parts[:-1])
            else:
                mod_key = tuple(list(rel_parts[:-1]) + [path.stem])
            resolved = path.resolve()
            module_to_file[mod_key] = resolved
            file_to_module[resolved] = mod_key

        graph: dict[pathlib.Path, list[pathlib.Path]] = defaultdict(list)
        for path in rs_files:
            resolved = path.resolve()
            source_mod = file_to_module.get(resolved)
            if source_mod is None:
                continue
            prod_lines = split_rust_production_lines(path.read_text(encoding="utf-8"))
            seen_targets: set[pathlib.Path] = set()
            for line in prod_lines:
                stripped = line.lstrip()
                if stripped.startswith("//"):
                    continue
                code = strip_js_comments_and_strings(line)
                for match in RUST_INTERNAL_PATH_RE.finditer(code):
                    target = resolve_rust_import_target(
                        match.group(1), source_mod, module_to_file
                    )
                    if target is not None and target != resolved and target not in seen_targets:
                        seen_targets.add(target)
                        graph[resolved].append(target)

        find_cycles(graph, errors, "Rust module")


def check_js_rules(files: list[pathlib.Path], errors: list[str], advisories: list[str]) -> None:
    """Checks JS security sinks, transport isolation, circular ES imports, and sizes."""
    js_prod_files = [
        p
        for p in files
        if p.suffix == ".js"
        and not is_plugin_vendor_path(p.relative_to(ROOT).as_posix())
        and (
            p.relative_to(ROOT).as_posix().startswith("frontend/")
            or p.relative_to(ROOT).as_posix().startswith("plugins/core/")
        )
    ]
    graph: dict[pathlib.Path, list[pathlib.Path]] = defaultdict(list)

    for path in js_prod_files:
        rel = path.relative_to(ROOT).as_posix()
        text = path.read_text(encoding="utf-8")
        lines = text.splitlines()
        if len(lines) > ADVISORY_PROD_LINE_LIMIT:
            advisories.append(f"{rel}: {len(lines)} lines (> {ADVISORY_PROD_LINE_LIMIT})")
        is_transport = rel.startswith("frontend/transport")
        for idx, line in enumerate(lines, 1):
            stripped = line.lstrip()
            if stripped.startswith(("*", "//", "/*")):
                continue
            code = strip_js_comments_and_strings(line)
            for pattern, reason in JS_FORBIDDEN_SINKS:
                if pattern.search(code):
                    errors.append(f"{rel}:{idx}: {reason}")
            if not is_transport:
                for pattern, reason in JS_TRANSPORT_LEAKS:
                    if pattern.search(code):
                        errors.append(f"{rel}:{idx}: {reason}")
        for match in JS_IMPORT_RE.finditer(text):
            target = (path.parent / match.group(1)).resolve()
            if target.exists():
                graph[path.resolve()].append(target)

    find_cycles(graph, errors, "JS ES-module")


def find_cycles(
    graph: dict[pathlib.Path, list[pathlib.Path]], errors: list[str], label: str
) -> None:
    """Detects circular dependencies via iterative three-color DFS."""
    state: dict[pathlib.Path, int] = {}
    reported: set[tuple[str, ...]] = set()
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
                        p.relative_to(ROOT).as_posix()
                        for p in path_stack[cycle_start:] + [nxt]
                    )
                    if cycle not in reported:
                        reported.add(cycle)
                        errors.append(f"{label} circular import: {' -> '.join(cycle)}")
                elif nxt_state == 0:
                    state[nxt] = 1
                    path_stack.append(nxt)
                    iter_stack.append(0)
            else:
                state[node] = 2
                path_stack.pop()
                iter_stack.pop()


def collect_vendor_package_files(
    package: object,
    index: int,
    vendor_root: pathlib.Path,
    manifest_rel: str,
    declared_hashes: dict[str, str],
    license_files: set[str],
    errors: list[str],
) -> None:
    """Validates one entry in `THIRD_PARTY_NOTICES.json` and records its declared file digests."""
    if not isinstance(package, dict):
        errors.append(f"{manifest_rel}: packages[{index}] must be a JSON object")
        return
    name = package.get("name")
    version = package.get("version")
    spdx_license = package.get("spdxLicense")
    license_file = package.get("licenseFile")
    source_url = package.get("sourceUrl")
    file_map = package.get("files")

    if not isinstance(name, str) or not name.strip():
        errors.append(f"{manifest_rel}: packages[{index}].name must be a non-empty string")
    if not isinstance(version, str) or not version.strip():
        errors.append(f"{manifest_rel}: packages[{index}].version must be a non-empty string")
    if spdx_license not in APPROVED_VENDOR_SPDX_LICENSES:
        errors.append(
            f"{manifest_rel}: packages[{index}].spdxLicense {spdx_license!r} is not in "
            "approved GPL-3.0-compatible allowlist"
        )
    if not isinstance(source_url, str) or not source_url.startswith("https://"):
        errors.append(f"{manifest_rel}: packages[{index}].sourceUrl must start with https://")
    if not is_safe_vendor_relative_path(license_file):
        errors.append(f"{manifest_rel}: packages[{index}].licenseFile is invalid")
    else:
        license_path = vendor_root / str(license_file)
        if not license_path.is_file() or license_path.is_symlink():
            errors.append(f"{manifest_rel}: missing licenseFile '{license_file}'")
        else:
            license_files.add(str(license_file))
    if not isinstance(file_map, dict) or not file_map:
        errors.append(f"{manifest_rel}: packages[{index}].files must be a non-empty object")
        return
    for rel_vendor_file, expected_sha in sorted(file_map.items()):
        if not is_safe_vendor_relative_path(rel_vendor_file):
            errors.append(f"{manifest_rel}: invalid vendor file path {rel_vendor_file!r}")
            continue
        if not isinstance(expected_sha, str) or not SHA256_HEX_RE.match(expected_sha):
            errors.append(
                f"{manifest_rel}: invalid SHA-256 digest for '{rel_vendor_file}' "
                "(expected 64 lowercase hex characters)"
            )
            continue
        if rel_vendor_file in declared_hashes:
            errors.append(f"{manifest_rel}: duplicate vendor file declaration '{rel_vendor_file}'")
            continue
        declared_hashes[rel_vendor_file] = expected_sha


def count_plugin_runtime_files(plugin_root: pathlib.Path, files: list[pathlib.Path]) -> int:
    """Counts non-excluded runtime package files inside `plugin_root`."""
    count = 0
    for path in files:
        try:
            rel_parts = path.relative_to(plugin_root).parts
        except ValueError:
            continue
        if not rel_parts or rel_parts[0] in PLUGIN_EXCLUDED_TOP_DIRS:
            continue
        if any(segment.startswith(".") for segment in rel_parts):
            continue
        if path.name.lower().endswith(".nomp"):
            continue
        count += 1
    return count


def verify_vendor_file_digests(
    vendor_root: pathlib.Path,
    vendor_entries: list[pathlib.Path],
    declared_hashes: dict[str, str],
    license_files: set[str],
    manifest_rel: str,
    errors: list[str],
) -> None:
    """Verifies every vendored artifact matches its declared SHA-256 digest and size ceiling."""
    actual_rel_paths = {path.relative_to(vendor_root).as_posix() for path in vendor_entries}
    for actual_rel in sorted(actual_rel_paths):
        if actual_rel == VENDOR_MANIFEST_FILENAME or actual_rel in license_files:
            continue
        if actual_rel not in declared_hashes:
            errors.append(
                f"{manifest_rel}: untracked file in vendor/ '{actual_rel}' "
                "(must be pinned in THIRD_PARTY_NOTICES.json)"
            )

    for rel_vendor_file, expected_sha in sorted(declared_hashes.items()):
        target_path = vendor_root / rel_vendor_file
        if not target_path.is_file() or target_path.is_symlink():
            errors.append(f"{manifest_rel}: declared vendor file missing '{rel_vendor_file}'")
            continue
        raw = target_path.read_bytes()
        if len(raw) > MAX_PLUGIN_ASSET_BYTES:
            errors.append(
                f"{manifest_rel}: vendor file '{rel_vendor_file}' is {len(raw)} bytes "
                f"(exceeds MAX_PLUGIN_ASSET_BYTES={MAX_PLUGIN_ASSET_BYTES})"
            )
            continue
        actual_sha = hashlib.sha256(raw).hexdigest()
        if actual_sha != expected_sha:
            errors.append(
                f"{manifest_rel}: SHA-256 mismatch for '{rel_vendor_file}' "
                f"(expected {expected_sha}, got {actual_sha})"
            )


def validate_plugin_vendor_directory(
    plugin_root: pathlib.Path,
    vendor_root: pathlib.Path,
    vendor_entries: list[pathlib.Path],
    all_files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path,
) -> None:
    """Validates one plugin `vendor/` directory against ADR 0001 manifest, hash, and archive caps."""
    manifest_path = vendor_root / VENDOR_MANIFEST_FILENAME
    manifest_rel = manifest_path.relative_to(root).as_posix()
    if not manifest_path.is_file() or manifest_path.is_symlink():
        errors.append(f"{manifest_rel}: missing required vendor manifest (ADR 0001)")
        return
    try:
        parsed = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        errors.append(f"{manifest_rel}: invalid JSON vendor manifest ({error})")
        return
    packages = parsed.get("packages") if isinstance(parsed, dict) else None
    if not isinstance(packages, list) or not packages:
        errors.append(f"{manifest_rel}: 'packages' must be a non-empty JSON array")
        return

    declared_hashes: dict[str, str] = {}
    license_files: set[str] = set()
    for index, package in enumerate(packages):
        collect_vendor_package_files(
            package,
            index,
            vendor_root,
            manifest_rel,
            declared_hashes,
            license_files,
            errors,
        )
    verify_vendor_file_digests(
        vendor_root,
        vendor_entries,
        declared_hashes,
        license_files,
        manifest_rel,
        errors,
    )

    runtime_file_count = count_plugin_runtime_files(plugin_root, all_files)
    if runtime_file_count > MAX_PLUGIN_ARCHIVE_ENTRIES:
        plugin_rel = plugin_root.relative_to(root).as_posix()
        errors.append(
            f"{plugin_rel}: {runtime_file_count} runtime files exceed "
            f"MAX_ARCHIVE_ENTRIES ({MAX_PLUGIN_ARCHIVE_ENTRIES})"
        )


def check_vendored_assets(
    files: list[pathlib.Path], errors: list[str], root: pathlib.Path = ROOT
) -> None:
    """Enforces ADR 0001 containment, SPDX license allowlist, SHA-256 pinning, and bounds for vendor/."""
    vendor_entries_by_plugin: dict[tuple[str, str], list[pathlib.Path]] = defaultdict(list)
    for path in files:
        rel = path.relative_to(root).as_posix()
        dir_parts = rel.split("/")[:-1]
        if "vendor" not in dir_parts:
            continue
        if not is_plugin_vendor_path(rel):
            errors.append(
                f"{rel}: vendored assets are permitted only under "
                "plugins/{core,examples}/<id>/vendor/ (ADR 0001)"
            )
            continue
        parts = rel.split("/")
        vendor_entries_by_plugin[(parts[1], parts[2])].append(path)

    for (tier, plugin_id), entries in sorted(vendor_entries_by_plugin.items()):
        plugin_root = root / "plugins" / tier / plugin_id
        vendor_root = plugin_root / "vendor"
        validate_plugin_vendor_directory(
            plugin_root,
            vendor_root,
            entries,
            files,
            errors,
            root,
        )


def check_tauri_command_parity(files: list[pathlib.Path], errors: list[str]) -> None:
    """Verifies every Tauri IPC command invoked by frontend/transport*.js exists in stratomicon-app."""
    app_commands: set[str] = set()
    for path in files:
        rel = path.relative_to(ROOT).as_posix()
        if rel.startswith("crates/stratomicon-app/src/") and path.suffix == ".rs":
            text = path.read_text(encoding="utf-8")
            for match in TAURI_COMMAND_RE.finditer(text):
                app_commands.add(match.group(1))

    transport_commands: set[str] = set()
    for path in files:
        rel = path.relative_to(ROOT).as_posix()
        if rel.startswith("frontend/transport") and path.suffix == ".js":
            text = path.read_text(encoding="utf-8")
            for match in TRANSPORT_INVOKE_CMD_RE.finditer(text):
                transport_commands.add(match.group(1))

    if not app_commands:
        errors.append("parity: found zero #[tauri::command] handlers in crates/stratomicon-app/src/")
        return

    missing_in_app = sorted(transport_commands - app_commands)
    for cmd in missing_in_app:
        errors.append(
            f"parity: frontend/transport invokes '{cmd}' but no #[tauri::command] exists in stratomicon-app"
        )


def main() -> int:
    """Runs all automated Stratomicon rule checks and reports findings."""
    parser = argparse.ArgumentParser(description="Check Stratomicon engineering rules.")
    parser.add_argument(
        "--show-advisories",
        action="store_true",
        help="Print informational monolith-size advisories.",
    )
    args = parser.parse_args()

    files = iter_workspace_files()
    errors: list[str] = []
    advisories: list[str] = []

    check_agents_budget(errors)
    check_spec_versioning(files, errors)
    check_file_hygiene(files, errors)
    check_license_headers(files, errors)
    check_vendored_assets(files, errors)
    check_rust_rules(files, errors, advisories)
    check_js_rules(files, errors, advisories)
    check_tauri_command_parity(files, errors)

    if args.show_advisories and advisories:
        print(f"Advisories ({len(advisories)}):")
        for item in advisories:
            print(f"  [advisory] {item}")

    if errors:
        print(f"Rule check failed with {len(errors)} error(s):", file=sys.stderr)
        for item in errors:
            print(f"  [error] {item}", file=sys.stderr)
        return 1

    print(
        f"Rule check passed ({len(files)} files scanned, {len(advisories)} size advisories)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
