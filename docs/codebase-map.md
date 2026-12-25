# Stratomicon Codebase Map

**Category:** Internal Architecture (Flexible) ([Specification Governance](spec-governance.md))

Quick-orientation index for specifications, crates, frontend modules, core plugins, tests, and vertical-slice checklists. Keep this file synchronized when adding or moving workspace modules.

## 1. Documentation (`docs/`)

All descriptive documentation lives under `docs/` (only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` stay outside `docs/`). Authoritative stability tiers and full document summaries live in [`docs/spec-governance.md`](spec-governance.md):

- **Category 1 (Public Standards):** `docs/specs/nom-base-spec-1.0.0.md`, `docs/specs/nom-sync-spec-1.0.0.md`.
- **Category 2 (Extension Contracts):** `docs/specs/{strat-ruleset-spec-0.5.0,strat-config-spec-0.9.0,strat-plugin-spec-0.4.0,strat-document-spec-0.2.0,strat-ui-kit-spec-0.1.0,strat-server-mcp-spec-0.3.0}.md`, `docs/contracts/api-contract.json`.
- **Category 3 (Internal Architecture, Flexible):** `docs/{spec-governance,architecture,codebase-map}.md`, `docs/contracts/api-overview.md`, `docs/specs/{strat-core-state-events-spec-0.2.0,strat-logging-spec-0.2.0,strat-ui-framework-spec-0.2.0,strat-ui-design-spec-0.1.0}.md`, `docs/guides/{tile-shell-architecture,plugins,ui-kit,shell-and-plugin-api-reference}.md`, `docs/decisions/{0001-plugin-tiers-and-vendored-assets,0002-tile-shell-and-plugin-window-isolation}.md`, and `docs/assets/*.svg` (9 diagrams; Section 1.1 below).

### 1.1 Visual Architecture Diagrams (`docs/assets/*.svg`) Ownership and Change-Trigger Matrix

Whenever a code, manifest, or specification change alters behavior, boundaries, or layouts under any listed **Update Triggers** path, inspect and update the mapped SVG in the same change set. `scripts/check-rules.py` enforces XML well-formedness, accessibility, zero script/remote-URL leaks, non-orphan embedding, 1:1 parity between `docs/assets/*.svg`, this matrix, and `docs/spec-governance.md`, and existence of every listed trigger path.

| Diagram | Visual Scope | Embedded In | Update Triggers (Code & Specs) |
| :--- | :--- | :--- | :--- |
| [`docs/assets/workspace-crate-dag-and-transport.svg`](assets/workspace-crate-dag-and-transport.svg) | 7-crate unidirectional DAG, `CoreBridge` single-writer + parallel WAL readers, Tauri IPC vs HTTP/SSE vs MCP `2026-07-28`. | `docs/architecture.md` | `Cargo.toml`, `crates/stratomicon-protocol/src/bridge/`, `crates/stratomicon-server/src/`, `crates/stratomicon-app/src/commands/`, `frontend/transport.js`, `docs/contracts/api-contract.json` |
| [`docs/assets/nom-data-model-and-layers.svg`](assets/nom-data-model-and-layers.svg) | Annotated `.nom` file, Layer 1 `NOM Base` vs Layer 2 `STRAT-RULESET`, disposable `SQLite` v6 `FTS5` cache, path-independent Base62 links. | `docs/architecture.md` | `crates/stratomicon-library/src/nom_base/`, `crates/stratomicon-ruleset/src/`, `crates/stratomicon-core/src/storage/index/`, `crates/stratomicon-core/src/query_engine/`, `plugins/core/app-docs/rulesets/document.nom` |
| [`docs/assets/mutation-pipeline-and-events.svg`](assets/mutation-pipeline-and-events.svg) | Five-stage `MutationCoordinator`, OCC `sha256`, `index-recovery.json`, fault-isolated `HistoryStore`, `EventBus` fan-out, `vault_epoch`. | `docs/architecture.md`, `docs/specs/strat-core-state-events-spec-0.2.0.md` | `crates/stratomicon-core/src/mutation/`, `crates/stratomicon-core/src/events.rs`, `crates/stratomicon-core/src/history/`, `crates/stratomicon-core/src/storage/index/ledger.rs`, `crates/stratomicon-server/src/events.rs`, `crates/stratomicon-app/src/bootstrap.rs` |
| [`docs/assets/storage-config-and-sync.svg`](assets/storage-config-and-sync.svg) | Synced vs strictly local boundaries, 3-tier `config.nom` & 6-level precedence, hardened RFC 4918 WebDAV & `NOM Sync 1.0.0` cycle. | `docs/architecture.md` | `crates/stratomicon-core/src/config/`, `crates/stratomicon-core/src/sync/`, `crates/stratomicon-core/src/workspace_state/`, `crates/stratomicon-core/src/logging/`, `plugins/core/app-sync/plugin.nom`, `platforms/android/AndroidManifest.xml` |
| [`docs/assets/app-shell-layout.svg`](assets/app-shell-layout.svg) | 3-region Tile App Shell (Ribbon, Top Bar, Tiling Stage), bottom-right Undo toasts, container drawers, `< 640px` mobile bar. | `docs/guides/tile-shell-architecture.md`, `docs/guides/plugins.md` | `frontend/index.html`, `frontend/top_bar.js`, `frontend/ribbon_bar.js`, `frontend/responsive_policy.js`, `frontend/shell_toasts.js`, `frontend/styles/tile_shell.css` |
| [`docs/assets/tile-interactions-and-window-modes.svg`](assets/tile-interactions-and-window-modes.svg) | 6-zone drag-and-drop, `16px` outer root dock, `window_mode multi` vs `single`, entity-blind `shell.openEntity` capability routing. | `docs/guides/tile-shell-architecture.md`, `docs/guides/plugins.md` | `frontend/tile_drag_controller.js`, `frontend/layout_solver.js`, `frontend/workspace_store.js`, `frontend/shell_plugin_registrars.js`, `plugins/core/app-docs/plugin.nom`, `plugins/core/app-log/plugin.nom` |
| [`docs/assets/bsp-flat-dom-projection.svg`](assets/bsp-flat-dom-projection.svg) | Logical BSP tree to flat `.tile-stage-windows` DOM projection preventing `<iframe>` reloads and preserving editor state. | `docs/guides/tile-shell-architecture.md` | `frontend/bsp_tree.js`, `frontend/layout_solver.js`, `frontend/tiling_stage.js`, `frontend/shell_session_state.js`, `frontend/workspace_store.js` |
| [`docs/assets/window-mini-shell-and-ui-kit.svg`](assets/window-mini-shell-and-ui-kit.svg) | Zoomed `WindowShell` mini-shell, header/drawer breakpoints, Framed Card, `STRAT-UI` Dark/Light tokens, 7 `context.ui` namespaces, `UI_Z_INDEX`. | `docs/guides/tile-shell-architecture.md`, `docs/guides/ui-kit.md`, `docs/guides/shell-and-plugin-api-reference.md` | `frontend/window_shell.js`, `frontend/styles/window_shell.css`, `frontend/styles/tokens.css`, `frontend/stratomicon-ui/`, `docs/specs/strat-ui-design-spec-0.1.0.md` |
| [`docs/assets/plugin-isolation-architecture.svg`](assets/plugin-isolation-architecture.svg) | 4 plugin execution models, `<iframe sandbox="allow-scripts">` & `wasmi` isolation walls, frozen plugin abstractions, protected Host Core. | `docs/guides/tile-shell-architecture.md`, `docs/guides/plugins.md`, `docs/guides/shell-and-plugin-api-reference.md` | `crates/stratomicon-plugin/src/`, `frontend/plugin_sandbox.js`, `frontend/plugin_iframe_host.js`, `frontend/plugin_iframe_rpc.js`, `frontend/shell_declarative_views.js`, `crates/stratomicon-app/build.rs` |

## 2. Rust Workspace (`crates/`)

Unidirectional DAG: `stratomicon-library` -> `stratomicon-plugin` / `stratomicon-ruleset` -> `stratomicon-core` -> `stratomicon-protocol` -> `stratomicon-server` / `stratomicon-app`. Shared deps live under `[workspace.dependencies]` in root `Cargo.toml`.

### `crates/stratomicon-library/src/` (Rank 0, `std`-only)
- `lib.rs`: Public primitive re-exports.
- `base64.rs`, `http.rs`, `identifier.rs`, `nom_id.rs`, `path.rs`, `semver.rs`, `sha256.rs`, `uri.rs`: Strict Base64, RFC 9110 `If-None-Match`/byte `Range`/media-type/MCP sentinel helpers, identifier/tag validation, Base62 IDs/addresses, vault-relative paths/MIME, SemVer 2.0.0, FIPS 180-4 SHA-256/`CanonicalDigestHasher`/constant-time eq, percent-decoding/single-line sanitization/UTF-8 truncation.
- `nom_base/{mod,model,lexer,parser,serializer}.rs`: Rule-blind `NOM Base 1.0.0` Layer 1 AST, lexer, single-pass parser, canonical serializer.
- `time/{mod,calendar,nom_timestamp,utc_timestamp}.rs`: Calendar math, strict `NOM-TYPE-001` `NomUtcTimestamp`, and UTC ISO-8601 formatting/parsing.

### `crates/stratomicon-plugin/src/` (Rank 1, transport-agnostic plugin runtime)
- `lib.rs`, `error.rs`, `security.rs`, `sync_contract.rs`: Facade re-exports, typed `PluginError`, risk classification & `PluginTrustPolicy`, sync rules/hooks.
- `manifest/{mod,types,paths,validate,parser}.rs` + `manifest/blocks/{mod,args,ui_blocks,handler_blocks,runtime_blocks}.rs`: `plugin.nom` AST model, runtime path rules, validators, block decoders, top-level parser.
- `package/{mod,archive,zip_codec,directory,version,whitelist}.rs`: `.nomp` ZIP reader/codec, unpacked dir scanner/hasher, `PluginVersion` (backed by `stratomicon_library::semver`), `CorePluginWhitelist`.
- `registry/{mod,store,types,discovery,assets,dispatch}.rs`: `PluginRegistry` discovery, SemVer precedence, atomic reload, bounded asset/seed/ruleset reads, dispatch.
- `routing/{mod,file,nom,classifier}.rs`: Extension catalog, `STRAT-PLUGIN-019` `.nom` handler resolution, 4-stage file classifier.
- `views/{mod,types,validate,parser}.rs`: `NOM Base 1.0.0` declarative view model, strict allowlist validator (`table`/`list`/`board`, 6 cell renderers, 3 safe actions), non-crashing `DeclarativeViewDiagnostic`, and parser (`STRAT-PLUGIN-021`).
- `wasm_runtime/{mod,abi,cache,host_fs,wasmi_engine}.rs`: `WasmEngine` ABI v2, generation-guarded LRU module cache, read-only streaming file slice host imports, cached-linker `WasmiEngine`.

### `crates/stratomicon-ruleset/src/` (Rank 1, pure I/O-free `STRAT-RULESET 0.5.0`)
- `lib.rs`, `model.rs`, `diagnostics.rs`: Facade (`compile`, `check_ruleset`, `validate`), rule AST, compile error & validation diagnostic codes.
- `primitives/{mod,parsers,validate}.rs`: 13 regex-free `O(L)` primitive validators and default token parsers.
- `arg_parser/{mod,sink,raw_capture,field_block,slot,constraints}.rs`: `ErrorSink`, field/slot collection, cardinality, enum/length/range/default/rest resolution.
- `meta_parser/{mod,types,header,rule_blocks,field_parsers}.rs`: Ruleset header, rule block builders, target/field parsers.
- `compiler/{mod,pipeline,rooting,conflicts}.rs` + `registry/{mod,rules}.rs`: Multi-ruleset compilation pipeline, rooting, conflict checks, immutable `CompiledRegistry`.
- `validator/{mod,context,fields,tree}.rs`: Read-only Layer 2 validator, inline counters, field/slot validation, block-tree traversal.

### `crates/stratomicon-core/src/` (Rank 2, passive entity-blind core behind `CoreApi`)
- `lib.rs`, `change_group.rs`, `clock.rs`, `index_health.rs`, `revision.rs`, `fs_util.rs`, `events.rs`, `runtime.rs`, `error.rs`: `CoreApi` exports, `ChangeGroup` models, injectable UTC clocks, `IndexHealth*`, `sha256:` `Revision`, atomic/bounded `fs_util`, `EventBus`, `CoreSession`, `CoreError`.
- `api/{mod,change_groups,vault,entities,files,file_handlers,history,config,plugins,plugin_wasm,ruleset,logging,events,sync,webdav_sync,workspace_state}.rs`: Thin public `CoreApi` domain facades over internal services and `MutationCoordinator`.
- `query_engine/{mod,model,validate,compiler,view_compiler}.rs`: Entity-blind `VaultQuery` AST, bounded validator, parameterized `SQLite` SQL compiler, and `DeclarativeViewSpec -> VaultQuery` compiler.
- `history/{mod,types,store}.rs`: Device-only `<vault_root>/.stratomicon/history/` manifest + content-addressed blob store with deterministic retention pruning and exclusions.
- `mutation/{mod,types,helpers,coordinator,entity_ops,patch_ops,history_ops,sync_ops,file_ops,reconcile}.rs`: 5-stage `MutationCoordinator` write pipeline (validate, OCC guard, atomic disk + fault-isolated history, SQLite update + recovery ledger, `EventBus`/log publish, `dry_run`).
- `services/{mod,telemetry,change_group,logging,config,workspace,plugin_helpers,plugin,plugin_wasm,query,read_service,document,vault_session}.rs`: Acyclic domain services and parallel WAL `CoreReadHandle`/`CoreReadSession`.
- `config/{mod,types,validation,raw_validation,codec,mutate,builders,legacy_migration,legacy_codec,store}.rs`: `STRAT-CONFIG` model, validators, lossless codec, AST mutators, pre-1.0 migration, `ConfigStore`.
- `logging/{mod,types,sanitize,store,files}.rs`: Log types/rate-limiter, `O(N)` redactor, `LogStore` + `LogFilterGate`, daily file retention.
- `nom/{mod,model,patch,inline,diagnostic,sync}.rs`: Layer 1 domain contracts, AST block/field patcher, `NOM-ADDR-001` inline link parser, diagnostics, `NOM Sync 1.0.0` writer.
- `storage/files/{mod,types,ops,folders,file_store}.rs`: Prefix-guarded atomic `FileStore`, folder ops, ETag/Range handles.
- `storage/index/{mod,store,schema,fingerprint,extract,sync,query,query_engine_exec,read_pool,rebuild,ledger,service}.rs`: `IndexService`, `index-recovery.json` crash recovery, WAL `IndexReadPool`, `VaultQuery` exec, chunked `rayon` `SQLite` v6 `FTS5` trigram cache.
- `storage/vault/{mod,open_vault,registry}.rs`: `OpenVault`, `VaultSnapshot`, Base62 vault registry.
- `sync/{mod,error,conflict,resolution,handler,nom_reconcile,handlers_builtin,store,engine,remote,credentials,webdav_config,webdav_xml,webdav_remote,orchestrator,simulated_remote,device,simulator,verify}.rs`: Format-agnostic `SyncEngine`, RFC 4918 `WebDavRemote` (`ureq`/`rustls`, XXE-safe `PROPFIND`), conflict diff/resolution, `NomSyncHandler`/`BinaryAtomicHandler`/`PluginSyncHandlerAdapter`, `SyncLocalStore`, and multi-device `SyncSimulator`.
- `workspace_state/{mod,types,store}.rs`: Schema-v1 per-vault `workspace_state.json` store.
- `tests/`: Core API, OCC, mutation pipeline, crash recovery, index consistency, parallel WAL reads, query engine, declarative views, history, conflict resolution, multi-device sync simulator, WebDAV server/soak, and scale benchmarks (`scale_benchmarks.rs`).

### `crates/stratomicon-protocol/src/` (Rank 3, entity-blind wire DTOs & `CoreBridge`)
- `lib.rs`, `change_groups.rs`, `config.rs`, `contract.rs`, `nom_ast.rs`, `entities.rs`, `entity_patches.rs`, `events.rs`, `files.rs`, `history.rs`, `logging.rs`, `plugins.rs`, `query.rs`, `ruleset_schema.rs`, `ruleset_validation.rs`, `sync.rs`, `telemetry.rs`, `vault.rs`, `workspace_state.rs`: Shared JSON wire DTOs, embedded `ApiContract` loader, `ErrorEnvelopeDto`, pagination DTOs, `LockTelemetryRecorder`.
- `bridge/{mod,change_groups,vault,entities,files,history,plugins,config_logs,sync,workspace_state}.rs`: Thread-safe `CoreBridge` (single-writer `mutate_core`, parallel WAL `read_parallel`, off-lock WASM/index/file/sync execution, `LogFilterGate`, lock telemetry).
- `tests/{api_contract,dto_contracts,lock_contention_benchmarks,parallel_bridge_concurrency}.rs`: API contract, DTO, lock contention benchmark, and parallel concurrency suites.

### `crates/stratomicon-server/src/` (Rank 4, `axum` HTTP/SSE + MCP `2026-07-28`)
- `main.rs`, `lib.rs`, `config.rs`, `security.rs`, `error.rs`, `state.rs`, `events.rs`, `stdio.rs`: CLI entry, loopback/Host/Origin/Bearer security, `ServerError`, `ServerState`, bounded SSE & stdio loops.
- `http/{mod,middleware,mcp_http,binary,change_groups,vaults,entities,entity_patches,files,history,plugins,config_logs,sync,workspace_state}.rs`: Router, `BoundedJson<T>`, Streamable HTTP `/mcp`, binary/Range responses, REST routes.
- `mcp/{mod,protocol,resources}.rs` + `mcp/tools/{mod,schemas,executors}.rs`: Stateless MCP `2026-07-28` dispatcher, resources/prompts, 42 tool schemas & executors.
- `tests/{api_contract_parity,concurrency_conflicts,history_transport,http_api,mcp_block_ops_and_change_groups,mcp_conformance_2026_07_28,mcp_efficiency_and_hardening,mcp_protocol,pagination_telemetry,query_transport,reactive_events,sync_conflict_transport}.rs`: HTTP/MCP contract parity, conformance, efficiency/hardening, security, history, sync, query, pagination, and SSE suites.

### `crates/stratomicon-app/src/` (Rank 5, Tauri v2 shell for Windows, Linux, Android)
- Crate root `build.rs` + `src/core_plugins/{mod,bundle,whitelist}.rs`: Compile-time Core SHA-256 whitelist and embedded bundle materialization.
- `lib.rs`, `main.rs`, `bootstrap.rs`, `dto.rs`, `error.rs`, `ipc.rs`, `platform_os.rs`, `protocol.rs`, `server_manager.rs`, `window_state.rs` (plus extracted unit test modules `{ipc,platform_os,protocol}_tests.rs`): Tauri entry, runtime isolation & lag-recovering event bridge, app DTOs, `IpcError`, `AppState`, native pickers/opener/clipboard, `stratomicon-plugin://` protocol (`OPTIONS`/`Range`/`304`), desktop embedded server manager, disposable desktop `window_state.json` persistence and multi-monitor restore.
- `commands/{mod,change_groups,vault,entities,entity_patches,files,history,config_logs,plugins,platform_window,sync,system_fs,workspace_state}.rs`: `run_blocking_ipc` helper, command registration, domain `#[tauri::command]` handlers.
- `system_fs/{mod,dto,shared,desktop,desktop_tests,android_stub,runtime,jobs,watcher,read_ops,places_recents,write_ops,transfer_ops,archive_ops,archive_zip,archive_tar,trash_ops,launch_ops,linux_desktop_apps}.rs`: Desktop-only permission-gated OS filesystem, job ownership registry, coalesced watcher runtime, `.zip`/`.tar.gz` archivers, Trash, app/terminal launcher, Android stubs.

## 3. Frontend App Shell (`frontend/`)

- `index.html`, `app.js`, `styles/{tokens,tile_shell,window_shell,primitives,overlays,modals,views}.css`: Three-region Tile App Shell markup (Region A Ribbon / mobile bottom navigation, Region B Top Bar with workspaces `1..5 -> 9` and OS controls, Region C flat zero-reparent Tiling Stage + bottom-right Undo toasts), bootstrap entry, and ordered modular Theme Host stylesheets. The initial HTML displays `favicon.svg` until bootstrap completes, fails, or the shell is disposed.
- `types/{runtime_transport,nom_schema,files_system_fs,plugins_shell,stratomicon_ui}.d.ts` + root `jsconfig.json`: Ambient static JSDoc/TS contracts (`tsc --noEmit -p jsconfig.json`, zero build step).
- `stratomicon-ui/{index,components,components_controls,components_layout,dom_helpers,overlay_builders,overlay_service,pointer_drag,pointer_drag_helpers,selection_engine,shortcut_manager,theme_helpers}.js` + `stratomicon-ui/stratomicon-ui.css`: Built-in frozen `context.ui` (`STRATOMICON_UI` v`1.0.0`, 7 namespaces), injected into both Core plugins and sandboxed external iframes.
- `transport.js`, `transport_shared.js`, `transport_errors.js`, `transport_normalizers.js`, `transport_norm_{nom,query,sync,vault_files,platform}.js`, `transport_plugin_assets.js`, `transport_system_fs.js`, `transport_http.js`, `transport_http_sse.js`, `transport_tauri.js`, `transport_tauri_events.js`, `transport_tauri_system_fs.js`: Unified transport factory, shared RPC layer, domain normalizers, bounded host plugin asset text loader for sandboxed external iframes, bounded HTTP/SSE, and Tauri IPC clients.
- `plugin_sandbox.js`, `plugin_sandbox_dispatch.js`, `plugin_sandbox_system_fs.js`, `plugin_sandbox_bootstrap.js`, `plugin_iframe_rpc.js`, `plugin_iframe_host.js`, `lazy_plugin_runtime.js`, `plugin_style_registry.js`, `nom_plugin_views.js`, `file_views.js`: Scoped plugin transport/config/files/systemFs sandboxes, isolated `<iframe sandbox="allow-scripts">` host + strict-CSP bootstrap + `plugin-bridge/1` RPC dispatcher + mirrored in-iframe Window Shell drawers for external JS UI plugins, lazy runtime & generation-safe stylesheet registries, `.nom` & file-handler Web Component hosts.
- `declarative_view_query.js`, `declarative_view_renderers.js`, `declarative_view_layouts.js`, `declarative_view_controller.js`, `shell_declarative_views.js`: Zero-code declarative `.nom` view query compiler, 6 safe-DOM cell renderers (`text`, `badge`, `date`, `link`, `boolean`, `number`), `table`/`list`/`board` layouts (`stratomicon-ui`), OCC actions, debounced `CoreEvent` reactivity, and host-owned Tile Window lifecycle manager.
- `tile_types.js`, `bsp_tree.js`, `layout_solver.js`, `responsive_policy.js`, `workspace_store.js`, `window_shell.js`, `tiling_stage.js`, `top_bar.js`, `ribbon_bar.js`, `tile_drag_controller.js`, `tile_shortcuts.js`, `fast_switcher.js`, `shell_toasts.js`: Pure BSP geometry/store modules, flat zero-reparent Tiling Stage, per-window `WindowShell` with container-responsive Left/Right/Bottom drawers, Top Bar, Ribbon, pointer drag-and-drop & gutter/drawer resize, shortcuts modal, Fast Switcher, and Undo toasts.
- `shell_host.js`, `shell_chrome_bindings.js`, `shell_vault_lifecycle.js`, `shell_clipboard.js`, `shell_dom.js`, `shell_plugins.js`, `shell_plugin_api.js`, `shell_plugin_registrars.js`, `shell_events.js`, `shell_overlays.js`, `shell_session_state.js`, `shell_session_persistence.js`, `shell_session_restore.js`: App Shell orchestrator, chrome/vault bindings, plugin lifecycle/registrars (4 regions: `window`, `top_bar`, `ribbon_action`, `settings`), event bridge, overlays, and flat `version: 2` session state persistence.
- `vault_view.js`, `vault_lists.js`, `vault_subviews.js`, `brand_logo.js`, `settings_view.js`, `settings_server_pane.js`, `settings_plugins_actions.js`, `plugins_view.js`, `plugins_view_card.js`, `file_handling_view.js`, `context_menu.js`, `shell_icons.js`: Vault manager, Settings, Plugins, File handling, cascading context menus, monochrome icons.

## 4. Bundled Core Plugins (`plugins/core/`)

- `plugins/core/app-docs/` (`plugin.nom`, `rulesets/document.nom`, `assets/starter/*.nom`, `ui/app-docs.css`):
  - Entry & runtime: `app-docs.js`, `app_docs_runtime.js`, `app_docs_registrations.js` (registers `app-docs:documents` with `window_mode multi`, `capabilities nom_entity_host vault_file_host`, `config_modules editor history`, per-window Left `files`/`search` and Right `backlinks`/`outgoing-links`/`blocks-outline`/`history` drawers, and `editor` settings), `editor_settings_view.js`.
  - Models & helpers: `workspace_types.js`, `workspace_model.js`, `file_tree_model.js`, `catalog_store.js`, `conflict_model.js`, `document_state_machine.js`, `document_store.js`, `document_pane_sync.js`, `entity_patch_diff.js`, `workspace_pane_state.js`, `workspace_session_state.js` (`version: 3` multi-window state), `workspace_helpers.js`, `editor_model.js`, `nom_draft_validation.js`, `nom_ast_helpers.js`, `nom_ast_queries.js`, `nom_schema_scaffold.js`, `inline.js`.
  - Controllers: `save_controller.js`, `save_queue.js`, `save_structured.js`, `save_raw.js`, `save_raw_visuals.js`, `save_entity_lifecycle.js`, `undo_history_controller.js`, `navigation_controller.js`, `pane_loader.js`, `pane_mode_actions.js`, `window_controller.js`, `inline_controller.js`, `inline_edit_session.js`, `block_mutation_actions.js`, `explorer_controller.js`, `explorer_tree_controller.js`, `search_inspector_controller.js`, `file_actions.js`, `reactive_sync.js`, `external_conflict_sync.js`, `conflict_controller.js`, `core_event_handlers.js`.
  - Views, DOM & components: `workspace_renderer.js`, `workspace_bindings.js`, `workspace_dom.js`, `panel_dom.js`, `viewport_dom.js`, `views.js`, `conflict_view.js`, `history_drawer_view.js`, `file_tree_view.js`, `inspector_views.js`, `quick_switcher_view.js`, `display_view.js`, `display_header_view.js`, `display_block_frame.js`, `raw_editor.js`, `raw_editor_editing.js`, `autocomplete.js`, `block_drag.js`, `file_tree_drag.js`, `pointer_drag_utils.js`, `context_menu_items.js`, `context_menu_tree.js`, `context_menu_editor.js`, `block_ui_helpers.js`, `block_components.js`, `entity_components.js`, `prose_block_components.js`, `structured_block_components.js`, `code_block_component.js`, `schema_form_view.js`, `schema_field_controls.js`, `schema_subblock_editor.js`, `schema_fallback_cards.js`.
- `plugins/core/app-sync/` (`plugin.nom`, `ui/app-sync.css`): `app-sync.js` (registers Top Bar `sync-status` pill and `Settings -> Sync`, `config_modules sync`, `sync:manage`), `sync_settings_view.js`, `sync_conflict_controller.js`, `sync_conflict_model.js`, `sync_conflict_view.js`.
- `plugins/core/app-log/` (`plugin.nom`, `ui/app-log.css`): `app-log.js`, `log_runtime.js`, `log_registrations.js` (`window_mode single`, Core-only `placement bottom`, `config_modules logging`), `log_settings_view.js`, `log_viewer.js` (Left `filter` drawer, Bottom `event-detail` drawer, Window Shell header error/warning badge), `log_viewer_dom.js`, `log_filter_model.js`, `log_virtual_console.js`.
- `plugins/core/image/` (`plugin.nom`, `ui/image-viewer.css`): `ui/image-viewer.js` (`<stratomicon-image-viewer>` safe `<img>` viewer with zoom, fit, 100%, checkerboard toggle, dimensions/size readout, and external launch).
- `plugins/core/mermaid/` (`plugin.nom`, `rulesets/mermaid.nom`, `vendor/` `mermaid@12.4.1` + `THIRD_PARTY_NOTICES.json`): `ui/{mermaid-block.js,mermaid_block_resting.js,mermaid_block_editor.js,mermaid-block.css,mermaid_engine.js,mermaid_svg_sanitize.js,mermaid_css_sanitize.js,mermaid_svg_id_scope.js,mermaid-sandbox.html,mermaid-sandbox.js}`.
- `plugins/core/pdf/` (`plugin.nom`, `pdf_inspector.wasm`): `ui/{pdf-viewer.js,pdf-viewer.css}`, excluded `wasm/src/{lib,abi,pdf,json}.rs` (`scripts/build-plugin-wasm.sh`).
- `plugins/examples/`: Unwhitelisted external example plugins (`mock-external/` sandboxed iframe Tile Window + mirrored drawer + `context.ui` + settings/config example, `task-tracker/` zero-code `DeclarativeOnly` ruleset + `table`/`board`/`list` views example).

## 5. Platform Overlays, Build Layout, Tests, and Tooling (`platforms/`, `tests/`, `scripts/`)

- `platforms/android/`: Tracked Android overlay (`AndroidManifest.xml`, `MainActivity.kt`, `res/xml/file_paths.xml`, `res/values*/{colors,themes}.xml`).
- `.cargo/config.toml`, `rust-toolchain.toml`, `.github/workflows/ci.yml`, `build/`, `dist/`: Pinned Rust toolchain & MSRV (`1.101.0`, `rustfmt`/`clippy`/`wasm32-unknown-unknown`), deterministic Linux/Windows CI, intermediate Cargo builds (`build/cargo/`), WASM (`build/wasm/`), packaged outputs (`dist/<platform>/`).
- `stratomicon.code-workspace`: VS Code settings, `rust-analyzer` linked projects/exclusions, tasks, and debug launches (checked by `scripts/check-rules.py`).
- `tests/frontend/helpers/{mock_dom,shell_harness,app_base_harness,sandbox_bridge,shell_styles}.mjs` + `tests/frontend/*.test.mjs` (44 suites): Frontend unit and integration suites (`node --test --test-concurrency=4 --test-timeout=60000 tests/frontend/*.test.mjs`).
- `scripts/verify.sh` (default, `--fast`, `--full`, `--cross`, `--require-tsc`, pinned toolchain verification), `scripts/check-rules.py` (hygiene, `P-SPEC-DRAFT`, SVG parity/security, `vendor/` SHA-256, Rust/ES DAG, `api-contract.json` parity, `.code-workspace` parity, toolchain/MSRV/CI parity), `scripts/sync-api-overview.py` (`--write`/`--check`), `scripts/run-scale-benchmarks.sh` (`--profile ci|standard|full`), `scripts/{install-linux,build-android-apk,build-plugin-wasm,pack-plugin}.sh`.

## 6. Vertical-Slice Change Checklists

### Adding a New `CoreApi` Command (Contract-First)
1. **Contract first:** Declare the command, DTO types, `mutating`, `occPolicy`, structured `errorCodes`, and explicit opt-in transport flags (`tauri`, `http`, `mcp`) in `docs/contracts/api-contract.json`; regenerate `docs/contracts/api-overview.md` via `python3 scripts/sync-api-overview.py --write`.
2. **Core & Protocol:** Implement the `CoreApi` method in `crates/stratomicon-core/src/api/<domain>.rs` (+ `crates/stratomicon-core/tests/api_<domain>.rs`), wire DTO in `crates/stratomicon-protocol/src/<domain>.rs`, and `CoreBridge` method in `crates/stratomicon-protocol/src/bridge/<domain>.rs` (`lib.rs` re-export).
3. **Tauri IPC (when `tauri.enabled = true`):** Implement `#[tauri::command]` in `crates/stratomicon-app/src/commands/<domain>.rs` (`commands::run_blocking_ipc`) and register in `commands/mod.rs`.
4. **HTTP & MCP (explicit opt-in only):** Add the `axum` route in `crates/stratomicon-server/src/http/<domain>.rs` (`BoundedJson<T>`) when `http.enabled = true`, and add the MCP tool in `mcp/tools/{schemas,executors,mod}.rs` only when `mcp.enabled = true` and permitted by security policy.
5. **Frontend & Automated Parity:** Add normalizer in `frontend/transport_norm_*.js`, declarative entry in `frontend/transport_shared.js` + `transport_http.js` / `transport_tauri*.js` (and `TRANSPORT_CALL_HANDLERS` in `transport_errors.js` only when `frontend.transportCall = true`), ambient type in `frontend/types/runtime_transport.d.ts`, and run `./scripts/verify.sh --require-tsc` to enforce 1:1 contract parity across all layers.

### Adding a New `config.nom` Option
1. Default/validator/codec in `crates/stratomicon-core/src/config/{types,validation,raw_validation,codec,mutate}.rs`.
2. Core reaction in `crates/stratomicon-core/src/api/config.rs` + `CoreEvent::ConfigChanged`.
3. UI control in `frontend/settings_view.js`, `frontend/file_handling_view.js`, or plugin settings view (`app-docs/ui/editor_settings_view.js`, `app-sync/ui/sync_settings_view.js`, `app-log/ui/log_settings_view.js`).
4. Spec sync in active `docs/specs/strat-config-spec-<X.Y.Z>-draft.md` (`P-SPEC-DRAFT`).

### Adding a New `.nom` Entity or Block Type
1. Author a `STRAT-RULESET 0.5.0` `.nom` ruleset (`rulesets/<domain>.nom`); `stratomicon-core` and `stratomicon-protocol` need zero changes.
2. Declare `ruleset_file` in `plugin.nom` (ruleset-only plugins work via `app-docs/ui/schema_form_view.js`).
3. Optionally declare `entity_handler` / `block_handler` Web Components loaded via `shell.nomViews`.
4. Add tests for scaffolding, Layer 2 validation, `NOM-EXT-001` preservation, and interactions; sync `stratomicon.code-workspace` for new bundled Core plugins or `vendor/` dirs and run `scripts/verify.sh`.

### Changing Architecture, Core Pipelines, Sync, Config, Plugins, or Tile Shell UI
1. Check the **Section 1.1 SVG Ownership & Change-Trigger Matrix** above for every diagram whose trigger paths intersect your change.
2. Update affected `docs/assets/*.svg` diagrams in the same edit (preserving the `1200`px `viewBox`, dark `STRAT-UI` palette, `role="img"`, `<title>`, `<desc>`, and zero `<script>`/event/remote-URL rules).
3. If adding or removing a diagram, update Section 1.1 here, `docs/spec-governance.md`, and the embedding docs under `docs/`, then run `scripts/verify.sh` so `scripts/check-rules.py` verifies XML, references, and ownership parity.
