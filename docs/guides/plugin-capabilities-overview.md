# Stratomicon Plugin Capabilities and Delivery Guide

**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This guide gives a complete overview of every capability a Stratomicon plugin can use and explains **how the host provides each capability** across Declarative-Only, External Sandboxed JavaScript (`<iframe sandbox="allow-scripts">`), Sandboxed WebAssembly (`wasmi` ABI v2), and Verified Core runtimes.

For step-by-step authoring tutorials, see the [Plugin Development Guide](plugins.md) and [UI Kit Developer Guide](ui-kit.md). For exact function signatures, numeric clamps, and wire error codes, see the [Shell and Plugin API Reference](shell-and-plugin-api-reference.md).

![Stratomicon Plugin Capabilities and Host Delivery Map](../assets/plugin-capabilities-and-delivery.svg)

## 1. How Capabilities Are Provided (Four Delivery Channels)

Every plugin starts from a validated `plugin.nom` manifest (`STRAT-PLUGIN 0.5.0`) packaged in an unpacked directory or deterministic `.nomp` ZIP archive. `stratomicon-plugin` verifies schema, paths, permissions, package SHA-256, and trust policy before the Tile App Shell activates or lazily mounts the plugin through one of four channels:

| Delivery Channel | Execution Realm | How Code and Assets Load | How Capabilities Are Injected | Key Security Bounds |
| :--- | :--- | :--- | :--- | :--- |
| **Declarative-Only** (`DataModelOnly`) | Host built-in renderer (`frontend/declarative/`) | Rust parses `ruleset_file` and `view_file` (`.nom`) into `CompiledRegistry` and `DeclarativeViewSpec`. Zero JS and zero WASM execute. | Host compiles each view into a `VaultQuery` over `SQLite`, renders `table`, `list`, or `board` multi-window tiles with `stratomicon-ui`, and executes 3 allowlisted OCC actions (`open_entity`, `create_entity`, `set_entity_field`). | Zero untrusted code execution (`Low` risk); max `32` columns, `16` filters, `200` rows/page. |
| **External JS UI and Handlers** (`IframeSandbox`) | Dedicated `<iframe sandbox="allow-scripts">` (opaque `"null"` origin) | Host reads package-contained `.js`/`.mjs` modules (`sandbox_modules.js`), rewrites static `import`/`export ... from` and dynamic `import(...)` into a post-order graph (`24 MiB` / `512` files max, hash-cached, bounded parallel prefetch), delivers modules over `MessageChannel`, materializes local `blob:` URLs inside the iframe, and revokes all `blob:` URLs on unmount. | Local in-frame runtime provides `context.ui` (all 7 namespaces + `stratomicon-ui.css`), serialized shell icons (`createIcon`), responsive `windowShell` drawers, and automatic `ResizeObserver` height reporting for `.nom` handlers. All host actions flow through authenticated `plugin-bridge/1` RPC backed by `ScopedPluginTransport`. | SHA-256 CSP (`connect-src 'none'`, `frame-src 'none'`, `worker-src 'none'`), CSPRNG nonce handshake, `120 req/s`, `32` inflight, `1 MiB` payload, focus + `userActivation` checks, in-place `"Retry plugin"` crash card. |
| **Sandboxed WASM** (`WasmSandbox`) | Pure-Rust `wasmi` ABI v2 interpreter (off `CoreApi` mutex lock) | Host loads the package `.wasm` lazily on cache miss into an LRU compiled-module cache keyed by `package_sha256` (`32` desktop / `8` Android). | Guest exports `stratomicon_plugin_info`, `stratomicon_invoke`, and `stratomicon_sync_hook` over JSON envelopes and imports read-only `stratomicon_host::file_size` and `read_file_slice` (`<= 64 KiB` slices on canonical vault-contained non-symlink files). | Fuel cap, `16 MiB` linear memory cap, hash-pinned user approval for external binaries, constant-time SHA-256 check before commit, max `64` config mutations per call. |
| **Verified Core** (`CoreIntegrated`) | App Shell ES-module realm (`frontend/shell/plugins.js`) | Compile-time SHA-256 whitelist (`crates/stratomicon-app/build.rs`); loaded directly via ES `import()` with `?v=<sha12>` cache busting. | Direct frozen proxies (`createShellApiForPlugin`, `createScopedPluginTransport`, `STRATOMICON_UI`, `WindowShell`) exposing the same public contract as external plugins plus Core-only host administration hooks. | Zero hardcoded Core plugin DOM hooks in `frontend/`; removable via `STRATOMICON_DISABLE_APP_PLUGINS=1`. |

