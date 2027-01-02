# Stratomicon Core State Machine and Reactive Event Specification

**Version:** 0.23.0
**Status:** Active (Internal Architecture)
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

Defines `stratomicon-core`'s internal service architecture, 5-stage `MutationCoordinator` write pipeline, `SQLite` v9 index consistency/recovery state machine, single-vault `CoreApi` lifecycle, Single-Writer + Parallel-Reader `CoreBridge` concurrency, bounded event bus, and reactive transport/UI delivery.

## Quick Reference

| Aspect | Value |
| :--- | :--- |
| Primary crates | `crates/stratomicon-core/`, `crates/stratomicon-protocol/`, `crates/stratomicon-server/`, `crates/stratomicon-app/` |
| Index schema | `SQLite` v9 (`INDEX_SCHEMA_VERSION = 9`, `FTS5` trigram, 31 secondary indexes, WAL `IndexReadPool`) |
| Write pipeline | 5-stage `MutationCoordinator` with `"sha256:<64-hex>"` OCC & durable `index-recovery.json` ledger |
| Event bus | `MAX_RETAINED_EVENTS = 512`, `MAX_EVENT_SUBSCRIBERS = 64`, Tauri `stratomicon://core-event` & SSE `/api/events` |
| Vault model | Single active vault (`Closed` / `PathConfigured` / `Open`) tracked by monotonic `vault_epoch` & `event_seq` |
| Companion docs | [NOM Sync](nom-sync-spec.md), [STRAT-CONFIG](strat-config-spec.md), [Server & MCP](strat-server-mcp-spec.md), [Diagnostic Logging](strat-logging-spec.md) |

## 1. Internal Service Architecture and `MutationCoordinator` (`stratomicon-core`)

![Five-stage MutationCoordinator write pipeline, crash recovery, and reactive events](../assets/mutation-pipeline-and-events.svg)

`CoreApi` (`crates/stratomicon-core/src/api/`) is a thin public facade delegating all domain work to strictly acyclic internal modules:

| Module / Service | Source Path | Responsibility |
| :--- | :--- | :--- |
| `VaultSession` | `services/vault_session.rs` | Owns `CoreSession` and `Option<OpenVault>`; manages open/close teardown, `vault_epoch`, vault registry, off-lock index rebuilds, and `trim_memory`. |
| `ChangeGroupService` | `services/change_group.rs` | Bounded in-memory change groups (`MAX_RETAINED_CHANGE_GROUPS = 64`, `MAX_ENTRIES_PER_CHANGE_GROUP = 1_024`) tied to `vault_epoch`, dry-run preview, audit logs, and cancellation (explicitly non-ACID across files). |
| `DocumentService` | `services/document.rs` | Coordinates entity/file reads and routes all writes (including 7 fine-grained block/field patch ops) exclusively through `MutationCoordinator`. |
| `QueryService` & `query_engine/` | `services/query.rs`, `query_engine/` | Catalog, search, backlinks, folders, files, and generic declarative `VaultQuery` compiled to 100% parameterized `SQLite` with schema-aware types (`CoreError::InvalidQuery`). |
| `CoreReadHandle` / `CoreReadSession` | `services/read_service.rs` | Parallel read-only facade off the `CoreApi` mutex over immutable `Arc<VaultReadSnapshot>`, `Arc<CompiledRegistry>`, `Arc<FileStore>`, and WAL `IndexReadPool`. |
| `PluginService` | `services/plugin*.rs` | Owns `PluginRegistry`, atomic `Arc<CompiledRegistry>` publication into `CoreReadHandle`, policy sync, and off-lock WASM command prepare/commit. |
| `StorageLayout` & `CacheRuntime` | `storage/layout.rs`, `cache/` | Central OS-native five-root path authority (`LOCAL_APP_DATA`, `LOCAL_CACHE`, `LOCAL_TEMP`, `LOCAL_THUMBNAILS`, `SHARED_DATA`) and sandboxed persistent/session-temp binary cache (`CacheRuntime`). |
| `SettingsService` / `SettingsStore` | `settings/` | Unified 3-bucket Settings Store (`device`, `vault_local`, split synced `vault_shared`); full contract in [STRAT-CONFIG](strat-config-spec.md). |
| `WorkspaceService` & `LogService` | `services/{workspace,logging}.rs` | Disposable `state/workspace.json` per vault (`vault_epoch`-guarded) and `LogStore` ([Diagnostic Logging](strat-logging-spec.md)). |
| `FileStore` | `storage/files/file_store.rs` | Single physical filesystem boundary: contained reads, Stage 1 preconditions, prefix-guarded atomic writes/renames/deletes (`fs_util.rs`). |
| `IndexService` | `storage/index/` | Separates `&self` reads from `&mut self` updates; owns `IndexHealthTracker`, targeted repair, crash recovery, staging swaps, WAL `IndexReadPool`, and `SQLite` v9. |
| `OpenVault` | `storage/vault/open_vault.rs` | Pairs `Arc<FileStore>`, `IndexService`, `HistoryStore`, and `SyncLocalStore` with disjoint mutable borrows. |
| `HistoryStore` | `history/` | Device-local document history (`<local_data>/vaults/<id>/history/manifest.json` + deduplicated `blobs/<sha256>.blob`); 3-pass retention pruning, `excluded_paths`, zero Git dependency. |
| `SyncLocalStore` | `sync/store.rs` | Device-local sync baselines (`baseline.json`, `blobs/<sha256>.blob`) and fail-closed `conflicts.json` under `<local_data>/vaults/<id>/sync/`. |
| `EventBus` | `events.rs` | Tracks monotonic `event_seq` and `content_revision`, bounded ring buffer, and synchronous subscriber notifications. |

