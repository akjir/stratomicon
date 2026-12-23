# Stratomicon Core State Machine and Reactive Event Specification (Working Draft)

**Version:** 0.2.0-draft
**Status:** Working Draft (extends [Core State Machine and Reactive Events 0.1.0](strat-core-state-events-spec-0.1.0.md))
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This document defines Stratomicon's internal `stratomicon-core` service modularization and `MutationCoordinator` write pipeline, single-vault `CoreApi` state machine, deterministic vault teardown, off-lock `CoreBridge` execution with `vault_epoch` guards, `SQLite` v5 `FTS5` trigram indexing and `trim_memory`, bounded domain event bus, host-mode remote vault-switching policy, and reactive transport and UI delivery pipeline.

## 1. Internal Service Architecture and `MutationCoordinator` (`stratomicon-core`)

`CoreApi` (`crates/stratomicon-core/src/api/`) acts as a thin, stable public facade with zero direct storage logic. All domain logic lives in strictly acyclic internal modules:

- **Internal services (`services/`):**
  - `VaultSession` (`services/vault_session.rs`): Owns `CoreSession` and `Option<OpenVault>`, coordinating vault open/close teardown, epoch transitions, known-vault registry operations, off-lock staging index rebuilds, and `trim_memory`.
  - `DocumentService` (`services/document.rs`): Coordinates entity/file reads (`FileStore` / `IndexService`) and delegates every vault content write exclusively through `MutationCoordinator`.
  - `QueryService` (`services/query.rs`): Serves read-only catalog, search, backlink/outgoing-link, folder, and vault-file queries against `IndexService` and `FileStore`.
  - `CoreReadHandle` / `CoreReadSession` (`services/read_service.rs`): Parallel read-only query facade operating off the single-writer `CoreApi` mutex over immutable `Arc<VaultReadSnapshot>` / `Arc<CompiledRegistry>` pointers, `Arc<FileStore>`, and the `SQLite` WAL read-only connection pool (`IndexReadPool`).
  - `PluginService` (`services/plugin.rs`, `services/plugin_wasm.rs`): Owns `PluginRegistry`, active `Arc<CompiledRegistry>` (published atomically into `CoreReadHandle` on every ruleset recompile), trust/enablement policy synchronization, and off-lock WASM command preparation/commit.
  - `ConfigService` (`services/config.rs`): Manages three-tier `config.nom` persistence, validation, and plugin config mediation.
  - `WorkspaceService` (`services/workspace.rs`): Manages disposable per-vault `workspace_state.json` persistence and `vault_epoch` checks.
  - `LogService` (`services/logging.rs`): Manages `LogStore`, redaction, daily retention, and Core plugin log mediation.
- **Encapsulated storage & event infrastructure:**
  - `FileStore` (`storage/files/file_store.rs`): Single physical filesystem boundary for contained vault reads, read-only Stage 1 path/conflict preconditions, and prefix-guarded atomic disk writes/renames/deletes (`fs_util.rs`).
  - `IndexService` (`storage/index/service.rs`, `storage/index/ledger.rs`, `storage/index/read_pool.rs`): Cleanly separates `&self` read queries from `&mut self` index mutations, owns the durable `IndexHealthTracker` (`Current`, `Dirty`, `Rebuilding`, `Degraded`), targeted single-file/prefix repair, crash-safe startup recovery, staging rebuild swaps, bounded WAL read-only connection pooling (`IndexReadPool` with Windows-safe drain gate), and memory trimming over `Option<VaultIndex>` (`SQLite` v5).
  - `OpenVault` (`storage/vault/open_vault.rs`): Pairs shared immutable `Arc<FileStore>` and `IndexService` for the active vault and provides disjoint `(&FileStore, &mut IndexService)` borrows.
  - `EventBus` (`events.rs`): Tracks `event_seq` and `content_revision` alongside bounded ring-buffer storage and synchronous subscriber notification.
