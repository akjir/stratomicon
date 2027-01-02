# Stratomicon Plugin Capabilities and Delivery Guide

**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This guide maps every capability available to Stratomicon plugins and shows how the host delivers each across Declarative-Only, External Sandboxed JavaScript (`<iframe sandbox="allow-scripts">`), Sandboxed WebAssembly (`wasmi` ABI v2), and Verified Core runtimes.

Related references:

- Authoring tutorials: [Plugin Development Guide](plugins.md), [UI Kit Developer Guide](ui-kit.md).
- Behavioral contracts & clamps: [Shell and Plugin API Reference](shell-and-plugin-api-reference.md).
- Generated symbol inventories: [`docs/contracts/plugin-api-overview.md`](../contracts/plugin-api-overview.md), [`sdk/types/stratomicon-plugin-sdk.d.ts`](../../sdk/types/stratomicon-plugin-sdk.d.ts).

![Stratomicon Plugin Capabilities and Host Delivery Map](../assets/plugin-capabilities-and-delivery.svg)

## 1. How Capabilities Are Provided (Four Delivery Channels)

Every plugin starts from a validated `plugin.nom` manifest (`plugin_spec 0.5.0`) in an unpacked directory or deterministic `.nomp` ZIP archive. `stratomicon-plugin` verifies schema, paths, permissions, SHA-256 digest, and trust policy before the Tile App Shell activates it through one of four channels:

| Channel | Execution Realm | Code & Asset Loading | Capability Injection | Key Security Bounds |
| :--- | :--- | :--- | :--- | :--- |
| **Declarative-Only** (`DataModelOnly`) | Built-in renderer (`frontend/declarative/`) | Rust parses `ruleset_file` and `view_file` into `CompiledRegistry` and `DeclarativeViewSpec` (0 JS, 0 WASM). | Compiles views into `VaultQuery` over `SQLite`, renders `table`/`list`/`board` tiles with `stratomicon-ui`, runs 3 OCC actions (`open_entity`, `create_entity`, `set_entity_field`). | Zero untrusted code (`Low` risk); max `32` columns, `16` filters, `200` rows/page. |
| **External JS UI & Handlers** (`IframeSandbox`) | Dedicated `<iframe sandbox="allow-scripts">` (`"null"` origin) | `sandbox_modules.js` rewrites contained `.js`/`.mjs` static + dynamic imports (`24 MiB` / `512` files, `8 MiB` `ByteBoundedLruMap` caches), delivers over `MessageChannel` (slim bootstrap omitting window drawer/transfer controllers for non-`"window"` surfaces), materializes local `blob:` URLs, revokes on unmount. | Local in-frame `context.ui` (all 7 namespaces + `stratomicon-ui.css`), serialized icons, local `windowShell` drawers, and rAF-coalesced `ResizeObserver` height sync. Host ops flow via `plugin-bridge/1` -> `ScopedPluginTransport`. | SHA-256 CSP (`connect-src`/`frame-src`/`worker-src 'none'`), CSPRNG nonce, `120 req/s`, `32` inflight, `1 MiB` payload, per-frame `isAuthorizedInteractive` + `userActivation`, `"Retry plugin"` crash card. |
| **Sandboxed WASM** (`WasmSandbox`) | Pure-Rust `wasmi` ABI v2 (off `CoreApi` lock) | Loaded lazily into LRU compiled-module cache keyed by `package_sha256` (`32` desktop / `8` Android) with per-key single-flight cold compilation (`Mutex` + `Condvar`). | Exports `stratomicon_plugin_info`, `stratomicon_invoke`, `stratomicon_sync_hook` over JSON (`settings`, `settingsMutations`, zero-copy borrowed packed output slice); imports read-only `stratomicon_host::{file_size, read_file_slice}` (`<= 64 KiB` slices). | Fuel cap, `16 MiB` RAM (`32 MiB` thumbnails), hash-pinned approval for External, constant-time SHA-256 verify before commit, `<= 64` `settingsMutations` + `expected_vault_epoch`. |
| **Verified Core** (`CoreIntegrated`) | App Shell ES-module realm (`frontend/shell/plugins.js`) | Compile-time SHA-256 whitelist (`crates/stratomicon-app/build.rs`); direct ES `import()` with `?v=<sha12>`. | Direct frozen proxies (`createShellApiForPlugin`, `createScopedPluginTransport`, `STRATOMICON_UI`, `WindowShell`) sharing the public contract + Core-only admin hooks. | Zero hardcoded Core plugin hooks in `frontend/`; removable via `STRATOMICON_DISABLE_APP_PLUGINS=1`. |