### Multi-Module ES Graph and Lazy Dynamic `import()` for External Plugins

External UI plugins and external `.nom` or file handlers do not need a bundler to split code across modules or lazy-load vendored libraries (such as `stratomicon-mermaid` loading `vendor/mermaid.esm.min.mjs`):

1. **Containment check:** Every static `import`, `export ... from`, and runtime `import(specifier)` must be a relative `.js` or `.mjs` path staying strictly inside the plugin package root (rejects `..` escapes, percent-encoded paths `%`, external URLs, `blob:`/`data:` URLs, hidden dot-segments, `node_modules/`, `target/`, `tests/`, `wasm/`, and static cycles).
2. **Host rewrite and caching:** `frontend/plugin-host/sandbox_modules.js` runs a single-pass `O(N)` lexical scan (ignoring comments, strings, templates, regex literals, and method definitions), records exact static specifier spans, rewrites dynamic `import(...)` to `globalThis.__stratomiconDynamicImport(fromPath, ...)`, and caches frozen rewritten modules per `(pluginId, packageSha256, modulePath)`.
3. **Zero-network materialization:** The host delivers the initial graph in `host:init` and serves lazy dynamic imports via `plugin.loadModuleGraph` RPC. Inside the iframe, `sandbox_bootstrap.js` materializes dependencies in post-order as `blob:` URLs, caches resolved dynamic specifiers to avoid repeat RPC round-trips, and revokes every `blob:` URL on unmount.

## 2. Complete Overview of Plugin Capabilities

### 2.1 Manifest Declarations (`plugin.nom`)

| Declaration Block | Purpose | Core | External |
| :--- | :--- | :---: | :---: |
| `requires` | Declares plugin ID dependencies (`<= 16`, forbidden on `required true` plugins); resolved via cycle-safe least fixed-point `DisabledByDependency` evaluation. | Yes (`required false`) | Yes |
| `ui` (`entry`, `styles`, `tag_name`) | Declares vanilla ES module entrypoint, optional stylesheet, and optional Web Component tag. | Yes | Yes |
| `ui_slot` (`window`, `top_bar`, `ribbon_action`, `settings`) | Contributes launchers, Tile Window types (`window_mode single \| multi`, `placement top \| none` where `none` omits Ribbon icon, `capabilities nom_entity_host \| vault_file_host`), Top Bar pills, Ribbon actions, and Settings tabs. | Yes (incl. `placement bottom`) | Yes (`placement top \| none`) |
| `ruleset_file` | Registers `STRAT-RULESET 0.5.0` `.nom` schemas (entities, blocks, fields, 13 primitives) into `CompiledRegistry`. Mandatory Core uses `namespace core`; Optional Core and External require `namespace <plugin_id>` and `<plugin_id>::<noun>`. | Yes | Yes (namespaced `<plugin_id>::*`) |
| `view_file` | Registers zero-code `.nom` views (`table`, `list`, `board`) rendered as multi-window tiles by the host. | Yes | Yes |
| `entity_handler` / `block_handler` | Registers custom Web Components for `.nom` root entities or Top-Level Blocks (`STRAT-PLUGIN-019` precedence; Optional Core and External require `<plugin_id>::<noun>`). | Yes | Yes (sandboxed iframe) |
| `file_handler` | Registers custom viewers or editors for non-`.nom` vault extensions and MIME types, with optional `window_slot <slot_id>` for dedicated Tile Window routing. | Yes | Yes (sandboxed iframe) |
| `link_handler` | Registers custom Tile Window handlers (`window_slot <slot_id>`) for validated external `url` and `local_path` links dispatched via `shell.openExternalLink`. | Yes | Yes (sandboxed iframe) |
| `config_section` | Declares `<plugin_id>::<section>` persistence with tier policy (`portable`, `local_only`, `device_only`). | Yes | Yes |
| `sync` | Declares format-specific sync ignore/merge rules and optional WASM sync hooks. | Yes | Yes (`sync:rules`) |
| `wasm` | Declares optional or required `.wasm` binary, callable commands, and sync hooks. | Yes | Yes (`wasm:execute` + approval) |
| `config_modules`, `vault_seed`, `required true` | Built-in core config modules, starter vault `.nom` seeds, and mandatory Core plugin lifecycle. | Yes | No |