- **Authoritative write pipeline (`mutation/`) and Optimistic Concurrency Control (`revision.rs`):**
  - Canonical content revisions (`Revision` in `revision.rs`) use the format `"sha256:<64-lowercase-hex>"` (`71` ASCII bytes) computed over the exact raw on-disk file bytes via `stratomicon_library::Sha256`, with constant-time equality and upfront parsing validation (`CoreError::InvalidRevision`, wire code `"invalid_revision"`).
  - Every vault content mutation (structured `.nom` create/save, deliberate raw `.nom` edits, verbatim non-`.nom` raw-text edits, file/folder copy/move/rename/delete, plugin-mediated file/folder writes, and external reconciliation) runs through `MutationCoordinator::run_five_stage_pipeline` tagged with `MutationKind` (`StructuredNom`, `RawNomEdit`, `RawTextEdit`, `StructuralPathOperation`, `ExternalReconciliation`), `MutationOrigin` (`InternalApi`, `Mcp`, `Plugin`, `Sync`, `ExternalReconciliation`), and an explicit `RevisionCheck`:
    1. **Stage 1 (Prepare & Validate):** Read-only validation over `FileStore`, `IndexService`, and `CompiledRegistry` (zero disk writes, zero parent directory creation, zero index or event side effects on error). Captures `ObservedRevision` (`Absent`, `Present(Revision)`, `ExistingNonRegular`, or `UncheckedExisting`).
    2. **Stage 2 (Revision Check via `OptimisticRevisionGuard`):** Enforces both the `(MutationKind, RevisionCheck)` policy matrix and the compare-and-swap precondition strictly before any disk I/O:
       - `RevisionCheck::Exact(Revision)`: Mandatory for content-overwriting writes (`save_entity`, `save_raw_nom`, `save_raw_nom_file`, `save_raw_text_file`, `plugin_save_raw_text_file`). Rejects mismatches or missing files with `CoreError::RevisionConflict { target, expected_revision, current_revision }` (`current_revision: Option<String>`).
       - `RevisionCheck::MustNotExist`: Mandatory for `create_entity`, `copy_vault_file`, `plugin_copy_vault_file`, and `create_folder` (`TargetPathExists` / `FolderAlreadyExists` when occupied).
       - `RevisionCheck::OptionalExact(Option<Revision>)`: Used for single-file and entity structural moves/deletes (`move_entity`, `delete_entity`, `move_vault_file`, `delete_vault_file`, `plugin_move_vault_file`, `plugin_delete_vault_file`). Strictly checks the revision when supplied (`Some`) and allows explorer mutations when omitted (`None`).
       - `RevisionCheck::FolderMutation` and `RevisionCheck::ExternalReconciliation`: Explicit non-bypass variants for folder rename/move/delete and external disk reconciliation.
    3. **Stage 3 (Authoritative Disk Commit Point via `FileStore` with Pre-Commit TOCTOU Verification):** Atomic filesystem commit point (`fs_util.rs` / `FileStore`). Immediately before any Stage 3 disk mutation carrying a `DirtyLedgerScope`, `VaultIndexHealthObserver::before_disk_commit` durably pre-marks the affected relative path(s) or folder prefix(es) in `<vault_root>/.stratomicon/index-recovery.json`. Directly before atomic replace, rename, or unlink, `FileStore` re-hashes the live on-disk target against `expected_revision`; if Stage 3 fails (including `RevisionConflict`, I/O error, or symlink rejection), `on_disk_commit_aborted` rolls back ONLY the entries newly added by that aborted operation (preserving any pre-existing dirty entries), skips Stage 4 and Stage 5, and returns the regular `CoreError`. Once Stage 3 completes (`PersistedStage::committed`), the `.nom` or folder change is permanently committed on disk (`Single Source of Truth`). External reconciliation and no-op moves emit `PersistedStage::no_disk_commit`.
    4. **Stage 4 (Best-Effort Index Update via `IndexService` and `VaultIndexHealthObserver`):** Synchronizes `SQLite`. On success, `VaultIndexHealthObserver::on_index_updated` clears the committed path(s)/prefix(es) from the recovery ledger (opportunistically self-healing previously dirty paths; when the ledger becomes empty, transitions `Dirty -> Current` and queues `CoreEvent::IndexHealthChanged`). When Stage 4 fails after a Stage 3 commit, `MutationCoordinator` NEVER returns a misleading write error or rolls back disk content: `on_index_update_failed` keeps the affected path(s)/prefix(es) in `index-recovery.json`, transitions `IndexHealthStatus` to `Dirty` (or `Degraded` on structural `SQLite` errors), records a sanitized diagnostic error in `LogSubsystem::Index`, queues `CoreEvent::IndexHealthChanged`, and tags the committed response DTO with `index_status` (`Dirty` or `Degraded`).
    5. **Stage 5 (Event & Log Publication):** Publishes structured diagnostic logs (`LogStore`), committed domain events (`EventBus`, carrying Stage 3 `revision` on `EntityCreated`, `EntityUpdated`, and `VaultFileChanged`), and any queued `CoreEvent::IndexHealthChanged` transition. Stage 5 always runs after a Stage 3 commit even when Stage 4 failed, keeping open editors and observers synchronized with disk.

### 1.1 `SQLite` Index Consistency State Machine, Recovery Ledger, and Crash Recovery

Because `.nom` files on the filesystem and the local `SQLite` index cache do not share a cross-store transaction, `stratomicon-core` tracks explicit index consistency state via `index_health.rs` and `storage/index/ledger.rs`:

- **Consistency states (`IndexHealthStatus`):**
  - `Current` (`"current"`): `SQLite` matches disk; zero pending dirty paths, prefixes, or rebuild markers; `last_error` is `None`.
  - `Dirty` (`"dirty"`): At least one committed disk change is pending synchronization in `SQLite` (for example after a Stage 4 error or crash between Stage 3 and Stage 4); unaffected indexed rows remain readable.
  - `Rebuilding` (`"rebuilding"`): A full atomic staging rebuild of `SQLite` from `.nom` files on disk is actively running.
  - `Degraded` (`"degraded"`): `SQLite` is unusable or cannot be rebuilt (for example corrupt database or unwritable metadata target). Direct `.nom` file reads (`open_vault_file`, `list_vault_files`) and raw saves (`save_raw_nom_file`) remain safe without corrupting disk files; index-dependent queries (`list_entities`, `get_entity`) return `CoreError::IndexDegraded` (`"index_degraded"`, HTTP `503`).
- **Detailed snapshot (`IndexHealthSnapshot`):** Exposes `status`, sorted `dirty_paths`, sorted `dirty_prefixes`, `full_rebuild_required`, sanitized `last_error: Option<String>` (cleared on `Current`), `recovery_required: bool`, and monotonic `revision: u64`.
- **Durable recovery ledger (`<vault_root>/.stratomicon/index-recovery.json`):**
  - Stored strictly outside `SQLite` and outside tracked vault content (ignored by vault scans and sync) so it remains readable and writable even when `index.sqlite3` is locked or corrupt.
  - Written atomically via `fs_util::write_utf8_atomically` (temporary file + `sync_all` + rename, symlink-rejected, bounded at `MAX_RECOVERY_LEDGER_BYTES = 256 KiB` / `MAX_RECOVERY_LEDGER_ENTRIES = 4096`) and deleted from disk whenever clean.
  - Records `dirty_paths` (single `.nom` creates/updates/deletes and move source+destination pairs), `dirty_prefixes` (folder rename/move/delete subtrees), `full_rebuild_required`, and `rebuilding`.
