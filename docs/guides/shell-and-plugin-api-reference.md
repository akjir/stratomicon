# Stratomicon Shell and Plugin API Reference

**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))

This reference documents every public function, namespace, event, permission gate, numeric bound, and security boundary exposed by the Stratomicon **Tile App Shell** and **Plugin Runtime**. It covers both **Verified Core plugins** (`app-docs`, `app-sync`, `app-log`, `app-images`, `app-gallery`, `app-graph`, `app-pdf`, `app-table`) and **Sandboxed External plugins** (`<iframe sandbox="allow-scripts">` over `plugin-bridge/1` RPC, Declarative-Only plugins, and `wasmi` ABI v2 modules).

For visual walkthroughs and step-by-step tutorials, see the [Plugin Capabilities and Delivery Guide](plugin-capabilities-overview.md), [Tile Shell Architecture](tile-shell-architecture.md), [Plugin Development Guide](plugins.md), and [UI Kit Developer Guide](ui-kit.md). For machine-readable contracts and derived external SDK summaries, see [`docs/contracts/plugin-api-contract.json`](../contracts/plugin-api-contract.json) and [`docs/contracts/plugin-api-overview.md`](../contracts/plugin-api-overview.md). For normative contracts, see [STRAT-PLUGIN](../specs/strat-plugin-spec.md), [UI Framework](../specs/strat-ui-framework-spec.md), and [UI Kit](../specs/strat-ui-kit-spec.md).

## 1. Execution Models and Entrypoints

Stratomicon enforces strict separation between plugin code and host internals. No plugin may access `window.__TAURI__`, `fetch()`, Shell chrome DOM, sibling plugin state, or raw vault/config files on disk.

![Plugin isolation architecture and uniform abstraction layers](../assets/plugin-isolation-architecture.svg)

![Stratomicon Plugin Capabilities and Host Delivery Map](../assets/plugin-capabilities-and-delivery.svg)

| Execution Model | Manifest Entry | Runtime Isolation | Entrypoint Signature |
| :--- | :--- | :--- | :--- |
| **Declarative-Only** | `ruleset_file`, `view_file` | `DataModelOnly` (0 JS, 0 WASM) | Host compiles `.nom` views directly into `window_mode multi` Tile Windows. |
| **External JS UI** | `ui.entry` + `ui_slot` | `<iframe sandbox="allow-scripts">` (opaque `"null"` origin, SHA-256 CSP, `connect-src`/`worker-src`/`child-src`/`media-src 'none'`, multi-module ES graph + dynamic `import()` loader, `plugin-bridge/1` RPC) | `export async function activate(context)` returning `{ dispose(): void }` or `() => void` (or `export function mount(root, context)`). |
| **External `.nom` / File Handler** | `entity_handler`, `block_handler`, or `file_handler` + `ui.tag_name` | Dedicated `<iframe sandbox="allow-scripts">` per mounted handler | Custom Element (`registerNomComponents(globalObject, ui)` / `ui.dom.defineNomElement(...)` / `customElements.define(tagName, Cls)`) implementing `setPluginContext(ctx)` (or `.pluginContext` setter), optional `updateNomContext(nextNom)`, and `disconnectedCallback()`. |
| **Sandboxed WASM** | `wasm` (`mode: optional \| required`) | Pure-Rust `wasmi` ABI v2 interpreter (fuel cap, `16 MiB` RAM cap, canonical vault-root streaming slices, SHA-256 commit pin) | Exported WASM ABI v2 command/sync functions invoked via `context.transport.invokePluginCommand(...)`. |
| **Verified Core** | Build-time SHA-256 whitelist (`crates/stratomicon-app/build.rs`) | Host Shell realm using the exact same public frozen plugin abstractions (zero hardcoded Shell hooks) | `export async function activate(context)` for UI plugins; Custom Element + optional `disposePluginRuntime()` / `trimPluginMemory()` for lazy handlers. |

## 2. Activation Context (`ShellPluginContext`)

Passed frozen (`Object.freeze`) to `activate(context)` in both Core plugins (`frontend/shell/plugins.js`) and External iframe plugins (`frontend/plugin-host/sandbox_bootstrap.js`).

| Property | Type | Core | External | Purpose and Invariants |
| :--- | :--- | :---: | :---: | :--- |
| `plugin` | `Readonly<PluginDescriptor>` (Core) / 7-field snapshot (External) | Yes | Yes | Frozen plugin metadata (`id`, `name`, `origin`, `permissions`, `approvedHostPermissions`, `uiSlots`, `version`; Core receives full frozen clone of descriptor). Mutations never affect host `state.pluginDescriptors`. |
| `pluginId` | `string` | No (`plugin.id`) | Yes | Verified lowercase plugin identifier string. |
| `shell` | `Readonly<ShellPluginApi>` | Full | 27-method RPC subset | Window and command registration, layout actions, dialogs, toasts, events, theme, and Core-only host helpers (Section 3). |
| `ui` | `Readonly<StratomiconUiApi>` | 7 namespaces | 7 namespaces | Frozen `stratomicon-ui` v`1.0.0` library (`components`, `dom`, `theme`, `overlays`, `pointerDrag`, `selection`, `shortcuts` in both Core and External; Section 5). |
| `transport` | `Readonly<ScopedPluginTransport>` | Yes | Yes | Identity-pinned, permission-checked transport proxy (Section 6.1). |
| `settings` | `Readonly<PluginSettingsApi>` | Yes | Yes | Unified domain-scoped Settings Store API with strict zero-cross-plugin isolation (Section 6.2). |
| `files` | `Readonly<PluginFilesApi>` | Yes | Yes | Vault file and folder mutation API gated by `file:write` (Section 6.3). |
| `log` | `Readonly<PluginLogApi>` | Yes | Yes | Structured diagnostic logger stamped `PLUGIN:<plugin_id>` (Section 6.4). |
| `state` | `Readonly<PluginStateApi>` | Yes | Yes | Disposable per-vault UI session state keyed by `windowId` (Section 6.5). |
| `systemFs` | `Readonly<SystemFsHostApi>` | Yes | Yes | Desktop OS filesystem/launcher API gated by declared + hash-pinned host permissions (Section 6.6). |
| `thumbnails` | `Readonly<PluginThumbnailsApi>` | Yes | Yes | Central OS-docked + WASM-extensible visual thumbnail loader (`request`, `bindImage`, `createPool`, `trimMemory`; Section 6.7). |
| `previews` | `Readonly<PluginPreviewsApi>` | Yes | Yes | Central pure-data Tier B file and folder preview inspector (`inspect`; Section 6.7). |
| `secrets` | `Readonly<PluginSecretsApi>` | Yes | Yes | Strictly isolated, host-permission-gated per-plugin secret storage (`secrets:read` / `secrets:write`, Tauri IPC only; Section 6.8). |
| `signal` | `AbortSignal` | Yes | Yes | Per-activation `AbortSignal`, aborted synchronously before `dispose()` on unload or reload. Pass to all plugin-wide listeners and check after every `await`. |
| `documentObject` | `Document` | Host `document` | Iframe `document` | DOM document factory target; always pass to `context.ui.*` builders. |
| `globalObject` | `Window` / `globalThis` | Host `window` | Iframe `window` | Window global for timers, `ResizeObserver`, and `getComputedStyle`. |
| `autoSaveDebounceMs` | `number \| undefined` | Yes | No | Host-configured editor autosave delay in milliseconds. |
| `importPluginModule` | `(url: string) => Promise<unknown>` | Yes | No | Dynamic ES-module loader for verified Core plugins only. |
| `bridge` | `Readonly<{ on, protocol, request }>` | No | Yes | Low-level `plugin-bridge/1` `MessagePort` handle (`protocol: "plugin-bridge/1"`). |

### Lifecycle, State-Preserving Hot-Reload, and Teardown Rules
- **Return disposer:** Return `{ dispose() { ... } }` or `() => void` from `activate(context)` and from every `mount(...)` callback.
- **Automatic cleanup:** Host tracks every registration (`mountWindowSlot`, `registerTopBarStatusItem`, `registerRibbonAction`, `registerSettingsSection`, `registerCommand`, `shell.on`), closes plugin-owned overlays (`overlayController.closeForOwner`) and context menus (`contextMenu.closeForOwner`), revokes capabilities (`isAlive()` becomes `false`), unloads plugin windows, and removes plugin stylesheets even if a plugin disposer throws.
- **Live `DEV` hot-reload (`reloadExternalPlugins`):** Host-only transport method `StratomiconTransport.reloadExternalPlugins()` (`reload_external_plugins` IPC / `POST /api/plugins/reload`; never exposed on `ScopedPluginTransport`) re-scans external plugins and returns refreshed `PluginDescriptor` records carrying `devMode?: boolean` and `devTrustActive?: boolean`. When `reconcileUiPlugins` detects an active external plugin whose `packageSha256` changed, it flushes live `windowShell.registerStateProvider` and `context.state` values (`sessionStateController.flush({ captureAll: true, immediate: true })`), snapshots open tiled layout (`windowId`, BSP splits, focus, and drawers), hot-swaps the sandboxed iframe, and restores both tiled geometry and per-window state in place. Disabling a plugin (`active === false`) closes and unregisters all of its windows.
- **Post-`await` guards:** Always check `if (signal.aborted) return;` (or `windowContext.signal.aborted`) after every `await` before mutating DOM or calling host APIs.

## 3. Tile App Shell API (`context.shell`)

Frozen capability namespace built by `frontend/shell/plugin_api.js` (Core) and bridged by `frontend/plugin-host/iframe_rpc.js` + `frontend/plugin-host/sandbox_bootstrap.js` (External).

### Interactive Authorization Rule (`isAuthorizedInteractive`)
User-disruptive operations (`notify`, `openEntity`, `openVaultFile`, `openSystemFile`, `openExternalLink`, `openSettings`, `closeSettings`, `showConfirm`, `showPrompt`, `copyText`, and non-Core `focusWindow` / `spawnWindow` / `openFileExternally`) enforce interactive authorization for non-Core plugins:
- When **no Shell modal is open**, the external plugin must own the currently focused Tile Window (`getFocusedPluginId() === pluginId`).
- When **any Shell modal is open** (Settings, Vault Manager, Fast Switcher, Shortcuts, External Warning, or another dialog), background workspace windows behind the modal are **never** authorized. Only a plugin whose own Settings section is currently active in Settings passes `isAuthorizedInteractive()`, and `closeSettings()` for non-Core plugins is restricted strictly to that active Settings tab.
- `copyText`, external `openFileExternally`, external `openExternalLink`, external `openSystemFile` when resolving to an `external` OS launch, and external `systemFs.openWithApp` / `systemFs.openTerminal` / `systemFs.mountDevice` / `systemFs.unmountDevice` / `systemFs.ejectDevice` (`frontend/plugin-host/iframe_rpc_system_fs.js`) additionally require active browser user activation (`navigator.userActivation.isActive === true`) alongside interactive focus so timers cannot silently touch the clipboard, alter removable mounts, or launch OS applications. All eleven mutating non-Core `systemFs` write/trash operations (`createDirectory`, `createFile`, `renameEntry`, `moveEntries`, `copyEntries`, `compressEntries`, `deletePermanently`, `setExecutable`, `trashEntries`, `restoreTrashEntries`, `emptyTrash`) likewise require active interactive focus (`isAuthorizedInteractive()`).

### 3.1 Slot Registration Functions

| Function | Signature | Bounds, Defaults, and Behavior | Core / External |
| :--- | :--- | :--- | :--- |
| `mountWindowSlot` | `(slotId: string, mountOrOptions: WindowSlotMountHandler \| WindowSlotMountOptions) => () => void` | Mounts a Tile Window declared via `ui_slot` (`region window`) in `plugin.nom`. Accepts either short `<slot_id>` or qualified `<plugin_id>:<slot_id>`, plus either a direct `mount(windowContext)` function or `{ mount, canRestore?, findWindowForVaultFile?, mobileLabel?, ribbonVisible?, onOpenEntity?, onOpenLink?, onOpenSystemFile?, onOpenVaultFile? }`. Inherits `title`, `icon`, `windowMode`, `placement`, `capabilities`, `minWidth`, `minHeight`, `order`, and `default` directly from `plugin.nom` without duplicating manifest metadata in JS. Returns an idempotent unregister disposer. | Core: registers directly against `plugin.uiSlots`. External: matches host-pre-registered manifest `ui_slot` (supporting optional per-slot `entry`/`styles`) and mounts into its isolated iframe surface. |
| `registerTopBarStatusItem` | `(spec: { id: string, mount: (container: HTMLElement) => Cleanup, order?: number, title?: string }) => () => void` | Mounts a compact status pill in Region B (Top Bar). Cap: **`MAX_TOP_BAR_ITEMS_PER_PLUGIN = 8`**; rejects duplicate `(pluginId, id)` and non-function `mount`. Returns idempotent disposer. | Core: host Top Bar container. External: mounts when `surface === "top_bar"` matches `slotId`. |
| `registerRibbonAction` | `(spec: { id: string, onClick: () => void, title?: string, tooltip?: string, icon?: string, order?: number, placement?: "top" \| "bottom", isActive?: () => boolean }) => () => void` | Adds an action button in Region A (Ribbon). Cap: **`MAX_RIBBON_ACTIONS_PER_PLUGIN = 8`**; rejects duplicate `(pluginId, id)` and non-function `onClick`; `"bottom"` requires Core declaration. Keyed internally by `action:${placement}:${pluginId}:${id}` so plugins never collide. Returns idempotent disposer. | Core: host Ribbon button. External: registers local `slot:action` handler for manifest `ribbon_action` slot. |
| `registerSettingsSection` | `(spec: { id?: string, title?: string, description?: string, icon?: string, order?: number, mount: (container: HTMLElement) => Cleanup, onActivate?: () => void }) => () => void` | Registers a tab inside Settings. Rejects empty, duplicate, or reserved IDs (`appearance`, `file_handling`, `server`, `plugins`). External manifest settings slots are automatically namespaced `${pluginId}:${slot.id}` to prevent cross-plugin collisions. Cleanup exceptions are isolated in `finally`. | Core: host Settings panel. External: mounts inside Settings iframe when `surface === "settings"` matches `slotId`; iframe auto-sizes via `surface.reportHeight` (`120..2400px`) on `slot:activate` and dynamic resize so `.settings-body` scrolls without clipping. |
| `registerAction` / `registerCommand` | `(spec: ShellActionSpec) => () => void` | Registers a global Command Palette command (`contexts: ["global"]`, default) or typed contextual action (`contexts`, `shortLabel`, `danger`, `menuGroup`, `menuOrder`, `routing?: "focused_window" \| "spawn_or_focus"`, `windowTypeId?`, declarative `whenContext`, Core-only `when`/`isDisabled`/`isChecked`/`resolveLabel`); requires zero extra manifest permissions. Core bounds: `id <= 128`, `title <= 120`, `shortLabel <= 32`, `category <= 64`, `description <= 200`, `<= 12` keywords (`<= 48` chars), `shortcut <= 32`. External bounds: `id` matches `/^[a-z0-9:_-]+$/` (`<= 64`, automatically prefixed `${pluginId}:`), `title <= 80`, `category <= 40`, `description <= 160`, `<= 8` `contexts` (standard or `${pluginId}:*`), `<= 8` `whenContext` entries, `<= 8` keywords (`<= 32` chars), shared plugin-scoped cap **`MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32`** (`too_many_requests`). Returns synchronous idempotent disposer and auto-revokes on unload. | Core: registers directly in `ShellActionRegistry`. External: plugin-scoped ref-counted coordinator in `iframe_slots.js` allows idempotent registration across multiple window iframes, survives closing sibling windows while holders remain (and across zero windows for `spawn_or_focus` until plugin unload), routes `"focused_window"` to the focused/MRU window or spawns and queues `"shell:command-run"` for `"spawn_or_focus"`. |
| `listActions` | `(filter?: { category?: string, context?: string, pluginId?: string }) => ReadonlyArray<Readonly<ShellActionSnapshot>>` | Returns frozen read-only snapshots of registered actions across all contexts. Core sees all plugins; External sees only built-in and own plugin actions. | Core: direct frozen list. External: filtered snapshot (not exposed over iframe RPC). |

