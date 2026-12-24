# Stratomicon Specification and Documentation Governance

**Category:** Internal Architecture (Flexible)

This document defines the three-tier stability model for all specifications, architecture documents, guides, decision records, and diagrams under `docs/`. Every document under `docs/` belongs to exactly one stability category.

## 1. Stability Categories

| Category | Stability Requirement | Typical Documents | Change and Refactoring Rule |
| :--- | :--- | :--- | :--- |
| **Category 1: Public Standards** | Very high (strictly normative) | `NOM Base` (`nom-base-spec-*`), `NOM Sync` (`nom-sync-spec-*`) | Locked data format and synchronization contracts. No silent edits. Changes require explicit `-draft` versioning, full backward-compatibility and migration review, and explicit user finalization. |
| **Category 2: Extension Contracts** | High (contractually versioned) | `STRAT-RULESET`, `STRAT-DOC`, `STRAT-CONFIG`, `STRAT-PLUGIN`, `STRAT-SERVER-MCP`, `STRAT-UI-KIT`, `docs/contracts/api-contract.json` | Stable external interfaces for plugins, AI agents, persisted configuration, transport surfaces, and extensions. Changes require explicit `-draft` versioning, updated contract tests, and explicit migration notes. |
| **Category 3: Internal Architecture** | Flexible (living documentation) | App Shell UI layout, visual design tokens, internal editor workflows, cache and index strategies, internal core service structure, logging internals, `docs/architecture.md`, `docs/codebase-map.md`, guides, ADRs | Descriptive living documentation rather than a rigid normative lock. May and should be updated directly alongside code refactors without a formal spec lifecycle. |

## 2. Non-Negotiable Architectural Guardrails

Relaxing mechanical code metrics and separating internal architecture from normative external contracts does not weaken Stratomicon's foundational invariants:

- **`.nom` single source of truth:** Plain-text `.nom` files remain the sole authoritative data store; `SQLite` remains a disposable, locally rebuildable index cache.
- **Modular monolith separation:** Syntax (`stratomicon-library` / `NOM Base`), declarative semantics (`stratomicon-ruleset`), passive entity-blind application core (`stratomicon-core` behind `CoreApi`), wire contracts (`stratomicon-protocol`), and user interface (`frontend/`, `stratomicon-app`) stay strictly separated along the unidirectional crate DAG.
- **Shared application core:** GUI (`stratomicon-app`, vanilla JS, Web Components) and MCP/HTTP (`stratomicon-server`) operate over the same `CoreApi` and `CoreBridge` core.
- **External dependency discipline:** Keeping the dependency footprint small remains a core principle, balanced pragmatically against reliability and maintenance cost for complex, standardized, or security-sensitive components. Adding any new external crate, frontend package, or vendored asset requires explicit user confirmation and a brief written rationale covering risk, maintainability, and the custom-implementation alternative.

## 3. Interaction with `P-SPEC-DRAFT` and Repository Checks

- **Category 1 and Category 2 (`docs/specs/`):** Finalized files (`<nom|strat>-<topic>-spec-<X.Y.Z>.md`) are immutable. All edits happen in `-draft` versions (`<family>-<next-X.Y.Z>-draft.md`), require `/verify-spec` before finalization, and retain at most one finalized file per spec family.
- **Category 3 (`docs/specs/` and other `docs/` files):** Category 3 documents housed under `docs/specs/` carry a `**Category:** Internal Architecture (Flexible)` header note so contributors and agents do not treat them as rigid refactoring blockers. They may be updated directly in step with code changes without running `/verify-spec`, while preserving valid `docs/specs/` filename and `**Version:**` / `**Status:**` header metadata checked by `scripts/check-rules.py`. External plugin manifest and API boundaries referenced by Category 3 UI or core docs remain governed by their Category 2 contracts (`strat-plugin-spec-*`, `strat-ui-kit-spec-*`, `strat-server-mcp-spec-*`).

## 4. Complete `docs/` Classification Matrix

Every tracked document under `docs/` is assigned to exactly one stability category below. Update this table whenever a document under `docs/` is added, removed, or reclassified.

