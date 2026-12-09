# Stratomicon Core State Machine and Reactive Event Specification (Working Draft)

**Version:** 0.2.0-draft
**Status:** Working Draft (extends [Core State Machine and Reactive Events 0.1.0](strat-core-state-events-spec-0.1.0.md))

This document defines Stratomicon's single-vault `CoreApi` state machine, deterministic vault teardown, off-lock `CoreBridge` execution with `vault_epoch` guards, `SQLite` v5 `FTS5` trigram indexing and `trim_memory`, bounded domain event bus, host-mode remote vault-switching policy, and reactive transport and UI delivery pipeline.

## 1. Single-Vault State Machine (`stratomicon-core`)

Each Stratomicon process owns one `CoreApi` instance and permits **at most one active vault** at any time. Two vaults must never remain open simultaneously inside the same process, including during vault transitions.

### Lifecycle States (`CoreVaultPhase`)

| State | Identifier | Meaning |
| :--- | :--- | :--- |
| `Closed` | `"closed"` | No vault is open and no target vault path is configured. Core plugins and global `config.nom` remain active. |
| `PathConfigured` | `"path_configured"` | A normalized vault path is configured via `set_vault_path`, but no `VaultService`, `SQLite` index, or vault external plugins are loaded. |
| `Open` | `"open"` | One active `VaultService` (`SQLite` index + vault root), vault-scoped external plugins, and vault logger context are loaded. |

### Monotonic State Tracking

`CoreApi` maintains two monotonic 64-bit counters reported in `RuntimeStatus`:

- `vault_epoch: u64`: Starts at `0` and increments on every `close_vault` teardown and every `open_vault` activation. Consumers use `vault_epoch` to discard stale asynchronous UI responses from an earlier vault.
- `event_seq: u64`: Starts at `0` and increments by `1` for every committed domain event emitted by `CoreApi`.

### Deterministic Vault Teardown and Switching

1. **Pre-flight validation:** Before unloading an active vault, `open_vault` and `open_existing_vault` validate the requested `VaultPath` (and directory existence for `open_existing_vault`). Invalid paths or missing directories fail without disturbing the currently open vault.
2. **Explicit `close_vault()` teardown order:** When closing or switching away from an active vault:
   - Emit `VaultClosing { vault_path }`.
   - Stop any vault-scoped background workers (future filesystem watcher and WebDAV sync workers).
   - Unload all `PluginOrigin::External` plugins from `PluginRegistry`.
   - Drop `VaultService`, closing the `SQLite` connection immediately so OS file handles and locks release cleanly on Windows and Linux.
   - Clear logger vault context and session active vault path.
   - Transition state to `Closed` and increment `vault_epoch`.
   - Emit `VaultClosed { previous_vault_path }` and, if external plugins were removed, `PluginsChanged`.
3. **Vault activation (`open_vault` / `open_existing_vault`):**
   - After clean teardown, open the new `VaultService` (initializing `.stratomicon/` and `.stratomicon/plugins/`), rebuild/verify its `SQLite` index, attach/register `config.nom`, set logger vault context, load `<vault>/.stratomicon/plugins/`, transition to `Open`, and increment `vault_epoch`.
   - Emit `VaultOpened { vault_id, vault_path, stats }`, `VaultRegistryChanged`, and `PluginsChanged`.
4. **`set_vault_path(raw_path)`:** If `raw_path` matches the currently open normalized vault path, state remains unchanged. Otherwise, any active vault runs the full `close_vault` teardown before transitioning to `PathConfigured`.

### Off-Lock Heavy Operations, `stale_vault_epoch`, and Runtime Memory Trimming

To prevent heavy I/O, WASM execution, or full index rebuilds from stalling concurrent UI, IPC, HTTP, or MCP callers sharing `Arc<Mutex<CoreApi>>`:

- **Split prepare / off-lock execute / commit (`CoreBridge`):**
  - **WASM command invocation:** `CoreApi::prepare_plugin_command` validates permissions, trust policy, and active `vault_epoch` under the lock, returning a `PreparedCorePluginCommand` whose `execute()` runs off-lock (streaming vault files via ABI v2 host imports), followed by `CoreApi::commit_plugin_command` which re-checks `vault_epoch` and active `wasm:execute` policy before applying optional `configMutations` and logs.
  - **Staging index rebuild:** `CoreApi::prepare_index_rebuild` captures `vault_epoch` and `content_revision` into a `PreparedIndexRebuild` (with RAII `Drop` cleanup of temporary staging files), `build_staging()` builds a fresh `SQLite` v5 index off-lock in bounded `rayon` chunks (`256` desktop / `64` Android) with an `FTS5` trigram search table (`entity_search_fts`), and `CoreApi::commit_index_rebuild` re-checks `vault_epoch`, swaps the staging database atomically, and catches up any concurrent edits via `sync_index_incremental` if `content_revision` advanced.
  - **Binary asset and vault file reads:** `CoreApi::resolve_plugin_asset`, `resolve_vault_file_handle`, and `plugin_resolve_vault_file_handle` perform containment and permission checks under the lock, then execute `ETag` stat (`304`), byte-range reads (`206`), or full reads/Base64 encoding off-lock.
  - **Epoch mismatch rejection:** Any off-lock commit observing a changed `vault_epoch` fails deterministically with `CoreError::StaleVaultEpoch` (wire code `"stale_vault_epoch"`, HTTP `409 Conflict`) without mutating the newly active vault.
