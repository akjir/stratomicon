# Stratomicon Diagnostic Logging Specification

**Version:** 0.22.0
**Status:** Active (Internal Architecture)
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

Defines Stratomicon's unified core and plugin diagnostic logging pipeline, secret redaction, bounded memory/disk retention, crash hooks, and the mandatory Core `app-log` viewer plugin.

## Quick Reference

| Aspect | Value |
| :--- | :--- |
| Format version | `@meta format=1` (single-line plain text, UTF-8, LF) |
| Primary module | `crates/stratomicon-core/src/logging/{mod,types,sanitize,format,parse,store,files,trace}.rs` |
| Viewer plugin | `plugins/core/app-log/` (`window_mode single`, `placement bottom`, mandatory Core) |
| Config scopes | `global:logging` (`device` `settings.json`); `plugin:app-log` (`device` viewer prefs) |
| Retention & caps | `5_000` lines / `2 MiB` buffer; `7` days / `5` files per `(platform, vault_slug)` |
| Rate limits | `128/s` per plugin (Core); `12/s` Shell UI diagnostics (`64/s` isolated `trace` cap with coalesced warning); `10/s` unhandled UI errors |
| Companion docs | [STRAT-CONFIG](strat-config-spec.md), [STRAT-PLUGIN](strat-plugin-spec.md), [Core State & Events](strat-core-state-events-spec.md) |

## 1. Architecture and Ownership

- All logging logic (formatting, parsing, secret redaction, memory ring buffer, rate limiting, daily file writes, archive reads, retention pruning, secure deletion) lives strictly inside `stratomicon-core` behind `CoreApi`.
- Neither `stratomicon-app`, `stratomicon-server`, nor any plugin writes log files directly.
- Pure SHA-256 hashing and UTC calendar/timestamp formatting come from `std`-only `stratomicon-library`.

## 2. Configuration (`global:logging` in `device` `settings.json`)

Logging policy lives in `global:logging` inside `device` `settings.json` ([STRAT-CONFIG](strat-config-spec.md), never synced, editable even when UI plugins are disabled). Viewer preferences live in `plugin:app-log` (`config_section cfg-config`, `storage_bucket device`).

| Scope & Key | Type / Values | Default | Effect |
| :--- | :--- | :--- | :--- |
| `global:logging.enabled` | `bool` | `false` | Captures memory and daily log entries. Disabling clears memory, deletes local log files across all vaults for the platform, resets `global:logging.level` back to `info`, and hides `app-log` UI chrome. |
| `global:logging.level` | `trace` \| `debug` \| `info` \| `warn` \| `error` | `info` | Minimum recorded severity (`CRASH` always records for Core while enabled). UI capture offers `Info` (default, always saves `Info`+), `Debug`, and `Trace`; `Debug` and `Trace` are never recorded or emitted by the shell unless explicitly selected. |
| `global:logging.include_plugins` | `bool` | `true` | Controls acceptance of plugin-emitted entries (`PLUGIN:<plugin_id>`). |
| `plugin:app-log.timestamp_mode` | `utc` \| `local` \| `relative` | `utc` | Viewer timestamp display mode (`device` bucket). |
| `plugin:app-log.wrap_lines` | `bool` | `false` | Toggles line wrapping in the `app-log` console. |
| `plugin:app-log.confirm_clear` | `bool` | `false` | Prompts before executing `Clear log`. |

- **Zero-allocation fast path & `PerfTraceSpan`:** Lock-free `LogFilterGate` (`AtomicU8` packing enabled bit, severity bits, and `include_plugins` bit) short-circuits disabled, below-level, or filtered plugin calls with zero heap allocations. `PerfTraceSpan` (`trace.rs`) starts a monotonic `Instant` only when `LogFilterGate::allows_core(LogLevel::Trace)` is true (zero allocations and zero clock syscalls when `Trace` is disabled), formatting exact `duration_us` and fixed-precision `duration_ms` (`"0.00"`) via `format_duration_ms`. On the frontend, `startShellPerfSpan` (`frontend/shell/diagnostics.js`) returns a frozen `NOOP_PERF_SPAN` when `trace` capture is inactive and records `duration_ms` only when enabled.

## 3. Canonical Log Format and Session Metadata

