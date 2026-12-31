# Stratomicon Architecture and Project Specification

**Category:** Internal Architecture (Flexible) ([Specification Governance](spec-governance.md))

This document defines Stratomicon's vision, core architectural principles, platform scope, workspace crate boundaries, storage and transport contracts, specification index, and open design boundaries.

## 1. Identity, Vision, and Platforms

- **Project name and format:** Stratomicon, centered on plain-text `.nom` files (`NOM Base 1.0.0`).
- **Concept:** Local-first knowledge management combining Obsidian-grade file speed and freedom with structured building-block views (similar to Microsoft Loop).
- **Platform scope:** Directly supported and verified on **Windows, Linux, and Android**. **iOS** is considered via Tauri v2 mobile abstractions without testing; macOS and public internet hosting are out of scope. Synchronization targets hardened WebDAV servers.

## 2. Core Principles

- **AI-first structure:** Built around a machine-readable plain-text format, explicit declarative schemas, and native Model Context Protocol (MCP) integration.
- **Plain text as foundation:** Plain-text `.nom` files are the sole Single Source of Truth; `SQLite` (`INDEX_SCHEMA_VERSION = 9`) is a disposable, locally rebuildable index cache.
- **Modular monolith separation:** Syntax (`NOM Base`), semantics (`STRAT-RULESET`), entity-blind core (`CoreApi`/`CoreBridge`), and UI remain separated along a strict unidirectional crate DAG. GUI and MCP share one core.
- **Pragmatic dependency discipline:** Keep dependencies small and centralize shared pure primitives in `stratomicon-library`. Weigh established libraries for complex or security-sensitive components; confirm with the user in writing (risk, maintainability, custom alternative) before adding any new crate, package, or vendored asset.
- **Local performance:** Deterministic single-pass `O(N)` per-file `.nom` parsing and parallel chunked `rayon` vault indexing keep local interaction latency-free.

## 3. Core Functional Requirements

- **Templates and building blocks:** User-defined `.nom` templates composed of structured building blocks that stay freely editable per document after creation.
- **MCP and plugins:** First-class MCP interface for AI agents alongside a modular plugin runtime (declarative views/rulesets, vanilla Web Component UI, and sandboxed WASM).
- **WebDAV synchronization:** Binary-safe local vault sync against hardened WebDAV servers with deterministic conflict resolution.
- **TierTask litmus test:** Replicating TierTask workflows must stay achievable using general-purpose templates, building blocks, queries, and plugins without hardcoding TierTask in core.

## 4. Workspace Architecture and Crate Boundaries

Stratomicon's Cargo workspace enforces a strict unidirectional DAG across workspace crates and internal Rust/ES modules (`0` circular SCCs verified by `scripts/check-rules.py`):

![Stratomicon workspace crate DAG and dual-transport core](assets/workspace-crate-dag-and-transport.svg)