- **Explicit memory trimming (`CoreApi::trim_memory`):** Evicts all compiled WASM modules from `PluginRegistry` and runs `PRAGMA wal_checkpoint(PASSIVE); PRAGMA shrink_memory;` on the active `SQLite` index (when open), returning `MemoryTrimReport { cleared_wasm_modules, trimmed_index }`. Platform `SQLite` profiles cap page cache to `-16000` KiB on desktop and `-4000` KiB (`PRAGMA mmap_size = 0`, 4-thread capped `rayon` pool) on Android.

### External Change Ingestion (`MutationSource`)

Every committed mutation tags its event envelope with a `MutationSource`:

- `core`: Internal core lifecycle operation.
- `ui`: Local desktop or mobile UI action via Tauri IPC.
- `api`: Local HTTP REST API request.
- `mcp`: Model Context Protocol tool call.
- `sync`: Future WebDAV sync engine (`stratomicon-sync`).
- `file_watcher`: Future local filesystem watcher.

`CoreApi::reconcile_external_file_change(relative_path, source)` provides a single core entry point for future sync engines and filesystem watchers to reconcile an external `.nom` or non-`.nom` file addition, modification, or deletion against disk and `SQLite`, emitting the identical domain events as API or UI mutations.

## 2. Bounded Core Event Bus (`stratomicon-core`)

`stratomicon-core` implements a zero-dependency, `std`-only event bus:

- **Envelope (`CoreEventEnvelope`):**
  - `seq: u64`: Monotonic event sequence number (`>= 1`).
  - `vaultEpoch: u64`: Active vault epoch at the moment of emission.
  - `source: MutationSource`: Origin category of the mutation.
  - `event: CoreEvent`: Tagged domain event payload.
- **Canonical `CoreEvent` variants (`type` discriminator in `snake_case`):**
  - `vault_closing`: `{ vaultPath }`
  - `vault_closed`: `{ previousVaultPath }`
  - `vault_opened`: `{ vaultId, vaultPath, stats }`
  - `vault_registry_changed`: `{}`
  - `entity_created`: `{ entityId, relativePath, directive }`
  - `entity_updated`: `{ entityId, relativePath }`
  - `entity_moved`: `{ entityId, oldRelativePath, newRelativePath }`
  - `entity_deleted`: `{ entityId, relativePath }`
  - `folder_created`: `{ relativePath }`
  - `folder_deleted`: `{ relativePath }`
  - `folder_renamed`: `{ oldRelativePath, newRelativePath }`
  - `vault_file_changed`: `{ relativePath, changeKind }` (`created` | `modified` | `deleted`)
  - `vault_file_moved`: `{ oldRelativePath, newRelativePath }`
  - `system_fs_changed`: `{ watchId, path, changeKind }` (`created` | `modified` | `deleted` | `renamed`, emitted by desktop `context.systemFs.watchDirectory` watchers)
  - `index_rebuilt`: `{ stats }`
  - `config_changed`: `{ scope, keys }`
  - `plugins_changed`: `{}`
  - `logs_updated`: `{ revision, totalEntries, warningCount, errorCount }`
  - `logs_cleared`: `{}`
  - `resync_required`: `{ reason }` (emitted on stream lag or replay gap)
- **Bounds and replay:**
  - `MAX_RETAINED_EVENTS = 512`: Bounded `VecDeque` ring buffer storing the most recent envelopes.
  - `MAX_EVENT_SUBSCRIBERS = 64`: Bounded synchronous observer registry (`subscribe_events` / `unsubscribe_events`).
  - `events_since(last_seq)` returns `EventReplay::Events(Vec<CoreEventEnvelope>)` when all events after `last_seq` are retained, or `EventReplay::ResyncRequired` when the caller lagged behind the ring buffer window.
- **Deadlock safety:** Registered subscribers execute synchronously on commit and must only perform non-blocking forwarding (for example sending into a bounded channel or emitting a Tauri IPC event). Subscribers must never re-lock `CoreApi` synchronously inside the callback.

## 3. UI Boundary and Host-Mode Vault-Switching Policy

