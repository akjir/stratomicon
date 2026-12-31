# Stratomicon Diagnostic Logging Specification

**Version:** 0.13.0
**Status:** Active (Internal Architecture)
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This document defines Stratomicon's unified core and plugin diagnostic logging architecture, secret sanitization, bounded memory buffering and per-plugin rate limiting, daily local file persistence, crash hooks, plugin attribution rules, and the mandatory Core `app-log` viewer plugin.

## 1. Architecture and Ownership

All logging logic, formatting, parsing, secret sanitization, bounded memory buffering, per-plugin rate limiting, daily file persistence, retained file reads, retention pruning, and secure deletion reside strictly inside `stratomicon-core` (`crates/stratomicon-core/src/logging/{mod.rs,types.rs,sanitize.rs,format.rs,parse.rs,store.rs,files.rs}`) behind `CoreApi`. Neither `stratomicon-app`, `stratomicon-server`, nor any plugin writes log files directly.

Core cryptographic hashing (SHA-256) and UTC calendar/timestamp formatting are provided by the zero-dependency `std`-only leaf crate `stratomicon-library`.

## 2. Configuration (`global:logging` in `device` `settings.json`)

Logging policy lives in the `global:logging` domain of `device` `settings.json` ([STRAT-CONFIG](strat-config-spec.md), strictly never synced, editable even when UI plugins are disabled). Viewer display preferences live in `plugin:app-log` inside the `device` bucket (`config_section cfg-config`, `storage_bucket device`). When the mandatory `app-log` Core plugin is loaded, it exposes both in Settings under **Diagnostics** via `context.settings`:

- `global:logging.enabled` (`bool`, default `false`): Controls whether structured diagnostic entries are captured in memory and appended to daily local log files. Disabling logging clears the in-memory buffer, deletes stored local log files for the platform across vaults, and hides the `app-log` bottom Ribbon icon and Top Bar alert pill.
- `global:logging.level` (`string` enum: `debug` | `info` | `warn` | `error`, default `info`): Minimum recorded severity (`[CRASH]` entries are always recorded for Core subsystems while logging is enabled).
- `global:logging.include_plugins` (`bool`, default `true`): Controls whether plugin-emitted diagnostic events (`PLUGIN:<plugin_id>`) are accepted into the unified log stream.
- `plugin:app-log` `device` viewer preferences (`config_section cfg-config`, `storage_bucket device`): `timestamp_mode` (`utc` | `local` | `relative`, default `utc`), `wrap_lines` (`bool`, default `false`), and `confirm_clear` (`bool`, default `false`).

When `logging.enabled` is `false`, a Core log call falls below `logging.level`, or a plugin log call arrives while `include_plugins` is `false`, the lock-free `LogFilterGate` (`AtomicU8` storing enabled flag, severity bits, and `include_plugins` bit) short-circuits immediately with zero heap allocations.

## 3. Canonical Log Format and Session Metadata

Each log file begins with a four-line bannered `@meta` header block capturing non-sensitive runtime context:

```text
=== STRATOMICON DIAGNOSTIC LOG ===
@meta format=1 file=stratomicon_2026-12-26_linux_vault_a1b2c3.log app_version=0.10.0 platform=linux mode=local_vault session=a1b2c3d4
@meta vault=vault_a1b2c3 min_level=INFO include_plugins=true session_start=2026-12-26T20:00:00.000Z
==================================
```

- **Session lifecycle markers:** Enabling logging records `session.start` with `session`, `mode`, `resumed_entries`, `vault_open`, `vault_epoch`, `active_plugins`, and optional `index_status`. Switching back into an existing same-day log file with prior entries emits `session.boundary` (`session`, `mode`, `resumed_entries`, `vault_slug`).
- **Pre-attach buffering:** Entries logged before `configure_directory` attaches an on-disk log directory are preserved and flushed into the newly initialized daily log file.

Structured event lines follow a single-line plain-text format with fixed-width right-padded severity (`5` chars) and source (`>= 9` chars) tags:

```text
<ISO8601_UTC> [<LEVEL>] [<SOURCE>] <event>[ | [message="<message>"] [key=value ...]]
```

- **Severity tokens:** `DEBUG`, `INFO `, `WARN `, `ERROR`, `CRASH` (serialized inside `[...]` padded to 5 characters).
- **Core subsystem tags:** `CORE`, `NOM`, `INDEX`, `SYNC`, `MCP`, `PLUGIN`, `TRANSPORT`, `UI` (padded to 9 characters inside `[...]`).
- **Plugin source tags:** `PLUGIN:<plugin_id>`, assigned strictly by `stratomicon-core` from the verified registered plugin identifier. Plugins cannot spoof Core subsystem tags or other plugin IDs.
- **Pre-parsed wire entries:** Each `LogLineEntry` carries monotonic `seq`, `timestamp_utc`, `level`, `source_label`, `event`, `message`, `fields`, and formatted `text` directly from `LogStore`'s pre-parsed `VecDeque<LogLineEntry>` ring buffer so incremental reads never re-parse canonical lines on disk.

## 4. Plugin-Aware Logging, Telemetry, and Access Control

- **Emission (all active plugins):** Any active Core or External plugin can emit structured single or batched log entries without declaring an extra manifest permission via `CoreApi::plugin_log_event` and `CoreApi::plugin_log_batch` (up to `MAX_PLUGIN_LOG_BATCH_SIZE = 32` entries per call, single `CoreEvent::LogsUpdated` broadcast):
  - UI plugins (Core and `<iframe sandbox="allow-scripts">` External over `plugin-bridge/1` `log.event` / `log.batch`) call `context.log.debug/info/warn/error/event/batch/withContext(...)`. Arbitrary JSON scalar/array/object field values are bounded and coerced cleanly across JS, HTTP, Tauri IPC, and WASM without throwing.
  - Sandboxed WASM plugins may return an optional `"logs"` array (up to `32` entries per invocation) in their command JSON response, which `CoreApi::commit_plugin_command` validates and records under `PLUGIN:<plugin_id>`.
  - Plugin emission is bounded by per-entry length (`MAX_LOG_EVENT_BYTES = 128`, `MAX_LOG_MESSAGE_BYTES = 1_024`, `MAX_LOG_FIELD_COUNT = 24`, `MAX_LOG_FIELD_VALUE_BYTES = 512`), per-plugin rate limits (`MAX_PLUGIN_LOG_EVENTS_PER_SECOND = 128` per UTC second across up to `128` tracked plugin buckets), and passes through the same secret sanitizer as Core entries. On the first dropped event for a plugin in a UTC second, `LogStore` emits a coalesced `[WARN ] [PLUGIN] plugin.log.rate_limited` diagnostic and tracks per-plugin drop counts in `LogSnapshot`.
  - External plugins emitting `LogLevel::Crash` are downgraded to `LogLevel::Error` so untrusted plugins cannot forge Core crash records.
- **Crash and unhandled error capture:**
  - `stratomicon-app` installs a non-deadlocking process panic hook (`Weak<Mutex<CoreApi>>` + `try_lock`) recording sanitized `[CRASH] [CORE] app.panic` entries with basename file location (never locking across panics).
  - `frontend/shell/host.js` attaches rate-limited (`10/s`), reentrancy-guarded `error` and `unhandledrejection` handlers forwarding sanitized `ui.unhandled_error` and `ui.unhandled_rejection` records under `[ERROR] [UI]`.
