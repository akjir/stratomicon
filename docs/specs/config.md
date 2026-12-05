# Stratomicon `config.nom` Specification (Draft v0.1)

This document specifies Stratomicon's plain-text `config.nom` configuration system, per-module and per-plugin scoping, capability-gated plugin access through `CoreApi`, and desktop-only embedded server lifecycle options.

## 1. Format and Grammar

`config.nom` uses the same single-pass `O(N)` quote-aware and comment-aware brace-block syntax (newline-terminated statements without semicolons) as `.nom` documents and `plugin.nom` manifests:

```nom
# Stratomicon configuration (config.nom)

config {
    section "app" {
        option "left_panel_open" true
        option "right_panel_open" true
        option "window_frame" "custom"
    }

    section "global" {
        option "language" "en"
        option "theme" "dark"
    }

    section "core" {
        option "seed_starter_vault" true
    }

    section "editor" {
        option "auto_format" true
        option "auto_indent" true
        option "tab_width" 4
    }

    section "file_handling" {
        option "pdf" "plugin:pdf"
        option "zip" "external"
    }

    section "logging" {
        option "enabled" false
        option "include_plugins" true
        option "level" "info"
    }

    section "plugins" {
        option "allow_external" false
        option_list "approved_external_wasm"
        option_list "disabled"
        option "wasm_enabled" true
    }

    section "server" {
        option "allow_remote_vault_switch" false
        option "auto_start" false
        option "bind_address" "127.0.0.1:3847"
        option "mcp_enabled" true
    }

    plugin "pdf" {
        option "default_zoom" 100
        option_list "recent_tags" "core" "guide"
    }
}
```

### Rules

- Every option MUST belong to an explicit namespace:
  - `section "<module>" { ... }` for application or core modules (`app`, `core`, `editor`, `file_handling`, `global`, `logging`, `plugins`, `server`, `sync`, `vaults`, ...).
  - `plugin "<plugin_id>" { ... }` for plugin-owned options.
- Top-level unscoped `option` directives are rejected.
- Scope names and option keys use Stratomicon lowercase ASCII identifiers (`1..=64` bytes matching `[a-z0-9][a-z0-9_-]*`).
- Supported value types:
  - Boolean: `option "<key>" true` / `option "<key>" false`
  - Signed 64-bit integer: `option "<key>" 100`
  - Quoted UTF-8 string: `option "<key>" "value"` (escapes `\\`, `\"`, `\n`, `\r`, `\t`)
  - String list: `option_list "<key>" "a" "b"` (supports 0, 1, or N elements cleanly; multi-string `option "<key>" "a" "b"` is also accepted)
- Bounds:
  - `MAX_CONFIG_FILE_BYTES`: `262,144` bytes (256 KiB)
  - `MAX_CONFIG_SCOPES`: `128`
  - `MAX_CONFIG_OPTIONS_PER_SCOPE`: `128`
  - `MAX_CONFIG_STRING_BYTES`: `4,096` bytes
  - `MAX_CONFIG_LIST_ITEMS`: `64`
- Secrets (such as `STRATOMICON_API_TOKEN` or WebDAV credentials) MUST NOT be stored in `config.nom`.

## 2. File Locations and Precedence

- **Desktop/Mobile App (`stratomicon-app`):** Loads `<app_local_data_dir>/config.nom` (override via `STRATOMICON_CONFIG_PATH`).
- **Standalone Server (`stratomicon-server`):** Loads `--config <PATH>` (or `STRATOMICON_CONFIG_PATH`), or falls back automatically to `<vault>/.stratomicon/config.nom` when opening a vault.
- **Precedence:** CLI flags > Environment variables > `config.nom` > Built-in defaults.

## 3. Plugin Access Model (Capability-Gated via `CoreApi`)

Plugins never access `config.nom` directly on disk. All reads and writes go strictly through `stratomicon-core`'s `CoreApi` (exposed to UI Web Components via `pluginContext.config` -> `transport.js` and to sandboxed WASM guests via host payload injection and validated `configMutations`):

