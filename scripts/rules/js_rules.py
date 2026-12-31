# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""JavaScript security sink checks, frontend layer DAG enforcement, and ES-module cycle detection."""

from __future__ import annotations

from collections import defaultdict
import pathlib
import posixpath
import re
import sys

sys.dont_write_bytecode = True

from _lib import extract_js_import_specifiers, strip_js_comments
from .workspace import (
    ADVISORY_PROD_LINE_LIMIT,
    ROOT,
    _resolve_rel_path,
    find_cycles,
    is_plugin_vendor_path,
    load_text,
)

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
    (re.compile(r"__TAURI(?:_INTERNALS)?__"), "direct Tauri global outside frontend/transport/"),
    (re.compile(r"(?<![.\w])fetch\s*\("), "direct fetch() outside frontend/transport/"),
)
FRONTEND_ROOT_ALLOWED_JS = frozenset({"app.js"})
FRONTEND_LAYER_ALLOWED_DEPS: dict[str, frozenset[str]] = {
    "": frozenset({"shell", "transport"}),
    "declarative": frozenset({"stratomicon-ui"}),
    "plugin-host": frozenset({"shared", "stratomicon-ui", "transport"}),
    "shared": frozenset({"transport"}),
    "shell": frozenset(
        {"declarative", "plugin-host", "shared", "stratomicon-ui", "tiling", "views"}
    ),
    "stratomicon-ui": frozenset(),
    "tiling": frozenset({"shared"}),
    "transport": frozenset(),
    "views": frozenset({"shared", "stratomicon-ui"}),
}

_JS_EVAL_PRECHECK_RE = re.compile(r"eval\s*\(")
_JS_NEW_FUNC_PRECHECK_RE = re.compile(r"new\s+Function\s*\(")
_JS_EXPORT_STAR_PRECHECK_RE = re.compile(r"export\s+\*\s+from\b")
_JS_FETCH_PRECHECK_RE = re.compile(r"fetch\s*\(")


def strip_js_comments_and_strings(line: str) -> str:
    """Removes single-line comments to reduce false positives on prose comments."""
    idx = line.find("//")
    if idx >= 0 and "://" not in line[max(0, idx - 5) : idx + 3]:
        return line[:idx]
    return line


def _extract_js_import_specifiers(code_text: str) -> list[str]:
    """Extracts relative static and dynamic ES-module import specifiers from comment-free JS."""
    return extract_js_import_specifiers(code_text)


def _select_js_candidate_checks(
    text: str,
    is_transport: bool,
) -> list[tuple[str, re.Pattern[str], str]]:
    """Selects only JS sink/leak rules whose required literal token occurs in `text`."""
    active: list[tuple[str, re.Pattern[str], str]] = []
    if ".innerHTML" in text:
        active.append((".innerHTML", JS_FORBIDDEN_SINKS[0][0], JS_FORBIDDEN_SINKS[0][1]))
    if ".outerHTML" in text:
        active.append((".outerHTML", JS_FORBIDDEN_SINKS[1][0], JS_FORBIDDEN_SINKS[1][1]))
    if ".insertAdjacentHTML" in text:
        active.append((".insertAdjacentHTML", JS_FORBIDDEN_SINKS[2][0], JS_FORBIDDEN_SINKS[2][1]))
    if "document.write" in text:
        active.append(("document.write", JS_FORBIDDEN_SINKS[3][0], JS_FORBIDDEN_SINKS[3][1]))
    if "eval" in text and _JS_EVAL_PRECHECK_RE.search(text):
        active.append(("eval", JS_FORBIDDEN_SINKS[4][0], JS_FORBIDDEN_SINKS[4][1]))
    if "Function" in text and "new" in text and _JS_NEW_FUNC_PRECHECK_RE.search(text):
        active.append(("Function", JS_FORBIDDEN_SINKS[5][0], JS_FORBIDDEN_SINKS[5][1]))
    if "export" in text and "*" in text and "from" in text:
        if ("export *" in text or "export\t*" in text or "* from" in text) and _JS_EXPORT_STAR_PRECHECK_RE.search(text):
            active.append(("export", JS_FORBIDDEN_SINKS[6][0], JS_FORBIDDEN_SINKS[6][1]))
    if "console.log" in text or "console.info" in text:
        active.append(("console.", JS_FORBIDDEN_SINKS[7][0], JS_FORBIDDEN_SINKS[7][1]))
    if not is_transport:
        if "__TAURI" in text:
            active.append(("__TAURI", JS_TRANSPORT_LEAKS[0][0], JS_TRANSPORT_LEAKS[0][1]))
        if "fetch" in text and _JS_FETCH_PRECHECK_RE.search(text):
            active.append(("fetch", JS_TRANSPORT_LEAKS[1][0], JS_TRANSPORT_LEAKS[1][1]))
    return active


