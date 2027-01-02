# Stratomicon Codebase Map

**Category:** Internal Architecture (Flexible) ([Specification Governance](spec-governance.md))

Quick-orientation index for specifications, SVG ownership, crate/plugin/spec versions, vertical-slice checklists, workspace modules, frontend layers, Core plugins, tests, and tooling. For live change-scoped orientation, contract search, or JS importer lookup, run `python3 -B scripts/agent-orient.py --changed`.

## 1. Documentation (`docs/`)

All descriptive documentation lives under `docs/` (only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` stay outside `docs/`). Full classification lives in [`docs/spec-governance.md`](spec-governance.md):

- **Category 1 (Public Standards):** `docs/specs/{nom-base-spec,nom-sync-spec}.md`.
- **Category 2 (Extension Contracts):** `docs/specs/{strat-ruleset-spec,strat-config-spec,strat-plugin-spec,strat-document-spec,strat-ui-kit-spec,strat-server-mcp-spec}.md`, `docs/contracts/{api-contract,plugin-api-contract}.json`.
- **Category 3 (Internal Architecture):** `docs/{spec-governance,architecture,codebase-map}.md`, `docs/contracts/{api-overview,plugin-api-overview}.md`, `docs/specs/strat-{core-state-events,logging,ui-framework,ui-design}-spec.md`, `docs/guides/*.md`, `docs/decisions/0001..0004-*.md`, and 11 `docs/assets/*.svg` diagrams (Sec 1.1).

### 1.1 Visual Architecture Diagrams (`docs/assets/*.svg`) Ownership and Change-Trigger Matrix

Inspect and update mapped SVGs whenever edits alter behavior or layout under listed **Update Triggers**. `scripts/check-rules.py` enforces XML syntax, a11y, zero script/remote-URL leaks, non-orphan embeds, trigger existence, and 1:1 parity across `docs/assets/*.svg`, this matrix, and `docs/spec-governance.md`.

| Diagram | Visual Scope | Embedded In | Update Triggers (Code & Specs) |
| :--- | :--- | :--- | :--- |
| [`docs/assets/workspace-crate-dag-and-transport.svg`](assets/workspace-crate-dag-and-transport.svg) | 8-crate unidirectional DAG (including `stratomicon-plugin-cli`), `CoreBridge` single-writer + parallel WAL readers, Tauri IPC vs HTTP/SSE vs MCP `2026-07-28`. | `docs/architecture.md` | `Cargo.toml`, `crates/stratomicon-protocol/src/bridge/`, `crates/stratomicon-server/src/`, `crates/stratomicon-app/src/commands/`, `frontend/transport/index.js`, `docs/contracts/api-contract.json` |
| [`docs/assets/nom-data-model-and-layers.svg`](assets/nom-data-model-and-layers.svg) | Annotated `.nom` file, Layer 1 `NOM Base` vs Layer 2 `STRAT-RULESET`, disposable `SQLite` v9 `FTS5` + XMP image/video tags cache, path-independent Base62 links. | `docs/architecture.md` | `crates/stratomicon-library/src/nom_base/`, `crates/stratomicon-ruleset/src/`, `crates/stratomicon-core/src/storage/index/`, `crates/stratomicon-core/src/query_engine/`, `plugins/core/app-docs/rulesets/document.nom`, `plugins/core/app-infobox/rulesets/infobox.nom`, `plugins/core/app-media/rulesets/media.nom`, `plugins/core/app-table/rulesets/table.nom` |
| [`docs/assets/mutation-pipeline-and-events.svg`](assets/mutation-pipeline-and-events.svg) | Five-stage `MutationCoordinator`, OCC `sha256`, `index-recovery.json`, fault-isolated `HistoryStore`, `EventBus` fan-out, `vault_epoch`. | `docs/architecture.md`, `docs/specs/strat-core-state-events-spec.md` | `crates/stratomicon-core/src/mutation/`, `crates/stratomicon-core/src/events.rs`, `crates/stratomicon-core/src/history/`, `crates/stratomicon-core/src/storage/index/ledger.rs`, `crates/stratomicon-server/src/events.rs`, `crates/stratomicon-app/src/bootstrap.rs`, `crates/stratomicon-app/src/vault_watcher/` |
| [`docs/assets/storage-config-and-sync.svg`](assets/storage-config-and-sync.svg) | Five OS-native storage roots (`StorageLayout`), Cache/Thumbnail APIs, unified Settings Store (`settings.json`, split `settings.nom` + `settings/plugins/<id>.nom`), hardened RFC 4918 WebDAV & `NOM Sync 1.0.0` cycle. | `docs/architecture.md` | `crates/stratomicon-core/src/storage/layout.rs`, `crates/stratomicon-core/src/cache/`, `crates/stratomicon-core/src/settings/`, `crates/stratomicon-core/src/sync/`, `crates/stratomicon-core/src/workspace_state/`, `crates/stratomicon-core/src/logging/`, `plugins/core/app-sync/plugin.nom`, `platforms/android/AndroidManifest.xml` |
| [`docs/assets/app-shell-layout.svg`](assets/app-shell-layout.svg) | 3-region Tile App Shell (Ribbon, Top Bar, Tiling Stage), bottom-right Undo toasts, container drawers, `< 640px` mobile bar. | `docs/guides/tile-shell-architecture.md`, `docs/guides/plugins.md` | `frontend/index.html`, `frontend/tiling/top_bar.js`, `frontend/tiling/ribbon_bar.js`, `frontend/tiling/ribbon_drag.js`, `frontend/tiling/responsive_policy.js`, `frontend/tiling/toasts.js`, `frontend/styles/tile_shell.css` |
| [`docs/assets/tile-interactions-and-window-modes.svg`](assets/tile-interactions-and-window-modes.svg) | 6-zone drag-and-drop, `16px` outer root dock, cross-window typed data transfer (`startDrag`/`registerDropTarget` + `450 ms` workspace hover-switch), `window_mode multi` vs `single`, entity-blind `shell.openEntity`, `shell.openVaultFile`, `shell.openSystemFile`, and `shell.openExternalLink` `window_slot` routing. | `docs/guides/tile-shell-architecture.md`, `docs/guides/plugins.md` | `frontend/tiling/drag_controller.js`, `frontend/tiling/layout_solver.js`, `frontend/tiling/workspace_store.js`, `frontend/shell/data_transfer.js`, `frontend/shell/plugin_registrars.js`, `frontend/shell/file_routing.js`, `frontend/shell/link_routing.js`, `plugins/core/app-docs/plugin.nom`, `plugins/core/app-gallery/plugin.nom`, `plugins/core/app-graph/plugin.nom`, `plugins/core/app-log/plugin.nom`, `plugins/core/app-media/plugin.nom`, `plugins/core/app-pdf/plugin.nom`, `plugins/core/app-screenshot/plugin.nom` |
| [`docs/assets/bsp-flat-dom-projection.svg`](assets/bsp-flat-dom-projection.svg) | Logical BSP tree to flat `.tile-stage-windows` DOM projection preventing `<iframe>` reloads and preserving editor state. | `docs/guides/tile-shell-architecture.md` | `frontend/tiling/bsp_tree.js`, `frontend/tiling/layout_solver.js`, `frontend/tiling/stage.js`, `frontend/shell/session_state.js`, `frontend/tiling/workspace_store.js` |
| [`docs/assets/window-mini-shell-and-ui-kit.svg`](assets/window-mini-shell-and-ui-kit.svg) | Zoomed `WindowShell` mini-shell, header/drawer breakpoints, Framed Card, `STRAT-UI` Dark/Light tokens, 7 `context.ui` namespaces, `UI_Z_INDEX`. | `docs/guides/tile-shell-architecture.md`, `docs/guides/ui-kit.md`, `docs/guides/shell-and-plugin-api-reference.md` | `frontend/tiling/window_shell.js`, `frontend/styles/window_shell.css`, `frontend/styles/tokens.css`, `frontend/stratomicon-ui/`, `docs/specs/strat-ui-design-spec.md` |
| [`docs/assets/plugin-isolation-architecture.svg`](assets/plugin-isolation-architecture.svg) | 4 plugin execution models, `<iframe sandbox="allow-scripts">` & `wasmi` isolation walls, frozen plugin abstractions, protected Host Core. | `docs/guides/tile-shell-architecture.md`, `docs/guides/plugins.md`, `docs/guides/shell-and-plugin-api-reference.md` | `crates/stratomicon-plugin/src/`, `frontend/plugin-host/sandbox.js`, `frontend/plugin-host/iframe_host.js`, `frontend/plugin-host/iframe_rpc.js`, `frontend/shell/declarative_views.js`, `crates/stratomicon-app/build.rs` |
| [`docs/assets/plugin-capabilities-and-delivery.svg`](assets/plugin-capabilities-and-delivery.svg) | End-to-end map of `plugin.nom` declarations, 4 host delivery pipelines (Declarative, External iframe ESM/RPC, WASM ABI v2, Verified Core), 8 plugin capability domains, and Core-only exclusions. | `docs/guides/plugin-capabilities-overview.md`, `docs/guides/shell-and-plugin-api-reference.md` | `crates/stratomicon-plugin/src/manifest/types.rs`, `crates/stratomicon-plugin/src/wasm_runtime/abi.rs`, `frontend/shell/plugin_api.js`, `frontend/plugin-host/sandbox.js`, `frontend/plugin-host/sandbox_cache.js`, `frontend/plugin-host/sandbox_secrets.js`, `frontend/plugin-host/sandbox_modules.js`, `frontend/plugin-host/sandbox_context.js`, `frontend/plugin-host/iframe_rpc_methods.js`, `frontend/plugin-host/nom_views.js`, `frontend/stratomicon-ui/index.js` |
| [`docs/assets/frontend-module-architecture.svg`](assets/frontend-module-architecture.svg) | Enforced 5-rank `frontend/` ES-module DAG (9 layers across `stratomicon-ui`, `transport`, `shared`, `declarative`, `tiling`, `views`, `plugin-host`, `shell`, `app.js`), 8-file CSS cascade, `types/frontend/*.d.ts`, `jsconfig.strict.json`, and `check-rules.py` guardrails. | `docs/architecture.md`, `docs/guides/tile-shell-architecture.md` | `frontend/app.js`, `frontend/index.html`, `jsconfig.strict.json`, `frontend/stratomicon-ui/`, `frontend/transport/`, `frontend/shared/`, `frontend/declarative/`, `frontend/tiling/`, `frontend/views/`, `frontend/plugin-host/`, `frontend/shell/`, `frontend/styles/`, `types/frontend/`, `scripts/check-rules.py` |

### 1.2 Crates, Plugins, and Specs Version Matrix

Authoritative versions for all crates, plugins, and specs (`docs/specs/*.md`, `>= 0.10.0`). `scripts/check-rules.py` enforces 1:1 manifest and mirror parity. Minor bumps (`X.Y.0` -> `X.(Y+1).0`) happen strictly at `/commit` or `/wt-merge` via `scripts/bump-versions.py`.

| Crate | Version | Scope | Manifest |
| :--- | :--- | :--- | :--- |
| `stratomicon-library` | `0.30.0` | `workspace` | [`crates/stratomicon-library/Cargo.toml`](../crates/stratomicon-library/Cargo.toml) |
| `stratomicon-plugin` | `0.38.0` | `workspace` | [`crates/stratomicon-plugin/Cargo.toml`](../crates/stratomicon-plugin/Cargo.toml) |
| `stratomicon-ruleset` | `0.15.0` | `workspace` | [`crates/stratomicon-ruleset/Cargo.toml`](../crates/stratomicon-ruleset/Cargo.toml) |
| `stratomicon-plugin-cli` | `0.8.0` | `workspace` | [`crates/stratomicon-plugin-cli/Cargo.toml`](../crates/stratomicon-plugin-cli/Cargo.toml) |
| `stratomicon-core` | `0.73.0` | `workspace` | [`crates/stratomicon-core/Cargo.toml`](../crates/stratomicon-core/Cargo.toml) |
| `stratomicon-protocol` | `0.47.0` | `workspace` | [`crates/stratomicon-protocol/Cargo.toml`](../crates/stratomicon-protocol/Cargo.toml) |
| `stratomicon-server` | `0.37.0` | `workspace` | [`crates/stratomicon-server/Cargo.toml`](../crates/stratomicon-server/Cargo.toml) |
| `stratomicon-app` | `0.108.0` | `workspace` | [`crates/stratomicon-app/Cargo.toml`](../crates/stratomicon-app/Cargo.toml) |
| `stratomicon-pdf-toolkit` | `0.15.0` | `standalone` | [`plugins/core/app-pdf/wasm/Cargo.toml`](../plugins/core/app-pdf/wasm/Cargo.toml) |

| Plugin ID | Name | Version | Origin | Required | Manifest |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `app-docs` | Documents | `0.61.0` | `core` | `true` | [`plugins/core/app-docs/plugin.nom`](../plugins/core/app-docs/plugin.nom) |
| `app-gallery` | Gallery | `0.24.0` | `core` | `false` | [`plugins/core/app-gallery/plugin.nom`](../plugins/core/app-gallery/plugin.nom) |
| `app-graph` | Graph | `0.19.0` | `core` | `false` | [`plugins/core/app-graph/plugin.nom`](../plugins/core/app-graph/plugin.nom) |
| `app-infobox` | Infobox | `0.2.0` | `core` | `false` | [`plugins/core/app-infobox/plugin.nom`](../plugins/core/app-infobox/plugin.nom) |
| `app-log` | Diagnostic logs | `0.25.0` | `core` | `true` | [`plugins/core/app-log/plugin.nom`](../plugins/core/app-log/plugin.nom) |
| `app-media` | Media | `0.53.0` | `core` | `false` | [`plugins/core/app-media/plugin.nom`](../plugins/core/app-media/plugin.nom) |
| `app-pdf` | PDF viewer | `0.23.0` | `core` | `false` | [`plugins/core/app-pdf/plugin.nom`](../plugins/core/app-pdf/plugin.nom) |
| `app-screenshot` | Screenshot | `0.2.0` | `core` | `false` | [`plugins/core/app-screenshot/plugin.nom`](../plugins/core/app-screenshot/plugin.nom) |
| `app-sync` | Sync | `0.11.0` | `core` | `true` | [`plugins/core/app-sync/plugin.nom`](../plugins/core/app-sync/plugin.nom) |
| `app-table` | Tables | `0.8.0` | `core` | `false` | [`plugins/core/app-table/plugin.nom`](../plugins/core/app-table/plugin.nom) |
| `mock-external` | Mock external plugin | `0.6.0` | `external` | `false` | [`plugins/examples/mock-external/plugin.nom`](../plugins/examples/mock-external/plugin.nom) |
| `task-tracker` | Task tracker (Declarative) | `0.3.0` | `external` | `false` | [`plugins/examples/task-tracker/plugin.nom`](../plugins/examples/task-tracker/plugin.nom) |

| Spec ID | Category | Version | Document |
| :--- | :--- | :--- | :--- |
| `nom-base-spec` | `category-1` | `1.0.0` | [`docs/specs/nom-base-spec.md`](specs/nom-base-spec.md) |
| `nom-sync-spec` | `category-1` | `1.0.0` | [`docs/specs/nom-sync-spec.md`](specs/nom-sync-spec.md) |
| `strat-config-spec` | `category-2` | `0.29.0` | [`docs/specs/strat-config-spec.md`](specs/strat-config-spec.md) |
| `strat-core-state-events-spec` | `category-3` | `0.23.0` | [`docs/specs/strat-core-state-events-spec.md`](specs/strat-core-state-events-spec.md) |
| `strat-document-spec` | `category-2` | `0.21.0` | [`docs/specs/strat-document-spec.md`](specs/strat-document-spec.md) |
| `strat-logging-spec` | `category-3` | `0.22.0` | [`docs/specs/strat-logging-spec.md`](specs/strat-logging-spec.md) |
| `strat-plugin-spec` | `category-2` | `0.36.0` | [`docs/specs/strat-plugin-spec.md`](specs/strat-plugin-spec.md) |
| `strat-ruleset-spec` | `category-2` | `0.14.0` | [`docs/specs/strat-ruleset-spec.md`](specs/strat-ruleset-spec.md) |
| `strat-server-mcp-spec` | `category-2` | `0.23.0` | [`docs/specs/strat-server-mcp-spec.md`](specs/strat-server-mcp-spec.md) |
| `strat-ui-design-spec` | `category-3` | `0.17.0` | [`docs/specs/strat-ui-design-spec.md`](specs/strat-ui-design-spec.md) |
| `strat-ui-framework-spec` | `category-3` | `0.32.0` | [`docs/specs/strat-ui-framework-spec.md`](specs/strat-ui-framework-spec.md) |
| `strat-ui-kit-spec` | `category-2` | `0.21.0` | [`docs/specs/strat-ui-kit-spec.md`](specs/strat-ui-kit-spec.md) |

### 1.3 Vertical-Slice Change Checklists

Print runnable step-by-step checklists and exact verification commands anytime with `python3 -B scripts/agent-orient.py --slice <command|nom-block|plugin|settings|svg>` (also supports `--changed`, `--brief`, `--contracts [query]`, `--symbols <file>`, `--tests <paths...>`, and `--who-imports <js>`):

| Slice (`--slice`) | Touch Sequence and Verification |
| :--- | :--- |
| `command` | 1. Declare command, DTOs, `occPolicy`, `errorCodes`, and opt-in `tauri`/`http`/`mcp` flags in `docs/contracts/api-contract.json` -> `python3 -B scripts/sync-api-overview.py --write`. 2. Implement `CoreApi` (`core/src/api/`) + DTO & `CoreBridge` (`protocol/src/`). 3. Wire Tauri (`app/src/commands/`), opt-in HTTP (`server/src/http/`), and opt-in MCP (`server/src/mcp/tools/`). 4. Add normalizer/RPC in `frontend/transport/` + `types/frontend/runtime_transport.d.ts` -> `./scripts/verify.sh --changed`. |
| `settings` | 1. Add default, bucket policy, and validator in `core/src/settings/{registry,domains,types}.rs`. 2. Handle runtime reaction in `settings/service.rs`, `api/settings.rs`, and `CoreEvent::SettingsChanged`. 3. Add UI control with scope badge in `frontend/views/` or plugin settings view. 4. Sync `docs/specs/strat-config-spec.md` (no premature version bump). |
| `nom-block` | 1. Author `STRAT-RULESET 0.5.0` `.nom` file (`rulesets/<domain>.nom`; zero `core`/`protocol` edits). 2. Declare `ruleset_file` (and optional `entity_handler`/`block_handler`) in `plugin.nom` with `<plugin_id>::<noun>` parity for Optional Core and External plugins. 3. Add scaffolding, Layer 2 validation, and `NOM-EXT-001` tests; sync `stratomicon.code-workspace` if adding a bundled Core plugin. |
| `plugin` | 1. Declare manifest metadata (`plugin_spec 0.5.0`), `requires`, permissions, and slots in `plugin.nom`. 2. Adopt Tier 2 tokens, `context.ui.components`, `createDisposableScope`, `observeTileVisibility`, `trimMemory()`, and host-brokered clipboard/file/link routing. 3. If external API changes, sync `docs/contracts/plugin-api-contract.json` + `python3 -B scripts/sync-plugin-api.py --write`; rebuild `app-pdf` WASM via `scripts/build-plugin-wasm.sh`. |
| `svg` | 1. Run `python3 -B scripts/agent-orient.py --changed` to list triggered SVGs from Section 1.1. 2. Preserve `1200`px `viewBox`, dark `STRAT-UI` palette, `role="img"`, `<title>`, `<desc>`, and zero active scripts/URLs. 3. If adding/removing an SVG, sync Section 1.1, `docs/spec-governance.md`, and embedding docs -> `python3 -B scripts/check-rules.py --scope docs`. |

## 2. Rust Workspace (`crates/`)

Unidirectional DAG: `stratomicon-library` -> `stratomicon-plugin` / `stratomicon-ruleset` -> `stratomicon-plugin-cli` and `stratomicon-core` -> `stratomicon-protocol` -> `stratomicon-server` / `stratomicon-app`. Shared deps live in root `Cargo.toml`.

### `crates/stratomicon-library/src/` (Rank 0, `std`-only)

| Module / Directory | Responsibility |
| :--- | :--- |
| `nom_base/{mod,model,lexer,parser,serializer}.rs` | Rule-blind `NOM Base 1.0.0` Layer 1 AST, lexer, single-pass `O(N)` parser, canonical serializer. |
| `image_xmp/{mod,types,jpeg,png,webp,gif_svg,isobmff,video_header,sidecar}.rs` | Lossless JPEG/PNG/WebP/GIF/SVG and read-only ISO BMFF (`MP4`/`M4V`/`MOV`/`3GP`) XMP extract/splice, video header metadata, and universal `.xmp` companion sidecar pairing. |
| `media_probe/{mod,types,asf,isobmff,isobmff_codecs,ebml,ogg,flac,riff,mpeg,mpeg_adts,realmedia,sniff,image}.rs` | Pure `std`-only bounded container sniffer, video/audio codec, and image header prober with streaming follow-up directives. |
| `time/{mod,calendar,nom_timestamp,utc_timestamp}.rs` | Calendar math, `NOM-TYPE-001` `NomUtcTimestamp`, UTC ISO-8601 parsing/formatting. |
| `base64.rs`, `http.rs`, `identifier.rs`, `nom_id.rs`, `path.rs`, `path_exclusion.rs`, `semver.rs`, `sha256.rs`, `tags.rs`, `thumbnail.rs`, `uri.rs`, `xmp.rs` | Strict Base64, RFC 9110 `If-None-Match`/byte `Range`/media-type helpers, identifiers, Base62 IDs/addresses, vault paths/MIME, `PathExclusionSet`, SemVer 2.0.0, SHA-256/`CanonicalDigestHasher`, hierarchical `#tag/subtag` normalization, thumbnail/animation header inspection, percent-decoding/sanitization, and XXE-safe XMP packet codec. |

### `crates/stratomicon-plugin/src/` (Rank 1, `STRAT-PLUGIN 0.5.0`)

| Module / Directory | Responsibility |
| :--- | :--- |
| `lib.rs`, `error.rs`, `security.rs`, `sync_contract.rs` | Public facade, `PluginError`, risk tiers (`Low`/`Medium`/`High`), `PluginTrustPolicy`, sync rule/hook contracts. |
| `manifest/{mod,types,paths,validate,parser}.rs`, `manifest/blocks/*` | `plugin.nom` AST, runtime path validation, block decoders (`ui`, `handler`, `runtime`), top-level parser. |
| `package/{mod,archive,directory,path_tracker,safe_fs,version,whitelist,zip_codec,zip_writer}.rs` | `.nomp` ZIP reader & deterministic writer (`pack_plugin_directory`), unpacked dir hasher, case-folding `PathCollisionTracker`, TOCTOU-safe opener, `CorePluginWhitelist`. |
| `registry/*`, `routing/*`, `views/*` | `PluginRegistry` discovery/SemVer/reload/asset reads; 4-stage file, `link_handler`, `STRAT-PLUGIN-019` `.nom`, and `thumbnail_provider` routers; declarative `table`/`list`/`board` view parser/validator. |
| `wasm_runtime/{mod,abi,cache,host_fs,png_encode,wasmi_engine}.rs` | `WasmEngine` ABI v2, generation-guarded LRU module cache, streaming read-only file-slice imports, pure-Rust PNG encoder, `WasmSandboxLimits`. |

### `crates/stratomicon-ruleset/src/` (Rank 1, pure `STRAT-RULESET 0.5.0`)

- `lib.rs`, `model.rs`, `diagnostics.rs`, `{primitives,arg_parser,meta_parser,compiler,registry,validator}/*`: Facade (`compile`, `check_ruleset`, `validate`), 13 regex-free `O(L)` primitives, field/slot parser, conflict/rooting compiler, `CompiledRegistry`, and read-only Layer 2 validator.

### `crates/stratomicon-plugin-cli/src/` (Rank 2, standalone `strat-plugin` CLI)

- `main.rs`, `lib.rs`, `{cli,init,check,js_css_lint,pack,inspect,dev}.rs` (+ `tests/cli_integration.rs`): 4-template scaffolding, host-parity manifest/ruleset/view/vendor/JS/CSS/hygiene checker, deterministic `.nomp` packer, JSON inspector, and check-guarded live vault mirror.

### `crates/stratomicon-core/src/` (Rank 2, passive entity-blind core)

| Subsystem | Key Modules and Responsibility |
| :--- | :--- |
| Public facade & primitives | `lib.rs`, `api/{cache,change_groups,vault,entities,files,file_handlers,file_tags,history,settings,plugins,plugin_secrets,plugin_wasm,ruleset,logging,events,thumbnails,webdav_sync,workspace_state}.rs`, `api/sync/*`, `cache/{mod,types,store}.rs`, `change_group.rs`, `clock.rs`, `error.rs`, `events.rs`, `fs_util.rs`, `index_health.rs`, `revision.rs`, `runtime.rs`, `secret_store.rs`. |
| Write pipeline & services | `mutation/{coordinator,entity_ops,patch_ops,history_ops,sync_ops,reconcile,file_ops/*}` (5-stage OCC/history/index/event pipeline); `services/{change_group,document,logging,plugin,plugin_secrets,plugin_wasm,query,read_service,telemetry,vault_session,workspace}` + parallel WAL `CoreReadHandle`. |
| `.nom`, queries & index | `nom/{model,patch,inline,diagnostic,sync}`; `query_engine/{model,validate,compiler,view_compiler}`; `storage/index/{store,schema,extract,file_tags_index,fingerprint,graph,ledger,query,query_engine_exec,read_pool,rebuild,service,sync}` (`SQLite` v9 in `db/index.sqlite3`, 31 secondary indexes + `trg_entities_after_delete`, `FTS5`, XMP media tags, chunked `rayon` rebuild). |
| Storage layout, files & vault | `storage/layout.rs` (5 OS-native roots, `STORAGE-PATH-001`), `storage/files/*` (prefix-guarded atomic `FileStore`, ETag/Range, universal `is_sidecar` marking), `storage/file_tags/*` (embedded + `.xmp` tags, universal companion `.xmp` move/copy/delete), `storage/vault/{open_vault,registry}`, `history/{store,types}` (compact manifest + content-addressed blobs), `workspace_state/*` (`state/workspace.json`). |
| Settings, logging & thumbnails | `settings/{types,registry,domains,json_codec,nom_codec,merge,store,service}` (`device`/`vault_local` JSON + split synced `vault_shared` `settings.nom` & `settings/plugins/<id>.nom`, `McpEnabledGate`); `logging/{types,sanitize,format,parse,store,files,trace}` (`LogFilterGate`, zero-alloc `PerfTraceSpan`); `thumbnails/{os_backend,os_linux,os_windows,cache,worker,preview}` (`LOCAL_THUMBNAILS/{vaults/<id>,system}/` LRU cache, header-only `HEAD`, Tier B previews). |
| WebDAV & `NOM Sync 1.0.0` | `sync/{engine/*,credentials/*,webdav_remote,webdav_xml,webdav_config,nom_reconcile,handlers_builtin,xmp_merge,conflict,resolution,store,store_json,orchestrator,simulator,verify}`: Phase 0 shared settings sync, zero-DOM compact baseline/conflict codec (`store_json`), RFC 4918 `WebDavRemote`, OS keyring + RAM fallback, `XmpTagMergeHandler`, multi-device simulator. |

### `crates/stratomicon-protocol/src/` (Rank 3, wire DTOs & `CoreBridge`)

- Wire DTOs: `lib.rs`, `contract.rs`, `cache.rs`, `change_groups.rs`, `nom_ast.rs`, `entities.rs`, `entity_patches.rs`, `events.rs`, `files.rs`, `history.rs`, `logging.rs`, `media_probe.rs`, `plugins.rs`, `query.rs`, `ruleset_{schema,validation}.rs`, `settings.rs`, `sync.rs`, `telemetry.rs`, `thumbnails.rs`, `vault.rs`, `workspace_state.rs`.
- `bridge/{mod,cache,change_groups,vault,entities,files,history,plugins,settings_logs,sync,thumbnails,workspace_state}.rs`: Single-writer `mutate_core`, parallel WAL `read_parallel`, off-lock WASM/cache/sync/index/file/thumbnail execution, `LogFilterGate`, `McpEnabledGate`, lock telemetry.

### `crates/stratomicon-server/src/` (Rank 4, `axum` HTTP/SSE + MCP `2026-07-28`)

- Entry & runtime: `main.rs`, `lib.rs`, `config.rs`, `security.rs` (loopback `Host`/`Origin`/Bearer), `error.rs`, `state.rs`, `events.rs` (SSE), `stdio.rs`.
- `http/{mod,middleware,mcp_http,binary,cache,change_groups,vaults,entities,entity_patches,files,history,plugins,settings_logs,sync,thumbnails,workspace_state}.rs`: `/api/*` REST, `BoundedJson<T>`, Range/ETag binary & thumbnail/preview routes, Streamable HTTP `/mcp`.
- `mcp/{mod,protocol,resources}.rs`, `mcp/tools/{mod,schemas,executors,validation}.rs`: Stateless MCP `2026-07-28` dispatcher, resources (`stratomicon://settings`), prompts, and opt-in tools (live counts in `docs/contracts/api-overview.md`).

### `crates/stratomicon-app/src/` (Rank 5, Tauri v2 desktop & Android shell)

| Subsystem | Key Modules and Responsibility |
| :--- | :--- |
| Core entry & protocol | `build.rs` + `core_plugins/{bundle,whitelist}` (SHA-256 whitelist), `lib.rs` (`shutdown_for_exit`), `bootstrap.rs`, `cli.rs` (`--dev-plugin`), `dev_plugin_watcher.rs`, `ipc.rs`, `linux_media_stream.rs` (Linux-only lazy loopback media Range streamer), `media_session/{mod,state,linux}.rs` (cross-platform OS media session + Linux MPRIS2 D-Bus server), `protocol.rs` (`stratomicon-plugin://` `/sandbox`, `/system-file/<token>`, `/thumb/*`, Range/304), `http_conditional.rs`, `fs_open_flags.rs`, `platform_os.rs`, `screenshot.rs`, `screenshot_android.rs`, `server_manager.rs`, `window_state.rs`, `thumbnails_{android,system}.rs`. |
| IPC & credentials | `commands/{mod,cache,change_groups,vault,entities,entity_patches,files,history,settings_logs,plugins,platform_window,sync,system_fs,thumbnails,workspace_state}.rs` (`run_blocking_ipc`); `credentials/{mod,desktop,android}.rs` (`HostSecretStore` over OS keyrings + RAM fallback). |
| Desktop `system_fs/` & `vault_watcher/` | `system_fs/{dto,grants,shared,desktop,android_stub,runtime,jobs,watcher,device_watcher,devices*,read_ops,places_recents,write_ops,transfer_ops,archive_*,trash_ops,launch_ops,linux_desktop_apps}.rs`; `vault_watcher/{desktop,platform,state}.rs` (live `notify` watcher + `.stratomicon/settings.nom` & `settings/plugins/*.nom` live reload, compiled out on Android). |

## 3. Frontend App Shell (`frontend/`)

155 vanilla ES-module JS files across 9 layers (enforced 5-rank DAG), 8 ordered CSS sheets (`styles/*.css` + `stratomicon-ui/stratomicon-ui.css`), 5 ambient `.d.ts` files (`types/frontend/*.d.ts`, `jsconfig.json`, `jsconfig.strict.json`), zero build step:

| Layer (Rank) | Files | Core Responsibility and Key Modules |
| :--- | :--- | :--- |
| `stratomicon-ui/` (0) | 17 JS + 1 CSS | Frozen `context.ui` v`1.0.0` (7 namespaces, 25 builders, 30 `UI_TOKENS`, `.skit-*`): `components*` (virtual grid/list, config form, controls, layout), `dom_helpers`, `lifecycle_helpers`, `overlay_*`, `pointer_drag*`, `selection_engine`, `shortcut_manager`, `theme_helpers`. |
| `transport/` (0) | 21 JS | Sole Tauri/`fetch` boundary: `index.js`, `shared.js`, `errors.js`, `clipboard.js`, 9 `norm_*.js` normalizers (incl. `norm_cache.js`, `norm_media_probe.js`), `plugin_assets.js`, `system_fs.js`, `http.js`, `http_sse.js`, `tauri.js`, `tauri_events.js`, `tauri_system_fs.js`. |
| `shared/` (1) | 18 JS | Pure shell-wide helpers: `dom`, `i18n` (`en`/`en-GB`/`de`), `icons`, `brand_logo`, `clipboard`, `clipboard_model`, `context_menu`, `context_menu_budget`, `data_transfer`, `pointer_drag_utils` (shared pointer-drag threshold/gesture helpers), `plugin_{config_watch,media_urls,thumbnail_pool,vault_watch}`, `radial_{layout,gesture,menu,menu_config}`. |
| `declarative/` (2) | 5 JS | Zero-code `.nom` views: `query`, `renderers` (6 safe-DOM cell types), `layouts` (`table`/`list`/`board` + Kanban DnD), `controller`, `controller_helpers`. |
| `tiling/` (2) | 17 JS | BSP layout & chrome: `types`, `bsp_tree`, `layout_solver`, `responsive_policy`, `workspace_store*` (presets, undo/redo), `window_shell*` (header/drawers), `stage`, `top_bar`, `ribbon_bar`, `ribbon_drag`, `drag_controller`, `shortcuts`, `fast_switcher`, `toasts`. |
| `views/` (2) | 22 JS | Host-owned modal/pane views: `vault*`, `settings`, `settings_{nav,bindings,server_pane,plugins_actions}`, `switch_helpers`, `vault_storage_settings`, `actions_overview`, `actions_overview_model`, `radial_menu_editor`, `plugins*`, `file_handling`, `cache_settings`, `image_tag_storage_settings`, `thumbnail_settings`, `vault_exclusions`, `vault_watcher_settings`. |
| `plugin-host/` (2) | 26 JS | Sandbox & iframe host: `bridge_diagnostics`, `helpers`, `sandbox*` (dispatch, cache, secrets, systemFs, bootstrap, context, crypto, kit_entry, modules, transfer, ui_adapter, window_shell), `iframe_{assets,slots,rpc,rpc_methods,rpc_system_fs,host}`, `lazy_runtime`, `style_registry`, `nom_views`, `file_views`, `thumbnails`. |
| `shell/` (3) | 28 JS | App Shell orchestrator: `host*`, `action_registry`, `command_registry`, `auto_settings`, `clipboard`, `context_menu_{host,resolver}`, `data_transfer`, `declarative_views`, `diagnostics`, `dom`, `chrome_bindings`, `events`, `file_routing`, `link_routing`, `media_link`, `os_media_session`, `overlays`, `plugin_api`, `plugin_registrars`, `plugins`, `presentation_modes`, `session_{persistence,restore,state}`, `vault_lifecycle`. |
| Root + `styles/` (4) | `app.js`, `index.html`, 7 CSS | `mountApp()` bootstrap, `#startup-error-screen`, ordered stylesheets `styles/{tokens,tile_shell,window_shell,primitives,overlays,modals,views}.css` + `favicon.svg`. |

## 4. Bundled Core Plugins (`plugins/core/`)

Authoritative versions live in Section 1.2; `plugins/examples/` ships unwhitelisted external references (`mock-external/` sandboxed iframe + `context.settings`, `task-tracker/` zero-code `DeclarativeOnly` views).

| Plugin (`plugins/core/`) | Mode / Slot / Assets | Key Architecture and Subsystems |
| :--- | :--- | :--- |
| `app-docs/` (`required true`) | `multi`, `nom_entity_host` + `vault_file_host`, `rulesets/document.nom`, `assets/starter/*.nom` | Entry/runtime (`app-docs`, `app_docs_runtime`, `app_docs_registrations`, `editor_settings_view`); models (`workspace_*`, `file_tree_model`, `file_tree_drop_model`, `file_tree_selection`, `fixed_blocks_model`, `bookmarks_model`, `tags_model`, `xmp_sidecar_model`, `catalog_store`, `conflict_model`, `document_*`, `entity_patch_diff`, `editor_model`, `nom_*`, `template_*`, `inline`, `wiki_aids_model`, `hover_preview_model`); controllers (`save_*`, `undo_history`, `navigation`, `pane_*`, `window`, `inline_*`, `block_mutation_actions`, `clipboard_actions`, `explorer_*`, `bookmarks_tags`, `search_inspector`, `unlinked_mentions`, `file_actions`, `file_batch_actions`, `reactive_sync`, `external_conflict_sync`, `conflict`, `core_event_handlers`); views & 7 core block components (`display_*`, `raw_editor*`, `autocomplete`, `hover_preview*`, `block_drag`, `block_insert_picker`, `file_tree_drag`, `context_menu_*`, `*_block_component*`, `schema_*`). |
| `app-media/` (`required false`) | `multi` (`placement none`), `rulesets/media.nom` (`app-media::{image,video,audio}`) | Entry/models (`app-media`, `media_model`, `media_security`, `media_icons`, `media_meta_bar`, `media_status_banner`, `media_block_shared`, `media_error_messages`, `media_playback_diagnostics`, `media_playback_watchdog`, `media_stream_loader`, `media_viewport_shared`, `media_transport_shared`, `media_visual_stage`, `image_export_diagnostics`, `image_source_loader`, `srt_converter`, `video_source_loader`, `video_subtitles`, `audio_source_loader`, `audio_artwork`); views/components (`media_viewer_workspace`, `media_inspector_drawer`, `image_viewport`, `image_annotator_{model,renderer,toolbar,controller}`, `video_hud`, `video_viewport`, `audio_hud`, `audio_viewport`, `media_viewer_element`, `image_block_element`, lazy click-to-load `video_block_element` & `audio_block_element`, `media_settings_view`). |
| `app-gallery/` (`required false`) | `single` (`placement top`), `requires app-media` | Unified Images + Videos gallery: `app-gallery`, `gallery_model`, `gallery_tags_model`, `gallery_source_loader` (`context.thumbnails`), `gallery_grid_surface` (`createVirtualGrid`), `gallery_context_menu`, `gallery_view`, `gallery_actions`, `gallery_tag_editor`, `gallery_drawers`, `gallery_settings_view`. |
| `app-graph/` (`required false`) | `multi` (`placement top`), zero WASM | Global/local link graph: `app-graph`, `graph_theme` (Tier 2 tokens), `graph_query`, `graph_path` (BFS), `graph_history`, `graph_state`, `graph_presets` (`vault_shared`), `graph_model`, `graph_spatial` (Barnes-Hut + spatial hash), `graph_layout_modes`, `graph_physics`, `graph_layout`, `graph_export` (SVG/PNG), `graph_data_loader`, `graph_canvas*`, `graph_drawer_{groups,filters,physics,inspector}`, `graph_toolbar`, `graph_shell_interactions`, `graph_view`, `graph_settings_view`. |
| `app-infobox/` (`required false`) | Zero `ui_slot`, `rulesets/infobox.nom` (`app-infobox::infobox`, `embed_blocks` `slot`) | `app-infobox`, `infobox_model`, `infobox_markdown`, `infobox_editor_view`, `infobox_block_element` (Framed Card, queryable direct rows, host-mediated embedded plugin slots). |
| `app-sync/` (`required true`) | Top Bar pill + `Settings -> Sync`, `sync:manage` | `app-sync`, `sync_settings_view`, `sync_conflict_{controller,model,view}` (WebDAV configuration, Conflict Center, Phase 0 `tombstone_retention_days`). |
| `app-log/` (`required true`) | `single` (Core-only `placement bottom`), `global_write_domains logging` | `app-log`, `log_runtime`, `log_registrations`, `log_settings_view`, `log_viewer*` (`Logs` + `Bridge inspector` switcher), `log_bridge_inspector_view`, `log_diagnostics_drawer`, `log_filter_model`, `log_virtual_console`. |
| `app-pdf/` (`required false`) | `multi` (`placement none`), optional `pdf_toolkit.wasm` | `app-pdf`, `pdf_model`, `pdf_assembler`, `pdf_source_loader`, `pdf_viewer_workspace`, `pdf_viewport`, `pdf_inspector_view`, `pdf_toolkit_panel`, `pdf_viewer_element`, plus standalone zero-dep Rust WASM crate `wasm/src/{lib,abi,json,inflate,pdf_*}.rs`. |
| `app-screenshot/` (`required false`) | `ribbon_action` (`placement top`) + `settings`, `requires app-media` | Shell-wide Omasnap-style screenshot tool: `app-screenshot`, `screenshot_model`, `screenshot_overlay` (frozen scrim/cutout/crosshair/tile highlight/aspect lock), `screenshot_preview_card` (timed bottom-right Copy/Edit/Pin card), `screenshot_settings_view`. |
| `app-table/` (`required false`) | Zero `ui_slot`, `rulesets/table.nom` (`app-table::{table,query}`) | `app-table`, `table_model`, `table_markdown`, `table_grip_menus`, `table_editor_view`, `table_block_element`, `query_table_{model,render,editor_view,element}`. |

## 5. Platform Overlays, Build Layout, Tests, and Tooling (`platforms/`, `tests/`, `scripts/`)

### Platform Overlays, Config, SDK, and CI

- `platforms/android/`: Tracked Android overlay (`AndroidManifest.xml`, `MainActivity.kt`, `CredentialStorePlugin.kt`, `ScreenshotPlugin.kt`, `ThumbnailPlugin.kt`, `res/xml/file_paths.xml`, `res/values*/{colors,themes}.xml`).
- Root build & CI: `rust-toolchain.toml` (pinned MSRV `1.101.0`, `rustfmt`/`clippy`/`wasm32-unknown-unknown`), `.cargo/config.toml`, `.github/workflows/{ci,plugin-verify}.yml`, `stratomicon.code-workspace` (checked by `check-rules.py`), intermediate builds in `build/{cargo,wasm}/`, packaged outputs in `dist/{<platform>,sdk}/`.
- `sdk/`: Versioned Plugin Dev SDK (`sdk/types/stratomicon-plugin-sdk.d.ts`, `sdk/plugin-test-host/{index,manifest_loader}.mjs` with real `IframeSandbox` helpers, portable zero-Rust `sdk/tools/check-plugin-hygiene.py`).

### Test Suites (`tests/` and Crate Integration Binaries)

- **Rust integration & benchmarks:** Single-binary `crates/stratomicon-{plugin,protocol,core,server}/tests/integration.rs` (`autotests = false`), `stratomicon-plugin-cli/tests/cli_integration.rs`, plus standalone `scale_benchmarks.rs` (`core`) and `lock_contention_benchmarks.rs` (`protocol`).
- **Frontend suites (`tests/frontend/`):** 109 `*.test.mjs` suites + `helpers/{mock_dom,shell_harness,app_base_harness,sandbox_bridge,shell_styles}.mjs` run via `node --test --test-force-exit --test-timeout=60000` with `scripts/node-test-reporter.mjs` and leak-safe `createSafeTestTimers` / `createSandboxTestHarness({ testContext })`.
- **Script regression suites (`tests/scripts/`):** `shell_helpers.py` (`resolve_bash_executable`) + 9 parallel Python `unittest` suites: `test_{agent_orient,bump_versions,cargo_gc,check_rules,impact_scope,install_linux,plugin_sdk,verify,wt}.py`.

### Tooling Scripts (`scripts/`)

| Script Group | Files and Purpose |
| :--- | :--- |
| Orientation & impact scope | `scripts/agent-orient.py` (`--changed`, `--brief`, `--slice`, `--contracts`, `--symbols`, `--tests`, `--who-imports`, `--json`), `scripts/impact-scope.py` (deterministic Cargo/JS/doc impact & `--format commands` resolver). |
| Verification runner & helpers | `scripts/verify.sh` (`--changed`, `--paths`, `--since`, `--staged`, `--mode task\|merge`, `--explain-scope`, `--print-commands`, `--fail-fast`, `--summary-json`, `--memory-cap`, `--push`, `--fast`, `--full`, `--cross`, `--e2e`, `--serial`, `--verbose`), `scripts/_verify_helpers.py`, `scripts/_shell_common.sh`, `scripts/_lib.py`, `scripts/node-test-reporter.mjs`, `scripts/run-frontend-e2e.mjs` (Chromium CDP smoke), `scripts/run-scale-benchmarks.sh` (`--rss`, `--profile`). |
| Rule enforcement | `scripts/check-rules.py` (`--scope`, `--paths`, `--audit-diff`, `--fail-on-audit`, `--json`, `--explain`, `--show-advisories`) backed by `scripts/rules/{audit_diff,contracts,diagnostics,js_rules,rust_rules,rust_scanner,versions_docs,workspace}.py`. |
| Contracts & versioning | `scripts/sync-api-overview.py` (`--write`/`--check`), `scripts/sync-plugin-api.py` (`--write`/`--check`), `scripts/bump-versions.py` (commit-time minor version bumps & mirror sync). |
| Worktrees & packaging | `scripts/wt.sh`, `scripts/wt-title.py`, `scripts/cargo-gc.py`, `scripts/build-plugin-sdk.sh`, `scripts/pack-plugin.sh`, `scripts/build-plugin-wasm.sh`, `scripts/build-android-apk.sh`, `scripts/build-linux.sh`, `scripts/install-linux.sh`. |
