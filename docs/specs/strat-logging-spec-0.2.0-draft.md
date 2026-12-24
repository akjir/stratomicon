# Stratomicon Diagnostic Logging Specification (Working Draft)

**Version:** 0.2.0-draft
**Status:** Working Draft (extends [Diagnostic Logging 0.1.0](strat-logging-spec-0.1.0.md))
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This document defines Stratomicon's unified core and plugin diagnostic logging architecture, secret sanitization, bounded memory buffering and per-plugin rate limiting, daily local file persistence, plugin attribution rules, and the mandatory Core `app-log` viewer plugin.

## 1. Architecture and Ownership

All logging logic, formatting, secret sanitization, bounded memory buffering, per-plugin rate limiting, daily file persistence, retention pruning, and secure deletion reside strictly inside `stratomicon-core` (`crates/stratomicon-core/src/logging/{mod.rs,types.rs,sanitize.rs,store.rs,files.rs}`) behind `CoreApi`. Neither `stratomicon-app`, `stratomicon-server`, nor any plugin writes log files directly.

Core cryptographic hashing (SHA-256) and UTC calendar/timestamp formatting are provided by the zero-dependency `std`-only leaf crate `stratomicon-library`.

## 2. Configuration (`config.nom`)

Logging settings live in the Core `logging` scope block of `device` `config.nom` ([STRAT-CONFIG 0.9.0-draft](strat-config-spec-0.9.0-draft.md), so they remain directly editable in `config.nom` even when UI plugins are disabled). When the mandatory `app-log` Core plugin is loaded, it exposes these options in the Settings modal under **Diagnostics**:

- `enabled` (`bool`, default `false`): Controls whether structured diagnostic entries are captured in memory and appended to daily local log files. Disabling logging clears the in-memory buffer, deletes stored local log files for the stream, and hides the `app-log` bottom Ribbon icon.
- `level` (`BareWord` enum: `debug` | `info` | `warn` | `error`, default `info`): Minimum recorded severity (`[CRASH]` entries are always recorded for Core subsystems while logging is enabled).
- `include_plugins` (`bool`, default `true`): Controls whether plugin-emitted diagnostic events (`PLUGIN:<plugin_id>`) are accepted into the unified log stream.

When `logging.enabled` is `false` or a Core log call falls below `logging.level`, the lock-free `LogFilterGate` short-circuits immediately with zero heap allocations.

## 3. Canonical Log Format and Session Metadata

Each log file begins with a four-line bannered `@meta` header block capturing non-sensitive runtime context:

```text
=== STRATOMICON DIAGNOSTIC LOG ===
@meta format=1 file=stratomicon_2026-12-21_linux_vault.log app_version=0.1.0 platform=linux
@meta vault=vault min_level=INFO include_plugins=true session_start=2026-12-21T20:00:00.000Z
==================================
```

Structured event lines follow a single-line plain-text format with fixed-width right-padded severity (`5` chars) and source (`>= 9` chars) tags:

```text
<ISO8601_UTC> [<LEVEL>] [<SOURCE>] <event>[ | [message="<message>"] [key=value ...]]
```

- **Severity tokens:** `DEBUG`, `INFO `, `WARN `, `ERROR`, `CRASH` (serialized inside `[...]` padded to 5 characters).
- **Core subsystem tags:** `CORE`, `NOM`, `INDEX`, `SYNC`, `MCP`, `PLUGIN`, `TRANSPORT`, `UI` (padded to 9 characters inside `[...]`).
- **Plugin source tags:** `PLUGIN:<plugin_id>`, assigned strictly by `stratomicon-core` from the verified registered plugin identifier. Plugins cannot spoof Core subsystem tags or other plugin IDs.

## 4. Plugin-Aware Logging and Access Control

- **Emission (all active plugins):** Any active Core or External plugin can emit structured log entries without declaring an extra manifest permission via `CoreApi::plugin_log_event`:
  - UI plugins call `context.log.debug/info/warn/error/event(...)` (routed through `transport.pluginLogEvent(plugin.id, ...)`).
  - Sandboxed WASM plugins may return an optional `"logs"` array (up to `32` entries per invocation) in their command JSON response, which `CoreApi::commit_plugin_command` validates and records under `PLUGIN:<plugin_id>`.
  - Plugin emission is bounded by per-entry length (`MAX_LOG_EVENT_BYTES = 128`, `MAX_LOG_MESSAGE_BYTES = 1_024`, `MAX_LOG_FIELD_COUNT = 24`, `MAX_LOG_FIELD_VALUE_BYTES = 512`), per-plugin rate limits (`MAX_PLUGIN_LOG_EVENTS_PER_SECOND = 128` per UTC second across up to `128` tracked plugin buckets), and passes through the same secret sanitizer as Core entries.
  - External plugins emitting `LogLevel::Crash` are downgraded to `LogLevel::Error` so untrusted plugins cannot forge Core crash records.
