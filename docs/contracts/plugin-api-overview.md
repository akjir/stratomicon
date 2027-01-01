# Stratomicon Plugin API Overview

**Category:** Internal Architecture (Generated) ([Specification Governance](../spec-governance.md))

> [!NOTE]
> Generated deterministically from [`docs/contracts/plugin-api-contract.json`](plugin-api-contract.json). Do not edit manually. Regenerate with `python3 scripts/sync-plugin-api.py --write`.

## 1. Contract Versions and Sandbox Limits

| Metric | Value |
| :--- | :--- |
| Schema version | `1` |
| Contract version | `0.5.0` |
| `plugin_spec` version | `0.5.0` |
| `ruleset_spec` version | `0.5.0` |
| `view_spec` version | `0.1.0` |
| `stratomicon-ui` version | `1.0.0` |
| Bridge protocol | `plugin-bridge/1` |
| WASM ABI version | `2` |
| `windowShell` methods | `23` |
| `context.ui` namespaces / symbols | `7` / `65` |
| `plugin-bridge/1` RPC allowlist | `192` methods |
| Host-to-sandbox events | `23` topics |
| RPC rate / inflight / timeout | `120 req/s` / `32` inflight / `15000 ms` |
| State quota (per plugin / total) | `65536 B` / `262144 B` |
| Command / menu / header caps | `32` cmds / `32` items (depth `4`) / `6` header actions |

## 2. Permissions Catalog

| Permission | Host Privileged | Core Only | Scope |
| :--- | :--- | :--- | :--- |
| `cache:read` | `no` | `no` | Read, list, and inspect isolated cache entries inside this plugin's sandboxed persistent and temp cache partitions. |
| `cache:write` | `no` | `no` | Write, delete, and clear isolated cache entries inside this plugin's sandboxed persistent and temp cache partitions. |
| `file:read` | `no` | `no` | Read vault entities, files, folders, queries, link graphs, thumbnails, and previews. |
| `file:write` | `no` | `no` | Create, update, move, copy, and delete vault entities, files, and folders. |
| `settings:read` | `no` | `no` | Read own plugin settings scope and allowed Global Store domains. |
| `settings:write` | `no` | `no` | Write and remove keys in own plugin settings scope or Core-declared Global Store write domains. |
| `sync:rules` | `no` | `no` | Declare sync rules and WASM sync conflict hooks. |
| `sync:manage` | `no` | `yes` | Core-only permission to configure and invoke WebDAV vault synchronization. |
| `log:read` | `no` | `yes` | Core-only permission to read structured diagnostic logs and bridge diagnostics. |
| `log:manage` | `no` | `yes` | Core-only permission to clear logs, configure retention, and clear bridge diagnostics. |
| `clipboard:read` | `yes` | `no` | Read unified Shell clipboard items, inspect cut state, and execute Paste as actions. |
| `clipboard:write` | `yes` | `no` | Write, clear, or copy text to the unified Shell and OS clipboard. |
| `secrets:read` | `yes` | `no` | Read or check existence of secrets owned exclusively by this plugin in OS keyring or session fallback storage. |
| `secrets:write` | `yes` | `no` | Store or delete secrets owned exclusively by this plugin in OS keyring or session fallback storage. |
| `system_fs:read` | `yes` | `no` | Read desktop host filesystem directories, metadata, disk space, watches, and previews. |
| `system_fs:write` | `yes` | `no` | Create, rename, move, copy, archive, extract, or permanently delete desktop host files. |
| `system_fs:trash` | `yes` | `no` | Move desktop host files to Trash, list Trash items, restore, or empty Trash. |
| `system_devices:read` | `yes` | `no` | Enumerate and watch removable desktop storage devices. |
| `system_devices:manage` | `yes` | `no` | Mount, unmount, or eject removable desktop storage devices. |
| `os:launch` | `yes` | `no` | Launch desktop applications, terminals, or external system file openers under user activation. |
| `network:external` | `yes` | `no` | Declared marker for plugins intending external network behavior (reserved). |

## 3. External Sandbox `context` Surface

Top-level keys: `bridge`, `cache`, `documentObject`, `files`, `globalObject`, `log`, `plugin`, `pluginId`, `previews`, `secrets`, `settings`, `shell`, `signal`, `state`, `systemFs`, `thumbnails`, `transport`, `ui`.

