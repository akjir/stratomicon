# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Spec versioning, SVG asset & ownership matrix, version matrix/mirrors, and toolchain/CI parity checks."""

from __future__ import annotations

from collections import defaultdict
import importlib.util
import inspect
import json
import pathlib
import re
import sys
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True

from _lib import (
    SEMVER_EXACT_RE,
    count_nom_braces,
    extract_js_import_specifiers,
    parse_semver_tuple,
    strip_js_comments,
)
from .workspace import (
    ROOT,
    _resolve_rel_path,
    extract_brace_block,
    load_text,
    load_toml_table,
)

SPEC_FILENAME_RE = re.compile(
    r"^(?P<family>(?:nom|strat)-[a-z0-9]+(?:-[a-z0-9]+)*-spec)\.md$"
)
SPEC_VERSION_HEADER_RE = re.compile(r"^\*\*Version:\*\*\s*(.+?)\s*$")
SPEC_STATUS_HEADER_RE = re.compile(r"^\*\*Status:\*\*\s*(.+?)\s*$")
SPEC_TITLE_DRAFT_RE = re.compile(r"(?i)\((?:working\s+)?draft\)")
SPEC_STATUS_DRAFT_WORD_RE = re.compile(r"(?i)\bdraft\b")
DOC_SPEC_PATH_RE = re.compile(r"\bdocs/specs/[a-z0-9._-]+\.md\b")
SPEC_MIN_VERSION = (0, 10, 0)

SVG_VIEWBOX_RE = re.compile(
    r"^\s*-?\d+(?:\.\d+)?(?:\s+|,\s*)-?\d+(?:\.\d+)?(?:\s+|,\s*)(\d+(?:\.\d+)?)(?:\s+|,\s*)(\d+(?:\.\d+)?)\s*$"
)
SVG_FORBIDDEN_TAGS = frozenset({"script", "foreignobject"})
SVG_UNSAFE_VALUE_RE = re.compile(r"(?i)(?:https?://|javascript:)")
SVG_ALLOWED_XMLNS = frozenset({"http://www.w3.org/2000/svg", "http://www.w3.org/1999/xlink"})
DOC_SVG_REF_RE = re.compile(r"(!?)\[[^\]]*\]\(([^)#\s]+\.svg)(?:#[^)\s]*)?\)")
DOC_SVG_PATH_RE = re.compile(r"\bdocs/assets/[a-z0-9-]+\.svg\b")
SVG_MATRIX_ROW_RE = re.compile(
    r"^\|\s*\[`(docs/assets/[a-z0-9-]+\.svg)`\]\([^)]+\)\s*\|(.*)$"
)

VERSION_MATRIX_HEADING = "### 1.2 Crates, Plugins, and Specs Version Matrix"
CRATE_MATRIX_HEADER = "| Crate | Version | Scope | Manifest |"
PLUGIN_MATRIX_HEADER = "| Plugin ID | Name | Version | Origin | Required | Manifest |"
SPEC_MATRIX_HEADER = "| Spec ID | Category | Version | Document |"
CRATE_MATRIX_ROW_RE = re.compile(
    r"^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*\[`([^`]+)`\]\(([^)]+)\)\s*\|$"
)
PLUGIN_MATRIX_ROW_RE = re.compile(
    r"^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*\[`([^`]+)`\]\(([^)]+)\)\s*\|$"
)
SPEC_MATRIX_ROW_RE = re.compile(
    r"^\|\s*`([^`]+)`\s*\|\s*`(category-[123])`\s*\|\s*`([^`]+)`\s*\|\s*\[`([^`]+)`\]\(([^)]+)\)\s*\|$"
)
PLUGIN_NOM_BARE_FIELD_RE = re.compile(r"^(id|version|origin|required)\s+(\S+)$")
PLUGIN_NOM_NAME_FIELD_RE = re.compile(r'^name\s+"((?:\\.|[^"\\])*)"$')
VAULT_MANAGER_VERSION_RE = re.compile(r'id="vault-manager-version"[^>]*>Version\s+(\d+\.\d+\.\d+)<')
VAULT_JS_CORE_VERSION_RE = re.compile(r'coreVersion\s*:\s*"(\d+\.\d+\.\d+)"')
README_VERSION_RE = re.compile(r"early development \(`(\d+\.\d+\.\d+)`\)")
ALLOWED_CORE_PLUGIN_IDS_RE = re.compile(
    r"const\s+ALLOWED_CORE_PLUGIN_IDS\s*:\s*&\[&str\]\s*=\s*&\[([^\]]+)\];",
    re.DOTALL,
)
QUOTED_STRING_LITERAL_RE = re.compile(r'"([^"]+)"')
PDF_WASM_PLUGIN_INFO_RE = re.compile(
    r'const\s+PLUGIN_INFO_JSON\s*:\s*&str\s*=\s*r#"(\{[^#]+\})"#;',
    re.DOTALL,
)
BACKTICK_TOKEN_RE = re.compile(r"`([^`]+)`")

RUST_TOOLCHAIN_FILENAME = "rust-toolchain.toml"
CI_WORKFLOW_REL_PATH = ".github/workflows/ci.yml"
PLUGIN_VERIFY_WORKFLOW_REL_PATH = ".github/workflows/plugin-verify.yml"
VERIFY_SCRIPT_REL_PATH = "scripts/verify.sh"
IMPACT_SCOPE_SCRIPT_REL_PATH = "scripts/impact-scope.py"
CI_FLOATING_RUST_RE = re.compile(r"dtolnay/rust-toolchain@(?:stable|beta|nightly)\b")
CI_UNPINNED_TYPESCRIPT_RE = re.compile(r"\bnpm\s+install\s+-g\s+typescript(?:\s|$)")
CI_DEPRECATED_NODE20_ACTIONS_RE = re.compile(
    r"actions/(?:checkout@v[1-4]|setup-node@v[1-4]|setup-python@v[1-5])\b"
)
REQUIRED_TOOLCHAIN_COMPONENTS = frozenset({"rustfmt", "clippy"})
REQUIRED_TOOLCHAIN_TARGETS = frozenset({"wasm32-unknown-unknown"})
VERIFY_TIMEOUT_WRAPPER_RE = re.compile(r"^(?:run_with_timeout\s+\S+\s+|timeout\s+\S+\s+)")

_VER_MATRIX_FIX = "run python3 scripts/bump-versions.py or sync docs/codebase-map.md Sec 1.2"
_SVG_MATRIX_FIX = "update docs/codebase-map.md Sec 1.1 SVG Ownership Matrix and docs/spec-governance.md"


def parse_spec_filename(filename: str) -> str | None:
    """Parses a docs/specs/*.md filename into its stable spec family ID."""
    matched = SPEC_FILENAME_RE.match(filename)
    if matched is None:
        return None
    return matched.group("family")


