# Stratomicon Architecture and Project Specification

This document defines Stratomicon's vision, core architectural principles, platform scope, workspace crate boundaries, data storage and transport contracts, specification baselines, and open design boundaries.

## 1. Identity, Vision, and Platforms

- **Project name:** Stratomicon
- **Primary file extension:** `.nom`
- **Concept:** Structured, local-first knowledge management combining Obsidian's performance and freedom with flexible, building-block-based structured views (similar to Microsoft Loop).
- **Platform scope:** Local-first execution on **Windows, Linux, and Android** (directly supported and verified). **iOS** is architecturally considered through Tauri v2 mobile plugin abstractions without direct testing; macOS is out of scope. Public internet hosting is not a goal. File-based synchronization targets hardened WebDAV servers.

## 2. Core Principles

- **AI-friendliness:** Built in structurally from the start through a machine-readable plain-text format, explicit schemas, and Model Context Protocol (MCP) integration.
- **Modularity and extensibility:** Plugins and MCP are first-class architectural components rather than afterthoughts.
- **Plain text as foundation:** All primary user content lives in human-readable, block-based plain-text `.nom` files.
- **Minimal dependencies:** Avoid heavy frontend frameworks and unnecessary external Rust crates. Centralize focused shared primitives in-house (`stratomicon-library`) and confirm with the user before introducing any new external dependency.
- **Performance:** Latency-free local interaction on par with Obsidian, supported by deterministic single-pass `O(N)` per-file parsing and parallel vault indexing (`rayon`).

## 3. Core Functional Requirements

- **Templates and building blocks:** User-defined `.nom` templates composed of structured building blocks that remain freely editable per document after creation.
- **MCP and plugins:** Integrated MCP interface for AI agents alongside a runtime plugin system (declarative rules, vanilla Web Component UI, and sandboxed WASM).
- **WebDAV synchronization:** Local vault synchronization against hardened WebDAV servers with binary-safe transfers and conflict handling.
- **TierTask architectural litmus test:** Replicating TierTask workflows must stay achievable through general-purpose templates, building blocks, queries, and plugins without hardcoding TierTask logic into core.

## 4. Workspace Architecture and Crate Boundaries

Stratomicon uses a Cargo workspace enforcing a strict unidirectional dependency DAG across both workspace crates (`stratomicon-library` -> `stratomicon-plugin` -> `stratomicon-core` -> `stratomicon-protocol` -> `stratomicon-server` / `stratomicon-app`) and internal Rust/ES modules (`0` circular SCCs verified by `scripts/check-rules.py`):

- **`stratomicon-library`:** Zero-dependency, `std`-only foundational utilities crate (`NOM Base 1.0.0` Layer 1 AST/parser/serializer, `nom_id` Base62/node-address helpers, FIPS 180-4 SHA-256 and canonical plugin package hashing `stratomicon-plugin-sha256-v1`, constant-time comparison, UTC ISO-8601/calendar arithmetic, RFC 4648 Base64, canonical identifier/`<plugin_id>`/`<namespace>` and custom-element tag validation, vault-relative path/control/BiDi/MIME helpers, strict UTF-8 percent-decoding, truthy env flags, and UTF-8 truncation). Zero external dependencies and zero disk or network I/O.
- **`stratomicon-plugin`:** Transport-agnostic `STRAT-PLUGIN 0.2.0` plugin runtime (`NOM 1.0.0` `plugin.nom` parser on `stratomicon-library::nom_base` with `plugin_spec 0.2.0`, mandatory `wasm.mode` `optional | required`, `bottom_panel` UI region, `ruleset_file` ruleset declarations, `config_section` tier policies, singleton `ui`/`wasm`/`sync` enforcement, Core-only `ribbon_bottom` and `log:read`/`log:manage` declarations, `CorePluginWhitelist` SHA-256 verification across unpacked directories and `.nomp` archives, `Low`/`Medium`/`High` risk classification, `PluginTrustPolicy` with external-plugin opt-in, external-only WASM approval with explicit `wasm_approved` reporting, and per-plugin enablement locking `required` Core plugins, four-stage file dispatch classifier, `sync:rules`-checked sync rule/hook contracts, and `wasmi` sandboxed WASM execution behind `WasmEngine`). Zero dependencies on Tauri, `axum`, `SQLite`, or `stratomicon-core`.
- **`stratomicon-core`:** Passive, isolated library crate exposing a single public facade (`CoreApi`, organized into domain submodules under `api/`) implementing a strict single-vault state machine (`CoreVaultPhase`, monotonic `vault_epoch`, deterministic vault teardown), active-plugin-only `STRAT-RULESET 0.5.0` compilation, capability-gated plugin APIs (`config:read`/`config:write`, `file:read`/`file:write`, `sync:rules`, `log:read`/`log:manage`, `wasm:execute`), and bounded reactive domain event bus (`CoreEventEnvelope`, `EventBus`), with private internal modules for `.nom` processing, `SQLite` cache indexing/search, unified core and plugin diagnostic logging with daily file persistence, `STRAT-CONFIG 0.8.0` `config.nom` persistence, atomic file writes (`fs_util`), vault file routing, plugin integration, and `rayon` parallelization. All callers (`stratomicon-app`, `stratomicon-server`) communicate strictly through `CoreApi`.
- **`stratomicon-protocol`:** Transport-agnostic shared wire DTO crate converting between JSON payloads and `stratomicon-core` domain models (`ErrorEnvelopeDto`, `config`, `documents`, `events`, `files`, `logging`, `plugins`, `vault`). Shared by `stratomicon-app` (desktop and Android) and `stratomicon-server` to enforce compile-time wire parity without introducing transport or I/O dependencies.
- **`stratomicon-server`:** `axum` HTTP API and MCP (`2025-03-26` / `2024-11-05`) server wrapping `CoreApi` over Streamable HTTP (`/mcp`), bounded `stdio` (`--stdio`), `transport.js`-compatible `/api/*` routes, and SSE `GET /api/events` push replay for standalone CLI operation, optional local browser debugging (`--frontend-dir`), and desktop in-app embedding (enforcing mode-gated remote vault lifecycle locking via `ServerHostMode` and `server.allow_remote_vault_switch`).
- **`stratomicon-app`:** **Tauri v2** cross-platform shell (**Windows, Linux, and Android** directly supported; iOS architecturally considered via Tauri v2 plugin abstractions without direct testing) wrapping `CoreApi` via Tauri IPC (`commands/` domain modules) and forwarding live `CoreEventEnvelope` notifications over `stratomicon://core-event`, isolating installed desktop release storage (`$LOCALDATA/stratomicon`, overridable via `STRATOMICON_DATA_DIR`) and embedded Core plugin materialization from desktop debug development runs (`dev.stratomicon.app`), enforcing the compile-time SHA-256 Core plugin whitelist (`app-base`, `app-log`, `pdf`), serving contained plugin and vault assets through `stratomicon-plugin://` with validated Tauri WebView CORS origins, providing native OS file/folder choosers and external application handoff in `platform_os` backed by `tauri-plugin-dialog` and `tauri-plugin-opener` (with Android `FileProvider` handoff and `allowBackup="false"`), and on desktop only (`cfg(not(target_os = "android"))`) managing the embedded `stratomicon-server` lifecycle (automatic via `config.nom` or manual Start/Stop) sharing the live `CoreApi`.

