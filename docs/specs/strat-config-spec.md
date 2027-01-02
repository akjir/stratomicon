# Stratomicon Configuration Specification

**Version:** 0.29.0
**Status:** Active (Unified Domain-Scoped Settings Store on top of [NOM Base 1.0.0](nom-base-spec.md), [NOM Sync 1.0.0](nom-sync-spec.md), and [STRAT-RULESET](strat-ruleset-spec.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Entity Directive:** `settings` (`vault_shared` synced tier, `settings_spec 1.0.0`)

Defines **Stratomicon Configuration (`STRAT-CONFIG`)**: Stratomicon's five OS-native storage roots (`StorageLayout`) and unified domain-scoped Key-Value Settings Store (`SettingsStore` / `SettingsService` / `context.settings`) across local JSON (`device`, `vault_local`) and split synced `NOM Base 1.0.0` files (`vault_shared`).

## Quick Reference

| Aspect | Value |
| :--- | :--- |
| Wire versions | `settings_spec 1.0.0` (`vault_shared` `.nom`, global `VaultCfg01` + per-plugin deterministic Base62 ID); JSON `schemaVersion: 1` (`device`, `vault_local`) |
| Rule ID range | `STRAT-CONFIG-001`..`STRAT-CONFIG-015`, `STRAT-CONFIG-ERR-001`, `STRAT-CONFIG-TRACE-001` |
| Primary modules | `crates/stratomicon-core/src/storage/layout.rs`, `crates/stratomicon-core/src/settings/{mod,types,domains,json_codec,nom_codec,merge,registry,service,store}.rs` |
| Storage roots | `LOCAL_APP_DATA`, `LOCAL_CACHE`, `LOCAL_TEMP`, `LOCAL_THUMBNAILS` (OS-native, never synced), `SHARED_DATA` (`<vault>/.stratomicon/`) |
| Ownership scopes | 14 Global domains (`global:<domain>`, ACL-governed) + isolated Own Plugin Spaces (`plugin:<id>`, zero cross-plugin access) |
| Storage buckets | `device` (`settings.json`) < `vault_shared` (`.stratomicon/settings.nom` + `.stratomicon/settings/plugins/<id>.nom`, synced Phase 0) < `vault_local` (`vaults/<id>/settings.json`) |
| Sync merger | `SettingsBlockMerger` (`NOM-SYNC-017` recursive 3-way key-wise merge across Phase 0 multi-file sync) |
| Companion docs | [NOM Base](nom-base-spec.md), [NOM Sync](nom-sync-spec.md), [STRAT-RULESET](strat-ruleset-spec.md), [STRAT-PLUGIN](strat-plugin-spec.md), [Core State & Events](strat-core-state-events-spec.md) |

## 1. Scope, Conformance, 2x2 Ownership Model, and Storage Buckets

Base lexical syntax, canonical serialization, synchronization reconciliation, and ruleset descriptors belong to [NOM Base](nom-base-spec.md), [NOM Sync](nom-sync-spec.md), and [STRAT-RULESET](strat-ruleset-spec.md). Plugin packaging, OS keychain secrets, and UI layouts belong to companion specs.

### 1.1 Design Principles

1. **Single Gateway, Zero Direct I/O:** Every crate, Host view, Core/External plugin, WASM guest, `auto_form`, Tauri IPC command, HTTP `/api/settings/*` route, and read-only MCP endpoint accesses settings exclusively via `SettingsService`. All local/shared storage paths resolve strictly through `StorageLayout` (`crates/stratomicon-core/src/storage/layout.rs`, enforced by static lint `STORAGE-PATH-001`); caches use the Cache API (`CacheRuntime`) and thumbnails use the Thumbnail API.
2. **Strict 2x2 Ownership by Synchronization:** Every key belongs to an isolated **Own Plugin Space (`plugin:<id>`)** or an ACL-governed **Global Store (`global:<domain>`)**. No plugin (Core or External) may ever read or write another plugin's `plugin:<other>` space.
3. **Explicit Synced vs Non-Synced Persistence:** `vault_shared` persists strictly in `NOM Base 1.0.0` split across `<vault>/.stratomicon/settings.nom` (global vault settings) and `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom` (per-plugin settings, Core and External) and syncs in Phase 0 via `SettingsBlockMerger`. `device` and `vault_local` persist in bounded JSON under `LOCAL_APP_DATA` and never sync.
4. **Per-Key Plugin Choice, Hard Global Security Tiers:** Plugins pick `device`, `vault_local`, or `vault_shared` per key inside `plugin:<id>`. Global domains enforce hard bucket allowlists so synced files can never escalate plugin trust, approve WASM/host permissions, expose HTTP/MCP, or alter OS launchers.
5. **Bijective Value Representation:** Every sync-eligible `SettingsValue` (`Bool`, `Int`, `FiniteFloat`, `String`, `StringList`, recursive `Record`) round-trips unambiguously between JSON and `NOM Base 1.0.0`.
6. **Zero Secrets & Split Corrupt-File Safety:** Secret-like key substrings and prototype keys are rejected everywhere. Corrupt regular local JSON resets cleanly to empty; corrupt synced `.stratomicon/settings.nom` or `.stratomicon/settings/plugins/<plugin_id>.nom` fails closed read-only without deleting user data.

### 1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-CONFIG-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

Normative dependencies:

- **[NOM Base 1.0.0](nom-base-spec.md):** `NOM-COMPAT-001`, `NOM-MODEL-001`..`003`, `NOM-LEX-001`..`003`, `NOM-GRAM-001`, `NOM-GRAM-002`, `NOM-ID-001`, `NOM-ID-002`, `NOM-TYPE-001`, `NOM-VAL-001`, `NOM-VAL-002`, `NOM-SER-001`, `NOM-SER-002`, `NOM-EXT-001`, `NOM-ERR-001`.
- **[NOM Sync 1.0.0](nom-sync-spec.md):** `NOM-SYNC-003`..`008`, `NOM-SYNC-013`, `NOM-SYNC-015`, `NOM-SYNC-017` (`SettingsBlockMerger`).
- **[STRAT-RULESET](strat-ruleset-spec.md):** `STRAT-RULESET-008`..`010` (optional `config_section` descriptors for `createConfigForm` / `auto_form`).

Locked Rule IDs (`STRAT-CONFIG-*`) are indexed in [Appendix A.2](#a2-normative-rule-id-index-strat-config-trace-001).

### 1.3 Conformance Roles (`STRAT-CONFIG-002`)

| Role | Responsibility | Required Sections |
| :--- | :--- | :--- |
| **Settings Reader** | Decode local JSON (`device`, `vault_local`) and synced `.nom` (`vault_shared`), verifying framing, tier headers, secret/prototype hygiene, and `STRAT-CONFIG-012` bounds without mutating storage. | `NOM Base` Base Reader; 1.2..1.4, 2, 5.1, 5.2; Appendix A.1 |
| **Settings Resolver** | Merge defaults, `device`, security-filtered `vault_shared`, `vault_local`, and env/CLI overrides into an immutable `SettingsDocument`. | **Settings Reader**; 1.4, 3, 5.3; Appendix A.1 |
| **Settings Writer** | Execute atomic `set`, `set_batch`, `remove`, `reset_scope` with `expected_vault_epoch`, bucket/quota checks, canonical serialization, and post-commit hooks. | **Settings Reader**; `NOM Base` Canonical Serializer; `NOM Sync` Sync-Aware Writer; 2, 3, 5.1..5.3; Appendix A.1 |
| **Plugin Settings Mediator** | Enforce `settings:read`/`settings:write`, zero-cross-plugin isolation, Core `global_{read,write}_domains`, `context.settings`, and WASM ABI v2 `"settings"`/`"settingsMutations"`. | **Settings Resolver**, **Settings Writer**; 4, 5.1, 5.2; Appendix A.1 |
| **Settings Block Merge Extension** | Provide deterministic, commutative, clock-free `NOM-SYNC-017` `SettingsBlockMerger` and Phase 0 shared settings sync. | `NOM Sync` Layer 2 Merge Extension; 5.4 |

### 1.4 2x2 Ownership Model, Three Physical Buckets, and Effective Precedence (`STRAT-CONFIG-003`)

#### 1. Ownership Scopes (`SettingsScope`)

- **Own Plugin Space (`SettingsScope::Plugin(plugin_id)`, wire `{ "kind": "plugin", "name": "<plugin_id>" }`):** Strictly private to `<plugin_id>` (`[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`). Per-key choice across all three buckets; zero cross-plugin access.
- **Global Store (`SettingsScope::Global(domain)`, wire `{ "kind": "global", "name": "<domain>" }`):** Shared domains (`[a-z][a-z0-9-]{0,31}`, zero `_` or `:`, excluding reserved `"NOM"`, `"deleted"`, `"ruleset"`, `"config"`), governed by `STRAT-CONFIG-007` ACLs and bucket policies.

#### 2. Five OS-Native Logical Storage Roots (`StorageLayout`) and Physical Settings Buckets

All runtime persistence resolves exclusively through `StorageLayout` (`crates/stratomicon-core/src/storage/layout.rs`). `STRATOMICON_DATA_DIR=<root>` redirects the four local roots deterministically (`local_app_data = <root>`, `local_cache = <root>/cache`, `local_temp = <root>/temp`, `local_thumbnails = <root>/cache/thumbnails`); desktop debug builds isolate under `dev.stratomicon.app`:

| Logical Root | Linux | Windows | Android | Contents & Exclusive Access API |
| :--- | :--- | :--- | :--- | :--- |
| **`LOCAL_APP_DATA`** | `$XDG_DATA_HOME/stratomicon` (`~/.local/share/stratomicon`) | `%LOCALAPPDATA%\stratomicon` | `<app_internal_files_dir>` | `settings.json` (`device`), `window_state.json`, `core-plugins/<digest>/`, `logs/`, `vaults/<id>/{db/index.sqlite3,db/index-recovery.json,sync/,history/,state/workspace.json,settings.json}`. Never synced. |
| **`LOCAL_CACHE`** | `$XDG_CACHE_HOME/stratomicon` | `%LOCALAPPDATA%\stratomicon\cache` | `<app_cache_dir>` | `vaults/<id>/{core/<subsystem>/,plugins/<plugin_id>/}` persistent cache accessed strictly via Cache API (`CacheRuntime` / `context.cache`). Never synced. |
| **`LOCAL_TEMP`** | `$XDG_RUNTIME_DIR/stratomicon` (fallback `/tmp/stratomicon-<uid>`, `0700` owner-verified) | `%TEMP%\stratomicon` | `<app_cache_dir>/temp` | `<session_id>/vaults/<id>/{core/<subsystem>/,plugins/<plugin_id>/}` ephemeral temp cache purged on clean exit plus stale-session GC (`> 24h`) on startup. Accessed strictly via Cache API. |
| **`LOCAL_THUMBNAILS`** | `$XDG_CACHE_HOME/stratomicon/thumbnails` (still reads freedesktop `~/.cache/thumbnails/`) | `%LOCALAPPDATA%\stratomicon\cache\thumbnails` | `<app_cache_dir>/thumbnails` | `vaults/<id>/` and `system/` partitioned LRU thumbnail cache accessed strictly via Thumbnail API (`context.thumbnails`). Never synced. |
| **`SHARED_DATA`** | `<vault>/.stratomicon/` | `<vault>\.stratomicon\` | `<vault>/.stratomicon/` | Synced portable `.nom` settings (`settings.nom`, `settings/plugins/<plugin_id>.nom`) accessed strictly via Settings API, plus external plugin packages in `plugins/` (never synced). |

Physical Settings Buckets (`SettingsBucket`):

| Bucket | Canonical Path | Format | Sync | Purpose & Security Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **`device`** | `<LOCAL_APP_DATA>/settings.json` (`--config` / `STRATOMICON_CONFIG_PATH`) | JSON (`schemaVersion: 1`) | Never | Shell prefs, vault registry, file/link handlers, radial menus, embedded server, logging, thumbnails, WASM kill-switch, default plugin policies, device-local plugin keys. |
| **`vault_shared`** | `<SHARED_DATA>/settings.nom` (global) & `<SHARED_DATA>/settings/plugins/<plugin_id>.nom` (per-plugin) *(lazy on first write)* | `NOM Base 1.0.0` (`settings_spec 1.0.0`) | Synced (Phase 0) | Portable non-secret, non-privilege vault settings (`global`, `editor`, `core.{excluded_paths,image_tag_storage}`, `sync.tombstone_retention_days`) in `settings.nom` and per-plugin synced data in `settings/plugins/<plugin_id>.nom`. Always security-filtered on load/sync. |
| **`vault_local`** | `<LOCAL_APP_DATA>/vaults/<vault_id>/settings.json` *(vault open only)* | JSON (`schemaVersion: 1`) | Never | Per-vault device-local settings (`sync.webdav_*`, `history.*`, `app.{restore_workspace_state,vault_watch_enabled}`, per-vault `plugins` policy overrides, local overrides, local plugin keys). |

#### 3. Local JSON Envelope (`device` and `vault_local`)

Closed UTF-8 JSON object rejecting unknown top-level keys (`ConfigInvalidKey`):

| Top-Level Key | Requirement | Normative Rule |
| :--- | :--- | :--- |
| `schemaVersion` | Required | Exact integer `1` (`SETTINGS_JSON_SCHEMA_VERSION`). |
| `tier` | Required | Exact `"device"` or `"vault_local"` matching attached slot. |
| `vaultId` | Conditional | Omitted for `"device"`; valid 10-char Base62 matching target vault for `"vault_local"`. |
| `updatedUtc` | Required | Non-empty NUL-free UTC timestamp (`<= 64` bytes). |
| `global`, `plugins` | Required | Maps of validated `<domain>` or `<plugin_id>` -> `{ <key>: <SettingsValue> }`. |

#### 4. Effective Precedence, Corrupt-File Split, and Path Security

Strict ascending resolution precedence under `SettingsReadView::Effective`:

```text
Built-in / Ruleset Default < device (settings.json) < vault_shared (.stratomicon/settings.nom + settings/plugins/<id>.nom, Security-Filtered) < vault_local (vaults/<vault_id>/settings.json) < Process Env / CLI Flags
```

- **Process overrides:** Env/CLI flags apply in memory only and never write back to disk.
- **Recursive `Record` overlay:** Higher-tier `SettingsValue::Record` merges recursively over lower-tier `Record` keys; non-`Record` values (including `StringList` and `Array`) replace atomically. `SettingsReadView::Bucket(bucket)` reads one isolated tier without merging.
- **Corrupt-file split:**
  - **Local JSON (`device`, `vault_local`):** Corrupt or oversized (`> 1 MiB`) regular non-symlink files are deleted and reset cleanly (empty canonical file for `device`; deleted overlay for `vault_local`); symlinks/dirs fail with `InvalidVaultPathSegment`.
  - **Synced `.nom` (`vault_shared`):** Corrupt, legacy (`config_spec`), symlinked, or oversized (`> 256 KiB`) `.stratomicon/settings.nom` or `.stratomicon/settings/plugins/<plugin_id>.nom` MUST fail closed read-only WITHOUT deleting user data. It detaches the corrupt overlay file, logs `Warn`, skips Phase 0 sync for that file, and sets `vault_shared_warning` (`invalid_vault_shared_settings`, `vault_shared_too_large`, or `vault_shared_read_failed`).
- **Path containment:** Reject empty paths, `\0`, `..`, and symlinks/reparse points on target files and immediate parent directories (`.stratomicon`, `settings`, `plugins`, `vaults`, `<vault_id>`).

## 2. Synced `.nom` Contract (`vault_shared`) and Bijective Value Model

### 2.1 Synced Entity Framing and Deterministic Identity (`STRAT-CONFIG-004`)

1. **Base Version Header (`NOM-COMPAT-001`):** Statement 1 MUST be `NOM 1.0.0`.
2. **Deterministic Root Identity:** `entity.directive` MUST equal `"settings"`; zero `NOM Base` header attributes on entity or blocks (`ConfigInvalidValue`):
   - **Global vault settings (`<vault>/.stratomicon/settings.nom`):** Fixed 10-char Base62 ID `VaultCfg01` (`VAULT_SHARED_ROOT_ENTITY_ID`) preventing offline `EntityMismatch`; valid `<modified_utc>`.
   - **Per-plugin settings (`<vault>/.stratomicon/settings/plugins/<plugin_id>.nom`):** Deterministic 10-char Base62 ID derived via `SHA-256("stratomicon-plugin-settings-v1:" + <plugin_id>)` (`deterministic_plugin_settings_entity_id`) so offline devices creating settings for `<plugin_id>` converge without `EntityMismatch`.
3. **Direct Entity Fields (`depth == 1`):**
   - `settings_spec` (`1..=1`, `BareWord`): exact `1.0.0` (`SETTINGS_NOM_SPEC_VERSION`); legacy `config_spec` fails closed with `ConfigInvalidValue`.
   - `tier` (`1..=1`, `BareWord`): exact `vault_shared` (any forged tier fails with `ConfigInvalidValue`).
   - `plugin_id` (`1..=1` in `settings/plugins/<plugin_id>.nom`, forbidden in `settings.nom`): exact `<plugin_id>` matching filename stem (`ConfigInvalidScope` / `ConfigInvalidValue` on mismatch).
   - `vault_id`: forbidden (`ConfigInvalidValue`).
4. **Cross-File Scope Isolation:** Global `settings.nom` MUST contain ONLY global domain blocks (`g-<domain>`) and MUST reject any plugin (`::`) block (`ConfigInvalidScope`). Per-plugin `settings/plugins/<plugin_id>.nom` MUST contain ONLY `<plugin_id>::settings` (`p-<plugin_id>`) and MUST reject global or foreign-plugin blocks (`ConfigInvalidScope`).
5. **Optional `deleted` Tombstones:** Accepts/preserves up to `MAX_SYNCED_DELETED_RECORDS` (`256`).

### 2.2 Deterministic Top-Level Scope Blocks and Empty-Scope Preservation (`STRAT-CONFIG-005`)

Every synced scope lives in a Top-Level Block (`<scope_directive> <block_id> <modified_utc> { ... }`):

1. **Deterministic `<block_id>`:**
   - **Global Domain (`global:<domain>` in `settings.nom`):** directive `<domain>`, ID `g-<domain>` (for example `core g-core`, `editor g-editor`).
   - **Own Plugin Space (`plugin:<plugin_id>` in `settings/plugins/<plugin_id>.nom`):** directive `<plugin_id>::settings`, ID `p-<plugin_id>` (for example `app-docs::settings p-app-docs`).
   - Ensures offline devices creating the same scope share `<block_id>` for direct `SettingsBlockMerger` 3-way reconciliation.
2. **Duplicate Scope Folding:** Readers fold duplicate `<scope_directive>` blocks deterministically in ascending `(block.modified, canonical_block_bytes)` order; the next write consolidates them.
3. **Empty-Scope Preservation:** Removing the final key or calling `reset_scope` preserves the Top-Level Block with an empty body (`{ }`) instead of emitting a `deleted` tombstone, preventing `NOM-SYNC-011` `DeletionConflict` on later re-population.
4. **Revision Isolation (`NOM-SYNC-005`):** Intra-scope writes advance ONLY that block's `<modified_utc>` monotonically; inserting a new scope block advances `entity.modified`.

### 2.3 Bijective Value Model (`SettingsValue`), Key Grammar, and Encoding (`STRAT-CONFIG-006`)

| Variant | Local JSON (`device` / `vault_local`) | Synced `.nom` (`vault_shared`) | 3-Way Merge (`SettingsBlockMerger`) |
| :--- | :--- | :--- | :--- |
| `Bool(bool)` | `true` / `false` | `<key> true` / `<key> false` (`BareWord`) | 3-way per key |
| `Int(i64)` | `4` | `<key> 4` (`BareWord`) | 3-way per key |
| `Float(FiniteFloat)` | `1.5` (`-0.0 -> 0.0`, rejects `NaN`/`Inf`) | `<key> 1.5` / `<key> 1.0` (`BareWord`, mandatory `.`/exp) | 3-way per key |
| `String(String)` | `"assets/images"` | `<key> "assets/images"` (`QuotedString`) | 3-way per key |
| `StringList(Vec<String>)` | `["a", "b"]` / `[]` (`0..=64`) | `list <key> { values "a" "b" }` / `list <key> { }` | Atomic 3-way per `list` |
| `Record(BTreeMap<..>)` | `{ "id1": { ... } }` / `{}` | `record <key> { record id1 { ... } }` | Recursive 3-way per child key |
| `Array(Vec<SettingsValue>)` | `[ ... ]` (`0..=128`, local JSON only) | **Forbidden** (`ConfigInvalidValue`) | Not synced |

- **Key Grammar:** Top-level keys match `[a-z][a-z0-9_-]{0,63}`; nested `Record` keys match `[0-9A-Za-z_-]{1,64}` (allowing Base62 IDs and extensions like `7z`/`3gp`); `__proto__`, `constructor`, `prototype` fail with `ConfigInvalidKey`.
- **Flat Block Uniqueness:** Direct fields, `list <key>`, and `record <key>` share one flat unique namespace per block (`NOM-ID-002`).
- **`FiniteFloat` & `StringList`/`Array` Decoding:** Integral floats emit `.0` in `.nom` so `Float(1.0)` never becomes `Int(1)`. JSON arrays of `0..=64` strings decode as `StringList`; heterogeneous, nested, or `65..=128`-item arrays decode as local-only `Array`. Empty `list <key> { }` explicitly overrides non-empty lower tiers.
- **String Safety:** Every string MUST be `<= MAX_SETTINGS_STRING_BYTES` (`4_096` UTF-8 bytes) with zero NUL, C0/DEL/C1 controls, or BiDi overrides (`is_forbidden_nom_scalar`).

## 3. Global Store Domains and Policy Matrix

### 3.1 Global Domain Policy Matrix (`STRAT-CONFIG-007`)

Writing a Global domain/key to a disallowed bucket fails with `CoreError::ConfigScopeForbidden`. Disallowed scopes/keys in `.stratomicon/settings.nom` are ignored during resolution and stripped on write (`strip_disallowed_scopes`). Unknown future Global domains fail closed against `vault_shared` (`device`/`vault_local` only).

| Global Domain | Allowed Buckets | Default Write Bucket | Write ACL | Privileged / Locked Policy | Platform |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `global` | `device`, `vault_shared`, `vault_local` | `device` | Host | Standard | All |
| `editor` | `device`, `vault_shared`, `vault_local` | `vault_shared` (if open) else `device` | Host, `app-docs` | Standard | All |
| `core` | `excluded_paths`, `image_tag_storage`: all 3; `seed_starter_vault`: `device` | `vault_shared` (open) for 2 sync keys; `device` for seed | Host | Embedded HTTP `409` (`vault_exclusions_locked_by_app`) on `excluded_paths` or `reset-scope(core)` | All |
| `sync` | `tombstone_retention_days`: all 3; `webdav_*`: `device`, `vault_local` | `vault_shared` (retention) / `vault_local` (`webdav_*`) | Host, `app-sync` | Credentials strictly outside Settings Store (OS keychain / runtime provider) | All |
| `history` | `device`, `vault_local` | `vault_local` (if open) else `device` | Host, `app-docs` | Never synced | All |
| `app` | `restore_workspace_state`, `vault_watch_enabled`: `device`, `vault_local`; others: `device` | `vault_local` (open) for 2 flags; `device` for others | Host | Never synced | All (desktop chrome/watcher ignored on Android) |
| `logging` | `device` | `device` | Host, `app-log` | Never synced; live-syncs `LogStore` | All |
| `thumbnails` | `device` | `device` | Host | Never synced | All |
| `file-handling` | `device` | `device` | Host | Never synced; validated allowlist | All |
| `link-handling` | `device` | `device` | Host | Never synced; `url` & `local_path` only | All |
| `context-menus` | `device` | `device` | Host | Never synced; radial profiles in `device` JSON | All |
| `server` | `device` | `device` | Host | Never synced; Embedded HTTP `409` (`vault_switch_locked_by_app`) on `allow_remote_vault_switch` or `reset-scope(server)` | Desktop & CLI (no Android) |
| `plugins` | `wasm_enabled`: `device`; `allow_external`, `policies`: `device`, `vault_local` | `device` (`vault_local` overlays) | **Host Privileged Only** | Raw KV writes forbidden (`ConfigScopeForbidden`); Embedded HTTP `409` (`plugin_policy_locked_by_app`) | All |
| `vaults` | `device` | `device` | **Host Vault Lifecycle Only** | Raw KV writes forbidden (`ConfigScopeForbidden`) | All |

### 3.2 Built-In Global Domain Contracts (`STRAT-CONFIG-008`)

Every write runs domain validation against canonical defaults:

| Domain | Keys, Types, Ranges, and Defaults |
| :--- | :--- |
| `global` | `language` (`String`, BCP-47 ASCII `2..=35`, `"en"`), `theme` (`"dark" \| "light" \| "system"`, `"dark"`). |
| `editor` | `auto_format` (`Bool`, `true`), `auto_indent` (`Bool`, `true`), `tab_width` (`Int 1..=8`, `4`), `word_wrap` (`Bool`, `false`). |
| `core` | `excluded_paths` (`StringList 0..=64` safe relative path/glob patterns, `[]`; rejects `/`, drive, `.`, `..`, controls, BiDi; never excludes `.stratomicon/settings.nom` or `.stratomicon/settings/plugins/<id>.nom`); `image_tag_storage` (`"sidecar" \| "embedded"`, `"sidecar"`, sync-eligible; sidecars always override embedded XMP on read; `"embedded"` splices `.jpg`/`.png`/`.webp`/`.svg` and falls back to sidecar for `.bmp`/`.ico`/`.avif`/`.gif`/Extended-XMP/all videos); `seed_starter_vault` (`Bool`, `true`, `device` only). |
| `sync` | `tombstone_retention_days` (`Int 1..=3650`, `30`, sync-eligible); local-only `webdav_enabled` (`false`), `webdav_url` (`""`, `https://` or opted-in private/loopback `http://`, zero userinfo), `webdav_base_path` (`""`), `webdav_username` (`""`), `webdav_sync_mode` (`"manual" \| "interval"`, `"manual"`), `webdav_sync_interval_seconds` (`Int 30..=86400`, `300`), `webdav_allow_insecure_local_http` (`false`). |
| `history` | `enabled` (`true`), `max_entries_per_document` (`1..=1000`, `50`), `max_age_days` (`1..=3650`, `30`), `max_total_bytes` (`1..=10737418240`, `67108864`), `excluded_paths` (`StringList 0..=64`, `[]`). |
| `app` | Device-only: `context_menu_mode` (`"classic" \| "radial_default" \| "radial_trigger"`, `"classic"`), `radial_marking_mode` (`true`), `radial_menu_trigger` (`String 2..=32`, `"ctrl+right-click"`), `reduced_motion` (`"system" \| "reduce" \| "no-preference"`, `"system"`), `ribbon_order` (`StringList 0..=64` unique `<window\|action>:<plugin_id>:<item_id>` `<= 192` B, `[]`, pruned on disable), `window_frame` (`"custom" \| "native"`, `"custom"`), `window_header_mode` (`"auto" \| "pinned"`, `"pinned"`), `window_hover_focus` (`false`). Per-vault local: `restore_workspace_state` (`true`; `false` deletes `state/workspace.json`), `vault_watch_enabled` (`true`). |
| `logging` | `enabled` (`false`; `false` clears buffer, deletes local log files, and resets `level` to `"info"`), `include_plugins` (`true`), `level` (`"trace" \| "debug" \| "info" \| "warn" \| "error"`, `"info"`). |
| `thumbnails` | `max_cache_mb` (`Int 8..=2048`, `128`), `max_source_file_mb` (`Int 1..=512`, `50`). |
| `file-handling` | Normalized lowercase non-`.nom` extension (`[a-z0-9][a-z0-9_-]{0,31}`) -> `"external" \| "none" \| "plugin:<plugin_id>"`; remove restores automatic routing; rejects `nom` / unknown (`UnsupportedFileHandlerExtension`). |
| `link-handling` | Closed allowlist `url`, `local_path` -> `"external" \| "none" \| "plugin:<plugin_id>"`; remove restores automatic `link_handler` precedence (default `"external"`); rejects others (`UnsupportedLinkHandlerTarget`). |
| `context-menus` | `version` (`Int` `1`), `profiles` (`Record`, `<= 16` profiles, `<= 8` slices/ring, `<= 128` nodes/profile, depth `<= 4`, angles `0..=359`, labels `<= 64` B, short `<= 32` B, icons `<= 32` B, total `<= 128 KiB`; `ContextMenusInvalidPayload` / `ContextMenusTooLarge`). |
| `server` | `allow_remote_vault_switch` (`false`), `auto_start` (`false`), `bind_address` (loopback `127.0.0.1:<p>`, `[::1]:<p>`, `localhost:<p>`, port `1..=65535`, `"127.0.0.1:3847"`), `mcp_enabled` (`true`, mirrored to `McpEnabledGate`). |
| `plugins` | `wasm_enabled` (`true`, `device`), `allow_external` (`false`, `device`/`vault_local`), `policies` (`Record` by `<plugin_id>`: `enabled`, hash-pinned `wasm_approved`+`wasm_sha256`+`wasm_approved_at`, hash-pinned `approved_permissions`+`permissions_sha256`+`permissions_approved_at`). Mutated strictly via host trust actions (`set_allow_external_plugins`, `set_global_wasm_enabled`, `set_plugin_enabled`, `set_plugin_wasm_approval`, `set_plugin_host_permissions`). |
| `vaults` | `active_id` (optional 10-char Base62), `entries` (ordered local `Array` of `<= 64` `{ id, path }` `Record`s). Mutated strictly via host vault lifecycle operations. |

#### Settings Modal Tab Placement (`frontend/views/settings_nav.js`)

The 3-group Settings modal (`General`, `Core plugins`, `Plugin options`) maps built-in domains to host tabs deterministically:

| Settings Tab (`General`) | Hosted Domains & Runtime Controls |
| :--- | :--- |
| `Appearance` (`appearance`) | `global.{theme,language}`, `app.{reduced_motion,window_frame,window_header_mode,window_hover_focus}`. |
| `Vault & storage` (`vault_storage`) | `app.restore_workspace_state` (+ reset saved workspace state), `Rebuild SQLite index`, `app.vault_watch_enabled`, `core.excluded_paths`, `core.image_tag_storage`, `thumbnails.{max_cache_mb,max_source_file_mb}` (+ thumbnail cache clear), disposable application caches (`LOCAL_CACHE` / `LOCAL_TEMP`). |
| `Files & links` (`file_handling`) | `file-handling`, `link-handling`. |
| `Context menu` (`context_menu`) | `app.{context_menu_mode,radial_menu_trigger,radial_marking_mode}`, `context-menus`. |
| `Actions` (`actions`) | Read-only Central Actions Overview inspecting shell and plugin actions, shortcut collisions, and direct global execution. |
| `Local server` (`server`) | `server.{auto_start,bind_address,mcp_enabled,allow_remote_vault_switch}`. |
| `Plugins` (`plugins`) | `plugins.{allow_external,wasm_enabled,policies}` plus reload/trust controls. |

Core and External plugins mount under **Core plugins** and **Plugin options** respectively, editing their isolated `plugin:<id>` spaces (and Core-granted Global domains such as `editor`, `history`, `sync`, and `logging`).

## 4. Plugin Own Spaces, Access Control, and Lifecycle

### 4.1 Own Plugin Space Allocation, Per-Key Bucket Choice, and Manifest Metadata (`STRAT-CONFIG-009`)

- **Free Per-Key Choice:** Every active plugin owns `plugin:<plugin_id>` automatically and selects `device`, `vault_local`, or `vault_shared` per key. Writing `vault_local` or `vault_shared` while closed fails with `CoreError::VaultNotOpen`.
- **Core Plugin Own-Space Allocations:**
  - `plugin:app-docs`: `bookmarks` (`Record` by entry ID) in `vault_shared`.
  - `plugin:app-gallery`: `import_folder` in `vault_shared`; `gallery_grid_size` in `device`.
  - `plugin:app-graph`: `presets` (`Record` by preset ID) & `default_preset_id` in `vault_shared`; display/physics prefs in `device`.
  - `plugin:app-media`: `image_show_metadata`, `video_show_metadata`, `audio_show_metadata` in `vault_shared`; `default_fit_mode`, `default_backdrop`, `pixelated_rendering`, `video_autoplay`, `video_loop`, `video_muted`, `video_resume_position`, `video_auto_advance`, `video_exit_fullscreen_on_end`, `video_pause_on_background`, `audio_autoplay`, `audio_loop`, `audio_muted`, `audio_resume_position`, `audio_auto_advance`, `audio_show_embedded_artwork` in `device`.
  - `plugin:app-screenshot`: `save_folder`, `filename_pattern` in `vault_shared`; `preview_duration_seconds`, `auto_copy` in `device`.
  - `plugin:app-log`: `timestamp_mode`, `wrap_lines`, `confirm_clear` in `device`.
- **Manifest `config_section` UI Metadata:** Optional `config_section` blocks in `plugin.nom` ([STRAT-PLUGIN](strat-plugin-spec.md)) declare `storage_bucket` (`device` \| `vault_local` \| `vault_shared`, default `device`), `auto_form`, `settings_title`, `settings_order`, and `description`.
- `storage_bucket` binds `createConfigForm` defaults and sync badges without limiting per-key `context.settings` writes.

### 4.2 Zero-Cross-Plugin Isolation and Capability-Gated ACLs (`STRAT-CONFIG-010`)

Inactive plugins fail with `PluginNotFound` / `PluginDisabled`. `SettingsService` enforces caller ACLs:

| Caller | Own `plugin:<self>` | Other `plugin:<other>` | Public Global (`global`, `editor`) | Other Non-Privileged Global | Privileged (`plugins`, `vaults`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Host Shell / Core** | R/W/Reset | R/W/Reset | R/W/Reset | R/W/Reset | R / Dedicated Host Actions |
| **Verified Core Plugin** | R (`settings:read`) / W (`settings:write`) | **FORBIDDEN** | R (`settings:read`); W iff in `global_write_domains` | R iff in `global_{read,write}_domains`; W iff in `global_write_domains` | **FORBIDDEN** |
| **External Plugin** | R (`settings:read`) / W (`settings:write`) | **FORBIDDEN** | R (`settings:read`) ONLY; W **FORBIDDEN** | **FORBIDDEN** | **FORBIDDEN** |
| **MCP Client** | Read-Only | Read-Only | Read-Only | Read-Only | Read-Only |

- **Core-Only Global Grants:** Verified Core manifests may declare `global_read_domains` (`app`, `core`, `editor`, `global`, `history`, `logging`, `sync`, `thumbnails`; needs `settings:read`) and `global_write_domains` (`editor`, `history`, `logging`, `sync`; needs `settings:write`). External manifests fail with `OriginMismatch`.
- **Unified JS Surface (`context.settings`):** Exposes `get`, `getAll`, `set`, `setBatch`, `remove`, and `watch(cb, opts) -> unsub` across Core, handlers, and External iframes (`plugin-bridge/1` `settings.*`) with **no `pluginId` parameter** (omitting `options.global` targets `plugin:<self>`).
- **Reactive `watch`:** Coalesces bursts via microtask, discards stale epochs/generations, delivers frozen `{ entries, meta }`, and auto-disposes on abort/unmount.
- **WASM ABI v2 (`wasmi`):** With `settings:read`, `prepare_plugin_command` injects `"settings": { "own": { "effective", "buckets" }, "global" }` filtered by `ensure_can_read`. With `settings:write`, `commit_plugin_command` applies `"settingsMutations"` (`<= 64` entries/call, own scope only, `expected_vault_epoch` checked) atomically per bucket.
- **MCP Boundary:** Strictly read-only `get_settings` and `stratomicon://settings`; zero mutations exposed.

### 4.3 Graceful Degradation and Vault Lifecycle Cleanup (`STRAT-CONFIG-011`)

- **Non-Destructive Plugin Lifecycle:** Disabling, blocking (`DisabledByExternalPolicy`, `DisabledByWasm`, `DisabledByDependency`), or uninstalling a plugin MUST NOT delete its `plugin:<id>` entries in any bucket; `vault_shared` blocks stay valid `NOM Base` and reconcile normally (`NOM-EXT-001`).
- **Vault Move/Rename/Remove:** Move/rename remaps `vault_local`/`vault_shared` via immutable `<vault_id>`. `remove_vault_from_list` removes per-vault local directories across all four local roots (`LOCAL_APP_DATA/vaults/<id>/`, `LOCAL_CACHE/vaults/<id>/`, `LOCAL_TEMP/<session>/vaults/<id>/`, `LOCAL_THUMBNAILS/vaults/<id>/`) immediately when inactive, or on `close_vault` when active.

## 5. Bounds, Security, Resolution, Atomic Transactions, and Synchronization

### 5.1 Resource Bounds and Per-Scope Anti-DoS Quotas (`STRAT-CONFIG-012`)

Enforce before allocating element `N + 1` or committing:

| Bound Name | Limit | Scope & Counting Rule |
| :--- | :--- | :--- |
| `MAX_SYNCED_SETTINGS_FILE_BYTES` | `262_144` (`256 KiB`) | Max UTF-8 bytes of `<vault>/.stratomicon/settings.nom` or each `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom`. |
| `MAX_CORE_SYNCED_SCOPE_BYTES` | `65_536` (`64 KiB`) | Max canonical `NOM` bytes per Core/Global scope in `vault_shared`. |
| `MAX_EXTERNAL_SYNCED_PLUGIN_BYTES` | `16_384` (`16 KiB`) | Anti-DoS quota per External plugin in `vault_shared`. |
| `MAX_LOCAL_SETTINGS_FILE_BYTES` | `1_048_576` (`1 MiB`) | Max UTF-8 JSON bytes per `device` or `vault_local` `settings.json`. |
| `MAX_EXTERNAL_LOCAL_PLUGIN_BYTES` | `65_536` (`64 KiB`) | Anti-DoS quota per External plugin in `device` or `vault_local`. |
| `MAX_SETTINGS_SCOPES` | `128` | Max Top-Level scopes (Global + Plugin) per tier file. |
| `MAX_SETTINGS_KEYS_PER_SCOPE` | `128` | Max direct statements per block (`vault_shared`) or keys per scope (JSON). |
| `MAX_SYNCED_TOTAL_BLOCKS` | `1_024` | Max total Block nodes (Top-Level + `list`/`record`) in `vault_shared`. |
| `MAX_SYNCED_NOM_DEPTH` | `7` | Max open-brace depth in `vault_shared` (`2` + `4` `Record` + `1` leaf `list` `<= 8`). |
| `MAX_SYNCED_RECORD_DEPTH` | `4` | Max nested `Record` levels inside a `vault_shared` scope. |
| `MAX_LOCAL_JSON_DEPTH` | `12` | Max container depth in local `device` / `vault_local` JSON. |
| `MAX_SETTINGS_STRING_BYTES` | `4_096` (`4 KiB`) | Max decoded UTF-8 bytes of any single scalar string. |
| `MAX_SETTINGS_LIST_ITEMS` | `64` | Max strings in `StringList` (`== MAX_ARGS_PER_STMT`). |
| `MAX_SETTINGS_ARRAY_ITEMS` | `128` | Max items in local-only `Array` (`device` / `vault_local`). |
| `MAX_SYNCED_DELETED_RECORDS` | `256` | Max `block` tombstones in `vault_shared` `deleted`. |
| `MAX_CONTEXT_MENUS_BYTES` | `131_072` (`128 KiB`) | Max UTF-8 JSON bytes for `global:context-menus`. |

### 5.2 Secret Hygiene and Security Invariants (`STRAT-CONFIG-013`)

1. **Forbidden Secret Key Substrings:** Reject any key in ANY scope/bucket whose ASCII-lowercased name contains `api_key`, `apikey`, `authorization`, `bearer`, `credential`, `passwd`, `password`, `private_key`, `secret`, or `token` (`ConfigInvalidKey`). Store secrets in OS secure storage (`SyncCredentialProvider`, `context.secrets`) or env vars.
2. **Prototype-Pollution Rejection:** Reject `__proto__`, `constructor`, `prototype` at every depth (`ConfigInvalidKey`).
3. **Sync-Boundary Privilege Isolation:** `<vault>/.stratomicon/settings.nom` and `<vault>/.stratomicon/settings/plugins/*.nom` MUST NEVER activate external plugins, approve WASM/host permissions, alter `server.*`, `file-handling`, `link-handling`, `context-menus`, `logging.*`, `thumbnails.*`, `sync.webdav_*`, or `vaults`.
4. **Symlink & Encoding Defense:** Verify non-symlink files and parent dirs; reject NUL, C0/DEL/C1 controls, and BiDi overrides (`NOM-LEX-001`).
5. **Value-Free Diagnostic Logs:** `settings.changed` and `settings.reset_scope` log only `(scope, bucket, key_count, plugin_id?)`, never raw values.

### 5.3 Multi-Tier Resolution, Atomic Transactions, `expected_vault_epoch`, and Canonical Ordering (`STRAT-CONFIG-014`)

- **Core Operations:** Host `settings_{snapshot,get,set,set_batch,remove,reset_scope}` and plugin `plugin_settings_{get,set,set_batch,remove}`.
- **Mandatory `expected_vault_epoch` Guard:** Vault-scoped writes (`VaultLocal`, `VaultShared`) check `SettingsWriteOptions.expected_vault_epoch`; mismatch aborts atomically with `CoreError::StaleVaultEpoch` (`stale_vault_epoch`, HTTP `409`).
- **Atomic Transactions:** Build and validate a full candidate bucket image in memory, persist atomically via sibling temp + `sync_all` + rename (`write_utf8_atomically`, non-symlink verified), and update memory only after disk commit.
- **Cleanup & Post-Commit Hooks:** Delete empty `vault_local` `settings.json` while keeping empty `vault_shared` blocks; run hooks (`McpEnabledGate`, `LogStore`, `PathExclusionSet`, `state/workspace.json`, `app.ribbon_order`); emit `CoreEvent::SettingsChanged { bucket, keys, scope }`.
- **Canonical Ordering (`vault_shared`):** Entity fields order `settings_spec`, `tier` (plus `plugin_id` in per-plugin files). Existing scope blocks keep position on intra-block edit (`NOM-SYNC-005`); new global blocks sort by ASCII `<scope_directive>`. Inside blocks/`record`s, scalar fields sorted by name precede sub-blocks sorted by `(<directive>, <id>)`.

### 5.4 Phase 0 Synchronization, `SettingsBlockMerger`, and Desktop Watcher Reload (`STRAT-CONFIG-015`)

1. **Phase 0 Ordering & Live Refresh:** Runs at the start of `SyncEngine::sync_once` via `SyncCoreAccess` (bypassing `MutationCoordinator`, `FileStore`, `SQLite`, `HistoryStore`, `core.excluded_paths`, and move planning). Reloads `vault_shared`, emits `SettingsChanged`, and refreshes exclusions/retention before Phase 1.
2. **Exact Multi-File WebDAV Allowlist:** `.stratomicon/settings.nom` (`SHARED_VAULT_SETTINGS_REMOTE_PATH`) and `.stratomicon/settings/plugins/<plugin_id>.nom` (`SHARED_PLUGIN_SETTINGS_REMOTE_DIR`, valid `<plugin_id>` only, capped at `MAX_SETTINGS_SCOPES + 1`) are the sole allowed `.stratomicon/` remote paths. Phase 0 probes `settings.nom` via `head_object`, lists `settings/plugins/` via a single bounded `Depth: 1` `PROPFIND` (`list_shared_plugin_settings`), fetches changed files via `get_object`, and publishes via CAS `put_object` (`If-None-Match` / `If-Match`); Phase 1 `list_objects` never recurses into `.stratomicon/`.
3. **Deterministic 3-Way Key-Wise Merge (`SettingsBlockMerger`, `NOM-SYNC-017`):**
   - Attached for `entity.directive == "settings"` when `local_block.directive == remote_block.directive`.
   - Fast-paths equal children (`Fallback`); requires recursively unique sibling keys across baseline/local/remote (else `Fallback`); picks deterministic winner `W` via `NOM-SYNC-013` Step 4 (later `block.modified`, tie-break by greater canonical block UTF-8 bytes).
   - Merges scalar fields 3-way per key, `list` sub-blocks 3-way atomically, and `record` sub-blocks recursively 3-way per entry ID (allowing concurrent offline bookmark/preset additions to merge cleanly). Verifies `128` keys/scope, depth `7`, and `1_024` total blocks before returning `Merged`.
4. **Inbound Security Stripping, OCC & Rollback:**
   - Pulled/merged bytes pass `StoredNomSettings::parse_bytes` (or per-plugin parser verifying `plugin_id`) + `strip_disallowed_scopes()` before atomic write; concurrent local edits defer cleanly (`deferred_occ`).
   - Participates in Layer A/B/C rollback checks; corrupt local settings files log `sync.shared_settings.local_corrupt` (`Warn`) and skip without deleting.
5. **Desktop Watcher Reload:** Desktop `vault_watcher` watches `<vault>/.stratomicon/`, `<vault>/.stratomicon/settings/`, and `<vault>/.stratomicon/settings/plugins/` for exact `settings.nom` and `settings/plugins/<plugin_id>.nom` updates (ignoring symlinks/other `.stratomicon/*`), suppresses combined-SHA-256 self-echoes, and calls `CoreBridge::reload_vault_shared_settings` emitting `SettingsChanged` (`source: "file_watcher"`).

## Appendix A: Error Codes and Normative Rule ID Index

### A.1 Settings Error Codes (`STRAT-CONFIG-ERR-001`)

Layer 1 `.nom` failures map to [NOM Base Appendix A.1 (`NOM-ERR-001`)](nom-base-spec.md#a1-base-error-codes-nom-err-001) or the variants below (`crates/stratomicon-core/src/error.rs`):

| `CoreError` / `ServerError` Variant | Wire Code | Summary Meaning | Rules |
| :--- | :--- | :--- | :--- |
| `ConfigControlCharacter` | `config_control_character` | Unescaped control char in synced `.nom` string. | `006`, `013` |
| `ConfigFileTooLarge` | `config_file_too_large` | File exceeds `256 KiB` (`vault_shared`) or `1 MiB` (local JSON). | `012` |
| `ConfigInvalidEscape` | `config_invalid_escape` | Unsupported escape in synced `.nom` string. | `004` |
| `ConfigInvalidKey` | `config_invalid_key` | Bad key grammar, duplicate sibling, prototype key, or secret substring. | `006`, `013` |
| `ConfigInvalidScope` | `config_invalid_scope` | Bad Global/Plugin scope name or reserved directive. | `003`, `005` |
| `ConfigInvalidValue` | `config_invalid_value` | Type, `FiniteFloat`, domain, bucket (`Array` in `vault_shared`), JSON envelope, or `.nom` framing violation. | `003`, `004`, `006`, `008` |
| `ConfigMaxOptionsExceeded` | `config_max_options_exceeded` | Scope exceeds `128` keys or WASM call exceeds `64` mutations. | `010`, `012` |
| `ConfigMaxScopesExceeded` | `config_max_scopes_exceeded` | Tier file exceeds `128` scopes. | `012` |
| `ConfigScopeForbidden` | `config_scope_forbidden` | Cross-plugin access, unauthorized Global R/W, raw write to `plugins`/`vaults`, disallowed bucket, or MCP write. | `007`, `010` |
| `ConfigUnexpectedToken` | `config_unexpected_token` | Unexpected token or unclosed block in synced `.nom`. | `004` |
| `ConfigUnterminatedString` | `config_unterminated_string` | Unterminated quoted string in synced `.nom`. | `004` |
| `ConfigValueTooLarge` | `config_value_too_large` | String (`4 KiB`), list (`64`), array (`128`), depth, blocks (`1_024`), tombstones (`256`), or per-scope quota exceeded. | `012` |
| `ContextMenusInvalidPayload` | `context_menus_invalid_payload` | `global:context-menus` schema, depth (`> 4`), angle, or text violation. | `008` |
| `ContextMenusTooLarge` | `context_menus_too_large` | `global:context-menus` exceeds `128 KiB`, `16` profiles, `8` slices, or `128` nodes. | `008`, `012` |
| `InvalidFileHandlerSelection` | `invalid_file_handler_selection` | Invalid `file-handling` selection or inactive/non-matching plugin. | `008` |
| `UnsupportedFileHandlerExtension` | `unsupported_file_handler_extension` | `file-handling` targeted `.nom` or unknown/invalid extension. | `008` |
| `InvalidLinkHandlerSelection` | `invalid_link_handler_selection` | Invalid `link-handling` selection or inactive/non-matching plugin. | `008` |
| `UnsupportedLinkHandlerTarget` | `unsupported_link_handler_target` | `link-handling` targeted key outside `url` and `local_path`. | `008` |
| `InvalidVaultPathSegment` | `invalid_vault_path_segment` | Path traversal, NUL, or symlink/non-regular containment failure. | `003`, `013` |
| `StaleVaultEpoch` | `stale_vault_epoch` | `expected_vault_epoch` mismatch on vault-scoped write. | `014` |
| `VaultNotOpen` | `vault_not_open` | Write/reset targeted `vault_local` or `vault_shared` with no open vault. | `009`, `014` |
| `RevisionConflict` | `revision_conflict` | Concurrent local edit changed a synced settings `.nom` file during Phase 0 sync. | `015` |
| `Plugin(PermissionDenied)` | `plugin_permission_denied` | Active plugin lacks `settings:read` or `settings:write`. | `010` |
| `Plugin(PluginDisabled)` / `PluginNotFound` | `plugin_disabled` / `plugin_not_found` | Inactive or unregistered plugin attempted settings access. | `010` |
| `ServerError::PluginPolicyLockedByApp` | `plugin_policy_locked_by_app` | Embedded HTTP attempted plugin trust/WASM/host-permission policy mutation (`409`). | `007` |
| `ServerError::VaultExclusionsLockedByApp` | `vault_exclusions_locked_by_app` | Embedded HTTP attempted `global:core.excluded_paths` mutation or `global:core` reset (`409`). | `007` |
| `ServerError::VaultSwitchLockedByApp` | `vault_switch_locked_by_app` | Embedded HTTP attempted `global:server.allow_remote_vault_switch` mutation or `global:server` reset (`409`). | `007` |

### A.2 Normative Rule ID Index (`STRAT-CONFIG-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `STRAT-CONFIG-001` | Normative Conventions, Dependencies, and Rule Identifiers | [Section 1.2](#12-normative-conventions-dependencies-and-rule-identifiers-strat-config-001) |
| `STRAT-CONFIG-002` | Conformance Roles | [Section 1.3](#13-conformance-roles-strat-config-002) |
| `STRAT-CONFIG-003` | 2x2 Ownership Model, Three Physical Buckets, and Effective Precedence | [Section 1.4](#14-2x2-ownership-model-three-physical-buckets-and-effective-precedence-strat-config-003) |
| `STRAT-CONFIG-004` | Synced Entity Framing and Deterministic Identity | [Section 2.1](#21-synced-entity-framing-and-deterministic-identity-strat-config-004) |
| `STRAT-CONFIG-005` | Deterministic Top-Level Scope Blocks and Empty-Scope Preservation | [Section 2.2](#22-deterministic-top-level-scope-blocks-and-empty-scope-preservation-strat-config-005) |
| `STRAT-CONFIG-006` | Bijective Value Model (`SettingsValue`), Key Grammar, and Encoding | [Section 2.3](#23-bijective-value-model-settingsvalue-key-grammar-and-encoding-strat-config-006) |
| `STRAT-CONFIG-007` | Global Domain Policy Matrix | [Section 3.1](#31-global-domain-policy-matrix-strat-config-007) |
| `STRAT-CONFIG-008` | Built-In Global Domain Contracts | [Section 3.2](#32-built-in-global-domain-contracts-strat-config-008) |
| `STRAT-CONFIG-009` | Own Plugin Space Allocation, Per-Key Bucket Choice, and Manifest Metadata | [Section 4.1](#41-own-plugin-space-allocation-per-key-bucket-choice-and-manifest-metadata-strat-config-009) |
| `STRAT-CONFIG-010` | Zero-Cross-Plugin Isolation and Capability-Gated ACLs | [Section 4.2](#42-zero-cross-plugin-isolation-and-capability-gated-acls-strat-config-010) |
| `STRAT-CONFIG-011` | Graceful Degradation and Vault Lifecycle Cleanup | [Section 4.3](#43-graceful-degradation-and-vault-lifecycle-cleanup-strat-config-011) |
| `STRAT-CONFIG-012` | Resource Bounds and Per-Scope Anti-DoS Quotas | [Section 5.1](#51-resource-bounds-and-per-scope-anti-dos-quotas-strat-config-012) |
| `STRAT-CONFIG-013` | Secret Hygiene and Security Invariants | [Section 5.2](#52-secret-hygiene-and-security-invariants-strat-config-013) |
| `STRAT-CONFIG-014` | Multi-Tier Resolution, Atomic Transactions, `expected_vault_epoch`, and Canonical Ordering | [Section 5.3](#53-multi-tier-resolution-atomic-transactions-expected_vault_epoch-and-canonical-ordering-strat-config-014) |
| `STRAT-CONFIG-015` | Phase 0 Synchronization, `SettingsBlockMerger`, and Desktop Watcher Reload | [Section 5.4](#54-phase-0-synchronization-settingsblockmerger-and-desktop-watcher-reload-strat-config-015) |
| `STRAT-CONFIG-ERR-001` | Settings Error Codes | [Appendix A.1](#a1-settings-error-codes-strat-config-err-001) |
| `STRAT-CONFIG-TRACE-001` | Normative Rule ID Index | [Appendix A.2](#a2-normative-rule-id-index-strat-config-trace-001) |

## Appendix B: Canonical Worked Examples *(Informative)*

### B.1 Local JSON (`device` and `vault_local`)

`<app_local_data_dir>/settings.json` (`tier: "device"` omits `vaultId`; `vault_local` adds `"vaultId": "8pQr2mK4nV"` and per-vault `app`/`history`/`sync.webdav_*` keys):

```json
{
  "global": {
    "global": { "language": "en", "theme": "dark" },
    "logging": { "enabled": false, "include_plugins": true, "level": "info" },
    "server": { "allow_remote_vault_switch": false, "bind_address": "127.0.0.1:3847", "mcp_enabled": true },
    "vaults": { "active_id": "8pQr2mK4nV", "entries": [{ "id": "8pQr2mK4nV", "path": "/home/example-user/vaults/work" }] }
  },
  "plugins": { "app-log": { "timestamp_mode": "utc", "wrap_lines": false } },
  "schemaVersion": 1,
  "tier": "device",
  "updatedUtc": "2026-12-30T15:00:00Z"
}
```

### B.2 Synced Vault Shared Settings (`<vault>/.stratomicon/settings.nom` and `settings/plugins/<plugin_id>.nom`)

`<vault>/.stratomicon/settings.nom` (global vault settings only):

```text
NOM 1.0.0

settings VaultCfg01 2026-12-30T15:00:00Z {
    settings_spec 1.0.0
    tier vault_shared

    core g-core 2026-12-30T15:00:00Z {
        list excluded_paths {
            values "Agents/" "AGENTS.md"
        }
    }

    editor g-editor 2026-12-30T15:00:00Z {
        auto_format true
        tab_width 2
    }
}
```

`<vault>/.stratomicon/settings/plugins/app-docs.nom` (isolated per-plugin settings file):

```text
NOM 1.0.0

settings 5vT9kL2pQx 2026-12-30T15:00:00Z {
    settings_spec 1.0.0
    tier vault_shared
    plugin_id app-docs

    app-docs::settings p-app-docs 2026-12-30T15:00:00Z {
        record bookmarks {
            record b_8pQr2mK4nV {
                entity_id "8pQr2mK4nV"
                label "Core architecture"
                order 0
            }
        }
    }
}
```

## Appendix C: Pre-1.0 Clean-Cut Migration Policy *(Informative)*

- **OS-Native Storage Roots:** Runtime storage splits cleanly across `LOCAL_APP_DATA`, `LOCAL_CACHE`, `LOCAL_TEMP`, `LOCAL_THUMBNAILS`, and `SHARED_DATA` via `StorageLayout` (`storage/layout.rs`). Per-vault SQLite index lives under `LOCAL_APP_DATA/vaults/<id>/db/index.sqlite3` and disposable session state under `LOCAL_APP_DATA/vaults/<id>/state/workspace.json`; legacy `vaults/<id>/index.sqlite3`, `vaults/<id>/workspace_state.json`, and `caches/thumbnails/` paths are retired without fallback shims.
- **Local JSON (`device`, `vault_local`):** Strictly `settings.json` (`schemaVersion: 1`) with zero legacy shims or `.bak` fallbacks; corrupt regular non-symlink files reset to canonical empty state.
- **Synced `.nom` (`vault_shared`):** Only `<vault>/.stratomicon/settings.nom` (`settings_spec 1.0.0`, `VaultCfg01`) and `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom` (`settings_spec 1.0.0`, deterministic Base62 ID) sync in Phase 0; legacy `config.nom` / `config_spec 1.0.0` files are retired and rejected without migration shims. Corrupt files fail closed read-only without automatic deletion.
- **Unified API:** Tauri IPC, HTTP `/api/settings/*`, SSE `settings_changed`, MCP read-only `get_settings`, JS `context.settings`, and WASM ABI v2 route exclusively through `SettingsService`.