- **Reading and clearing (Core-only):** Reading full diagnostic logs (`log:read`) and clearing logs (`log:manage`) are restricted exclusively to verified Core plugins (validated by `stratomicon-app`'s compile-time SHA-256 whitelist) and the host shell. External plugins declaring `log:read` or `log:manage` are rejected at load time (`PluginError::OriginMismatch`), and unauthorized runtime calls fail with `PluginError::PermissionDenied`. Invalid severity or subsystem tokens return typed `CoreError::InvalidLogLevel` (`invalid_log_level`) and `CoreError::InvalidLogSubsystem` (`invalid_log_subsystem`) errors consistently across Tauri IPC and HTTP.

## 5. Secret Sanitization

Every event name, field key, field value, and message passes through a single-pass `O(N)` sanitizer (`stratomicon-core::logging::sanitize`) before entering memory or disk:

- Strips C0/C1 control characters, ANSI/CSI escape sequences, and BiDi overrides, collapsing CR/LF into single-line safe text to prevent log forging.
- Redacts `Authorization`, `Bearer`, and `Basic` header credentials.
- Redacts embedded URL credentials across any RFC 3986 URI scheme (`<scheme>://user:pass@host`).
- Redacts sensitive structured field keys and free-text `key=value`, `key: value`, quoted (`password="secret"`, `token: 'abc'`), and JSON (`"password": "secret"`) pairs for `api_key`, `apikey`, `authorization`, `cookie`, `credential`, `credentials`, `passwd`, `password`, `private_key`, `secret`, and `token`.
- Redacts up to `MAX_REGISTERED_SECRETS = 64` explicit runtime secrets registered via `CoreApi::register_log_secret`.

## 6. Buffering, Daily Files, and Retention

- **Memory buffer:** Bounded at `MAX_LOG_LINES = 5_000` lines and `MAX_LOG_FILE_BYTES = 2 MiB`. Exceeding either cap prunes the oldest `20%` of non-header, non-`[CRASH]` entries while preserving `@meta` headers and `[CRASH]` records; if non-`[CRASH]` pruning cannot bring the buffer back within caps, oldest `[CRASH]` lines are evicted as a hard anti-DoS ceiling so memory and disk files never grow unbounded.
- **Daily log files:** Stored outside the synced vault (default `<config_dir>/logs/`) using filenames `stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`. Full-file rewrites use atomic temp-file replacement (`crate::fs_util::write_bytes_atomically`).
- **Retention pruning:** Automatically prunes dated local log files older than `MAX_RETAINED_LOG_DAYS = 7` days and retains at most `MAX_RETAINED_LOG_FILES = 5` files per `(platform, vault)` stream (including today's file when already present on disk).
- **Explicit deletion:** Clearing logs (`Clear log` in `app-log`) or setting `logging.enabled = false` deletes stored local log files for the active stream immediately.

## 7. Core `app-log` Viewer Plugin (Single-Window)

`plugins/core/app-log/` is a mandatory pure vanilla JS/CSS first-party Core plugin (`origin core`, `required true`, `permissions config:read config:write log:read log:manage`, zero WASM) that cannot be disabled by user plugin toggles and interacts strictly through public Tile App Shell abstractions:

- Declares `ui_slot slot-diagnostics-settings { id diagnostics-settings; region settings; title "Diagnostics"; order 10 }` and registers the **Diagnostics** settings page via `shell.registerSettingsSection`, updating `logging` strictly through capability-gated `context.config.setOption(..., { kind: "module", name: "logging" })` (`CoreApi::plugin_set_config_option`). Without `app-log`, no Diagnostics or logging controls appear in Settings.
- Declares `ui_slot slot-log-viewer { id log-viewer; region window; title "Diagnostic logs"; icon logs; window_mode single; placement bottom; order 90 }` (`placement bottom` is Core-only) and registers a single-window Tile Window Type via `shell.registerWindowType(...)` whose bottom Ribbon launcher appears directly above the Vault switcher only while `logging.enabled` is true.
- Because `window_mode` is `single`, clicking the bottom Ribbon icon spawns at most one Diagnostic logs window across all workspaces (`1..9`); clicking again focuses the existing window (switching workspaces if needed) without creating duplicates.
- Inside its `WindowShell`, `app-log` mounts the virtualized diagnostic console (`>= 80` lines -> `24px` stride spacer window, clamping-safe auto-follow) in the central surface, registers an opt-in **Left drawer** (`Filter`: minimum level, Core subsystem pills, dynamic plugin pills, free-text search, session metadata, Refresh, Copy filtered, Copy all, Scroll to bottom, Clear log) and an opt-in **Bottom drawer** (`Event detail`: structured inspection of the selected log line) via `windowContext.windowShell.registerDrawerView(...)`, guarded by `windowContext.signal` and monotonic `snapshotRequestGeneration`.
- Switching `logging.enabled` back to `false` hides the bottom Ribbon icon and closes any open `app-log` window cleanly.