- **Targeted repair and rebuild escalation (`CoreApi::repair_index(force_rebuild)`):**
  - Iterates `dirty_paths` and `dirty_prefixes`: re-parses and upserts existing `.nom` files into `SQLite` or deletes orphaned `SQLite` rows for files no longer on disk without rebuilding the entire vault (`IndexRepairAction::SingleFileRepair`). On success, deletes `index-recovery.json`, clears `last_error`, transitions to `Current`, and emits `IndexHealthChanged`.
  - If targeted repair fails, `PRAGMA quick_check(1)` fails, `status == Degraded`, `full_rebuild_required` / `rebuilding` is set, or `force_rebuild == true`, escalates automatically: sets `rebuilding: true` in `index-recovery.json`, emits `IndexHealthChanged(Rebuilding)`, executes an atomic staging rebuild + swap (rejecting non-regular targets at `index.sqlite3`), and transitions to `Current` (deleting the ledger) or honestly to `Degraded` (retaining `last_error`, no panic).
- **Automatic startup crash recovery (`OpenVault::open` / `IndexService::open_with_recovery`):**
  - **Case A (Clean start):** No recovery ledger and healthy `SQLite` DB -> incremental sync -> `Current`.
  - **Case B (Crash between Stage 3 and Stage 4):** Valid recovery ledger containing `dirty_paths` / `dirty_prefixes` without rebuild flags -> opens `SQLite`, executes targeted single-file/prefix repair immediately -> `Current` (ledger cleared, `IndexHealthChanged(Current)` emitted) or escalates to Case C on failure.
  - **Case C (Crash mid-rebuild, corrupt ledger, or corrupt/missing `SQLite` DB):** Ledger carries `rebuilding: true` / `full_rebuild_required: true`, ledger fails validation, or `SQLite` open/`quick_check(1)` fails -> executes full atomic staging rebuild from `.nom` files -> `Current` (ledger cleared) or `Degraded` (vault still opens cleanly so `.nom` files remain accessible).

## 2. Single-Vault State Machine (`stratomicon-core`)

Each Stratomicon process owns one `CoreApi` instance and permits **at most one active vault** at any time. Two vaults must never remain open simultaneously inside the same process, including during vault transitions.

### Lifecycle States (`CoreVaultPhase`)

| State | Identifier | Meaning |
| :--- | :--- | :--- |
| `Closed` | `"closed"` | No vault is open and no target vault path is configured. Core plugins and global `config.nom` remain active. |
| `PathConfigured` | `"path_configured"` | A normalized vault path is configured via `set_vault_path`, but no `OpenVault` (`FileStore` / `IndexService`) or vault external plugins are loaded. |
| `Open` | `"open"` | One active `OpenVault` (`FileStore` + `IndexService` `SQLite` cache), vault-scoped external plugins, and vault logger context are loaded. |

### Monotonic State Tracking

`CoreApi` maintains two monotonic 64-bit counters reported in `RuntimeStatus`:

- `vault_epoch: u64`: Starts at `0` and increments on every `close_vault` teardown and every `open_vault` activation. Consumers use `vault_epoch` to discard stale asynchronous UI responses from an earlier vault.
- `event_seq: u64`: Starts at `0` and increments by `1` for every committed domain event emitted by `CoreApi`.

### Deterministic Vault Teardown and Switching

1. **Pre-flight validation:** Before unloading an active vault, `open_vault` and `open_existing_vault` validate the requested `VaultPath` (up to `MAX_VAULT_PATH_BYTES = 4096`, rejecting empty strings, NUL bytes, traversal segments `.` / `..`, control characters, and BiDi overrides; `open_existing_vault` also requires the directory to exist). Invalid paths or missing directories fail without disturbing the currently open vault.
2. **Explicit `close_vault()` teardown order:**
   - If `CoreVaultPhase` is `PathConfigured` (no vault open), `close_vault()` clears the stored path, transitions to `Closed` without incrementing `vault_epoch`, emits no vault events, and returns `false`.
   - If `CoreVaultPhase` is `Closed`, `close_vault()` is a no-op returning `false`.
   - When closing or switching away from an `Open` vault (`returns true`):
     1. Emit `VaultClosing { vault_path }` under the outgoing `vault_epoch`.
     2. Unload all `PluginOrigin::External` plugins from `PluginRegistry`, and if any external plugins were present, recompile the active ruleset registry (`CompiledRegistry`) immediately so external schemas disappear.
     3. Drop `OpenVault` (`FileStore` + `IndexService`), closing the `SQLite` connection immediately so OS file handles and locks release cleanly on Windows and Linux.
     4. Transition state to `Closed`, clear the session vault path, and increment `vault_epoch`.
     5. Clear logger vault context.
     6. Emit `VaultClosed { previous_vault_path }` under the new `vault_epoch` and, if external plugins were unloaded, emit `PluginsChanged`.
     7. On desktop `stratomicon-app`, `VaultClosed` (and explicit `close_vault` calls) synchronously stops all active desktop `context.systemFs.watchDirectory` OS watchers; `PluginsChanged` triggers an off-lock revocation sweep that stops watchers owned by disabled or unapproved plugins without re-locking `CoreApi` inside the synchronous event callback.
