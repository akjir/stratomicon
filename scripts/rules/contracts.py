# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""API contract parity, plugin host API contract parity, and ADR 0001 vendored asset checks."""

from __future__ import annotations

from collections import defaultdict
import hashlib
import importlib.util
import json
import pathlib
import re
import sys

sys.dont_write_bytecode = True

from .rust_scanner import strip_rust_test_module
from .workspace import (
    ROOT,
    _resolve_rel_path,
    extract_brace_block,
    is_plugin_vendor_path,
    is_safe_vendor_relative_path,
    load_text,
)

APPROVED_VENDOR_SPDX_LICENSES = frozenset(
    {"0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MIT", "MPL-2.0"}
)
MAX_PLUGIN_ARCHIVE_ENTRIES = 512
MAX_PLUGIN_ASSET_BYTES = 4_194_304
PLUGIN_EXCLUDED_TOP_DIRS = frozenset({"node_modules", "target", "tests", "wasm"})
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
VENDOR_MANIFEST_FILENAME = "THIRD_PARTY_NOTICES.json"

TAURI_COMMAND_RE = re.compile(
    r"#\[tauri::command\][\s\S]{0,240}?(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\("
)
TAURI_REGISTERED_HANDLER_RE = re.compile(r"\b[a-z_]+::([a-z0-9_]+)\s*,")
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
_API_CONTRACT_FIX = (
    "align docs/contracts/api-contract.json with transport surfaces and run "
    "python3 scripts/sync-api-overview.py --write"
)
_PLUGIN_CONTRACT_FIX = (
    "align docs/contracts/plugin-api-contract.json with plugin host runtime and run "
    "python3 scripts/sync-plugin-api.py --write"
)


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
        parsed = json.loads(load_text(manifest_path))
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
    code: str = "API-CONTRACT-001",
    fix: str = _API_CONTRACT_FIX,
) -> None:
    """Appends deterministic missing/unexpected errors when two sets diverge."""
    for item in sorted(expected - actual, key=str):
        errors.append(f"api-contract: [{code}] {label} missing {item!r}. Fix: {fix}")
    for item in sorted(actual - expected, key=str):
        errors.append(f"api-contract: [{code}] {label} has undeclared entry {item!r}. Fix: {fix}")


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
            prod = strip_rust_test_module(load_text(path, text_cache))
            for match in TAURI_COMMAND_RE.finditer(prod):
                app_commands.add(match.group(1))
        elif suffix == ".js" and rel.startswith("frontend/transport/tauri"):
            raw = load_text(path, text_cache)
            for match in TRANSPORT_INVOKE_CMD_RE.finditer(raw):
                tauri_invokes.add(match.group(1))
        elif suffix == ".rs" and rel.startswith("crates/stratomicon-protocol/src/bridge/"):
            prod = strip_rust_test_module(load_text(path, text_cache))
            bridge_methods.update(CORE_BRIDGE_PUB_FN_RE.findall(prod))

    report_set_diff("stratomicon-app #[tauri::command]", app_commands, contract_tauri, errors)

    commands_mod = root / "crates" / "stratomicon-app" / "src" / "commands" / "mod.rs"
    if commands_mod.is_file():
        mod_text = load_text(commands_mod, text_cache)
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
                    f"api-contract: [API-CONTRACT-001] command '{cmd['id']}' references missing "
                    f"CoreBridge::{method_name}. Fix: {_API_CONTRACT_FIX}"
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
            prod = strip_rust_test_module(load_text(path, text_cache))
            for route_path, method in HTTP_ROUTE_RE.findall(prod):
                if route_path == "/":
                    continue
                server_routes.add((method.upper(), route_path))
    report_set_diff("stratomicon-server axum routes", server_routes, contract_http_routes, errors)

    http_js_path = root / "frontend" / "transport" / "http.js"
    if http_js_path.is_file():
        http_js_text = load_text(http_js_path, text_cache)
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
        prod = strip_rust_test_module(load_text(schemas_rs, text_cache))
        schema_tools = set(MCP_SCHEMA_TOOL_NAME_RE.findall(prod))
        report_set_diff("stratomicon-server MCP tool schemas", schema_tools, contract_mcp, errors)

    tools_mod_rs = root / "crates" / "stratomicon-server" / "src" / "mcp" / "tools" / "mod.rs"
    if tools_mod_rs.is_file():
        prod = strip_rust_test_module(load_text(tools_mod_rs, text_cache))
        dispatch_tools = set(MCP_DISPATCH_ARM_RE.findall(prod))
        report_set_diff("stratomicon-server MCP tool dispatch", dispatch_tools, contract_mcp, errors)