- **`config:read` (`PluginPermission::ConfigRead`):** Permits reading options from any module scope (`global`, `core`, `server`, ...) or plugin scope via `CoreApi::plugin_get_config_option` / `CoreApi::plugin_get_config_section`. When declared on a WASM plugin, `CoreApi::invoke_plugin_command` injects a read-only `"config"` snapshot into the guest payload.
- **`config:write` (`PluginPermission::ConfigWrite`):** Permits setting or removing options strictly within the plugin's own `plugin "<plugin_id>"` scope via `CoreApi::plugin_set_config_option` / `CoreApi::plugin_remove_config_option` (or guest-emitted `"configMutations"`). Verified bundled Core plugins that own a dedicated Core module settings page may additionally mutate only their explicitly owned module section through the same `CoreApi` mediation (`app-base` -> `section "editor"`, `app-log` -> `section "logging"`, which also synchronizes the live logger immediately). Attempts by any plugin to write to `global`, `core`, `app`, `file_handling`, `plugins`, `server`, `vaults`, an unowned module section, or another plugin's scope fail with `CoreError::ConfigScopeForbidden` (and are rejected proactively by `frontend/plugin_sandbox.js`).

## 4. Built-In App, Server Options, and Platform Support

- `section "app"` options:
  - `left_panel_open` (`bool`, default `true`): Restores whether the Left panel starts open or collapsed. Panel drag widths are session-only and are not persisted to `config.nom`.
  - `right_panel_open` (`bool`, default `true`): Restores whether the Right panel starts open or collapsed. Panel drag widths are session-only and are not persisted to `config.nom`.
  - `window_frame` (`string`, default `"custom"`): Selects desktop window chrome mode (`"custom"` for Obsidian-aligned frameless Titlebar with OS drag and pinned window controls, or `"native"` for OS window decorations; ignored on Android and browser mode).
  - Region 7 (`bottom_panel`) has no shell toggle button and no global `section "app"` option; plugins that persist bottom-panel visibility store it inside their own `plugin "<id>"` section (see [`docs/specs/ui-framework.md`](ui-framework.md)).
- `section "editor"` options (managed in Settings -> **Editor** via `app-base` and honored directly by `stratomicon-core` document/raw `.nom` persistence):
  - `auto_format` (`bool`, default `true`): When `true`, saving valid `.nom` source in Raw Edit mode formats and indents the file using `tab_width` spaces while preserving `#` comments and quoted string contents. When `false`, saving valid raw `.nom` writes the submitted raw text verbatim. Invalid raw `.nom` saves always write exact raw bytes.
  - `auto_indent` (`bool`, default `true`): Enables brace-aware `Enter` indentation (`{` opens an indented line and `{|}` expands onto three aligned lines) and automatic outdent when typing `}` on a whitespace-only indented line in Raw Edit mode.
  - `tab_width` (`i64`, range `1..=8`, default `4`): Number of spaces inserted by `Tab`, removed by `Shift+Tab`, used by `.nom` auto-formatting, and applied to `.raw-editor-frame` via `--raw-tab-size`. Out-of-range values clamp to `1..=8` (values below `1` fall back to `4`).
- `section "file_handling"` options (local-only per-extension file open preferences managed via `CoreApi::list_file_handlers` and `CoreApi::set_file_handler`; separate from vault-synced data and from `stratomicon-plugin` sync rules `ResolvedSyncRules`):
  - `<extension_key>` (`string`, optional): Lowercase extension key without leading dot (for example `"pdf"`, `"zip"`, `"png"`) for known non-`.nom` extensions only (the built-in known extension table union extensions declared by active registered plugins). Native `.nom` files, unknown arbitrary extensions, and extensionless files are rejected with `unsupported_file_handler_extension`.
  - Allowed persisted values:
    - `"external"`: Always route matching files to `OpenedVaultFile::ExternalOpen` for OS default application launch, even if an active plugin handles that extension.
    - `"none"`: Bypass plugin dispatch and open the file with the built-in fallback (`RawText` or `BinaryUnsupported`).
    - `"plugin:<plugin_id>"`: Route matching files to that explicitly selected active plugin (falls back to default routing if the plugin is later disabled or uninstalled).
  - Removing an option (setting `"auto"` or `""` via `CoreApi::set_file_handler`) restores automatic default routing: the highest-precedence active plugin declaring a handler for the extension is selected automatically (`effective_handler = "plugin:<plugin_id>"`), or `"none"` when no plugin handles it.
  - Not exposed as an MCP mutation tool and blocked from untrusted `transport.call(...)`.
