#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Automated Stratomicon hygiene, boundary, DAG, and contract parity checker.

Enforces mechanical AGENTS.md, rust-standards, and javascript-standards rules
in a single fast pass using Python stdlib only.
"""

from __future__ import annotations

import argparse
import ast
from collections import defaultdict
import hashlib
import importlib.util
import json
import os
import pathlib
import posixpath
import re
import subprocess
import sys
import tomllib
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True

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
    ".svg",
    ".code-workspace",
    ".yml",
    ".yaml",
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
CODE_WORKSPACE_FILENAME = "stratomicon.code-workspace"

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
    (re.compile(r"__TAURI(?:_INTERNALS)?__"), "direct Tauri global outside frontend/transport/"),
    (re.compile(r"(?<![.\w])fetch\s*\("), "direct fetch() outside frontend/transport/"),
)
JS_IMPORT_RE = re.compile(
    r"""(?:import|export(?!\s+(?:const|let|var|function|async|class|default)\b))\s+(?:[^'";=]*?\s+from\s+)?['"](\.[^'"]+)['"]"""
)
JS_DYNAMIC_IMPORT_RE = re.compile(
    r"""\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)"""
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
TAURI_COMMAND_RE = re.compile(
    r"#\[tauri::command\][\s\S]{0,240}?(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\("
)
TAURI_REGISTERED_HANDLER_RE = re.compile(r"\b[a-z_]+::([a-z0-9_]+)\s*,")
TRANSPORT_TAURI_CALL_RE = re.compile(r"""(?:invoke|invokeTauri|dispatchTransportCall)\s*\([\s\S]{0,120}?['"]([a-z0-9_]+)['"]""")
TRANSPORT_INVOKE_CMD_RE = re.compile(r"""invoke\s*\(\s*['"]([a-z0-9_]+)['"]""")
CORE_BRIDGE_PUB_FN_RE = re.compile(r"^\s*pub\s+fn\s+([a-z0-9_]+)\b", re.MULTILINE)
HTTP_ROUTE_RE = re.compile(
    r"""\.route\(\s*"([^"]+)"\s*,\s*(get|post)\(""",
    re.MULTILINE,
)
MCP_SCHEMA_TOOL_NAME_RE = re.compile(r'"name"\s*:\s*"([a-z0-9_]+)"')
MCP_DISPATCH_ARM_RE = re.compile(r'"([a-z0-9_]+)"\s*=>\s*executors::execute_')
JS_OBJECT_KEY_RE = re.compile(r"^\s{8}([a-zA-Z0-9_]+)\s*:", re.MULTILINE)
JS_TOP_OBJECT_KEY_RE = re.compile(r"^\s{4}([a-zA-Z0-9_]+)\s*:", re.MULTILINE)
JS_HTTP_EXECUTOR_RE = re.compile(
    r"""^\s{8}([a-zA-Z0-9_]+)\s*:\s*(?:\([^)]*\)|[a-zA-Z0-9_]+)\s*=>\s*\n?\s*sendJson\(\s*"(GET|POST)"\s*,\s*(?:"([^"]+)"|`([^`]+)`)""",
    re.MULTILINE,
)
JS_TRANSPORT_CALL_KEY_RE = re.compile(r'\[\s*"([a-z0-9_]+)"\s*,')
TS_INTERFACE_METHOD_RE = re.compile(r"^\s{4}([a-zA-Z0-9_]+)\??\s*:", re.MULTILINE)
API_CONTRACT_REL_PATH = "docs/contracts/api-contract.json"
API_OVERVIEW_REL_PATH = "docs/contracts/api-overview.md"
PLUGIN_API_CONTRACT_REL_PATH = "docs/contracts/plugin-api-contract.json"
PLUGIN_API_OVERVIEW_REL_PATH = "docs/contracts/plugin-api-overview.md"
PLUGIN_SDK_DTS_REL_PATH = "sdk/types/stratomicon-plugin-sdk.d.ts"
PLUGIN_VERIFY_WORKFLOW_REL_PATH = ".github/workflows/plugin-verify.yml"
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
BACKTICK_TOKEN_RE = re.compile(r"`([^`]+)`")
RUST_TOOLCHAIN_FILENAME = "rust-toolchain.toml"
CI_WORKFLOW_REL_PATH = ".github/workflows/ci.yml"
VERIFY_SCRIPT_REL_PATH = "scripts/verify.sh"
IMPACT_SCOPE_SCRIPT_REL_PATH = "scripts/impact-scope.py"
SEMVER_EXACT_RE = re.compile(r"^\d+\.\d+\.\d+$")
DIFF_HUNK_HEADER_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")
AUDIT_RUST_UNBOUNDED_READ_RE = re.compile(r"\.read_to_(?:end|string)\s*\(")
AUDIT_RUST_SHELL_SPAWN_RE = re.compile(
    r'\bCommand::new\(\s*"(?:sh|bash|cmd|cmd\.exe|powershell|pwsh)"\s*\)'
)
AUDIT_RUST_PROD_PANIC_RE = re.compile(
    r"(?:\.(?:unwrap|expect)\s*\(|\b(?:panic|todo|unimplemented)!\s*\()"
)
AUDIT_RUST_RACE_PATH_PROBE_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)\.(?:is_file|is_dir)\s*\(\s*\)")
AUDIT_RUST_SAFE_FILETYPE_RECEIVERS = frozenset(
    {"file_type", "filetype", "ft", "metadata", "meta", "entry_meta", "entry_type"}
)
AUDIT_RUST_RAW_CANONICALIZE_RE = re.compile(r"\bfs::canonicalize\s*\(")
AUDIT_RUST_REMOVE_ZERO_RE = re.compile(r"\.remove\(\s*0\s*\)")
AUDIT_RUST_CHAINED_REPLACE_RE = re.compile(r"\.replace\([^)]*\)\s*\.replace\(")
AUDIT_RUST_LOOP_HEADER_RE = re.compile(r"^\s*(?:(?:'[a-z_][a-z0-9_]*:\s*)?(?:for|while|loop)\b)")
AUDIT_RUST_LOOP_ALLOC_RE = re.compile(r"\bformat!\s*\(")
AUDIT_JS_WILDCARD_POSTMESSAGE_RE = re.compile(r"\.postMessage\s*\([^)]*,\s*['\"]\*['\"]\s*\)")
AUDIT_JS_FOR_IN_RE = re.compile(r"\bfor\s*\(\s*(?:const|let|var)\s+\w+\s+in\b")
AUDIT_JS_MATH_RANDOM_RE = re.compile(r"\bMath\.random\s*\(")
AUDIT_JS_LOOP_HEADER_RE = re.compile(r"^\s*(?:for|while)\s*\(")
AUDIT_JS_LAYOUT_READ_RE = re.compile(
    r"(?:\.getBoundingClientRect\s*\(|\.(?:offsetWidth|offsetHeight|clientWidth|clientHeight|scrollTop|scrollLeft)\b|\bgetComputedStyle\s*\()"
)
AUDIT_JS_LINEAR_SCAN_RE = re.compile(r"\.(?:includes|find|findIndex)\s*\(")
AUDIT_JS_UNSAFE_DOM_ASSERT_RE = re.compile(
    r"\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*"
    r"(?![^,]*(?:\.(?:textContent|className|tagName|id|value|length|hidden|disabled|checked|innerText|nodeName)\b"
    r"|\.(?:getAttribute|hasAttribute|matches|contains)\s*\("
    r"|\.dataset\b|===|!==|isEditableTarget\s*\())"
    r"[^,]*(?:querySelector\s*\(|getElementById\s*\(|\bactiveElement\b|\bparentNode\b|\bfirstChild\b|\bchildren\[)"
)
AUDIT_JS_DISPOSAL_PAIRS = (
    (re.compile(r"\bsetInterval\s*\("), "clearInterval", "setInterval without clearInterval in file"),
    (re.compile(r"\bnew\s+ResizeObserver\s*\("), "disconnect", "ResizeObserver without disconnect() in file"),
    (re.compile(r"\bnew\s+MutationObserver\s*\("), "disconnect", "MutationObserver without disconnect() in file"),
    (re.compile(r"\bnew\s+IntersectionObserver\s*\("), "disconnect", "IntersectionObserver without disconnect() in file"),
    (re.compile(r"\bURL\.createObjectURL\s*\("), "revokeObjectURL", "URL.createObjectURL without revokeObjectURL() in file"),
)
RUST_PRIVATE_FREE_FN_RE = re.compile(
    r"^(?:pub\((?:crate|super|in\s+[^)]+)\)\s+)?(?:(?:async|const|unsafe)\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
RUST_SCOPED_HELPER_ITEM_RE = re.compile(
    r"^(?:pub\((?:crate|super|in\s+[^)]+)\)\s+)?(?:const|static|struct|enum|type|trait)\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
RUST_IMPL_TARGET_RE = re.compile(
    r"^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z_][A-Za-z0-9_:<>]*\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)\b"
)
RUST_INLINE_MOD_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{"
)
RUST_EXTERNAL_MOD_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;"
)
RUST_PATH_ATTR_RE = re.compile(r'^#\[\s*path\s*=\s*"([^"]+)"\s*\]$')
RUST_SEMICOLON_ITEM_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?(?:use|type|static|extern\s+crate)\b"
)
RUST_CONST_VALUE_ITEM_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?const\s+(?!fn\b|unsafe\s+fn\b)[A-Za-z_][A-Za-z0-9_]*\b"
)
RUST_TEST_ATTR_RE = re.compile(
    r"^#\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^)]*\))?\s*\]$"
)
RUST_CFG_ATTR_TEST_RE = re.compile(
    r"^#\[\s*cfg_attr\s*\((.+),\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^)]*\))?\s*\)\s*\]$",
    re.DOTALL,
)
RUST_CFG_ATTR_RE = re.compile(r"^#\[\s*cfg\s*\((.*)\)\s*\]$", re.DOTALL)
RUST_DEAD_CODE_ALLOW_RE = re.compile(r"^#\[\s*(?:allow|expect)\s*\([^)]*\bdead_code\b[^)]*\)\s*\]$")
RUST_TOP_LEVEL_TEST_RE = re.compile(r"(?m)^#\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test\b")
RUST_IDENT_CHAR_RE = re.compile(r"[A-Za-z0-9_]")
RUST_ASSERT_EQ_RE = re.compile(r"\bassert_(?:eq|ne)!\s*\(")
RUST_OS_PATH_CALLEE_RE = re.compile(
    r"\b(?:validate_local_open_path|validate_system_path|read_bounded_external_import_file|"
    r"sanitize_initial_directory|fs::read|fs::read_to_string|fs::write|fs::metadata|"
    r"fs::symlink_metadata|fs::canonicalize|fs::create_dir|fs::create_dir_all|"
    r"fs::remove_file|fs::remove_dir|fs::remove_dir_all|File::open|File::create)\s*\("
)
RUST_UNIX_COMMAND_RE = re.compile(
    r'\bCommand::new\(\s*"(?:sh|bash|chmod|chown|ln|rm|cp|mv|cat|touch|true|false)"\s*\)'
)
RUST_HOME_ENV_RE = re.compile(r'\benv::var(?:_os)?\(\s*"HOME"\s*\)')
JS_URL_PATHNAME_RE = re.compile(r"\bnew\s+URL\s*\([^)]*import\.meta\.url[^)]*\)\.pathname\b")
RUST_FILE_URL_CALLEE_RE = re.compile(
    r"\b(?:FilePath::from_str|Url::from_file_path|normalize_dialog_file_path)\s*\("
)
RUST_FS_CREATE_CALLEE_RE = re.compile(
    r"\b(?:fs::write|fs::create_dir|fs::create_dir_all|File::create|create_file|create_directory)\s*\("
)
RUST_POSIX_PATH_LITERAL_RE = re.compile(
    r'(?<!r)(?:"(/(?:tmp|home|etc|var|usr|opt|mnt|private)/[^"]*)"|r#*"(/(?:tmp|home|etc|var|usr|opt|mnt|private)/[^"]*)"#*)'
)
RUST_POSIX_FILE_URL_LITERAL_RE = re.compile(r'"file:///(?![A-Za-z]:/)[^"]*"')
RUST_STRING_LITERAL_RE = re.compile(r'(?:r(#*)"(.*?)"\1|"((?:[^"\\]|\\.)*)")', re.DOTALL)
RUST_TEMP_HELPER_NAME_RE = re.compile(
    r"^(?:unique_[a-z0-9_]*(?:dir|vault|path|root)|build_sibling_temp_[a-z0-9_]*)$"
)
RUST_RAW_PATH_BINDING_RE = re.compile(
    r"\blet\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*([^;]+);"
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
RUST_STMT_PREFIX_RE = re.compile(r"^(?:let|return|assert(?:_eq|_ne)?!)\b")
RUST_CFG_KV_RE = re.compile(r'^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"$')
RUST_CFG_TEST_WORD_RE = re.compile(r"\btest\b")
RUST_CFG_TEST_BLOCK_RE = re.compile(r"(?m)^#\[cfg\((?:test|all\(test\b)")
RUST_TRAILING_TEST_MOD_RE = re.compile(
    r"(?m)^#\[cfg\((?:test|all\(test\b)[^\n]*\]\s*\n\s*mod\s+tests\b"
)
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
SH_BARE_PYTHON3_RE = re.compile(r"(?m)^\s*python3\s+")
SH_RUST_VERSION_OR_TARGET_RE = re.compile(r"\b(?:rustup\s+target\s+list\s+--installed|rustc\s+--version)\b")
CI_FLOATING_RUST_RE = re.compile(r"dtolnay/rust-toolchain@(?:stable|beta|nightly)\b")
CI_UNPINNED_TYPESCRIPT_RE = re.compile(r"\bnpm\s+install\s+-g\s+typescript(?:\s|$)")
CI_DEPRECATED_NODE20_ACTIONS_RE = re.compile(
    r"actions/(?:checkout@v[1-4]|setup-node@v[1-4]|setup-python@v[1-5])\b"
)
REQUIRED_TOOLCHAIN_COMPONENTS = frozenset({"rustfmt", "clippy"})
REQUIRED_TOOLCHAIN_TARGETS = frozenset({"wasm32-unknown-unknown"})
NON_NEWLINE_RUN_RE = re.compile(r"[^\n]+")
RUST_BLOCK_COMMENT_EDGE_RE = re.compile(r"/\*|\*/")
_ASCII_IDENT_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"
)
RUST_FAST_TOKEN_RE = re.compile(
    r'//[^\n]*'
    r'|/\*'
    r'|"'
    r"|'\\[^\n]?[^']*'?|'[^'\n]'"
)
RUST_NORMAL_STRING_RE = re.compile(r'"[^"\\]*(?:\\[\s\S][^"\\]*)*"?')
JS_COMMENT_OR_STRING_RE = re.compile(
    r"""'[^'\\]*(?:\\[\s\S][^'\\]*)*'?|"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|`[^`\\]*(?:\\[\s\S][^`\\]*)*`?|//[^\n]*|/\*[\s\S]*?(?:\*/|$)"""
)
VERIFY_TIMEOUT_WRAPPER_RE = re.compile(r"^(?:run_with_timeout\s+\S+\s+|timeout\s+\S+\s+)")
NON_WS_RE = re.compile(r"\S")
RUST_DELIM_RE = re.compile(r"[{}()\[\];]")
_JS_EVAL_PRECHECK_RE = re.compile(r"eval\s*\(")
_JS_NEW_FUNC_PRECHECK_RE = re.compile(r"new\s+Function\s*\(")
_JS_EXPORT_STAR_PRECHECK_RE = re.compile(r"export\s+\*\s+from\b")
_JS_FETCH_PRECHECK_RE = re.compile(r"fetch\s*\(")
_WORKSPACE_REL_CACHE: dict[pathlib.Path, str] = {}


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