Each daily log file starts with a four-line `@meta` header capturing non-sensitive runtime metadata:

```text
=== STRATOMICON DIAGNOSTIC LOG ===
@meta format=1 file=stratomicon_2026-12-26_linux_vault_a1b2c3.log app_version=0.10.0 platform=linux mode=local_vault session=a1b2c3d4
@meta vault=vault_a1b2c3 min_level=INFO include_plugins=true session_start=2026-12-26T20:00:00.000Z
==================================
```

- **Session markers:** Enabling logging emits `session.start` (`session`, `mode`, `resumed_entries`, `vault_open`, `vault_epoch`, `active_plugins`, optional `index_status`). Re-attaching an existing same-day file with prior entries emits `session.boundary` (`session`, `mode`, `resumed_entries`, `vault_slug`).
- **Pre-attach buffering:** Entries logged before `configure_directory` attaches an on-disk folder flush into the initialized daily file.

Structured event lines use fixed-width right-padded severity (`5` chars) and source (`>= 9` chars) tags:

```text
<ISO8601_UTC> [<LEVEL>] [<SOURCE>] <event>[ | [message="<message>"] [key=value ...]]
```

| Token | Values | Attribution Rule |
| :--- | :--- | :--- |
| `<LEVEL>` | `TRACE`, `DEBUG`, `INFO `, `WARN `, `ERROR`, `CRASH` | Padded to 5 chars inside `[...]`. External plugin `Crash` downgrades to `Error`. |
| Core `<SOURCE>` | `CORE`, `NOM`, `INDEX`, `SYNC`, `MCP`, `PLUGIN`, `TRANSPORT`, `UI` | Padded to 9 chars inside `[...]`. Reserved for host/core layers. |
| Plugin `<SOURCE>` | `PLUGIN:<plugin_id>` | Assigned strictly by `stratomicon-core` from the verified registered plugin ID (unspoofable). |

- **Pre-parsed wire ring:** `LogStore` retains pre-parsed `LogLineEntry` items (`seq`, `timestamp_utc`, `level`, `source_label`, `event`, `message`, `fields`, formatted `text`) in a `VecDeque`, avoiding disk re-parsing on incremental reads.

## 4. Plugin-Aware Logging, Telemetry, and Access Control

### 4.1 Emission and Bounds (All Active Plugins)

- Any active Core or External plugin can emit single or batched entries without an extra manifest permission via `CoreApi::plugin_log_event` and `CoreApi::plugin_log_batch` (`MAX_PLUGIN_LOG_BATCH_SIZE = 32`, emitting one `CoreEvent::LogsUpdated`).
- **UI plugins:** Call `context.log.{trace,debug,info,warn,error,event,batch,withContext}(...)` (proxied over `plugin-bridge/1` `log.event` / `log.batch` for External iframes). Arbitrary JSON scalar/array/object fields are bounded and coerced cleanly.
- **WASM guests:** May return an optional `"logs"` array (`<= 32` entries) in command JSON output; `CoreApi::commit_plugin_command` validates and records them under `PLUGIN:<plugin_id>`.
- **Per-entry & rate caps:** `MAX_LOG_EVENT_BYTES = 128`, `MAX_LOG_MESSAGE_BYTES = 1_024`, `MAX_LOG_FIELD_COUNT = 24`, `MAX_LOG_FIELD_VALUE_BYTES = 512`, `MAX_PLUGIN_LOG_EVENTS_PER_SECOND = 128` per UTC second across up to `128` plugin buckets.
- **Rate-limit coalescing:** On the first drop for a plugin in a UTC second, `LogStore` emits `[WARN ] [PLUGIN] plugin.log.rate_limited` and records per-plugin drop counts in `LogSnapshot`.

### 4.2 Crash and Unhandled Error Hooks

- **`stratomicon-app`:** Installs a non-deadlocking panic hook (`Weak<Mutex<CoreApi>>` + `try_lock`) recording sanitized `[CRASH] [CORE] app.panic` with basename file location.
- **`frontend/shell/host.js`:** Attaches rate-limited (`10/s`), reentrancy-guarded `error` and `unhandledrejection` listeners forwarding sanitized `ui.unhandled_error` and `ui.unhandled_rejection` under `[ERROR] [UI]`.

