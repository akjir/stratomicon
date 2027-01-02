# Stratomicon Shell and Plugin API Reference

**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This reference defines behavioral contracts, authorization gates, numeric clamps, and Core-vs-External deltas for the Stratomicon **Tile App Shell** and **Plugin Runtime**. It covers Verified Core plugins (`app-docs`, `app-sync`, `app-log`, `app-media`, `app-gallery`, `app-graph`, `app-pdf`, `app-screenshot`, `app-table`) and Sandboxed External plugins.

Companion resources:

- Generated symbol lists & types: [`docs/contracts/plugin-api-overview.md`](../contracts/plugin-api-overview.md), [`plugin-api-contract.json`](../contracts/plugin-api-contract.json), [`sdk/types/stratomicon-plugin-sdk.d.ts`](../../sdk/types/stratomicon-plugin-sdk.d.ts).
- Guides: [Plugin Capabilities](plugin-capabilities-overview.md), [Plugin Development](plugins.md), [UI Kit Guide](ui-kit.md).
- Normative specs: [STRAT-PLUGIN](../specs/strat-plugin-spec.md), [UI Framework](../specs/strat-ui-framework-spec.md), [UI Kit](../specs/strat-ui-kit-spec.md), [STRAT-CONFIG](../specs/strat-config-spec.md).

## 1. Execution Models and Entrypoints

No plugin may access `window.__TAURI__`, `fetch()`, `EventSource`, Shell chrome DOM, sibling plugin state or secrets, or raw files on disk.

![Plugin isolation architecture and uniform abstraction layers](../assets/plugin-isolation-architecture.svg)

![Stratomicon Plugin Capabilities and Host Delivery Map](../assets/plugin-capabilities-and-delivery.svg)

| Execution Model | Manifest Entry | Runtime Isolation | Entrypoint Signature |
| :--- | :--- | :--- | :--- |
| **Declarative-Only** | `ruleset_file`, `view_file` | `DataModelOnly` (0 JS, 0 WASM) | Host compiles `.nom` views directly into `window_mode multi` Tile Windows. |
| **External JS UI** | `ui.entry` or `ui_slot.entry` | `<iframe sandbox="allow-scripts">` (opaque `"null"` origin, SHA-256 CSP, `connect-src`/`worker-src`/`child-src`/`media-src 'none'`, multi-module ES graph + dynamic `import()`, `plugin-bridge/1`) | `export async function activate(context)` returning `{ dispose(): void }` or `() => void` (or `export function mount(root, context)`). |
| **External `.nom` / File Handler** | `entity_handler`, `block_handler`, or `file_handler` + `tag_name` | Dedicated `<iframe sandbox="allow-scripts">` per mounted handler | `registerNomComponents(globalObject, ui)` / `ui.dom.defineNomElement(...)` / Custom Element implementing `setPluginContext`, optional `updateNomContext`, and `disconnectedCallback`. |
| **Sandboxed WASM** | `wasm` (`mode: optional \| required`) | Pure-Rust `wasmi` ABI v2 (fuel cap, `16 MiB` RAM / `32 MiB` thumbnails, read-only file slices, SHA-256 commit pin) | Exported WASM ABI v2 functions invoked via `context.transport.invokePluginCommand` or `thumbnail_provider` / sync hooks. |
| **Verified Core** | Build-time SHA-256 whitelist (`crates/stratomicon-app/build.rs`) | Host Shell realm using the exact same frozen plugin abstractions (zero Shell hardcodes) | `activate(context)` for UI plugins; Custom Element + optional `disposePluginRuntime()` / `trimPluginMemory()` for lazy handlers. |

## 2. Activation Context (`ShellPluginContext`)

Passed frozen (`Object.freeze`) to `activate(context)` in Core (`frontend/shell/plugins.js`) and External iframes (`frontend/plugin-host/sandbox_bootstrap.js`).

| Property | Type | Core | External | Contract |
| :--- | :--- | :---: | :---: | :--- |
| `plugin` | Frozen `PluginDescriptor` (Core) / 7-field snapshot (External) | Yes | Yes | Frozen metadata (`id`, `name`, `origin`, `permissions`, `approvedHostPermissions`, `uiSlots`, `version`); mutations never affect host state. |
| `pluginId` | `string` | No (`plugin.id`) | Yes | Verified lowercase plugin identifier. |
| `shell` | `Readonly<ShellPluginApi>` | Full | 27-method RPC subset | Slots, commands/actions, windows, routing, dialogs, toasts, clipboard, events, theme, icons (Section 3). |
| `ui` | `Readonly<StratomiconUiApi>` | 7 namespaces | 7 namespaces | Local frozen `stratomicon-ui` v`1.0.0` (0 RPC; Section 5). |
| `transport` | `Readonly<ScopedPluginTransport>` | Yes | Yes | Identity-pinned, live-descriptor-checked transport proxy (Section 6.1). |
| `settings` | `Readonly<PluginSettingsApi>` | Yes | Yes | Unified domain-scoped Settings Store with zero cross-plugin access (Section 6.2). |
| `cache` | `Readonly<PluginCacheApi>` | Yes | Yes | Sandboxed per-plugin persistent (`LOCAL_CACHE`) and session-temp (`LOCAL_TEMP`) binary cache (Section 6.9). |
| `files` | `Readonly<PluginFilesApi>` | Yes | Yes | Vault file/folder CRUD, XMP tags, and media URL pool (Section 6.3). |
| `log` | `Readonly<PluginLogApi>` | Yes | Yes | Structured diagnostic logger stamped `PLUGIN:<plugin_id>` (Section 6.4). |
| `state` | `Readonly<PluginStateApi>` | Yes | Yes | Disposable per-vault UI state in `state/workspace.json` (Section 6.5). |
| `systemFs` | `Readonly<SystemFsHostApi>` | Yes | Yes | Desktop OS filesystem/device/launcher API (Tauri desktop IPC only; Section 6.6). |
| `thumbnails` | `Readonly<PluginThumbnailsApi>` | Yes | Yes | Central OS + WASM thumbnail loader and pool (Section 6.7). |
| `previews` | `Readonly<PluginPreviewsApi>` | Yes | Yes | Pure-data Tier B file/folder metadata inspector (Section 6.7). |
| `secrets` | `Readonly<PluginSecretsApi>` | Yes | Yes | Host-permission-gated per-plugin secret storage (Tauri IPC only; Section 6.8). |
| `signal` | `AbortSignal` | Yes | Yes | Aborted synchronously before `dispose()` on unload or reload; check after every `await`. |
| `documentObject` / `globalObject` | `Document` / `Window` | Host | Iframe | DOM factory and window global (`ResizeObserver`, timers, `getComputedStyle`). |
| `autoSaveDebounceMs` / `importPluginModule` | `number` / loader fn | Yes | No | Host autosave delay and verified Core dynamic module loader. |
| `bridge` | `Readonly<{ on, protocol, request }>` | No | Yes | Low-level `plugin-bridge/1` `MessagePort` handle. |

### Lifecycle, Live Hot-Reload, and Teardown
- **Automatic cleanup:** Host tracks every slot, action, listener, overlay (`overlayController.closeForOwner`), and menu (`contextMenu.closeForOwner`), revokes capabilities (`isAlive() === false`), closes windows, and removes stylesheets even if `dispose()` throws.
- **Live `DEV` hot-reload (`reloadExternalPlugins`):** Host-only `reload_external_plugins` IPC / `POST /api/plugins/reload` (never on `ScopedPluginTransport`) re-scans external plugins and updates `devMode` / `devTrustActive`. When an active external plugin's `packageSha256` changes, `reconcileUiPlugins` flushes `windowShell.registerStateProvider` and `context.state`, snapshots tiled BSP layout and drawers, swaps the iframe, and restores geometry and state in place. Disabling (`active === false`) closes all plugin windows.
- **Post-`await` guards:** Check `if (signal.aborted) return;` after every `await` before mutating DOM or calling host APIs.