| Namespace | Methods and Properties |
| :--- | :--- |
| `context.bridge` | `on`, `protocol`, `request` |
| `context.cache` | `clear`, `delete`, `get`, `list`, `put`, `stats` |
| `context.files` | `batchUpdateVaultFileTags`, `copyFolder`, `copyVaultFile`, `createBinaryVaultFile`, `createMediaUrlPool`, `createRawTextFile`, `deleteFolder`, `deleteVaultFile`, `getVaultFileTags`, `listVaultFileTags`, `moveFolder`, `moveVaultFile`, `probeVaultMedia`, `renameFolder`, `setVaultFileTags` |
| `context.log` | `batch`, `debug`, `error`, `event`, `info`, `trace`, `warn`, `withContext` |
| `context.previews` | `inspect` |
| `context.secrets` | `delete`, `get`, `getStorageStatus`, `has`, `set` |
| `context.settings` | `get`, `getAll`, `remove`, `set`, `setBatch`, `watch` |
| `context.shell` | `clipboard`, `closeSettings`, `closeWindow`, `copyText`, `createIcon`, `emit`, `focusWindow`, `getFocusedWindowId`, `getOpenWindows`, `getPlatformCapabilities`, `getTheme`, `getVaultEpoch`, `getVaultSnapshot`, `isContextMenuOpen`, `isModalOpen`, `media`, `mountWindowSlot`, `notify`, `on`, `openContextMenu`, `openEntity`, `openExternalLink`, `openSettings`, `openSystemFile`, `openVaultFile`, `registerAction`, `registerCommand`, `registerRibbonAction`, `registerSettingsSection`, `registerTopBarStatusItem`, `showConfirm`, `showPrompt`, `spawnWindow`, `watchVault` |
| `context.shell.clipboard` | `clear`, `consumeCut`, `executeAction`, `getCutState`, `getInfo`, `onCutStateChange`, `paste`, `read`, `registerAction`, `resolvePasteMenu`, `syncFromOs`, `write`, `writeImage` |
| `context.shell.media` | `getActiveSession`, `registerSession` |
| `context.state` | `clear`, `isEnabled`, `load`, `markDirty`, `registerProvider`, `runRestore`, `save` |
| `context.systemFs` | `cancelJob`, `compressEntries`, `copyEntries`, `createDirectory`, `createFile`, `createSymlink`, `deletePermanently`, `ejectDevice`, `emptyTrash`, `extractArchive`, `getCapabilities`, `getDiskSpace`, `listDevices`, `listDirectory`, `listOpenWithApps`, `listPlaces`, `listRecents`, `listTrash`, `measureDirectorySize`, `mountDevice`, `moveEntries`, `onJobProgress`, `openTerminal`, `openWithApp`, `renameEntry`, `restoreTrashEntries`, `searchDirectory`, `setDefaultApp`, `setExecutable`, `setPermissions`, `statPath`, `trashEntries`, `unmountDevice`, `unwatchDevices`, `unwatchDirectory`, `watchDevices`, `watchDirectory` |
| `context.thumbnails` | `bindImage`, `createPool`, `request`, `trimMemory` |
| `context.transport` | `appendBlock`, `beginChangeGroup`, `call`, `cancelChangeGroup`, `createBinaryVaultFile`, `createEntity`, `createFolder`, `deleteBlock`, `deleteEntity`, `finishChangeGroup`, `getActiveSchema`, `getChangeGroup`, `getEntity`, `getHistorySnapshot`, `getLinkGraph`, `getSyncRulesFor`, `getVaultSnapshot`, `insertBlockAfter`, `invokePluginCommand`, `kind`, `listDocumentHistory`, `listEntities`, `listEntitiesPage`, `listFolders`, `listVaultFiles`, `listVaultFilesPage`, `moveBlock`, `moveEntity`, `openFileExternally`, `openVaultFile`, `pluginClearWorkspaceState`, `pluginGetWorkspaceState`, `pluginLogBatch`, `pluginLogEvent`, `pluginSaveWorkspaceState`, `pluginSettingsGet`, `pluginSettingsRemove`, `pluginSettingsSet`, `pluginSettingsSetBatch`, `queryVault`, `readVaultFileBase64`, `removeEntityField`, `restoreDocumentVersion`, `saveEntity`, `saveRawNom`, `saveRawNomFile`, `saveRawTextFile`, `setEntityField`, `updateBlock`, `validateRawNom` |

## 4. `windowShell` API

`activateDrawerView`, `close`, `exitPresentationMode`, `focus`, `getMetrics`, `getPresentationMode`, `onBeforeClose`, `onCaptureCloseState`, `onExternalFileDrop`, `onPresentationModeChange`, `registerClipboardTarget`, `registerDrawerView`, `registerDropTarget`, `registerStateProvider`, `setDirty`, `setDrawerOpen`, `setHeaderActions`, `setHeaderBadge`, `setIcon`, `setPresentationMode`, `setSubtitle`, `setTitle`, `startDrag`

