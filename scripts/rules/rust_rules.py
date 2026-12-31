# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Rust core rules, internal module DAG cycle detection, platform-gated test helpers, and cross-OS checks."""

from __future__ import annotations

from collections import defaultdict
import pathlib
import re
import sys

sys.dont_write_bytecode = True

from .rust_scanner import (
    _ASCII_IDENT_CHARS,
    _get_parsed_rust_items,
    _get_rust_scanned,
    _iter_balanced_calls,
    _mask_rust_os_gated_blocks,
    _split_top_level_commas,
    build_line_offsets,
    mask_rust_non_code,
    offset_to_line,
    split_rust_production_text,
)
from .workspace import (
    ADVISORY_PROD_LINE_LIMIT,
    ROOT,
    _resolve_rel_path,
    find_cycles,
    load_text,
)

CORE_LIB_CRATES = (
    "crates/stratomicon-library/src",
    "crates/stratomicon-plugin/src",
    "crates/stratomicon-ruleset/src",
    "crates/stratomicon-core/src",
    "crates/stratomicon-protocol/src",
)

RUST_DEBUG_MACRO_RE = re.compile(r"\b(?:println|eprintln|dbg)!")
RUST_ALLOW_ATTR_RE = re.compile(r"#!?\[allow\(")
RUST_LEGACY_THUMB_CACHE_RE = re.compile(
    r'\.join\(\s*"caches"\s*\)\s*\.join\(\s*"thumbnails"\s*\)|(?:r#*)?"[^"\n]*caches[/\\]thumbnails[^"\n]*"'
)
RUST_LEGACY_WORKSPACE_FILE_RE = re.compile(r'(?:r#*)?"[^"\n]*workspace_state\.json"')
RUST_RAW_DOT_STRATOMICON_RE = re.compile(r'(?:r#*)?"[^"\n]*\.stratomicon(?:/|\\|")')
STORAGE_DOT_STRATOMICON_ALLOWLIST = frozenset(
    {
        "crates/stratomicon-app/src/vault_watcher/platform.rs",
        "crates/stratomicon-core/src/runtime.rs",
        "crates/stratomicon-core/src/storage/layout.rs",
        "crates/stratomicon-core/src/sync/remote.rs",
        "crates/stratomicon-core/src/sync/webdav_config.rs",
        "crates/stratomicon-core/src/sync/webdav_remote.rs",
        "crates/stratomicon-plugin-cli/src/dev.rs",
        "crates/stratomicon-plugin-cli/src/js_css_lint.rs",
    }
)
RUST_CRATE_PATH_RE = re.compile(r"crate(?:::[A-Za-z_][A-Za-z0-9_]*)+")
RUST_SELF_PATH_RE = re.compile(r"self(?:::[A-Za-z_][A-Za-z0-9_]*)+")
RUST_SUPER_PATH_RE = re.compile(r"super(?:::[A-Za-z_][A-Za-z0-9_]*)+")
RUST_EXT_MOD_PRECHECK_RE = re.compile(r"mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;")
RUST_DESKTOP_OS_CFG_RE = re.compile(
    r'#\[cfg(?:_attr)?\([^]]*(?:\b(?:unix|windows)\b|"linux"|"windows"|"unix")'
)
RUST_TOP_LEVEL_TEST_RE = re.compile(r"(?m)^#\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test\b")

RUST_ASSERT_EQ_RE = re.compile(r"assert_(?:eq|ne)!\s*\(")
RUST_OS_PATH_CALLEE_RE = re.compile(
    r"(?:validate_local_open_path|validate_system_path|read_bounded_external_import_file|"
    r"sanitize_initial_directory|fs::read|fs::read_to_string|fs::write|fs::metadata|"
    r"fs::symlink_metadata|fs::canonicalize|fs::create_dir|fs::create_dir_all|"
    r"fs::remove_file|fs::remove_dir|fs::remove_dir_all|File::open|File::create)\s*\("
)
RUST_UNIX_COMMAND_RE = re.compile(
    r'Command::new\(\s*"(?:sh|bash|chmod|chown|ln|rm|cp|mv|cat|touch|true|false)"\s*\)'
)
RUST_HOME_ENV_RE = re.compile(r'env::var(?:_os)?\(\s*"HOME"\s*\)')
RUST_FILE_URL_CALLEE_RE = re.compile(
    r"(?:FilePath::from_str|Url::from_file_path|normalize_dialog_file_path)\s*\("
)
RUST_FS_CREATE_CALLEE_RE = re.compile(
    r"(?:fs::write|fs::create_dir|fs::create_dir_all|File::create|create_file|create_directory)\s*\("
)
RUST_POSIX_PATH_LITERAL_RE = re.compile(
    r'(?<!r)(?:"(/(?:tmp|home|etc|var|usr|opt|mnt|private)/[^"]*)"|r#*"(/(?:tmp|home|etc|var|usr|opt|mnt|private)/[^"]*)"#*)'
)
RUST_POSIX_FILE_URL_LITERAL_RE = re.compile(r'"file:///(?![A-Za-z]:/)[^"]*"')
RUST_TEMP_HELPER_NAME_RE = re.compile(
    r"^(?:unique_[a-z0-9_]*(?:dir|vault|path|root)|build_sibling_temp_[a-z0-9_]*)$"
)
RUST_RAW_PATH_BINDING_RE = re.compile(
    r"let\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*([^;]+);"
)
RUST_RAW_PATH_RHS_RE = re.compile(
    r"^[A-Za-z_][A-Za-z0-9_.\s()&]*\.(?:to_str|to_string_lossy)\(\)"
    r"(?:\s*\.(?:expect|unwrap|as_ref|into_owned|to_owned|trim_end_matches)\([^)]*\)|\s*\?)*$"
)
RUST_FN_HEAD_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
RUST_JOIN_LITERAL_RE = re.compile(r'^\.join\(\s*"([^"\\]+)"\s*\)')
RUST_SIMPLE_BASE_EXPR_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*$")
RUST_CREATE_HELPER_CALL_RE = re.compile(r"^(?:create_file|create_directory)\s*\(")
RUST_SIMPLE_STRING_ARG_RE = re.compile(r'^"([^"\\]+)"$')