## 3. Tile App Shell API (`context.shell`)

Built by `frontend/shell/plugin_api.js` (Core) and bridged by `frontend/plugin-host/iframe_rpc.js` + `iframe_rpc_methods.js` + `sandbox_bootstrap.js` (External).

### Authorization Rules (`isAuthorizedInteractive` & `requireExternalLaunchActivation`)
- **Per-frame `isAuthorizedInteractive` (`frontend/plugin-host/iframe_slots.js`):** Required for user-disruptive calls (`notify`, `openEntity`, `openVaultFile`, `openSystemFile`, `openExternalLink`, `openSettings`, `closeSettings`, `showConfirm`, `showPrompt`, `copyText`, non-Core `focusWindow`/`spawnWindow`/`openFileExternally`, and all 14 mutating `system_fs:write`/`system_fs:trash` RPCs):
  - Frame must be alive (`!disposed`, `!handle.isDisposed()`), attached, visible, and have zero hidden or `inert` ancestors.
  - For `surface === "settings"`: no overlay modal may be open AND the plugin's own Settings tab must be active (`isPluginSettingsTabActive(plugin.id)`). `closeSettings()` for non-Core is allowed strictly while its own tab is active.
  - For other surfaces: no Shell modal may be open (`!isModalOpen()`).
  - For `surface === "window"`: the frame must match the bound `windowId` and `frameId`, its `.tile-window` must be visible and non-`inert`, AND `focusedWindowId === boundWindowId` (preventing unfocused sibling frames of the same plugin from passing checks).
  - For `surface === "top_bar"`: `documentObject.activeElement === iframeElement`.
- **Fail-closed `requireExternalLaunchActivation` (`frontend/plugin-host/iframe_rpc_methods.js`):** Non-Core `shell.openSystemFile`, `shell.openExternalLink`, `nom.openExternalLink`, `file.openExternally`, `transport.openFileExternally`, `call("open_file_externally")`, `copyText`, `clipboard.{copy,cut,read,resolvePasteMenu,executeAction}`, and `systemFs.{openWithApp,openTerminal,setDefaultApp,mountDevice,unmountDevice,ejectDevice}` require BOTH per-frame `isAuthorizedInteractive()` AND active `navigator.userActivation.isActive === true`.
- **Live descriptor re-checks:** `ScopedPluginTransport` (`getLivePluginDescriptor`) and `iframe_rpc_methods.js` (`resolveLivePlugin`) re-verify live plugin status, permissions, and host approvals on every URL resolution, settings access, transport call, and `systemFs` call, failing closed immediately on disablement or revocation (`plugin_disabled` / `permission_denied`).

### 3.1 Slot and Action Registration

| Function | Signature | Bounds, Defaults, and Core vs External Behavior |
| :--- | :--- | :--- |
| `mountWindowSlot` | `(slotId, mountOrOptions) => () => void` | Accepts short `<slot_id>` or `<plugin_id>:<slot_id>` and either `mount(windowContext)` or `{ mount, canRestore?, findWindowForVaultFile?, mobileLabel?, ribbonVisible?, onOpenEntity?, onOpenLink?, onOpenSystemFile?, onOpenVaultFile? }`. Inherits manifest `ui_slot` metadata (`title`, `icon`, `windowMode`, `placement`, `capabilities`, `minWidth`, `minHeight`, `order`, `default`). External matches pre-registered manifest `ui_slot` (with optional per-slot `entry`/`styles`). |
| `registerTopBarStatusItem` | `({ id, mount, order?, title? }) => () => void` | Region B pill. Cap `MAX_TOP_BAR_ITEMS_PER_PLUGIN = 8`; rejects duplicate `(pluginId, id)`. External mounts when `surface === "top_bar"` matches `slotId`. |
| `registerRibbonAction` | `({ id, onClick, title?, tooltip?, icon?, order?, placement?, isActive? }) => () => void` | Region A button. Cap `MAX_RIBBON_ACTIONS_PER_PLUGIN = 8`; `"bottom"` is Core-only. External binds local `slot:action` handler. |
| `registerSettingsSection` | `({ id?, title?, description?, icon?, order?, mount, onActivate? }) => () => void` | Rejects empty, duplicate, or reserved built-in tab IDs (`appearance`, `vault_storage`, `file_handling`, `context_menu`, `actions`, `server`, `plugins`). Mounts under the `Core plugins` (Core) or `Plugin options` (External) Settings sidebar group. External auto-namespaces `${pluginId}:${slot.id}` and auto-sizes iframe via `surface.reportHeight` (`120..2400px`). |
| `registerAction` / `registerCommand` | `(spec: ShellActionSpec) => () => void` | Zero extra manifest permissions. Registered actions surface in Fast Switcher, Command Palette, context menus, and the Central `Actions` Overview (`Settings -> Actions`: search, owner/context filters, shortcut collision badges, Ribbon/Clipboard/Command/Shortcut source kinds, close-before-run global execution, expandable copyable inspect metadata). Supports global (`contexts: ["global"]`) and contextual actions (`contexts`, `shortLabel`, `danger`, `menuGroup`, `menuOrder`, `routing?: "focused_window" \| "spawn_or_focus"`, `slotId?`, `whenContext`, Core-only dynamic callbacks). Core bounds: `id <= 128`, `title <= 120`, `shortLabel <= 32`, `category <= 64`, `description <= 200`, `<= 12` keywords (`<= 48`), `shortcut <= 32`. External bounds: `id` `/^[a-z0-9:_-]+$/` (`<= 64`, auto-prefixed `${pluginId}:`), `title <= 80`, `category <= 40`, `description <= 160`, `<= 8` contexts/predicates/keywords (`<= 32`), shared plugin cap `MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32` (`too_many_requests`). External uses ref-counted multi-iframe coordination in `iframe_slots.js` and receives host-only `shell:command-run`. |
| `listActions` | `(filter?) => ReadonlyArray<ShellActionSnapshot>` | Core-only frozen action snapshots across contexts (not exposed over iframe RPC). |

### 3.2 Window Management and Routing

| Function | Core / External Return | Authorization and Behavioral Contract |
| :--- | :--- | :--- |
| `spawnWindow(typeId, opts?)` | `string \| null` / `Promise<string \| null>` | Spawns tile or focuses existing `windowMode === "single"`. Non-Core requires `isAuthorizedInteractive()`, restricts `typeId` to own plugin, ignores foreign `targetWindowId`/`workspaceId`, and caps at `MAX_WINDOWS_PER_EXTERNAL_PLUGIN = 8` (host caps: `16`/workspace, `48` total). |
| `focusWindow(windowId)` | `boolean` / `Promise<boolean>` | Focuses window (switching workspace if needed). Non-Core requires `isAuthorizedInteractive()` and ownership of `windowId`. |
| `closeWindow(windowId)` | `Promise<boolean>` | Runs `onBeforeClose`, captures `onCaptureCloseState`, closes tile, shows Undo toast. Non-Core restricted to own windows. |
| `getFocusedWindowId()` / `getOpenWindows()` | Sync / `Promise` | Non-Core sees only own focused window ID and own open windows (`{ dirty, icon, pluginId, title, typeId, windowId, workspaceId }`). |
| `openEntity(entityId, blockId?, opts?)` | `boolean` / `Promise<boolean>` | Routes via `nom_entity_host` (prefers active workspace, else spawns default host). Non-Core requires `isAuthorizedInteractive()` + `file:read`. |
| `openVaultFile(relativePath, opts?)` | `Promise<boolean>` | Runs `CoreApi::open_vault_file` (`Settings -> Files & links`, `external_open`, `file_handler.window_slot`, `vault_file_host` fallback). Non-Core requires `isAuthorizedInteractive()` + `file:read`. |
| `openSystemFile(absolutePath, opts?)` | `Promise<boolean>` | Desktop-only `Settings -> Files & links` routing (`plugin_resolve_system_file_open`). Requires declared + approved `system_fs:read` (and `requireExternalLaunchActivation` for non-Core). Vault-contained regular non-excluded files delegate to `openVaultFile`. Out-of-vault `"external"` requires approved `os:launch` + `userActivation`; winning `onOpenSystemFile` slots receive a bounded read-only `/system-file/<token>` grant (`readBase64()`, `revoke()`, `navigateSibling(-1 \| 1)` via `step_system_file_grant_sibling`); `"none"` revokes grants and returns `false`. |
| `openExternalLink(kind, target, opts?)` | `Promise<boolean>` | Routes `"url"` / reveal-only `"local_path"` via `link-handling` overrides, active `link_handler.window_slot` (`onOpenLink` / host-only `shell:open-link`), or OS handoff. Non-Core requires `requireExternalLaunchActivation`; OS `"external"` launch without approved `os:launch` requires host confirm dialog (fails closed if unavailable). |
| `getActiveEntity()` / `setWindowActiveEntity(winId, info)` | Core sync (N/A External) | Tracks active `.nom` entity across focus shifts (`app-graph`), emitting host-only `shell:active-entity-changed`. Requires `isCore \|\| file:read`. |