UI-only state (active viewport, open tabs, panel layout, scroll position, selection, modal dialogs) lives exclusively in `frontend/` and UI plugins. Neither HTTP API endpoints nor MCP tools can query or mutate viewport state.

`stratomicon-server` tracks its `ServerHostMode`:

- **`Standalone`:** Headless CLI binary (`stratomicon-server`). Remote vault lifecycle operations (`POST /api/vault/open`, `POST /api/vault/close`, `POST /api/runtime/vault-path`, `POST /api/vaults/create`, `POST /api/vaults/move`, `POST /api/vaults/rename`, and MCP `open_vault`) are permitted.
- **`Embedded`:** In-process HTTP/MCP server managed by desktop `stratomicon-app` sharing the live `Arc<Mutex<CoreApi>>`. Remote vault lifecycle mutations (open, close, switch, create, move, rename, and `set_vault_path`) are **blocked by default** (`409 Conflict`, error code `vault_switch_locked_by_app`) so external scripts or AI agents cannot disrupt an active editing session.
- **Explicit opt-in:** Setting `section "server" { option "allow_remote_vault_switch" true }` in `config.nom` permits remote active-vault switching in embedded desktop mode. When enabled, `CoreApi` performs full teardown and emits `vault_closing`, `vault_closed`, and `vault_opened` so the desktop GUI transitions cleanly.

## 4. Transport Push Delivery

Both transports deliver identical normalized `CoreEventEnvelope` payloads through `transport.subscribeEvents(handler, options)` in `frontend/transport.js`:

- **Tauri IPC (`stratomicon-app`):** During startup, `stratomicon-app` registers one `CoreApi` observer that emits `"stratomicon://core-event"` via `AppHandle::emit`. `createTauriTransport` listens through `window.__TAURI__.event.listen`. Because the embedded HTTP/MCP server shares the same `CoreApi`, HTTP and MCP writes automatically notify the desktop GUI with zero polling.
- **HTTP SSE (`stratomicon-server`):** `GET /api/events` serves a `text/event-stream` response protected by the existing loopback `Origin` and optional Bearer token middleware. Clients may supply `Last-Event-ID` or `?since=<seq>` to replay missed events from the bounded ring buffer (or receive an immediate `resync_required` event when lagged). `createHttpTransport` consumes the SSE stream via `fetch()` streaming with bounded exponential backoff reconnect and automatic sequence tracking.

## 5. Reactive App Shell and UI Plugins

- **App Shell (`frontend/shell_host.js`):**
  - Holds one `transport.subscribeEvents(...)` subscription for the lifetime of the shell.
  - On `vault_closed` / `vault_opened`: unloads external UI plugins belonging to the outgoing vault (calling `dispose()` and removing plugin `<link>` stylesheets), loads external UI plugins of the incoming vault, refreshes the known-vault registry, and emits `core:vault:closed` / `vault:opened`.
  - On `vault_registry_changed`: refreshes the Vault switcher popover and Manage vaults modal.
  - On `config_changed`: applies live shell preference updates (`global.theme`, `global.language`, `app.left_panel_open`, `app.right_panel_open`, `app.window_frame`, `server.*`).
  - On `plugins_changed`: refreshes plugin descriptors, reconciles active UI plugins, and emits `plugins:changed` with `{ plugins }`.
  - Forwards every envelope onto the shell bus under `core:event` and specific topics (`core:entity:created`, `core:entity:updated`, `core:entity:moved`, `core:entity:deleted`, `core:folder:created`, `core:folder:deleted`, `core:folder:renamed`, `core:file:changed`, `core:file:moved`, `core:fs:changed`, `core:index:rebuilt`, `core:config:changed`, `core:plugins:changed`, `core:logs:updated`, `core:logs:cleared`, `core:vault:closed`, `core:vault:opened`, `core:resync`).
- **Core Base Plugin (`plugins/core/app-base/`):**
  - Subscribes to `core:*` vault, entity, folder, file, index, plugins, and resync events.
  - Coalesces burst updates (short debounce) to refresh the file tree, search panel, backlinks, outgoing links, outline, active `ActiveSchema`, and status bar stats without DOM thrashing.
  - **Dirty-draft protection:** Reloads the active entity automatically when no unsaved local edits exist. When the active entity has unsaved edits, preserves the user's draft and displays a non-destructive external-change notice with a reload action.
  - Updates relative path metadata in place when an open entity is moved externally, removes closed/deleted entities cleanly from tabs when deleted externally, and resets workspace tabs and timers cleanly on `core:vault:closed`.
- **Core Log Viewer Plugin (`plugins/core/app-log/`):**
  - Subscribes to `core:logs:updated`, `core:logs:cleared`, `core:config:changed`, and `core:plugins:changed` to refresh log state reactively instead of relying solely on fixed-interval polling.