3. **Vault activation (`open_vault` / `open_existing_vault`):**
   - After pre-flight validation and clean `close_vault()` teardown:
     1. Ensure `.stratomicon/` and `.stratomicon/plugins/` exist.
     2. Attach default `<vault>/.stratomicon/config.nom` when no explicit config path is set, register the active vault entry in the `vaults` scope block (`STRAT-CONFIG 0.8.0` / `0.9.0-draft`), attach the per-vault `vault_local` `config.nom` (`<app_local_data_dir>/vaults/<vault_id>/config.nom`) and disposable workspace state store (`<app_local_data_dir>/vaults/<vault_id>/workspace_state.json`), configure the vault logger context, and sync logger filters from `config.nom`. Renaming or moving a vault preserves both `vault_local` config and `workspace_state.json` via the stable Base62 `<vault_id>`; `remove_vault_from_list` cleans up `<app_local_data_dir>/vaults/<vault_id>/{config.nom,workspace_state.json}`. Disabling `app.restore_workspace_state` immediately deletes the active vault's `workspace_state.json` on disk.
     3. Clear any residual `PluginOrigin::External` entries, load `<vault>/.stratomicon/plugins/`, sync plugin trust/enablement policy from `config.nom`, and recompile active `STRAT-RULESET 0.5.0` rulesets.
     4. Collect active Core `vault_seed` templates when `seed_if_empty` is `true` (`open_existing_vault` always passes `false`), then open `OpenVault` via `FileStore::open` and `IndexService::open_with_recovery` (seeding only an empty vault and executing startup crash recovery Cases A/B/C; unrecoverable `SQLite` errors leave the vault open in `IndexHealthStatus::Degraded` rather than blocking `.nom` access).
     5. On failure in step 3 or 4, roll back loaded external plugins, recompile active rulesets, clear logger vault context, and leave the session in `Closed`.
     6. Store the opened `OpenVault` inside `VaultSession`, transition to `Open`, and increment `vault_epoch`.
     7. Emit `VaultOpened { vault_id, vault_path, stats }`, `VaultRegistryChanged`, and `PluginsChanged` under the new `vault_epoch`.
4. **`set_vault_path(raw_path)`:** Validates `raw_path` first (leaving active state untouched on validation failure). If the normalized path matches the currently `Open` vault, state remains unchanged. Otherwise, any active vault runs the full `close_vault()` teardown before transitioning to `PathConfigured`.

### Single-Writer Serialization, Parallel Read Path, Off-Lock Operations, and Runtime Memory Trimming

Stratomicon enforces a **Single-Writer + Parallel-Reader** concurrency model across `CoreApi` and `CoreBridge` (never a coarse `Mutex -> RwLock` swap on `CoreApi`):

- **Lock poisoning safety:** `CoreBridge::lock_core()` and parallel read entry points map a poisoned `CoreApi` mutex deterministically to `CoreBridgeError::StateUnavailable` (wire code `"state_unavailable"`, HTTP `500 Internal Server Error`) with a sanitized message.
- **Serialized single-writer path (`CoreBridge::mutate_core`):** All mutations (`MutationCoordinator` writes, OCC checks, Stage 3/4 recovery-ledger transitions, `EventBus` commits), vault lifecycle transitions (`open_vault`, `close_vault`, `set_vault_path`, `create_vault`, `move_vault`, `rename_vault`), plugin/config mutations, `repair_index`, and `rebuild_index` begin/commit steps remain strictly serialized under `Arc<Mutex<CoreApi>>`. Low-contention administrative reads (`get_runtime_status`, `list_vaults`, `get_config`, `get_logs`, `list_plugins`, `get_workspace_state`, non-`.nom` `open_vault_file`) stay on the simple `read_core` path.
- **Parallel read path (`CoreReadHandle` / `CoreReadSession` / `IndexReadPool`):**
  - High-frequency and I/O-bound vault reads (`list_entities`, `list_entities_page`, `get_entity`, native `.nom` `open_vault_file`, `list_vault_files`, `list_vault_files_page`, `list_folders`, `get_index_health`, `get_active_schema`, `validate_raw_nom`, `resolve_vault_file_path`, and `resolve_vault_file_handle` backing `read_vault_file_{base64,bytes,conditional}`) execute in parallel via `CoreBridge::read_parallel` without acquiring the `CoreApi` mutex.
  - `CoreReadHandle` holds two I/O-free pointer slots (`RwLock<Option<Arc<VaultReadSnapshot>>>` and `RwLock<Arc<CompiledRegistry>>`) locked only for nanoseconds to clone immutable `Arc` pointers and released immediately before any disk or `SQLite` work.
  - `IndexReadPool` (`storage/index/read_pool.rs`) caches up to `8` idle desktop (`4` Android) `ReadOnlyVaultIndex` connections opened strictly with `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` and read-only pragmas (`PRAGMA query_only = ON;`, `PRAGMA temp_store = MEMORY;`, `PRAGMA busy_timeout = 5000;`, `PRAGMA cache_size = -4000;` desktop / `-2000;` + `mmap_size = 0;` Android). New WAL read transactions immediately observe Stage 4 writer commits (read-your-own-writes), and direct `.nom` reads (`get_entity`, `open_native_nom_file`) compute canonical `sha256:` revisions over atomically committed disk bytes (preserving OCC).
  - **Windows-safe rebuild and teardown draining:** Before `IndexService::swap_built_staging_index` replaces `index.sqlite3` on disk, the single writer acquires an RAII `IndexReadDrainGuard` via `IndexReadPool::begin_drain()`, which blocks incoming checkouts, drops all idle read handles off-lock, and waits on a condition variable until `active_readers == 0` (with two-step `PooledReadConnection::drop` guaranteeing OS file handles close before decrementing `active_readers`). After the swap reopens `index.sqlite3` in WAL mode, `finish(...)` advances the pool generation and wakes waiting readers onto the new database. On `close_vault` (and `VaultSession`/`IndexService` drop), `CoreReadHandle::clear_active_vault()` detaches the snapshot and `IndexReadPool::close_and_drain()` wakes blocked readers with `CoreError::VaultNotOpen` and closes every OS file handle before releasing the writer connection.
  - **`IndexHealthStatus` parity:** `IndexReadPool` mirrors live index availability and `IndexHealthSnapshot` on every Stage 4, repair, and rebuild transition. In `Degraded` mode (or when no live `SQLite` connection exists during `Rebuilding`), index-dependent parallel reads return `CoreError::IndexDegraded` (HTTP `503`), while direct `FileStore` reads (`list_folders`, `list_vault_files`, `list_vault_files_page`, native `.nom` `open_vault_file`, `resolve_vault_file_handle`) remain operational.