- **Reading, retained files, lock telemetry, bridge diagnostics, folder reveal, and clearing (Core-only):**
  - `plugin_get_logs`, `plugin_get_logs_since` (incremental `seq` delta), `plugin_list_log_files`, `plugin_read_log_file` (canonical `.log` filename + symlink rejection), `plugin_get_lock_telemetry`, `plugin_reset_lock_telemetry`, `plugin_reveal_logs_directory` (desktop Tauri IPC; HTTP returns `501 external_open_unsupported`), and `plugin_clear_logs` are restricted exclusively to verified Core plugins holding `log:read` / `log:manage`.
  - Host-side `plugin-bridge/1` diagnostics (`shell.getBridgeDiagnosticsSnapshot()` and `shell.clearBridgeDiagnostics()`, backed by the metadata-only circular collector in `frontend/plugin-host/bridge_diagnostics.js`) are gated strictly to verified Core plugins holding `log:read` (snapshot) and `log:manage` (clear); unauthorized or non-Core callers receive `null` / `false`. Collector records never retain RPC parameter values, result values, clipboard payloads, configuration values, or file contents.
  - External plugins declaring `log:read` or `log:manage` are rejected at load time (`PluginError::OriginMismatch`), unauthorized runtime calls fail with `PluginError::PermissionDenied`, `logging:changed` is blocked from external emission, and `logs_updated` / `logs_cleared` events are never forwarded into external iframes.
  - Typed wire errors: `invalid_log_level` (`400`), `invalid_log_subsystem` (`400`), `invalid_log_file_name` (`400`), and `log_directory_not_configured` (`409`).

## 5. Secret Sanitization

Every event name, field key, field value, and message passes through a single-pass `O(N)` sanitizer (`stratomicon-core::logging::sanitize`) before entering memory or disk:

- Strips C0/C1 control characters, ANSI/CSI escape sequences, and BiDi overrides, collapsing CR/LF into single-line safe text to prevent log forging.
- Redacts `Authorization`, `Bearer`, and `Basic` header credentials.
- Redacts embedded URL credentials across any RFC 3986 URI scheme (`<scheme>://user:pass@host`).
- Redacts sensitive structured field keys (including composite keys ending in `_token`, `_secret`, `_password`, `_passwd`, `_api_key`, `_apikey`, `_private_key`, `_cookie`, `_credential`, `_credentials`, or `_key` for auth/signing prefixes while preserving safe metadata keys such as `has_credentials` and `auth_enabled`) and free-text `key=value`, `key: value`, quoted (`password="secret"`, `token: 'abc'`), and JSON (`"password": "secret"`) pairs. WASM guest log field keys are sanitized before length truncation so padded secret keys cannot bypass redaction.
- Redacts up to `MAX_REGISTERED_SECRETS = 64` explicit runtime secrets registered via `CoreApi::register_log_secret`.
- Preserves symmetric round-trip parsing for structured `message` fields between in-memory `LogLineEntry` buffers and reloaded daily log files.

## 6. Buffering, Daily Files, and Retention