### 3.3 Feedback, Modals, Settings, Clipboard, and Events

| Function | Core / External Return | Authorization, Bounds, and Behavior |
| :--- | :--- | :--- |
| `notify(msg, tone?, undo?)` | `void` / `Promise<boolean>` | Floating toast (`4200ms`, `6500ms` for `"error"`). Requires `isAuthorizedInteractive()`. Single-line clamped `<= 280` chars (`2000` pre-RPC). `undo` is Core-only. |
| `showConfirm(spec)` / `showPrompt(spec)` | `Promise<boolean>` / `Promise<string \| null>` | Modal dialog (`#app-shell` `inert`, focus trapped). Requires `isAuthorizedInteractive()`. External cap: `1` concurrent modal (`too_many_requests`), `title <= 160`, `body <= 2000`, labels `<= 80`, prompt defaults `<= 512`. `selectStem` works in both; `validate` is Core-only. |
| `copyText(text)` | `Promise<boolean>` | Writes UTF-8 (`<= 1 MiB`, no NUL) to Shell + native OS clipboard. Requires `clipboard:write` (hash-pinned for External) + `isAuthorizedInteractive()`; non-Core also requires `userActivation`. |
| `clipboard` (`Readonly<ShellClipboardApi>`) | Sync `getInfo`, `getCutState`, `onCutStateChange`, `resolvePasteMenuSync`; async `write`/`read`/`clear`/`consumeCut`/`registerAction`/`resolvePasteMenu`/`executeAction` | Host-brokered typed clipboard (`STRAT-PLUGIN-025`). `write`/`clear` require `clipboard:write`; `read`/`resolvePasteMenu`/`executeAction` require `clipboard:read` (non-Core requires hash-pinned approval + `isAuthorizedInteractive()` + `userActivation`). `getInfo()` omits raw payloads; `cutKeys` (`<= 256`) and `getCutState()` are strictly `sourcePluginId`-private. `registerAction` caps External at `MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN = 16` plugin-scoped (auto-prefixed `<plugin_id>:`). External `resolvePasteMenu*`/`executeAction` isolate callers to own actions and apply `sanitizeExternalSurfaceContext`. |
| `media` (`Readonly<ShellMediaApi>`) | Sync `registerSession`, sync/Promise `getActiveSession` | Entity-blind global Media Link coordinator (`frontend/shell/media_link.js`, `os_media_session.js`). Enforces strict single active playback across all workspaces, tiles, and embedded blocks (new `playing: true` immediately invokes `onPause` on competing sessions), drives the Top Bar Media Link pill and jump-to-source routing (exiting competing fullscreen tiles), and syncs with `navigator.mediaSession` + Linux native MPRIS2 D-Bus. External plugins may only bind sessions to their own `windowId` (cap `8`/plugin), receive sanitized `getActiveSession()` omitting foreign IDs, and receive transport actions via `shell:media-session-command`. |
| `openSettings(tabId?)` / `closeSettings()` | `void` / `Promise<boolean>` | Requires `isAuthorizedInteractive()`. Non-Core `openSettings` normalizes to `${pluginId}:${tabId}` (own tab only); `closeSettings` requires own tab active. |
| `on(event, fn)` / `emit(event, payload?)` | `() => void` / `void \| Promise<boolean>` | `on` auto-disposes on unload (Section 8). `emit` rejects with `permission_denied` on all `RESERVED_SHELL_EVENT_PREFIXES` (`clipboard:`, `core:`, `logging:`, `memory:`, `nom:`, `session-state:`, `shell:`, `slot:`, `system-fs:`, `vault:`, `window:`), `RESERVED_SHELL_EVENT_TOPICS` (`file-handlers:changed`, `index:rebuilt`, `link-handlers:changed`, `plugins:changed`, `settings:changed`, `theme:changed`, `workspace:changed`), and External `logging:changed`. |
| `createIcon`, `getTheme`, `getVaultEpoch` | Sync in Core & External | Zero-RPC synchronous helpers in External iframes (serialized monochrome icon map, `"dark" \| "light"`, monotonic vault epoch). |
| `getVaultSnapshot()` / `getPlatformCapabilities()` | Sync / `Promise` | Frozen clones. `getVaultSnapshot` requires `file:read` (`vaultPath` omitted for External). |
| `watchVault(optsOrCb, cb?)` | `() => void` | Coalesced vault watcher (`debounceMs` default `120`, max `10_000`, optional `extensions`/`paths`, bulk overflow -> `"full"`, `vaultEpoch` + `signal` guards). |

### 3.4 Core-Only Shell Functions (`origin === "core"`)
Undefined in External sandboxes; no-op/throw after revocation:
- **Overlays & Menus:** `showDialog`, `showPopover`, `openContextMenu` (merges cross-plugin actions), `showContextMenu`, `isModalOpen`, `isContextMenuOpen`, `isNodeInContextMenu`.
- **Chrome & Vault:** `setTheme`, `toggleTheme`, `refreshRibbon`, `openVault`, `openVaultSwitcher`, `rebuildIndex`.
- **Bridge Diagnostics (`log:read` / `log:manage`):** `getBridgeDiagnosticsSnapshot()` (metadata-only RPC timing, `req/s`, denials, `context.state` quotas, on-demand `host:diagnostics-probe` `blob:` handle counts) and `clearBridgeDiagnostics()`.
- **Handler Hosts:** `shell.nomViews` (`resolve*Handler`, `mountEntityView`, `mountBlockView` validating `isGenuineHostContainer`) and `shell.fileViews` (`mountPluginHostView`, `renderBinaryUnsupportedView`, `renderRawTextFileView`, `setAlwaysOpenExternally`).

## 4. Per-Window Mini-Shell API (`windowContext` and `windowShell`)

`mountWindowSlot(slotId, mount)` passes frozen `{ container, launchParams, restoredState, signal, windowId, workspaceId, windowShell }`. Moving, splitting, maximizing, or switching workspaces never reparents DOM or reloads iframes.

![Inside a Tile Window: mini-shell anatomy, STRAT-UI tokens, context.ui, and z-index tiers](../assets/window-mini-shell-and-ui-kit.svg)