- **Split prepare / off-lock execute / commit (`CoreBridge`):**
  - **WASM command invocation:** `CoreApi::prepare_plugin_command` validates permissions, trust policy, and active `vault_epoch` under the lock, returning a `PreparedCorePluginCommand` whose `execute()` runs off-lock (streaming vault files via ABI v2 host imports), followed by `CoreApi::commit_plugin_command` which re-checks `vault_epoch` and active `wasm:execute` policy before applying optional `configMutations` and logs.
  - **Staging index rebuild:** `CoreApi::prepare_index_rebuild` captures `vault_epoch`, `content_revision`, active `Arc<CompiledRegistry>`, and a unique staging path under `.stratomicon/` into a `PreparedIndexRebuild`. `PreparedIndexRebuild::build_staging()` executes the full chunked `rayon` parallel scan (`INDEX_BATCH_SIZE = 256` desktop / `64` Android) into a `SQLite` v5 database (`INDEX_SCHEMA_VERSION = 5`) with `FTS5` trigram search (`entity_search_fts`, `MAX_FTS_BODY_BYTES = 131_072`, `MAX_VAULT_FILES = 250_000`, `MAX_VAULT_LISTED_FILES = 250_000`, `MAX_VAULT_FOLDERS = 50_000`, `MAX_SEARCH_RESULTS = 200`), composite sorting and filter indexes (`idx_entities_directive_title_nocase`, `idx_blocks_entity_directive`, `idx_block_fields_entity_lookup`), runs `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;`, and returns `BuiltIndexRebuild` (whose `Drop` guard automatically removes uncommitted temporary staging files). `CoreApi::commit_index_rebuild` re-checks `vault_epoch`, drains `IndexReadPool`, swaps the staging database atomically, and catches up any concurrent edits via `sync_index_incremental` if `content_revision` advanced.
  - **Paginated queries (`QueryService` / `CoreReadSession` / `IndexService` / `FileStore`):** `list_entities_page` and `list_vault_files_page` provide deterministic `LIMIT`/`OFFSET` and opaque cursor (`"offset:<N>"`) pagination with `total_count`, `has_more`, `next_offset`, and `next_cursor` metadata. Folder-scoped `list_vault_files_page` queries use `UNIQUE(relative_path)` B-tree range scans (`list_entity_path_metadata_in_folder`) paired with `FileStore::discover_files_scoped` (`recursive: false` avoids unrelated subtrees). Existing `list_entities` and `list_vault_files` remain backward-compatible.
  - **`CoreBridge` lock telemetry (`stratomicon-protocol/src/telemetry.rs`):** Every `CoreBridge` call records `wait_ns` and `hold_ns` classified as `ParallelRead` (`"parallel_read"`, recording snapshot/drain wait and `0` writer-lock hold), `Read` (`"read"`), or `Write` (`"write"`) per operation name into fixed-capacity ring buffers (`LOCK_TELEMETRY_WINDOW_CAPACITY = 2_048`, `OPERATION_TELEMETRY_WINDOW_CAPACITY = 256`, `MAX_TRACKED_OPERATIONS = 128`) off-lock with zero unbounded memory growth. `LockTelemetrySnapshotDto` reports `overall`, `reads` (`parallel_reads` + `writer_locked_reads`), additive `parallel_reads` and `writer_locked_reads` breakdowns, `writes`, and top operations sorted by total hold duration, wired to Tauri IPC (`get_lock_telemetry`, `reset_lock_telemetry`) and HTTP (`GET /api/diagnostics/lock-telemetry`, `POST /api/diagnostics/lock-telemetry/reset`). Embedded desktop servers share the same `CoreBridge` telemetry recorder via `ServerState::from_shared_bridge`.
  - **Binary asset and vault file reads:** `CoreApi::resolve_plugin_asset` and `plugin_resolve_vault_file_handle` perform permission checks under the lock, while `resolve_vault_file_handle` runs lock-free via `CoreReadHandle`; all `ETag` stat (`304`), byte-range reads (`206`), and full reads/Base64 encoding execute off-lock.
  - **Epoch mismatch rejection:** Any off-lock commit observing a changed `vault_epoch` fails deterministically with `CoreError::StaleVaultEpoch` (wire code `"stale_vault_epoch"`, HTTP `409 Conflict`) without mutating the newly active vault.