### 2.2 Tile App Shell Integration (`context.shell`)

| Capability Group | Functions | Delivery (Core vs External) | Gate / Limit |
| :--- | :--- | :--- | :--- |
| **Slots & Command Palette** | `mountWindowSlot`, `registerTopBarStatusItem`, `registerRibbonAction`, `registerSettingsSection`, `registerCommand` | Core: direct manifest-slot registration. External: manifest slot matching (`entry`/`styles` per slot) + plugin-scoped idempotent `shell.registerCommand` RPC (`focused_window` / `spawn_or_focus`) + host-only `shell:command-run` event. | External: max `8` Top Bar / Ribbon actions, `32` Palette commands (auto-prefixed `<plugin_id>:`). |
| **Window Control** | `spawnWindow`, `focusWindow`, `closeWindow`, `getFocusedWindowId`, `getOpenWindows` | Core: direct `workspaceStore`. External: `shell.*` RPC scoped strictly to own plugin windows. | External: interactive focus required for `spawnWindow`/`focusWindow`; max `8` windows per external plugin. |
| **Entity-Blind & File/Link Routing** | `openEntity(entityId, blockId?, opts?)`, `openVaultFile(relativePath, opts?)`, `openExternalLink(kind, target, opts?)` | `openEntity` routes via `nom_entity_host`; `openVaultFile` (`Promise<boolean>`) runs authoritative Shell file routing (`CoreApi::open_vault_file`, `Settings -> File handling`, `file_handler.window_slot`, `external_open`, `vault_file_host` fallback); `openExternalLink` (`Promise<boolean>`) routes `url` / reveal-only `local_path` targets via `link-handling` overrides, `link_handler.window_slot`, or OS handoff. | External: interactive focus + `file:read` (`openEntity`/`openVaultFile`) or `userActivation` (`openExternalLink`, plus host confirm dialog for OS `"external"` launch without approved `os:launch`). |
| **User Feedback & Dialogs** | `notify(msg, tone, undo?)`, `showConfirm(spec)`, `showPrompt(spec)`, `copyText(text)` | Core: host overlay/toast/clipboard. External: `shell.*` RPC (host renders real modals and toasts above the iframe). | Interactive focus required; External: `1` concurrent modal, `copyText` requires `userActivation`, `undo` callback Core-only. |
| **Settings & Theme** | `openSettings(tabId?)`, `closeSettings()`, `createIcon(name, cls?)`, `getTheme()`, `getVaultEpoch()` | `createIcon`, `getTheme`, and `getVaultEpoch` run synchronously locally inside External iframes (0 RPC); settings open/close via RPC. | External: `openSettings(tab)` restricted to own settings tab; `closeSettings` only while own tab is active. |
| **Host Info & Bus** | `getVaultSnapshot()`, `getPlatformCapabilities()`, `on(topic, fn)`, `emit(topic, payload)` | Core: direct host bus. External: RPC + filtered `host:event` push (`core:*`, `theme:changed`, custom events). | `getVaultSnapshot` requires `file:read` (`vaultPath` redacted for External); reserved Shell/`core:*` topics blocked in `emit`. |

### 2.3 Per-Window Mini-Shell (`windowContext.windowShell`)

Provided to every mounted window instance via `mountWindowSlot(slotId, mountOrOptions)`, with flat zero-reparent BSP tiling so dragging, splitting, maximizing, or switching workspaces never reloads an external iframe:

| Capability | Functions | How External Iframes Provide It |
| :--- | :--- | :--- |
| **Header Chrome** | `setTitle`, `setSubtitle`, `setIcon`, `setDirty`, `setHeaderBadge`, `setHeaderActions` | `windowShell.*` RPC updates the host `WindowShell` header directly; external `setHeaderActions` accepts up to `6` structured `{ id, icon, label, title, pressed, onClick }` descriptors and dispatches clicks back over `window:header-action`. |
| **Responsive Drawers** | `registerDrawerView("left" \| "right" \| "bottom", spec)`, `setDrawerOpen`, `activateDrawerView` | Rendered locally inside the iframe (up to `12` tabs per side, keep-alive panes, drag-resize, automatic docked `>= 520px` vs overlay `< 520px`) and mirrored to host header toggle buttons and persisted drawer state via `windowShell.syncDrawers`. |
| **Lifecycle & Drops** | `getMetrics()`, `focus()`, `close()`, `onBeforeClose(guard)`, `onCaptureCloseState(fn)`, `onExternalFileDrop(fn)` | `getMetrics()` reads cached iframe geometry synced on `resize`; `onBeforeClose` registers a host-queried close guard; `onCaptureCloseState` saves Undo-restore state; `onExternalFileDrop` forwards desktop OS drops via `window:external-file-drop`. |

### 2.4 Built-In UI Kit (`context.ui` / `stratomicon-ui` v`1.0.0`)

Injected deeply frozen into Core plugins, Core handlers, and External sandbox iframes alongside `stratomicon-ui.css`, running **100% locally with zero RPC round-trips**:

| Namespace | Provided Capabilities |
| :--- | :--- |
| `context.ui.components` | 19 safe-DOM `.skit-*` builders: `createBadge`, `createBanner`, `createButton`, `createCard`, `createEmptyState`, `createField`, `createFramedCard` (Canonical Framed Block Card), `createIconButton`, `createInput`, `createListRow`, `createProgressBar`, `createSection`, `createSelect`, `createSurface`, `createTabs`, `createTextarea`, `createToggle`, `createToolbar`, `createVirtualList`. |
| `context.ui.theme` | `UI_TOKENS` (28 Tier 2 CSS custom properties), `UI_Z_INDEX` (stacking tiers `<= 1200` for plugins), `createStyleScope(prefix)`, `getActiveTheme`, `readThemeSnapshot`, `readToken`, `tokenVar`. Live-synced on `theme:changed` (dark/light, `data-motion`). |
| `context.ui.dom` | 10 safe helpers: `createElement` (blocks executable tags/attrs), `createSvgIcon` (allowlisted SVG shapes, blocks `url(...)`), `appendChildren`, `replaceChildrenSafe`, `composeClasses`, `createKbdBadge`, `isEditableTarget` (Shadow-DOM-safe), `readBoundingRect`, `clampNumber`, `SVG_NAMESPACE`. |
| `context.ui.overlays` | `createOverlayService` providing `confirm`, `prompt` (host-delegated when `shell` present, safe fallback otherwise), `choose`, `showCustomModal`, `showPopover`, `showShortcutsModal`, `closePopover`, `closeAll`, `isModalOpen`, `isPopoverOpen`, `dispose`. |
| `context.ui.selection` | 11 pure multi-selection primitives (`createSelectionState`, `selectSingle`, `selectRange`, `toggleItem`, `selectAll`, `clearSelection`, `moveCursor`, `reconcileSelection`, `selectByMarqueeRect`, `computeNormalizedRect`, `getSelectedIds`). |
| `context.ui.shortcuts` | Shadow-DOM-safe (`composedPath()[0]`) `createShortcutManager`, `buildShortcutSections`, `formatShortcutKey`. |
| `context.ui.pointerDrag` | `createPointerDragController` with `6px` activation threshold, ghost pill, edge auto-scroll, `Escape` cancel, click suppression, and optional `Ctrl` copy mode. |

### 2.5 `.nom` Document Extensions and Non-`.nom` File Handlers

Plugins extend `.nom` documents cleanly without touching `stratomicon-core` or `app-docs`:

