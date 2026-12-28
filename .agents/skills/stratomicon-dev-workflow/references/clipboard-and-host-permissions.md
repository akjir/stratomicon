# Clipboard, Host Permissions, and Context-Menu Invariants

Load when editing `frontend/shell/clipboard.js`, `frontend/shared/clipboard*.js`, `frontend/shared/data_transfer.js`, `frontend/plugin-host/iframe_*`, `crates/stratomicon-plugin/src/security.rs`, Core plugin host permissions, or plugin context menus.

## 1. Host-Permission Changes on Bundled Core Plugins
- **Non-revocable Core vs hash-pinned External:** Verified `PluginOrigin::Core` plugins permanently hold all declared host permissions (`clipboard:read`, `clipboard:write`, `system_fs:*`, `os:launch`) and reject `set_plugin_host_permissions` with `PluginError::OriginMismatch`. External plugins require explicit hash-pinned approval for every declared host permission.
- **Ripple checklist when adding host permissions to bundled Core `plugin.nom` manifests:**
  1. Check `RiskLevel` / `risk_label` assertions in Rust tests (declaring any host permission moves a Core UI plugin to `High (Host access)` and a WASM plugin such as `app-pdf` to `High (WASM + host)`; check `crates/stratomicon-app/src/ipc_tests.rs` and `crates/stratomicon-plugin/tests/plugin_system.rs`).
  2. Check exact `permissions` list assertions in `crates/stratomicon-plugin/tests/plugin_system.rs` (`bundled_core_app_docs_plugin_loads_with_required_ui_slots_and_zero_wasm`).
  3. Check the compact `stratomicon://plugins` byte-budget guard in `crates/stratomicon-server/tests/mcp_efficiency_and_hardening.rs`.
  4. Mirror new permissions on mock Core plugin descriptors in frontend test harnesses (`tests/frontend/helpers/app_base_harness.mjs`, `tests/frontend/app_log.test.mjs`, `tests/frontend/shell_clipboard.test.mjs`).

## 2. Shell Clipboard Broker & Sandbox Isolation (`STRAT-PLUGIN-025`)
- **Sanitize `surfaceContext` across sandbox boundaries:** Core paste surfaces pass privileged helper callbacks (`insertBlocks`, `insertText`, `importSystemFiles`) inside `surfaceContext`. Always pass `surfaceContext` through `sanitizeExternalSurfaceContext()` (`frontend/shared/data_transfer.js`) before invoking `!action.isCore` actions or calling `port.postMessage` in `frontend/plugin-host/iframe_host.js`, preventing `DataCloneError` and host-callback leaks.
- **Action ownership & cap parity:** `registerAction` MUST reject overwriting an `actionId` owned by another `pluginId`, and MUST allow re-registering an already-owned `actionId` at `MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN` (`16`) without falsely rejecting updates.
- **Async race safety & baseline OS fingerprints:** Guard `syncFromOs`, `hydrateOsIfNeeded`, `write`, and `writeText` post-`await` mutations with a monotonic `mutationSeq`. On internal-only `write()` calls (`syncToOs: false` or `toOsText() === null`), still snapshot the baseline OS fingerprint when `lastSyncedOsFingerprint === null` so pre-existing OS clipboard content is never mistaken for a fresh external change on the next `read()`. Coalesce concurrent `syncFromOs()` calls and skip redundant fingerprint IPC when `pendingOsFingerprint` is already known.
- **Single-flight `"cut"` consumption & lazy cleanup:** Track in-flight cut item IDs (`activeCutConsumptionIds`) so concurrent pastes against one `"cut"` item execute at most once. Call `clipboardController.unregisterPlugin(pluginId)` for disposed lazy handler runtimes (`disposeExternalLazyPluginRuntimes`, `disposeStaleLazyPluginRuntimes`) in `frontend/shell/plugins.js`.
- **Fingerprint privacy & typed input bounds:** Never embed raw clipboard text slices in browser fallback fingerprints (use non-reversible hashing such as `hashBrowserClipboardText`). Reject path traversal (`.`, `..`, leading `/`, `\`), NUL/C0/DEL, BiDi overrides, and oversized paths/identifiers in `frontend/shared/clipboard_model.js`.

## 3. Context Menu Submenu & DOM Test Contracts
- **Submenu shape (`frontend/shared/context_menu.js`):** Cascading submenus use `{ children: [...], label: "Paste as" }` (never `{ type: "submenu", items }`).
- **Shortcut label rendering:** Context menu items with a `shortcut` render `.context-menu-label` and `.context-menu-shortcut` as sibling spans; DOM tests asserting item labels should read `item.querySelector(".context-menu-label")?.textContent ?? item.textContent` rather than raw concatenated `item.textContent`.