### Multi-Module ES Graph and Lazy Dynamic `import()`

External UI plugins and `.nom` / file handlers split modules or lazy-load vendored libraries (such as `vendor/mermaid.esm.min.mjs`) without a bundler:

1. **Containment:** Every static `import`, `export ... from`, and dynamic `import(specifier)` must stay inside the package root as a relative `.js`/`.mjs` path (rejects `..`, `%`, URLs, dot-segments, excluded dev dirs, and static cycles).
2. **Rewrite & cache:** `sandbox_modules.js` runs an `O(N)` lexical scan, rewrites dynamic imports to `globalThis.__stratomiconDynamicImport(fromPath, ...)`, and caches frozen modules per `(pluginId, packageSha256, modulePath)`.
3. **Zero-network materialization:** Initial graphs arrive in `host:init`; lazy imports use `plugin.loadModuleGraph` RPC. `sandbox_bootstrap.js` builds post-order `blob:` URLs, caches resolved specifiers, and revokes all URLs on unmount.

## 2. Capability Summary by Surface

See [`docs/contracts/plugin-api-overview.md`](../contracts/plugin-api-overview.md) for the generated symbol inventory and [Shell and Plugin API Reference](shell-and-plugin-api-reference.md) for exact signatures, clamps, and error codes.

### 2.1 Manifest Declarations (`plugin.nom`)

| Block | Purpose | Core | External |
| :--- | :--- | :---: | :---: |
| `requires` | Hard dependencies (`<= 16`, forbidden on `required true`); cycle-safe fixed-point `DisabledByDependency`. | Yes (`required false`) | Yes |
| `ui` / `ui_slot` | Entrypoint/styles/tag; `window` (`single \| multi`, `placement top \| none`, `nom_entity_host` / `vault_file_host`, per-slot `entry`/`styles`), `top_bar`, `ribbon_action`, `settings`. | Yes (incl. `placement bottom`) | Yes (`placement top \| none`) |
| `ruleset_file` / `view_file` | `STRAT-RULESET 0.5.0` `.nom` schemas (`<plugin_id>::*` for Optional Core & External; `namespace core` for mandatory Core) and zero-code `.nom` views (`table`, `list`, `board`). | Yes | Yes (`<plugin_id>::*`) |
| `entity_handler` / `block_handler` | Custom Web Components for `.nom` root entities or Top-Level Blocks (`STRAT-PLUGIN-019`). | Yes | Yes (sandboxed iframe) |
| `file_handler` / `link_handler` | Non-`.nom` file viewers/editors and external `url`/`local_path` link handlers (`window_slot` routing). | Yes | Yes (sandboxed iframe) |
| `thumbnail_provider` | WASM ABI v2 `render_thumbnail` renderers ahead of native OS thumbnailers (`supports_system_files` opt-in). | Yes | Yes (`wasm:execute` + approval) |
| `config_section` / `sync` / `wasm` | Settings metadata (`auto_form`, `storage_bucket`), sync rules (`sync:rules`), and optional/required `.wasm` binary. | Yes | Yes |
| `global_read_domains`, `global_write_domains`, `vault_seed`, `required true` | Core-only Global Store ACLs, starter vault seeds, and mandatory Core lifecycle. | Yes | No |

### 2.2 Shell, Window Mini-Shell, and UI Kit