## 5. `context.ui` (`stratomicon-ui` v`1.0.0`)

| Namespace | Exported Symbols |
| :--- | :--- |
| `context.ui.components` | `createBadge`, `createBanner`, `createButton`, `createCard`, `createChipList`, `createConfigForm`, `createEmptyState`, `createField`, `createFramedCard`, `createIconButton`, `createInput`, `createKeyValueList`, `createListRow`, `createProgressBar`, `createSearchInput`, `createSection`, `createSelect`, `createStatusPill`, `createSurface`, `createTabs`, `createTextarea`, `createToggle`, `createToolbar`, `createVirtualGrid`, `createVirtualList` |
| `context.ui.dom` | `SVG_NAMESPACE`, `appendChildren`, `clampNumber`, `composeClasses`, `createDisposableScope`, `createElement`, `createKbdBadge`, `createSvgIcon`, `defineNomElement`, `formatByteSize`, `isEditableTarget`, `observeTileVisibility`, `patchNomBlockFields`, `preserveScrollPosition`, `readBoundingRect`, `replaceChildrenSafe`, `splitVaultPath` |
| `context.ui.overlays` | `createOverlayService` |
| `context.ui.pointerDrag` | `createPointerDragController` |
| `context.ui.selection` | `clearSelection`, `computeNormalizedRect`, `createSelectionState`, `getSelectedIds`, `moveCursor`, `reconcileSelection`, `selectAll`, `selectByMarqueeRect`, `selectRange`, `selectSingle`, `toggleItem` |
| `context.ui.shortcuts` | `buildShortcutSections`, `createShortcutManager`, `formatShortcutKey` |
| `context.ui.theme` | `UI_TOKENS`, `UI_Z_INDEX`, `createStyleScope`, `getActiveTheme`, `readThemeSnapshot`, `readToken`, `tokenVar` |

## 6. `plugin-bridge/1` RPC Allowlist