### 4.3 Core-Only Inspection, Telemetry, and Wire Errors

- **Core-only log API (`log:read` / `log:manage`):** `plugin_get_logs`, `plugin_get_logs_since`, `plugin_list_log_files`, `plugin_read_log_file` (canonical `.log` + symlink check), `plugin_{get,reset}_lock_telemetry`, `plugin_reveal_logs_directory` (Tauri IPC; HTTP `501`), and `plugin_clear_logs`.
- **Bridge diagnostics:** `shell.getBridgeDiagnosticsSnapshot()` (`log:read`) and `shell.clearBridgeDiagnostics()` (`log:manage`) expose metadata-only circular stats from `frontend/plugin-host/bridge_diagnostics.js` (never retaining RPC args, results, clipboard payloads, config values, or file bytes). Unauthorized callers get `null` / `false`.
- **External isolation:** External manifests declaring `log:read` or `log:manage` fail load with `PluginError::OriginMismatch`. Unauthorized runtime calls fail with `PluginError::PermissionDenied`. `logging:changed` is blocked from external emission, and `logs_updated` / `logs_cleared` never forward into external iframes.
- **Wire errors:** `invalid_log_level` (`400`), `invalid_log_subsystem` (`400`), `invalid_log_file_name` (`400`), `log_directory_not_configured` (`409`).

## 5. Secret Sanitization

Every event name, field key, field value, and message passes through single-pass `O(N)` sanitization (`stratomicon-core::logging::sanitize`) before entering memory or disk:

- Strips C0/C1 controls, ANSI/CSI escapes, and Unicode BiDi overrides; collapses CR/LF into single-line safe text to prevent log forging.
- Redacts `Authorization`, `Bearer`, and `Basic` credentials and embedded RFC 3986 URI credentials (`<scheme>://user:pass@host`).
- Redacts sensitive structured field keys (composite suffixes `_token`, `_secret`, `_password`, `_passwd`, `_api_key`, `_apikey`, `_private_key`, `_cookie`, `_credential`, `_credentials`, and auth/signing `_key`, while preserving safe flags such as `has_credentials` and `auth_enabled`).
- Redacts free-text `key=value`, `key: value`, quoted pairs (`password="secret"`, `token: 'abc'`), and JSON pairs (`"password": "secret"`). WASM guest keys sanitize before length truncation so padded names cannot bypass redaction.
- Redacts up to `MAX_REGISTERED_SECRETS = 64` runtime secrets registered via `CoreApi::register_log_secret`, preserving round-trip parsing between memory and daily log files.

## 6. Buffering, Daily Files, Retention, and Instrumentation

### 6.1 Memory Ring Buffer, Disk Persistence, and Retention

- **Buffer ceiling:** `MAX_LOG_LINES = 5_000`, `MAX_LOG_FILE_BYTES = 2 MiB`; overflow prunes oldest `20%` non-`CRASH` lines (evicting oldest `CRASH` only as hard anti-DoS cap).
- **Incremental queries:** `snapshot_since` binary-searches (`partition_point`) monotonic `seq` in `O(log N + delta)` with incremental `plugin_source_counts`.
- **Deferred off-lock & read-only queue (`DeferredLogQueue`):** Off-lock workers and read-only helpers (`ThumbnailRuntime`, `IndexService`, `FileStore`, `PluginService`, `HistoryStore`) enqueue structured core logs through `DeferredLogQueue` (`MAX_DEFERRED_LOG_ENTRIES = 2_048`) gated by `LogFilterGate`. On overflow, oldest records drop FIFO and drain emits one coalesced `[WARN ] [CORE] logging.deferred.dropped` entry (`capacity`, `dropped`). Draining into `LogStore` (on any subsequent `LogService` access, snapshot, or mutable sink) sets `has_unnotified_entries` so `EventLogSink` emits a coalesced `CoreEvent::LogsUpdated` wakeup.
- **Snapshot telemetry:** Exposes `buffer_bytes`, `max_file_bytes`, `max_lines`, `pruned_count`, `crash_count`, `latest_seq`, `dropped_rate_limited_count`, `rate_limited_plugins`, `disk_write_errors`, `last_write_error`, `metadata.{runtime_mode,session_id}`. `LogsUpdated` sends `{ revision, total_entries, warning_count, error_count, crash_count }`.
- **Daily files:** Outside vault (`<LOCAL_APP_DATA>/logs/`), named `stratomicon_<YYYY-MM-DD>_<platform>_<vault_slug>.log` (6-char SHA-256 suffix; `app` when closed). `Trace` and `Debug` batch up to `8` lines or `1s` (`MAX_UNFLUSHED_DEBUG_AGE`), flushing immediately on `Info`+, plugin batches, snapshots, retained file list/read/reveal, rollovers, clears, and `Drop`. Appends and pending flushes verify active regular-file identity (`symlink_metadata` + Unix `(dev, ino)` and non-empty checks) and reopen cleanly with restored `@meta` headers if externally deleted, truncated, or atomically replaced, while refusing symlinks and non-regular files. Full rewrites use `write_bytes_atomically`.
- **Retention & deletion:** Auto-prunes files older than `MAX_RETAINED_LOG_DAYS = 7` days and keeps at most `MAX_RETAINED_LOG_FILES = 5` files per `(platform, vault_slug)`. `Clear log` deletes the active stream's files immediately; disabling `global:logging.enabled` deletes all platform log files across vaults.

