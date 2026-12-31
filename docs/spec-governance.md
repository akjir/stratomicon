# Stratomicon Specification and Documentation Governance

**Category:** Internal Architecture (Flexible)

This document defines the three-tier stability model for all specifications, architecture docs, guides, ADRs, and SVG diagrams under `docs/`. Every tracked file under `docs/` belongs to exactly one stability category.

## 1. Stability Categories

| Category | Stability | Typical Documents | Change Rule |
| :--- | :--- | :--- | :--- |
| **Category 1: Public Standards** | Very high (normative) | `NOM Base`, `NOM Sync` | Locked standards (`>= 1.0.0`). Require explicit user confirmation, compatibility review, and commit-time minor bump (`scripts/bump-versions.py`). |
| **Category 2: Extension Contracts** | High (versioned) | `STRAT-{RULESET,DOC,CONFIG,PLUGIN,SERVER-MCP,UI-KIT}`, `docs/contracts/*.json` | Stable plugin, AI, config, and transport contracts (`>= 0.10.0`). Edit in place with contract tests and migration notes; commit-time minor bump. |
| **Category 3: Internal Architecture** | Flexible (living) | Shell UI, tokens, core services, logging, `architecture.md`, `codebase-map.md`, guides, ADRs, SVGs | Living docs updated directly with refactors without formal review. Category 3 `docs/specs/` files use the same `>= 0.10.0` commit-time minor bump. |

## 2. Non-Negotiable Architectural Guardrails

- **`.nom` single source of truth:** Plain-text `.nom` files are authoritative; `SQLite` (`INDEX_SCHEMA_VERSION = 9`) stays a disposable rebuildable cache.
- **Modular monolith separation:** Syntax (`stratomicon-library`), semantics (`stratomicon-ruleset`), passive entity-blind core (`stratomicon-core`), wire contracts (`stratomicon-protocol`), and UI (`frontend/`, `stratomicon-app`) follow the crate DAG.
- **Shared application core:** GUI (`stratomicon-app`, vanilla JS, Web Components) and MCP/HTTP (`stratomicon-server`) share one `CoreApi` and `CoreBridge`.
- **Dependency discipline:** Keep dependencies minimal; new external crates, frontend packages, or vendored assets require explicit user confirmation with written rationale.

## 3. Specification Versioning (`P-SPEC-VERSION`) and Checks