| Method | Signature | Core Behavior & Bounds | External Iframe Delta |
| :--- | :--- | :--- | :--- |
| `setTitle` / `setSubtitle` | `(str \| null) => void` | Single-line sanitized `<= 128` chars (subtitle hidden `<= 459px`, searchable in Fast Switcher). | Microtask-coalesced RPC (`<= 160` at RPC, `128` at store). |
| `setIcon` / `setDirty` / `setHeaderBadge` | `(icon)` / `(bool)` / `(text, tone?)` | Icon `<= 32` chars (`"plug"` fallback); badge `<= 32` chars (`"info"` fallback tone). | Microtask-coalesced RPC. |
| `setHeaderActions` | `(items) => void` | Genuine `documentObject` `HTMLElement`s (no ancestors/Shell chrome), cap `MAX_HEADER_ACTIONS = 6`, `max-width: 40%`. | Up to `6` structured `{ id, icon?, label?, title?, pressed?, onClick? }` descriptors; clicks return via `window:header-action`. |
| `registerDrawerView` | `(side, spec) => () => void` | `Object.hasOwn` side check (`left`/`right`/`bottom`), `title <= 128`, cap `MAX_DRAWER_VIEWS_PER_SIDE = 12`, sorted `(order, id)`, `default: true`, lazy mount, keep-alive panes (`onActivate`). | Rendered locally inside iframe; mirrors `{ availability, state, drawerMode }` via `windowShell.syncDrawers` RPC. |
| `setDrawerOpen` / `activateDrawerView` | `(side, open \| viewId) => void` | Overlay mutual exclusion + `centerColumn.inert = true`; updates target window only (never alters future-window type defaults). | Toggles local drawer and syncs host toggles. |
| `getMetrics` | `() => { drawerMode, height, sizeClass, width }` | Live dimensions (`wide >= 760`, `medium >= 520`, `compact < 520`). | Cached iframe metrics updated on `resize` (RPC also available). |
| `focus` / `close` | `() => void` | Focuses tile or runs interactive close (`onBeforeClose`, Undo toast). | RPC (`focus` requires per-frame `isAuthorizedInteractive`). |
| `getPresentationMode` / `setPresentationMode` / `exitPresentationMode` / `onPresentationModeChange` | Sync get/subscribe, `Promise<WindowPresentationMode>` transitions | 4-tier zero-reparent presentation modes (`normal`, `pane-full`, `app-fullscreen`, `os-fullscreen`) with per-window previous-mode `Escape` history. Core plugins may pass `{ suppressShellExitControl: true }` when providing overlay chrome. | Bridged via `windowShell.*PresentationMode` RPC and `window:presentation-mode` host event; Shell always keeps its hover-reveal exit pill active for external iframes. |
| `onBeforeClose` / `onCaptureCloseState` | `(fn) => () => void` | Sequential close guard (strict `false` cancels; skipped on unload/vault close) and Undo close-state snapshot. | Host queries iframe via reverse-RPC (fail-open on disconnect/timeout; `host:capture-close-state`). |
| `onExternalFileDrop` | `(fn) => () => void` | Fallback frozen OS drop `{ clientX, clientY, paths, windowId }` while `!isModalOpen()` when no `registerDropTarget` handles the OS drop. | Bridged via `window:external-file-drop` (adds iframe-local `localX`/`localY` when coordinates are finite). |
| `startDrag` / `registerDropTarget` | `(ev, spec)` / `(spec) => () => void` | Cross-window and inbound OS typed drag (`STRAT-PLUGIN-024`): `thresholdPx` `0..48` (default `6`), `450 ms` workspace pill hover, `sourceOrigin: "internal" \| "os"`, multi-selection batches (`MAX_TRANSFER_ENTRIES = 256`, auto-inferred `itemCount`/`preview.count`), frozen `hints <= 16 KiB`, `samePluginMeta <= 32 KiB`, combined `payload` + optional `dataByType` `<= 256 KiB`, cap `8` types / `8` targets per window, default-deny, hover omits `payload`/`dataByType`/OS paths and cross-plugin `samePluginMeta`. | `sandbox_transfer.js` + `windowShell.startTransferDrag` / `setDropTargetConfig`; iframe-viewport coords (including inbound OS drags); `250 ms` over / `15 s` drop timeouts. |
| `registerClipboardTarget` | `(spec) => () => void` | Focused-window Cut/Copy/Paste target (`accepts?`, `onCopy?`, `onCut?`, `onPaste?`, `priority?`, cap `8`/window). | Syncs flags via `windowShell.setClipboardTargetConfig`; answers `host:clipboard-target-op`. |
| `registerStateProvider` | `(provider) => () => void` | Window-scoped disposable state in `state/workspace.json`, pruned on user close, isolated from `settings`/`top_bar`. | Debounced `150 ms` via host-pinned `windowShell.state.save` RPC (ignores iframe `windowId`); absent on non-window surfaces. |

### Transfer Vocabulary & Layout Containment Invariants
- **Shared transfer/clipboard types (`STRAT-PLUGIN-024`/`025`):** `"stratomicon/nom-blocks"`, `"stratomicon/nom-entities"`, `"stratomicon/system-fs-entries"`, `"stratomicon/vault-files"`, `"text/plain"`, or custom `/^plugin:[a-z][a-z0-9-]{0,31}\/[a-z][a-z0-9._-]{0,63}$/` (`<= 8` types).
- **CSS stacking containment:** `.tile-window` sets `contain: layout paint; isolation: isolate; overflow: hidden; container-type: inline-size;`, keeping `.tile-drawer-scrim` (`9`), overlay `.tile-drawer` (`10`), `.tile-window-hover-sensor` (`14`), and `.tile-window-header` (`15`) above plugin content (`z-index <= 1200`).
- **Breakpoints:** `>= 760px` docks both side drawers (keeping center `>= 250px`); `520..759px` docks 1 side; `< 520px` overlays with `centerColumn.inert = true`. Bottom drawer clamps `100..340px`. `@container` `<= 459px` hides grip/subtitle/maximize/bottom toggle; `<= 319px` hides L/R toggles.

## 5. Built-In UI Kit (`context.ui` / `stratomicon-ui` v`1.0.0`)

Deeply frozen (`version: "1.0.0"`), injected locally (0 RPC) alongside `stratomicon-ui.css` into Host Views, Core plugins/handlers, and External iframes. See [UI Kit Spec](../specs/strat-ui-kit-spec.md), [UI Kit Guide](ui-kit.md), and [`plugin-api-overview.md`](../contracts/plugin-api-overview.md) for full signatures.