### 6.2 Cross-Layer Domain Instrumentation

| Layer | Representative Event Prefixes & Coverage |
| :--- | :--- |
| `core` & `protocol` | `mutation.*`, `index.{stage4_update_failed,rebuild*,repair*,sync_deferred}`, `entity.*`, `vault_file.*`, `reconcile.*`, `vault.*`, `settings.*`, `plugins.*`, `plugin.{permission.denied,command.*,secrets.*}`, `history.*`, `thumbnail.*`, `sync.*`, `logging.deferred.dropped`, `runtime.memory.trimmed`, `transport.bridge.slow_lock`, plus zero-alloc `PerfTraceSpan` (`duration_ms`/`duration_us`) spans across core services and `CoreBridge`. |
| `server` | `server.http.{host_denied,origin_denied,auth_denied,server_error,request}`, `server.media_stream.{read_failed,truncated_eof}`, `server.sse.{limit_exceeded,lagged}`, `mcp.{request,request.rejected,tool.*}` (`PerfTraceSpan` `duration_ms`/`duration_us` when `Trace` is enabled). |
| `app` | `protocol.request{,.failed}` (no tokens/OS paths), `media_stream.{started,request,request_failed,read_failed,truncated_eof}`, `ipc.task_panicked`, `system_fs.permission_denied`, `server.{started,stopped}`, `app.shutdown`, `vault_watcher` + IPC `PerfTraceSpan` timing spans, startup checks (`plugin.core_whitelist.rejected`, `plugin.dev.load_failed`, `settings.init_failed`). |
| Frontend & plugins | `transport.{sse,tauri}.*` (`TRANSPORT`), `logShellDiagnostic` (`12/s` + backoff, `UI`), `logShellDiagnosticLazy` (`64/s` isolated `trace` cap, zero-RPC/zero-alloc when inactive: `shell.window.focus_changed`, `shell.window.dom_focus`, `shell.trace.rate_limited`), `startShellPerfSpan` (`duration_ms` trace spans), `shell.window.focus_oscillation_damped` (including compact `pointer_info` telemetry on hover triggers without leaking titles or paths), `plugin_sandbox.security_denied`, and all Core plugins via `context.log` (`PLUGIN:<id>`, including `duration_ms` trace timings and `app-media` container/codec/image debug telemetry without paths, filenames, URLs, or container user metadata tags). |

## 7. Core `app-log` Viewer Plugin (Single-Window)

`plugins/core/app-log/` is a mandatory pure JS/CSS Core plugin (`required true`, `log:read`, `log:manage`, `settings:read`, `settings:write`, `clipboard:write`, `global_read_domains global logging`, `global_write_domains logging`, `storage_bucket device`, zero WASM).

