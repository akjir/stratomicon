# Clipboard, Host Permissions, and Context-Menu Invariants

Load when editing `frontend/shell/clipboard.js`, `frontend/shared/clipboard*.js`, `frontend/shared/data_transfer.js`, `frontend/plugin-host/iframe_*`, `crates/stratomicon-plugin/src/security.rs`, Core plugin permissions, or context menus.

## 1. Host Permissions & External RPC Activation Gating
- **Core vs External:** Verified `PluginOrigin::Core` plugins permanently hold declared permissions (`clipboard:*`, `system_fs:*`, `os:launch`, `secrets:*`, `system_devices:*`) and reject `set_plugin_host_permissions` (`OriginMismatch`). External plugins require hash-pinned approval.
- **External `systemFs` gating (`iframe_rpc_system_fs.js`):** Gate `openWithApp` and `openTerminal` on `requireExternalLaunchActivation` (active focus + `userActivation`), and destructive RPCs (`deletePermanently`, `emptyTrash`, `setExecutable`) on active focus (`isInteractiveAuthorized()`).
- **Invocation-time reverse-RPC checks:** Registration-time checks do not cover runtime revocations or disables. Every external reverse-RPC callback MUST re-verify `isPluginActive(resolveLivePlugin())` and live required permissions at invocation time (fail closed).
- **Ripple checklist when adding permissions to Core `plugin.nom`:**
  1. Update `RiskLevel` / `risk_label` (`High (Host access)` UI, `High (WASM + host)` WASM) in `crates/stratomicon-app/src/ipc_tests.rs` and `crates/stratomicon-plugin/tests/plugin_system.rs`.
  2. Update exact `permissions` assertions in `plugin_system.rs` (`bundled_core_app_docs_plugin_loads_with_required_ui_slots_and_zero_wasm`).
  3. Check the `stratomicon://plugins` byte-budget guard in `crates/stratomicon-server/tests/mcp_efficiency_and_hardening.rs`.
  4. Mirror permissions in `tests/frontend/helpers/app_base_harness.mjs`, `tests/frontend/app_log.test.mjs`, and `tests/frontend/shell_clipboard.test.mjs`.

## 2. Shell Clipboard Broker & Sandbox Isolation (`STRAT-PLUGIN-025`)
- **Sanitize `surfaceContext`:** Always call `sanitizeExternalSurfaceContext()` (`data_transfer.js`) before `!action.isCore` actions or `port.postMessage` (`iframe_host.js`) so callbacks (`insertBlocks`, `insertText`, `importSystemFiles`) never leak or throw `DataCloneError`.
- **Ownership & `16`-action cap:** `registerAction` rejects overwriting another plugin's `actionId` and allows updating an owned `actionId` at `MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN` (`16`). Track the cap across multi-iframe external plugins via plugin-scoped `sharedClipboardActionState`.
- **Caller isolation:** Pass `{ callerIsCore, callerPluginId }` into `executeAction` / `resolvePasteMenu*` / `dispatchPasteToFocusedWindow`, restricting external callers to their own actions and sanitizing `surfaceContext` whenever `!callerIsCore`.
- **Async races & OS baseline:** Guard `syncFromOs`, `hydrateOsIfNeeded`, `write`, and `writeText` with monotonic `mutationSeq` (calling `syncCutStateNotifications()` on OS updates). Snapshot baseline OS fingerprint on internal `write()` if null and coalesce concurrent `syncFromOs()`.
- **Single-flight `"cut"` & cleanup:** Track `activeCutConsumptionIds` so concurrent pastes consume one `"cut"` item once. Call `clipboardController.unregisterPlugin(pluginId)` inside `disposeExternalLazyPluginRuntimes` and `disposeStaleLazyPluginRuntimes` (`frontend/shell/plugins.js`).
- **Privacy & bounds:** Never embed raw clipboard text in browser fingerprints (`hashBrowserClipboardText`). Reject `.`, `..`, leading `/`, `\`, NUL/C0/DEL, BiDi overrides, and oversized paths/IDs in `clipboard_model.js`.

## 3. Context Menu Submenu & DOM Test Contracts
- **Submenus & shortcut labels:** Cascading submenus (`context_menu.js`) use `{ children: [...], label: "Paste as" }` (never `{ type: "submenu", items }`). Read `item.querySelector(".context-menu-label")?.textContent ?? item.textContent` in DOM tests when items carry shortcuts.
- **Action Registry & custom radials:** Host exposes `listAllActions(filter?)`; plugin shell API exposes `shell.listActions(filter?)`. In `radial_menu_config.js`, index live `targetItems` by `actionId` first to bind live closures and skip unmatched non-global actions outside preview mode.
- **Sandboxed `openContextMenu`:** Require `isInteractiveAuthorized()`, clamp coords to `iframe.getBoundingClientRect()`, force `ownerPluginId`, enforce shared `32`-item / depth-`4` budget on both sides, clear `cm-<seq>` tokens on error/unmount, and forbid `"shell:context-menu-select"`.
- **Settings tabs & `MockDocumentFragment`:** New built-in Settings tabs update alphabetical nav assertions in `tests/frontend/{app_log,shell_i18n_and_a11y,shell_plugins}.test.mjs`. `MockDocumentFragment` implements `appendChild`/`append` (not `insertBefore`).