- **Schema extension (`ruleset_file`):** Any plugin can define new entity or Top-Level Block directives (`<plugin_id>::<name>` for both Optional Core plugins such as `app-images::image` and External plugins) with typed fields using 13 `STRAT-RULESET 0.5.0` primitives. While active, `app-docs` automatically adds the block to the Add Block bar, validates it on Layer 2, and provides a schema-driven editor form; when disabled, existing blocks render strictly non-editable in Display mode and stay losslessly editable in Raw `.nom` mode.
- **Custom `.nom` Web Components (`entity_handler` / `block_handler`):** Export `registerNomComponents(globalObject, ui)` (plus optional `disposePluginRuntime()` and `trimPluginMemory()`) and call `ui.dom.defineNomElement(tagName, { chrome, mount })` or implement `setPluginContext(context)`, `updateNomContext(nextNom)`, and `disconnectedCallback()`.
  - **Context provided:** Frozen `{ config, handler, log, pluginId, resolveAssetUrl, signal, transport, ui, nom }`.
  - **Inside `context.nom`:** AST data (`block`, `blockIndex`, `blockRule`, `detail`, `diagnostics`, `entityRule`, `focusHint`, `headingNumberLabel`, `isEditing`, `readOnly`, `theme`, `vaultEpoch`; external `nom_block` omits `file` and redacts `detail` to `{ entityDirective, entityId, revision, title }` for least privilege) plus interaction callbacks (`createIcon`, `onStartEdit`, `onInputBlock`, `onMutateBlock`, `onInputFile`, `onMutateFile`, `onDirtyChange`, `onCommitInline`, `onCancelInline`, `onNavigateEntity`, `onOpenExternalLink`, `onRegisterCardChrome("framed" | "default")`, `onRegisterCommitMode("enter" | "ctrl-enter")`, `onRegisterFocusTarget`, and `reportHeight`).
  - **Host ownership & UX parity:** In `app-docs`, `onInputBlock` and `onMutateBlock` bind strictly to the mounted card's host-captured `block.id` (rejecting malformed child nodes and sibling ID forgery), and `onInputFile` and `onMutateFile` validate AST structure and pin canonical `entity.id`, `entity.directive`, and `nomVersion`. Over `plugin-bridge/1`, `onMutateBlock`, `onMutateFile`, and `onCommitInline` await and propagate exact `boolean` persistence results, edit-only callbacks fail closed when `readOnly` is true, `#plugin-root` auto-reports height (`48..2400px`) via `ResizeObserver`, and trusted clicks and allowed Shell shortcuts inside external `nom_block`, `nom_entity`, and `file_handler` iframes focus and route cleanly to the enclosing Tile Window.
- **Non-`.nom` File Handlers (`file_handler`):** Custom element receives `{ config, file: { fileName, relativePath, sizeBytes }, handler, hasWasm, log, openExternally?, pluginId, signal, syncRules, transport, ui, wasmEnabled }`. External `openExternally()` requires `file:read`, declared + hash-pinned `os:launch`, active focus, and `userActivation`.

### 2.6 Vault Data, Config, Session State, Logging, Desktop OS, and WASM