def check_frontend_layer_boundaries(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    stripped_cache: dict[pathlib.Path, str] | None = None,
    specifiers_cache: dict[pathlib.Path, list[str]] | None = None,
    rel_map: dict[pathlib.Path, str] | None = None,
    known_rel_set: set[str] | None = None,
) -> None:
    """Enforces the frontend domain folder layout and unidirectional layer DAG."""
    root_posix = root.as_posix().rstrip("/") + "/"
    allowed_folders = ", ".join(sorted(k for k in FRONTEND_LAYER_ALLOWED_DEPS if k))
    for path in files:
        if path.suffix != ".js":
            continue
        rel = _resolve_rel_path(path, root, rel_map, root_posix)
        if not rel.startswith("frontend/"):
            continue
        rel_parts = rel[len("frontend/") :].split("/")
        if len(rel_parts) == 1:
            if rel_parts[0] not in FRONTEND_ROOT_ALLOWED_JS:
                errors.append(
                    f"{rel}: [FE-LAYER-001] flat JS module at frontend/ root "
                    "(only app.js stays at root; move into a domain folder). "
                    f"Fix: move file into one of: {allowed_folders}"
                )
            src_layer = ""
        else:
            src_layer = rel_parts[0]
            if src_layer not in FRONTEND_LAYER_ALLOWED_DEPS:
                errors.append(
                    f"{rel}: [FE-LAYER-001] undeclared frontend JS folder '{src_layer}' "
                    f"(allowed: {allowed_folders}). "
                    f"Fix: move file into an approved layer folder ({allowed_folders})"
                )
                continue

        allowed_targets = FRONTEND_LAYER_ALLOWED_DEPS[src_layer]
        if specifiers_cache is not None and path in specifiers_cache:
            specifiers = specifiers_cache[path]
        else:
            if stripped_cache is not None and path in stripped_cache:
                code_text = stripped_cache[path]
            else:
                raw_text = load_text(path)
                code_text = (
                    strip_js_comments(raw_text)
                    if ("import" in raw_text or "export" in raw_text)
                    else raw_text
                )
            specifiers = extract_js_import_specifiers(code_text)

        rel_dir = posixpath.dirname(rel)
        for spec in specifiers:
            target_rel = posixpath.normpath(f"{rel_dir}/{spec}")
            if not target_rel.startswith("frontend/"):
                errors.append(
                    f"{rel}: [FE-LAYER-001] forbidden import escaping frontend/ '{spec}'. "
                    "Fix: keep imports inside frontend/ and use plugin host boundaries for plugins"
                )
                continue
            if known_rel_set is not None and target_rel in known_rel_set:
                target_exists = True
            else:
                target_exists = (root / target_rel).is_file()
            if not target_exists:
                errors.append(
                    f"{rel}: [FE-LAYER-001] broken relative import '{spec}' (missing target). "
                    f"Fix: update import path or create '{target_rel}'"
                )
                continue
            dst_parts = target_rel[len("frontend/") :].split("/")
            dst_layer = "" if len(dst_parts) == 1 else dst_parts[0]
            if dst_layer == src_layer:
                continue
            if dst_layer not in allowed_targets:
                src_label = src_layer or "frontend/<root>"
                dst_label = dst_layer or "frontend/<root>"
                allowed_list = (
                    ", ".join(sorted(allowed_targets))
                    if allowed_targets
                    else "none (leaf layer)"
                )
                errors.append(
                    f"{rel}: [FE-LAYER-001] forbidden cross-layer import '{spec}' "
                    f"({src_label} -> {dst_label}). "
                    f"Fix: '{src_label}' may only import from: {allowed_list}"
                )


