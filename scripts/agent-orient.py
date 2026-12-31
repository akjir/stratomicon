#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Fast stdlib-only orientation, slice-checklist, contract-search, and import-graph tool for agents.

Provides low-latency (<150ms) repository orientation without reading large architecture maps:
- --paths / --changed / --since: ownership boundaries, inner-loop TDD commands, triggered SVGs,
  required contract/WASM sync commands, and targeted skill references.
- --slice <command|settings|nom-block|plugin|svg>: concise vertical-slice edit checklists.
- --contracts [query]: fast search across api-contract.json and plugin-api-contract.json.
- --who-imports <js-file>: direct & transitive JS importers and affected frontend tests.
"""

from __future__ import annotations

import argparse
from collections import deque
import importlib.util
import json
import pathlib
import re
import shlex
import sys
import tomllib

sys.dont_write_bytecode = True

DEFAULT_ROOT = pathlib.Path(__file__).resolve().parents[1]

FRONTEND_LAYER_ALLOWED_DEPS: dict[str, tuple[str, ...]] = {
    "root": ("shell", "transport"),
    "declarative": ("stratomicon-ui",),
    "plugin-host": ("shared", "stratomicon-ui", "transport"),
    "shared": ("transport",),
    "shell": ("declarative", "plugin-host", "shared", "stratomicon-ui", "tiling", "views"),
    "stratomicon-ui": (),
    "tiling": ("shared",),
    "transport": (),
    "views": ("shared", "stratomicon-ui"),
    "styles": (),
}

CRATE_BOUNDARY_INFO: dict[str, tuple[int, str]] = {
    "stratomicon-library": (0, "std-only pure primitives; no external crates, domain logic, or I/O"),
    "stratomicon-plugin": (1, "plugin runtime, manifest/archive/routing/views/wasmi; no core/server/axum/Tauri"),
    "stratomicon-ruleset": (1, "pure I/O-free STRAT-RULESET engine; depends on stratomicon-library only"),
    "stratomicon-plugin-cli": (2, "standalone strat-plugin CLI; no core/axum/Tauri"),
    "stratomicon-core": (2, "passive entity-blind CoreApi, MutationCoordinator, SQLite, WebDAV, Settings; no axum/Tauri/UI"),
    "stratomicon-protocol": (3, "entity-blind wire DTOs and CoreBridge; no axum/Tauri/I/O"),
    "stratomicon-server": (4, "local axum HTTP/SSE + MCP 2026-07-28 server; no stratomicon-app"),
    "stratomicon-app": (5, "Tauri v2 shell (Windows/Linux/Android), IPC, custom protocols, desktop system_fs/watchers"),
    "stratomicon-pdf-toolkit": (1, "standalone zero-dependency Rust WASM crate for app-pdf"),
}

PLUGIN_FIELD_RE = re.compile(r"^\s*(id|version|origin|required|requires)\s+(.+?)\s*$")

SLICE_CHECKLISTS: dict[str, dict[str, object]] = {
    "command": {
        "title": "Adding a new CoreApi command (contract-first)",
        "steps": [
            "1. Declare command, DTOs, mutating, occPolicy, errorCodes, and explicit opt-in transports (tauri/http/mcp) in docs/contracts/api-contract.json.",
            "2. Regenerate docs/contracts/api-overview.md via `python3 -B scripts/sync-api-overview.py --write`.",
            "3. Implement CoreApi method in crates/stratomicon-core/src/api/<domain>.rs (+ crates/stratomicon-core/tests/api_<domain>.rs).",
            "4. Add wire DTOs in crates/stratomicon-protocol/src/<domain>.rs and CoreBridge method in crates/stratomicon-protocol/src/bridge/<domain>.rs (re-export in lib.rs).",
            "5. If tauri.enabled: add #[tauri::command] in crates/stratomicon-app/src/commands/<domain>.rs using run_blocking_ipc and register in commands/mod.rs.",
            "6. If http.enabled: add axum route in crates/stratomicon-server/src/http/<domain>.rs (BoundedJson<T>); if mcp.enabled: add schema + executor in mcp/tools/{schemas,executors,mod}.rs.",
            "7. Add frontend normalizer in frontend/transport/norm_*.js, RPC wiring in frontend/transport/{shared,http,tauri*}.js (errors.js only if transportCall=true), and ambient type in types/frontend/runtime_transport.d.ts.",
        ],
        "syncCommands": [
            "python3 -B scripts/sync-api-overview.py --write",
            "python3 -B scripts/sync-plugin-api.py --write",
        ],
        "verifyCommand": "bash scripts/verify.sh --changed --require-tsc",
        "references": [
            ".agents/skills/stratomicon-dev-workflow/references/build-and-ipc-invariants.md",
            ".agents/skills/rust-standards/references/security-and-testing.md",
        ],
    },
    "settings": {
        "title": "Adding a new Settings option",
        "steps": [
            "1. Add default value, storage bucket (device / vault_local / vault_shared), domain ACL, and validator in crates/stratomicon-core/src/settings/{registry,domains,types}.rs.",
            "2. Wire runtime reaction in crates/stratomicon-core/src/settings/service.rs and crates/stratomicon-core/src/api/settings.rs (+ CoreEvent::SettingsChanged).",
            "3. Add UI control with Synced/Local scope badge in frontend/views/{settings,file_handling,vault_exclusions,vault_watcher_settings}.js or plugin *_settings_view.js using context.ui.components.",
            "4. Add unit/integration tests covering validation, scope isolation, and live updates (and vault_shared sync if synced).",
            "5. Update docs/specs/strat-config-spec.md (minor spec version bumps automatically at /commit or /wt-merge).",
        ],
        "syncCommands": [],
        "verifyCommand": "bash scripts/verify.sh --changed",
        "references": [
            ".agents/skills/stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md",
            ".agents/skills/rust-standards/references/security-and-testing.md",
        ],
    },
    "nom-block": {
        "title": "Adding a new .nom entity or block type",
        "steps": [
            "1. Author STRAT-RULESET 0.5.0 schema in plugins/<tier>/<plugin>/rulesets/<domain>.nom (optional Core plugins MUST use `namespace <plugin_id>` and `<plugin_id>::<noun>`; zero changes in core/protocol).",
            "2. Declare `ruleset_file` (and optional `entity_handler` / `block_handler`) in plugins/<tier>/<plugin>/plugin.nom.",
            "3. Implement Web Component handler using `registerNomComponents`, `defineNomElement`, `patchNomBlockFields`, and Canonical Framed Card (`nom.onRegisterCardChrome('framed')`) preserving NOM-EXT-001.",
            "4. Add scaffolding, Layer 2 validation, disabled-plugin read-only fallback, and lossless raw .nom round-trip tests.",
            "5. Sync stratomicon.code-workspace if adding a new bundled Core plugin or vendor/ directory.",
        ],
        "syncCommands": [],
        "verifyCommand": "bash scripts/verify.sh --changed",
        "references": [
            ".agents/skills/stratomicon-dev-workflow/references/plugin-sandbox-and-sdk-invariants.md",
            ".agents/skills/stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md",
        ],
    },
    "plugin": {
        "title": "Adding or modifying a Core or External plugin",
        "steps": [
            "1. Declare manifest metadata, `plugin_spec 0.5.0`, `requires`, `permissions`, `ui`/`ui_slot`/`config_section`/`ruleset_file`/`view_file` in plugin.nom (never cross-plugin JS imports).",
            "2. Keep Core plugins 100% compliant with Tier 2 STRAT-UI tokens, `context.ui.components`, `createDisposableScope`, `observeTileVisibility`, `trimMemory()`, and host-brokered clipboard/file/link routing.",
            "3. For external plugins or SDK surface changes: verify `docs/contracts/plugin-api-contract.json`, `types/frontend/*.d.ts`, and regenerate via `python3 -B scripts/sync-plugin-api.py --write`.",
            "4. For app-pdf WASM edits under plugins/core/app-pdf/wasm/: rebuild via `bash scripts/build-plugin-wasm.sh`.",
            "5. If adding a bundled Core plugin: register in crates/stratomicon-app/build.rs, docs/codebase-map.md Sec 1.2 + Sec 4, and stratomicon.code-workspace.",
        ],
        "syncCommands": [
            "python3 -B scripts/sync-plugin-api.py --write",
            "bash scripts/build-plugin-wasm.sh",
        ],
        "verifyCommand": "bash scripts/verify.sh --changed",
        "references": [
            ".agents/skills/stratomicon-dev-workflow/references/plugin-sandbox-and-sdk-invariants.md",
            ".agents/skills/stratomicon-dev-workflow/references/clipboard-and-host-permissions.md",
        ],
    },
    "svg": {
        "title": "Updating architecture diagrams (docs/assets/*.svg)",
        "steps": [
            "1. Check triggered diagrams via `python3 -B scripts/agent-orient.py --changed` (from docs/codebase-map.md Section 1.1).",
            "2. Preserve 1200px positive viewBox, dark STRAT-UI palette, `role=\"img\"`, non-empty `<title>` and `<desc>`, and zero `<script>`, inline `on*` handlers, or remote URLs.",
            "3. If adding or removing an SVG, sync docs/codebase-map.md Section 1.1, docs/spec-governance.md, and embedding docs under docs/.",
            "4. Verify XML well-formedness, accessibility, and 1:1 ownership matrix parity with check-rules.py.",
        ],
        "syncCommands": [],
        "verifyCommand": "python3 -B scripts/check-rules.py",
        "references": [],
    },
}


def configure_utf8_stdio() -> None:
    """Configures UTF-8 stdout/stderr encoding with replacement fallback on Windows/POSIX."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")


