# Stratomicon Configuration Specification

**Version:** 0.16.0
**Status:** Active (Layer 2 Entity Specification on top of [NOM Base 1.0.0](nom-base-spec.md), [NOM Sync 1.0.0](nom-sync-spec.md), and [STRAT-RULESET](strat-ruleset-spec.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Entity Directive:** `config`

This specification defines the **Stratomicon Configuration (`STRAT-CONFIG`)** Layer 2 entity format, three-tier storage and precedence model (`device`, `vault_shared`, `vault_local`), Core module sections (including `global.theme` values `dark`, `light`, and `system`; per-vault `core.excluded_paths` vault exclusion rules; per-vault `local_only` `app.restore_workspace_state` and `app.vault_watch_enabled`; `device_only` `app.context_menu_mode`, `app.radial_marking_mode`, `app.radial_menu_trigger`, `app.reduced_motion`, `app.ribbon_order`, `app.window_frame`, `app.window_header_mode`, `app.window_hover_focus`, `link-handling`, and `thumbnails`), plugin configuration ownership (including optional explicit `vault_local` plugin config tier targeting subject to manifest `tier_policy`) and `STRAT-RULESET` schema integration, manifest-declared Core module writers (`config_modules`), least-privilege capability-gated plugin access control, resource bounds and anti-DoS quotas, secret hygiene, atomic sparse persistence, and a deterministic `NOM Sync 1.0.0` block-internal merge extension. This revision is purely additive over `STRAT-CONFIG 0.9.0`: on-disk files remain backward-compatible with `config_spec 0.8.0` and default omitted `core.excluded_paths` to empty, `editor.word_wrap` to `false`, `global.theme` to `dark`, `app.context_menu_mode` to `classic`, `app.radial_marking_mode` to `true`, `app.radial_menu_trigger` to `"ctrl+right-click"`, `app.reduced_motion` to `system`, `app.restore_workspace_state` to `true`, `app.ribbon_order` to empty, `app.vault_watch_enabled` to `true`, `app.window_header_mode` to `pinned`, and `app.window_hover_focus` to `false`.

Base lexical syntax, four-level structural framing, identifier generation, canonical addressing, base bounds, and canonical byte serialization are defined in [NOM Base 1.0.0](nom-base-spec.md). Synchronization revision rules and six-step reconciliation are defined in [NOM Sync 1.0.0](nom-sync-spec.md). Declarative schema compilation and read-only validation are defined in [STRAT-RULESET](strat-ruleset-spec.md). Plugin packaging, manifest delivery, OS keychain credential storage, WebDAV transport engine options beyond `NOM Sync` tombstone retention, and UI widget layouts are outside this specification and belong to companion specifications.

## Table of Contents

- [1. Scope, Conformance, and Tiered Configuration Model](#1-scope-conformance-and-tiered-configuration-model)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-CONFIG-001`)](#12-normative-conventions-dependencies-and-rule-identifiers-strat-config-001)
  - [1.3 Conformance Roles (`STRAT-CONFIG-002`)](#13-conformance-roles-strat-config-002)
  - [1.4 Three-Tier Configuration Model, Locations, and Precedence (`STRAT-CONFIG-003`)](#14-three-tier-configuration-model-locations-and-precedence-strat-config-003)
- [2. `config` Entity Format (`NOM Base 1.0.0`)](#2-config-entity-format-nom-base-100)
  - [2.1 Entity Framing and Direct Header Fields (`STRAT-CONFIG-004`)](#21-entity-framing-and-direct-header-fields-strat-config-004)
  - [2.2 Top-Level Scope Blocks: Core Modules and Plugin Sections (`STRAT-CONFIG-005`)](#22-top-level-scope-blocks-core-modules-and-plugin-sections-strat-config-005)
  - [2.3 Fields, Typed Lists, Nested Sub-Blocks, and Empty-Omission Rules (`STRAT-CONFIG-006`)](#23-fields-typed-lists-nested-sub-blocks-and-empty-omission-rules-strat-config-006)
- [3. Built-In Core Module Sections](#3-built-in-core-module-sections)
  - [3.1 Core Tier Policy Matrix and Platform Scope (`STRAT-CONFIG-007`)](#31-core-tier-policy-matrix-and-platform-scope-strat-config-007)
  - [3.2 Built-In Core Section Contracts (`STRAT-CONFIG-008`)](#32-built-in-core-section-contracts-strat-config-008)
- [4. Plugin Extensibility, Schemas, and Access Control](#4-plugin-extensibility-schemas-and-access-control)
  - [4.1 Plugin Scope Naming, Multi-Block Ownership, and Ruleset Integration (`STRAT-CONFIG-009`)](#41-plugin-scope-naming-multi-block-ownership-and-ruleset-integration-strat-config-009)
  - [4.2 Capability-Gated Plugin Access Control and Least-Privilege Read Policy (`STRAT-CONFIG-010`)](#42-capability-gated-plugin-access-control-and-least-privilege-read-policy-strat-config-010)
  - [4.3 Plugin Config Versioning, Graceful Degradation, and Orphan Cleanup (`STRAT-CONFIG-011`)](#43-plugin-config-versioning-graceful-degradation-and-orphan-cleanup-strat-config-011)
- [5. Bounds, Security, Resolution, Transactions, and Sync](#5-bounds-security-resolution-transactions-and-sync)
  - [5.1 Resource Bounds and Per-Plugin Anti-DoS Quotas (`STRAT-CONFIG-012`)](#51-resource-bounds-and-per-plugin-anti-dos-quotas-strat-config-012)
  - [5.2 Secret Hygiene and Security Invariants (`STRAT-CONFIG-013`)](#52-secret-hygiene-and-security-invariants-strat-config-013)
  - [5.3 Multi-Tier Resolution, Sparse Persistence, Atomic Transactions, and Canonical Ordering (`STRAT-CONFIG-014`)](#53-multi-tier-resolution-sparse-persistence-atomic-transactions-and-canonical-ordering-strat-config-014)
  - [5.4 NOM Sync Integration and Key-Wise Block Merge Extension (`STRAT-CONFIG-015`)](#54-nom-sync-integration-and-key-wise-block-merge-extension-strat-config-015)
- [Appendix A: Error Codes and Normative Rule ID Index](#appendix-a-error-codes-and-normative-rule-id-index)
  - [A.1 Config Error Codes (`STRAT-CONFIG-ERR-001`)](#a1-config-error-codes-strat-config-err-001)
  - [A.2 Normative Rule ID Index (`STRAT-CONFIG-TRACE-001`)](#a2-normative-rule-id-index-strat-config-trace-001)
- [Appendix B: Canonical Worked Examples *(Informative)*](#appendix-b-canonical-worked-examples-informative)
  - [B.1 Device Configuration (`tier device`)](#b1-device-configuration-tier-device)
  - [B.2 Vault Shared Configuration (`tier vault_shared`)](#b2-vault-shared-configuration-tier-vault_shared)
  - [B.3 Vault Local Override Configuration (`tier vault_local`)](#b3-vault-local-override-configuration-tier-vault_local)
  - [B.4 Core `config` Ruleset and External Plugin Config Ruleset (`STRAT-RULESET 0.5.0`)](#b4-core-config-ruleset-and-external-plugin-config-ruleset-strat-ruleset-050)
- [Appendix C: Compatibility and Migration Notes *(Informative)*](#appendix-c-compatibility-and-migration-notes-informative)
  - [C.1 Backward Compatibility and Migration From `STRAT-CONFIG 0.9.0` to `0.10.0`](#c1-backward-compatibility-and-migration-from-strat-config-090-to-0100)
  - [C.2 Migration Mapping From Pre-1.0 `config.nom`](#c2-migration-mapping-from-pre-10-confignom)

## 1. Scope, Conformance, and Tiered Configuration Model

`STRAT-CONFIG` specifies how Stratomicon stores, validates, resolves, mediates, and synchronizes application, vault, and plugin configuration using standard `NOM 1.0.0` files rather than a bespoke syntax.

> [!NOTE]
> **Implementation Scope and Ongoing Roadmap:** `stratomicon-core` implements the `device` and `vault_local` tiers (including `global.theme = system`, per-vault `core.excluded_paths` with `device` default and standalone `vault_shared` support, `device_only` `app.context_menu_mode`, `device_only` `app.radial_marking_mode`, `device_only` `app.radial_menu_trigger`, `device_only` `app.reduced_motion`, `device_only` `app.ribbon_order` with atomic disable pruning, per-vault `app.restore_workspace_state`, per-vault `app.vault_watch_enabled`, `app.window_header_mode`, `device_only` `app.window_hover_focus`, `device_only` `link-handling`, `history.*`, `sync.webdav_*`, `vault_local` `plugins` policy overrides, and optional explicit `tier: "device" | "vault_local"` targeting on `plugin_get_config` / `plugin_set_config_option` / `plugin_remove_config_option`), Core module option and raw-save validation (`core.excluded_paths`, `editor.tab_width`, `global.language`, `global.theme`, `app.context_menu_mode`, `app.radial_marking_mode`, `app.radial_menu_trigger`, `app.reduced_motion`, `app.ribbon_order`, `app.vault_watch_enabled`, `app.window_hover_focus`, loopback `server.bind_address` port `1..=65535`, `file-handling` numeric-leading extensions and removals, `link-handling` `url`/`local_path` targets, hash-pinned `plugin <id>` invariants), manifest-declared Core `config_modules` write authorization (`app-docs` -> `editor` and `history`, `app-log` -> `logging`, `app-sync` -> `sync`), and primary `<plugin_id>::config` reads/writes (including per-vault `vault_local` plugin slices such as `app-docs` bookmarks). Full multi-device `vault_shared` editing, multi-section `<plugin_id>::<section>` sub-block APIs, `STRAT-RULESET` write validation on config blocks, fine-grained Appendix A.1 error variant splits, and key-wise `STRAT-CONFIG-015` merge remain forward-compatible roadmap extensions.

### 1.1 Design Principles

1. **First-Class `NOM Base 1.0.0` Citizens:** Every configuration file is a strictly conformant `NOM 1.0.0` file (`NOM 1.0.0` header, single `config` Entity with Base62 `<entity_id>` and UTC `<modified_utc>`, Top-Level Scope Blocks with standard `NOM Base` `<block_id>` and `<modified_utc>`, direct Fields, Nested Sub-Blocks, and optional trailing `deleted` tombstones). One lexer, parser, serializer, and sync engine serves documents, rulesets, and configuration alike.
2. **Namespace-Partitioned Directives:** Core module blocks use unprefixed directives (`[a-z][a-z0-9-]{0,31}`, zero `::` or `_`), while every plugin config block (Core or External) uses `<plugin_id>::<section>` (primary `<plugin_id>::config`). Because `<plugin_id>` forbids `_` and `:` (`STRAT-RULESET-010`), Core modules and plugins can never collide, and every scope maps directly to a `STRAT-RULESET` `block_rule` targeting `applies_to config`.
3. **Security-Isolated Three-Tier Cascade:** Local device preferences and security trust decisions (`device` and `vault_local`) are strictly isolated from sync-eligible vault settings (`vault_shared`). A synced file can never escalate plugin trust, WASM approval, server exposure, OS file handlers, or local filesystem paths.
4. **Dual-Mode Plugin Extensibility:** Plugins MAY ship a `STRAT-RULESET 0.5.0` `block_rule` for automatic write-time validation, typed defaults, generic Settings UI fallback, and MCP schema discovery, OR persist schemaless settings directly inside `<plugin_id>::config` with graceful degradation when disabled or uninstalled.
5. **Sparse Override Persistence and Read-Only Load Neutrality:** Loading configuration never mutates files on disk or injects defaults (`NOM-MODEL-001`). Effective values resolve dynamically from explicit overrides over schema and built-in defaults.
6. **Least-Privilege Mediation and Zero Secrets:** Plugins never touch config files directly on disk. External plugins read only their own config plus an explicit safe public host slice (`global`, `editor`) and write only to their own bounded byte quota. Secrets are strictly forbidden in all configuration tiers.

### 1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-CONFIG-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

This specification depends normatively on:

- **[NOM Base 1.0.0](nom-base-spec.md):** `NOM-COMPAT-001`, `NOM-MODEL-001` to `NOM-MODEL-003`, `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-GRAM-002`, `NOM-ID-001`, `NOM-ID-002`, `NOM-ADDR-001`, `NOM-TYPE-001`, `NOM-VAL-001`, `NOM-VAL-002`, `NOM-SER-001`, `NOM-SER-002`, `NOM-EXT-001`, and `NOM-ERR-001`.
- **[NOM Sync 1.0.0](nom-sync-spec.md):** `NOM-SYNC-003` to `NOM-SYNC-008`, `NOM-SYNC-013`, `NOM-SYNC-015`, and `NOM-SYNC-017` (for revision isolation, tombstone recording on `vault_shared`, and the optional key-wise block-internal merge extension).
- **[STRAT-RULESET 0.5.0](strat-ruleset-spec.md):** `STRAT-RULESET-003`, `STRAT-RULESET-005`, `STRAT-RULESET-008` to `STRAT-RULESET-010`, and `STRAT-RULESET-013` to `STRAT-RULESET-016` (for primitive value types, namespace syntax, compiled schema validation, and read-only default introspection).

Cohesive normative rules carry chapter-independent identifiers of the form `STRAT-CONFIG-*`, indexed in [Appendix A.2](#a2-normative-rule-id-index-strat-config-trace-001). Moving or renumbering sections MUST NOT alter locked Rule IDs, and Rule IDs MUST NOT be reassigned to unrelated semantics.

### 1.3 Conformance Roles (`STRAT-CONFIG-002`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role without weakening mandatory checks, error codes, security filters, or bounds:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Config Reader** | Decode a single `config` `NOM 1.0.0` file, verify `config_spec`, `tier`, scope framing, and `STRAT-CONFIG-012` bounds in a read-only pass without mutating storage. | `NOM Base` **Base Reader** (`NOM-CONF-001`); Sections 1.2 to 1.4, 2, 5.1, 5.2; Appendix A.1 |
| **Config Resolver** | Combine `device`, `vault_shared` (security-filtered), and `vault_local` layers with CLI flags, environment variables, and schema/built-in defaults into an immutable `EffectiveConfig` with non-blocking Layer 2 diagnostics. | **Config Reader**; `STRAT-RULESET` **Schema Validator** (`STRAT-RULESET-002`); Sections 1.4, 3, 4.1, 4.3, 5.3; Appendix A.1 |
| **Config Writer** | Execute atomic single-field, sub-block, whole-block, reset, and host raw-save transactions with schema validation, per-plugin quotas, `NOM Sync` revision updates, and canonical serialization. | **Config Reader**; `NOM Base` **Canonical Serializer** (`NOM-CONF-001`); `NOM Sync` **Sync-Aware Writer** (`NOM-SYNC-002`); Sections 2, 3, 4.1, 4.3, 5.1 to 5.3; Appendix A.1 |
| **Plugin Config Mediator** | Enforce `config:read` and `config:write` manifest permissions, least-privilege read filtering, write scope isolation, and WASM snapshot/mutation mediation. | **Config Resolver**; **Config Writer**; Sections 4, 5.1, 5.2; Appendix A.1 |
| **Config Block Merge Extension *(Optional)*** | Provide the deterministic, commutative, clock-free key-wise `NOM-SYNC-017` block-internal merge rule for `vault_shared` config blocks during `NOM Sync` Step 4. | `NOM Sync` **Layer 2 Merge Extension** (`NOM-SYNC-002`); Section 5.4 |

### 1.4 Three-Tier Configuration Model, Locations, and Precedence (`STRAT-CONFIG-003`)

Stratomicon partitions persisted configuration into three distinct tiers sharing one identical `NOM 1.0.0` `config` entity format:

| Tier (`tier` Field) | Canonical Storage Path | Sync Participation | Purpose and Security Boundary |
| :--- | :--- | :--- | :--- |
| **`device`** | Desktop/Mobile app: `<app_local_data_dir>/config.nom` (override via `--config <PATH>` or `STRATOMICON_CONFIG_PATH`). Standalone server: explicit `--config <PATH>` or `STRATOMICON_CONFIG_PATH`. | **Never synced** | Device-wide app layout, vault registry, OS file handlers, embedded server, diagnostic logging, global WASM kill-switch, default plugin trust policy, and device defaults for portable settings. |
| **`vault_shared`** | `<vault>/.stratomicon/config.nom` *(Optional file)* | **Sync-eligible** (`NOM Sync 1.0.0`) | Portable, non-secret, non-privilege vault settings shared across devices (for example vault-specific `editor` conventions, `sync.tombstone_retention_days`, and portable plugin domain settings). |
| **`vault_local`** | `<app_local_data_dir>/vaults/<vault_id>/config.nom` *(Optional file; active only when a vault is open)* | **Never synced** | Device-specific per-vault overrides (for example per-vault `plugins.allow_external`, per-vault hash-pinned external WASM approvals, per-vault plugin enable/disable overrides, local WebDAV sync endpoint settings, and device-local overrides of portable vault settings). |

#### Effective Precedence Order

When resolving the effective value of any configuration key, a conforming **Config Resolver** MUST apply this strict precedence chain from highest to lowest:

```text
CLI flags  >  Environment variables  >  vault_local  >  vault_shared (tier-filtered)  >  device  >  Schema / Built-in defaults
```

1. **Process-Only Overrides:** CLI flags and environment variables apply in memory for the current process only and MUST NOT be written back to any `config.nom` file automatically.
2. **Optional Vault Tiers:** Both `vault_shared` and `vault_local` are optional. When no vault is open, or when either file is absent on disk, resolution omits that tier without creating empty files.
3. **Standalone Headless Server Fallback:** When a standalone headless server launches without `--config` and without `STRATOMICON_CONFIG_PATH`, opening `<vault>` MAY load `<vault>/.stratomicon/config.nom` strictly as `tier vault_shared` (applying full `vault_shared` security filtering so synced vault files can never configure `server`, `logging`, `vaults`, `file-handling`, or `plugins` trust policy). Host-level server or plugin policy in standalone mode MUST come from CLI flags, environment variables, or an explicit `tier device` file supplied via `--config` / `STRATOMICON_CONFIG_PATH`.
4. **Tier Verification Gate:** Every loaded config file MUST declare a `tier` direct Entity Field matching the expected slot being loaded. Loading a file whose `tier` mismatches the slot (for example copying a `tier device` file into `<vault>/.stratomicon/config.nom`, or pointing `--config` at a `tier vault_shared` file) MUST fail with `ConfigTierMismatch` without applying its contents.
5. **Path Security:** All configured filesystem paths MUST reject empty strings, null bytes (`\0`), and parent-directory traversal (`..`) segments (`InvalidConfigPath`).

## 2. `config` Entity Format (`NOM Base 1.0.0`)

Every configuration file across all three tiers is a valid `NOM 1.0.0` file whose root Entity directive is `config`.

### 2.1 Entity Framing and Direct Header Fields (`STRAT-CONFIG-004`)

A conforming `config` `FileNode` MUST satisfy all `NOM Base 1.0.0` rules plus the following entity framing constraints:

1. **Base Version Header (`NOM-COMPAT-001`):** Statement 1 MUST be exact `NOM 1.0.0`.
2. **Root Entity Header:** `file_node.entity.directive` MUST equal `"config"`. Any other root directive MUST fail with `InvalidConfigEntity`. `<entity_id>` MUST be a valid 10-char Base62 identifier (`NOM-ID-001`), preserved immutably across saves and sync (`NOM-SYNC-003`). `<modified_utc>` MUST be a valid UTC timestamp (`NOM-TYPE-001`). Neither the root `config` entity nor any Top-Level Scope Block MAY declare `NOM Base 1.0.0` header attributes (`ConfigInvalidValue`).
3. **Optional `deleted` Tombstones:** A **Config Reader** MUST accept and preserve any Layer-1-valid trailing `deleted { ... }` block (`NOM-MODEL-001`, `NOM-SYNC-008`). `vault_shared` writers maintain `deleted` tombstones per `NOM-SYNC-007` and `NOM-SYNC-008`; `device` and `vault_local` writers MAY omit `deleted` since local-only files never participate in remote reconciliation.
4. **Direct Entity Fields (`depth == 1`):** All direct Entity Fields precede Top-Level Blocks (`NOM-GRAM-001`). Duplicate known direct Entity Fields MUST fail with `DuplicateConfigField`:

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `config_spec` | `1..=1` (Required) | 1 `BareWord` | MUST equal exact `"0.8.0"`. Missing or any other value/token form MUST fail with `UnsupportedConfigSpec`. |
| `tier` | `1..=1` (Required) | 1 `BareWord` | MUST equal exact `device`, `vault_shared`, or `vault_local`. Missing or invalid value/token form MUST fail with `InvalidConfigTier`. |
| `vault_id` | `0..=1` (Optional) | 1 `BareWord` (`entity_id`) | Stable 10-character Base62 vault identifier matching `[0-9A-Za-z]{10}` (for example `8pQr2mK4nV`, `NOM-ID-001`). Permitted ONLY when `tier == vault_local`; presence on `device` or `vault_shared`, or mismatch against the target vault when loading `vault_local`, MUST fail with `InvalidConfigField`. |

5. **Forward Compatibility for Direct Entity Fields:** Unrecognized direct Entity Fields at `depth == 1` MUST be preserved losslessly by Base Readers and Config Readers (`NOM-EXT-001`) and emit an `UnknownField` (`Warning`) when validated against the Core `config` ruleset.

### 2.2 Top-Level Scope Blocks: Core Modules and Plugin Sections (`STRAT-CONFIG-005`)

Every configuration option MUST reside inside a Top-Level Scope Block (`depth == 1` header, `depth == 2` body) inside `config`:

```text
<scope_directive> <block_id> <modified_utc> {
    ...
}
```

Unscoped options at `depth == 1` are never resolved as configuration keys. Every Top-Level Block MUST satisfy all five invariants:

1. **Standard `NOM Base` Block Identifier (`<block_id>`):**
   - `<block_id>` is any valid `NOM Base 1.0.0` safe-ASCII identifier (`[0-9A-Za-z_-]{1,64}`, unique among live sibling Top-Level Blocks and disjoint from `deleted` per `NOM-ID-002`).
   - When a **Config Writer** creates a new Top-Level Scope Block, it MUST generate a fresh random `6`-character Base62 `<block_id>` using a cryptographically secure random number generator, avoiding collisions with existing live sibling `<block_id>`s and active `deleted` tombstones (obeying `NOM-ID-001` and `NOM-SYNC-008` active tombstone protection without reusing tombstoned IDs).
   - Existing `<block_id>` values MUST be preserved verbatim across edits, reloads, and sync (`NOM-ID-001`). Hand-authored config files MAY use any valid `[0-9A-Za-z_-]{1,64}` `<block_id>`.
2. **Disjoint Directive Namespace Partition:**
   Every Top-Level Block is identified by its `<scope_directive>`, which MUST be `1..=64` lowercase ASCII bytes (`InvalidConfigScope` otherwise) and falls into one of exactly two mutually exclusive ownership classes determined solely by presence of `::` (underscores `_` are forbidden in both classes):
   - **Core Module Scope (Zero `::` or `_`):** Matches `[a-z][a-z0-9-]{0,31}` (`1..=32` lowercase ASCII bytes; digits and hyphens `-` allowed; underscores `_` and colons `:` forbidden). Examples: `app`, `global`, `core`, `editor`, `file-handling`, `history`, `link-handling`, `logging`, `plugins`, `server`, `sync`, `vaults`.
   - **Plugin Scope (Contains `::`):** Matches `<plugin_id>::<section>` where:
     - `<plugin_id>` (prefix before `::`) matches `[a-z][a-z0-9-]{0,31}` (`1..=32` bytes, zero `_` or `:`) and MUST NOT equal `"core"` (`InvalidConfigScope`);
     - `<section>` (suffix after `::`) matches `[a-z][a-z0-9-]{0,29}` (`1..=30` bytes, zero `_` or `:`; total `<scope_directive>` length `<= 64` bytes).
     - The canonical primary section for every plugin is `<plugin_id>::config` (for example `app-pdf::config`, `app-docs::config`, `sample::config`).
3. **Singleton Scope Uniqueness:**
   - Each `<scope_directive>` SHOULD appear at most once per config file.
   - Host raw saves (`save_raw_config`) MUST reject duplicate Top-Level Blocks sharing the same `<scope_directive>` with `DuplicateConfigScope`.
   - Read-only resolution (`Config Resolver`) MUST tolerate duplicate `<scope_directive>` blocks (which can arise when two offline devices independently create the same new scope in `vault_shared` with different random `<block_id>`s and reconcile via `NOM Sync`), emitting `DuplicateConfigScope` (`Warning`) and consolidating deterministically per `STRAT-CONFIG-014`.
4. **Mandatory Header Timestamp (`NOM-MODEL-002`):** Each Top-Level Scope Block carries its own `<modified_utc>` maintained strictly per `NOM-SYNC-005` so editing options inside one scope advances ONLY that scope's timestamp.
5. **Reserved Directives:** No Top-Level Scope Block MAY use `"NOM"`, `"deleted"`, `"ruleset"`, or `"config"` (`InvalidConfigScope`).

### 2.3 Fields, Typed Lists, Nested Sub-Blocks, and Empty-Omission Rules (`STRAT-CONFIG-006`)

Inside any Top-Level Scope Block (`depth == 2`) or Nested Sub-Block (`depth` `3..=6`), configuration data uses standard `NOM Base 1.0.0` statements directly without wrapper `option` or `option_list` keywords:

1. **Option Keys (`<field_name>`):** Every direct Field represents a configuration option keyed by `<field_name>` matching lowercase `[a-z][a-z0-9_-]{0,63}` (`InvalidConfigKey` on write; non-conforming keys in hand-edited files emit Layer 2 diagnostics or `InvalidConfigKey` when addressed).
2. **Primitive Value Types:** All typed scalar and list values follow the token-form-aware primitive type system defined in [`STRAT-RULESET-008`](strat-ruleset-spec.md#31-token-form-aware-primitive-type-system-strat-ruleset-008):
   - `bool` (`BareWord`: `true` | `false`)
   - `int` (`BareWord`: signed 64-bit decimal integer, no leading zeros or `+`)
   - `float` (`BareWord`: finite IEEE-754 `f64`, rejecting `NaN`/`inf`)
   - `string` (`QuotedString`: valid UTF-8 string, subject to `MAX_CONFIG_STRING_BYTES`)
   - `ident` (`BareWord`: valid `<directive_name>`, `1..=64` ASCII bytes)
   - `enum` (`BareWord`: case-sensitive member of declared `values`)
   - `utc_timestamp` (`BareWord`: `YYYY-MM-DDTHH:MM:SSZ`)
   - `date` (`BareWord`: `YYYY-MM-DD`)
   - `semver` (`BareWord`: strict SemVer 2.0.0)
   - `entity_id` (`BareWord`: 10-char Base62)
   - `node_address` (`BareWord`: `<entity_id>[:<block_id>]*`)
   - `url` (`QuotedString`: `http://` or `https://` without userinfo `@`, `<= 2_048` bytes)
   - `any_scalar` (`BareWord` or `QuotedString`, for schemaless plugin entries)
3. **Typed Lists and Empty-Omission Rule (`NOM-GRAM-001`):**
   - Multi-element lists are encoded as multi-argument Field statements (`1..=64` arguments per `MAX_CONFIG_LIST_ITEMS`, for example `recent_tags "core" "guide"`).
   - Because `NOM Base 1.0.0` forbids zero-argument Field statements (`MissingDirectiveArgument`), an empty list (`0` elements) MUST be represented by **omitting the Field**. Setting a list option to empty via a write API removes the Field from the target tier file.
   - Where cross-tier explicit disablement or override to a negative/empty state is required (such as per-vault plugin enablement or file-handler overrides), schemas MUST model per-item state with explicit Nested Sub-Blocks carrying boolean/enum fields (for example `plugin app-pdf { enabled true }` or `handler zip { action none }`) rather than relying on empty list omission.
4. **Structured Nested Sub-Blocks (`depth` `3..=6`):**
   - Scope blocks MAY contain Nested Sub-Blocks `<sub_directive> <sub_block_id> { ... }` (without base timestamps, per `NOM-MODEL-002`) up to `MAX_CONFIG_DEPTH` (`6`).
   - `<sub_directive>` MUST match lowercase `[a-z][a-z0-9_-]{0,63}`; `<sub_block_id>` follows `NOM-ID-001` (`[0-9A-Za-z_-]{1,64}`, permitting leading digits such as file extensions `7z` or `3gp`) and is automatically unique among direct sibling sub-blocks (`NOM-ID-002`).
5. **Single-Key Uniqueness Default:** Within any Core module block (and any plugin block unless its active `STRAT-RULESET` `block_rule` explicitly declares `cardinality` with `max > 1` on a named repeatable field), sibling direct Fields SHOULD have unique `<field_name>`s so key-wise merge (`STRAT-CONFIG-015`) and key-based `CoreApi` option queries remain unambiguous.

## 3. Built-In Core Module Sections

### 3.1 Core Tier Policy Matrix and Platform Scope (`STRAT-CONFIG-007`)

Every Core module scope (and, where specified, individual security-critical fields) carries an immutable **Tier Policy** enforced strictly by the **Config Resolver** and **Config Writer**:

- **`device_only`:** Permitted ONLY in `tier device`. Attempting to write to `vault_shared` or `vault_local` MUST fail with `ConfigTierForbidden`. If encountered while loading `vault_shared` or `vault_local` (for example from a remote sync or manual edit), the Config Resolver MUST ignore the disallowed block/field completely and emit a `DisallowedConfigTier` (`Warning`) diagnostic without applying its value.
- **`local_only`:** Permitted in `tier device` and `tier vault_local`, and strictly forbidden in `tier vault_shared` (`ConfigTierForbidden` on write; ignored with `DisallowedConfigTier` diagnostic on `vault_shared` load).
- **`portable`:** Permitted across all three tiers (`device` < `vault_shared` < `vault_local`).

| Core Scope Directive | Tier Policy | Authorized Core Plugin Writer *(With `config:write`)* | External Plugin `config:read` | Platform Scope |
| :--- | :--- | :--- | :--- | :--- |
| `app` | `device_only` (`context_menu_mode`, `radial_marking_mode`, `radial_menu_trigger`, `reduced_motion`, `ribbon_order`, `window_frame`, `window_header_mode`, `window_hover_focus`); `local_only` (`restore_workspace_state`, `vault_watch_enabled`) | None (host Shell only) | Forbidden | Windows, Linux, Android (`context_menu_mode`, `radial_marking_mode`, `radial_menu_trigger`, `reduced_motion`, and `ribbon_order` apply across all platforms; desktop chrome, header, hover-focus, and `vault_watch_enabled` options ignored on Android) |
| `global` | `portable` | None (host Shell only) | **Allowed (public)** | All platforms |
| `core` | `portable` | None (host Core only) | Forbidden | All platforms |
| `editor` | `portable` | `app-docs` (via `config_modules`) | **Allowed (public)** | All platforms |
| `file-handling` | `device_only` | None (host Shell/Core only) | Forbidden | Windows, Linux, Android |
| `link-handling` | `device_only` | None (host Shell/Core only) | Forbidden | Windows, Linux, Android |
| `history` | `local_only` | `app-docs` (via `config_modules`) | Forbidden | All platforms |
| `logging` | `device_only` | `app-log` (via `config_modules`) | Forbidden | All platforms |
| `plugins` | `local_only` *(except `wasm_enabled`: `device_only`)* | None (host Shell/Core only) | Forbidden | All platforms |
| `server` | `device_only` | None (host Shell/Core only) | Forbidden | Desktop (Windows, Linux) and Standalone CLI; unavailable on Android |
| `sync` | `portable` for `tombstone_retention_days`; `local_only` for `webdav_*` transport fields | `app-sync` (via `config_modules` / `sync:manage`) | Forbidden | All platforms |
| `thumbnails` | `device_only` | None (host Shell/Core only) | Forbidden | Windows, Linux, Android |
| `vaults` | `device_only` | None (host Core only) | Forbidden | All platforms |

### 3.2 Built-In Core Section Contracts (`STRAT-CONFIG-008`)

Every built-in Core module section below defines its canonical fields, types, constraints, defaults, and runtime semantics. Future Core modules MAY add new unprefixed directives matching `[a-z][a-z0-9-]{0,31}` without breaking existing config files.

#### 1. `app` (`device_only`, with `local_only` `restore_workspace_state` and `vault_watch_enabled`)

- `context_menu_mode` (`enum`: `classic` | `radial_default` | `radial_trigger`, default `classic`, **`device_only`**): Selects the App Shell context menu presentation and activation policy on this device (`classic` renders standard cascading menus; `radial_default` replaces normal right-click with the Kando-style radial pie menu while preserving `Shift+Right-Click` as a classic list fallback; `radial_trigger` keeps normal right-click classic and activates the custom radial pie menu via `app.radial_menu_trigger`). Serialized as a canonical `BareWord` token (`context_menu_mode radial_default`). Permitted ONLY in `tier device`; attempts to write `app.context_menu_mode` in `vault_local` or `vault_shared` MUST fail with `ConfigTierForbidden`.
- `radial_marking_mode` (`bool`, default `true`, **`device_only`**): Enables Kando-style Marking Mode gesture strokes on the radial pie menu (holding the pointer button and dragging through wedges and nested submenus via zig-zag turns or short dwell before releasing to execute; quick clicks inside the center deadzone remain in point-and-click mode). Permitted ONLY in `tier device`.
- `radial_menu_trigger` (`string`, `length 2 32`, default `"ctrl+right-click"`, **`device_only`**): Configures the input shortcut that activates the custom radial pie menu when `app.context_menu_mode == "radial_trigger"`. Accepts lowercase pointer triggers (`ctrl+right-click`, `alt+right-click`, `shift+right-click`, `middle-click`) or lowercase keyboard chords (`f1..f12` with optional unique `ctrl`/`alt`/`shift`, or `space`/`tab`/`[a-z0-9]` requiring `ctrl` or `alt` plus optional `shift`, for example `"alt+space"` or `"ctrl+shift+k"`). Invalid, uppercase, or lone `shift+<key>` trigger tokens fail validation (`ConfigValidationFailed`). Permitted ONLY in `tier device`.
- `reduced_motion` (`enum`: `system` | `reduce` | `no-preference`, default `system`, **`device_only`**): Controls App Shell and UI Kit animation and transition behavior on this device (`system` follows the operating system `prefers-reduced-motion` preference, `reduce` forces reduced motion, and `no-preference` enables standard motion transitions regardless of operating system preference). Serialized as a canonical `BareWord` token (`reduced_motion system`). Permitted ONLY in `tier device`; attempts to write `app.reduced_motion` in `vault_local` or `vault_shared` MUST fail with `ConfigTierForbidden`. Applies across Windows, Linux, and Android.
- `restore_workspace_state` (`bool`, default `true`, **`local_only`**): Controls whether the App Shell and active UI plugins persist and restore per-vault workspace session state (workspaces `1..9`, flat BSP split trees, open tile windows, focus/MRU state, layout mode, per-window drawer state, and plugin-owned state slices such as per-window active views, history, scroll offsets, collapsed folders, and filters) inside disposable `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json`. Stored per vault in `tier vault_local` (`<app_local_data_dir>/vaults/<vault_id>/config.nom`, never synced to `vault_shared`, defaulting to `true` when absent). Setting `app.restore_workspace_state` to `false` MUST immediately delete the active vault's `workspace_state.json` file on disk; re-enabling it resumes saving live session state. Reopening the last active vault on startup remains governed independently by `vaults.active_id` in `tier device` `config.nom` even when `app.restore_workspace_state` is `false`. Desktop OS window position, size, and startup state (`normal`, `maximized`, `minimized`) are never stored in `config.nom`; on desktop (Windows and Linux) they persist separately in disposable device-local `<app_local_data_dir>/window_state.json` ([UI Framework 0.2.0](strat-ui-framework-spec.md)).
- `ribbon_order` (Optional list of `1..=64` unique `QuotedString` entries, default empty / omitted, **`device_only`**): Stores the user's drag-and-drop Ribbon icon order on this device independent of `app.restore_workspace_state` and vault switches. Each entry MUST match `<kind>:<plugin_id>:<item_id>` (`<= 192` UTF-8 bytes total, zero ASCII/C1/BOM/BiDi control characters) where `<kind>` is `window` or `action`, `<plugin_id>` is a valid non-`"core"` plugin namespace matching `[a-z][a-z0-9-]{0,31}`, and `<item_id>` is a non-empty trimmed identifier (`<= 128` UTF-8 bytes). Duplicate entries and non-string scalars fail validation (`ConfigValidationFailed`). Single-entry values serialize as one `QuotedString` argument and normalize to a 1-element `StringList` in resolved snapshots; setting the list to empty removes the field (`NOM-GRAM-001`). Permitted ONLY in `tier device`; writing `app.ribbon_order` to `vault_local` or `vault_shared` MUST fail with `ConfigTierForbidden`. Whenever a plugin is disabled directly (`set_plugin_enabled(id, false)`), cascade-disabled via `DisabledByDependency`, or deactivated by tightening `plugins.allow_external`, `plugins.wasm_enabled`, or external WASM approval, the Config Writer MUST atomically remove all `app.ribbon_order` entries owned by those disabled plugins in the same `device` `config.nom` transaction (and emit `ConfigChanged` for `app.ribbon_order` when modified); switching or closing vaults unloads external plugins without disabling them and preserves their saved entries. Applies across Windows, Linux, and Android.
- `vault_watch_enabled` (`bool`, default `true`, **`local_only`**): Controls whether desktop `stratomicon-app` (Windows and Linux) runs the automatic live vault filesystem watcher over the active vault root to reconcile external disk edits, moves, deletions, and Git operations into `SQLite` and reactive `CoreEvent`s. Stored per vault in `tier vault_local` (`<app_local_data_dir>/vaults/<vault_id>/config.nom`) when a vault is attached, falling back to `tier device` as the device-wide default when no vault is open. Strictly forbidden in `tier vault_shared` (`ConfigTierForbidden`). Ignored on Android and standalone HTTP mode (`PlatformCapabilities.vaultWatcherSupported == false`), where the Settings toggle stays hidden. Re-enabling from `false` to `true` on an open desktop vault immediately attaches the OS watcher and runs a catch-up vault rescan.
- `window_frame` (`enum`: `custom` | `native`, default `custom`, **`device_only`**): Selects desktop OS window chrome mode (`custom` for frameless Top Bar with OS drag and pinned controls, or `native` for OS decorations; ignored on Android and browser debug mode).
- `window_header_mode` (`enum`: `auto` | `pinned`, default `pinned`, **`device_only`**): Selects desktop per-window header visibility inside tiled workspaces (`pinned` for always-visible `31px` headers, or `auto` for Hyprland-style border-only resting windows with a `14px` top hover sensor revealing the `31px` header on hover or focus; ignored on coarse-pointer and Android mobile devices, which always use `40px` `touch-bar` headers). Legacy `0.8.0` `left_panel_open` and `right_panel_open` keys, if present in an older user file on disk, are ignored harmlessly without failing config load.
- `window_hover_focus` (`bool`, default `false`, **`device_only`**): Controls desktop hover-to-focus on tiled Window Shells (`true` transfers focus when moving the mouse pointer over a visible tiled window; `false` requires clicking or keyboard navigation). Permitted ONLY in `tier device`; attempts to write `app.window_hover_focus` in `vault_local` or `vault_shared` MUST fail with `ConfigTierForbidden`. Ignored in Maximum mode and on Android or coarse-pointer touch devices.

#### 2. `global` (`portable`)

- `language` (`string`, `length 2 35`, default `"en"`): Selected UI locale identifier (BCP-47 tag such as `"en"` or `"de-DE"`).
- `theme` (`enum`: `dark` | `light` | `system`, default `dark`): Active App Shell color theme (`dark`, `light`, or `system` to follow the operating system color-scheme preference). Default remains `dark` for backward compatibility with `STRAT-CONFIG 0.9.0`. Serialized as a canonical `BareWord` token (`theme dark`, `theme light`, or `theme system`).

#### 3. `core` (`portable`)

- `excluded_paths` (Optional list of `1..=64` `QuotedString` patterns, each `<= 512` UTF-8 bytes, default empty / omitted): Vault-level relative path and deterministic glob exclusion patterns (for example `"Agents/"`, `"AGENTS.md"`, `"Notizen/"`, `"**/secrets/"`) enforced uniformly across `FileStore` discovery and mutations, `SQLite` indexing and search (`exclusion_fingerprint`), external file reconciliation, local version history access, `WebDAV` synchronization (without deleting previously synced remote objects), HTTP `/api/*`, and stateless MCP `2026-07-28`. Rejects empty strings, slash-only patterns, leading `/` or drive prefixes, `.`/`..` traversal segments, control characters, and Unicode BiDi controls. Uses OS-native case sensitivity (case-sensitive on Linux; case-insensitive on Windows and Android) paired with canonical on-disk path re-checking across all platforms. Single-string values normalize to a 1-element `StringList` in resolved snapshots. When a vault is open, `set_config_option` / `remove_config_option` persist `core.excluded_paths` per vault in `tier vault_local` (`<app_local_data_dir>/vaults/<vault_id>/config.nom`), with `tier device` acting as global default and standalone `<vault>/.stratomicon/config.nom` (`tier vault_shared`) honored when loaded. In desktop `ServerHostMode::Embedded`, remote HTTP config mutations MUST NOT alter `core.excluded_paths` (`409 Conflict` / `vault_exclusions_locked_by_app`).
- `seed_starter_vault` (`bool`, default `true`): Controls whether creating a brand new empty vault seeds starter `.nom` documents.

#### 4. `editor` (`portable`; writable by Core plugin `app-docs` via `config_modules`)

- `auto_format` (`bool`, default `true`): When `true`, saving valid `.nom` source in Raw Edit mode canonicalizes indentation using `tab_width` spaces while preserving `#` comments and quoted content. When `false`, valid raw `.nom` writes verbatim. Invalid raw `.nom` saves always write exact raw bytes.
- `auto_indent` (`bool`, default `true`): Enables brace-aware `Enter` indentation and automatic `}` outdent in Raw Edit mode.
- `tab_width` (`int`, `range 1 8`, default `4`): Number of spaces inserted by `Tab`, removed by `Shift+Tab`, and used by raw formatting. On write, values outside `1..=8` fail validation (`ConfigValidationFailed`). On hand-edited load, out-of-range values emit `ValueOutOfRange` (`Error`) in `ValidationReport` and fall back deterministically to default `4` per `STRAT-CONFIG-014`.
- `word_wrap` (`bool`, default `false`): Enables soft word wrapping in Raw `.nom` view and edit modes with gutter continuation markers and full logical-line active highlight.

#### 5. `file-handling` (`device_only`)

Local per-device non-`.nom` file open overrides, strictly separate from vault WebDAV sync rules and never exposed to MCP mutations or untrusted plugins:

- Direct Fields: None.
- Nested Sub-Block `handler <extension_key> { ... }` (`0..=128`):
  - `<extension_key>` (`<block_id>`): Lowercase non-`.nom` extension without leading dot matching `[a-z0-9][a-z0-9_-]{0,31}` (for example `pdf`, `zip`, `png`, `7z`, `3gp`) belonging to the built-in known extension table union extensions declared by active registered plugins. Native `nom`, unknown arbitrary extensions, and extensionless targets MUST fail writes with `UnsupportedFileHandlerExtension`.
  - `action` (`enum`: `external` | `none` | `plugin`, Required):
    - `external`: Route matching files to OS default external application launch even if an active plugin handles that extension.
    - `none`: Bypass plugin dispatch and open with the built-in fallback (`RawText` or `BinaryUnsupported`).
    - `plugin`: Route matching files to the plugin named by `plugin_id` (falling back to automatic routing at runtime if that plugin is later disabled or uninstalled).
  - `plugin_id` (`ident`, `length 1 32`, matching `[a-z][a-z0-9-]{0,31}`): REQUIRED when `action == plugin` and FORBIDDEN when `action` is `external` or `none` (`ConfigValidationFailed`).
  - Removing `handler <extension_key>` restores automatic precedence routing (highest-priority active plugin handler, or built-in fallback).

#### 5a. `link-handling` (`device_only`)

Local per-device overrides for inline external web URLs (`url`) and local OS paths (`local_path`), strictly separate from synced vault data and excluded from MCP mutations and untrusted plugins:

- Direct Fields: None.
- Nested Sub-Block `handler <target_kind> { ... }` (`0..=2`):
  - `<target_kind>` (`<block_id>`): Closed allowlist `url` or `local_path`. Any other target key MUST fail writes with `UnsupportedLinkHandlerTarget` (`unsupported_link_handler_target`).
  - `action` (`enum`: `external` | `none` | `plugin`, Required):
    - `external`: Route `url` targets to the OS default browser, or reveal `local_path` targets in the OS file manager (reveal-only; never executing arbitrary files). When unconfigured and no active `link_handler` plugin matches, both `url` and `local_path` default to `external`.
    - `none`: Disable activation for that link target category without invoking OS apps or plugins.
    - `plugin`: Route matching links to the active plugin named by `plugin_id` that declares a matching `link_handler` block (`STRAT-PLUGIN`), falling back to automatic precedence routing at runtime if that plugin is later disabled or uninstalled.
  - `plugin_id` (`ident`, `length 1 32`, matching `[a-z][a-z0-9-]{0,31}`): REQUIRED when `action == plugin` and FORBIDDEN when `action` is `external` or `none` (`InvalidLinkHandlerSelection` / `ConfigValidationFailed`).
  - Removing `handler <target_kind>` restores automatic precedence routing (highest-priority active plugin `link_handler` for `<target_kind>`, defaulting to `external` when no active plugin matches).

#### 6. `history` (`local_only`; writable by Core plugin `app-docs` via `config_modules`)

Controls optional device-local document version history stored exclusively under `<vault_root>/.stratomicon/history/` (never synced, never indexed, never written inside `.nom` files; configurable per vault in `tier vault_local` with device defaults in `tier device`, forbidden in `tier vault_shared`):

- `enabled` (`bool`, default `true`): Enables automatic pre-write snapshot capture inside `MutationCoordinator` before content overwrites and deletions. Setting `false` stops capturing new snapshots immediately without creating `.stratomicon/history/`.
- `max_entries_per_document` (`int`, `range 1 1000`, default `50`): Maximum retained snapshot entries per individual document (`entity_id`, or `path` when non-`.nom`); oldest entries and unreferenced blobs are pruned deterministically on capture.
- `max_age_days` (`int`, `range 1 3650`, default `30`): Maximum retention age in days before expired entries and unreferenced blobs are pruned deterministically on capture.
- `max_total_bytes` (`int`, `range 1 10737418240`, default `67108864` / `64 MiB`): Maximum total unique snapshot blob bytes retained across the vault; oldest entries across all documents are evicted first until usage stays within budget.
- `excluded_paths` (Optional list of `1..=64` `QuotedString` patterns, default empty / omitted): Exact relative paths, directory prefixes (`"private/"`), or deterministic globs (`*`, `**`, `?`) excluded from history capture to protect sensitive files. Rejects empty entries, NUL/newlines, and `.`/`..` traversal segments.

#### 7. `logging` (`device_only`; writable by Core plugin `app-log` via `config_modules`)

Controls unified diagnostic logging (see [`docs/specs/strat-logging-spec.md`](strat-logging-spec.md)); mutations synchronize the live logger immediately:

- `enabled` (`bool`, default `false`): Enables structured diagnostic logging in memory and daily local log files, revealing the `app-log` Ribbon icon. Setting `false` immediately clears the in-memory log buffer and deletes stored local log files.
- `include_plugins` (`bool`, default `true`): Captures rate-limited, secret-sanitized diagnostic events emitted by Core and External plugins under `PLUGIN:<plugin_id>` tags.
- `level` (`enum`: `debug` | `info` | `warn` | `error`, default `info`): Minimum severity recorded (`[CRASH]` entries are always recorded when `enabled == true`).

#### 8. `plugins` (`local_only`, with `device_only` global WASM kill-switch)

Controls runtime plugin trust, external plugin opt-in, per-plugin enablement, and cryptographically pinned external WASM approval (never permitted in `vault_shared`):

- `wasm_enabled` (`bool`, default `true`, **`device_only`**): Global kill-switch permitting sandboxed WASM execution across the entire device. When `false`, plugins declaring `wasm.mode == "optional"` run in `active_without_wasm` mode and plugins declaring `wasm.mode == "required"` disable automatically (`disabled_by_wasm`). A `vault_local` file MUST NOT contain `wasm_enabled` (`ConfigTierForbidden` on write; ignored with `DisallowedConfigTier` on load).
- `allow_external` (`bool`, default `false`, `local_only`): Permits plugins discovered under `<vault>/.stratomicon/plugins/` to activate. When `false`, external plugins remain listed in `disabled_by_external_policy` and cannot execute or serve assets. May be set in `device` (global default) or overridden per vault in `vault_local`.
- Nested Sub-Block `plugin <plugin_id> { ... }` (`0..=128`, `local_only`, `<plugin_id>` matching `[a-z][a-z0-9-]{0,31}`):
  - `enabled` (`bool`, Optional, default `true`): Explicitly disables (`false`) or re-enables (`true`, for example overriding a `device` disable inside `vault_local`) a non-required plugin. Setting `enabled false` on a `required` Core plugin (such as `app-docs`, `app-log`, or `app-sync`) MUST fail writes with `RequiredPluginCannotBeDisabled` and MUST be ignored during load with a warning diagnostic.
  - `wasm_approved` (`bool`, Optional, default `false`): Explicit user approval for an **External** plugin to execute its sandboxed `.wasm` binary. Setting `wasm_approved` on a `Core` plugin MUST fail with `OriginMismatch`.
  - `wasm_sha256` (`string`, `length 64 64`, lowercase ASCII hex `[0-9a-f]{64}`): REQUIRED whenever `wasm_approved == true` and FORBIDDEN otherwise (`ConfigValidationFailed`). Pins the exact canonical `stratomicon-plugin-sha256-v1` digest of the approved external plugin package as specified by [`STRAT-PLUGIN 0.4.0`](strat-plugin-spec.md). If the external plugin on disk or after sync produces a different SHA-256 digest, effective WASM approval MUST evaluate to `false` (`PendingWasmApproval`) until the user explicitly approves the new digest.
  - `wasm_approved_at` (`utc_timestamp`, Optional): Records the UTC instant when the user granted `wasm_approved true`. Permitted ONLY when `wasm_approved == true` (`ConfigValidationFailed` otherwise).
  - `approved_permissions` (Optional list of unique `BareWord` tokens drawn from `clipboard:read`, `clipboard:write`, `os:launch`, `system_devices:manage`, `system_devices:read`, `system_fs:read`, `system_fs:trash`, `system_fs:write`): Explicit user-approved host-privileged permissions for an External plugin. Approving `system_fs:write` implies `system_fs:read` when `system_fs:read` is declared, and approving `system_devices:manage` implies `system_devices:read` when `system_devices:read` is declared.
  - `permissions_sha256` (`string`, `length 64 64`, lowercase ASCII hex `[0-9a-f]{64}`): REQUIRED whenever `approved_permissions` is non-empty and FORBIDDEN otherwise (`ConfigValidationFailed`). Pins the exact canonical `stratomicon-plugin-sha256-v1` digest of the approved plugin package. If the plugin package changes on disk or after sync, effective host permissions MUST evaluate to empty until the user explicitly re-approves the new package digest.
  - `permissions_approved_at` (`utc_timestamp`, Optional): Records the UTC instant when the user approved `approved_permissions`. Permitted ONLY when `approved_permissions` is non-empty (`ConfigValidationFailed` otherwise).

#### 9. `server` (`device_only`)

Controls the local-first `axum` HTTP/SSE and MCP server (desktop Windows/Linux embedded mode and standalone CLI; excluded at compile time on Android mobile, where status reports `unavailable` and start/stop return `server_unavailable_on_mobile`):

- `allow_remote_vault_switch` (`bool`, default `false`): Permits HTTP API and MCP callers to open, switch, create, move, rename, or close vaults while the embedded desktop app is running (otherwise blocked with `409 Conflict` / `vault_switch_locked_by_app`; always permitted in standalone mode). In `ServerHostMode::Embedded`, remote HTTP config write endpoints (`POST /api/config/{set,remove,save-raw}`, `POST /api/plugins/config/{set,remove}`) MUST NOT modify `server.allow_remote_vault_switch` (`409 Conflict` / `vault_switch_locked_by_app`).
- `auto_start` (`bool`, default `false`): Automatically starts the embedded HTTP/MCP server when the desktop app launches.
- `bind_address` (`string`, `length 3 256`, default `"127.0.0.1:3847"`): Loopback socket address (`127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`, valid port `1..=65535`). Non-loopback host addresses MUST be rejected (`InvalidConfigField`) because public internet hosting is out of scope.
- `mcp_enabled` (`bool`, default `true`): Controls whether Streamable HTTP `/mcp` endpoints are active.

#### 10. `sync` (`portable` for `tombstone_retention_days`; `local_only` for `webdav_*`; writable by Core plugin `app-sync`)

- `tombstone_retention_days` (`int`, `range 1 3650`, default `30`, `portable`): Supplies the explicit `retention_days` parameter required by [`NOM-SYNC-007`](nom-sync-spec.md#31-retention-parameter-and-recording-top-level-block-deletions-nom-sync-007) for save-time `deleted` tombstone expiry pruning and reconciliation.
- **Vault-Local WebDAV Transport Options (`local_only`, permitted in `tier device` and `tier vault_local`, strictly forbidden in `tier vault_shared`):**
  - `webdav_enabled` (`bool`, default `false`, `local_only`): Enables WebDAV synchronization for the active vault.
  - `webdav_url` (`string`, `length 0 2048`, default `""`, `local_only`): Validated WebDAV endpoint URL (`https://...` required by default; `http://...` permitted ONLY when `webdav_allow_insecure_local_http` is `true` AND the host resolves syntactically to loopback `localhost`/`127.0.0.1`/`[::1]` or a private RFC 1918/ULA LAN address). URL userinfo (`@`), query strings, fragments, and control characters MUST be rejected.
  - `webdav_base_path` (`string`, `length 0 512`, default `""`, `local_only`): Normalized vault-relative WebDAV collection prefix beneath `webdav_url` (empty targets the endpoint root; rejects `.`, `..`, backslashes, colons, control bytes, and `.stratomicon`).
  - `webdav_username` (`string`, `length 0 256`, default `""`, `local_only`): Optional non-secret WebDAV username for HTTP Basic authentication (rejects control bytes and `:`).
  - `webdav_sync_mode` (`enum`: `manual` | `interval`, default `manual`, `local_only`): Selects manual trigger-only sync (`manual`) or periodic interval scheduling (`interval`).
  - `webdav_sync_interval_seconds` (`int`, `range 30 86400`, default `300`, `local_only`): Periodic synchronization interval in seconds when `webdav_sync_mode == interval`.
  - `webdav_allow_insecure_local_http` (`bool`, default `false`, `local_only`): Explicit opt-in allowing unencrypted `http://` exclusively for loopback or private LAN WebDAV servers in local testing or LAN environments; public remote `http://` endpoints remain unconditionally rejected.
- **Strict Credential Separation (`STRAT-CONFIG-013`):** Passwords, Bearer tokens, API keys, and `Authorization` values MUST NEVER be stored in `config.nom` (any tier) or inside any vault directory. Any key inside `sync` whose ASCII-lowercased name contains `password`, `passwd`, `secret`, `token`, `credential`, `authorization`, `api_key`, `apikey`, `bearer`, or `private_key` MUST be rejected at validation and write time (`ConfigInvalidKey`). Secret credentials are stored exclusively outside the vault via `SyncCredentialProvider` (`OsKeyringCredentialProvider` backed by `HostSecretStore` on Windows Credential Manager, Linux Secret Service, and Android `AndroidKeyStore`, degrading explicitly to zero-disk RAM session storage plus process environment variables when unavailable or locked, or `DefaultSyncCredentialProvider` in standalone headless server mode) and registered with `LogStore` for redaction.

#### 11. `vaults` (`device_only`)

Managed automatically by host vault lifecycle operations (never writable by plugins or MCP):

- `active_id` (`entity_id`, Optional, 10-character Base62 matching `[0-9A-Za-z]{10}`): Stable vault identifier (for example `8pQr2mK4nV`) of the most recently active vault reopened on desktop launch when still present on disk.
- Nested Sub-Block `vault <vault_id> { ... }` (`0..=64`, `<vault_id>` is a 10-character Base62 identifier matching `[0-9A-Za-z]{10}`):
  - Declared sub-block order IS user-significant (controls Vault switcher display order) and MUST be preserved verbatim across saves (`NOM-SER-002`).
  - `path` (`string`, `length 1 4096`, Required): Normalized full filesystem directory path for `<vault_id>` on this device (updated in place on vault rename/move while keeping `<vault_id>` immutable).

#### 12. `thumbnails` (`device_only`)

Controls the disposable device-local thumbnail disk cache (`<app_local_data_dir>/thumbnails/{vault,system}/`) and source-file intake bounds across Windows, Linux, and Android. Strictly `device_only` (writing to `vault_local` or `vault_shared` MUST fail with `ConfigTierForbidden`; excluded from MCP mutations and external plugin reads):

- `max_cache_mb` (`int`, `range 8 2048`, default `128`): Maximum total byte budget in mebibytes (`max_cache_mb * 1_048_576`) retained across both `vault` and `system` thumbnail cache partitions before deterministic `90%`-hysteresis LRU eviction removes oldest cache files. Values outside `8..=2048` fail validation (`ConfigValidationFailed`).
- `max_source_file_mb` (`int`, `range 1 512`, default `50`): Maximum individual source file byte size in mebibytes (`max_source_file_mb * 1_048_576`) accepted for OS thumbnailer or WASM `thumbnail_provider` rendering. Oversized source files fail strictly with `thumbnail_too_large` (`413 Payload Too Large`). Values outside `1..=512` fail validation (`ConfigValidationFailed`).

## 4. Plugin Extensibility, Schemas, and Access Control

### 4.1 Plugin Scope Naming, Multi-Block Ownership, and Ruleset Integration (`STRAT-CONFIG-009`)

Every active plugin (`Core` or `External`) with verified identifier `<plugin_id>` (`[a-z][a-z0-9-]{0,31}`, zero `_`) owns a collision-free slice of the `config` entity namespace:

1. **Primary Config Block (`<plugin_id>::config`):**
   - Every plugin automatically owns `<plugin_id>::config` without requiring any manifest or ruleset boilerplate.
   - Default plugin API calls that omit a sub-section name target `<plugin_id>::config`.
2. **Optional Additional Plugin Config Blocks (`<plugin_id>::<section>`):**
   - A plugin MAY declare up to `MAX_BLOCKS_PER_PLUGIN` (`8`) total Top-Level Config Blocks named `<plugin_id>::<section>` (where `<section>` matches `[a-z][a-z0-9-]{0,29}`, total length `<= 64` bytes), for example `sample::config` for vault-shared domain settings and `sample::ui` for device-local UI state.
   - Splitting any plugin `<scope_directive>` on `::` unambiguously determines its sole owning `<plugin_id>` and `<section>`.
3. **Optional `STRAT-RULESET 0.5.0` Schema Integration:**
   - A plugin MAY include one or more `block_rule` definitions with `applies_to config` (and accompanying plugin-private `sub_block_rule` definitions per `STRAT-RULESET-010`) inside its active plugin `ruleset` `.nom` file (see [Appendix B.4](#b4-core-config-ruleset-and-external-plugin-config-ruleset-strat-ruleset-050)):
     - **Write-Time Enforcement:** When an active `block_rule` matches `<scope_directive>`, the **Config Writer** MUST validate the full candidate block against the compiled `CompiledRegistry` before committing; any `Error`-severity diagnostic rejects the write atomically with `ConfigValidationFailed`.
     - **Default Resolution:** When resolving `EffectiveConfig`, omitted optional fields (`cardinality 0 1`) or omitted optional positional arguments expose their ruleset-declared `default` value via read-only Schema Introspection (`STRAT-RULESET-009`), without writing defaults into `config.nom`.
     - **Generic Fallback UI and AI Introspection:** Downstream host Settings modals MAY render generic forms from compiled `block_rule` descriptors (`name`, `type`, `range`, `length`, `values`, `default`, `description`) when a plugin registers no custom `settings` UI slot, and read-only MCP schema endpoints MAY expose the same descriptors.
   - **Schemaless Mode:** If a plugin ships no `block_rule` for `<plugin_id>::config`, the host permits arbitrary valid `NOM Base 1.0.0` Fields and Nested Sub-Blocks inside `<plugin_id>::config` (subject to `STRAT-CONFIG-006`, `STRAT-CONFIG-012`, and `STRAT-CONFIG-013`). Additional named blocks `<plugin_id>::<section>` beyond `<plugin_id>::config` SHOULD declare a matching `block_rule` (or a `config_section` block in `plugin.nom` per [`STRAT-PLUGIN 0.4.0`](strat-plugin-spec.md)) so host tooling can inspect their tier policy and schema.
4. **Plugin Tier Policy:**
   - By default, `<plugin_id>::*` blocks carry `portable` tier policy (writable in `device`, `vault_shared` when a vault is open, and `vault_local` when a vault is open).
   - A plugin MAY restrict a specific `<plugin_id>::<section>` block to `device_only` or `local_only` via a `config_section` manifest declaration ([`STRAT-PLUGIN 0.4.0`](strat-plugin-spec.md)), causing the Config Resolver and Writer to reject that block in `vault_shared` identically to Core `device_only`/`local_only` sections.
   - A plugin MUST specify (or default to) an explicit target tier on every write (`device` default when no vault is open, or explicit `device` | `vault_shared` | `vault_local`). Writing to `vault_shared` or `vault_local` while no vault is open MUST fail with `NoActiveVault`.

### 4.2 Capability-Gated Plugin Access Control and Least-Privilege Read Policy (`STRAT-CONFIG-010`)

Plugins MUST NEVER access `config.nom` files directly on disk. Every configuration read and write passes strictly through the **Plugin Config Mediator** (`CoreApi` on host, frozen capability-scoped `pluginContext.config` proxy for UI Web Components, and host-mediated payload injection + validated `configMutations` for sandboxed WASM guests):

1. **Active Plugin Requirement:** Disabled, unapproved, or unloaded plugins MUST be rejected on all config operations (`PluginNotActive` / `PermissionDenied`).
2. **Read Permission (`config:read`, `PluginPermission::ConfigRead`):**
   - Required for any plugin to read configuration via `plugin_get_config_option`, `plugin_get_config_block`, or WASM guest `"config"` snapshot injection.
   - **Least-Privilege External Read Scope:** An **External** plugin holding `config:read` MUST ONLY be permitted to read:
     1. Its own `<plugin_id>::*` block(s) (resolved `EffectiveConfig` or explicit tier view);
     2. The safe public host sections: `global` (`language`, `theme`) and `editor` (`auto_format`, `auto_indent`, `tab_width`, `word_wrap`).
   - Attempts by an **External** plugin to read `app`, `core`, `file-handling`, `history`, `link-handling`, `logging`, `plugins`, `server`, `sync`, `thumbnails`, `vaults`, or any other plugin's `<other_id>::*` scope MUST fail with `ConfigScopeForbidden`.
   - WASM guest payload injection (`"config"`) for External plugins MUST include ONLY that plugin's own resolved `<plugin_id>::*` scopes plus the read-only `global` and `editor` slices.
   - **Verified Core Plugin Read Scope:** Verified first-party **Core** plugins (`origin == Core`, verified against the host Core SHA-256 whitelist) holding `config:read` MAY read Core module sections required by first-party UI surfaces (`app`, `global`, `core`, `editor`, `file-handling`, `history`, `link-handling`, `logging`, `plugins`, `server`, `sync`, `vaults`) and their own `<plugin_id>::*` scopes.
3. **Write Permission (`config:write`, `PluginPermission::ConfigWrite`):**
   - Required for any plugin to mutate configuration via `plugin_set_config_option`, `plugin_remove_config_option`, `plugin_upsert_config_sub_block`, `plugin_remove_config_sub_block`, `plugin_replace_config_block`, `plugin_reset_config_block`, or WASM guest-emitted `"configMutations"`.
   - **External Plugins:** MAY mutate ONLY their own `<plugin_id>::*` scope(s), subject to tier policy (`STRAT-CONFIG-009`), active `STRAT-RULESET` validation, and per-plugin byte quotas (`STRAT-CONFIG-012`).
   - **Verified Core Plugins:** MAY mutate their own `<plugin_id>::*` scope(s) AND any Core module section explicitly declared in their verified `plugin.nom` `config_modules` field (`app-docs` -> `editor` and `history`; `app-log` -> `logging`, which immediately synchronizes the live logger; `app-sync` -> `sync`). Core plugins without `config_modules` receive zero Core module write access.
   - Any plugin write targeting an unauthorized Core module, another plugin's scope, or a forbidden tier MUST fail with `ConfigScopeForbidden` or `ConfigTierForbidden` (and UI sandboxes SHOULD additionally fail fast before IPC/HTTP dispatch).
4. **MCP Read-Only Boundary:** MCP interfaces (`get_config`, `stratomicon://config`) are strictly read-only. All configuration writes, plugin trust policy toggles, and `file-handling` overrides MUST remain excluded from the MCP mutation surface.

### 4.3 Plugin Config Versioning, Graceful Degradation, and Orphan Cleanup (`STRAT-CONFIG-011`)

1. **Optional Plugin Schema Versioning (`schema_version`):**
   - Any plugin config block MAY store a direct `schema_version <semver>` Field (`STRAT-RULESET-008` `semver`, for example `schema_version 1.0.0`).
   - When an upgraded plugin detects an older `schema_version` (or legacy keys), it computes migrated state in memory and commits the upgraded block atomically via `plugin_replace_config_block` (requiring `config:write`). Hosts MUST NOT auto-migrate plugin data during read-only loading.
2. **Non-Destructive Graceful Degradation (`NOM-EXT-001`):**
   - Disabling, blocking (`DisabledByExternalPolicy`, `DisabledByWasm`), or uninstalling a plugin MUST NOT delete or alter its `<plugin_id>::*` blocks in any tier file.
   - Because `config` uses `blocks open` and `unknown_blocks preserve`, inactive or uninstalled plugin blocks remain valid Layer 1 `NOM 1.0.0` blocks, round-trip losslessly across unrelated edits, and continue to reconcile under `NOM Sync 1.0.0`.
3. **Explicit Host-Only Orphan Cleanup:**
   - Hosts SHOULD expose a host-only maintenance operation (never callable by plugins or MCP) that identifies `<plugin_id>::*` blocks whose `<plugin_id>` matches no currently installed plugin and deletes selected orphan blocks ONLY after explicit user confirmation.
   - Deleting an orphan block from `vault_shared` MUST record a `deleted` tombstone per `NOM-SYNC-007` so cleanup propagates cleanly across synced devices.

## 5. Bounds, Security, Resolution, Transactions, and Sync

### 5.1 Resource Bounds and Per-Plugin Anti-DoS Quotas (`STRAT-CONFIG-012`)

Every **Config Reader** and **Config Writer** MUST enforce all bounds below before allocating element `N + 1` or committing output (`LimitExceeded` on violation). Every bound strictly tightens or matches `NOM Base 1.0.0` (`NOM-VAL-002`):

| Bound Name | Limit | Scope and Counting Rule |
| :--- | :--- | :--- |
| `MAX_CONFIG_FILE_BYTES` | `262_144` (`256 KiB`) | Maximum raw or canonical UTF-8 byte size of one config tier file (`<= 4 MiB` `NOM-VAL-002`). |
| `MAX_CONFIG_DEPTH` | `6` | Maximum open-brace `depth` in a config file (`0` File, `1` `config`, `2` Top-Level Scope Block, `3..=6` Nested Sub-Blocks; `<= 8` `NOM-VAL-002`). |
| `MAX_CONFIG_SCOPES` | `128` | Maximum Top-Level Scope Blocks inside one config tier file (`<= 4_096` `NOM-VAL-002`). |
| `MAX_BLOCKS_PER_PLUGIN` | `8` | Maximum Top-Level `<plugin_id>::*` Scope Blocks owned by a single plugin inside one config tier file. |
| `MAX_CONFIG_STMTS_PER_BLOCK` | `128` | Maximum direct statements (Fields plus direct Nested Sub-Blocks) inside one Top-Level Scope Block or Nested Sub-Block (`<= 2_048` `NOM-VAL-002`). |
| `MAX_SUB_BLOCKS_PER_SCOPE` | `128` | Maximum total Nested Sub-Blocks (all depths `3..=6`) inside one Top-Level Scope Block. |
| `MAX_CONFIG_BLOCKS_TOTAL` | `1_024` | Maximum total Block nodes (Top-Level plus Nested Sub-Blocks) inside one config tier file (`<= 4_096` `NOM-VAL-002`). |
| `MAX_CONFIG_DELETED_RECORDS` | `256` | Maximum `block` tombstones inside `deleted` of one config tier file (`<= 4_096` `NOM-VAL-002`). |
| `MAX_CONFIG_LIST_ITEMS` | `64` | Maximum argument tokens per Field statement (`== MAX_ARGS_PER_STMT` `NOM-VAL-002`). |
| `MAX_CONFIG_STRING_BYTES` | `4_096` (`4 KiB`) | Maximum decoded UTF-8 byte length of any single string value (`QuotedString` content). (Layer 2 `STRAT-RULESET` `length` constraints measure decoded Unicode scalars per `NOM-TYPE-001`.) |
| `MAX_PLUGIN_CONFIG_BYTES` | `16_384` (`16 KiB`) | Anti-DoS quota: maximum combined canonical UTF-8 byte length of all Top-Level `<plugin_id>::*` blocks owned by one **External** plugin inside one config tier file. Exceeding this cap on write MUST fail with `PluginConfigQuotaExceeded` so no plugin can exhaust `MAX_CONFIG_FILE_BYTES` and starve Core config writes. |

### 5.2 Secret Hygiene and Security Invariants (`STRAT-CONFIG-013`)

1. **Zero Persisted Secrets:** No configuration file (`device`, `vault_shared`, or `vault_local`) MAY store credentials, bearer tokens (such as `STRATOMICON_API_TOKEN`), WebDAV passwords, API keys, session cookies, or private keys. Credentials belong strictly to OS secure credential storage or process environment variables.
2. **URL Userinfo Prohibition:** Any `url`-typed config value MUST conform to `STRAT-RULESET-008` (`http://` or `https://` only, zero `@` userinfo, valid port `1..=65535`, zero control bytes). Synced `vault_shared` files MUST NOT bypass transport TLS or downgrade remote URLs to cleartext `http://`.
3. **Sync-Boundary Privilege Isolation:** A `vault_shared` file MUST NEVER activate external plugins, approve WASM binaries, open or rebind the local HTTP/MCP server, enable remote vault switching, alter OS external file launchers, alter diagnostic log retention/deletion, or register local filesystem vault paths (`STRAT-CONFIG-007`).
4. **Encoding and Injection Filtering:** All `NOM-LEX-001` filters apply unconditionally (valid UTF-8, zero BOM, zero NUL/C0/DEL/C1 controls, zero Unicode BiDi override/isolate controls `U+202A..=U+202E`, `U+2066..=U+2069`).
5. **Log Redaction:** Diagnostic logs recording config mutations (`CORE`/`PLUGIN:<id>`) MUST log only `(tier, scope, keys)` metadata and MUST NOT log raw arbitrary string values that a user might mistakenly paste into a custom field.

### 5.3 Multi-Tier Resolution, Sparse Persistence, Atomic Transactions, and Canonical Ordering (`STRAT-CONFIG-014`)

#### 1. Read-Only Multi-Tier Resolution (`resolve(...)`)

Given optional loaded tier trees `(device?, vault_shared?, vault_local?)`, active `CompiledRegistry`, and process `(env, cli)` overrides, the **Config Resolver** computes an immutable `EffectiveConfig` and per-tier `ValidationReport`s without mutating storage:

1. **Tier Filtering:** Filter `vault_shared` by discarding any `device_only` or `local_only` scope/field, and filter `vault_local` by discarding any `device_only` scope/field (recording `DisallowedConfigTier` `Warning` diagnostics).
2. **Intra-Tier Duplicate Scope Folding:** If a loaded tier file contains multiple Top-Level Blocks sharing the same `<scope_directive>` (for example after concurrent offline creation of a new scope on two devices reconciled via `NOM Sync`), emit a `DuplicateConfigScope` (`Warning`) diagnostic and fold those blocks in ascending `(block.modified, canonical_block_bytes)` order (matching `NOM-SYNC-013` Step 4 ordering) using the field and sub-block overlay rules below so non-conflicting options from all replicas survive.
3. **Layer 2 Schema Validation:** Run `STRAT-RULESET` `validate(tier_file, registry)` read-only on each loaded tier. Layer 2 diagnostics never abort Layer 1 loading (`STRAT-RULESET-013`).
4. **Recursive Scope Merge (`device` -> `vault_shared` -> `vault_local`):**
   - For each surviving Top-Level Scope Block, overlay higher-tier blocks onto lower-tier blocks matching the same `<scope_directive>`:
     - **Direct Fields:** A Field in a higher tier overrides the same `<field_name>` from lower tiers (if a field is schema-declared repeatable `max > 1`, the higher tier's sequence replaces the lower tier's sequence as a unit). If a field value in a schema-governed tier has an `Error`-severity type/constraint diagnostic (for example a hand-edited out-of-range integer), skip that invalid field entry during effective resolution so the next valid lower tier or schema/built-in default applies safely.
     - **Nested Sub-Blocks:** Merge recursively by `<block_id>`: when a lower and higher tier share `<block_id>` and `<sub_directive>`, recursively overlay the higher sub-block's fields and children onto the lower sub-block (so `vault_local` overriding `plugin app-pdf { enabled true }` preserves sibling `plugin` sub-blocks and untouched fields from `device`). When `<sub_directive>` differs, the higher tier replaces the sub-block wholesale.
5. **Defaults and Process Overrides:** Fill absent optional fields from active `CompiledRegistry` / built-in defaults (read-only), then apply environment variables and CLI flags on top.

#### 2. Sparse Persistence Policy

- **No Default Dumping:** Read-only loading and write transactions MUST NOT inject unchanged schema or built-in defaults into any tier file. Only explicitly configured overrides are persisted.
- **First-Time Initialization:** When `device` `config.nom` does not yet exist on disk, a host MAY create a valid minimal file (`NOM 1.0.0`, `config <new_entity_id> <now_utc> { config_spec 0.8.0; tier device }`) with zero blocks until the user or host mutates an option. `vault_shared` and `vault_local` files are created lazily on first write to that tier.
- **Empty Scope Pruning:** When a mutation removes the final Field and final Nested Sub-Block from a plugin scope block (`<plugin_id>::*`) or an optional Core scope block, the **Config Writer** removes the empty Top-Level Block from that tier file (advancing `Entity.modified` per `NOM-SYNC-005` and recording a `deleted` tombstone when `tier == vault_shared` per `NOM-SYNC-007`).

#### 3. Atomic Write Transaction Model

A conforming **Config Writer** exposes six atomic write operations (plus host-only `save_raw_config`), each executing against an explicit target `tier` and UTC instant `now_utc`:

1. `set_option(tier, scope, sub_path?, key, value)`
2. `remove_option(tier, scope, sub_path?, key)`
3. `upsert_sub_block(tier, scope, parent_path?, sub_directive, sub_id, body)`
4. `remove_sub_block(tier, scope, sub_path)`
5. `replace_block(tier, scope, body)` *(atomic multi-field / sub-block update and plugin `schema_version` migration)*
6. `reset_block(tier, scope)` *(deletes scope block from `tier`, falling back to lower tier or default)*
7. `save_raw_config(tier, raw_nom_bytes)` *(host-only; never exposed to plugins or MCP)*

Every write transaction MUST execute atomically:

1. Enforce access control (`STRAT-CONFIG-010`), tier policy (`STRAT-CONFIG-007`, `STRAT-CONFIG-009`), and secret hygiene (`STRAT-CONFIG-013`).
2. Assemble the complete candidate `FileNode`:
   - If creating a new Top-Level Scope Block, generate a fresh random `6`-character Base62 `<block_id>` avoiding all live sibling `<block_id>`s and active `deleted` entries (`STRAT-CONFIG-005`, `NOM-SYNC-008`).
   - If a scoped write targets a `<scope_directive>` that currently has duplicate Top-Level Blocks in the target tier file (from prior offline sync), consolidate the folded state into the single surviving winner `<block_id>` (greatest `(block.modified, canonical_block_bytes)`) before applying the mutation and remove redundant sibling `<block_id>`(s) (recording `deleted` tombstones on `vault_shared` per `NOM-SYNC-007`).
   - For `save_raw_config`, reject any duplicate `<scope_directive>` blocks with `DuplicateConfigScope`.
   - Advance `<modified_utc>` strictly per `NOM-SYNC-005` (updating ONLY the modified Top-Level Block's `modified` for intra-block edits, and `Entity.modified` only when adding or removing Top-Level Blocks). On `vault_shared`, apply tombstone recording and save-time expiry pruning (`NOM-SYNC-007`, `NOM-SYNC-008`) using effective `sync.tombstone_retention_days`.
3. Validate the complete candidate against:
   - All `NOM Base 1.0.0` rules (`NOM-SER-001`);
   - All `STRAT-CONFIG-004` to `STRAT-CONFIG-006` and `STRAT-CONFIG-012` bounds (including `MAX_PLUGIN_CONFIG_BYTES`);
   - Active `STRAT-RULESET` `CompiledRegistry` validation for every mutated block (the single target block for scoped writes, or all blocks for `save_raw_config`; any `Error`-severity diagnostic MUST abort with `ConfigValidationFailed`, while `Warning` diagnostics allow commit and are returned to the caller).
4. Emit canonical `NOM 1.0.0` UTF-8 bytes (`NOM-SER-002`), persist atomically via sibling temp-file + rename, commit in-memory state only after disk success, trigger any live subsystem hooks (such as logger or plugin policy synchronization), and emit a `ConfigChanged` domain event. On any failure, leave memory and disk completely unchanged.

#### 4. Layer 2 Canonical Ordering (Sync-Isolation Preserving)

Config Writers MUST preserve Layer 1 formatting (`NOM-SER-002`) and apply deterministic Layer 2 ordering strictly without violating `NOM-SYNC-003` revision isolation:

- **Direct Entity Fields (`depth == 1`):** Order `config_spec`, `tier`, optional `vault_id`, followed by any preserved unknown direct Entity Fields in their existing order.
- **Top-Level Scope Blocks (`depth == 2`):**
  - Modifying content inside an existing Top-Level Block MUST NOT reorder existing Top-Level Blocks (so `Entity.modified` stays unchanged per `NOM-SYNC-005`).
  - When **inserting** a new Top-Level Block, place Core module blocks before Plugin blocks, each group sorted by ascending unsigned ASCII byte order of `<scope_directive>`.
- **Inside a Modified Scope Block (and Its Nested Sub-Blocks):**
  - Sort direct Fields by ascending unsigned ASCII byte order of `<field_name>` (preserving relative order among sibling statements sharing the same repeatable `<field_name>`).
  - Follow direct Fields with Nested Sub-Blocks sorted by ascending unsigned ASCII byte order of `(<sub_directive>, <block_id>)`, **except** inside Core `vaults`, where `vault` sub-block declaration order is user-significant and MUST be preserved verbatim.

### 5.4 NOM Sync Integration and Key-Wise Block Merge Extension (`STRAT-CONFIG-015`)

`vault_shared` configuration files (`<vault>/.stratomicon/config.nom`) participate directly in [`NOM Sync 1.0.0`](nom-sync-spec.md) reconciliation with zero special-case Layer 1 rules.

To prevent unnecessary last-writer-wins loss when two devices concurrently edit **different options** inside the same `vault_shared` scope block (such as `editor` or `sample::config`), an implementation claiming the optional **Config Block Merge Extension** role registers the following pure, clock-free `NOM-SYNC-017` block-internal merge rule for `entity.directive == "config"` across all Top-Level Scope Blocks where `L_block.directive == R_block.directive`:

```text
merge_block(B_block?, L_block, R_block) -> Merged(children) | Fallback
```

#### Deterministic Key-Wise Merge Algorithm

1. **Idempotence Fast-Path (`NOM-SYNC-017` #3):** If `L_block.children == R_block.children` (by Layer 1 structural equality `NOM-MODEL-003`), return `Fallback` immediately.
2. **Key-Map Eligibility Check (`NOM-SYNC-017` #7):** Inspect `L_block`, `R_block`, and (when present) `B_block` recursively across all direct children and Nested Sub-Blocks. If any block node in `{B_block?, L_block, R_block}` contains two sibling direct Fields with the same `<field_name>` (non-unique repeatable fields), return `Fallback` immediately (delegating safely to `NOM-SYNC-013` rule-blind winner `W`).
3. **Deterministic Tie-Break Winner `W`:** Compute `W in {L, R}` using the exact `NOM-SYNC-013` Step 4 rule (later `block.modified` UTC timestamp, tie-breaking by greater Layer 1 canonical `NOM-SER-002` UTF-8 bytes of the Top-Level Block alone).
4. **Recursive 3-Way Node Merge (`merge_children(B_children?, L_children, R_children, W)`):**
   - **Direct Fields (keyed by `<field_name>`):** For every `k` in `keys(L) ∪ keys(R)`:
     - Present in both `L` and `R`:
       - If `L[k] == R[k]`: keep `L[k]`.
       - Else if `B` has `k` and `L[k] == B[k]`: keep `R[k]`.
       - Else if `B` has `k` and `R[k] == B[k]`: keep `L[k]`.
       - Else (concurrent edit to `k`, or `B` lacks `k` with differing values): keep `W[k]`.
     - Present in only `X in {L, R}` (absent in opposing side `Y`):
       - If `B` lacks `k`: `X` added `k` -> keep `X[k]`.
       - Else if `X[k] == B[k]`: `Y` deleted unchanged `k` -> omit `k`.
       - Else (`X` edited `k` concurrently while `Y` deleted `k`): if `W == X`, keep `X[k]`; else omit `k`.
   - **Nested Sub-Blocks (keyed by unique sibling `<block_id>`, `NOM-ID-002`):** For every `sid` in `sub_ids(L) ∪ sub_ids(R)`:
     - Present in both `L` and `R`:
       - If `L[sid] == R[sid]`: keep `L[sid]`.
       - Else if `B` has `sid` and `L[sid] == B[sid]`: keep `R[sid]`.
       - Else if `B` has `sid` and `R[sid] == B[sid]`: keep `L[sid]`.
       - Else if `L[sid].directive == R[sid].directive`: recursively compute `merged_sub_children = merge_children(B_sub_children?, L[sid].children, R[sid].children, W)` (where `B_sub_children?` is `Some(B[sid].children)` iff `B` has `sid` with matching `<sub_directive>`) and emit `BlockNode(L[sid].directive, sid, None, merged_sub_children)`.
       - Else (concurrent sub-block directive mismatch): keep `W[sid]`.
     - Present in only `X in {L, R}`: apply the exact same add / delete / concurrent-edit-vs-delete rule as Direct Fields using `W`.
   - **Canonical Output Order:** Emit merged direct Fields sorted by ascending unsigned ASCII byte order of `<field_name>`, followed by merged Nested Sub-Blocks sorted by ascending unsigned ASCII byte order of `(<sub_directive>, <block_id>)`.
5. **Validity and Bounds Guard (`NOM-SYNC-017` #5):** Verify that every merged node satisfies `len(children) <= MAX_CONFIG_STMTS_PER_BLOCK` (`128`, strictly `<= MAX_STMTS_PER_BLOCK` `2_048`), `depth <= MAX_CONFIG_DEPTH` (`6`, strictly `<= MAX_NESTING_DEPTH` `8`), and total nested sub-blocks remain within `MAX_SUB_BLOCKS_PER_SCOPE` (`128`, strictly `<= MAX_BLOCKS_PER_FILE` `4_096`); if violated, return `Fallback`. Otherwise return `Merged(merged_children)`.

Because Step 3 (`W`), Step 4 (symmetric 3-way clauses and canonical sorted output), and Step 5 depend strictly on `{B_block?, L_block, R_block}` without wall-clock time or argument-order bias, this extension satisfies all seven `NOM-SYNC-017` invariants (purity, commutativity, idempotence, identity preservation, Layer 1 validity, boundary preservation, and safe fallback). Without this extension loaded, `vault_shared` reconciliation degrades gracefully to `NOM-SYNC-013` rule-blind block reconciliation.

## Appendix A: Error Codes and Normative Rule ID Index

### A.1 Config Error Codes (`STRAT-CONFIG-ERR-001`)

Layer 1 parsing/serialization failures reuse [NOM Base Appendix A.1 (`NOM-ERR-001`)](nom-base-spec.md#a1-base-error-codes-nom-err-001), Layer 2 schema diagnostics reuse [STRAT-RULESET Appendix A.2 (`STRAT-RULESET-ERR-002`)](strat-ruleset-spec.md#a2-layer-2-validation-diagnostic-codes-strat-ruleset-err-002), and synchronization outcomes reuse [NOM Sync Appendix A.1 (`NOM-SYNC-ERR-001`)](nom-sync-spec.md#a1-synchronization-outcomes-and-reused-base-error-codes-nom-sync-err-001). Config-specific errors and diagnostics are defined below:

| Code | Category | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- | :--- |
| `InvalidConfigPath` | Store Error | Attached config path is empty, contains `\0`, or includes parent-directory (`..`) traversal. | `STRAT-CONFIG-003` |
| `InvalidConfigEntity` | Framing Error | Root Entity directive of a config file is not exact `"config"`. | `STRAT-CONFIG-004` |
| `UnsupportedConfigSpec` | Framing Error | Missing or non-`0.8.0` `config_spec` direct Entity Field. | `STRAT-CONFIG-004` |
| `InvalidConfigTier` | Framing Error | Missing or unrecognized `tier` direct Entity Field (outside `device`, `vault_shared`, `vault_local`). | `STRAT-CONFIG-004` |
| `ConfigTierMismatch` | Load Error | Loaded file's declared `tier` does not match the tier slot being loaded. | `STRAT-CONFIG-003`, `STRAT-CONFIG-004` |
| `DuplicateConfigField` | Framing Error | Duplicate known direct Entity Field (`config_spec`, `tier`, `vault_id`). | `STRAT-CONFIG-004` |
| `InvalidConfigField` | Validation Error | Invalid or disallowed direct Entity Field (such as `vault_id` outside `vault_local` or mismatched `vault_id`), or invalid Core field constraint (such as non-loopback `server.bind_address`). | `STRAT-CONFIG-004`, `STRAT-CONFIG-008` |
| `DuplicateConfigScope` | Resolver Diagnostic (`Warning`) / Write Error | Multiple Top-Level Scope Blocks share the same `<scope_directive>` within one config file (folded with warning on read; rejected on `save_raw_config`). | `STRAT-CONFIG-005`, `STRAT-CONFIG-014` |
| `InvalidConfigScope` | Validation Error | Scope directive fails Core (`[a-z][a-z0-9-]{0,31}`) or Plugin (`<plugin_id>::<section>`) syntax, uses reserved directive, or uses `core` as plugin ID. | `STRAT-CONFIG-005`, `STRAT-CONFIG-009` |
| `InvalidConfigKey` | Validation Error | Option key or sub-block directive does not match lowercase `[a-z][a-z0-9_-]{0,63}`. | `STRAT-CONFIG-006` |
| `ConfigTierForbidden` | Write Error | Attempt to write a `device_only` or `local_only` scope/field into a disallowed tier. | `STRAT-CONFIG-007`, `STRAT-CONFIG-009`, `STRAT-CONFIG-014` |
| `DisallowedConfigTier` | Resolver Diagnostic (`Warning`) | A `device_only` or `local_only` scope/field was encountered in a lower-trust tier file (`vault_shared` or `vault_local`) and ignored during resolution. | `STRAT-CONFIG-007`, `STRAT-CONFIG-014` |
| `ConfigScopeForbidden` | Security Error | Plugin attempted to read or write an unauthorized Core module or another plugin's config scope. | `STRAT-CONFIG-010` |
| `PluginNotActive` | Security Error | Disabled, unapproved, or unloaded plugin attempted a config operation. | `STRAT-CONFIG-010` |
| `PermissionDenied` | Security Error | Active plugin lacks required `config:read` or `config:write` manifest permission. | `STRAT-CONFIG-010` |
| `NoActiveVault` | Write Error | Attempt to write to `vault_shared` or `vault_local` while no vault is open. | `STRAT-CONFIG-009` |
| `ConfigValidationFailed` | Write Error | Candidate config mutation failed active `STRAT-RULESET` validation or Core domain invariants (carries structured `ValidationDiagnostic` list). | `STRAT-CONFIG-008`, `STRAT-CONFIG-009`, `STRAT-CONFIG-014` |
| `UnsupportedFileHandlerExtension` | Write Error | Attempt to configure a `file-handling` override for `nom`, an unknown arbitrary extension, or an extensionless target. | `STRAT-CONFIG-008` |
| `InvalidLinkHandlerSelection` | Write Error | Attempt to configure `link-handling` with an invalid selection string or an inactive/non-matching `plugin:<id>`. | `STRAT-CONFIG-008` |
| `UnsupportedLinkHandlerTarget` | Write Error | Attempt to configure a `link-handling` override for any target outside `url` and `local_path`. | `STRAT-CONFIG-008` |
| `RequiredPluginCannotBeDisabled` | Write Error | Attempt to set `enabled false` on a `required` Core plugin inside `plugins`. | `STRAT-CONFIG-008` |
| `OriginMismatch` | Security Error | Attempt to set `wasm_approved` on a `Core` plugin rather than an `External` plugin. | `STRAT-CONFIG-008` |
| `PluginConfigQuotaExceeded` | Bound Error | External plugin write would exceed `MAX_PLUGIN_CONFIG_BYTES` (`16_384` bytes) in the target tier file. | `STRAT-CONFIG-012` |
| `LimitExceeded` | Bound Error | Any `STRAT-CONFIG-012` (or `NOM-VAL-002`) resource bound exceeded on read or write. | `STRAT-CONFIG-012` |

### A.2 Normative Rule ID Index (`STRAT-CONFIG-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `STRAT-CONFIG-001` | Normative Conventions, Dependencies, and Rule Identifiers | [Section 1.2](#12-normative-conventions-dependencies-and-rule-identifiers-strat-config-001) |
| `STRAT-CONFIG-002` | Conformance Roles | [Section 1.3](#13-conformance-roles-strat-config-002) |
| `STRAT-CONFIG-003` | Three-Tier Configuration Model, Locations, and Precedence | [Section 1.4](#14-three-tier-configuration-model-locations-and-precedence-strat-config-003) |
| `STRAT-CONFIG-004` | Entity Framing and Direct Header Fields | [Section 2.1](#21-entity-framing-and-direct-header-fields-strat-config-004) |
| `STRAT-CONFIG-005` | Top-Level Scope Blocks: Core Modules and Plugin Sections | [Section 2.2](#22-top-level-scope-blocks-core-modules-and-plugin-sections-strat-config-005) |
| `STRAT-CONFIG-006` | Fields, Typed Lists, Nested Sub-Blocks, and Empty-Omission Rules | [Section 2.3](#23-fields-typed-lists-nested-sub-blocks-and-empty-omission-rules-strat-config-006) |
| `STRAT-CONFIG-007` | Core Tier Policy Matrix and Platform Scope | [Section 3.1](#31-core-tier-policy-matrix-and-platform-scope-strat-config-007) |
| `STRAT-CONFIG-008` | Built-In Core Section Contracts | [Section 3.2](#32-built-in-core-section-contracts-strat-config-008) |
| `STRAT-CONFIG-009` | Plugin Scope Naming, Multi-Block Ownership, and Ruleset Integration | [Section 4.1](#41-plugin-scope-naming-multi-block-ownership-and-ruleset-integration-strat-config-009) |
| `STRAT-CONFIG-010` | Capability-Gated Plugin Access Control and Least-Privilege Read Policy | [Section 4.2](#42-capability-gated-plugin-access-control-and-least-privilege-read-policy-strat-config-010) |
| `STRAT-CONFIG-011` | Plugin Config Versioning, Graceful Degradation, and Orphan Cleanup | [Section 4.3](#43-plugin-config-versioning-graceful-degradation-and-orphan-cleanup-strat-config-011) |
| `STRAT-CONFIG-012` | Resource Bounds and Per-Plugin Anti-DoS Quotas | [Section 5.1](#51-resource-bounds-and-per-plugin-anti-dos-quotas-strat-config-012) |
| `STRAT-CONFIG-013` | Secret Hygiene and Security Invariants | [Section 5.2](#52-secret-hygiene-and-security-invariants-strat-config-013) |
| `STRAT-CONFIG-014` | Multi-Tier Resolution, Sparse Persistence, Atomic Transactions, and Canonical Ordering | [Section 5.3](#53-multi-tier-resolution-sparse-persistence-atomic-transactions-and-canonical-ordering-strat-config-014) |
| `STRAT-CONFIG-015` | NOM Sync Integration and Key-Wise Block Merge Extension | [Section 5.4](#54-nom-sync-integration-and-key-wise-block-merge-extension-strat-config-015) |
| `STRAT-CONFIG-ERR-001` | Config Error Codes | [Appendix A.1](#a1-config-error-codes-strat-config-err-001) |
| `STRAT-CONFIG-TRACE-001` | Normative Rule ID Index | [Appendix A.2](#a2-normative-rule-id-index-strat-config-trace-001) |

## Appendix B: Canonical Worked Examples *(Informative)*

All examples below conform byte-for-byte to `NOM Base 1.0.0` Canonical Serialization (`NOM-SER-002`).

### B.1 Device Configuration (`tier device`)

Stored at `<app_local_data_dir>/config.nom` (never synced):

```text
NOM 1.0.0

config 4kM9pQr2Tx 2026-12-05T12:00:00Z {
    config_spec 0.8.0
    tier device

    app 3xN9rT 2026-12-05T12:00:00Z {
        reduced_motion system
        window_frame custom
        window_header_mode pinned
    }

    editor 8pQr2m 2026-12-05T12:00:00Z {
        auto_format true
        auto_indent true
        tab_width 4
    }

    file-handling 7mK4nP 2026-12-05T12:00:00Z {
        handler 7z {
            action external
        }
        handler pdf {
            action plugin
            plugin_id app-pdf
        }
        handler zip {
            action external
        }
    }

    global 5vB7wZ 2026-12-05T12:00:00Z {
        language "en"
        theme dark
    }

    logging 2cFgHj 2026-12-05T12:00:00Z {
        enabled false
        include_plugins true
        level info
    }

    plugins 9wL6sD 2026-12-05T12:00:00Z {
        allow_external false
        wasm_enabled true
    }

    server 4tY8vB 2026-12-05T12:00:00Z {
        allow_remote_vault_switch false
        auto_start false
        bind_address "127.0.0.1:3847"
        mcp_enabled true
    }

    vaults 6hJ3kM 2026-12-05T12:00:00Z {
        active_id 8pQr2mK4nV
        vault 8pQr2mK4nV {
            path "/home/example-user/vaults/work"
        }
        vault 3xN9rT6wL2 {
            path "/home/example-user/vaults/personal"
        }
    }

    app-pdf::config 7rP2xQ 2026-12-05T12:00:00Z {
        default_zoom 100
        recent_tags "core" "guide"
    }

    sample::ui 4dN8sK 2026-12-05T12:00:00Z {
        bottom_panel_open true
        compact_layout false
    }
}
```

### B.2 Vault Shared Configuration (`tier vault_shared`)

Stored at `<vault>/.stratomicon/config.nom` (synced across devices via `NOM Sync 1.0.0`; contains only portable, non-secret, non-privilege settings):

```text
NOM 1.0.0

config 7nW3zKp8Qv 2026-12-05T12:10:00Z {
    config_spec 0.8.0
    tier vault_shared

    editor 5aB2cD 2026-12-05T12:05:00Z {
        tab_width 2
    }

    sync 9eF4gH 2026-12-05T12:00:00Z {
        tombstone_retention_days 45
    }

    sample::config 6jK8mN 2026-12-05T12:10:00Z {
        default_mode compact
        pinned_tags "alpha" "beta"
        refresh_seconds 30
        schema_version 1.0.0
        preset compact {
            accent_color "#6c757d"
            label "Compact"
            max_items 20
        }
        preset detailed {
            accent_color "#2b6cb0"
            label "Detailed"
            max_items 100
        }
    }
}
```

### B.3 Vault Local Override Configuration (`tier vault_local`)

Stored at `<app_local_data_dir>/vaults/8pQr2mK4nV/config.nom` (never synced; grants per-vault external plugin opt-in and hash-pinned WASM approval for one vault without exposing other vaults):

```text
NOM 1.0.0

config 9bR5mVx1Lc 2026-12-05T12:15:00Z {
    config_spec 0.8.0
    tier vault_local
    vault_id 8pQr2mK4nV

    app 2fG8hJ 2026-12-05T12:15:00Z {
        restore_workspace_state false
    }

    global 3pQ7rS 2026-12-05T12:15:00Z {
        theme light
    }

    plugins 8tU2vW 2026-12-05T12:15:00Z {
        allow_external true
        plugin app-pdf {
            enabled false
        }
        plugin sample {
            enabled true
            wasm_approved true
            wasm_approved_at 2026-12-05T12:15:00Z
            wasm_sha256 "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        }
    }
}
```

### B.4 Core `config` Ruleset and External Plugin Config Ruleset (`STRAT-RULESET 0.5.0`)

#### Core `config` Ruleset Excerpt (`origin = Core`, `verified_namespace = "core"`)

```text
NOM 1.0.0

ruleset 2cFgHjKlMn 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    description "Core config entity and built-in module section schemas."

    entity_rule ent-config 2026-12-05T12:00:00Z {
        directive config
        description "Stratomicon tiered configuration entity."
        blocks open
        allow_block app 0 1
        allow_block core 0 1
        allow_block editor 0 1
        allow_block file-handling 0 1
        allow_block global 0 1
        allow_block history 0 1
        allow_block link-handling 0 1
        allow_block logging 0 1
        allow_block plugins 0 1
        allow_block server 0 1
        allow_block sync 0 1
        allow_block vaults 0 1
        unknown_blocks preserve
        unknown_fields warn
        max_blocks 1024
        max_stmts 160
        field config_spec {
            name config_spec
            cardinality 1 1
            arg 1 {
                type enum
                values 0.8.0
            }
        }
        field tier {
            name tier
            cardinality 1 1
            arg 1 {
                type enum
                values device vault_shared vault_local
            }
        }
        field vault_id {
            name vault_id
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
    }

    block_rule blk-app 2026-12-05T12:00:00Z {
        directive app
        applies_to config
        max_stmts 128
        unknown_fields warn
        field context_menu_mode {
            name context_menu_mode
            cardinality 0 1
            arg 1 {
                type enum
                values classic radial_default radial_trigger
                default classic
            }
        }
        field radial_marking_mode {
            name radial_marking_mode
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
        field radial_menu_trigger {
            name radial_menu_trigger
            cardinality 0 1
            arg 1 {
                type string
                length 2 32
                default "ctrl+right-click"
            }
        }
        field reduced_motion {
            name reduced_motion
            cardinality 0 1
            arg 1 {
                type enum
                values no-preference reduce system
                default system
            }
        }
        field restore_workspace_state {
            name restore_workspace_state
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
        field window_frame {
            name window_frame
            cardinality 0 1
            arg 1 {
                type enum
                values custom native
                default custom
            }
        }
        field window_header_mode {
            name window_header_mode
            cardinality 0 1
            arg 1 {
                type enum
                values auto pinned
                default pinned
            }
        }
    }

    block_rule blk-global 2026-12-05T12:00:00Z {
        directive global
        applies_to config
        max_stmts 128
        unknown_fields warn
        field language {
            name language
            cardinality 0 1
            arg 1 {
                type string
                length 2 35
                default "en"
            }
        }
        field theme {
            name theme
            cardinality 0 1
            arg 1 {
                type enum
                values dark light system
                default dark
            }
        }
    }

    block_rule blk-editor 2026-12-05T12:00:00Z {
        directive editor
        applies_to config
        max_stmts 128
        unknown_fields warn
        field auto_format {
            name auto_format
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
        field auto_indent {
            name auto_indent
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
        field tab_width {
            name tab_width
            cardinality 0 1
            arg 1 {
                type int
                range 1 8
                default 4
            }
        }
        field word_wrap {
            name word_wrap
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
    }

    block_rule blk-file-handling 2026-12-05T12:00:00Z {
        directive file-handling
        applies_to config
        sub_blocks closed
        sub_block handler 0 128
        max_stmts 128
        unknown_fields reject
    }

    sub_block_rule sub-handler 2026-12-05T12:00:00Z {
        directive handler
        parent file-handling
        unknown_fields reject
        field action {
            name action
            cardinality 1 1
            arg 1 {
                type enum
                values external none plugin
            }
        }
        field plugin_id {
            name plugin_id
            cardinality 0 1
            arg 1 {
                type ident
                length 1 32
            }
        }
    }

    block_rule blk-link-handling 2026-12-27T00:00:00Z {
        directive link-handling
        applies_to config
        sub_blocks closed
        sub_block handler 0 2
        max_stmts 2
        unknown_fields reject
    }

    sub_block_rule sub-link-handler 2026-12-27T00:00:00Z {
        directive handler
        parent link-handling
        unknown_fields reject
        field action {
            name action
            cardinality 1 1
            arg 1 {
                type enum
                values external none plugin
            }
        }
        field plugin_id {
            name plugin_id
            cardinality 0 1
            arg 1 {
                type ident
                length 1 32
            }
        }
    }

    block_rule blk-plugins 2026-12-05T12:00:00Z {
        directive plugins
        applies_to config
        sub_blocks closed
        sub_block plugin 0 128
        max_stmts 128
        unknown_fields warn
        field allow_external {
            name allow_external
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field wasm_enabled {
            name wasm_enabled
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
    }

    sub_block_rule sub-plugin 2026-12-05T12:00:00Z {
        directive plugin
        parent plugins
        unknown_fields warn
        field enabled {
            name enabled
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
        field wasm_approved {
            name wasm_approved
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field wasm_sha256 {
            name wasm_sha256
            cardinality 0 1
            arg 1 {
                type string
                length 64 64
            }
        }
        field wasm_approved_at {
            name wasm_approved_at
            cardinality 0 1
            arg 1 {
                type utc_timestamp
            }
        }
        field approved_permissions {
            name approved_permissions
            cardinality 0 1
            arg rest {
                type enum
                values clipboard:read clipboard:write os:launch system_devices:manage system_devices:read system_fs:read system_fs:trash system_fs:write
                min_args 1
                max_args 8
            }
        }
        field permissions_sha256 {
            name permissions_sha256
            cardinality 0 1
            arg 1 {
                type string
                length 64 64
            }
        }
        field permissions_approved_at {
            name permissions_approved_at
            cardinality 0 1
            arg 1 {
                type utc_timestamp
            }
        }
    }
}
```

#### External Plugin Config Ruleset (`origin = External`, `verified_namespace = "sample"`)

```text
NOM 1.0.0

ruleset 6xYzAbCdEf 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace sample
    description "Sample external plugin configuration schema."

    block_rule cfg-sample 2026-12-05T12:00:00Z {
        directive sample::config
        applies_to config
        sub_blocks closed
        sub_block preset 0 32
        max_stmts 64
        unknown_fields preserve
        field schema_version {
            name schema_version
            cardinality 0 1
            arg 1 {
                type semver
                default 1.0.0
            }
        }
        field default_mode {
            name default_mode
            cardinality 0 1
            arg 1 {
                type enum
                values compact detailed
                default compact
            }
        }
        field refresh_seconds {
            name refresh_seconds
            cardinality 0 1
            arg 1 {
                type int
                range 5 3600
                default 30
            }
        }
        field pinned_tags {
            name pinned_tags
            cardinality 0 1
            arg rest {
                type string
                min_args 1
                max_args 64
                length 1 64
            }
        }
    }

    sub_block_rule sub-preset 2026-12-05T12:00:00Z {
        directive preset
        parent sample::config
        unknown_fields preserve
        field label {
            name label
            cardinality 1 1
            arg 1 {
                type string
                length 1 64
            }
        }
        field max_items {
            name max_items
            cardinality 1 1
            arg 1 {
                type int
                range 1 500
                default 50
            }
        }
        field accent_color {
            name accent_color
            cardinality 0 1
            arg 1 {
                type string
                length 4 9
            }
        }
    }

    block_rule cfg-sample-ui 2026-12-05T12:00:00Z {
        directive sample::ui
        applies_to config
        max_stmts 32
        unknown_fields preserve
        field bottom_panel_open {
            name bottom_panel_open
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field compact_layout {
            name compact_layout
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
    }
}
```

## Appendix C: Compatibility and Migration Notes *(Informative)*

### C.1 Backward Compatibility and Migration From `STRAT-CONFIG 0.9.0` to `0.10.0`

Upgrading from `STRAT-CONFIG 0.9.0` to `STRAT-CONFIG 0.10.0` is purely additive and requires zero automatic file rewrite:

1. **Unchanged On-Disk Schema Header:** Config files across all tiers retain `config_spec 0.8.0`. Existing `config.nom` files authored under `0.8.0` or `0.9.0` load cleanly without errors or file mutation.
2. **Additive Defaults, Sections, and Plugin Tier Targeting:**
   - `editor.word_wrap` (`portable`, `bool`) defaults to `false` when omitted.
   - `global.theme` adds enum member `system` alongside `dark` and `light`; omitted `global.theme` continues to resolve to `dark`.
   - `app.context_menu_mode` (`device_only`, enum `classic` | `radial_default` | `radial_trigger`) defaults to `classic` when omitted.
   - `app.radial_marking_mode` (`device_only`, `bool`) defaults to `true` when omitted.
   - `app.radial_menu_trigger` (`device_only`, validated lowercase pointer or keyboard trigger string) defaults to `"ctrl+right-click"` when omitted.
   - `app.reduced_motion` (`device_only`, enum `system` | `reduce` | `no-preference`) defaults to `system` when omitted.
   - `app.ribbon_order` (`device_only`, optional list of `1..=64` unique `<window|action>:<plugin_id>:<item_id>` strings) defaults to empty (omitted) and atomically removes entries owned by disabled plugins on policy changes.
   - `app.window_hover_focus` (`device_only`, `bool`) defaults to `false` when omitted.
   - `link-handling` (`device_only`) adds per-device overrides for inline external `url` and `local_path` links (`external` | `none` | `plugin`, defaulting to automatic active `link_handler` precedence or `external`).
   - `thumbnails` (`device_only`) adds per-device disposable thumbnail cache and source-size bounds (`max_cache_mb` `8..=2048` default `128`, `max_source_file_mb` `1..=512` default `50`).
   - `plugin_get_config`, `plugin_set_config_option`, and `plugin_remove_config_option` add optional explicit `tier: "device" | "vault_local"` targeting so plugins (such as `app-docs` bookmarks) can isolate per-vault local preferences in `<app_local_data_dir>/vaults/<vault_id>/config.nom` while honoring manifest `tier_policy device_only` restrictions.
3. **Canonical Token Form and Validation:** All new enum options serialize as canonical unquoted `BareWord` tokens (`theme system`, `reduced_motion no-preference`). Invalid enum strings or non-string values fail write and raw-save validation (`ConfigValidationFailed` / `CoreError::ConfigInvalidValue`), and writing `device_only` modules or `device_only` plugin config sections to `vault_local` or `vault_shared` fails tier enforcement (`ConfigTierForbidden` / `CoreError::ConfigScopeForbidden`).
4. **Downgrade Considerations:** If a `0.10.0` config file containing `global.theme system` is opened by an older `0.9.0` client, strict validation rejects `system` until changed to `dark` or `light`. Unknown `app.reduced_motion` fields are ignored harmlessly during `0.9.0` read-only load.

### C.2 Migration Mapping From Pre-1.0 `config.nom`

Hosts upgrading an existing pre-1.0 v0.1 `config.nom` perform a one-time atomic migration into `tier device` `STRAT-CONFIG` (retaining `config_spec 0.8.0` on disk):

| Pre-1.0 v0.1 Construct | `STRAT-CONFIG` Equivalent |
| :--- | :--- |
| Root `config { ... }` (no header) | `NOM 1.0.0` + `config <new_entity_id> <now_utc> { config_spec 0.8.0; tier device; ... }` |
| `section "<module>" { ... }` (except `file_handling`) | `<module> <new_block_id> <now_utc> { ... }` |
| `section "file_handling" { option "<ext>" "<val>" }` | `file-handling <new_block_id> <now_utc> { handler <ext> { action <external\|none\|plugin>; [plugin_id <id>] } }` |
| `plugin "<plugin_id>" { ... }` | `<plugin_id>::config <new_block_id> <now_utc> { ... }` |
| `option "<key>" <val>` | `<key> <val>` (enums such as `reduced_motion`, `window_frame`, `window_header_mode`, `theme`, `level` convert from `QuotedString` to `BareWord`) |
| `option_list "<key>" "a" "b"` (non-empty) | `<key> "a" "b"` |
| `option_list "<key>"` (empty) | Omitted (`NOM-GRAM-001`) |
| `plugins` `disabled` list entries | `plugin <id> { enabled false }` sub-blocks inside `plugins` |
| `plugins` `approved_external_wasm` list entries | Migrated to `PendingWasmApproval` (or pinned with computed `wasm_sha256` upon explicit re-verification so hash pinning is enforced) |
| `vaults` `vault_ids` + `<vault_id> "<path>"` | Ordered `vault <10-char Base62 vault_id> { path "<path>" }` sub-blocks inside `vaults` (remapping legacy `vlt-*` IDs and `active_id` to fresh 10-char Base62 IDs) |