def split_rust_production_text(text: str) -> str:
    """Returns Rust source preceding the first top-level #[cfg(test)] or #[cfg(all(test, ...))] block."""
    match = RUST_CFG_TEST_BLOCK_RE.search(text)
    return text[: match.start()] if match else text


def split_rust_production_lines(text: str) -> list[str]:
    """Returns lines before the first top-level #[cfg(test)] or #[cfg(all(test, ...))] block."""
    return split_rust_production_text(text).splitlines()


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
        if b"\r\n" in raw:
            errors.append(f"{rel}: contains CRLF line endings")
        if not raw.endswith(b"\n"):
            errors.append(f"{rel}: missing trailing EOF newline")
        try:
            text = raw.decode("utf-8")
            if text_cache is not None:
                text_cache[path] = text
        except UnicodeDecodeError:
            text = raw.decode("utf-8", errors="replace")
        if b" \n" in raw or b"\t\n" in raw or b" \r" in raw or b"\t\r" in raw or raw[-1] in (32, 9):
            for line_no, line in enumerate(text.splitlines(), 1):
                if line.endswith((" ", "\t")):
                    errors.append(f"{rel}:{line_no}: trailing whitespace")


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
        if text_cache is not None and path in text_cache:
            text = text_cache[path]
        else:
            text = path.read_text(encoding="utf-8")
            if text_cache is not None:
                text_cache[path] = text
        if suffix in SLASH_HEADER_EXTENSIONS:
            valid = text.startswith(slash_prefix)
        elif text.startswith("#!"):
            first_newline = text.find("\n")
            remainder = text[first_newline + 1 :] if first_newline >= 0 else ""
            valid = remainder.startswith(hash_prefix)
        else:
            valid = text.startswith(hash_prefix)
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


def parse_spec_filename(filename: str) -> str | None:
    """Parses a docs/specs/*.md filename into its stable spec family ID."""
    matched = SPEC_FILENAME_RE.match(filename)
    if matched is None:
        return None
    return matched.group("family")


def parse_semver_tuple(version: str) -> tuple[int, int, int] | None:
    """Parses canonical SemVer 2.0.0 X.Y.Z (no leading zeros) into an int tuple."""
    if not SEMVER_EXACT_RE.match(version):
        return None
    parts = version.split(".")
    if any(len(part) > 1 and part.startswith("0") for part in parts):
        return None
    return int(parts[0]), int(parts[1]), int(parts[2])


def read_spec_header_lines(path: pathlib.Path, max_lines: int = 20) -> list[str]:
    """Reads at most `max_lines` header lines from a spec file without loading its full body."""
    header_lines: list[str] = []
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
) -> str | None:
    """Verifies spec header metadata has non-draft Status/Title and exact SemVer >= 0.10.0."""
    lines = read_spec_header_lines(path)
    title_line, version_value, status_value = extract_spec_header(lines)
    if title_line is not None and SPEC_TITLE_DRAFT_RE.search(title_line):
        errors.append(
            f"{relative_path}: spec title must not contain '(Working Draft)' or "
            "'(Draft)' (P-SPEC-VERSION)"
        )
    if version_value is None:
        errors.append(
            f"{relative_path}: spec must declare an exact '**Version:** X.Y.Z' header "
            "(P-SPEC-VERSION)"
        )
        parsed_semver = None
    else:
        parsed_semver = parse_semver_tuple(version_value)
        if parsed_semver is None:
            errors.append(
                f"{relative_path}: spec '**Version:**' header must be exact SemVer X.Y.Z "
                f"without '-draft' (found {version_value!r}) (P-SPEC-VERSION)"
            )
        elif parsed_semver < SPEC_MIN_VERSION:
            errors.append(
                f"{relative_path}: spec version '{version_value}' must be >= 0.10.0 "
                "(P-SPEC-VERSION)"
            )
    if status_value is None:
        errors.append(
            f"{relative_path}: spec must declare a '**Status:**' header (P-SPEC-VERSION)"
        )
    elif SPEC_STATUS_DRAFT_WORD_RE.search(status_value):
        errors.append(
            f"{relative_path}: spec '**Status:**' must not declare draft status "
            f"(found {status_value!r}) (P-SPEC-VERSION)"
        )
    return version_value if parsed_semver is not None else None


def check_spec_versioning(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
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
                f"{relative_path}: nested spec subdirectories under docs/specs/ are forbidden; "
                "place specs directly at 'docs/specs/<nom|strat>-<topic>-spec.md' (P-SPEC-VERSION)"
            )
            continue
        actual_spec_rels.add(relative_path)
        family = parse_spec_filename(path.name)
        if family is None:
            errors.append(
                f"{relative_path}: invalid spec filename; expected stable "
                "'<nom|strat>-<topic>-spec.md' without version suffix or '-draft' "
                "(P-SPEC-VERSION)"
            )
            continue
        check_spec_header(path, relative_path, errors)

    governance_path = root / "docs" / "spec-governance.md"
    if governance_path.is_file():
        gov_specs = set(DOC_SPEC_PATH_RE.findall(governance_path.read_text(encoding="utf-8")))
        for missing_spec in sorted(actual_spec_rels - gov_specs):
            errors.append(
                f"docs/spec-governance.md: Classification Matrix missing '{missing_spec}' "
                "(P-SPEC-VERSION)"
            )
        for stale_spec in sorted(gov_specs - actual_spec_rels):
            errors.append(
                f"docs/spec-governance.md: Classification Matrix references missing spec "
                f"'{stale_spec}' (P-SPEC-VERSION)"
            )


def _blank_preserving_newlines(segment: str) -> str:
    """Replaces all non-newline characters in `segment` with spaces."""
    if "\n" not in segment:
        return " " * len(segment)
    return NON_NEWLINE_RUN_RE.sub(lambda match: " " * len(match.group(0)), segment)


def _find_rust_block_comment_end(text: str, start_after_open: int) -> int:
    """Finds the end index of a possibly nested Rust `/* ... */` block comment."""
    depth = 1
    cursor = start_after_open
    for edge in RUST_BLOCK_COMMENT_EDGE_RE.finditer(text, cursor):
        if edge.group(0) == "/*":
            depth += 1
        else:
            depth -= 1
            if depth == 0:
                return edge.end()
    return len(text)


def _scan_rust_masked(text: str) -> tuple[str, str]:
    """Single-pass C-regex scanner returning `(comment_free, masked)` for Rust source."""
    length = len(text)
    comment_free_pieces: list[str] = []
    masked_pieces: list[str] = []
    cursor = 0
    search = RUST_FAST_TOKEN_RE.search
    ident_chars = _ASCII_IDENT_CHARS
    while cursor < length:
        match = search(text, cursor)
        if match is None:
            tail = text[cursor:]
            comment_free_pieces.append(tail)
            masked_pieces.append(tail)
            break
        start = match.start()
        token = match.group(0)
        if token == '"':
            hashes_start = start
            while hashes_start > cursor and text[hashes_start - 1] == "#":
                hashes_start -= 1
            prefix_start = -1
            if hashes_start > cursor and text[hashes_start - 1] == "r":
                cand_start = hashes_start - 1
                if cand_start > cursor and text[cand_start - 1] in ("b", "c"):
                    cand_start -= 1
                if cand_start == 0 or text[cand_start - 1] not in ident_chars:
                    prefix_start = cand_start
            if prefix_start >= 0:
                if prefix_start > cursor:
                    code_seg = text[cursor:prefix_start]
                    comment_free_pieces.append(code_seg)
                    masked_pieces.append(code_seg)
                closing = '"' + ("#" * (start - hashes_start))
                close_idx = text.find(closing, start + 1)
                end = length if close_idx < 0 else close_idx + len(closing)
                raw_seg = text[prefix_start:end]
                comment_free_pieces.append(raw_seg)
                masked_pieces.append(_blank_preserving_newlines(raw_seg))
                cursor = end
            else:
                if start > cursor:
                    code_seg = text[cursor:start]
                    comment_free_pieces.append(code_seg)
                    masked_pieces.append(code_seg)
                next_q = text.find('"', start + 1)
                next_bs = text.find("\\", start + 1)
                if next_bs < 0 or (0 <= next_q < next_bs):
                    end = length if next_q < 0 else next_q + 1
                else:
                    str_match = RUST_NORMAL_STRING_RE.match(text, start)
                    end = str_match.end() if str_match is not None else length
                str_seg = text[start:end]
                comment_free_pieces.append(str_seg)
                masked_pieces.append(_blank_preserving_newlines(str_seg))
                cursor = end
        elif token == "/*":
            if start > cursor:
                code_seg = text[cursor:start]
                comment_free_pieces.append(code_seg)
                masked_pieces.append(code_seg)
            end = _find_rust_block_comment_end(text, match.end())
            blank = _blank_preserving_newlines(text[start:end])
            comment_free_pieces.append(blank)
            masked_pieces.append(blank)
            cursor = end
        elif token[0] == "/":
            if start > cursor:
                code_seg = text[cursor:start]
                comment_free_pieces.append(code_seg)
                masked_pieces.append(code_seg)
            blank = " " * len(token)
            comment_free_pieces.append(blank)
            masked_pieces.append(blank)
            cursor = match.end()
        else:
            if start > cursor:
                code_seg = text[cursor:start]
                comment_free_pieces.append(code_seg)
                masked_pieces.append(code_seg)
            comment_free_pieces.append(token)
            masked_pieces.append(_blank_preserving_newlines(token))
            cursor = match.end()
    return "".join(comment_free_pieces), "".join(masked_pieces)


def mask_rust_non_code(text: str) -> str:
    """Replaces Rust comments, strings, and char literals with spaces while preserving line offsets."""
    return _scan_rust_masked(text)[1]