def check_contract_frontend_and_overview_parity(
    contract: dict[str, object],
    commands: list[dict[str, object]],
    auxiliary_endpoints: list[dict[str, object]],
    root: pathlib.Path,
    errors: list[str],
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Verifies shared RPC specs, plugin call() allowlist, .d.ts types, and api-overview.md."""
    contract_shared = {
        str(cmd["frontend"]["method"]) for cmd in commands if cmd["frontend"]["sharedRpc"]
    }
    shared_js = root / "frontend" / "transport" / "shared.js"
    if shared_js.is_file():
        specs_block = extract_brace_block(
            load_text(shared_js, text_cache), "const SHARED_RPC_SPECS = Object.freeze("
        )
        shared_keys = set(JS_TOP_OBJECT_KEY_RE.findall(specs_block))
        report_set_diff(
            "frontend/transport/shared.js SHARED_RPC_SPECS", shared_keys, contract_shared, errors
        )

    tauri_js = root / "frontend" / "transport" / "tauri.js"
    if tauri_js.is_file():
        executors_block = extract_brace_block(
            load_text(tauri_js, text_cache), "function createTauriCoreExecutors("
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
        errors_text = load_text(errors_js, text_cache)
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
            load_text(dts_path, text_cache), "interface StratomiconTransport"
        )
        declared_ts_methods = set(TS_INTERFACE_METHOD_RE.findall(iface_block))
        expected_ts_methods = {str(cmd["frontend"]["method"]) for cmd in commands}
        for endpoint in auxiliary_endpoints:
            fe_method = endpoint.get("frontendMethod")
            if isinstance(fe_method, str) and fe_method:
                expected_ts_methods.add(fe_method)
        for missing_method in sorted(expected_ts_methods - declared_ts_methods):
            errors.append(
                f"api-contract: [API-CONTRACT-001] types/frontend/runtime_transport.d.ts "
                f"StratomiconTransport missing method '{missing_method}'. Fix: {_API_CONTRACT_FIX}"
            )

    overview_path = root / API_OVERVIEW_REL_PATH
    renderer = load_overview_renderer(root)
    if callable(renderer):
        expected_overview = renderer(contract)
        if not overview_path.is_file():
            errors.append(
                f"{API_OVERVIEW_REL_PATH}: [API-CONTRACT-001] missing generated API overview. "
                "Fix: run python3 scripts/sync-api-overview.py --write"
            )
        elif load_text(overview_path, text_cache) != expected_overview:
            errors.append(
                f"{API_OVERVIEW_REL_PATH}: [API-CONTRACT-001] out of sync with "
                f"{API_CONTRACT_REL_PATH}. Fix: run python3 scripts/sync-api-overview.py --write"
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
        errors.append(
            f"{API_CONTRACT_REL_PATH}: [API-CONTRACT-001] missing authoritative API contract manifest"
        )
        return
    try:
        contract = json.loads(load_text(contract_path, text_cache))
    except (OSError, json.JSONDecodeError) as error:
        errors.append(f"{API_CONTRACT_REL_PATH}: [API-CONTRACT-001] invalid JSON ({error})")
        return

    commands = contract.get("commands") if isinstance(contract, dict) else None
    auxiliary = contract.get("auxiliaryEndpoints") if isinstance(contract, dict) else None
    error_codes = contract.get("errorCodes") if isinstance(contract, dict) else None
    if not isinstance(commands, list) or not isinstance(auxiliary, list) or not isinstance(error_codes, list):
        errors.append(
            f"{API_CONTRACT_REL_PATH}: [API-CONTRACT-001] missing commands, auxiliaryEndpoints, or errorCodes arrays"
        )
        return

    check_contract_tauri_and_bridge_parity(
        files, commands, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    check_contract_http_and_mcp_parity(
        files, commands, auxiliary, root, errors, rel_map=rel_map, text_cache=text_cache
    )
    check_contract_frontend_and_overview_parity(
        contract, commands, auxiliary, root, errors, text_cache=text_cache
    )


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
    in_line_comment = False
    in_block_comment = False
    escaped = False
    pos = brace
    length = len(source)
    while pos < length:
        ch = source[pos]
        nxt = source[pos + 1] if pos + 1 < length else ""
        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
            pos += 1
            continue
        if in_block_comment:
            if ch == "*" and nxt == "/":
                in_block_comment = False
                pos += 2
                continue
            pos += 1
            continue
        if in_str is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_str:
                in_str = None
            pos += 1
            continue
        if ch == "/" and nxt == "/":
            in_line_comment = True
            pos += 2
            continue
        if ch == "/" and nxt == "*":
            in_block_comment = True
            pos += 2
            continue
        if ch in ('"', "'", "`"):
            in_str = ch
            pos += 1
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                end = pos
                break
        pos += 1
    body = source[brace + 1 : end]
    items: list[str] = []
    cur: list[str] = []
    brace_d = paren_d = bracket_d = 0
    in_str = None
    in_line_comment = False
    in_block_comment = False
    escaped = False
    pos = 0
    body_len = len(body)
    while pos < body_len:
        ch = body[pos]
        nxt = body[pos + 1] if pos + 1 < body_len else ""
        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
                cur.append("\n")
            pos += 1
            continue
        if in_block_comment:
            if ch == "*" and nxt == "/":
                in_block_comment = False
                cur.append(" ")
                pos += 2
                continue
            pos += 1
            continue
        if in_str is not None:
            cur.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_str:
                in_str = None
            pos += 1
            continue
        if ch == "/" and nxt == "/":
            in_line_comment = True
            pos += 2
            continue
        if ch == "/" and nxt == "*":
            in_block_comment = True
            pos += 2
            continue
        if ch in ('"', "'", "`"):
            in_str = ch
            cur.append(ch)
            pos += 1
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
        pos += 1
    if cur:
        items.append("".join(cur).strip())
    keys: set[str] = set()
    for item in items:
        cleaned = re.sub(r"/\*[\s\S]*?\*/", " ", item)
        cleaned = re.sub(r"//[^\n]*", "", cleaned).strip()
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
    errors: list[str],
    root: pathlib.Path = ROOT,
    text_cache: dict[pathlib.Path, str] | None = None,
) -> None:
    """Enforces 1:1 parity across plugin-api-contract.json, sandbox APIs, stratomicon-ui, and generated SDK artifacts."""
    contract_path = root / PLUGIN_API_CONTRACT_REL_PATH
    if not contract_path.is_file():
        errors.append(
            f"{PLUGIN_API_CONTRACT_REL_PATH}: [PLUGIN-CONTRACT-001] missing machine-readable plugin API contract"
        )
        return
    try:
        contract = json.loads(load_text(contract_path, text_cache))
    except (OSError, json.JSONDecodeError) as error:
        errors.append(f"{PLUGIN_API_CONTRACT_REL_PATH}: [PLUGIN-CONTRACT-001] invalid JSON ({error})")
        return
    if not isinstance(contract, dict):
        errors.append(
            f"{PLUGIN_API_CONTRACT_REL_PATH}: [PLUGIN-CONTRACT-001] top-level value must be a JSON object"
        )
        return

    # 1. Verify windowShell 1:1 parity against sandbox_window_shell.js
    win_shell_path = root / "frontend" / "plugin-host" / "sandbox_window_shell.js"
    if win_shell_path.is_file():
        actual_win = _extract_js_object_top_level_keys(
            load_text(win_shell_path, text_cache),
            "const windowShellApi = Object.freeze({",
        )
        expected_win = set(contract.get("windowShell") or [])
        report_set_diff(
            "plugin-api windowShell",
            actual_win,
            expected_win,
            errors,
            code="PLUGIN-CONTRACT-001",
            fix=_PLUGIN_CONTRACT_FIX,
        )

    # 2. Verify sandboxContext top-level keys and namespace methods against sandbox_context.js
    sandbox_ctx_path = root / "frontend" / "plugin-host" / "sandbox_context.js"
    if sandbox_ctx_path.is_file():
        ctx_text = load_text(sandbox_ctx_path, text_cache)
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
                code="PLUGIN-CONTRACT-001",
                fix=_PLUGIN_CONTRACT_FIX,
            )
            ns_map = sandbox_cfg.get("namespaces") or {}
            if isinstance(ns_map, dict):
                marker_by_ns = {
                    "bridge": "const bridge = Object.freeze({",
                    "cache": "const cache = Object.freeze({",
                    "files": "const files = Object.freeze({",
                    "previews": "const previews = Object.freeze({",
                    "secrets": "const secrets = Object.freeze({",
                    "settings": "const settings = Object.freeze({",
                    "shell": "const shell = Object.freeze({",
                    "shell.clipboard": "const clipboard = Object.freeze({",
                    "shell.media": "const media = Object.freeze({",
                    "state": "const state = Object.freeze({",
                    "systemFs": "const SYSTEM_FS_WRAPPERS = {",
                    "thumbnails": "const thumbnails = Object.freeze({",
                    "transport": "const transport = Object.freeze({",
                }
                for ns_key, expected_members in sorted(ns_map.items()):
                    if ns_key == "log":
                        continue
                    marker = marker_by_ns.get(ns_key)
                    if marker is None:
                        errors.append(
                            f"{PLUGIN_API_CONTRACT_REL_PATH}: [PLUGIN-CONTRACT-001] "
                            f"unmapped sandboxContext namespace {ns_key!r} has no parity extractor in contracts.py. "
                            f"Fix: add a marker entry for {ns_key!r} in check_plugin_api_contract_parity"
                        )
                        continue
                    actual_ns = _extract_js_object_top_level_keys(ctx_text, marker)
                    report_set_diff(
                        f"plugin-api sandboxContext.{ns_key}",
                        actual_ns,
                        set(expected_members),
                        errors,
                        code="PLUGIN-CONTRACT-001",
                        fix=_PLUGIN_CONTRACT_FIX,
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
                        code="PLUGIN-CONTRACT-001",
                        fix=_PLUGIN_CONTRACT_FIX,
                    )

    # 3. Verify context.ui namespaces and symbols against frontend/stratomicon-ui/index.js
    ui_index_path = root / "frontend" / "stratomicon-ui" / "index.js"
    if ui_index_path.is_file():
        ui_text = load_text(ui_index_path, text_cache)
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
                        code="PLUGIN-CONTRACT-001",
                        fix=_PLUGIN_CONTRACT_FIX,
                    )

    # 4. Verify generated docs/contracts/plugin-api-overview.md and sdk/types/stratomicon-plugin-sdk.d.ts
    sync_mod = _load_plugin_api_sync_module(root)
    if sync_mod is not None:
        expected_overview = sync_mod.render_plugin_api_overview(contract)
        overview_path = root / PLUGIN_API_OVERVIEW_REL_PATH
        if not overview_path.is_file():
            errors.append(
                f"{PLUGIN_API_OVERVIEW_REL_PATH}: [PLUGIN-CONTRACT-001] missing generated overview. "
                "Fix: run python3 scripts/sync-plugin-api.py --write"
            )
        elif load_text(overview_path, text_cache) != expected_overview:
            errors.append(
                f"{PLUGIN_API_OVERVIEW_REL_PATH}: [PLUGIN-CONTRACT-001] out of sync with "
                f"{PLUGIN_API_CONTRACT_REL_PATH}. Fix: run python3 scripts/sync-plugin-api.py --write"
            )

        expected_dts = sync_mod.render_plugin_sdk_dts(contract, root / "types" / "frontend")
        sdk_dts_path = root / PLUGIN_SDK_DTS_REL_PATH
        if not sdk_dts_path.is_file():
            errors.append(
                f"{PLUGIN_SDK_DTS_REL_PATH}: [PLUGIN-CONTRACT-001] missing generated SDK declarations. "
                "Fix: run python3 scripts/sync-plugin-api.py --write"
            )
        elif load_text(sdk_dts_path, text_cache) != expected_dts:
            errors.append(
                f"{PLUGIN_SDK_DTS_REL_PATH}: [PLUGIN-CONTRACT-001] out of sync with "
                f"types/frontend/*.d.ts or {PLUGIN_API_CONTRACT_REL_PATH}. "
                "Fix: run python3 scripts/sync-plugin-api.py --write"
            )