### 1.1 Five-Stage `MutationCoordinator` Pipeline and OCC (`mutation/`, `revision.rs`)

Canonical content revisions (`Revision`) use `"sha256:<64-lowercase-hex>"` (`71` ASCII bytes) over exact raw on-disk bytes (`stratomicon_library::Sha256`) with constant-time comparison (`CoreError::InvalidRevision`).

Every vault write runs through `MutationCoordinator::run_five_stage_pipeline` (or `run_dry_run_stages_one_and_two` for `dry_run: true`, skipping Stages 3..5 and history).

Mutations carry `MutationKind` (`StructuredNom`, `RawNomEdit`, `RawTextEdit`, `StructuralPathOperation`, `HistoryRestore`, `SyncWrite`, `ExternalReconciliation`), `MutationOrigin`, and `RevisionCheck`:

| Stage | Behavior & Failure Policy |
| :--- | :--- |
| **1. Prepare & Validate** | Read-only checks over `FileStore`, `IndexService`, and `CompiledRegistry` (zero disk/dir/index/event writes). Captures `ObservedRevision` (`Absent`, `Present(Revision)`, `ExistingNonRegular`, `UncheckedExisting`) and optional `PreparedHistoryCapture` (when `history.enabled` and path not excluded). |
| **2. Revision Check (`OptimisticRevisionGuard`)** | Enforces `(MutationKind, RevisionCheck)` policy before disk I/O (matrix below); rejects stale/missing revisions with `CoreError::RevisionConflict { target, expected_revision, current_revision }`. |
| **3. Authoritative Disk Commit (`FileStore`)** | Pre-marks affected path(s)/prefix(es) durably in `index-recovery.json`, re-hashes live disk target against `expected_revision` (TOCTOU guard), and executes atomic replace/rename/unlink. On failure, rolls back ONLY newly added ledger entries and skips Stages 4..5. Once committed, writes `PreparedHistoryCapture` fault-isolated (failures log `history.capture_failed` without rolling back disk). |
| **4. Best-Effort Index Update (`IndexService`)** | Syncs `SQLite`. On success, clears committed paths from `index-recovery.json` (transitioning `Dirty -> Current` when empty). On failure, NEVER rolls back disk: retains dirty paths, transitions `Dirty` (or `Degraded` on structural SQLite errors), logs `INDEX` error, queues `IndexHealthChanged`, and tags DTO with `index_status`. |
| **5. Event & Log Publication** | Emits `LogStore` entries, domain events on `EventBus` (carrying Stage 3 `revision`), and queued `IndexHealthChanged`. Always runs after a Stage 3 commit even if Stage 4 failed. |

**`RevisionCheck` Policy Matrix:**

| Variant | Operations | Rule |
| :--- | :--- | :--- |
| `Exact(Revision)` | `save_entity`, 7 block/field patch ops, `save_raw_nom`, `save_raw_nom_file`, `save_raw_text_file`, `plugin_save_raw_text_file` | Mandatory exact match; rejects mismatch or absent file with `RevisionConflict`. |
| `ExactOrMustNotExist(Option<Revision>)` | `restore_document_version`, `apply_sync_write` | `Some(rev)` required if target exists; `None` required if creating/recreating. `SyncWrite` enforces Layer 1 + unique `<entity_id>`, keeps Layer 2 non-blocking, captures `HistoryOrigin::Sync`. |
| `MustNotExist` | `create_entity`, `copy_vault_file`, `plugin_copy_vault_file`, `create_folder` | Fails with `TargetPathExists` / `FolderAlreadyExists` if occupied. |
| `OptionalExact(Option<Revision>)` | `move_entity`, `delete_entity`, `move_vault_file`, `delete_vault_file`, `plugin_{move,delete}_vault_file` | Strictly enforced when `Some`; omitted (`None`) allowed for explorer mutations. |
| `FolderMutation` / `ExternalReconciliation` | Folder rename/move/delete; external disk reconciliation | Explicit non-bypass variants. |