| Crate (Rank) | Allowed Deps | Role and Core Responsibilities |
| :--- | :--- | :--- |
| `stratomicon-library` (0) | `std` only | Pure I/O-free primitives: `NOM Base 1.0.0` AST/lexer/parser/serializer, Base62 IDs, SemVer 2.0.0, SHA-256/`CanonicalDigestHasher`, UTC time, Base64, RFC 9110 HTTP helpers, `PathExclusionSet`, hierarchical tags, `image_xmp/` codecs, thumbnail inspection, and UTF-8 sanitization. |
| `stratomicon-plugin` (1) | `library`, codecs/`wasmi` | Transport-agnostic `STRAT-PLUGIN` (`plugin_spec 0.5.0`) runtime: `plugin.nom` parser, directory/`.nomp` discovery and deterministic `.nomp` writer, `CorePluginWhitelist`, risk/trust & hash-pinned approvals, `requires` DAG, 4-stage file routing, declarative views, sync contracts, and `wasmi` ABI v2 + LRU cache. |
| `stratomicon-ruleset` (1) | `library` only | Pure I/O-free `STRAT-RULESET` (`ruleset_spec 0.5.0`) compiler (`compile`), authoring checker (`check_ruleset`), 13 regex-free `O(L)` primitives, `::` namespace isolation, immutable `CompiledRegistry`, and read-only validator. |
| `stratomicon-plugin-cli` (2) | `library`, `plugin`, `ruleset`, `serde` | Standalone `strat-plugin` CLI (`init`, `check`, `pack`, `inspect`, `dev`) with host-parity manifest/ruleset/view/vendor/JS/CSS validation, `.nomp` packaging (`scripts/pack-plugin.sh`), and live vault mirroring. |
| `stratomicon-core` (2) | `library`, `plugin`, `ruleset` | Passive entity-blind core behind `CoreApi` and parallel WAL `CoreReadHandle`: 5-stage `MutationCoordinator`, `NOM Sync 1.0.0`, Layer 2 write-gating, `SQLite` v9 `FTS5` + XMP media tag cache, RFC 4918 WebDAV `SyncEngine`, unified Settings Store, `HistoryStore`, `EventBus`, thumbnails/previews, and structured logging. |
| `stratomicon-protocol` (3) | `core`, `serde` | Entity-blind JSON wire DTOs, embedded `docs/contracts/api-contract.json` loader, and synchronized `CoreBridge` (single-writer `Mutex<CoreApi>` + parallel WAL readers, off-lock WASM/sync/index/file/secret execution, lock telemetry). |
| `stratomicon-server` (4) | `core`, `protocol`, `axum` | Local HTTP/SSE (`/api/*`, `/api/events`, `/health`) and stateless MCP `2026-07-28` (`/mcp`, `--stdio`) server (`Standalone` and desktop `Embedded` modes) with loopback `Host`/`Origin`/Bearer auth and `core.excluded_paths` enforcement. |
| `stratomicon-app` (5) | `core`, `protocol`, Tauri v2, desktop `server`/`notify`/`trash` | Cross-platform Tauri v2 shell (Windows/Linux/Android) with compile-time SHA-256 Core whitelist (`build.rs`), `stratomicon-plugin://` asset/sandbox/thumbnail/grant protocol, native OS keyring/dialogs/clipboard, and desktop-only `vault_watcher/`, `system_fs/`, and embedded server. |

Key cross-crate runtime invariants:

- **Entity blindness:** `stratomicon-core` and `stratomicon-protocol` contain zero hardcoded domain entities or block schemas; external crates access core strictly through `CoreApi` and `CoreReadHandle`.
- **Optional Core parity:** Only mandatory Core `app-docs` (`required true`) declares unprefixed `namespace core` directives; Optional Core (`app-media`, `app-table`) and External plugins follow identical `<plugin_id>::<noun>` ruleset parity.
- **Security exclusions:** `stratomicon-server` excludes desktop `system_fs:*`, `os:launch`, host file import, and per-plugin secrets from HTTP/MCP, and excludes settings/workspace mutations from MCP (exposing read-only `get_settings` and `stratomicon://settings`).
- **Desktop vs Android isolation:** `stratomicon-app` isolates release data (`$LOCALDATA/stratomicon`, overridable via `STRATOMICON_DATA_DIR`) from dev runs (`dev.stratomicon.app`), uses OS keyrings with explicit zero-disk RAM fallback, and compiles `vault_watcher/`, `system_fs/`, and embedded server out on Android.

## 5. Data Storage and File Dispatch

![How .nom works: plain-text format, Layer 1 and Layer 2 split, and disposable SQLite index](assets/nom-data-model-and-layers.svg)