| Namespace | Count | Summary & Security/Behavior Invariants |
| :--- | :---: | :--- |
| `components` | 25 | Safe-DOM `.skit-*` factories (`createBadge`, `createBanner`, `createButton`, `createCard`, `createChipList`, `createConfigForm`, `createEmptyState`, `createField`, `createFramedCard`, `createIconButton`, `createInput`, `createKeyValueList`, `createListRow`, `createProgressBar`, `createSearchInput`, `createSection`, `createSelect`, `createStatusPill`, `createSurface`, `createTabs`, `createTextarea`, `createToggle`, `createToolbar`, `createVirtualGrid`, `createVirtualList`). Accept `(documentObject, options)` (External also allows `(options)`), use `textContent`, preserve `.skit-*` classes, block `on*`/`class`/`type`/ARIA attr overrides, and bind listeners to `signal`. Use `createToggle` (`role="switch"`, `.skit-toggle`, `@media (forced-colors: active)`) for all boolean toggles outside `.nom` task checklists. |
| `theme` | 7 | `UI_TOKENS` (30 Tier 2 CSS vars incl. `backdrop`/`scrim`), `UI_Z_INDEX` (plugin ceiling `extensionOverlay: 1200`), `createStyleScope` (`/^[a-z][a-z0-9-]{0,31}$/`), `getActiveTheme`, `readThemeSnapshot` (camelCase), `readToken`, `tokenVar` (allowlisted). |
| `dom` | 17 | `createElement` (blocks executable tags `script`/`iframe`/`svg`/`style`/`object`/`embed`/`link`/`meta`/`base`/`template`/`math`/`applet`/`noscript` and unsafe attrs `on*`/`href`/`src`/`srcdoc`/`style`/`data`/`formaction`), `createSvgIcon` (allowlisted shapes, blocks `url(...)`), `preserveScrollPosition` (depth `<= 64`, `minHeight` lock), batched `appendChildren`/`replaceChildrenSafe` (depth `<= 16`, scroll-preserving default), `composeClasses`, `createKbdBadge`, Shadow-DOM-safe `isEditableTarget`, `readBoundingRect`, `clampNumber`, `SVG_NAMESPACE`, `createDisposableScope`, `observeTileVisibility` (`15_000 ms` grace), `defineNomElement` (auto-reverts chrome to `"default"` on `mode === "edit"` and forwards `trimMemory()` to `mounted.trimMemory()` / `spec.trimMemory`), lossless `patchNomBlockFields`, `formatByteSize`, `splitVaultPath`. |
| `overlays` | 1 -> 11 | `createOverlayService({ documentObject, globalObject?, shell? })`: host-delegated `confirm`/`prompt`, plus local safe-DOM `choose`, `showCustomModal`, `showPopover` (mounted before `spec.mount`), `showShortcutsModal`, `closePopover`, `closeAll`, `isModalOpen`, `isPopoverOpen`, `dispose`. |
| `selection` | 11 | Pure multi-select state primitives (`createSelectionState`, `selectSingle`, `selectRange`, `toggleItem`, `selectAll`, `clearSelection`, `moveCursor`, `reconcileSelection`, `selectByMarqueeRect`, `computeNormalizedRect`, `getSelectedIds`). |
| `shortcuts` | 3 | `createShortcutManager` (Shadow-DOM-safe via `composedPath()[0]`, skips hidden docs and open host modals/menus when `shell` is passed), `buildShortcutSections`, `formatShortcutKey`. |
| `pointerDrag` | 1 -> 5 | `createPointerDragController`: `6px` threshold, `250ms` post-drop click suppression, `rAF` auto-scroll, `Escape` cancel, optional `Ctrl` copy mode. |

## 6. Scoped Data, Settings, Files, Logs, State, and Desktop Host APIs

### 6.1 `context.transport` (`ScopedPluginTransport`)
`ScopedPluginTransport` enforces identity pinning and live permission checks on every call:

- Ignores caller-supplied `pluginId` arguments and re-checks live descriptor status/permissions on every call (`TransportError`: `permission_denied`, `origin_mismatch`, `config_scope_forbidden`, `plugin_disabled`, `unknown_command`, `transport_unavailable`).
- See [`docs/contracts/plugin-api-overview.md`](../contracts/plugin-api-overview.md) for the complete 45-command `transport.call` allowlist and full method signatures.

| Permission / Origin Gate | Capabilities Exposed |
| :--- | :--- |
| **Active plugin (none)** | `kind`, `getActiveSchema`, `pluginLogEvent`/`Batch`, `plugin{Get,Save,Clear}WorkspaceState`, allowlisted `call(command, args)` (45 commands; all others reject `unknown_command`); Core also gets `hasEventStream`, `resolvePluginAssetUrl` (live-checked). |
| **`file:read`** | Query/list/read entities, files, folders, link graph, history snapshots, change groups, XMP file tags, thumbnails, previews, `openVaultFile`, `readVaultFileBase64`, `validateRawNom`. Core also gets `openFileExternally`, `revealFileInExplorer`, and live-checked `resolveVaultFileUrl` / `resolveVaultThumbnailUrl` / `resolveSystemThumbnailUrl`. |
| **`file:read` + approved `os:launch` + `requireExternalLaunchActivation`** | External `openFileExternally(relativePath)` and `call("open_file_externally", ...)`. |
| **`file:write`** | Entity/block/field/change-group/raw-file mutations (`MutationCoordinator` + OCC `expectedRevision`), `plugin*` vault file/folder/XMP-tag CRUD (Core Tauri IPC also gets `pluginImportVaultFile`). |
| **`settings:read` / `settings:write`** | `pluginSettings{Get,Set,SetBatch,Remove}` (live-checked, zero cross-plugin access, Global Store ACLs). |
| **`sync:rules` / `wasm:execute`** | `getSyncRulesFor` / `pluginGetSyncRulesFor`; `invokePluginCommand` (hash-pinned approval for External WASM). |
| **Core only (`origin === "core"`)** | `listPlugins`, `pluginImportVaultFile`, `sync:manage` (WebDAV config/test/trigger/conflicts), `log:read` (logs, lock telemetry, index health), `log:manage` (clear/reset/reveal logs). |

### 6.2 `context.settings` (`PluginSettingsApi`)
Domain-scoped KV store backed by `SettingsService` ([STRAT-CONFIG](../specs/strat-config-spec.md)) across `device`, `vault_local` (`settings.json`), and split synced `vault_shared` (`.stratomicon/settings.nom` and `.stratomicon/settings/plugins/<plugin_id>.nom`):

- **Strict isolation:** Zero cross-plugin read/write access for Core and External (no `pluginId` parameter exists). Omit `global` for own `plugin:<id>` space; pass `{ global: "<domain>" }` for allowed Global Store domains (External: read-only `global`/`editor`; Core: manifest `global_read_domains`/`global_write_domains`, never `plugins`/`vaults`).
- **Safety & quotas:** Secret-like and prototype keys are rejected everywhere; vault writes enforce `expectedVaultEpoch` (`stale_vault_epoch`); External quotas cap at `64 KiB` local and `16 KiB` synced (`settings_quota_exceeded`).

| Method | Permission | Contract |
| :--- | :---: | :--- |
| `get(key?, opts?)` / `getAll(opts?)` | `settings:read` | Defaults to `"effective"` (`env > vault_local > vault_shared > device > default`); pass `{ bucket }` or `{ view }` for exact single-bucket reads (`vault_not_open` if closed). |
| `set(key, val, opts?)` / `setBatch(entries, opts?)` / `remove(key, opts?)` | `settings:write` | `bucket` defaults to `"device"`; atomic `setBatch` accepts entry array or `{ [k]: v \| null }`; attaches `expectedVaultEpoch` automatically on vault buckets. |
| `watch(cb, opts?) => () => void` | `settings:read` | Subscribes to `core:settings:changed` + `core:resync`, microtask-coalesces bursts, discards stale generations/`vaultEpoch`, passes frozen entries + `{ bucket, keys, reason, scope, vaultEpoch }`, auto-disposes on `signal`/unmount. |

### 6.3 `context.files` (`PluginFilesApi`)
Vault mutations require `file:write` and run through `MutationCoordinator`; tag reads and `createMediaUrlPool` require `file:read` (or read-only system grants):
- **File & folder CRUD:** `copyFolder`, `copyVaultFile`, `createBinaryVaultFile` (forbids `.nom`; Core cap `MAX_VAULT_BINARY_BYTES`, External iframe additionally bounded by `1 MiB` RPC cap ~768 KiB raw), `createRawTextFile`, `deleteFolder`, `deleteVaultFile`, `moveFolder`, `moveVaultFile`, `renameFolder`, plus **Core-only Tauri IPC** `importVaultFile` (forbids symlinks/`.nom`). Single-file `moveVaultFile`, `copyVaultFile`, `deleteVaultFile` (and `.nom` entity moves/deletes) transparently carry paired companion `.xmp` sidecars (`<file>.xmp` or unambiguous `<stem>.xmp`) for any non-`.xmp` vault file.
- **XMP image tags:** `getVaultFileTags`, `listVaultFileTags`, `setVaultFileTags`, `batchUpdateVaultFileTags` (`<= 256` paths/call).
- **Media pool:** `createMediaUrlPool(opts?)` (`acquire`, `acquireBlobFallback`, `trimMemory`, `getStats`, `dispose`). Sources support optional `maxBase64Bytes` (pre-decode and decoded byte ceiling) and `validateDecodedBytes(bytes, payloadMime)` magic-byte verification (blocking active HTML/XHTML/XML/JS and unverified SVG blobs); without a validator, active HTML/JS/SVG/XML MIME types downgrade to `application/octet-stream`. Owned `blob:` URLs revoke automatically on `trimMemory()` or `signal` abort.

