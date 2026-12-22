# Stratomicon Diagnostic Logging Specification

**Version:** 0.1.0
**Status:** Pre-1.0 Baseline
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This document defines Stratomicon's unified core and plugin diagnostic logging architecture, secret sanitization, daily local file persistence, plugin attribution rules, and the Core `app-log` viewer plugin.

## 1. Architecture and Ownership

All logging logic, formatting, secret sanitization, bounded memory buffering, daily file persistence, retention pruning, and secure deletion reside strictly inside `stratomicon-core` (`logging.rs` and `logging_store.rs`) behind `CoreApi`. Neither `stratomicon-app`, `stratomicon-server`, nor any plugin writes log files directly.

Core cryptographic hashing (SHA-256) and UTC calendar formatting are provided by the zero-dependency `std`-only leaf crate `stratomicon-library`.

## 2. Configuration (`config.nom`)

Logging settings are a Core configuration section persisted in `config.nom` under `section "logging"` (so they remain directly editable in `config.nom` even when UI plugins are disabled). When the `app-log` Core plugin is loaded, it exposes these options in the Settings modal under **Diagnostics**:

- `enabled` (`bool`, default `false`): Controls whether structured diagnostic entries are captured in memory and appended to daily local log files. Disabling logging clears the in-memory buffer, deletes stored local log files for the stream, and hides the `app-log` Ribbon icon.
- `level` (`string`, default `"info"`): Minimum recorded severity (`"debug"`, `"info"`, `"warn"`, `"error"`). `[CRASH]` entries are always recorded while logging is enabled.
- `include_plugins` (`bool`, default `true`): Controls whether plugin-emitted diagnostic events (`PLUGIN:<plugin_id>`) are accepted into the unified log stream.

## 3. Canonical Log Format and Session Metadata

Each log file begins with a compact `@meta` header block capturing non-sensitive runtime context:

```text
@meta app_version=0.1.0 platform=linux vault=vault level=info include_plugins=true
@meta session_start_utc=2026-11-28T20:00:00.000Z
```

Structured event lines follow a single-line plain-text format:

```text
<ISO8601_UTC> [<LEVEL>] [<SOURCE>] <event> [key=value ...] [| <message>]
```

- **Severity tokens:** `DEBUG`, `INFO`, `WARN`, `ERROR`, `CRASH`.
- **Core subsystem tags:** `CORE`, `NOM`, `INDEX`, `SYNC`, `MCP`, `PLUGIN`, `TRANSPORT`, `UI`.
- **Plugin source tags:** `PLUGIN:<plugin_id>`, assigned strictly by `stratomicon-core` from the verified registered plugin identifier. Plugins cannot spoof Core subsystem tags or other plugin IDs.

## 4. Plugin-Aware Logging and Access Control

- **Emission (all registered plugins):** Any loaded Core or External plugin can emit structured log entries without declaring an extra manifest permission:
  - UI plugins call `context.log.debug/info/warn/error/event(...)` (routed through `transport.pluginLogEvent(plugin.id, ...)`).
  - Sandboxed WASM plugins may return an optional `"logs"` array in their command JSON response, which `CoreApi::invoke_plugin_command` validates and records under `PLUGIN:<plugin_id>`.
  - Plugin emission is bounded by per-entry length, field count, and per-plugin rate limits, and passes through the same secret sanitizer as Core entries.
- **Reading and clearing (Core-only):** Reading full diagnostic logs (`log:read`) and clearing logs (`log:manage`) are restricted exclusively to verified Core plugins (validated by `stratomicon-app`'s compile-time SHA-256 whitelist) and the host shell. External plugins declaring `log:read` or `log:manage` are rejected at load time (`PluginError::OriginMismatch`), and unauthorized runtime calls fail with `PluginError::PermissionDenied`. Invalid severity or subsystem tokens return typed `CoreError::InvalidLogLevel` (`invalid_log_level`) and `CoreError::InvalidLogSubsystem` (`invalid_log_subsystem`) errors consistently across Tauri IPC and HTTP.

## 5. Secret Sanitization

Every event name, field key, field value, and message passes through a single-pass `O(N)` sanitizer (`stratomicon-core::logging::sanitize_log_text`) before entering memory or disk:

- Strips control characters and collapses CR/LF into single-line safe text to prevent log forging.
- Redacts `Authorization`, `Bearer`, and `Basic` header credentials.
- Redacts embedded URL credentials (`scheme://user:pass@host`).
- Redacts sensitive `key=value` or `key: value` pairs (`password`, `passwd`, `secret`, `token`, `api_key`, `apikey`, `credential`, `authorization`, `cookie`, `private_key`).
- Redacts any explicit runtime secrets registered via `CoreApi::register_log_secret`.

## 6. Buffering, Daily Files, and Retention

- **Memory buffer:** Bounded at `5,000` lines and `2 MiB`. Exceeding either cap prunes the oldest `20%` of non-header entries while preserving `@meta` headers and `[CRASH]` records.
- **Daily log files:** Stored outside the synced vault (default `<config_dir>/logs/`) using filenames `stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`.
- **Retention pruning:** Automatically prunes local log files older than `7` days and retains at most `5` files per directory.
- **Explicit deletion:** Clearing logs (`Clear log` in `app-log`) or setting `logging.enabled = false` deletes stored local log files immediately.

## 7. Core `app-log` Viewer Plugin and Bottom Ribbon Slot

`plugins/core/app-log/` is a mandatory pure vanilla JS/CSS first-party Core plugin (`origin "core"`, `required true`, `permissions "config:read" "config:write" "log:read" "log:manage"`, zero WASM) that cannot be disabled by user plugin toggles:

- Declares `ui_slot "diagnostics-settings"` with `region "settings"` and registers the **Diagnostics** settings page via `shell.registerSettingsSection`, updating `section "logging"` strictly through capability-gated `context.config.setOption(..., { kind: "module", name: "logging" })` (`CoreApi::plugin_set_config_option`). Without `app-log`, no Diagnostics or logging controls appear in Settings.
- Declares `ui_slot "log-ribbon"` with `region "ribbon_bottom"` (Core-only) and mounts its Ribbon button directly above the Vault switcher only while `logging.enabled` is true.
- Declares `ui_slot "log-viewer"` with `region "viewport"` (`tabs false`) rendering the diagnostic console with session metadata, live entry/warning/error stats, minimum level filter, Core subsystem pills, dynamic plugin pills, free-text search, Refresh, Copy filtered, Copy all, Scroll to bottom (auto-follow), and Clear log. Because `app-log` contributes no side-panel views, both side panels hide and their toggle buttons disable while the log console is active without modifying persisted open/closed panel state.
- Switching `logging.enabled` back to `false` removes the bottom Ribbon icon and returns the central Viewport to the default workspace view.
