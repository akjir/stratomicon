# Plugin Sandbox, Settings Store, Dev-Mode, API Contract, and Dev-SDK Invariants

Authoritative SSOT for Settings Store `MAX_*`/codec rules, Tauri `/sandbox` CSP, serialized sandbox factories, dev-mode trust, canonical digest parity, and the Plugin Dev SDK.

## 1. Sandboxed Iframe Factory, CSP, Lifecycle, and Bridge
- **Tauri `/sandbox` allowlist:** Load external iframes ONLY via `{stratomicon-plugin://localhost,http://stratomicon-plugin.localhost,https://stratomicon-plugin.localhost}/sandbox` (no query/fragment/userinfo) with runtime SHA-256 CSP (`OnceLock`) and `loader-ready`->`bootstrap`->`ready`->`init`.
- **Plugin resource URL allowlists:** Match all three WebView origins (`stratomicon-plugin://localhost/`, `http://stratomicon-plugin.localhost/`, `https://stratomicon-plugin.localhost/`) AND restrict to content prefixes (`/vault/`, `/system-file/`), explicitly excluding `/sandbox`, `javascript:`, `data:`, and remote origins.
- **Strict host CSP:** Never add `'unsafe-inline'` or `blob:` to `crates/stratomicon-app/tauri.conf.json` `script-src`, and never revert desktop Tauri sandboxes to `blob:` HTML docs.
- **Trusted user activation:** Refresh `recordTrustedInteraction()` exclusively from host DOM `isTrusted` events; never refresh it from iframe `postMessage` frames (e.g., `sandbox:focus`).
- **Auto-sized surfaces:** Keep `height: auto` across `.plugin-sandbox-host`, `html[data-surface=...]`, `body`, and `#plugin-root` for `nom_block`, `nom_entity`, and `settings` iframes; re-measure on `slot:activate` and `resize` (ignoring hidden `0px` reads).
- **Zero module closures:** `sandbox_{bootstrap,context,window_shell,ui_adapter,transfer}.js` serialize via `.toString()`; define helpers inside the exported factory. `sandbox_kit_entry.js` loads via `fetchSandboxRuntimeModuleGraph` into temporary `blob:` imports (revoked in `finally`).
- **Reserved topics:** Register host control topics (`shell:overlay-state`, `shell:command-run`, `shell:context-menu-select`, `shell:open-system-file`, `clipboard:cut-changed`, `memory:trim`, `window:tile-visibility`) in `RESERVED_SHELL_EVENT_TOPICS` and `EXTERNAL_FORBIDDEN_SHELL_EVENT_TOPICS`.
- **Frozen `WindowShellApi` & visibility:** Keep `19`-method `WindowShellApi` frozen; bridge `stratomicon:tile-visibility` via `window:tile-visibility`. Pass `(globalObject, ui)` to `registerNomComponents` and queue boot topics in `QUEUEABLE_PRE_MOUNT_EVENTS`.
- **Blur & trim guard:** Ignore `window` `blur` into embedded `IFRAME`s and limit unfocused visible trims to backend `transport.trimMemory()`.
- **Sequential load & dedup:** Keep `loadUiPlugins`/`reconcileUiPlugins` and `session_restore.js` workspace restore sequential (preserves mid-restore `vaultEpoch` cancellation and `resetToDefault` order; `prefetchCoreModules: true` only at cold boot). Guard header dedup (`sandbox_window_shell.js`) with monotonic per-field sequences and cycle-guard `32`-item / depth-`4` menus.

## 2. Unified Settings Store (Authoritative SSOT: `crates/stratomicon-core/src/settings/`)
- **Registry & bijective codec:** Register bucket policy and validation in `registry.rs`. Encode `StringList` as `list <key> { values ... }`, `Record` as recursive `record <key> { ... }`, and floats as `FiniteFloat`.
- **Bounds:** Keep `MAX_SETTINGS_KEYS_PER_SCOPE` (`128`, direct statements/block) and `MAX_SYNCED_TOTAL_BLOCKS` (`1_024`, total nested blocks) identical in `nom_codec.rs` and `merge.rs`.
- **Secret & null bans:** Ban `FORBIDDEN_SECRET_SUBSTRINGS` (`token`, `secret`, `password`, `credential`, `api_key`, `bearer`) in nested keys, and ban JSON `null` / non-string arrays in `vault_shared` `Record`s.
- **Isolation, epoch & `device_path`:** Forbid plugin-to-plugin reads/writes (Core and External); require `expected_vault_epoch` on `vault_local`/`vault_shared` writes. Never auto-attach `device_path` in `VaultSession::open_vault` when `configure_settings_path` was not called.

## 3. Desktop Dev-Mode, Trust Isolation, and Canonical Digest Parity
- **Dev-root & trust:** Validate `--dev-plugin` roots solely via `verify_dev_plugin_root`. Keep `dev_session_trust` strictly in memory keyed by `(plugin_id, canonical_root)`, bypassing `persist_policy_to_settings` and scoping `build_stored_plugin_policies` to the active update.
- **Canonical SHA-256 parity:** `CanonicalDigestHasher` hashes `"stratomicon-plugin-sha256-v1\n"` + `<rel_path>\0<u64_be_len><bytes>` across `plugin.nom`, `wasm.path`, and the 6 canonical dirs. Keep `manifest_loader.mjs` byte-identical to `zip_writer.rs` and `strat-plugin inspect --json`.
- **Resilient discovery:** Scan `<vault>/.stratomicon/plugins/` via `stage_external_plugins_resilient` (`--dev-plugin` stays fail-closed). Put older packages in `ignored_older_versions` (`Debug`); isolate Core-ID hijacks (`origin core` sticky), broken/corrupt packages, and ties in `skipped`.
- **Discovery diagnostics:** Sanitize candidate basenames/tokens against control/BiDi chars, expose non-superseded failures on `RuntimeStatus.external_plugin_errors`, and log skipped/fatal plugin errors at `LogLevel::Error`.

## 4. Plugin API Contract, Dev SDK, CLI, and JSDoc Strictness
- **Contract-first updates:** Update `docs/contracts/plugin-api-contract.json` + `scripts/sync-plugin-api.py --write` on `windowShell`/`sandboxContext`/`stratomicon-ui`/`plugin-bridge/1` edits. Exclude Core-only/host types so standalone `sdk/types/stratomicon-plugin-sdk.d.ts` passes `tsc`.
- **`createPluginTestHost`:** Boot `createShellHost` with `createMockDocumentFromIndexHtml()` (keep `.html` in `build-plugin-sdk.sh`), normalize `spawnWindow`, return single values from `pluginSettingsGet` when `key` is set, and read live `vaultEpoch` from `getRuntimeStatus()`.
- **`strat-plugin` CLI & CI:** `strat-plugin check` enforces Stage 8 hygiene in `plugin-verify.yml` (`check-plugin-hygiene.py` stays in SDK tarballs); `strat-plugin dev` checks before mirroring (`--no-check` opt-out). Pass `${{ inputs.* }}` via `env:` and pin `@<X.Y.Z>` without `v`.
- **Dual `jsconfig` JSDoc:** Under both `jsconfig.json` and `jsconfig.strict.json`, type `= null` defaults as `@param {T | null} [arg]` and avoid boolean-literal discriminated unions narrowed via `if (!result.ok)` (use `{ error?: unknown, module?: unknown, ok: boolean }`).