### 6.4 `context.log` (`PluginLogApi`) & 6.5 `context.state` (`PluginStateApi`)
- **`context.log` (0 permissions):** `debug`/`info`/`warn`/`error`/`event`, `batch(entries)` (`<= 32` entries), and `withContext(defaultFields)`. Stamped `PLUGIN:<plugin_id>`, rate-limited `128/s`, core-redacted, `7`-day/`5`-file retention.
- **`context.state` (0 permissions):** `registerProvider`, `markDirty` (debounced `450 ms` Core / `150 ms` External; gated during vault restore), `load`, `save` (defaults `expectedVaultEpoch`, returns `Promise<boolean>`), `clear`, `isEnabled` (synced via `session-state:changed`). Stored per vault in `state/workspace.json` (`256 KiB` Core / `64 KiB` External; never synced; never store secrets or unsaved buffers).

### 6.6 `context.systemFs` (`SystemFsHostApi`)
Desktop Tauri IPC only (`cfg(not(target_os = "android"))`; omitted on HTTP/MCP/Android):

- **Approval & feature detection:** Every gated method requires manifest declaration AND hash-pinned `approvedHostPermissions`, re-checks live approvals on each call, and is omitted when unavailable (`typeof context.systemFs?.listDirectory === "function"`).
- **Activation & focus gates (`iframe_rpc_system_fs.js`):** Non-Core `openWithApp`, `openTerminal`, `setDefaultApp`, `mountDevice`, `unmountDevice`, and `ejectDevice` enforce `requireExternalLaunchActivation`; all 14 mutating `system_fs:write`/`system_fs:trash` RPCs require per-frame `isAuthorizedInteractive()`. Protected OS mounts and fixed drives are rejected (`system_fs_device_busy` on busy mounts).

| Permission Gate | Methods |
| :--- | :--- |
| **Unconditional** | `getCapabilities()` (all-false fallback on HTTP/Android). |
| **Any `system_fs:*`** | `cancelJob(jobId)`, `onJobProgress(handler) => () => void` (opt-in via non-empty `options.jobId` on `copyEntries`, `moveEntries`, `deletePermanently`, `compressEntries`, `searchDirectory`, `extractArchive`, `measureDirectorySize`, `setPermissions`; throttled `50 ms`, immediate phase transitions, owner-scoped with `pluginId` stripped). |
| **`system_fs:read`** | `listPlaces`, `getDiskSpace`, `listDirectory`, `statPath`, `measureDirectorySize`, `searchDirectory`, `listRecents`, `watchDirectory`, `unwatchDirectory`. |
| **`system_fs:write`** | `createDirectory`, `createFile`, `createSymlink`, `renameEntry`, `moveEntries`, `copyEntries`, `deletePermanently`, `compressEntries`, `extractArchive`, `setExecutable`, `setPermissions`. |
| **`system_fs:trash`** | `trashEntries` (returns Trash IDs in order), `listTrash`, `restoreTrashEntries`, `emptyTrash`. |
| **`system_devices:read` / `manage`** | `listDevices`, `watchDevices`, `unwatchDevices`; `mountDevice`, `unmountDevice`, `ejectDevice` (implies `read` when declared). |
| **`os:launch`** | `listOpenWithApps`, `openWithApp`, `setDefaultApp`, `openTerminal`. |

### 6.7 Central Thumbnails (`context.thumbnails`) and Tier B Previews (`context.previews`)
Shared central visual thumbnail and structured preview service (`ADR-0004`, `STRAT-PLUGIN-026`) for `{ kind: "vault", relativePath }` (`file:read`, `core.excluded_paths` -> `path_excluded`) and desktop Tauri `{ kind: "system", path }` (approved `system_fs:read`, zero symlinks, bounded `512`-entry LRU grant tokens).

| API Member | Contract & Limits |
| :--- | :--- |
| `thumbnails.request(opts)` | Discrete buckets `sm` (`64px`), `md` (`256px` default), `lg` (`512px`), `xl` (`1024px`); optional `preserveAnimation` (`<= 8 MiB` safe animated GIF/WebP/APNG only, never SVG/HTML), `signal`, `cacheBustToken`. Returns `{ status: "ready", url, width, height, sourceWidth, sourceHeight, contentType, animated, cacheHit, etag, providerId, release() }` or `{ status: "unsupported", animated, mimeType }`. Always invoke `release()`. |
| `thumbnails.bindImage(img, opts)` | Managed `IntersectionObserver` (`rootMargin: "200px"`) `<img>` controller setting `data-thumbnail-state`, `data-thumbnail-animated`, `data-thumbnail-provider`, `data-thumbnail-error-code`; supports `dispose`, `reload`, `restoreIfTrimmed`, `trimMemory`, and `visibilitychange` auto-restore. |
| `thumbnails.createPool(opts?)` | Bounded singleflight ref-counted LRU pool (`maxConcurrent` `1..=8` default `4`, `maxEntries` `16..=512` default `128`) exposing `acquire`, `prefetch`, `bindImage`, `trimMemory`, `getStats`, `dispose`. Auto-trims on host `memory:trim` and disposes on `signal` abort/unmount. |
| `thumbnails.trimMemory()` | Detaches managed `<img>` sources, trims pools, cancels `"low"` prefetches, and revokes owned `blob:` URLs for this plugin only. |
| `previews.inspect({ target })` | Pure-data `FilePreview` (0 OS thumbnailer / 0 WASM): `kind` (`archive\|audio\|binary\|document\|folder\|image\|pdf\|text\|video`), `title`, `fileName`, `mimeType`, `sizeBytes`, `thumbnailSupported`, `animated`, `width`/`height`, `coverRelativePath`, `excerptLines` (`<= 16` lines or `<= 20` names), `metadata` (`<= 12` items). |

**Strict Thumbnail Error Codes (Zero Silent Fallback):**

| Error Code | HTTP | Meaning & Expected UI Handling |
| :--- | :---: | :--- |
| `status: "unsupported"` / `thumbnail_unsupported_type` | `422` | No WASM provider or OS thumbnailer (OS backends strictly block `image/svg+xml`); render neutral filetype placeholder (Core UIs may render `<= 4 MiB` vault `.svg` directly in sandboxed `<img>` with local URL allowlisting and `<svg>` magic validation on Blob fallback). |
| `thumbnail_os_backend_unavailable` / `thumbnail_os_backend_failed` | `503` / `502` | OS backend unavailable or failed; show error state (never fall back to raw bytes). |
| `thumbnail_provider_failed` / `thumbnail_invalid_output` | `502` | WASM provider failed or produced invalid/oversized PNG (`> 2 MiB` `sm`/`md`/`lg`, `> 4 MiB` `xl`). |
| `thumbnail_timeout` / `thumbnail_too_large` | `504` / `413` | Wall-clock timeout (offer retry) or source exceeds `thumbnails.max_source_file_mb` (default `50 MB`). |
| `invalid_thumbnail_bucket` / `path_excluded` | `400` / `403` | Invalid size token or vault path matched `core.excluded_paths`. |
| `system_fs_unavailable` / `host_permission_approval_required` | N/A | Desktop `system` target on HTTP/Android or missing approved `system_fs:read`. |

- **Custom WASM `thumbnail_provider`:** Declare `wasm` (`commands render_thumbnail`) + `thumbnail_provider` (`extensions`/`mime_types`, `wasm_command`, `priority`, `supports_system_files`) with `wasm:execute`.
- **WASM thumbnail budget:** Runs under `WasmSandboxLimits::for_thumbnail()` (`32 MiB` RAM, `25M` fuel, `32 MiB` file read, `64 KiB` input, `6 MiB` output), returning `{ status: "unsupported" }` or `{ status: "ok", format: "png" | "rgba", bytesBase64, ... }`.

