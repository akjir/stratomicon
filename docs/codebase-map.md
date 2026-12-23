# Stratomicon Codebase Map

**Category:** Internal Architecture (Flexible) ([Specification Governance](spec-governance.md))

Quick-orientation index for specifications, crates, frontend modules, core plugins, tests, and vertical-slice checklists. Keep this file synchronized when adding or moving workspace modules.

## 1. Documentation (`docs/`)

All descriptive documentation lives under `docs/` (only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` stay outside `docs/`). Stability tiers follow [`docs/spec-governance.md`](spec-governance.md):

- **Category 1 (Public Standards):**
  - `docs/specs/nom-base-spec-1.0.0.md`: Locked Layer 1 `NOM Base 1.0.0` grammar, AST, Base62 IDs, UTC timestamps, addressing, bounds, serialization.
  - `docs/specs/nom-sync-spec-1.0.0.md`: Locked `NOM Sync 1.0.0` revision advancement, active tombstone protection, retention/expiry, reconciliation.
- **Category 2 (Extension Contracts):**
  - `docs/specs/strat-ruleset-spec-0.5.0.md`: `STRAT-RULESET 0.5.0` Layer 2 meta-schema, 13 primitives, compilation, `check_ruleset`, validation, introspection.
  - `docs/specs/strat-config-spec-0.8.0.md` + `0.9.0-draft`: Three-tier `config.nom` schema (`app.restore_workspace_state` `local_only`), mediation, quotas, validation.
  - `docs/specs/strat-plugin-spec-0.3.0.md` + `0.4.0-draft`: `plugin.nom`, dir/`.nomp`, SemVer precedence, SHA-256 whitelist, risk/trust, desktop host perms, file routing, `STRAT-PLUGIN-019`, `wasmi` ABI v2 + LRU cache, `vendor/` governance.
  - `docs/specs/strat-document-spec-0.1.0.md` + `0.2.0-draft`: `document`/`template` entities, six core blocks (`text`, `heading`, `properties`, `checklist`, `callout`, `code`), `STRAT-DOC-008`, `NOM-ADDR-001` links.
  - `docs/specs/strat-ui-kit-spec-0.1.0-draft.md`: Built-in `stratomicon-ui` (`STRAT-UIKIT-*`, `context.ui` v`1.0.0`): eight frozen sub-namespaces, safe-DOM hardening, `.skit-*` rules.
  - `docs/specs/strat-server-mcp-spec-0.2.0.md` + `0.3.0-draft`: `axum` REST `/api/*`, `Range`/`304`, `/api/workspace-state*`, SSE `/api/events`, stateless MCP `2026-07-28` (`POST /mcp` and `--stdio`), security controls.
  - `docs/contracts/api-contract.json`: Authoritative machine-readable API contract (136 commands, 5 auxiliary endpoints, 175 wire error codes, OCC policies, explicit `tauri`/`http`/`mcp` opt-in matrix).
- **Category 3 (Internal Architecture, Flexible):**
  - `docs/spec-governance.md`: Central three-tier documentation stability policy and complete classification matrix.
  - `docs/architecture.md`: Vision, core principles, platforms, crate boundaries, storage/transport model, baselines, open boundaries.
  - `docs/codebase-map.md`: This file.
  - `docs/contracts/api-overview.md`: Generated Markdown command matrix derived from `docs/contracts/api-contract.json` via `scripts/sync-api-overview.py`.
  - `docs/specs/strat-core-state-events-spec-0.1.0.md` + `0.2.0-draft`: Single-vault state, `vault_epoch`/`stale_vault_epoch`, `SQLite` v6 `FTS5` & generic Query Engine, `trim_memory`, `EventBus`, embedded switch lock, IPC/SSE delivery.
  - `docs/specs/strat-logging-spec-0.1.0.md` + `0.2.0-draft`: Structured log format, tags, secret redaction, per-plugin rate limiting, `7`-day/`5`-file retention, `app-log`.
  - `docs/specs/strat-ui-framework-spec-0.1.0.md` + `0.2.0-draft`: Seven-region vanilla App Shell, panel scoping, `ribbon_bottom`, `context.ui`, `context.state`, `context.signal`, `stratomicon-plugin://`, `app-base`, `app-log`.
  - `docs/specs/strat-ui-design-spec-0.1.0-draft.md`: Visual design language (`STRAT-UI-*`): three-tier tokens, Dark/Light planes, contrast, typography, radii, depth/z-index tiers, Framed Block Card standard.
  - `docs/guides/plugins.md`, `docs/guides/ui-kit.md`: Plugin authoring/packaging walkthroughs and `context.ui` recipes.
  - `docs/decisions/0001-plugin-tiers-and-vendored-assets.md`: ADR-0001 (three-tier plugins, `<plugin_id>_<noun>`, `vendor/` governance, isolated runtimes).
  - `docs/assets/app-shell-layout.svg`: Seven-region App Shell diagram.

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
- `lib.rs`, `change_group.rs`, `index_health.rs`, `revision.rs`, `fs_util.rs`, `events.rs`, `runtime.rs`, `error.rs`: Public `CoreApi` facade exports, bounded `ChangeGroup` models (`ChangeGroupStatus`, `ChangeGroupSummary`, `ChangeGroupEntry`), `IndexHealthStatus`/`IndexHealthSnapshot`/`DirtyLedgerScope` leaf types, canonical `sha256:<64-hex>` content `Revision`, leaf atomic/checked/bounded file I/O (`FileStatSignature`), reactive `EventBus` (with monotonic `content_revision`), single-vault session state (`CoreSession`), `CoreError` (including `BlockNotFound`, `FieldNotFound`, `InvalidBlockPatch`, `InvalidBlockPosition`, `InvalidQuery`, `ChangeGroup*`, `InvalidRevision`, `RevisionConflict`, and `IndexDegraded`).
- `api/{mod,change_groups,vault,entities,files,file_handlers,history,config,plugins,plugin_wasm,ruleset,logging,events,workspace_state}.rs`: Thin public `CoreApi` domain facades delegating exclusively to internal services and `MutationCoordinator`.
- `query_engine/{mod,model,validate,compiler,view_compiler}.rs`: Entity-blind, schema-aware generic `VaultQuery` AST (`Entities` / `Blocks`, composable `And`/`Or`/`Not` filters, graph/timestamp/validation/type-aware field predicates, deterministic sort, projection, pagination), resource-bounded validator (`CoreError::InvalidQuery`), 100% parameterized `SQLite` SQL compiler (`CompiledRegistry`-backed), and deterministic `DeclarativeViewSpec -> VaultQuery` compiler (`compile_declarative_view_query`).
- `history/{mod,types,store}.rs`: Encapsulated local device-only version history store (`<vault_root>/.stratomicon/history/` `manifest.json` + deduplicated content-addressed `blobs/<sha256-hex>.blob`), deterministic retention pruning (`max_entries_per_document`, `max_age_days`, `max_total_bytes`), glob/prefix `excluded_paths`, and full document/vault purge.
- `mutation/{mod,types,helpers,coordinator,entity_ops,patch_ops,history_ops,file_ops,reconcile}.rs`: Single authoritative vault write pipeline (`MutationCoordinator`: Stage 1 Prepare/Validate + optional pre-write history capture -> Stage 2 `OptimisticRevisionGuard` / `RevisionCheck` -> Stage 3 `FileStore` pre-commit TOCTOU check & authoritative disk commit bracketed by `VaultIndexHealthObserver` + fault-isolated `HistoryStore` snapshot capture -> Stage 4 `IndexService` update preserving disk commit on error -> Stage 5 `EventBus`/`LogStore` publish including `IndexHealthChanged`, plus Stage 1-2 `dry_run` preview mode) for structured `.nom`, fine-grained block/field patches, OCC-protected history restore, raw `.nom`, raw text, file/folder path ops, and external reconciliation.
- `services/{mod,telemetry,change_group,logging,config,workspace,plugin_helpers,plugin,plugin_wasm,query,read_service,document,vault_session}.rs`: Acyclic internal domain services (`VaultSession`, `ChangeGroupService`, `DocumentService`, `QueryService`, parallel WAL `CoreReadHandle`/`CoreReadSession`, `PluginService`, `ConfigService`, `WorkspaceService`, `LogService`, `EventLogSink`).
- `config/{mod,types,validation,raw_validation,codec,mutate,builders,legacy_migration,legacy_codec,store}.rs`: `STRAT-CONFIG` model, validators, lossless codec, AST mutators/builders, pre-1.0 migration, `ConfigStore`.
- `logging/{mod,types,sanitize,store,files}.rs`: Log types/rate-limiter, `O(N)` redactor/formatter, `LogStore` + `LogFilterGate`, daily file retention I/O.
- `nom/{mod,model,patch,inline,diagnostic,sync}.rs`: Entity-blind Layer 1 contracts, pure block/field patch models and AST patcher, `NOM-ADDR-001` link parser, diagnostics, `NOM Sync 1.0.0` writer.
- `storage/files/{mod,types,ops,folders,file_store}.rs`: Encapsulated `FileStore` physical vault I/O boundary (prefix-guarded atomic writes, read-only Stage 1 preconditions, folder ops, ETag/Range handles).
- `storage/index/{mod,store,schema,fingerprint,extract,sync,query,query_engine_exec,read_pool,rebuild,ledger,service}.rs`: Encapsulated `IndexService` with durable recovery ledger (`index-recovery.json` / `IndexHealthTracker`), targeted single-file/prefix repair, startup crash recovery, bounded `SQLite` WAL read-only pool (`IndexReadPool` / `ReadOnlyVaultIndex` with Windows-safe rebuild/close drain gate), parameterized `VaultQuery` execution and batched field-projection hydration (`query_engine_exec.rs`), and read/write/rebuild/trim mutations over chunked `rayon` `SQLite` v6 `FTS5` trigram cache (`VaultIndex`).
- `storage/vault/{mod,open_vault,registry}.rs`: Active `OpenVault` pairing (`Arc<FileStore>` + `IndexService` + `HistoryStore`), `VaultSnapshot`, and Base62 vault registry.
- `workspace_state/{mod,types,store}.rs`: Schema-v1 validation and atomic per-vault `workspace_state.json` store.
- `tests/{common/mod,api_vault,api_entities,api_files,api_pagination,api_plugins,api_config_logs,api_workspace_state,block_patches_and_change_groups,concurrency_conflicts,crash_recovery,declarative_views,entity_conformance,index_consistency,mutation_pipeline,occ_revisions,parallel_reads,query_engine,ruleset_conformance,scale_benchmarks,state_events,version_history}.rs`: Core integration, declarative `.nom` views compilation/execution (`declarative_views.rs`), generic Query Engine (types, fields, dates, orphans/graph, blocks, validation, pagination, SQLi/limits, degraded/rebuilding, parallel reads, v5->v6 auto-migration), local version history (capture, OCC restore, retention pruning, privacy/purge, isolation, fault tolerance), fine-grained block/field patches and change groups, pagination, parallel WAL read/write/rebuild/lifecycle stress, deterministic scale benchmark (`1k` CI + `#[ignore]` `10k`/`50k`/`100k`/large-doc/attachments), multi-actor/barrier concurrency conflict, crash-recovery, commit-point, mutation-pipeline, OCC, and conformance suites.

### `crates/stratomicon-protocol/src/` (Rank 3, entity-blind wire DTOs & `CoreBridge`)
- `lib.rs`, `change_groups.rs`, `config.rs`, `contract.rs`, `nom_ast.rs`, `entities.rs`, `entity_patches.rs`, `events.rs`, `files.rs`, `history.rs`, `logging.rs`, `plugins.rs`, `query.rs`, `ruleset_schema.rs`, `ruleset_validation.rs`, `telemetry.rs`, `vault.rs`, `workspace_state.rs`: Shared wire DTOs (including generic `VaultQueryDto`/`QueryResultDto`, block/field patch DTOs, change-group DTOs, and local version history DTOs), embedded typed `ApiContract` loader/validator (`docs/contracts/api-contract.json`), `ErrorEnvelopeDto`, pagination DTOs (`EntityPageDto`, `VaultFilePageDto`), and bounded-window `CoreBridge` lock telemetry recorder (`LockTelemetryRecorder`, `LockTelemetrySnapshotDto` with `parallel_reads` / `writer_locked_reads` breakdown).
- `bridge/{mod,change_groups,vault,entities,files,history,plugins,config_logs,workspace_state}.rs`: Thread-safe `CoreBridge` (single-writer `mutate_core`, writer-locked `read_core`, parallel WAL `read_parallel` via `CoreReadHandle` with wait/hold lock telemetry, `MutationSource` attribution, lazy `LogFilterGate`, off-lock WASM/index/file/Range reads).
- `tests/{api_contract,dto_contracts,lock_contention_benchmarks,parallel_bridge_concurrency}.rs`: Machine-readable API contract invariant/`CoreBridge`/error-catalog tests, DTO contract tests, concurrent MCP/UI reader+writer contention benchmark suite (`1k` CI + `#[ignore]` `10k` contention and concurrent rebuild profiles), and parallel non-blocking reader/writer/rebuild/vault-switch concurrency tests.

### `crates/stratomicon-server/src/` (Rank 4, `axum` HTTP/SSE + MCP `2026-07-28`)
- `main.rs`, `lib.rs`, `config.rs`, `security.rs`, `error.rs`, `state.rs`, `events.rs`, `stdio.rs`: CLI entry, loopback bind validation, DNS-rebinding/auth/config-lock security, `ServerError`, `ServerState`, bounded SSE stream, bounded stdio loop.
- `http/{mod,middleware,mcp_http,binary,change_groups,vaults,entities,entity_patches,files,history,plugins,config_logs,workspace_state}.rs`: Router, `BoundedJson<T>` & security middleware, Streamable HTTP `/mcp`, binary/Range responses, REST domain routes.
- `mcp/{mod,protocol,resources}.rs` + `mcp/tools/{mod,schemas,executors}.rs`: Stateless MCP `2026-07-28` dispatcher, `_meta`/`CacheableResult` helpers, resources/prompts, 39 tool schemas & executors.
- `tests/{api_contract_parity,concurrency_conflicts,history_transport,http_api,mcp_block_ops_and_change_groups,mcp_protocol,mcp_conformance_2026_07_28,pagination_telemetry,query_transport,reactive_events}.rs`: Automated API contract HTTP/MCP opt-in parity, cross-transport HTTP/MCP/`CoreBridge` conflict, local version history HTTP/MCP & security-exclusion tests, HTTP/security, MCP block-ops/change-group end-to-end, MCP conformance, pagination/lock-telemetry, HTTP/MCP generic query parity, and SSE tests.

### `crates/stratomicon-app/src/` (Rank 5, Tauri v2 shell for Windows, Linux, Android)
- Crate root `build.rs` + `src/core_plugins/{mod,bundle,whitelist}.rs`: Compile-time Core SHA-256 whitelist and embedded bundle materialization.
- `lib.rs`, `main.rs`, `bootstrap.rs`, `dto.rs`, `error.rs`, `ipc.rs`, `platform_os.rs`, `protocol.rs`, `server_manager.rs`, `window_state.rs` (plus extracted unit test modules `{ipc,platform_os,protocol}_tests.rs`): Tauri entry, runtime isolation & lag-recovering event bridge, app DTOs, `IpcError`, `AppState`, native pickers/opener/clipboard, `stratomicon-plugin://` protocol (`OPTIONS`/`Range`/`304`), desktop embedded server manager, disposable desktop `window_state.json` persistence and multi-monitor restore.
- `commands/{mod,change_groups,vault,entities,entity_patches,files,history,config_logs,plugins,platform_window,system_fs,workspace_state}.rs`: `run_blocking_ipc` helper, command registration, domain `#[tauri::command]` handlers.
- `system_fs/{mod,dto,shared,desktop,desktop_tests,android_stub,runtime,jobs,watcher,read_ops,places_recents,write_ops,transfer_ops,archive_ops,archive_zip,archive_tar,trash_ops,launch_ops,linux_desktop_apps}.rs`: Desktop-only permission-gated OS filesystem, job ownership registry, coalesced watcher runtime, `.zip`/`.tar.gz` archivers, Trash, app/terminal launcher, Android stubs.

## 3. Frontend App Shell (`frontend/`)

- `index.html`, `app.js`, `styles/{tokens,chrome,primitives,overlays,modals,views}.css`: Seven-region shell markup (Regions 1-6 wired; Region 7 specified in `strat-ui-framework-spec-0.2.0-draft.md`), bootstrap entry, and ordered modular Theme Host stylesheets. The initial HTML displays `favicon.svg` until bootstrap completes, fails, or the shell is disposed.
- `types/{runtime_transport,nom_schema,files_system_fs,plugins_shell,stratomicon_ui}.d.ts` + root `jsconfig.json`: Ambient static JSDoc/TS contracts (`tsc --noEmit -p jsconfig.json`, zero build step).
- `stratomicon-ui/{index,components,components_controls,components_layout,dom_helpers,overlay_builders,overlay_service,pointer_drag,pointer_drag_helpers,selection_engine,shortcut_manager,split_workspace,split_workspace_codec,theme_helpers}.js` + `stratomicon-ui/stratomicon-ui.css`: Built-in frozen `context.ui` (`STRATOMICON_UI` v`1.0.0`).
- `transport.js`, `transport_shared.js`, `transport_errors.js`, `transport_normalizers.js`, `transport_norm_{nom,query,vault_files,platform}.js`, `transport_plugin_assets.js`, `transport_system_fs.js`, `transport_http.js`, `transport_http_sse.js`, `transport_tauri.js`, `transport_tauri_events.js`, `transport_tauri_system_fs.js`: Unified transport factory, shared RPC layer, domain normalizers, bounded host plugin asset text loader for sandboxed external iframes, bounded HTTP/SSE, and Tauri IPC clients.
- `plugin_sandbox.js`, `plugin_sandbox_dispatch.js`, `plugin_sandbox_system_fs.js`, `plugin_sandbox_bootstrap.js`, `plugin_iframe_rpc.js`, `plugin_iframe_host.js`, `lazy_plugin_runtime.js`, `plugin_style_registry.js`, `nom_plugin_views.js`, `file_views.js`: Scoped plugin transport/config/files/systemFs sandboxes, isolated `<iframe sandbox="allow-scripts">` host + strict-CSP bootstrap + `plugin-bridge/1` RPC dispatcher for all external JS UI plugins, lazy runtime & generation-safe stylesheet registries, `.nom` & file-handler Web Component hosts.
- `declarative_view_query.js`, `declarative_view_renderers.js`, `declarative_view_layouts.js`, `declarative_view_controller.js`, `shell_declarative_views.js`: Zero-code declarative `.nom` view query compiler, 6 safe-DOM cell renderers (`text`, `badge`, `date`, `link`, `boolean`, `number`), `table`/`list`/`board` layouts (`stratomicon-ui`), OCC actions, debounced `CoreEvent` reactivity, and host-owned Ribbon/Viewport lifecycle manager.
- `shell_host.js`, `shell_chrome_bindings.js`, `shell_vault_lifecycle.js`, `shell_clipboard.js`, `shell_viewport.js`, `shell_surfaces.js`, `shell_dom.js`, `shell_dom_queries.js`, `shell_dom_render.js`, `shell_tabs.js`, `shell_tab_drag.js`, `viewport_split_resize.js`, `panel_resize.js`, `pointer_session_helpers.js`, `shell_plugins.js`, `shell_plugin_api.js`, `shell_plugin_registrars.js`, `shell_events.js`, `shell_overlays.js`, `shell_session_state.js`, `shell_session_persistence.js`, `shell_session_restore.js`: App Shell orchestrator, chrome/vault bindings, viewport/tabs/panels, plugin lifecycle/registrars, event bridge, overlays, session state.
- `vault_view.js`, `vault_lists.js`, `vault_subviews.js`, `brand_logo.js`, `settings_view.js`, `settings_server_pane.js`, `settings_plugins_actions.js`, `plugins_view.js`, `plugins_view_card.js`, `file_handling_view.js`, `context_menu.js`, `shell_icons.js`: Vault manager, Settings, Plugins, File handling, cascading context menus, 64 monochrome icons.

## 4. Bundled Core Plugins (`plugins/core/`)

- `plugins/core/app-base/` (`plugin.nom`, `rulesets/document.nom`, `assets/starter/*.nom`, `ui/app-base.css`):
  - Entry & runtime: `app-base.js`, `app_base_runtime.js`, `app_base_registrations.js`, `editor_settings_view.js`.
  - Models & helpers: `workspace_types.js`, `workspace_model.js`, `workspace_tab_primitives.js`, `workspace_tab_splits.js`, `file_tree_model.js`, `catalog_store.js`, `document_state_machine.js`, `document_store.js`, `document_pane_sync.js`, `workspace_pane_state.js`, `workspace_session_state.js`, `workspace_helpers.js`, `editor_model.js`, `nom_draft_validation.js`, `nom_ast_helpers.js`, `nom_ast_queries.js`, `nom_schema_scaffold.js`, `inline.js`.
  - Controllers: `save_controller.js`, `save_queue.js`, `save_structured.js`, `save_raw.js`, `save_raw_visuals.js`, `save_entity_lifecycle.js`, `navigation_controller.js`, `pane_loader.js`, `pane_mode_actions.js`, `tab_controller.js`, `split_controller.js`, `inline_controller.js`, `inline_edit_session.js`, `block_mutation_actions.js`, `explorer_controller.js`, `explorer_tree_controller.js`, `search_inspector_controller.js`, `file_actions.js`, `reactive_sync.js`, `external_conflict_sync.js`, `core_event_handlers.js`.
  - Views, DOM & components: `workspace_renderer.js`, `workspace_bindings.js`, `workspace_dom.js`, `panel_dom.js`, `viewport_dom.js`, `views.js`, `file_tree_view.js`, `inspector_views.js`, `quick_switcher_view.js`, `display_view.js`, `display_header_view.js`, `display_block_frame.js`, `raw_editor.js`, `raw_editor_editing.js`, `autocomplete.js`, `block_drag.js`, `file_tree_drag.js`, `pointer_drag_utils.js`, `context_menu_items.js`, `context_menu_tree.js`, `context_menu_editor.js`, `block_ui_helpers.js`, `block_components.js`, `entity_components.js`, `prose_block_components.js`, `structured_block_components.js`, `code_block_component.js`, `schema_form_view.js`, `schema_field_controls.js`, `schema_subblock_editor.js`, `schema_fallback_cards.js`.
- `plugins/core/app-log/` (`plugin.nom`, `ui/app-log.css`): `app-log.js`, `log_runtime.js`, `log_registrations.js`, `log_settings_view.js`, `log_viewer.js`, `log_viewer_dom.js`, `log_filter_model.js`, `log_virtual_console.js`.
- `plugins/core/mermaid/` (`plugin.nom`, `rulesets/mermaid.nom`, `vendor/` `mermaid@12.4.1` + `THIRD_PARTY_NOTICES.json`): `ui/{mermaid-block.js,mermaid_block_resting.js,mermaid_block_editor.js,mermaid-block.css,mermaid_engine.js,mermaid_svg_sanitize.js,mermaid_css_sanitize.js,mermaid_svg_id_scope.js,mermaid-sandbox.html,mermaid-sandbox.js}`.
- `plugins/core/pdf/` (`plugin.nom`, `pdf_inspector.wasm`): `ui/{pdf-viewer.js,pdf-viewer.css}`, excluded `wasm/src/{lib,abi,pdf,json}.rs` (`scripts/build-plugin-wasm.sh`).
- `plugins/examples/`: Unwhitelisted external example plugins (`mock-external/` vanilla JS settings/config example, `task-tracker/` zero-code `DeclarativeOnly` ruleset + `table`/`board`/`list` views example).

## 5. Platform Overlays, Build Layout, Tests, and Tooling (`platforms/`, `tests/`, `scripts/`)

- `platforms/android/`: Tracked Android overlay (`AndroidManifest.xml`, `MainActivity.kt`, `res/xml/file_paths.xml`, `res/values*/{colors,themes}.xml`).
- `.cargo/config.toml`, `build/`, `dist/`: Intermediate Cargo builds (`build/cargo/`), WASM (`build/wasm/`), packaged outputs (`dist/<platform>/`).
- `stratomicon.code-workspace`: VS Code settings, `rust-analyzer` linked projects/exclusions, tasks, and debug launches (checked by `scripts/check-rules.py`).
- `tests/frontend/helpers/{mock_dom,shell_harness,app_base_harness,sandbox_bridge,shell_styles}.mjs` + `tests/frontend/*.test.mjs` (including `api_contract.test.mjs`, `declarative_views.test.mjs`, `document_state_machine.test.mjs`, `document_split_sync.test.mjs`, `pagination_lazy_ui.test.mjs`, `plugin_iframe_sandbox.test.mjs`, and `query_transport.test.mjs`): Frontend unit and integration suites (`node --test tests/frontend/*.test.mjs`).
- `scripts/verify.sh` (default, `--fast`, `--full`, `--cross`, `--require-tsc`), `scripts/check-rules.py` (hygiene, `P-SPEC-DRAFT`, `vendor/` SHA-256/SPDX, Rust & ES-module DAG cycles, forbidden sinks/macros/`#[allow]`, `AGENTS.md` cap, full `docs/contracts/api-contract.json` parity across `CoreBridge`, Tauri, HTTP, MCP, frontend transports/`.d.ts`, and `api-overview.md`, plus `.code-workspace` parity), `scripts/sync-api-overview.py` (`--write` / `--check` generator for `docs/contracts/api-overview.md`), `scripts/run-scale-benchmarks.sh` (`--profile ci|standard|full`), `scripts/{install-linux,build-android-apk,build-plugin-wasm,pack-plugin}.sh`.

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
3. UI control in `frontend/settings_view.js`, `frontend/file_handling_view.js`, or plugin settings view (`app-base/ui/editor_settings_view.js`, `app-log/ui/log_settings_view.js`).
4. Spec sync in active `docs/specs/strat-config-spec-<X.Y.Z>-draft.md` (`P-SPEC-DRAFT`).

### Adding a New `.nom` Entity or Block Type
1. Author a `STRAT-RULESET 0.5.0` `.nom` ruleset (`rulesets/<domain>.nom`); `stratomicon-core` and `stratomicon-protocol` need zero changes.
2. Declare `ruleset_file` in `plugin.nom` (ruleset-only plugins work via `app-base/ui/schema_form_view.js`).
3. Optionally declare `entity_handler` / `block_handler` Web Components loaded via `shell.nomViews`.
4. Add tests for scaffolding, Layer 2 validation, `NOM-EXT-001` preservation, and interactions; sync `stratomicon.code-workspace` for new bundled Core plugins or `vendor/` dirs and run `scripts/verify.sh`.