def _get_rust_scanned(
    path: pathlib.Path,
    text: str,
    scan_cache: dict[pathlib.Path, tuple[str, str]] | None,
    masked_cache: dict[pathlib.Path, str] | None = None,
) -> tuple[str, str]:
    """Returns cached `(comment_free, masked)` for `path`, scanning once per file."""
    if scan_cache is not None:
        cached = scan_cache.get(path)
        if cached is not None:
            return cached
        scanned = _scan_rust_masked(text)
        scan_cache[path] = scanned
        if masked_cache is not None:
            masked_cache[path] = scanned[1]
        return scanned
    scanned = _scan_rust_masked(text)
    if masked_cache is not None:
        masked_cache[path] = scanned[1]
    return scanned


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

    def load_rust(path: pathlib.Path) -> str:
        cached = rust_text_cache.get(path)
        if cached is None:
            cached = path.read_text(encoding="utf-8")
            rust_text_cache[path] = cached
        return cached

    for path in files:
        if path.suffix != ".rs":
            continue
        rel = _resolve_rel_path(path, ROOT, rel_map, root_posix)
        is_workspace_crate = rel.startswith("crates/")
        is_plugin_crate = rel.startswith("plugins/")
        if not is_workspace_crate and not is_plugin_crate:
            continue
        text = load_rust(path)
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
        has_use_check = "use crate::" in prod_text and (
            "use super::" in prod_text or "use self::" in prod_text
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
                errors.append(f"{rel}:{idx}: forbidden stdout/stderr debug macro in library/plugin crate")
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
    check_rust_module_cycles(
        cfg_source_files,
        errors,
        text_cache=rust_text_cache,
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


def _split_cfg_arguments(argument_text: str) -> list[str]:
    """Splits a Rust `cfg(...)` argument list on top-level commas."""
    parts: list[str] = []
    depth = 0
    in_string = False
    start = 0
    for index, character in enumerate(argument_text):
        if character == '"' and (index == 0 or argument_text[index - 1] != "\\"):
            in_string = not in_string
        elif not in_string:
            if character == "(":
                depth += 1
            elif character == ")":
                depth -= 1
            elif character == "," and depth == 0:
                piece = argument_text[start:index].strip()
                if piece:
                    parts.append(piece)
                start = index + 1
    tail = argument_text[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def eval_rust_cfg_predicate(expression: str, target_os: str) -> bool | None:
    """Evaluates a Rust `cfg(...)` predicate for `linux` or `windows`; returns None if unknown."""
    trimmed = expression.strip()
    if not trimmed:
        return None
    for operator in ("not", "all", "any"):
        prefix = f"{operator}("
        if trimmed.startswith(prefix) and trimmed.endswith(")"):
            inner = trimmed[len(prefix) : -1]
            operands = [
                eval_rust_cfg_predicate(part, target_os) for part in _split_cfg_arguments(inner)
            ]
            if operator == "not":
                if len(operands) != 1 or operands[0] is None:
                    return None
                return not operands[0]
            if operator == "all":
                if any(value is False for value in operands):
                    return False
                if all(value is True for value in operands):
                    return True
                return None
            if any(value is True for value in operands):
                return True
            if all(value is False for value in operands):
                return False
            return None

    if trimmed == "test":
        return True
    if trimmed == "unix":
        return target_os == "linux"
    if trimmed == "windows":
        return target_os == "windows"

    key_value = RUST_CFG_KV_RE.match(trimmed)
    if key_value:
        key, value = key_value.group(1), key_value.group(2)
        if key == "target_os":
            return value == target_os
        if key == "target_family":
            if value == "unix":
                return target_os == "linux"
            if value == "windows":
                return target_os == "windows"
            return False
    return None


def _scan_balanced_delimiter(
    masked: str,
    open_index: int,
    open_char: str,
    close_char: str,
    end: int | None = None,
) -> int:
    """Returns the index right after the matching `close_char`, or `end`/`len(masked)` if unbalanced."""
    limit = len(masked) if end is None else end
    find = masked.find
    if open_index >= limit or masked[open_index] != open_char:
        open_index = find(open_char, open_index, limit)
        if open_index < 0:
            return limit
    depth = 1
    pos = open_index + 1
    next_open = find(open_char, pos, limit)
    next_close = find(close_char, pos, limit)
    while next_close >= 0:
        if 0 <= next_open < next_close:
            depth += 1
            next_open = find(open_char, next_open + 1, limit)
        else:
            depth -= 1
            if depth == 0:
                return next_close + 1
            next_close = find(close_char, next_close + 1, limit)
    return limit


def mask_rust_comments_only(text: str) -> str:
    """Replaces Rust `//` and `/* ... */` comments with spaces while keeping string literals intact."""
    return _scan_rust_masked(text)[0]


def _eval_cfg_attributes(
    attributes: list[str],
    parent_linux: bool = True,
    parent_windows: bool = True,
) -> tuple[bool, bool, bool, bool, bool]:
    """Evaluates attributes on a Rust item: (active_linux, active_windows, is_test, is_cfg_test, allows_dead_code)."""
    active_linux = parent_linux
    active_windows = parent_windows
    is_test = False
    is_cfg_test = False
    allows_dead_code = False
    for attribute in attributes:
        if "test" in attribute and RUST_TEST_ATTR_RE.match(attribute):
            is_test = True
        if "cfg_attr" in attribute:
            cfg_attr_test = RUST_CFG_ATTR_TEST_RE.match(attribute)
            if cfg_attr_test:
                is_test = True
                condition = cfg_attr_test.group(1)
                if eval_rust_cfg_predicate(condition, "linux") is False:
                    active_linux = False
                if eval_rust_cfg_predicate(condition, "windows") is False:
                    active_windows = False
        if "dead_code" in attribute and RUST_DEAD_CODE_ALLOW_RE.match(attribute):
            allows_dead_code = True
        if "cfg" in attribute:
            cfg_match = RUST_CFG_ATTR_RE.match(attribute)
            if cfg_match:
                cfg_body = cfg_match.group(1)
                if "test" in cfg_body and RUST_CFG_TEST_WORD_RE.search(cfg_body):
                    is_cfg_test = True
                if eval_rust_cfg_predicate(cfg_body, "linux") is False:
                    active_linux = False
                if eval_rust_cfg_predicate(cfg_body, "windows") is False:
                    active_windows = False
    return active_linux, active_windows, is_test, is_cfg_test, allows_dead_code


def _parse_rust_top_level_items(
    raw_text: str,
    masked_text: str,
    region_start: int,
    region_end: int,
    parent_linux: bool = True,
    parent_windows: bool = True,
) -> list[dict[str, object]]:
    """Splits a Rust module or file span into top-level items with platform cfg and nested mod metadata."""
    items: list[dict[str, object]] = []
    cursor = region_start
    line_num = raw_text.count("\n", 0, region_start) + 1
    line_pos = region_start
    ws_search = NON_WS_RE.search
    delim_finditer = RUST_DELIM_RE.finditer
    while cursor < region_end:
        ws_match = ws_search(masked_text, cursor, region_end)
        if ws_match is None:
            break
        cursor = ws_match.start()

        if masked_text.startswith("#![", cursor):
            cursor = _scan_balanced_delimiter(masked_text, cursor + 2, "[", "]", region_end)
            continue

        attributes: list[str] = []
        while cursor < region_end:
            ws_match = ws_search(masked_text, cursor, region_end)
            if ws_match is None:
                cursor = region_end
                break
            cursor = ws_match.start()
            if masked_text.startswith("#[", cursor) and not masked_text.startswith("#![", cursor):
                attr_end = _scan_balanced_delimiter(masked_text, cursor + 1, "[", "]", region_end)
                attributes.append(raw_text[cursor:attr_end].strip())
                cursor = attr_end
                continue
            break

        if cursor >= region_end:
            break

        item_start = cursor
        semicolon_terminated = bool(
            RUST_SEMICOLON_ITEM_RE.match(masked_text, item_start, region_end)
            or RUST_CONST_VALUE_ITEM_RE.match(masked_text, item_start, region_end)
        )
        brace_depth = 0
        paren_depth = 0
        bracket_depth = 0
        item_end = region_end
        for delim in delim_finditer(masked_text, cursor, region_end):
            character = delim.group(0)
            if character == "{":
                if (
                    brace_depth == 0
                    and paren_depth == 0
                    and bracket_depth == 0
                    and not semicolon_terminated
                ):
                    item_end = _scan_balanced_delimiter(
                        masked_text, delim.start(), "{", "}", region_end
                    )
                    break
                brace_depth += 1
            elif character == "}":
                brace_depth -= 1
                if brace_depth == 0 and paren_depth == 0 and bracket_depth == 0:
                    if not semicolon_terminated:
                        item_end = delim.end()
                        break
            elif character == "(":
                paren_depth += 1
            elif character == ")":
                paren_depth -= 1
            elif character == "[":
                bracket_depth += 1
            elif character == "]":
                bracket_depth -= 1
            elif (
                character == ";"
                and brace_depth == 0
                and paren_depth == 0
                and bracket_depth == 0
            ):
                item_end = delim.end()
                break
        cursor = item_end

        masked_item = masked_text[item_start:item_end]
        if attributes:
            active_linux, active_windows, is_test, is_cfg_test, allows_dead_code = (
                _eval_cfg_attributes(attributes, parent_linux, parent_windows)
            )
            path_attr_value: str | None = None
            for attribute in attributes:
                if "path" in attribute:
                    path_match = RUST_PATH_ATTR_RE.match(attribute)
                    if path_match:
                        path_attr_value = path_match.group(1)
        else:
            active_linux = parent_linux
            active_windows = parent_windows
            is_test = False
            is_cfg_test = False
            allows_dead_code = False
            path_attr_value = None

        body_start = item_start
        body_end = item_end

        inline_mod_match = RUST_INLINE_MOD_RE.match(masked_item)
        if inline_mod_match:
            kind = "mod"
            name = inline_mod_match.group(1)
            brace_open = item_start + inline_mod_match.end() - 1
            body_start = brace_open + 1
            body_end = max(body_start, item_end - 1)
            scan_code = masked_item
        else:
            external_mod_match = RUST_EXTERNAL_MOD_RE.match(masked_item)
            if external_mod_match:
                kind = "ext_mod"
                name = external_mod_match.group(1)
                scan_code = ""
            else:
                fn_match = RUST_PRIVATE_FREE_FN_RE.match(masked_item)
                if fn_match:
                    if not is_test and not allows_dead_code:
                        kind = "helper"
                        name = fn_match.group(1)
                        scan_code = masked_item[fn_match.end() :]
                    else:
                        kind = "root"
                        name = ""
                        scan_code = masked_item
                else:
                    scoped_item_match = RUST_SCOPED_HELPER_ITEM_RE.match(masked_item)
                    if scoped_item_match:
                        if not allows_dead_code and scoped_item_match.group(1) != "_":
                            kind = "helper"
                            name = scoped_item_match.group(1)
                            scan_code = masked_item[scoped_item_match.end() :]
                        else:
                            kind = "root"
                            name = ""
                            scan_code = masked_item
                    else:
                        impl_match = RUST_IMPL_TARGET_RE.match(masked_item)
                        if impl_match:
                            kind = "impl"
                            name = impl_match.group(1)
                            scan_code = masked_item
                        elif masked_item.startswith(("use ", "pub use ", "pub(")) and "use " in masked_item.split("{", 1)[0]:
                            kind = "use"
                            name = ""
                            scan_code = masked_item
                        else:
                            kind = "root"
                            name = ""
                            scan_code = masked_item

        line_num += raw_text.count("\n", line_pos, item_start)
        line_pos = item_start
        items.append(
            {
                "kind": kind,
                "name": name,
                "line": line_num,
                "start": item_start,
                "end": item_end,
                "body_start": body_start,
                "body_end": body_end,
                "active_linux": active_linux,
                "active_windows": active_windows,
                "is_test": is_test,
                "is_cfg_test": is_cfg_test,
                "path_attr": path_attr_value,
                "scan_code": scan_code,
            }
        )
    return items


def _get_parsed_rust_items(
    path: pathlib.Path,
    raw_text: str,
    masked_text: str,
    span_start: int,
    span_end: int,
    parent_linux: bool,
    parent_windows: bool,
    items_cache: dict[tuple[pathlib.Path, int, int], list[dict[str, object]]] | None = None,
) -> list[dict[str, object]]:
    """Returns parsed top-level Rust items for `(path, span_start, span_end)`, reusing cached parses."""
    if items_cache is None:
        return _parse_rust_top_level_items(
            raw_text, masked_text, span_start, span_end, parent_linux, parent_windows
        )
    cache_key = (path, span_start, span_end)
    base_items = items_cache.get(cache_key)
    if base_items is None:
        base_items = _parse_rust_top_level_items(
            raw_text, masked_text, span_start, span_end, True, True
        )
        items_cache[cache_key] = base_items
    if parent_linux and parent_windows:
        return base_items
    return [
        {
            **item,
            "active_linux": parent_linux and bool(item["active_linux"]),
            "active_windows": parent_windows and bool(item["active_windows"]),
        }
        for item in base_items
    ]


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
                walk_items(
                    path,
                    raw_text,
                    masked_text,
                    int(item["body_start"]),
                    int(item["body_end"]),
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
        if text_cache is not None and path in text_cache:
            text = text_cache[path]
        else:
            text = path.read_text(encoding="utf-8")
            if text_cache is not None:
                text_cache[path] = text
        if "#[path" not in text and "mod " not in text:
            continue
        if scan_cache is not None:
            _comment_free, masked = _get_rust_scanned(path, text, scan_cache, masked_cache)
        elif masked_cache is not None and path in masked_cache:
            masked = masked_cache[path]
        else:
            masked = mask_rust_non_code(text)
            if masked_cache is not None:
                masked_cache[path] = masked
        if "#[path" not in masked and "mod " not in masked:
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
                    f"{rel_path}:{item['line']}: Unix-only import 'std::os::unix::*' is not gated "
                    "with #[cfg(unix)] (breaks Windows builds)"
                )
            elif "std::os::linux::" in use_code and bool(item["active_windows"]):
                errors.append(
                    f"{rel_path}:{item['line']}: Linux-only import 'std::os::linux::*' is not gated "
                    "with #[cfg(target_os = \"linux\")] (breaks Windows builds)"
                )
            elif "std::os::windows::" in use_code and bool(item["active_linux"]):
                errors.append(
                    f"{rel_path}:{item['line']}: Windows-only import 'std::os::windows::*' is not "
                    "gated with #[cfg(windows)] (breaks Unix/Linux builds)"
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
                f"{rel_path}:{helper['line']}: ungated test helper '{helper_name}' is only "
                "reachable on Unix/Linux (triggers dead_code on Windows under -D warnings); "
                "gate it with matching #[cfg(...)] or add a cross-platform test caller"
            )
        elif on_windows and not on_linux:
            errors.append(
                f"{rel_path}:{helper['line']}: ungated test helper '{helper_name}' is only "
                "reachable on Windows (triggers dead_code on Unix/Linux under -D warnings); "
                "gate it with matching #[cfg(...)] or add a cross-platform test caller"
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
        if text_cache is not None and path in text_cache:
            text = text_cache[path]
        else:
            text = path.read_text(encoding="utf-8")
            if text_cache is not None:
                text_cache[path] = text
        if "#[cfg" not in text and "std::os::" not in text:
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


def _blank_span(chars: list[str], start: int, end: int) -> None:
    """Replaces non-newline characters in `chars[start:end]` with spaces."""
    for idx in range(start, min(end, len(chars))):
        if chars[idx] != "\n":
            chars[idx] = " "


def _mask_rust_os_gated_blocks(
    raw_text: str,
    masked_text: str,
    target_os: str,
) -> tuple[str, str]:
    """Blanks `#[cfg(...)]` items/blocks inactive on `target_os` while preserving line offsets."""
    if "#[cfg" not in masked_text:
        return raw_text, masked_text
    raw_chars = list(raw_text)
    masked_chars = list(masked_text)
    length = len(masked_text)
    cursor = 0
    while cursor < length:
        pos = masked_text.find("#[", cursor)
        if pos < 0:
            break
        if pos + 2 < length and masked_text[pos + 2] == "!":
            cursor = pos + 3
            continue
        attr_end = _scan_balanced_delimiter(masked_text, pos + 1, "[", "]")
        attr_text = raw_text[pos:attr_end].strip()
        cfg_match = RUST_CFG_ATTR_RE.match(attr_text)
        if cfg_match is None or eval_rust_cfg_predicate(cfg_match.group(1), target_os) is not False:
            cursor = attr_end
            continue

        next_cursor = attr_end
        while next_cursor < length:
            while next_cursor < length and masked_text[next_cursor].isspace():
                next_cursor += 1
            if masked_text.startswith("#[", next_cursor):
                next_cursor = _scan_balanced_delimiter(masked_text, next_cursor + 1, "[", "]")
                continue
            break

        if next_cursor >= length:
            _blank_span(raw_chars, pos, length)
            _blank_span(masked_chars, pos, length)
            break

        if masked_text[next_cursor] == "{":
            block_end = _scan_balanced_delimiter(masked_text, next_cursor, "{", "}")
            _blank_span(raw_chars, pos, block_end)
            _blank_span(masked_chars, pos, block_end)
            cursor = block_end
            continue

        semicolon_only = bool(
            RUST_SEMICOLON_ITEM_RE.match(masked_text, next_cursor)
            or RUST_CONST_VALUE_ITEM_RE.match(masked_text, next_cursor)
            or RUST_STMT_PREFIX_RE.match(masked_text, next_cursor)
        )
        scan = next_cursor
        brace_depth = 0
        paren_depth = 0
        bracket_depth = 0
        stmt_end = length
        while scan < length:
            ch = masked_text[scan]
            if ch == "{":
                brace_depth += 1
            elif ch == "}":
                if brace_depth == 0:
                    stmt_end = scan
                    break
                brace_depth -= 1
                if brace_depth == 0 and paren_depth == 0 and bracket_depth == 0 and not semicolon_only:
                    stmt_end = scan + 1
                    break
            elif ch == "(":
                paren_depth += 1
            elif ch == ")":
                paren_depth = max(0, paren_depth - 1)
            elif ch == "[":
                bracket_depth += 1
            elif ch == "]":
                bracket_depth = max(0, bracket_depth - 1)
            elif ch == ";" and brace_depth == 0 and paren_depth == 0 and bracket_depth == 0:
                stmt_end = scan + 1
                break
            scan += 1

        _blank_span(raw_chars, pos, stmt_end)
        _blank_span(masked_chars, pos, stmt_end)
        cursor = max(stmt_end, attr_end)

    return "".join(raw_chars), "".join(masked_chars)


def _iter_balanced_calls(
    raw_text: str,
    masked_text: str,
    callee_re: re.Pattern[str],
) -> list[tuple[int, int, int]]:
    """Returns `(match_start, arg_start, arg_end)` tuples for every balanced call matching `callee_re`."""
    results: list[tuple[int, int, int]] = []
    for match in callee_re.finditer(masked_text):
        open_paren = match.end() - 1
        close_after = _scan_balanced_delimiter(masked_text, open_paren, "(", ")")
        if close_after > open_paren + 1:
            results.append((match.start(), open_paren + 1, close_after - 1))
    return results


def _split_top_level_commas(raw_slice: str, masked_slice: str) -> list[tuple[str, str]]:
    """Splits `(raw_slice, masked_slice)` on commas outside nested delimiters."""
    parts: list[tuple[str, str]] = []
    depth = 0
    start = 0
    for idx, ch in enumerate(masked_slice):
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            parts.append((raw_slice[start:idx].strip(), masked_slice[start:idx].strip()))
            start = idx + 1
    tail_raw = raw_slice[start:].strip()
    tail_masked = masked_slice[start:].strip()
    if tail_raw:
        parts.append((tail_raw, tail_masked))
    return parts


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
    comment_free: str,
    masked_text: str,
    item: dict[str, object],
    is_test_region: bool,
    errors: list[str],
) -> None:
    """Applies cross-OS Windows portability rules to one active-on-Windows Rust item."""
    start = int(item["start"])
    end = int(item["end"])
    item_raw, item_masked = _mask_rust_os_gated_blocks(
        comment_free[start:end], masked_text[start:end], "windows"
    )

    def abs_line(local_offset: int) -> int:
        return raw_text.count("\n", 0, start + local_offset) + 1

    # Class 2a: POSIX file:/// URLs without Windows drive letter passed to FilePath/Url file-path APIs.
    if "file:///" in item_raw:
        for call_start, arg_start, arg_end in _iter_balanced_calls(
            item_raw, item_masked, RUST_FILE_URL_CALLEE_RE
        ):
            arg_raw = item_raw[arg_start:arg_end]
            if RUST_POSIX_FILE_URL_LITERAL_RE.search(arg_raw):
                errors.append(
                    f"{rel_path}:{abs_line(call_start)}: POSIX file:/// URL without Windows drive "
                    "letter fails url::Url::to_file_path() on Windows; use cfg-selected platform path "
                    "(CROSS-OS-POSIX-PATH)"
                )

    # Class 2b: Hardcoded POSIX absolute paths passed to OS-path validators or fs APIs.
    if '"/' in item_raw and any(prefix in item_raw for prefix in POSIX_ROOT_PATH_PREFIXES):
        for call_start, arg_start, arg_end in _iter_balanced_calls(
            item_raw, item_masked, RUST_OS_PATH_CALLEE_RE
        ):
            arg_raw = item_raw[arg_start:arg_end]
            if RUST_POSIX_PATH_LITERAL_RE.search(arg_raw):
                errors.append(
                    f"{rel_path}:{abs_line(call_start)}: hardcoded POSIX absolute path in OS path/fs "
                    "call is relative or missing on Windows; use platform-native test fixtures "
                    "(CROSS-OS-POSIX-PATH)"
                )

    # Class 2c: Unix-only shell/tool Command::new(...) or ungated HOME env lookups on Windows.
    if "Command::new" in item_raw:
        for cmd_match in RUST_UNIX_COMMAND_RE.finditer(item_raw):
            errors.append(
                f"{rel_path}:{abs_line(cmd_match.start())}: Unix-only Command::new(...) call is not "
                "gated behind #[cfg(unix)] (breaks Windows CI/runtime) (CROSS-OS-UNIX-CMD)"
            )
    if '"HOME"' in item_raw and '"USERPROFILE"' not in item_raw:
        home_match = RUST_HOME_ENV_RE.search(item_raw)
        if home_match is not None:
            errors.append(
                f"{rel_path}:{abs_line(home_match.start())}: env::var(\"HOME\") in cross-platform "
                "code lacks USERPROFILE fallback or #[cfg(unix)] gate (CROSS-OS-ENV-HOME)"
            )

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
                f"{rel_path}:{item['line']}: temp-directory helper '{fn_name}' lacks an atomic "
                "sequence counter (fetch_add); concurrent calls can collide under Windows clock "
                "granularity (CROSS-OS-TEMP-UNIQUE)"
            )

    if not is_test_region:
        return

    # Class 1 & Class 4: Canonicalize vs raw path equality & VaultPath `/` vs raw OS `\` equality.
    if "assert_eq!" in item_masked:
        raw_path_vars: set[str] = set()
        if ".to_str(" in item_raw or ".to_string_lossy(" in item_raw:
            for bind_match in RUST_RAW_PATH_BINDING_RE.finditer(item_raw):
                var_name = bind_match.group(1)
                rhs = bind_match.group(2).strip()
                if (
                    RUST_RAW_PATH_RHS_RE.match(rhs)
                    and ".replace(" not in rhs
                    and "VaultPath::parse" not in rhs
                ):
                    raw_path_vars.add(var_name)

        for call_start, arg_start, arg_end in _iter_balanced_calls(
            item_raw, item_masked, RUST_ASSERT_EQ_RE
        ):
            args = _split_top_level_commas(item_raw[arg_start:arg_end], item_masked[arg_start:arg_end])
            if len(args) < 2:
                continue
            left_raw, left_masked = args[0]
            right_raw, right_masked = args[1]

            left_canon = "resolve_vault_file_path(" in left_masked or "canonicalize(" in left_masked
            right_canon = "resolve_vault_file_path(" in right_masked or "canonicalize(" in right_masked
            if left_canon != right_canon:
                other_masked = right_masked if left_canon else left_masked
                if ".join(" in other_masked or "temp_dir(" in other_masked:
                    errors.append(
                        f"{rel_path}:{abs_line(call_start)}: comparing canonicalized path against raw "
                        "non-canonicalized path breaks on Windows (\\\\?\\ verbatim prefix & 8.3 short "
                        "TEMP names); canonicalize both sides (CROSS-OS-CANONICAL)"
                    )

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
                    var in expr_raw
                    and re.search(rf"(?<!\.)\b{re.escape(var)}\b(?!\.[a-z_]*vault)", expr_raw)
                    for var in raw_path_vars
                )

            if (is_normalized_vault_path_expr(left_raw) and is_raw_os_path_str_expr(right_raw)) or (
                is_normalized_vault_path_expr(right_raw) and is_raw_os_path_str_expr(left_raw)
            ):
                errors.append(
                    f"{rel_path}:{abs_line(call_start)}: comparing forward-slash normalized VaultPath "
                    "directly against raw OS Path string breaks on Windows backslashes; normalize "
                    "separators via VaultPath::parse or replace('\\\\', \"/\") (CROSS-OS-VAULT-SLASH)"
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
            item_raw, item_masked, RUST_FS_CREATE_CALLEE_RE
        ):
            args = _split_top_level_commas(item_raw[arg_start:arg_end], item_masked[arg_start:arg_end])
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
                            f"{rel_path}:{call_line}: cross-platform test creates Windows-forbidden "
                            f"filename '{segment}'; gate behind #[cfg(unix)] or use portable names "
                            "(CROSS-OS-NTFS-FS)"
                        )
            folded_key = (base_expr, tuple(seg.lower() for seg in segments))
            previous = created_paths.get(folded_key)
            if previous is not None and previous[0] != segments:
                prev_joined = "/".join(previous[0])
                curr_joined = "/".join(segments)
                errors.append(
                    f"{rel_path}:{call_line}: cross-platform test creates case-colliding paths "
                    f"'{prev_joined}' (line {previous[1]}) and '{curr_joined}' under '{base_expr}', "
                    "which overwrite each other on Windows NTFS; use distinct names or gate case-tie "
                    "tests behind #[cfg(unix)] (CROSS-OS-NTFS-FS)"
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
        if text_cache is not None and path in text_cache:
            text = text_cache[path]
        else:
            text = path.read_text(encoding="utf-8")
            if text_cache is not None:
                text_cache[path] = text
        comment_free, masked = _get_rust_scanned(path, text, local_scan_cache, masked_cache)
        inherited = external_mod_cfgs.get(path.resolve()) if external_mod_cfgs else None
        is_integration_test = "/tests/" in f"/{rel_path}"
        if inherited is not None:
            parent_linux, parent_windows, is_test_mod = inherited
        else:
            parent_linux, parent_windows, is_test_mod = True, True, is_integration_test
        walk_region(
            path,
            rel_path,
            text,
            comment_free,
            masked,
            0,
            len(text),
            parent_linux,
            parent_windows,
            is_test_mod,
        )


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
            text = (
                text_cache[path]
                if text_cache is not None and path in text_cache
                else path.read_text(encoding="utf-8")
            )
            try:
                tree = ast.parse(text, filename=rel)
            except SyntaxError as error:
                errors.append(f"{rel}:{error.lineno or 1}: invalid Python syntax ({error.msg})")
                continue
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                if isinstance(node.func, ast.Attribute) and node.func.attr in {"write_text", "read_text"}:
                    method = node.func.attr
                    keywords = {kw.arg: kw.value for kw in node.keywords if kw.arg is not None}
                    line_no = node.lineno
                    if "encoding" not in keywords:
                        errors.append(
                            f"{rel}:{line_no}: Path.{method}() must specify encoding=\"utf-8\" "
                            "(CROSS-OS-SCRIPT-HYGIENE)"
                        )
                    if method == "write_text":
                        newline_val = keywords.get("newline")
                        is_lf = (
                            isinstance(newline_val, ast.Constant) and newline_val.value == "\n"
                        )
                        if not is_lf:
                            errors.append(
                                f"{rel}:{line_no}: Path.write_text() must specify newline=\"\\n\" so "
                                "Windows does not emit CRLF (CROSS-OS-SCRIPT-HYGIENE)"
                            )
                    continue
                is_subprocess_runner = (
                    isinstance(node.func, ast.Attribute)
                    and node.func.attr in {"run", "Popen", "call", "check_call", "check_output"}
                ) or (
                    isinstance(node.func, ast.Name) and node.func.id == "run_cmd"
                )
                if not is_subprocess_runner:
                    continue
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
                    errors.append(
                        f"{rel}:{node.lineno}: bare '{shell_name}' subprocess call resolves to "
                        "Windows System32 WSL stub; use resolve_bash_executable() instead "
                        "(CROSS-OS-SCRIPT-HYGIENE)"
                    )
        elif suffix == ".mjs" and rel.startswith("tests/frontend/"):
            text = (
                text_cache[path]
                if text_cache is not None and path in text_cache
                else path.read_text(encoding="utf-8")
            )
            if ".pathname" in text and "import.meta.url" in text:
                for match in JS_URL_PATHNAME_RE.finditer(text):
                    line_no = text.count("\n", 0, match.start()) + 1
                    errors.append(
                        f"{rel}:{line_no}: new URL(..., import.meta.url).pathname breaks on Windows "
                        "drive paths (produces /C:/...); use fileURLToPath(...) instead "
                        "(CROSS-OS-JS-PATH)"
                    )
        elif suffix == ".sh" and rel.startswith("scripts/") and rel != "scripts/install-linux.sh":
            text = (
                text_cache[path]
                if text_cache is not None and path in text_cache
                else path.read_text(encoding="utf-8")
            )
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
                            f"{rel}:{line_no}: bare 'python3' fails on Windows Git Bash where "
                            "setup-python provides 'python'; resolve Python portably "
                            "(CROSS-OS-SCRIPT-HYGIENE)"
                        )
                if ("rustup" in line or "rustc" in line) and SH_RUST_VERSION_OR_TARGET_RE.search(line) and "tr -d '\\r'" not in line and 'tr -d "\\r"' not in line:
                    errors.append(
                        f"{rel}:{line_no}: rustc/rustup command output must pipe through "
                        "tr -d '\\r' for Windows CRLF safety (CROSS-OS-SCRIPT-HYGIENE)"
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


def check_rust_module_cycles(
    files: list[pathlib.Path],
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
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

    for crate_src_prefix, rs_entries in sorted(crates_files.items()):
        prefix_len = len(crate_src_prefix)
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
            raw_text = (
                text_cache[path]
                if text_cache is not None and path in text_cache
                else path.read_text(encoding="utf-8")
            )
            prod_text = split_rust_production_text(raw_text)
            if "crate::" not in prod_text and "self::" not in prod_text and "super::" not in prod_text:
                continue
            seen_targets: set[pathlib.Path] = set()
            for line in prod_text.splitlines():
                if "::" not in line or (
                    "crate::" not in line and "self::" not in line and "super::" not in line
                ):
                    continue
                stripped = line.lstrip()
                if stripped.startswith("//"):
                    continue
                code = strip_js_comments_and_strings(line)
                for match in RUST_INTERNAL_PATH_RE.finditer(code):
                    target = resolve_rust_import_target(
                        match.group(1), source_mod, module_to_file
                    )
                    if target is not None and target != path and target not in seen_targets:
                        seen_targets.add(target)
                        graph[path].append(target)

        find_cycles(graph, errors, "Rust module", rel_map=rel_map)


def strip_js_comments(text: str) -> str:
    """Blanks JS `//` and `/* ... */` comments outside string literals while preserving newlines."""
    if "//" not in text and "/*" not in text:
        return text

    def replace_token(match: re.Match[str]) -> str:
        token = match.group(0)
        if token.startswith("//"):
            return ""
        if token.startswith("/*"):
            return "\n" * token.count("\n")
        return token

    return JS_COMMENT_OR_STRING_RE.sub(replace_token, text)


def _extract_js_import_specifiers(code_text: str) -> list[str]:
    """Extracts relative static and dynamic ES-module import specifiers from comment-free JS."""
    has_import = "import" in code_text
    if not has_import and "export" not in code_text:
        return []
    specifiers = [match.group(1) for match in JS_IMPORT_RE.finditer(code_text)]
    if has_import:
        specifiers.extend(match.group(1) for match in JS_DYNAMIC_IMPORT_RE.finditer(code_text))
    return specifiers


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
    if "export" in text and "*" in text and "from" in text and _JS_EXPORT_STAR_PRECHECK_RE.search(text):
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
                    f"{rel}: flat JS module at frontend/ root (only app.js stays at root; move into a domain folder)"
                )
            src_layer = ""
        else:
            src_layer = rel_parts[0]
            if src_layer not in FRONTEND_LAYER_ALLOWED_DEPS:
                errors.append(
                    f"{rel}: undeclared frontend JS folder '{src_layer}' "
                    f"(allowed: {', '.join(sorted(k for k in FRONTEND_LAYER_ALLOWED_DEPS if k))})"
                )
                continue

        allowed_targets = FRONTEND_LAYER_ALLOWED_DEPS[src_layer]
        if specifiers_cache is not None and path in specifiers_cache:
            specifiers = specifiers_cache[path]
        else:
            if stripped_cache is not None and path in stripped_cache:
                code_text = stripped_cache[path]
            else:
                code_text = strip_js_comments(path.read_text(encoding="utf-8"))
            specifiers = _extract_js_import_specifiers(code_text)

        rel_dir = posixpath.dirname(rel)
        for spec in specifiers:
            target_rel = posixpath.normpath(f"{rel_dir}/{spec}")
            if not target_rel.startswith("frontend/"):
                errors.append(f"{rel}: forbidden import escaping frontend/ '{spec}'")
                continue
            if known_rel_set is not None and target_rel in known_rel_set:
                target_exists = True
            else:
                target_exists = (root / target_rel).is_file()
            if not target_exists:
                errors.append(f"{rel}: broken relative import '{spec}' (missing target)")
                continue
            dst_parts = target_rel[len("frontend/") :].split("/")
            dst_layer = "" if len(dst_parts) == 1 else dst_parts[0]
            if dst_layer == src_layer:
                continue
            if dst_layer not in allowed_targets:
                src_label = src_layer or "frontend/<root>"
                dst_label = dst_layer or "frontend/<root>"
                errors.append(
                    f"{rel}: forbidden cross-layer import '{spec}' ({src_label} -> {dst_label})"
                )


def check_js_rules(
    files: list[pathlib.Path],
    errors: list[str],
    advisories: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
    preloaded_js_out: dict[str, str] | None = None,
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
        if text_cache is not None and path in text_cache:
            text = text_cache[path]
        else:
            text = path.read_text(encoding="utf-8")
            if text_cache is not None:
                text_cache[path] = text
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
        stripped_text = strip_js_comments(text)
        stripped_cache[path] = stripped_text
        if preloaded_js_out is not None:
            preloaded_js_out[rel] = stripped_text
        specifiers = _extract_js_import_specifiers(stripped_text)
        specifiers_cache[path] = specifiers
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
    find_cycles(graph, errors, "JS ES-module", rel_map=rel_map)


def find_cycles(
    graph: dict[pathlib.Path, list[pathlib.Path]],
    errors: list[str],
    label: str,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> None:
    """Detects circular dependencies via iterative three-color DFS."""
    state: dict[pathlib.Path, int] = {}
    reported: set[tuple[str, ...]] = set()
    root_posix = ROOT.as_posix().rstrip("/") + "/"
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
    prefix = plugin_root.as_posix().rstrip("/") + "/"
    prefix_len = len(prefix)
    count = 0
    for path in files:
        path_posix = path.as_posix()
        if not path_posix.startswith(prefix):
            continue
        rel_parts = path_posix[prefix_len:].split("/")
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
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces ADR 0001 containment, SPDX license allowlist, SHA-256 pinning, and bounds for vendor/."""
    vendor_entries_by_plugin: dict[tuple[str, str], list[pathlib.Path]] = defaultdict(list)
    root_posix = root.as_posix().rstrip("/") + "/"
    for path in files:
        rel = _resolve_rel_path(path, root, rel_map, root_posix)
        if "/vendor/" not in f"/{rel}":
            continue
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


def report_set_diff(
    label: str,
    actual: set[object],
    expected: set[object],
    errors: list[str],
) -> None:
    """Appends deterministic missing/unexpected errors when two sets diverge."""
    for item in sorted(expected - actual, key=str):
        errors.append(f"api-contract: {label} missing {item!r}")
    for item in sorted(actual - expected, key=str):
        errors.append(f"api-contract: {label} has undeclared entry {item!r}")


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


def load_overview_renderer(root: pathlib.Path) -> object | None:
    """Loads `render_api_overview` from `scripts/sync-api-overview.py` without creating bytecode."""
    script_path = root / "scripts" / "sync-api-overview.py"
    if not script_path.is_file():
        return None
    spec = importlib.util.spec_from_file_location("stratomicon_sync_api_overview", script_path)
    if spec is None or spec.loader is None:
        return None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return getattr(module, "render_api_overview", None)


def strip_rust_test_module(text: str) -> str:
    """Returns Rust source preceding the trailing `#[cfg(test)] mod tests` block."""
    match = RUST_TRAILING_TEST_MOD_RE.search(text)
    return text[: match.start()] if match else text


def check_contract_tauri_and_bridge_parity(
    files: list[pathlib.Path],
    commands: list[dict[str, object]],
    root: pathlib.Path,
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Verifies Tauri IPC commands, registrations, frontend invokes, and CoreBridge methods."""
    root_posix = root.as_posix().rstrip("/") + "/"
    contract_tauri = {
        str(cmd["transports"]["tauri"]["command"])
        for cmd in commands
        if cmd["transports"]["tauri"]["enabled"]
    }
    app_commands: set[str] = set()
    tauri_invokes: set[str] = set()
    bridge_methods: set[str] = set()
    for path in files:
        suffix = path.suffix
        if suffix not in {".rs", ".js"}:
            continue
        rel = _resolve_rel_path(path, root, rel_map, root_posix)
        if suffix == ".rs" and rel.startswith("crates/stratomicon-app/src/commands/"):
            raw = (
                text_cache[path]
                if text_cache is not None and path in text_cache
                else path.read_text(encoding="utf-8")
            )
            prod = strip_rust_test_module(raw)
            for match in TAURI_COMMAND_RE.finditer(prod):
                app_commands.add(match.group(1))
        elif suffix == ".js" and rel.startswith("frontend/transport/tauri"):
            raw = (
                text_cache[path]
                if text_cache is not None and path in text_cache
                else path.read_text(encoding="utf-8")
            )
            for match in TRANSPORT_INVOKE_CMD_RE.finditer(raw):
                tauri_invokes.add(match.group(1))
        elif suffix == ".rs" and rel.startswith("crates/stratomicon-protocol/src/bridge/"):
            raw = (
                text_cache[path]
                if text_cache is not None and path in text_cache
                else path.read_text(encoding="utf-8")
            )
            prod = strip_rust_test_module(raw)
            bridge_methods.update(CORE_BRIDGE_PUB_FN_RE.findall(prod))

    report_set_diff("stratomicon-app #[tauri::command]", app_commands, contract_tauri, errors)

    commands_mod = root / "crates" / "stratomicon-app" / "src" / "commands" / "mod.rs"
    if commands_mod.is_file():
        mod_text = (
            text_cache[commands_mod]
            if text_cache is not None and commands_mod in text_cache
            else commands_mod.read_text(encoding="utf-8")
        )
        handler_pos = mod_text.find("tauri::generate_handler![")
        handler_end = mod_text.find("]", handler_pos) if handler_pos >= 0 else -1
        handler_body = mod_text[handler_pos:handler_end] if handler_end > handler_pos else ""
        registered = set(TAURI_REGISTERED_HANDLER_RE.findall(handler_body))
        report_set_diff("tauri::generate_handler!", registered, contract_tauri, errors)

    report_set_diff("frontend/transport/tauri*.js invoke()", tauri_invokes, contract_tauri, errors)

    for cmd in commands:
        bridge_info = cmd["coreBridge"]
        if bridge_info["exposed"]:
            method_name = str(bridge_info["method"])
            if method_name not in bridge_methods:
                errors.append(
                    f"api-contract: command '{cmd['id']}' references missing CoreBridge::{method_name}"
                )


def check_contract_http_and_mcp_parity(
    files: list[pathlib.Path],
    commands: list[dict[str, object]],
    auxiliary_endpoints: list[dict[str, object]],
    root: pathlib.Path,
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Verifies axum HTTP routes, frontend HTTP executors, and MCP opt-in schemas/executors."""
    root_posix = root.as_posix().rstrip("/") + "/"
    contract_http_routes: set[tuple[str, str]] = {
        (str(cmd["transports"]["http"]["method"]), str(cmd["transports"]["http"]["path"]))
        for cmd in commands
        if cmd["transports"]["http"]["enabled"]
    }
    for endpoint in auxiliary_endpoints:
        contract_http_routes.add((str(endpoint["httpMethod"]), str(endpoint["httpPath"])))

    server_routes: set[tuple[str, str]] = set()
    for path in files:
        if path.suffix != ".rs":
            continue
        rel = _resolve_rel_path(path, root, rel_map, root_posix)
        if rel.startswith("crates/stratomicon-server/src/http/"):
            raw = (
                text_cache[path]
                if text_cache is not None and path in text_cache
                else path.read_text(encoding="utf-8")
            )
            prod = strip_rust_test_module(raw)
            for route_path, method in HTTP_ROUTE_RE.findall(prod):
                if route_path == "/":
                    continue
                server_routes.add((method.upper(), route_path))
    report_set_diff("stratomicon-server axum routes", server_routes, contract_http_routes, errors)

    http_js_path = root / "frontend" / "transport" / "http.js"
    if http_js_path.is_file():
        http_js_text = (
            text_cache[http_js_path]
            if text_cache is not None and http_js_path in text_cache
            else http_js_path.read_text(encoding="utf-8")
        )
        executors_block = extract_brace_block(
            http_js_text, "function createHttpCoreExecutors("
        )
        js_http_map: dict[str, tuple[str, str]] = {}
        for method_name, verb, plain_path, template_path in JS_HTTP_EXECUTOR_RE.findall(
            executors_block
        ):
            raw_path = plain_path or template_path
            normalized_path = re.sub(r"\$\{[^}]+\}", "{entity_id}", raw_path)
            js_http_map[method_name] = (verb, normalized_path)
        contract_http_map = {
            str(cmd["frontend"]["method"]): (
                str(cmd["transports"]["http"]["method"]),
                str(cmd["transports"]["http"]["path"]),
            )
            for cmd in commands
            if cmd["transports"]["http"]["enabled"]
        }
        report_set_diff(
            "frontend/transport/http.js executors",
            set(js_http_map.items()),
            set(contract_http_map.items()),
            errors,
        )

    contract_mcp = {
        str(cmd["transports"]["mcp"]["toolName"])
        for cmd in commands
        if cmd["transports"]["mcp"]["enabled"]
    }
    schemas_rs = root / "crates" / "stratomicon-server" / "src" / "mcp" / "tools" / "schemas.rs"
    if schemas_rs.is_file():
        schemas_text = (
            text_cache[schemas_rs]
            if text_cache is not None and schemas_rs in text_cache
            else schemas_rs.read_text(encoding="utf-8")
        )
        prod = strip_rust_test_module(schemas_text)
        schema_tools = set(MCP_SCHEMA_TOOL_NAME_RE.findall(prod))
        report_set_diff("stratomicon-server MCP tool schemas", schema_tools, contract_mcp, errors)

    tools_mod_rs = root / "crates" / "stratomicon-server" / "src" / "mcp" / "tools" / "mod.rs"
    if tools_mod_rs.is_file():
        tools_mod_text = (
            text_cache[tools_mod_rs]
            if text_cache is not None and tools_mod_rs in text_cache
            else tools_mod_rs.read_text(encoding="utf-8")
        )
        prod = strip_rust_test_module(tools_mod_text)
        dispatch_tools = set(MCP_DISPATCH_ARM_RE.findall(prod))
        report_set_diff("stratomicon-server MCP tool dispatch", dispatch_tools, contract_mcp, errors)


def check_contract_frontend_and_overview_parity(
    contract: dict[str, object],
    commands: list[dict[str, object]],
    auxiliary_endpoints: list[dict[str, object]],
    root: pathlib.Path,
    errors: list[str],
) -> None:
    """Verifies shared RPC specs, plugin call() allowlist, .d.ts types, and api-overview.md."""
    contract_shared = {
        str(cmd["frontend"]["method"]) for cmd in commands if cmd["frontend"]["sharedRpc"]
    }
    shared_js = root / "frontend" / "transport" / "shared.js"
    if shared_js.is_file():
        specs_block = extract_brace_block(
            shared_js.read_text(encoding="utf-8"), "const SHARED_RPC_SPECS = Object.freeze("
        )
        shared_keys = set(JS_TOP_OBJECT_KEY_RE.findall(specs_block))
        report_set_diff("frontend/transport/shared.js SHARED_RPC_SPECS", shared_keys, contract_shared, errors)

    tauri_js = root / "frontend" / "transport" / "tauri.js"
    if tauri_js.is_file():
        executors_block = extract_brace_block(
            tauri_js.read_text(encoding="utf-8"), "function createTauriCoreExecutors("
        )
        tauri_shared_keys = set(JS_OBJECT_KEY_RE.findall(executors_block))
        report_set_diff(
            "frontend/transport/tauri.js createTauriCoreExecutors",
            tauri_shared_keys,
            contract_shared,
            errors,
        )

    contract_transport_calls = {
        str(cmd["id"]) for cmd in commands if cmd["frontend"]["transportCall"]
    }
    errors_js = root / "frontend" / "transport" / "errors.js"
    if errors_js.is_file():
        errors_text = errors_js.read_text(encoding="utf-8")
        map_start = errors_text.find("const TRANSPORT_CALL_HANDLERS = new Map([")
        map_end = errors_text.find("]);", map_start) if map_start >= 0 else -1
        map_body = errors_text[map_start:map_end] if map_end > map_start else ""
        call_keys = set(JS_TRANSPORT_CALL_KEY_RE.findall(map_body))
        report_set_diff(
            "frontend/transport/errors.js TRANSPORT_CALL_HANDLERS",
            call_keys,
            contract_transport_calls,
            errors,
        )

    dts_path = root / "types" / "frontend" / "runtime_transport.d.ts"
    if dts_path.is_file():
        iface_block = extract_brace_block(
            dts_path.read_text(encoding="utf-8"), "interface StratomiconTransport"
        )
        declared_ts_methods = set(TS_INTERFACE_METHOD_RE.findall(iface_block))
        expected_ts_methods = {str(cmd["frontend"]["method"]) for cmd in commands}
        for endpoint in auxiliary_endpoints:
            fe_method = endpoint.get("frontendMethod")
            if isinstance(fe_method, str) and fe_method:
                expected_ts_methods.add(fe_method)
        for missing_method in sorted(expected_ts_methods - declared_ts_methods):
            errors.append(
                f"api-contract: types/frontend/runtime_transport.d.ts StratomiconTransport "
                f"missing method '{missing_method}'"
            )

    overview_path = root / API_OVERVIEW_REL_PATH
    renderer = load_overview_renderer(root)
    if callable(renderer):
        expected_overview = renderer(contract)
        if not overview_path.is_file():
            errors.append(
                f"{API_OVERVIEW_REL_PATH}: missing generated API overview "
                "(run: python3 scripts/sync-api-overview.py --write)"
            )
        elif overview_path.read_text(encoding="utf-8") != expected_overview:
            errors.append(
                f"{API_OVERVIEW_REL_PATH}: out of sync with {API_CONTRACT_REL_PATH} "
                "(run: python3 scripts/sync-api-overview.py --write)"
            )


def check_api_contract_parity(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces 1:1 parity across api-contract.json, CoreBridge, Tauri, HTTP, MCP, frontend, and .d.ts."""
    contract_path = root / API_CONTRACT_REL_PATH
    if not contract_path.is_file():
        errors.append(f"{API_CONTRACT_REL_PATH}: missing authoritative API contract manifest")
        return
    try:
        contract = json.loads(contract_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        errors.append(f"{API_CONTRACT_REL_PATH}: invalid JSON ({error})")
        return

    commands = contract.get("commands") if isinstance(contract, dict) else None
    auxiliary = contract.get("auxiliaryEndpoints") if isinstance(contract, dict) else None
    error_codes = contract.get("errorCodes") if isinstance(contract, dict) else None
    if not isinstance(commands, list) or not isinstance(auxiliary, list) or not isinstance(error_codes, list):
        errors.append(f"{API_CONTRACT_REL_PATH}: missing commands, auxiliaryEndpoints, or errorCodes arrays")
        return

    check_contract_tauri_and_bridge_parity(
        files, commands, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    check_contract_http_and_mcp_parity(
        files, commands, auxiliary, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    check_contract_frontend_and_overview_parity(contract, commands, auxiliary, root, errors)


def _extract_js_object_top_level_keys(source: str, marker: str) -> set[str]:
    """Extracts top-level property names from a JS object literal starting after `marker`."""
    idx = source.find(marker)
    if idx < 0:
        return set()
    brace = source.find("{", idx)
    if brace < 0:
        return set()
    depth = 0
    end = brace
    in_str: str | None = None
    escaped = False
    for pos in range(brace, len(source)):
        ch = source[pos]
        if in_str is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_str:
                in_str = None
            continue
        if ch in ('"', "'", "`"):
            in_str = ch
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                end = pos
                break
    body = source[brace + 1 : end]
    items: list[str] = []
    cur: list[str] = []
    brace_d = paren_d = bracket_d = 0
    in_str = None
    escaped = False
    for ch in body:
        if in_str is not None:
            cur.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_str:
                in_str = None
            continue
        if ch in ('"', "'", "`"):
            in_str = ch
            cur.append(ch)
            continue
        if ch == "{":
            brace_d += 1
        elif ch == "}":
            brace_d -= 1
        elif ch == "(":
            paren_d += 1
        elif ch == ")":
            paren_d -= 1
        elif ch == "[":
            bracket_d += 1
        elif ch == "]":
            bracket_d -= 1
        if ch == "," and brace_d == 0 and paren_d == 0 and bracket_d == 0:
            items.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    if cur:
        items.append("".join(cur).strip())
    keys: set[str] = set()
    for item in items:
        cleaned = re.sub(r"//[^\n]*", "", item).strip()
        if not cleaned:
            continue
        match = re.match(r"^(?:async\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\b", cleaned)
        if match:
            keys.add(match.group(1))
    return keys


def _load_plugin_api_sync_module(root: pathlib.Path):
    """Dynamically imports scripts/sync-plugin-api.py to verify generated overview and SDK .d.ts."""
    sync_script = root / "scripts" / "sync-plugin-api.py"
    if not sync_script.is_file():
        return None
    spec = importlib.util.spec_from_file_location("stratomicon_sync_plugin_api", sync_script)
    if spec is None or spec.loader is None:
        return None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check_plugin_api_contract_parity(
    errors: list[str], root: pathlib.Path = ROOT
) -> None:
    """Enforces 1:1 parity across plugin-api-contract.json, sandbox APIs, stratomicon-ui, and generated SDK artifacts."""
    contract_path = root / PLUGIN_API_CONTRACT_REL_PATH
    if not contract_path.is_file():
        errors.append(f"{PLUGIN_API_CONTRACT_REL_PATH}: missing machine-readable plugin API contract")
        return
    try:
        contract = json.loads(contract_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        errors.append(f"{PLUGIN_API_CONTRACT_REL_PATH}: invalid JSON ({error})")
        return
    if not isinstance(contract, dict):
        errors.append(f"{PLUGIN_API_CONTRACT_REL_PATH}: top-level value must be a JSON object")
        return

    # 1. Verify windowShell 1:1 parity against sandbox_window_shell.js
    win_shell_path = root / "frontend" / "plugin-host" / "sandbox_window_shell.js"
    if win_shell_path.is_file():
        actual_win = _extract_js_object_top_level_keys(
            win_shell_path.read_text(encoding="utf-8"),
            "const windowShellApi = Object.freeze({",
        )
        expected_win = set(contract.get("windowShell") or [])
        report_set_diff("plugin-api windowShell", actual_win, expected_win, errors)

    # 2. Verify sandboxContext top-level keys and namespace methods against sandbox_context.js
    sandbox_ctx_path = root / "frontend" / "plugin-host" / "sandbox_context.js"
    if sandbox_ctx_path.is_file():
        ctx_text = sandbox_ctx_path.read_text(encoding="utf-8")
        sandbox_cfg = contract.get("sandboxContext") or {}
        if isinstance(sandbox_cfg, dict):
            actual_top = _extract_js_object_top_level_keys(
                ctx_text, "const sandboxContext = Object.freeze({"
            )
            report_set_diff(
                "plugin-api sandboxContext.topLevelKeys",
                actual_top,
                set(sandbox_cfg.get("topLevelKeys") or []),
                errors,
            )
            ns_map = sandbox_cfg.get("namespaces") or {}
            if isinstance(ns_map, dict):
                marker_by_ns = {
                    "bridge": "const bridge = Object.freeze({",
                    "config": "const config = Object.freeze({",
                    "files": "const files = Object.freeze({",
                    "previews": "const previews = Object.freeze({",
                    "secrets": "const secrets = Object.freeze({",
                    "shell": "const shell = Object.freeze({",
                    "shell.clipboard": "const clipboard = Object.freeze({",
                    "state": "const state = Object.freeze({",
                    "systemFs": "const SYSTEM_FS_WRAPPERS = {",
                    "thumbnails": "const thumbnails = Object.freeze({",
                    "transport": "const transport = Object.freeze({",
                }
                for ns_key, marker in marker_by_ns.items():
                    if ns_key in ns_map:
                        actual_ns = _extract_js_object_top_level_keys(ctx_text, marker)
                        report_set_diff(
                            f"plugin-api sandboxContext.{ns_key}",
                            actual_ns,
                            set(ns_map[ns_key]),
                            errors,
                        )
                log_idx = ctx_text.find("const buildSandboxLogApi")
                if log_idx >= 0 and "log" in ns_map:
                    actual_log = _extract_js_object_top_level_keys(
                        ctx_text[log_idx:], "return Object.freeze({"
                    )
                    report_set_diff(
                        "plugin-api sandboxContext.log",
                        actual_log,
                        set(ns_map["log"]),
                        errors,
                    )

    # 3. Verify context.ui namespaces and symbols against frontend/stratomicon-ui/index.js
    ui_index_path = root / "frontend" / "stratomicon-ui" / "index.js"
    if ui_index_path.is_file():
        ui_text = ui_index_path.read_text(encoding="utf-8")
        ui_cfg = contract.get("uiKit") or {}
        if isinstance(ui_cfg, dict):
            ui_ns = ui_cfg.get("namespaces") or {}
            if isinstance(ui_ns, dict):
                for ns_name, expected_symbols in ui_ns.items():
                    actual_symbols = _extract_js_object_top_level_keys(
                        ui_text, f"{ns_name}: Object.freeze({{"
                    )
                    report_set_diff(
                        f"plugin-api uiKit.{ns_name}",
                        actual_symbols,
                        set(expected_symbols),
                        errors,
                    )

    # 4. Verify generated docs/contracts/plugin-api-overview.md and sdk/types/stratomicon-plugin-sdk.d.ts
    sync_mod = _load_plugin_api_sync_module(root)
    if sync_mod is not None:
        expected_overview = sync_mod.render_plugin_api_overview(contract)
        overview_path = root / PLUGIN_API_OVERVIEW_REL_PATH
        if not overview_path.is_file():
            errors.append(
                f"{PLUGIN_API_OVERVIEW_REL_PATH}: missing generated overview "
                "(run: python3 scripts/sync-plugin-api.py --write)"
            )
        elif overview_path.read_text(encoding="utf-8") != expected_overview:
            errors.append(
                f"{PLUGIN_API_OVERVIEW_REL_PATH}: out of sync with {PLUGIN_API_CONTRACT_REL_PATH} "
                "(run: python3 scripts/sync-plugin-api.py --write)"
            )

        expected_dts = sync_mod.render_plugin_sdk_dts(contract, root / "types" / "frontend")
        sdk_dts_path = root / PLUGIN_SDK_DTS_REL_PATH
        if not sdk_dts_path.is_file():
            errors.append(
                f"{PLUGIN_SDK_DTS_REL_PATH}: missing generated SDK declarations "
                "(run: python3 scripts/sync-plugin-api.py --write)"
            )
        elif sdk_dts_path.read_text(encoding="utf-8") != expected_dts:
            errors.append(
                f"{PLUGIN_SDK_DTS_REL_PATH}: out of sync with types/frontend/*.d.ts or "
                f"{PLUGIN_API_CONTRACT_REL_PATH} (run: python3 scripts/sync-plugin-api.py --write)"
            )


def load_toml_table(
    path: pathlib.Path,
    errors: list[str],
    root: pathlib.Path,
) -> dict[str, object] | None:
    """Loads a TOML file and appends an error on read or syntax failure."""
    relative_path = path.relative_to(root).as_posix()
    try:
        parsed = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as error:
        errors.append(f"{relative_path}: invalid TOML ({error})")
        return None
    if not isinstance(parsed, dict):
        errors.append(f"{relative_path}: expected top-level TOML table")
        return None
    return parsed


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
) -> dict[str, set[str]]:
    """Loads package names and binary targets for all Cargo workspace member crates."""
    workspace_crates: dict[str, set[str]] = {}
    if not isinstance(members, list):
        return workspace_crates
    for member in members:
        if not isinstance(member, str):
            continue
        member_root = root / member
        member_table = load_toml_table(member_root / "Cargo.toml", errors, root)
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
) -> tuple[dict[str, set[str]], list[str], list[str]]:
    """Extracts workspace crates, binary targets, and excluded Rust manifests from Cargo.toml."""
    root_table = load_toml_table(root / "Cargo.toml", errors, root)
    workspace_table = root_table.get("workspace") if isinstance(root_table, dict) else None
    if not isinstance(workspace_table, dict):
        return {}, [], []

    workspace_crates = collect_workspace_crates(workspace_table.get("members"), root, errors)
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
        if (
            len(parts) == 4
            and parts[1] == "core"
            and parts[3] == "plugin.nom"
        ):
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
        if is_tracked_file and not (root / raw_argument).is_file():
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
) -> None:
    """Verifies stratomicon.code-workspace stays synchronized with crates, plugins, vendor dirs, and scripts."""
    workspace_path = root / CODE_WORKSPACE_FILENAME
    if not workspace_path.is_file():
        return
    try:
        parsed = json.loads(workspace_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        errors.append(f"{CODE_WORKSPACE_FILENAME}: invalid JSON ({error})")
        return
    if not isinstance(parsed, dict):
        errors.append(f"{CODE_WORKSPACE_FILENAME}: top-level value must be a JSON object")
        return

    workspace_crates, excluded_manifests, excluded_target_dirs = parse_cargo_workspace(
        root, errors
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


def validate_doc_svg_file(path: pathlib.Path, rel: str, errors: list[str]) -> None:
    """Validates one docs/assets/*.svg for XML syntax, accessibility metadata, and static safety."""
    try:
        raw_text = path.read_text(encoding="utf-8")
        root_elem = ET.fromstring(raw_text)
    except (OSError, ET.ParseError) as error:
        errors.append(f"{rel}: invalid SVG XML ({error})")
        return

    root_tag = root_elem.tag.rsplit("}", 1)[-1]
    if root_tag != "svg":
        errors.append(f"{rel}: expected <svg> root element (found <{root_tag}>)")
        return

    view_box = root_elem.attrib.get("viewBox", "")
    vb_match = SVG_VIEWBOX_RE.match(view_box)
    if vb_match is None or float(vb_match.group(1)) <= 0 or float(vb_match.group(2)) <= 0:
        errors.append(f"{rel}: missing or invalid positive viewBox attribute ({view_box!r})")

    if root_elem.attrib.get("role") != "img":
        errors.append(f"{rel}: <svg> root must declare role=\"img\"")

    has_title = False
    has_desc = False
    for elem in root_elem.iter():
        local_tag = elem.tag.rsplit("}", 1)[-1]
        lower_tag = local_tag.lower()
        if lower_tag in SVG_FORBIDDEN_TAGS:
            errors.append(f"{rel}: forbidden active SVG element <{local_tag}>")
        if local_tag == "title" and (elem.text or "").strip():
            has_title = True
        elif local_tag == "desc" and (elem.text or "").strip():
            has_desc = True
        for attr_name, attr_val in elem.attrib.items():
            attr_local = attr_name.rsplit("}", 1)[-1]
            if attr_local.lower().startswith("on"):
                errors.append(f"{rel}: forbidden SVG inline event attribute '{attr_local}'")
            if SVG_UNSAFE_VALUE_RE.search(attr_val) and attr_val not in SVG_ALLOWED_XMLNS:
                errors.append(
                    f"{rel}: forbidden remote URL or javascript: scheme in attribute '{attr_local}'"
                )
        if elem.text and "javascript:" in elem.text.lower():
            errors.append(f"{rel}: forbidden javascript: scheme inside <{local_tag}>")

    if not has_title:
        errors.append(f"{rel}: missing non-empty <title> element for accessibility")
    if not has_desc:
        errors.append(f"{rel}: missing non-empty <desc> element for accessibility")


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
        text = (
            text_cache[path]
            if text_cache is not None and path in text_cache
            else path.read_text(encoding="utf-8")
        )
        if ".svg" not in text:
            continue
        for bang, raw_target in DOC_SVG_REF_RE.findall(text):
            if raw_target.startswith(("http://", "https://")):
                continue
            target_path = (path.parent / raw_target).resolve()
            try:
                target_rel = target_path.relative_to(resolved_root).as_posix()
            except ValueError:
                errors.append(f"{rel}: SVG link escapes repository root ({raw_target!r})")
                continue
            if not target_path.is_file():
                errors.append(f"{rel}: broken SVG reference '{raw_target}' (resolved '{target_rel}')")
                continue
            if bang == "!" and target_path.is_relative_to(docs_root):
                embedded_by_svg[target_rel].add(rel)
    return embedded_by_svg


def check_svg_ownership_matrix(
    svg_rel_paths: set[str],
    embedded_by_svg: dict[str, set[str]],
    root: pathlib.Path,
    errors: list[str],
) -> None:
    """Enforces 1:1 parity between docs/assets/*.svg, codebase-map.md matrix, and spec-governance.md."""
    codebase_map_path = root / "docs" / "codebase-map.md"
    if not codebase_map_path.is_file():
        errors.append("docs/codebase-map.md: missing codebase map for SVG ownership checks")
    else:
        matrix_svgs: set[str] = set()
        for line_no, line in enumerate(codebase_map_path.read_text(encoding="utf-8").splitlines(), 1):
            row_match = SVG_MATRIX_ROW_RE.match(line)
            if row_match is None:
                continue
            svg_rel = row_match.group(1)
            if svg_rel in matrix_svgs:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: duplicate SVG Ownership Matrix row for '{svg_rel}'"
                )
            matrix_svgs.add(svg_rel)
            cells = [cell.strip() for cell in row_match.group(2).strip().rstrip("|").split("|")]
            if len(cells) < 3:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: malformed SVG Ownership Matrix row for '{svg_rel}'"
                )
                continue
            embedded_docs = BACKTICK_TOKEN_RE.findall(cells[1])
            triggers = BACKTICK_TOKEN_RE.findall(cells[2])
            if not embedded_docs:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: SVG '{svg_rel}' lists zero embedding docs"
                )
            for doc_rel in embedded_docs:
                if not (root / doc_rel).is_file():
                    errors.append(
                        f"docs/codebase-map.md:{line_no}: SVG '{svg_rel}' references missing doc '{doc_rel}'"
                    )
                elif doc_rel not in embedded_by_svg.get(svg_rel, set()):
                    errors.append(
                        f"docs/codebase-map.md:{line_no}: doc '{doc_rel}' does not embed '{svg_rel}'"
                    )
            if not triggers:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: SVG '{svg_rel}' lists zero update trigger paths"
                )
            for trigger_rel in triggers:
                normalized = trigger_rel.rstrip("/")
                if not normalized or not (root / normalized).exists():
                    errors.append(
                        f"docs/codebase-map.md:{line_no}: SVG '{svg_rel}' has stale update trigger "
                        f"'{trigger_rel}' (update trigger path and verify diagram accuracy)"
                    )

        for missing_svg in sorted(svg_rel_paths - matrix_svgs):
            errors.append(
                f"docs/codebase-map.md: SVG Ownership Matrix missing '{missing_svg}'"
            )
        for stale_svg in sorted(matrix_svgs - svg_rel_paths):
            errors.append(
                f"docs/codebase-map.md: SVG Ownership Matrix references missing file '{stale_svg}'"
            )

    governance_path = root / "docs" / "spec-governance.md"
    if not governance_path.is_file():
        errors.append("docs/spec-governance.md: missing governance matrix for SVG classification")
    else:
        gov_svgs = set(DOC_SVG_PATH_RE.findall(governance_path.read_text(encoding="utf-8")))
        for missing_svg in sorted(svg_rel_paths - gov_svgs):
            errors.append(
                f"docs/spec-governance.md: Classification Matrix missing '{missing_svg}'"
            )
        for stale_svg in sorted(gov_svgs - svg_rel_paths):
            errors.append(
                f"docs/spec-governance.md: Classification Matrix references missing file '{stale_svg}'"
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
        validate_doc_svg_file(path, rel, errors)

    embedded_by_svg = collect_doc_svg_embeds(
        files, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    for svg_rel in sorted(svg_rel_paths):
        if not embedded_by_svg.get(svg_rel):
            errors.append(
                f"{svg_rel}: orphaned diagram is not embedded via ![...](...) in any docs/**/*.md"
            )

    check_svg_ownership_matrix(svg_rel_paths, embedded_by_svg, root, errors)


def count_braces_outside_strings(line: str) -> tuple[int, int]:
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


def parse_plugin_nom_metadata(
    manifest_path: pathlib.Path,
    manifest_rel: str,
    errors: list[str],
) -> dict[str, str] | None:
    """Extracts top-level id, name, version, origin, and required metadata from a plugin.nom file."""
    text = manifest_path.read_text(encoding="utf-8")
    brace_depth = 0
    fields: dict[str, str] = {}
    for line in text.splitlines():
        open_count, close_count = count_braces_outside_strings(line)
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
            f"{manifest_rel}: missing top-level plugin.nom field(s): {', '.join(missing_fields)}"
        )
        return None
    if not SEMVER_EXACT_RE.match(fields["version"]):
        errors.append(
            f"{manifest_rel}: plugin version '{fields['version']}' must be exact SemVer X.Y.Z"
        )
    required_value = fields.get("required", "false")
    if required_value not in {"true", "false"}:
        errors.append(
            f"{manifest_rel}: invalid required boolean '{required_value}'"
        )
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
) -> tuple[dict[str, dict[str, str]], str | None]:
    """Collects crate names, resolved SemVer versions, scopes, and manifest paths from Cargo.toml files."""
    root_manifest = root / "Cargo.toml"
    root_table = load_toml_table(root_manifest, errors, root)
    workspace = root_table.get("workspace") if isinstance(root_table, dict) else None
    if not isinstance(workspace, dict):
        errors.append("Cargo.toml: missing [workspace] table for crate version parity")
        return {}, None

    workspace_package = workspace.get("package")
    package_version = (
        workspace_package.get("version") if isinstance(workspace_package, dict) else None
    )
    if package_version is not None and (
        not isinstance(package_version, str) or not SEMVER_EXACT_RE.match(package_version)
    ):
        errors.append(
            f"Cargo.toml: [workspace.package].version must be exact SemVer X.Y.Z (found {package_version!r})"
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
            "Cargo.toml: [workspace.metadata.stratomicon].version must be exact SemVer X.Y.Z "
            f"(found {metadata_version!r})"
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
            errors.append(f"Cargo.toml: listed workspace member manifest missing '{member_rel}'")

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
                f"{manifest_rel}: Cargo.toml is neither in Cargo.toml [workspace].members nor [workspace].exclude"
            )
            continue

        manifest_table = load_toml_table(manifest_path, errors, root)
        package = manifest_table.get("package") if isinstance(manifest_table, dict) else None
        if not isinstance(package, dict):
            errors.append(f"{manifest_rel}: missing [package] table")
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
            errors.append(f"{manifest_rel}: missing [package].name")
            continue
        if resolved_version is None or not SEMVER_EXACT_RE.match(resolved_version):
            errors.append(
                f"{manifest_rel}: crate '{crate_name}' must resolve to exact SemVer X.Y.Z "
                f"(found {raw_version!r})"
            )
            continue
        if crate_name in crates_by_name:
            errors.append(f"{manifest_rel}: duplicate crate name '{crate_name}'")
            continue
        crates_by_name[crate_name] = {
            "version": resolved_version,
            "scope": scope,
            "manifest": manifest_rel,
        }

    if any_member_inherits_workspace_version:
        if package_version is None:
            errors.append(
                "Cargo.toml: [workspace.package].version must be exact SemVer X.Y.Z when workspace members set version.workspace = true"
            )
        elif metadata_version is not None and metadata_version != package_version:
            errors.append(
                f"Cargo.toml: [workspace.metadata.stratomicon].version ({metadata_version!r}) "
                f"must match [workspace.package].version ({package_version!r})"
            )
        workspace_version = package_version
    else:
        if package_version is not None:
            errors.append(
                "Cargo.toml: [workspace.package].version is unused (no member sets version.workspace = true); "
                "remove it and store the baseline in [workspace.metadata.stratomicon].version"
            )
        if metadata_version is None:
            errors.append(
                "Cargo.toml: [workspace.metadata.stratomicon].version must be exact SemVer X.Y.Z "
                "when no workspace member inherits version.workspace = true"
            )
        workspace_version = metadata_version if metadata_version is not None else package_version

    return crates_by_name, workspace_version


def collect_plugin_versions(
    files: list[pathlib.Path],
    root: pathlib.Path,
    errors: list[str],
    rel_map: dict[pathlib.Path, str] | None = None,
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
        metadata = parse_plugin_nom_metadata(path, rel_path, errors)
        if metadata is None:
            continue
        plugin_id = metadata["id"]
        if plugin_id in plugins_by_id:
            errors.append(
                f"{rel_path}: duplicate plugin id '{plugin_id}' "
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
        lines = read_spec_header_lines(path)
        _title, version_value, _status = extract_spec_header(lines)
        if version_value is None or parse_semver_tuple(version_value) is None:
            errors.append(
                f"{rel_path}: unable to parse exact SemVer '**Version:**' header for version matrix"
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
) -> tuple[dict[str, dict[str, str]], dict[str, dict[str, str]], dict[str, dict[str, str]]]:
    """Parses Section 1.2 Crates, Plugins, and Specs Version Matrix tables from docs/codebase-map.md."""
    codebase_map_path = root / "docs" / "codebase-map.md"
    if not codebase_map_path.is_file():
        errors.append("docs/codebase-map.md: missing codebase map for version matrix parity")
        return {}, {}, {}

    lines = codebase_map_path.read_text(encoding="utf-8").splitlines()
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
                    f"docs/codebase-map.md:{line_no}: malformed Crates Version Matrix row"
                )
                continue
            crate_name, version, scope, manifest_rel, link_target = row_match.groups()
            if link_target != f"../{manifest_rel}":
                errors.append(
                    f"docs/codebase-map.md:{line_no}: crate '{crate_name}' manifest link "
                    f"'{link_target}' must match '../{manifest_rel}'"
                )
            if crate_name in doc_crates:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: duplicate Crates Version Matrix row for '{crate_name}'"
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
                    f"docs/codebase-map.md:{line_no}: malformed Plugins Version Matrix row"
                )
                continue
            plugin_id, display_name, version, origin, required, manifest_rel, link_target = (
                row_match.groups()
            )
            if link_target != f"../{manifest_rel}":
                errors.append(
                    f"docs/codebase-map.md:{line_no}: plugin '{plugin_id}' manifest link "
                    f"'{link_target}' must match '../{manifest_rel}'"
                )
            if plugin_id in doc_plugins:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: duplicate Plugins Version Matrix row for '{plugin_id}'"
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
                    f"docs/codebase-map.md:{line_no}: malformed Specs Version Matrix row"
                )
                continue
            spec_id, category, version, doc_rel, link_target = row_match.groups()
            expected_doc = f"docs/specs/{spec_id}.md"
            expected_link = f"specs/{spec_id}.md"
            if doc_rel != expected_doc or link_target != expected_link:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: spec '{spec_id}' document link "
                    f"must be '[`{expected_doc}`]({expected_link})'"
                )
            parsed_semver = parse_semver_tuple(version)
            if parsed_semver is None or parsed_semver < SPEC_MIN_VERSION:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: spec '{spec_id}' version '{version}' "
                    "must be exact SemVer >= 0.10.0"
                )
            if spec_id in doc_specs:
                errors.append(
                    f"docs/codebase-map.md:{line_no}: duplicate Specs Version Matrix row for '{spec_id}'"
                )
                continue
            doc_specs[spec_id] = {
                "category": category,
                "version": version,
                "document": doc_rel,
            }

    if not found_section:
        errors.append(
            f"docs/codebase-map.md: missing '{VERSION_MATRIX_HEADING}' section"
        )
    return doc_crates, doc_plugins, doc_specs


