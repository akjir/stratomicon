#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Deterministic generator and verifier for plugin API contract artifacts.

Reads docs/contracts/plugin-api-contract.json and types/frontend/*.d.ts to write
(--write) or verify (--check):
1. docs/contracts/plugin-api-overview.md (compact Markdown reference)
2. sdk/types/stratomicon-plugin-sdk.d.ts (consolidated external-plugin ambient .d.ts)
"""

from __future__ import annotations

import argparse
from collections import deque
import json
import pathlib
import re
import sys

sys.dont_write_bytecode = True


def configure_utf8_stdio() -> None:
    """Configures UTF-8 stdout/stderr encoding with replacement fallback on Windows/POSIX."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")

ROOT = pathlib.Path(__file__).resolve().parent.parent
CONTRACT_PATH = ROOT / "docs" / "contracts" / "plugin-api-contract.json"
OVERVIEW_PATH = ROOT / "docs" / "contracts" / "plugin-api-overview.md"
SDK_DTS_PATH = ROOT / "sdk" / "types" / "stratomicon-plugin-sdk.d.ts"
FRONTEND_TYPES_DIR = ROOT / "types" / "frontend"

FRONTEND_DTS_ORDER = (
    "nom_schema.d.ts",
    "files_system_fs.d.ts",
    "stratomicon_ui.d.ts",
    "runtime_transport.d.ts",
    "plugins_shell.d.ts",
)

# Public external-plugin root symbols whose transitive type closure defines the
# consolidated SDK ambient declaration bundle (strictly excluding host-internal
# Tile App Shell, Tauri IPC, and Core-only host controller types).
EXTERNAL_SDK_ROOT_TYPES = (
    "ActiveSchema",
    "ClipboardCutState",
    "ClipboardDataPayload",
    "ClipboardItemInfo",
    "ClipboardPasteMenuItem",
    "ClipboardPasteResult",
    "ConfigScope",
    "ConfigSnapshot",
    "ConfigValue",
    "CoreEventEnvelope",
    "DataTransferDragResult",
    "DataTransferDragSpec",
    "DataTransferDropTargetSpec",
    "FileHandlerViewContext",
    "LinkGraphRequest",
    "LinkGraphResponse",
    "NomHandlerViewContext",
    "PluginCacheApi",
    "PluginConfigApi",
    "PluginDescriptor",
    "PluginFilesApi",
    "PluginLogApi",
    "PluginPreviewApi",
    "PluginSecretsApi",
    "PluginStateApi",
    "PluginThumbnailApi",
    "PluginThumbnailPool",
    "PluginTransportApi",
    "ShellCommandActionSpec",
    "ShellCommandRegistration",
    "ShellPluginApi",
    "ShellPluginContext",
    "StratomiconUiApi",
    "SystemFsHostApi",
    "VaultQuery",
    "VaultQueryResponse",
    "VaultSnapshot",
    "WindowShellApi",
    "WindowShellStateProvider",
)

# Host-internal or Core-only type declarations that must never leak into external SDK .d.ts.
EXCLUDED_HOST_INTERNAL_TYPES = frozenset(
    {
        "BridgeDiagnosticsEntry",
        "BridgeDiagnosticsPluginSummary",
        "BridgeDiagnosticsSnapshot",
        "BridgeDiagnosticsTotals",
        "MountNomPluginElementOptions",
        "MountedNomPluginViewHandle",
        "PluginBridgeDiagnosticsCollector",
        "ShellClipboardController",
        "ShellFileViewsApi",
        "ShellHostContext",
        "ShellHostState",
        "ShellNomViewMountOptions",
        "ShellNomViewsApi",
        "ShellPluginManagerContext",
        "StratomiconTransport",
        "TileStageController",
        "TileWorkspaceStore",
    }
)

TOP_LEVEL_DECL_RE = re.compile(
    r"^(?:export\s+)?(?:declare\s+)?(?:interface|type|class|const|enum|function)\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)
IDENT_TOKEN_RE = re.compile(r"\b[A-Za-z_][A-Za-z0-9_]*\b")


def escape_markdown_cell(text: str) -> str:
    """Escapes pipe characters for GitHub Flavored Markdown table cells."""
    return text.replace("|", r"\|")


def load_contract(contract_path: pathlib.Path = CONTRACT_PATH) -> dict[str, object]:
    """Loads and parses docs/contracts/plugin-api-contract.json."""
    parsed = json.loads(contract_path.read_text(encoding="utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("plugin-api-contract.json top-level value must be a JSON object")
    return parsed


def render_plugin_api_overview(contract: dict[str, object]) -> str:
    """Renders deterministic Markdown documentation from plugin-api-contract.json."""
    manifest = contract["manifest"]
    permissions = contract["permissions"]
    limits = contract["bridgeLimits"]
    sandbox_ctx = contract["sandboxContext"]
    window_shell = contract["windowShell"]
    ui_kit = contract["uiKit"]
    rpc_methods = contract["bridgeRpcMethods"]
    host_events = contract["hostEvents"]
    assert isinstance(manifest, dict)
    assert isinstance(permissions, list)
    assert isinstance(limits, dict)
    assert isinstance(sandbox_ctx, dict)
    assert isinstance(window_shell, list)
    assert isinstance(ui_kit, dict)
    assert isinstance(rpc_methods, list)
    assert isinstance(host_events, list)

    ui_namespaces = ui_kit["namespaces"]
    assert isinstance(ui_namespaces, dict)
    total_ui_symbols = sum(len(items) for items in ui_namespaces.values())
    ctx_namespaces = sandbox_ctx["namespaces"]
    assert isinstance(ctx_namespaces, dict)

    lines: list[str] = [
        "# Stratomicon Plugin API Overview",
        "",
        "**Category:** Internal Architecture (Generated) ([Specification Governance](../spec-governance.md))",
        "",
        "> [!NOTE]",
        "> Generated deterministically from [`docs/contracts/plugin-api-contract.json`](plugin-api-contract.json). Do not edit manually. Regenerate with `python3 scripts/sync-plugin-api.py --write`.",
        "",
        "## 1. Contract Versions and Sandbox Limits",
        "",
        "| Metric | Value |",
        "| :--- | :--- |",
        f"| Schema version | `{contract['schemaVersion']}` |",
        f"| Contract version | `{contract['contractVersion']}` |",
        f"| `plugin_spec` version | `{contract['pluginSpecVersion']}` |",
        f"| `ruleset_spec` version | `{contract['rulesetSpecVersion']}` |",
        f"| `view_spec` version | `{contract['viewSpecVersion']}` |",
        f"| `stratomicon-ui` version | `{contract['uiKitVersion']}` |",
        f"| Bridge protocol | `{contract['bridgeProtocolVersion']}` |",
        f"| WASM ABI version | `{contract['wasmAbiVersion']}` |",
        f"| `windowShell` methods | `{len(window_shell)}` |",
        f"| `context.ui` namespaces / symbols | `{len(ui_namespaces)}` / `{total_ui_symbols}` |",
        f"| `plugin-bridge/1` RPC allowlist | `{len(rpc_methods)}` methods |",
        f"| Host-to-sandbox events | `{len(host_events)}` topics |",
        f"| RPC rate / inflight / timeout | `{limits['maxRequestsPerSecond']} req/s` / `{limits['maxInflightRequests']}` inflight / `{limits['rpcTimeoutMs']} ms` |",
        f"| State quota (per plugin / total) | `{limits['perPluginStateQuotaBytes']} B` / `{limits['totalPluginStateQuotaBytes']} B` |",
        f"| Command / menu / header caps | `{limits['maxCommandsPerExternalPlugin']}` cmds / `{limits['maxContextMenuItems']}` items (depth `{limits['maxContextMenuDepth']}`) / `{limits['maxHeaderActions']}` header actions |",
        "",
        "## 2. Permissions Catalog",
        "",
        "| Permission | Host Privileged | Core Only | Scope |",
        "| :--- | :--- | :--- | :--- |",
    ]

    for perm in permissions:
        host_priv = "yes" if perm["hostPrivileged"] else "no"
        core_only = "yes" if perm["coreOnly"] else "no"
        desc = escape_markdown_cell(str(perm["description"]))
        lines.append(f"| `{perm['name']}` | `{host_priv}` | `{core_only}` | {desc} |")

    lines.extend(
        [
            "",
            "## 3. External Sandbox `context` Surface",
            "",
            f"Top-level keys: {', '.join(f'`{key}`' for key in sandbox_ctx['topLevelKeys'])}.",
            "",
            "| Namespace | Methods and Properties |",
            "| :--- | :--- |",
        ]
    )

    for ns_name in sorted(ctx_namespaces.keys()):
        members = ", ".join(f"`{name}`" for name in ctx_namespaces[ns_name])
        lines.append(f"| `context.{ns_name}` | {members} |")

    lines.extend(
        [
            "",
            "## 4. `windowShell` API",
            "",
            ", ".join(f"`{method}`" for method in window_shell),
            "",
            f"## 5. `context.ui` (`stratomicon-ui` v`{ui_kit['version']}`)",
            "",
            "| Namespace | Exported Symbols |",
            "| :--- | :--- |",
        ]
    )

    for ns_name in sorted(ui_namespaces.keys()):
        members = ", ".join(f"`{name}`" for name in ui_namespaces[ns_name])
        lines.append(f"| `context.ui.{ns_name}` | {members} |")

    lines.extend(
        [
            "",
            "## 6. `plugin-bridge/1` RPC Allowlist",
            "",
            "| Prefix | Count | Methods |",
            "| :--- | :--- | :--- |",
        ]
    )

    by_prefix: dict[str, list[str]] = {}
    for method in rpc_methods:
        prefix = str(method).split(".", 1)[0]
        by_prefix.setdefault(prefix, []).append(str(method))
    for prefix in sorted(by_prefix.keys()):
        group = by_prefix[prefix]
        joined = ", ".join(f"`{item}`" for item in group)
        lines.append(f"| `{prefix}.*` | `{len(group)}` | {joined} |")

    lines.extend(
        [
            "",
            "## 7. Host Events",
            "",
            ", ".join(f"`{topic}`" for topic in host_events),
        ]
    )

    return "\n".join(lines) + "\n"


def _scan_line_delimiters(line: str, state: dict[str, object]) -> tuple[int, int, str]:
    """Updates block-comment/string state for one `.d.ts` line and returns `(brace_delta, paren_delta, code_without_line_comment)`."""
    brace_delta = 0
    paren_delta = 0
    in_block_comment = bool(state["in_block_comment"])
    in_quote = state["in_quote"]
    code_end = len(line)
    index = 0
    length = len(line)
    while index < length:
        ch = line[index]
        nxt = line[index + 1] if index + 1 < length else ""
        if in_block_comment:
            if ch == "*" and nxt == "/":
                in_block_comment = False
                index += 2
                continue
            index += 1
            continue
        if in_quote is not None:
            if ch == "\\":
                index += 2
                continue
            if ch == in_quote:
                in_quote = None
            index += 1
            continue
        if ch == "/" and nxt == "/":
            code_end = index
            break
        if ch == "/" and nxt == "*":
            in_block_comment = True
            index += 2
            continue
        if ch in ('"', "'", "`"):
            in_quote = ch
            index += 1
            continue
        if ch == "{":
            brace_delta += 1
        elif ch == "}":
            brace_delta -= 1
        elif ch == "(":
            paren_delta += 1
        elif ch == ")":
            paren_delta -= 1
        index += 1
    state["in_block_comment"] = in_block_comment
    state["in_quote"] = in_quote
    return brace_delta, paren_delta, line[:code_end]


def _parse_dts_declarations(text: str) -> list[tuple[str, str]]:
    """Splits an ambient `.d.ts` file into `(symbol_name, declaration_block_with_jsdoc)` tuples."""
    lines = text.splitlines()
    declarations: list[tuple[str, str]] = []
    pending_doc: list[str] = []
    index = 0
    total = len(lines)

    while index < total:
        line = lines[index]
        stripped = line.strip()

        # Skip SPDX license header and top-level file description banners.
        if stripped.startswith("//"):
            index += 1
            continue
        if not stripped:
            pending_doc.clear()
            index += 1
            continue
        if stripped.startswith("/**"):
            doc_lines = [line]
            if "*/" not in stripped[3:]:
                index += 1
                while index < total:
                    doc_lines.append(lines[index])
                    if "*/" in lines[index]:
                        break
                    index += 1
            pending_doc = doc_lines
            index += 1
            continue

        match = TOP_LEVEL_DECL_RE.match(line)
        if not match:
            pending_doc.clear()
            index += 1
            continue

        symbol_name = match.group(1)
        block_lines = [*pending_doc, line]
        pending_doc = []
        state: dict[str, object] = {"in_block_comment": False, "in_quote": None}
        brace_depth, paren_depth, code_line = _scan_line_delimiters(line, state)

        def is_decl_complete(current_code_line: str) -> bool:
            if brace_depth > 0 or paren_depth > 0 or state["in_block_comment"] or state["in_quote"] is not None:
                return False
            cleaned = current_code_line.rstrip()
            if line.lstrip().startswith(("interface ", "export interface ", "declare interface ", "class ")):
                return cleaned.endswith("}")
            return cleaned.endswith(";") or cleaned.endswith("}")

        while not is_decl_complete(code_line) and index + 1 < total:
            index += 1
            next_line = lines[index]
            block_lines.append(next_line)
            b_delta, p_delta, code_line = _scan_line_delimiters(next_line, state)
            brace_depth += b_delta
            paren_depth += p_delta

        declarations.append((symbol_name, "\n".join(block_lines)))
        index += 1

    return declarations