- **Memory buffer, `O(log N + delta)` incremental queries, and telemetry:** Bounded at `MAX_LOG_LINES = 5_000` lines and `MAX_LOG_FILE_BYTES = 2 MiB`. Exceeding either cap prunes the oldest `20%` of non-header, non-`[CRASH]` entries while preserving `@meta` headers and `[CRASH]` records; if non-`[CRASH]` pruning cannot bring the buffer back within caps, oldest `[CRASH]` lines are evicted as a hard anti-DoS ceiling so memory and disk files never grow unbounded. `LogStore::snapshot_since` uses binary search (`partition_point` over monotonic `seq`) for `O(log N + delta)` incremental reads, and `LogStore` maintains incremental `plugin_source_counts` across appends, prunes, and clears so snapshot metadata avoids full linear scans. `LogSnapshot` and `LogDeltaSnapshot` expose `buffer_bytes`, `max_file_bytes`, `max_lines`, `pruned_count`, `crash_count`, `latest_seq`, `dropped_rate_limited_count`, `rate_limited_plugins`, `disk_write_errors`, and `last_write_error` (plus `metadata.runtime_mode` and `metadata.session_id`), resetting stream-scoped counters cleanly on vault stream switch or UTC midnight rollover. `CoreEvent::LogsUpdated` carries `{ revision, total_entries, warning_count, error_count, crash_count }`.
- **Daily log files:** Stored outside the synced vault (default `<config_dir>/logs/`) using filenames `stratomicon_<YYYY-MM-DD>_<platform>_<vault_slug>.log`, where `vault_slug` appends a 6-character SHA-256 hash suffix for vault disambiguation (`app` when no vault is open). `Debug` disk appends batch up to `8` lines before flushing while `Info`/`Warn`/`Error`/`Crash`, batches, rollovers, clears, and `Drop` flush immediately. Disk append, flush, directory-creation, rewrite, and retention errors increment `disk_write_errors` and record sanitized `last_write_error` (cleared on subsequent successful write). Full-file rewrites use atomic temp-file replacement (`crate::fs_util::write_bytes_atomically`).
- **Pervasive cross-layer domain instrumentation:**
  - **`stratomicon-core` and `stratomicon-protocol`:** Emit structured lazy logs covering mutation rejections (`mutation.rejected`, `mutation.occ_conflict`, `mutation.persist_failed`, unconditional Stage 4 `index.stage4_update_failed`), entity/file/reconcile/tag lifecycles (`entity.*`, `vault_file.*`, `vault_file.tags.update`, `vault_file.tags.batch_updated`, `reconcile.applied`, `reconcile.nom_invalidated`), vault and index rebuild timing (`vault.open`/`close`/`removed`/`*_failed`, `index.rebuild*`/`repair*`/`sync_deferred`), settings lifecycle and corruption recovery (`settings.changed`, `settings.reset_scope`, `settings.device.reset_corrupt`, `settings.access_denied`, plus `settings.vault_local.load_failed` / `settings.vault_shared.load_failed` `attach_vault` warnings), plugin lifecycle/permissions/secrets (`plugins.*`, `plugin.permission.denied`, `plugin.command.prepare_failed`/`invoke`/`commit_failed`, `plugin.secrets.permission_denied` plus lazy audit `plugin.secrets.{set,delete,keyring_fallback}` broadcasting `LogsUpdated`), history corruption (`history.snapshot_corrupt`, `history.capture_failed`, `history.restore`), thumbnails (`thumbnail.cache.cleared`, `thumbnail.generated`, `thumbnail.cache.corrupt_removed`, `thumbnail.cache.evicted`, `thumbnail.failed`), WebDAV sync and conflict/rollback telemetry (`sync.cycle.completed`, `sync.conflict.*`, `sync.conflict.summary`, `sync.rollback.detected`, `sync.remote.corrupt_nom`, `sync.webdav.retry`, `sync.webdav.connection_test`), and cooldown-throttled `transport.bridge.slow_lock` warnings.
  - **`stratomicon-server`:** Instruments HTTP security denials and `5xx` responses (`server.http.host_denied` `421`, `server.http.origin_denied` `403`, `server.http.auth_denied` `401`, `server.http.server_error` `5xx`), SSE fan-out limits and lag (`server.sse.limit_exceeded`, `server.sse.lagged`), and MCP request/tool lifecycles (`mcp.request.rejected`, `mcp.tool.not_found`, `mcp.tool.failed`, `mcp.tool.called`).
  - **`stratomicon-app`:** Instruments `stratomicon-plugin://` failures (`protocol.request.failed`, strictly omitting capability tokens and OS paths), panicked blocking IPC tasks (`ipc.task_panicked`), desktop host-permission denials (`system_fs.permission_denied`), embedded server and process shutdown lifecycles (`server.started`, `server.stopped`, `app.shutdown`), and `bootstrap.rs` startup security/recovery mirroring (`plugin.core_whitelist.rejected`, `plugin.dev.load_failed`, `settings.init_failed`).
  - **Frontend Transport, Shell, Plugin-Host, and Core Plugins:** `frontend/transport/` emits `TRANSPORT` event diagnostics for HTTP SSE (`transport.sse.{reconnecting,disconnected,recovered,malformed_frame,buffer_overflow,connection_failed}`) and Tauri event subscriptions (`transport.tauri.{listen_failed,listener_error,payload_invalid}`); `frontend/shell/diagnostics.js` provides rate-limited (`12/s`), reentrancy-guarded, failure-backoff-protected, secret-redacting `logShellDiagnostic` used across `shell/`, `tiling/`, and `declarative/` under `UI` (`shell.*`, `plugin.ui.load_failed`); `frontend/plugin-host/` emits rate-limited `plugin_sandbox.security_denied` diagnostics for RPC/focus/shortcut denials alongside Bridge Inspector metadata; and all 8 bundled Core plugins (`app-docs`, `app-media`, `app-gallery`, `app-table`, `app-graph`, `app-pdf`, `app-log`, `app-sync`) emit structured `context.log` failure and lifecycle records under `PLUGIN:<id>`.
