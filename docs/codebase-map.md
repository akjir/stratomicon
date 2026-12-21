# Stratomicon Codebase Map

Quick-orientation index for specifications, crates, frontend modules, core plugins, tests, and vertical-slice change checklists. Keep this file synchronized when adding or moving workspace modules.

## 1. Documentation (`docs/`)

All project documentation, specifications, architecture records, guides, and future decision records (`docs/decisions/`) live under `docs/` (only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` when present remain outside `docs/`):

- `docs/architecture.md`: Vision, core principles, platform scope, crate boundaries, transport/storage model, baselines, and open design boundaries.
- `docs/codebase-map.md`: This file.
- `docs/specs/nom-base-spec-1.0.0.md`: Universal rule-blind `NOM Base 1.0.0` Layer 1 grammar, four-level AST, Base62 Entity IDs, sibling Block IDs, UTC revision timestamps, `deleted` tombstones, canonical addressing, resource bounds, and byte-exact serialization.
- `docs/specs/nom-sync-spec-1.0.0.md`: `NOM Sync 1.0.0` revision advancement, tombstone retention/expiry, and six-step deterministic reconciliation.
- `docs/specs/strat-ruleset-spec-0.5.0.md`: `STRAT-RULESET 0.5.0` declarative Layer 2 meta-schema, 13 regex-free primitives, namespace isolation, deterministic compilation, `check_ruleset`, pure validation, and Schema Introspection.
- `docs/specs/strat-config-spec-0.8.0.md` + `docs/specs/strat-config-spec-0.9.0-draft.md`: `STRAT-CONFIG 0.8.0` baseline and `0.9.0-draft` three-tier `config.nom` entity schema (`app.restore_workspace_state` per-vault `local_only`), plugin config ownership, quotas, secret hygiene, and sync merge extension.
- `docs/specs/strat-plugin-spec-0.3.0.md` + `docs/specs/strat-plugin-spec-0.4.0-draft.md`: `STRAT-PLUGIN 0.3.0` baseline and `0.4.0-draft` plugin runtime, `NOM 1.0.0` `plugin.nom` (`ruleset_file`, `entity_handler`, `block_handler`, Core-only `vault_seed`, `config_section`, `bottom_panel`), directory/`.nomp` packaging, SemVer precedence, SHA-256 whitelist, risk/trust policy, `STRAT-PLUGIN-019` handler resolution, file routing, sync contracts, LRU module cache, and WASM ABI v2 streaming file imports.
- `docs/specs/strat-document-spec-0.1.0.md` + `docs/specs/strat-document-spec-0.2.0-draft.md`: First-party `STRAT-DOC` schema (`document`, `template`, six core default blocks `text`/`heading`/`properties`/`checklist`/`callout`/`code`), client-side template instantiation (`STRAT-DOC-008`), canonical `NOM-ADDR-001` inline interlinks, and `app-base` Web Components + starter seeds.
- `docs/specs/strat-core-state-events-spec-0.1.0.md` + `docs/specs/strat-core-state-events-spec-0.2.0-draft.md`: Single-vault state machine, deterministic teardown, off-lock `CoreBridge` prepare/commit (`stale_vault_epoch`), `SQLite` v5 `FTS5` indexing, `trim_memory`, `EventBus`, embedded vault-switch lock, and IPC/SSE reactive delivery.
- `docs/specs/strat-logging-spec-0.1.0.md`: Unified core/plugin structured logging, secret sanitization, `7`-day/`5`-file retention, Clear/Disable deletion, and `app-log`.
- `docs/specs/strat-ui-framework-spec-0.1.0.md` + `docs/specs/strat-ui-framework-spec-0.2.0-draft.md`: Seven-region vanilla App Shell, desktop Titlebar/Right panel chrome, active-plugin side and bottom panels, `context.signal`, hash-scoped `?v=<sha12>` asset URLs, lazy handler plugins, `visibilitychange` `trimMemory`, `ribbon_bottom`, `app-base`, and `app-log`.
- `docs/specs/strat-ui-design-spec-0.1.0-draft.md`: Independent visual design language (`STRAT-UI-*`): three-tier CSS token model, Dark/Light neutral surface planes and paired semantic signals, WCAG contrast matrix, typography, concentric corner geometry, depth planes and z-index stacking tiers, spacing, deterministic states, motion, monochrome icons, shared primitives, and entity-blind `.nom` block card archetypes (including the Framed Block Card standard).
- `docs/specs/strat-ui-kit-spec-0.1.0-draft.md`: Built-in `stratomicon-ui` (`STRAT-UIKIT-*`, `context.ui` v`1.0.0`) normative library specification covering all eight frozen sub-namespaces, safe-DOM hardening, `.skit-*` `STRAT-UI` conformance, and plugin extension guarantees.
- `docs/specs/strat-server-mcp-spec-0.2.0.md` + `docs/specs/strat-server-mcp-spec-0.3.0-draft.md`: `stratomicon-server` HTTP/SSE API (including `Range`/`206`/`416`, zero-read `304`, `POST /api/runtime/trim-memory`, and per-vault disposable `/api/workspace-state*` + `/api/plugins/workspace-state/*` routes), modern-only stateless MCP `2026-07-28` JSON-RPC 2.0 over Streamable HTTP (`POST /mcp`) and bounded `stdio`, DNS rebinding (`Host`/`Origin`) and Bearer auth controls, privileged MCP exclusions, CLI flags, and env vars.
- `docs/guides/plugins.md`: App Shell visual slot map, panel/scoping rules, `.nom` block-handler plugin blueprint (`vendor/`, zero-footprint iframe teardown, disabled-block fallback), and reference guides for `mermaid`, `pdf`, and `mock-external`.
- `docs/guides/ui-kit.md`: Practical plugin developer guide for building and extending Stratomicon-native plugin UIs using `context.ui`.
- `docs/decisions/0001-plugin-tiers-and-vendored-assets.md`: ADR codifying the three-tier plugin classification, `<plugin_id>_<noun>` directive naming, `vendor/` governance, zero-footprint heavy runtime isolation, and unsupported/disabled block UI.
- `docs/assets/app-shell-layout.svg`: Visual seven-region App Shell, panel ownership, Settings modal, and mobile drawer diagram embedded by `docs/guides/plugins.md` and `docs/specs/strat-ui-framework-spec-0.1.0.md`.

## 2. Rust Workspace (`crates/`)

Strict unidirectional DAG: `stratomicon-library` -> `stratomicon-plugin` / `stratomicon-ruleset` -> `stratomicon-core` -> `stratomicon-protocol` -> `stratomicon-server` / `stratomicon-app`. Shared dependency versions and internal crate paths live under `[workspace.dependencies]` in root `Cargo.toml`.

### `crates/stratomicon-library/src/` (DAG rank 0, `std`-only)
- `base64.rs`: Strict RFC 4648 Base64 encoding and canonical-padding decoding (`decode_base64_strict`, `Base64DecodeError`).
- `http.rs`: RFC 9110 weak `If-None-Match` comparison, single byte `Range` parser (`MAX_HTTP_RANGE_CHUNK_BYTES`), `Content-Type` / `Accept` negotiation, field-value/OWS helpers, and MCP `=?base64?...?=` header sentinel decoding (`decode_base64_header_sentinel`).
- `identifier.rs`: Canonical lowercase identifier, `<plugin_id>`/`<namespace>`/`<section>` suffix, and HTML custom-element tag validation.
- `nom_base/{mod,model,lexer,parser,serializer}.rs`: Shared rule-blind `NOM Base 1.0.0` Layer 1 AST (with span-insensitive `NOM-MODEL-003` equality and 1-based `SourceSpan`s), physical line lexer, single-pass `O(N)` parser, and canonical byte serializer.
- `nom_id.rs`: `NOM Base 1.0.0` Base62 Entity/Vault ID and Block ID generators/validators, directive validation, and canonical node address parsing.
- `path.rs`: Pure vault-relative path segment, control/BiDi, unsafe-pattern, MIME type, and folder name validation, stem/extension splitting, and file/folder move/rename path composition.
- `sha256.rs`: FIPS 180-4 SHA-256, `CanonicalDigestHasher`, and constant-time comparison.
- `time.rs`: UTC ISO-8601, strict `NOM-TYPE-001` `NomUtcTimestamp`, `is_valid_nom_date`, and calendar date arithmetic.
- `uri.rs`: Strict UTF-8 percent-decoding, truthy environment flag parsing, and UTF-8 boundary truncation.

### `crates/stratomicon-plugin/src/` (DAG rank 1, transport-agnostic plugin runtime)
- `lib.rs`: Crate root with private internal modules and explicit public facade re-exports.
- `manifest/{mod,types,validate,blocks,parser}.rs`: `STRAT-PLUGIN 0.3.0` `plugin.nom` data model, structural validators, section block decoders, and top-level parser on `stratomicon_library::nom_base`.
- `package/{mod,archive,directory,version,whitelist}.rs`: `.nomp` ZIP archive reader, unpacked directory scanner/hasher, `SemVer` 2.0.0 parsing/comparison, and `CorePluginWhitelist` SHA-256 verification.
- `registry/{mod,types,discovery,assets,dispatch}.rs`: `PluginRegistry` orchestrating Core/external discovery, `SemVer` 2.0.0 winner precedence, staged atomic reloads, bounded ruleset/seed/asset reads, lifecycle projection, handler dispatch, and command/hook invocation.
- `routing/{mod,file,nom,classifier}.rs`: Known-extension catalog, `.nom` `STRAT-PLUGIN-019` entity/block handler resolution, and 4-stage file dispatch classifier.
- `security.rs`, `sync_contract.rs`, `wasm_runtime.rs`, `error.rs`: Risk classification (`Low`/`Medium`/`High`) and `PluginTrustPolicy`, declarative sync rules and hooks, sandboxed `wasmi` ABI v2 streaming engine with `std`-only LRU compiled-module cache, and typed `PluginError`.

### `crates/stratomicon-ruleset/src/` (DAG rank 1, pure I/O-free `STRAT-RULESET 0.5.0` engine)
- `lib.rs`: Crate root exposing `compile`, `check_ruleset`, `validate`, `RulesetInput`, `CompiledRegistry`, and typed rule/diagnostic models (private internal modules).
- `model.rs`, `diagnostics.rs`, `primitives.rs`: Declarative rule AST, 22 compile error codes, 21 validation diagnostic codes, and 13 `O(L)` regex-free primitive validators.
- `arg_parser/{mod,sink,constraints}.rs`: `ErrorSink`, field/slot collection, cardinality, enum/length/range/default/rest constraint resolution.
- `meta_parser/{mod,types,field_parsers}.rs`: Single-ruleset AST header validation, common rule meta-fields, target selectors, and entity/block/sub-block rule builders.
- `compiler.rs`, `registry/{mod,rules}.rs`: Deterministic multi-ruleset compiler (`compile`, `check_ruleset`) and immutable `CompiledRegistry` Schema Introspector.
- `validator/{mod,context,fields}.rs`: Read-only Layer 2 validator (`validate`), diagnostic cap enforcement, field/slot argument validation, and block-tree traversal.

### `crates/stratomicon-core/src/` (DAG rank 2, passive entity-blind core behind `CoreApi`)
- `lib.rs`: Crate root exposing only `CoreApi`, `RuntimeStatus`, and entity-neutral domain contract types (all internal modules private).
- `api/{mod,vault,entities,files,config,plugins,plugin_helpers,ruleset,logging,events,workspace_state}.rs`: `CoreApi` domain facade covering vault lifecycle and Core `vault_seed` seeding, `.nom` CRUD and Layer 2 write-gate enforcement, unified vault file/folder operations, `config.nom` mediation (including `vault_local` per-vault overrides), plugin/ruleset orchestration, diagnostic logging, `EventBus` / `reconcile_external_file_change`, and per-vault disposable workspace state.
- `config/{mod,types,validation,codec,mutate,legacy_migration,store}.rs`: `STRAT-CONFIG 0.8.0` / `0.9.0-draft` data model + canonical JSON converters, header/scope/tier/bound validation (`app.restore_workspace_state` `local_only`), lossless `NOM Base 1.0.0` codec, sync-aware mutations and plugin quotas, one-time pre-1.0 legacy migration, and `ConfigStore` atomic persistence (device + per-vault `vault_local`).
- `logging/{mod,types,store}.rs`: Pure structured log types/formatter/secret sanitizer and stateful daily file `LogStore` (`7`-day / `5`-file retention).
- `nom/{mod,model,inline,diagnostic,sync}.rs`: Entity-blind `NOM Base 1.0.0` domain contracts, `NOM-ADDR-001` inline link parser, structured Layer 1 diagnostics, and `NOM Sync 1.0.0` revision/tombstone advancement.
- `storage/{mod,fs_util.rs}` + `storage/files/{mod,types,ops,folders}.rs` + `storage/index/{mod,schema,extract,query}.rs` + `storage/vault/{mod,helpers,service,entities,folders,registry}.rs`: Atomic file writes, TOCTOU-safe ETag/Range file reads, contained vault file and folder operations, chunked `rayon`-parallel rule-blind `SQLite` v5 index cache (`FTS5` trigram search + `trim_memory`), `VaultService`, and Base62 vault registry.
- `workspace_state/{mod,types,store}.rs`: Pure schema-v1 payload validation/bounds and fault-tolerant atomic file store for per-vault disposable `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json`.
- `events.rs`, `runtime.rs`, `error.rs`: Entity-neutral reactive event bus, single-vault session state machine, and `CoreError`.
- `tests/{common/mod,api_vault,api_entities,api_files,api_plugins,api_config_logs,api_workspace_state,entity_conformance,ruleset_conformance,state_events}.rs`: Domain-scoped `CoreApi` integration suites and Layer 1/Layer 2/event/workspace-state conformance suites.

### `crates/stratomicon-protocol/src/` (DAG rank 3, entity-blind shared wire DTOs and `CoreBridge`)
- `lib.rs`: Crate root with private internal modules exporting `ErrorEnvelopeDto`, `CoreBridge`, `CoreBridgeError`, `build_server_status`, and all shared domain DTOs.
- `bridge/{mod,vault,entities,files,plugins,config_logs,workspace_state}.rs`: Shared thread-safe `CoreBridge` wrapping `Arc<Mutex<CoreApi>>` with `MutationSource` attribution and DTO projection used by both `stratomicon-app` and `stratomicon-server`.
- `config.rs`, `entities.rs`, `events.rs`, `files.rs`, `logging.rs`, `plugins.rs`, `ruleset.rs`, `vault.rs`, `workspace_state.rs`: Shared wire DTOs (`ConfigScopeDto`, `EntityDetailDto`, `ActiveSchemaDto`, `CoreEventEnvelopeDto`, `OpenedVaultFileDto`, `LogSnapshotDto`, `PluginDescriptorDto`, `VaultSnapshotDto`, `ServerStatusDto`, `WorkspaceStateSnapshotDto`, etc.).

### `crates/stratomicon-server/src/` (DAG rank 4, `axum` HTTP/SSE + MCP `2026-07-28` server)
- `main.rs`, `lib.rs`, `config.rs`, `security.rs`, `error.rs`: CLI entry, loopback `Host`/`Origin` DNS-rebinding guards, CORS/Bearer auth, and `ServerError` (`From<CoreBridgeError>`).
- `state.rs`: Thread-safe `ServerState` composing `CoreBridge` with host-mode remote vault-switch guards and SSE broadcast (stateless MCP; no session store).
- `events.rs`: Bounded SSE stream bridge (`/api/events`).
- `http/{mod,vaults,entities,files,plugins,config_logs,workspace_state}.rs`: Router assembly, loopback `Host`/`Origin`/auth/CORS middleware, `/health`, `/api/events`, stateless Streamable HTTP `POST /mcp`, static frontend hosting, and domain REST route handlers.
- `mcp/{mod,protocol,tools,resources}.rs`, `stdio.rs`: Stateless MCP `2026-07-28` JSON-RPC 2.0 dispatcher, `_meta`/Streamable HTTP header & `CacheableResult` builders (`protocol.rs`), 22 lexicographically sorted tools, `stratomicon://` resources/templates (`stratomicon://schema`, `stratomicon://entities/{entity_id}`), prompts (`draft_nom_entity`, `summarize_entity`), and bounded stdio loop.
- `tests/{http_api,mcp_protocol,mcp_conformance_2026_07_28,reactive_events}.rs`: REST/security, MCP end-to-end, MCP `2026-07-28` standard conformance, and SSE/embedded lifecycle test suites.

### `crates/stratomicon-app/src/` (DAG rank 5, Tauri v2 shell for Windows, Linux, Android)
- Crate root `build.rs` plus `src/core_plugins/{mod,bundle,whitelist}.rs`: Compile-time SHA-256 Core plugin whitelist, embedded Core plugin bundle generator, and atomic app-local materialization for Android and standalone installs.
- `lib.rs`, `main.rs`, `bootstrap.rs`: Minimal Tauri v2 entry point plus runtime storage isolation, Core plugin verification, event bridge wiring, and embedded server startup (`bootstrap.rs`).
- `dto.rs`, `error.rs`: App-only DTOs (`WindowStateDto`, `PlatformCapabilitiesDto`, file picker DTOs), re-exports of `stratomicon-protocol` and `system_fs::dto`, and `IpcError` (`From<CoreBridgeError>`, backed by `ErrorEnvelopeDto`).
- `ipc.rs`: `AppState` composing `CoreBridge` with desktop `SystemFsRuntime` watcher cleanup hooks and embedded desktop server management.
- `commands/{mod,vault,entities,files,config_logs,plugins,platform_window,system_fs,workspace_state}.rs`: Audited invoke-handler registration (`mod.rs`) and all `#[tauri::command]` handlers grouped by domain.
- `system_fs/{mod,desktop,android_stub,dto,runtime,shared,read_ops,write_ops,archive_ops,trash_ops,launch_ops}.rs`: Desktop-only (`cfg(not(target_os = "android"))`) permission-gated OS filesystem, `.zip`/`.tar.gz` archiving (`flate2`), coalesced `notify` watcher runtime (`runtime.rs`) -> `CoreEvent::SystemFsChanged`, `trash` integration, app/terminal launcher, app-local `SystemFs*` DTOs (`dto.rs`), and isolated Android stubs (`android_stub.rs`).
- `platform_os.rs`, `protocol.rs`, `server_manager.rs`: Native file/folder choosers, external OS handoff, and bounded `write_clipboard_text` (`tauri-plugin-clipboard-manager`), contained `stratomicon-plugin://` asset resolver + CORS HTTP response builder, and desktop-only embedded `stratomicon-server` lifecycle controller.

## 3. Frontend App Shell (`frontend/`)

- `index.html`, `styles.css`, `app.js`: Minimal App Shell markup, styles, and bootstrap entry point (Regions 1 to 6 wired; Region 7 `bottom_panel` specified in `docs/specs/strat-ui-framework-spec-0.1.0.md`).
- `stratomicon-ui/{index,components,dom_helpers,overlay_builders,overlay_service,pointer_drag,selection_engine,shortcut_manager,split_workspace,theme_helpers}.js` + `stratomicon-ui/stratomicon-ui.css`: Built-in plugin-agnostic vanilla ES-module UI kit (`STRATOMICON_UI` v`1.0.0`, `docs/specs/strat-ui-kit-spec-0.1.0-draft.md`) linked from `index.html` and injected as deeply frozen `context.ui` across UI plugins, `.nom` handlers, and file handlers.
- `contracts.d.ts` + root `jsconfig.json`: Ambient static JSDoc/TS contracts checked via `tsc --noEmit -p jsconfig.json`.
- `transport.js`, `transport_http.js`, `transport_tauri.js`, `transport_normalizers.js`, `transport_system_fs.js`: Transport factory, HTTP/SSE client, Tauri IPC + desktop drag-and-drop client, entity-blind payload normalizers, and desktop System-FS DTO normalizers.
- `plugin_sandbox.js`: Capability-scoped `ScopedPluginTransport`, `PluginConfigApi`, `PluginFilesApi`, permission-gated desktop `SystemFsHostApi` (`createScopedPluginSystemFsApi`), and reserved Shell event-topic guards enforcing per-plugin manifest permissions, hash-pinned host approvals, and identity pinning.
- `lazy_plugin_runtime.js`: Shared registry tracking lazily imported handler plugin modules (`file_handler`, `entity_handler`, `block_handler`) to invoke `disposePluginRuntime()` on disable/reload/unload and `trimPluginMemory()` on idle hide or vault close.
- `nom_plugin_views.js`: Deterministic `STRAT-PLUGIN 0.3.0` (`STRAT-PLUGIN-019`) `.nom` `entity_handler` and `block_handler` Web Component resolver (active and read-only inactive lookups), stylesheet ref-counting/purging, per-mount `AbortSignal`, `resolveAssetUrl`, and host mounter exposed via `shell.nomViews`.
- `shell_host.js`, `shell_clipboard.js`, `shell_viewport.js`, `shell_dom.js`, `shell_tabs.js`, `shell_tab_drag.js`, `viewport_split_resize.js`, `shell_plugins.js`, `shell_events.js`, `shell_overlays.js`, `shell_session_state.js`: App Shell host orchestrator (including desktop external drag-and-drop pane routing), write-only clipboard helper (`shell.copyText` native -> Web -> legacy fallback), Region 5 viewport/vertical-split/focus controller, DOM helpers, dual-pane titlebar tabs (`onContextMenu`, `onMoveTab`), pointer tab drag-and-drop, split divider resize controller (`viewport:split-ratio-changed`), plugin loader/API factory with host-tracked teardown and live reload on host-permission changes, reactive `CoreEvent` bridge, shell-tracked modal/confirm/prompt/popover controller (`showConfirm`, `showPrompt`, `showDialog`, `showPopover`), and debounced per-vault workspace/plugin session state coordinator (`context.state`).
- `vault_view.js`, `brand_logo.js`, `settings_view.js`, `plugins_view.js`, `file_handling_view.js`, `file_views.js`, `context_menu.js`, `panel_resize.js`, `shell_icons.js`: Shell modals, host-permission approval UI, fallback file views, cascading-submenu context menu, layout resize controller, and expanded monochrome SVG icon library.

## 4. Bundled Core Plugins (`plugins/core/`)

- `plugins/core/app-base/`:
  - `plugin.nom`, `rulesets/document.nom`, `assets/starter/*.nom`: `STRAT-PLUGIN 0.3.0` manifest, `STRAT-DOC` ruleset (`document`, `template`, `text`, `heading`, `properties`, `checklist`, `callout`, `code`), and 6 Core `vault_seed` starter `.nom` files.
  - `ui/app-base.js`: Mandatory workspace plugin entry (`activate`) wiring regions, Editor settings, core Web Component registration, and controllers.
  - `ui/nom_ast_helpers.js`, `ui/schema_form_view.js`, `ui/block_ui_helpers.js`, `ui/block_components.js`, `ui/code_block_component.js`: Pure `NOM Base 1.0.0` AST & `ActiveSchema` scaffolding + `STRAT-DOC-008` template instantiation, generic ruleset-driven entity/block/sub-block renderer (`NOM-EXT-001`), shared inline block interaction and `NOM Base` string validation helpers, and all 8 first-party `STRAT-PLUGIN 0.3.0` Web Components (`stratomicon-document-view`, `stratomicon-template-view`, `stratomicon-text-block`, `stratomicon-heading-block`, `stratomicon-properties-block`, `stratomicon-checklist-block`, `stratomicon-callout-block`, `stratomicon-code-block`).
  - `ui/save_controller.js`, `ui/inline_controller.js`, `ui/navigation_controller.js`, `ui/explorer_controller.js`, `ui/file_actions.js`, `ui/reactive_sync.js`: Domain UI controllers (including manual-save Raw `.nom` persistence, formatting, revert, non-blocking Layer 2 warning notices, and editor config sync) and vault file/folder move, inline rename, and desktop explorer reveal actions.
  - `ui/workspace_renderer.js`, `ui/workspace_bindings.js`, `ui/workspace_dom.js`, `ui/workspace_model.js`, `ui/workspace_pane_state.js`, `ui/workspace_session_state.js`, `ui/workspace_helpers.js`, `ui/raw_editor.js`, `ui/raw_editor_editing.js`, `ui/editor_settings_view.js`: Per-pane rendering, event wiring, DOM builders, dual-pane tab/tree model, pane state reset/promotion transfer helpers, pure v1 session-state capture and disk-catalog reconciliation, pure helpers, zero-shift Raw `.nom` top bar/gutter/error highlight overlay, pure Tab/Enter/brace/formatter helpers, and the Editor settings view.
  - `ui/display_view.js`, `ui/editor_model.js`, `ui/block_drag.js`, `ui/file_tree_drag.js`, `ui/inline.js`, `ui/autocomplete.js`, `ui/views.js`, `ui/context_menu_items.js`, `ui/app-base.css`: Entity-blind Display/Edit frame delegating to `shell.nomViews` with generic fallback, block/file drag controllers, canonical `NOM-ADDR-001` inline parsing/autocomplete, Raw/block context menus, side-panel views, and plugin stylesheet.
- `plugins/core/app-log/ui/`: `app-log.js`, `log_settings_view.js`, `log_viewer.js`, `app-log.css`.
- `plugins/core/mermaid/`: Optional zero-permission Core block plugin (`plugin.nom`, `rulesets/mermaid.nom` defining `mermaid_diagram`, `ui/{mermaid-block.js,mermaid-block.css,mermaid_engine.js,mermaid_svg_sanitize.js,mermaid-sandbox.html,mermaid-sandbox.js}`, and `vendor/` containing verbatim `mermaid@12.4.1` ESM chunks + `THIRD_PARTY_NOTICES.json`).
- `plugins/core/pdf/`: `ui/pdf-viewer.js`, `ui/pdf-viewer.css`, and excluded `wasm/` crate (`scripts/build-plugin-wasm.sh`).

## 5. Platform Overlays, Build Layout, Tests, and Tooling (`platforms/`, `tests/`, `scripts/`)

- `platforms/android/`: Tracked Android source overlay (`AndroidManifest.xml`, `MainActivity.kt`, `res/xml/file_paths.xml`, `res/values*/{colors,themes}.xml`) synced into disposable `crates/stratomicon-app/gen/android/` during APK builds.
- `.cargo/config.toml`, `build/`, `dist/`: Relocates intermediate Cargo artifacts to `build/cargo/`, WASM builds to `build/wasm/`, and finished packages (`.apk`, `.nomp`) to `dist/<platform>/`.
- `stratomicon.code-workspace`: VS Code workspace configuration (hygiene settings, `rust-analyzer` linked projects and exclusions, JS ESM preferences, verification/build/run tasks, and CodeLLDB/Node debug launches); kept synchronized with workspace crates, Core plugins, excluded Rust manifests, `vendor/` dirs, binaries, and scripts.
- `tests/frontend/helpers/{mock_dom,shell_harness,app_base_harness}.mjs`: Shared Mock DOM and transport harnesses.
- `tests/frontend/*.test.mjs`: Feature-scoped frontend test suites run via `node --test tests/frontend/*.test.mjs`.
- `scripts/verify.sh`: Unified verification runner (`--fast` for rules/fmt/node/tsc; default for full workspace and excluded plugin WASM crate gates).
- `scripts/check-rules.py`: Automated hygiene, spec draft/final versioning (`P-SPEC-DRAFT`), `plugins/{core,examples}/<id>/vendor/` `THIRD_PARTY_NOTICES.json` SHA-256 and SPDX verification, Rust internal module DAG (`crate::`/`self::`/`super::`) and ES-module DAG cycle detection, import order, forbidden sink/macro/`#[allow]`, `AGENTS.md` size, Tauri command parity, and `stratomicon.code-workspace` parity checks across workspace crates and plugin Rust crates.
- `scripts/install-linux.sh`, `scripts/build-android-apk.sh`, `scripts/build-plugin-wasm.sh`, `scripts/pack-plugin.sh`: Linux desktop install/update/uninstall (`~/.local` or `--system` `/usr/local`), Android APK build/signing (`dist/android/`), Core WASM build (`build/wasm/`), and deterministic `.nomp` packaging (`dist/plugins/`).

## 6. Vertical-Slice Change Checklists

### Adding a New `CoreApi` Command
1. Domain logic + `CoreApi` method in `crates/stratomicon-core/src/api/<domain>.rs` (and tests in `crates/stratomicon-core/tests/api_<domain>.rs`).
2. Shared wire DTO in `crates/stratomicon-protocol/src/<domain>.rs` + synchronized bridge method in `crates/stratomicon-protocol/src/bridge/<domain>.rs` (re-exported in `stratomicon-protocol/src/lib.rs`).
3. `#[tauri::command]` in `crates/stratomicon-app/src/commands/<domain>.rs` calling `state.core().<method>(...)` (or adding an `AppState` hook in `ipc.rs` only when desktop watchers/server require it) + register in `crates/stratomicon-app/src/commands/mod.rs`.
4. Route in `crates/stratomicon-server/src/http/<domain>.rs` calling `state.core().<method>(...)` (or adding a `ServerState` guard in `state.rs` for remote vault-switch locking) and MCP tool in `crates/stratomicon-server/src/mcp/tools.rs` only if permitted by security policy.
5. Frontend normalizer in `frontend/transport_normalizers.js`, HTTP call in `frontend/transport_http.js`, Tauri invoke in `frontend/transport_tauri.js`, type in `frontend/contracts.d.ts`, and parity test in `tests/frontend/transport.test.mjs`.

### Adding a New `config.nom` Option
1. Schema default/validation in `crates/stratomicon-core/src/config/{types,validation,codec,mutate}.rs`.
2. Core reaction in `crates/stratomicon-core/src/api/config.rs` (or `plugins.rs`/`logging.rs`) + `CoreEvent::ConfigChanged` emission.
3. UI control in `frontend/settings_view.js`, `frontend/file_handling_view.js`, or plugin settings view (`app-base/ui/editor_settings_view.js`, `app-log/ui/log_settings_view.js`).
4. Spec sync in a new `docs/specs/strat-config-spec-<X.Y.Z>-draft.md` (`P-SPEC-DRAFT`; never edit finalized specs in place).

### Adding a New `.nom` Entity or Block Type (Core or External Plugin)
1. Author a `STRAT-RULESET 0.5.0` `.nom` ruleset file (for example `rulesets/<domain>.nom`) declaring `entity_rule`, `block_rule`, and optional `sub_block_rule` blocks (`stratomicon-core` and `stratomicon-protocol` require zero changes).
2. Declare `ruleset_file` in `plugin.nom` (`STRAT-PLUGIN 0.3.0`). Ruleset-only plugins work immediately via `app-base`'s `ActiveSchema`-driven generic view (`schema_form_view.js`).
3. Optionally declare `entity_handler` / `block_handler` blocks in `plugin.nom` and implement vanilla Web Components (`setPluginContext` / `updateNomContext` / `disconnectedCallback`) loaded via `shell.nomViews`.
4. Add unit and integration tests covering `ActiveSchema` scaffolding, Layer 2 validation, `NOM-EXT-001` extra-field preservation, and component interactions.
5. For bundled Core plugins (or new workspace crates, excluded WASM crates, `vendor/` dirs, binaries, or scripts), sync `stratomicon.code-workspace` (`rust-analyzer.linkedProjects`, `rust-analyzer.files.exclude`, `tasks`, and `launch`) and verify with `scripts/verify.sh`.