| Document | Category | Scope and Role |
| :--- | :--- | :--- |
| [`docs/specs/nom-base-spec-1.0.0.md`](specs/nom-base-spec-1.0.0.md) | Category 1: Public Standard | Universal Layer 1 `.nom` plain-text format, AST, Base62 IDs, addressing, resource bounds, and canonical serialization. |
| [`docs/specs/nom-sync-spec-1.0.0.md`](specs/nom-sync-spec-1.0.0.md) | Category 1: Public Standard | Deterministic rule-blind `NOM 1.0.0` revision advancement, tombstones, and six-step reconciliation. |
| [`docs/specs/strat-ruleset-spec-0.5.0.md`](specs/strat-ruleset-spec-0.5.0.md) | Category 2: Extension Contract | Declarative `STRAT-RULESET 0.5.0` Layer 2 schema meta-language, 13 primitives, compilation, validation, and introspection. |
| [`docs/specs/strat-document-spec-0.1.0.md`](specs/strat-document-spec-0.1.0.md) | Category 2: Extension Contract | Baseline `STRAT-DOC 0.1.0` `document` and `template` entities, core blocks, template instantiation, and `NOM-ADDR-001` links. |
| [`docs/specs/strat-document-spec-0.2.0-draft.md`](specs/strat-document-spec-0.2.0-draft.md) | Category 2: Extension Contract | Working draft extending `STRAT-DOC` with the verbatim `code` block while preserving `0.1.0` compatibility. |
| [`docs/specs/strat-config-spec-0.8.0.md`](specs/strat-config-spec-0.8.0.md) | Category 2: Extension Contract | Baseline `STRAT-CONFIG 0.8.0` three-tier `config.nom` persisted schema and plugin `config_section` / `config:*` contract. |
| [`docs/specs/strat-config-spec-0.9.0-draft.md`](specs/strat-config-spec-0.9.0-draft.md) | Category 2: Extension Contract | Working draft extending `STRAT-CONFIG` with per-vault `vault_local` `app.restore_workspace_state` and `app.window_header_mode`. |
| [`docs/specs/strat-plugin-spec-0.3.0.md`](specs/strat-plugin-spec-0.3.0.md) | Category 2: Extension Contract | Baseline `STRAT-PLUGIN 0.3.0` `plugin.nom` manifest, `.nomp` packaging, permissions, handler routing, and WASM ABI v1. |
| [`docs/specs/strat-plugin-spec-0.4.0-draft.md`](specs/strat-plugin-spec-0.4.0-draft.md) | Category 2: Extension Contract | Working draft advancing `STRAT-PLUGIN` to `plugin_spec 0.4.0` (4 Tile Shell regions, `window_mode`, `capabilities`, `<iframe sandbox="allow-scripts">` + `plugin-bridge/1` `windowShell.*` + `context.ui`), WASM ABI v2, desktop host permissions, and `vendor/` governance. |
| [`docs/specs/strat-server-mcp-spec-0.2.0.md`](specs/strat-server-mcp-spec-0.2.0.md) | Category 2: Extension Contract | Baseline `stratomicon-server` HTTP/SSE `/api/*` DTO routes and stateless MCP `2026-07-28` JSON-RPC 2.0 contract. |
| [`docs/specs/strat-server-mcp-spec-0.3.0-draft.md`](specs/strat-server-mcp-spec-0.3.0-draft.md) | Category 2: Extension Contract | Working draft extending `stratomicon-server` HTTP and MCP contracts with per-vault workspace-state routes, optimistic concurrency control (`expectedRevision`), and machine-readable API contract parity. |
| [`docs/contracts/api-contract.json`](contracts/api-contract.json) | Category 2: Extension Contract | Authoritative machine-readable API contract for public commands, DTO references, OCC policies, wire error codes, and explicit opt-in transport exposure (`tauri`, `http`, `mcp`). |
| [`docs/specs/strat-ui-kit-spec-0.1.0-draft.md`](specs/strat-ui-kit-spec-0.1.0-draft.md) | Category 2: Extension Contract | Working draft for the plugin-facing frozen `context.ui` (`stratomicon-ui` v`1.0.0`) runtime library contract. |
| [`docs/specs/strat-core-state-events-spec-0.1.0.md`](specs/strat-core-state-events-spec-0.1.0.md) | Category 3: Internal Architecture | Historical baseline describing internal `CoreApi` single-vault state, teardown, and reactive event bus mechanics. |
| [`docs/specs/strat-core-state-events-spec-0.2.0-draft.md`](specs/strat-core-state-events-spec-0.2.0-draft.md) | Category 3: Internal Architecture | Living internal architecture for `CoreApi` state, `CoreBridge` execution, `SQLite` v5 index caching, and event delivery. |
| [`docs/specs/strat-logging-spec-0.1.0.md`](specs/strat-logging-spec-0.1.0.md) | Category 3: Internal Architecture | Historical baseline describing internal `stratomicon-core` diagnostic logging and the Core `app-log` viewer. |
| [`docs/specs/strat-logging-spec-0.2.0-draft.md`](specs/strat-logging-spec-0.2.0-draft.md) | Category 3: Internal Architecture | Living internal architecture for `stratomicon-core` logging buffers, redaction, daily retention, and `app-log`. |
| [`docs/specs/strat-ui-framework-spec-0.1.0.md`](specs/strat-ui-framework-spec-0.1.0.md) | Category 3: Internal Architecture | Historical baseline describing the seven-region App Shell layout, chrome, and Core `app-base` / `app-log` wiring. |
| [`docs/specs/strat-ui-framework-spec-0.2.0-draft.md`](specs/strat-ui-framework-spec-0.2.0-draft.md) | Category 3: Internal Architecture | Living internal architecture for the 3-region Fractal Tile App Shell, flat zero-reparent BSP projection, per-window mini-shell, 100%-plugin `app-base`/`app-log`, and `version: 2` session state. |
| [`docs/specs/strat-ui-design-spec-0.1.0-draft.md`](specs/strat-ui-design-spec-0.1.0-draft.md) | Category 3: Internal Architecture | Living visual design language for App Shell CSS tokens, surface planes, typography, spacing, container-query thresholds, and block card chrome. |
| [`docs/architecture.md`](architecture.md) | Category 3: Internal Architecture | High-level project vision, architectural guardrails, workspace crate boundaries, and baseline index. |
| [`docs/codebase-map.md`](codebase-map.md) | Category 3: Internal Architecture | Quick-orientation index for docs, crates, modules, scripts, and vertical-slice checklists. |
| [`docs/contracts/api-overview.md`](contracts/api-overview.md) | Category 3: Internal Architecture | Deterministic generated Markdown command overview derived from `docs/contracts/api-contract.json` (`scripts/sync-api-overview.py`). |
| [`docs/spec-governance.md`](spec-governance.md) | Category 3: Internal Architecture | This file: three-tier specification and documentation governance policy and classification index. |
| [`docs/guides/tile-shell-architecture.md`](guides/tile-shell-architecture.md) | Category 3: Internal Architecture | Non-expert visual walkthrough of the 3-region Fractal Tile Shell, BSP flat DOM projection, single/multi-window modes, responsive drawers, and plugin isolation. |
| [`docs/guides/plugins.md`](guides/plugins.md) | Category 3: Internal Architecture | Non-normative walkthrough for Tile Shell plugin authoring, isolation walls, single vs multi-window lifecycle, `.nomp` packaging, and reference plugins. |
| [`docs/guides/ui-kit.md`](guides/ui-kit.md) | Category 3: Internal Architecture | Non-normative developer recipes for building and extending Core and sandboxed external Tile Window UIs with `context.ui`. |
| [`docs/decisions/0001-plugin-tiers-and-vendored-assets.md`](decisions/0001-plugin-tiers-and-vendored-assets.md) | Category 3: Internal Architecture | Architecture Decision Record for three-tier plugin ownership, directive prefixes, isolated runtimes, and `vendor/`. |
| [`docs/decisions/0002-fractal-tile-shell-and-plugin-window-isolation.md`](decisions/0002-fractal-tile-shell-and-plugin-window-isolation.md) | Category 3: Internal Architecture | Architecture Decision Record for replacing the seven-region shell with the Fractal Tile Window Shell, pure plugin `app-base`, and isolated plugin abstractions. |
| [`docs/assets/app-shell-layout.svg`](assets/app-shell-layout.svg) | Category 3: Internal Architecture | Visual map of the 3-region Fractal Tile App Shell, per-window mini-shell, and mobile `< 640px` adaptation. |
| [`docs/assets/plugin-isolation-architecture.svg`](assets/plugin-isolation-architecture.svg) | Category 3: Internal Architecture | Layered visual diagram of the 4 plugin execution realms, isolation walls, uniform abstractions/libraries, and protected Host Core. |
| [`docs/assets/bsp-flat-dom-projection.svg`](assets/bsp-flat-dom-projection.svg) | Category 3: Internal Architecture | Visual diagram explaining how the logical BSP tree projects onto flat DOM windows so sandboxed iframes never reload. |