- **Retention pruning:** Automatically prunes dated local log files older than `MAX_RETAINED_LOG_DAYS = 7` days and retains at most `MAX_RETAINED_LOG_FILES = 5` files per `(platform, vault_slug)` stream.
- **Explicit deletion:** Clearing logs (`Clear log` in `app-log`) deletes stored local log files for the active stream immediately; disabling `logging.enabled` deletes stored local log files across all vault streams for the current platform.

## 7. Core `app-log` Viewer Plugin (Single-Window)

`plugins/core/app-log/` is a mandatory pure vanilla JS/CSS first-party Core plugin (`origin core`, `required true`, `permissions clipboard:write log:manage log:read settings:read settings:write`, `global_read_domains global logging`, `global_write_domains logging`, `config_section cfg-config` `storage_bucket device`, zero WASM) interacting strictly through public Tile App Shell abstractions:

- **Settings (`slot-diagnostics-settings`, `id diagnostics`, `order 10`):** Controls Core `logging` options (`enabled`, `level`, `include_plugins`) and device-local `app-log` preferences (`timestamp_mode`, `wrap_lines`, `confirm_clear`), shows active file path and retained count, and exposes `Open log viewer` and desktop `Open folder`.
- **Top Bar status pill (`slot-log-alerts`, `id log-alerts`, `order 20`):** Conditional error/crash counter button hidden when logging is disabled or zero errors/crashes exist; hydrates startup alert counts on mount without retaining the full log snapshot in memory while closed, reacts to `core:logs:updated` (`errorCount` and `crashCount`), and clicking opens/focuses `app-log` filtered to `error`.
- **Command Palette commands:** Registers `app-log:open` (`Open diagnostic logs`), `app-log:insert-marker` (`Insert diagnostic marker`), and `app-log:copy-report` (`Copy diagnostic summary`).
- **Single-window console (`slot-log-viewer`, `id log-viewer`, `window_mode single`, `placement bottom`, `mobileLabel "Logs"`, `order 90`):**
  - Central segmented view switcher (`Logs` | `Bridge inspector`) toggling between the virtualized diagnostic log console and the live **Bridge inspector** (`plugins/core/app-log/ui/log_bridge_inspector_view.js`).
  - Central virtualized console (`>= 80` lines -> `24px` stride spacer window with measured computed vertical padding, clamping-safe auto-follow, optional wrapped mode, structured syntax cells handling canonical padded `[INFO ]`/`[WARN ]` tokens, visual highlighting for `diagnostic.marker` rows, row context menu, `ResizeObserver`, and keyboard navigation `Ctrl+F`, `ArrowUp`/`ArrowDown`, `End`, `F`, `M`).
  - **Bridge inspector view:** Displays per-plugin cards (`DEV` badge when `devMode === true`, active sandbox iframe count, live `req/s` vs `120/s` rate limit, `context.state` KiB vs `64 KiB` quota, open `blob:` module/thumbnail handles and pool entries probed via `host:diagnostics-probe`, registered command/action/clipboard/drop target counts, and denial/rate-limit counters) plus a plugin- and severity-filterable (`All`, `Errors`, `Denials`) live `plugin-bridge/1` RPC and silent/explicit denial stream (`permission_denied`, `not_interactive`, `missing_user_activation`, `rate_limit_exceeded`, `too_many_requests`, `payload_too_large`, `unknown_method`, `rpc_timeout`) with `Refresh` and `Clear` actions.
  - Compact toolbar with segmented `Logs` | `Bridge inspector` tabs, Live/Paused(`+N`)/History status pill, inline `logging.level` capture selector, `Mark` button (`diagnostic.marker`), retained file selector (`pluginListLogFiles` / `pluginReadLogFile`, showing a `[Truncated: showing newest window]` indicator when an archive exceeds the read window), Prev/Next error jump buttons, Refresh, Copy filtered/all, Export (`.log`, `.json`, sanitized diagnostic report `.json`, and Markdown summary copy), desktop Open folder, Scroll to bottom, and Clear log (with optional `confirm_clear` prompt).
  - **Left drawer (`Filter`):** Minimum severity select, time-window select (`All time`, `Last 1 min`, `Last 5 min`, `Last 15 min`, `Since last marker`), structured search parser (`event:`, `source:`, `level:`, `field:key=value`, `key=value`, `-key=value`, `min_ms:<N>`, `-exclude`, quoted phrases, case-sensitive `Aa` toggle), Reset filters, and toggleable Core subsystem + Plugin pills.
  - **Bottom drawer (`Event detail`):** Structured UTC/local metadata chips, copyable key-value fields grid with one-click `Filter` actions per field, raw canonical line `<pre>`, and quick actions (`Filter source`, `Filter event`, `Copy line`, `Copy JSON`).
  - **Right drawer (`Diagnostics`):** Live logger runtime telemetry (session ID, runtime mode, buffer usage, pruned/rate-limited counts, disk write errors and inline `lastWriteError` banner), compact **Plugin bridge** metrics summary (active sandboxes, RPC calls/rate, denials, rate-limit hits, open `blob:` handles, and total plugin state bytes with `Refresh` and `Inspect` actions), interactive error/warning breakdown by source and top failure events (click to filter), SQLite index health with `Rebuild index`, and `CoreBridge` lock latency/contention metrics with `Reset`.