def _strip_core_only_shell_members(block_text: str) -> str:
    """Removes Core-only host methods (and attached JSDoc comments) from `ShellPluginApi`."""
    core_only_prefixes = (
        "clearBridgeDiagnostics",
        "fileViews",
        "getBridgeDiagnosticsSnapshot",
        "nomViews",
    )
    out_lines: list[str] = []
    pending_jsdoc: list[str] = []
    in_member_jsdoc = False
    skip_until_semicolon = False
    for line in block_text.splitlines():
        if skip_until_semicolon:
            if line.rstrip().endswith(";"):
                skip_until_semicolon = False
            continue
        stripped = line.lstrip()
        is_indented = len(line) > len(stripped)
        if in_member_jsdoc:
            pending_jsdoc.append(line)
            if "*/" in stripped:
                in_member_jsdoc = False
            continue
        if is_indented and stripped.startswith("/**"):
            if pending_jsdoc:
                out_lines.extend(pending_jsdoc)
                pending_jsdoc = []
            pending_jsdoc.append(line)
            if "*/" not in stripped[3:]:
                in_member_jsdoc = True
            continue
        if not stripped or stripped == "}":
            if pending_jsdoc:
                out_lines.extend(pending_jsdoc)
                pending_jsdoc = []
            out_lines.append(line)
            continue
        if any(stripped.startswith(prefix) for prefix in core_only_prefixes):
            pending_jsdoc.clear()
            if not line.rstrip().endswith(";"):
                skip_until_semicolon = True
            continue
        if pending_jsdoc:
            out_lines.extend(pending_jsdoc)
            pending_jsdoc = []
        out_lines.append(line)
    if pending_jsdoc:
        out_lines.extend(pending_jsdoc)
    return "\n".join(out_lines)