- **Stable filenames (`docs/specs/`):** Every spec uses `docs/specs/<nom|strat>-<topic>-spec.md` with zero `-draft` files/suffixes, exact SemVer `**Version:** X.Y.Z` `>= 0.10.0`, and non-draft `**Status:**`.
- **Commit-time bumps:** Edit specs in place without premature bumps on `wt/<slug>`. At `/commit` or `/wt-merge`, `scripts/bump-versions.py` bumps modified specs by `+1` minor and syncs [`docs/codebase-map.md`](codebase-map.md#12-crates-plugins-and-specs-version-matrix) Sec 1.2.
- **Automated parity:** `scripts/check-rules.py` enforces filenames, headers, `>= 0.10.0`, and 1:1 parity across `docs/specs/`, `docs/assets/*.svg`, `docs/codebase-map.md` Sec 1.1/1.2, and Sec 4 below.
- **Category 3 & SVGs:** Category 3 specs carry `**Category:** Internal Architecture (Flexible)`. SVGs map to update triggers in [`docs/codebase-map.md`](codebase-map.md#11-visual-architecture-diagrams-docsassetssvg-ownership-and-change-trigger-matrix).

## 4. Complete `docs/` Classification Matrix

Live spec versions reside in [`docs/codebase-map.md`](codebase-map.md#12-crates-plugins-and-specs-version-matrix) Section 1.2. Update this table whenever a file under `docs/` is added, removed, or reclassified.

| Document | Category | Scope and Role |
| :--- | :--- | :--- |
| [`docs/specs/nom-base-spec.md`](specs/nom-base-spec.md) | Category 1 | Universal Layer 1 `.nom` syntax, AST, Base62 IDs, addressing, bounds, and canonical serialization (`NOM 1.0.0`). |
| [`docs/specs/nom-sync-spec.md`](specs/nom-sync-spec.md) | Category 1 | Deterministic rule-blind `NOM 1.0.0` revision advancement, tombstones, and six-step reconciliation. |
| [`docs/specs/strat-ruleset-spec.md`](specs/strat-ruleset-spec.md) | Category 2 | Declarative `STRAT-RULESET` (`ruleset_spec 0.5.0`) schema compiler, 13 primitives, `::` namespaces, and validation. |
| [`docs/specs/strat-document-spec.md`](specs/strat-document-spec.md) | Category 2 | `STRAT-DOC` `document`/`template` entities, 7 core blocks, inline syntax, templates, forward links, and Optional Core parity. |
| [`docs/specs/strat-config-spec.md`](specs/strat-config-spec.md) | Category 2 | Five OS-native storage roots (`StorageLayout`) and domain-scoped Settings Store (`settings_spec 1.0.0`) across local `settings.json` and split synced `settings.nom` / `settings/plugins/<id>.nom` with zero cross-plugin access. |
| [`docs/specs/strat-plugin-spec.md`](specs/strat-plugin-spec.md) | Category 2 | `STRAT-PLUGIN` (`plugin_spec 0.5.0`) manifest, `.nomp`, capabilities, Tile slots, `plugin-bridge/1` RPC, WASM ABI v2, and `vendor/` rules. |
| [`docs/specs/strat-server-mcp-spec.md`](specs/strat-server-mcp-spec.md) | Category 2 | `stratomicon-server` HTTP/SSE `/api/*`, exclusions, OCC, and stateless MCP `2026-07-28` (live counts in [`api-overview.md`](contracts/api-overview.md)). |
| [`docs/contracts/api-contract.json`](contracts/api-contract.json) | Category 2 | Machine-readable SSOT for public commands, DTOs, OCC, wire error codes, and opt-in `tauri`/`http`/`mcp` exposure. |
| [`docs/contracts/plugin-api-contract.json`](contracts/plugin-api-contract.json) | Category 2 | Machine-readable external-plugin contract (`plugin_spec 0.5.0`, `stratomicon-ui 1.0.0`, `plugin-bridge/1`) for `sync-plugin-api.py` and Dev SDK. |
| [`docs/specs/strat-ui-kit-spec.md`](specs/strat-ui-kit-spec.md) | Category 2 | Frozen `context.ui` (`stratomicon-ui` v`1.0.0`, 7 namespaces, 25 builders, 30 Tier 2 tokens, reduced motion) runtime contract. |
| [`docs/specs/strat-core-state-events-spec.md`](specs/strat-core-state-events-spec.md) | Category 3 | Living architecture for `CoreApi` single-vault state, `CoreBridge` concurrency, `SQLite` v9 cache, and reactive events. |
| [`docs/specs/strat-logging-spec.md`](specs/strat-logging-spec.md) | Category 3 | Living architecture for `stratomicon-core` logging buffers, redaction, daily retention, instrumentation, and `app-log`. |
| [`docs/specs/strat-ui-framework-spec.md`](specs/strat-ui-framework-spec.md) | Category 3 | Living architecture for 3-region Tile App Shell, flat BSP projection, file/link routing, `WindowShell`, Core plugins, and session state. |
| [`docs/specs/strat-ui-design-spec.md`](specs/strat-ui-design-spec.md) | Category 3 | Living `STRAT-UI` visual language for CSS tokens, WCAG AA contrast, spacing, z-index tiers, card chrome, and kit adoption (`STRAT-UI-001`..`019`). |
| [`docs/architecture.md`](architecture.md) | Category 3 | High-level vision, guardrails, crate DAG, storage/sync/frontend architecture, spec index, and open boundaries. |
| [`docs/codebase-map.md`](codebase-map.md) | Category 3 | Orientation index for SVG triggers, crate/plugin/spec versions, vertical-slice checklists, modules, plugins, tests, and scripts. |
| [`docs/contracts/api-overview.md`](contracts/api-overview.md) | Category 3 | Generated command, HTTP route, and MCP tool overview derived from `docs/contracts/api-contract.json` (`scripts/sync-api-overview.py`). |
| [`docs/contracts/plugin-api-overview.md`](contracts/plugin-api-overview.md) | Category 3 | Generated external-plugin overview derived from `docs/contracts/plugin-api-contract.json` (`scripts/sync-plugin-api.py`). |
| [`docs/spec-governance.md`](spec-governance.md) | Category 3 | This file: three-tier governance policy and complete `docs/` classification matrix. |
| [`docs/guides/tile-shell-architecture.md`](guides/tile-shell-architecture.md) | Category 3 | Visual walkthrough of 3-region Tile Shell, flat BSP projection, window modes, responsive drawers, and plugin isolation. |
| [`docs/guides/plugins.md`](guides/plugins.md) | Category 3 | Non-normative guide for plugin authoring, isolation walls, window lifecycles, `.nomp` packaging, and bundled/example plugins. |
| [`docs/guides/plugin-capabilities-overview.md`](guides/plugin-capabilities-overview.md) | Category 3 | Overview of plugin capabilities and host delivery across Declarative, External iframe, WASM ABI v2, and Core runtimes. |
| [`docs/guides/shell-and-plugin-api-reference.md`](guides/shell-and-plugin-api-reference.md) | Category 3 | Function-by-function reference for `ShellPluginContext`, `context.shell`, `windowShell`, `context.ui`, scoped APIs, and `plugin-bridge/1`. |
| [`docs/guides/ui-kit.md`](guides/ui-kit.md) | Category 3 | Developer recipes for building Core and sandboxed external Tile Window UIs with `context.ui`. |
| [`docs/decisions/0001-plugin-tiers-and-vendored-assets.md`](decisions/0001-plugin-tiers-and-vendored-assets.md) | Category 3 | ADR for three-tier plugin ownership, directive prefixes, isolated runtimes, and `vendor/` asset governance. |
| [`docs/decisions/0002-tile-shell-and-plugin-window-isolation.md`](decisions/0002-tile-shell-and-plugin-window-isolation.md) | Category 3 | ADR for adopting the Tile Window Shell, pure Core plugins, and isolated plugin abstractions. |
| [`docs/decisions/0003-forward-link-workflow.md`](decisions/0003-forward-link-workflow.md) | Category 3 | ADR establishing canonical stub-entity creation for forward links and two-pass importers. |
| [`docs/decisions/0004-central-thumbnail-and-preview-system.md`](decisions/0004-central-thumbnail-and-preview-system.md) | Category 3 | ADR for OS-docked central thumbnails, WASM `thumbnail_provider`, Tier B previews, animation preservation, and strict errors. |
| [`docs/assets/workspace-crate-dag-and-transport.svg`](assets/workspace-crate-dag-and-transport.svg) | Category 3 | Diagram of 8-crate Rust DAG, `CoreBridge` concurrency, and Tauri IPC / HTTP SSE / MCP `2026-07-28` transports. |
| [`docs/assets/nom-data-model-and-layers.svg`](assets/nom-data-model-and-layers.svg) | Category 3 | Diagram of canonical `.nom` framing, Layer 1 vs Layer 2 split, disposable `SQLite` v9 cache, and Base62 interlinks. |
| [`docs/assets/mutation-pipeline-and-events.svg`](assets/mutation-pipeline-and-events.svg) | Category 3 | Diagram of 5-stage `MutationCoordinator`, OCC `sha256`, recovery ledger, `HistoryStore`, and `EventBus` fan-out. |
| [`docs/assets/storage-config-and-sync.svg`](assets/storage-config-and-sync.svg) | Category 3 | Diagram of synced vs local storage boundaries, 3-bucket Settings Store precedence, and WebDAV / `NOM Sync 1.0.0`. |
| [`docs/assets/app-shell-layout.svg`](assets/app-shell-layout.svg) | Category 3 | Diagram of 3-region Tile App Shell, per-window mini-shell, and `< 640px` mobile adaptation. |
| [`docs/assets/tile-interactions-and-window-modes.svg`](assets/tile-interactions-and-window-modes.svg) | Category 3 | Diagram of 6-zone drag-and-drop, root docking, `window_mode multi` vs `single`, and Shell entity/file/link routing. |
| [`docs/assets/bsp-flat-dom-projection.svg`](assets/bsp-flat-dom-projection.svg) | Category 3 | Diagram of logical BSP tree projection onto flat DOM windows so sandboxed iframes never reload. |
| [`docs/assets/window-mini-shell-and-ui-kit.svg`](assets/window-mini-shell-and-ui-kit.svg) | Category 3 | Diagram of `WindowShell`, Framed Card chrome, `STRAT-UI` tokens, 7 `context.ui` namespaces, and `UI_Z_INDEX` tiers. |
| [`docs/assets/plugin-isolation-architecture.svg`](assets/plugin-isolation-architecture.svg) | Category 3 | Diagram of 4 plugin execution realms, sandbox walls, frozen abstractions, and protected Host Core. |
| [`docs/assets/plugin-capabilities-and-delivery.svg`](assets/plugin-capabilities-and-delivery.svg) | Category 3 | Diagram of `plugin.nom` declarations, 4 host provisioning channels, 8 capability domains, and Core-only boundaries. |
| [`docs/assets/frontend-module-architecture.svg`](assets/frontend-module-architecture.svg) | Category 3 | Diagram of 5-rank `frontend/` ES-module DAG, 8-file CSS cascade, `types/*.d.ts` contracts, plugin realms, and `check-rules.py`. |