def load_impact_scope_module(root: pathlib.Path):
    """Loads scripts/impact-scope.py from `root` without creating __pycache__."""
    script_path = root / "scripts" / "impact-scope.py"
    if not script_path.is_file():
        script_path = pathlib.Path(__file__).resolve().parent / "impact-scope.py"
    spec = importlib.util.spec_from_file_location("stratomicon_impact_scope_orient", script_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load impact-scope.py from {script_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def normalize_rel_path(raw: str) -> str:
    """Normalizes a workspace-relative path to POSIX format without leading `./`."""
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned.lstrip("/").rstrip("/")


def load_crate_metadata(root: pathlib.Path) -> dict[str, dict[str, object]]:
    """Loads crate name -> metadata (dir, workspaceDeps, rank, boundary) from Cargo manifests."""
    result: dict[str, dict[str, object]] = {}
    root_cargo = root / "Cargo.toml"
    if not root_cargo.is_file():
        return result

    root_table = tomllib.loads(root_cargo.read_text(encoding="utf-8"))
    members = root_table.get("workspace", {}).get("members", [])
    member_entries: list[tuple[str, str, dict[str, object]]] = []
    workspace_names: set[str] = set()

    for member in members:
        member_rel = str(member).strip("/")
        manifest_path = root / member_rel / "Cargo.toml"
        if not manifest_path.is_file():
            continue
        table = tomllib.loads(manifest_path.read_text(encoding="utf-8"))
        pkg_name = table.get("package", {}).get("name")
        if isinstance(pkg_name, str) and pkg_name:
            workspace_names.add(pkg_name)
            member_entries.append((member_rel, pkg_name, table))

    for member_rel, pkg_name, table in member_entries:
        deps: set[str] = set()
        for section in ("dependencies", "dev-dependencies", "build-dependencies"):
            dep_map = table.get(section, {})
            if isinstance(dep_map, dict):
                deps.update(name for name in dep_map if name in workspace_names and name != pkg_name)
        target_map = table.get("target", {})
        if isinstance(target_map, dict):
            for cfg_table in target_map.values():
                if not isinstance(cfg_table, dict):
                    continue
                for section in ("dependencies", "dev-dependencies", "build-dependencies"):
                    dep_map = cfg_table.get(section, {})
                    if isinstance(dep_map, dict):
                        deps.update(name for name in dep_map if name in workspace_names and name != pkg_name)
        rank, boundary = CRATE_BOUNDARY_INFO.get(pkg_name, (-1, "workspace crate"))
        result[member_rel] = {
            "crate": pkg_name,
            "rank": rank,
            "allowedWorkspaceDeps": sorted(deps),
            "boundary": boundary,
        }

    pdf_wasm_dir = "plugins/core/app-pdf/wasm"
    if (root / pdf_wasm_dir / "Cargo.toml").is_file():
        rank, boundary = CRATE_BOUNDARY_INFO["stratomicon-pdf-toolkit"]
        result[pdf_wasm_dir] = {
            "crate": "stratomicon-pdf-toolkit",
            "rank": rank,
            "allowedWorkspaceDeps": [],
            "boundary": boundary,
        }
    return result


def parse_plugin_manifest_summary(manifest_path: pathlib.Path) -> dict[str, object]:
    """Extracts id, version, origin, required, and requires list from a plugin.nom manifest."""
    plugin_id = manifest_path.parent.name
    version = ""
    origin = "external"
    required = False
    requires: list[str] = []
    depth = 0
    in_plugin = False

    for raw_line in manifest_path.read_text(encoding="utf-8", errors="replace").splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("//"):
            continue
        code_part = stripped.split("//", 1)[0]
        opens = code_part.count("{")
        closes = code_part.count("}")
        if not in_plugin:
            if stripped.startswith("plugin ") and opens > 0:
                in_plugin = True
                depth = opens - closes
            continue
        if depth == 1:
            match = PLUGIN_FIELD_RE.match(code_part)
            if match is not None:
                key, value = match.group(1), match.group(2).strip()
                if key == "id":
                    plugin_id = value
                elif key == "version":
                    version = value
                elif key == "origin":
                    origin = value
                elif key == "required":
                    required = value.lower() == "true"
                elif key == "requires":
                    requires.extend(token for token in value.split() if token)
        depth += opens - closes
        if depth <= 0:
            break

    return {
        "pluginId": plugin_id,
        "version": version,
        "origin": origin,
        "required": required,
        "requires": sorted(set(requires)),
    }


def classify_path_ownership(
    root: pathlib.Path,
    rel_path: str,
    crate_meta_by_dir: dict[str, dict[str, object]],
    plugin_cache: dict[str, dict[str, object]],
) -> dict[str, object]:
    """Maps a workspace-relative path to its owning crate, frontend layer, plugin, or category."""
    if rel_path.startswith("plugins/core/app-pdf/wasm/"):
        meta = crate_meta_by_dir.get("plugins/core/app-pdf/wasm", {})
        return {
            "path": rel_path,
            "kind": "rust-crate",
            "owner": meta.get("crate", "stratomicon-pdf-toolkit"),
            "rank": meta.get("rank", 1),
            "allowedDeps": meta.get("allowedWorkspaceDeps", []),
            "boundary": meta.get("boundary", "standalone WASM crate"),
        }

    if rel_path.startswith("crates/"):
        parts = rel_path.split("/")
        if len(parts) >= 2:
            crate_dir = f"crates/{parts[1]}"
            meta = crate_meta_by_dir.get(crate_dir)
            if meta is not None:
                return {
                    "path": rel_path,
                    "kind": "rust-crate",
                    "owner": meta["crate"],
                    "rank": meta["rank"],
                    "allowedDeps": meta["allowedWorkspaceDeps"],
                    "boundary": meta["boundary"],
                }

    if rel_path.startswith("frontend/"):
        parts = rel_path.split("/")
        layer = "root" if len(parts) == 2 else parts[1]
        allowed = list(FRONTEND_LAYER_ALLOWED_DEPS.get(layer, ()))
        return {
            "path": rel_path,
            "kind": "frontend-layer",
            "owner": f"frontend/{layer}",
            "layer": layer,
            "allowedDeps": allowed,
        }

    if rel_path.startswith(("plugins/core/", "plugins/examples/")):
        parts = rel_path.split("/")
        if len(parts) >= 3:
            tier = parts[1]
            plugin_dir_rel = f"plugins/{tier}/{parts[2]}"
            if plugin_dir_rel not in plugin_cache:
                manifest = root / plugin_dir_rel / "plugin.nom"
                if manifest.is_file():
                    plugin_cache[plugin_dir_rel] = parse_plugin_manifest_summary(manifest)
                else:
                    plugin_cache[plugin_dir_rel] = {
                        "pluginId": parts[2],
                        "version": "",
                        "origin": tier,
                        "required": False,
                        "requires": [],
                    }
            info = plugin_cache[plugin_dir_rel]
            return {
                "path": rel_path,
                "kind": "plugin",
                "owner": info["pluginId"],
                "tier": tier,
                "required": info["required"],
                "requires": info["requires"],
            }

    if rel_path.startswith("types/frontend/"):
        return {"path": rel_path, "kind": "frontend-types", "owner": "types/frontend"}
    if rel_path.startswith("docs/contracts/"):
        return {"path": rel_path, "kind": "contract", "owner": rel_path}
    if rel_path.startswith("docs/specs/"):
        return {"path": rel_path, "kind": "spec", "owner": rel_path}
    if rel_path.startswith("docs/assets/"):
        return {"path": rel_path, "kind": "diagram", "owner": rel_path}
    if rel_path.startswith("docs/"):
        return {"path": rel_path, "kind": "doc", "owner": rel_path}
    if rel_path.startswith("sdk/"):
        return {"path": rel_path, "kind": "sdk", "owner": "sdk"}
    if rel_path.startswith("platforms/android/"):
        return {"path": rel_path, "kind": "platform", "owner": "platforms/android", "crate": "stratomicon-app"}
    if rel_path.startswith("tests/frontend/"):
        return {"path": rel_path, "kind": "frontend-test", "owner": "tests/frontend"}
    if rel_path.startswith("tests/scripts/"):
        return {"path": rel_path, "kind": "script-test", "owner": "tests/scripts"}
    if rel_path.startswith("scripts/"):
        return {"path": rel_path, "kind": "script", "owner": rel_path}
    return {"path": rel_path, "kind": "workspace", "owner": rel_path}


def compute_sync_commands(changed_paths: list[str]) -> list[str]:
    """Returns required contract/WASM sync commands triggered by `changed_paths`."""
    commands: list[str] = []

    def add(cmd: str) -> None:
        if cmd not in commands:
            commands.append(cmd)

    for rel_path in changed_paths:
        if rel_path in {"docs/contracts/api-contract.json", "docs/contracts/api-overview.md"}:
            add("python3 -B scripts/sync-api-overview.py --write")
        if (
            rel_path in {
                "docs/contracts/plugin-api-contract.json",
                "docs/contracts/plugin-api-overview.md",
                "sdk/types/stratomicon-plugin-sdk.d.ts",
            }
            or rel_path.startswith("types/frontend/")
        ):
            add("python3 -B scripts/sync-plugin-api.py --write")
        if rel_path.startswith("plugins/core/app-pdf/wasm/"):
            add("bash scripts/build-plugin-wasm.sh")
    return commands


def select_skill_references(root: pathlib.Path, changed_paths: list[str]) -> list[str]:
    """Routes changed paths to the 1-2 most relevant on-demand `.agents/skills/*/references/*.md` files."""
    candidates: list[str] = []

    def add(ref_rel: str) -> None:
        if ref_rel not in candidates and (root / ref_rel).is_file():
            candidates.append(ref_rel)

    rust_perf = ".agents/skills/rust-standards/references/performance-and-memory.md"
    rust_sec = ".agents/skills/rust-standards/references/security-and-testing.md"
    js_perf = ".agents/skills/javascript-standards/references/performance-and-testing.md"
    js_sec = ".agents/skills/javascript-standards/references/security-checklist.md"
    ipc_ref = ".agents/skills/stratomicon-dev-workflow/references/build-and-ipc-invariants.md"
    clip_ref = ".agents/skills/stratomicon-dev-workflow/references/clipboard-and-host-permissions.md"
    ui_ref = ".agents/skills/stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md"
    sandbox_ref = ".agents/skills/stratomicon-dev-workflow/references/plugin-sandbox-and-sdk-invariants.md"
    wt_ref = ".agents/skills/wt-merge/references/batch-merge.md"

    for rel_path in changed_paths:
        if rel_path.startswith(("crates/stratomicon-protocol/", "crates/stratomicon-server/")) or (
            rel_path.startswith("crates/stratomicon-app/src/commands/")
            or rel_path == "docs/contracts/api-contract.json"
        ):
            add(ipc_ref)
            add(rust_sec)
        elif rel_path.startswith("crates/stratomicon-app/src/system_fs/"):
            add(clip_ref)
            add(rust_sec)
        elif rel_path.startswith(("crates/", "plugins/core/app-pdf/wasm/")):
            add(rust_perf)
            add(rust_sec)
        elif rel_path.startswith(("frontend/plugin-host/", "sdk/", "plugins/examples/")) or (
            rel_path in {
                "docs/contracts/plugin-api-contract.json",
                "types/frontend/plugins_shell.d.ts",
            }
        ):
            add(sandbox_ref)
            add(js_sec)
        elif rel_path in {
            "frontend/shell/clipboard.js",
            "frontend/shell/data_transfer.js",
            "frontend/shell/file_routing.js",
            "frontend/shell/link_routing.js",
        }:
            add(clip_ref)
            add(js_sec)
        elif rel_path.startswith(("plugins/core/", "frontend/views/", "frontend/tiling/", "frontend/stratomicon-ui/", "frontend/declarative/")):
            add(ui_ref)
            add(js_perf)
        elif rel_path.startswith(("frontend/", "tests/frontend/", "types/frontend/")):
            add(js_perf)
            add(js_sec)
        elif rel_path.startswith("scripts/wt"):
            add(wt_ref)

    return candidates[:4]


def run_orient_paths(
    root: pathlib.Path,
    mode: str,
    changed_paths: list[str],
    since_ref: str | None,
    staged_only: bool,
    from_git: bool,
) -> dict[str, object]:
    """Computes full path orientation combining ownership, impact-scope commands, SVGs, syncs, and refs."""
    impact = load_impact_scope_module(root)
    crate_meta_by_dir = load_crate_metadata(root)
    plugin_cache: dict[str, dict[str, object]] = {}

    ownership = [
        classify_path_ownership(root, rel_path, crate_meta_by_dir, plugin_cache)
        for rel_path in changed_paths
    ]
    plan = impact.resolve_impact_plan(
        root=root,
        mode=mode,
        changed_paths=changed_paths,
        manual_crates=[],
        manual_frontends=[],
        manual_plugins=[],
        since_ref=since_ref,
        staged_only=staged_only,
        from_git=from_git,
    )
    commands = impact.format_inner_loop_commands(plan)
    sync_commands = compute_sync_commands(changed_paths)
    skill_references = select_skill_references(root, changed_paths)

    return {
        "mode": mode,
        "paths": changed_paths,
        "ownership": ownership,
        "commands": commands,
        "triggeredSvgs": plan.get("triggered_svgs", []),
        "syncCommands": sync_commands,
        "skillReferences": skill_references,
        "impact": {
            "rustCrates": plan["rust_crates"],
            "jsTestCount": len(plan["js_tests"]),
            "runTsc": plan["run_tsc"],
            "checkFullRules": plan["check_full_rules"],
            "scriptTests": plan["script_tests"],
        },
    }


def search_contracts(root: pathlib.Path, query: str) -> dict[str, object]:
    """Searches docs/contracts/api-contract.json and plugin-api-contract.json in <50ms."""
    api_path = root / "docs" / "contracts" / "api-contract.json"
    plugin_path = root / "docs" / "contracts" / "plugin-api-contract.json"
    needle = query.strip().lower()

    api_data = json.loads(api_path.read_text(encoding="utf-8")) if api_path.is_file() else {}
    plugin_data = json.loads(plugin_path.read_text(encoding="utf-8")) if plugin_path.is_file() else {}

    commands_out: list[dict[str, object]] = []
    aux_out: list[dict[str, object]] = []
    error_codes_out: list[str] = []
    rpc_out: list[str] = []
    perms_out: list[dict[str, object]] = []
    events_out: list[str] = []
    window_shell_out: list[str] = []
    ui_kit_out: list[str] = []
    context_out: list[str] = []

    raw_commands = api_data.get("commands", [])
    raw_aux = api_data.get("auxiliaryEndpoints", [])
    raw_errors = api_data.get("errorCodes", [])
    raw_rpc = plugin_data.get("bridgeRpcMethods", [])
    raw_perms = plugin_data.get("permissions", [])
    raw_events = plugin_data.get("hostEvents", [])
    raw_window_shell = plugin_data.get("windowShell", [])
    raw_ui_ns = plugin_data.get("uiKit", {}).get("namespaces", {})
    raw_ctx_ns = plugin_data.get("sandboxContext", {}).get("namespaces", {})

    if not needle:
        return {
            "query": "",
            "summary": {
                "apiCommands": len(raw_commands),
                "auxiliaryEndpoints": len(raw_aux),
                "errorCodes": len(raw_errors),
                "pluginBridgeRpcMethods": len(raw_rpc),
                "pluginPermissions": len(raw_perms),
                "pluginHostEvents": len(raw_events),
                "windowShellMethods": len(raw_window_shell),
            },
        }

    for cmd in raw_commands:
        transports = cmd.get("transports", {})
        http_info = transports.get("http", {})
        tauri_info = transports.get("tauri", {})
        mcp_info = transports.get("mcp", {})
        frontend_info = cmd.get("frontend", {})
        bridge_info = cmd.get("coreBridge", {})
        haystack = " ".join(
            str(item)
            for item in (
                cmd.get("id", ""),
                cmd.get("category", ""),
                cmd.get("requestType", ""),
                cmd.get("responseType", ""),
                cmd.get("securityBoundary", ""),
                frontend_info.get("method", ""),
                bridge_info.get("method", ""),
                tauri_info.get("command", ""),
                http_info.get("path", ""),
                mcp_info.get("toolName", ""),
                " ".join(cmd.get("errorCodes", [])),
            )
            if item
        ).lower()
        if needle in haystack:
            commands_out.append(
                {
                    "id": cmd.get("id"),
                    "category": cmd.get("category"),
                    "mutating": cmd.get("mutating"),
                    "occPolicy": cmd.get("occPolicy"),
                    "frontend": frontend_info.get("method"),
                    "tauri": tauri_info.get("command") if tauri_info.get("enabled") else None,
                    "http": (
                        f"{http_info.get('method')} {http_info.get('path')}"
                        if http_info.get("enabled")
                        else None
                    ),
                    "mcp": mcp_info.get("toolName") if mcp_info.get("enabled") else None,
                    "responseType": cmd.get("responseType"),
                }
            )

    for aux in raw_aux:
        haystack = " ".join(
            str(aux.get(key, ""))
            for key in ("id", "httpMethod", "httpPath", "tauriBinding", "frontendMethod", "description")
        ).lower()
        if needle in haystack:
            aux_out.append(
                {
                    "id": aux.get("id"),
                    "http": f"{aux.get('httpMethod')} {aux.get('httpPath')}",
                    "tauri": aux.get("tauriBinding"),
                    "frontend": aux.get("frontendMethod"),
                }
            )

    for entry in raw_errors:
        if isinstance(entry, str):
            if needle in entry.lower():
                error_codes_out.append(entry)
        elif isinstance(entry, dict):
            code = str(entry.get("code", ""))
            desc = str(entry.get("description", ""))
            if needle in code.lower() or needle in desc.lower():
                error_codes_out.append(f"{code}: {desc}" if desc else code)

    for method in raw_rpc:
        if needle in str(method).lower():
            rpc_out.append(str(method))

    for perm in raw_perms:
        name = str(perm.get("name", ""))
        desc = str(perm.get("description", ""))
        if needle in name.lower() or needle in desc.lower():
            perms_out.append(
                {
                    "name": name,
                    "hostPrivileged": bool(perm.get("hostPrivileged")),
                    "coreOnly": bool(perm.get("coreOnly")),
                    "description": desc,
                }
            )

    for event_topic in raw_events:
        if needle in str(event_topic).lower():
            events_out.append(str(event_topic))

    for method in raw_window_shell:
        if needle in str(method).lower():
            window_shell_out.append(str(method))

    for ns_name, symbols in sorted(raw_ui_ns.items()):
        for sym in symbols:
            full = f"context.ui.{ns_name}.{sym}"
            if needle in full.lower():
                ui_kit_out.append(full)

    for ns_name, members in sorted(raw_ctx_ns.items()):
        for member in members:
            full = f"context.{ns_name}.{member}"
            if needle in full.lower():
                context_out.append(full)

    return {
        "query": query,
        "commands": commands_out,
        "auxiliaryEndpoints": aux_out,
        "errorCodes": error_codes_out,
        "pluginRpcMethods": rpc_out,
        "pluginPermissions": perms_out,
        "pluginHostEvents": events_out,
        "windowShellMethods": window_shell_out,
        "uiKitSymbols": ui_kit_out,
        "sandboxContextMembers": context_out,
    }


def run_who_imports(root: pathlib.Path, target_raw: str) -> dict[str, object]:
    """Lists direct/transitive importers and affected frontend tests for one JS module."""
    target = normalize_rel_path(target_raw)
    impact = load_impact_scope_module(root)
    rev_deps, _fwd_deps, all_frontend_tests = impact.build_js_import_graph(root)

    direct_all = sorted(rev_deps.get(target, ()))
    direct_tests = [item for item in direct_all if item in all_frontend_tests]
    direct_non_tests = [item for item in direct_all if item not in all_frontend_tests]

    visited: set[str] = {target, *direct_all}
    queue: deque[str] = deque(direct_all)
    transitive_non_tests: set[str] = set()
    affected_tests: set[str] = set(direct_tests)

    while queue:
        current = queue.popleft()
        for importer in rev_deps.get(current, ()):
            if importer in visited:
                continue
            visited.add(importer)
            queue.append(importer)
            if importer in all_frontend_tests:
                affected_tests.add(importer)
            else:
                transitive_non_tests.add(importer)

    sorted_tests = sorted(affected_tests)
    test_command = ""
    if sorted_tests:
        quoted = " ".join(shlex.quote(item) for item in sorted_tests)
        test_command = f"timeout 60 node --test --test-force-exit --test-timeout=30000 {quoted}"

    return {
        "target": target,
        "exists": (root / target).is_file(),
        "directImporters": direct_non_tests,
        "directTestImporters": direct_tests,
        "transitiveImporters": sorted(transitive_non_tests),
        "affectedTests": sorted_tests,
        "testCommand": test_command,
    }


def emit_orient_text(data: dict[str, object]) -> None:
    """Prints crisp human/agent-readable orientation output."""
    paths = data["paths"]
    assert isinstance(paths, list)
    print(f"Agent orientation (mode={data['mode']}, paths={len(paths)}):")
    if not paths:
        print("  No changed paths detected.")
        return

    print("  Ownership:")
    for item in data["ownership"]:  # type: ignore[attr-defined]
        kind = item["kind"]
        owner = item["owner"]
        rel = item["path"]
        if kind == "rust-crate":
            deps = ", ".join(item["allowedDeps"]) or "none (std-only/leaf)"
            print(f"    - {rel} -> crate `{owner}` (rank {item['rank']}; workspace deps: {deps})")
        elif kind == "frontend-layer":
            deps = ", ".join(item["allowedDeps"]) or "none (leaf layer)"
            print(f"    - {rel} -> layer `{owner}` (allowed deps: {deps})")
        elif kind == "plugin":
            req = ", ".join(item["requires"]) or "none"
            req_flag = "required" if item["required"] else "optional"
            print(f"    - {rel} -> plugin `{owner}` ({item['tier']}, {req_flag}; requires: {req})")
        else:
            print(f"    - {rel} -> {kind} `{owner}`")

    svgs = data["triggeredSvgs"]
    if svgs:
        print(f"  Triggered SVGs ({len(svgs)}):")  # type: ignore[arg-type]
        for svg in svgs:  # type: ignore[attr-defined]
            print(f"    - {svg}")

    syncs = data["syncCommands"]
    if syncs:
        print("  Required sync commands:")
        for cmd in syncs:  # type: ignore[attr-defined]
            print(f"    - {cmd}")

    refs = data["skillReferences"]
    if refs:
        print("  Read on demand:")
        for ref in refs:  # type: ignore[attr-defined]
            print(f"    - {ref}")

    commands = data["commands"]
    if commands:
        print("  Fast TDD commands:")
        for cmd in commands:  # type: ignore[attr-defined]
            print(f"    {cmd}")


def emit_slice_text(slice_key: str, payload: dict[str, object]) -> None:
    """Prints one concise vertical-slice checklist."""
    print(f"Vertical slice [{slice_key}]: {payload['title']}")
    for step in payload["steps"]:  # type: ignore[attr-defined]
        print(f"  {step}")
    if payload["syncCommands"]:
        print("  Sync commands:")
        for cmd in payload["syncCommands"]:  # type: ignore[attr-defined]
            print(f"    - {cmd}")
    print(f"  Verify: {payload['verifyCommand']}")
    if payload["references"]:
        print(f"  References: {', '.join(payload['references'])}")  # type: ignore[arg-type]


def emit_contracts_text(result: dict[str, object]) -> None:
    """Prints compact contract lookup results."""
    query = str(result.get("query", ""))
    if not query:
        summary = result["summary"]
        assert isinstance(summary, dict)
        print("Contract summary (pass `--contracts <query>` to filter):")
        for key, value in summary.items():
            print(f"  {key}: {value}")
        return

    print(f"Contract matches for {query!r}:")
    total_hits = 0
    commands = result["commands"]
    if commands:
        total_hits += len(commands)  # type: ignore[arg-type]
        print(f"  Commands ({len(commands)}):")  # type: ignore[arg-type]
        for cmd in commands:  # type: ignore[attr-defined]
            transports = []
            if cmd["tauri"]:
                transports.append(f"tauri:{cmd['tauri']}")
            if cmd["http"]:
                transports.append(f"http:{cmd['http']}")
            if cmd["mcp"]:
                transports.append(f"mcp:{cmd['mcp']}")
            mode = "write" if cmd["mutating"] else "read"
            print(
                f"    - {cmd['id']} [{cmd['category']}, {mode}, occ={cmd['occPolicy']}] "
                f"fe={cmd['frontend']} -> {cmd['responseType']} ({', '.join(transports)})"
            )

    for label, key in (
        ("Auxiliary endpoints", "auxiliaryEndpoints"),
        ("Plugin permissions", "pluginPermissions"),
    ):
        items = result[key]
        if items:
            total_hits += len(items)  # type: ignore[arg-type]
            print(f"  {label} ({len(items)}):")  # type: ignore[arg-type]
            for item in items:  # type: ignore[attr-defined]
                if key == "auxiliaryEndpoints":
                    print(f"    - {item['id']}: {item['http']} (fe={item['frontend']}, tauri={item['tauri']})")
                else:
                    flags = []
                    if item["hostPrivileged"]:
                        flags.append("host-privileged")
                    if item["coreOnly"]:
                        flags.append("core-only")
                    flag_str = f" [{', '.join(flags)}]" if flags else ""
                    print(f"    - {item['name']}{flag_str}: {item['description']}")

    for label, key in (
        ("Plugin RPC methods", "pluginRpcMethods"),
        ("Plugin host events", "pluginHostEvents"),
        ("windowShell methods", "windowShellMethods"),
        ("context.ui symbols", "uiKitSymbols"),
        ("sandbox context", "sandboxContextMembers"),
        ("Error codes", "errorCodes"),
    ):
        items = result[key]
        if items:
            total_hits += len(items)  # type: ignore[arg-type]
            shown = ", ".join(str(item) for item in items[:20])  # type: ignore[index]
            extra = f" ... (+{len(items) - 20} more)" if len(items) > 20 else ""  # type: ignore[arg-type]
            print(f"  {label} ({len(items)}): {shown}{extra}")  # type: ignore[arg-type]

    if total_hits == 0:
        print("  No matching contract entries found.")


def emit_who_imports_text(result: dict[str, object]) -> None:
    """Prints direct/transitive importers and affected test command."""
    print(f"Importers of {result['target']} (exists={result['exists']}):")
    direct = result["directImporters"]
    direct_tests = result["directTestImporters"]
    transitive = result["transitiveImporters"]
    tests = result["affectedTests"]
    assert isinstance(direct, list)
    assert isinstance(direct_tests, list)
    assert isinstance(transitive, list)
    assert isinstance(tests, list)

    print(f"  direct-src ({len(direct)}): {', '.join(direct) if direct else 'none'}")
    if direct_tests:
        print(f"  direct-tests ({len(direct_tests)}): {', '.join(direct_tests)}")
    if transitive:
        shown = ", ".join(transitive[:15])
        extra = f", ... (+{len(transitive) - 15} more)" if len(transitive) > 15 else ""
        print(f"  transitive-src ({len(transitive)}): {shown}{extra}")
    print(f"  affected-tests ({len(tests)}): {', '.join(tests[:12]) if tests else 'none'}"
          + (f", ... (+{len(tests) - 12} more)" if len(tests) > 12 else ""))
    if result["testCommand"]:
        print(f"  command: {result['testCommand']}")


def build_arg_parser() -> argparse.ArgumentParser:
    """Builds CLI argument parser for scripts/agent-orient.py."""
    parser = argparse.ArgumentParser(
        description="Fast repository orientation, vertical-slice checklists, contract search, and JS import lookup."
    )
    parser.add_argument("--root", default=str(DEFAULT_ROOT), help="Repository root directory.")
    parser.add_argument("--json", action="store_true", help="Emit structured JSON output.")
    parser.add_argument(
        "--mode",
        choices=("task", "merge"),
        default="task",
        help="Verification depth mode for impact-scope command generation (default: task).",
    )
    parser.add_argument("--paths", nargs="+", default=None, help="Explicit workspace-relative paths to orient.")
    parser.add_argument("--changed", action="store_true", help="Orient against current Git working-tree changes.")
    parser.add_argument("--since", default=None, help="Include committed changes in <ref>...HEAD.")
    parser.add_argument("--staged", action="store_true", help="Inspect only staged Git changes.")
    parser.add_argument(
        "--slice",
        choices=tuple(sorted(SLICE_CHECKLISTS.keys())),
        default=None,
        help="Print a concise vertical-slice edit checklist.",
    )
    parser.add_argument(
        "--contracts",
        nargs="?",
        const="",
        default=None,
        metavar="QUERY",
        help="Search docs/contracts/{api-contract,plugin-api-contract}.json (omit query for summary).",
    )
    parser.add_argument(
        "--who-imports",
        default=None,
        metavar="JS_FILE",
        help="List direct and transitive JS/test importers of a frontend/plugin module.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    """Entry point for scripts/agent-orient.py."""
    configure_utf8_stdio()
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    root = pathlib.Path(args.root).resolve()

    if args.slice is not None:
        payload = {"slice": args.slice, **SLICE_CHECKLISTS[args.slice]}
        if args.json:
            print(json.dumps(payload, indent=2, sort_keys=True))
        else:
            emit_slice_text(args.slice, SLICE_CHECKLISTS[args.slice])
        return 0

    if args.contracts is not None:
        result = search_contracts(root, args.contracts)
        if args.json:
            print(json.dumps(result, indent=2, sort_keys=True))
        else:
            emit_contracts_text(result)
        return 0

    if args.who_imports is not None:
        result = run_who_imports(root, args.who_imports)
        if args.json:
            print(json.dumps(result, indent=2, sort_keys=True))
        else:
            emit_who_imports_text(result)
        return 0

    from_git = False
    if args.paths is not None:
        changed_paths = sorted(
            {normalize_rel_path(item) for item in args.paths if normalize_rel_path(item)}
        )
    else:
        from_git = True
        impact = load_impact_scope_module(root)
        try:
            changed_paths = impact.collect_git_changed_paths(root, args.since, args.staged)
        except (ValueError, RuntimeError) as error:
            print(str(error), file=sys.stderr)
            return 2

    data = run_orient_paths(
        root=root,
        mode=args.mode,
        changed_paths=changed_paths,
        since_ref=args.since,
        staged_only=args.staged,
        from_git=from_git,
    )
    if args.json:
        print(json.dumps(data, indent=2, sort_keys=True))
    else:
        emit_orient_text(data)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