| Namespace | Required Permission | What a Plugin Can Do | How It Is Provided |
| :--- | :--- | :--- | :--- |
| **`context.transport`** | None (`getActiveSchema`, `call` allowlist), `file:read`, `file:write`, `sync:rules`, `wasm:execute` | Query vault (`queryVault`, `listEntities`/`Page`, `listVaultFiles`/`Page`, `listFolders`, `getEntity`, `readVaultFileBase64`, `listDocumentHistory`, `validateRawNom`), mutate entities/blocks/fields/change groups/raw files through 5-stage `MutationCoordinator` with OCC `expectedRevision`, query sync rules, invoke WASM commands. | Identity-pinned `ScopedPluginTransport` (direct in Core; `transport.*` RPC in External). |
| **`context.files`** | `file:write` | `copyVaultFile`, `createBinaryVaultFile`, `createRawTextFile`, `deleteFolder`, `deleteVaultFile`, `moveFolder`, `moveVaultFile`, `renameFolder` (+ Core-only Tauri `importVaultFile`). | `ScopedPluginTransport` / `files.*` RPC -> `MutationCoordinator`. |
| **`context.config`** | `config:read`, `config:write` | `get(scope, key?)`, `setOption(key, value, scope?)`, `removeOption(key, scope?)` backed by 3-tier `config.nom` (optional `tier: "device" \| "vault_local"` on `scope` for non-`device_only` sections). External writes strictly to own plugin scope and reads own + `global` + `editor`. Secret keys are rejected. | `PluginConfigApi` / `config.*` RPC -> `ConfigStore`. |
| **`context.secrets`** | Declared + **hash-pinned approval** (`secrets:read`, `secrets:write`; independent, zero `write -> read` implication) | `set(key, value, opts?)`, `get(key, opts?)`, `has(key, opts?)`, `delete(key, opts?)`, `getStorageStatus(opts?)` (`scope: "vault" \| "device"`). Strictly isolated per plugin inside the OS keyring (`v1:plugin:<plugin_id>:...`) with bounded zero-disk RAM session fallback (`64` per plugin, `512` total). | Tauri IPC only (`sandbox_secrets.js` / `secrets.*` RPC -> `PluginSecretService` -> `HostSecretStore`; excluded from HTTP/MCP). |
| **`context.state`** | None | `registerProvider`, `markDirty`, `load`, `save`, `clear`, `isEnabled` for disposable per-vault UI layout/view state (`workspace_state.json`, keyed per plugin/window, `vaultEpoch`-guarded, graceful unmount flush). | `sessionStateController` / `state.*` RPC. |
| **`context.log`** | None | `debug`, `info`, `warn`, `error`, `event`, `batch` (`<= 32`), `withContext(fields)`. Auto-stamped `PLUGIN:<plugin_id>`, rate-limited (`128/s`), core-redacted, `7`-day / `5`-file retention. | `PluginLogApi` / `log.*` RPC -> `stratomicon-core` `LogStore`. |
| **`context.systemFs`** | Declared + **hash-pinned approval** (`system_fs:read`, `system_fs:write`, `system_fs:trash`, `system_devices:read`, `system_devices:manage`, `os:launch`) | Desktop OS places (with disk capacity and mount metadata), per-path disk space, directory listing/stat/search/watch, file create/rename/move/copy/compress/extract/chmod/delete, OS Trash, removable storage device inventory/hotplug watch/mount/unmount/eject, Open-With apps, terminal launch, job cancellation, and opt-in determinate progress streaming (`onJobProgress`). `getCapabilities()` is always present for feature detection; unapproved or HTTP/Android methods are omitted. | Desktop Tauri IPC only (`system_fs/*`, `stratomicon://system-fs-job-progress`) -> `systemFs.*` RPC. |
| **Events (`shell.on`)** | None (lifecycle/UI) or matching perm (`file:read`, `config:read`, `system_fs:*`, `system_devices:read`) | Live `theme:changed` (with tokens, `motion`), `resize`, `vault:epoch`, `session-state:*`, `shell:command-run`, `window:external-file-drop`, owner-scoped `system-fs:job-progress`, and permission-filtered `core:event` + mapped `core:*` topics (`core:fs:changed` and `core:devices:changed` strictly owner-isolated). | Host `EventBus` / desktop job stream -> per-plugin filter -> `host:event` over `MessageChannel`. |
| **WASM (`wasm`)** | `wasm:execute` (+ hash-pinned approval for External) | Run deterministic pure-Rust/WASM computations (`invokePluginCommand`) and sync hooks (`stratomicon_sync_hook`) with streaming read-only vault file slices. | `CoreBridge` off-lock `WasmiEngine` (`wasmi` ABI v2). |

## 3. Core-Only Capabilities and Hard Security Boundaries

To preserve vault integrity and host security, the following capabilities remain strictly **Core-only (`origin === "core"`)** and are never exposed to external plugins:

- **Host-wide UI and Shell controls:** `shell.nomViews`, `shell.fileViews`, `shell.showDialog`, `shell.showPopover`, `shell.showContextMenu`, `shell.setTheme`, `shell.toggleTheme`, `shell.openVault`, `shell.openVaultSwitcher`, `shell.rebuildIndex`, `shell.refreshRibbon`, `placement bottom`, and `notify(..., undoHandler)`.
- **Privileged backend and host scopes:** `log:read` / `log:manage` (log inspection, lock telemetry, log clearing), `sync:manage` (WebDAV configuration and conflict resolution), `listPlugins`, `config_modules` writes, `vault_seed`, `required true`, `files.importVaultFile`, and `.nom` handler `onCopyText` / `onOpenPluginSettings`.
- **Forbidden for all plugins (including Core):** Direct `window.__TAURI__`, raw `fetch()` / `EventSource`, mutating Shell chrome DOM, reading sibling plugin state, direct disk/SQLite/`config.nom` I/O, or emitting reserved Shell / `core:*` event topics.