### 6.8 Isolated Per-Plugin Secret Storage (`context.secrets`, `STRAT-PLUGIN-027`)
Tauri IPC only (excluded from HTTP and MCP -> `transport_unavailable`):

- **Independent host permissions:** `secrets:read` and `secrets:write` are independent (hash-pinned for External; `write` NEVER implies `read`). Host pins `pluginId` immutably (`sandbox_secrets.js`, `secrets.*` RPC ignores iframe `pluginId`).
- **Storage & fallback:** Backed by native OS keyring under injective `v1:plugin:<plugin_id>:<scope>:...` with bounded zero-disk RAM fallback (`64`/plugin, `512` total -> `plugin_secret_limit_exceeded`), dynamic log redaction, and shutdown wipe.

| Method | Permission | Bounds & Behavior |
| :--- | :---: | :--- |
| `set(key, value, opts?)` | `secrets:write` | `key` `1..=64` `[a-z0-9][a-z0-9._-]*` (no `..`, `:`, `/`); `value` `1..=4096` UTF-8 bytes (no NUL/CR/LF); `scope` `"vault"` (default) or `"device"`. Returns `CredentialStorageStatus`. |
| `get(key, opts?)` / `has(key, opts?)` | `secrets:read` | Returns own secret string (`null` if absent) or boolean existence. |
| `delete(key, opts?)` | `secrets:write` | Removes from keyring and RAM cache (tracks deferred delete when keyring is locked). |
| `getStorageStatus(opts?)` | `secrets:read` or `secrets:write` | Non-secret `{ backend, fallbackActive, fallbackReason, persistent }`. |

### 6.9 Isolated Per-Plugin Cache Storage (`context.cache`, `STRAT-PLUGIN-028`)
Available across Core and External plugins (Tauri IPC and opt-in HTTP `/api/plugins/cache/*`; excluded from MCP):

- **Permissions & sandboxing:** `cache:read` and `cache:write` are standard non-host-privileged permissions. Host binds `pluginId` immutably (`sandbox_cache.js`, `cache.*` RPC ignores iframe `pluginId`); zero cross-plugin access exists.
- **OS-native roots & lifetimes:** `scope: "persistent"` (default) writes to `<LOCAL_CACHE>/vaults/<vault_id>/plugins/<plugin_id>/`; `scope: "temp"` writes to `<LOCAL_TEMP>/<session_id>/vaults/<vault_id>/plugins/<plugin_id>/` (purged on exit + stale-session GC).
- **Bounds & guards:** Keys `1..=128` ASCII `[A-Za-z0-9._:-]` (no leading `.`/`-`, no `..`, no Windows reserved names); payloads `<= 8 MiB` Core / `<= 2 MiB` External (`Uint8Array` or Base64 string, `cache_entry_too_large`; bad Base64 -> `invalid_binary_content`); quotas `128 MiB` Core / `32 MiB` External (`1_024` entries/namespace), `256 MiB` vault persistent total, `128 MiB` vault temp total (`cache_quota_exceeded`); mutating calls attach `expectedVaultEpoch` automatically.

| Method | Permission | Behavior |
| :--- | :---: | :--- |
| `get(key, opts?)` | `cache:read` | Returns `{ key, scope, contentType, sizeBytes, updatedUtc, dataBase64 }` or `null`. |
| `put(key, data, opts?)` | `cache:write` | Stores Base64 string or `Uint8Array` with optional `{ scope, contentType, expectedVaultEpoch }`; returns entry metadata. |
| `delete(key, opts?)` / `clear(opts?)` | `cache:write` | Deletes one key or clears `"persistent"`, `"temp"`, or `"all"` own entries (`expectedVaultEpoch`-guarded). |
| `list(opts?)` / `stats()` | `cache:read` | Lists own entry metadata (optional `{ prefix, scope }`) or returns own persistent/temp byte and entry counts. |

## 7. `.nom` Entity/Block Handlers and File Handlers

Handler-only plugins omit `ui_slot` and load lazily with `?v=<sha12>` only when a matching entity, block, or file opens:

- **`.nom` Handler Custom Elements (`NomHandlerViewContext`):** Export `registerNomComponents(globalObject, ui)` (plus optional `disposePluginRuntime()` / `trimPluginMemory()`) and use `ui.dom.defineNomElement(...)` or implement `setPluginContext`, `updateNomContext`, and `disconnectedCallback`.
  - Context: frozen `{ clipboard, handler, log, nom, pluginId, previews, resolveAssetUrl, settings, signal, thumbnails, transport, ui }` (`resolveAssetUrl` returns `null` in External iframes).
  - Least-privilege redaction: External `nom_block` omits `file` and redacts `detail` to `{ entityDirective, entityId, revision, title }`. Core-only `onCopyText`, `onOpenPluginSettings`, `mountChildBlock`, `resolveChildBlockHandler`, and `resolveInactiveChildBlockHandler` are stripped.
  - Embedded child block slots (`embed_blocks true`): Host-realm Core Top-Level Block handlers receive `nom.embedded === false`, `nom.mountChildBlock(container, childBlock, options)`, `nom.resolveChildBlockHandler(directive)`, and `nom.resolveInactiveChildBlockHandler(directive)`. Mounted embedded children receive `nom.embedded === true`, run through `shell.nomViews.mountBlockView` (keeping External handlers inside `<iframe sandbox="allow-scripts">`), cap embed depth at `1`, reject self-embedding, suppress `onRegisterCardChrome`, and pin `kind: "sub_block"` with `modified: null` on mutations.
  - Ownership & safety: `app-docs` binds `onInputBlock`/`onMutateBlock` strictly to the host-captured `block.id` and pins `entity.id`/`directive`/`nomVersion` on file mutations. Over `plugin-bridge/1`, `onMutateBlock`/`onMutateFile`/`onCommitInline` return exact `boolean` persistence results; edit callbacks fail closed when `readOnly === true`; `#plugin-root` auto-reports height (`48..2400px`) via `ResizeObserver`.
- **Non-`.nom` File Handlers (`PluginFileHostContext`):** Implement `setPluginContext` and `disconnectedCallback`. Context: frozen `{ file: { fileName, relativePath, sizeBytes }, handler, hasWasm, log, pluginId, previews, settings, signal, syncRules, thumbnails, transport, ui, wasmEnabled, openExternally? }`. External `openExternally()` requires `file:read`, approved `os:launch`, and `requireExternalLaunchActivation`.

## 8. Shell Event Bus and `CoreEvent` Delivery (`shell.on`)

External plugins receive only allowlisted topics:

- Host lifecycle & UI: `"theme:changed"`, `"memory:trim"`, `"session-state:*"`, `"vault:epoch"`, `"core:resync"`, `"clipboard:changed"`, source-only `"clipboard:consumed"`/`"clipboard:cut-changed"`, and iframe-local `"resize"` / `"slot:activate"` / `"slot:action"`.
- Permission-gated & host-only: owner-scoped `"system-fs:job-progress"`, host-only `"shell:command-run"` and `"shell:open-link"`, and permission-filtered `"core:event"` / `core:*`.

### 8.1 Host Shell Events