| Namespace | Capabilities | Delivery & Limits | Reference |
| :--- | :--- | :--- | :--- |
| **`context.shell`** | Slot mounting, Command Palette & contextual actions, window control, entity/file/system-file/link routing, dialogs/toasts, typed `clipboard`, `watchVault`, `createIcon`, `getTheme`, `getVaultEpoch`, and scoped `on`/`emit`. | Core: direct frozen proxy. External: `plugin-bridge/1` (`createIcon`/`getTheme`/`getVaultEpoch` local, 0 RPC). Caps: `8` Top Bar/Ribbon items, `8` windows, `32` commands, `16` clipboard actions, `1` modal. Per-frame `isAuthorizedInteractive` + `userActivation` for launches/clipboard. | [API Ref Sec 3](shell-and-plugin-api-reference.md#3-tile-app-shell-api-contextshell) |
| **`windowContext.windowShell`** | Header chrome (`setTitle`, `setSubtitle`, `setIcon`, `setDirty`, `setHeaderBadge`, `setHeaderActions <= 6`), drawers (`<= 12`/side, docked `>= 520px` vs overlay `< 520px`), `getMetrics`, close guards/Undo, OS drops, typed drag-and-drop, clipboard target, state provider. | Flat zero-reparent BSP tiling preserves iframe state across splits, swaps, maximize, and workspace switches. External drawers run locally and sync via `windowShell.syncDrawers`. | [API Ref Sec 4](shell-and-plugin-api-reference.md#4-per-window-mini-shell-api-windowcontext-and-windowshell) |
| **`context.ui`** (`stratomicon-ui` v`1.0.0`) | Local safe-DOM library (0 RPC) with 7 namespaces: `components` (25 `.skit-*` builders including mandatory `createToggle` pill switches for boolean controls), `theme` (30 Tier 2 tokens, `z-index <= 1200`), `dom` (17 helpers including `observeTileVisibility` and `defineNomElement` `trimMemory()`), `overlays`, `selection` (11), `shortcuts` (Shadow-DOM-safe), `pointerDrag`. | Frozen and injected alongside `stratomicon-ui.css` (`@media (forced-colors: active)`, `contain: layout paint`) with live `theme:changed` token/motion sync. | [UI Kit Spec](../specs/strat-ui-kit-spec.md), [API Ref Sec 5](shell-and-plugin-api-reference.md#5-built-in-ui-kit-contextui--stratomicon-ui-v100) |

### 2.3 `.nom` Extensions and Non-`.nom` File Handlers

- **Schema extension (`ruleset_file`):** Define `<plugin_id>::<noun>` entities/blocks using 13 `STRAT-RULESET 0.5.0` primitives. Active blocks integrate into `app-docs`; disabled blocks stay read-only in Display mode and lossless in Raw `.nom` mode.
- **Custom `.nom` Web Components:** Export `registerNomComponents(globalObject, ui)` (plus optional `disposePluginRuntime()` / `trimPluginMemory()`) and call `ui.dom.defineNomElement(...)` (which delegates element `trimMemory()` calls to `mounted.trimMemory()` and `spec.trimMemory`). Context provides frozen `{ clipboard, handler, log, nom, pluginId, previews, resolveAssetUrl, settings, signal, thumbnails, transport, ui }`.
- **Host ownership & redaction:** External `nom_block` omits `file` and redacts `detail` to `{ entityDirective, entityId, revision, title }`. Mutations pin host-captured IDs, fail closed when `readOnly` is true, and `#plugin-root` auto-reports height (`48..2400px`).
- **Non-`.nom` File Handlers (`file_handler`):** Receive frozen file/handler/WASM/sync/thumbnail/preview context. External `openExternally()` requires `file:read`, approved `os:launch`, per-frame focus, and `userActivation`.

### 2.4 Data, Storage, Diagnostics, Media, Desktop OS, and WASM

| Namespace | Permission Gate | Summary | Delivery |
| :--- | :--- | :--- | :--- |
| **`context.transport`** | Active, `file:*`, `settings:*`, `sync:rules`, `wasm:execute` | Vault queries, `.nom` mutations (`MutationCoordinator` + OCC), XMP tags, sync rules, WASM commands. | Identity-pinned `ScopedPluginTransport` (live descriptor checks; `transport.*` RPC). |
| **`context.files`** | `file:write` (`file:read` tags/pool) | Vault file/folder CRUD, XMP tag CRUD, `createMediaUrlPool` (with `maxBase64Bytes` and `validateDecodedBytes` magic-byte checks blocking active XML/HTML/unverified SVG blobs, plus Core Tauri `importVaultFile`). | `ScopedPluginTransport` / `files.*` RPC -> `MutationCoordinator`. |
| **`context.settings`** | `settings:read`, `settings:write` | `get`/`getAll`/`set`/`setBatch`/`remove`/`watch` across `device`, `vault_local`, `vault_shared`. Zero cross-plugin access; secret keys blocked; `expectedVaultEpoch`. | `PluginSettingsApi` / `settings.*` RPC ([STRAT-CONFIG](../specs/strat-config-spec.md)). |
| **`context.cache`** | `cache:read`, `cache:write` (non-host-privileged) | Sandboxed persistent (`LOCAL_CACHE`) and session-ephemeral (`LOCAL_TEMP`) binary cache (`get`/`put`/`delete`/`list`/`clear`/`stats`), `8 MiB` Core / `2 MiB` Ext per entry, LRU quotas, `expectedVaultEpoch`. | `createScopedPluginCacheApi` / `cache.*` RPC -> `CacheRuntime` ([STRAT-PLUGIN-028](../specs/strat-plugin-spec.md)). |
| **`context.secrets`** | Approved `secrets:read`, `secrets:write` (independent) | Per-plugin OS keyring (`v1:plugin:<id>:...`) with zero-disk RAM fallback (`64`/plugin, `512` total). | Tauri IPC only (`secrets.*` RPC; excluded from HTTP/MCP). |
| **`context.state` / `context.log`** | None | Per-vault disposable UI state (`state/workspace.json`, `256 KiB` Core / `64 KiB` Ext) and `PLUGIN:<id>` logs (`128/s`, redacted). | `sessionStateController` / `LogStore` via `state.*` / `log.*` RPC. |
| **`context.thumbnails` & `context.previews`** | `file:read` (vault) / approved `system_fs:read` (desktop) | Discrete-bucket (`sm`/`md`/`lg`/`xl`) OS + WASM thumbnails (`request`, `bindImage`, `createPool`, `trimMemory`), animated safe rasters, strict errors, Tier B metadata previews. | Cached URLs (Core) or base64 -> local `blob:` URLs over `plugin-bridge/1` (External). |
| **`context.systemFs`** | Approved `system_fs:*`, `system_devices:*`, `os:launch` | Desktop places, disk space, FS CRUD, search, watch, archive/extract, Trash, removable mounts, Open-With/terminal, opt-in `onJobProgress`. `getCapabilities()` is unconditional. | Desktop Tauri IPC only -> `systemFs.*` RPC. |
| **Events (`shell.on`) & WASM** | Lifecycle or matching perm; `wasm:execute` (+ approval) | `theme:changed`, `memory:trim`, `vault:epoch`, `clipboard:*`, `system-fs:job-progress`, filtered `core:*`; off-lock `wasmi` ABI v2 commands/hooks. | Host `EventBus` -> `host:event` over `MessageChannel`; `CoreBridge` `WasmiEngine`. |

## 3. Core-Only Capabilities and Hard Security Boundaries

The following capabilities stay strictly **Core-only (`origin === "core"`)** and are never exposed to external plugins:

- **Host-wide Shell controls:** `shell.nomViews`, `shell.fileViews`, `shell.showDialog`, `shell.showPopover`, `shell.showContextMenu`, `shell.setTheme`, `shell.toggleTheme`, `shell.openVault`, `shell.openVaultSwitcher`, `shell.rebuildIndex`, `shell.refreshRibbon`, `placement bottom`, `notify(..., undoHandler)`.
- **Privileged backend scopes:** `log:read`/`log:manage` (logs, `getBridgeDiagnosticsSnapshot`, lock telemetry), `sync:manage`, `listPlugins`, `global_read_domains`/`global_write_domains`, `vault_seed`, `required true`, `files.importVaultFile`, and `.nom` `onCopyText`/`onOpenPluginSettings`.
- **Forbidden for all plugins (including Core):** Direct `window.__TAURI__`, `fetch()`, `EventSource`, Shell chrome DOM mutation, cross-plugin settings/cache/state/secret access, direct disk/`SQLite`/`settings.json`/`settings.nom`/`settings/plugins/` I/O, or emitting reserved Shell prefixes (`clipboard:`, `core:`, `logging:`, `memory:`, `nom:`, `session-state:`, `shell:`, `slot:`, `system-fs:`, `vault:`, `window:`).