## 5. Data Storage and File Dispatch

- **Single source of truth:** Canonical `.nom` files on disk store all knowledge content.
- **Disposable index cache:** `<vault>/.stratomicon/index.sqlite3` provides search, backlinks, outgoing links, tag/property filtering, and live `query` blocks, and can be deleted and rebuilt identically from `.nom` files via `rayon` at any time.
- **Non-`.nom` vault file dispatch chain:**
  1. `.nom` files always route natively to core document handling.
  2. Local per-device `section "file_handling"` overrides in `config.nom` for known extensions (`external`, `plugin:<id>`, or `none`), kept separate from vault WebDAV sync rules.
  3. Active registered plugin handler (resolved by priority, Core over External, then plugin ID).
  4. Built-in raw UTF-8 text editor fallback.
  5. Built-in binary fallback with OS external application handoff.

## 6. Frontend and App-to-Core Communication

- **Frontend technology:** Pure **vanilla HTML, CSS, and ES-module JavaScript** with a custom, minimal UI library and vanilla Web Components for plugin UIs (zero frontend build step; static JSDoc/TS checking via `frontend/contracts.d.ts` and `jsconfig.json`).
- **Tauri IPC inside the app:** `stratomicon-app` communicates directly with `CoreApi` via Tauri IPC with no open local port required for the UI, ensuring consistent operation across Windows, Linux, and Android.
- **Transport abstraction and plugin sandbox (`frontend/transport.js`, `frontend/plugin_sandbox.js`):** All Shell calls pass through `frontend/transport.js` so the App Shell runs identically over Tauri IPC and `stratomicon-server` (`axum`). Every UI plugin and file-handler Web Component receives a frozen, per-plugin `ScopedPluginTransport` proxy built by `frontend/plugin_sandbox.js` that pins `pluginId`, enforces manifest permissions and origin rules, and removes all Shell-admin methods.

## 7. Specification Index and Implementation Baselines