POSIX_ROOT_PATH_PREFIXES = (
    '"/tmp/',
    '"/home/',
    '"/etc/',
    '"/var/',
    '"/usr/',
    '"/opt/',
    '"/mnt/',
    '"/private/',
)
WINDOWS_RESERVED_DEVICE_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        "COM1",
        "COM2",
        "COM3",
        "COM4",
        "COM5",
        "COM6",
        "COM7",
        "COM8",
        "COM9",
        "LPT1",
        "LPT2",
        "LPT3",
        "LPT4",
        "LPT5",
        "LPT6",
        "LPT7",
        "LPT8",
        "LPT9",
    }
)
WINDOWS_FORBIDDEN_FILENAME_CHARS = frozenset('<>:"|?*')


def _span_has_cross_os_trigger(text: str, start: int, end: int, is_test: bool) -> bool:
    """Cheap O(span) substring check without slicing before any cross-OS masking or regex work."""
    find = text.find
    if find("file:///", start, end) >= 0:
        return True
    if find('"/', start, end) >= 0:
        for prefix in POSIX_ROOT_PATH_PREFIXES:
            if find(prefix, start, end) >= 0:
                return True
    if find("Command::new", start, end) >= 0:
        return True
    if find('"HOME"', start, end) >= 0:
        return True
    if (
        find("fn unique_", start, end) >= 0
        or find("fn build_sibling_temp_", start, end) >= 0
    ) and (
        find("temp_dir(", start, end) >= 0
        or find("SystemTime::now(", start, end) >= 0
        or find("process::id(", start, end) >= 0
    ):
        return True
    if not is_test:
        return False
    if find("assert_eq!", start, end) >= 0 or find("assert_ne!", start, end) >= 0:
        if (
            find("resolve_vault_file_path(", start, end) >= 0
            or find("canonicalize(", start, end) >= 0
            or find(".vault_path", start, end) >= 0
            or find("preferred_startup_vault_path(", start, end) >= 0
            or find('["vaultPath"]', start, end) >= 0
        ):
            return True
    if find("create_file", start, end) >= 0 or find("create_directory", start, end) >= 0:
        return True
    if find(".join(", start, end) >= 0 and (
        find("fs::write", start, end) >= 0
        or find("fs::create_dir", start, end) >= 0
        or find("File::create", start, end) >= 0
    ):
        return True
    return False


def _span_has_ext_mod(text: str, start: int, end: int) -> bool:
    """Returns True when `text[start:end]` may declare `#[path]` or external `mod <ident>;`."""
    if text.find("#[path", start, end) >= 0:
        return True
    if text.find("mod ", start, end) < 0 or text.find(";", start, end) < 0:
        return False
    ident_chars = _ASCII_IDENT_CHARS
    for match in RUST_EXT_MOD_PRECHECK_RE.finditer(text, start, end):
        m_start = match.start()
        if m_start == 0 or text[m_start - 1] not in ident_chars:
            return True
    return False