def read_spec_header_lines(
    path: pathlib.Path,
    max_lines: int = 20,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> list[str]:
    """Reads at most `max_lines` header lines from a spec file without loading its full body."""
    if text_cache is not None and path in text_cache:
        header_lines: list[str] = []
        for line in text_cache[path].splitlines()[:max_lines]:
            if line.startswith("## "):
                break
            header_lines.append(line)
        return header_lines
    header_lines = []
    with path.open("r", encoding="utf-8") as handle:
        for _ in range(max_lines):
            raw = handle.readline()
            if not raw:
                break
            line = raw.rstrip("\r\n")
            if line.startswith("## "):
                break
            header_lines.append(line)
    return header_lines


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


def check_spec_header(
    path: pathlib.Path,
    relative_path: str,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> str | None:
    """Verifies spec header metadata has non-draft Status/Title and exact SemVer >= 0.10.0."""
    lines = read_spec_header_lines(path, text_cache=text_cache)
    title_line, version_value, status_value = extract_spec_header(lines)
    if title_line is not None and SPEC_TITLE_DRAFT_RE.search(title_line):
        errors.append(
            f"{relative_path}: [SPEC-VER-001] spec title must not contain '(Working Draft)' or "
            "'(Draft)' (P-SPEC-VERSION). Fix: remove draft qualifier from H1 title"
        )
    if version_value is None:
        errors.append(
            f"{relative_path}: [SPEC-VER-001] spec must declare an exact '**Version:** X.Y.Z' header "
            "(P-SPEC-VERSION). Fix: add '**Version:** 0.10.0' or higher before the first ## heading"
        )
        parsed_semver = None
    else:
        parsed_semver = parse_semver_tuple(version_value)
        if parsed_semver is None:
            errors.append(
                f"{relative_path}: [SPEC-VER-001] spec '**Version:**' header must be exact SemVer X.Y.Z "
                f"without '-draft' (found {version_value!r}) (P-SPEC-VERSION)"
            )
        elif parsed_semver < SPEC_MIN_VERSION:
            errors.append(
                f"{relative_path}: [SPEC-VER-001] spec version '{version_value}' must be >= 0.10.0 "
                "(P-SPEC-VERSION)"
            )
    if status_value is None:
        errors.append(
            f"{relative_path}: [SPEC-VER-001] spec must declare a '**Status:**' header (P-SPEC-VERSION)"
        )
    elif SPEC_STATUS_DRAFT_WORD_RE.search(status_value):
        errors.append(
            f"{relative_path}: [SPEC-VER-001] spec '**Status:**' must not declare draft status "
            f"(found {status_value!r}) (P-SPEC-VERSION)"
        )
    return version_value if parsed_semver is not None else None


def check_spec_versioning(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces P-SPEC-VERSION stable naming, >= 0.10.0 floor, zero -draft, and governance parity."""
    specs_dir = root / "docs" / "specs"
    root_posix = root.as_posix().rstrip("/") + "/"
    actual_spec_rels: set[str] = set()

    for path in sorted(files):
        if path.suffix != ".md":
            continue
        relative_path = _resolve_rel_path(path, root, rel_map, root_posix)
        if not relative_path.startswith("docs/specs/"):
            continue
        if path.parent != specs_dir:
            errors.append(
                f"{relative_path}: [SPEC-VER-001] nested spec subdirectories under docs/specs/ are "
                "forbidden; place specs directly at 'docs/specs/<nom|strat>-<topic>-spec.md' "
                "(P-SPEC-VERSION)"
            )
            continue
        actual_spec_rels.add(relative_path)
        family = parse_spec_filename(path.name)
        if family is None:
            errors.append(
                f"{relative_path}: [SPEC-VER-001] invalid spec filename; expected stable "
                "'<nom|strat>-<topic>-spec.md' without version suffix or '-draft' (P-SPEC-VERSION)"
            )
            continue
        check_spec_header(path, relative_path, errors, text_cache=text_cache)

    governance_path = root / "docs" / "spec-governance.md"
    if governance_path.is_file():
        gov_specs = set(DOC_SPEC_PATH_RE.findall(load_text(governance_path, text_cache)))
        for missing_spec in sorted(actual_spec_rels - gov_specs):
            errors.append(
                f"docs/spec-governance.md: [SPEC-VER-001] Classification Matrix missing "
                f"'{missing_spec}' (P-SPEC-VERSION). Fix: register '{missing_spec}' in docs/spec-governance.md"
            )
        for stale_spec in sorted(gov_specs - actual_spec_rels):
            errors.append(
                f"docs/spec-governance.md: [SPEC-VER-001] Classification Matrix references missing "
                f"spec '{stale_spec}' (P-SPEC-VERSION). Fix: remove stale row from docs/spec-governance.md"
            )


def validate_doc_svg_file(
    path: pathlib.Path,
    rel: str,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Validates one docs/assets/*.svg for XML syntax, accessibility metadata, and static safety."""
    try:
        raw_text = load_text(path, text_cache)
        root_elem = ET.fromstring(raw_text)
    except (OSError, ET.ParseError) as error:
        errors.append(f"{rel}: [SVG-MATRIX-001] invalid SVG XML ({error})")
        return

    root_tag = root_elem.tag.rsplit("}", 1)[-1]
    if root_tag != "svg":
        errors.append(f"{rel}: [SVG-MATRIX-001] expected <svg> root element (found <{root_tag}>)")
        return

    view_box = root_elem.attrib.get("viewBox", "")
    vb_match = SVG_VIEWBOX_RE.match(view_box)
    if vb_match is None or float(vb_match.group(1)) <= 0 or float(vb_match.group(2)) <= 0:
        errors.append(
            f"{rel}: [SVG-MATRIX-001] missing or invalid positive viewBox attribute ({view_box!r})"
        )

    if root_elem.attrib.get("role") != "img":
        errors.append(f'{rel}: [SVG-MATRIX-001] <svg> root must declare role="img"')

    has_title = False
    has_desc = False
    for elem in root_elem.iter():
        local_tag = elem.tag.rsplit("}", 1)[-1]
        lower_tag = local_tag.lower()
        if lower_tag in SVG_FORBIDDEN_TAGS:
            errors.append(f"{rel}: [SVG-MATRIX-001] forbidden active SVG element <{local_tag}>")
        if local_tag == "title" and (elem.text or "").strip():
            has_title = True
        elif local_tag == "desc" and (elem.text or "").strip():
            has_desc = True
        for attr_name, attr_val in elem.attrib.items():
            attr_local = attr_name.rsplit("}", 1)[-1]
            if attr_local.lower().startswith("on"):
                errors.append(
                    f"{rel}: [SVG-MATRIX-001] forbidden SVG inline event attribute '{attr_local}'"
                )
            if SVG_UNSAFE_VALUE_RE.search(attr_val) and attr_val not in SVG_ALLOWED_XMLNS:
                errors.append(
                    f"{rel}: [SVG-MATRIX-001] forbidden remote URL or javascript: scheme in "
                    f"attribute '{attr_local}'"
                )
        if elem.text and "javascript:" in elem.text.lower():
            errors.append(
                f"{rel}: [SVG-MATRIX-001] forbidden javascript: scheme inside <{local_tag}>"
            )

    if not has_title:
        errors.append(f"{rel}: [SVG-MATRIX-001] missing non-empty <title> element for accessibility")
    if not has_desc:
        errors.append(f"{rel}: [SVG-MATRIX-001] missing non-empty <desc> element for accessibility")


def collect_doc_svg_embeds(
    files: list[pathlib.Path],
    root: pathlib.Path,
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> dict[str, set[str]]:
    """Checks all Markdown SVG links under docs/ and returns map of embedded SVG -> doc paths."""
    embedded_by_svg: dict[str, set[str]] = defaultdict(set)
    docs_root = (root / "docs").resolve()
    resolved_root = root.resolve()
    root_posix = root.as_posix().rstrip("/") + "/"
    for path in files:
        if path.suffix != ".md":
            continue
        rel = _resolve_rel_path(path, root, rel_map, root_posix)
        if not rel.startswith("docs/"):
            continue
        text = load_text(path, text_cache)
        if ".svg" not in text:
            continue
        for bang, raw_target in DOC_SVG_REF_RE.findall(text):
            if raw_target.startswith(("http://", "https://")):
                continue
            target_path = (path.parent / raw_target).resolve()
            try:
                target_rel = target_path.relative_to(resolved_root).as_posix()
            except ValueError:
                errors.append(
                    f"{rel}: [SVG-MATRIX-001] SVG link escapes repository root ({raw_target!r})"
                )
                continue
            if not target_path.is_file():
                errors.append(
                    f"{rel}: [SVG-MATRIX-001] broken SVG reference '{raw_target}' "
                    f"(resolved '{target_rel}')"
                )
                continue
            if bang == "!" and target_path.is_relative_to(docs_root):
                embedded_by_svg[target_rel].add(rel)
    return embedded_by_svg


def check_svg_ownership_matrix(
    svg_rel_paths: set[str],
    embedded_by_svg: dict[str, set[str]],
    root: pathlib.Path,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces 1:1 parity between docs/assets/*.svg, codebase-map.md matrix, and spec-governance.md."""
    codebase_map_path = root / "docs" / "codebase-map.md"
    if not codebase_map_path.is_file():
        errors.append(
            f"docs/codebase-map.md: [SVG-MATRIX-001] missing codebase map for SVG ownership checks. "
            f"Fix: {_SVG_MATRIX_FIX}"
        )
    else:
        matrix_svgs: set[str] = set()
        for line_no, line in enumerate(load_text(codebase_map_path, text_cache).splitlines(), 1):
            row_match = SVG_MATRIX_ROW_RE.match(line)
            if row_match is None:
                continue
            svg_rel = row_match.group(1)
            if svg_rel in matrix_svgs:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [SVG-MATRIX-001] duplicate SVG Ownership "
                    f"Matrix row for '{svg_rel}'. Fix: {_SVG_MATRIX_FIX}"
                )
            matrix_svgs.add(svg_rel)
            cells = [cell.strip() for cell in row_match.group(2).strip().rstrip("|").split("|")]
            if len(cells) < 3:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [SVG-MATRIX-001] malformed SVG Ownership "
                    f"Matrix row for '{svg_rel}'. Fix: {_SVG_MATRIX_FIX}"
                )
                continue
            embedded_docs = BACKTICK_TOKEN_RE.findall(cells[1])
            triggers = BACKTICK_TOKEN_RE.findall(cells[2])
            if not embedded_docs:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [SVG-MATRIX-001] SVG '{svg_rel}' lists zero "
                    f"embedding docs. Fix: {_SVG_MATRIX_FIX}"
                )
            for doc_rel in embedded_docs:
                if not (root / doc_rel).is_file():
                    errors.append(
                        f"docs/codebase-map.md:{line_no}: [SVG-MATRIX-001] SVG '{svg_rel}' "
                        f"references missing doc '{doc_rel}'. Fix: {_SVG_MATRIX_FIX}"
                    )
                elif doc_rel not in embedded_by_svg.get(svg_rel, set()):
                    errors.append(
                        f"docs/codebase-map.md:{line_no}: [SVG-MATRIX-001] doc '{doc_rel}' does not "
                        f"embed '{svg_rel}'. Fix: {_SVG_MATRIX_FIX}"
                    )
            if not triggers:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [SVG-MATRIX-001] SVG '{svg_rel}' lists zero "
                    f"update trigger paths. Fix: {_SVG_MATRIX_FIX}"
                )
            for trigger_rel in triggers:
                normalized = trigger_rel.rstrip("/")
                if not normalized or not (root / normalized).exists():
                    errors.append(
                        f"docs/codebase-map.md:{line_no}: [SVG-MATRIX-001] SVG '{svg_rel}' has stale "
                        f"update trigger '{trigger_rel}' (update trigger path and verify diagram "
                        f"accuracy). Fix: {_SVG_MATRIX_FIX}"
                    )

        for missing_svg in sorted(svg_rel_paths - matrix_svgs):
            errors.append(
                f"docs/codebase-map.md: [SVG-MATRIX-001] SVG Ownership Matrix missing '{missing_svg}'. "
                f"Fix: {_SVG_MATRIX_FIX}"
            )
        for stale_svg in sorted(matrix_svgs - svg_rel_paths):
            errors.append(
                f"docs/codebase-map.md: [SVG-MATRIX-001] SVG Ownership Matrix references missing file "
                f"'{stale_svg}'. Fix: {_SVG_MATRIX_FIX}"
            )

    governance_path = root / "docs" / "spec-governance.md"
    if not governance_path.is_file():
        errors.append(
            f"docs/spec-governance.md: [SVG-MATRIX-001] missing governance matrix for SVG "
            f"classification. Fix: {_SVG_MATRIX_FIX}"
        )
    else:
        gov_svgs = set(DOC_SVG_PATH_RE.findall(load_text(governance_path, text_cache)))
        for missing_svg in sorted(svg_rel_paths - gov_svgs):
            errors.append(
                f"docs/spec-governance.md: [SVG-MATRIX-001] Classification Matrix missing "
                f"'{missing_svg}'. Fix: {_SVG_MATRIX_FIX}"
            )
        for stale_svg in sorted(gov_svgs - svg_rel_paths):
            errors.append(
                f"docs/spec-governance.md: [SVG-MATRIX-001] Classification Matrix references missing "
                f"file '{stale_svg}'. Fix: {_SVG_MATRIX_FIX}"
            )


def check_doc_svg_assets(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces SVG validity, safety, non-orphan embedding, and ownership-matrix parity."""
    root_posix = root.as_posix().rstrip("/") + "/"
    svg_rel_paths: set[str] = set()
    for path in files:
        if path.suffix != ".svg":
            continue
        rel = _resolve_rel_path(path, root, rel_map, root_posix)
        if not rel.startswith("docs/assets/"):
            continue
        svg_rel_paths.add(rel)
        validate_doc_svg_file(path, rel, errors, text_cache=text_cache)

    embedded_by_svg = collect_doc_svg_embeds(
        files, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    for svg_rel in sorted(svg_rel_paths):
        if not embedded_by_svg.get(svg_rel):
            errors.append(
                f"{svg_rel}: [SVG-MATRIX-001] orphaned diagram is not embedded via ![...](...) in "
                f"any docs/**/*.md. Fix: {_SVG_MATRIX_FIX}"
            )

    check_svg_ownership_matrix(svg_rel_paths, embedded_by_svg, root, errors, text_cache=text_cache)


def parse_plugin_nom_metadata(
    manifest_path: pathlib.Path,
    manifest_rel: str,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> dict[str, str] | None:
    """Extracts top-level id, name, version, origin, and required metadata from a plugin.nom file."""
    text = load_text(manifest_path, text_cache)
    brace_depth = 0
    fields: dict[str, str] = {}
    for line in text.splitlines():
        open_count, close_count = count_nom_braces(line)
        stripped = line.strip()
        if brace_depth == 1 and open_count == 0 and close_count == 0 and stripped:
            name_match = PLUGIN_NOM_NAME_FIELD_RE.match(stripped)
            if name_match is not None:
                raw_name = name_match.group(1)
                fields["name"] = raw_name.replace('\\"', '"').replace("\\\\", "\\")
            else:
                bare_match = PLUGIN_NOM_BARE_FIELD_RE.match(stripped)
                if bare_match is not None:
                    fields[bare_match.group(1)] = bare_match.group(2)
        brace_depth = max(0, brace_depth + open_count - close_count)

    missing_fields = [key for key in ("id", "name", "version", "origin") if key not in fields]
    if missing_fields:
        errors.append(
            f"{manifest_rel}: [VER-MATRIX-001] missing top-level plugin.nom field(s): "
            f"{', '.join(missing_fields)}"
        )
        return None
    if not SEMVER_EXACT_RE.match(fields["version"]):
        errors.append(
            f"{manifest_rel}: [VER-MATRIX-001] plugin version '{fields['version']}' must be exact SemVer X.Y.Z"
        )
    required_value = fields.get("required", "false")
    if required_value not in {"true", "false"}:
        errors.append(f"{manifest_rel}: [VER-MATRIX-001] invalid required boolean '{required_value}'")
        required_value = "false"
    return {
        "id": fields["id"],
        "name": fields["name"],
        "version": fields["version"],
        "origin": fields["origin"],
        "required": required_value,
        "manifest": manifest_rel,
    }


def collect_crate_versions(
    files: list[pathlib.Path],
    root: pathlib.Path,
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> tuple[dict[str, dict[str, str]], str | None]:
    """Collects crate names, resolved SemVer versions, scopes, and manifest paths from Cargo.toml files."""
    root_manifest = root / "Cargo.toml"
    root_table = load_toml_table(root_manifest, errors, root, text_cache)
    workspace = root_table.get("workspace") if isinstance(root_table, dict) else None
    if not isinstance(workspace, dict):
        errors.append("Cargo.toml: [VER-MATRIX-001] missing [workspace] table for crate version parity")
        return {}, None

    workspace_package = workspace.get("package")
    package_version = (
        workspace_package.get("version") if isinstance(workspace_package, dict) else None
    )
    if package_version is not None and (
        not isinstance(package_version, str) or not SEMVER_EXACT_RE.match(package_version)
    ):
        errors.append(
            f"Cargo.toml: [VER-MATRIX-001] [workspace.package].version must be exact SemVer X.Y.Z "
            f"(found {package_version!r})"
        )
        package_version = None

    workspace_metadata = workspace.get("metadata")
    stratomicon_metadata = (
        workspace_metadata.get("stratomicon") if isinstance(workspace_metadata, dict) else None
    )
    metadata_version = (
        stratomicon_metadata.get("version") if isinstance(stratomicon_metadata, dict) else None
    )
    if metadata_version is not None and (
        not isinstance(metadata_version, str) or not SEMVER_EXACT_RE.match(metadata_version)
    ):
        errors.append(
            "Cargo.toml: [VER-MATRIX-001] [workspace.metadata.stratomicon].version must be exact "
            f"SemVer X.Y.Z (found {metadata_version!r})"
        )
        metadata_version = None

    member_dirs = {
        entry.strip("/")
        for entry in (workspace.get("members") or [])
        if isinstance(entry, str) and entry.strip("/")
    }
    excluded_dirs = {
        entry.strip("/")
        for entry in (workspace.get("exclude") or [])
        if isinstance(entry, str) and entry.strip("/")
    }

    root_posix = root.as_posix().rstrip("/") + "/"
    discovered_manifests: dict[str, pathlib.Path] = {}
    for path in files:
        if path.name != "Cargo.toml":
            continue
        rel_path = _resolve_rel_path(path, root, rel_map, root_posix)
        if rel_path == "Cargo.toml":
            continue
        discovered_manifests[rel_path] = path

    for member_dir in sorted(member_dirs):
        member_rel = f"{member_dir}/Cargo.toml"
        if member_rel not in discovered_manifests:
            errors.append(
                f"Cargo.toml: [VER-MATRIX-001] listed workspace member manifest missing '{member_rel}'"
            )

    crates_by_name: dict[str, dict[str, str]] = {}
    any_member_inherits_workspace_version = False
    for manifest_rel, manifest_path in sorted(discovered_manifests.items()):
        crate_dir = manifest_rel.removesuffix("/Cargo.toml")
        if crate_dir in member_dirs:
            scope = "workspace"
        elif crate_dir in excluded_dirs:
            scope = "standalone"
        else:
            errors.append(
                f"{manifest_rel}: [VER-MATRIX-001] Cargo.toml is neither in Cargo.toml "
                "[workspace].members nor [workspace].exclude"
            )
            continue

        manifest_table = load_toml_table(manifest_path, errors, root, text_cache)
        package = manifest_table.get("package") if isinstance(manifest_table, dict) else None
        if not isinstance(package, dict):
            errors.append(f"{manifest_rel}: [VER-MATRIX-001] missing [package] table")
            continue
        crate_name = package.get("name")
        raw_version = package.get("version")
        if isinstance(raw_version, dict) and raw_version.get("workspace") is True:
            if scope == "workspace":
                any_member_inherits_workspace_version = True
            resolved_version = package_version
        elif isinstance(raw_version, str):
            resolved_version = raw_version
        else:
            resolved_version = None
        if not isinstance(crate_name, str) or not crate_name:
            errors.append(f"{manifest_rel}: [VER-MATRIX-001] missing [package].name")
            continue
        if resolved_version is None or not SEMVER_EXACT_RE.match(resolved_version):
            errors.append(
                f"{manifest_rel}: [VER-MATRIX-001] crate '{crate_name}' must resolve to exact "
                f"SemVer X.Y.Z (found {raw_version!r})"
            )
            continue
        if crate_name in crates_by_name:
            errors.append(f"{manifest_rel}: [VER-MATRIX-001] duplicate crate name '{crate_name}'")
            continue
        crates_by_name[crate_name] = {
            "version": resolved_version,
            "scope": scope,
            "manifest": manifest_rel,
        }

    if any_member_inherits_workspace_version:
        if package_version is None:
            errors.append(
                "Cargo.toml: [VER-MATRIX-001] [workspace.package].version must be exact SemVer X.Y.Z "
                "when workspace members set version.workspace = true"
            )
        elif metadata_version is not None and metadata_version != package_version:
            errors.append(
                f"Cargo.toml: [VER-MATRIX-001] [workspace.metadata.stratomicon].version "
                f"({metadata_version!r}) must match [workspace.package].version ({package_version!r})"
            )
        workspace_version = package_version
    else:
        if package_version is not None:
            errors.append(
                "Cargo.toml: [VER-MATRIX-001] [workspace.package].version is unused (no member sets "
                "version.workspace = true); remove it and store the baseline in "
                "[workspace.metadata.stratomicon].version"
            )
        if metadata_version is None:
            errors.append(
                "Cargo.toml: [VER-MATRIX-001] [workspace.metadata.stratomicon].version must be exact "
                "SemVer X.Y.Z when no workspace member inherits version.workspace = true"
            )
        workspace_version = metadata_version if metadata_version is not None else package_version

    return crates_by_name, workspace_version


def collect_plugin_versions(
    files: list[pathlib.Path],
    root: pathlib.Path,
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> dict[str, dict[str, str]]:
    """Collects plugin manifests under plugins/**/plugin.nom keyed by plugin ID."""
    root_posix = root.as_posix().rstrip("/") + "/"
    plugins_by_id: dict[str, dict[str, str]] = {}
    for path in sorted(files):
        if path.name != "plugin.nom":
            continue
        rel_path = _resolve_rel_path(path, root, rel_map, root_posix)
        if not rel_path.startswith("plugins/"):
            continue
        metadata = parse_plugin_nom_metadata(path, rel_path, errors, text_cache=text_cache)
        if metadata is None:
            continue
        plugin_id = metadata["id"]
        if plugin_id in plugins_by_id:
            errors.append(
                f"{rel_path}: [VER-MATRIX-001] duplicate plugin id '{plugin_id}' "
                f"(already declared in '{plugins_by_id[plugin_id]['manifest']}')"
            )
            continue
        plugins_by_id[plugin_id] = metadata
    return plugins_by_id


def collect_spec_versions(
    files: list[pathlib.Path],
    root: pathlib.Path,
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> dict[str, dict[str, str]]:
    """Collects stable specification documents under docs/specs/*.md keyed by spec ID."""
    specs_dir = root / "docs" / "specs"
    root_posix = root.as_posix().rstrip("/") + "/"
    specs_by_id: dict[str, dict[str, str]] = {}
    for path in sorted(files):
        if path.suffix != ".md" or path.parent != specs_dir:
            continue
        rel_path = _resolve_rel_path(path, root, rel_map, root_posix)
        spec_id = parse_spec_filename(path.name)
        if spec_id is None:
            continue
        lines = read_spec_header_lines(path, text_cache=text_cache)
        _title, version_value, _status = extract_spec_header(lines)
        if version_value is None or parse_semver_tuple(version_value) is None:
            errors.append(
                f"{rel_path}: [VER-MATRIX-001] unable to parse exact SemVer '**Version:**' header "
                "for version matrix"
            )
            continue
        specs_by_id[spec_id] = {
            "version": version_value,
            "document": rel_path,
        }
    return specs_by_id


def parse_codebase_map_version_matrix(
    root: pathlib.Path,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> tuple[dict[str, dict[str, str]], dict[str, dict[str, str]], dict[str, dict[str, str]]]:
    """Parses Section 1.2 Crates, Plugins, and Specs Version Matrix tables from docs/codebase-map.md."""
    codebase_map_path = root / "docs" / "codebase-map.md"
    if not codebase_map_path.is_file():
        errors.append(
            f"docs/codebase-map.md: [VER-MATRIX-001] missing codebase map for version matrix parity. "
            f"Fix: {_VER_MATRIX_FIX}"
        )
        return {}, {}, {}

    lines = load_text(codebase_map_path, text_cache).splitlines()
    in_section = False
    found_section = False
    active_table: str | None = None
    doc_crates: dict[str, dict[str, str]] = {}
    doc_plugins: dict[str, dict[str, str]] = {}
    doc_specs: dict[str, dict[str, str]] = {}

    for line_no, line in enumerate(lines, 1):
        stripped = line.strip()
        if stripped == VERSION_MATRIX_HEADING:
            in_section = True
            found_section = True
            active_table = None
            continue
        if not in_section:
            continue
        if stripped.startswith(("## ", "### ")):
            break
        if stripped == CRATE_MATRIX_HEADER:
            active_table = "crates"
            continue
        if stripped == PLUGIN_MATRIX_HEADER:
            active_table = "plugins"
            continue
        if stripped == SPEC_MATRIX_HEADER:
            active_table = "specs"
            continue
        if not stripped.startswith("|") or stripped.startswith("| :---"):
            continue

        if active_table == "crates":
            row_match = CRATE_MATRIX_ROW_RE.match(stripped)
            if row_match is None:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] malformed Crates Version Matrix row"
                )
                continue
            crate_name, version, scope, manifest_rel, link_target = row_match.groups()
            if link_target != f"../{manifest_rel}":
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] crate '{crate_name}' manifest "
                    f"link '{link_target}' must match '../{manifest_rel}'"
                )
            if crate_name in doc_crates:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] duplicate Crates Version "
                    f"Matrix row for '{crate_name}'"
                )
                continue
            doc_crates[crate_name] = {
                "version": version,
                "scope": scope,
                "manifest": manifest_rel,
            }
        elif active_table == "plugins":
            row_match = PLUGIN_MATRIX_ROW_RE.match(stripped)
            if row_match is None:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] malformed Plugins Version Matrix row"
                )
                continue
            plugin_id, display_name, version, origin, required, manifest_rel, link_target = (
                row_match.groups()
            )
            if link_target != f"../{manifest_rel}":
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] plugin '{plugin_id}' manifest "
                    f"link '{link_target}' must match '../{manifest_rel}'"
                )
            if plugin_id in doc_plugins:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] duplicate Plugins Version "
                    f"Matrix row for '{plugin_id}'"
                )
                continue
            doc_plugins[plugin_id] = {
                "name": display_name.strip(),
                "version": version,
                "origin": origin,
                "required": required,
                "manifest": manifest_rel,
            }
        elif active_table == "specs":
            row_match = SPEC_MATRIX_ROW_RE.match(stripped)
            if row_match is None:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] malformed Specs Version Matrix row"
                )
                continue
            spec_id, category, version, doc_rel, link_target = row_match.groups()
            expected_doc = f"docs/specs/{spec_id}.md"
            expected_link = f"specs/{spec_id}.md"
            if doc_rel != expected_doc or link_target != expected_link:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] spec '{spec_id}' document "
                    f"link must be '[`{expected_doc}`]({expected_link})'"
                )
            parsed_semver = parse_semver_tuple(version)
            if parsed_semver is None or parsed_semver < SPEC_MIN_VERSION:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] spec '{spec_id}' version "
                    f"'{version}' must be exact SemVer >= 0.10.0"
                )
            if spec_id in doc_specs:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: [VER-MATRIX-001] duplicate Specs Version "
                    f"Matrix row for '{spec_id}'"
                )
                continue
            doc_specs[spec_id] = {
                "category": category,
                "version": version,
                "document": doc_rel,
            }

    if not found_section:
        errors.append(
            f"docs/codebase-map.md: [VER-MATRIX-001] missing '{VERSION_MATRIX_HEADING}' section. "
            f"Fix: {_VER_MATRIX_FIX}"
        )
    return doc_crates, doc_plugins, doc_specs