| Document | Authoritative Scope and Current Baseline |
| :--- | :--- |
| [`docs/specs/nom-base-spec-1.0.0.md`](specs/nom-base-spec-1.0.0.md) | **Universal `NOM Base 1.0.0` Layer 1 specification:** Rule-blind four-level AST, Base62 Entity IDs, sibling Block IDs, UTC revision timestamps, `deleted` tombstones, canonical addressing, resource bounds, and canonical byte serialization. |
| [`docs/specs/strat-ruleset-spec-0.5.0.md`](specs/strat-ruleset-spec-0.5.0.md) | **Declarative `STRAT-RULESET 0.5.0` Layer 2 schema engine:** Active-plugin-only ruleset compilation, 13 regex-free primitives, namespace isolation, authoring checks, read-only validation, and Schema Introspection. |
| [`docs/specs/strat-plugin-spec-0.2.0.md`](specs/strat-plugin-spec-0.2.0.md) | **Plugin system `STRAT-PLUGIN 0.2.0` baseline:** `NOM 1.0.0` `plugin.nom` manifest (`plugin_spec 0.2.0`, `wasm.mode` `optional \| required`, `bottom_panel`, `ruleset_file`, `config_section`), equal unpacked directory and `.nomp` ZIP packaging with SemVer 2.0.0 precedence, `stratomicon-plugin-sha256-v1` canonical hashing and Core whitelist, `Low`/`Medium`/`High` risk model, `PluginTrustPolicy`, active-plugin ruleset delivery, 4-stage file routing, sync contracts, and `wasmi` ABI v1 sandbox. |
| [`docs/specs/strat-config-spec-0.8.0.md`](specs/strat-config-spec-0.8.0.md) | **Configuration `STRAT-CONFIG 0.8.0` baseline:** Three-tier `NOM 1.0.0` `config.nom` schema (`device`, `vault_shared`, `vault_local`), capability-gated plugin `config:read`/`config:write` mediation, hash-pinned external WASM approval, file-handling overrides, and desktop-only embedded server options. |
| [`docs/specs/core-state-events.md`](specs/core-state-events.md) | **Core state machine and reactive event pipeline v1 baseline:** Strict single active vault per process (`CoreVaultPhase`, monotonic `vault_epoch`, deterministic `close_vault` teardown), `reconcile_external_file_change`, bounded `CoreEventEnvelope` bus over Tauri IPC and HTTP SSE, embedded remote vault-switch lock (`409` / `vault_switch_locked_by_app`), and dirty-draft-safe reactive UI updates. |
| [`docs/specs/logging.md`](specs/logging.md) | **Diagnostic logging v1 baseline:** Unified core and plugin logging in `stratomicon-core`, secret redaction, canonical tags (`CORE`, `NOM`, `INDEX`, `SYNC`, `MCP`, `PLUGIN`, `TRANSPORT`, `UI`, verified `PLUGIN:<id>`), `7`-day/`5`-file daily retention, immediate Clear/Disable deletion, and mandatory Core `app-log` viewer plugin. |
| [`docs/specs/ui-framework.md`](specs/ui-framework.md) | **App Shell and UI Plugin Framework v1 baseline:** Minimal seven-region shell (`Status bar`, `Left panel`, `Right panel`, `Ribbon`, `Viewport`, `Titlebar`, `Bottom panel`), Obsidian-aligned frameless desktop chrome, active-plugin side and bottom panel scoping (`bottom_panel` between Left and Right panels below Viewport, currently unused by Core plugins), `ribbon_bottom`, mandatory Core `app-base` and `app-log` plugins, and `STRATOMICON_DISABLE_APP_PLUGINS=1` bare skeleton mode. |
| [`docs/specs/server-mcp.md`](specs/server-mcp.md) | **Server and MCP prototype baseline:** `axum` REST `/api/*`, SSE `/api/events`, optional `--frontend-dir` static hosting, MCP JSON-RPC 2.0 (`2025-03-26` / `2024-11-05`) over Streamable HTTP (`/mcp`) and bounded `stdio` (`--stdio`), 21 tools, `stratomicon://` resources/templates, prompts, loopback `Origin`/Bearer auth, and privileged MCP exclusions. |
| [`docs/codebase-map.md`](codebase-map.md) | **Codebase orientation:** Crate/module directory index, platform overlays, build/dist layout, scripts, and vertical-slice change checklists. |
| [`docs/guides/plugins.md`](guides/plugins.md) | **Plugin development and App Shell guide:** Visual seven-region App Shell map ([`docs/assets/app-shell-layout.svg`](assets/app-shell-layout.svg)), panel/scoping rules, plugin authoring walkthrough, and reference build/test/packaging guides for Core `plugins/core/pdf/` and external `plugins/examples/mock-external/`. |

## 8. Deliberately Open Design Boundaries

The following areas remain open and must not be silently frozen without explicit user confirmation recorded in the relevant specifications (or ADRs under `docs/decisions/`):

- `.nom` grammar and ID/link notation beyond Draft v0.1 ([`docs/specs/nom.md`](specs/nom.md)).
- Inline formatting scope beyond the fixed minimal set (`bold`, `italic`, `code`, `links`).
- Extended plugin host capabilities beyond `STRAT-PLUGIN 0.2.0`, UI Framework v1, and WASM ABI v1 ([`docs/specs/strat-plugin-spec-0.2.0.md`](specs/strat-plugin-spec-0.2.0.md), [`docs/specs/ui-framework.md`](specs/ui-framework.md)).
- Future `crates/stratomicon-sync` WebDAV synchronization engine implementation beyond the current plugin sync contracts.