| Surface | Behavior |
| :--- | :--- |
| Settings & Top Bar pill | `slot-diagnostics-settings` edits `global:logging` + `plugin:app-log` and reveals folder; `slot-log-alerts` shows error/crash count (hidden when disabled/zero), hydrates on mount, focuses `app-log` filtered to `error`. |
| Commands & window | Commands `app-log:{open,insert-marker,copy-report}`. Single window `slot-log-viewer` (`placement bottom`, `mobileLabel "Logs"`, `order 90`) switches `Logs` \| `Bridge inspector`; exports `{ dispose, trimMemory }`; closes when `logging.enabled` becomes `false`. |
| `Logs` console & toolbar | Virtualized (`>= 80` lines, `24px` stride), auto-follow, syntax cells, `diagnostic.marker` highlights, tabular duration pills (`<50ms` normal, `50-199ms` warn, `>=200ms` danger), and live metadata slow/max perf stats (`Slow >=50ms: <count> \| Max: <duration>`). Virtualized multi-line selection (`Click`, `Shift+Click`, `Ctrl/Cmd+Click`, `Ctrl/Cmd+A`, `Shift+ArrowUp/Down`, `Esc` clear) with floating selection bar (`Copy text`, `Copy JSONL`, `Select all visible`, `Clear`) plus keyboard shortcuts (`Ctrl/Cmd+C` plain text, `Ctrl/Cmd+Shift+C` JSONL, `Ctrl+F`, `ArrowUp`/`Down`, `End`, `P`/`F`/`Space` pause/resume with saturation-safe `Paused (+N)` unseen counter tracking monotonic `latestSeq` deltas, `M` marker). Quick filter pills (`All`, `Warn+`, `Error+`, `Perf`, `Slow >=50ms` via `min_ms:50`), toolbar `Wrap` toggle, live/paused/archive pill, capture level select (`Trace`/`Debug`/`Info`), `Mark`, retained archive select, Prev/Next error, Refresh, `Copy selected` / `Copy visible`, `Export` (`.log`/`.json`/Export visible `.jsonl`/report/Markdown), Open folder, Clear. |
| `Bridge inspector` | `log_bridge_inspector_view.js`: per-plugin cards (`DEV` badge, iframes, `req/s` vs `120/s`, `context.state` vs `64 KiB`, `blob:` handles via `host:diagnostics-probe`, targets, denials) + filterable live `plugin-bridge/1` RPC/denial stream (`Refresh`, `Clear`). |
| Drawers | **Left (`Filter`):** capture-gated min level (`Trace`/`Debug` shown in live mode only when captured, plus `Info`/`Warn`/`Error`/`Crash`; archives expose levels present in the file), time window, structured search (`event:`, `source:`, `level:`, `field:k=v`, `min_ms:`, `-exclude`, `Aa`), source pills. **Bottom (`Event detail`):** metadata chips, copyable KV grid, raw `<pre>`, quick filters. **Right (`Diagnostics`):** buffer/prune/write-error stats, Bridge summary, clickable source/event breakdowns, SQLite health (`Rebuild`), `CoreBridge` lock latency (`Reset`). |

## 8. Mandatory Logging Standard for New Features

Every new feature, refactor, or fix across Rust crates (`core`, `protocol`, `server`, `app`), frontend layers, and Core plugins MUST follow:

1. **Event Coverage:** Log operational errors, security/permission denials, corruption/recovery fallbacks, retry/degradation paths, and lifecycle transitions using dotted names (`<subsystem>.<domain>.<outcome>`). Never silently swallow `Err(...)` or rejected promises.
2. **Zero-Alloc Fast Path & Rate Limits:** Gate Rust `trace`/`debug`/high-volume logs behind lazy `LogFilterGate` closures; route Shell logs via `logShellDiagnostic` (`12/s` + backoff) or `logShellDiagnosticLazy` (`64/s` isolated `trace` cap, zero-RPC when inactive) and plugin logs via `context.log` (`128/s`).
3. **Secret & Privacy Hygiene:** Never log passwords, Bearer tokens, `Authorization`, `/system-file/<token>` or `/thumb/system/<token>`, raw OS paths, secrets, or private `.nom` prose. Prefer safe metadata (`error_code`, `status`, `count`, `duration_ms`, `plugin_id`).
4. **Tag Ownership:** Use only the 8 Core tags (`CORE`, `NOM`, `INDEX`, `SYNC`, `MCP`, `PLUGIN`, `TRANSPORT`, `UI`) in host code and `context.log` (`PLUGIN:<id>`) in plugins; never use `println!`, `eprintln!`, `dbg!`, or `console.{log,info}` in production paths.
