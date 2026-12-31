#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Automated Stratomicon hygiene, boundary, DAG, and contract parity checker.

Thin CLI entrypoint and module-import compatibility facade over `scripts/rules/`.
"""

from __future__ import annotations

import argparse
import importlib
import json
import pathlib
import sys

sys.dont_write_bytecode = True

_SCRIPTS_DIR = str(pathlib.Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from _lib import configure_utf8_stdio

ROOT = pathlib.Path(__file__).resolve().parent.parent

_COMPAT_EXPORTS: dict[str, tuple[str, str]] = {
    "_collect_diff_added_lines": ("rules.audit_diff", "_collect_diff_added_lines"),
    "audit_diff_lines": ("rules.audit_diff", "audit_diff_lines"),
    "run_audit_diff_command": ("rules.audit_diff", "run_audit_diff_command"),
    "check_crate_and_plugin_version_matrix": (
        "rules.versions_docs",
        "check_crate_and_plugin_version_matrix",
    ),
    "check_spec_versioning": ("rules.versions_docs", "check_spec_versioning"),
    "check_verify_script_parity": ("rules.versions_docs", "check_verify_script_parity"),
    "check_doc_svg_assets": ("rules.versions_docs", "check_doc_svg_assets"),
    "check_toolchain_and_ci_parity": ("rules.versions_docs", "check_toolchain_and_ci_parity"),
    "check_frontend_layer_boundaries": ("rules.js_rules", "check_frontend_layer_boundaries"),
    "check_js_rules": ("rules.js_rules", "check_js_rules"),
    "FRONTEND_LAYER_ALLOWED_DEPS": ("rules.js_rules", "FRONTEND_LAYER_ALLOWED_DEPS"),
    "check_rust_cross_os_portability": ("rules.rust_rules", "check_rust_cross_os_portability"),
    "check_rust_platform_gated_test_helpers": (
        "rules.rust_rules",
        "check_rust_platform_gated_test_helpers",
    ),
    "check_rust_module_cycles": ("rules.rust_rules", "check_rust_module_cycles"),
    "check_rust_rules": ("rules.rust_rules", "check_rust_rules"),
    "check_script_cross_os_hygiene": ("rules.workspace", "check_script_cross_os_hygiene"),
    "filter_workspace_files": ("rules.workspace", "filter_workspace_files"),
    "iter_workspace_files": ("rules.workspace", "iter_workspace_files"),
    "check_code_workspace": ("rules.workspace", "check_code_workspace"),
    "check_file_hygiene": ("rules.workspace", "check_file_hygiene"),
    "check_license_headers": ("rules.workspace", "check_license_headers"),
    "check_agents_budget": ("rules.workspace", "check_agents_budget"),
    "mask_rust_comments_only": ("rules.rust_scanner", "mask_rust_comments_only"),
    "mask_rust_non_code": ("rules.rust_scanner", "mask_rust_non_code"),
    "strip_js_comments": ("_lib", "strip_js_comments"),
    "extract_js_import_specifiers": ("_lib", "extract_js_import_specifiers"),
    "check_api_contract_parity": ("rules.contracts", "check_api_contract_parity"),
    "check_plugin_api_contract_parity": ("rules.contracts", "check_plugin_api_contract_parity"),
    "check_vendored_assets": ("rules.contracts", "check_vendored_assets"),
    "RULE_EXPLANATIONS": ("rules.diagnostics", "RULE_EXPLANATIONS"),
    "parse_error_record": ("rules.diagnostics", "parse_error_record"),
    "build_json_report": ("rules.diagnostics", "build_json_report"),
    "format_rule_explanation": ("rules.diagnostics", "format_rule_explanation"),
}


def __getattr__(name: str) -> object:
    """Lazily resolves exported rule helpers so startup pays only for active modules."""
    target = _COMPAT_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    module_name, attr_name = target
    value = getattr(importlib.import_module(module_name), attr_name)
    globals()[name] = value
    return value


def _select_scope_files(
    files: list[pathlib.Path],
    scope: str,
    rel_map: dict[pathlib.Path, str],
) -> list[pathlib.Path]:
    """Filters workspace files to one requested --scope domain."""
    if scope == "rust":
        return [
            path
            for path in files
            if rel_map[path].startswith(("crates/", "plugins/core/app-pdf/wasm/"))
            or path.name in {"Cargo.toml", "rust-toolchain.toml"}
        ]
    if scope == "js":
        return [
            path
            for path in files
            if (
                rel_map[path].startswith(("frontend/", "types/", "tests/frontend/", "scripts/"))
                and path.suffix in {".js", ".mjs", ".css", ".html", ".ts", ".json"}
            )
            or path.name in {"jsconfig.json", "jsconfig.strict.json"}
        ]
    if scope == "plugins":
        return [path for path in files if rel_map[path].startswith("plugins/")]
    if scope == "scripts":
        return [
            path for path in files if rel_map[path].startswith(("scripts/", "tests/scripts/"))
        ]
    if scope == "docs":
        return [
            path
            for path in files
            if rel_map[path].startswith("docs/")
            or path.name in {"AGENTS.md", "README.md", "CHANGELOG.md"}
        ]
    return files


def build_arg_parser() -> argparse.ArgumentParser:
    """Constructs the CLI argument parser for scripts/check-rules.py."""
    parser = argparse.ArgumentParser(description="Check Stratomicon engineering rules.")
    parser.add_argument(
        "--show-advisories",
        action="store_true",
        help="Print informational monolith-size advisories.",
    )
    parser.add_argument(
        "--scope",
        choices=("all", "rust", "js", "plugins", "scripts", "docs"),
        default="all",
        help="Restrict checks to one domain for fast inner-loop runs.",
    )
    parser.add_argument(
        "--paths",
        nargs="*",
        default=None,
        help="Optional relative file or directory prefixes to check in scoped mode.",
    )
    parser.add_argument(
        "--audit-diff",
        default=None,
        help="Run high-signal security/performance diff pre-scan on a Git diff range (e.g. main...HEAD or HEAD).",
    )
    parser.add_argument(
        "--fail-on-audit",
        action="store_true",
        help="Exit with code 1 when --audit-diff emits any cue.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Emit machine-readable structured JSON diagnostics.",
    )
    parser.add_argument(
        "--explain",
        metavar="CODE",
        default=None,
        help="Print concise rationale and fix recipe for a rule code (e.g. FE-LAYER-001).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    """Runs requested Stratomicon rule checks and prints human or JSON diagnostics."""
    configure_utf8_stdio()
    args = build_arg_parser().parse_args(argv)

    if args.explain is not None:
        from rules.diagnostics import format_rule_explanation

        output, exit_code = format_rule_explanation(args.explain, as_json=args.as_json)
        stream = sys.stdout if (exit_code == 0 or args.as_json) else sys.stderr
        print(output, file=stream)
        return exit_code

    if args.audit_diff is not None:
        from rules.audit_diff import run_audit_diff_command

        return run_audit_diff_command(ROOT, args.audit_diff, args.fail_on_audit, as_json=args.as_json)

    from rules import workspace

    all_files = workspace.iter_workspace_files()
    rel_map = workspace._build_rel_lookup(all_files, ROOT)
    text_cache: dict[pathlib.Path, str] = {}
    preloaded_js: dict[str, str] = {}
    specifiers_by_rel: dict[str, list[str]] = {}
    scoped_paths = [item for item in (args.paths or []) if item]
    is_full = args.scope == "all" and not scoped_paths
    files = (
        workspace.filter_workspace_files(all_files, scoped_paths, rel_map=rel_map)
        if scoped_paths
        else all_files
    )
    files = _select_scope_files(files, args.scope, rel_map)

    errors: list[str] = []
    advisories: list[str] = []

    workspace.check_file_hygiene(files, errors, rel_map=rel_map, text_cache=text_cache)
    workspace.check_license_headers(files, errors, rel_map=rel_map, text_cache=text_cache)

    needs_docs = is_full or args.scope == "docs" or any(
        path.name == "AGENTS.md" or rel_map[path].startswith("docs/") for path in files
    )
    needs_versions = is_full or args.scope in {"docs", "rust", "plugins"} or any(
        rel_map[path] in workspace.VERSION_MATRIX_TRIGGER_PATHS
        or rel_map[path].startswith("docs/specs/")
        or path.name in {"Cargo.toml", "plugin.nom"}
        for path in files
    )
    if needs_docs or needs_versions:
        from rules import versions_docs

        if needs_docs:
            workspace.check_agents_budget(errors)
            versions_docs.check_spec_versioning(
                all_files, errors, rel_map=rel_map, text_cache=text_cache
            )
            if is_full or args.scope == "docs":
                versions_docs.check_doc_svg_assets(
                    all_files, errors, rel_map=rel_map, text_cache=text_cache
                )

    if is_full or args.scope == "plugins" or any(
        rel_map[path].startswith("plugins/") for path in files
    ):
        from rules import contracts

        contracts.check_vendored_assets(all_files if is_full else files, errors, rel_map=rel_map)

    if is_full or args.scope == "rust" or any(path.suffix == ".rs" for path in files):
        from rules import rust_rules

        if is_full:
            rust_context = files
        else:
            touched_crate_prefixes: set[str] = set()
            for path in files:
                if path.suffix != ".rs":
                    continue
                parts = rel_map[path].split("/")
                if len(parts) >= 2 and parts[0] == "crates":
                    touched_crate_prefixes.add(f"crates/{parts[1]}/")
                elif len(parts) >= 4 and parts[0] == "plugins":
                    touched_crate_prefixes.add(f"plugins/{parts[1]}/{parts[2]}/")
            rust_context = [
                path
                for path in all_files
                if path.suffix == ".rs"
                and any(rel_map[path].startswith(prefix) for prefix in touched_crate_prefixes)
            ]
        rust_rules.check_rust_rules(
            files,
            errors,
            advisories,
            context_files=rust_context,
            rel_map=rel_map,
            text_cache=text_cache,
        )

    if is_full or args.scope in {"js", "plugins"} or any(path.suffix == ".js" for path in files):
        from rules import js_rules

        js_rules.check_js_rules(
            files,
            errors,
            advisories,
            rel_map=rel_map,
            text_cache=text_cache,
            preloaded_js_out=preloaded_js,
            specifiers_by_rel_out=specifiers_by_rel,
        )

    if is_full or args.scope in {"scripts", "js"} or any(
        path.suffix in {".py", ".sh", ".mjs"} for path in files
    ):
        workspace.check_script_cross_os_hygiene(
            files, errors, rel_map=rel_map, text_cache=text_cache
        )

    if needs_versions:
        versions_docs.check_crate_and_plugin_version_matrix(
            all_files, errors, rel_map=rel_map, text_cache=text_cache
        )

    if is_full:
        from rules import contracts, versions_docs

        contracts.check_api_contract_parity(
            all_files, errors, rel_map=rel_map, text_cache=text_cache
        )
        contracts.check_plugin_api_contract_parity(errors, text_cache=text_cache)
        workspace.check_code_workspace(
            all_files, errors, rel_map=rel_map, text_cache=text_cache
        )
        versions_docs.check_toolchain_and_ci_parity(
            errors,
            preloaded_js=preloaded_js,
            specifiers_by_rel=specifiers_by_rel,
            text_cache=text_cache,
            all_files=all_files,
            rel_map=rel_map,
        )

    mode_label = "full" if is_full else f"scoped:{args.scope}"
    if args.as_json:
        from rules.diagnostics import build_json_report

        report = build_json_report(
            passed=not errors,
            scanned_files=len(files),
            errors=errors,
            advisories=advisories,
            mode=mode_label,
        )
        print(json.dumps(report, indent=2))
        return 1 if errors else 0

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
        f"Rule check passed ({len(files)} files scanned, {len(advisories)} size advisories, mode={mode_label})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