- **Single source of truth:** Canonical `NOM Base 1.0.0` `.nom` files store all entities while concrete schemas arrive via `STRAT-RULESET` and `STRAT-PLUGIN`. Inside `<vault_root>/.stratomicon/`, only external plugins (`plugins/`) and optional synced `config.nom` (`VaultCfg01`) live on disk, avoiding cloud-sync SQLite lock conflicts.
- **Disposable index cache (`SQLite` v9):** `<app_local_data_dir>/vaults/<vault_id>/index.sqlite3` (`INDEX_SCHEMA_VERSION = 9`, 9 rule-blind tables, 31 B-tree indexes, `trg_entities_after_delete`, `FTS5`, XMP media tags) and `index-recovery.json` stay outside the vault and rebuild deterministically via bounded `rayon` chunks.
- **History and WebDAV sync store:** `<app_local_data_dir>/vaults/<vault_id>/{history,sync}/` store local snapshots, deduplicated baselines, prior-`ETag` rollbacks, and unresolved `SyncConflictReport` records (fail-closed on corrupt `conflicts.json`).
- **Sync guardrails:** WebDAV sync enforces `MAX_REMOTE_OBJECT_BYTES = 32 MiB`, Phase 0 `.stratomicon/config.nom` reconciliation, remote-staged move cycles, and mid-BFS `404` retries. Never combine WebDAV sync with a cloud-folder sync client on the same directory.
- **Unified Settings Store (`STRAT-CONFIG`):** All app, vault, and plugin settings flow through `SettingsService` across isolated `plugin:<id>` spaces (zero cross-plugin read/write) and ACL-gated `global:<domain>` domains with precedence `Env / CLI > vault_local > vault_shared (security-filtered) > device > Defaults`:
  - **`device`** (`<app_local_data_dir>/settings.json`, local JSON): device-wide Global domains (`global`, `app`, `logging`, `server`, `plugins`, `vaults`, `thumbnails`, `file-handling`, `link-handling`, `context-menus`) and device-local plugin keys. Corrupt regular files delete and reset to empty.
  - **`vault_local`** (`<app_local_data_dir>/vaults/<vault_id>/settings.json`, local JSON): per-vault overrides (`app.restore_workspace_state`, `app.vault_watch_enabled`, `sync.webdav_*`, `history.*`, per-vault plugin overrides). Corrupt regular files delete and reset to empty.
  - **`vault_shared`** (`<vault>/.stratomicon/config.nom`, synced `NOM Base 1.0.0`): security-filtered Global keys (`core.excluded_paths`, `core.image_tag_storage`, `editor.*`, `sync.tombstone_retention_days`) and synced plugin keys (`app-docs`, `app-gallery`, `app-graph`, `app-screenshot`), merged in Sync Phase 0. Corrupt files fail closed read-only with `Warn`.
- **Disposable session state:** `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json` stores flat `version: 2` workspace/BSP/drawer state and deletes when `app.restore_workspace_state` is disabled.
- **Disposable thumbnail cache:** `<app_local_data_dir>/thumbnails/{vault,system}/` caches thumbnails with `90%` LRU hysteresis via OS-docked thumbnailers and WASM `thumbnail_provider`s, preserving animation for safe rasters ([`ADR-0004`](decisions/0004-central-thumbnail-and-preview-system.md)).

![Local-first storage boundaries, unified Settings Store, and WebDAV NOM Sync](assets/storage-config-and-sync.svg)

- **Non-`.nom` vault file dispatch chain:**
  1. `.nom` files route natively to entity-blind core `.nom` handling (`nom_entity` / `invalid_nom`).
  2. Local device-only `global:file-handling` overrides (`external`, `plugin:<id>`, or `none`).
  3. Active registered plugin handler (resolved by priority, Core over External, then plugin ID).
  4. Built-in raw UTF-8 text editor fallback.
  5. Built-in binary fallback with OS external application handoff.
- **External link dispatch (`shell.openExternalLink`):** Validated `url` (`http://`/`https://`) and reveal-only `local_path` targets check device-only `global:link-handling` overrides, route to an active plugin `link_handler.window_slot`, or fall back to OS browser opening / file-manager reveal.

## 6. Frontend and App-to-Core Communication

![Stratomicon frontend layered architecture and enforced module DAG](assets/frontend-module-architecture.svg)