- **Universal companion `.xmp` sidecar lifecycle:** Any non-`.xmp` vault file (video, image, audio, PDF, RAW, `.nom`, or arbitrary file) pairs with preferred `<file>.xmp` and unambiguous fallback `<stem>.xmp` sidecars (sole non-`.xmp` sibling with that stem and no extensionless `<stem>` file; never chaining `.xmp.xmp`), flagged `is_sidecar: true` on discovery (`mark_paired_xmp_sidecars`) and single-file creation. `move_vault_file`, `move_entity`, `copy_vault_file`, `delete_vault_file`, and `delete_entity` transparently carry companion `.xmp` sidecars in Stage 3 (upgrading fallback `<stem>.xmp` to `<new_file>.xmp` on destination stem clashes or extensionless targets, rejecting symlinks/excluded paths, never clobbering existing files, logging `file_tags.sidecar_io_failed` on failure) and emit `VaultFileMoved` / `VaultFileChanged` events for carried sidecars in Stage 5.

### 1.2 `SQLite` Index Consistency State Machine and Crash Recovery

Tracked via `index_health.rs` and durable `<LOCAL_APP_DATA>/vaults/<vault_id>/db/index-recovery.json` (stored outside `SQLite` and synced vault content; atomic writes, symlink-rejected, capped at `256 KiB` / `4_096` entries, deleted when clean):

| `IndexHealthStatus` | Wire Value | Semantics |
| :--- | :--- | :--- |
| `Current` | `"current"` | `SQLite` matches disk; zero dirty paths/prefixes/rebuild flags; `last_error: None`. |
| `Dirty` | `"dirty"` | Committed disk change pending in `SQLite` (Stage 4 error or Stage 3..4 crash); unaffected rows stay readable. |
| `Rebuilding` | `"rebuilding"` | Atomic full staging rebuild from `.nom` files is active. |
| `Degraded` | `"degraded"` | `SQLite` unusable/unrebuildable; direct `.nom` reads/raw saves stay safe, index queries return `CoreError::IndexDegraded` (HTTP `503`). |

- **`IndexHealthSnapshot`:** Exposes `status`, sorted `dirty_paths`, sorted `dirty_prefixes`, `full_rebuild_required`, sanitized `last_error`, `recovery_required`, and monotonic `revision`.
- **Targeted repair (`repair_index(force_rebuild)`):** Re-parses/upserts or deletes dirty paths/prefixes without full rebuild (`SingleFileRepair`).
- **Rebuild escalation:** Escalates to full atomic staging rebuild when targeted repair or `PRAGMA quick_check(1)` fails, `status == Degraded`, `full_rebuild_required`/`rebuilding` is set, or `force_rebuild == true`. `CoreBridge::repair_index` runs staging off-lock under RAII `ActiveIndexRebuildGuard`.
- **Startup crash recovery (`IndexService::open_with_recovery`):**
  - **Case A (Clean):** No ledger + healthy DB -> incremental sync -> `Current`.
  - **Case B (Stage 3..4 crash):** Valid ledger with dirty paths/prefixes -> targeted repair -> `Current` (or escalate to Case C).
  - **Case C (Mid-rebuild crash / corrupt ledger or DB):** Full atomic staging rebuild -> `Current` or `Degraded` (vault still opens for direct `.nom` access).

### 1.3 Format-Agnostic Merge Engine, `WebDavRemote`, and Simulator

`stratomicon-core` provides a transport- and format-decoupled sync engine (`clock.rs`, `api/webdav_sync.rs`, `api/sync/`, `sync/`):