| Prefix | Count | Methods |
| :--- | :--- | :--- |
| `cache.*` | `6` | `cache.clear`, `cache.delete`, `cache.get`, `cache.list`, `cache.put`, `cache.stats` |
| `file.*` | `1` | `file.openExternally` |
| `files.*` | `14` | `files.batchUpdateVaultFileTags`, `files.copyFolder`, `files.copyVaultFile`, `files.createBinaryVaultFile`, `files.createRawTextFile`, `files.deleteFolder`, `files.deleteVaultFile`, `files.getVaultFileTags`, `files.listVaultFileTags`, `files.moveFolder`, `files.moveVaultFile`, `files.probeVaultMedia`, `files.renameFolder`, `files.setVaultFileTags` |
| `log.*` | `2` | `log.batch`, `log.event` |
| `nom.*` | `13` | `nom.cancelInline`, `nom.commitInline`, `nom.dirtyChange`, `nom.inputBlock`, `nom.inputFile`, `nom.mutateBlock`, `nom.mutateFile`, `nom.navigateEntity`, `nom.openExternalLink`, `nom.registerCardChrome`, `nom.registerCommitMode`, `nom.reportHeight`, `nom.startEdit` |
| `plugin.*` | `1` | `plugin.loadModuleGraph` |
| `previews.*` | `1` | `previews.inspect` |
| `secrets.*` | `5` | `secrets.delete`, `secrets.get`, `secrets.getStorageStatus`, `secrets.has`, `secrets.set` |
| `settings.*` | `4` | `settings.get`, `settings.remove`, `settings.set`, `settings.setBatch` |
| `shell.*` | `42` | `shell.clipboard.clear`, `shell.clipboard.consumeCut`, `shell.clipboard.executeAction`, `shell.clipboard.getCutState`, `shell.clipboard.getInfo`, `shell.clipboard.paste`, `shell.clipboard.read`, `shell.clipboard.registerAction`, `shell.clipboard.resolvePasteMenu`, `shell.clipboard.syncFromOs`, `shell.clipboard.unregisterAction`, `shell.clipboard.write`, `shell.clipboard.writeImage`, `shell.closeSettings`, `shell.closeWindow`, `shell.copyText`, `shell.emit`, `shell.focusWindow`, `shell.getFocusedWindowId`, `shell.getOpenWindows`, `shell.getPlatformCapabilities`, `shell.getTheme`, `shell.getVaultEpoch`, `shell.getVaultSnapshot`, `shell.media.getActiveSession`, `shell.media.registerSession`, `shell.media.unregisterSession`, `shell.media.updateSession`, `shell.notify`, `shell.openContextMenu`, `shell.openEntity`, `shell.openExternalLink`, `shell.openSettings`, `shell.openSystemFile`, `shell.openVaultFile`, `shell.registerAction`, `shell.registerCommand`, `shell.showConfirm`, `shell.showPrompt`, `shell.spawnWindow`, `shell.unregisterAction`, `shell.unregisterCommand` |
| `state.*` | `3` | `state.clear`, `state.load`, `state.save` |
| `surface.*` | `1` | `surface.reportHeight` |
| `systemFs.*` | `36` | `systemFs.cancelJob`, `systemFs.compressEntries`, `systemFs.copyEntries`, `systemFs.createDirectory`, `systemFs.createFile`, `systemFs.createSymlink`, `systemFs.deletePermanently`, `systemFs.ejectDevice`, `systemFs.emptyTrash`, `systemFs.extractArchive`, `systemFs.getCapabilities`, `systemFs.getDiskSpace`, `systemFs.listDevices`, `systemFs.listDirectory`, `systemFs.listOpenWithApps`, `systemFs.listPlaces`, `systemFs.listRecents`, `systemFs.listTrash`, `systemFs.measureDirectorySize`, `systemFs.mountDevice`, `systemFs.moveEntries`, `systemFs.openTerminal`, `systemFs.openWithApp`, `systemFs.renameEntry`, `systemFs.restoreTrashEntries`, `systemFs.searchDirectory`, `systemFs.setDefaultApp`, `systemFs.setExecutable`, `systemFs.setPermissions`, `systemFs.statPath`, `systemFs.trashEntries`, `systemFs.unmountDevice`, `systemFs.unwatchDevices`, `systemFs.unwatchDirectory`, `systemFs.watchDevices`, `systemFs.watchDirectory` |
| `thumbnails.*` | `1` | `thumbnails.request` |
| `transport.*` | `40` | `transport.appendBlock`, `transport.beginChangeGroup`, `transport.call`, `transport.cancelChangeGroup`, `transport.createBinaryVaultFile`, `transport.createEntity`, `transport.createFolder`, `transport.deleteBlock`, `transport.deleteEntity`, `transport.finishChangeGroup`, `transport.getActiveSchema`, `transport.getChangeGroup`, `transport.getEntity`, `transport.getHistorySnapshot`, `transport.getLinkGraph`, `transport.getSyncRulesFor`, `transport.getVaultSnapshot`, `transport.insertBlockAfter`, `transport.invokePluginCommand`, `transport.listDocumentHistory`, `transport.listEntities`, `transport.listEntitiesPage`, `transport.listFolders`, `transport.listVaultFiles`, `transport.listVaultFilesPage`, `transport.moveBlock`, `transport.moveEntity`, `transport.openFileExternally`, `transport.openVaultFile`, `transport.queryVault`, `transport.readVaultFileBase64`, `transport.removeEntityField`, `transport.restoreDocumentVersion`, `transport.saveEntity`, `transport.saveRawNom`, `transport.saveRawNomFile`, `transport.saveRawTextFile`, `transport.setEntityField`, `transport.updateBlock`, `transport.validateRawNom` |
| `windowShell.*` | `22` | `windowShell.close`, `windowShell.exitPresentationMode`, `windowShell.focus`, `windowShell.getMetrics`, `windowShell.getPresentationMode`, `windowShell.setBeforeCloseGuardActive`, `windowShell.setCaptureCloseStateActive`, `windowShell.setCapturedCloseState`, `windowShell.setClipboardTargetConfig`, `windowShell.setDirty`, `windowShell.setDropTargetConfig`, `windowShell.setHeaderActions`, `windowShell.setHeaderBadge`, `windowShell.setIcon`, `windowShell.setPresentationMode`, `windowShell.setSubtitle`, `windowShell.setTitle`, `windowShell.startTransferDrag`, `windowShell.state.clear`, `windowShell.state.load`, `windowShell.state.save`, `windowShell.syncDrawers` |

## 7. Host Events

`clipboard:changed`, `clipboard:consumed`, `clipboard:cut-changed`, `core:devices:changed`, `core:event`, `core:file-tags:updated`, `core:fs:changed`, `core:settings:changed`, `memory:trim`, `shell:active-entity-changed`, `shell:command-run`, `shell:context-menu-select`, `shell:media-session-command`, `shell:open-external-link`, `shell:open-system-file`, `shell:open-vault-file`, `shell:overlay-state`, `shell:reduced-motion-changed`, `shell:theme-changed`, `system-fs:job-progress`, `vault:changed`, `window:presentation-mode`, `window:tile-visibility`