- **Vanilla ES-module architecture:** 143 vanilla ES-module JS files across 9 layers in an enforced 5-rank DAG (`stratomicon-ui/`, `transport/` -> `shared/` -> `declarative/`, `tiling/`, `views/`, `plugin-host/` -> `shell/` -> `app.js`), 8 ordered CSS stylesheets, and zero build step.
- **UI Kit and shell APIs:** Built-in deeply frozen `frontend/stratomicon-ui/` (`context.ui`: 7 namespaces, 25 builders, 30 `UI_TOKENS`), central `context.thumbnails`/`context.previews`, live i18n (`en`, `en-GB`, `de`), and Unified Command Palette (`Alt+Shift+P` / `>`).
- **Static types and tests:** Ambient contracts in `types/frontend/*.d.ts` + `jsconfig.strict.json` (`tsc --noEmit`), 97 Node test suites, and headless Chromium CDP E2E smoke tests (`scripts/run-frontend-e2e.mjs`).
- **Tauri IPC and transport parity:** `stratomicon-app` calls `CoreBridge` over Tauri IPC with no open UI port across Windows, Linux, and Android. All Shell calls pass through `frontend/transport/index.js` so the UI runs identically over Tauri IPC and `stratomicon-server`.
- **Plugin sandbox:** Every UI plugin receives a deeply frozen per-plugin `ScopedPluginTransport` proxy (`frontend/plugin-host/sandbox.js`) pinning `pluginId`, enforcing manifest permissions and origin boundaries, and stripping Shell-admin methods; external plugins execute inside `<iframe sandbox="allow-scripts">` over `plugin-bridge/1` RPC.

![Five-stage MutationCoordinator write pipeline, crash recovery, and reactive events](assets/mutation-pipeline-and-events.svg)

## 7. Specification Index and Implementation Baselines