- Exports `{ dispose, trimMemory }` so background memory trimming releases cached snapshots and retained file buffers while unmounted. Switching `logging.enabled` back to `false` hides the bottom Ribbon icon and Top Bar alert pill and closes any open `app-log` window cleanly.

## 8. Mandatory Logging Standard for New Features

Every new feature, refactor, or bug fix across Rust crates (`stratomicon-core`, `stratomicon-protocol`, `stratomicon-server`, `stratomicon-app`), frontend layers (`transport/`, `shell/`, `tiling/`, `plugin-host/`, `declarative/`), and Core plugins (`plugins/core/*`) MUST include structured diagnostic logging covering:

1. **Mandatory Event Coverage:** Instrument operational errors, security/permission denials, corruption or recovery fallbacks, retry/backoff/degradation paths, and significant lifecycle transitions using canonical lowercase dotted event names (`<subsystem>.<domain>.<outcome>`). Never swallow unexpected `Err(...)` or rejected promises silently in production code.
2. **Zero-Allocation Fast Path & Rate Limiting:** Gate Rust `debug` / high-volume logs behind lazy `LogFilterGate` closures so disabled logging incurs zero heap allocations. Route Shell UI diagnostics through `logShellDiagnostic` (`frontend/shell/diagnostics.js`, `12/s` rate cap + consecutive-failure backoff) and plugin logs through `context.log` (`128/s` Core cap).
3. **Strict Secret and Privacy Hygiene:** Never log passwords, Bearer tokens, `Authorization` headers, `/system-file/<token>` or `/thumb/system/<token>` capability tokens, raw OS host file paths, secret values, or raw private `.nom` prose. Prefer safe metadata (`error_code`, `extension`, `status`, `count`, `duration_ms`, `bucket`, `plugin_id`).
4. **Canonical Tag Ownership:** Use only the eight Core subsystem tags (`CORE`, `NOM`, `INDEX`, `SYNC`, `MCP`, `PLUGIN`, `TRANSPORT`, `UI`) from host code and `context.log` (`PLUGIN:<id>`) from plugins; never emit raw `println!`, `eprintln!`, `dbg!`, or `console.log`/`console.info` in production paths.