def render_plugin_sdk_dts(
    contract: dict[str, object],
    types_dir: pathlib.Path = FRONTEND_TYPES_DIR,
) -> str:
    """Renders consolidated standalone `sdk/types/stratomicon-plugin-sdk.d.ts` from `types/frontend/*.d.ts`."""
    ordered_decls: list[tuple[str, str]] = []
    decls_by_name: dict[str, list[str]] = {}

    for filename in FRONTEND_DTS_ORDER:
        file_path = types_dir / filename
        if not file_path.is_file():
            raise FileNotFoundError(f"Missing frontend declaration file: {file_path}")
        raw_text = file_path.read_text(encoding="utf-8")
        for name, block in _parse_dts_declarations(raw_text):
            if name in EXCLUDED_HOST_INTERNAL_TYPES:
                continue
            normalized_block = (
                _strip_core_only_shell_members(block) if name == "ShellPluginApi" else block
            )
            ordered_decls.append((name, normalized_block))
            decls_by_name.setdefault(name, []).append(normalized_block)

    # Compute deterministic transitive reachability from external-plugin root symbols.
    reachable: set[str] = set()
    queue: deque[str] = deque()
    for root_name in EXTERNAL_SDK_ROOT_TYPES:
        if root_name in decls_by_name and root_name not in reachable:
            reachable.add(root_name)
            queue.append(root_name)

    while queue:
        current = queue.popleft()
        for block in decls_by_name.get(current, ()):
            for token in IDENT_TOKEN_RE.findall(block):
                if token in decls_by_name and token not in reachable:
                    reachable.add(token)
                    queue.append(token)

    header = "\n".join(
        [
            "// SPDX-License-Identifier: GPL-3.0-or-later",
            "// Copyright (C) 2026 Stefan Stark",
            "",
            "/**",
            f" * Consolidated standalone ambient TypeScript declarations for Stratomicon external plugins",
            f" * (`plugin_spec {contract['pluginSpecVersion']}`, `stratomicon-ui {contract['uiKitVersion']}`, `{contract['bridgeProtocolVersion']}`).",
            " *",
            " * Generated deterministically from `types/frontend/*.d.ts` and",
            " * `docs/contracts/plugin-api-contract.json` via `python3 scripts/sync-plugin-api.py --write`.",
            " * Do not edit manually.",
            " */",
            "",
        ]
    )

    body_blocks = [block for name, block in ordered_decls if name in reachable]

    sdk_extras = "\n".join(
        [
            "",
            "/** External plugin entry module contract exported by `ui.entry` or per-slot `ui_slot.entry`. */",
            "interface ExternalPluginModule {",
            "    activate: (",
            "        context: Readonly<ShellPluginContext>",
            "    ) => Promise<{ dispose?: () => void; trimMemory?: () => void } | void> | { dispose?: () => void; trimMemory?: () => void } | void;",
            "}",
            "",
            "/** Options accepted by `createPluginTestHost` from the Stratomicon Dev SDK (`test-host/index.mjs`). */",
            "interface PluginTestHostOptions {",
            "    allowExternalPlugins?: boolean;",
            "    approvedHostPermissions?: ReadonlyArray<string>;",
            "    initialConfig?: Readonly<Record<string, Readonly<Record<string, ConfigValue>>>>;",
            "    pluginDir: string;",
            "    testContext?: { after?: (callback: () => void | Promise<void>) => void };",
            "    transportOverrides?: Readonly<Record<string, unknown>>;",
            "    vaultFiles?: ReadonlyArray<Record<string, unknown>>;",
            "    vaultPath?: string;",
            "}",
            "",
            "/** Loaded manifest and schema metadata returned by `loadPluginDescriptorFromDir`. */",
            "interface LoadedPluginManifestBundle {",
            "    readonly descriptor: PluginDescriptor;",
            "    readonly pluginDir: string;",
            "    readonly rawManifest: string;",
            "    readonly readAssetText: (relativePath: string) => string;",
            "    readonly rulesetFiles: ReadonlyArray<{ path: string; rawNom: string }>;",
            "    readonly schema: ActiveSchema;",
            "}",
            "",
            "/** Mounted Tile Window handle returned by `PluginTestHost.mountWindow`. */",
            "interface MountedPluginTestWindow {",
            "    readonly close: () => Promise<void>;",
            "    readonly container: HTMLElement | null;",
            "    readonly frame: Record<string, any> | null;",
            "    readonly windowId: string;",
            "}",
            "",
            "/** Mounted Settings tab handle returned by `PluginTestHost.openSettings`. */",
            "interface MountedPluginTestSettings {",
            "    readonly close: () => Promise<void>;",
            "    readonly container: HTMLElement | null;",
            "    readonly frame: Record<string, any> | null;",
            "}",
            "",
            "/** Official standalone plugin integration test host returned by `createPluginTestHost`. */",
            "interface PluginTestHost {",
            "    readonly descriptor: PluginDescriptor;",
            "    readonly dispose: () => Promise<void>;",
            "    readonly documentObject: Document;",
            "    readonly getPluginConfig: (section?: string) => Record<string, ConfigValue>;",
            "    readonly getSavedWorkspaceState: () => Record<string, unknown> | null;",
            "    readonly mountWindow: (slotId?: string, spawnOptions?: Record<string, unknown>) => Promise<MountedPluginTestWindow>;",
            "    readonly openSettings: () => Promise<MountedPluginTestSettings>;",
            "    readonly runCommand: (commandId: string, context?: Record<string, unknown>) => Promise<boolean>;",
            "    readonly sandboxHarness: Record<string, any>;",
            "    readonly schema: ActiveSchema;",
            "    readonly setPluginConfig: (section: string, key: string, value: ConfigValue) => void;",
            "    readonly settle: () => Promise<void>;",
            "    readonly shellHost: Record<string, any>;",
            "    readonly transport: Record<string, any>;",
            "}",
        ]
    )

    return header + "\n\n".join(body_blocks) + "\n" + sdk_extras + "\n"