Stability categories follow [`docs/spec-governance.md`](spec-governance.md). Authoritative live versions reside in [`docs/codebase-map.md`](codebase-map.md#12-crates-plugins-and-specs-version-matrix) Section 1.2, and live RPC/MCP counts reside in [`docs/contracts/api-overview.md`](contracts/api-overview.md):

| Document | Category | Authoritative Scope |
| :--- | :--- | :--- |
| [`docs/specs/nom-base-spec.md`](specs/nom-base-spec.md) | Category 1 | Universal `NOM Base 1.0.0` Layer 1 syntax, Base62 IDs, UTC revisions, header attrs, addressing, and canonical serialization. |
| [`docs/specs/nom-sync-spec.md`](specs/nom-sync-spec.md) | Category 1 | Deterministic rule-blind `NOM Sync 1.0.0` revision advancement, tombstones, and six-step commutative reconciliation. |
| [`docs/specs/strat-ruleset-spec.md`](specs/strat-ruleset-spec.md) | Category 2 | Declarative `STRAT-RULESET` (`ruleset_spec 0.5.0`) compiler, 13 primitives, `::` namespace isolation, validation, and introspection. |
| [`docs/specs/strat-plugin-spec.md`](specs/strat-plugin-spec.md) | Category 2 | `STRAT-PLUGIN` (`plugin_spec 0.5.0`) manifest, `.nomp` packaging, capabilities, `plugin-bridge/1` sandbox RPC, clipboard/transfer, secrets, and WASM ABI v2. |
| [`docs/specs/strat-document-spec.md`](specs/strat-document-spec.md) | Category 2 | First-party `STRAT-DOC` `document`/`template` entities, 7 core blocks, inline formatting, templates, forward-link stubs, and Optional Core block parity. |
| [`docs/specs/strat-config-spec.md`](specs/strat-config-spec.md) | Category 2 | Unified domain-scoped `STRAT-CONFIG` Settings Store (`device`/`vault_local` `settings.json`, Phase 0 synced `vault_shared` `config.nom`, zero cross-plugin access). |
| [`docs/specs/strat-ui-kit-spec.md`](specs/strat-ui-kit-spec.md) | Category 2 | Frozen `context.ui` (`stratomicon-ui` v`1.0.0`, 7 namespaces, 25 builders, 30 `UI_TOKENS`, reduced-motion parity, DOM security). |
| [`docs/specs/strat-server-mcp-spec.md`](specs/strat-server-mcp-spec.md) | Category 2 | `stratomicon-server` HTTP/SSE `/api/*`, `core.excluded_paths`, embedded locks, OCC, and stateless MCP `2026-07-28` (`api-overview.md` for live tool/route counts). |
| [`docs/specs/strat-core-state-events-spec.md`](specs/strat-core-state-events-spec.md) | Category 3 | Single-vault `CoreVaultPhase`/`vault_epoch` state machine, external file reconciliation, `SQLite` v9 cache, and bounded `CoreEventEnvelope` bus. |
| [`docs/specs/strat-logging-spec.md`](specs/strat-logging-spec.md) | Category 3 | Unified core/plugin diagnostic logging, redaction, rate limits, `7`-day/`5`-file retention, and `app-log` viewer. |
| [`docs/specs/strat-ui-framework-spec.md`](specs/strat-ui-framework-spec.md) | Category 3 | 3-region Tile App Shell, flat BSP DOM projection, `WindowShell` drawers, Shell file/link routing, Core plugins, and `version: 2` session state. |
| [`docs/specs/strat-ui-design-spec.md`](specs/strat-ui-design-spec.md) | Category 3 | `STRAT-UI` Dark/Light CSS tokens, WCAG AA contrast, spacing, z-index tiers, Framed Card chrome, a11y, and kit adoption (`STRAT-UI-001`..`019`). |
| [`docs/contracts/api-overview.md`](contracts/api-overview.md) | Category 3 | Generated command, HTTP route, OCC, error-code, and MCP tool overview derived from `docs/contracts/api-contract.json`. |
| [`docs/contracts/plugin-api-overview.md`](contracts/plugin-api-overview.md) | Category 3 | Generated external-plugin API overview derived from `docs/contracts/plugin-api-contract.json`. |
| [`docs/spec-governance.md`](spec-governance.md) | Category 3 | Three-tier stability policy and complete classification matrix for every file under `docs/`. |
| [`docs/codebase-map.md`](codebase-map.md) | Category 3 | SVG ownership matrix (Sec 1.1), crate/plugin/spec version matrix (Sec 1.2), vertical-slice checklists (Sec 1.3), and module/script index. |
| [`docs/guides/`](spec-governance.md#4-complete-docs-classification-matrix) | Category 3 | Developer and visual guides: `tile-shell-architecture.md`, `plugins.md`, `plugin-capabilities-overview.md`, `ui-kit.md`, `shell-and-plugin-api-reference.md`. |
| [`docs/decisions/`](spec-governance.md#4-complete-docs-classification-matrix) | Category 3 | Architecture Decision Records: `0001` (plugin tiers/vendor), `0002` (Tile Shell), `0003` (forward-link stubs), `0004` (central thumbnails/previews). |
| [`docs/assets/`](codebase-map.md#11-visual-architecture-diagrams-docsassetssvg-ownership-and-change-trigger-matrix) | Category 3 | 11 living visual architecture SVG diagrams enforced by `scripts/check-rules.py` via `codebase-map.md` Sec 1.1. |

## 8. Deliberately Open Design Boundaries

The following areas remain open and must not be silently frozen without explicit user confirmation recorded in the relevant specifications (or ADRs under `docs/decisions/`):

- `.nom` grammar and ID/link notation beyond `NOM Base 1.0.0` ([`docs/specs/nom-base-spec.md`](specs/nom-base-spec.md)) and `STRAT-DOC` ([`docs/specs/strat-document-spec.md`](specs/strat-document-spec.md)).
- Inline formatting scope beyond the fixed minimal set (`bold`, `italic`, `strikethrough`, `highlight`, `code`, `links`).
- Extended plugin host capabilities beyond `STRAT-PLUGIN`, UI Framework, and WASM ABI v2 ([`docs/specs/strat-plugin-spec.md`](specs/strat-plugin-spec.md), [`docs/specs/strat-ui-framework-spec.md`](specs/strat-ui-framework-spec.md)).
- Future standalone `crates/stratomicon-sync` extraction or non-WebDAV synchronization protocols beyond `NOM Sync 1.0.0` ([`docs/specs/nom-sync-spec.md`](specs/nom-sync-spec.md)), the hardened RFC 4918 `WebDavRemote` adapter inside `stratomicon-core::sync`, and current plugin sync contracts.