- **Explicit memory trimming (`CoreApi::trim_memory`):** Exposed via Tauri IPC command `trim_memory` and HTTP `POST /api/runtime/trim-memory`. Evicts all compiled WASM modules from `PluginRegistry`, drops idle read-only connections from `IndexReadPool`, and runs `PRAGMA wal_checkpoint(PASSIVE); PRAGMA shrink_memory;` on the active `SQLite` writer connection (when open), returning `MemoryTrimReport` (`{ clearedWasmModules, trimmedIndex }` on the wire).
- **Platform `SQLite` v5 connection pragmas and thread caps:** The writer connection applies `PRAGMA journal_mode = WAL;`, `PRAGMA synchronous = NORMAL;`, `PRAGMA temp_store = MEMORY;`, `PRAGMA busy_timeout = 5000;`, and `PRAGMA foreign_keys = ON;` (`cache_size = -16000` desktop on global `rayon` pool; `cache_size = -4000`, `mmap_size = 0`, and dedicated 4-thread `rayon` pool on Android). Pooled reader connections enforce `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` and `PRAGMA query_only = ON;`.

### External Change Ingestion (`MutationSource`)

Every committed mutation tags its event envelope with a `MutationSource`:

- `core`: Internal core lifecycle operation.
- `ui`: Local desktop or mobile UI action via Tauri IPC.
- `api`: Local HTTP REST API request.
- `mcp`: Model Context Protocol tool call.
- `sync`: Future WebDAV sync engine (`stratomicon-sync`).
- `file_watcher`: Local filesystem watcher (desktop OS directory watchers via `emit_system_fs_changed` and future vault file watchers).

`CoreApi::reconcile_external_file_change(relative_path, source)` provides a single core entry point for sync engines and vault filesystem watchers to reconcile an external `.nom` or non-`.nom` file addition, modification, or deletion against disk and `SQLite` (`VaultNotOpen` when no vault is active; `InvalidRelativeVaultPath` / `InvalidRelativeNomPath` for unsafe paths):

- Valid `.nom` paths return `ExternalFileReconcileOutcome` (`EntityCreated`, `EntityUpdated`, `EntityMoved`, `EntityDeleted`, or `Unchanged`) and emit the matching `entity_*` event.
- A `.nom` file that becomes syntactically unparseable on disk emits `vault_file_changed` with `changeKind: "modified"` and returns `FileChanged` instead of throwing away disk content.
- Non-`.nom` vault paths emit `vault_file_changed` with `changeKind: "modified"` when present as a contained regular file, or `"deleted"` when absent.

## 3. Bounded Core Event Bus (`stratomicon-core`)

`stratomicon-core` implements a zero-dependency, `std`-only event bus:

- **Envelope (`CoreEventEnvelope` / wire `CoreEventEnvelopeDto`):**
  - `seq: u64`: Monotonic event sequence number (`>= 1` for committed events; `0` only on synthetic `resync_required` envelopes when no events have been committed yet).
  - `vaultEpoch: u64`: Active vault epoch at the moment of emission.
  - `source: MutationSource`: Lowercase origin string (`"core"`, `"ui"`, `"api"`, `"mcp"`, `"sync"`, `"file_watcher"`).
  - `event: CoreEvent`: Tagged domain event payload with `type` discriminator in `snake_case` and `camelCase` fields.
- **Canonical `CoreEvent` variants (`type` discriminator in `snake_case`):**
  - `vault_closing`: `{ vaultPath }`
  - `vault_closed`: `{ previousVaultPath }`
  - `vault_opened`: `{ vaultId, vaultPath, stats }` (`vaultId` is `string | null`)
  - `vault_registry_changed`: `{}`
  - `entity_created`: `{ entityId, relativePath, entityDirective, title, blockCount, modified, revision }` (`blockCount` is `number | null`; `modified` and `revision` are `string | null`)
  - `entity_updated`: `{ entityId, relativePath, entityDirective, title, blockCount, modified, revision }` (`blockCount` is `number | null`; `modified` and `revision` are `string | null`)
  - `entity_moved`: `{ entityId, oldRelativePath, newRelativePath, title }`
  - `entity_deleted`: `{ entityId, relativePath }`
  - `folder_created`: `{ relativePath }`
  - `folder_deleted`: `{ relativePath }`
  - `folder_renamed`: `{ oldRelativePath, newRelativePath }`
  - `vault_file_changed`: `{ relativePath, changeKind, revision }` (`"created"` | `"modified"` | `"deleted"`; `revision` is `string | null`, `null` on `"deleted"`)
  - `vault_file_moved`: `{ oldRelativePath, newRelativePath }`
  - `system_fs_changed`: `{ watchId, path, changeKind }` (`"created"` | `"modified"` | `"deleted"` | `"renamed"`, desktop-only via `context.systemFs.watchDirectory`, always tagged `source: "file_watcher"`)
  - `index_health_changed`: `{ health }` (`health` is `IndexHealthSnapshotDto`: `{ status, dirtyPaths, dirtyPrefixes, fullRebuildRequired, lastError, recoveryRequired, revision }`)
  - `index_rebuilt`: `{ stats }`
  - `config_changed`: `{ scope, keys }` (`scope` is `{ kind: "module" | "plugin", name: string }`; `keys` is `string[]`, empty when raw `config.nom` is replaced)
  - `plugins_changed`: `{}`
  - `logs_updated`: `{ revision, totalEntries, warningCount, errorCount }`
  - `logs_cleared`: `{}`
  - `resync_required`: `{ reason }` (emitted on replay gap, stream lag, client sequence gap, or SSE reconnect; canonical `reason` values: `"event_buffer_lagged"`, `"sequence_ahead_of_core"`, `"stream_lagged"`, `"sequence_gap"`, `"sse_reconnected"`)
