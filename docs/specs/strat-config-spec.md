# Stratomicon Configuration Specification

**Version:** 0.20.0
**Status:** Active (Unified Domain-Scoped Settings Store on top of [NOM Base 1.0.0](nom-base-spec.md), [NOM Sync 1.0.0](nom-sync-spec.md), and [STRAT-RULESET](strat-ruleset-spec.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Entity Directive:** `config` (`vault_shared` synced tier, `config_spec 1.0.0`)

This specification defines **Stratomicon Configuration (`STRAT-CONFIG`)**, Stratomicon's unified, domain-scoped Key-Value Settings Store (`SettingsStore` / `SettingsService` / `context.settings`). It establishes the strict 2x2 Ownership by Synchronization model (isolated `plugin:<id>` spaces vs ACL-governed `global:<domain>` domains), the three physical storage buckets (`device` JSON, `vault_shared` synced `NOM Base 1.0.0`, `vault_local` JSON) and effective precedence cascade, the lossless bijective `SettingsValue` model (`Bool`, `Int`, `FiniteFloat`, `String`, `StringList`, recursive `Record`, plus local-only JSON `Array`), deterministic singleton synced identity (`VaultCfg01`, `g-<domain>`, `p-<plugin_id>`), all 14 Global Store domains and bucket policies, zero-cross-plugin access control across Core and External plugins, resource bounds and secret hygiene, `expected_vault_epoch` freshness guards, corrupt-file handling split, and Phase 0 `NOM Sync 1.0.0` key-wise reconciliation (`SettingsBlockMerger`).

Base lexical syntax, structural framing, Base62 identifiers, canonical addressing, base bounds, and canonical byte serialization are defined in [NOM Base 1.0.0](nom-base-spec.md). Synchronization revision rules and six-step reconciliation are defined in [NOM Sync 1.0.0](nom-sync-spec.md). Declarative schema compilation and validation are defined in [STRAT-RULESET](strat-ruleset-spec.md). Plugin packaging, manifest delivery, OS keychain credential storage, and UI widget layouts belong to companion specifications.

## Table of Contents

- [1. Scope, Conformance, 2x2 Ownership Model, and Storage Buckets](#1-scope-conformance-2x2-ownership-model-and-storage-buckets)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-CONFIG-001`)](#12-normative-conventions-dependencies-and-rule-identifiers-strat-config-001)
  - [1.3 Conformance Roles (`STRAT-CONFIG-002`)](#13-conformance-roles-strat-config-002)
  - [1.4 2x2 Ownership Model, Three Physical Buckets, and Effective Precedence (`STRAT-CONFIG-003`)](#14-2x2-ownership-model-three-physical-buckets-and-effective-precedence-strat-config-003)
- [2. Synced `.nom` Contract (`vault_shared`) and Bijective Value Model](#2-synced-nom-contract-vault_shared-and-bijective-value-model)
  - [2.1 Synced Entity Framing and Singleton Identity (`STRAT-CONFIG-004`)](#21-synced-entity-framing-and-singleton-identity-strat-config-004)
  - [2.2 Deterministic Top-Level Scope Blocks and Empty-Scope Preservation (`STRAT-CONFIG-005`)](#22-deterministic-top-level-scope-blocks-and-empty-scope-preservation-strat-config-005)
  - [2.3 Bijective Value Model (`SettingsValue`), Key Grammar, and Encoding (`STRAT-CONFIG-006`)](#23-bijective-value-model-settingsvalue-key-grammar-and-encoding-strat-config-006)
- [3. Global Store Domains and Policy Matrix](#3-global-store-domains-and-policy-matrix)
  - [3.1 Global Domain Policy Matrix (`STRAT-CONFIG-007`)](#31-global-domain-policy-matrix-strat-config-007)
  - [3.2 Built-In Global Domain Contracts (`STRAT-CONFIG-008`)](#32-built-in-global-domain-contracts-strat-config-008)
- [4. Plugin Own Spaces, Access Control, and Lifecycle](#4-plugin-own-spaces-access-control-and-lifecycle)
  - [4.1 Own Plugin Space Allocation, Per-Key Bucket Choice, and Manifest Metadata (`STRAT-CONFIG-009`)](#41-own-plugin-space-allocation-per-key-bucket-choice-and-manifest-metadata-strat-config-009)
  - [4.2 Zero-Cross-Plugin Isolation and Capability-Gated ACLs (`STRAT-CONFIG-010`)](#42-zero-cross-plugin-isolation-and-capability-gated-acls-strat-config-010)
  - [4.3 Graceful Degradation and Vault Lifecycle Cleanup (`STRAT-CONFIG-011`)](#43-graceful-degradation-and-vault-lifecycle-cleanup-strat-config-011)
- [5. Bounds, Security, Resolution, Atomic Transactions, and Synchronization](#5-bounds-security-resolution-atomic-transactions-and-synchronization)
  - [5.1 Resource Bounds and Per-Scope Anti-DoS Quotas (`STRAT-CONFIG-012`)](#51-resource-bounds-and-per-scope-anti-dos-quotas-strat-config-012)
  - [5.2 Secret Hygiene and Security Invariants (`STRAT-CONFIG-013`)](#52-secret-hygiene-and-security-invariants-strat-config-013)
  - [5.3 Multi-Tier Resolution, Atomic Transactions, `expected_vault_epoch`, and Canonical Ordering (`STRAT-CONFIG-014`)](#53-multi-tier-resolution-atomic-transactions-expected_vault_epoch-and-canonical-ordering-strat-config-014)
  - [5.4 Phase 0 Synchronization, `SettingsBlockMerger`, and Desktop Watcher Reload (`STRAT-CONFIG-015`)](#54-phase-0-synchronization-settingsblockmerger-and-desktop-watcher-reload-strat-config-015)
- [Appendix A: Error Codes and Normative Rule ID Index](#appendix-a-error-codes-and-normative-rule-id-index)
  - [A.1 Settings Error Codes (`STRAT-CONFIG-ERR-001`)](#a1-settings-error-codes-strat-config-err-001)
  - [A.2 Normative Rule ID Index (`STRAT-CONFIG-TRACE-001`)](#a2-normative-rule-id-index-strat-config-trace-001)
- [Appendix B: Canonical Worked Examples *(Informative)*](#appendix-b-canonical-worked-examples-informative)
  - [B.1 Local Device Settings (`settings.json`, `tier: "device"`)](#b1-local-device-settings-settingsjson-tier-device)
  - [B.2 Local Per-Vault Settings (`settings.json`, `tier: "vault_local"`)](#b2-local-per-vault-settings-settingsjson-tier-vault_local)
  - [B.3 Synced Vault Shared Settings (`<vault>/.stratomicon/config.nom`, `tier vault_shared`)](#b3-synced-vault-shared-settings-vaultstratomiconconfignom-tier-vault_shared)
- [Appendix C: Pre-1.0 Clean-Cut Policy *(Informative)*](#appendix-c-pre-10-clean-cut-policy-informative)

## 1. Scope, Conformance, 2x2 Ownership Model, and Storage Buckets

`STRAT-CONFIG` defines Stratomicon's single domain-scoped Key-Value Settings Store (`SettingsStore` and `SettingsService` inside `stratomicon-core::settings`) with zero pre-1.0 legacy codecs or raw configuration file edit endpoints.

### 1.1 Design Principles

1. **Single Gateway, Zero Direct File I/O:** Every Rust crate, Host Shell view, Core plugin, External sandboxed iframe plugin, WASM guest, declarative `auto_form`, Tauri IPC command, HTTP `/api/settings/*` route, and read-only MCP endpoint reads and mutates settings exclusively through `SettingsService`.
2. **Strict 2x2 Ownership by Synchronization Model:** Every setting belongs to either an isolated **Own Plugin Space (`plugin:<id>`)** or a registered **Global Store (`global:<domain>`)** domain. **No plugin (neither Core nor External) may ever read or write another plugin's `plugin:<other>` space.** Any setting shared across components MUST live in a Global Store domain governed by explicit Read/Write ACLs.
3. **Explicit Synced vs Non-Synced Persistence:** Synced settings (`vault_shared`) persist strictly in `NOM Base 1.0.0` at `<vault>/.stratomicon/config.nom` (`config_spec 1.0.0`) and reconcile across Linux, Windows, and Android through `NOM Sync 1.0.0` and `SettingsBlockMerger`. Non-synced local settings (`device` and `vault_local`) persist strictly in bounded JSON under `<app_local_data_dir>/`.
4. **Free Per-Key Bucket Selection for Plugins, Hard Security Tiers for Global Domains:** Every plugin chooses per key whether to write to `vault_shared`, `vault_local`, or `device` inside its own isolated `plugin:<id>` namespace. Hard bucket restrictions apply strictly to Global Store domains so a remote synced file can never escalate plugin trust, approve WASM/host permissions, expose the local HTTP/MCP server, or modify OS launchers.
5. **Bijective Value Representation:** Every synced-eligible `SettingsValue` (`Bool`, `Int`, `FiniteFloat`, `String`, `StringList`, recursive `Record`) round-trips unambiguously between JSON and `NOM Base 1.0.0` with zero type ambiguity (`Float` vs `Int`, empty or 1-element `StringList` vs `String`, flat or nested `Record`).
6. **Zero Secrets and Split Corrupt-File Safety:** Secret-like key substrings and prototype keys are rejected unconditionally across all scopes and buckets. Corrupt regular local JSON files reset cleanly to empty per the pre-1.0 policy, while corrupt synced `<vault>/.stratomicon/config.nom` files fail closed read-only without deleting user data or propagating deletions over `WebDAV`.

### 1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-CONFIG-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

This specification depends normatively on:

- **[NOM Base 1.0.0](nom-base-spec.md):** `NOM-COMPAT-001`, `NOM-MODEL-001` to `NOM-MODEL-003`, `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-GRAM-002`, `NOM-ID-001`, `NOM-ID-002`, `NOM-TYPE-001`, `NOM-VAL-001`, `NOM-VAL-002`, `NOM-SER-001`, `NOM-SER-002`, `NOM-EXT-001`, and `NOM-ERR-001`.
- **[NOM Sync 1.0.0](nom-sync-spec.md):** `NOM-SYNC-003` to `NOM-SYNC-008`, `NOM-SYNC-013`, `NOM-SYNC-015`, and `NOM-SYNC-017` (for revision isolation, deterministic reconciliation, and the `SettingsBlockMerger` block-internal merge extension).
- **[STRAT-RULESET](strat-ruleset-spec.md):** `STRAT-RULESET-008` to `STRAT-RULESET-010` (for optional plugin `config_section` schema descriptors powering `createConfigForm` / `auto_form`).

Cohesive normative rules carry chapter-independent identifiers of the form `STRAT-CONFIG-*`, indexed in [Appendix A.2](#a2-normative-rule-id-index-strat-config-trace-001). Moving or renumbering sections MUST NOT alter locked Rule IDs, and Rule IDs MUST NOT be reassigned to unrelated semantics.

### 1.3 Conformance Roles (`STRAT-CONFIG-002`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role without weakening security filters, ACLs, error codes, or bounds:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Settings Reader** | Decode local JSON (`device`, `vault_local`) and synced `NOM Base 1.0.0` (`vault_shared`) backing files, verify framing/version/tier headers, secret/prototype hygiene, and `STRAT-CONFIG-012` bounds without mutating storage. | `NOM Base` **Base Reader** (`NOM-CONF-001`); Sections 1.2 to 1.4, 2, 5.1, 5.2; Appendix A.1 |
| **Settings Resolver** | Combine built-in defaults, `device`, security-filtered `vault_shared`, `vault_local`, and process environment / CLI flags into an immutable effective `SettingsDocument`. | **Settings Reader**; Sections 1.4, 3, 5.3; Appendix A.1 |
| **Settings Writer** | Execute atomic `set`, `set_batch`, `remove`, and `reset_scope` transactions with `expected_vault_epoch` checks, bucket enforcement, per-scope quotas, canonical serialization, and post-commit subsystem hooks. | **Settings Reader**; `NOM Base` **Canonical Serializer** (`NOM-CONF-001`); `NOM Sync` **Sync-Aware Writer** (`NOM-SYNC-002`); Sections 2, 3, 5.1 to 5.3; Appendix A.1 |
| **Plugin Settings Mediator** | Enforce `settings:read` / `settings:write`, strict zero-cross-plugin isolation, Core-declared `global_read_domains` / `global_write_domains`, `context.settings` scoping, and WASM ABI v2 `"settings"` / `"settingsMutations"`. | **Settings Resolver**; **Settings Writer**; Sections 4, 5.1, 5.2; Appendix A.1 |
| **Settings Block Merge Extension** | Provide the deterministic, commutative, clock-free `NOM-SYNC-017` `SettingsBlockMerger` and Phase 0 shared settings sync channel for `<vault>/.stratomicon/config.nom`. | `NOM Sync` **Layer 2 Merge Extension** (`NOM-SYNC-002`); Section 5.4 |

### 1.4 2x2 Ownership Model, Three Physical Buckets, and Effective Precedence (`STRAT-CONFIG-003`)

#### 1. Two Ownership Scopes (`SettingsScope`)

Every settings key lives inside exactly one validated scope:

- **Own Plugin Space (`SettingsScope::Plugin(plugin_id)`, wire `{ "kind": "plugin", "name": "<plugin_id>" }`):** Strictly private to `<plugin_id>` (matching `[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`). Each plugin freely picks `device`, `vault_local`, or `vault_shared` per key. No plugin may read or write another plugin's space.
- **Global Store (`SettingsScope::Global(domain)`, wire `{ "kind": "global", "name": "<domain>" }`):** Central shared domains (matching `[a-z][a-z0-9-]{0,31}`, zero `_` or `:`, not reserved `"NOM"`, `"deleted"`, `"ruleset"`, `"config"`). Access is governed by explicit per-domain Read/Write ACLs and per-domain/per-key bucket policies (`STRAT-CONFIG-007`).

#### 2. Three Physical Storage Buckets (`SettingsBucket`)

| Bucket (`SettingsBucket`) | Canonical Storage Path | Format | Sync Participation | Purpose and Security Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **`device`** | `<app_local_data_dir>/settings.json` (override via `--config <PATH>` or `STRATOMICON_CONFIG_PATH`) | JSON (`schemaVersion: 1`) | **Never synced** | Device-wide shell preferences, vault registry, OS file/link handlers, radial context menus, embedded server, diagnostic logging, thumbnail cache caps, global WASM kill-switch, default plugin policies, and device-local plugin settings. |
| **`vault_shared`** | `<vault>/.stratomicon/config.nom` *(Optional; created lazily on first write)* | `NOM Base 1.0.0` (`config_spec 1.0.0`) | **Synced** (`NOM Sync 1.0.0`, Phase 0) | Portable, non-secret, non-privilege vault settings (`global`, `editor`, `core.excluded_paths`, `sync.tombstone_retention_days`) and synced plugin data (such as `app-docs` bookmarks, `app-gallery` import folder, `app-graph` presets, and external plugin synced keys). Always security-filtered on load and sync. |
| **`vault_local`** | `<app_local_data_dir>/vaults/<vault_id>/settings.json` *(Optional; active only when a vault is open)* | JSON (`schemaVersion: 1`) | **Never synced** | Per-vault device-local settings (`sync.webdav_*`, `history.*`, `app.restore_workspace_state`, `app.vault_watch_enabled`, per-vault `plugins` policy overrides, local overrides of portable keys, and per-vault local plugin data). |

#### 3. Local JSON Envelope (`device` and `vault_local`)

Both local JSON buckets (`settings.json`) use one closed UTF-8 JSON object envelope rejecting unknown top-level keys (`ConfigInvalidKey`):

| Top-Level Key | Requirement | Normative Rule |
| :--- | :--- | :--- |
| `schemaVersion` | Required | MUST equal integer `1` (`SETTINGS_JSON_SCHEMA_VERSION`). |
| `tier` | Required | MUST equal exact `"device"` or `"vault_local"` matching the attached bucket slot. |
| `vaultId` | Conditional | MUST be omitted when `tier == "device"`. MUST be a valid 10-character Base62 identifier matching the target vault when `tier == "vault_local"`. |
| `updatedUtc` | Required | Non-empty NUL-free UTC timestamp string (`<= 64` bytes). |
| `global` | Required | JSON object mapping validated `<domain>` names to `{ <key>: <SettingsValue> }` objects. |
| `plugins` | Required | JSON object mapping validated `<plugin_id>` names to `{ <key>: <SettingsValue> }` objects. |

#### 4. Effective Precedence Cascade

When resolving any key under `SettingsReadView::Effective`, a conforming **Settings Resolver** MUST apply this strict ascending precedence order (highest precedence wins):

```text
Built-in / Ruleset Default  <  device (settings.json)  <  vault_shared (.stratomicon/config.nom, Security-Filtered)  <  vault_local (vaults/<vault_id>/settings.json)  <  Process Env / CLI Flags
```

1. **Process-Only Overrides:** CLI flags and environment variables override effective values in memory for the current process only and MUST NOT be written back automatically to any settings file.
2. **Recursive `Record` Overlay:** When a higher tier provides a `SettingsValue::Record` for a key whose lower tier also holds a `SettingsValue::Record`, resolution overlays keys recursively so overriding one nested entry preserves sibling entries from lower tiers. Non-`Record` values (including `StringList` and `Array`) replace lower-tier values atomically.
3. **Single-Bucket Inspection (`SettingsReadView::Bucket(bucket)`):** Callers MAY query one isolated bucket without cross-tier merging or built-in defaults so Settings UIs can display explicit Synced vs Local ownership accurately.
4. **Corrupt-File Policy Split:**
   - **Local JSON (`device` and `vault_local`):** Per the pre-1.0 compatibility policy, if a regular non-symlink `settings.json` fails strict parse, schema version, tier, `vaultId`, or size validation (`> 1 MiB`), the store MUST delete and replace it cleanly (empty canonical file for `device`; deleted empty overlay for `vault_local`), refusing symlinks and directories (`InvalidVaultPathSegment`).
   - **Synced `.nom` (`vault_shared`):** If `<vault>/.stratomicon/config.nom` fails strict parse, framing, tier verification, or size validation (`> 256 KiB`), the store MUST **fail closed read-only WITHOUT deleting the user's file**, detach the `vault_shared` overlay in memory, record a non-fatal diagnostic reason code in `SettingsSnapshot.vault_shared_warning` (`"invalid_vault_shared_settings"`, `"vault_shared_too_large"`, or `"vault_shared_read_failed"`), emit a `Warn` log, and skip Phase 0 sync until repaired or overwritten cleanly.
5. **Path Security:** Attached settings file paths MUST reject empty strings, NUL bytes (`\0`), parent-directory traversal (`..`), and symlinks/reparse points on both target files and immediate parent directories (`.stratomicon`, `vaults`, `<vault_id>`).

## 2. Synced `.nom` Contract (`vault_shared`) and Bijective Value Model

Every synced `<vault>/.stratomicon/config.nom` file is a strictly conformant `NOM Base 1.0.0` `FileNode`.

### 2.1 Synced Entity Framing and Singleton Identity (`STRAT-CONFIG-004`)

A conforming `vault_shared` `config.nom` file MUST satisfy all `NOM Base 1.0.0` rules plus the following framing invariants:

1. **Base Version Header (`NOM-COMPAT-001`):** Statement 1 MUST be exact `NOM 1.0.0`.
2. **Fixed Singleton Root Identity:** `file_node.entity.directive` MUST equal exact `"config"`. When created by a **Settings Writer**, `file_node.entity.id` MUST be the fixed canonical 10-character Base62 identifier `VaultCfg01` (`VAULT_SHARED_ROOT_ENTITY_ID`), eliminating `EntityMismatch` conflicts when two offline devices write their first synced setting independently. `<modified_utc>` MUST be a valid UTC timestamp (`NOM-TYPE-001`). Neither the root `config` entity nor any block MAY carry `NOM Base 1.0.0` header attributes (`ConfigInvalidValue`).
3. **Direct Entity Header Fields (`depth == 1`):**
   - `config_spec`: Required (`1..=1`), 1 `BareWord`, MUST equal exact `1.0.0` (`SETTINGS_NOM_SPEC_VERSION`).
   - `tier`: Required (`1..=1`), 1 `BareWord`, MUST equal exact `vault_shared`. Any other tier token (for example a forged `device` or `vault_local`) MUST fail parse immediately (`ConfigInvalidValue`).
   - `vault_id`: Forbidden in `vault_shared` (`ConfigInvalidValue`).
4. **Optional `deleted` Tombstones:** A **Settings Reader** accepts and preserves Layer-1-valid trailing `deleted { ... }` records up to `MAX_SYNCED_DELETED_RECORDS` (`256`).

### 2.2 Deterministic Top-Level Scope Blocks and Empty-Scope Preservation (`STRAT-CONFIG-005`)

Every synced setting resides inside a Top-Level Scope Block (`depth == 1` header, `depth == 2` body) inside `config VaultCfg01`:

```text
<scope_directive> <deterministic_block_id> <modified_utc> {
    ...
}
```

1. **Deterministic `<block_id>` Mapping:**
   - **Global Store Domain (`SettingsScope::Global(domain)`):** `<scope_directive>` is `<domain>` (`[a-z][a-z0-9-]{0,31}`, zero `_` or `:`); deterministic `<block_id>` is `g-<domain>` (for example `core g-core`, `editor g-editor`, `sync g-sync`).
   - **Own Plugin Space (`SettingsScope::Plugin(plugin_id)`):** `<scope_directive>` is `<plugin_id>::config` (`<plugin_id>` matching `[a-z][a-z0-9-]{0,31}`, zero `_`, `!= "core"`); deterministic `<block_id>` is `p-<plugin_id>` (for example `app-docs::config p-app-docs`, `app-graph::config p-app-graph`).
   - Deterministic IDs guarantee that two offline devices creating the same scope for the first time produce the exact same `<block_id>`, enabling direct 3-way key-wise reconciliation via `SettingsBlockMerger` without duplicate scope blocks.
2. **Duplicate Scope Folding Resilience:** If a hand-edited or legacy file contains multiple Top-Level Blocks sharing one `<scope_directive>`, readers fold them deterministically in ascending `(block.modified, canonical_block_bytes)` order and the next write to that scope consolidates them into the single deterministic block.
3. **Empty-Scope Preservation (Zero `DeletionConflict`):** Once a deterministic scope block exists in `vault_shared`, removing its final key or calling `reset_scope` MUST preserve the Top-Level Scope Block with an empty body (`<scope_directive> <block_id> <modified_utc> { }`) rather than deleting it and emitting a `deleted` tombstone. This guarantees that re-populating a previously cleared scope on another device never triggers `NOM-SYNC-011` `DeletionConflict`.
4. **Revision Isolation (`NOM-SYNC-005`):** Updating keys inside an existing scope block advances ONLY that Top-Level Block's `<modified_utc>` (monotonically when multiple writes occur within the same UTC second). Inserting a new scope block advances `entity.modified`.

### 2.3 Bijective Value Model (`SettingsValue`), Key Grammar, and Encoding (`STRAT-CONFIG-006`)

Every value in `SettingsStore` is a validated `SettingsValue` with deterministic, unambiguous round-trip encoding:

| `SettingsValue` Variant | Local JSON (`device` / `vault_local`) | Synced `.nom` (`vault_shared`) | 3-Way Merge Rule (`SettingsBlockMerger`) |
| :--- | :--- | :--- | :--- |
| `Bool(bool)` | `true` / `false` | `<key> true` / `<key> false` (`BareWord`) | 3-way per key |
| `Int(i64)` | `4` | `<key> 4` (`BareWord`, signed 64-bit integer) | 3-way per key |
| `Float(FiniteFloat)` | `1.5` (finite, `-0.0 -> 0.0`, rejects `NaN`/`Inf`) | `<key> 1.5` / `<key> 1.0` (`BareWord` with mandatory `.` or exponent) | 3-way per key |
| `String(String)` | `"assets/images"` | `<key> "assets/images"` (`QuotedString`) | 3-way per key |
| `StringList(Vec<String>)` | `["a", "b"]` / `[]` (`0..=64` strings) | `list <key> { values "a" "b" }` / `list <key> { }` | Atomic 3-way per `list` sub-block |
| `Record(BTreeMap<String, SettingsValue>)` | `{ "id1": { ... } }` / `{}` | `record <key> { record id1 { ... } }` | Recursive 3-way per child key / entry ID |
| `Array(Vec<SettingsValue>)` | `[ ... ]` (`0..=128` elements, local JSON only) | **Forbidden in `vault_shared`** (`ConfigInvalidValue`) | Not synced |

#### Normative Value and Key Rules

1. **Key Grammar:**
   - Top-level option keys inside any scope MUST match `[a-z][a-z0-9_-]{0,63}` (`1..=64` bytes; `ConfigInvalidKey` otherwise).
   - Nested `Record` keys MUST match `[0-9A-Za-z_-]{1,64}` (permitting Base62 entry IDs and numeric-leading extensions such as `7z` or `3gp`; `ConfigInvalidKey` otherwise).
   - Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) MUST be rejected unconditionally at every level in both JSON and `.nom` (`ConfigInvalidKey`).
2. **Sibling Key Uniqueness Across Fields and Sub-Blocks:** Inside every scope block and `record` sub-block, direct scalar fields (`FieldNode`), `list <key>` sub-blocks, and `record <key>` sub-blocks share one flat unique key namespace (`NOM-ID-002`, `ConfigInvalidKey` on duplicate).
3. **`FiniteFloat` Bijectivity:** `FiniteFloat::new` rejects `NaN` and infinities, normalizes `-0.0` to `0.0`, defines canonical bit equality and hashing, and formats integral floats in `.nom` with `.0` (for example `1.0`) so `Float(1.0)` never round-trips as `Int(1)`.
4. **`StringList` vs Local `Array` Classification in JSON:** When decoding JSON arrays into `SettingsValue`, an array of `0..=64` strings decodes as `SettingsValue::StringList` (compatible with all three buckets). Heterogeneous, nested, or `> 64`-item arrays (up to `MAX_SETTINGS_ARRAY_ITEMS = 128`) decode as `SettingsValue::Array`, permitted strictly in `device` and `vault_local` JSON and rejected in `vault_shared`.
5. **Explicit Empty Override:** Because `list <key> { }` encodes `[]` cleanly under `NOM Base 1.0.0`, a higher tier setting `StringList([])` (for example clearing `core.excluded_paths` for one vault) explicitly overrides a non-empty lower tier without inheriting lower-tier items.
6. **String Safety:** Every string value MUST fit within `MAX_SETTINGS_STRING_BYTES` (`4_096` UTF-8 bytes) and contain zero NUL, C0/DEL/C1 control characters, or Unicode BiDi override/isolate controls (`is_forbidden_nom_scalar`).

## 3. Global Store Domains and Policy Matrix

### 3.1 Global Domain Policy Matrix (`STRAT-CONFIG-007`)

Hard security tier enforcement applies to every Global Store domain. Attempting to write a Global Store domain or key into a disallowed bucket fails with `CoreError::ConfigScopeForbidden`. Any disallowed Global Store domain or key encountered inside an external or synced `<vault>/.stratomicon/config.nom` is ignored during resolution and stripped before local persistence (`strip_disallowed_scopes`). Unknown future Global Store domains fail closed against `vault_shared` (`device` and `vault_local` only).

| Global Domain | Allowed Buckets | Default Write Bucket | Write ACL | Privileged / Locked Policy | Platform Scope |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `global` | `device`, `vault_shared`, `vault_local` | `device` | Host | Standard | All platforms |
| `editor` | `device`, `vault_shared`, `vault_local` | `vault_shared` (vault open) else `device` | Host, `app-docs` | Standard | All platforms |
| `core` | `excluded_paths`, `image_tag_storage`: `device`, `vault_shared`, `vault_local`; `seed_starter_vault`: `device` | `excluded_paths`, `image_tag_storage` -> `vault_shared` (vault open) else `device`; `seed_starter_vault` -> `device` | Host | Embedded HTTP `409` (`vault_exclusions_locked_by_app`) on `excluded_paths` or `reset-scope(core)` | All platforms |
| `sync` | `tombstone_retention_days`: `device`, `vault_shared`, `vault_local`; `webdav_*`: `device`, `vault_local` | `tombstone_retention_days` -> `vault_shared` (vault open) else `device`; `webdav_*` -> `vault_local` (vault open) else `device` | Host, `app-sync` | Credentials stored exclusively outside Settings Store (OS keychain / runtime provider) | All platforms |
| `history` | `device`, `vault_local` | `vault_local` (vault open) else `device` | Host, `app-docs` | Never synced | All platforms |
| `app` | `restore_workspace_state`, `vault_watch_enabled`: `device`, `vault_local`; all others: `device` | `vault_local` (vault open) for the 2 per-vault flags; `device` for all others | Host | Never synced | All platforms (desktop chrome/header/hover/watcher ignored on Android) |
| `logging` | `device` | `device` | Host, `app-log` | Never synced; live-syncs `LogStore` | All platforms |
| `thumbnails` | `device` | `device` | Host | Never synced | All platforms |
| `file-handling` | `device` | `device` | Host | Never synced; validated via `set_file_handler` / handler allowlist | All platforms |
| `link-handling` | `device` | `device` | Host | Never synced; validated against `url` and `local_path` | All platforms |
| `context-menus` | `device` | `device` | Host | Never synced; radial profiles stored in `device` `settings.json` | All platforms |
| `server` | `device` | `device` | Host | Never synced; Embedded HTTP `409` (`vault_switch_locked_by_app`) on `allow_remote_vault_switch` or `reset-scope(server)` | Desktop (Windows, Linux) and Standalone CLI; unavailable on Android |
| `plugins` | `wasm_enabled`: `device`; `allow_external`, `policies`: `device`, `vault_local` | `device` (with `vault_local` overlays) | **Host Privileged Actions Only** | Raw KV writes forbidden (`ConfigScopeForbidden`) so SHA-256 package pinning cannot be bypassed | All platforms |
| `vaults` | `device` | `device` | **Host Vault Lifecycle Only** | Raw KV writes forbidden (`ConfigScopeForbidden`) | All platforms |

### 3.2 Built-In Global Domain Contracts (`STRAT-CONFIG-008`)

Every built-in Global Store domain defines canonical defaults and domain validation enforced on every write:

1. **`global`:**
   - `language` (`String`, BCP-47-like ASCII tag `2..=35` chars, default `"en"`): Active UI locale.
   - `theme` (`String` enum `"dark" | "light" | "system"`, default `"dark"`): Active App Shell theme polarity.
2. **`editor`:**
   - `auto_format` (`Bool`, default `true`): Canonicalizes indentation on valid Raw Edit `.nom` saves using `tab_width`.
   - `auto_indent` (`Bool`, default `true`): Enables brace-aware `Enter` indentation and `}` outdent in Raw Edit mode.
   - `tab_width` (`Int`, range `1..=8`, default `4`): Space indentation width.
   - `word_wrap` (`Bool`, default `false`): Soft word wrapping in Raw `.nom` view and edit modes.
3. **`core`:**
   - `excluded_paths` (`StringList`, `0..=64` validated relative path/glob patterns, default `[]`): Vault-level exclusion rules enforced across `FileStore`, `SQLite` indexing (`exclusion_fingerprint`), external reconciliation, history, `WebDAV` Phase 1 content sync, HTTP `/api/*`, and MCP `2026-07-28`. Rejects empty strings, leading `/`, drive prefixes, `.`/`..` traversal, control characters, and BiDi controls. `<vault>/.stratomicon/config.nom` itself can NEVER be excluded by `core.excluded_paths`.
   - `image_tag_storage` (`String` enum `"sidecar" | "embedded"`, default `"sidecar"`, sync-eligible): Controls where hierarchical image and video XMP tag mutations persist on disk. `"sidecar"` writes Immich-compatible companion `<file>.<ext>.xmp` files (preserving foreign XMP properties and writing an empty-tag override sidecar when clearing tags on an image or ISO BMFF video with embedded XMP); `"embedded"` splices XMP packets losslessly into `.jpg`/`.jpeg`, `.png`, `.webp`, and `.svg` containers while falling back automatically to sidecar files for `.bmp`, `.ico`, `.avif`, `.gif`, Extended-XMP JPEGs, and all supported videos (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.mkv`). Reads always evaluate `.xmp` sidecars overriding embedded XMP (including streaming ISO BMFF `uuid` and QuickTime `moov.udta.XMP_` boxes) regardless of write mode. Additive option (`"sidecar"` default preserves existing vaults with zero migration required).
   - `seed_starter_vault` (`Bool`, default `true`, `device` only): Controls starter `.nom` seeding when creating a new empty vault.
4. **`sync`:**
   - `tombstone_retention_days` (`Int`, range `1..=3650`, default `30`, sync-eligible): Retention window passed to `NOM-SYNC-007` and `SyncEngine`.
   - `webdav_enabled` (`Bool`, default `false`), `webdav_url` (`String`, validated `https://` or private/loopback `http://` when opted in, zero userinfo, default `""`), `webdav_base_path` (`String`, normalized relative prefix, default `""`), `webdav_username` (`String`, non-secret Basic Auth username, default `""`), `webdav_sync_mode` (`String` enum `"manual" | "interval"`, default `"manual"`), `webdav_sync_interval_seconds` (`Int`, range `30..=86400`, default `300`), `webdav_allow_insecure_local_http` (`Bool`, default `false`). All `webdav_*` keys are strictly local (`device` or `vault_local`) and never synced.
5. **`history` (`device` / `vault_local`):**
   - `enabled` (`Bool`, default `true`), `max_entries_per_document` (`Int`, `1..=1000`, default `50`), `max_age_days` (`Int`, `1..=3650`, default `30`), `max_total_bytes` (`Int`, `1..=10737418240`, default `67108864`), `excluded_paths` (`StringList`, `0..=64` patterns, default `[]`).
6. **`app`:**
   - Device-only keys (`device`): `context_menu_mode` (`"classic" | "radial_default" | "radial_trigger"`, default `"classic"`), `radial_marking_mode` (`Bool`, default `true`), `radial_menu_trigger` (`String`, validated lowercase pointer/keyboard trigger `2..=32` chars, default `"ctrl+right-click"`), `reduced_motion` (`"system" | "reduce" | "no-preference"`, default `"system"`), `ribbon_order` (`StringList`, `0..=64` unique `<window|action>:<plugin_id>:<item_id>` entries `<= 192` bytes, default `[]`; atomically pruned when plugins disable), `window_frame` (`"custom" | "native"`, default `"custom"`), `window_header_mode` (`"auto" | "pinned"`, default `"pinned"`), `window_hover_focus` (`Bool`, default `false`).
   - Per-vault local keys (`device` / `vault_local`): `restore_workspace_state` (`Bool`, default `true`; setting `false` immediately deletes `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json`), `vault_watch_enabled` (`Bool`, default `true`; controls desktop `vault_watcher` attachment).
7. **`logging` (`device`):**
   - `enabled` (`Bool`, default `false`; setting `false` clears the in-memory buffer and deletes stored local log files), `include_plugins` (`Bool`, default `true`), `level` (`"debug" | "info" | "warn" | "error"`, default `"info"`).
8. **`thumbnails` (`device`):**
   - `max_cache_mb` (`Int`, `8..=2048`, default `128`), `max_source_file_mb` (`Int`, `1..=512`, default `50`).
9. **`file-handling` (`device`):**
   - Maps normalized lowercase non-`.nom` extension keys (`[a-z0-9][a-z0-9_-]{0,31}`, such as `pdf`, `7z`, `zip`) to `"external"`, `"none"`, or `"plugin:<plugin_id>"`. Removing a key restores automatic priority routing. Rejects `nom` and unknown extensions (`UnsupportedFileHandlerExtension`).
10. **`link-handling` (`device`):**
    - Closed allowlist of keys `url` and `local_path` mapped to `"external"`, `"none"`, or `"plugin:<plugin_id>"`. Removing a key restores automatic active `link_handler` precedence (defaulting to `"external"`). Rejects other keys (`UnsupportedLinkHandlerTarget`).
11. **`context-menus` (`device`):**
    - Persisted inside `device` `settings.json`: `version` (`Int`, exact `1`) and `profiles` (`Record` mapping up to `16` validated profile keys to radial menu definitions, `<= 8` slices per ring, `<= 128` total nodes per profile, submenu depth `<= 4`, pinned angles `0..=359`, labels `<= 64` bytes, short labels `<= 32` bytes, icons `<= 32` bytes, total serialized size `<= 128 KiB`). Violations fail with `ContextMenusInvalidPayload` or `ContextMenusTooLarge`.
12. **`server` (`device`):**
    - `allow_remote_vault_switch` (`Bool`, default `false`), `auto_start` (`Bool`, default `false`), `bind_address` (`String`, loopback `127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`, port `1..=65535`, default `"127.0.0.1:3847"`), `mcp_enabled` (`Bool`, default `true`, mirrored live to lock-free `McpEnabledGate`).
13. **`plugins` (Host Privileged Actions Only; `device` + `vault_local` overlays):**
    - `wasm_enabled` (`Bool`, default `true`, `device` only), `allow_external` (`Bool`, default `false`, `device` / `vault_local`), and `policies` (`Record` keyed by `<plugin_id>`, `device` / `vault_local`, containing optional `enabled`, hash-pinned `wasm_approved` + `wasm_sha256` + `wasm_approved_at`, and hash-pinned `approved_permissions` + `permissions_sha256` + `permissions_approved_at`). Direct KV writes through `settings_set` / `settings_remove` / `settings_reset_scope` are forbidden so SHA-256 package pinning and `required` Core plugin locks cannot be bypassed; mutations occur exclusively through dedicated host trust actions (`set_allow_external_plugins`, `set_global_wasm_enabled`, `set_plugin_enabled`, `set_plugin_wasm_approval`, `set_plugin_host_permissions`).
14. **`vaults` (Host Vault Lifecycle Only; `device`):**
    - `active_id` (`String`, optional 10-character Base62 vault ID) and `entries` (ordered local-only `Array` of up to `64` `{ id, path }` `Record` objects preserving Vault switcher display order). Direct KV writes are forbidden; mutations occur exclusively through host vault lifecycle operations.

## 4. Plugin Own Spaces, Access Control, and Lifecycle

### 4.1 Own Plugin Space Allocation, Per-Key Bucket Choice, and Manifest Metadata (`STRAT-CONFIG-009`)

1. **Free Per-Key Bucket Selection:** Every active plugin (`Core` or `External`) automatically owns `plugin:<plugin_id>` without manifest boilerplate and chooses `device`, `vault_local`, or `vault_shared` **per key** on every write. No plugin-level sync lockout is required because plugin namespaces store isolated inert data inaccessible to other plugins.
2. **Core Plugin Own-Space Allocations:**
   - `plugin:app-docs`: `bookmarks` (`Record` keyed by stable entry ID) in `vault_shared` (enabling lossless concurrent multi-device bookmark merges).
   - `plugin:app-gallery`: `import_folder` in `vault_shared`; `gallery_grid_size` in `device`.
   - `plugin:app-graph`: `presets` (`Record` keyed by preset ID) and `default_preset_id` in `vault_shared`; display and physics preferences in `device`.
   - `plugin:app-media`: `default_fit_mode`, `default_backdrop`, `pixelated_rendering`, `video_autoplay`, `video_loop`, `video_muted` in `device`.
   - `plugin:app-log`: `timestamp_mode`, `wrap_lines`, `confirm_clear` in `device`.
3. **Manifest `config_section` UI Metadata:** A plugin MAY declare optional `config_section` blocks in `plugin.nom` ([STRAT-PLUGIN](strat-plugin-spec.md)) specifying `storage_bucket` (`device` | `vault_local` | `vault_shared`, default `device`), `auto_form` (`bool`), `settings_title`, `settings_order`, and `description`. `storage_bucket` binds declarative `auto_form` (`STRATOMICON_UI.components.createConfigForm`) to its default storage bucket and displays `"Synced with vault"` or `"Local to this device"` indicators; it does NOT artificially prevent the plugin from writing other keys to other buckets via `context.settings`.
4. **Open-Vault Requirement:** Writing to `vault_local` or `vault_shared` while no vault is open MUST fail with `CoreError::VaultNotOpen`.

### 4.2 Zero-Cross-Plugin Isolation and Capability-Gated ACLs (`STRAT-CONFIG-010`)

Every settings read and write executes strictly through `SettingsService` enforcing caller identity (`SettingsCaller`) and active-plugin checks (`PluginNotFound` / `PluginDisabled` for inactive plugins):

| Caller Role | Own `plugin:<self>` (All 3 Buckets) | Other `plugin:<other>` (All 3 Buckets) | Public Global Domains (`global`, `editor`) | Other Non-Privileged Global Domains | Privileged Host-Only Global Domains (`plugins`, `vaults`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Host Shell / Rust Core** | Read / Write / Reset | Read / Write / Reset | Read / Write / Reset | Read / Write / Reset | Read / Dedicated Host Actions Only |
| **Verified Core Plugin** | Read (`settings:read`) / Write (`settings:write`) | **FORBIDDEN** (`ConfigScopeForbidden`) | Read (`settings:read`); Write only if declared in `global_write_domains` | Read only declared `global_read_domains` (or `global_write_domains`); Write only declared `global_write_domains` | **FORBIDDEN** (`ConfigScopeForbidden`) |
| **External Plugin (iframe / WASM)** | Read (`settings:read`) / Write (`settings:write`) | **FORBIDDEN** (`ConfigScopeForbidden`) | Read (`settings:read`) ONLY; Write **FORBIDDEN** | **FORBIDDEN** (`ConfigScopeForbidden`) | **FORBIDDEN** (`ConfigScopeForbidden`) |
| **MCP Client** | Read-Only (`get_settings`) | Read-Only (`get_settings`) | Read-Only | Read-Only | Read-Only (zero mutations) |

1. **Manifest Permissions:**
   - `settings:read` (`PluginPermission::SettingsRead`): Required for all plugin reads (`plugin_settings_get`, `context.settings.get` / `getAll` / `watch`, and WASM `"settings"` injection).
   - `settings:write` (`PluginPermission::SettingsWrite`): Required for all plugin mutations (`plugin_settings_set`, `plugin_settings_set_batch`, `plugin_settings_remove`, `context.settings.set` / `setBatch` / `remove`, and WASM `"settingsMutations"`).
   - **Core-Only Global Domain Grants:** Verified Core plugins explicitly declare non-public Global Store access in `plugin.nom` via `global_read_domains` (allowlist: `app`, `core`, `editor`, `global`, `history`, `logging`, `sync`, `thumbnails`; requires `settings:read`) and `global_write_domains` (allowlist: `editor`, `history`, `logging`, `sync`; requires `settings:write`). Declaring either field on `origin external` fails load immediately with `OriginMismatch`. Neither field can grant access to `plugins`, `vaults`, or another plugin's namespace.
2. **Unified JavaScript Surface (`context.settings`):**
   - Exposes `get(key?, options?)`, `getAll(options?)`, `set(key, value, options?)`, `setBatch(entries, options?)`, `remove(key, options?)`, and `watch(callback, options?) -> () => void` identically across Core plugins, `.nom`/file handlers, and sandboxed External iframes (`plugin-bridge/1` RPC methods `settings.get`, `settings.set`, `settings.setBatch`, `settings.remove`).
   - By design, `context.settings` carries **no `pluginId` parameter**: omitting `options.global` addresses the caller's own `plugin:<self>` space, while passing `{ global: "<domain>" }` addresses a Global Store domain validated by both the frontend sandbox and `SettingsService`.
   - `watch(callback, options?)` subscribes to `core:settings:changed` and `core:resync`, coalesces bursts via microtask, discards stale async responses across generation, `vaultEpoch`, unsubscribe, or disposal, delivers frozen `{ entries, meta: { bucket, keys, reason, scope, vaultEpoch } }`, and auto-disposes on `context.signal` abort or iframe unmount.
3. **WASM ABI v2 Integration (`wasmi`):**
   - When the guest plugin holds `settings:read`, `prepare_plugin_command` injects `"settings": { "own": { "effective": {...}, "buckets": { "device": {...}, "vault_local": {...}, "vault_shared": {...} } }, "global": { ... } }` scoped strictly by `ensure_can_read`.
   - When the guest plugin holds `settings:write`, `commit_plugin_command` accepts optional `"settingsMutations"` (`<= 64` entries per call, each `{ "bucket"?: "device" | "vault_local" | "vault_shared", "key": string, "value"?: SettingsValue | null, "remove"?: bool }`), validates all entries against the guest's own `plugin:<id>` scope with `expected_vault_epoch`, commits atomically per bucket, and emits `CoreEvent::SettingsChanged`.
4. **MCP Read-Only Boundary:** MCP exposes strictly read-only `get_settings` (zero parameters) and `stratomicon://settings` (`application/json`). All settings write and reset operations remain excluded from MCP.

### 4.3 Graceful Degradation and Vault Lifecycle Cleanup (`STRAT-CONFIG-011`)

1. **Non-Destructive Plugin Lifecycle:** Disabling, blocking (`DisabledByExternalPolicy`, `DisabledByWasm`, `DisabledByDependency`), or uninstalling a plugin MUST NOT delete its persisted `plugin:<id>` entries in any bucket. In `vault_shared`, inactive plugin blocks remain valid Layer 1 `NOM Base 1.0.0` blocks (`NOM-EXT-001`), round-trip losslessly across unrelated edits, and continue reconciling via `NOM Sync 1.0.0`.
2. **Vault Rename, Move, and Removal:** Renaming or moving a vault updates `vaults` paths and remaps attached `vault_local` / `vault_shared` paths seamlessly via the immutable Base62 `<vault_id>`. Removing a vault via `remove_vault_from_list` cleans up `<app_local_data_dir>/vaults/<vault_id>/` (including `settings.json`, `workspace_state.json`, `index.sqlite3`, `history/`, and `sync/`), immediately for inactive vaults and on `close_vault` when the removed vault is active.

## 5. Bounds, Security, Resolution, Atomic Transactions, and Synchronization

### 5.1 Resource Bounds and Per-Scope Anti-DoS Quotas (`STRAT-CONFIG-012`)

Every **Settings Reader** and **Settings Writer** MUST enforce all bounds below before allocating element `N + 1` or committing output:

| Bound Name | Limit | Scope and Counting Rule |
| :--- | :--- | :--- |
| `MAX_SYNCED_SETTINGS_FILE_BYTES` | `262_144` (`256 KiB`) | Maximum UTF-8 byte size of synced `<vault>/.stratomicon/config.nom`. |
| `MAX_CORE_SYNCED_SCOPE_BYTES` | `65_536` (`64 KiB`) | Maximum canonical `NOM` UTF-8 bytes owned by one Core/Global scope in `vault_shared`. |
| `MAX_EXTERNAL_SYNCED_PLUGIN_BYTES` | `16_384` (`16 KiB`) | Anti-DoS quota: maximum canonical `NOM` UTF-8 bytes owned by one External plugin in `vault_shared`. |
| `MAX_LOCAL_SETTINGS_FILE_BYTES` | `1_048_576` (`1 MiB`) | Maximum UTF-8 JSON byte size of one `device` or `vault_local` `settings.json` file. |
| `MAX_EXTERNAL_LOCAL_PLUGIN_BYTES` | `65_536` (`64 KiB`) | Anti-DoS quota: maximum serialized JSON UTF-8 bytes owned by one External plugin in `device` or `vault_local`. |
| `MAX_SETTINGS_SCOPES` | `128` | Maximum Top-Level scopes (Global + Plugin combined) inside one backing tier file. |
| `MAX_SETTINGS_KEYS_PER_SCOPE` | `128` | Maximum direct statements per block (in `vault_shared`) or direct keys per scope (in JSON). |
| `MAX_SYNCED_TOTAL_BLOCKS` | `1_024` | Maximum total Block nodes (Top-Level plus nested `list`/`record` sub-blocks) in `vault_shared`. |
| `MAX_SYNCED_NOM_DEPTH` | `7` | Maximum open-brace nesting depth in `vault_shared` (`2` scope body + `4` `Record` levels + `1` leaf `list` sub-block `<= 8` `NOM-VAL-002`). |
| `MAX_SYNCED_RECORD_DEPTH` | `4` | Maximum nested `SettingsValue::Record` levels inside a `vault_shared` scope block. |
| `MAX_LOCAL_JSON_DEPTH` | `12` | Maximum container nesting depth inside local `device` / `vault_local` `settings.json`. |
| `MAX_SETTINGS_STRING_BYTES` | `4_096` (`4 KiB`) | Maximum decoded UTF-8 byte length of any single scalar string value in any bucket. |
| `MAX_SETTINGS_LIST_ITEMS` | `64` | Maximum string items in a `SettingsValue::StringList` (`== MAX_ARGS_PER_STMT` `NOM-VAL-002`). |
| `MAX_SETTINGS_ARRAY_ITEMS` | `128` | Maximum items in a local-only `SettingsValue::Array` (`device` / `vault_local` JSON only). |
| `MAX_SYNCED_DELETED_RECORDS` | `256` | Maximum `block` tombstones accepted inside `deleted` of `vault_shared` `config.nom`. |
| `MAX_CONTEXT_MENUS_BYTES` | `131_072` (`128 KiB`) | Maximum serialized UTF-8 JSON bytes for `global:context-menus` (`16` profiles, `8` slices/ring, `128` nodes/profile, depth `4`). |

### 5.2 Secret Hygiene and Security Invariants (`STRAT-CONFIG-013`)

1. **Global Forbidden Secret Key Substrings:** Any top-level or nested `Record` key across ANY scope (`global:*` or `plugin:*`) or bucket (`device`, `vault_local`, `vault_shared`) whose ASCII-lowercased name contains any of the ten substrings below MUST be rejected unconditionally (`ConfigInvalidKey`):
   `api_key`, `apikey`, `authorization`, `bearer`, `credential`, `passwd`, `password`, `private_key`, `secret`, `token`.
   Secrets MUST reside exclusively in OS secure credential storage (`SyncCredentialProvider`, `context.secrets` under `STRAT-PLUGIN-027`) or process environment variables.
2. **Prototype-Pollution Rejection:** Keys equal to `__proto__`, `constructor`, or `prototype` MUST be rejected at every depth in both JSON and `.nom` codecs (`ConfigInvalidKey`).
3. **Sync-Boundary Privilege Isolation:** `<vault>/.stratomicon/config.nom` (`vault_shared`) MUST NEVER activate external plugins, approve WASM binaries or host permissions, modify `server.*`, alter `file-handling`/`link-handling`/`context-menus`, alter `logging.*` or `thumbnails.*`, configure `sync.webdav_*` transport URLs, or mutate `vaults`.
4. **Symlink and Encoding Defense:** All reads, writes, and deletes verify non-symlink files and parent directories before touching disk. All strings reject NUL, C0/DEL/C1 control characters, and Unicode BiDi overrides/isolates (`NOM-LEX-001`).
5. **Value-Free Diagnostic Logging:** Diagnostic logs recording settings mutations (`settings.changed`, `settings.reset_scope`) MUST log only `(scope, bucket, key_count, plugin_id?)` metadata and MUST NEVER log raw setting values.

### 5.3 Multi-Tier Resolution, Atomic Transactions, `expected_vault_epoch`, and Canonical Ordering (`STRAT-CONFIG-014`)

1. **Unified Core Operations (`CoreApi` / `SettingsService`):**
   - Host operations: `settings_snapshot()`, `settings_get(scope, key?, view)`, `settings_set(scope, key, value, opts)`, `settings_set_batch(scope, entries, opts)`, `settings_remove(scope, key, opts)`, `settings_reset_scope(scope, opts)`.
   - Plugin-mediated operations: `plugin_settings_get(plugin_id, scope, key?, view)`, `plugin_settings_set(...)`, `plugin_settings_set_batch(...)`, `plugin_settings_remove(...)`.
2. **Mandatory `expected_vault_epoch` Freshness Guard:**
   - Every vault-scoped mutation (`bucket == VaultLocal | VaultShared`) accepts `SettingsWriteOptions { bucket, expected_vault_epoch }`.
   - Frontend transports, `context.settings`, and WASM command commits attach the caller's observed `vault_epoch`. Whenever `expected_vault_epoch` is `Some(expected)` and `expected != current_vault_epoch`, `SettingsService` MUST abort atomically with `CoreError::StaleVaultEpoch` (`stale_vault_epoch`, HTTP `409 Conflict`) before mutating disk or memory so in-flight writes from Vault 1 can never leak into Vault 2 or sync to remote devices.
3. **Atomic Transaction Semantics:**
   - All single-key, batch, remove, and reset-scope operations build and validate a full candidate bucket image (ACL, epoch, key grammar, secret/prototype filter, domain validator, bucket allowlist, and per-scope/file quotas) in memory before serializing.
   - Disk writes use atomic sibling temp-file + `sync_all` + rename (`write_utf8_atomically`) with non-symlink target verification. In-memory state updates only after disk success; on any error, both memory and disk remain unchanged.
   - Empty `vault_local` `settings.json` files are deleted cleanly when their final entry is removed; `vault_shared` scope blocks remain present with empty bodies (`STRAT-CONFIG-005`).
   - Committed mutations execute post-commit hooks (`McpEnabledGate`, `LogStore` filter sync/clear, `PathExclusionSet` index/watcher refresh, `workspace_state.json` deletion when `app.restore_workspace_state` becomes `false`, and `app.ribbon_order` pruning on plugin disablement) and emit `CoreEvent::SettingsChanged { bucket, keys, scope }`.
4. **Canonical Ordering in `vault_shared`:**
   - Direct Entity Fields order `config_spec` then `tier`.
   - Existing Top-Level Scope Blocks keep their position on intra-block edits (`NOM-SYNC-005`); newly inserted blocks place Global domains before Plugin blocks (`::`), sorted by ascending unsigned ASCII byte order of `<scope_directive>`.
   - Inside every scope block and `record` sub-block, direct scalar fields appear first sorted by ascending ASCII byte order of `<field_name>`, followed by `list` and `record` sub-blocks sorted by ascending ASCII byte order of `(<directive>, <id>)`.

### 5.4 Phase 0 Synchronization, `SettingsBlockMerger`, and Desktop Watcher Reload (`STRAT-CONFIG-015`)

Synced vault settings (`<vault>/.stratomicon/config.nom`) reconcile across Linux, Windows, and Android through a dedicated **Phase 0** synchronization channel before regular vault content files:

1. **Phase 0 Ordering and Live Cycle Refresh:**
   - At the start of `SyncEngine::sync_once`, Phase 0 reconciles `.stratomicon/config.nom` via `SyncCoreAccess` (completely bypassing `MutationCoordinator`, `FileStore`, `SQLite` indexing, `HistoryStore`, `core.excluded_paths`, and entity move planning).
   - Once Phase 0 commits any pulled or merged `.stratomicon/config.nom`, `SettingsStore` reloads `vault_shared`, emits `CoreEvent::SettingsChanged` for every changed `(scope, keys)`, and updates the active sync cycle's `core.excluded_paths` and `sync.tombstone_retention_days` **immediately** before Phase 1 begins syncing regular vault files.
2. **Exact WebDAV Allowlist (Zero `.stratomicon/` Recursion):**
   - `SHARED_VAULT_CONFIG_REMOTE_PATH` (`".stratomicon/config.nom"`) is the sole allowed `.stratomicon/` remote path in `validate_remote_path` and `WebDavRemote`.
   - Phase 0 probes `.stratomicon/config.nom` directly via lightweight `head_object` (fetching bytes via `get_object` only when changed or absent from baseline and publishing via CAS `put_object` with `If-None-Match: *` / `If-Match: <etag>`). `WebDavRemote::list_objects` NEVER recurses into `.stratomicon/`, keeping `.stratomicon/index.sqlite3`, `.stratomicon/history/`, `.stratomicon/sync/`, and plugins strictly isolated.
3. **Deterministic 3-Way Key-Wise Block Merge (`SettingsBlockMerger`, `NOM-SYNC-017`):**
   - `NomSyncHandler` attaches `SettingsBlockMerger` during Phase 0 reconciliation for `entity.directive == "config"` whenever `local_block.directive == remote_block.directive`:
     - **Idempotence Fast-Path:** Returns `Fallback` immediately when `local_block.children == remote_block.children`.
     - **Unique-Key Eligibility:** Verifies recursively across `baseline_block?`, `local_block`, and `remote_block` that no scope or `record` block contains duplicate sibling keys; otherwise returns `Fallback`.
     - **Deterministic Winner `W`:** Selects `W in {Local, Remote}` using `NOM-SYNC-013` Step 4 (later `block.modified`, tie-breaking by greater canonical `NOM-SER-002` UTF-8 bytes of the Top-Level Block alone).
     - **Recursive 3-Way Child Merge:**
       - **Scalar Fields (`Bool`, `Int`, `FiniteFloat`, `String`):** 3-way merge per key against baseline `B` (unchanged side yields to edited side; concurrent differing edits resolve via `W`; one-sided add keeps added key; delete of unchanged key removes key; concurrent edit vs delete follows `W`).
       - **`list <key>` Sub-Blocks (`StringList`):** 3-way merge atomically as a unit (concurrent differing edits to the same list resolve via `W`).
       - **`record <key>` Sub-Blocks (`Record`):** Recurse 3-way per child key / entry ID when both sides hold a `record` sub-block for `<key>`, allowing concurrent offline additions of distinct bookmarks or graph presets to merge losslessly without conflict.
       - **Canonical Output & Bounds Guard:** Emits direct fields sorted by `<name>` followed by sub-blocks sorted by `(<directive>, <id>)`, verifying `MAX_SETTINGS_KEYS_PER_SCOPE` (`128`), `MAX_SYNCED_NOM_DEPTH` (`7`), and `MAX_SYNCED_TOTAL_BLOCKS` (`1_024`) before returning `Merged` (falling back safely to `NOM-SYNC-013` on bound violation).
4. **Inbound Security Stripping, OCC Deferral, and Rollback Protection:**
   - Every pulled or merged `vault_shared` byte payload passes through `StoredNomSettings::parse_bytes` and `strip_disallowed_scopes()` before atomic write to `<vault>/.stratomicon/config.nom`, rejecting forged headers/tiers and stripping any disallowed Global scopes.
   - Local disk updates verify live on-disk revision against the revision observed at Phase 0 start; concurrent local edits defer cleanly (`deferred_occ`) for the next sync cycle without losing local edits.
   - Phase 0 participates in Layer A/B/C rollback detection (`sync_generation`, prior-`ETag` ring, and monotonic `.nom` timestamps). If the local `<vault>/.stratomicon/config.nom` is corrupt or oversized on disk, Phase 0 logs `sync.shared_settings.local_corrupt` (`Warn`) and skips without deleting or uploading corrupt bytes.
5. **Desktop Hash-Verified `vault_watcher` Reload:**
   - On desktop Windows and Linux, `stratomicon-app`'s `vault_watcher` probes exact `<vault>/.stratomicon/config.nom` (ignoring all other `.stratomicon/*` files, temp files, and symlinks), suppresses hash-verified self-echoes from Stratomicon's own writes, and calls `CoreBridge::reload_vault_shared_settings` on external creation, modification, or deletion. Reloads apply security filtering, update live `core.excluded_paths` and `SQLite` indexing, and emit `CoreEvent::SettingsChanged` tagged `source: "file_watcher"`.

## Appendix A: Error Codes and Normative Rule ID Index

### A.1 Settings Error Codes (`STRAT-CONFIG-ERR-001`)

Layer 1 parsing/serialization failures in `vault_shared` map to [NOM Base Appendix A.1 (`NOM-ERR-001`)](nom-base-spec.md#a1-base-error-codes-nom-err-001) or the config error variants below (`crates/stratomicon-core/src/error.rs`):

| `CoreError` Variant | Wire Code | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- | :--- |
| `ConfigControlCharacter` | `config_control_character` | Unescaped control character in synced `.nom` settings string. | `STRAT-CONFIG-006`, `STRAT-CONFIG-013` |
| `ConfigFileTooLarge` | `config_file_too_large` | Backing file exceeds `MAX_SYNCED_SETTINGS_FILE_BYTES` (`256 KiB`) or `MAX_LOCAL_SETTINGS_FILE_BYTES` (`1 MiB`). | `STRAT-CONFIG-012` |
| `ConfigInvalidEscape` | `config_invalid_escape` | Unsupported escape sequence in synced `.nom` string. | `STRAT-CONFIG-004` |
| `ConfigInvalidKey` | `config_invalid_key` | Option/record key fails syntax, duplicates a sibling key, uses a prototype key (`__proto__`/`constructor`/`prototype`), or contains a forbidden secret substring. | `STRAT-CONFIG-006`, `STRAT-CONFIG-013` |
| `ConfigInvalidScope` | `config_invalid_scope` | Scope fails Global (`[a-z][a-z0-9-]{0,31}`) or Plugin (`<plugin_id>`) identifier rules or uses a reserved directive. | `STRAT-CONFIG-003`, `STRAT-CONFIG-005` |
| `ConfigInvalidValue` | `config_invalid_value` | Value fails type, `FiniteFloat`, domain constraint, bucket value rule (`Array` in `vault_shared`), JSON envelope, or `.nom` framing (`config_spec 1.0.0`, `tier vault_shared`). | `STRAT-CONFIG-003`, `STRAT-CONFIG-004`, `STRAT-CONFIG-006`, `STRAT-CONFIG-008` |
| `ConfigMaxOptionsExceeded` | `config_max_options_exceeded` | Scope exceeds `MAX_SETTINGS_KEYS_PER_SCOPE` (`128`) or WASM mutations exceed `64` per call. | `STRAT-CONFIG-010`, `STRAT-CONFIG-012` |
| `ConfigMaxScopesExceeded` | `config_max_scopes_exceeded` | Backing tier file exceeds `MAX_SETTINGS_SCOPES` (`128`). | `STRAT-CONFIG-012` |
| `ConfigScopeForbidden` | `config_scope_forbidden` | Cross-plugin access attempt, unauthorized Global domain read/write, raw write to privileged `plugins`/`vaults`, disallowed bucket for a Global domain/key, or MCP write attempt. | `STRAT-CONFIG-007`, `STRAT-CONFIG-010` |
| `ConfigUnexpectedToken` | `config_unexpected_token` | Unexpected token or unclosed block in synced `.nom` settings. | `STRAT-CONFIG-004` |
| `ConfigUnterminatedString` | `config_unterminated_string` | Unterminated quoted string in synced `.nom` settings. | `STRAT-CONFIG-004` |
| `ConfigValueTooLarge` | `config_value_too_large` | String (`> 4 KiB`), list (`> 64`), array (`> 128`), nesting depth, total blocks (`> 1_024`), tombstones (`> 256`), or per-scope byte quota (`16 KiB` External synced / `64 KiB` Core synced or External local) exceeded. | `STRAT-CONFIG-012` |
| `ContextMenusInvalidPayload` | `context_menus_invalid_payload` | `global:context-menus` schema, depth (`> 4`), angle, or UI text safety violation. | `STRAT-CONFIG-008` |
| `ContextMenusTooLarge` | `context_menus_too_large` | `global:context-menus` exceeds `128 KiB`, `16` profiles, `8` slices/ring, or `128` nodes/profile. | `STRAT-CONFIG-008`, `STRAT-CONFIG-012` |
| `InvalidFileHandlerSelection` | `invalid_file_handler_selection` | Invalid `file-handling` selection string or inactive/non-matching plugin target. | `STRAT-CONFIG-008` |
| `UnsupportedFileHandlerExtension` | `unsupported_file_handler_extension` | `file-handling` targeted `.nom`, an unknown extension, or an invalid extension key. | `STRAT-CONFIG-008` |
| `InvalidLinkHandlerSelection` | `invalid_link_handler_selection` | Invalid `link-handling` selection string or inactive/non-matching plugin target. | `STRAT-CONFIG-008` |
| `UnsupportedLinkHandlerTarget` | `unsupported_link_handler_target` | `link-handling` targeted any key outside `url` and `local_path`. | `STRAT-CONFIG-008` |
| `InvalidVaultPathSegment` | `invalid_vault_path_segment` | Settings file path failed traversal, NUL, or symlink/non-regular target containment checks. | `STRAT-CONFIG-003`, `STRAT-CONFIG-013` |
| `StaleVaultEpoch` | `stale_vault_epoch` | `expected_vault_epoch` did not match active `vault_epoch` on a vault-scoped write. | `STRAT-CONFIG-014` |
| `VaultNotOpen` | `vault_not_open` | Write or reset targeted `vault_local` or `vault_shared` while no vault is open. | `STRAT-CONFIG-009`, `STRAT-CONFIG-014` |
| `RevisionConflict` | `revision_conflict` | Concurrent local edit changed `<vault>/.stratomicon/config.nom` during Phase 0 sync commit. | `STRAT-CONFIG-015` |
| `Plugin(PermissionDenied)` | `plugin_permission_denied` | Active plugin lacks `settings:read` or `settings:write`. | `STRAT-CONFIG-010` |
| `Plugin(PluginDisabled)` / `Plugin(PluginNotFound)` | `plugin_disabled` / `plugin_not_found` | Inactive or unregistered plugin attempted a settings operation. | `STRAT-CONFIG-010` |
| `ServerError::VaultExclusionsLockedByApp` | `vault_exclusions_locked_by_app` | Embedded HTTP mutation attempted to modify `global:core.excluded_paths` or reset `global:core` (`409 Conflict`). | `STRAT-CONFIG-007` |
| `ServerError::VaultSwitchLockedByApp` | `vault_switch_locked_by_app` | Embedded HTTP mutation attempted to modify `global:server.allow_remote_vault_switch` or reset `global:server` (`409 Conflict`). | `STRAT-CONFIG-007` |

### A.2 Normative Rule ID Index (`STRAT-CONFIG-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `STRAT-CONFIG-001` | Normative Conventions, Dependencies, and Rule Identifiers | [Section 1.2](#12-normative-conventions-dependencies-and-rule-identifiers-strat-config-001) |
| `STRAT-CONFIG-002` | Conformance Roles | [Section 1.3](#13-conformance-roles-strat-config-002) |
| `STRAT-CONFIG-003` | 2x2 Ownership Model, Three Physical Buckets, and Effective Precedence | [Section 1.4](#14-2x2-ownership-model-three-physical-buckets-and-effective-precedence-strat-config-003) |
| `STRAT-CONFIG-004` | Synced Entity Framing and Singleton Identity | [Section 2.1](#21-synced-entity-framing-and-singleton-identity-strat-config-004) |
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

### B.1 Local Device Settings (`settings.json`, `tier: "device"`)

Stored at `<app_local_data_dir>/settings.json` (never synced):

```json
{
  "global": {
    "app": {
      "reduced_motion": "system",
      "window_frame": "custom",
      "window_header_mode": "pinned"
    },
    "file-handling": {
      "7z": "external",
      "pdf": "plugin:app-pdf"
    },
    "global": {
      "language": "en",
      "theme": "dark"
    },
    "logging": {
      "enabled": false,
      "include_plugins": true,
      "level": "info"
    },
    "plugins": {
      "allow_external": false,
      "wasm_enabled": true
    },
    "server": {
      "allow_remote_vault_switch": false,
      "auto_start": false,
      "bind_address": "127.0.0.1:3847",
      "mcp_enabled": true
    },
    "vaults": {
      "active_id": "8pQr2mK4nV",
      "entries": [
        {
          "id": "8pQr2mK4nV",
          "path": "/home/example-user/vaults/work"
        }
      ]
    }
  },
  "plugins": {
    "app-gallery": {
      "gallery_grid_size": "medium"
    },
    "app-log": {
      "confirm_clear": false,
      "timestamp_mode": "utc",
      "wrap_lines": false
    }
  },
  "schemaVersion": 1,
  "tier": "device",
  "updatedUtc": "2026-12-30T15:00:00Z"
}
```

### B.2 Local Per-Vault Settings (`settings.json`, `tier: "vault_local"`)

Stored at `<app_local_data_dir>/vaults/8pQr2mK4nV/settings.json` (never synced):

```json
{
  "global": {
    "app": {
      "restore_workspace_state": true,
      "vault_watch_enabled": true
    },
    "history": {
      "enabled": true,
      "max_age_days": 30,
      "max_entries_per_document": 50
    },
    "sync": {
      "webdav_base_path": "vault",
      "webdav_enabled": true,
      "webdav_sync_interval_seconds": 300,
      "webdav_sync_mode": "manual",
      "webdav_url": "https://cloud.example.com/remote.php/dav/files/example-user",
      "webdav_username": "example-user"
    }
  },
  "plugins": {},
  "schemaVersion": 1,
  "tier": "vault_local",
  "updatedUtc": "2026-12-30T15:00:00Z",
  "vaultId": "8pQr2mK4nV"
}
```

### B.3 Synced Vault Shared Settings (`<vault>/.stratomicon/config.nom`, `tier vault_shared`)

Stored at `<vault>/.stratomicon/config.nom` (synced in Phase 0 via `NOM Sync 1.0.0` + `SettingsBlockMerger`, conforming byte-for-byte to `NOM Base 1.0.0` Canonical Serialization `NOM-SER-002`):

```text
NOM 1.0.0

config VaultCfg01 2026-12-30T15:00:00Z {
    config_spec 1.0.0
    tier vault_shared

    core g-core 2026-12-30T15:00:00Z {
        list excluded_paths {
            values "Agents/" "AGENTS.md"
        }
    }

    editor g-editor 2026-12-30T15:00:00Z {
        auto_format true
        tab_width 2
        word_wrap false
    }

    sync g-sync 2026-12-30T15:00:00Z {
        tombstone_retention_days 45
    }

    app-docs::config p-app-docs 2026-12-30T15:00:00Z {
        record bookmarks {
            record b_8pQr2mK4nV {
                entity_id "8pQr2mK4nV"
                group "Architecture"
                label "Core architecture"
                order 0
            }
        }
    }

    app-gallery::config p-app-gallery 2026-12-30T15:00:00Z {
        import_folder "assets/images"
    }

    app-graph::config p-app-graph 2026-12-30T15:00:00Z {
        record presets {
            record pr_tasks {
                color_by "custom"
                name "Tasks focus"
                record groups {
                    record g1 {
                        color "slot-1"
                        kind "tag"
                        value "task"
                        visible true
                    }
                }
            }
        }
    }
}
```

## Appendix C: Pre-1.0 Clean-Cut Policy *(Informative)*

Per Stratomicon's pre-1.0 compatibility policy, `STRAT-CONFIG` (`config_spec 1.0.0`, JSON `schemaVersion: 1`) is a clean cut with zero legacy codecs, zero automatic file-format conversion shims, and zero `.bak` fallback files:

1. **Local Storage (`device` and `vault_local`):** All local preferences, vault registries, plugin trust policies, file/link handling rules, and radial context menu profiles persist strictly in bounded `settings.json` files (`schemaVersion: 1`). Corrupt or incompatible regular non-symlink local `settings.json` files are deleted and recreated cleanly as canonical empty files.
2. **Synced Storage (`vault_shared`):** Only `<vault>/.stratomicon/config.nom` (`NOM Base 1.0.0`, `config_spec 1.0.0`, `tier vault_shared`, fixed singleton `<entity_id>` `VaultCfg01`) participates in `WebDAV` Phase 0 synchronization. Incompatible or corrupt `<vault>/.stratomicon/config.nom` files fail closed read-only without automatic deletion until repaired or overwritten cleanly.
3. **Single Unified API Surface:** All transports (Tauri IPC, HTTP `/api/settings/*` and `/api/plugins/settings/*`, SSE `settings_changed`, MCP read-only `get_settings` and `stratomicon://settings`), JS plugins (`context.settings` and `plugin-bridge/1` `settings.*` RPC under `settings:read` / `settings:write`), and WASM ABI v2 guests (`"settings"` and `"settingsMutations"`) route exclusively through `SettingsService`.