- **Injectable clock (`clock.rs`):** `SyncClock` decouples `CoreApi` and `MutationCoordinator` from ambient time (`SystemClock` in production; lock-free `SimulatedClock` with `advance`/`set_skew` in tests).
- **`SyncRemote` (`sync/remote.rs`):** Defines `list_objects`, `get_object`, CAS `put_object` (`IfNoneMatch`/`IfMatch`), CAS `delete_object`, and optional `sync_generation()`. Enforces `MAX_REMOTE_OBJECT_BYTES = 32 MiB` and rejects local `.stratomicon/*` except `.stratomicon/settings.nom` and `.stratomicon/settings/plugins/<plugin_id>.nom` ([STRAT-CONFIG](strat-config-spec.md)).
- **`SyncHandler` implementations:**
  - `NomSyncHandler` (`sync/nom_reconcile.rs`): Full 6-step deterministic, commutative [NOM Sync 1.0.0](nom-sync-spec.md) reconciler (`NOM-SYNC-009`..`015`, `017`), with optional strict flags for `BlockContentConflict` / `ExpiredTombstone`.
  - `XmpTagMergeHandler`: 3-way set-union merge for paired `.xmp` sidecar tags preserving foreign XMP properties.
  - `SettingsBlockMerger`: Phase 0 recursive key-wise merge for `.stratomicon/settings.nom` and `.stratomicon/settings/plugins/<plugin_id>.nom` ([STRAT-CONFIG-015](strat-config-spec.md#54-phase-0-synchronization-settingsblockmerger-and-desktop-watcher-reload-strat-config-015)).
  - `BinaryAtomicHandler`: Opaque binaries using `KeepBoth` (`<stem>.conflict-<hash8>.<ext>`), `LocalWins`, or `RemoteWins`.
  - `PluginSyncHandlerAdapter`: Delegates third-party formats (e.g. `.tdf`) to registered handlers or active WASM `on_sync_conflict` hooks, degrading to `ConflictKind::PluginConflict` when blocked.
- **`SyncEngine` (`sync/engine/`):**
  - Persists per-file baselines and `conflicts.json` (`11` `ConflictKind` variants) in `SyncLocalStore`; runs 3-layer rollback detection (`sync_generation`, prior-`ETag` ring, monotonic `.nom` timestamps).
  - Handles path-independent `.nom` move reconciliation (including closed remote-staged move cycles), bounded CAS retries (`MAX_PUBLISH_RETRIES = 5`), and OCC local writes via `MutationCoordinator` (`deferred_local_occ`, `HistoryOrigin::Sync`, `SyncConflictsChanged`).
- **`WebDavRemote` & Credentials (`sync/webdav_*.rs`, `sync/credentials.rs`):**
  - Synchronous `ureq` (`rustls` + `aws-lc-rs`, zero redirects), RFC 4918 `PROPFIND` (`Depth: 1`, XXE/DTD rejection, `MAX_LIST_DRIFT_RETRIES = 1`), on-demand `MKCOL`, CAS `PUT`/`DELETE`, HTTPS default (opt-in local/LAN `http://`), zero URL userinfo, backoff on `423`/`429`/`503`/reset.
  - Credentials stay in OS keychain (`OsKeyringCredentialProvider` with RAM/env fallback + `sync.credentials.keyring_fallback` warning and `LogStore` redaction).
- **Simulator (`sync/simulator.rs`, `tests/sync_simulator.rs`):** `SimulatedRemote` + `SyncSimulator` drive 2+ isolated `SimulatedDevice` vaults through `SyncEngine::sync_once`, verifying 11 stress scenarios, commutativity, OCC, and byte-for-byte convergence.

## 2. Single-Vault State Machine (`stratomicon-core`)

Each process owns one `CoreApi` with **at most one active vault** at a time.

### 2.1 Lifecycle States (`CoreVaultPhase`) and Counters

| State | Wire Value | Meaning |
| :--- | :--- | :--- |
| `Closed` | `"closed"` | No vault open or configured. Core plugins and `device` `settings.json` active. |
| `PathConfigured` | `"path_configured"` | Validated vault path stored via `set_vault_path`; no `OpenVault` or external plugins loaded. |
| `Open` | `"open"` | Active `OpenVault` (`FileStore` + `IndexService`), vault external plugins, and vault logger context loaded. |

- **`vault_epoch: u64`:** Starts at `0`; increments on every `close_vault` teardown (from `Open`) and `open_vault` activation so UIs discard stale async responses.
- **`event_seq: u64`:** Starts at `0`; increments by `1` on every committed `CoreEvent`.

### 2.2 Deterministic Vault Teardown and Activation

1. **Pre-flight validation:** `open_vault` and `open_existing_vault` validate `VaultPath` (`<= 4_096` bytes, no NUL/`.`/`..`/controls/BiDi; `open_existing_vault` requires existing dir) before touching an active vault.
2. **Explicit `close_vault()` order:**
   - `Closed` -> no-op (`false`); `PathConfigured` -> clears path to `Closed` without epoch bump (`false`).
   - From `Open` (`returns true`), executes in strict order:
     1. Emit `VaultClosing` under outgoing `vault_epoch`; unload all `External` plugins and recompile `CompiledRegistry` if any existed.
     2. Drop `OpenVault` (`FileStore` + `IndexService`) closing OS/SQLite handles; transition to `Closed`, clear path, increment `vault_epoch`, clear logger vault context.
     3. Emit `VaultClosed` (+ `PluginsChanged` if external plugins unloaded); on desktop `stratomicon-app`, stop active `systemFs.watchDirectory`/`watchDevices` watchers synchronously (`PluginsChanged` runs an off-lock revocation sweep).
3. **Vault activation (`open_vault` / `open_existing_vault`):**
   - After clean `close_vault()`, executes in strict order:
     1. Ensure `.stratomicon/` and `.stratomicon/plugins/`; register in `global:vaults`; attach `vault_local` `settings.json`, `vault_shared` `.stratomicon/settings.nom` + `.stratomicon/settings/plugins/<plugin_id>.nom` (fail closed read-only if corrupt), `state/workspace.json`, local runtime dir (`<LOCAL_APP_DATA>/vaults/<vault_id>/` or `path-<sha256_16>/`), per-vault cache roots (`LOCAL_CACHE`, `LOCAL_TEMP`), and logger.
     2. Load `<vault>/.stratomicon/plugins/`, sync `global:plugins` trust policies, and recompile `CompiledRegistry`.
     3. Collect active Core `vault_seed` templates when `seed_if_empty`; open `FileStore` and `IndexService::open_with_recovery` (unrecoverable SQLite opens in `Degraded`).
     4. On error, roll back external plugins, rulesets, and logger leaving `Closed`; on success, store `OpenVault`, transition to `Open`, increment `vault_epoch`, and emit `VaultOpened`, `VaultRegistryChanged`, `PluginsChanged`.
4. **`set_vault_path(raw_path)`:** Validates first; no-op if equal to open vault; else runs full `close_vault()` before entering `PathConfigured`.

### 2.3 Single-Writer + Parallel-Reader Concurrency, `SQLite` v9, and `trim_memory`

`CoreApi` and `CoreBridge` enforce **Single-Writer + Parallel-Reader** concurrency (never a coarse `Mutex -> RwLock` swap on `CoreApi`):

- **Lock poisoning safety:** Poisoned `CoreApi` mutex maps deterministically to `CoreBridgeError::StateUnavailable` (`state_unavailable`, HTTP `500`).
- **Serialized single-writer (`mutate_core`):** Mutations, vault lifecycle, plugin/settings writes, and `repair_index`/`rebuild_index` begin/commit serialize on `Arc<Mutex<CoreApi>>`.
- **Low-contention admin (`read_core`):** `get_runtime_status`, `list_vaults`, `get_settings`, `get_logs`, `list_plugins`, and `get_workspace_state` stay on `read_core`.
- **Parallel read path (`CoreReadHandle` / `IndexReadPool`):**
  - High-frequency reads (`query_vault`, `list_entities*`, `get_entity`, native `.nom` `open_vault_file`, `list_vault_files*`, `list_folders`, `get_index_health`, `get_active_schema`, `validate_raw_nom`, `resolve_vault_file_{path,handle}`) run off the writer mutex via `CoreBridge::read_parallel`.
  - `CoreReadHandle` locks `RwLock<Option<Arc<VaultReadSnapshot>>>` and `RwLock<Arc<CompiledRegistry>>` only for nanoseconds to clone `Arc`s.
  - `IndexReadPool` caches up to `4` idle `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` connections (`PRAGMA query_only = ON`, `temp_store = MEMORY`, `busy_timeout = 5000`, `cache_size = -4000` desktop / `-2000` + `mmap_size = 0` Android), immediately observing committed WAL writes.
  - **Windows-safe drain gate:** Before `swap_built_staging_index`, the writer acquires `IndexReadDrainGuard` (`begin_drain()` blocks checkouts, drops idle handles off-lock, waits for `active_readers == 0` with OS close before decrement).
  - **Teardown flush:** On `close_vault`/drop, `close_and_drain()` wakes blocked readers with `VaultNotOpen`, and `prepare_for_close()` runs `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory;`.
  - **`IndexHealthStatus` parity:** In `Degraded` mode (or `Rebuilding` for `query_vault`/no live DB), index reads return `CoreError::IndexDegraded` (`503`); direct `FileStore` reads remain available.
- **Off-lock prepare / execute / commit (`CoreBridge`):**
  - **WASM commands:** `prepare_plugin_command` validates under lock -> `execute()` runs off-lock -> `commit_plugin_command` re-checks `vault_epoch` and `wasm:execute` before applying `"settingsMutations"` and logs.
  - **Staging `SQLite` v9 rebuilds:** `prepare_index_rebuild` captures `vault_epoch`, `content_revision`, `Arc<CompiledRegistry>`, and staging path. `build_staging()` runs off-lock under `ActiveIndexRebuildGuard` (chunked `rayon` `256` desktop / `64` Android on bounded `fs_util::run_bounded_parallel` pool: `4` threads on Android, `2..=4` threads clamped from `available_parallelism()` on desktop so scans/indexing avoid excessive per-thread allocator arenas on high-core hosts; `INDEX_SCHEMA_VERSION = 9` auto-migrates older versions).
  - **Binary assets, WebDAV probes, & OS keyring IPC:** Permission/credential preparation runs under lock (`resolve_vault_file_handle` runs lock-free); `ETag` stat (`304`), byte-range reads (`206`), Base64 reads, `WebDavRemote::test_connection`, and all `HostSecretStore` OS keyring reads, writes, availability probes, and deferred clears (both WebDAV sync credentials and per-plugin `context.secrets` IPC) execute off the `CoreApi` mutex so concurrent status/read calls never block on D-Bus or Credential Manager I/O.
  - **Epoch mismatch:** Any off-lock commit seeing a changed `vault_epoch` aborts with `CoreError::StaleVaultEpoch` (`stale_vault_epoch`, HTTP `409`).
- **`SQLite` v9 Schema, Query Engine, Pagination, and Pragmas:**
  - **Schema v9 (`INDEX_SCHEMA_VERSION = 9`):** Tables `entities` (`relative_path_lower`, `revision`, `validation_*`), `entity_fields` & `block_fields` (typed `value_num`/`value_bool`, `field_index`), `blocks`, `links`, `entity_diagnostics`, `entity_search_fts` (`FTS5` trigram, `131_072` B), and `vault_file_{metadata,tags}` (XMP media tags).
  - **Bulk index maintenance:** Rebuilds drop/recreate all `31` secondary B-tree indexes once, run `PRAGMA analysis_limit = 400; ANALYZE;` (`PRAGMA optimize;` on incremental syncs), and checkpoint WAL.
  - **Limits:** `MAX_VAULT_FILES = 250_000`, `MAX_VAULT_LISTED_FILES = 250_000`, `MAX_VAULT_FOLDERS = 50_000`, `MAX_SEARCH_RESULTS = 200`.
  - **WAL-coherent caches:** `PRAGMA data_version`-keyed `IndexStats` and `VaultGraphTotals` caches plus `SQLite`-side `N`-hop graph filtering.
  - **Declarative Query Engine (`query_engine/`):** Parameterized `VaultQuery` with filter normalization, range fusion, semi-joins, `O(1)` `EXISTS` link thresholds, deferred link counts, and `LIMIT + 1` probing (caps: `limit 200`, depth `8`, predicates `64`, `in 64`, sort `4`, select `64`, value `1_024` B, params `512`).
  - **Paginated listing:** `list_entities_page` and `list_vault_files_page` (`"offset:<N>"` cursors, `UNIQUE(relative_path)` folder range scans + `discover_files_scoped`).
  - **Writer pragmas:** `journal_mode = WAL`, `journal_size_limit = 2 MiB` desktop / `1 MiB` Android, `synchronous = NORMAL`, `temp_store = MEMORY`, `busy_timeout = 5000`, `foreign_keys = ON`, `cache_size = -16000` desktop / `-4000` + `mmap_size = 0` on Android, paired with the bounded `rayon` pool (`4` threads on Android, `2..=4` threads on desktop via `fs_util::run_bounded_parallel`).
- **Lock telemetry & `trim_memory`:**
  - `CoreBridge` records `wait_ns` and `hold_ns` (`ParallelRead`, `Read`, `Write`) into bounded off-lock rings (`2_048` overall / `256` per op / `128` tracked ops) exposed via `get_lock_telemetry` / `reset_lock_telemetry` (shared with embedded server via `ServerState::from_shared_bridge`).
  - `CoreApi::trim_memory` (Tauri `trim_memory`, HTTP `POST /api/runtime/trim-memory`) shuts down idle thumbnail workers, evicts compiled WASM modules, invokes `HistoryStore::trim_memory()` (releasing the in-memory cached manifest without touching on-disk snapshots), drops idle `IndexReadPool` handles, and runs non-blocking `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA shrink_memory;` returning `{ clearedWasmModules, trimmedIndex }`.

### 2.4 External Change Ingestion (`MutationSource`) and Desktop Vault Watcher

Every committed event carries `MutationSource`: `"core"`, `"ui"`, `"api"`, `"mcp"`, `"sync"`, or `"file_watcher"`.

- **Single-path reconciliation (`reconcile_external_file_change`):** Valid `.nom` short-circuits as `Unchanged` when `(entity_id, relative_path, revision)` matches clean `SQLite`; else emits `entity_{created,updated,moved,deleted}`. Unparseable `.nom` emits `vault_file_changed("modified")`; media/sidecars emit `vault_file_tags_updated`.
- **Batch & rescan (`reconcile_external_changes`, `reconcile_external_vault_rescan`):** Deduplicates paths, escalates `> 64` paths (`MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS`) or `rescan_vault` to incremental rescan (emitting `IndexRebuilt` only on change), reconciles existing before missing files (`mv` -> `entity_moved`), and returns `retry_paths`.
- **Epoch & sync guards:** `vault_watch_target()` exposes active root/epoch/exclusions/flags; `CoreBridge::reconcile_external_*_for_epoch` enforces `expected_vault_epoch`, skips when `app.vault_watch_enabled == false`, and returns `SyncInProgress` while WebDAV sync runs.
- **Desktop watcher coverage (`stratomicon-app/src/vault_watcher/`):** Windows (`Recursive`) and Linux (selective `NonRecursive`, skipping `.git/`, `.stratomicon/` except `.stratomicon/settings.nom` and `.stratomicon/settings/plugins/<plugin_id>.nom`, dot-dirs, symlinks, `excluded_paths`; cap `8_192` dirs with `ENOSPC` fallback); compiled out on Android (`vaultWatcherSupported == false`).
- **Desktop watcher lifecycle:** Single `Mutex`+`Condvar` worker drops OS handle synchronously on `VaultClosing`/`VaultClosed`, suppresses combined-SHA-256 self-echoes (`1.5 s` / `256` ring, incl. `.stratomicon/settings.nom` and `settings/plugins/*.nom` reloads plus companion `.xmp` sidecar moves/copies/deletes and cleared-tag preferred/fallback sidecar removals), uses `300 ms` debounce + one `250 ms` retry, pauses on `SyncStarted`, and catches up on focus or re-enable.

## 3. Bounded Core Event Bus (`stratomicon-core`)

Zero-dependency `std`-only event bus emitting `CoreEventEnvelope` (`{ seq, vaultEpoch, source, event }`):

- **`seq: u64`:** `>= 1` for committed events; `0` for synthetic `resync_required` before any commit and for desktop host-only ephemeral events (`CoreEvent::is_desktop_host_only()`, dispatched live without advancing `event_seq`, excluded from replay ring and HTTP SSE).
- **Bounds & replay:** `MAX_RETAINED_EVENTS = 512` (`VecDeque`), `MAX_EVENT_SUBSCRIBERS = 64` (`EventSubscriberLimitExceeded`). `events_since(last_seq)` returns missed events or `ResyncRequired` (`"sequence_ahead_of_core"` / `"event_buffer_lagged"`). Subscribers execute synchronously on commit and MUST NOT re-lock `CoreApi`.

### Canonical `CoreEvent` Variants (`type` in `snake_case`, fields in `camelCase`)

| `event.type` | Payload Fields & Notes |
| :--- | :--- |
| `change_group_updated` | `{ changeGroupId, title, status, dryRun, plannedCount, succeededCount, previewedCount, failedCount }` |
| `vault_closing`, `vault_closed`, `vault_opened`, `vault_registry_changed` | `{ vaultPath }`; `{ previousVaultPath }`; `{ vaultId, vaultPath, stats }`; `{}` |
| `entity_created`, `entity_updated` | `{ entityId, relativePath, entityDirective, title, blockCount, modified, revision }` |
| `entity_moved`, `entity_deleted` | `{ entityId, oldRelativePath, newRelativePath, title }`; `{ entityId, relativePath }` |
| `folder_created`, `folder_deleted`, `folder_renamed` | `{ relativePath }`; `{ relativePath }`; `{ oldRelativePath, newRelativePath }` |
| `vault_file_changed`, `vault_file_moved` | `{ relativePath, changeKind, revision }` (`created\|modified\|deleted`); `{ oldRelativePath, newRelativePath }` |
| `vault_file_tags_updated` | `{ relativePath, tags, source, sidecarPath }` (`sidecar\|embedded\|none`) |
| `system_fs_changed`, `system_devices_changed` | Desktop host-only `seq: 0`, `source: "file_watcher"`, scoped by `ownerPluginId` (stripped before delivery). FS: `{ watchId, path, changeKind }`; Devices: `{ watchId, changeKind, device }` |
| `index_health_changed`, `index_rebuilt` | `{ health }` (`IndexHealthSnapshotDto`); `{ stats }` |
| `settings_changed`, `plugins_changed` | `{ bucket, keys, scope }`; `{}` |
| `logs_updated`, `logs_cleared` | `{ revision, totalEntries, warningCount, errorCount, crashCount }`; `{}`. Off-lock `DeferredLogQueue` and read-only log entries set `LogStore::has_unnotified_entries` when drained into `LogStore` so `EventLogSink` emits a coalesced `logs_updated` wakeup on emit or `Drop`. |
| `resync_required` | `{ reason }` (`event_buffer_lagged`, `sequence_ahead_of_core`, `stream_lagged`, `sequence_gap`, `sse_reconnected`) |
| `sync_started`, `sync_completed`, `sync_failed` | `{ trigger }`; `{ conflictCount, deferredLocalOccCount, deletedLocalCount, deletedRemoteCount, lastSyncedAt, mergedCount, movedLocalCount, movedRemoteCount, pulledCount, pushedCount }`; `{ errorCode, message }` (sanitized) |
| `sync_conflicts_changed`, `sync_conflicts_detected` | `{ conflictIds, unresolvedCount }` |

## 4. UI Boundary and Host-Mode Vault-Switching Policy

- **UI Session State Boundary:** Workspaces `1..9`, BSP splits, focus/MRU, drawers, scroll, selection, and filters live strictly in `frontend/` and UI plugins.
- **Per-vault `state/workspace.json`:** Persisted when `app.restore_workspace_state` is `true` ([STRAT-CONFIG](strat-config-spec.md)) under `<LOCAL_APP_DATA>/vaults/<vault_id>/state/workspace.json` (v1, atomic, symlink/NUL-rejected, `expectedVaultEpoch`-guarded).
- **Session caps & transport:** Limits: `1 MiB` file, `64 KiB` Shell, `256 KiB` Core, `64 KiB` External, `128` plugins, depth `16`. Exposed via Tauri & HTTP `/api/workspace-state*`; excluded from MCP.
- **`ServerHostMode::Standalone`:** Headless CLI server permits remote vault lifecycle and settings/plugin policy mutations.
- **`ServerHostMode::Embedded` (Desktop Linux/Windows):** Shares live `CoreBridge` with `stratomicon-app` and blocks remote disruption by default (`409 Conflict`):
  - Vault lifecycle (`open`, `close`, `vault-path`, `create`, `move`, `rename`, MCP `open_vault`) and `global:server.allow_remote_vault_switch` / `reset-scope(server)` -> `vault_switch_locked_by_app` (opt-in via local desktop `global:server.allow_remote_vault_switch = true`).
  - `global:core.excluded_paths` / `reset-scope(core)` -> `vault_exclusions_locked_by_app`.
  - Plugin policy endpoints (`/api/plugins/{external-allowed,wasm-enabled,host-permissions,wasm-approval}`) -> `plugin_policy_locked_by_app`.
  - `POST /api/vaults/remove` removes only a saved registry entry without closing/switching the active vault.

## 5. Transport Push Delivery

Both transports deliver identical `CoreEventEnvelope` payloads through `transport.subscribeEvents(handler, options)` in `frontend/transport/index.js`:

- **Tauri IPC (`stratomicon-app`):** One `CoreApi` observer pushes into a bounded `sync_channel` (`CORE_EVENT_BRIDGE_CAPACITY = 256`, `try_send`) whose worker emits `"stratomicon://core-event"` and syncs `app.window_frame` decorations.
- **Tauri overflow & parity:** Channel overflow sets an atomic lag flag emitting synthetic `resync_required` (`"stream_lagged"`). Shared `CoreApi` notifies desktop UI of embedded HTTP/MCP writes with zero polling.
- **HTTP SSE (`stratomicon-server`):** `GET /api/events` (loopback `Host`/`Origin`/Bearer protected) caps streams at `MAX_SSE_CONNECTIONS = 64` (`503` `sse_connection_limit_exceeded`), fans out over `512`, and buffers `128` frames/client (`id: <seq>`, `event: <type>`, `data: <json>`).
- **SSE replay & reconnect:** Supports `Last-Event-ID` / `?since=<seq>`. `createHttpTransport` consumes via `fetch()` with exponential backoff (`500 ms`..`10_000 ms`) and emits synthetic `resync_required` (`"sse_reconnected"`) on reconnect.

## 6. Reactive App Shell and UI Plugins

- **App Shell (`frontend/shell/events.js` via `frontend/shell/host.js`):**
  - Holds one `subscribeEvents` stream, deduplicating `seq <= lastCoreEventSeq`, flagging gaps (`seq > lastCoreEventSeq + 1`) as coalesced `resync_required` (`"sequence_gap"`), and tracking `activeVaultEpoch`.
  - **`vault_closed` / `vault_opened`:** Flushes dirty session state, disposes outgoing external plugins/styles, calls `trimLazyPluginRuntimes()`, reloads `vault_local`/`vault_shared` (drawers collapsed on Android), loads incoming plugins, refreshes catalogs, emits `core:vault:*` + `vault:opened`, and restores state.
  - **`settings_changed` / `plugins_changed` / `vault_registry_changed`:** Reloads `SettingsSnapshot`, applies live prefs (`theme`, `language`, `reduced_motion`, `window_*`, `restore_workspace_state`, `vault_watch_enabled`, `context-menus`, `plugins.*`, `server.*`, file/link handlers), reconciles plugins, refreshes switchers, emits `core:*`.
  - **`resync_required`:** Coalesces into one refresh pass. Same open vault keeps open tiles and unsaved drafts and emits `core:resync`; changed vault hydrates `vault:opened` and sets `catalogAlreadyHydrated: true`.
  - **Shell bus forwarding:** Maps every `CoreEvent` to `core:event` plus `core:change_group:updated`, `core:vault:*`, `core:entity:*`, `core:folder:*`, `core:file:*`, `core:file-tags:updated`, `core:fs:changed`, `core:devices:changed`, `core:index:*`, `core:settings:changed`, `core:plugins:changed`, `core:logs:*`, `core:resync`, and `core:sync:*`.
- **Core Plugins:**
  - **`app-docs` (catalog & pagination):** Applies `CoreEvent` deltas incrementally in `catalog_store.js` without full reloads (pure text edits and hidden sidecar updates set `structureChanged: false`); hides paired `.xmp` sidecars (`isSidecar: true`) across the Files tree and Quick Switcher (`Go to file`), mirroring host moves/deletes and reconciling folder-local `isSidecar` flags via `xmp_sidecar_model.js` without flicker; keeps the Files tree collapsed by default (`expandedFolders` session v4 with cascading subfolder collapse, surgical in-place DOM patching, and visibility deferral); paginates search (`SEARCH_PAGE_SIZE = 50`) and incremental tree leaves (`DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE = 100`).
  - **`app-docs` (draft safety):** Protects dirty drafts with a non-destructive external-change banner; updates paths on move; removes deleted entities/subtrees cleanly; resets state on `core:vault:closed`.
  - **`app-sync`:** Reacts to `core:sync:*`, `core:settings:changed`, `core:vault:{opened,closed}`, and `app-sync:open-conflicts` to drive Top Bar status pill, Settings, and Conflict Center.
  - **`app-log`:** Reacts to `core:logs:{updated,cleared}`, `core:settings:changed`, and `core:plugins:changed` for live console refresh.