- **Bounds, errors, and replay:**
  - `MAX_RETAINED_EVENTS = 512`: Bounded `VecDeque` ring buffer storing the most recent envelopes.
  - `MAX_EVENT_SUBSCRIBERS = 64`: Bounded synchronous observer registry (`subscribe_events` / `unsubscribe_events`). Attempting to subscribe beyond `MAX_EVENT_SUBSCRIBERS` fails deterministically with `CoreError::EventSubscriberLimitExceeded` (wire code `"event_subscriber_limit_exceeded"`).
  - `events_since(last_seq)` returns `EventReplay::Events(Vec<CoreEventEnvelope>)` when all events strictly after `last_seq` are retained (empty vector when `last_seq == current_seq`), `EventReplay::ResyncRequired { current_seq, reason: "sequence_ahead_of_core" }` when `last_seq > current_seq`, or `EventReplay::ResyncRequired { current_seq, reason: "event_buffer_lagged" }` when `last_seq + 1` precedes the oldest retained sequence.
- **Deadlock safety:** Registered subscribers execute synchronously on commit and must only perform non-blocking forwarding (for example `try_send` into a bounded channel or broadcasting to an async task). Subscribers must never re-lock `CoreApi` synchronously inside the callback.

## 4. UI Boundary and Host-Mode Vault-Switching Policy

UI-only state (active viewport, open tabs, split layout, desktop side-panel widths, scroll position, selection, panel filters, modal dialogs) lives exclusively in `frontend/` and UI plugins. When per-vault `app.restore_workspace_state` is `true` (default on, `STRAT-CONFIG 0.9.0-draft`), the App Shell and active UI plugins MAY persist disposable JSON session state slices per vault in `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json` (schema v1, atomic writes, symlink/NUL-rejected, fault-tolerant per-entry loading, capped at `1 MiB` file / `64 KiB` Shell / `256 KiB` Core plugin / `64 KiB` External plugin / `128` plugins / JSON depth `16`, guarded by `expectedVaultEpoch` / `stale_vault_epoch`). `CoreApi` exposes these opaque state slots over Tauri IPC and HTTP REST (`/api/workspace-state`, `/api/workspace-state/{shell,batch,clear}`, `/api/plugins/workspace-state/{get,save,clear}`) strictly for `frontend/transport.js` parity; MCP tools and resources MUST remain excluded from querying or mutating workspace session state.

`stratomicon-server` tracks its `ServerHostMode`:

- **`Standalone`:** Headless CLI binary (`stratomicon-server`). Remote vault lifecycle operations (`POST /api/vault/open`, `POST /api/vault/close`, `POST /api/runtime/vault-path`, `POST /api/vaults/create`, `POST /api/vaults/move`, `POST /api/vaults/rename`, and MCP `open_vault`) are permitted.
- **`Embedded`:** In-process HTTP/MCP server managed by desktop `stratomicon-app` sharing the live `Arc<Mutex<CoreApi>>`. All seven remote active-vault lifecycle mutations above (`POST /api/vault/open`, `POST /api/vault/close`, `POST /api/runtime/vault-path`, `POST /api/vaults/create`, `POST /api/vaults/move`, `POST /api/vaults/rename`, and MCP `open_vault`) are **blocked by default** (`409 Conflict`, error code `"vault_switch_locked_by_app"`) so external scripts or AI agents cannot disrupt an active editing session. In `Embedded` mode, remote HTTP config write endpoints (`POST /api/config/{set,remove,save-raw}`, `POST /api/plugins/config/{set,remove}`) are also blocked from modifying `server.allow_remote_vault_switch` (`409 Conflict`, `"vault_switch_locked_by_app"`). `POST /api/vaults/remove` removes only a saved registry entry without closing or switching the active vault.
- **Explicit opt-in:** Setting `allow_remote_vault_switch true` inside the `server` scope block in `config.nom` (`STRAT-CONFIG 0.9.0-draft`) via local desktop Settings permits remote active-vault switching in embedded desktop mode. When enabled, `CoreApi` performs full teardown and emits `vault_closing`, `vault_closed`, and `vault_opened` so the desktop GUI transitions cleanly.

## 5. Transport Push Delivery

Both transports deliver identical normalized `CoreEventEnvelope` payloads through `transport.subscribeEvents(handler, options)` in `frontend/transport.js`:

- **Tauri IPC (`stratomicon-app`):** During startup, `stratomicon-app` registers one `CoreApi` observer forwarding envelopes via a bounded non-blocking `sync_channel` (`CORE_EVENT_BRIDGE_CAPACITY = 256`, `try_send`) to a dedicated bridge thread that emits `"stratomicon://core-event"` via `AppHandle::emit` (and re-synchronizes desktop `app.window_frame` native decorations whenever `config_changed` updates `app` or replaces raw `config.nom`). When `try_send` overflows under burst mutations, an atomic lag flag triggers a synthetic `resync_required` (`reason: "stream_lagged"`) envelope once channel capacity frees up so the desktop UI never silently drifts out of sync. `createTauriTransport` listens through `window.__TAURI__.event.listen`. Because the embedded HTTP/MCP server shares the same `CoreApi`, HTTP and MCP writes automatically notify the desktop GUI with zero polling.
- **HTTP SSE (`stratomicon-server`):** `GET /api/events` serves a `text/event-stream` response protected by the existing loopback `Host`, `Origin`, and optional Bearer token middleware. Server-side limits cap concurrent streams at `MAX_SSE_CONNECTIONS = 64` (rejecting overflow with HTTP `503 Service Unavailable`, error code `"sse_connection_limit_exceeded"`), fan out via a bounded broadcast channel (`EVENT_BROADCAST_CAPACITY = 512`), and buffer at most `SSE_CLIENT_CHANNEL_CAPACITY = 128` frames per client. Each SSE frame sets `id` to `seq`, `event` to `event.type`, and `data` to the canonical JSON `CoreEventEnvelopeDto`. Clients may supply `Last-Event-ID` or `?since=<seq>` to replay missed events from the bounded ring buffer (receiving a synthetic `resync_required` frame on lag or ahead-of-core sequence). `createHttpTransport` consumes the SSE stream via `fetch()` streaming with bounded exponential backoff reconnect (`500` ms base to `10_000` ms max), automatic sequence tracking, and a synthetic `resync_required` (`reason: "sse_reconnected"`) notification whenever a dropped stream reconnects.