| Event Name | Payload Shape | Core | External |
| :--- | :--- | :---: | :---: |
| `theme:changed` | Core `{ theme }`; External `{ theme, tokens, motion }` (single interface scale, zero `data-density`) | Yes | Yes |
| `session-state:changed` | `{ enabled: boolean }` | Yes | Yes |
| `vault:opened` / `index:rebuilt` | `VaultSnapshot` / `{ stats }` (awaited in Core) | Yes | Via sanitized `core:*` |
| `settings:changed` / `plugins:changed` | `SettingsSnapshot` / `{ plugins }` | Yes | Via scoped `core:*` |
| `file-handlers:changed` / `link-handlers:changed` / `window:focused` / `logging:changed` | Host preference, focus, or logging snapshots | Yes | No |
| `shell:open-entity` / `shell:open-vault-file` / `shell:external-file-drop` | Host routing or OS drop payload | Yes | No |
| `shell:open-link` | `{ kind, label, newWindow, target, windowId }` | Yes | Yes (target window only) |
| `clipboard:changed` / `clipboard:consumed` | Metadata-only `ClipboardInfo` / source-only cut commit notice | Yes | Yes (`consumed` source-only) |
| `system-fs:job-progress` | Frozen `SystemFsJobProgress` (`pluginId` stripped) | Owner + `system_fs:*` | Owner + `system_fs:*` |
| `resize` / `slot:activate` / `slot:action` | `{ width, height }` / `{ slotId }` | No | Yes (iframe-local) |

### 8.2 Core Event Stream (`core:event` and Mapped `core:*` Topics)

| External Permission Gate | Mapped Topics Delivered to External Iframes |
| :--- | :--- |
| **None (sanitized)** | `core:vault:opened`, `core:vault:closing`, `core:vault:closed`, `core:index:rebuilt`, `core:index:health_changed`, `core:plugins:changed`, `core:resync` |
| **`file:read`** | `core:entity:{created,updated,moved,deleted}`, `core:folder:{created,renamed,deleted}`, `core:file:{changed,moved}`, `core:file-tags:updated`, `core:change_group:updated` |
| **`settings:read` + readable scope** | `core:settings:changed` (own `plugin:<id>`, `global:global`, `global:editor` only) |
| **Approved `system_fs:read` / `system_devices:read`** | Owner-only `core:fs:changed` / `core:devices:changed` (`ownerPluginId` verified and stripped) |
| **Never delivered to External** | `logs_*`, `sync_*`, `vault_registry_changed` |

## 9. `plugin-bridge/1` Protocol Bounds and Rust Host Security

### 9.1 Sandbox Handshake, CSP, Recovery, and Limits
- **Handshake & slim bootstrap:** `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` with `#nonce=<32-hex CSPRNG>`. Under Tauri (`resolveSandboxFrameUrl`), loads static `/sandbox` loader (`sandbox:loader-ready` -> single-use `host:bootstrap` -> `sandbox:ready` -> `host:init` with `MessageChannel.port2`); HTTP/browser mode falls back to a revoked host `blob:` bootstrap. Both pin SHA-256 CSP (`default-src 'none'; script-src ... 'sha256-...' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'`). Non-`"window"` surfaces (`top_bar`, `settings`, `nom_block`, `nom_entity`, `file_handler`, `background`) receive a cached slim bootstrap omitting `WindowShell` drawer/transfer controllers to cut parse time and heap overhead, and host asset text, rewritten modules, and module graphs use `ByteBoundedLruMap` caches capped at `8 MiB` each.
- **Error redaction:** Forwards sanitized `{ code, message }` (`<= 512` chars) only for `TransportError`; unexpected exceptions return `{ code: "rpc_error", message: "Plugin RPC operation failed." }`.
- **In-place `"Retry plugin"` / `handle.retry()`:** Verifies live lifecycle (`!disposed`, `!unmounting`, `isAlive()`, `isPluginActive()`, `isCurrentEpoch()`), increments monotonic `sessionGeneration`, swaps the iframe inside `.plugin-sandbox-host` without recreating `WindowShell`, calls `onIframeReplaced`, and runs a fresh handshake.
- **Diagnostics probe:** `host:diagnostics-probe` (`150 ms` timeout) returns metadata-only `{ moduleBlobUrls, thumbnailBlobUrls, thumbnailPoolEntries }` to Core `app-log`.

| Security / Resource Bound | Enforced Limit |
| :--- | :--- |
| Handshake / Graceful unmount timeout | `10,000 ms` / `120 ms` |
| Host / Client RPC timeout | `15,000 ms` / `16,000 ms` (exempt: `shell.showConfirm`, `shell.showPrompt`) |
| RPC rate limit (`O(1)` ring buffer) / Concurrent inflight | `120` req / `1,000 ms` ; `32` host inflight / `128` client pending |
| Max RPC payload / AST nodes / depth / method len | `1 MiB` / `16,384` nodes / depth `16` / `96` chars |
| Concurrent modals / Commands / Clipboard actions (External) | `1` modal / `32` commands (`<plugin_id>:`) / `16` clipboard actions (plugin-scoped) |
| `sandbox:focus`, `sandbox:shortcut`, & `plugin:error` rate limits | `20` / `1,000 ms` each (`plugin:error` `<= 512` chars) |
| Asset / UI-kit CSS streaming fetch limits | `4 MiB` (`10 s`) / `512 KiB` (`4 s`), `redirect: "error"`, in-flight dedup |
| Multi-module ES graph & dynamic `import()` (`plugin.loadModuleGraph`) | Contained `.js`/`.mjs` only, `24 MiB` / `512` files per session, revoked on unmount |
| Forbidden object keys | `__proto__`, `constructor`, `prototype` |

### 9.2 Rust Host Security Invariants (`stratomicon-plugin`, `core`, `app`, `server`)
- **Active-Document CSP, MIME Downgrade, and Capability Grants:** Tauri `stratomicon-plugin://` (`crates/stratomicon-app/src/protocol.rs`) and `axum` (`crates/stratomicon-server/src/http/`) emit `Content-Security-Policy: sandbox; default-src 'none'` (`ACTIVE_DOCUMENT_SANDBOX_CSP`) on HTML/SVG/XHTML/XML across `/vault/*`, `/system-file/*`, `/api/files/raw/*`, and plugin assets, add `Content-Disposition: attachment` on untrusted non-SVG HTML/XHTML/XML responses (keeping `image/svg+xml` inline for sandboxed `<img>` previews), and downgrade JS MIME types on untrusted raw routes (`/vault/*`, `/system-file/*`, `/api/files/raw/*`) to `text/plain; charset=utf-8` + `X-Content-Type-Options: nosniff`. `/sandbox` is `GET`/`HEAD` only (`Cache-Control: no-store`, zero CORS). `/system-file/<token>` (`MAX_SYSTEM_FILE_GRANTS = 64` LRU, Unix `(dev, ino)` swap check) and `/thumb/*` (`512`-entry LRU) enforce WebView-only CORS and immediate revocation on disable/permission revoke/vault switch. `HEAD` and `416` short-circuit with zero body reads.
- **Embedded Server Policy Lock (`409 plugin_policy_locked_by_app`):** When `stratomicon-server` runs in `ServerHostMode::Embedded` inside `stratomicon-app`, HTTP plugin trust and host-permission policy mutations reject with `HTTP 409` (`plugin_policy_locked_by_app`, logging `server.plugin_policy.locked_by_app` at `WARN`).
- **Resilient Policy & Ruleset Isolation:** `set_allow_external_plugins(false)` skips malformed external packages; `open_vault` isolates broken external candidates per package; broken external rulesets fall back to Core-only `CompiledRegistry`; corrupt local `settings.json` resets cleanly while corrupt synced `.stratomicon/settings.nom` or `.stratomicon/settings/plugins/*.nom` fails closed read-only.
- **WASM ABI v2 Hardening:** `MAX_WASM_SETTINGS_MUTATIONS_PER_CALL = 64` and `MAX_WASM_CACHE_MUTATIONS_PER_CALL = 16` with `expected_vault_epoch` (`2 MiB` cumulative `cacheKeys` off-lock prefetch cap, fail-closed pre-commit validation); WASM logs cap fields at `24`; `commit_plugin_command` verifies constant-time `package_sha256` against the live registry; `OpenedScopedFile::open` enforces segment-by-segment non-symlink canonical containment.