### 3.2 Window Management and Entity Routing Functions

| Function | Signature | Core Return | External Return | Authorization and Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `spawnWindow` | `(typeId: string, options?: { axis?: "row" \| "column", drawerState?: Partial<WindowDrawerState>, launchParams?: Record<string, unknown> \| null, restoredState?: Record<string, unknown> \| null, targetWindowId?: string \| null, workspaceId?: number }) => string \| null` | `string \| null` | `Promise<string \| null>` | Spawns a window (or focuses existing window when `windowMode === "single"`). Non-Core requires `isAuthorizedInteractive()`, restricts `typeId` to own plugin, ignores foreign `targetWindowId`, disallows arbitrary `workspaceId` hijacking, and enforces **`MAX_WINDOWS_PER_EXTERNAL_PLUGIN = 8`** (global limits: `16`/workspace, `48` total). |
| `focusWindow` | `(windowId: string) => boolean` | `boolean` | `Promise<boolean>` | Focuses `windowId` (switching active workspace if needed) and transfers DOM focus into the tile. Non-Core requires `isAuthorizedInteractive()` and ownership of `windowId`. |
| `closeWindow` | `(windowId: string) => Promise<boolean>` | `Promise<boolean>` | `Promise<boolean>` | Runs `onBeforeClose` guards, captures close state via `onCaptureCloseState`, removes window, and displays an Undo toast. Non-Core restricted to own plugin's windows. |
| `getFocusedWindowId` | `() => string \| null` | `string \| null` | `Promise<string \| null>` | Returns focused window ID if alive. Non-Core receives the ID only when the focused window belongs to `pluginId`, else `null`. |
| `getOpenWindows` | `() => ReadonlyArray<Readonly<ShellOpenWindowInfo>>` | Frozen array | `Promise<Frozen array>` | Returns frozen `{ dirty, icon, pluginId, title, typeId, windowId, workspaceId }` entries (empty when revoked). Non-Core filtered strictly to own `pluginId`. |
| `openEntity` | `(entityId: string, blockId?: string \| null, options?: { newWindow?: boolean, placement?: string }) => boolean` | `boolean` | `Promise<boolean>` | Entity-blind document routing: locates a window type with capability `nom_entity_host` (preferring an open window in the active workspace, else spawning the default host) and calls `onOpenEntity(...)`. Non-Core requires `isAuthorizedInteractive()` AND `file:read` permission. |
| `openVaultFile` | `(relativePath: string, options?: { newWindow?: boolean, placement?: string, siblings?: ReadonlyArray<string> }) => Promise<boolean>` | `Promise<boolean>` | `Promise<boolean>` | Authoritative unified Shell file routing (`frontend/shell/file_routing.js`): resolves `CoreApi::open_vault_file` (honoring `Settings -> File handling`), launches `external_open` via OS without focusing `app-docs`, targets an active `file_handler.window_slot` window (reusing a tile matched by `findWindowForVaultFile` when `!newWindow` or spawning a new tile and delivering `{ newWindow, opened, relativePath, siblings, windowId }`), and falls back to `vault_file_host` (`app-docs`) for raw text, binary fallback, invalid `.nom`, or embedded file handlers. Non-Core requires `isAuthorizedInteractive()` AND `file:read` permission. |
| `openSystemFile` | `(absolutePath: string, options?: { mimeType?: string \| null, newWindow?: boolean, placement?: string, siblings?: ReadonlyArray<string>, targetWindowId?: string }) => Promise<boolean>` | `Promise<boolean>` | `Promise<boolean>` | Desktop-only `Settings -> File handling` routing for host paths requested by an active plugin holding declared and hash-pinned approved `system_fs:read` (`frontend/shell/file_routing.js`, `plugin_resolve_system_file_open`). Requires `isAuthorizedInteractive()` for non-Core callers and rejects traversal, NUL/control/BiDi chars, and symlinks. Regular non-symlink files inside the open vault (excluding `.stratomicon/` and `core.excluded_paths`) delegate directly to `openVaultFile`. Out-of-vault files reuse `CoreApi::open_vault_file` precedence: `"external"` launches via OS default opener (requiring approved `os:launch` and active `userActivation` for external callers) and returns `true`; a winning `file_handler.window_slot` supporting `onOpenSystemFile` (such as `app-images:viewer` and `app-pdf:viewer`) receives a bounded single-file read-only capability grant (`stratomicon-plugin://localhost/system-file/<token>`, `readBase64()`, `revoke()`, and host-brokered same-folder or caller-supplied `siblingIndex`/`siblingCount`/`navigateSibling(-1 \| 1)` via `step_system_file_grant_sibling` without arbitrary path access) and returns `true`; `"none"` or unsupported handlers revoke any grant and return `false` so callers can fall back to `systemFs.openWithApp`. |
| `openExternalLink` | `(kind: "url" \| "local_path", target: string, options?: { label?: string \| null, newWindow?: boolean, placement?: string, targetWindowId?: string }) => Promise<boolean>` | `Promise<boolean>` | `Promise<boolean>` | Authoritative unified Shell external link routing (`frontend/shell/link_routing.js`): resolves `Settings -> File handling` (`link-handling`) overrides (`external`, `none`, or `plugin:<id>`), dispatches to a matching active plugin `link_handler.window_slot` (`onOpenLink` / host-only `"shell:open-link"`), or routes validated `http(s)://` URLs to the OS browser and validated local paths to reveal-only OS file manager inspection. Non-Core requires `isAuthorizedInteractive()` AND active user interaction (`navigator.userActivation.isActive`); when routing resolves to OS `"external"` for an External plugin without declared+approved `os:launch`, the host displays a confirmation dialog naming the plugin and exact URL or local path before launching (failing closed when no confirmation overlay is available; external `.nom` handlers bind `onOpenExternalLink` to their own caller context). |
| `getActiveEntity` | `() => Readonly<ShellActiveEntityInfo> \| null` | Frozen snapshot | N/A | Returns the currently focused `.nom` entity (`{ entityId, relativePath, title, windowId }`) pinned across focus changes to non-entity windows (such as `app-graph`). Requires `isAlive()` and `isCore \|\| file:read`. |
| `setWindowActiveEntity` | `(windowId: string, entityInfo: { entityId: string, relativePath?: string \| null, title?: string \| null } \| null) => boolean` | `boolean` | N/A | Reports the `.nom` entity open inside an owned tile window, updating `getActiveEntity()` and emitting host-only `"shell:active-entity-changed"` when changed. Non-Core restricted to own plugin's windows. |

### 3.3 Feedback, Modals, Settings, Clipboard, and Events