def main() -> int:
    """Runs the plugin API contract generator or drift verification check."""
    configure_utf8_stdio()
    parser = argparse.ArgumentParser(
        description="Generate or verify plugin-api-overview.md and sdk/types/stratomicon-plugin-sdk.d.ts."
    )
    mode_group = parser.add_mutually_exclusive_group(required=True)
    mode_group.add_argument(
        "--check",
        action="store_true",
        help="Verify generated plugin API docs and SDK .d.ts match sources without writing.",
    )
    mode_group.add_argument(
        "--write",
        action="store_true",
        help="Regenerate plugin-api-overview.md and sdk/types/stratomicon-plugin-sdk.d.ts.",
    )
    args = parser.parse_args()

    contract = load_contract()
    expected_overview = render_plugin_api_overview(contract)
    expected_dts = render_plugin_sdk_dts(contract)

    targets = (
        (OVERVIEW_PATH, expected_overview),
        (SDK_DTS_PATH, expected_dts),
    )

    if args.write:
        for target_path, content in targets:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            target_path.write_text(content, encoding="utf-8", newline="\n")
            print(f"Updated {target_path.relative_to(ROOT).as_posix()}.")
        return 0

    failed = False
    for target_path, expected in targets:
        rel = target_path.relative_to(ROOT).as_posix()
        if not target_path.is_file():
            print(
                f"{rel} is missing. Run: python3 scripts/sync-plugin-api.py --write",
                file=sys.stderr,
            )
            failed = True
            continue
        actual = target_path.read_text(encoding="utf-8")
        if actual != expected:
            print(
                f"{rel} is out of date with docs/contracts/plugin-api-contract.json or "
                "types/frontend/*.d.ts. Run: python3 scripts/sync-plugin-api.py --write",
                file=sys.stderr,
            )
            failed = True

    if failed:
        return 1
    print("Plugin API overview and SDK .d.ts match docs/contracts/plugin-api-contract.json.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