def check_version_mirrors(
    root: pathlib.Path,
    crates: dict[str, dict[str, str]],
    plugins: dict[str, dict[str, str]],
    workspace_version: str | None,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Verifies companion app/frontend/README version mirrors, Core whitelist, and PDF WASM ABI version."""
    app_crate = crates.get("stratomicon-app")
    if app_crate is not None:
        tauri_conf_path = root / "crates" / "stratomicon-app" / "tauri.conf.json"
        if not tauri_conf_path.is_file():
            errors.append(
                "crates/stratomicon-app/tauri.conf.json: [VER-MATRIX-001] missing Tauri config"
            )
        else:
            try:
                tauri_conf = json.loads(load_text(tauri_conf_path, text_cache))
            except json.JSONDecodeError as error:
                errors.append(
                    f"crates/stratomicon-app/tauri.conf.json: [VER-MATRIX-001] invalid JSON ({error})"
                )
            else:
                tauri_version = tauri_conf.get("version") if isinstance(tauri_conf, dict) else None
                if tauri_version != app_crate["version"]:
                    errors.append(
                        f"crates/stratomicon-app/tauri.conf.json: [VER-MATRIX-001] version "
                        f"{tauri_version!r} must match stratomicon-app version "
                        f"'{app_crate['version']}'. Fix: {_VER_MATRIX_FIX}"
                    )

    if workspace_version is not None:
        index_html_path = root / "frontend" / "index.html"
        if index_html_path.is_file():
            index_match = VAULT_MANAGER_VERSION_RE.search(load_text(index_html_path, text_cache))
            if index_match is None or index_match.group(1) != workspace_version:
                found = index_match.group(1) if index_match is not None else None
                errors.append(
                    f"frontend/index.html: [VER-MATRIX-001] #vault-manager-version ({found!r}) "
                    f"must match workspace version '{workspace_version}'. Fix: {_VER_MATRIX_FIX}"
                )

        vault_js_path = root / "frontend" / "views" / "vault.js"
        if vault_js_path.is_file():
            vault_match = VAULT_JS_CORE_VERSION_RE.search(load_text(vault_js_path, text_cache))
            if vault_match is None or vault_match.group(1) != workspace_version:
                found = vault_match.group(1) if vault_match is not None else None
                errors.append(
                    f"frontend/views/vault.js: [VER-MATRIX-001] coreVersion fallback ({found!r}) "
                    f"must match workspace version '{workspace_version}'. Fix: {_VER_MATRIX_FIX}"
                )

        readme_path = root / "README.md"
        if readme_path.is_file():
            readme_match = README_VERSION_RE.search(load_text(readme_path, text_cache))
            if readme_match is None or readme_match.group(1) != workspace_version:
                found = readme_match.group(1) if readme_match is not None else None
                errors.append(
                    f"README.md: [VER-MATRIX-001] development version note ({found!r}) "
                    f"must match workspace version '{workspace_version}'. Fix: {_VER_MATRIX_FIX}"
                )

    build_rs_path = root / "crates" / "stratomicon-app" / "build.rs"
    if build_rs_path.is_file():
        expected_core_ids = sorted(
            plugin_id
            for plugin_id, metadata in plugins.items()
            if metadata["manifest"].startswith("plugins/core/")
        )
        whitelist_match = ALLOWED_CORE_PLUGIN_IDS_RE.search(load_text(build_rs_path, text_cache))
        if whitelist_match is None:
            errors.append(
                "crates/stratomicon-app/build.rs: [VER-MATRIX-001] missing ALLOWED_CORE_PLUGIN_IDS allowlist"
            )
        else:
            actual_core_ids = sorted(QUOTED_STRING_LITERAL_RE.findall(whitelist_match.group(1)))
            if actual_core_ids != expected_core_ids:
                errors.append(
                    "crates/stratomicon-app/build.rs: [VER-MATRIX-001] ALLOWED_CORE_PLUGIN_IDS "
                    f"{actual_core_ids} must match plugins/core/*/plugin.nom IDs {expected_core_ids}"
                )

    pdf_crate = crates.get("stratomicon-pdf-toolkit")
    if pdf_crate is not None:
        abi_path = root / "plugins" / "core" / "app-pdf" / "wasm" / "src" / "abi.rs"
        if not abi_path.is_file():
            errors.append(
                "plugins/core/app-pdf/wasm/src/abi.rs: [VER-MATRIX-001] missing PDF WASM ABI source"
            )
        else:
            abi_match = PDF_WASM_PLUGIN_INFO_RE.search(load_text(abi_path, text_cache))
            if abi_match is None:
                errors.append(
                    "plugins/core/app-pdf/wasm/src/abi.rs: [VER-MATRIX-001] missing PLUGIN_INFO_JSON literal"
                )
            else:
                try:
                    info_payload = json.loads(abi_match.group(1))
                except json.JSONDecodeError as error:
                    errors.append(
                        f"plugins/core/app-pdf/wasm/src/abi.rs: [VER-MATRIX-001] invalid PLUGIN_INFO_JSON ({error})"
                    )
                else:
                    abi_version = info_payload.get("version") if isinstance(info_payload, dict) else None
                    abi_plugin_id = (
                        info_payload.get("pluginId") if isinstance(info_payload, dict) else None
                    )
                    if abi_plugin_id != "app-pdf":
                        errors.append(
                            f"plugins/core/app-pdf/wasm/src/abi.rs: [VER-MATRIX-001] PLUGIN_INFO_JSON "
                            f"pluginId {abi_plugin_id!r} must equal 'app-pdf'"
                        )
                    if abi_version != pdf_crate["version"]:
                        errors.append(
                            f"plugins/core/app-pdf/wasm/src/abi.rs: [VER-MATRIX-001] PLUGIN_INFO_JSON "
                            f"version {abi_version!r} must match stratomicon-pdf-toolkit version "
                            f"'{pdf_crate['version']}'. Fix: {_VER_MATRIX_FIX}"
                        )


def check_crate_and_plugin_version_matrix(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces 1:1 parity between docs/codebase-map.md Section 1.2 and crate/plugin/spec files."""
    actual_crates, workspace_version = collect_crate_versions(
        files, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    actual_plugins = collect_plugin_versions(
        files, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    actual_specs = collect_spec_versions(
        files, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    doc_crates, doc_plugins, doc_specs = parse_codebase_map_version_matrix(
        root, errors, text_cache=text_cache
    )

    for missing_crate in sorted(set(actual_crates) - set(doc_crates)):
        errors.append(
            f"docs/codebase-map.md: [VER-MATRIX-001] Crates Version Matrix missing "
            f"'{missing_crate}' (version '{actual_crates[missing_crate]['version']}'). "
            f"Fix: {_VER_MATRIX_FIX}"
        )
    for stale_crate in sorted(set(doc_crates) - set(actual_crates)):
        errors.append(
            f"docs/codebase-map.md: [VER-MATRIX-001] Crates Version Matrix references unknown "
            f"crate '{stale_crate}'. Fix: {_VER_MATRIX_FIX}"
        )
    for crate_name in sorted(set(actual_crates) & set(doc_crates)):
        actual = actual_crates[crate_name]
        documented = doc_crates[crate_name]
        for field in ("version", "scope", "manifest"):
            if documented[field] != actual[field]:
                errors.append(
                    f"docs/codebase-map.md: [VER-MATRIX-001] crate '{crate_name}' {field} "
                    f"'{documented[field]}' does not match manifest '{actual[field]}'. "
                    f"Fix: {_VER_MATRIX_FIX}"
                )

    for missing_plugin in sorted(set(actual_plugins) - set(doc_plugins)):
        errors.append(
            f"docs/codebase-map.md: [VER-MATRIX-001] Plugins Version Matrix missing "
            f"'{missing_plugin}' (version '{actual_plugins[missing_plugin]['version']}'). "
            f"Fix: {_VER_MATRIX_FIX}"
        )
    for stale_plugin in sorted(set(doc_plugins) - set(actual_plugins)):
        errors.append(
            f"docs/codebase-map.md: [VER-MATRIX-001] Plugins Version Matrix references unknown "
            f"plugin '{stale_plugin}'. Fix: {_VER_MATRIX_FIX}"
        )
    for plugin_id in sorted(set(actual_plugins) & set(doc_plugins)):
        actual = actual_plugins[plugin_id]
        documented = doc_plugins[plugin_id]
        for field in ("name", "version", "origin", "required", "manifest"):
            if documented[field] != actual[field]:
                errors.append(
                    f"docs/codebase-map.md: [VER-MATRIX-001] plugin '{plugin_id}' {field} "
                    f"'{documented[field]}' does not match manifest '{actual[field]}'. "
                    f"Fix: {_VER_MATRIX_FIX}"
                )

    for missing_spec in sorted(set(actual_specs) - set(doc_specs)):
        errors.append(
            f"docs/codebase-map.md: [VER-MATRIX-001] Specs Version Matrix missing "
            f"'{missing_spec}' (version '{actual_specs[missing_spec]['version']}'). "
            f"Fix: {_VER_MATRIX_FIX}"
        )
    for stale_spec in sorted(set(doc_specs) - set(actual_specs)):
        errors.append(
            f"docs/codebase-map.md: [VER-MATRIX-001] Specs Version Matrix references unknown "
            f"spec '{stale_spec}'. Fix: {_VER_MATRIX_FIX}"
        )
    for spec_id in sorted(set(actual_specs) & set(doc_specs)):
        actual = actual_specs[spec_id]
        documented = doc_specs[spec_id]
        for field in ("version", "document"):
            if documented[field] != actual[field]:
                errors.append(
                    f"docs/codebase-map.md: [VER-MATRIX-001] spec '{spec_id}' {field} "
                    f"'{documented[field]}' does not match spec file '{actual[field]}'. "
                    f"Fix: {_VER_MATRIX_FIX}"
                )

    check_version_mirrors(
        root, actual_crates, actual_plugins, workspace_version, errors, text_cache=text_cache
    )


def parse_pinned_rust_toolchain(
    root: pathlib.Path,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> str | None:
    """Validates rust-toolchain.toml and returns its exact pinned X.Y.Z channel."""
    toolchain_path = root / RUST_TOOLCHAIN_FILENAME
    if not toolchain_path.is_file():
        errors.append(f"{RUST_TOOLCHAIN_FILENAME}: missing pinned Rust toolchain manifest")
        return None
    table = load_toml_table(toolchain_path, errors, root, text_cache)
    toolchain = table.get("toolchain") if isinstance(table, dict) else None
    if not isinstance(toolchain, dict):
        errors.append(f"{RUST_TOOLCHAIN_FILENAME}: missing [toolchain] table")
        return None

    channel = toolchain.get("channel")
    if not isinstance(channel, str) or not SEMVER_EXACT_RE.match(channel):
        errors.append(
            f"{RUST_TOOLCHAIN_FILENAME}: toolchain.channel must be an exact X.Y.Z release "
            f"(found {channel!r})"
        )
        channel = None

    components = toolchain.get("components")
    actual_components = (
        {item for item in components if isinstance(item, str)}
        if isinstance(components, list)
        else set()
    )
    for missing_component in sorted(REQUIRED_TOOLCHAIN_COMPONENTS - actual_components):
        errors.append(
            f"{RUST_TOOLCHAIN_FILENAME}: toolchain.components missing '{missing_component}'"
        )

    targets = toolchain.get("targets")
    actual_targets = (
        {item for item in targets if isinstance(item, str)}
        if isinstance(targets, list)
        else set()
    )
    for missing_target in sorted(REQUIRED_TOOLCHAIN_TARGETS - actual_targets):
        errors.append(
            f"{RUST_TOOLCHAIN_FILENAME}: toolchain.targets missing '{missing_target}'"
        )
    return channel


def check_excluded_crate_manifest_hardening(
    manifest_rel: str,
    manifest_table: dict[str, object],
    expected_channel: str | None,
    errors: list[str],
) -> None:
    """Verifies an excluded standalone Rust crate pins rust-version and enforces strict lints."""
    package = manifest_table.get("package")
    rust_version = package.get("rust-version") if isinstance(package, dict) else None
    if expected_channel is not None and rust_version != expected_channel:
        errors.append(
            f"{manifest_rel}: package.rust-version must match pinned toolchain "
            f"'{expected_channel}' (found {rust_version!r})"
        )

    lints = manifest_table.get("lints")
    clippy_lints = lints.get("clippy") if isinstance(lints, dict) else None
    if not isinstance(clippy_lints, dict):
        errors.append(f"{manifest_rel}: missing [lints.clippy] table")
        return
    for required_deny in ("expect_used", "panic", "unwrap_used"):
        if clippy_lints.get(required_deny) != "deny":
            errors.append(f'{manifest_rel}: [lints.clippy] must set {required_deny} = "deny"')
    for required_group in ("all", "pedantic"):
        if required_group not in clippy_lints:
            errors.append(f"{manifest_rel}: [lints.clippy] missing '{required_group}' lint group")


def check_cargo_toolchain_and_lint_parity(
    root: pathlib.Path,
    expected_channel: str | None,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Verifies Cargo.toml, workspace members, and excluded crates enforce rust-version and lints."""
    root_table = load_toml_table(root / "Cargo.toml", errors, root, text_cache)
    workspace = root_table.get("workspace") if isinstance(root_table, dict) else None
    if not isinstance(workspace, dict):
        return

    workspace_package = workspace.get("package")
    workspace_rust_version = (
        workspace_package.get("rust-version") if isinstance(workspace_package, dict) else None
    )
    if expected_channel is not None and workspace_rust_version != expected_channel:
        errors.append(
            f"Cargo.toml: [workspace.package].rust-version must match pinned toolchain "
            f"'{expected_channel}' (found {workspace_rust_version!r})"
        )

    members = workspace.get("members")
    if isinstance(members, list):
        for member in members:
            if not isinstance(member, str):
                continue
            member_rel = f"{member.strip('/')}/Cargo.toml"
            member_table = load_toml_table(root / member_rel, errors, root, text_cache)
            if member_table is None:
                continue
            package = member_table.get("package")
            rust_version = package.get("rust-version") if isinstance(package, dict) else None
            if not isinstance(rust_version, dict) or rust_version.get("workspace") is not True:
                errors.append(f"{member_rel}: package must set rust-version.workspace = true")
            lints = member_table.get("lints")
            if not isinstance(lints, dict) or lints.get("workspace") is not True:
                errors.append(f"{member_rel}: manifest must set [lints] workspace = true")

    excludes = workspace.get("exclude")
    if isinstance(excludes, list):
        for exclude in excludes:
            if not isinstance(exclude, str):
                continue
            manifest_rel = f"{exclude.strip('/')}/Cargo.toml"
            manifest_path = root / manifest_rel
            if not manifest_path.is_file():
                continue
            manifest_table = load_toml_table(manifest_path, errors, root, text_cache)
            if manifest_table is not None:
                check_excluded_crate_manifest_hardening(
                    manifest_rel, manifest_table, expected_channel, errors
                )


def check_ci_workflow_pinning(
    root: pathlib.Path,
    expected_channel: str | None,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Verifies .github/workflows/ci.yml pins Rust and TypeScript toolchains and runs strict gates."""
    ci_path = root / CI_WORKFLOW_REL_PATH
    if not ci_path.is_file():
        return
    text = load_text(ci_path, text_cache)
    if CI_FLOATING_RUST_RE.search(text):
        errors.append(
            f"{CI_WORKFLOW_REL_PATH}: floating dtolnay/rust-toolchain channel is forbidden; "
            f"read {RUST_TOOLCHAIN_FILENAME} or pin an exact release"
        )
    reads_toolchain_file = RUST_TOOLCHAIN_FILENAME in text
    pins_exact_channel = (
        expected_channel is not None and f"dtolnay/rust-toolchain@{expected_channel}" in text
    )
    if not reads_toolchain_file and not pins_exact_channel:
        errors.append(
            f"{CI_WORKFLOW_REL_PATH}: must source pinned Rust toolchain from "
            f"{RUST_TOOLCHAIN_FILENAME} or pin matching channel"
        )
    if CI_UNPINNED_TYPESCRIPT_RE.search(text):
        errors.append(
            f"{CI_WORKFLOW_REL_PATH}: unpinned 'npm install -g typescript' is forbidden; "
            "pin an exact version (typescript@X.Y.Z)"
        )
    if CI_DEPRECATED_NODE20_ACTIONS_RE.search(text):
        errors.append(
            f"{CI_WORKFLOW_REL_PATH}: deprecated Node 20 GitHub Action major version detected; "
            "use Node 24 releases (v7+)"
        )
    if "timeout-minutes:" not in text:
        errors.append(f"{CI_WORKFLOW_REL_PATH}: CI jobs must set explicit timeout-minutes")
    for required_component in sorted(REQUIRED_TOOLCHAIN_COMPONENTS):
        if required_component not in text:
            errors.append(
                f"{CI_WORKFLOW_REL_PATH}: Rust toolchain step must install '{required_component}'"
            )
    for required_target in sorted(REQUIRED_TOOLCHAIN_TARGETS):
        if required_target not in text:
            errors.append(
                f"{CI_WORKFLOW_REL_PATH}: Rust toolchain step must install target '{required_target}'"
            )
    if "./scripts/verify.sh --full" not in text:
        errors.append(f"{CI_WORKFLOW_REL_PATH}: must execute './scripts/verify.sh --full'")

    plugin_wf_path = root / PLUGIN_VERIFY_WORKFLOW_REL_PATH
    if plugin_wf_path.is_file():
        plugin_wf_text = load_text(plugin_wf_path, text_cache)
        if CI_FLOATING_RUST_RE.search(plugin_wf_text):
            errors.append(
                f"{PLUGIN_VERIFY_WORKFLOW_REL_PATH}: floating dtolnay/rust-toolchain channel is forbidden"
            )
        if RUST_TOOLCHAIN_FILENAME not in plugin_wf_text:
            errors.append(
                f"{PLUGIN_VERIFY_WORKFLOW_REL_PATH}: must source pinned Rust toolchain from {RUST_TOOLCHAIN_FILENAME}"
            )
        if CI_UNPINNED_TYPESCRIPT_RE.search(plugin_wf_text):
            errors.append(
                f"{PLUGIN_VERIFY_WORKFLOW_REL_PATH}: unpinned 'npm install -g typescript' is forbidden"
            )
        if CI_DEPRECATED_NODE20_ACTIONS_RE.search(plugin_wf_text):
            errors.append(
                f"{PLUGIN_VERIFY_WORKFLOW_REL_PATH}: deprecated Node 20 GitHub Action major version detected"
            )
        if "timeout-minutes:" not in plugin_wf_text:
            errors.append(
                f"{PLUGIN_VERIFY_WORKFLOW_REL_PATH}: CI jobs must set explicit timeout-minutes"
            )


def _extract_shell_commands(function_body: str, command_prefix: str) -> list[str]:
    """Joins backslash-continued lines in a shell function and returns commands matching prefix."""
    logical_lines: list[str] = []
    buffer = ""
    for raw_line in function_body.splitlines():
        stripped = raw_line.strip()
        if not buffer and (not stripped or stripped.startswith("#")):
            continue
        if stripped.endswith("\\"):
            buffer = f"{buffer} {stripped[:-1].strip()}".strip()
        else:
            combined = f"{buffer} {stripped}".strip()
            buffer = ""
            if combined:
                logical_lines.append(combined)
    if buffer:
        logical_lines.append(buffer)
    matched: list[str] = []
    for line in logical_lines:
        unwrapped = VERIFY_TIMEOUT_WRAPPER_RE.sub("", line, count=1)
        if unwrapped.startswith(command_prefix):
            matched.append(unwrapped)
    return matched


def check_verify_script_parity(
    root: pathlib.Path,
    errors: list[str],
    preloaded_js: dict[str, str] | None = None,
    specifiers_by_rel: dict[str, list[str]] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
    all_files: list[pathlib.Path] | None = None,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> None:
    """Verifies scripts/verify.sh enforces --all-targets and -D warnings on host and cross Clippy."""
    verify_path = root / VERIFY_SCRIPT_REL_PATH
    if not verify_path.is_file():
        errors.append(f"{VERIFY_SCRIPT_REL_PATH}: missing verification gate runner")
        return
    text = load_text(verify_path, text_cache)

    host_body = extract_brace_block(text, "run_clippy_checks()")
    if not host_body:
        errors.append(f"{VERIFY_SCRIPT_REL_PATH}: missing run_clippy_checks() function")
    else:
        host_commands = _extract_shell_commands(host_body, "cargo clippy")
        if not host_commands:
            errors.append(f"{VERIFY_SCRIPT_REL_PATH}: run_clippy_checks() contains no cargo clippy call")
        for command in host_commands:
            if "-- -D warnings" not in command:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: run_clippy_checks() command missing '-- -D warnings': {command}"
                )
            if "--target wasm32-unknown-unknown" not in command and "--all-targets" not in command:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: run_clippy_checks() command missing '--all-targets': {command}"
                )

    cross_body = extract_brace_block(text, "run_cross_clippy_checks()")
    if not cross_body:
        errors.append(f"{VERIFY_SCRIPT_REL_PATH}: missing run_cross_clippy_checks() function")
    else:
        cross_commands = _extract_shell_commands(cross_body, "cargo clippy")
        if not cross_commands:
            errors.append(
                f"{VERIFY_SCRIPT_REL_PATH}: run_cross_clippy_checks() contains no cargo clippy call"
            )
        for command in cross_commands:
            if "--all-targets" not in command:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: run_cross_clippy_checks() command missing '--all-targets': {command}"
                )
            if "--target" not in command:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: run_cross_clippy_checks() command missing '--target': {command}"
                )
            if "-- -D warnings" not in command:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: run_cross_clippy_checks() command missing '-- -D warnings': {command}"
                )

    tests_body = extract_brace_block(text, "run_rust_tests()")
    if not tests_body:
        errors.append(f"{VERIFY_SCRIPT_REL_PATH}: missing run_rust_tests() function")
    else:
        test_commands = _extract_shell_commands(tests_body, "cargo test")
        if not test_commands:
            errors.append(f"{VERIFY_SCRIPT_REL_PATH}: run_rust_tests() contains no cargo test call")
        for command in test_commands:
            if "--no-fail-fast" not in command:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: run_rust_tests() command missing '--no-fail-fast' "
                    f"(hides downstream Windows crate failures): {command}"
                )

    frontend_body = extract_brace_block(text, "run_frontend_tests()")
    if frontend_body:
        node_commands = _extract_shell_commands(frontend_body, "node --test")
        if not node_commands:
            errors.append(
                f"{VERIFY_SCRIPT_REL_PATH}: run_frontend_tests() contains no node --test call"
            )
        for command in node_commands:
            if "--test-force-exit" not in command:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: run_frontend_tests() node --test command missing "
                    f"'--test-force-exit' (leaked timers/ports hang forever): {command}"
                )
            if "--test-timeout=" not in command:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: run_frontend_tests() node --test command missing "
                    f"'--test-timeout=': {command}"
                )

    frontend_tests_dir = root / "tests" / "frontend"
    if frontend_tests_dir.is_dir():
        impact_path = root / IMPACT_SCOPE_SCRIPT_REL_PATH
        if not impact_path.is_file():
            errors.append(
                f"{IMPACT_SCOPE_SCRIPT_REL_PATH}: missing automated change-impact resolver required "
                f"by {VERIFY_SCRIPT_REL_PATH}"
            )
        else:
            if "scripts/impact-scope.py" not in text:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: must delegate scoped verification to scripts/impact-scope.py"
                )
            spec = importlib.util.spec_from_file_location("stratomicon_impact_scope", impact_path)
            if spec is None or spec.loader is None:
                errors.append(
                    f"{IMPACT_SCOPE_SCRIPT_REL_PATH}: failed to load module for coverage check"
                )
            else:
                impact_mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(impact_mod)
                coverage_fn = impact_mod.verify_frontend_test_coverage
                params = inspect.signature(coverage_fn).parameters
                if "specifiers_by_rel" in params:
                    merged_specs = dict(specifiers_by_rel) if specifiers_by_rel is not None else {}
                    if all_files is not None and text_cache is not None:
                        root_posix = root.as_posix().rstrip("/") + "/"
                        for path in all_files:
                            if path.suffix != ".mjs":
                                continue
                            rel = _resolve_rel_path(path, root, rel_map, root_posix)
                            if rel in merged_specs or not rel.startswith(
                                ("tests/frontend/", "sdk/plugin-test-host/")
                            ):
                                continue
                            raw_mjs = load_text(path, text_cache)
                            if "import" in raw_mjs or "export" in raw_mjs:
                                merged_specs[rel] = extract_js_import_specifiers(
                                    strip_js_comments(raw_mjs)
                                )
                            else:
                                merged_specs[rel] = []
                    coverage_errors = coverage_fn(
                        root,
                        preloaded_js=preloaded_js,
                        specifiers_by_rel=merged_specs or None,
                    )
                else:
                    merged_preloaded = dict(preloaded_js) if preloaded_js is not None else None
                    if (
                        merged_preloaded is not None
                        and all_files is not None
                        and text_cache is not None
                    ):
                        root_posix = root.as_posix().rstrip("/") + "/"
                        for path in all_files:
                            if path.suffix != ".mjs":
                                continue
                            rel = _resolve_rel_path(path, root, rel_map, root_posix)
                            if rel in merged_preloaded or not rel.startswith(
                                ("tests/frontend/", "sdk/plugin-test-host/")
                            ):
                                continue
                            raw_mjs = load_text(path, text_cache)
                            merged_preloaded[rel] = (
                                strip_js_comments(raw_mjs)
                                if ("import" in raw_mjs or "export" in raw_mjs)
                                else raw_mjs
                            )
                    coverage_errors = coverage_fn(root, preloaded_js=merged_preloaded)
                errors.extend(coverage_errors)


def check_toolchain_and_ci_parity(
    errors: list[str],
    root: pathlib.Path = ROOT,
    preloaded_js: dict[str, str] | None = None,
    specifiers_by_rel: dict[str, list[str]] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
    all_files: list[pathlib.Path] | None = None,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces pinned Rust toolchain, MSRV/lint parity across crates, and deterministic CI config."""
    expected_channel = parse_pinned_rust_toolchain(root, errors, text_cache=text_cache)
    check_cargo_toolchain_and_lint_parity(root, expected_channel, errors, text_cache=text_cache)
    check_ci_workflow_pinning(root, expected_channel, errors, text_cache=text_cache)
    check_verify_script_parity(
        root,
        errors,
        preloaded_js=preloaded_js,
        specifiers_by_rel=specifiers_by_rel,
        text_cache=text_cache,
        all_files=all_files,
        rel_map=rel_map,
    )