## 6. Reactive App Shell and UI Plugins

- **App Shell (`frontend/shell_events.js` composed by `frontend/shell_host.js`):**
  - Holds one `transport.subscribeEvents(...)` subscription for the lifetime of the shell, deduplicating committed events with `seq <= lastCoreEventSeq` (while always processing `resync_required`), detecting client-side sequence gaps (`seq > lastCoreEventSeq + 1` on non-vault-lifecycle events) to trigger a coalesced `resync_required` (`reason: "sequence_gap"`), and tracking `activeVaultEpoch`.
  - On `vault_closed` / `vault_opened`: flushes dirty session state before vault transitions, unloads external UI plugins belonging to the outgoing vault (calling `dispose()` and removing plugin `<link>` stylesheets), trims lazy handler plugin runtimes (`trimLazyPluginRuntimes()`), reloads `vault_local` `config.nom` for the incoming vault (preserving collapsed drawers on compact/Android viewports), loads external UI plugins of the incoming vault, refreshes the known-vault registry and file handlers, emits `core:vault:closed` / `core:vault:opened` plus hydrated `vault:opened`, and runs deterministic Shell and plugin session-state restoration when `app.restore_workspace_state` is `true`.
  - On `vault_registry_changed`: refreshes the Vault switcher popover and Manage vaults modal, and emits `core:vault:registry_changed`.
  - On `config_changed`: reloads `config.nom`, applies live shell preference updates (`global.theme`, `global.language`, `app.left_panel_open`, `app.right_panel_open`, `app.window_frame`, `plugins.allow_external`, `plugins.wasm_enabled`, `server.*`, and `file-handling`), reconciles UI plugins when `scope.name === "plugins"`, and emits `config:changed` plus `core:config:changed`.
  - On `plugins_changed`: refreshes plugin descriptors and file handlers, reconciles active UI plugins, and emits `plugins:changed` (`{ plugins }`) plus `core:plugins:changed`.
  - On `resync_required`: coalesces overlapping resync triggers into a single pass that fetches fresh runtime status, config, window state, server status, vault registry, plugins, and file handlers. When the same vault remains open, preserves open tabs and unsaved edits and emits `core:resync` so active UI plugins perform one coalesced catalog resync; when the active vault changed, hydrates the new vault snapshot (`vault:opened`) and tags `core:resync` with `catalogAlreadyHydrated: true` to avoid duplicate list fetches.
  - Forwards every envelope onto the shell bus under `core:event` and its mapped topic (`core:vault:closing`, `core:vault:closed`, `core:vault:opened`, `core:vault:registry_changed`, `core:entity:created`, `core:entity:updated`, `core:entity:moved`, `core:entity:deleted`, `core:folder:created`, `core:folder:deleted`, `core:folder:renamed`, `core:file:changed`, `core:file:moved`, `core:fs:changed`, `core:index:health_changed`, `core:index:rebuilt`, `core:config:changed`, `core:plugins:changed`, `core:logs:updated`, `core:logs:cleared`, `core:resync`).
- **Core Base Plugin (`plugins/core/app-base/`):**
  - Subscribes to `core:event` and `core:*` vault, entity, folder, file, index health, index rebuild, plugins, and resync events.
  - **Incremental catalog updates (`catalog_store.js`):** Applies local saves, autosaves, creates, renames, moves, deletes, and folder/file `CoreEvent` deltas directly against `allEntities`, `entityLookup`, `entityPathLookup`, `entityRevisions`, `vaultFiles`, and `vaultFolders` without calling `listEntities({})`, `listFolders()`, or `listVaultFiles()`. Pure text block edits and autosaves update metadata in place (`structureChanged: false`) without rebuilding `fileTree` or the explorer DOM; duplicate and same-revision events are idempotent no-ops.
  - **On-demand pagination and windowed DOM rendering (`search_inspector_controller.js`, `inspector_views.js`, `file_tree_view.js`):** Search queries load pages of `50` entities (`SEARCH_PAGE_SIZE = 50`) via `listEntitiesPage` (with backward-compatible fallback to `listEntities`) and append subsequent pages incrementally (`appendEntityListPage`) guarded by `vaultGeneration` and `searchRequestSeq`. The hierarchical file tree caps initially rendered leaf rows per expanded folder (`DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE = 100`) with delegated `"Show more"` expansion and automatic window reveal for active or inline-renaming files while preserving `O(1)` active-row highlighting, Step 07 catalog deltas, and Step 08 document state transitions.
  - **Dirty-draft protection:** Reloads the active entity automatically when no unsaved local edits exist. When the active entity has unsaved edits, preserves the user's draft and displays a non-destructive external-change banner with a reload action.
  - Updates relative path metadata in place when an open entity is moved externally, removes closed/deleted entities and deleted folder subtrees cleanly from tabs when deleted externally, and resets workspace tabs and timers cleanly on `core:vault:closed`.
- **Core Log Viewer Plugin (`plugins/core/app-log/`):**
  - Subscribes to `core:logs:updated`, `core:logs:cleared`, `core:config:changed`, and `core:plugins:changed` to refresh log state reactively instead of relying solely on fixed-interval polling.