def _collect_external_mod_cfgs(
    files: list[pathlib.Path],
    root: pathlib.Path,
    text_cache: dict[pathlib.Path, str] | None = None,
    masked_cache: dict[pathlib.Path, str] | None = None,
    scan_cache: dict[pathlib.Path, tuple[str, str]] | None = None,
    items_cache: dict[tuple[pathlib.Path, int, int], list[dict[str, object]]] | None = None,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> dict[pathlib.Path, tuple[bool, bool, bool]]:
    """Maps child `mod ...;` target files (with or without `#[path]`) to `(active_linux, active_windows, is_test_mod)`."""
    external_map: dict[pathlib.Path, tuple[bool, bool, bool]] = {}
    root_posix = root.as_posix().rstrip("/") + "/"

    def resolve_child_mod_path(parent_file: pathlib.Path, mod_name: str) -> pathlib.Path | None:
        if parent_file.name in {"lib.rs", "main.rs", "mod.rs", "integration.rs"} or parent_file.parent.name == "tests":
            search_dir = parent_file.parent
        else:
            search_dir = parent_file.parent / parent_file.stem
        for candidate in (search_dir / f"{mod_name}.rs", search_dir / mod_name / "mod.rs"):
            if candidate.is_file():
                return candidate.resolve()
        return None

    def record_target(
        target: pathlib.Path,
        item_linux: bool,
        item_windows: bool,
        item_is_test: bool,
    ) -> None:
        previous = external_map.get(target)
        if previous is None:
            external_map[target] = (item_linux, item_windows, item_is_test)
        else:
            external_map[target] = (
                previous[0] or item_linux,
                previous[1] or item_windows,
                previous[2] and item_is_test,
            )

    def walk_items(
        path: pathlib.Path,
        raw_text: str,
        masked_text: str,
        span_start: int,
        span_end: int,
        parent_linux: bool,
        parent_windows: bool,
        parent_is_test: bool,
    ) -> None:
        items = _get_parsed_rust_items(
            path,
            raw_text,
            masked_text,
            span_start,
            span_end,
            parent_linux,
            parent_windows,
            items_cache,
        )
        for item in items:
            item_linux = bool(item["active_linux"])
            item_windows = bool(item["active_windows"])
            item_is_test = parent_is_test or bool(item["is_cfg_test"])
            if item["kind"] == "ext_mod":
                path_attr = item["path_attr"]
                if isinstance(path_attr, str):
                    target = (path.parent / path_attr).resolve()
                    record_target(target, item_linux, item_windows, item_is_test)
                elif not (item_linux and item_windows) or item_is_test:
                    resolved_child = resolve_child_mod_path(path, str(item["name"]))
                    if resolved_child is not None:
                        record_target(resolved_child, item_linux, item_windows, item_is_test)
            elif item["kind"] == "mod":
                body_start = int(item["body_start"])
                body_end = int(item["body_end"])
                if _span_has_ext_mod(masked_text, body_start, body_end):
                    walk_items(
                        path,
                        raw_text,
                        masked_text,
                        body_start,
                        body_end,
                        item_linux,
                        item_windows,
                        item_is_test,
                    )

    for path in files:
        if path.suffix != ".rs":
            continue
        rel_path = _resolve_rel_path(path, root, rel_map, root_posix)
        if not rel_path.startswith(("crates/", "plugins/")):
            continue
        text = load_text(path, text_cache)
        if not _span_has_ext_mod(text, 0, len(text)):
            continue
        if scan_cache is not None:
            _comment_free, masked = _get_rust_scanned(path, text, scan_cache, masked_cache)
        elif masked_cache is not None and path in masked_cache:
            masked = masked_cache[path]
        else:
            masked = mask_rust_non_code(text)
            if masked_cache is not None:
                masked_cache[path] = masked
        if not _span_has_ext_mod(masked, 0, len(masked)):
            continue
        walk_items(path, text, masked, 0, len(text), True, True, False)
    return external_map


def _check_single_test_region_helpers(
    path: pathlib.Path,
    rel_path: str,
    raw_text: str,
    masked: str,
    region_start: int,
    region_end: int,
    parent_linux: bool,
    parent_windows: bool,
    errors: list[str],
    items_cache: dict[tuple[pathlib.Path, int, int], list[dict[str, object]]] | None = None,
) -> None:
    """Checks one Rust test module span (recursing into nested mods) for single-OS dead helpers/imports."""
    items = _get_parsed_rust_items(
        path,
        raw_text,
        masked,
        region_start,
        region_end,
        parent_linux,
        parent_windows,
        items_cache,
    )

    for item in items:
        if item["kind"] == "use":
            use_code = str(item["scan_code"])
            if "std::os::unix::" in use_code and bool(item["active_windows"]):
                errors.append(
                    f"{rel_path}:{item['line']}: [RUST-CFG-001] Unix-only import 'std::os::unix::*' "
                    "is not gated with #[cfg(unix)] (breaks Windows builds). "
                    "Fix: add #[cfg(unix)] above the import"
                )
            elif "std::os::linux::" in use_code and bool(item["active_windows"]):
                errors.append(
                    f"{rel_path}:{item['line']}: [RUST-CFG-001] Linux-only import 'std::os::linux::*' "
                    'is not gated with #[cfg(target_os = "linux")] (breaks Windows builds). '
                    'Fix: add #[cfg(target_os = "linux")] above the import'
                )
            elif "std::os::windows::" in use_code and bool(item["active_linux"]):
                errors.append(
                    f"{rel_path}:{item['line']}: [RUST-CFG-001] Windows-only import "
                    "'std::os::windows::*' is not gated with #[cfg(windows)] (breaks Unix/Linux builds). "
                    "Fix: add #[cfg(windows)] above the import"
                )
        elif item["kind"] == "mod" and bool(item["active_linux"]) and bool(item["active_windows"]):
            _check_single_test_region_helpers(
                path,
                rel_path,
                raw_text,
                masked,
                int(item["body_start"]),
                int(item["body_end"]),
                bool(item["active_linux"]),
                bool(item["active_windows"]),
                errors,
                items_cache=items_cache,
            )

    if not (parent_linux and parent_windows):
        return
    if not any(item["active_linux"] != item["active_windows"] for item in items):
        return

    helpers = [item for item in items if item["kind"] == "helper"]
    ungated_helpers = [
        helper for helper in helpers if helper["active_linux"] and helper["active_windows"]
    ]
    if not ungated_helpers:
        return

    helper_patterns = {
        str(helper["name"]): re.compile(rf"(?<!\.)\b{re.escape(str(helper['name']))}\b")
        for helper in helpers
    }
    impl_code_by_target: dict[tuple[str, str], list[str]] = defaultdict(list)
    for item in items:
        if item["kind"] == "impl":
            target_name = str(item["name"])
            if item["active_linux"]:
                impl_code_by_target[("linux", target_name)].append(str(item["scan_code"]))
            if item["active_windows"]:
                impl_code_by_target[("windows", target_name)].append(str(item["scan_code"]))

    reachable_by_os: dict[str, set[str]] = {}
    for os_name, active_key in (("linux", "active_linux"), ("windows", "active_windows")):
        active_helpers: dict[str, str] = {}
        for helper in helpers:
            if not helper[active_key]:
                continue
            helper_name = str(helper["name"])
            combined = str(helper["scan_code"])
            extra_impls = impl_code_by_target.get((os_name, helper_name))
            if extra_impls:
                combined = combined + "\n" + "\n".join(extra_impls)
            active_helpers[helper_name] = combined

        reachable: set[str] = set()
        for item in items:
            if item["kind"] not in {"root", "mod"} or not item[active_key]:
                continue
            code = str(item["scan_code"])
            for helper_name in active_helpers:
                if helper_name in code and helper_patterns[helper_name].search(code):
                    reachable.add(helper_name)
        frontier = list(reachable)
        while frontier:
            current_name = frontier.pop()
            body_code = active_helpers.get(current_name, "")
            for candidate_name in active_helpers:
                if (
                    candidate_name not in reachable
                    and candidate_name in body_code
                    and helper_patterns[candidate_name].search(body_code)
                ):
                    reachable.add(candidate_name)
                    frontier.append(candidate_name)
        reachable_by_os[os_name] = reachable

    for helper in ungated_helpers:
        helper_name = str(helper["name"])
        on_linux = helper_name in reachable_by_os["linux"]
        on_windows = helper_name in reachable_by_os["windows"]
        if on_linux and not on_windows:
            errors.append(
                f"{rel_path}:{helper['line']}: [RUST-CFG-001] ungated test helper '{helper_name}' "
                "is only reachable on Unix/Linux (triggers dead_code on Windows under -D warnings). "
                "Fix: gate it with matching #[cfg(...)] or add a cross-platform test caller"
            )
        elif on_windows and not on_linux:
            errors.append(
                f"{rel_path}:{helper['line']}: [RUST-CFG-001] ungated test helper '{helper_name}' "
                "is only reachable on Windows (triggers dead_code on Unix/Linux under -D warnings). "
                "Fix: gate it with matching #[cfg(...)] or add a cross-platform test caller"
            )


def check_rust_platform_gated_test_helpers(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    external_mod_cfgs: dict[pathlib.Path, tuple[bool, bool, bool]] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
    masked_cache: dict[pathlib.Path, str] | None = None,
    scan_cache: dict[pathlib.Path, tuple[str, str]] | None = None,
    items_cache: dict[tuple[pathlib.Path, int, int], list[dict[str, object]]] | None = None,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> None:
    """Detects ungated test helpers/items/imports reachable on only one desktop OS (Linux vs Windows)."""
    if external_mod_cfgs is None:
        external_mod_cfgs = _collect_external_mod_cfgs(
            files,
            root,
            text_cache=text_cache,
            masked_cache=masked_cache,
            scan_cache=scan_cache,
            items_cache=items_cache,
            rel_map=rel_map,
        )

    root_posix = root.as_posix().rstrip("/") + "/"
    for path in files:
        if path.suffix != ".rs":
            continue
        rel_path = _resolve_rel_path(path, root, rel_map, root_posix)
        if not rel_path.startswith(("crates/", "plugins/")):
            continue
        if "/tests/common/" in f"/{rel_path}":
            continue
        text = load_text(path, text_cache)
        has_std_os = "std::os::" in text
        has_os_cfg = "#[cfg" in text and RUST_DESKTOP_OS_CFG_RE.search(text) is not None
        if not has_std_os and not has_os_cfg:
            continue
        if scan_cache is not None:
            _comment_free, masked = _get_rust_scanned(path, text, scan_cache, masked_cache)
        elif masked_cache is not None and path in masked_cache:
            masked = masked_cache[path]
        else:
            masked = mask_rust_non_code(text)
            if masked_cache is not None:
                masked_cache[path] = masked
        inherited = external_mod_cfgs.get(path.resolve()) if external_mod_cfgs else None
        is_integration_test = "/tests/" in f"/{rel_path}"

        if inherited is not None:
            parent_linux, parent_windows, is_test_mod = inherited
            if is_test_mod:
                _check_single_test_region_helpers(
                    path,
                    rel_path,
                    text,
                    masked,
                    0,
                    len(text),
                    parent_linux,
                    parent_windows,
                    errors,
                    items_cache=items_cache,
                )
            continue

        if is_integration_test:
            _check_single_test_region_helpers(
                path,
                rel_path,
                text,
                masked,
                0,
                len(text),
                True,
                True,
                errors,
                items_cache=items_cache,
            )
            continue

        top_items = _get_parsed_rust_items(
            path, text, masked, 0, len(text), True, True, items_cache
        )
        checked_inline_test_mod = False
        for item in top_items:
            if item["kind"] == "mod" and bool(item["is_cfg_test"]):
                checked_inline_test_mod = True
                _check_single_test_region_helpers(
                    path,
                    rel_path,
                    text,
                    masked,
                    int(item["body_start"]),
                    int(item["body_end"]),
                    bool(item["active_linux"]),
                    bool(item["active_windows"]),
                    errors,
                    items_cache=items_cache,
                )
        if not checked_inline_test_mod and RUST_TOP_LEVEL_TEST_RE.search(masked):
            _check_single_test_region_helpers(
                path,
                rel_path,
                text,
                masked,
                0,
                len(text),
                True,
                True,
                errors,
                items_cache=items_cache,
            )


def _is_forbidden_windows_test_segment(segment: str) -> bool:
    """Returns true when `segment` is invalid as a Windows NTFS file or directory name."""
    if not segment or segment.endswith((".", " ")):
        return True
    if any(ch in WINDOWS_FORBIDDEN_FILENAME_CHARS for ch in segment):
        return True
    base = segment.split(".", 1)[0].rstrip(" ").upper()
    return base in WINDOWS_RESERVED_DEVICE_NAMES


def _extract_joined_literal_path(raw_expr: str) -> tuple[str, tuple[str, ...]] | None:
    """Extracts `(base_expr, (literal_segments...))` from `<base>.join(\"a\").join(\"b\")`."""
    expr = raw_expr.strip().lstrip("&")
    if ".join(" not in expr:
        return None
    base, rest = expr.split(".join(", 1)
    base = base.strip()
    if not RUST_SIMPLE_BASE_EXPR_RE.match(base):
        return None
    segments: list[str] = []
    cursor = f".join({rest}"
    while cursor:
        match = RUST_JOIN_LITERAL_RE.match(cursor)
        if match is None:
            return None
        for piece in match.group(1).replace("\\", "/").split("/"):
            if piece:
                segments.append(piece)
        cursor = cursor[match.end() :].strip()
    return (base, tuple(segments)) if segments else None


def _check_windows_item_portability(
    rel_path: str,
    raw_text: str,
    line_offsets_box: list[list[int] | None],
    comment_free: str,
    masked_text: str,
    item: dict[str, object],
    is_test_region: bool,
    errors: list[str],
) -> None:
    """Applies cross-OS Windows portability rules to one active-on-Windows Rust item."""
    start = int(item["start"])
    end = int(item["end"])
    if not _span_has_cross_os_trigger(comment_free, start, end, is_test_region):
        return
    item_raw, item_masked = _mask_rust_os_gated_blocks(
        comment_free[start:end], masked_text[start:end], "windows"
    )
    ident_chars = _ASCII_IDENT_CHARS

    def abs_line(local_offset: int) -> int:
        offsets = line_offsets_box[0]
        if offsets is None:
            offsets = build_line_offsets(raw_text)
            line_offsets_box[0] = offsets
        return offset_to_line(offsets, start + local_offset)

    # Class 2a: POSIX file:/// URLs without Windows drive letter passed to FilePath/Url file-path APIs.
    if "file:///" in item_raw:
        for call_start, arg_start, arg_end in _iter_balanced_calls(
            item_raw, item_masked, RUST_FILE_URL_CALLEE_RE, require_word_boundary=True
        ):
            arg_raw = item_raw[arg_start:arg_end]
            if RUST_POSIX_FILE_URL_LITERAL_RE.search(arg_raw):
                errors.append(
                    f"{rel_path}:{abs_line(call_start)}: [CROSS-OS-001] POSIX file:/// URL without "
                    "Windows drive letter fails url::Url::to_file_path() on Windows; use cfg-selected "
                    "platform path (CROSS-OS-POSIX-PATH)"
                )

    # Class 2b: Hardcoded POSIX absolute paths passed to OS-path validators or fs APIs.
    if '"/' in item_raw and any(prefix in item_raw for prefix in POSIX_ROOT_PATH_PREFIXES):
        for call_start, arg_start, arg_end in _iter_balanced_calls(
            item_raw, item_masked, RUST_OS_PATH_CALLEE_RE, require_word_boundary=True
        ):
            arg_raw = item_raw[arg_start:arg_end]
            if RUST_POSIX_PATH_LITERAL_RE.search(arg_raw):
                errors.append(
                    f"{rel_path}:{abs_line(call_start)}: [CROSS-OS-001] hardcoded POSIX absolute path "
                    "in OS path/fs call is relative or missing on Windows; use platform-native test "
                    "fixtures (CROSS-OS-POSIX-PATH)"
                )

    # Class 2c: Unix-only shell/tool Command::new(...) or ungated HOME env lookups on Windows.
    if "Command::new" in item_raw:
        for cmd_match in RUST_UNIX_COMMAND_RE.finditer(item_raw):
            m_start = cmd_match.start()
            if m_start > 0 and item_raw[m_start - 1] in ident_chars:
                continue
            errors.append(
                f"{rel_path}:{abs_line(m_start)}: [CROSS-OS-001] Unix-only Command::new(...) call is "
                "not gated behind #[cfg(unix)] (breaks Windows CI/runtime) (CROSS-OS-UNIX-CMD)"
            )
    if '"HOME"' in item_raw and '"USERPROFILE"' not in item_raw:
        for home_match in RUST_HOME_ENV_RE.finditer(item_raw):
            m_start = home_match.start()
            if m_start > 0 and item_raw[m_start - 1] in ident_chars:
                continue
            errors.append(
                f"{rel_path}:{abs_line(m_start)}: [CROSS-OS-001] env::var(\"HOME\") in cross-platform "
                "code lacks USERPROFILE fallback or #[cfg(unix)] gate (CROSS-OS-ENV-HOME)"
            )
            break

    # Class 5: Temp-directory helpers lacking an atomic sequence counter.
    if (
        item["kind"] in {"helper", "root"}
        and ("temp_dir(" in item_masked or "SystemTime::now(" in item_masked or "process::id(" in item_masked)
        and "fetch_add" not in item_masked
    ):
        fn_head = RUST_FN_HEAD_RE.match(item_masked)
        fn_name = fn_head.group(1) if fn_head else str(item["name"])
        if fn_name and RUST_TEMP_HELPER_NAME_RE.match(fn_name):
            errors.append(
                f"{rel_path}:{item['line']}: [CROSS-OS-001] temp-directory helper '{fn_name}' lacks "
                "an atomic sequence counter (fetch_add); concurrent calls can collide under Windows "
                "clock granularity (CROSS-OS-TEMP-UNIQUE)"
            )

    if not is_test_region:
        return

    # Class 1 & Class 4: Canonicalize vs raw path equality & VaultPath `/` vs raw OS `\` equality.
    has_canon_cand = "resolve_vault_file_path(" in item_masked or "canonicalize(" in item_masked
    has_slash_cand = (
        ".vault_path" in item_raw
        or "preferred_startup_vault_path(" in item_raw
        or '["vaultPath"]' in item_raw
    )
    if (has_canon_cand or has_slash_cand) and (
        "assert_eq!" in item_masked or "assert_ne!" in item_masked
    ):
        raw_path_vars: set[str] = set()
        if has_slash_cand and (".to_str(" in item_raw or ".to_string_lossy(" in item_raw):
            for bind_match in RUST_RAW_PATH_BINDING_RE.finditer(item_raw):
                m_start = bind_match.start()
                if m_start > 0 and item_raw[m_start - 1] in ident_chars:
                    continue
                var_name = bind_match.group(1)
                rhs = bind_match.group(2).strip()
                if (
                    RUST_RAW_PATH_RHS_RE.match(rhs)
                    and ".replace(" not in rhs
                    and "VaultPath::parse" not in rhs
                ):
                    raw_path_vars.add(var_name)

        var_patterns = {
            var: re.compile(rf"(?<!\.)\b{re.escape(var)}\b(?!\.[a-z_]*vault)")
            for var in raw_path_vars
        }

        for call_start, arg_start, arg_end in _iter_balanced_calls(
            item_raw, item_masked, RUST_ASSERT_EQ_RE, require_word_boundary=True
        ):
            args = _split_top_level_commas(
                item_raw[arg_start:arg_end], item_masked[arg_start:arg_end]
            )
            if len(args) < 2:
                continue
            left_raw, left_masked = args[0]
            right_raw, right_masked = args[1]

            if has_canon_cand:
                left_canon = (
                    "resolve_vault_file_path(" in left_masked or "canonicalize(" in left_masked
                )
                right_canon = (
                    "resolve_vault_file_path(" in right_masked or "canonicalize(" in right_masked
                )
                if left_canon != right_canon:
                    other_masked = right_masked if left_canon else left_masked
                    if ".join(" in other_masked or "temp_dir(" in other_masked:
                        errors.append(
                            f"{rel_path}:{abs_line(call_start)}: [CROSS-OS-001] comparing "
                            "canonicalized path against raw non-canonicalized path breaks on Windows "
                            "(\\\\?\\ verbatim prefix & 8.3 short TEMP names); canonicalize both "
                            "sides (CROSS-OS-CANONICAL)"
                        )

            if has_slash_cand:
                def is_normalized_vault_path_expr(expr_raw: str) -> bool:
                    return (
                        ".vault_path" in expr_raw
                        or "preferred_startup_vault_path(" in expr_raw
                        or '["vaultPath"]' in expr_raw
                    )

                def is_raw_os_path_str_expr(expr_raw: str) -> bool:
                    if ".replace(" in expr_raw or "VaultPath::parse" in expr_raw or "Path::new(" in expr_raw:
                        return False
                    if ".to_str(" in expr_raw or ".to_string_lossy(" in expr_raw:
                        return True
                    return any(
                        var in expr_raw and var_patterns[var].search(expr_raw)
                        for var in raw_path_vars
                    )

                if (
                    is_normalized_vault_path_expr(left_raw)
                    and is_raw_os_path_str_expr(right_raw)
                ) or (
                    is_normalized_vault_path_expr(right_raw)
                    and is_raw_os_path_str_expr(left_raw)
                ):
                    errors.append(
                        f"{rel_path}:{abs_line(call_start)}: [CROSS-OS-001] comparing forward-slash "
                        "normalized VaultPath directly against raw OS Path string breaks on Windows "
                        "backslashes; normalize separators via VaultPath::parse or "
                        'replace(\'\\\\\', "/") (CROSS-OS-VAULT-SLASH)'
                    )

    # Class 3: NTFS case-insensitive filename collisions & Windows-forbidden literal filenames in FS writes.
    if (
        "fs::write" in item_masked
        or "fs::create_dir" in item_masked
        or "File::create" in item_masked
        or "create_file" in item_masked
        or "create_directory" in item_masked
    ):
        created_paths: dict[tuple[str, tuple[str, ...]], tuple[tuple[str, ...], int]] = {}
        for call_start, arg_start, arg_end in _iter_balanced_calls(
            item_raw, item_masked, RUST_FS_CREATE_CALLEE_RE, require_word_boundary=True
        ):
            args = _split_top_level_commas(
                item_raw[arg_start:arg_end], item_masked[arg_start:arg_end]
            )
            if not args:
                continue
            target_arg = args[0][0]
            trailing = item_masked[arg_end + 1 : arg_end + 48]
            expects_error = ".is_err()" in trailing or ".expect_err(" in trailing
            extracted = _extract_joined_literal_path(target_arg)
            if (
                extracted is None
                and len(args) >= 2
                and RUST_CREATE_HELPER_CALL_RE.match(item_masked, call_start)
            ):
                base_candidate = args[0][0].strip().lstrip("&")
                seg_match = RUST_SIMPLE_STRING_ARG_RE.match(args[1][0].strip())
                if seg_match and RUST_SIMPLE_BASE_EXPR_RE.match(base_candidate):
                    extracted = (base_candidate, (seg_match.group(1),))
            if extracted is None:
                continue
            base_expr, segments = extracted
            call_line = abs_line(call_start)
            if not expects_error:
                for segment in segments:
                    if _is_forbidden_windows_test_segment(segment):
                        errors.append(
                            f"{rel_path}:{call_line}: [CROSS-OS-001] cross-platform test creates "
                            f"Windows-forbidden filename '{segment}'; gate behind #[cfg(unix)] or "
                            "use portable names (CROSS-OS-NTFS-FS)"
                        )
            folded_key = (base_expr, tuple(seg.lower() for seg in segments))
            previous = created_paths.get(folded_key)
            if previous is not None and previous[0] != segments:
                prev_joined = "/".join(previous[0])
                curr_joined = "/".join(segments)
                errors.append(
                    f"{rel_path}:{call_line}: [CROSS-OS-001] cross-platform test creates "
                    f"case-colliding paths '{prev_joined}' (line {previous[1]}) and '{curr_joined}' "
                    f"under '{base_expr}', which overwrite each other on Windows NTFS; use distinct "
                    "names or gate case-tie tests behind #[cfg(unix)] (CROSS-OS-NTFS-FS)"
                )
            else:
                created_paths[folded_key] = (segments, call_line)


def check_rust_cross_os_portability(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    external_mod_cfgs: dict[pathlib.Path, tuple[bool, bool, bool]] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
    masked_cache: dict[pathlib.Path, str] | None = None,
    scan_cache: dict[pathlib.Path, tuple[str, str]] | None = None,
    items_cache: dict[tuple[pathlib.Path, int, int], list[dict[str, object]]] | None = None,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces cross-OS Windows portability classes across active-on-Windows Rust code and tests."""
    local_scan_cache: dict[pathlib.Path, tuple[str, str]] = (
        scan_cache if scan_cache is not None else {}
    )
    local_items_cache: dict[tuple[pathlib.Path, int, int], list[dict[str, object]]] = (
        items_cache if items_cache is not None else {}
    )
    if external_mod_cfgs is None:
        external_mod_cfgs = _collect_external_mod_cfgs(
            files,
            root,
            text_cache=text_cache,
            masked_cache=masked_cache,
            scan_cache=local_scan_cache,
            items_cache=local_items_cache,
            rel_map=rel_map,
        )

    def walk_region(
        path: pathlib.Path,
        rel_path: str,
        raw_text: str,
        line_offsets_box: list[list[int] | None],
        comment_free: str,
        masked_text: str,
        span_start: int,
        span_end: int,
        parent_linux: bool,
        parent_windows: bool,
        in_test: bool,
    ) -> None:
        if not parent_windows:
            return
        if not _span_has_cross_os_trigger(comment_free, span_start, span_end, is_test=True):
            return
        items = _get_parsed_rust_items(
            path,
            raw_text,
            masked_text,
            span_start,
            span_end,
            parent_linux,
            parent_windows,
            local_items_cache,
        )
        for item in items:
            item_linux = bool(item["active_linux"])
            item_windows = bool(item["active_windows"])
            if not item_windows:
                continue
            item_in_test = in_test or bool(item["is_cfg_test"]) or bool(item["is_test"])
            if item["kind"] == "mod":
                walk_region(
                    path,
                    rel_path,
                    raw_text,
                    line_offsets_box,
                    comment_free,
                    masked_text,
                    int(item["body_start"]),
                    int(item["body_end"]),
                    item_linux,
                    item_windows,
                    item_in_test,
                )
            elif item["kind"] in {"root", "helper", "impl"}:
                _check_windows_item_portability(
                    rel_path,
                    raw_text,
                    line_offsets_box,
                    comment_free,
                    masked_text,
                    item,
                    item_in_test,
                    errors,
                )

    root_posix = root.as_posix().rstrip("/") + "/"
    for path in files:
        if path.suffix != ".rs":
            continue
        rel_path = _resolve_rel_path(path, root, rel_map, root_posix)
        if not rel_path.startswith(("crates/", "plugins/")):
            continue
        text = load_text(path, text_cache)
        inherited = external_mod_cfgs.get(path.resolve()) if external_mod_cfgs else None
        is_integration_test = "/tests/" in f"/{rel_path}"
        if inherited is not None:
            parent_linux, parent_windows, is_test_mod = inherited
        else:
            parent_linux, parent_windows, is_test_mod = True, True, is_integration_test
        if not parent_windows:
            continue
        may_have_tests = (
            is_test_mod
            or is_integration_test
            or "#[test" in text
            or "::test" in text
            or "cfg(test" in text
            or "all(test" in text
            or "cfg_attr(" in text
        )
        if not _span_has_cross_os_trigger(text, 0, len(text), is_test=may_have_tests):
            continue
        comment_free, masked = _get_rust_scanned(path, text, local_scan_cache, masked_cache)
        if not _span_has_cross_os_trigger(
            comment_free, 0, len(comment_free), is_test=may_have_tests
        ):
            continue
        line_offsets_box: list[list[int] | None] = [None]
        walk_region(
            path,
            rel_path,
            text,
            line_offsets_box,
            comment_free,
            masked,
            0,
            len(text),
            parent_linux,
            parent_windows,
            is_test_mod,
        )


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


def _strip_rust_line_comment(line: str) -> str:
    """Removes single-line // comments outside URLs on uncached Rust lines."""
    idx = line.find("//")
    if idx >= 0 and "://" not in line[max(0, idx - 5) : idx + 3]:
        return line[:idx]
    return line


def _iter_rust_internal_paths(code: str) -> list[str]:
    """Extracts crate::, self::, and super:: internal paths using literal-prefixed regexes."""
    paths: list[str] = []
    ident_chars = _ASCII_IDENT_CHARS
    for needle, pattern in (
        ("crate::", RUST_CRATE_PATH_RE),
        ("self::", RUST_SELF_PATH_RE),
        ("super::", RUST_SUPER_PATH_RE),
    ):
        if needle not in code:
            continue
        for match in pattern.finditer(code):
            start = match.start()
            if start == 0 or code[start - 1] not in ident_chars:
                paths.append(match.group(0))
    return paths


def check_rust_module_cycles(
    files: list[pathlib.Path],
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
    scan_cache: dict[pathlib.Path, tuple[str, str]] | None = None,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces an acyclic internal Rust module DAG (0 circular SCCs) inside every crate."""
    root_posix = ROOT.as_posix().rstrip("/") + "/"
    crates_files: dict[str, list[tuple[pathlib.Path, str]]] = defaultdict(list)
    for path in files:
        if path.suffix != ".rs":
            continue
        rel = _resolve_rel_path(path, ROOT, rel_map, root_posix)
        rel_parts = rel.split("/")
        if len(rel_parts) < 4 or rel_parts[0] not in {"crates", "plugins"}:
            continue
        if "src" not in rel_parts:
            continue
        src_idx = rel_parts.index("src")
        if src_idx + 1 >= len(rel_parts):
            continue
        crate_src_prefix = "/".join(rel_parts[: src_idx + 1]) + "/"
        crates_files[crate_src_prefix].append((path, rel))

    for _crate_src_prefix, rs_entries in sorted(crates_files.items()):
        prefix_len = len(_crate_src_prefix)
        module_to_file: dict[tuple[str, ...], pathlib.Path] = {}
        file_to_module: dict[pathlib.Path, tuple[str, ...]] = {}
        for path, rel in rs_entries:
            sub_parts = rel[prefix_len:].split("/")
            if sub_parts in (["lib.rs"], ["main.rs"]):
                continue
            if sub_parts[-1] == "mod.rs":
                mod_key = tuple(sub_parts[:-1])
            else:
                mod_key = (*sub_parts[:-1], path.stem)
            module_to_file[mod_key] = path
            file_to_module[path] = mod_key

        graph: dict[pathlib.Path, list[pathlib.Path]] = defaultdict(list)
        for path, _rel in rs_entries:
            source_mod = file_to_module.get(path)
            if source_mod is None:
                continue
            raw_text = load_text(path, text_cache)
            prod_text = split_rust_production_text(raw_text)
            if (
                "crate::" not in prod_text
                and "self::" not in prod_text
                and "super::" not in prod_text
            ):
                continue
            seen_targets: set[pathlib.Path] = set()
            cached_scan = scan_cache.get(path) if scan_cache is not None else None
            if cached_scan is not None:
                prod_masked = cached_scan[1][: len(prod_text)]
                for raw_path in _iter_rust_internal_paths(prod_masked):
                    target = resolve_rust_import_target(raw_path, source_mod, module_to_file)
                    if target is not None and target != path and target not in seen_targets:
                        seen_targets.add(target)
                        graph[path].append(target)
            else:
                for line in prod_text.splitlines():
                    if "::" not in line or (
                        "crate::" not in line and "self::" not in line and "super::" not in line
                    ):
                        continue
                    stripped = line.lstrip()
                    if stripped.startswith("//"):
                        continue
                    code = _strip_rust_line_comment(line)
                    for raw_path in _iter_rust_internal_paths(code):
                        target = resolve_rust_import_target(raw_path, source_mod, module_to_file)
                        if target is not None and target != path and target not in seen_targets:
                            seen_targets.add(target)
                            graph[path].append(target)

        find_cycles(
            graph,
            errors,
            "Rust module",
            rel_map=rel_map,
            code="RUST-CYCLE-001",
            fix="extract shared types/helpers into a lower-rank submodule",
        )


def check_rust_rules(
    files: list[pathlib.Path],
    errors: list[str],
    advisories: list[str],
    context_files: list[pathlib.Path] | None = None,
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Checks core I/O isolation, #[allow] discipline, import order, unsafe forbids, and sizes."""
    rust_text_cache: dict[pathlib.Path, str] = text_cache if text_cache is not None else {}
    rust_scan_cache: dict[pathlib.Path, tuple[str, str]] = {}
    rust_items_cache: dict[tuple[pathlib.Path, int, int], list[dict[str, object]]] = {}
    root_posix = ROOT.as_posix().rstrip("/") + "/"

    for path in files:
        if path.suffix != ".rs":
            continue
        rel = _resolve_rel_path(path, ROOT, rel_map, root_posix)
        is_workspace_crate = rel.startswith("crates/")
        is_plugin_crate = rel.startswith("plugins/")
        if not is_workspace_crate and not is_plugin_crate:
            continue
        text = load_text(path, rust_text_cache)
        if is_workspace_crate and (
            (path.name in {"lib.rs", "main.rs"} and "/src/" in f"/{rel}")
            or path.name == "build.rs"
        ):
            if "#![forbid(unsafe_code)]" not in text:
                errors.append(f"{rel}: missing #![forbid(unsafe_code)]")
        if "/tests/" in f"/{rel}":
            continue
        prod_text = split_rust_production_text(text)
        prod_line_count = (
            prod_text.count("\n") + (1 if prod_text and not prod_text.endswith("\n") else 0)
            if "\r" not in prod_text
            else len(prod_text.splitlines())
        )
        if prod_line_count > ADVISORY_PROD_LINE_LIMIT:
            advisories.append(
                f"{rel}: {prod_line_count} production lines (> {ADVISORY_PROD_LINE_LIMIT})"
            )
        forbid_debug_macros = is_plugin_crate or any(
            rel.startswith(prefix) for prefix in CORE_LIB_CRATES
        )
        has_debug_cand = forbid_debug_macros and (
            "println!" in prod_text or "eprintln!" in prod_text or "dbg!" in prod_text
        )
        has_allow_cand = "[allow(" in prod_text
        has_storage_cand = (
            ".stratomicon" in prod_text
            or "workspace_state.json" in prod_text
            or ("caches" in prod_text and "thumbnails" in prod_text)
        )
        has_use_check = False
        if "use crate::" in prod_text and (
            "use super::" in prod_text or "use self::" in prod_text
        ):
            last_crate = prod_text.rfind("\nuse crate::")
            if last_crate >= 0:
                first_super = prod_text.find("\nuse super::")
                if prod_text.startswith("use super::"):
                    first_super = 0
                first_self = prod_text.find("\nuse self::")
                if prod_text.startswith("use self::"):
                    first_self = 0
                candidates = [pos for pos in (first_super, first_self) if pos >= 0]
                if candidates and min(candidates) < last_crate:
                    has_use_check = True
        if not (has_debug_cand or has_allow_cand or has_use_check or has_storage_cand):
            continue
        if has_storage_cand:
            comment_free_full, _masked = _get_rust_scanned(path, text, rust_scan_cache)
            prod_comment_free = comment_free_full[: len(prod_text)]
            line_offsets = build_line_offsets(prod_text)
            for match in RUST_LEGACY_WORKSPACE_FILE_RE.finditer(prod_comment_free):
                line_no = offset_to_line(line_offsets, match.start())
                errors.append(
                    f"{rel}:{line_no}: [STORAGE-PATH-001] legacy workspace_state.json literal "
                    "forbidden in production code. Fix: use StorageLayout state/workspace.json."
                )
            for match in RUST_LEGACY_THUMB_CACHE_RE.finditer(prod_comment_free):
                line_no = offset_to_line(line_offsets, match.start())
                errors.append(
                    f"{rel}:{line_no}: [STORAGE-PATH-001] legacy caches/thumbnails path join "
                    "forbidden in production code. Fix: use StorageRoots::local_thumbnails()."
                )
            if rel not in STORAGE_DOT_STRATOMICON_ALLOWLIST and not rel.endswith("_tests.rs"):
                for match in RUST_RAW_DOT_STRATOMICON_RE.finditer(prod_comment_free):
                    line_no = offset_to_line(line_offsets, match.start())
                    errors.append(
                        f"{rel}:{line_no}: [STORAGE-PATH-001] direct '.stratomicon' path literal "
                        "forbidden outside StorageLayout authority. Fix: route through StorageLayout "
                        "or public Config/Thumbnail/Cache APIs."
                    )
        if not (has_debug_cand or has_allow_cand or has_use_check):
            continue
        prod_lines = prod_text.splitlines()
        seen_relative_use = False
        for idx, line in enumerate(prod_lines, 1):
            stripped = line.lstrip()
            if stripped.startswith("//"):
                continue
            if has_use_check:
                if line.startswith(("use super::", "use self::")):
                    seen_relative_use = True
                elif line.startswith("use crate::") and seen_relative_use:
                    errors.append(
                        f"{rel}:{idx}: use crate:: must precede use super::/self:: (P-DIRECTIVES-ORDER)"
                    )
            if (
                has_debug_cand
                and "!" in line
                and ("println!" in line or "eprintln!" in line or "dbg!" in line)
                and RUST_DEBUG_MACRO_RE.search(line)
            ):
                errors.append(
                    f"{rel}:{idx}: forbidden stdout/stderr debug macro in library/plugin crate"
                )
            if has_allow_cand and "[allow(" in line and RUST_ALLOW_ATTR_RE.search(line):
                prev_line = prod_lines[idx - 2].strip() if idx >= 2 else ""
                is_tauri_pass_by_value = (
                    "clippy::needless_pass_by_value" in line
                    and prev_line == "#[tauri::command]"
                )
                if not is_tauri_pass_by_value:
                    errors.append(f"{rel}:{idx}: forbidden lint suppression {stripped}")

    cfg_source_files = context_files if context_files is not None else files
    external_mod_cfgs = _collect_external_mod_cfgs(
        cfg_source_files,
        ROOT,
        text_cache=rust_text_cache,
        scan_cache=rust_scan_cache,
        items_cache=rust_items_cache,
        rel_map=rel_map,
    )
    check_rust_platform_gated_test_helpers(
        files,
        errors,
        root=ROOT,
        external_mod_cfgs=external_mod_cfgs,
        text_cache=rust_text_cache,
        scan_cache=rust_scan_cache,
        items_cache=rust_items_cache,
        rel_map=rel_map,
    )
    check_rust_cross_os_portability(
        files,
        errors,
        root=ROOT,
        external_mod_cfgs=external_mod_cfgs,
        text_cache=rust_text_cache,
        scan_cache=rust_scan_cache,
        items_cache=rust_items_cache,
        rel_map=rel_map,
    )
    check_rust_module_cycles(
        cfg_source_files,
        errors,
        text_cache=rust_text_cache,
        scan_cache=rust_scan_cache,
        rel_map=rel_map,
    )
