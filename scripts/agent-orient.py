#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Stefan Stark

"""Fast stdlib-only orientation, symbol-outline, test-mapping, slice-checklist, contract-search, and import-graph tool for agents.

Provides low-latency (<150ms) repository orientation without reading large architecture maps:
- --paths / --changed / --since [--brief]: ownership boundaries (auto-grouped when >15 paths),
  inner-loop TDD commands, triggered SVGs, required contract/WASM sync commands, and skill refs.
- --symbols <file...>: public symbol outline (<line>: <signature>) for .rs and .js/.mjs files.
- --tests <path...>: exact mapped Rust/Frontend/Script test files and test commands (zero prose).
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
AUTO_GROUP_OWNERSHIP_THRESHOLD = 15
BRIEF_GROUP_SAMPLE_LIMIT = 4
DEFAULT_GROUP_SAMPLE_LIMIT = 5
MAX_SYMBOL_SIGNATURE_LEN = 180
GROUP_BY_KIND_OWNERS = frozenset({"contract", "spec", "diagram", "doc", "script", "workspace"})

RUST_PUB_DECL_RE = re.compile(
    r"^\s*(pub(?:\s*\(\s*(?:crate|super|self|in\s+[^)]+)\s*\))?)\s+"
    r"(?:(?:default|async|const|unsafe)\s+)*"
    r"(?:extern\s+(?:\"[^\"]*\"\s+)?)?"
    r"(fn|struct|enum|trait|const|static|type|mod)\s+"
    r"([A-Za-z_][A-Za-z0-9_]*)\b"
)
RUST_IMPL_RE = re.compile(r"^\s*(?:unsafe\s+)?impl(?:\s*<|\s+)")
JS_EXPORT_FN_RE = re.compile(
    r"^\s*export\s+(?:default\s+)?(?:async\s+)?function\s*(\*)?\s*([A-Za-z_$][A-Za-z0-9_$]*)?\s*\("
)
JS_EXPORT_CLASS_RE = re.compile(
    r"^\s*export\s+(?:default\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)?"
)
JS_EXPORT_VAR_RE = re.compile(
    r"^\s*export\s+(const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*|\{[^}]*\}|\[[^\]]*\])"
)
JS_EXPORT_BRACE_RE = re.compile(r"^\s*export\s*\{")
JS_EXPORT_DEFAULT_RE = re.compile(r"^\s*export\s+default\b")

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
            "3. Add UI control with Synced/Local scope badge under the 3-group Settings nav (General / Core plugins / Plugin options in frontend/views/settings_nav.js) across frontend/views/{settings,vault_storage_settings,actions_overview,file_handling,vault_exclusions,vault_watcher_settings}.js or plugin *_settings_view.js using context.ui.components and universal `.skit-toggle` bubble switches (`role=\"switch\"`, enhanced via frontend/views/switch_helpers.js; zero raw boolean checkboxes outside .nom task checklists).",
            "4. Add unit/integration tests covering validation, scope isolation, `role=\"switch\"` / `aria-checked` accessibility, and live updates (and vault_shared sync if synced).",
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


def shorten_path_for_group(rel_path: str, kind: str, owner: str, tier: str = "") -> str:
    """Shortens a workspace-relative path relative to its grouped owner prefix."""
    prefixes: list[str] = []
    if kind == "rust-crate":
        if owner == "stratomicon-pdf-toolkit":
            prefixes.append("plugins/core/app-pdf/wasm/")
        else:
            prefixes.append(f"crates/{owner}/")
    elif kind == "frontend-layer":
        prefixes.append("frontend/" if owner == "frontend/root" else f"{owner}/")
    elif kind == "plugin" and tier:
        prefixes.append(f"plugins/{tier}/{owner}/")
    elif kind in {"frontend-types", "frontend-test", "script-test", "sdk", "platform"}:
        prefixes.append(f"{owner}/")
    elif kind in {"contract", "spec", "diagram", "doc"}:
        prefixes.append("docs/")
    elif kind == "script":
        prefixes.append("scripts/")

    for prefix in prefixes:
        if rel_path.startswith(prefix) and len(rel_path) > len(prefix):
            return rel_path[len(prefix) :]
    return rel_path


def group_ownership_entries(ownership: list[dict[str, object]]) -> list[dict[str, object]]:
    """Groups per-path ownership entries by logical owner preserving deterministic order."""
    grouped: dict[tuple[str, str], dict[str, object]] = {}
    ordered_keys: list[tuple[str, str]] = []

    for item in ownership:
        kind = str(item["kind"])
        owner = kind if kind in GROUP_BY_KIND_OWNERS else str(item["owner"])
        key = (kind, owner)
        if key not in grouped:
            ordered_keys.append(key)
            entry: dict[str, object] = {
                "kind": kind,
                "owner": owner,
                "paths": [],
                "shortPaths": [],
            }
            for meta_key in ("rank", "allowedDeps", "tier", "required", "requires"):
                if meta_key in item:
                    entry[meta_key] = item[meta_key]
            grouped[key] = entry
        group = grouped[key]
        rel = str(item["path"])
        tier = str(group.get("tier", ""))
        group["paths"].append(rel)  # type: ignore[union-attr]
        group["shortPaths"].append(shorten_path_for_group(rel, kind, owner, tier))  # type: ignore[union-attr]

    result: list[dict[str, object]] = []
    for key in ordered_keys:
        group = grouped[key]
        group["count"] = len(group["paths"])  # type: ignore[arg-type]
        result.append(group)
    return result


def build_brief_orient_payload(data: dict[str, object]) -> dict[str, object]:
    """Builds compact JSON payload for `--brief --json` orientation."""
    ownership = data["ownership"]
    assert isinstance(ownership, list)
    groups = group_ownership_entries(ownership)
    compact_groups: list[dict[str, object]] = []
    for grp in groups:
        short_paths = grp["shortPaths"]
        assert isinstance(short_paths, list)
        entry: dict[str, object] = {
            "count": grp["count"],
            "kind": grp["kind"],
            "owner": grp["owner"],
            "samplePaths": short_paths[:BRIEF_GROUP_SAMPLE_LIMIT],
        }
        if grp["kind"] == "plugin" and grp.get("requires"):
            entry["requires"] = grp["requires"]
        compact_groups.append(entry)

    paths = data["paths"]
    assert isinstance(paths, list)
    return {
        "brief": True,
        "mode": data["mode"],
        "pathCount": len(paths),
        "ownershipGroups": compact_groups,
        "triggeredSvgs": data["triggeredSvgs"],
        "syncCommands": data["syncCommands"],
        "skillReferences": data["skillReferences"],
        "commands": data["commands"],
        "impact": data["impact"],
    }


def _strip_rust_comments_and_strings(text: str) -> list[str]:
    """Strips Rust comments and raw/string literal contents while preserving exact line numbers."""
    out: list[str] = []
    n = len(text)
    i = 0
    block_depth = 0

    while i < n:
        ch = text[i]
        if block_depth > 0:
            if ch == "/" and i + 1 < n and text[i + 1] == "*":
                block_depth += 1
                out.append("  ")
                i += 2
            elif ch == "*" and i + 1 < n and text[i + 1] == "/":
                block_depth -= 1
                out.append("  ")
                i += 2
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" ")
                i += 1
            continue

        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
            continue

        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            block_depth = 1
            out.append("  ")
            i += 2
            continue

        # Raw string literal: r"...", r#"..."#, br#"..."#, cr#"..."#
        if ch == "r" and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_") or (
            text[i - 1] in ("b", "c") and (i == 1 or not (text[i - 2].isalnum() or text[i - 2] == "_"))
        )):
            j = i + 1
            while j < n and text[j] == "#":
                j += 1
            if j < n and text[j] == '"':
                hashes = j - (i + 1)
                closing = '"' + ("#" * hashes)
                out.append('"')
                j += 1
                while j < n:
                    if text.startswith(closing, j):
                        out.append('"')
                        j += len(closing)
                        break
                    if text[j] == "\n":
                        out.append("\n")
                    j += 1
                i = j
                continue

        if ch == '"':
            start_q = i
            i += 1
            has_newline = False
            while i < n:
                cur = text[i]
                if cur == "\\" and i + 1 < n:
                    if text[i + 1] == "\n":
                        has_newline = True
                    i += 2
                    continue
                if cur == '"':
                    i += 1
                    break
                if cur == "\n":
                    has_newline = True
                i += 1
            if not has_newline:
                out.append(text[start_q:i])
            else:
                out.append('"' + ("\n" * text[start_q:i].count("\n")) + '"')
            continue

        if ch == "'":
            # Distinguish char literals ('a', '\n', '\x7f', '\u{1f}') from lifetimes ('a).
            if i + 2 < n and text[i + 1] != "\\" and text[i + 1] != "'" and text[i + 2] == "'":
                out.append("' '")
                i += 3
                continue
            if i + 2 < n and text[i + 1] == "\\":
                end_quote = text.find("'", i + 2, min(n, i + 14))
                if end_quote != -1 and "\n" not in text[i : end_quote]:
                    out.append("' '")
                    i = end_quote + 1
                    continue

        out.append(ch)
        i += 1

    return "".join(out).splitlines()


def _strip_js_comments_and_strings(text: str) -> list[str]:
    """Strips JS comments and multiline template literal bodies while preserving exact line numbers."""
    out: list[str] = []
    n = len(text)
    i = 0
    in_block_comment = False
    in_template = False

    while i < n:
        ch = text[i]
        if in_block_comment:
            if ch == "*" and i + 1 < n and text[i + 1] == "/":
                in_block_comment = False
                out.append("  ")
                i += 2
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" ")
                i += 1
            continue

        if in_template:
            if ch == "\\" and i + 1 < n:
                if text[i + 1] == "\n":
                    out.append("\n")
                i += 2
                continue
            if ch == "`":
                in_template = False
                out.append("`")
                i += 1
                continue
            if ch == "\n":
                out.append("\n")
            i += 1
            continue

        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            # Avoid matching `://` inside unquoted or unusual tokens; line comments still safely strip rest of line.
            if i == 0 or text[i - 1] != "\\":
                i += 2
                while i < n and text[i] != "\n":
                    i += 1
                continue

        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            # Avoid mistaking regex char classes like `/[/*]/` or escaped `\/\*` for a block comment.
            if i == 0 or text[i - 1] not in ("[", "\\"):
                in_block_comment = True
                out.append("  ")
                i += 2
                continue

        if ch in ('"', "'"):
            quote = ch
            out.append(quote)
            i += 1
            while i < n:
                cur = text[i]
                if cur == "\n":
                    out.append("\n")
                    i += 1
                    break
                if cur == "\\" and i + 1 < n:
                    out.append(" ")
                    i += 2
                    continue
                if cur == quote:
                    out.append(quote)
                    i += 1
                    break
                out.append(cur)
                i += 1
            continue

        if ch == "`":
            in_template = True
            out.append("`")
            i += 1
            continue

        out.append(ch)
        i += 1

    return "".join(out).splitlines()


def _normalize_signature(raw: str) -> str:
    """Collapses whitespace, strips trailing `{`, and clamps signature length deterministically."""
    compact = re.sub(r"\s+", " ", raw).strip()
    compact = re.sub(r"\(\s+", "(", compact)
    compact = re.sub(r",\s*\)", ")", compact)
    compact = re.sub(r",\s*\}", " }", compact)
    compact = re.sub(r"\s+\)", ")", compact)
    if compact.endswith("{"):
        compact = compact[:-1].rstrip()
    if compact.endswith(",") and " where " in compact:
        compact = compact[:-1].rstrip()
    if len(compact) > MAX_SYMBOL_SIGNATURE_LEN:
        compact = compact[: MAX_SYMBOL_SIGNATURE_LEN - 3].rstrip() + "..."
    return compact


def _collect_until_terminator(
    lines: list[str],
    start_idx: int,
    max_lines: int,
    stop_chars: str,
    keep_terminator: bool = False,
) -> str:
    """Collects a declaration signature across up to `max_lines` until one of `stop_chars` at paren depth 0."""
    parts: list[str] = []
    paren_depth = 0
    end_idx = min(len(lines), start_idx + max_lines)

    for idx in range(start_idx, end_idx):
        line = lines[idx].strip()
        if not line:
            continue
        buf: list[str] = []
        found = False
        for ch in line:
            if ch == "(":
                paren_depth += 1
            elif ch == ")" and paren_depth > 0:
                paren_depth -= 1
            if paren_depth == 0 and ch in stop_chars:
                if keep_terminator:
                    buf.append(ch)
                found = True
                break
            buf.append(ch)
        segment = "".join(buf).strip()
        if segment:
            parts.append(segment)
        if found:
            break

    return _normalize_signature(" ".join(parts))


def extract_rust_symbols(text: str) -> list[dict[str, object]]:
    """Extracts public/crate/super declarations and impl headers from Rust source text."""
    lines = _strip_rust_comments_and_strings(text)
    symbols: list[dict[str, object]] = []

    for idx, line in enumerate(lines):
        pub_match = RUST_PUB_DECL_RE.match(line)
        if pub_match is not None:
            kind = pub_match.group(2)
            name = pub_match.group(3)
            if kind in {"const", "static", "type"}:
                if ";" in line:
                    raw_sig = line.split(";", 1)[0] + ";"
                    sig = _normalize_signature(raw_sig)
                elif "=" in line:
                    sig = _normalize_signature(line.split("=", 1)[0] + "= ...")
                else:
                    sig = _collect_until_terminator(lines, idx, 3, ";=", keep_terminator=False)
            elif kind == "mod":
                sig = _collect_until_terminator(lines, idx, 2, "{;", keep_terminator=False)
            else:
                sig = _collect_until_terminator(lines, idx, 8, "{;", keep_terminator=False)
            symbols.append({"kind": kind, "line": idx + 1, "name": name, "signature": sig})
            continue

        if RUST_IMPL_RE.match(line) is not None:
            sig = _collect_until_terminator(lines, idx, 6, "{", keep_terminator=False)
            target_part = sig.split(" where ", 1)[0].strip()
            symbols.append({"kind": "impl", "line": idx + 1, "name": target_part, "signature": sig})

    return symbols


def extract_js_symbols(text: str) -> list[dict[str, object]]:
    """Extracts exported functions, classes, variables, and export lists from JS/MJS source text."""
    lines = _strip_js_comments_and_strings(text)
    symbols: list[dict[str, object]] = []

    for idx, line in enumerate(lines):
        stripped = line.lstrip()
        if not stripped.startswith("export"):
            continue

        fn_match = JS_EXPORT_FN_RE.match(line)
        if fn_match is not None:
            name = fn_match.group(2) or "default"
            sig = _collect_until_terminator(lines, idx, 10, "{", keep_terminator=False)
            symbols.append({"kind": "function", "line": idx + 1, "name": name, "signature": sig})
            continue

        class_match = JS_EXPORT_CLASS_RE.match(line)
        if class_match is not None:
            name = class_match.group(1) or "default"
            sig = _collect_until_terminator(lines, idx, 4, "{", keep_terminator=False)
            symbols.append({"kind": "class", "line": idx + 1, "name": name, "signature": sig})
            continue

        var_match = JS_EXPORT_VAR_RE.match(line)
        if var_match is not None:
            kind = var_match.group(1)
            name = var_match.group(2)
            sig = _normalize_signature(stripped)
            symbols.append({"kind": kind, "line": idx + 1, "name": name, "signature": sig})
            continue

        if JS_EXPORT_BRACE_RE.match(line) is not None:
            parts: list[str] = []
            for cur_idx in range(idx, min(len(lines), idx + 15)):
                piece = lines[cur_idx].strip()
                if not piece:
                    continue
                parts.append(piece)
                if "}" in piece:
                    break
            sig = _normalize_signature(" ".join(parts))
            symbols.append({"kind": "export-list", "line": idx + 1, "name": "", "signature": sig})
            continue

        if JS_EXPORT_DEFAULT_RE.match(line) is not None:
            sig = _normalize_signature(stripped)
            symbols.append({"kind": "default", "line": idx + 1, "name": "default", "signature": sig})

    return symbols


def run_extract_symbols(root: pathlib.Path, raw_files: list[str]) -> dict[str, object]:
    """Extracts public symbol outlines for one or more `.rs` / `.js` / `.mjs` files."""
    files_out: list[dict[str, object]] = []
    seen: set[str] = set()

    for raw in raw_files:
        rel = normalize_rel_path(raw)
        if not rel or rel in seen:
            continue
        seen.add(rel)
        full_path = root / rel
        if not full_path.is_file():
            files_out.append(
                {
                    "path": rel,
                    "exists": False,
                    "supported": False,
                    "language": "",
                    "symbols": [],
                }
            )
            continue

        suffix = full_path.suffix.lower()
        if suffix == ".rs":
            text = full_path.read_text(encoding="utf-8", errors="replace")
            files_out.append(
                {
                    "path": rel,
                    "exists": True,
                    "supported": True,
                    "language": "rust",
                    "symbols": extract_rust_symbols(text),
                }
            )
        elif suffix in {".js", ".mjs"}:
            text = full_path.read_text(encoding="utf-8", errors="replace")
            files_out.append(
                {
                    "path": rel,
                    "exists": True,
                    "supported": True,
                    "language": "js",
                    "symbols": extract_js_symbols(text),
                }
            )
        else:
            files_out.append(
                {
                    "path": rel,
                    "exists": True,
                    "supported": False,
                    "language": suffix.lstrip("."),
                    "symbols": [],
                }
            )

    return {"files": files_out}


def run_resolve_tests(root: pathlib.Path, mode: str, raw_paths: list[str]) -> dict[str, object]:
    """Resolves exact mapped Rust/Frontend/Script test files and runnable test commands."""
    paths = sorted({normalize_rel_path(item) for item in raw_paths if normalize_rel_path(item)})
    impact = load_impact_scope_module(root)
    plan = impact.resolve_impact_plan(
        root=root,
        mode=mode,
        changed_paths=paths,
        manual_crates=[],
        manual_frontends=[],
        manual_plugins=[],
        since_ref=None,
        staged_only=False,
        from_git=False,
    )

    commands: list[str] = []
    rust_crates = list(plan["rust_crates"])
    rust_filters = plan["rust_test_filters"]
    filtered_crates = set(rust_filters.keys()) if isinstance(rust_filters, dict) else set()
    rust_test_files: set[str] = set()

    if isinstance(rust_filters, dict):
        for crate_name, mod_filters in sorted(rust_filters.items()):
            for mod_filter in mod_filters:
                commands.append(
                    f"cargo test -q -p {shlex.quote(crate_name)} --test integration {shlex.quote(mod_filter)}"
                )
                for candidate in (
                    f"crates/{crate_name}/tests/{mod_filter}.rs",
                    f"crates/{crate_name}/tests/integration/{mod_filter}.rs",
                ):
                    if (root / candidate).is_file():
                        rust_test_files.add(candidate)

    for rel_path in paths:
        if rel_path.startswith("crates/") and "/tests/" in rel_path and rel_path.endswith(".rs"):
            if (root / rel_path).is_file():
                rust_test_files.add(rel_path)

    unfiltered_crates = [crate for crate in rust_crates if crate not in filtered_crates]
    if unfiltered_crates:
        pkg_flags = " ".join(f"-p {shlex.quote(crate)}" for crate in unfiltered_crates)
        commands.append(f"cargo test -q {pkg_flags}")

    if plan["rust_wasm"]:
        commands.append("cargo test -q --manifest-path plugins/core/app-pdf/wasm/Cargo.toml")

    js_tests = list(plan["js_tests"])
    if js_tests:
        quoted_tests = " ".join(shlex.quote(item) for item in js_tests)
        commands.append(
            f"timeout 60 node --test --test-force-exit --test-timeout=30000 {quoted_tests}"
        )

    script_tests = list(plan["script_tests"])
    if script_tests:
        quoted_script_tests = " ".join(shlex.quote(item) for item in script_tests)
        commands.append(f"python3 -B -m unittest {quoted_script_tests}")

    test_files = sorted(rust_test_files | set(js_tests) | set(script_tests))
    return {
        "mode": mode,
        "paths": paths,
        "rustCrates": rust_crates,
        "rustTestFilters": rust_filters,
        "rustWasm": bool(plan["rust_wasm"]),
        "jsTests": js_tests,
        "scriptTests": script_tests,
        "testFiles": test_files,
        "commands": commands,
    }


def _format_grouped_ownership_line(group: dict[str, object], brief: bool, sample_limit: int) -> str:
    """Formats one grouped ownership bullet line."""
    kind = str(group["kind"])
    owner = str(group["owner"])
    count = int(group["count"])  # type: ignore[arg-type]
    count_label = "1 file" if count == 1 else f"{count} files"
    short_paths = list(group["shortPaths"])  # type: ignore[arg-type]
    shown = short_paths[:sample_limit]
    extra = f", ... (+{count - sample_limit} more)" if count > sample_limit else ""
    sample_str = ", ".join(shown) + extra

    if brief:
        if kind == "rust-crate":
            return f"    - crate {owner} ({count_label}): {sample_str}"
        if kind == "frontend-layer":
            return f"    - layer {owner} ({count_label}): {sample_str}"
        if kind == "plugin":
            requires = group.get("requires") or []
            req_part = f"; requires: {', '.join(requires)}" if requires else ""  # type: ignore[arg-type]
            return f"    - plugin {owner} ({count_label}{req_part}): {sample_str}"
        if kind in GROUP_BY_KIND_OWNERS or kind == owner:
            return f"    - {kind} ({count_label}): {sample_str}"
        return f"    - {kind} {owner} ({count_label}): {sample_str}"

    if kind == "rust-crate":
        deps = ", ".join(group.get("allowedDeps") or []) or "none (std-only/leaf)"  # type: ignore[arg-type]
        return f"    - crate `{owner}` ({count_label}; rank {group['rank']}; workspace deps: {deps}): {sample_str}"
    if kind == "frontend-layer":
        deps = ", ".join(group.get("allowedDeps") or []) or "none (leaf layer)"  # type: ignore[arg-type]
        return f"    - layer `{owner}` ({count_label}; allowed deps: {deps}): {sample_str}"
    if kind == "plugin":
        req = ", ".join(group.get("requires") or []) or "none"  # type: ignore[arg-type]
        req_flag = "required" if group.get("required") else "optional"
        return f"    - plugin `{owner}` ({count_label}; {group['tier']}, {req_flag}; requires: {req}): {sample_str}"
    if kind in GROUP_BY_KIND_OWNERS or kind == owner:
        return f"    - {kind} ({count_label}): {sample_str}"
    return f"    - {kind} `{owner}` ({count_label}): {sample_str}"


def emit_orient_text(data: dict[str, object], brief: bool = False) -> None:
    """Prints crisp human/agent-readable orientation output."""
    paths = data["paths"]
    assert isinstance(paths, list)
    header_suffix = " [brief]" if brief else ""
    print(f"Agent orientation{header_suffix} (mode={data['mode']}, paths={len(paths)}):")
    if not paths:
        print("  No changed paths detected.")
        return

    ownership = data["ownership"]
    assert isinstance(ownership, list)
    use_grouped = brief or len(paths) > AUTO_GROUP_OWNERSHIP_THRESHOLD

    print("  Ownership:")
    if use_grouped:
        sample_limit = BRIEF_GROUP_SAMPLE_LIMIT if brief else DEFAULT_GROUP_SAMPLE_LIMIT
        for group in group_ownership_entries(ownership):
            print(_format_grouped_ownership_line(group, brief=brief, sample_limit=sample_limit))
    else:
        for item in ownership:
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
        if brief:
            print(f"  SVGs ({len(svgs)}): {', '.join(svgs)}")  # type: ignore[arg-type]
        else:
            print(f"  Triggered SVGs ({len(svgs)}):")  # type: ignore[arg-type]
            for svg in svgs:  # type: ignore[attr-defined]
                print(f"    - {svg}")

    syncs = data["syncCommands"]
    if syncs:
        if brief:
            print(f"  Sync ({len(syncs)}): {' ; '.join(syncs)}")  # type: ignore[arg-type]
        else:
            print("  Required sync commands:")
            for cmd in syncs:  # type: ignore[attr-defined]
                print(f"    - {cmd}")

    refs = data["skillReferences"]
    if refs:
        if brief:
            print(f"  Refs ({len(refs)}): {', '.join(refs)}")  # type: ignore[arg-type]
        else:
            print("  Read on demand:")
            for ref in refs:  # type: ignore[attr-defined]
                print(f"    - {ref}")

    commands = data["commands"]
    if commands:
        print("  Fast TDD commands:")
        for cmd in commands:  # type: ignore[attr-defined]
            print(f"    {cmd}")


def emit_symbols_text(result: dict[str, object]) -> None:
    """Prints `<line>: <signature>` outlines for each inspected file."""
    files = result["files"]
    assert isinstance(files, list)
    for entry in files:
        rel = entry["path"]
        if not entry["exists"]:
            print(f"Symbols in {rel} (missing)")
            continue
        if not entry["supported"]:
            print(f"Symbols in {rel} (unsupported extension)")
            continue
        symbols = entry["symbols"]
        print(f"Symbols in {rel} ({len(symbols)}):")
        for sym in symbols:
            print(f"  {sym['line']}: {sym['signature']}")


def emit_tests_text(result: dict[str, object]) -> None:
    """Prints only mapped test files and test commands with zero extra prose."""
    test_files = result["testFiles"]
    commands = result["commands"]
    assert isinstance(test_files, list)
    assert isinstance(commands, list)
    if not test_files and not commands:
        print("none")
        return
    if test_files:
        print("files:")
        for test_file in test_files:
            print(f"  {test_file}")
    if commands:
        print("commands:")
        for cmd in commands:
            print(f"  {cmd}")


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
        "--brief",
        action="store_true",
        help="Emit compact grouped-by-owner ownership, SVG/sync/ref lists, and TDD commands.",
    )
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
        "--symbols",
        nargs="+",
        default=None,
        metavar="FILE",
        help="Extract public symbol outlines (<line>: <signature>) from .rs and .js/.mjs files.",
    )
    parser.add_argument(
        "--tests",
        nargs="+",
        default=None,
        metavar="PATH",
        help="Resolve and print only the mapped Rust/Frontend/Script test files and commands.",
    )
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

    if args.symbols is not None:
        result = run_extract_symbols(root, args.symbols)
        if args.json:
            print(json.dumps(result, indent=2, sort_keys=True))
        else:
            emit_symbols_text(result)
        return 0

    if args.tests is not None:
        result = run_resolve_tests(root, args.mode, args.tests)
        if args.json:
            print(json.dumps(result, indent=2, sort_keys=True))
        else:
            emit_tests_text(result)
        return 0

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
        payload = build_brief_orient_payload(data) if args.brief else data
        print(json.dumps(payload, indent=2, sort_keys=True))
    else:
        emit_orient_text(data, brief=args.brief)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