def check_version_mirrors(
    root: pathlib.Path,
    crates: dict[str, dict[str, str]],
    plugins: dict[str, dict[str, str]],
    workspace_version: str | None,
    errors: list[str],
) -> None:
    """Verifies companion app/frontend/README version mirrors, Core whitelist, and PDF WASM ABI version."""
    app_crate = crates.get("stratomicon-app")
    if app_crate is not None:
        tauri_conf_path = root / "crates" / "stratomicon-app" / "tauri.conf.json"
        if not tauri_conf_path.is_file():
            errors.append("crates/stratomicon-app/tauri.conf.json: missing Tauri config")
        else:
            try:
                tauri_conf = json.loads(tauri_conf_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as error:
                errors.append(f"crates/stratomicon-app/tauri.conf.json: invalid JSON ({error})")
            else:
                tauri_version = tauri_conf.get("version") if isinstance(tauri_conf, dict) else None
                if tauri_version != app_crate["version"]:
                    errors.append(
                        f"crates/stratomicon-app/tauri.conf.json: version {tauri_version!r} "
                        f"must match stratomicon-app version '{app_crate['version']}'"
                    )

    if workspace_version is not None:
        index_html_path = root / "frontend" / "index.html"
        if index_html_path.is_file():
            index_match = VAULT_MANAGER_VERSION_RE.search(index_html_path.read_text(encoding="utf-8"))
            if index_match is None or index_match.group(1) != workspace_version:
                found = index_match.group(1) if index_match is not None else None
                errors.append(
                    f"frontend/index.html: #vault-manager-version ({found!r}) "
                    f"must match workspace version '{workspace_version}'"
                )

        vault_js_path = root / "frontend" / "views" / "vault.js"
        if vault_js_path.is_file():
            vault_match = VAULT_JS_CORE_VERSION_RE.search(vault_js_path.read_text(encoding="utf-8"))
            if vault_match is None or vault_match.group(1) != workspace_version:
                found = vault_match.group(1) if vault_match is not None else None
                errors.append(
                    f"frontend/views/vault.js: coreVersion fallback ({found!r}) "
                    f"must match workspace version '{workspace_version}'"
                )

        readme_path = root / "README.md"
        if readme_path.is_file():
            readme_match = README_VERSION_RE.search(readme_path.read_text(encoding="utf-8"))
            if readme_match is None or readme_match.group(1) != workspace_version:
                found = readme_match.group(1) if readme_match is not None else None
                errors.append(
                    f"README.md: development version note ({found!r}) "
                    f"must match workspace version '{workspace_version}'"
                )

    build_rs_path = root / "crates" / "stratomicon-app" / "build.rs"
    if build_rs_path.is_file():
        expected_core_ids = sorted(
            plugin_id
            for plugin_id, metadata in plugins.items()
            if metadata["manifest"].startswith("plugins/core/")
        )
        whitelist_match = ALLOWED_CORE_PLUGIN_IDS_RE.search(build_rs_path.read_text(encoding="utf-8"))
        if whitelist_match is None:
            errors.append(
                "crates/stratomicon-app/build.rs: missing ALLOWED_CORE_PLUGIN_IDS allowlist"
            )
        else:
            actual_core_ids = sorted(QUOTED_STRING_LITERAL_RE.findall(whitelist_match.group(1)))
            if actual_core_ids != expected_core_ids:
                errors.append(
                    "crates/stratomicon-app/build.rs: ALLOWED_CORE_PLUGIN_IDS "
                    f"{actual_core_ids} must match plugins/core/*/plugin.nom IDs {expected_core_ids}"
                )

    pdf_crate = crates.get("stratomicon-pdf-toolkit")
    if pdf_crate is not None:
        abi_path = root / "plugins" / "core" / "app-pdf" / "wasm" / "src" / "abi.rs"
        if not abi_path.is_file():
            errors.append("plugins/core/app-pdf/wasm/src/abi.rs: missing PDF WASM ABI source")
        else:
            abi_match = PDF_WASM_PLUGIN_INFO_RE.search(abi_path.read_text(encoding="utf-8"))
            if abi_match is None:
                errors.append(
                    "plugins/core/app-pdf/wasm/src/abi.rs: missing PLUGIN_INFO_JSON literal"
                )
            else:
                try:
                    info_payload = json.loads(abi_match.group(1))
                except json.JSONDecodeError as error:
                    errors.append(
                        f"plugins/core/app-pdf/wasm/src/abi.rs: invalid PLUGIN_INFO_JSON ({error})"
                    )
                else:
                    abi_version = info_payload.get("version") if isinstance(info_payload, dict) else None
                    abi_plugin_id = (
                        info_payload.get("pluginId") if isinstance(info_payload, dict) else None
                    )
                    if abi_plugin_id != "app-pdf":
                        errors.append(
                            f"plugins/core/app-pdf/wasm/src/abi.rs: PLUGIN_INFO_JSON pluginId "
                            f"{abi_plugin_id!r} must equal 'app-pdf'"
                        )
                    if abi_version != pdf_crate["version"]:
                        errors.append(
                            f"plugins/core/app-pdf/wasm/src/abi.rs: PLUGIN_INFO_JSON version "
                            f"{abi_version!r} must match stratomicon-pdf-toolkit version "
                            f"'{pdf_crate['version']}'"
                        )


def check_crate_and_plugin_version_matrix(
    files: list[pathlib.Path],
    errors: list[str],
    root: pathlib.Path = ROOT,
    rel_map: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces 1:1 parity between docs/codebase-map.md Section 1.2 and crate/plugin/spec files."""
    actual_crates, workspace_version = collect_crate_versions(files, root, errors, rel_map=rel_map)
    actual_plugins = collect_plugin_versions(files, root, errors, rel_map=rel_map)
    actual_specs = collect_spec_versions(files, root, errors, rel_map=rel_map)
    doc_crates, doc_plugins, doc_specs = parse_codebase_map_version_matrix(root, errors)

    for missing_crate in sorted(set(actual_crates) - set(doc_crates)):
        errors.append(
            f"docs/codebase-map.md: Crates Version Matrix missing '{missing_crate}' "
            f"(version '{actual_crates[missing_crate]['version']}')"
        )
    for stale_crate in sorted(set(doc_crates) - set(actual_crates)):
        errors.append(
            f"docs/codebase-map.md: Crates Version Matrix references unknown crate '{stale_crate}'"
        )
    for crate_name in sorted(set(actual_crates) & set(doc_crates)):
        actual = actual_crates[crate_name]
        documented = doc_crates[crate_name]
        for field in ("version", "scope", "manifest"):
            if documented[field] != actual[field]:
                errors.append(
                    f"docs/codebase-map.md: crate '{crate_name}' {field} "
                    f"'{documented[field]}' does not match manifest '{actual[field]}'"
                )

    for missing_plugin in sorted(set(actual_plugins) - set(doc_plugins)):
        errors.append(
            f"docs/codebase-map.md: Plugins Version Matrix missing '{missing_plugin}' "
            f"(version '{actual_plugins[missing_plugin]['version']}')"
        )
    for stale_plugin in sorted(set(doc_plugins) - set(actual_plugins)):
        errors.append(
            f"docs/codebase-map.md: Plugins Version Matrix references unknown plugin '{stale_plugin}'"
        )
    for plugin_id in sorted(set(actual_plugins) & set(doc_plugins)):
        actual = actual_plugins[plugin_id]
        documented = doc_plugins[plugin_id]
        for field in ("name", "version", "origin", "required", "manifest"):
            if documented[field] != actual[field]:
                errors.append(
                    f"docs/codebase-map.md: plugin '{plugin_id}' {field} "
                    f"'{documented[field]}' does not match manifest '{actual[field]}'"
                )

    for missing_spec in sorted(set(actual_specs) - set(doc_specs)):
        errors.append(
            f"docs/codebase-map.md: Specs Version Matrix missing '{missing_spec}' "
            f"(version '{actual_specs[missing_spec]['version']}')"
        )
    for stale_spec in sorted(set(doc_specs) - set(actual_specs)):
        errors.append(
            f"docs/codebase-map.md: Specs Version Matrix references unknown spec '{stale_spec}'"
        )
    for spec_id in sorted(set(actual_specs) & set(doc_specs)):
        actual = actual_specs[spec_id]
        documented = doc_specs[spec_id]
        for field in ("version", "document"):
            if documented[field] != actual[field]:
                errors.append(
                    f"docs/codebase-map.md: spec '{spec_id}' {field} "
                    f"'{documented[field]}' does not match spec file '{actual[field]}'"
                )

    check_version_mirrors(root, actual_crates, actual_plugins, workspace_version, errors)


def parse_pinned_rust_toolchain(
    root: pathlib.Path,
    errors: list[str],
) -> str | None:
    """Validates rust-toolchain.toml and returns its exact pinned X.Y.Z channel."""
    toolchain_path = root / RUST_TOOLCHAIN_FILENAME
    if not toolchain_path.is_file():
        errors.append(f"{RUST_TOOLCHAIN_FILENAME}: missing pinned Rust toolchain manifest")
        return None
    table = load_toml_table(toolchain_path, errors, root)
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
            errors.append(
                f"{manifest_rel}: [lints.clippy] must set {required_deny} = \"deny\""
            )
    for required_group in ("all", "pedantic"):
        if required_group not in clippy_lints:
            errors.append(f"{manifest_rel}: [lints.clippy] missing '{required_group}' lint group")


def check_cargo_toolchain_and_lint_parity(
    root: pathlib.Path,
    expected_channel: str | None,
    errors: list[str],
) -> None:
    """Verifies Cargo.toml, workspace members, and excluded crates enforce rust-version and lints."""
    root_table = load_toml_table(root / "Cargo.toml", errors, root)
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
            member_table = load_toml_table(root / member_rel, errors, root)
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
            manifest_table = load_toml_table(manifest_path, errors, root)
            if manifest_table is not None:
                check_excluded_crate_manifest_hardening(
                    manifest_rel, manifest_table, expected_channel, errors
                )


def check_ci_workflow_pinning(
    root: pathlib.Path,
    expected_channel: str | None,
    errors: list[str],
) -> None:
    """Verifies .github/workflows/ci.yml pins Rust and TypeScript toolchains and runs strict gates."""
    ci_path = root / CI_WORKFLOW_REL_PATH
    if not ci_path.is_file():
        return
    text = ci_path.read_text(encoding="utf-8")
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
        plugin_wf_text = plugin_wf_path.read_text(encoding="utf-8")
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
) -> None:
    """Verifies scripts/verify.sh enforces --all-targets and -D warnings on host and cross Clippy."""
    verify_path = root / VERIFY_SCRIPT_REL_PATH
    if not verify_path.is_file():
        errors.append(f"{VERIFY_SCRIPT_REL_PATH}: missing verification gate runner")
        return
    text = verify_path.read_text(encoding="utf-8")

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
                f"{IMPACT_SCOPE_SCRIPT_REL_PATH}: missing automated change-impact resolver required by {VERIFY_SCRIPT_REL_PATH}"
            )
        else:
            if "scripts/impact-scope.py" not in text:
                errors.append(
                    f"{VERIFY_SCRIPT_REL_PATH}: must delegate scoped verification to scripts/impact-scope.py"
                )
            spec = importlib.util.spec_from_file_location("stratomicon_impact_scope", impact_path)
            if spec is None or spec.loader is None:
                errors.append(f"{IMPACT_SCOPE_SCRIPT_REL_PATH}: failed to load module for coverage check")
            else:
                impact_mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(impact_mod)
                coverage_errors = impact_mod.verify_frontend_test_coverage(
                    root, preloaded_js=preloaded_js
                )
                errors.extend(coverage_errors)


def _collect_diff_added_lines(
    root: pathlib.Path,
    diff_range: str,
) -> dict[str, list[tuple[int, str]]]:
    """Parses added/modified lines with 1-based line numbers from `git diff -U0 <diff_range>`."""
    proc = subprocess.run(
        [
            "git",
            "-c",
            "core.quotepath=false",
            "-c",
            "diff.mnemonicPrefix=false",
            "-c",
            "diff.noprefix=false",
            "diff",
            "--no-ext-diff",
            "--no-color",
            "-U0",
            diff_range,
        ],
        cwd=str(root),
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"git diff {diff_range} failed: {proc.stderr.strip()}")

    added: dict[str, list[tuple[int, str]]] = defaultdict(list)
    current_rel: str | None = None
    current_line = 0
    for raw_line in proc.stdout.splitlines():
        if raw_line.startswith("+++ b/"):
            current_rel = raw_line[6:].strip().replace("\\", "/")
            continue
        if raw_line.startswith("+++ "):
            current_rel = None
            continue
        hunk = DIFF_HUNK_HEADER_RE.match(raw_line)
        if hunk is not None:
            current_line = int(hunk.group(1))
            continue
        if current_rel is None:
            continue
        if raw_line.startswith("+") and not raw_line.startswith("+++"):
            added[current_rel].append((current_line, raw_line[1:]))
            current_line += 1
        elif raw_line.startswith(" "):
            current_line += 1

    # Also include untracked workspace files when auditing uncommitted changes against HEAD.
    if diff_range == "HEAD":
        status_proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard"],
            cwd=str(root),
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        if status_proc.returncode == 0:
            for rel_line in status_proc.stdout.splitlines():
                rel = rel_line.strip().replace("\\", "/")
                target = root / rel
                if not rel or not target.is_file():
                    continue
                if target.suffix not in {".rs", ".js", ".mjs", ".py", ".sh"}:
                    continue
                for line_no, content in enumerate(
                    target.read_text(encoding="utf-8", errors="replace").splitlines(), 1
                ):
                    added[rel].append((line_no, content))
    return added


def _compute_line_in_loop_flags(lines: list[str], loop_header_re: re.Pattern[str]) -> list[bool]:
    """Marks 0-based line indices that lie inside a brace-delimited `for`/`while`/`loop` block."""
    in_loop: list[bool] = [False] * len(lines)
    brace_depth = 0
    loop_depths: list[int] = []
    pending_loop = False
    for idx, line in enumerate(lines):
        stripped = line.lstrip()
        if stripped.startswith(("//", "*", "/*")):
            in_loop[idx] = bool(loop_depths)
            continue
        if loop_header_re.search(line):
            pending_loop = True
        opens = line.count("{")
        closes = line.count("}")
        if pending_loop and opens > 0:
            loop_depths.append(brace_depth + 1)
            pending_loop = False
        in_loop[idx] = bool(loop_depths)
        brace_depth = max(0, brace_depth + opens - closes)
        while loop_depths and brace_depth < loop_depths[-1]:
            loop_depths.pop()
    return in_loop


def audit_diff_lines(
    root: pathlib.Path,
    added_by_file: dict[str, list[tuple[int, str]]],
) -> list[str]:
    """Scans added diff lines for high-signal security, performance, disposal, and OOM test cues."""
    findings: list[str] = []

    for rel, entries in sorted(added_by_file.items()):
        file_path = root / rel
        if not file_path.is_file() or is_plugin_vendor_path(rel):
            continue
        suffix = file_path.suffix
        if suffix not in {".rs", ".js", ".mjs"}:
            continue

        full_text = file_path.read_text(encoding="utf-8", errors="replace")
        full_lines = full_text.splitlines()

        if suffix == ".rs":
            is_test_file = "/tests/" in f"/{rel}" or rel.endswith(("_tests.rs", "/tests.rs"))
            if is_test_file:
                continue
            prod_line_count = len(split_rust_production_lines(full_text))
            in_loop = _compute_line_in_loop_flags(full_lines, AUDIT_RUST_LOOP_HEADER_RE)
            allow_raw_canon = rel.endswith(("/fs_util.rs", "/safe_fs.rs"))
            for line_no, raw_line in entries:
                if line_no > prod_line_count:
                    continue
                stripped = raw_line.lstrip()
                if not stripped or stripped.startswith("//"):
                    continue
                if AUDIT_RUST_UNBOUNDED_READ_RE.search(raw_line) and ".take(" not in raw_line:
                    window = "\n".join(full_lines[max(0, line_no - 4) : line_no])
                    if ".take(" not in window:
                        findings.append(
                            f"[Security] {rel}:{line_no} | P-BOUND-ALLOC | unbounded read_to_end/read_to_string without .take(MAX_*)"
                        )
                if AUDIT_RUST_SHELL_SPAWN_RE.search(raw_line):
                    findings.append(
                        f"[Security] {rel}:{line_no} | P-TRANSPORT-SECURITY | shell Command invocation (use direct argv list)"
                    )
                if AUDIT_RUST_PROD_PANIC_RE.search(raw_line):
                    item_window = "\n".join(full_lines[max(0, line_no - 8) : line_no])
                    if "#[cfg(test)]" not in item_window and "#[cfg(all(test," not in item_window:
                        findings.append(
                            f"[Stability] {rel}:{line_no} | P-NULL-SAFE | unwrap/expect/panic macro in production Rust code"
                        )
                for race_match in AUDIT_RUST_RACE_PATH_PROBE_RE.finditer(raw_line):
                    if race_match.group(1) not in AUDIT_RUST_SAFE_FILETYPE_RECEIVERS:
                        findings.append(
                            f"[Security] {rel}:{line_no} | P-ATOMIC-STATE | Path::is_file/is_dir probe (verify non-race-exposed path vs symlink_metadata retry)"
                        )
                        break
                if not allow_raw_canon and AUDIT_RUST_RAW_CANONICALIZE_RE.search(raw_line):
                    findings.append(
                        f"[Security] {rel}:{line_no} | P-TRANSPORT-SECURITY | raw fs::canonicalize outside centralized containment helper"
                    )
                if AUDIT_RUST_REMOVE_ZERO_RE.search(raw_line):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-NO-QUADRATIC | Vec::remove(0) shifts O(N) elements (prefer VecDeque or swap_remove)"
                    )
                if AUDIT_RUST_CHAINED_REPLACE_RE.search(raw_line):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-UNIFIED-PARSER | chained .replace() scans and allocates multiple passes"
                    )
                if 1 <= line_no <= len(in_loop) and in_loop[line_no - 1] and AUDIT_RUST_LOOP_ALLOC_RE.search(raw_line):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-ZERO-ALLOC | format! allocation inside loop (verify cold path or reuse scratch buffer)"
                    )
            continue

        if rel.startswith("tests/frontend/") and rel.endswith(".test.mjs"):
            for line_no, raw_line in entries:
                stripped = raw_line.lstrip()
                if not stripped or stripped.startswith(("//", "*", "/*")):
                    continue
                if AUDIT_JS_UNSAFE_DOM_ASSERT_RE.search(raw_line):
                    findings.append(
                        f"[Stability] {rel}:{line_no} | OOM-GUARDRAIL | potential raw DOM node passed to assert.equal/deepEqual (project to primitives)"
                    )
            continue

        if not rel.startswith(("frontend/", "plugins/core/")):
            continue

        in_loop = _compute_line_in_loop_flags(full_lines, AUDIT_JS_LOOP_HEADER_RE)
        reported_disposals: set[str] = set()
        for line_no, raw_line in entries:
            stripped = raw_line.lstrip()
            if not stripped or stripped.startswith(("//", "*", "/*")):
                continue
            code = strip_js_comments_and_strings(raw_line)
            if AUDIT_JS_WILDCARD_POSTMESSAGE_RE.search(raw_line):
                findings.append(
                    f"[Security] {rel}:{line_no} | P-TRANSPORT-SECURITY | postMessage with '*' targetOrigin (verify non-secret handshake or pin origin)"
                )
            if AUDIT_JS_FOR_IN_RE.search(code):
                findings.append(
                    f"[Security] {rel}:{line_no} | P-PROTO-SAFE | for..in iteration (prefer Object.keys/Object.entries or Object.hasOwn)"
                )
            if AUDIT_JS_MATH_RANDOM_RE.search(code):
                findings.append(
                    f"[Security] {rel}:{line_no} | P-SECRET-HYGIENE | Math.random() call (use crypto.getRandomValues/randomUUID for tokens/IDs)"
                )
            if 1 <= line_no <= len(in_loop) and in_loop[line_no - 1]:
                if AUDIT_JS_LAYOUT_READ_RE.search(code):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-BATCH-DOM | layout read inside loop (batch reads before DOM/style writes)"
                    )
                if AUDIT_JS_LINEAR_SCAN_RE.search(code):
                    findings.append(
                        f"[Speed] {rel}:{line_no} | P-NO-QUADRATIC | Array.includes/find inside loop (prefer Set/Map lookup if unbounded)"
                    )
            for pattern, teardown_token, message in AUDIT_JS_DISPOSAL_PAIRS:
                if teardown_token not in reported_disposals and pattern.search(code):
                    if teardown_token not in full_text:
                        reported_disposals.add(teardown_token)
                        findings.append(
                            f"[Stability] {rel}:{line_no} | P-DISPOSE-RESOURCES | {message}"
                        )

    return findings


def run_audit_diff_command(
    root: pathlib.Path,
    diff_range: str,
    fail_on_audit: bool,
) -> int:
    """Runs the zero-token diff-scoped security and performance pre-scan."""
    try:
        added_by_file = _collect_diff_added_lines(root, diff_range)
    except RuntimeError as error:
        print(f"Audit diff error: {error}", file=sys.stderr)
        return 2
    findings = audit_diff_lines(root, added_by_file)
    total_lines = sum(len(items) for items in added_by_file.values())
    if not findings:
        print(
            f"Audit diff clean ({len(added_by_file)} file(s), {total_lines} added line(s) scanned for {diff_range})."
        )
        return 0
    print(
        f"Audit diff reported {len(findings)} cue(s) across {len(added_by_file)} file(s) ({diff_range}):"
    )
    for item in findings:
        print(f"  {item}")
    return 1 if fail_on_audit else 0


def check_toolchain_and_ci_parity(
    errors: list[str],
    root: pathlib.Path = ROOT,
    preloaded_js: dict[str, str] | None = None,
) -> None:
    """Enforces pinned Rust toolchain, MSRV/lint parity across crates, and deterministic CI config."""
    expected_channel = parse_pinned_rust_toolchain(root, errors)
    check_cargo_toolchain_and_lint_parity(root, expected_channel, errors)
    check_ci_workflow_pinning(root, expected_channel, errors)
    check_verify_script_parity(root, errors, preloaded_js=preloaded_js)


def main() -> int:
    """Runs all automated Stratomicon rule checks and reports findings."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")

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
    args = parser.parse_args()

    if args.audit_diff is not None:
        return run_audit_diff_command(ROOT, args.audit_diff, args.fail_on_audit)

    all_files = iter_workspace_files()
    rel_map = _build_rel_lookup(all_files, ROOT)
    text_cache: dict[pathlib.Path, str] = {}
    preloaded_js: dict[str, str] = {}
    scoped_paths = [item for item in (args.paths or []) if item]
    is_full = args.scope == "all" and not scoped_paths
    files = filter_workspace_files(all_files, scoped_paths, rel_map=rel_map) if scoped_paths else all_files
    if args.scope == "rust":
        files = [
            path
            for path in files
            if rel_map[path].startswith(("crates/", "plugins/core/app-pdf/wasm/"))
            or path.name in {"Cargo.toml", "rust-toolchain.toml"}
        ]
    elif args.scope == "js":
        files = [
            path
            for path in files
            if (
                rel_map[path].startswith(("frontend/", "types/", "tests/frontend/", "scripts/"))
                and path.suffix in {".js", ".mjs", ".css", ".html", ".ts", ".json"}
            )
            or path.name in {"jsconfig.json", "jsconfig.strict.json"}
        ]
    elif args.scope == "plugins":
        files = [
            path for path in files if rel_map[path].startswith("plugins/")
        ]
    elif args.scope == "scripts":
        files = [
            path
            for path in files
            if rel_map[path].startswith(("scripts/", "tests/scripts/"))
        ]
    elif args.scope == "docs":
        files = [
            path
            for path in files
            if rel_map[path].startswith("docs/")
            or path.name in {"AGENTS.md", "README.md", "CHANGELOG.md"}
        ]

    errors: list[str] = []
    advisories: list[str] = []

    check_file_hygiene(files, errors, rel_map=rel_map, text_cache=text_cache)
    check_license_headers(files, errors, rel_map=rel_map, text_cache=text_cache)

    if is_full or args.scope == "docs" or any(
        path.name == "AGENTS.md" or rel_map[path].startswith("docs/")
        for path in files
    ):
        check_agents_budget(errors)
        check_spec_versioning(all_files, errors, rel_map=rel_map)
        if is_full or args.scope == "docs":
            check_doc_svg_assets(all_files, errors, rel_map=rel_map, text_cache=text_cache)

    if is_full or args.scope == "plugins" or any(
        rel_map[path].startswith("plugins/") for path in files
    ):
        check_vendored_assets(all_files if is_full else files, errors, rel_map=rel_map)

    if is_full or args.scope == "rust" or any(path.suffix == ".rs" for path in files):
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
                and any(
                    rel_map[path].startswith(prefix)
                    for prefix in touched_crate_prefixes
                )
            ]
        check_rust_rules(
            files,
            errors,
            advisories,
            context_files=rust_context,
            rel_map=rel_map,
            text_cache=text_cache,
        )

    if is_full or args.scope in {"js", "plugins"} or any(path.suffix == ".js" for path in files):
        check_js_rules(
            files,
            errors,
            advisories,
            rel_map=rel_map,
            text_cache=text_cache,
            preloaded_js_out=preloaded_js,
        )

    if is_full or args.scope in {"scripts", "js"} or any(
        path.suffix in {".py", ".sh", ".mjs"} for path in files
    ):
        check_script_cross_os_hygiene(files, errors, rel_map=rel_map, text_cache=text_cache)

    if is_full or args.scope in {"docs", "rust", "plugins"} or any(
        rel_map[path] in VERSION_MATRIX_TRIGGER_PATHS
        or rel_map[path].startswith("docs/specs/")
        or path.name in {"Cargo.toml", "plugin.nom"}
        for path in files
    ):
        check_crate_and_plugin_version_matrix(all_files, errors, rel_map=rel_map)

    if is_full:
        check_api_contract_parity(all_files, errors, rel_map=rel_map, text_cache=text_cache)
        check_plugin_api_contract_parity(errors)
        check_code_workspace(all_files, errors, rel_map=rel_map)
        check_toolchain_and_ci_parity(errors, preloaded_js=preloaded_js)

    if args.show_advisories and advisories:
        print(f"Advisories ({len(advisories)}):")
        for item in advisories:
            print(f"  [advisory] {item}")

    if errors:
        print(f"Rule check failed with {len(errors)} error(s):", file=sys.stderr)
        for item in errors:
            print(f"  [error] {item}", file=sys.stderr)
        return 1

    mode_label = "full" if is_full else f"scoped:{args.scope}"
    print(
        f"Rule check passed ({len(files)} files scanned, {len(advisories)} size advisories, mode={mode_label})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