| Function | Signature | Core Return | External Return | Authorization, Bounds, and Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `notify` | `(message: string, tone?: "info" \| "success" \| "warn" \| "error", undoHandler?: (() => void) \| null) => void` | `void` | `Promise<boolean>` | Shows a bottom-right floating toast (`4200ms`, or `6500ms` for `"error"`). Requires `isAuthorizedInteractive()`. Message sanitized single-line and clamped to **`280` chars** (`2000` pre-RPC cap). `undoHandler` is Core-only, guarded by `isAlive()` and `try/catch`. |
| `showConfirm` | `(spec: { title: string, body?: string, message?: string, confirmLabel?: string, cancelLabel?: string, danger?: boolean }) => Promise<boolean>` | `Promise<boolean>` | `Promise<boolean>` | Modal confirmation dialog (`#app-shell` marked `inert`, `Tab` focus trapped). Requires `isAuthorizedInteractive()`. External plugins capped at **1 active modal** at a time (`too_many_requests`), with string clamps (`title <= 160`, `body <= 2000`, button labels `<= 80`). |
| `showPrompt` | `(spec: { title: string, label?: string, body?: string, placeholder?: string, defaultValue?: string, confirmLabel?: string, cancelLabel?: string, selectStem?: boolean, validate?: (value: string) => string \| null }) => Promise<string \| null>` | `Promise<string \| null>` | `Promise<string \| null>` | Modal text prompt dialog. Same authorization, 1-modal cap, and string clamps (`placeholder`/`defaultValue <= 512`). `selectStem` selects filename stem before extension in both Core and External; `validate` runs in Core only (isolated in `try/catch`). |
| `copyText` | `(text: string) => Promise<boolean>` | `Promise<boolean>` | `Promise<boolean>` | Writes UTF-8 text (bounded `<= 1 MiB`, no NUL) to the unified Shell clipboard and synchronized native/WebView clipboard. Requires `clipboard:write` (hash-pinned approved for External) and `isAuthorizedInteractive()`; non-Core also requires active `navigator.userActivation.isActive`. |
| `clipboard` | `Readonly<ShellClipboardApi>` | Yes (sync `getInfo`, `getCutState`, `onCutStateChange`, `resolvePasteMenuSync`) | Yes (sync `getInfo`, `getCutState`, `onCutStateChange`; RPC `write`, `read`, `clear`, `consumeCut`, `registerAction`, `resolvePasteMenu`, `executeAction`) | Unified host-brokered typed clipboard (`STRAT-PLUGIN-025`): `write`/`clear` require `clipboard:write`; `read`/`resolvePasteMenu`/`executeAction` require `clipboard:read`; `getInfo()` returns metadata-only `ClipboardInfo` without raw payload; `write({ effect: "cut", cutKeys })` tracks up to `256` same-plugin cut keys exposed passively only to `sourcePluginId` via `getCutState()` and `onCutStateChange(cb)` and auto-cleared on consumption, overwrite, clear, or OS sync; `registerAction` registers contextual `Paste as` actions (capped at `MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN = 16` plugin-scoped across multi-iframe external plugins, auto-namespaced `<plugin_id>:`, revoked on unload). External `resolvePasteMenu`, `resolvePasteMenuSync`, and `executeAction` enforce caller-origin isolation (listing/running only the caller's own registered actions) and mandatory `surfaceContext` sanitization (`sanitizeExternalSurfaceContext`). |
| `openSettings` | `(tabId?: string) => void` | `void` | `Promise<boolean>` | Opens Settings modal. Requires `isAuthorizedInteractive()`. If `tabId` is specified, non-Core may open only its own registered settings tab (automatically normalized to `${pluginId}:${tabId}`). |
| `closeSettings` | `() => void` | `void` | `Promise<boolean>` | Closes Settings modal. Non-Core allowed strictly when its own Settings tab is currently active. |
| `on` | `(eventName: string, handler: (payload?: any) => void) => () => void` | `() => void` | `() => void` | Subscribes to Shell/Core events (Section 8). Auto-disposed on plugin unload; empty listener buckets removed automatically. |
| `emit` | `(eventName: string, payload?: unknown) => void` | `void` | `Promise<boolean>` | Emits a custom event on the host bus. Throws/rejects (`permission_denied`) on reserved Shell topics (`vault:*`, `settings:changed`, `plugins:*`, `index:*`, `window:*`, `workspace:*`, `theme:*`, `clipboard:*`, `shell:*` including `shell:command-run` and `shell:open-link`, `file-handlers:*`, `link-handlers:*`, `session-state:*`), `core:*`, and (for External) `logging:changed`. |
| `createIcon` | `(iconName: string, extraClass?: string) => SVGSVGElement` | `SVGSVGElement` | `SVGSVGElement` | Safe-DOM monochrome shell icon builder (`"plug"` fallback). Runs synchronously locally in both Core (`frontend/shared/icons.js`) and External iframes (serialized canonical `ICON_DEFINITIONS`). |
| `getTheme` | `() => "dark" \| "light"` | `"dark" \| "light"` | `"dark" \| "light"` | Synchronous active polarity in both Core and External. |
| `getVaultEpoch` | `() => number` | `number` | `number` | Synchronous monotonic active vault epoch (`0` when closed) in both Core and External. |
| `getVaultSnapshot` | `() => VaultSnapshot \| null` | Frozen clone | `Promise<VaultSnapshot \| null>` | Returns shallow-frozen active vault snapshot (`entities`, `files`, `folders`, `stats`, `vaultPath` omitted for non-Core). Requires `isAlive()` and `isCore \|\| file:read`. |
| `getPlatformCapabilities` | `() => PlatformCapabilities \| null` | Snapshot clone | `Promise<Snapshot \| null>` | Returns `{ os, isDesktop, isMobile, nativeDialogSupported, externalOpenSupported, embeddedServerSupported, clipboardWriteSupported }` (shallow clone). |
| `watchVault` | `(optionsOrCallback: PluginVaultWatchOptions \| PluginVaultWatchCallback, maybeCallback?: PluginVaultWatchCallback) => () => void` | `() => void` | `() => void` | Coalesced vault change watcher subscribing to file, folder, index, sync, and vault open/close events with optional `debounceMs` (default `120`, max `10_000`), `extensions`, and `paths` filters, bounded bulk overflow escalation to `"full"`, `vaultEpoch` staleness checks, and automatic `context.signal` cleanup. |

### 3.4 Core-Only Shell Functions (`origin === "core"`)

These members exist only on Core `context.shell` (`undefined` in External sandboxes) and throw/no-op if invoked after capability revocation:
- **Overlays & Menus:** `showDialog(spec)` (custom modal, owner-tracked for unload cleanup), `showPopover(spec)` (viewport-clamped popover auto-dismissing on `resize`, `blur`, and workspace switch), `openContextMenu({ clientX, clientY, context, items?, trigger? })` (normalizes trigger modifiers and merges cross-plugin actions registered for `context`), `showContextMenu(clientX, clientY, items)` (cascading menu tagged with `ownerPluginId` and auto-closed on unload), `isModalOpen()`, `isContextMenuOpen()`, `isNodeInContextMenu(node)`.
- **Chrome & Theme Helpers:** `setTheme(theme)`, `toggleTheme()`, `refreshRibbon()`.
- **Vault Lifecycle:** `openVault(rawPath, options?)`, `openVaultSwitcher()`, `rebuildIndex()`.
- **Bridge Diagnostics (`origin === "core"` + `log:read` / `log:manage`):** `getBridgeDiagnosticsSnapshot()` (requires `log:read`; returns `Promise<Readonly<BridgeDiagnosticsSnapshot> | null>`) aggregates metadata-only `plugin-bridge/1` RPC timing, sliding 1s `req/s`, `rate_limit_exceeded`/`too_many_requests`/`payload_too_large`/`unknown_method`/`rpc_timeout`/denial entries, silent `isAuthorizedInteractive` / `userActivation` denials, per-plugin `context.state` bytes vs `65,536` / `262,144` quotas, registered command/clipboard/drop target counts, and on-demand iframe `blob:` handle counts (`host:diagnostics-probe` -> `sandbox:diagnostics-report`); `clearBridgeDiagnostics()` (requires `log:manage`; returns `boolean`) clears the bounded circular ring buffer and resets counters. Unauthorized or non-Core callers receive `null` / `false`.
- **`.nom` Handler Host (`shell.nomViews`):** `resolveEntityHandler(entityDirective)`, `resolveInactiveEntityHandler(entityDirective)`, `resolveBlockHandler(entityDirective, blockDirective)`, `resolveInactiveBlockHandler(entityDirective, blockDirective)`, `mountEntityView(container, entityDirective, nomContext, options?)`, `mountBlockView(container, entityDirective, blockDirective, nomContext, options?)`. Handler arrays (`appliesTo`) are frozen clones; `container` is validated with `isGenuineHostContainer`.
- **Non-`.nom` File Handler Host (`shell.fileViews`):** `mountPluginHostView(container, openedFile, options?)`, `renderBinaryUnsupportedView(container, openedFile, callbacks?)`, `renderRawTextFileView(container, openedFile, callbacks?)`, `setAlwaysOpenExternally(extension, alwaysExternal)` (guarded post-`await` against `isAlive()` and `vaultEpoch`).

## 4. Per-Window Mini-Shell API (`windowContext` and `windowShell`)

When the Tile Shell mounts a window instance, `mountWindowSlot(slotId, mount)` receives a frozen `windowContext`:
- `container: HTMLDivElement`: Isolated central plugin surface (`.tile-window-surface` in Core; `.tile-sandbox-surface` in External).
- `launchParams: Readonly<Record<string, unknown>> | null`: Optional structured launch arguments passed to `spawnWindow(typeId, { launchParams })`.
- `restoredState: Readonly<Record<string, unknown>> | null`: Optional state returned from `onCaptureCloseState` when restoring a closed tile via the Undo toast.
- `signal: AbortSignal`: Per-window abort signal, aborted on window close or plugin unload.
- `windowId: string`: Stable window identifier preserved across restarts in `workspace_state.json` (`version: 2`).
- `workspaceId: number`: Initial workspace (`1..9`) when mounted. Moving a tile across workspaces or splits **never reparents DOM and never remounts the window**.
- `windowShell: Readonly<WindowShellApi>`: Per-window mini-shell controller (19 methods below).

![Inside a Tile Window: mini-shell anatomy, STRAT-UI tokens, context.ui, and z-index tiers](../assets/window-mini-shell-and-ui-kit.svg)

| Method | Signature | Core Behavior and Bounds | External Iframe Behavior |
| :--- | :--- | :--- | :--- |
| `setTitle` | `(nextTitle: string) => void` (`Promise<boolean>` External) | Sanitizes single-line (`<= 128` chars, falls back to current title on empty) before writing DOM and `workspaceStore`. | Sends `windowShell.setTitle` RPC (clamped `<= 160` at RPC, `128` at store). |
| `setSubtitle` | `(nextSubtitle: string \| null) => void` (`Promise<boolean>` External) | Sanitizes optional secondary header subtitle (`<= 128` chars, hidden in window headers at `<= 459px`); also displayed (when distinct from title) and searchable in the Fast Switcher (`Alt+P`). Empty/null clears subtitle. | Sends `windowShell.setSubtitle` RPC. |
| `setIcon` | `(iconName: string) => void` (`Promise<boolean>` External) | Updates window header icon from the safe monochrome icon allowlist (`<= 32` chars; unknown falls back to `"plug"`). | Sends `windowShell.setIcon` RPC. |
| `setDirty` | `(dirty: boolean) => void` (`Promise<boolean>` External) | Toggles dirty indicator dot in window header and updates store. | Sends `windowShell.setDirty` RPC. |
| `setHeaderBadge` | `(text: string \| null, tone?: "error" \| "info" \| "success" \| "warn") => void` (`Promise<boolean>` External) | Sanitizes single-line (`<= 32` chars; CSS `max-width: 140px; text-overflow: ellipsis`); empty/null clears pill. Unknown tone defaults to `"info"`. | Sends `windowShell.setHeaderBadge` RPC. |
| `setHeaderActions` | `(elements: ReadonlyArray<HTMLElement \| WindowHeaderActionDescriptor>) => void` (`Promise<boolean>` External) | Filters to genuine `HTMLElement`s belonging to `documentObject` (rejecting ancestors and Shell chrome nodes), caps at **`MAX_HEADER_ACTIONS = 6`**, constrained to `max-width: 40%` so Close/Menu controls are never pushed off screen. | Accepts structured descriptors `{ id, icon?, label?, title?, pressed?, onClick? }` (capped at `6`); sends `windowShell.setHeaderActions` RPC and routes clicks back over `plugin-bridge/1`. |
| `registerDrawerView` | `(side: "left" \| "right" \| "bottom", spec: WindowDrawerViewSpec) => () => void` | Registers an opt-in drawer tab. Strict `Object.hasOwn` side check (`left`, `right`, `bottom` only). Rejects empty/unsafe `spec.id` and duplicate IDs; sanitizes `spec.title` (`<= 128`); cap **`MAX_DRAWER_VIEWS_PER_SIDE = 12`**. Sorted by `order` asc (default `100`) then `id`. Selects `default: true` view first (else first view). Lazy-mounts on first open, keeps mounted panes alive across tab switches (`onActivate` fires on re-activation), isolates exceptions, and disposes cleanly on unregister/window close. | Renders in-iframe `.tile-sandbox-drawer-*` with identical `Object.hasOwn` guard, cap `12`, `order`+`id` sorting, `default: true`, keep-alive pane caching, and `onActivate()` invocation; mirrors `{ availability, state, drawerMode }` to host header toggles via `windowShell.syncDrawers` RPC. |
| `setDrawerOpen` | `(side: "left" \| "right" \| "bottom", open: boolean) => void` | Opens/closes side drawer if side has `>= 1` registered view; enforces left/right mutual exclusion in overlay mode and sets `centerColumn.inert = true` while overlay scrim is active. Persists to the target window in `workspaceStore` without updating per-window-type Shell toggle defaults for future windows. | Toggles local in-iframe drawer with overlay mutual exclusion and syncs to host header toggles without updating per-window-type Shell toggle defaults. |
| `activateDrawerView` | `(side: "left" \| "right" \| "bottom", viewId: string) => void` | Switches active tab on `side` (without forcing open) and persists to `workspaceStore`. | Switches active local drawer tab inside iframe and re-renders. |
| `getMetrics` | `() => { drawerMode: "docked" \| "overlay", height: number, sizeClass: "compact" \| "medium" \| "wide", width: number }` | Synchronous live dimensions (`sizeClass`: `>= 760` `"wide"`, `>= 520` `"medium"`, `< 520` `"compact"`). | Synchronous iframe-cached metrics updated on host `resize` events (host RPC `windowShell.getMetrics` also available). |
| `focus` | `() => void` (`Promise<boolean>` External) | Focuses this window inside its workspace and moves DOM focus to tile. | Sends `windowShell.focus` RPC (requires interactive authorization and `!isModalOpen()`). |
| `close` | `() => void` (`Promise<boolean>` External) | Invokes `closeWindowById(windowId)` (runs `onBeforeClose`, captures close state, shows Undo toast). | Sends `windowShell.close` RPC. |
| `onBeforeClose` | `(guard: () => Promise<boolean> \| boolean) => () => void` | Registers sequential interactive close guard. Strict `false` cancels close; thrown/rejected errors are caught and aborted if the window disposes mid-close. Not invoked on plugin unload or vault close. | Registers active close guard via `windowShell.setBeforeCloseGuardActive` RPC; host queries the iframe before closing (bounded timeout, fail-open on disconnect/timeout). |
| `onCaptureCloseState` | `(handler: () => Record<string, unknown> \| null) => () => void` | Captures serializable per-window state immediately before interactive close so layout Undo restores the exact document or view. | Signals active capture via `windowShell.setCaptureCloseStateActive` RPC and answers `host:capture-close-state` (`sandbox:capture-close-state-result`) over `plugin-bridge/1` so layout Undo restores external window state cleanly. |
| `onExternalFileDrop` | `(handler: (event: Readonly<{ clientX: number, clientY: number, paths: ReadonlyArray<string>, windowId: string \| null }>) => void) => () => void` | Receives frozen desktop OS file-drop payload when dropped onto this window while `!isModalOpen()`. | Receives bridged `window:external-file-drop` event when OS files are dropped onto the window tile while `!isModalOpen()`. |
| `startDrag` | `(pointerEvent: PointerEvent, spec: WindowTransferDragSpec) => Promise<Readonly<WindowTransferResult>>` | Starts a host-brokered typed drag session (`thresholdPx` default `6`, optional `Ctrl` copy mode, Top Bar workspace pill `450 ms` hover-switch). Deep-clones and freezes `hints` (`<= 16 KiB`), `samePluginMeta` (`<= 32 KiB`), and `payload` (`<= 256 KiB`), returning `{ accepted, cancelled, effect, targetWindowId }`. | Captures pointer inside the iframe (`sandbox_transfer.js`), opens a host session via `windowShell.startTransferDrag` RPC, streams `sandbox:transfer-move`/`end`/`cancel`, and resolves on `window:transfer-complete`. |
| `registerDropTarget` | `(spec: WindowDropTargetSpec) => () => void` | Registers an explicit opt-in drop target (`accepts`, `onDragOver`, `onDrop`, optional `onDragLeave`, cap `8`/window). Strict default-deny; `onDragOver` never receives `payload` and strips `samePluginMeta` across different plugins. | Registers a sandbox-local drop target (`<= 8`/window), syncs accepted types via `windowShell.setDropTargetConfig` RPC, and answers `host:transfer-over` (`250 ms` timeout) / `host:transfer-drop` (`15 s` timeout) using iframe-viewport `clientX`/`clientY` coordinates. |
| `registerClipboardTarget` | `(spec: ClipboardTargetSpec) => () => void` | Registers a focused-window Cut/Copy/Paste target (`accepts?`, `onCopy?`, `onCut?`, `onPaste?`, `priority?`, cap `8`/window) dispatched by Shell clipboard commands (`shell:clipboard-copy/cut/paste/paste-as`). Returns idempotent disposer. | Registers a sandbox-local clipboard target (`<= 8`/window), syncs capability flags via `windowShell.setClipboardTargetConfig` RPC, and answers `host:clipboard-target-op` over `plugin-bridge/1`. |
| `registerStateProvider` | `(provider: { version: number, capture: () => unknown, restore: (entry: { data: unknown, version: number }) => boolean \| Promise<boolean>, resetToDefault?: () => void }) => () => void` | Registers a window-scoped disposable state provider aggregated per `windowId` in `workspace_state.json`, automatically pruned on user window close, preserved across vault switches/shutdowns, and isolated from `settings`/`top_bar` surfaces. Returns idempotent disposer. | Debounces saves (`150 ms`), flushes on vault switch/unmount via host-pinned `windowShell.state.save` RPC (ignoring any iframe-supplied `windowId`), restores from `windowShell.state.load`, and is structurally absent on `settings`/`top_bar`/`background` iframes. |

### Cross-Window Typed Data Transfer & Clipboard Types (`STRAT-PLUGIN-024`, `STRAT-PLUGIN-025`)
- **Standard types:** `"stratomicon/nom-blocks"`, `"stratomicon/nom-entities"`, `"stratomicon/system-fs-entries"`, `"stratomicon/vault-files"`, and `"text/plain"` (shared across cross-window drag-and-drop and the unified Shell clipboard).
- **Custom plugin types:** `plugin:<plugin_id>/<name>` matching `/^plugin:[a-z][a-z0-9-]{0,31}\/[a-z][a-z0-9._-]{0,63}$/` (up to `8` types per drag or drop target).
- **Security and lifecycle:** Any window without a matching `registerDropTarget` rejects all drops. Hover offers omit `payload` and strip `samePluginMeta` when `targetPluginId !== sourcePluginId`. Only an explicit `{ accepted: true }` return commits a transfer, and every real vault or OS mutation remains gated by the executing plugin's own permissions. `Escape`, blur, host modals, `vault_epoch` mismatch, or source disconnect cancel fail-closed.

### CSS Stacking Containment and Breakpoint Invariants
- **Containment (`frontend/styles/window_shell.css`, `tile_shell.css`):** `.tile-window` enforces `contain: layout paint; isolation: isolate; overflow: hidden; container-type: inline-size;`, preventing `position: fixed` descendants from escaping a tile. `.tile-stage` (`isolation: isolate; z-index: 0`), `.tile-window-body` (`isolation: isolate; z-index: 1`), and `.tile-window-surface` / docked `.tile-drawer` (`position: relative; isolation: isolate; z-index: 0`) keep `.tile-drawer-scrim` (`9`), overlay `.tile-drawer` (`10`), `.tile-window-hover-sensor` (`14`), and `.tile-window-header` (`15`) strictly above plugin content.
- **Drawer thresholds:** `>= 760px` allows Left + Right docked inline (keeping center `>= 250px`); `520..759px` allows 1 side docked inline; `< 520px` switches side drawers to window-scoped overlay with `.tile-drawer-scrim` and `centerColumn.inert = true` (sibling tiles remain interactive). Bottom drawer height clamps to `100..340px`.
- **Header compaction:** `@container tile-window-frame (max-width: 459px)` hides grip, subtitle, maximize, and bottom-drawer toggle; `(max-width: 319px)` hides L/R drawer toggles (all remain accessible via `...` menu and `Alt+[` / `Alt+]`).

## 5. Built-In UI Kit (`context.ui` / `stratomicon-ui` v`1.0.0`)

Deeply frozen library (`version: "1.0.0"`) injected into Core UI plugins, Core `.nom`/file handlers, and External `<iframe>` sandboxes alongside host-loaded `stratomicon-ui.css` (all 7 namespaces in both Core and External).

| Namespace | Core UI / Core Handlers | External `<iframe>` | Exports Summary |
| :--- | :---: | :---: | :--- |
| `components` | Yes (21) | Yes (21) | All 21 `.skit-*` safe-DOM component factories (including `createConfigForm`, `createTabs`, `createProgressBar`, `createVirtualGrid`, `createVirtualList`). |
| `theme` | Yes (7) | Yes (7) | `UI_TOKENS` (28 keys), `UI_Z_INDEX`, `createStyleScope`, `getActiveTheme`, `readThemeSnapshot` (camelCase keys), `readToken`, `tokenVar` (`theme_helpers.js` also exports host `UI_THEME_PALETTES`). |
| `dom` | Yes (16) | Yes (16) | Safe DOM/SVG builders, executable-tag/attr guards, Shadow-DOM-aware `isEditableTarget`, geometry/math helpers, plus `createDisposableScope`, `observeTileVisibility`, `defineNomElement`, `patchNomBlockFields`, `formatByteSize`, and `splitVaultPath`. |
| `overlays` | Yes (`createOverlayService`) | Yes (`createOverlayService`) | `confirm`/`prompt` (host-delegated via `shell`) + local safe-DOM `choose`, `showCustomModal`, `showPopover`, `showShortcutsModal`, `closeAll`, `dispose`. |
| `selection` | Yes (11) | Yes (11) | Pure single, range (`Shift`), toggle (`Ctrl`), keyboard cursor, and marquee selection engine. |
| `shortcuts` | Yes (3) | Yes (3) | Shadow-DOM-safe (`composedPath()[0]`) keyboard shortcut manager and cheat-sheet section builder. |
| `pointerDrag` | Yes (1 -> 5) | Yes (1 -> 5) | Generalized pointer-capture drag-and-drop with ghost pill, auto-scroll, and optional `Ctrl` copy mode. |

### 5.1 `context.ui.components` (21 Factories)
Every factory requires `(documentObject, options)` (External sandbox also tolerates 1-arg `(options)`), uses `textContent` (zero `innerHTML`), accepts `className` (appended safely via `composeClasses` without erasing `.skit-*` base classes), accepts `attrs` (filtered so callers can never override `class`, `type`, `on*`, or required ARIA/state attributes), and binds event listeners to optional `signal: AbortSignal`:

| Factory | Key Options | Return Value |
| :--- | :--- | :--- |
| `createBadge` | `{ label, tone?: "neutral"\|"accent"\|"success"\|"warn"\|"danger"\|"template", mono?, tabular?, title?, className?, attrs? }` | `<span class="skit-badge ...">` |
| `createBanner` | `{ tone?: "info"\|"success"\|"warn"\|"danger", title?, message?, children?, actions?, className?, attrs? }` (`warn`/`danger` set `role="alert"`, else `"status"`) | `<div class="skit-banner ...">` |
| `createButton` | `{ label?, icon?, variant?: "default"\|"primary"\|"solid"\|"danger"\|"danger-solid"\|"ghost"\|"ghost-danger", size?: "md"\|"xs", disabled?, pressed?, ariaLabel?, title?, onClick?, signal?, className?, attrs? }` | `<button type="button" class="skit-btn ...">` |
| `createCard` | `{ header?, children?, footer?, padding?: "md"\|"sm"\|"none", interactive?, selected?, className?, attrs? }` | `<div class="skit-card ...">` |
| `createConfigForm` | `{ activeSchema?, blockRule?, directive?, values?, bindSettings?: { settings, bucket?, global?, debounceMs? }, fieldLabels?, fieldOrder?, showResetButton?, emptyState?, disabled?, readOnly?, onChange?, onReset?, signal?, className?, attrs? }` (also powers zero-code Host Settings for `config_section { auto_form true storage_bucket ... }` with scope badge labels `"This device"`, `"This vault (local)"`, `"Synced with vault"`) | `{ root, getValues(), setValues(v), validate(), isValid(), resetToDefaults(), dispose() }` |
| `createEmptyState` | `{ title, description?, icon?, actions?, className?, attrs? }` | `<div class="skit-empty-state">` |
| `createField` | `{ label, control, id?, hint?, error?, className?, attrs? }` | `{ root, labelNode, errorNode, setError(msg \| null) }` |
| `createFramedCard` | `{ chip?, actions?, body?, footer?, embeddedInBlockCard?, className?, attrs? }` (Archetype 5 Canonical Framed Block Card) | `{ root, headerNode, chipNode, actionsNode, bodyNode, footerNode, setChip(label), setFooter(content) }` |
| `createIconButton` | `{ ariaLabel, icon?, size?: "md"\|"sm", activeTab?, disabled?, pressed?, title?, onClick?, signal?, className?, attrs? }` | `<button type="button" class="skit-icon-btn ...">` |
| `createInput` | `{ type?: "text"\|"search"\|"number"\|"email"\|"url"\|"password", value?, placeholder?, disabled?, readOnly?, invalid?, mono?, ariaLabel?, title?, onInput?(val, ev), onChange?(val, ev), signal?, className?, attrs? }` | `<input class="skit-input ...">` |
| `createListRow` | `{ title, subtitle?, titleTooltip?, leading?, trailing?, selected?, cursor?, disabled?, onClick?, signal?, className?, attrs? }` (`role="option"`, `aria-selected`, `aria-disabled`) | `<div class="skit-list-row ...">` |
| `createProgressBar` | `{ value?: number \| null, max?: number, tone?: "accent"\|"success"\|"warn"\|"danger", label?, ariaLabel?, className?, attrs? }` (`role="progressbar"`; `null`/`undefined` renders indeterminate sweep frozen under reduced motion) | `{ root, setValue(val, max?), setLabel(label), setTone(tone) }` |
| `createSection` | `{ title?, description?, actions?, children?, className?, attrs? }` | `{ root, headerNode, bodyNode }` |
| `createSelect` | `{ options: Array<{ value, label, disabled? }>, value?, disabled?, invalid?, ariaLabel?, title?, onChange?(val, ev), signal?, className?, attrs? }` | `<select class="skit-select ...">` |
| `createSurface` | `{ plane?: "chrome"\|"workspace"\|"surface"\|"contained", children?, className?, attrs? }` | `<div class="skit-surface ...">` |
| `createTabs` | `{ tabs: Array<{ id, label, icon?, badge?, disabled? }>, activeId?, variant?: "tabs"\|"segmented", ariaLabel?, onChange?(id), signal?, className?, attrs? }` (`role="tablist"`, roving `tabindex`, `ArrowLeft`/`ArrowRight`/`Home`/`End` skipping disabled tabs) | `{ root, getActiveId(), setActiveId(id), dispose() }` |
| `createTextarea` | `{ value?, placeholder?, rows? (1..40), disabled?, readOnly?, invalid?, mono?, ltrCode?, ariaLabel?, title?, onInput?(val, ev), onChange?(val, ev), signal?, className?, attrs? }` | `<textarea class="skit-textarea ...">` |
| `createToggle` | `{ label?, description?, ariaLabel?, checked?, disabled?, onChange?(checked, ev), signal?, className?, attrs? }` | `{ root, button, isChecked(), setChecked(bool), setDisabled(bool) }` |
| `createToolbar` | `{ left?, center?, right?, className?, attrs? }` (`role="toolbar"`) | `<div class="skit-toolbar">` |
| `createVirtualGrid` | `{ items, itemMinWidth?, itemHeight?, gap?, overscanRows?, renderItem(item, index), emptyState?, ariaLabel?, signal?, className?, attrs? }` (responsive `ResizeObserver` multi-column virtualized grid) | `{ root, setItems(items), scrollToIndex(idx, align?), refresh(), getColumnCount(), getVisibleRange(), dispose() }` |
| `createVirtualList` | `{ items, itemHeight?, overscan?, renderItem(item, index), emptyState?, ariaLabel?, signal?, className?, attrs? }` (windowed `role="list"` using spacer + `translateY` + batched `DocumentFragment`) | `{ root, setItems(items), scrollToIndex(idx, align?), refresh(), getVisibleRange(), dispose() }` |

### 5.2 `context.ui.theme` (7 Exports)
- `UI_TOKENS`: Frozen map of **28** canonical Tier 2 tokens (`accent`, `accentSoft`, `bg`, `border`, `borderSubtle`, `chromeBg`, `danger`, `dangerSoft`, `fontMono`, `fontSans`, `onAccent`, `onDanger`, `radius`, `radiusSm`, `selectChevron`, `shadowPopover`, `success`, `successSoft`, `surface`, `surfaceAlt`, `surfaceHover`, `template`, `templateSoft`, `text`, `textMuted`, `warn`, `warnSoft`, `workspaceBg`).
- `UI_Z_INDEX`: Frozen `{ local: 1, workspace: 20, extensionOverlay: 1200, hostModal: 1220, priorityTop: 1300 }`. Custom plugin overlays must stay `<= 1200`.
- `createStyleScope(prefix)`: Validates `/^[a-z][a-z0-9-]{0,31}$/` (throws `RangeError`), returning frozen `{ prefix, className(...parts), extend(el, ...parts), varName(suffix) }` so plugins scope styles cleanly as `<plugin_id>-*` and `--<plugin_id>-*`.
- `getActiveTheme(documentObject)` -> `"dark" | "light"`.
- `readThemeSnapshot(documentObject, globalObject?)` -> frozen `{ theme: "dark" | "light", tokens: Readonly<Record<keyof UiTokens, string>> }` (camelCase keys in both Core and External).
- `readToken(documentObject, tokenKeyOrVar, globalObject?)` -> computed `string` (accepts camelCase `UI_TOKENS` key or `"--*"` CSS var).
- `tokenVar(tokenKeyOrVar)` -> `"var(--...)"` (throws `RangeError` if outside `UI_TOKENS` allowlist).

### 5.3 `context.ui.dom` (16 Exports)
- `SVG_NAMESPACE`: `"http://www.w3.org/2000/svg"`.
- `createElement(documentObject, tagName, options?)`: Throws `RangeError` for executable/active HTML tags (`applet`, `base`, `embed`, `iframe`, `link`, `math`, `meta`, `noscript`, `object`, `script`, `style`, `svg`, `template`). Blocks `on*`, `class`, `data`, `formaction`, `href`, `is`, `src`, `srcdoc`, `srcset`, `style`, `xlink:href`, `xml:base`, `xmlns`, explicit `type` overrides, and invalid attribute name characters (`/^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/`).
- `createSvgIcon(documentObject, shapes, options?)`: Allowlists SVG shape tags (`circle`, `ellipse`, `g`, `line`, `path`, `polygon`, `polyline`, `rect`), validates 4-number `viewBox` (fallback `"0 0 24 24"`), validates `fill`/`strokeWidth`, and rejects `url(...)` and control chars in all SVG attributes.
- `appendChildren(documentObject, parent, children)` and `replaceChildrenSafe(documentObject, parent, children)`: Batched via `DocumentFragment` when `> 1` node; supports nested arrays/iterables up to depth `16` with cycle detection.
- `composeClasses(...inputs)`: Deduplicated whitespace-safe class builder.
- `createKbdBadge(documentObject, keyLabel)`: Creates `<kbd class="skit-kbd">`.
- `isEditableTarget(target)`: True for `INPUT`/`SELECT`/`TEXTAREA`, `isContentEditable`, or nodes inside `[contenteditable]` ancestors (safe across Shadow DOM).
- `readBoundingRect(element)` -> `{ bottom, height, left, right, top, width } | null`.
- `clampNumber(value, minimum, maximum)` -> finite clamped `number`.
- `createDisposableScope(parentSignal?)`: Leak-safe scoped resource owner (`add`, `on`, `timeout`, `debounce`, `guardAsync`, `isAlive`, `signal`, `dispose`) running cleanups in reverse insertion order and auto-disposing on parent abort.
- `observeTileVisibility(target, { trimDelayMs?, onVisibilityChange?, onTrim?, onRestore?, signal? })`: Observes `stratomicon:tile-visibility` events (in both Core tiles and bridged external window iframes) with a default `15_000 ms` grace timer before invoking `onTrim`.
- `defineNomElement(tagName, { chrome?, commitMode?, mount(host, ctx, scope) }, globalObject?)`: Idempotent Custom Element factory for `.nom` and file handlers with `WeakMap` host state, `AbortSignal` teardown, incremental `update`, and throw-safe scope disposal.
- `patchNomBlockFields(block, fieldUpdates)`: Lossless immutable `NomBlock` field patcher updating `block.children` (`NomBlockMember[]`) while preserving unknown `NOM-EXT-001` fields, member order, and nested `sub_block`s.
- `formatByteSize(rawBytes)` and `splitVaultPath(rawRelativePath)`: Binary size formatting (`B`..`TB`) and normalized vault path splitting (`{ directory, extension, fileName, stem }`).

### 5.4 `context.ui.overlays`, `selection`, `shortcuts`, and `pointerDrag`
- **`overlays.createOverlayService({ documentObject, globalObject?, shell? })`:** Returns 11 methods: `confirm(spec)`, `prompt(spec)` (delegated to `shell.showConfirm`/`shell.showPrompt` when present, else safe local modal with focus, `selectStem`, `trim()`, and `spec.validate`), `choose(spec)` (multi-action + optional `applyToAllLabel`), `showCustomModal(spec)`, `showPopover(spec)` (attached to `body` before `spec.mount(popover, close)` so synchronous `.focus()` and `close()` work identically in Core and External), `showShortcutsModal(title, sections)`, `closePopover()`, `closeAll()`, `isModalOpen()`, `isPopoverOpen()`, `dispose()`.
- **`selection` (11 functions):** `createSelectionState()`, `clearSelection(state, opts?)`, `computeNormalizedRect(x1, y1, x2, y2)`, `getSelectedIds(state, visibleIds?)`, `moveCursor(state, visibleIds, delta, opts?)`, `reconcileSelection(state, visibleIds)`, `selectAll(state, visibleIds)`, `selectByMarqueeRect(state, itemRects, rect, opts?)`, `selectRange(state, visibleIds, targetId, additive)`, `selectSingle(state, id)`, `toggleItem(state, id)`.
- **`shortcuts` (3 exports):** `buildShortcutSections(bindings)`, `formatShortcutKey(keyName)`, `createShortcutManager({ bindings, guardOverlays?, ignoreWhenHidden?, isActive?, isSuspended?, shell? })` returning `{ attach(documentObject, signal?), getSections(), handleKeyDown(event) }`. Skips hidden documents (`ignoreWhenHidden: true` default) and open host modals/context menus (`guardOverlays: true` when `shell` is supplied, auto-bound in external iframes), and resolves Shadow DOM targets via `event.composedPath()[0]` so typing inside Web Components never triggers host shortcuts.
- **`pointerDrag.createPointerDragController(options)` (Core, External iframe, and Handlers):** Returns `{ beginDrag(event, spec), cancel(), dispose(), isDragging(), shouldSuppressClick() }` with `6px` threshold, `250ms` post-drop click suppression, `rAF` edge auto-scroll, `Escape` cancel, and optional `Ctrl` copy mode.

## 6. Scoped Data, Settings, Files, Logs, State, and Desktop Host APIs

### 6.1 `context.transport` (`ScopedPluginTransport`)
Every `plugin*` and `invokePluginCommand` call ignores any caller-supplied `pluginId` argument and pins the verified `context.plugin.id`. Denied operations reject with `TransportError` (`permission_denied`, `origin_mismatch`, `config_scope_forbidden`, `unknown_command`, `transport_unavailable`).

| Permission / Origin Gate | Methods Available |
| :--- | :--- |
| **None (Active plugin)** | `kind`, `getActiveSchema()`, `pluginLogEvent(...)`, `pluginLogBatch(...)`, `pluginGetWorkspaceState()`, `pluginSaveWorkspaceState(...)`, `pluginClearWorkspaceState(...)`, `call(command, args)` (dispatched through 45-command allowlist below); Core also gets `hasEventStream` and `resolvePluginAssetUrl(_ignored, assetPath)`. |
| **`file:read`** | `getChangeGroup(id)`, `getEntity(entityId)`, `getHistorySnapshot(entryId)`, `getLinkGraph(req?)`, `listDocumentHistory(req?)`, `listEntities(filter?)`, `listEntitiesPage(filter?)`, `listFolders()`, `listVaultFiles()`, `listVaultFilesPage(filter?)`, `openVaultFile(relativePath, mimeType?)`, `pluginGetVaultFileTags(_ignored, relativePath)`, `pluginGetVaultThumbnail(_ignored, relativePath, size?)`, `pluginInspectVaultFilePreview(_ignored, relativePath)`, `pluginListVaultFileTags(_ignored, filter?)`, `queryVault(query?)`, `readVaultFileBase64(relativePath)`, `validateRawNom(rawSource, relativePath?)`. Core also gets `openFileExternally(relativePath)`, `revealFileInExplorer(relativePath)`, `resolveVaultFileUrl(relativePath)`, `resolveVaultThumbnailUrl(bucket, relativePath)`, and `resolveSystemThumbnailUrl(token)`. |
| **`file:read` + `os:launch` (declared & hash-pinned) + interactive + `userActivation`** | External `openFileExternally(relativePath)` and `call("open_file_externally", ...)`. |
| **`file:write`** | `appendBlock(req)`, `beginChangeGroup(req)`, `cancelChangeGroup(id, reason?)`, `createBinaryVaultFile(path, bytesBase64)`, `createEntity(req)`, `createFolder(path)`, `createRawTextFile(path, content?)`, `deleteBlock(req)`, `deleteEntity(id, expectedRev?, changeGroupId?)`, `finishChangeGroup(id)`, `insertBlockAfter(req)`, `moveBlock(req)`, `moveEntity(id, newPath, expectedRev?, changeGroupId?)`, `removeEntityField(req)`, `restoreDocumentVersion(req)`, `saveEntity(file, expectedRev, changeGroupId?)`, `saveRawNom(id, raw, expectedRev, changeGroupId?)`, `saveRawNomFile(path, raw, expectedRev)`, `saveRawTextFile(path, content, expectedRev)`, `setEntityField(req)`, `updateBlock(req)`, plus `pluginBatchUpdateVaultFileTags`, `pluginCopyFolder`, `pluginCopyVaultFile`, `pluginCreateBinaryVaultFile`, `pluginCreateRawTextFile`, `pluginDeleteFolder`, `pluginDeleteVaultFile`, `pluginMoveFolder`, `pluginMoveVaultFile`, `pluginRenameFolder`, `pluginSetVaultFileTags` (and Core-only Tauri IPC `pluginImportVaultFile`). |
| **`settings:read` / `settings:write`** | `pluginSettingsGet(req)`, `pluginSettingsSet(req)`, `pluginSettingsSetBatch(req)`, `pluginSettingsRemove(req)` (each pins verified `pluginId` and enforces zero cross-plugin access and Global Store ACLs). |
| **`sync:rules`** | `getSyncRulesFor(relativePath)` / `pluginGetSyncRulesFor(_ignored, relativePath)`. |
| **`wasm:execute`** | `invokePluginCommand(_ignored, command, payload?)` (external binaries require hash-pinned user approval). |
| **Core only (`origin === "core"`)** | `listPlugins()`, `file:write` Tauri-only `pluginImportVaultFile(_ignored, sourcePath, targetRelativePath)`, `sync:manage` (`configureWebdavSync(req)`, `getSyncConflict(id)`, `getSyncStatus()`, `getWebdavSyncConfig()`, `listSyncConflicts()`, `resolveSyncConflict(req)`, `testWebdavConnection(req?)`, `triggerSync()`), `log:read` (`getIndexHealth()`, `pluginGetLockTelemetry()`, `pluginGetLogs()`, `pluginGetLogsSince(sinceSeq)`, `pluginListLogFiles()`, `pluginReadLogFile(fileName)`), `log:manage` (`pluginClearLogs()`, `pluginResetLockTelemetry()`, `pluginRevealLogsDirectory()`). |

**`transport.call(command, args)` 45-Command Allowlist (`frontend/plugin-host/sandbox_dispatch.js`):**
`create_binary_vault_file`, `create_raw_text_file`, `get_active_schema`, `get_link_graph`, `get_sync_rules_for`, `get_vault_snapshot`, `invoke_plugin_command`, `list_entities_page`, `list_plugins`, `list_vault_files`, `list_vault_files_page`, `open_file_externally`, `open_vault_file`, `plugin_clear_logs`, `plugin_clear_workspace_state`, `plugin_copy_folder`, `plugin_copy_vault_file`, `plugin_create_binary_vault_file`, `plugin_create_raw_text_file`, `plugin_delete_folder`, `plugin_delete_vault_file`, `plugin_get_lock_telemetry`, `plugin_get_logs`, `plugin_get_logs_since`, `plugin_get_sync_rules_for`, `plugin_get_workspace_state`, `plugin_list_log_files`, `plugin_log_batch`, `plugin_log_event`, `plugin_move_folder`, `plugin_move_vault_file`, `plugin_read_log_file`, `plugin_read_vault_file_base64`, `plugin_rename_folder`, `plugin_reset_lock_telemetry`, `plugin_reveal_logs_directory`, `plugin_save_raw_text_file`, `plugin_save_workspace_state`, `plugin_settings_get`, `plugin_settings_remove`, `plugin_settings_set`, `plugin_settings_set_batch`, `query_vault`, `read_vault_file_base64`, `save_raw_text_file`. All other commands reject with `unknown_command`.

### 6.2 `context.settings` (`PluginSettingsApi`)
Single domain-scoped Key-Value Settings Store (`SettingsService`) enforcing strict two-axis ownership (**zero plugin-to-plugin read or write access** for both Core and External plugins) across three explicit storage buckets (`device`: `<app_local_data_dir>/settings.json`, `vault_local`: `<app_local_data_dir>/vaults/<vault_id>/settings.json`, and synced `vault_shared`: `<vault>/.stratomicon/config.nom` `VaultCfg01` `config_spec 1.0.0`, reconciled via Phase 0 `NOM Sync 1.0.0` + `SettingsBlockMerger`). Because `context.settings` omits any `pluginId` parameter, a plugin can address only its own `plugin:<id>` namespace (omit `global`, freely choosing `device`, `vault_local`, or `vault_shared` per key) or a named Global Store domain (`{ global: "<domain>" }`). External plugins may read only `global` and `editor` (zero global writes); Verified Core plugins may additionally read/write only manifest-declared `global_read_domains` / `global_write_domains` (never privileged `plugins` or `vaults`). Secret-like keys (`password`, `passwd`, `secret`, `token`, `credential`, `authorization`, `api_key`, `apikey`, `bearer`, `private_key`) and prototype keys (`__proto__`, `constructor`, `prototype`) are unconditionally rejected across all scopes and buckets:
- `get(key = null, options?: { bucket?: SettingsBucket, global?: string, view?: SettingsReadView }) -> Promise<SettingsValue | Record<string, SettingsValue> | undefined>`: Requires `settings:read`. Defaults to `"effective"` resolution (`env > vault_local > vault_shared > device > default`), or pass `bucket` / `view` (`"device" | "vault_local" | "vault_shared"`) for an exact raw single-bucket read (`vault_not_open` when no vault is open for vault buckets).
- `getAll(options?: { bucket?: SettingsBucket, global?: string, view?: SettingsReadView }) -> Promise<Record<string, SettingsValue>>`: Requires `settings:read`. Returns all key-value entries in the resolved scope and view.
- `set(key, value, options?: { bucket?: SettingsBucket, expectedVaultEpoch?: number | null, global?: string }) -> Promise<SettingsScopeSnapshot>`: Requires `settings:write`. `bucket` defaults to `"device"`; pass `"vault_local"` or `"vault_shared"` per key. Vault-scoped writes automatically attach `expectedVaultEpoch` (rejecting mismatches with `stale_vault_epoch`). External plugin quotas enforce `<= 64 KiB` local JSON and `<= 16 KiB` synced `.nom` (`settings_quota_exceeded`).
- `setBatch(entries, options?: { bucket?: SettingsBucket, expectedVaultEpoch?: number | null, global?: string }) -> Promise<SettingsScopeSnapshot>`: Requires `settings:write`. Atomically applies `SettingsBatchEntry[]` (`{ key, value?, remove? }`) or a plain `{ [key]: value | null }` record (`null`/`undefined` removes the key) in one transaction.
- `remove(key, options?: { bucket?: SettingsBucket, expectedVaultEpoch?: number | null, global?: string }) -> Promise<SettingsScopeSnapshot>`: Requires `settings:write`. Removes `key` from the target scope and bucket.
- `watch(callback, options?: { bucket?: SettingsBucket, global?: string, immediate?: boolean, keys?: string[], signal?: AbortSignal, view?: SettingsReadView }) -> () => void`: Reactive scope watcher available identically in Core plugins, `.nom`/file handlers, and sandboxed External iframes (`settings.*` RPC). Enforces `settings:read` (`permission_denied`) and readable scope ACLs (`config_scope_forbidden`), subscribes to `core:settings:changed` and `core:resync`, coalesces rapid bursts via microtask, discards stale async results on superseded generation, `vaultEpoch` change, unsubscribe, or teardown, invokes `callback(frozenEntries, { bucket, keys, reason, scope, vaultEpoch })` with error isolation, and returns an idempotent disposer auto-bound to `context.signal`, `options.signal`, and sandbox unmount.

### 6.3 `context.files` (`PluginFilesApi`)
All mutating methods require `file:write` and route exclusively through `MutationCoordinator`, tag reads (`getVaultFileTags`, `listVaultFileTags`) require `file:read`, and `createMediaUrlPool` provides managed full-resolution media URL resolution and Blob lifecycle cleanup (`file:read` / read-only system grants):
- `createMediaUrlPool(poolOptions?)` -> `Readonly<PluginMediaUrlPool>` (`acquire(source, opts?)`, `acquireBlobFallback(source, opts?)`, `trimMemory()`, `getStats()`, `dispose()`; validates safe direct URL schemes, neutralizes executable HTML/JS MIME types to `application/octet-stream`, bounds Base64 decoding, and revokes owned `blob:` URLs automatically on `trimMemory()` or `context.signal` abort)
- `batchUpdateVaultFileTags(relativePaths, addTags?, removeTags?)` -> `Promise<BatchUpdateVaultFileTagsResult>` (`file:write`; adds/removes hierarchical XMP tags across up to `256` vault images per call)
- `copyFolder(sourceRelativePath, targetRelativePath)` -> `Promise<CopiedFolder>` (recursive vault folder copy returning `{ copiedFileCount, copiedFolderCount, newRelativePath, oldRelativePath }`)
- `copyVaultFile(sourceRelativePath, targetRelativePath)` -> `Promise<VaultFileEntry>`
- `createBinaryVaultFile(relativePath, bytesBase64)` -> `Promise<VaultFileEntry>` (forbids `.nom`; strict Base64 bounded by `MAX_VAULT_BINARY_BYTES` in Core/HTTP/Tauri, and additionally bounded by the `1 MiB` `plugin-bridge/1` `MAX_RPC_PAYLOAD_BYTES` cap for sandboxed external iframes, ~768 KiB raw binary per RPC call)
- `createRawTextFile(relativePath, content = "")` -> `Promise<VaultFileEntry>`
- `deleteFolder(relativePath, deleteOptions?)` (`boolean` or `{ recursive?: boolean }`) -> `Promise<DeletedFolder>`
- `deleteVaultFile(relativePath, expectedRevision = null)` -> `Promise<IndexStats>`
- `getVaultFileTags(relativePath)` -> `Promise<VaultFileTagDetail>` (`file:read`; reads resolved hierarchical XMP tags, source `"sidecar" | "embedded" | "none"`, and optional `sidecarPath`)
- `importVaultFile(sourcePath, targetRelativePath)` -> `Promise<VaultFileEntry>` (**Core-only, Tauri IPC only**; never exposed over HTTP/MCP or `plugin-bridge/1`; rejects symlinks, non-regular files, `.nom` targets, and files exceeding `MAX_VAULT_BINARY_BYTES`)
- `listVaultFileTags(filter?)` -> `Promise<VaultFileTagsListing>` (`file:read`; queries indexed vault file tags and rolled-up `tagCounts` by optional `folderPrefix`, `tagPrefix`, `includeUntagged`)
- `moveFolder(oldRelativePath, newRelativePath)` -> `Promise<RenamedFolder>`
- `moveVaultFile(oldRelativePath, newRelativePath, expectedRevision = null)` -> `Promise<MovedVaultFile>`
- `renameFolder(oldRelativePath, newName)` -> `Promise<RenamedFolder>`
- `setVaultFileTags(relativePath, tags)` -> `Promise<VaultFileTagDetail>` (`file:write`; persists normalized hierarchical XMP tags per `core.image_tag_storage`)

### 6.4 `context.log` (`PluginLogApi`)
Requires zero manifest permissions; logs are tagged `PLUGIN:<plugin_id>`, rate-limited at **`128/s`**, redacted by `stratomicon-core`, and subject to `7`-day/`5`-file retention:
- `debug(event, fields?, message?)`, `info(event, fields?, message?)`, `warn(event, fields?, message?)`, `error(event, fields?, message?)`, `event(level, event, fields?, message?)` -> `Promise<{ recorded: boolean }>`.
- `batch(entries)` -> `Promise<{ droppedCount: number, recordedCount: number }>` (up to `32` entries per call, supported identically in Core and `<iframe sandbox="allow-scripts">` External plugins via `plugin-bridge/1` `log.batch`).
- `withContext(defaultFields)` -> `Readonly<PluginLogApi>` returning a scoped child logger merging `defaultFields` into subsequent single and batched entries.

### 6.5 `context.state` (`PluginStateApi`)
Stores disposable per-vault UI layout/view state inside `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json` (never synced; never store secrets or unsaved document buffers):
- `registerProvider({ version: number, capture: () => unknown, restore: (entry) => boolean | Promise<boolean>, resetToDefault: () => void }) => () => void`: Registers automatic state capture/restore. External iframes automatically flush dirty providers during graceful unmount.
- `markDirty() => void`: Marks plugin state dirty (debounced `450ms` in Core / `150ms` in External, flushed on vault switch, hide, and exit; gated during vault activation/restore to prevent clobbering saved state).
- `load() => Promise<{ data: unknown, version: number } | null>`: Reads the plugin's own slice.
- `save(data, options?: { expectedVaultEpoch?: number | null, immediate?: boolean, version?: number }) => Promise<boolean>`: Saves the plugin's own slice, defaulting `expectedVaultEpoch` to the active vault epoch and returning `Promise<boolean>` in both Core and External.
- `clear(expectedVaultEpoch?: number | null) => Promise<boolean>`: Clears the plugin's own slice, returning `Promise<boolean>` in both Core and External.
- `isEnabled() => boolean`: Reflects per-vault `app.restore_workspace_state` (live-synced via `session-state:changed` in both Core and External).

### 6.6 `context.systemFs` (`SystemFsHostApi`)
Desktop Tauri IPC only (`cfg(not(target_os = "android"))`; omitted on HTTP/MCP/Android). Every gated method requires **both** manifest declaration AND hash-pinned user approval (`approvedHostPermissions`), re-checks live descriptor approvals on invocation (immediate post-revocation denial), and is omitted from `context.systemFs` when unavailable so `typeof context.systemFs?.listDirectory === "function"` works identically in Core and External plugins. Over `plugin-bridge/1` (`frontend/plugin-host/iframe_rpc_system_fs.js`), non-Core `openWithApp`, `openTerminal`, `setDefaultApp`, `mountDevice`, `unmountDevice`, and `ejectDevice` require interactive focus AND active `navigator.userActivation.isActive`, and all fourteen mutating `system_fs:write` / `system_fs:trash` operations require active interactive focus (`isAuthorizedInteractive()`). Unmount/eject operations reject protected OS mounts and fixed drives, and map busy filesystems to `system_fs_device_busy`:

| Permission Gate | Methods |
| :--- | :--- |
| **Unconditional** | `getCapabilities() -> Promise<SystemFsCapabilities>` (returns all-false browser fallback on HTTP/Android; exposes `canChmod`, `canCreateSymlink`, `canSetDefaultApp`, etc.). |
| **Any of `system_fs:read`, `system_fs:write`, `system_fs:trash`** | `cancelJob(jobId)`, `onJobProgress(handler) -> () => void` (matches Rust `ipc.rs`; owner-scoped progress stream). |
| **`system_fs:read`** | `listPlaces()` (includes optional capacity `totalBytes`/`freeBytes`/`availableBytes` and mount/filesystem/removable metadata), `getDiskSpace(path)`, `listDirectory(path, opts?)`, `statPath(path)` (includes Unix `permissionsMode`), `measureDirectorySize(path, opts?)`, `searchDirectory(rootPath, opts?)`, `listRecents(opts?)`, `watchDirectory(path)`, `unwatchDirectory(watchId)`. |
| **`system_fs:write`** | `createDirectory(parentPath, name)`, `createFile(parentPath, name)`, `createSymlink(parentPath, name, targetPath, opts?)`, `renameEntry(path, newName)`, `moveEntries(sourcePaths, targetDir, opts?)`, `copyEntries(sourcePaths, targetDir, opts?)`, `deletePermanently(paths, opts?)`, `compressEntries(paths, targetArchivePath, opts?)`, `extractArchive(archivePath, targetDir, opts?)`, `setExecutable(path, executable)`, `setPermissions(path, opts)`. |
| **`system_fs:trash`** | `trashEntries(paths) -> Promise<string[]>` (returns created Trash IDs in input order for undo), `listTrash()`, `restoreTrashEntries(ids)`, `emptyTrash()`. |
| **`system_devices:read`** | `listDevices()`, `watchDevices()`, `unwatchDevices(watchId)`. |
| **`system_devices:manage`** | `mountDevice(deviceId)`, `unmountDevice(deviceId)`, `ejectDevice(deviceId)` (implies `system_devices:read` when declared). |
| **`os:launch`** | `listOpenWithApps(path)`, `openWithApp(path, appId?)`, `setDefaultApp(path, appId)`, `openTerminal(directoryPath)`. |

**Opt-In Determinate Job Progress (`onJobProgress` / `"system-fs:job-progress"`):** Pass a non-empty `options.jobId` to `copyEntries`, `moveEntries`, `deletePermanently`, `compressEntries`, `searchDirectory`, `extractArchive`, `measureDirectorySize`, or `setPermissions` to stream frozen `SystemFsJobProgress` snapshots (`{ jobId, operation, phase, indeterminate, bytesDone, bytesTotal, itemsDone, itemsTotal, currentPath }`) over desktop Tauri IPC (`stratomicon://system-fs-job-progress`). Anonymous calls omit progress tracking with zero overhead. Intermediate snapshots throttle at `50 ms` per job while lifecycle transitions (`"scanning"` -> `"running"` -> guaranteed terminal `"completed" | "cancelled" | "failed"`) emit immediately. Events are delivered strictly to the owning plugin while it remains active and holds declared and approved `system_fs:*`, with `pluginId` stripped.

### 6.7 Central Thumbnails (`context.thumbnails`) and Tier B Previews (`context.previews`)

Stratomicon provides one central, security-hardened visual thumbnail and structured file preview service shared by all Core plugins (`app-gallery`, `app-images`, `app-docs`), External sandboxed iframe plugins, `.nom` handlers, file handlers, and desktop `Files` plugins (`ADR-0004`, `STRAT-PLUGIN-026`).

#### 6.7.1 `context.thumbnails` (`PluginThumbnailsApi`)

| Member | Signature | Behavior and Invariants |
| :--- | :--- | :--- |
| `request` | `(options: ThumbnailRequestOptions) => Promise<ThumbnailClientResult>` | Resolves a single visual thumbnail for `options.target` (`{ kind: "vault", relativePath }` or desktop `{ kind: "system", path }`) at discrete bucket `options.size` (`"sm" = 64px`, `"md" = 256px` default, `"lg" = 512px`, `"xl" = 1024px`). Accepts optional `preserveAnimation?: boolean` (default `false`), `signal?: AbortSignal`, and `cacheBustToken?: string \| number \| null` (forwarded across both direct and sandboxed `"thumbnails.request"` RPCs). Returns `{ status: "ready", url, width, height, sourceWidth, sourceHeight, contentType, animated, cacheHit, etag, providerId, release() }` or `{ status: "unsupported", animated, mimeType }`. Callers MUST call `result.release()` when done (revokes owned `blob:` URLs in sandboxed iframes or base64 fallback). |
| `bindImage` | `(imageElement: HTMLImageElement, options: ThumbnailBindImageOptions) => ThumbnailImageBinding` | Managed leak-safe `<img>` controller: observes viewport visibility via `IntersectionObserver` (`rootMargin: "200px"`, disable with `lazy: false`), sets `data-thumbnail-state` (`"loading" \| "ready" \| "unsupported" \| "error"`), `data-thumbnail-animated` (`"true" \| "false"`), `data-thumbnail-provider`, and `data-thumbnail-error-code`, invokes optional `onLoaded`, `onUnsupported`, and `onError`, cancels stale loads monotonically, and integrates with `context.thumbnails.trimMemory()`, host `trimAllThumbnailBindings()`, and `document.visibilitychange` automatic restore. Returns `{ dispose(), reload(nextOptions?), restoreIfTrimmed(), trimMemory() }`. |
| `createPool` | `(poolOptions?: { maxConcurrent?: number, maxEntries?: number }) => Readonly<PluginThumbnailPool>` | Creates a bounded, singleflight, ref-counted LRU thumbnail pool (`maxConcurrent` clamped to `1..=8`, default `4`; `maxEntries` clamped to `16..=512`, default `128`) exposing `acquire(request, { priority?, signal? })` (returns frozen `{ key, release(), result, url }` or `null` for unsupported/disposed), `prefetch(request, { signal? })` (`"low"`-priority unpinned load returning `Promise<boolean>`), `bindImage(imageElement, request, options?)` (`IntersectionObserver`-pinned `<img>` binding that unpins when scrolled away, trims on `trimMemory()`, and restores on `visibilitychange`), `trimMemory()` (trims active pool bindings, cancels queued `"low"` prefetches, and evicts + revokes all unpinned `refCount === 0` entries), `getStats()` (frozen `{ activeCount, cacheSize, maxConcurrent, maxEntries, pinnedCount, queuedCount }`), and `dispose()` (aborts queued/in-flight work, disposes all bindings, and releases all entries including pinned ones). Auto-disposes on `context.signal` abort and sandbox unmount, and trims automatically on host `trimAllPluginRuntimes()` (including host-to-iframe `"memory:trim"` propagation for external plugins). |
| `trimMemory` | `() => void` | Immediately detaches active managed thumbnail `<img>` sources, trims active thumbnail pools (cancelling queued `"low"` prefetches and evicting unpinned entries), and revokes owned `blob:` URLs bound through this plugin context (without affecting sibling plugins), preserving targets for automatic restore when visible again. |

**Permission Gates and Transport Delivery:**
- **Vault target (`{ kind: "vault", relativePath }`):** Requires manifest `file:read`; enforces `core.excluded_paths` fail-closed (`path_excluded`) and `vault_epoch`. Core plugins load direct cached URLs (`stratomicon-plugin://localhost/thumb/vault/<bucket>/<path>` on Tauri or `/api/thumbnails/vault/<bucket>/<path>` on HTTP, with `HEAD` metadata/error probing); External iframes (`connect-src 'none'`) receive bounded base64 payloads over `plugin-bridge/1` `"thumbnails.request"` and materialize local `blob:` URLs revoked automatically on teardown.
- **Desktop `system` target (`{ kind: "system", path }`):** Desktop Tauri IPC only (`cfg(not(target_os = "android"))`). Requires declared AND hash-pinned approved `system_fs:read`. Rejects traversal, NUL/control/BiDi characters, and symlinks. Core plugins mint a single-file capability token (`plugin_resolve_system_thumbnail_token`, bounded `512`-entry LRU registry, revoked automatically on plugin disable, permission revoke, or vault change) and load `stratomicon-plugin://localhost/thumb/system/<token>` (`Cache-Control: no-store`, WebView-only CORS). External iframes receive bounded base64 PNG or animated raster payloads over `plugin-bridge/1` `"thumbnails.request"` (`plugin_get_system_thumbnail`) materialized as local `blob:` URLs.
- **Animated Format Preservation (`preserveAnimation: true`):** Multi-frame `image/gif`, animated `image/webp`, and `image/apng`/`image/png` (`acTL` `num_frames > 1`) set `animated: true`. When `preserveAnimation: true` and the source file fits within bounded size limits (`<= 8 MiB` for RPC/iframe passthrough), the host delivers the validated native animated raster stream so animations play natively. `image/svg+xml`, HTML, and XHTML are **never** passed through as animated rasters (`animated: false`).
- **Strict Error Contract (No Silent Fallback):** Operational errors propagate strictly as `TransportError` (and on `bindImage` via `onError(error)` + `data-thumbnail-error-code`):

| Error Code | HTTP Status | Meaning and Recommended UI Handling |
| :--- | :---: | :--- |
| `status: "unsupported"` / `thumbnail_unsupported_type` | `422` | File type has no active WASM provider or OS thumbnailer. Render a clean static file-type icon (not an error banner). |
| `thumbnail_os_backend_unavailable` | `503` | OS thumbnail backend is unavailable or has no configured thumbnailers. Surface diagnostic error badge/tooltip. |
| `thumbnail_os_backend_failed` | `502` | OS thumbnailer exited non-zero or returned an error. Surface diagnostic error state (never fall back to raw file bytes). |
| `thumbnail_provider_failed` | `502` | Matched plugin WASM `thumbnail_provider` trapped or failed. Surface diagnostic error state. |
| `thumbnail_timeout` | `504` | Thumbnail rendering exceeded wall-clock timeout. Surface timeout state with manual retry action. |
| `thumbnail_invalid_output` | `502` | Backend or provider produced corrupt, oversized (`> 2 MiB` for `sm`/`md`/`lg`, `> 4 MiB` for `xl`), or non-PNG bytes. Surface error state. |
| `thumbnail_too_large` | `413` | Source file exceeds `thumbnails.max_source_file_mb` (default `50 MB`). Display file-size badge / static icon. |
| `invalid_thumbnail_bucket` | `400` | Caller passed a size outside `"sm" \| "md" \| "lg" \| "xl"`. Programming error. |
| `path_excluded` | `403` | Vault path matches `core.excluded_paths` (zero existence oracle). |
| `system_fs_unavailable` / `host_permission_approval_required` | N/A | Desktop `system` target requested on HTTP/Android or without approved `system_fs:read`. |

#### 6.7.2 `context.previews` (`PluginPreviewsApi`)

`await context.previews.inspect({ target })` returns a pure-data, bounded `FilePreview` DTO (`Promise<FilePreview>`) without invoking external OS thumbnailers or WASM:

- **Vault targets** require `file:read` (enforcing `core.excluded_paths`); **desktop `system` targets** require declared + approved `system_fs:read` (Tauri desktop only).
- **Returned `FilePreview` fields (`types/frontend/files_system_fs.d.ts`):**
  - `kind: "archive" | "audio" | "binary" | "document" | "folder" | "image" | "pdf" | "text" | "video"`
  - `title: string`, `fileName: string`, `mimeType: string`, `sizeBytes: number` (`0` for folders), `thumbnailSupported: boolean`, `animated: boolean`
  - Optional raster header dimensions: `width: number | null`, `height: number | null` (parsed directly from bounded leading bytes)
  - Optional vault cover image: `coverRelativePath: string | null` (discovered entity-blindly on `.nom` `document` previews)
  - `excerptLines: string[]` (up to `16` sanitized single-line document/text lines, or up to `20` sorted sample child/archive entry names for `folder` and `.zip` `archive` previews)
  - `metadata: PreviewMetadataItem[]` (up to `12` ordered `{ key, label, value }` chips such as `extension`, `size`, `dimensions`, `format`, `animated`, `encoding`, `entries`, `uncompressed`, `directive`, `blocks`, `links`, `backlinks`, `items`, `folders`, `files`)

#### 6.7.3 Authoring a Custom WASM `thumbnail_provider` Plugin

Any plugin can extend Stratomicon's thumbnail pipeline for custom or domain-specific formats (for example `.kra`, `.psd`, `.stl`, `.epub`, `.blend`) by declaring `wasm` + `thumbnail_provider` in `plugin.nom`:

```text
    permissions wasm:execute

    wasm wasm-main 2026-12-28T00:00:00Z {
        path "thumb_provider.wasm"
        mode required
        commands render_thumbnail
    }

    thumbnail_provider tp-custom 2026-12-28T00:00:00Z {
        extensions ".psd" ".kra"
        mime_types "image/vnd.adobe.photoshop"
        wasm_command render_thumbnail
        priority 150
        supports_system_files true
    }
```

Inside `render_thumbnail`, the WASM guest receives `{ "format": "png", "maxEdgePx": number, "mimeType": string }`, reads the single file via ABI v2 `stratomicon_host::{file_size, read_file_slice}` (bounded by `WasmSandboxLimits::for_thumbnail()`: `32 MiB` RAM, `25M` fuel, `32 MiB` file read, `64 KiB` input, `6 MiB` output), and returns either `{ "status": "unsupported" }`, `{ "status": "ok", "format": "png", "bytesBase64": "...", "sourceWidth"?: u32, "sourceHeight"?: u32 }`, or `{ "status": "ok", "format": "rgba", "bytesBase64": "...", "width": u32, "height": u32, "sourceWidth"?: u32, "sourceHeight"?: u32 }` (automatically PNG-encoded and verified by the host).

#### 6.7.4 Implementing a Desktop `Files` Plugin with Thumbnails and Previews

A desktop `Files` plugin browsing both vault folders and OS directories via `context.systemFs` can integrate directly against this API without writing any image decoder, cache, or OS thumbnailer bridge:

1. **Manifest (`plugin.nom`):** Declare `permissions file:read file:write system_fs:read system_fs:write system_fs:trash os:launch clipboard:read clipboard:write` and a `window_mode multi` `ui_slot` (`region window`).
2. **Choose target discriminator per active root:**
   - Inside a vault view: `const target = { kind: "vault", relativePath: entry.relativePath };`
   - Inside a desktop filesystem view (`context.systemFs.listDirectory`): `const target = { kind: "system", path: entry.path };`
3. **Bind virtualized grid or list cards with `context.thumbnails.bindImage`:**

```js
function mountFileTileThumbnail(context, cardImageElement, entry, sizeBucket) {
    const target =
        entry.scope === "vault"
            ? { kind: "vault", relativePath: entry.relativePath }
            : { kind: "system", path: entry.path };

    return context.thumbnails.bindImage(cardImageElement, {
        cacheBustToken: entry.modifiedAtMs ?? null,
        lazy: true,
        preserveAnimation: true,
        size: sizeBucket, // "sm" (list), "md" (grid), "lg" (large grid), "xl" (quick preview)
        target,
        onLoaded({ animated, providerId }) {
            cardImageElement.hidden = false;
            cardImageElement.title = animated ? `Animated (${providerId})` : providerId;
        },
        onUnsupported() {
            // Clean unsupported format (422): hide <img> and display monochrome filetype icon.
            cardImageElement.hidden = true;
        },
        onError(error) {
            // Strict operational failure (502/503/504/413): surface explicit error badge.
            cardImageElement.hidden = true;
            context.log.warn("files.thumbnail_failed", {
                code: error?.code ?? "unknown",
                path: entry.name,
            });
        },
    });
}
```

4. **Drive the Right Inspector / Quick-Preview drawer with `context.previews.inspect`:**
   - On selection change, abort any previous `AbortController`, call `const preview = await context.previews.inspect({ target })`, check `if (signal.aborted) return;`, and render the structured pane by `preview.kind` (`document` title/metadata chips/`excerptLines`/optional `coverRelativePath`, `text` monospace `excerptLines`, `folder` or `archive` `metadata` counts + `excerptLines` sample names, or media `width`/`height`/`metadata` + high-res `"lg"` / `"xl"` `bindImage` preview when `preview.thumbnailSupported` is `true`).
5. **Open files through authoritative Shell routing:**
   - Vault files: `await context.shell.openVaultFile(entry.relativePath, { siblings })`.
   - Desktop files: `const handled = await context.shell.openSystemFile(entry.path, { mimeType: entry.mimeType });`; if `handled` is `false` (`"none"` or unsupported viewer), offer or invoke `await context.systemFs.openWithApp(entry.path)` (requires `os:launch` + user gesture).
6. **Memory and teardown hygiene:**
   - Dispose each `ThumbnailImageBinding` when a virtualized row recycles (`binding.dispose()`), call `context.thumbnails.trimMemory()` inside `trimPluginMemory()` and hidden-tile handlers, and rely on `context.signal` / `windowContext.signal` abort guards after every `await`.

### 6.8 Isolated Per-Plugin Secret Storage (`context.secrets`, `STRAT-PLUGIN-027`)

`context.secrets` (`Readonly<PluginSecretsApi>`) lets active plugins store and retrieve their own passwords, API keys, or tokens strictly outside the vault in the native OS keyring (Windows Credential Manager, Linux Freedesktop Secret Service, Android `AndroidKeyStore`) with explicit zero-disk RAM emergency fallback when the OS keyring is locked or unavailable.

| Method | Signature | Required Permission | Behavior and Guarantees |
| :--- | :--- | :--- | :--- |
| `set` | `(key: string, value: string, options?: { scope?: "device" \| "vault" } \| "device" \| "vault") => Promise<CredentialStorageStatus>` | `secrets:write` | Validates `key` (`1..=64` ASCII `[a-z0-9][a-z0-9._-]*`, no `..`, `:`, `/`) and `value` (`1..=4096` UTF-8 bytes, no NUL/CR/LF). Persists under `v1:plugin:<own_id>:<scope>:...` and returns `CredentialStorageStatus` indicating whether OS keyring or RAM session fallback (`fallbackActive: true`, `persistent: false`) stored the secret. |
| `get` | `(key: string, options?) => Promise<string \| null>` | `secrets:read` | Returns the secret stored strictly by this plugin for `(scope, key)`, or `null` when absent. |
| `has` | `(key: string, options?) => Promise<boolean>` | `secrets:read` | Checks existence for this plugin's `(scope, key)` without returning secret bytes. |
| `delete` | `(key: string, options?) => Promise<boolean>` | `secrets:write` | Deletes this plugin's `(scope, key)` from OS keyring and RAM cache (tracking deferred delete if the keyring is locked so deleted secrets never resurrect). |
| `getStorageStatus` | `(options?) => Promise<CredentialStorageStatus>` | `secrets:read` or `secrets:write` | Returns non-secret `{ backend, fallbackActive, fallbackReason, persistent }` metadata so plugin UI can warn users if OS keyring fallback is active. |

**Security Invariants:**
- **Immutable caller identity:** Host code pins `pluginId` on `createScopedPluginSecretsApi` (`frontend/plugin-host/sandbox_secrets.js`) and inside `plugin-bridge/1` (`secrets.*` RPC ignores any `params.pluginId` sent by an external iframe). No plugin can read, test, overwrite, or delete another plugin's secrets or host WebDAV credentials.
- **Independent host-privileged approvals:** Both `secrets:read` and `secrets:write` are host-privileged (`RiskLevel::High`). Verified Core plugins permanently hold declared permissions; External plugins require explicit hash-pinned user approval per permission (`secrets:write` NEVER implies `secrets:read`, and package edits revoke approval automatically).
- **Tauri IPC only:** Excluded from `stratomicon-server` HTTP REST and MCP `2026-07-28` (`transport_unavailable` when running against standalone HTTP transport).
- **Bounded fallback and log redaction:** Emergency fallback stays strictly in RAM (zero disk files, `64` secrets per plugin / `512` total -> `plugin_secret_limit_exceeded`), registers stored/read values for `LogStore` dynamic redaction, and clears RAM caches on shutdown (`wipe_all_credential_caches`).

## 7. `.nom` Entity/Block Handlers and File Handlers

Handler-only Web Component plugins omit `ui_slot` blocks and load lazily with `?v=<sha12>` only when a matching entity, block, or file extension opens.

### `.nom` Handler Custom Element Contract (`NomHandlerViewContext`)
- **Lifecycle methods on element:** `setPluginContext(context)` (or `.pluginContext` property setter), `updateNomContext(nextNomContext)` (for incremental updates without remounting), and `disconnectedCallback()` (invoked once cleanly by host/browser without double invocation). Modules exporting `.nom` or `file_handler` components implement `registerNomComponents(globalObject, ui)` (where `ui` exposes `ui.dom.defineNomElement`); heavy runtimes may also export module-level `disposePluginRuntime()` and `trimPluginMemory()`.
- **Context fields:** Frozen `{ clipboard, handler, log, nom, pluginId, previews, resolveAssetUrl, settings, signal, thumbnails, transport, ui }` (`clipboard` exposes permission-gated `ShellClipboardApi` when available; `thumbnails` and `previews` expose the central scoped thumbnail/preview APIs; `resolveAssetUrl` returns `null` in external sandboxes where `frame-src 'none'` applies).
- **`context.nom` data and callbacks:**
  - Data: `activeSchema`, `block`, `blockIndex`, `blockRule`, `detail`, `diagnostics`, `editingTarget`, `entityRule`, `file`, `focusHint`, `headingNumberLabel`, `isEditing`, `readOnly`, `theme`, `vaultEpoch`.
  - **Least-privilege redaction (`nom_block`):** For external block handlers (`surface === "nom_block"`), the host omits `file` and redacts `detail` to `{ entityDirective, entityId, revision, title }` so block handlers without `file:read` cannot inspect sibling blocks or full `rawNom`.
  - Callbacks: `createIcon(iconName, extraClass?)`, `onCancelInline()`, `onCommitInline()`, `onDirtyChange()`, `onInputBlock(block)` and `onMutateBlock(block)` (bound strictly to the mounted block's host-captured `block.id` in `app-docs` with structural child-node validation so external block handlers cannot rewrite sibling blocks, inject malformed AST children, or mutate block directives), `onInputFile(file)` and `onMutateFile(file)` (structurally validated in `app-docs` with pinned `entity.id`, `entity.directive`, and `nomVersion`), `onNavigateEntity(entityId, blockPath?)`, `onOpenExternalLink(kind, target, options?)`, `onRegisterCardChrome("framed" | "default")`, `onRegisterCommitMode("enter" | "ctrl-enter")`, `onRegisterFocusTarget(element)`, `onStartEdit(focusHint?)`, plus External `reportHeight(heightPx)` (clamped `48..2400px` and automatically driven by `ResizeObserver` on `#plugin-root` for `nom_block` and `nom_entity` surfaces, falling back to `MutationObserver` only when `ResizeObserver` is absent). Over `plugin-bridge/1`, `onMutateBlock`, `onMutateFile`, and `onCommitInline` await and propagate exact `boolean` results, edit-only callbacks fail closed while `readOnly` is true, and trusted focus and allowed shortcuts inside external `.nom` and `file_handler` iframes forward to the enclosing Tile Window. Core-only privileged callbacks (`onCopyText`, `onOpenPluginSettings`) are stripped from external handlers. Host merges partial `update(nextNomContext)` calls cleanly so updated closures take effect without dropping omitted callbacks.

### Non-`.nom` File Handler Contract (`PluginFileHostContext`)
- **Lifecycle methods on element:** `setPluginContext(context)` (or `.pluginContext` setter) and `disconnectedCallback()`.
- **Context fields:** Frozen `{ file: { fileName, relativePath, sizeBytes }, handler, hasWasm, log, pluginId, previews, settings, signal, syncRules, thumbnails, transport, ui, wasmEnabled }`, plus `openExternally()` in External sandboxes (requires `file:read`, `os:launch`, interactive focus, and active user gesture).

## 8. Shell Event Bus and `CoreEvent` Delivery (`shell.on`)

Core plugins subscribe directly to the host event bus. External plugins receive only `"theme:changed"`, `"memory:trim"`, `"session-state:changed"`, `"session-state:flush"`, `"session-state:reset"`, `"vault:epoch"`, `"core:resync"`, owner-scoped `"system-fs:job-progress"` (when holding declared and approved `system_fs:*`), host-only `"shell:command-run"` (for Command Palette execution), host-only `"shell:open-link"` (for targeted `link_handler.window_slot` windows), permission-filtered `"core:event"` (+ mapped `core:*` topic), and three iframe-local surface events (`"resize"`, `"slot:activate"`, `"slot:action"`). External `context.state` RPCs route through `sessionStateController` (honoring `restore_workspace_state`, serialized writes, and bounded unmount-save awaits).

### 8.1 Host Shell Events

| Event Name | Payload Shape | Core | External |
| :--- | :--- | :---: | :---: |
| `theme:changed` | Core: `{ theme }`; External: `{ theme, tokens, motion }` (28-token snapshot plus synced `data-theme` and `data-motion`; single fixed interface scale, no `data-density`) | Yes | Yes |
| `session-state:changed` | `{ enabled: boolean }` | Yes | Yes |
| `vault:opened` | `VaultSnapshot` (`{ entities, files, folders, stats, vaultPath }`) | Yes (awaited) | No (receives sanitized `core:vault:opened`) |
| `index:rebuilt` | `{ stats: IndexStats }` | Yes (awaited) | No (receives sanitized `core:index:rebuilt`) |
| `settings:changed` | `SettingsSnapshot` | Yes | No (receives scope-gated `core:settings:changed`) |
| `plugins:changed` | `{ plugins: PluginDescriptor[] }` | Yes | No (receives sanitized `core:plugins:changed`) |
| `file-handlers:changed` | `{ handlers: FileHandlerPreference[] }` | Yes | No |
| `window:focused` | `{ windowId: string \| null, workspaceId: number }` (strictly on focus/workspace change) | Yes | No |
| `shell:open-entity` | `{ blockId, entityId, newWindow, windowId }` | Yes | No |
| `shell:open-vault-file` | `{ newWindow, opened, relativePath, siblings, windowId }` | Yes | No |
| `shell:open-link` | `{ kind, label, newWindow, target, windowId }` | Yes | Yes (host-only for target window) |
| `shell:external-file-drop` | Frozen `{ clientX, clientY, paths, windowId }` | Yes | No |
| `logging:changed` | Logging policy snapshot (emitted by Core `app-log`) | Yes | No |
| `clipboard:changed` | Metadata-only `ClipboardInfo` (`{ effect, hasItem, hints, id, isSamePlugin, itemCount, preview, revision, sourceOrigin, sourcePluginId, sourceWindowId, types }`, zero raw payload) | Yes | Yes |
| `clipboard:consumed` | `{ itemId, revision, targetPluginId, targetWindowId }` (delivered strictly to originating `sourcePluginId` after a cut paste commits) | Yes (source only) | Yes (source only) |
| `system-fs:job-progress` | Frozen `SystemFsJobProgress` (`{ bytesDone, bytesTotal, currentPath, indeterminate, itemsDone, itemsTotal, jobId, operation, phase }`; `pluginId` stripped; desktop Tauri IPC opt-in via `options.jobId`) | Yes (owner + `system_fs:*`) | Yes (owner + `system_fs:*`) |
| `resize` / `slot:activate` / `slot:action` | `{ width, height }` / `{ slotId }` | No | Yes (iframe-local) |

### 8.2 Core Event Stream (`core:event` and Mapped `core:*` Topics)

| External Permission Gate | Mapped Topics Delivered to External Iframes |
| :--- | :--- |
| **None (Sanitized; paths/stats stripped)** | `core:vault:opened`, `core:vault:closing`, `core:vault:closed`, `core:index:rebuilt`, `core:index:health_changed`, `core:plugins:changed`, `core:resync` (including sequence gaps) |
| **`file:read`** | `core:entity:created`, `core:entity:updated`, `core:entity:moved`, `core:entity:deleted`, `core:folder:created`, `core:folder:renamed`, `core:folder:deleted`, `core:file:changed`, `core:file:moved`, `core:file-tags:updated`, `core:change_group:updated` |
| **`settings:read` + readable scope** | `core:settings:changed` (filtered strictly to own `plugin:<id>`, `global:global`, or `global:editor`) |
| **`system_fs:read` (declared & approved, own watches only)** | `core:fs:changed` (`ownerPluginId` verified and stripped before delivery) |
| **`system_devices:read` (declared & approved, own watches only)** | `core:devices:changed` (`ownerPluginId` verified and stripped before delivery) |
| **Never delivered to External** | `logs_*`, `sync_*`, `vault_registry_changed` |

## 9. `plugin-bridge/1` Protocol Bounds and Rust Host Security

### 9.1 Sandbox Handshake, CSP, and Rate Limits
1. **Handshake:** Host mounts `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` with `#nonce=<32-hex CSPRNG>` (fails closed without CSPRNG). Under Tauri (`transport.resolveSandboxFrameUrl()`), the frame loads the static non-local `stratomicon-plugin://localhost/sandbox` (or `http(s)://stratomicon-plugin.localhost/sandbox`) loader document (so host `tauri.conf.json` `script-src` stays locked down without `blob:` or `'unsafe-inline'`), completes a single-use stage-1 `sandbox:loader-ready` -> `host:bootstrap` (`baseStyles` + `bootstrapSource`) exchange, and then runs the bootstrap runtime; in HTTP/browser mode or mocks without `resolveSandboxFrameUrl()`, the host falls back cleanly to a host `blob:` HTML document. Both paths enforce strict SHA-256 CSP (`default-src 'none'; script-src ... 'sha256-...' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'`). On verified `sandbox:ready` (`event.origin === "null"`, `iframe.contentWindow !== null`, exact `nonce`), host transfers `MessageChannel.port2` via `host:init`.
2. **Error Redaction:** `plugin-bridge/1` forwards sanitized `{ code, message }` (`<= 512` chars) only for structured `TransportError` instances; all unexpected internal host exceptions return `{ code: "rpc_error", message: "Plugin RPC operation failed." }`.
3. **In-Place Crash-Card Recovery (`"Retry plugin"` / `handle.retry()`):** When an external iframe fails handshake or hits a fatal error, `mountSandboxedPluginIframe` (`frontend/plugin-host/iframe_host.js`) mounts a safe-DOM crash card with a `"Retry plugin"` button (`data-action="retry-sandbox-plugin"`) wired to `handle.retry()`. Calling `handle.retry()` checks live lifecycle eligibility (`!disposed`, `!unmounting`, `isAlive()`, `isPluginActive()`, `isCurrentEpoch()`), stops any residual channel, increments monotonic `sessionGeneration` to invalidate stale in-flight fetches/timers, mounts a fresh `<iframe sandbox="allow-scripts">` inside the existing `.plugin-sandbox-host` wrapper without recreating `WindowShell` or disturbing BSP layout, calls `onIframeReplaced`, and runs a new authenticated `MessageChannel` handshake.
4. **On-Demand Diagnostics Probe (`host:diagnostics-probe` -> `sandbox:diagnostics-report`):** Privileged Core log viewers inspecting `shell.getBridgeDiagnosticsSnapshot()` trigger a bounded (`150 ms` timeout) `host:diagnostics-probe` request over active iframe `MessagePort`s. The sandbox bootstrap responds with `{ moduleBlobUrls, thumbnailBlobUrls, thumbnailPoolEntries }` metadata counts only, without exposing URLs or plugin data.

| Security / Resource Bound | Enforced Limit |
| :--- | :--- |
| Handshake / Graceful unmount timeout | `10,000 ms` / `120 ms` |
| Host / Client RPC timeout | `15,000 ms` / `16,000 ms` (exempt: `shell.showConfirm`, `shell.showPrompt`) |
| RPC request rate limit (`O(1)` ring buffer) | `120` requests / `1,000 ms` |
| Concurrent inflight RPCs (host / client cap) | `32` host inflight / `128` client pending |
| Max RPC payload bytes / AST nodes / depth / method len | `1 MiB` / `16,384` nodes / depth `16` / `96` chars |
| Concurrent interactive modals per external plugin | `1` (`too_many_requests`) |
| Max Command Palette registrations per external plugin | `32` (`too_many_requests`, auto-prefixed `<plugin_id>:`) |
| Max clipboard `Paste as` actions per external plugin | `16` (`MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN`, plugin-scoped across all frames of that plugin) |
| `sandbox:focus` & `plugin:error` rate limits | `20` / `1,000 ms` each (`plugin:error` clamped `<= 512` chars before regex) |
| Asset / UI-kit CSS streaming fetch limits | `4 MiB` (`10s`) / `512 KiB` (`4s`), `redirect: "error"`, same-origin/loopback allowlist, in-flight dedup |
| Multi-module ES graph & dynamic `import()` (`plugin.loadModuleGraph`) | Contained relative `.js`/`.mjs` only, `24 MiB` total / `512` files per session (hash-cached, bounded parallel prefetch, zero-RPC repeat dynamic hits), post-order Blob URL materialization revoked on unmount |
| Forbidden object keys | `__proto__`, `constructor`, `prototype` |

### 9.2 Rust Plugin Host Security Invariants (`stratomicon-plugin`, `stratomicon-core`, `stratomicon-app`, `stratomicon-server`)
- **Active-Document Sandbox CSP, Untrusted JS MIME Downgrade, Static `/sandbox` Loader, `/system-file/<token>` & `/thumb/*` Capability Grants, and `/vault/*` CORS Isolation:** Both Tauri `stratomicon-plugin://` (`crates/stratomicon-app/src/protocol.rs`) and `axum` HTTP (`crates/stratomicon-server/src/http/{binary,files,plugins,thumbnails}.rs`) emit `Content-Security-Policy: sandbox; default-src 'none'` on `text/html`, `image/svg+xml`, and `application/xhtml+xml` across all `/vault/*`, `/system-file/*`, `/api/files/raw/*`, and plugin assets (exempting only `--frontend-dir` static hosting), and downgrade executable JavaScript MIME types on untrusted raw file routes (`/vault/*`, `/system-file/*`, and `/api/files/raw/*`) to `text/plain; charset=utf-8` paired with `X-Content-Type-Options: nosniff` (preserving `text/javascript` strictly on `/plugins/*` and `--frontend-dir` static frontend assets). On Tauri, exact `/sandbox` (`GET`/`HEAD` only, `405` otherwise, `400` on trailing segments, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, zero `Access-Control-Allow-Origin`) serves the immutable external-plugin sandbox loader with a runtime-computed SHA-256 CSP digest so `tauri.conf.json` `script-src` requires zero relaxation. `/system-file/<token>` serves single-file read-only desktop capability grants minted by `plugin_resolve_system_file_open` (`Cache-Control: no-store`, bounded `MAX_SYSTEM_FILE_GRANTS = 64` LRU registry, Unix `(dev, ino)` swap detection, synchronous caller/target/epoch re-verification, immediate revocation on disable/permission revoke/vault switch). `/thumb/vault/<bucket>/<path>` and `/thumb/system/<token>` serve sanitized PNG thumbnails (and safe animated rasters when `preserveAnimation: true`, never SVG) with `X-Content-Type-Options: nosniff`, `X-Stratomicon-Error-Code`, `X-Stratomicon-Thumbnail-*` expose-headers, bounded `512`-entry LRU system thumbnail capability grants, and WebView-only CORS. `/vault/*`, `/system-file/*`, and `/thumb/*` CORS (including `OPTIONS` preflights) are restricted strictly to Tauri WebView origins (excluding `stratomicon-plugin://` origins). `HEAD` and `416` responses short-circuit without reading asset/file payloads.
- **Fault-Tolerant Policy & Ruleset Isolation:** Disabling external plugins (`set_allow_external_plugins(false)`) never scans malformed external packages on disk; `open_vault` isolates broken external plugin candidates per package (`load_external_plugins_dir_resilient`, logging warnings instead of aborting vault open); unreadable external rulesets fall back to Core-only rulesets instead of clearing `CompiledRegistry`; `device` `settings.json` persistence applies targeted updates so `vault_local` and `vault_shared` overrides never leak across vaults, corrupt regular local `settings.json` resets cleanly to empty, and corrupt synced `<vault>/.stratomicon/config.nom` fails closed read-only without deleting the file.
- **WASM ABI v2 Hardening:** `apply_wasm_settings_mutations` enforces `MAX_WASM_SETTINGS_MUTATIONS_PER_CALL = 64` on guest `"settingsMutations"` (paired with least-privilege `"settings"` input `{ own, global }` and `expected_vault_epoch` validation); WASM log records cap fields at `24` with `O(1)` container summaries; `commit_plugin_command` verifies constant-time `package_sha256` against the live registry via zero-clone `verify_command_executable`; `OpenedScopedFile::open` verifies segment-by-segment non-symlink walk and canonical vault-root containment (`WasmFileInput::ContainedFile`).