def check_js_rules(
    files: list[pathlib.Path],
    errors: list[str],
    advisories: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
    preloaded_js_out: dict[str, str] | None = None,
    specifiers_by_rel_out: dict[str, list[str]] | None = None,
) -> None:
    """Checks JS security sinks, transport isolation, frontend layer DAG, circular ES imports, and sizes."""
    root_posix = ROOT.as_posix().rstrip("/") + "/"
    js_prod_entries: list[tuple[pathlib.Path, str]] = []
    path_by_rel: dict[str, pathlib.Path] = {}
    for path in files:
        if path.suffix != ".js":
            continue
        rel = _resolve_rel_path(path, ROOT, rel_map, root_posix)
        if not rel.startswith(("frontend/", "plugins/core/")):
            continue
        if is_plugin_vendor_path(rel):
            continue
        js_prod_entries.append((path, rel))
        path_by_rel[rel] = path

    graph: dict[pathlib.Path, list[pathlib.Path]] = defaultdict(list)
    stripped_cache: dict[pathlib.Path, str] = {}
    specifiers_cache: dict[pathlib.Path, list[str]] = {}
    known_rel_set = set(path_by_rel.keys())

    for path, rel in js_prod_entries:
        text = load_text(path, text_cache)
        line_count = (
            text.count("\n") + (1 if text and not text.endswith("\n") else 0)
            if "\r" not in text
            else len(text.splitlines())
        )
        if line_count > ADVISORY_PROD_LINE_LIMIT:
            advisories.append(f"{rel}: {line_count} lines (> {ADVISORY_PROD_LINE_LIMIT})")
        is_transport = rel.startswith("frontend/transport/")
        active_checks = _select_js_candidate_checks(text, is_transport)
        if active_checks:
            for idx, line in enumerate(text.splitlines(), 1):
                stripped = line.lstrip()
                if stripped.startswith(("*", "//", "/*")):
                    continue
                code = strip_js_comments_and_strings(line)
                for needle, pattern, reason in active_checks:
                    if needle in code and pattern.search(code):
                        errors.append(f"{rel}:{idx}: {reason}")
        if "import" in text or "export" in text:
            stripped_text = strip_js_comments(text)
            specifiers = extract_js_import_specifiers(stripped_text)
        else:
            stripped_text = text
            specifiers = []
        stripped_cache[path] = stripped_text
        if preloaded_js_out is not None:
            preloaded_js_out[rel] = stripped_text
        specifiers_cache[path] = specifiers
        if specifiers_by_rel_out is not None:
            specifiers_by_rel_out[rel] = specifiers
        if specifiers:
            rel_dir = posixpath.dirname(rel)
            neighbors = graph[path]
            for spec in specifiers:
                target_rel = posixpath.normpath(f"{rel_dir}/{spec}")
                target_path = path_by_rel.get(target_rel)
                if target_path is not None:
                    neighbors.append(target_path)
                else:
                    target = (path.parent / spec).resolve()
                    if target.exists():
                        neighbors.append(target)

    js_prod_files = [path for path, _rel in js_prod_entries]
    check_frontend_layer_boundaries(
        js_prod_files,
        errors,
        stripped_cache=stripped_cache,
        specifiers_cache=specifiers_cache,
        rel_map=rel_map,
        known_rel_set=known_rel_set,
    )
    find_cycles(
        graph,
        errors,
        "JS ES-module",
        rel_map=rel_map,
        code="JS-CYCLE-001",
        fix="extract shared helpers into a lower-layer module or inject callbacks at init",
    )