- `section "global"` options:
  - `language` (`string`, default `"en"`): Selected UI language identifier displayed in Manage vaults (placeholder for future localization).
  - `theme` (`string`, default `"dark"`): Active shell color theme (`"dark"` or `"light"`).
- `section "vaults"` options (managed automatically by `CoreApi` vault lifecycle calls):
  - `active_id` (`string`, optional): Stable vault identifier (`vlt-<hex>`) of the most recently active vault reopened automatically on desktop launch when still present on disk.
  - `vault_ids` (`string_list`, up to `64` entries): Ordered list of registered vault identifiers.
  - `<vault_id>` (`string`): Normalized full directory path for each registered vault identifier (updated in place on rename and move while preserving the stable vault ID).
- `section "logging"` options (see [`docs/specs/logging.md`](logging.md)):
  - `enabled` (`bool`, default `false`): Enables structured diagnostic logging in memory and to daily local log files, and reveals the `app-log` Ribbon icon above the Vault switcher. Disabling clears the in-memory log buffer and deletes stored local log files.
  - `include_plugins` (`bool`, default `true`): Captures rate-limited, secret-sanitized diagnostic entries emitted by Core and External plugins under `PLUGIN:<plugin_id>` tags.
  - `level` (`string`, default `"info"`): Minimum severity recorded (`"debug"`, `"info"`, `"warn"`, `"error"`). `[CRASH]` entries are always recorded when logging is enabled.
- `section "plugins"` options (managed via `CoreApi` and persisted automatically across restarts):
  - `allow_external` (`bool`, default `false`): Allows plugins discovered under `<vault>/.stratomicon/plugins/` to activate. When `false`, external plugins remain listed in `disabled_by_external_policy` state and cannot execute or serve assets.
  - `approved_external_wasm` (`string_list`, default empty): External plugin IDs explicitly approved by the user to execute sandboxed WASM modules.
  - `disabled` (`string_list`, default empty): Non-required plugin IDs (Core or External, such as `pdf`) explicitly disabled by the user. Required Core plugins (`app-base`, `app-log`) ignore disable entries and reject disable mutations with `required_plugin_cannot_be_disabled`.
  - `wasm_enabled` (`bool`, default `true`): Global toggle permitting sandboxed WASM execution. When `false`, plugins declaring `wasm { mode "optional" }` stay active in graceful-degradation mode (`active_without_wasm`), while plugins declaring `wasm { mode "required" }` disable automatically (`disabled_by_wasm`).
- `section "server"` options:
  - `allow_remote_vault_switch` (`bool`, default `false`): Permits HTTP API and MCP callers to open, switch, create, move, rename, or close vaults while the embedded desktop app is running (otherwise blocked with `409 Conflict` / `vault_switch_locked_by_app`; always allowed in standalone headless mode). See [`docs/specs/core-state-events.md`](core-state-events.md).
  - `auto_start` (`bool`, default `false`): Automatically starts the embedded HTTP/MCP server when the desktop app launches.
  - `bind_address` (`string`, default `"127.0.0.1:3847"`): Loopback socket address for the HTTP/MCP listener.
  - `mcp_enabled` (`bool`, default `true`): Controls whether `/mcp` Streamable HTTP endpoints are active.
- **Desktop (Windows and Linux):** `stratomicon-app` embeds `stratomicon-server` sharing `AppState`'s live `Arc<Mutex<CoreApi>>`, supporting automatic startup (`server.auto_start`) and manual Start/Stop controls in the UI and IPC.
- **Mobile (Android):** `stratomicon-server` is excluded at compile time via `cfg(not(target_os = "android"))`. Status reports `mode: "unavailable", state: "unavailable"`, UI hides server controls, and start/stop commands return `server_unavailable_on_mobile`.
- **Standalone:** `stratomicon-server` continues to run independently via CLI (`--bind`, `--config`, `--vault`, `--stdio`).
