# Stratomicon Codebase Map

Quick-orientation index for specifications, crates, frontend modules, core plugins, tests, and vertical-slice change checklists. Keep this file synchronized when adding or moving workspace modules.

## 1. Documentation (`docs/`)

All project documentation, specifications, architecture records, guides, and future decision records (`docs/decisions/`) live under `docs/` (only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` when present remain outside `docs/`):

- `docs/architecture.md`: Vision, core principles, platform scope, crate boundaries, transport/storage model, baselines, and open design boundaries.
- `docs/codebase-map.md`: This file.
- `docs/specs/nom-base-spec-1.0.0.md`: Universal rule-blind `NOM Base 1.0.0` Layer 1 grammar, four-level AST, Base62 Entity IDs, sibling Block IDs, UTC revision timestamps, `deleted` tombstones, canonical addressing, resource bounds, and byte-exact serialization.
- `docs/specs/nom-sync-spec-1.0.0.md`: `NOM Sync 1.0.0` revision advancement, tombstone retention/expiry, and six-step deterministic reconciliation.
- `docs/specs/strat-ruleset-spec-0.5.0.md`: `STRAT-RULESET 0.5.0` declarative Layer 2 meta-schema, 13 regex-free primitives, namespace isolation, deterministic compilation, `check_ruleset`, pure validation, and Schema Introspection.
- `docs/specs/strat-config-spec-0.8.0.md`: `STRAT-CONFIG 0.8.0` three-tier `config.nom` entity schema, plugin config ownership, quotas, secret hygiene, and sync merge extension.
- `docs/specs/strat-plugin-spec-0.2.0.md`: `STRAT-PLUGIN 0.2.0` plugin runtime, `NOM 1.0.0` `plugin.nom` (`ruleset_file`, `config_section`, `bottom_panel`), directory/`.nomp` packaging, SemVer precedence, SHA-256 whitelist, risk/trust policy, active-plugin ruleset delivery, file routing, sync contracts, and WASM ABI v1.
- `docs/specs/core-state-events.md`: Single-vault state machine, deterministic teardown, `EventBus`, embedded vault-switch lock, and IPC/SSE reactive delivery.
- `docs/specs/logging.md`: Unified core/plugin structured logging, secret sanitization, `7`-day/`5`-file retention, Clear/Disable deletion, and `app-log`.
- `docs/specs/ui-framework.md`: Seven-region vanilla App Shell, desktop Titlebar/Right panel chrome, active-plugin side and bottom panels, `ribbon_bottom`, `app-base`, and `app-log`.
- `docs/specs/server-mcp.md`: `stratomicon-server` HTTP/SSE API, MCP JSON-RPC 2.0 (Streamable HTTP and `stdio`), security controls, CLI flags, and env vars.
- `docs/guides/plugins.md`: App Shell visual slot map, panel/scoping rules, plugin authoring walkthrough, and reference build/test/packaging guides for `pdf` and `mock-external`.
- `docs/assets/app-shell-layout.svg`: Visual seven-region App Shell, panel ownership, Settings modal, and mobile drawer diagram embedded by `docs/guides/plugins.md` and `docs/specs/ui-framework.md`.

## 2. Rust Workspace (`crates/`)

Strict unidirectional DAG: `stratomicon-library` -> `stratomicon-plugin` -> `stratomicon-core` -> `stratomicon-protocol` -> `stratomicon-server` / `stratomicon-app`.

### `crates/stratomicon-library/src/` (DAG rank 0, `std`-only)
- `base64.rs`: RFC 4648 Base64 encoding.
- `identifier.rs`: Canonical lowercase identifier, `<plugin_id>`/`<namespace>`/`<section>` suffix, and HTML custom-element tag validation.
- `nom_base/{mod,model,parser,serializer}.rs`: Shared rule-blind `NOM Base 1.0.0` Layer 1 AST (with span-insensitive `NOM-MODEL-003` equality and 1-based `SourceSpan`s), single-pass `O(N)` parser, and canonical byte serializer.
- `nom_id.rs`: `NOM Base 1.0.0` Base62 Entity/Vault ID and Block ID generators/validators, directive validation, and canonical node address parsing.
- `path.rs`: Pure vault-relative path segment, control/BiDi, unsafe-pattern, MIME type, and folder name validation, stem/extension splitting, and file/folder move/rename path composition.
- `sha256.rs`: FIPS 180-4 SHA-256, `CanonicalDigestHasher`, and constant-time comparison.
- `time.rs`: UTC ISO-8601, strict `NOM-TYPE-001` `NomUtcTimestamp`, `is_valid_nom_date`, and calendar date arithmetic.
- `uri.rs`: Strict UTF-8 percent-decoding, truthy environment flag parsing, and UTF-8 boundary truncation.

### `crates/stratomicon-plugin/src/` (Transport-agnostic plugin runtime)
- `manifest_types.rs`: `PluginManifest`, `PluginPermission`, `UiRegion` (including `BottomPanel`), `UiSlotSpec`, `FileHandlerSpec`, `RulesetDeclSpec`, `ConfigSectionSpec`, `ConfigTierPolicy`, `WasmMode`, and path/identifier validators.
- `manifest.rs`: `STRAT-PLUGIN 0.2.0` `plugin.nom` parser built directly on `stratomicon_library::nom_base`.
- `package.rs`: Unpacked directory and `.nomp` ZIP archive reader with bounded streaming and SHA-256 package hashing.
- `version.rs`: SemVer 2.0.0 parsing and comparison.
- `security.rs`: Risk classification (`Low`/`Medium`/`High`) and `PluginTrustPolicy`.
- `whitelist.rs`: `CorePluginWhitelist`, `CorePluginLoadReport`, and SHA-256 Core candidate verification.
- `file_routing.rs`, `classifier.rs`: Known-extension catalog and 4-stage file dispatch classifier.
- `sync_contract.rs`: Declarative sync rules and sync hook contracts.
- `wasm_runtime.rs`: Sandboxed `wasmi` ABI v1 engine.
- `registry.rs`: `PluginRegistry` orchestrating Core/external plugin loading, staged atomic reloads, and command/hook invocation.
- `error.rs`: Typed `PluginError` hierarchy.

### `crates/stratomicon-core/src/` (Passive isolated core behind `CoreApi`)
- `lib.rs`: Crate root exposing only `CoreApi`, `RuntimeStatus`, and domain contract types.
- `api/mod.rs`: `CoreApi` struct, constructor, and shared internal helpers.
- `api/vault.rs`: Vault open/close/create/rename/move/remove and runtime status.
- `api/documents.rs`: Document CRUD, move, folder creation/rename (`rename_folder` and `file:write`-gated `plugin_rename_folder`), and `SQLite` index rebuild.
- `api/files.rs`: Non-`.nom` file opening, unified `.nom`/non-`.nom` file move/rename (`move_vault_file` and `file:write`-gated `plugin_move_vault_file`), raw/base64 access, file handler preferences, and sync rules.
- `api/config.rs`: `config.nom` persistence and capability-gated plugin config mediation.
- `api/plugins.rs`: Core/external plugin loading, active-plugin `STRAT-RULESET 0.5.0` recompilation, config tier-policy lookup, policy persistence, asset reads, and WASM execution mediation.
- `api/ruleset.rs`: Pure `STRAT-RULESET 0.5.0` authoring checks (`check_ruleset_nom`), stateless registry compilation, read-only validation, and active `CompiledRegistry` Schema Introspection.
- `api/logging.rs`: Core/plugin diagnostic logging, secret redaction, and file retention triggers.
- `api/events.rs`: `EventBus` subscriptions, replay, mutation source scoping, and `reconcile_external_file_change`.
- `ruleset/{mod,diagnostics,model,registry,primitives,arg_parser,meta_parser,compiler,validator}.rs`: Pure, I/O-free `STRAT-RULESET 0.5.0` compiler (`compile`, `check_ruleset`), 13 `O(L)` regex-free primitives, immutable `CompiledRegistry` introspector, and read-only Layer 2 validator (`validate`).
- `nom_diagnostic.rs`, `nom_lexer.rs`, `nom_parser.rs`, `nom_serializer.rs`, `inline.rs`, `model.rs`: Deprecated legacy pre-1.0 `.nom` document processing modules kept temporarily until full `NOM Base 1.0.0` document migration.
- `index.rs`, `vault.rs`, `vault_registry.rs`, `starter_vault.rs`: `rayon`-parallel `SQLite` index, vault filesystem service, and Base62 vault registry.
- `config.rs`, `config_nom.rs`, `config_types.rs`, `config_parser.rs`: `STRAT-CONFIG 0.8.0` codec on `nom_base` (`config_nom.rs`), pure config model (`config_types.rs`), `config.nom` store with one-time legacy pre-1.0 migration (`config.rs`, deprecated `config_parser.rs`).
- `files.rs`, `fs_util.rs`, `events.rs`, `logging.rs`, `logging_store.rs`, `runtime.rs`, `error.rs`: File helpers, shared atomic UTF-8 file persistence (`fs_util.rs`), reactive event bus, diagnostic logger store, session state machine, and `CoreError`.

### `crates/stratomicon-protocol/src/` (Shared wire DTOs)
- `lib.rs`: Crate root exporting `ErrorEnvelopeDto` and all domain DTO modules.
- `config.rs`: `ConfigScopeDto`, `ConfigSnapshotDto`, and JSON/config value converters.
- `documents.rs`: `NomDocumentDto`, `NomBlockDto`, `BlockPayloadDto`, `DocumentDetailDto`, `DocumentSummaryDto`, `DocumentFilterDto`, `CreateDocumentRequestDto`, `IndexStatsDto`, `NomDiagnosticDto`, `RawNomSaveResultDto`, `RawNomValidationDto`, link and query DTOs.
- `events.rs`: `CoreEventDto`, `CoreEventEnvelopeDto`.
- `files.rs`: `MovedVaultFileDto`, `RenamedFolderDto`, `OpenedVaultFileDto`, `VaultFileEntryDto`, `VaultBinaryFileDto`, `RawTextFileDetailDto`, file handler DTOs.
- `logging.rs`: `LogSnapshotDto`, `LogLineEntryDto`, `LogMetadataDto`, `LogRecordResponseDto`.
- `plugins.rs`: `PluginDescriptorDto` (including `wasm_approved`, `config_sections`, and `rulesets`).
- `vault.rs`: `VaultSnapshotDto`, `VaultRegistrySnapshotDto`, `VaultMutationResultDto`, `VaultEntryDto`, `RuntimeStatusDto`, `ServerStatusDto`.

### `crates/stratomicon-server/src/` (`axum` HTTP/SSE + MCP server)
- `main.rs`, `lib.rs`, `config.rs`, `security.rs`, `error.rs`: CLI entry, loopback CORS/Bearer auth, and `ServerError`.
- `state.rs`: Thread-safe `ServerState` wrapping `Arc<Mutex<CoreApi>>` and MCP sessions.
- `dto.rs`: Re-exports shared `stratomicon-protocol` DTOs.
- `events.rs`: Bounded SSE stream bridge (`/api/events`).
- `http/mod.rs`: Router assembly, auth/CORS middleware, `/health`, `/api/events`, `/mcp`, and static frontend hosting.
- `http/{vaults,documents,files,plugins,config_logs}.rs`: Domain REST route handlers.
- `mcp.rs`, `mcp_tools.rs`, `mcp_resources.rs`, `stdio.rs`: MCP JSON-RPC 2.0 dispatcher, tools, resources, prompts, and bounded stdio loop.

### `crates/stratomicon-app/src/` (Tauri v2 shell for Windows, Linux, Android)
- Crate root `build.rs` plus `src/core_whitelist.rs`, `src/core_bundle.rs`: Compile-time SHA-256 Core plugin whitelist, embedded Core plugin bundle generator, and atomic app-local materialization for Android and standalone installs.
- `lib.rs`, `main.rs`: Tauri runtime bootstrap, plugin registration, and URI protocol hook.
- `dto.rs`, `error.rs`: Re-exports `stratomicon-protocol` DTOs plus app-only `WindowStateDto`, `PlatformCapabilitiesDto`, file picker DTOs, and `IpcError` backed by `ErrorEnvelopeDto`.
- `ipc.rs`: `AppState` bridging `CoreApi` and embedded desktop server.
- `commands/{mod,vault,documents,files,config_logs,plugins,platform_window}.rs`: All `#[tauri::command]` handlers grouped by domain.
- `platform_os.rs`: Native file/folder choosers and external OS handoff (`tauri-plugin-dialog`, `tauri-plugin-opener`).
- `protocol.rs`: Contained `stratomicon-plugin://` asset resolver.
- `server_manager.rs`: Desktop-only embedded `stratomicon-server` lifecycle controller.

## 3. Frontend App Shell (`frontend/`)

- `index.html`, `styles.css`, `app.js`: Minimal App Shell markup, styles, and bootstrap entry point (Regions 1 to 6 wired; Region 7 `bottom_panel` specified in `docs/specs/ui-framework.md`).
- `contracts.d.ts` + root `jsconfig.json`: Ambient static JSDoc/TS contracts checked via `tsc --noEmit -p jsconfig.json`.
- `transport.js`, `transport_http.js`, `transport_tauri.js`, `transport_normalizers.js`: Transport factory, HTTP/SSE client, Tauri IPC client, and payload normalizers.
- `plugin_sandbox.js`: Capability-scoped `ScopedPluginTransport`, `PluginConfigApi`, `PluginFilesApi`, and reserved Shell event-topic guards enforcing per-plugin manifest permissions and identity pinning.
- `shell_host.js`, `shell_viewport.js`, `shell_dom.js`, `shell_tabs.js`, `shell_tab_drag.js`, `viewport_split_resize.js`, `shell_plugins.js`, `shell_events.js`: App Shell host orchestrator, Region 5 viewport/vertical-split/focus controller, DOM helpers, dual-pane titlebar tabs (`onContextMenu`, `onMoveTab`), pointer tab drag-and-drop, session-only split divider resize controller, plugin loader/API factory with host-tracked teardown, and reactive `CoreEvent` bridge.
- `vault_view.js`, `brand_logo.js`, `settings_view.js`, `plugins_view.js`, `file_handling_view.js`, `file_views.js`, `context_menu.js`, `panel_resize.js`, `shell_icons.js`: Shell modals, fallback file views, context menu, and layout resize controller.

## 4. Bundled Core Plugins (`plugins/core/`)

- `plugins/core/app-base/ui/`:
  - `app-base.js`: Mandatory workspace plugin entry (`activate`) wiring regions, Editor settings, and controllers.
  - `save_controller.js`, `inline_controller.js`, `navigation_controller.js`, `explorer_controller.js`, `file_actions.js`, `reactive_sync.js`: Domain UI controllers (including manual-save Raw `.nom` persistence, formatting, revert, and editor config sync) and vault file/folder move, inline rename, and desktop explorer reveal actions.
  - `workspace_renderer.js`, `workspace_bindings.js`, `workspace_dom.js`, `workspace_model.js`, `workspace_pane_state.js`, `workspace_helpers.js`, `raw_editor.js`, `raw_editor_editing.js`, `editor_settings_view.js`: Per-pane rendering, event wiring, DOM builders, dual-pane tab/tree model, pane state reset/promotion transfer helpers, pure helpers, zero-shift Raw `.nom` top bar/gutter/error highlight overlay, pure Tab/Enter/brace/formatter helpers, and the Editor settings view.
  - `display_view.js`, `block_editors.js`, `editor_model.js`, `block_drag.js`, `file_tree_drag.js`, `inline.js`, `autocomplete.js`, `views.js`, `context_menu_items.js`, `app-base.css`: Block display/editing, block/file drag controllers, inline parsing, Raw/block context menus, side-panel views, and plugin stylesheet.
- `plugins/core/app-log/ui/`: `app-log.js`, `log_settings_view.js`, `log_viewer.js`, `app-log.css`.
- `plugins/core/pdf/`: `ui/pdf-viewer.js`, `ui/pdf-viewer.css`, and excluded `wasm/` crate (`scripts/build-plugin-wasm.sh`).

## 5. Platform Overlays, Build Layout, Tests, and Tooling (`platforms/`, `tests/`, `scripts/`)

- `platforms/android/`: Tracked Android source overlay (`AndroidManifest.xml`, `MainActivity.kt`, `res/xml/file_paths.xml`, `res/values*/{colors,themes}.xml`) synced into disposable `crates/stratomicon-app/gen/android/` during APK builds.
- `.cargo/config.toml`, `build/`, `dist/`: Relocates intermediate Cargo artifacts to `build/cargo/`, WASM builds to `build/wasm/`, and finished packages (`.apk`, `.nomp`) to `dist/<platform>/`.
- `tests/frontend/helpers/{mock_dom,shell_harness,app_base_harness}.mjs`: Shared Mock DOM and transport harnesses.
- `tests/frontend/*.test.mjs`: Feature-scoped frontend test suites run via `node --test tests/frontend/*.test.mjs`.
- `scripts/verify.sh`: Unified verification runner (`--fast` for rules/fmt/node/tsc; default for full workspace gates).
- `scripts/check-rules.py`: Automated hygiene, Rust internal module DAG and ES-module DAG cycle detection, forbidden sink, `AGENTS.md` size, and Tauri command parity checks.
- `scripts/install-linux.sh`, `scripts/build-android-apk.sh`, `scripts/build-plugin-wasm.sh`, `scripts/pack-plugin.sh`: Linux desktop install/update/uninstall (`~/.local` or `--system` `/usr/local`), Android APK build/signing (`dist/android/`), Core WASM build (`build/wasm/`), and deterministic `.nomp` packaging (`dist/plugins/`).

## 6. Vertical-Slice Change Checklists

### Adding a New `CoreApi` Command
1. Domain logic + `CoreApi` method in `crates/stratomicon-core/src/api/<domain>.rs` (and tests in `crates/stratomicon-core/tests/api_isolation.rs`).
2. Shared wire DTO in `crates/stratomicon-protocol/src/<domain>.rs` (re-exported in `lib.rs`, `stratomicon-app/src/dto.rs`, `stratomicon-server/src/dto.rs`).
3. Tauri IPC wrapper in `crates/stratomicon-app/src/ipc.rs` + `#[tauri::command]` in `crates/stratomicon-app/src/commands/<domain>.rs` + register in `crates/stratomicon-app/src/lib.rs`.
4. HTTP wrapper in `crates/stratomicon-server/src/state.rs` + route in `crates/stratomicon-server/src/http/<domain>.rs` (and MCP tool in `mcp_tools.rs` only if permitted by security policy).
5. Frontend normalizer in `frontend/transport_normalizers.js`, HTTP call in `frontend/transport_http.js`, Tauri invoke in `frontend/transport_tauri.js`, type in `frontend/contracts.d.ts`, and parity test in `tests/frontend/transport.test.mjs`.

### Adding a New `config.nom` Option
1. Schema default/validation in `crates/stratomicon-core/src/config.rs` (and parser if syntax changes in `config_parser.rs`).
2. Core reaction in `crates/stratomicon-core/src/api/config.rs` (or `plugins.rs`/`logging.rs`) + `CoreEvent::ConfigChanged` emission.
3. UI control in `frontend/settings_view.js`, `frontend/file_handling_view.js`, or plugin settings view (`app-base/ui/editor_settings_view.js`, `app-log/ui/log_settings_view.js`).
4. Spec sync in `docs/specs/strat-config-spec-0.8.0.md`.

### Adding a New `.nom` Block Type
1. Update `docs/specs/nom.md` first (`nom-spec-workflow`).
2. Model, parser, serializer, and `SQLite` projection in `crates/stratomicon-core/src/{model,nom_parser,nom_serializer,index}.rs`.
3. Wire DTO variant in `crates/stratomicon-protocol/src/documents.rs`.
4. Frontend model, renderer, and inline editor in `plugins/core/app-base/ui/{editor_model,display_view,block_editors,inline_controller}.js` + `frontend/contracts.d.ts`.
