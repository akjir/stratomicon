# Stratomicon Plugin Architecture Specification

**Version:** 0.29.0
**Status:** Active (manifest wire header `plugin_spec 0.5.0`)
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Entity Directive:** `plugin`

This specification defines **Stratomicon Plugin (`STRAT-PLUGIN`)** on top of the `plugin_spec 0.5.0` manifest wire format, covering: **Per-Slot UI Entrypoints and Multi-Window Primitives** (optional `ui_slot.entry` and `ui_slot.styles` enabling zero-root-`ui` multi-slot plugins and slot-scoped entry/stylesheet overrides, `shell.mountWindowSlot` declarative window slot mounting, `windowShell.registerStateProvider` per-window state capture/restore, and host-routed idempotent commands with `routing: "focused_window" | "spawn_or_focus"`), **First-Class Plugin Dependencies** (`requires <plugin_id...>` with `MAX_MANIFEST_DEPENDENCIES = 16`, cycle-safe least fixed-point evaluation, `PluginStatus::DisabledByDependency`, and `missingDependencies` on `PluginDescriptor`), **File-Handler Window Routing** (`file_handler.window_slot` paired with `ui_slot` `region window` and authoritative Shell routing via `CoreApi::open_vault_file`), **Registrable External Link Handlers** (`link_handler` manifest blocks targeting `url` and/or `local_path` paired with `window_slot`, `CoreApi::list_link_handlers` / `set_link_handler`, authoritative `shell.openExternalLink`, and `onOpenLink` / host-only `"shell:open-link"` delivery), **Strict External-Plugin Parity for Optional Core Block/Ruleset Plugins** (both `origin external` and optional `origin core` with `required false` enforce `<plugin_id>::<noun>` handler directives and `(RulesetOrigin::External, plugin.id)` compilation), **Unified Command Palette Registration** (`context.shell.registerCommand(spec)` across Core plugins and sandboxed External plugins over `plugin-bridge/1` `"shell.registerCommand"` / `"shell.unregisterCommand"` / host-only `"shell:command-run"`, capped at `MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32` with automatic unload revocation and spoof-blocking in `shell.emit`), **Reduced-Motion Sandbox Propagation** (`motion` field in `host:init.themeSnapshot` and `theme:changed` sandbox payloads synchronized onto iframe `documentElement` datasets), **In-Place Sandbox Crash-Card Recovery** (`"Retry plugin"` button and `handle.retry()` with monotonic `sessionGeneration` invalidation and zero tile-reparenting), **Cross-Window Typed Data Transfer** (`windowContext.windowShell.startDrag` and `registerDropTarget` with strict default-deny opt-in, two-stage privacy, standard `stratomicon/*` and `plugin:<id>/<name>` types, Top Bar workspace hover-switch, and `plugin-bridge/1` transfer brokering under `STRAT-PLUGIN-024`), **Unified Host-Brokered Shell Clipboard** (`clipboard:read` and `clipboard:write` host permissions with non-revocable built-in Core grants and hash-pinned External approval, typed `ClipboardItem`/`ClipboardData` representations, native OS SHA-256 fingerprint sync and lazy hydration, `context.shell.clipboard` + `windowShell.registerClipboardTarget` + `context.clipboard` for `.nom` handlers, registrable contextual `Paste as` actions, and full `plugin-bridge/1` iframe parity under `STRAT-PLUGIN-025`), and **Central Thumbnails, `thumbnail_provider` Manifest Block, and Tier B Previews** (`thumbnail_provider` manifest declarations with `extensions`, `mime_types`, `wasm_command`, `priority`, and `supports_system_files`, WASM ABI v2 `render_thumbnail` contract with pure-Rust PNG encoding, deterministic precedence over native OS thumbnail backends, animated safe raster passthrough, and `context.thumbnails` / `context.previews` parity across Core plugins and `<iframe sandbox="allow-scripts">` over `plugin-bridge/1` under `STRAT-PLUGIN-026`), and **Isolated Per-Plugin Secret Storage** (`secrets:read` and `secrets:write` host-privileged permissions with non-revocable Core grants, hash-pinned External approval, zero `write -> read` implication, immutable host-bound `pluginId`, injective `v1:plugin:<plugin_id>:<scope>:...` OS keyring isolation, bounded zero-disk RAM emergency fallback, and Tauri-IPC-only enforcement under `STRAT-PLUGIN-027`). It preserves all Tile Window Shell regions (`window`, `top_bar`, `ribbon_action`, `settings`), single-window vs multi-window `window_mode`, Core-only `placement bottom`, `global_read_domains`, `global_write_domains`, and `sync:manage`, capability-based `capabilities nom_entity_host` / `vault_file_host` routing, `min_width`/`min_height` constraints, **Host-Guest WASM ABI v2** (`WASM_ABI_VERSION = 2`) streaming file host imports and bounded LRU compiled-module caching, zero-read `304 Not Modified` / HTTP `Range` (`206`/`416`) plugin asset delivery, hash-pinned per-plugin desktop host-permission approvals (`system_fs:*`, `os:launch`), isolated `<iframe sandbox="allow-scripts">` execution over `plugin-bridge/1` `MessageChannel` RPC, zero-code declarative `.nom` views (`STRAT-PLUGIN-021`), four-axis `PluginTrustProfile` risk classifications, `vendor/` offline third-party asset governance, built-in `context.ui` injection, equal directory and `.nomp` package parity, `SemVer 2.0.0` precedence, canonical `stratomicon-plugin-sha256-v1` integrity hashing, `STRAT-RULESET` active-plugin-only recompilation, `STRAT-CONFIG` unified domain-scoped Settings Store (`settings:read`, `settings:write`, `config_section.storage_bucket`), `.nom` entity/block Web Component dispatch, four-stage non-`.nom` file routing, and declarative/programmatic sync contracts.

Base lexical syntax, four-level structural framing, Base62 IDs, UTC timestamps, and canonical serialization are defined in [NOM Base 1.0.0](nom-base-spec.md). Declarative meta-schema compilation and read-only validation are defined in [STRAT-RULESET](strat-ruleset-spec.md). Three-tier configuration persistence and least-privilege mediation are defined in [STRAT-CONFIG](strat-config-spec.md). App Shell chrome, layout, and frontend sandbox mechanics are defined in [UI Framework](strat-ui-framework-spec.md). Future `crates/stratomicon-sync` WebDAV transport internals and extended host capabilities beyond UI Framework and WASM ABI v2 remain outside this specification.

## Table of Contents

- [1. Scope, Conformance, and Runtime-Only Plugin Model](#1-scope-conformance-and-runtime-only-plugin-model)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-PLUGIN-001`)](#12-normative-conventions-dependencies-and-rule-identifiers-strat-plugin-001)
  - [1.3 Conformance Roles (`STRAT-PLUGIN-002`)](#13-conformance-roles-strat-plugin-002)
  - [1.4 Runtime-Only Equal Package Model: Directory and `.nomp` (`STRAT-PLUGIN-003`)](#14-runtime-only-equal-package-model-directory-and-nomp-strat-plugin-003)
- [2. `plugin` Entity Format (`plugin.nom`)](#2-plugin-entity-format-pluginnom)
  - [2.1 Entity Framing, Identifiers, and Direct Header Fields (`STRAT-PLUGIN-004`)](#21-entity-framing-identifiers-and-direct-header-fields-strat-plugin-004)
  - [2.2 Top-Level Manifest Blocks (`STRAT-PLUGIN-005`)](#22-top-level-manifest-blocks-strat-plugin-005)
  - [2.3 Normative Manifest Schema Reference and Bounds (`STRAT-PLUGIN-006`)](#23-normative-manifest-schema-reference-and-bounds-strat-plugin-006)
- [3. Package Layout, `.nomp` Container, Discovery, and Integrity](#3-package-layout-nomp-container-discovery-and-integrity)
  - [3.1 Canonical Package Layout and Relative Path Rules (`STRAT-PLUGIN-007`)](#31-canonical-package-layout-and-relative-path-rules-strat-plugin-007)
  - [3.2 `.nomp` ZIP Container Subset and Security Bounds (`STRAT-PLUGIN-008`)](#32-nomp-zip-container-subset-and-security-bounds-strat-plugin-008)
  - [3.3 Discovery, `SemVer 2.0.0` Precedence, and Origin Isolation (`STRAT-PLUGIN-009`)](#33-discovery-semver-200-precedence-and-origin-isolation-strat-plugin-009)
  - [3.4 Canonical SHA-256 Digest and Core Plugin Whitelist (`STRAT-PLUGIN-010`)](#34-canonical-sha-256-digest-and-core-plugin-whitelist-strat-plugin-010)
- [4. Risk Model, Trust Policy, Lifecycle, and Capabilities](#4-risk-model-trust-policy-lifecycle-and-capabilities)
  - [4.1 Execution Model, Technical Isolation, Code Auditability, and Risk Levels (`STRAT-PLUGIN-011`)](#41-execution-model-technical-isolation-code-auditability-and-risk-levels-strat-plugin-011)
  - [4.2 Trust Policy, Hash-Pinned External WASM Approval, and Lifecycle Status (`STRAT-PLUGIN-012`)](#42-trust-policy-hash-pinned-external-wasm-approval-and-lifecycle-status-strat-plugin-012)
  - [4.3 Capability Permissions and Defense-in-Depth Enforcement (`STRAT-PLUGIN-013`)](#43-capability-permissions-and-defense-in-depth-enforcement-strat-plugin-013)
- [5. Ecosystem Integration: Rulesets, Configuration, UI, Routing, Sync, and WASM](#5-ecosystem-integration-rulesets-configuration-ui-routing-sync-and-wasm)
  - [5.1 `STRAT-RULESET 0.5.0` Delivery and Active-Plugin-Only Recompilation (`STRAT-PLUGIN-014`)](#51-strat-ruleset-050-delivery-and-active-plugin-only-recompilation-strat-plugin-014)
  - [5.2 `STRAT-CONFIG` Unified Settings Ownership and `config_section` Declarations (`STRAT-PLUGIN-015`)](#52-strat-config-unified-settings-ownership-and-config_section-declarations-strat-plugin-015)
  - [5.3 App Shell UI, Asset Delivery, and Four-Stage File Routing (`STRAT-PLUGIN-016`)](#53-app-shell-ui-asset-delivery-and-four-stage-file-routing-strat-plugin-016)
  - [5.4 Declarative Sync Rules and Programmatic Sync Hooks (`STRAT-PLUGIN-017`)](#54-declarative-sync-rules-and-programmatic-sync-hooks-strat-plugin-017)
  - [5.5 Sandboxed WASM Runtime and Host-Guest ABI v2 (`STRAT-PLUGIN-018`)](#55-sandboxed-wasm-runtime-and-host-guest-abi-v2-strat-plugin-018)
  - [5.6 `.nom` Entity/Block Handlers and Core Vault Seeds (`STRAT-PLUGIN-019`)](#56-nom-entityblock-handlers-and-core-vault-seeds-strat-plugin-019)
  - [5.7 Disposable Per-Vault Plugin Session State (`STRAT-PLUGIN-020`)](#57-disposable-per-vault-plugin-session-state-strat-plugin-020)
  - [5.8 Zero-Code Declarative `.nom` Views (`STRAT-PLUGIN-021`)](#58-zero-code-declarative-nom-views-strat-plugin-021)
  - [5.9 Isolated External UI `<iframe>` Sandbox and `plugin-bridge/1` RPC Protocol (`STRAT-PLUGIN-022`)](#59-isolated-external-ui-iframe-sandbox-and-plugin-bridge1-rpc-protocol-strat-plugin-022)
  - [5.10 Unified Command Palette Registration (`context.shell.registerCommand`, `STRAT-PLUGIN-023`)](#510-unified-command-palette-registration-contextshellregistercommand-strat-plugin-023)
  - [5.11 Cross-Window Typed Data Transfer (`STRAT-PLUGIN-024`)](#511-cross-window-typed-data-transfer-strat-plugin-024)
  - [5.12 Unified Host-Brokered Shell Clipboard (`STRAT-PLUGIN-025`)](#512-unified-host-brokered-shell-clipboard-strat-plugin-025)
  - [5.13 Central Thumbnails, `thumbnail_provider` Manifest Block, and Tier B Previews (`STRAT-PLUGIN-026`)](#513-central-thumbnails-thumbnail_provider-manifest-block-and-tier-b-previews-strat-plugin-026)
  - [5.14 Isolated Per-Plugin Secret Storage (`context.secrets`, `STRAT-PLUGIN-027`)](#514-isolated-per-plugin-secret-storage-contextsecrets-strat-plugin-027)
- [6. Compatibility and Migration Notes (`plugin_spec 0.5.0`)](#6-compatibility-and-migration-notes-plugin_spec-050)
- [Appendix A: Error Codes and Normative Rule ID Index](#appendix-a-error-codes-and-normative-rule-id-index)
  - [A.1 Plugin Runtime Error Codes (`STRAT-PLUGIN-ERR-001`)](#a1-plugin-runtime-error-codes-strat-plugin-err-001)
  - [A.2 Normative Rule ID Index (`STRAT-PLUGIN-TRACE-001`)](#a2-normative-rule-id-index-strat-plugin-trace-001)
- [Appendix B: Canonical Worked Examples and Core `plugin` Ruleset *(Informative)*](#appendix-b-canonical-worked-examples-and-core-plugin-ruleset-informative)
  - [B.1 Mandatory Core Shell UI Plugin (`app-docs`)](#b1-mandatory-core-shell-ui-plugin-app-docs)
  - [B.2 Optional Core Multi-Window File-Handler and WASM Plugin (`app-pdf`)](#b2-optional-core-multi-window-file-handler-and-wasm-plugin-app-pdf)
  - [B.3 External Multi-Window Plugin With Ruleset and Config Section Metadata (`board-view`)](#b3-external-multi-window-plugin-with-ruleset-and-config-section-metadata-board-view)
  - [B.4 Core `plugin` Manifest Ruleset (`STRAT-RULESET 0.5.0`)](#b4-core-plugin-manifest-ruleset-strat-ruleset-050)

## 1. Scope, Conformance, and Runtime-Only Plugin Model

`STRAT-PLUGIN` (manifest wire header `plugin_spec 0.5.0`) defines how Stratomicon plugins are authored, packaged, verified, enabled, isolated, and integrated with `NOM Base 1.0.0`, `STRAT-RULESET`, `STRAT-CONFIG`, the three-region Tile Window Shell, Unified Command Palette registration, `.nom` entity and block UI dispatch, non-`.nom` file dispatch, desktop host capabilities, sync contracts, and sandboxed WebAssembly ABI v2.

### 1.1 Design Principles

1. **First-Class `NOM Base 1.0.0` Manifests:** Every `plugin.nom` manifest is a valid `NOM 1.0.0` `plugin` Entity decoded strictly by the shared `NOM Base 1.0.0` parser (`stratomicon-library`). Bespoke pre-1.0 manifest lexers and syntax are removed without legacy compatibility shims.
2. **Fail-Closed Security Manifests:** Unlike open user knowledge documents, `plugin.nom` uses a closed block set and rejects unknown fields, unknown blocks, duplicate singleton blocks, invalid relative paths, and unverified origin claims at parse or load time.
3. **Runtime-Only Transport Independence:** No plugin is compiled into `stratomicon-core`, `stratomicon-server`, or `stratomicon-app` runtime logic. The plugin runtime crate (`stratomicon-plugin`) has zero dependencies on Tauri, `axum`, `SQLite`, or `stratomicon-core`.
4. **Equal Directory and `.nomp` Parity:** Unpacked directories and packaged `.nomp` ZIP archives share one read-only virtual package interface, identical SHA-256 package digests (`stratomicon-plugin-sha256-v1`), identical `SemVer 2.0.0` precedence, and zero temporary disk extraction.
5. **Strict Namespace Alignment:** Every `<plugin_id>` obeys `[a-z][a-z0-9-]{0,31}` with zero underscores (`_`) and MUST NOT equal `"core"`, guaranteeing collision-free ownership across `STRAT-RULESET` namespaces (`<plugin_id>::*`) and `STRAT-CONFIG` scopes (`<plugin_id>::<section>`).
6. **Active-Plugin-Only Capability Activation:** Disabled, unapproved, or rejected plugins never serve UI assets, never route files, never contribute sync rules, never execute WASM, and never activate `STRAT-RULESET` schemas.

### 1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-PLUGIN-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

This specification depends normatively on:

- **[NOM Base 1.0.0](nom-base-spec.md):** `NOM-COMPAT-001`, `NOM-MODEL-001` to `NOM-MODEL-003`, `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-GRAM-002`, `NOM-ID-001`, `NOM-ID-002`, `NOM-TYPE-001`, `NOM-VAL-001`, `NOM-VAL-002`, and `NOM-ERR-001`.
- **[STRAT-RULESET 0.5.0](strat-ruleset-spec.md):** `STRAT-RULESET-003`, `STRAT-RULESET-008`, `STRAT-RULESET-010`, `STRAT-RULESET-011`, and `STRAT-RULESET-016` (for active-plugin-only ruleset compilation, token-form-aware primitive types, and namespace prefix isolation).
- **[STRAT-CONFIG](strat-config-spec.md):** `STRAT-CONFIG-005`, `STRAT-CONFIG-007` to `STRAT-CONFIG-010`, and `STRAT-CONFIG-012` (for `global:plugins` trust policy storage, hash-pinned `wasm_sha256` / `permissions_sha256`, isolated `plugin:<id>` spaces, Global Store domain ACLs, zero-cross-plugin isolation, and anti-DoS byte quotas).
- **[UI Framework 0.2.0](strat-ui-framework-spec.md):** Three-region Tile Window Shell (`window`, `top_bar`, `ribbon_action`, `settings`), single-window vs multi-window lifecycle, per-window `WindowShell` drawers, Core-only `placement bottom`, entity-blind `capabilities nom_entity_host` routing, `context.ui`, `context.systemFs`, `context.signal`, hash-scoped `?v=<sha12>` asset URLs, lazy handler teardown, and frontend sandbox enforcement.
- **[Diagnostic Logging 0.2.0](strat-logging-spec.md):** Core-only `log:read`/`log:manage`, verified `PLUGIN:<id>` attribution, per-plugin rate limiting, and secret redaction.

Cohesive normative rules carry chapter-independent identifiers of the form `STRAT-PLUGIN-*`, indexed in [Appendix A.2](#a2-normative-rule-id-index-strat-plugin-trace-001). Moving or renumbering sections MUST NOT alter locked Rule IDs, and Rule IDs MUST NOT be reassigned to unrelated semantics.

### 1.3 Conformance Roles (`STRAT-PLUGIN-002`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role without weakening mandatory checks, error codes, security boundaries, or bounds:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Manifest Reader** | Decode a `plugin.nom` `NOM 1.0.0` `FileNode`, verify `plugin_spec 0.5.0`, `<plugin_id>`, direct fields, closed Top-Level Blocks, path rules, namespace prefixes, and semantic cross-field invariants without disk side effects. | `NOM Base` **Base Reader** (`NOM-CONF-001`); Sections 1.2 to 1.4, 2, 3.1; Appendix A.1 |
| **Package Loader** | Discover unpacked directories and `.nomp` ZIP archives, enforce ZIP security bounds, resolve `SemVer 2.0.0` and format precedence, compute `stratomicon-plugin-sha256-v1` digests, verify Core whitelists, and read bounded assets and rulesets without temporary extraction. | **Manifest Reader**; Section 3; Appendix A.1 |
| **Trust and Policy Engine** | Classify plugin risk (`Low`/`Medium`/`High`), evaluate `PluginTrustPolicy` with hash-pinned external WASM approval, lock `required` Core plugins, enforce capability permissions, and apply atomic reloads. | **Package Loader**; Section 4; Appendix A.1 |
| **Ecosystem Integrator** | Compile active-plugin-only `STRAT-RULESET 0.5.0` registries, enforce `STRAT-CONFIG` settings isolation and mediation, route non-`.nom` vault files, dispatch `.nom` entity/block handlers and Core vault seeds, serve contained UI assets, and bridge sync contracts. | **Trust and Policy Engine**; `STRAT-RULESET` **Ruleset Compiler** (`STRAT-RULESET-002`); `STRAT-CONFIG` **Plugin Settings Mediator** (`STRAT-CONFIG-002`); Sections 5.1 to 5.4, 5.6; Appendix A.1 |
| **WASM Sandbox Host *(Optional)*** | Execute declared plugin commands and sync hooks inside a fuel-metered, memory-bounded `wasmi` interpreter implementing Host-Guest ABI v2 with read-only streaming file slice imports and bounded LRU compiled-module caching. | **Trust and Policy Engine**; Sections 5.4, 5.5; Appendix A.1 |

### 1.4 Runtime-Only Equal Package Model: Directory and `.nomp` (`STRAT-PLUGIN-003`)

Stratomicon plugins are standalone runtime artifacts built and distributed independently from Stratomicon binaries. Two package representations MUST be supported as equal first-class formats across Windows, Linux, and Android:

1. **Unpacked Directory (`PluginPackageFormat::Directory`):** `<plugins-dir>/<folder>/` containing a regular, non-symlink `plugin.nom` directly at its root.
2. **Packaged Archive (`PluginPackageFormat::Archive`):** `<plugins-dir>/<name>.nomp`, a bounded PKWARE ZIP archive (file extension `.nomp`, MIME type `application/vnd.stratomicon.plugin+zip`) containing `plugin.nom` directly at its archive root.
3. **Virtual Package Parity:**
   - Packing all runtime files of a valid unpacked plugin directory (with `plugin.nom` at archive root) yields a valid `.nomp` archive with the exact same `stratomicon-plugin-sha256-v1` digest.
   - Extracting a valid `.nomp` archive into a directory yields a valid unpacked plugin directory with the exact same digest.
   - Hosts MUST read `plugin.nom`, `rulesets/*.nom`, UI assets (`ui/*`, `assets/*`), and `.wasm` binaries directly from either a directory or a `.nomp` archive in bounded memory without extracting `.nomp` archives to temporary disk paths.
   - Manifest validation, risk classification, trust policy, ruleset activation, config tier policies, file-handler routing, asset serving, and WASM execution MUST behave identically for both formats.
4. **In-Memory Synthetic Format (`PluginPackageFormat::Inline`):** Test harnesses and embedded host unit tests MAY register validated in-memory `PluginManifest` values with optional in-memory WASM bytes and inline ruleset sources; `Inline` registrations have no on-disk package root and report `package_sha256 = None`.

## 2. `plugin` Entity Format (`plugin.nom`)

Every `plugin.nom` manifest is a valid `NOM 1.0.0` file whose root Entity directive is `plugin`.

### 2.1 Entity Framing, Identifiers, and Direct Header Fields (`STRAT-PLUGIN-004`)

A conforming `plugin.nom` file MUST satisfy all `NOM Base 1.0.0` rules (`NOM-COMPAT-001` through `NOM-VAL-002`) plus the following entity framing and header rules:

1. **Raw Size Bound:** Raw UTF-8 input MUST NOT exceed `MAX_MANIFEST_BYTES` (`262_144` bytes / `256 KiB`), checked before Layer 1 decoding (`ManifestFileTooLarge`).
2. **Base Version Header (`NOM-COMPAT-001`):** Statement 1 MUST be exact `NOM 1.0.0`. Any `NOM Base 1.0.0` lexical, framing, identifier, timestamp, or bound failure MUST fail with `ManifestNomBase` carrying the underlying `NomBaseError` code and 1-based `(line, column)`.
3. **Root Entity Header:** `file_node.entity.directive` MUST equal exact `"plugin"` (`ManifestInvalidEntity` otherwise). `<entity_id>` is a valid 10-char Base62 identifier (`NOM-ID-001`) identifying the manifest entity; `<modified_utc>` is a valid UTC timestamp (`NOM-TYPE-001`). Neither the root `plugin` entity nor any Top-Level Manifest Block MAY declare `NOM Base 1.0.0` header attributes (`ManifestInvalidValue`).
4. **Optional `deleted` Tombstones:** If `file_node.deleted` is non-empty, the Manifest Reader MUST accept and ignore `file_node.deleted` (`NOM-MODEL-001`).
5. **Canonical `<plugin_id>` Syntax:** Every plugin identifier (`id` direct field) MUST satisfy all three rules (`InvalidIdentifier` on violation):
   - Length `1..=32` ASCII bytes (`MAX_PLUGIN_ID_BYTES = 32`);
   - Matches `[a-z][a-z0-9-]{0,31}` (lowercase ASCII letters, digits, and hyphens `-`; underscores `_` are **forbidden**);
   - MUST NOT equal exact `"core"` (reserved exclusively as the Core ruleset namespace under `STRAT-RULESET-010` and forbidden as a plugin config prefix under `STRAT-CONFIG-005`).
   Canonical plugin identity ALWAYS comes from the `id` direct field inside `plugin.nom`, never from the enclosing folder name or `.nomp` filename.
6. **Direct Entity Fields (`depth == 1`):** All direct Entity Fields precede Top-Level Blocks (`NOM-GRAM-001`). Only the eleven fields below are permitted; any unrecognized direct Field MUST fail with `ManifestUnexpectedDirective`, and any repeated direct Field MUST fail with `ManifestDuplicateField`:

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `plugin_spec` | `1..=1` (Required) | 1 `BareWord` | MUST equal exact `0.5.0`. Missing field, wrong arity, wrong token form, or any other value (including legacy `0.4.0`) MUST fail with `UnsupportedPluginSpec`. |
| `id` | `1..=1` (Required) | 1 `BareWord` | Canonical `<plugin_id>` matching `[a-z][a-z0-9-]{0,31}` and `!= "core"`. Missing field fails with `ManifestMissingField("id")`; wrong arity, wrong token form, or invalid syntax fails with `InvalidIdentifier`. |
| `name` | `1..=1` (Required) | 1 `QuotedString` | Human-readable Sentence-case display name (`1..=128` Unicode scalars, non-blank after trimming). Missing field fails with `ManifestMissingField("name")`; empty/blank or wrong form fails with `ManifestInvalidValue`; `> 128` scalars fails with `ManifestLimitExceeded`. |
| `version` | `1..=1` (Required) | 1 `BareWord` | Strict `SemVer 2.0.0` (`1..=128` ASCII bytes, `STRAT-RULESET-008`). Missing field fails with `ManifestMissingField("version")`; wrong arity, wrong token form, or invalid `SemVer 2.0.0` syntax fails with `InvalidVersion`. |
| `origin` | `1..=1` (Required) | 1 `BareWord` | Exact `core` or `external`. Missing field fails with `ManifestMissingField("origin")`; wrong arity, wrong token form, or other value fails with `ManifestInvalidValue`. Verified against loader provenance (`STRAT-PLUGIN-009`). |
| `description` | `0..=1` (Optional) | 1 `QuotedString` | Concise factual English description (`1..=512` Unicode scalars when present; empty `""` or wrong form fails with `ManifestInvalidValue`; `> 512` scalars fails with `ManifestLimitExceeded`). Defaults to empty string in descriptors when omitted. |
| `required` | `0..=1` (Optional) | 1 `BareWord` (`bool`) | Exact `true` or `false` (default `false`). Marks a bundled Core plugin as mandatory and always active. Declaring `required true` (or any other Core-only feature: `global_read_domains`, `global_write_domains`, `ui_slot.placement == bottom`, `vault_seed`, `log:read`, `log:manage`, `sync:manage`) with `origin external` MUST fail immediately with `OriginMismatch`; declaring `required true` with `wasm { mode required }` or non-empty `requires` MUST fail with `ManifestInvalidValue`. |
| `requires` | `0..=1` (Optional) | `1..=16` unique `BareWord`s | Canonical `<plugin_id>` tokens declaring hard runtime prerequisites (`len <= MAX_MANIFEST_DEPENDENCIES` (`16`, `ManifestLimitExceeded`)). Each token MUST satisfy `<plugin_id>` syntax (`InvalidIdentifier`), MUST NOT equal `"core"`, MUST NOT reference the plugin itself, and MUST NOT repeat (`ManifestInvalidValue`). Mandatory Core plugins (`required true`) MUST NOT declare `requires` (`ManifestInvalidValue`). |
| `permissions` | `0..=1` (Optional) | `1..=32` unique `BareWord`s | Capability tokens drawn strictly from `clipboard:read`, `clipboard:write`, `file:read`, `file:write`, `log:manage`, `log:read`, `network:external`, `os:launch`, `secrets:read`, `secrets:write`, `settings:read`, `settings:write`, `sync:manage`, `sync:rules`, `system_devices:manage`, `system_devices:read`, `system_fs:read`, `system_fs:trash`, `system_fs:write`, `wasm:execute`. Omit field when requesting zero permissions (`NOM-GRAM-001`). Enforce `len <= MAX_MANIFEST_PERMISSIONS` (`32`, `ManifestLimitExceeded`) before validating tokens; duplicate or unknown tokens or quoted forms fail with `ManifestInvalidValue`. |
| `global_read_domains` | `0..=1` (Optional, Core-Only) | `1..=8` unique `BareWord`s | Core-only Global Store domains (`app`, `core`, `editor`, `global`, `history`, `logging`, `sync`, `thumbnails`) readable by this verified Core plugin via `settings:read` in addition to public domains (`global`, `editor`). Declaring `global_read_domains` on `origin external` MUST fail immediately with `OriginMismatch`; requires `settings:read`; duplicate or unknown domain tokens fail with `ManifestInvalidValue`. Never grants cross-plugin access or access to host-only `plugins`/`vaults`. |
| `global_write_domains` | `0..=1` (Optional, Core-Only) | `1..=8` unique `BareWord`s | Core-only Global Store domains (`editor`, `history`, `logging`, `sync`) writable by this verified Core plugin via `settings:write` (`CoreApi::plugin_settings_set` / `set_batch` / `remove`). Declaring `global_write_domains` on `origin external` MUST fail immediately with `OriginMismatch`; requires `settings:write`; duplicate or unknown domain tokens fail with `ManifestInvalidValue`. Never grants cross-plugin access or writes to host-only `plugins`/`vaults`. |

### 2.2 Top-Level Manifest Blocks (`STRAT-PLUGIN-005`)

Inside `plugin <entity_id> <modified_utc> { ... }`, every Top-Level Block (`depth == 2` body, carrying unique sibling `<block_id>` and `<modified_utc>` per `NOM-MODEL-002` and `NOM-ID-002`) MUST use one of exactly thirteen closed directives: `ui`, `ui_slot`, `file_handler`, `link_handler`, `thumbnail_provider`, `entity_handler`, `block_handler`, `wasm`, `sync`, `ruleset_file`, `config_section`, `vault_seed`, or `view_file`.

- Any unrecognized Top-Level Block directive MUST fail with `ManifestUnexpectedDirective`.
- Any Nested Sub-Block inside any Top-Level Block (`depth == 3 > MAX_MANIFEST_DEPTH`) MUST fail with `ManifestMaxDepthExceeded`.
- Any unrecognized Field inside a Top-Level Block MUST fail with `ManifestUnexpectedDirective`, and any repeated Field inside the same Top-Level Block MUST fail with `ManifestDuplicateField`.
- Each Top-Level Block's `<block_id>` serves strictly as its `NOM Base 1.0.0` block identity (avoiding collisions across block types), while logical names (`ui_slot.id`, `config_section.section`, `ruleset_file.path`) are explicit direct Fields.

#### 1. `ui <block_id> <modified_utc> { ... }` *(Optional Singleton, `0..=1`)*

Declares the plugin's vanilla ES-module JavaScript UI entry point. A second `ui` block in the same manifest MUST fail with `ManifestDuplicateBlock`:

- `entry "<relative_path>"` *(Required, `1..=1`, 1 `QuotedString`)*: Valid relative plugin path (`STRAT-PLUGIN-007`) ending in `.js` or `.mjs` (ASCII case-insensitive).
- `styles "<relative_path>"` *(Optional, `0..=1`, 1 `QuotedString`)*: Valid relative plugin path (`STRAT-PLUGIN-007`) ending in `.css` (ASCII case-insensitive).
- `tag_name <custom_element_tag>` *(Optional, `0..=1`, 1 `BareWord`)*: Valid lowercase custom HTML element tag matching `[a-z][a-z0-9-]*-[a-z0-9-]*[a-z0-9]` (`3..=64` bytes). REQUIRED when the manifest declares one or more `file_handler` blocks and zero `ui_slot` blocks (`ManifestMissingField("tag_name")`). Not required for plugins declaring only `entity_handler` or `block_handler` blocks (each of which declares its own `tag_name`).

#### 2. `ui_slot <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=32`)*

Declares a contribution to Stratomicon's Tile Window Shell (`MAX_MANIFEST_UI_SLOTS = 32`, `ManifestLimitExceeded` if exceeded):

- `id <slot_id>` *(Required, `1..=1`, 1 `BareWord`)*: Valid lowercase slot identifier matching `[a-z][a-z0-9_-]{0,63}`, unique across all `ui_slot` blocks in the same manifest (`ManifestInvalidValue` on syntax failure or duplicate `id`).
- `region <region>` *(Required, `1..=1`, 1 `BareWord`)*: One of exactly four Tile Shell regions:
  - `window`: A spawnable Tile Window Type mounted inside its own `WindowShell` on the Tiling Stage (`Region C`), with an optional Ribbon launcher (`Region A`) and opt-in per-window Left/Right/Bottom drawers registered dynamically through `windowContext.windowShell.registerDrawerView(...)`.
  - `top_bar`: A compact status, sync, or conflict pill mounted in the Top Bar right cluster (`Region B`).
  - `ribbon_action`: A standalone Ribbon launcher action not backed by a dedicated window type.
  - `settings`: A section panel inside the Shell Settings modal.
- `title "<label>"` *(Required, `1..=1`, 1 `QuotedString`)*: Non-blank Sentence-case display label or tooltip (`1..=128` Unicode scalars).
- `icon <icon_token>` *(Optional, `0..=1`, 1 `BareWord`)*: Validated lowercase icon token matching `[a-z][a-z0-9_-]{0,63}` (used in Ribbon, Window Header, and Fast Switcher).
- `tag_name <custom_element_tag>` *(Optional, `0..=1`, 1 `BareWord`)*: Valid lowercase custom HTML element tag (`3..=64` bytes).
- `entry "<relative_path>"` *(Optional, `0..=1`, 1 `QuotedString`)*: Valid relative plugin path (`STRAT-PLUGIN-007`) ending in `.js` or `.mjs` (ASCII case-insensitive). Overrides `ui.entry` for this slot and allows multi-slot plugins to omit a top-level `ui` block when every declared `ui_slot` declares its own `entry`. Every declared `ui_slot` MUST have either a top-level `ui` block or its own `entry` (`ManifestMissingField("entry")` otherwise); invalid extensions, traversal/excluded paths, or duplicate `entry` fields fail with `InvalidRelativePath` or `ManifestDuplicateField`.
- `styles "<relative_path>"` *(Optional, `0..=1`, 1 `QuotedString`)*: Valid relative plugin path (`STRAT-PLUGIN-007`) ending in `.css` (ASCII case-insensitive). Overrides `ui.styles` for this slot; invalid extensions, traversal/excluded paths, or duplicate `styles` fields fail with `InvalidRelativePath` or `ManifestDuplicateField`.
- `window_mode <mode>` *(Optional, `0..=1`, 1 `BareWord`: `single` | `multi`; default `multi`)*: Permitted only when `region == window` (`ManifestInvalidValue` on other regions). `multi` allows unlimited independent tiled instances of this window type across workspaces; `single` enforces a hard cap of at most one live instance across all workspaces (`1..9`), focusing the existing instance on relaunch.
- `placement <placement>` *(Optional, `0..=1`, 1 `BareWord`: `top` | `bottom` | `none`; default `top`)*: Permitted only when `region` is `window` or `ribbon_action` (`ManifestInvalidValue` on `top_bar` or `settings`). Controls Ribbon launcher placement (`top` in primary plugin rail, `none` for command-only windows without a Ribbon button, or **Core-only** `bottom` directly above Vault/Settings; declaring `placement bottom` with `origin external` MUST fail immediately with `OriginMismatch`).
- `capabilities <cap1> [<cap2> ...]` *(Optional, `0..=1`, `1..=8` unique `BareWord`s)*: Permitted only when `region == window` (`ManifestInvalidValue` on other regions or duplicate/unknown tokens). Declares entity-blind Shell routing capabilities drawn from the closed allowlist (`nom_entity_host`: capable of opening `.nom` entities via `shell.openEntity(entityId, blockId)`; `vault_file_host`: capable of opening non-`.nom` and invalid `.nom` vault files via `shell.openVaultFile(relativePath)`).
- `min_width <int>` *(Optional, `0..=1`, 1 `BareWord` `int`, `180..=1600`; default `280`)*: Minimum preferred tile width in pixels for `region == window` (`ManifestInvalidValue` outside bounds or on non-`window` regions).
- `min_height <int>` *(Optional, `0..=1`, 1 `BareWord` `int`, `140..=1200`; default `180`)*: Minimum preferred tile height in pixels for `region == window` (`ManifestInvalidValue` outside bounds or on non-`window` regions).
- `default <bool>` *(Optional, `0..=1`, 1 `BareWord`: `true` | `false`; default `false`)*: Marks the preferred initial `window` type spawned when opening a vault with no saved session layout (or preferred entity host among equal-priority `nom_entity_host` windows).
- `order <int>` *(Optional, `0..=1`, 1 `BareWord` `int`, `0..=4_294_967_295`; default `100`)*: Deterministic sort weight (ascending, tie-broken by `id`).

#### 3. `file_handler <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=32`)*

Declares non-`.nom` vault file-type routing (`MAX_MANIFEST_FILE_HANDLERS = 32`, `ManifestLimitExceeded` if exceeded):

- `extensions "<ext1>" ["<ext2>" ...]` *(Optional, `0..=1`, `1..=64` `QuotedString`s)*: Dot-prefixed extensions (`length 2..=33`, leading `.` followed by `1..=32` ASCII characters `[a-zA-Z0-9_+-]`, normalized to lowercase `.<ext>`). Missing leading `.`, invalid characters, duplicates, or declaring `.nom` (case-insensitive) MUST fail with `ManifestInvalidValue` because `.nom` files always route natively.
- `mime_types "<mime1>" ["<mime2>" ...]` *(Optional, `0..=1`, `1..=64` `QuotedString`s)*: Lowercase `type/subtype` strings (`3..=128` bytes, single `/`, non-empty `type` and `subtype` using ASCII `[a-z0-9.+_-]`, normalized to lowercase). Duplicates or malformed values fail with `ManifestInvalidValue`.
- At least one of `extensions` or `mime_types` MUST be declared (`ManifestMissingField("extensions")` otherwise).
- `priority <int>` *(Optional, `0..=1`, 1 `BareWord` `int`, `0..=4_294_967_295`; default `100`)*: Precedence weight (higher wins).
- `mode <mode>` *(Optional, `0..=1`, 1 `BareWord`: `view` | `edit`; default `view`)*: Read-only view or editable mode.
- `window_slot <slot_id>` *(Optional, `0..=1`, 1 `BareWord`)*: Optional `ui_slot.id` referencing a `region window` slot declared in the same manifest (`ManifestInvalidValue` if syntax is invalid or no matching `region window` `ui_slot` exists). Valid whenever the referenced `region window` slot provides its own `entry` OR the manifest declares a top-level `ui` block (`ManifestMissingField("ui")` otherwise). When present, handler resolution resolves `ui_entry` and `ui_styles` from the referenced `window_slot` before falling back to root `ui`, and the Tile App Shell opens matching files directly in the plugin's dedicated Tile Window (`<plugin_id>:<window_slot>`) via authoritative Shell file routing (`STRAT-PLUGIN-016`).

#### 3a. `link_handler <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=8`)*

Declares registrable routing for inline external web URLs (`url`) and local OS paths (`local_path`) (`MAX_MANIFEST_LINK_HANDLERS = 8`, `ManifestLimitExceeded` if exceeded):

- `targets <target1> [<target2>]` *(Required, `1..=1`, `1..=2` unique `BareWord`s drawn from `url` and `local_path`)*: Link target kinds handled by this block (`ManifestMissingField("targets")` if omitted; `ManifestInvalidValue` on unknown or duplicate targets).
- `priority <int>` *(Optional, `0..=1`, 1 `BareWord` `int`, `0..=4_294_967_295`; default `100`)*: Deterministic precedence weight (higher wins, tie-broken by `Core` over `External` and lexicographically smallest `<plugin_id>`).
- `window_slot <slot_id>` *(Required, `1..=1`, 1 `BareWord`)*: `ui_slot.id` referencing a `region window` slot declared in the same manifest (`ManifestMissingField("window_slot")` if omitted; `ManifestInvalidValue` if no matching `region window` `ui_slot` exists). Valid whenever the referenced `region window` slot provides its own `entry` OR the manifest declares a top-level `ui` block (`ManifestMissingField("ui")` otherwise). Handler resolution resolves `ui_entry` and `ui_styles` from the referenced `window_slot` before falling back to root `ui`. When routed to this plugin, the Tile App Shell delivers `{ kind, label, newWindow, target, windowId }` to `<plugin_id>:<window_slot>` via `onOpenLink` (Core) or host-only `"shell:open-link"` (External iframe) alongside `launchParams` on fresh window spawns.

#### 4. `wasm <block_id> <modified_utc> { ... }` *(Optional Singleton, `0..=1`)*

Declares a compiled `wasm32-unknown-unknown` binary module. A second `wasm` block in the same manifest MUST fail with `ManifestDuplicateBlock`:

- `path "<relative_path>"` *(Required, `1..=1`, 1 `QuotedString`)*: Valid relative plugin path (`STRAT-PLUGIN-007`) ending in `.wasm` (ASCII case-insensitive) and outside excluded top-level development directories (`InvalidRelativePath` otherwise).
- `mode <dependency_mode>` *(Required, `1..=1`, 1 `BareWord`: `optional` | `required`)*: Mandatory declaration governing graceful degradation (`optional`) or automatic disablement (`required`) when global WASM execution is off (`ManifestMissingField("wasm.mode")` if omitted).
- `commands <cmd1> [<cmd2> ...]` *(Optional, `0..=1`, `1..=64` unique `BareWord`s)*: Declared command identifiers callable via `stratomicon_invoke`, each matching `[a-z][a-z0-9_-]{0,63}` (`InvalidCommandName` on invalid syntax; `ManifestInvalidValue` on duplicates or wrong form).
- `hooks <hook1> [<hook2> ...]` *(Optional, `0..=1`, `1..=3` unique `BareWord`s)*: Declared sync hook kinds callable via `stratomicon_sync_hook`, drawn strictly from `on_file_read`, `on_external_change`, `on_sync_conflict`.

#### 5. `sync <block_id> <modified_utc> { ... }` *(Optional Singleton, `0..=1`)*

Declares file-level synchronization rules for extensions handled by this plugin (effective only when the plugin holds `sync:rules`). A second `sync` block MUST fail with `ManifestDuplicateBlock`:

- `strategy <value>` *(Optional, `0..=1`, 1 `BareWord`: `binary_atomic` | `text_line_merge` | `structured_custom` | `ignore`; default `binary_atomic`)*.
- `on_conflict <value>` *(Optional, `0..=1`, 1 `BareWord`: `keep_both` | `local_wins` | `remote_wins` | `delegate_plugin`; default `keep_both`)*.
- `watch_external_changes <value>` *(Optional, `0..=1`, 1 `BareWord`: `reload` | `prompt` | `delegate_plugin`; default `reload`)*.
- `memory_authority <value>` *(Optional, `0..=1`, 1 `BareWord`: `disk_first` | `memory_first` | `plugin_decide`; default `disk_first`)*.

#### 6. `ruleset_file <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=16`)*

Declares a `STRAT-RULESET 0.5.0` schema file bundled inside the plugin package (`MAX_MANIFEST_RULESETS = 16`, `ManifestLimitExceeded` if exceeded):

- `path "<relative_path>"` *(Required, `1..=1`, 1 `QuotedString`)*: Valid relative plugin path (`STRAT-PLUGIN-007`) ending in `.nom` (ASCII case-insensitive), NOT equal to `plugin.nom`, outside excluded top-level development directories, and unique across all `ruleset_file` blocks in the same manifest (`InvalidRelativePath` on path violation; `ManifestInvalidValue` on duplicate `path`). Recommended location: `rulesets/<name>.nom`.

#### 7. `config_section <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=8`)*

Declares optional Settings UI metadata and default storage bucket binding for `<plugin_id>::<section>` (`MAX_MANIFEST_CONFIG_SECTIONS = 8`, `ManifestLimitExceeded` if exceeded):

- `section <section_name>` *(Required, `1..=1`, 1 `BareWord`)*: Suffix matching `[a-z][a-z0-9-]{0,29}` (`1..=30` lowercase ASCII bytes, zero `_`; combined `<plugin_id>::<section_name>` is guaranteed `<= 64` bytes), unique across all `config_section` blocks in the same manifest (`ManifestInvalidValue` on syntax or duplicate failure).
- `storage_bucket <bucket>` *(Optional, `0..=1`, 1 `BareWord`: `device` | `vault_local` | `vault_shared`; default `device`)*: Selects the default physical storage bucket (`STRAT-CONFIG-003`) bound by declarative `auto_form` / `createConfigForm` UI and Settings metadata (`STRAT-PLUGIN-015`). Does NOT prevent the plugin from selecting `device`, `vault_local`, or `vault_shared` per key via `context.settings`.
- `description "<text>"` *(Optional, `0..=1`, 1 `QuotedString`, `1..=512` Unicode scalars)*: Optional plain-text documentation for Settings UI and MCP schema inspection.
- `auto_form <bool>` *(Optional, `0..=1`, 1 `BareWord`: `true` | `false`; default `false`)*: When `true`, the App Shell natively registers a schema-driven Settings section rendered via `STRATOMICON_UI.components.createConfigForm` bound to `context.settings` using `storage_bucket` without loading plugin JS or spawning an external iframe (skipped if a manual `region settings` `ui_slot` claims the section). Requires `settings:read`, `settings:write`, and at least one declared `ruleset_file` (`ManifestInvalidValue` otherwise).
- `settings_title "<text>"` *(Optional, `0..=1`, 1 `QuotedString`, `1..=128` Unicode scalars)*: Optional Sentence-case section title applied when `auto_form true` registers a native Host Settings tab.
- `settings_order <u32>` *(Optional, `0..=1`, 1 `BareWord` integer)*: Optional sort order applied when `auto_form true` registers a native Host Settings tab.

#### 8. `entity_handler <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=32`)*

Declares a vanilla Web Component renderer and editor for a `NOM Base 1.0.0` root Entity directive (`MAX_MANIFEST_ENTITY_HANDLERS = 32`, `ManifestLimitExceeded` if exceeded). Requires a `ui` block in the same manifest (`ManifestMissingField("ui")`):

- `directive <name>` *(Required, `1..=1`, 1 `BareWord`)*: Lowercase target entity directive (`<seg>` or `<seg>::<seg>`, `1..=64` ASCII bytes, `<seg> = [a-z][a-z0-9_-]*`) and NOT equal to reserved `"NOM"`, `"deleted"`, or `"ruleset"` (`ManifestInvalidValue` on syntax, reserved name, or duplicate `directive` within the same manifest). For `origin external` AND optional Core plugins (`origin core` with `required false`), MUST begin with `<plugin_id>::` followed by `[a-z][a-z0-9_-]*` (`InvalidDirectiveNamespace`, matching `STRAT-RULESET-010`); only mandatory Core plugins (`origin core` with `required true`) MAY declare unprefixed `namespace core` directives.
- `tag_name <custom_element_tag>` *(Required, `1..=1`, 1 `BareWord`)*: Valid lowercase custom HTML element tag (`3..=64` bytes) defined by the plugin's `ui.entry` module.
- `priority <int>` *(Optional, `0..=1`, 1 `BareWord` `int`, `0..=4_294_967_295`; default `100`)*: Precedence weight (higher wins).

#### 9. `block_handler <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=64`)*

Declares a vanilla Web Component renderer and editor for a `NOM Base 1.0.0` Top-Level Block directive (`MAX_MANIFEST_BLOCK_HANDLERS = 64`, `ManifestLimitExceeded` if exceeded). Requires a `ui` block in the same manifest (`ManifestMissingField("ui")`):

- `directive <name>` *(Required, `1..=1`, 1 `BareWord`)*: Lowercase target block directive (`<seg>` or `<seg>::<seg>`, `1..=64` ASCII bytes, `<seg> = [a-z][a-z0-9_-]*`) and NOT equal to reserved `"NOM"`, `"deleted"`, or `"ruleset"`. For `origin external` AND optional Core plugins (`origin core` with `required false`), MUST begin with `<plugin_id>::` followed by `[a-z][a-z0-9_-]*` (`InvalidDirectiveNamespace`, matching `STRAT-RULESET-010`); only mandatory Core plugins (`origin core` with `required true`) MAY declare unprefixed `namespace core` directives.
- `applies_to <target1> [<target2> ...]` *(Optional, `0..=1`, `1..=64` unique `BareWord`s; default `*`)*: Target entity directive(s) where this block handler applies (either single `*` or one or more lowercase `<seg>` / `<seg>::<seg>` directives; mixing `*` with explicit names, duplicating targets, or declaring overlapping `(directive, applies_to)` entries within the same manifest fails with `ManifestInvalidValue`).
- `tag_name <custom_element_tag>` *(Required, `1..=1`, 1 `BareWord`)*: Valid lowercase custom HTML element tag (`3..=64` bytes) defined by the plugin's `ui.entry` module.
- `priority <int>` *(Optional, `0..=1`, 1 `BareWord` `int`, `0..=4_294_967_295`; default `100`)*: Precedence weight (higher wins).

#### 10. `vault_seed <block_id> <modified_utc> { ... }` *(Optional Repeatable, Core-Only, `0..=32`)*

Declares a canonical `NOM 1.0.0` starter file packaged inside a Core plugin for optional empty-vault seeding (`MAX_MANIFEST_VAULT_SEEDS = 32`, `ManifestLimitExceeded` if exceeded). Declaring `vault_seed` with `origin external` MUST fail immediately with `OriginMismatch`:

- `source "<relative_path>"` *(Required, `1..=1`, 1 `QuotedString`)*: Valid relative plugin package path (`STRAT-PLUGIN-007`) ending in `.nom` (ASCII case-insensitive), NOT equal to `plugin.nom`, outside excluded development directories, and unique across `vault_seed` blocks (`InvalidRelativePath` or `ManifestInvalidValue`). Recommended location: `assets/starter/<path>.nom`.
- `target "<relative_vault_path>"` *(Required, `1..=1`, 1 `QuotedString`)*: Valid vault-relative `.nom` path (`1..=256` UTF-8 bytes, no traversal, hidden segments, control/BiDi scalars, or reserved Windows filenames, ending in `.nom` with non-empty stem), unique after ASCII lowercase folding across `vault_seed` blocks (`InvalidRelativePath` or `ManifestInvalidValue`).

#### 11. `view_file <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=32`)*

Declares a zero-code `NOM Base 1.0.0` declarative view file packaged inside the plugin (`MAX_MANIFEST_VIEWS = 32`, `ManifestLimitExceeded` if exceeded). Does NOT require a `ui` block and does NOT change `PluginExecutionModel::DeclarativeOnly` classification (`STRAT-PLUGIN-011`, `STRAT-PLUGIN-021`):

- `path "<relative_path>"` *(Required, `1..=1`, 1 `QuotedString`)*: Valid relative plugin package path (`STRAT-PLUGIN-007`) ending in `.nom` (ASCII case-insensitive), NOT equal to `plugin.nom`, outside excluded development directories, and unique across `view_file` blocks (`InvalidRelativePath` or `ManifestInvalidValue`). Recommended location: `views/<name>.nom`.

#### 12. `thumbnail_provider <block_id> <modified_utc> { ... }` *(Optional Repeatable, `0..=16`)*

Declares a sandboxed WASM thumbnail renderer integrated into Stratomicon's central thumbnail pipeline (`MAX_MANIFEST_THUMBNAIL_PROVIDERS = 16`, `ManifestLimitExceeded` if exceeded; `STRAT-PLUGIN-026`). Requires a `wasm` block in the same manifest (`ManifestMissingField("wasm")`), `wasm:execute` in `permissions`, and `wasm_command` declared in `wasm.commands` (`InvalidCommandName` / `ManifestInvalidValue` otherwise):

- `extensions "<ext1>" ["<ext2>" ...]` *(Optional, `0..=1`, `1..=64` `QuotedString`s)*: Dot-prefixed extensions (`length 2..=33`, leading `.` followed by `1..=32` ASCII `[a-zA-Z0-9_+-]`, normalized to lowercase `.<ext>`). Forbids `.nom` and duplicates (`ManifestInvalidValue`).
- `mime_types "<mime1>" ["<mime2>" ...]` *(Optional, `0..=1`, `1..=64` `QuotedString`s)*: Lowercase `type/subtype` strings (`3..=128` bytes, single `/`, ASCII `[a-z0-9.+_-]`). Duplicates or malformed values fail with `ManifestInvalidValue`.
- At least one of `extensions` or `mime_types` MUST be declared (`ManifestMissingField("extensions")` otherwise).
- `wasm_command <cmd>` *(Required, `1..=1`, 1 `BareWord`)*: Command identifier matching `[a-z][a-z0-9_-]{0,63}` that MUST appear in the manifest's `wasm.commands` list (`ManifestMissingField("wasm_command")` or `InvalidCommandName`).
- `priority <int>` *(Optional, `0..=1`, 1 `BareWord` `int`, `0..=4_294_967_295`; default `100`)*: Precedence weight among active plugin providers (higher wins, tie-broken by Core over External then lexicographically smallest `<plugin_id>`).
- `supports_system_files <bool>` *(Optional, `0..=1`, 1 `BareWord`: `true` | `false`; default `false`)*: Explicit opt-in allowing Stratomicon's desktop host (`stratomicon-app`) to dispatch out-of-vault `system` file thumbnail requests to this provider via a single-file read-only streaming WASM handle (`stratomicon_host::{file_size, read_file_slice}`). External WASM providers still require hash-pinned user approval (`wasm_approved` + `wasm_sha256`).

### 2.3 Normative Manifest Schema Reference and Bounds (`STRAT-PLUGIN-006`)

The table below summarizes the legal containment tree of `plugin.nom` (maximum `depth == 2`, zero nested Sub-Blocks):

| `depth` | Node Directive | Cardinality | Required Fields | Optional Fields |
| :--- | :--- | :--- | :--- | :--- |
| `1` | `plugin` *(Entity)* | `1..=1` | `plugin_spec`, `id`, `name`, `version`, `origin` | `description`, `required`, `requires`, `permissions`, `global_read_domains`, `global_write_domains` |
| `2` | `ui` | `0..=1` | `entry` (plus `tag_name` if file-handler-only) | `styles`, `tag_name` |
| `2` | `ui_slot` | `0..=32` | `id`, `region`, `title` (plus `entry` when root `ui` is omitted) | `entry`, `styles`, `icon`, `tag_name`, `window_mode`, `placement`, `capabilities`, `min_width`, `min_height`, `default`, `order` |
| `2` | `file_handler` | `0..=32` | At least one of `extensions`, `mime_types` | `extensions`, `mime_types`, `priority`, `mode`, `window_slot` |
| `2` | `link_handler` | `0..=8` | `targets`, `window_slot` | `priority` |
| `2` | `thumbnail_provider` | `0..=16` | `wasm_command` + at least one of `extensions`, `mime_types` | `extensions`, `mime_types`, `priority`, `supports_system_files` |
| `2` | `entity_handler` | `0..=32` | `directive`, `tag_name` | `priority` |
| `2` | `block_handler` | `0..=64` | `directive`, `tag_name` | `applies_to`, `priority` |
| `2` | `wasm` | `0..=1` | `path`, `mode` | `commands`, `hooks` |
| `2` | `sync` | `0..=1` | None | `strategy`, `on_conflict`, `watch_external_changes`, `memory_authority` |
| `2` | `ruleset_file` | `0..=16` | `path` | None |
| `2` | `config_section` | `0..=8` | `section` | `storage_bucket`, `auto_form`, `settings_title`, `settings_order`, `description` |
| `2` | `vault_seed` *(Core-only)* | `0..=32` | `source`, `target` | None |
| `2` | `view_file` | `0..=32` | `path` | None |

Conforming implementations MUST enforce every manifest and registry resource bound below before allocating element `N + 1`:

| Bound Name | Limit | Scope and Counting Rule | Violation Error |
| :--- | :--- | :--- | :--- |
| `MAX_MANIFEST_BYTES` | `262_144` (`256 KiB`) | Raw UTF-8 byte length of `plugin.nom`. | `ManifestFileTooLarge` |
| `MAX_MANIFEST_DEPTH` | `2` | Maximum open-brace depth inside `plugin.nom` (`0` File, `1` `plugin`, `2` Top-Level Block). | `ManifestMaxDepthExceeded` |
| `MAX_PLUGIN_ID_BYTES` | `32` | Maximum ASCII byte length of `<plugin_id>` (`[a-z][a-z0-9-]{0,31}`). | `InvalidIdentifier` |
| `MAX_VERSION_BYTES` | `128` | Maximum ASCII byte length of `version` (`SemVer 2.0.0`). | `InvalidVersion` |
| `MAX_MANIFEST_NAME_SCALARS` | `128` | Maximum Unicode scalars in `plugin.name` or `ui_slot.title`. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_DESCRIPTION_SCALARS` | `512` | Maximum Unicode scalars in `plugin.description` or `config_section.description`. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_DEPENDENCIES` | `16` | Maximum prerequisite plugin IDs in `plugin.requires`. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_PERMISSIONS` | `32` | Maximum capability tokens in `plugin.permissions`. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_UI_SLOTS` | `32` | Maximum `ui_slot` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_FILE_HANDLERS` | `32` | Maximum `file_handler` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_LINK_HANDLERS` | `8` | Maximum `link_handler` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_THUMBNAIL_PROVIDERS` | `16` | Maximum `thumbnail_provider` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_ENTITY_HANDLERS` | `32` | Maximum `entity_handler` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_BLOCK_HANDLERS` | `64` | Maximum `block_handler` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_HANDLER_TARGETS` | `64` | Maximum target entity directives in one `block_handler.applies_to` field. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_RULESETS` | `16` | Maximum `ruleset_file` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_CONFIG_SECTIONS` | `8` | Maximum `config_section` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_VAULT_SEEDS` | `32` | Maximum `vault_seed` blocks per Core manifest. | `ManifestLimitExceeded` |
| `MAX_MANIFEST_VIEWS` | `32` | Maximum `view_file` blocks per manifest. | `ManifestLimitExceeded` |
| `MAX_PLUGIN_ASSET_PATH_BYTES` | `256` | Maximum UTF-8 byte length of any relative manifest or asset path. | `InvalidRelativePath` |
| `MAX_RULESET_FILE_BYTES` | `262_144` (`256 KiB`) | Maximum UTF-8 byte length of one packaged `ruleset_file` `.nom` file. | `RulesetFileTooLarge` |
| `MAX_SEED_FILE_BYTES` | `262_144` (`256 KiB`) | Maximum UTF-8 byte length of one packaged `vault_seed` `.nom` file. | `SeedFileTooLarge` |
| `MAX_VIEW_FILE_BYTES` | `262_144` (`256 KiB`) | Maximum UTF-8 byte length of one packaged `view_file` `.nom` file. | `ViewFileTooLarge` |
| `MAX_PLUGIN_ASSET_BYTES` | `4_194_304` (`4 MiB`) | Maximum byte length of one served UI or static plugin asset. | `AssetTooLarge` |
| `MAX_REGISTERED_PLUGINS` | `128` | Maximum total plugins registered in one `PluginRegistry`. | `RegistryLimitExceeded` |
| `MAX_DISCOVERED_PACKAGES` | `512` | Maximum direct child entries scanned in one plugin directory (`4 * MAX_REGISTERED_PLUGINS`). | `RegistryLimitExceeded` |

## 3. Package Layout, `.nomp` Container, Discovery, and Integrity

### 3.1 Canonical Package Layout and Relative Path Rules (`STRAT-PLUGIN-007`)

Both unpacked directories and `.nomp` archive roots share one canonical runtime layout:

```text
<package-root>/
├── plugin.nom              # Required: NOM Base 1.0.0 `plugin` entity (`plugin_spec 0.5.0`) at exact root
├── rulesets/               # Optional: STRAT-RULESET 0.5.0 `.nom` files declared by `ruleset_file` blocks
│   └── <name>.nom
├── views/                  # Optional: zero-code declarative `.nom` views declared by `view_file` blocks
│   └── <name>.nom
├── ui/                     # Optional: vanilla ES-module JS/CSS/HTML/media referenced by `ui` or `ui_slot` blocks
│   ├── <entry>.js
│   └── <styles>.css
├── vendor/                 # Optional: verbatim third-party offline runtime assets + THIRD_PARTY_NOTICES.json
│   ├── THIRD_PARTY_NOTICES.json
│   └── LICENSE-<pkg>
├── <module>.wasm           # Optional: compiled wasm32-unknown-unknown binary referenced by `wasm` block
├── assets/                 # Optional: static read-only icons, templates, or data files
└── README.md / LICENSE     # Optional: human-readable metadata (ignored by runtime, included in package hash)
```

Layout and path invariants:

1. **Exact Root Manifest:** `plugin.nom` MUST exist directly at `<package-root>/plugin.nom`. Nested wrapper directories inside a `.nomp` archive (such as `app-pdf/plugin.nom`) MUST be rejected (`InvalidArchive`).
2. **Excluded Development Trees:** Top-level development directories `node_modules`, `target`, `tests`, and `wasm` (`PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS`), hidden dot-entries (segments starting with `.`), symlinks, and `*.nomp` files MUST be excluded identically from `.nomp` archives and from `stratomicon-plugin-sha256-v1` hashing. Unpacked development folders MAY keep Rust WASM sources under `wasm/src/` while placing compiled binaries at `<package-root>/<module>.wasm` (or another non-excluded runtime folder).
3. **Vendored Third-Party Assets (`vendor/`):** Plugins bundling offline third-party browser runtimes (for example Mermaid ESM chunks) MUST place them inside `<package-root>/vendor/` alongside a machine-readable `vendor/THIRD_PARTY_NOTICES.json` manifest (recording `name`, `version`, GPL-3.0-compatible `spdxLicense`, bundled `licenseFile`, `https://` `sourceUrl`, and exact SHA-256 digests for every vendored runtime file). Every file under `vendor/` is included in `stratomicon-plugin-sha256-v1`, `.nomp` packaging, and the Core SHA-256 whitelist, and MUST obey `MAX_PLUGIN_ASSET_BYTES` (`4 MiB` per file) and `MAX_ARCHIVE_ENTRIES` (`512` total runtime files per plugin).
4. **Strict Relative Path Validation (`normalize_plugin_relative_path`):** Every manifest path (`ui.entry`, `ui.styles`, `ui_slot.entry`, `ui_slot.styles`, `wasm.path`, `ruleset_file.path`, `vault_seed.source`) and every protocol asset request path MUST satisfy all rules (`InvalidRelativePath` on violation):
   - UTF-8 byte length `1..=256`;
   - No leading or trailing whitespace, no leading `/`, `./`, or `\`, no trailing `/` or `\`, no `\` or `:`, no empty `//` segments;
   - No segment equal to `.` or `..`, no hidden segment starting with `.`, and no NUL (`\0`), C0/DEL/C1 control, or Unicode BiDi override/isolate scalar (`NOM-LEX-001`);
   - For manifest-declared runtime paths (`ui.entry`, `ui.styles`, `ui_slot.entry`, `ui_slot.styles`, `wasm.path`, `ruleset_file.path`, `vault_seed.source`), the top-level path segment MUST NOT belong to `PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS` (`node_modules`, `target`, `tests`, `wasm`), guaranteeing that every declared runtime artifact is included in `.nomp` packaging and SHA-256 verification.
5. **Symlink Containment and Cross-Platform Case-Collision Rejection (`package/directory.rs`):** When reading or hashing an unpacked plugin directory, implementations MUST verify via `symlink_metadata` / `O_NOFOLLOW` (and Windows reparse-point checks) that the package root itself is not a symlink (`InvalidRelativePath`), canonicalize both the package root and resolved target files to reject any path escaping the package root or resolving to a symlink/non-regular file (`InvalidRelativePath`), and reject ASCII case-colliding relative paths (such as `ui/View.js` and `ui/view.js`) with `InvalidArchive` so case-sensitive Linux and case-insensitive Windows filesystems behave identically.

### 3.2 `.nomp` ZIP Container Subset and Security Bounds (`STRAT-PLUGIN-008`)

A `.nomp` package is a standard PKWARE ZIP archive restricted to a safe, cross-platform subset enforced identically across Windows, Linux, and Android:

1. **Regular Non-Symlink File:** Archive paths pointing to symlinks, directories, or special files MUST be rejected (`InvalidArchive`).
2. **Allowed Codecs Only:** Only compression methods `Stored` (`0`) and `Deflate` (`8`) are permitted. Encrypted entries (bit `0` set in general purpose flags), split or multi-disk archives, ZIP64 sentinels (`0xFFFF` / `0xFFFF_FFFF`), and unsupported compression codecs MUST fail with `InvalidArchive`.
3. **Central Directory Validation:**
   - Every entry path MUST be valid UTF-8 and satisfy `STRAT-PLUGIN-007` relative path rules (directory entries ending in `/` MUST have zero compressed and uncompressed sizes).
   - POSIX symlink entries (`S_IFLNK` `0xA000` in upper 16 bits of Unix external attributes) MUST be rejected (`InvalidArchive`).
   - Duplicate entry paths after ASCII lowercase folding MUST be rejected (`InvalidArchive`) so case-sensitive Linux and case-insensitive Windows filesystems behave identically.
   - Root `plugin.nom` MUST exist as a regular file entry (`InvalidArchive` if absent).
4. **Pre-Allocation and ZIP-Bomb Caps:**
   - `MAX_ARCHIVE_FILE_BYTES`: `33_554_432` bytes (`32 MiB`) maximum `.nomp` file size, verified before reading (`ArchiveTooLarge`).
   - `MAX_ARCHIVE_ENTRIES`: `512` maximum Central Directory entries, verified before allocating (`InvalidArchive`).
   - `MAX_ARCHIVE_UNCOMPRESSED_BYTES`: `67_108_864` bytes (`64 MiB`) maximum cumulative uncompressed payload across all entries in a `.nomp` archive (`InvalidArchive`).
   - Streaming reads MUST cap decompressed bytes with `Read::take(max_bytes + 1)` rather than trusting ZIP header uncompressed sizes alone, verify local file header agreement with the Central Directory, and verify exact uncompressed byte length and IEEE CRC-32 checksum on every entry read (`AssetTooLarge` or `InvalidArchive`).

### 3.3 Discovery, `SemVer 2.0.0` Precedence, and Origin Isolation (`STRAT-PLUGIN-009`)

Scanning a plugin directory (bundled Core directory or `<vault>/.stratomicon/plugins/`) inspects direct children in deterministic ascending path order:

1. **Direct Child Classification:**
   - Symlinks are skipped.
   - Direct child directories containing a regular, non-symlink `plugin.nom` load as `PluginPackageFormat::Directory`.
   - Direct child regular files ending in `.nomp` (ASCII case-insensitive, non-empty stem) load as `PluginPackageFormat::Archive`.
   - All other files and directories lacking `plugin.nom` are ignored.
   - Missing plugin directories yield zero plugins rather than an error.
2. **Declared Ruleset and Seed Presence Verification:** During package discovery (Directory or `.nomp`), every `ruleset_file.path` declared in `plugin.nom` MUST exist inside the package as a regular contained file, fit within `MAX_RULESET_FILE_BYTES` (`256 KiB`), and decode as valid UTF-8 (`RulesetFileNotFound`, `RulesetFileTooLarge`, `RulesetInvalidUtf8`). Every `vault_seed.source` declared in a Core `plugin.nom` MUST similarly exist inside the package as a regular contained file, fit within `MAX_SEED_FILE_BYTES` (`256 KiB`), and decode as valid UTF-8 (`SeedFileNotFound`, `SeedFileTooLarge`, `SeedInvalidUtf8`).
3. **Exclusion Patterns (`STRATOMICON_DISABLE_APP_PLUGINS`):** Core loading supports exact IDs, trailing-`*` prefix exclusions (such as `app-*`), and the `@required` sentinel (`EXCLUDE_REQUIRED_CORE_PLUGINS`, used when `STRATOMICON_DISABLE_APP_PLUGINS` is truthy), skipping matching Core plugins before duplicate checks and whitelist verification so bare App Shell skeleton mode excludes mandatory Core plugins (`app-docs`, `app-log`, `app-sync`) while leaving optional Core plugins (`app-gallery`, `app-media`, `app-pdf`, `app-table`) and External plugins functional.
4. **Intra-Directory Version and Format Precedence:** When multiple packages inside the same scanned directory declare the same `<plugin_id>`:
   - **Highest `SemVer 2.0.0` wins** per SemVer 2.0.0 Section 11 (release outranks pre-release, numeric pre-release identifiers compare numerically and sort below alphanumeric identifiers, build metadata `+...` is validated syntactically and ignored for precedence), regardless of format.
   - **Directory overrides `.nomp` on equal `SemVer 2.0.0`** (for example unpacked `app-pdf/` at `0.10.0` overrides `app-pdf-0.10.0.nomp` at `0.10.0`).
   - **Superseded Older External Packages:** During resilient external plugin discovery (`open_vault`, `set_allow_external_plugins(true)`, `reload_external_plugins`, and `configure_dev_plugin_dirs`), any non-security-violating external package (including an older legacy `plugin_spec` archive) whose readable Layer 1 `plugin.nom` declares a valid `(<plugin_id>, version)` strictly older (`version < winner_version`) than an active loaded external winner for the same `<plugin_id>` MUST be ignored cleanly and logged at `Debug` (`plugins.external.version_ignored`). Standalone legacy packages, broken newer or equal versions (`version >= winner_version`), corrupt archives, Core-origin/Core-ID hijacks, and winning version ties MUST be isolated and skipped without blocking valid siblings or policy enablement, logged at `Error` (`plugins.external.candidate_failed`) with the candidate basename and full reason, and exposed via `RuntimeStatus::external_plugin_errors` (`externalPluginErrors`).
   - **Ambiguous Winning Tie Rejection:** If two or more candidates tie for the highest `(version, format)` pair, strict loaders fail deterministically with `DuplicatePluginId`, while resilient external discovery skips the tied plugin and records an `Error` naming every tied candidate and version without blocking sibling plugins.
5. **Strict Origin Isolation Across Scan Tiers:**
   - **External Tier (`PluginOrigin::External`):** Any candidate declaring `origin core`, `required true`, `ui_slot.placement == bottom`, `vault_seed`, `log:read`, `log:manage`, or `sync:manage` (`PluginPermission::is_core_only()`, checked during both full manifest parsing and legacy identity peeking) MUST be rejected with `OriginMismatch`. An external plugin MUST NOT override any previously loaded Core plugin ID (`DuplicatePluginId`), regardless of version number.
   - **Core Tier (`PluginOrigin::Core`):** In unverified Core loads, any candidate declaring `origin external` MUST be rejected with `OriginMismatch`. In whitelist-verified Core loads (`STRAT-PLUGIN-010`), whitelist membership and SHA-256 verification run first so an untrusted external package dropped into the Core directory is cleanly recorded as rejected (`core_plugin_not_whitelisted`) without aborting verified Core siblings; any whitelisted Core candidate declaring `origin external` MUST be rejected (`plugin_origin_mismatch`).
6. **Explicit Desktop Dev-Mode Checkouts (`--dev-plugin`, `MAX_DEV_PLUGIN_DIRS = 4`):**
   - Desktop builds (Windows and Linux; disabled on Android) MAY accept up to `MAX_DEV_PLUGIN_DIRS` (`4`) explicit plugin checkout directories via `--dev-plugin <path>` / `--dev-plugin=<path>` (`CoreApi::configure_dev_plugin_dirs`). Non-directory paths, symlinked roots, duplicate canonical roots, or `> 4` roots MUST fail closed without mutating existing registry state.
   - Dev directories load using canonical-runtime-only filtering matching `PackOptions { canonical_runtime_only: true }`: only `plugin.nom`, `rulesets/`, `ui/`, `assets/`, `vendor/`, `views/`, `seeds/`, and root `*.wasm` files (plus declared manifest runtime files) are hashed and served, ignoring non-runtime checkout trees (`.git/`, hidden dot-entries, `tests/`, `docs/`, `scripts/`, `types/`, `dist/`, `node_modules/`, `target/`). Zero-symlink `O_NOFOLLOW`/Windows reparse-point checks, path containment, `512` files / `32 MiB` / `64 MiB` bounds, and full `plugin_spec 0.5.0` manifest/view validation remain strictly enforced across all included runtime paths.
   - Loaded dev plugins MUST declare `origin external` (never `origin core` or Core-only features), NEVER override a Core plugin ID (`DuplicatePluginId`), override matching IDs discovered under `<vault>/.stratomicon/plugins/`, activate immediately even before a vault is open or while `allow_external` is `false`, persist across vault close/open transitions for the current desktop session, and report `dev_mode: true` (`devMode: true`) on `PluginDescriptor` / `PluginDescriptorDto`.

### 3.4 Canonical SHA-256 Digest and Core Plugin Whitelist (`STRAT-PLUGIN-010`)

Stratomicon computes one deterministic, format-independent SHA-256 digest in zero-dependency `stratomicon-library` (`stratomicon_library::sha256`) for both Core whitelist verification and external WASM approval pinning:

1. **Domain Separation Prefix:** `stratomicon-plugin-sha256-v1\n`.
2. **Included File Set:** All regular, non-hidden runtime files under `<package-root>/` (including `plugin.nom`, `rulesets/*`, `ui/*`, `vendor/*`, `assets/*`, `*.wasm`, and optional `README.md`/`LICENSE`), excluding `PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS` (`node_modules`, `target`, `tests`, `wasm`), hidden dot-entries, symlinks, and `*.nomp` files, sorted strictly by normalized forward-slash relative path in ascending unsigned ASCII byte order.
3. **Per-Entry Framing:** `<relative_path_utf8>\0` + `u64_be(byte_length)` + `<raw_file_bytes>`.
4. **Directory and `.nomp` Parity:** An unpacked directory and its `.nomp` archive packed with `./scripts/pack-plugin.sh` MUST yield the exact same 64-character lowercase hexadecimal SHA-256 digest.
5. **Compile-Time Core Whitelist (`stratomicon-app`):** `crates/stratomicon-app/build.rs` hashes the static first-party Core plugin allowlist (`app-docs`, `app-gallery`, `app-graph`, `app-log`, `app-media`, `app-pdf`, `app-sync`, `app-table`) during compilation, embeds the immutable `(plugin_id, sha256_hex)` table into `crates/stratomicon-app/src/core_plugins/whitelist.rs`, and embeds all runtime Core plugin files for atomic app-local materialization on Android and standalone installs (`crates/stratomicon-app/src/core_plugins/bundle.rs`).
6. **Fail-Closed Verification:** `CoreApi::configure_core_plugins_dir_verified` verifies every Core candidate using constant-time byte comparison (`constant_time_eq_bytes`), rejecting unknown IDs (`core_plugin_not_whitelisted`) and tampered files (`core_plugin_hash_mismatch`) into `CorePluginLoadReport::rejected` (logged at `ERROR` under `PLUGIN`) while permitting intact whitelisted Core plugins to load.

## 4. Risk Model, Trust Policy, Lifecycle, and Capabilities

### 4.1 Execution Model, Technical Isolation, Code Auditability, and Risk Levels (`STRAT-PLUGIN-011`)

Every loaded plugin MUST be classified deterministically from its verified provenance (`PluginOrigin`) and manifest declarations along four orthogonal dimensions (`PluginTrustProfile`, exposed on `PluginDescriptor` and camelCase `PluginDescriptorDto` as `executionModel`, `isolationLevel`, `codeAuditability`, and `trustRequirement`) so **code auditability** is never conflated with **technical runtime isolation**:

| Plugin Category | `executionModel` (`PluginExecutionModel`) | `isolationLevel` (`PluginIsolationLevel`) | `codeAuditability` (`PluginCodeAuditability`) | `trustRequirement` (`PluginTrustRequirement`) |
| :--- | :--- | :--- | :--- | :--- |
| **Verified Core plugins** (`origin core`) | `core_integrated` (direct integration into the App Shell) | `none` (part of the application, SHA-256 whitelisted) | `declarative_data`, `inspectable_script`, `opaque_binary`, or `mixed_script_and_opaque_wasm` | `built_in_trusted` |
| **Declarative-only external plugins** (no `ui`/`ui_slot`/`entity_handler`/`block_handler`, no `wasm`; may include `ruleset_file` and `view_file`) | `declarative_only` (data, rulesets, schemas, templates, declarative views only) | `data_model_only` (isolated by data model; no executable code) | `declarative_data` | `minimal_data_only` (or `explicit_user_trust` if desktop host permissions are declared) |
| **External WASM-only plugins** (`wasm` present, no JS UI surface) | `wasm_sandbox` (controlled `wasmi` sandbox with host imports) | `wasm_sandbox` (high: linear-memory and fuel sandbox) | `opaque_binary` (compiled binary, not directly plain-text inspectable) | `explicit_wasm_opt_in` (plus host approval if desktop host permissions are declared) |
| **External JS-UI plugins** (declares `ui`, `ui_slot`, `entity_handler`, or `block_handler`, with or without `wasm`) | `isolated_iframe_context` (`<iframe sandbox="allow-scripts">` + strict CSP + `plugin-bridge/1` `MessageChannel` RPC) | `iframe_sandbox` (medium: isolated opaque-origin iframe + host-enforced `ScopedPluginTransport` RPC; no host DOM, session tokens, or direct Tauri IPC) | `inspectable_script` (JS/CSS only) or `mixed_script_and_opaque_wasm` (JS/CSS + WASM) | `explicit_user_trust` (plus individual hash-pinned WASM opt-in when `wasm` is also declared) |
| **Native extensions *(Future, unsupported)*** | Not supported in `STRAT-PLUGIN 0.5.0` (native process code) | No process isolation | Opaque native binary | Separate explicit trust decision (currently rejected/unsupported) |

Any external plugin declaring JavaScript UI code MUST report `executionModel = "isolated_iframe_context"` and `isolationLevel = "iframe_sandbox"` regardless of whether it also declares a `wasm` block, because the sandboxed UI iframe and `plugin-bridge/1` RPC boundary govern its frontend runtime. Remaining trust boundaries MUST remain disclosed in UI and documentation: an isolated external UI plugin can still misuse explicitly granted manifest permissions and render deceptive or phishing content inside its own panel.

In addition, every loaded plugin MUST classify automatically into one of three `RiskLevel` values derived from verified origin and manifest content:

| `RiskLevel` | Category (`risk_category`) | UI Label (`risk_label`) | Condition |
| :--- | :--- | :--- | :--- |
| `Low` | `declarative_only` | `Low` | No `wasm`, no JS UI surface (`ui`, `ui_slot`, `entity_handler`, `block_handler`, `link_handler`), and zero host-privileged permissions (`clipboard:*`, `secrets:*`, `system_fs:*`, `system_devices:*`, `os:launch`). |
| `Medium` | `inspectable_script` | `Medium` | Verified `origin core` plugin declaring a JS UI surface without `wasm` or host-privileged permissions. |
| `Medium` | `isolated_ui_context` | `Medium (Sandboxed UI)` | `origin external` plugin declaring a JS UI surface without `wasm` or host-privileged permissions (executes in an isolated `<iframe sandbox="allow-scripts">` communicating only over permission-checked `plugin-bridge/1` RPC). |
| `High` | `isolated_ui_and_opaque_wasm` | `High (Sandboxed UI + WASM)` | `origin external` plugin declaring both a JS UI surface and a `wasm` block without host-privileged permissions. |
| `High` | `opaque_wasm` | `High (WASM)` | Declares a `wasm` block without host-privileged permissions (for `origin core` plugins or WASM-only `origin external` plugins). |
| `High` | `host_access` | `High (Host access)` | Declares at least one host-privileged permission (`clipboard:*`, `secrets:*`, `system_fs:*`, `system_devices:*`, `os:launch`) without a `wasm` block. |
| `High` | `opaque_wasm_and_host_access` | `High (WASM + host)` | Declares both a `wasm` block and at least one host-privileged permission (`clipboard:*`, `secrets:*`, `system_fs:*`, `system_devices:*`, `os:launch`). |

Every plugin declaring `wasm` MUST declare `wasm.mode`:

- **`mode optional` (`WasmMode::Optional`):** Degrades gracefully when global WASM execution is off, when the `.wasm` artifact is absent, or when `wasm:execute` is omitted (`PluginStatus::ActiveWithoutWasm`), keeping declarative rulesets, config sections, file handlers, and UI active while blocking WASM calls.
- **`mode required` (`WasmMode::Required`):** Cannot function without executable WASM and disables automatically (`PluginStatus::DisabledByWasm`) whenever global WASM is off, the `.wasm` artifact is absent, or `wasm:execute` is missing; stays inactive (`PluginStatus::PendingWasmApproval`) while an external plugin awaits WASM approval.
- Plugins without a `wasm` block report `WasmMode::None` (`"none"`).
- A manifest declaring both `required true` and `wasm { mode required }` is invalid (`ManifestInvalidValue`) because mandatory Core plugins MUST remain operational when global WASM execution is disabled.

### 4.2 Trust Policy, Hash-Pinned External WASM Approval, and Lifecycle Status (`STRAT-PLUGIN-012`)

Runtime plugin trust state persists strictly in local JSON buckets (`device` `settings.json` with `vault_local` `settings.json` overlays) inside the host-only `global:plugins` domain (`STRAT-CONFIG-007` / `STRAT-CONFIG-008`, never in sync-eligible `vault_shared`):

1. **Global WASM Kill-Switch (`global:plugins.wasm_enabled`, `device` bucket only, default `true`):** Controls sandboxed WASM execution across all plugins (Core and External).
2. **External Plugin Opt-In (`global:plugins.allow_external`, `device` / `vault_local`, default `false`):** External plugins discovered under `<vault>/.stratomicon/plugins/` at vault startup remain listed in `PluginStatus::DisabledByExternalPolicy` (locked in Settings, blocked from asset serving, file dispatch, ruleset activation, settings access, and WASM execution) until explicitly enabled (`set_allow_external_plugins(true)`). Enabling external plugins in the App Shell displays a security warning confirmation dialog (`role="alertdialog"`) clearly distinguishing declarative-only plugins (no executable code), external JS UI plugins (running inside a sandboxed `<iframe>` over permission-checked `plugin-bridge/1` RPC without host DOM, session token, or direct Tauri IPC access, while disclosing remaining risks of permission misuse and in-panel UI phishing), and external WASM plugins (running in an isolated WASM sandbox with individual hash-pinned approval), and resiliently re-scans `<vault>/.stratomicon/plugins/` so malformed or legacy-spec external packages are isolated, logged at `Error`, and surfaced in `RuntimeStatus.externalPluginErrors` without blocking valid siblings or policy enablement. Re-enabling a disabled external JS UI plugin in Settings also requires explicit user confirmation explaining the sandboxed `<iframe>` model and remaining permission/panel risks.
3. **Per-Plugin Enablement (`global:plugins.policies.<plugin_id>.enabled`, `device` / `vault_local`, default `true`):** Non-required Core plugins (such as `app-pdf`) and External plugins can be toggled off (`PluginStatus::Disabled`), immediately unloading UI modules, stylesheets, slots, file handlers, sync rules, rulesets, and returning `HTTP 403` on asset URLs. Mandatory Core plugins (`required true`) MUST reject disablement with `RequiredPluginCannotBeDisabled`.
4. **Hash-Pinned External WASM Approval (`wasm_approved`, `wasm_sha256`, `wasm_approved_at`, `device` / `vault_local`):**
   - `set_external_wasm_approval` applies strictly to `PluginOrigin::External` plugins and MUST reject `PluginOrigin::Core` plugins with `OriginMismatch`.
   - Approving an external plugin records `wasm_approved true`, `wasm_sha256 "<64-char hex>"` pinning the exact canonical `stratomicon-plugin-sha256-v1` digest of the loaded external plugin package (`package_sha256`), and `wasm_approved_at <utc_timestamp>` (`STRAT-CONFIG-008`).
   - Pinning the full canonical package digest protects `plugin.nom`, UI scripts, `rulesets/*.nom`, AND the `.wasm` binary together: if ANY runtime file in an approved external plugin changes on disk or via sync, its computed `package_sha256` differs from `wasm_sha256`, and effective WASM approval MUST evaluate to `false` (`PendingWasmApproval`) using constant-time digest comparison until the user explicitly re-approves the new package digest.
   - Every `PluginDescriptor` exposes an explicit `wasm_approved: bool` (`wasmApproved` on the wire) so UI controls never infer approval state from `status` alone.
5. **Host-Permission Governance and Hash-Pinned External Approval (`approved_permissions`, `permissions_sha256`, `permissions_approved_at`, `device` / `vault_local`):**
   - Host-privileged capabilities (`clipboard:read`, `clipboard:write`, `secrets:read`, `secrets:write`, `system_fs:read`, `system_fs:write`, `system_fs:trash`, `system_devices:read`, `system_devices:manage`, `os:launch`) split strictly by verified `PluginOrigin`:
     - **Verified Core plugins (`PluginOrigin::Core`):** Permanently hold every host permission declared in their compile-time SHA-256 whitelisted `plugin.nom`. Settings -> Plugins displays these permissions read-only as `"Built-in (always granted): ..."` without revoke controls, and `set_plugin_host_permissions` MUST reject any `PluginOrigin::Core` target with `OriginMismatch`.
     - **External plugins (`PluginOrigin::External`):** NEVER activate host permissions silently from `plugin.nom` alone. Each external plugin remains `active` in Vault mode (`context.systemFs` omits unapproved methods while `getCapabilities()` returns all-false without throwing; clipboard read/write calls reject with `permission_denied`; secret operations reject with `host_permission_approval_required`) until the user explicitly approves one or more declared host permissions in Settings -> Plugins (`set_plugin_host_permissions`).
   - For External plugins, approving `system_fs:write` implies `system_fs:read` when `system_fs:read` is declared (revoking `system_fs:read` revokes `system_fs:write`), and approving `system_devices:manage` implies `system_devices:read` when `system_devices:read` is declared (revoking `system_devices:read` revokes `system_devices:manage`). By contrast, `secrets:write` MUST NEVER imply `secrets:read` and `secrets:read` MUST NEVER imply `secrets:write`.
   - External approval records `approved_permissions`, `permissions_sha256 "<64-char hex>"` pinning the exact canonical `stratomicon-plugin-sha256-v1` digest of the loaded plugin package (`package_sha256`), and `permissions_approved_at <utc_timestamp>` (`STRAT-CONFIG-008`). If ANY file inside the external plugin package changes on disk or via sync, `package_sha256` differs from `permissions_sha256` and effective host approvals evaluate to empty until the user re-approves the new package digest.
   - `PluginDescriptor` exposes `approved_host_permissions`, `host_permissions_declared`, and `risk_label` (`approvedHostPermissions`, `hostPermissionsDeclared`, `riskLabel` on the wire). Changing an external plugin's approved host permissions reloads that UI plugin live and cancels/cleans up any revoked desktop directory or device watchers.
6. **Deterministic Lifecycle Evaluation Order:** Given `(plugin_id, origin, required, wasm_mode, has_wasm_permission, wasm_artifact_available)`, `PluginTrustPolicy::evaluate_lifecycle` MUST evaluate in exact order:
   1. If `!required` and explicitly disabled -> `active = false`, `status = Disabled`.
   2. Else if `origin == External` and `!allow_external` -> `active = false`, `status = DisabledByExternalPolicy`.
   3. Else evaluate `wasm_access`:
      - `WasmMode::None` -> base `active = true`, `status = Active`.
      - `WasmMode::Optional` -> base `active = true`, `status = Active` (if `Allowed`), `PendingWasmApproval` (if external approval missing or hash-mismatched), or `ActiveWithoutWasm` (if global WASM off, artifact missing, or `wasm:execute` omitted).
      - `WasmMode::Required` -> base `active = true, status = Active` (if `Allowed`); `active = false, status = PendingWasmApproval` (if `PendingApproval`); `active = false, status = DisabledByWasm` otherwise.
   4. **Dependency Fixed-Point Closure (`requires` -> `DisabledByDependency`):** After base lifecycle evaluation across all registered plugins, `PluginRegistry` MUST compute the cycle-safe least fixed point of effective active plugins: starting from all base-active plugins, iteratively deactivate any plugin whose declared `requires` contains a `<plugin_id>` that is missing or not in the current effective active set until convergence (breaking mutual cycles cleanly by deactivating every cycle participant). Deactivated dependents report `active = false`, `status = DisabledByDependency` (`"disabled_by_dependency"` on the wire), and `missing_dependencies` (`missingDependencies`, ordered as declared) while preserving their persisted `enabled` preference in local `settings.json` so re-enabling the prerequisite reactivates dependents automatically. Every `PluginDescriptor` exposes `requires` and `missing_dependencies`.
7. **Resilient External and Atomic Dev Plugin Reload (`CoreApi::reload_external_plugins`):**
   - `CoreApi::reload_external_plugins` (exposed over Tauri IPC `reload_external_plugins` and HTTP `POST /api/plugins/reload`, and explicitly excluded from MCP) resiliently stages `<vault>/.stratomicon/plugins/` (when a vault is open and `allow_external` is `true`, isolating broken or non-superseded legacy packages into `LogLevel::Error` logs and `RuntimeStatus.externalPluginErrors` while ignoring strictly older superseded versions at `Debug`) together with strict atomic staging of any configured `--dev-plugin` checkouts (always rescanned when configured) before mutating the active registry.
   - If staging fails fatally (for example, a syntax error while editing an explicit `--dev-plugin` `plugin.nom` or a directory-level I/O error), `CoreApi` logs the full error detail at `LogLevel::Error` (`plugins.external.reload_failed`) and leaves existing registered plugins, trust policy, WASM cache, and active `CompiledRegistry` intact. On success, changed or removed plugins evict stale compiled WASM modules from the LRU cache, `CompiledRegistry` recompiles, desktop `system_fs` handles reconcile against updated descriptors, and `CoreEvent::PluginsChanged` is emitted.
   - On desktop targets with one or more `--dev-plugin` directories configured, `stratomicon-app` runs a single dedicated `notify` watcher thread (`300 ms` trailing-edge debounce, skipping `.git/`, hidden dot-entries, `tests/`, `docs/`, `scripts/`, `types/`, `dist/`, `node_modules/`, and `target/`, never acquiring `CoreApi` inside the OS callback) that invokes `CoreBridge::reload_external_plugins()`, logs malformed edits at `WARN` without crashing, and tears down cleanly on process exit.
8. **Strictly In-Memory Per-Session Dev Trust Override (`--dev-trust-host-permissions`, `dev_session_trust`):**
   - Approvals for `dev_mode == true` plugins NEVER persist to `settings.json`, and dev plugins NEVER inherit persisted hash-pinned WASM or host-permission approvals from `settings.json`.
   - Calling `set_plugin_host_permissions` or `set_plugin_wasm_approval` against a `dev_mode == true` plugin, or launching desktop Stratomicon with `--dev-trust-host-permissions` (which pre-approves declared host permissions for the configured `--dev-plugin` checkouts), stores approvals strictly in memory on `PluginService` keyed by exact `(plugin_id, canonical_root)`.
   - Active in-memory dev trust survives `package_sha256` edits across `reload_external_plugins()` for that exact `(plugin_id, canonical_root)`, reports `dev_trust_active: true` (`devTrustActive: true`) on `PluginDescriptor` / `PluginDescriptorDto`, resets automatically when the process exits, and MUST NEVER leak to regular (non-dev) external plugins, which retain strict hash-pinned `settings.json` persistence unchanged.

### 4.3 Capability Permissions and Defense-in-Depth Enforcement (`STRAT-PLUGIN-013`)

Every manifest permission MUST be enforced authoritatively in the Rust backend (`stratomicon-plugin` / `CoreApi`) and mirrored by the frontend capability-enforcement layer (`frontend/plugin-host/sandbox.js`, `frontend/plugin-host/iframe_host.js`, `frontend/plugin-host/iframe_rpc.js`, `frontend/plugin-host/iframe_rpc_methods.js`, `frontend/plugin-host/iframe_rpc_system_fs.js`, `frontend/shell/plugins.js`). For verified Core plugins, `ScopedPluginTransport` enforces API scoping directly in the trusted App Shell realm; for all external JavaScript UI plugins, `ScopedPluginTransport` backs the host-side `plugin-bridge/1` `MessageChannel` RPC boundary isolating each external plugin inside a sandboxed `<iframe>` (`STRAT-PLUGIN-022`):

| Permission Token | Origin Scope | Backend Gate (`CoreApi` / `PluginRegistry`) | Frontend Sandbox Gate | Capability Granted |
| :--- | :--- | :--- | :--- | :--- |
| `settings:read` | Core or External | `plugin_settings_get`, WASM `"settings"` injection | `context.settings.{get,getAll,watch}` / `pluginSettingsGet` | Read own isolated `plugin:<id>` space across all three buckets plus public Global domains (`global`, `editor`) and Core-declared `global_read_domains` (`STRAT-CONFIG-010`). Strictly zero cross-plugin reads for Core and External alike. |
| `settings:write` | Core or External | `plugin_settings_{set,set_batch,remove}`, WASM `"settingsMutations"` | `context.settings.{set,setBatch,remove}` / `pluginSettings{Set,SetBatch,Remove}` | Mutate own `plugin:<id>` space freely across `device`, `vault_local`, and `vault_shared` within quotas (plus Core-only `global_write_domains`: `app-docs` -> `editor`/`history`, `app-log` -> `logging`, `app-sync` -> `sync`). Strictly zero cross-plugin writes. |
| `file:read` | Core or External | `plugin_read_vault_file_base64`, `plugin_resolve_vault_file_handle`, WASM ABI v2 `stratomicon_host::{file_size, read_file_slice}` streaming file input | `openVaultFile`, `listEntities`, `getEntity`, `listVaultFiles`, `readVaultFileBase64`, `resolveVaultFileUrl`, `openFileExternally`, version history read | Read vault `.nom` entities, file listings, version history snapshots, and non-`.nom` files. |
| `file:write` | Core or External *(Tauri-only `plugin_import_vault_file` is Core-only)* | `plugin_copy_folder`, `plugin_copy_vault_file`, `plugin_create_binary_vault_file`, `plugin_create_raw_text_file`, `plugin_delete_vault_file`, `plugin_delete_folder`, `plugin_import_vault_file` (Core-only Tauri IPC), `plugin_move_folder`, `plugin_move_vault_file`, `plugin_rename_folder`, `plugin_save_raw_text_file` | `context.files.*`, entity/folder create/copy/save/patch/restore/delete | Mutate vault files and folders inside the active vault root (binary writes bounded by `MAX_VAULT_BINARY_BYTES` and disallow `.nom`; host path import restricted to verified Core over Tauri IPC). |
| `clipboard:read` | Core (non-revocable built-in) or External *(requires hash-pinned user approval)* | `PluginRegistry` effective host-permission check + Tauri native OS clipboard snapshot bridge (`read_clipboard_fingerprint`, `read_clipboard_snapshot`) | `context.shell.clipboard.{read,resolvePasteMenu,executeAction}`, `windowShell.registerClipboardTarget`, `context.clipboard` (`.nom` handlers) | Read active internal/OS clipboard payload (`ClipboardPayload`) and execute registered paste actions (metadata-only `getInfo()`/`clipboard:changed` remain redacted without `clipboard:read`). |
| `clipboard:write` | Core (non-revocable built-in) or External *(requires hash-pinned user approval)* | `PluginRegistry` effective host-permission check + Tauri native OS clipboard write bridge (`write_clipboard_text`) | `context.shell.copyText`, `context.shell.clipboard.{copy,cut,clear}`, `windowShell.registerClipboardTarget`, `context.clipboard` (`.nom` handlers) | Write typed `ClipboardItem` or plain UTF-8 text to the host Shell clipboard and synchronized OS clipboard (non-Core additionally requires interactive focus and active `userActivation`). |
| `secrets:read` | Core (non-revocable built-in) or External *(Tauri IPC only; requires hash-pinned user approval; never implied by `secrets:write`)* | `CoreApi::plugin_get_secret`, `plugin_has_secret`, `plugin_secret_storage_status` (`require_host_permission`) | `context.secrets.{get,has,getStorageStatus}` (`sandbox_secrets.js`, `secrets.*` RPC) | Read or check existence of secrets owned exclusively by this plugin in OS keyring or bounded session fallback storage. |
| `secrets:write` | Core (non-revocable built-in) or External *(Tauri IPC only; requires hash-pinned user approval; never implies `secrets:read`)* | `CoreApi::plugin_set_secret`, `plugin_delete_secret`, `plugin_secret_storage_status` (`require_host_permission`) | `context.secrets.{set,delete,getStorageStatus}` (`sandbox_secrets.js`, `secrets.*` RPC) | Store or delete secrets owned exclusively by this plugin in OS keyring or bounded zero-disk RAM session fallback storage. |
| `system_fs:read` | Core or External *(desktop Tauri IPC only; requires hash-pinned user approval)* | `CoreApi::require_plugin_host_permission` + `plugin_system_fs_{list_places,get_disk_space,list_directory,stat_path,measure_directory_size,search_directory,list_recents,watch_directory,unwatch_directory}` (`cancel_job` and `stratomicon://system-fs-job-progress` accept any held `system_fs:*` permission and enforce per-plugin job ownership) | `context.systemFs.{listPlaces,getDiskSpace,listDirectory,statPath,measureDirectorySize,searchDirectory,listRecents,watchDirectory,unwatchDirectory,cancelJob,onJobProgress}` | Read desktop OS places (with capacity and mount metadata), per-path disk space, directories, metadata, recursive folder size measurements, search, OS recents, live directory watches (emitting `ownerPluginId`-isolated `core:fs:changed`), and own cancelable job progress (`system-fs:job-progress`). |
| `system_fs:write` | Core or External *(desktop Tauri IPC only; requires hash-pinned user approval; implies `system_fs:read` when declared)* | `CoreApi::require_plugin_host_permission` + `plugin_system_fs_{create_directory,create_file,create_symlink,rename_entry,move_entries,copy_entries,delete_permanently,compress_entries,extract_archive,set_executable,set_permissions}` | `context.systemFs.{createDirectory,createFile,createSymlink,renameEntry,moveEntries,copyEntries,deletePermanently,compressEntries,extractArchive,setExecutable,setPermissions}` | Create files/directories/symlinks, rename, copy, move, permanently delete, archive (`.zip`/`.tar.gz`), extract (`.zip`/`.tar.gz`/`.tgz`/`.tar`), and edit POSIX mode or Windows read-only permissions on desktop OS paths. |
| `system_fs:trash` | Core or External *(desktop Tauri IPC only; requires hash-pinned user approval)* | `CoreApi::require_plugin_host_permission` + `plugin_system_fs_{trash_entries,list_trash,restore_trash_entries,empty_trash}` | `context.systemFs.{trashEntries,listTrash,restoreTrashEntries,emptyTrash}` | Move desktop files/folders to OS Trash / Recycle Bin (returning created Trash entry IDs in input order for undo), list Trash entries, restore, and empty Trash. |
| `system_devices:read` | Core or External *(desktop Tauri IPC only; requires hash-pinned user approval)* | `CoreApi::require_plugin_host_permission` + `plugin_system_fs_{list_devices,watch_devices,unwatch_devices}` | `context.systemFs.{listDevices,watchDevices,unwatchDevices}` | List desktop storage/removable devices and subscribe to live device hotplug inventory events (`ownerPluginId`-isolated `core:devices:changed`). |
| `system_devices:manage` | Core or External *(desktop Tauri IPC only; requires hash-pinned user approval; implies `system_devices:read` when declared)* | `CoreApi::require_plugin_host_permission` + `plugin_system_fs_{mount_device,unmount_device,eject_device}` | `context.systemFs.{mountDevice,unmountDevice,ejectDevice}` | Mount, unmount, and safely eject removable storage devices (rejects protected OS/system mounts and non-removable fixed drives; maps busy mounts to `system_fs_device_busy`). |
| `os:launch` | Core or External *(desktop Tauri IPC only; requires hash-pinned user approval)* | `CoreApi::require_plugin_host_permission` + `plugin_system_fs_{list_open_with_apps,open_with_app,set_default_app,open_terminal}` | `context.systemFs.{listOpenWithApps,openWithApp,setDefaultApp,openTerminal}` | Enumerate OS applications, launch files with a selected app, set Linux XDG default file associations, and open a native terminal in a desktop directory. |
| `sync:rules` | Core or External | `sync_rules_for`, `plugin_get_sync_rules_for`, `invoke_sync_hook` | `pluginGetSyncRulesFor` | Contribute and query file-type synchronization rules and invoke sync hooks. |
| `sync:manage` | **Core-only** (`OriginMismatch` for External) | WebDAV sync config, test, status, trigger, and conflict inspection/resolution | `getSyncStatus`, `getWebdavSyncConfig`, `configureWebdavSync`, `testWebdavConnection`, `triggerSync`, `listSyncConflicts`, `getSyncConflict`, `resolveSyncConflict` | Manage vault WebDAV synchronization and resolve multi-device sync conflicts (`app-sync`). |
| `wasm:execute` | Core or External *(External requires hash-pinned approval)* | `invoke_command`, `invoke_sync_hook`, `inspect_wasm_plugin_info` | `invokePluginCommand` (own `pluginId` pinned) | Execute declared sandboxed WASM commands and hooks. |
| `log:read` | **Core-only** (`OriginMismatch` for External) | `plugin_get_logs` | `pluginGetLogs` | Read the full unified diagnostic log buffer. |
| `log:manage` | **Core-only** (`OriginMismatch` for External) | `plugin_clear_logs` | `pluginClearLogs` | Clear memory log buffer and delete local daily log files. |
| *(none required)* | Core or External | `plugin_log_event` (active plugin required, 128 events/sec rate-limited, redacted); `plugin_system_fs_get_capabilities` | `context.log.*` / `pluginLogEvent`; `context.systemFs.getCapabilities` | Emit structured diagnostic logs stamped strictly `PLUGIN:<own_id>` and query read-only desktop capability flags without throwing. |

`stratomicon-server` HTTP endpoints MUST NOT expose arbitrary host OS filesystem (`system_fs:*`), storage device (`system_devices:*`), or OS process launch (`os:launch`) operations; desktop `context.systemFs` executes strictly over Tauri desktop IPC on Windows and Linux (returning `system_fs_unavailable` on Android and all-false capabilities in HTTP browser mode). For non-Core plugins over `plugin-bridge/1` (`frontend/plugin-host/iframe_rpc_system_fs.js`), `systemFs.openWithApp`, `systemFs.openTerminal`, `systemFs.setDefaultApp`, `systemFs.mountDevice`, `systemFs.unmountDevice`, and `systemFs.ejectDevice` additionally require interactive focus AND active `navigator.userActivation.isActive`, and all fourteen mutating `system_fs:write` / `system_fs:trash` methods (`createDirectory`, `createFile`, `createSymlink`, `renameEntry`, `moveEntries`, `copyEntries`, `compressEntries`, `extractArchive`, `deletePermanently`, `setExecutable`, `setPermissions`, `trashEntries`, `restoreTrashEntries`, `emptyTrash`) require active interactive focus (`isAuthorizedInteractive()`), alongside live post-revocation descriptor checks. Desktop `system_fs` enforces explicit anti-DoS caps (`MAX_SYSTEM_PATH_BYTES = 4_096`, `MAX_ACTIVE_WATCHES = 64`, `MAX_ACTIVE_DEVICE_WATCHES = 64`, `MAX_CONCURRENT_JOBS = 64`, `MAX_DIR_ENTRIES = 10_000`, `MAX_BATCH_PATHS = 10_000`, `MAX_SEARCH_RESULTS = 2_000`, `MAX_MEASURE_DIRS = 50_000`, `MAX_MEASURE_ENTRIES = 250_000`, `MAX_MEASURE_HARDLINK_TRACK = 65_536`, `MAX_TREE_OPERATIONS = 100_000`, `MAX_TRASH_ENTRIES = 2_000`, `MAX_OPEN_WITH_APPS = 32`, `MAX_ARCHIVE_ENTRIES = 20_000`, `MAX_ARCHIVE_INPUT_BYTES = 512 MiB`, `MAX_ARCHIVE_EXTRACT_BYTES = 512 MiB`, `MAX_ARCHIVE_DEPTH = 64`), enforces per-plugin job ownership on `cancel_job`, scopes `system_fs_changed` and `system_devices_changed` strictly to their owning plugin (`ownerPluginId` stripped prior to delivery), and losslessly revokes all owned directory and device watchers (filtering any queued coalesce batches) on `VaultClosed`, plugin disablement, global external-plugin disablement, or `system_fs:read` / `system_devices:read` revocation. Cancelable desktop operations (`copyEntries`, `moveEntries`, `deletePermanently`, `compressEntries`, `searchDirectory`, `extractArchive`, `measureDirectorySize`, `setPermissions`) stream opt-in progress off-lock over the dedicated desktop Tauri IPC channel `stratomicon://system-fs-job-progress` strictly when the caller supplies a validated non-empty `options.jobId` (anonymous calls incur zero pre-scan I/O, zero progress allocations, and zero IPC events): intermediate updates throttle at `50 ms` per job, lifecycle phase transitions (`scanning` -> `running` -> guaranteed terminal `completed` | `cancelled` | `failed`) emit immediately, pre-scans never follow symlinks and fall back cleanly to indeterminate streaming if `MAX_TREE_OPERATIONS` is exceeded, `currentPath` is sanitized against control/BiDi characters and truncated to `MAX_PROGRESS_PATH_BYTES = 1_024`, and the App Shell delivers frozen `"system-fs:job-progress"` events (with `pluginId` stripped) strictly to the owning plugin while it remains active and holds declared and approved `system_fs:read`, `system_fs:write`, or `system_fs:trash` via `context.systemFs.onJobProgress(handler)` or `context.shell.on("system-fs:job-progress", handler)`. MCP interfaces MUST remain excluded from plugin enablement, external plugin opt-in, WASM policy/approval mutations, host-permission approvals, `system_fs:*`, `system_devices:*`, `os:launch`, and file-handling overrides ([Server and MCP Specification](strat-server-mcp-spec.md)).

## 5. Ecosystem Integration: Rulesets, Configuration, UI, Routing, Sync, and WASM

### 5.1 `STRAT-RULESET 0.5.0` Delivery and Active-Plugin-Only Recompilation (`STRAT-PLUGIN-014`)

Plugins are the sole activation channel for `STRAT-RULESET 0.5.0` schemas (`STRAT-RULESET-003`):

1. **Packaging and Reading:** A plugin declares zero to `MAX_MANIFEST_RULESETS` (`16`) schema files via `ruleset_file` blocks in `plugin.nom`. The `PluginRegistry` reads each declared `.nom` file directly from the plugin's Directory or `.nomp` archive (or inline test fixture) enforcing `MAX_RULESET_FILE_BYTES` (`256 KiB`) and valid UTF-8.
2. **Origin and Verified Namespace Binding:** When collecting active plugin rulesets for `STRAT-RULESET` compilation, the host MUST tag every ruleset input using verified loader metadata (never trusting the ruleset file's self-declared `namespace` alone):
   - Verified mandatory Core plugins (`PluginOrigin::Core` with `required == true`) receive `(RulesetOrigin::Core, "core")`.
   - Verified optional Core plugins (`PluginOrigin::Core` with `required == false`) AND active `PluginOrigin::External` plugins receive `(RulesetOrigin::External, plugin.id)`, enforcing strict external-plugin namespace parity (`namespace <plugin_id>`, `<plugin_id>::<noun>` directives) so optional Core block plugins behave identically to external plugins and degrade cleanly when disabled.
3. **Active-Plugin-Only Recompilation Trigger:** `CoreApi` MUST recompile its active immutable `CompiledRegistry` strictly from currently **active** plugins (`active == true`) whenever active plugin membership changes: Core plugin configuration, vault open/close, external plugin reload, `set_allow_external_plugins`, `set_global_wasm_enabled`, `set_plugin_enabled`, `set_plugin_wasm_approval`, or config updates altering plugin trust policy.
4. **Deterministic Failure Resilience:**
   - Core plugin rulesets MUST compile cleanly; if an external plugin contributes an invalid, namespace-mismatched, or conflicting ruleset during full active compilation, `CoreApi` MUST record an `ERROR` diagnostic under `PLUGIN` (carrying the `CompileError` code and offending entity/rule metadata) and fall back cleanly to compiling verified active Core plugin rulesets alone (preserving Core schema integrity without publishing a partial broken registry per `STRAT-RULESET-011` #6).
   - Disabling a plugin or closing a vault immediately removes its rulesets on recompilation, allowing existing `.nom` files using those directives to degrade gracefully (`NOM-EXT-001`, `STRAT-RULESET-016`).

### 5.2 `STRAT-CONFIG` Unified Settings Ownership and `config_section` Declarations (`STRAT-PLUGIN-015`)

Every plugin integrates with the unified domain-scoped Settings Store (`STRAT-CONFIG-009`, `STRAT-CONFIG-010`) through its verified `<plugin_id>` with strict zero-cross-plugin isolation:

1. **Isolated Own Space (`plugin:<plugin_id>`):** Every active plugin (`Core` or `External`) automatically owns `plugin:<plugin_id>` without manifest boilerplate and freely selects `device`, `vault_local`, or `vault_shared` per key. No plugin (neither Core nor External) may read or write another plugin's `plugin:<other>` space (`ConfigScopeForbidden`).
2. **Global Store Access (`global:<domain>`):** All plugins holding `settings:read` MAY read public Global Store domains (`global`, `editor`). Verified Core plugins MAY additionally declare non-public `global_read_domains` (`app`, `core`, `editor`, `global`, `history`, `logging`, `sync`, `thumbnails`) and `global_write_domains` (`editor`, `history`, `logging`, `sync`) in `plugin.nom`. Neither Core nor External plugins may directly mutate host-privileged domains (`plugins`, `vaults`).
3. **Optional `config_section` UI Metadata (`storage_bucket`):** A plugin MAY declare up to `MAX_MANIFEST_CONFIG_SECTIONS` (`8`) `config_section` blocks specifying `section`, `storage_bucket` (`device` | `vault_local` | `vault_shared`, default `device`), optional `auto_form`, `settings_title`, `settings_order`, and `description`. `storage_bucket` binds `auto_form` / `createConfigForm` to its target bucket and Synced vs Local indicator without restricting per-key bucket choice via `context.settings`.
4. **Quota, Epoch Guard, and Mediation:** External plugin writes remain strictly bounded by `MAX_EXTERNAL_SYNCED_PLUGIN_BYTES` (`16 KiB` in `vault_shared`) and `MAX_EXTERNAL_LOCAL_PLUGIN_BYTES` (`64 KiB` in `device` / `vault_local`, `STRAT-CONFIG-012`), mediated solely through `SettingsService`, frozen `context.settings` (`get`, `getAll`, `set`, `setBatch`, `remove`, `watch`, exposing zero `pluginId` parameter), `plugin-bridge/1` `settings.{get,set,setBatch,remove}` RPC, and WASM `"settings"` / `"settingsMutations"`. All `vault_local` and `vault_shared` writes carry `expected_vault_epoch` (`StaleVaultEpoch`).
5. **Reactive Settings Watching (`context.settings.watch`):** Both Verified Core plugins (including `.nom` and file handlers) and sandboxed External `<iframe>` plugins expose `context.settings.watch(callback, options?) => () => void` with identical semantics. Watchers enforce `settings:read` and `STRAT-CONFIG-010` readable scope isolation (`config_scope_forbidden` for unauthorized Global domains or invalid buckets), default to the caller's own `plugin:<id>` space (or `{ global: "<domain>" }` for a readable Global Store domain), subscribe to `core:settings:changed` and `core:resync`, coalesce rapid event bursts via microtask, fetch via `settings.get` / `settings.getAll` guarded by monotonic generation, active `vault_epoch`, and disposal/unsubscribe state, deliver deeply frozen entry maps with `{ bucket, keys, reason, scope, vaultEpoch }` metadata (with optional `{ immediate: true, bucket? }`), isolate listener exceptions, and dispose automatically on unsubscribe, `context.signal` abort, or iframe unmount.

### 5.3 App Shell UI, Asset Delivery, and Four-Stage File Routing (`STRAT-PLUGIN-016`)

1. **Asset Delivery Containment, Untrusted JS MIME Downgrade, Custom-Protocol CORS, CSP Parity, and Conditional Caching:** Both `stratomicon-plugin://plugins/<plugin_id>/<asset_path>` (Tauri IPC) and `GET /api/plugins/<plugin_id>/assets/<asset_path>` (`stratomicon-server`) MUST validate `<plugin_id>` (`STRAT-PLUGIN-004`) and `<asset_path>` (`STRAT-PLUGIN-007`), reject excluded unhashed runtime paths (`node_modules`, `target`, `tests`, `wasm`, `*.nomp`) in both unpacked directories and `.nomp` archives, reject inactive or disabled plugins with `HTTP 403` (`plugin_disabled`), reject missing plugins or assets with `HTTP 404`, and cap responses at `MAX_PLUGIN_ASSET_BYTES` (`4 MiB`, `HTTP 413`). Handlers resolve asset metadata (`ResolvedPluginAsset`) before reading asset bytes so `ETag` (`If-None-Match`, RFC 9110 weak comparison) revalidations return `304 Not Modified` with zero file-body reads, and single-range `Range: bytes=...` requests return `206 Partial Content` (or `416 Range Not Satisfiable`) with `Accept-Ranges: bytes`. Untrusted raw file routes (`/vault/*`, `/system-file/*`, and `/api/files/raw/*`) MUST downgrade executable JavaScript MIME types (`.js`, `.mjs`, `text/javascript`, `application/javascript`) to `text/plain; charset=utf-8` paired with `X-Content-Type-Options: nosniff`, preserving `text/javascript` strictly on verified plugin asset routes (`/plugins/*`) and static frontend hosting (`--frontend-dir`). On Tauri desktop and Android, `stratomicon-plugin://` handles `OPTIONS` CORS preflights (`204 No Content`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`, `Access-Control-Allow-Headers: Range, If-None-Match`), exposes `Access-Control-Expose-Headers: ETag, Accept-Ranges, Content-Range, Content-Length`, and allows CORS (`Access-Control-Allow-Origin` + `Vary: Origin`) strictly for the three Tauri WebView origins (`tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`) and the three plugin-protocol self-origins (`stratomicon-plugin://localhost`, `http://stratomicon-plugin.localhost`, `https://stratomicon-plugin.localhost`) so sandboxed plugin iframes can import ES modules cross-origin from the App Shell while rejecting opaque `"null"`, `"*"`, external web origins, and loopback HTTP ports. Tauri's application CSP (`tauri.conf.json`) MUST symmetrically permit all three plugin-protocol origins (`stratomicon-plugin:`, `http://stratomicon-plugin.localhost`, `https://stratomicon-plugin.localhost`) across `script-src`, `style-src`, `img-src`, `connect-src`, `frame-src`, and `object-src`.
2. **Tile Window Shell Slot Coverage, Per-Slot Entrypoints, and Multi-Window Primitives:** Manifests declare optional `ui_slot` blocks targeting any of the four canonical Tile Shell regions (`window`, `top_bar`, `ribbon_action`, `settings`), with optional per-slot `entry` (`.js`/`.mjs`) and `styles` (`.css`) overrides (falling back to root `ui.entry` / `ui.styles` when omitted, and allowing multi-slot plugins to omit root `ui` completely when every slot supplies `entry`), explicit `window_mode` (`single` | `multi`), `placement` (`top` | Core-only `bottom` | `none`), `capabilities` (`nom_entity_host`, `vault_file_host`), and minimum tile dimensions (`min_width`, `min_height`). Runtime window mounting, flat zero-reparent BSP projection, per-window opt-in Left/Right/Bottom drawers (`windowShell.registerDrawerView`), single-window enforcement, and deterministic teardown follow [UI Framework 0.2.0](strat-ui-framework-spec.md). To eliminate repetitive multi-window boilerplate across Core and External plugins:
   - **`shell.mountWindowSlot(slotId, handlers)`:** Declarative helper for registering a `region window` slot's per-instance lifecycle (`mount`, `unmount`, optional `onFocus`, `onBlur`, `onOpenEntity`, `onOpenVaultFile`, `onOpenSystemFile`, `onOpenLink`, `findWindowForEntity`, `findWindowForVaultFile`, `onResize`, and `onWorkspaceChanged`) with automatic per-window instance tracking, signal-scoped teardown, and host-coordinated dispatch.
   - **`windowShell.registerStateProvider(provider)`:** Registers a per-window state provider (`capture()` / `restore(state)` / optional `reset()`) on a live `WindowShell` instance so the Tile App Shell persists, restores, duplicates, and layout-Undoes individual tiled window instances cleanly through the plugin's disposable session state (`STRAT-PLUGIN-020`) without requiring plugins to hand-roll global window-ID state maps.
3. **Four-Stage Non-`.nom` File Routing:**
   1. Native `.nom` files ALWAYS resolve to `FileDispatchResult::NativeNom` and never route to plugins.
   2. Local per-device `global:file-handling` overrides in `device` `settings.json` (`STRAT-CONFIG-008`: `external`, `none`, or `plugin:<id>` targeting a matching active plugin) take precedence over automatic plugin routing.
   3. Automatic active plugin resolution (`PluginRegistry::resolve_file_handler`) selects the winning active handler deterministically by: (a) highest numeric `priority`, (b) `PluginOrigin::Core` over `PluginOrigin::External`, and (c) lexicographically smallest `<plugin_id>`. When the winning `file_handler` declares `window_slot <slot_id>`, handler resolution resolves `ui_entry` and `ui_styles` from the target `window_slot` before falling back to root `ui`, and the Tile App Shell routes `shell.openVaultFile(relativePath, options)` directly to the registered Tile Window `<plugin_id>:<slot_id>` (preferring an existing window matched via `findWindowForVaultFile` unless `newWindow: true`) without opening or focusing a `vault_file_host` window; when `file_handler` omits `window_slot`, the Shell routes to `vault_file_host` hosting the custom element `ui.tag_name`. For `external_open`, the Shell launches via `transport.openFileExternally` directly without focusing `vault_file_host` (falling back only if OS launch fails).
   4. Unmatched files fall back to built-in UTF-8 `RawText` (for valid UTF-8 files up to `MAX_RAW_TEXT_FILE_BYTES = 2_097_152` / `2 MiB`) or `BinaryUnsupported` with OS external application handoff.
   5. **Deterministic `/system-file/<token>` Single-File Grant Revocation:** When desktop `shell.openSystemFile` mints a read-only single-file `/system-file/<token>` capability grant (`frontend/shell/file_routing.js`) for a supporting `onOpenSystemFile` window slot (such as `app-media:viewer` or `app-pdf:viewer`), the host and receiving viewer MUST deterministically revoke the previous or unused grant token (`revokeSystemFileGrant`) on sibling navigation (`step_system_file_grant_sibling`), target switch (such as switching to a vault file or another system file), unhandled/error fallback, window close, or plugin teardown so single-file capability tokens never linger beyond active display.
4. **Registrable External Link Routing (`link_handler` & `shell.openExternalLink`):**
   1. Plugins MAY declare up to `MAX_MANIFEST_LINK_HANDLERS` (`8`) `link_handler` blocks in `plugin.nom` specifying `targets` (`url`, `local_path`, or both), `window_slot <slot_id>` (matching a declared `ui_slot` with `region window`), and optional numeric `priority` (default `100`).
   2. `CoreApi::list_link_handlers` and `CoreApi::set_link_handler` expose effective per-device `link-handling` routing (`external`, `none`, or `plugin:<plugin_id>`, defaulting to highest-priority active `link_handler` plugin or `external` OS browser / reveal-only OS file manager when unconfigured).
   3. The App Shell routes inline external links through authoritative `shell.openExternalLink(kind, target, options)` (`frontend/shell/link_routing.js`): `"none"` stops without launching, `"plugin:<id>"` validates the active plugin's declared `link_handler` and `window_slot` and delivers `{ kind, label, newWindow, target, windowId }` to `onOpenLink` (or host-only `"shell:open-link"` in sandboxed iframes), and `"external"` delegates strictly validated `http(s)://` URLs to the OS browser or validated local paths to reveal-only OS file manager inspection (`openExternalUrl` / `openLocalPathInFileManager`). Non-Core invocations over `plugin-bridge/1` (`shell.openExternalLink` and `nom.openExternalLink`, with external `.nom` block/entity handlers bound to the handler plugin's own caller context) require active user activation and interactive focus; when routing resolves to OS `"external"` for an External plugin lacking declared and hash-pinned approved `os:launch`, the host MUST present a confirmation dialog displaying the exact URL or local path and plugin name before invoking the OS handler (failing closed when no host confirmation overlay is available).

### 5.4 Declarative Sync Rules and Programmatic Sync Hooks (`STRAT-PLUGIN-017`)

`stratomicon-plugin` exposes transport-agnostic sync contracts prepared for a future `crates/stratomicon-sync` WebDAV synchronization engine:

1. **Rule Resolution (`PluginRegistry::sync_rules_for`):** Native `.nom` files always resolve to core text defaults (`TextLineMerge`, `MemoryFirst`, `KeepBoth`, `Prompt`; `NOM Sync 1.0.0` governs `.nom` reconciliation). For non-`.nom` files, if the winning active file-handler plugin declares both `PluginPermission::SyncRules` and a `sync` block in `plugin.nom`, its `SyncRuleSpec` applies; otherwise core binary defaults (`BinaryAtomic`, `DiskFirst`, `KeepBoth`, `Reload`) apply. Plugin callers querying sync rules via `CoreApi::plugin_get_sync_rules_for` MUST hold `sync:rules`.
2. **Programmatic Hook Delegation (`PluginRegistry::invoke_sync_hook`):** When effective rules specify `delegate_plugin` (`on_conflict`, `watch_external_changes`) or `plugin_decide` (`memory_authority`), callers construct a `SyncHookContext` and invoke `invoke_sync_hook(plugin_id, &context)`, requiring an active plugin, `sync:rules`, `wasm:execute`, declared hook membership in `wasm.hooks`, and executable WASM policy.
3. **Typed Decision and Safe Fallback:** Guests return a `SyncDecision` (`AcceptLocal`, `AcceptRemote`, `KeepBoth`, `MergedContent(Vec<u8>)`, or `DeferToUser { reason }`). Whenever WASM is disabled, unapproved, missing, or traps, sync callers receive a typed `PluginError` and fall back deterministically to `DeferToUser` or `KeepBoth`.

### 5.5 Sandboxed WASM Runtime and Host-Guest ABI v2 (`STRAT-PLUGIN-018`)

Sandboxed WASM execution is encapsulated behind the `WasmEngine` trait and Cargo feature `wasm-runtime` (enabled by default). The default `WasmiEngine` executes pure-Rust `wasmi` interpretation (portable without JIT across Windows, Linux, and Android) with no arbitrary filesystem, process, or network imports.

1. **Default Sandbox Limits (`WasmSandboxLimits`):**
   - `max_module_bytes`: `8_388_608` bytes (`8 MiB`)
   - `max_input_bytes`: `8_388_608` bytes (`8 MiB`)
   - `max_output_bytes`: `1_048_576` bytes (`1 MiB`)
   - `max_memory_bytes`: `16_777_216` bytes (`16 MiB`)
   - `max_fuel`: `5_000_000` instructions per invocation
   - `max_file_read_bytes`: `33_554_432` bytes (`32 MiB` cumulative read budget across all `read_file_slice` host calls per invocation)
   - `MAX_WASM_FILE_SLICE_BYTES`: `65_536` bytes (`64 KiB` maximum per `read_file_slice` call)
   - `MAX_GUEST_ERROR_BYTES`: `512` bytes (guest-reported error messages are sanitized of control/BiDi scalars and truncated at a UTF-8 boundary)
2. **Compiled-Module LRU Cache and Eviction:**
   - `WasmiEngine` maintains a bounded `std`-only LRU cache (`DEFAULT_MAX_CACHED_WASM_MODULES`: `32` on desktop, `8` on Android) keyed by `(plugin_id, package_sha256, module_relative_path)` (`WasmModuleCacheKey`) so repeated invocations bypass disk/ZIP reads, SHA-256 rehashing, and WASM bytecode recompilation.
   - Disabling a plugin, reloading or clearing plugin registries, revoking WASM trust policy, or invoking `CoreApi::trim_memory` evicts affected or all cached compiled modules immediately to reclaim RAM.
3. **Host-Guest ABI v2 (`WASM_ABI_VERSION = 2`):** Guest modules target `wasm32-unknown-unknown`, receive strictly read-only host imports under module `"stratomicon_host"`, and export:
   - **Host Imports (`"stratomicon_host"`):**
     - `file_size() -> i64`: Returns the active contained vault file size in bytes (`>= 0`) when a file input is attached, or `-1` when no file input is attached.
     - `read_file_slice(offset: i64, dst_ptr: i32, len: i32) -> i32`: Reads up to `min(len, MAX_WASM_FILE_SLICE_BYTES)` bytes starting at `offset` from the attached read-only file handle directly into guest linear memory at `dst_ptr`, returning bytes read (`>= 0`), `0` at/past EOF or when `len == 0`, `-1` (`HOST_ERR_NO_FILE`) when no file is bound, `-2` (`HOST_ERR_INVALID_ARGS`) on invalid arguments (`offset < 0`, `dst_ptr <= 0`, `len < 0`) or out-of-bounds guest linear-memory range, or `-3` (`HOST_ERR_IO_OR_LIMIT`) on I/O failure or exceeded `max_file_read_bytes` budget.
   - **Guest Exports:**
     - `memory`: Guest linear memory.
     - `stratomicon_alloc(len: i32) -> i32`: Allocates a guest input buffer.
     - `stratomicon_dealloc(ptr: i32, len: i32)` *(Optional)*: Releases temporary guest buffers (not invoked by the ephemeral per-call host `Store`, which drops linear memory on return).
     - `stratomicon_plugin_info() -> i64`: Returns packed `(ptr << 32) | len` pointing to UTF-8 JSON `WasmPluginInfo` (`abiVersion == 2`, `pluginId`, `version`, `commands`, `hooks`). ABI v1 modules (`abiVersion != 2`) are rejected with `WasmExecutionFailed` without compatibility shims.
     - `stratomicon_invoke(ptr: i32, len: i32) -> i64`: Accepts `WasmInvocationRequest` JSON (`abiVersion`, `command`, `payload`) and returns packed `(ptr << 32) | len` pointing to `WasmInvocationResponse` JSON (`ok`, `data`, `error`).
     - `stratomicon_sync_hook(ptr: i32, len: i32) -> i64` *(Optional)*: Accepts `SyncHookContext` JSON and returns packed `(ptr << 32) | len` pointing to `SyncDecision` JSON.
4. **Host-Mediated I/O Binding (`CoreApi::prepare_plugin_command` / `commit_plugin_command`):** `CoreApi` mediates payload enrichment, file binding, and response effects strictly under manifest permissions while allowing `CoreBridge` to execute the compiled WASM module off the `CoreApi` mutex lock:
   - `file:read`: If `payload.relativePath` is provided, resolves the contained regular vault file path (`WasmFileInput::File(PathBuf)`) with TOCTOU symlink-free opening during off-lock WASM execution so guests stream arbitrary file ranges in `O(1)` RAM via `stratomicon_host::{file_size, read_file_slice}`. Full-file `"fileBytesBase64"` JSON injection is removed.
   - `settings:read`: Injects read-only `"settings"` (`{ own: { effective, buckets: { device, vault_local, vault_shared } }, global: { ... } }`) obeying `STRAT-CONFIG-010` least-privilege read scope and zero cross-plugin access.
   - `settings:write`: Validates and applies optional guest-returned `"settingsMutations"` (`<= 64` entries `{ bucket?, key, value?, remove? }`) strictly to the plugin's own `plugin:<id>` scope within bucket quotas during `commit_plugin_command` (after verifying unchanged `vault_epoch` and active `wasm:execute` policy).
   - Structured `"logs"` arrays (up to `32` entries per call) are sanitized and recorded under `PLUGIN:<plugin_id>`.

### 5.6 `.nom` Entity/Block Handlers and Core Vault Seeds (`STRAT-PLUGIN-019`)

1. **Symmetrical Entity and Block Web Component Dispatch:** Mandatory Core plugins (`required true`, such as `app-docs` owning unprefixed `document`, `template`, `text`, `heading`, `properties`, `callout`, `code`, `list`, `divider`), optional Core plugins (`required false`, such as `app-media` owning `app-media::image` and `app-media::video`, and `app-table` owning `app-table::table` and `app-table::query`, enforcing strict `<plugin_id>::<noun>` parity), and External plugins (owning `<plugin_id>::*` directives) register bespoke UI renderers and editors through the exact same `entity_handler` and `block_handler` manifest blocks:
   - **`PluginRegistry::resolve_entity_handler(entity_directive)`:** Selects the winning active plugin declaring an `entity_handler` matching `entity_directive` deterministically by: (a) highest numeric `priority`, (b) `PluginOrigin::Core` over `PluginOrigin::External`, and (c) lexicographically smallest `<plugin_id>`.
   - **`PluginRegistry::resolve_block_handler(entity_directive, block_directive)`:** Selects the winning active plugin declaring a `block_handler` matching `block_directive` whose `applies_to` includes `entity_directive` or `*`, deterministically by: (a) explicit `applies_to` match over wildcard `*`, (b) highest numeric `priority`, (c) `PluginOrigin::Core` over `PluginOrigin::External`, and (d) lexicographically smallest `<plugin_id>`.
   - **Inactive Handler Discovery (`resolveInactiveBlockHandler` / `resolveInactiveEntityHandler`):** Because `list_plugins` exposes read-only `blockHandlers` and `entityHandlers` metadata on inactive plugin descriptors (`disabled`, `disabled_by_dependency`, `disabled_by_external_policy`, `disabled_by_wasm`, `pending_wasm_approval`), the App Shell MAY resolve matching inactive handlers using the exact same `STRAT-PLUGIN-019` precedence strictly for read-only fallback notices (never mounting inactive plugin code or assets). Unsupported/disabled-plugin blocks MUST remain non-editable in visual Display mode (editable losslessly only in Raw `.nom` mode under `NOM-EXT-001`).
   - **Frontend Mount, Synchronous Teardown, and In-Place Theme Contract:** The App Shell mounts resolved custom elements dynamically via `frontend/plugin-host/nom_views.js` with a frozen sandboxed `{ handler, log, nom, onEvent, pluginId, resolveAssetUrl, settings, signal, transport, ui }` capability context (where `onEvent(topic, handler)` is a read-only, lifecycle-scoped subscription limited to `core:*`, `index:rebuilt`, and `vault:opened` that automatically unsubscribes on `signal` abort), registers each active mount with `frontend/plugin-host/lazy_runtime.js`, and tracks lazily imported handler modules (`file_handler`, `entity_handler`, `block_handler`) that export optional `disposePluginRuntime()` or `trimPluginMemory()` hooks. On disablement, package-hash reload, or shell unload, the host MUST synchronously abort and dispose every active mounted view for that plugin (`signal.abort()` -> `disconnectedCallback()`) BEFORE invoking `disposePluginRuntime()`, eliminating async windows where queued work or debounce timers could respawn zombie iframes against `HTTP 403` endpoints. Isolated render engines MUST additionally guard queued operations with a monotonic runtime generation incremented on `disposePluginRuntime()` and `trimPluginMemory()`, and resolve relative sandbox URLs against `globalObject.location.href`. Background `visibilitychange` trimming and vault close invoke `trimPluginMemory()`. Workspaces SHOULD propagate `theme:changed` in place via `handle.update({ ...nomContext, theme })` rather than rebuilding the workspace DOM; CSS-variable components skip DOM teardown on theme-only updates, and dynamic preview editors preserve active `<textarea>`/`<input>` DOM nodes, focus, and caret selection while refreshing only their preview surface. Entities and blocks with no active handler or active ruleset render through the workspace's `ActiveSchema`-driven generic view or lossless Layer 1 fallback notice (`NOM-EXT-001`).
   - **Zero-Exfiltration Sandboxed Render Realms and Untrusted SVG Encapsulation:** Any plugin isolating a third-party browser renderer inside an on-demand hidden `<iframe>` MUST enforce four defense-in-depth layers:
     1. **Document-Level Sandbox CSP:** The sandbox HTML document MUST declare `<meta http-equiv="Content-Security-Policy">` denying all outbound network, image, media, font, object, frame, and form traffic (`default-src 'none'; img-src 'none'; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`; `script-src` restricted strictly to `'self'` and plugin-protocol origins; `font-src 'self'`).
     2. **Upstream Tag Hardening:** Third-party HTML/SVG sanitizers inside the sandbox (such as Mermaid `dompurifyConfig`) MUST forbid network-capable and active tags (`img`, `image`, `iframe`, `object`, `embed`, `audio`, `video`, `source`, `link`, `meta`, `script`, `form`, `input`, `base`).
     3. **Host Linear Sanitization, HTML5 Foreign-Content Parsing, and Per-Mount ID Scoping:** Before mounting returned SVG into the host document, the plugin MUST parse strictly via inert `DOMParser` (`image/svg+xml`, falling back safely to inert `text/html` ONLY for well-framed `<svg>...</svg>` documents whose `<foreignObject>` labels contain unclosed HTML5 `<br>`/`<hr>` tags), enforce an explicit element allowlist, strip `on*`, external URL attributes, and non-local `url(...)` values across all SVG `<funciri>` presentation attributes (`fill`, `stroke`, `filter`, `clip-path`, `mask`, `mask-image`, `marker*`, `cursor`), strip CSS comments and decode CSS Syntax Level 3 backslash escapes (`\<hex>`) and filter `@import`, `@font-face`, `url(...)`, `image-set(...)`, and scriptable CSS tokens to a bounded fixed point (failing closed by dropping `<style>` on non-convergence), and namespace every internal `id` attribute and fragment/selector/`aria-*` reference uniquely per mount (preserving compound class and pseudo selectors) so cached diagrams and Split View panes share zero duplicate DOM IDs.
     4. **Shadow DOM Encapsulation:** Mounted sanitized SVGs MUST be encapsulated inside an open `ShadowRoot` whenever supported by the runtime DOM so SVG `<style>` rules and `@keyframes` cannot leak into the App Shell Light DOM.
2. **Core-Only Starter Vault Seeding (`PluginRegistry::read_active_core_vault_seeds`):** Returns `(plugin_id, source, target, raw_nom)` entries strictly from active `PluginOrigin::Core` plugins in deterministic `(plugin_id, target)` order. Core validates every seed via Layer 1 `NOM Base 1.0.0` before writing into an empty vault, keeping `stratomicon-core` free of hardcoded domain files.

### 5.7 Disposable Per-Vault Plugin Session State (`STRAT-PLUGIN-020`)

Active UI plugins MAY persist disposable, non-synced per-vault UI session state (such as open views, active selections, scroll offsets, or panel filters) inside `<app_local_data_dir>/vaults/<vault_id>/workspace_state.json` via `context.state` without declaring additional manifest permissions:

1. **Active-Plugin Gate (`PluginRegistry::require_active`):** Every `CoreApi::plugin_{get,save,clear}_workspace_state` call verifies that `<plugin_id>` is currently registered and active (`PluginError::PluginNotFound` / `PluginError::PluginDisabled` otherwise), while `frontend/plugin-host/sandbox.js` pins `<plugin_id>` to the verified caller and blocks host-only batch/clear routes.
2. **Quota Isolation and Payload Bounds:** Each plugin owns exclusively its own `plugins.<plugin_id>` JSON slice (`version >= 1`, JSON nesting depth `<= 16`, zero NUL bytes). Per-entry serialized UTF-8 byte caps are `MAX_CORE_PLUGIN_STATE_BYTES` (`256 KiB`) for verified Core plugins and `MAX_EXTERNAL_PLUGIN_STATE_BYTES` (`64 KiB`) for External plugins, within `MAX_WORKSPACE_STATE_PLUGINS` (`128`) entries and `MAX_WORKSPACE_STATE_FILE_BYTES` (`1 MiB`) total per vault. Oversized writes fail with `CoreError::WorkspaceStateTooLarge`; malformed payloads fail with `CoreError::WorkspaceStateInvalidPayload`.
3. **Non-Destructive Lifecycle, Per-Window State Providers, and Fault Tolerance:** Disabling or uninstalling a plugin MUST NOT erase its saved slice on disk so re-enabling the plugin can restore state cleanly, while the App Shell falls back deterministically when that plugin's window type is unavailable. Multi-window plugins SHOULD register per-instance state providers via `windowShell.registerStateProvider({ capture, restore, reset? })` so the host automatically coordinates per-window capture/restore across session saves, window close-state Undo, and window duplication within the plugin's isolated `plugins.<plugin_id>` slice. If a plugin's `restore()` handler throws, rejects, returns `false`, or encounters an unsupported schema version, the Shell invokes its `resetToDefault()` hook, clears only that plugin's broken slice, and isolates sibling plugins. Plugins MUST NEVER store secrets, tokens, passwords, or unsaved document contents in disposable session state (`STRAT-CONFIG-013`).

### 5.8 Zero-Code Declarative `.nom` Views (`STRAT-PLUGIN-021`)

Plugins MAY bundle pure declarative `.nom` view files via `view_file` blocks without shipping JavaScript or WebAssembly. Declarative views conform strictly to `NOM Base 1.0.0` (no grammar extensions) and execute exclusively through the trusted built-in frontend renderer and Step 14 Query Engine:

1. **Trust Preservation (`DeclarativeOnly`):** Declaring `view_file` blocks alongside `ruleset_file` blocks (without `ui`, `ui_slot`, `entity_handler`, `block_handler`, `wasm`, or desktop host permissions) MUST keep the plugin classified as `PluginExecutionModel::DeclarativeOnly`, `RiskLevel::Low`, `PluginIsolationLevel::DataModelOnly`, `PluginCodeAuditability::DeclarativeData`, and `PluginTrustRequirement::MinimalDataOnly`.
2. **Closed `NOM Base 1.0.0` `view` Entity Schema (`view_spec 0.1.0`, `MAX_VIEW_DEPTH = 3`):**
   - **Root Entity (`depth 1`):** Exact `view <entity_id> <modified_utc>` (zero `NOM Base 1.0.0` header attributes permitted on root `view` or Top-Level View Blocks; `ViewInvalidValue` otherwise) with required fields `view_spec 0.1.0`, `id <lowercase_ident>` (unique within the owning plugin), `title "<label>"` (`<= 128` scalars), `view_type table | list | board`, plus optional `icon <lowercase_ident>`, `order <u32>` (default `100`), `page_size <u32>` (`1..=200`, default `50`), `description "<text>"` (`<= 512` scalars), and board-only `group_by <field>` (required for `board`, forbidden for `table`/`list`) and `group_order <val1> [<val2> ...]` (`1..=32` unique non-blank tokens).
   - **Singleton `source` Block (`depth 2`, required):** Optional `target entities | blocks` (default `entities`), `entity_type <directive>`, `block_type <directive>`, `path_prefix "<relative_folder>"` (traversal-rejected), up to `MAX_VIEW_FILTERS = 16` nested `filter` sub-blocks (`depth 3`: `field`, `op` in `eq|neq|gt|gte|lt|lte|contains|in|exists|missing`, `value` or `values` `<= 64`, optional `block_directive` for `entities`, optional `case_sensitive`), and up to `MAX_VIEW_SORTS = 4` nested `sort` sub-blocks (`depth 3`: `by` in `field|title|modified|path|position|incoming_link_count`, `field` when `by field`, optional `block_directive`, `direction asc | desc`).
   - **Repeatable `column` Blocks (`depth 2`, `1..=32` unique `(block_directive, field)` pairs):** `field` (built-in metadata key or `.nom` directive), optional `block_directive <directive>` (allowed strictly when `source.target == entities` and `field` is not a built-in metadata key, projecting Top-Level Block fields such as `properties.typ` or custom plugin block fields), `label "<text>"`, allowlisted `renderer` (`text | badge | date | link | boolean | number`), optional `sortable <bool>` (default `true`).
   - **Repeatable `action` Blocks (`depth 2`, `0..=16`):** Strict allowlist `kind` (`open_entity`, `create_entity` with `label` + `template` and/or `entity_type` + optional `target_folder`, or `set_entity_field` with `label`, `field`, and fixed Layer 1 `value` token executed via OCC-protected `set_entity_field`). Expressions, inline scripts, and arbitrary code are strictly forbidden.
3. **Deterministic Query Compilation and Non-Crashing Diagnostics:** `compile_declarative_view_query` translates every validated `DeclarativeViewSpec` (plus optional runtime sort/filter/pagination overrides) deterministically into a validated Step 14 `VaultQuery`, projecting direct custom column fields and `group_by` into `select_fields` and Top-Level Block column fields (`column.block_directive`) into `select_block_fields` (bounded by `MAX_QUERY_SELECT_BLOCK_DIRECTIVES = 16`, returned on `EntityQueryHit.block_fields` in deterministic document order) while excluding built-in metadata keys (`title`, `modified`, `path`, `directive`, `entity_id`, `incoming_link_count`, `outgoing_link_count`, `validation_status`, `plain_text`). During directory or `.nomp` discovery, missing/oversized/non-UTF-8 `view_file` entries fail package verification (`ViewFileNotFound` / `ViewFileTooLarge` / `ViewInvalidUtf8`), whereas schema validation failures or duplicate `view.id` collisions record non-crashing `DeclarativeViewDiagnostic` entries on `PluginDescriptor.declarative_view_diagnostics` while valid sibling views remain available on `PluginDescriptor.declarative_views` sorted by `(order, id)`.

### 5.9 Isolated External UI `<iframe>` Sandbox and `plugin-bridge/1` RPC Protocol (`STRAT-PLUGIN-022`)

Every external JavaScript UI plugin (`origin == External`) across Tile Shell windows, Top Bar status pills, Settings panes (`frontend/shell/plugins.js`), `.nom` entity and block handlers (`frontend/plugin-host/nom_views.js`), and non-`.nom` file handlers (`frontend/plugin-host/file_views.js`) MUST execute inside a dedicated isolated `<iframe>` managed by `frontend/plugin-host/iframe_host.js`. Verified Core plugins (`origin == Core`) execute directly in the App Shell realm (`CoreIntegrated`) using the exact same public Shell and UI Kit abstractions, and declarative-only plugins (`DeclarativeOnly`) execute zero JavaScript.

1. **Zero Main-Realm Execution for External UI Scripts:** The App Shell MUST NEVER invoke dynamic ES-module `import()` on an external plugin script in the main frontend realm and MUST NEVER attach external plugin `<link data-plugin-style>` tags to the host `document.head`. For every `ui_slot`, the host resolves the effective entry script as `slot.entry ?? manifest.ui?.entry` and effective stylesheet as `slot.styles ?? manifest.ui?.styles`. Host asset loading (`frontend/transport/plugin_assets.js`) fetches verified external JS and CSS text on the host side within `MAX_PLUGIN_SANDBOX_ASSET_BYTES` (`4 MiB`), enforcing scheme allowlists (`http:`, `https:`, `stratomicon-plugin:`) and rejecting embedded URL credentials and protocol-relative URLs, and transfers the source to the isolated frame solely after channel authentication.
2. **Mandatory `<iframe>` Sandbox Attributes, Restrictive CSP, and Zero-Reparent Tiling:**
   - Every mounted external plugin `<iframe>` MUST carry `sandbox="allow-scripts"` and `referrerpolicy="no-referrer"`, and MUST NOT include `allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-forms`, `allow-modals`, or `allow-pointer-lock`. Hosts MUST NOT populate the frame via `iframe.srcdoc`.
   - Under Tauri, the host loads an immutable static HTML loader document from the dedicated custom-protocol route `/sandbox` (`stratomicon-plugin://localhost/sandbox` or `http(s)://stratomicon-plugin.localhost/sandbox`, `GET`/`HEAD` only, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, zero `Access-Control-Allow-Origin`) so the frame does not inherit the host `tauri.conf.json` CSP and host `script-src` remains strictly locked down without `blob:` or `'unsafe-inline'`. The `/sandbox` route emits an HTTP `Content-Security-Policy` header pinning its exact inline loader script digest:
     `default-src 'none'; script-src 'sha256-<static_loader_digest>' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'`
   - In HTTP/browser mode or environments without `transport.resolveSandboxFrameUrl()`, the host falls back to loading the static, host-owned HTML bootstrap document (`frontend/plugin-host/sandbox_bootstrap.js`) via a host `blob:` URL (revoked immediately upon handshake completion or teardown) carrying an equivalent embedded `<meta http-equiv="Content-Security-Policy">` tag (`script-src 'self' 'sha256-<bootstrap_digest>' blob:`).
   - All inline scripts are static (zero untrusted interpolation) and pinned by their exact FIPS 180-4 SHA-256 Base64 digest (forbidding `'unsafe-inline'` scripts and `'unsafe-eval'`). Because `sandbox="allow-scripts"` assigns an opaque origin (`"null"`) and `connect-src 'none'` forbids network fetches, the plugin cannot access `window.__TAURI__`, host DOM, `localStorage`, cookies, session tokens, or external network endpoints.
   - Because the Tile Stage projects every live `WindowShell` as a flat sibling under `.tile-stage-windows` (hiding background workspaces and non-focused Maximum Mode windows with `visibility: hidden; inert = true`), splitting, swapping, moving across workspaces, or maximizing a window MUST NEVER reparent or reload the sandboxed `<iframe>`.
3. **Authenticated `MessageChannel` Handshake and Sandboxed UI Kit Injection:**
   - The host generates a fresh 128-bit random hexadecimal `nonce`, passes it via `#nonce=<hex>` on the frame URL (`/sandbox#nonce=<hex>` under Tauri, or `<blob_url>#nonce=<hex>` in fallback mode), and validates `event.source === iframe.contentWindow`, `event.origin === "null"`, `event.data.protocol === "plugin-bridge/1"`, and `event.data.nonce === nonce` on every handshake message.
   - On the Tauri `/sandbox` path, the static loader emits `sandbox:loader-ready` (leaving `#nonce=` intact), receives a single-use `host:bootstrap` carrying `baseStyles` and `bootstrapSource` (removing its listener immediately), injects the base `<style>` and an iframe-local `<script src="blob:...">` (revoked on load/error), and then executes `runSandboxBootstrap`. The host ignores duplicate `sandbox:loader-ready` messages and never sends `host:bootstrap` on the direct `blob:` fallback path.
   - Upon verified `sandbox:ready`, the host creates a dedicated `MessageChannel`, keeps `port1`, transfers `port2` inside `host:init` (carrying `entrySource`, `entryPath`, post-order rewritten `entryModules` built by `frontend/plugin-host/sandbox_modules.js`, optional `stylesSource`, host-read `uiKitStylesSource` (`stratomicon-ui.css` + sandbox window-drawer rules), initial `themeSnapshot` (`{ theme, motion, tokens }` via `frontend/plugin-host/iframe_assets.js`), `windowId`, window tile metrics, sanitized `.nom` or file context, and plugin descriptor snapshot), detaches the global `window` `"message"` listener immediately, and revokes any frame `blob:` URL.
   - Inside the opaque iframe, the bootstrap applies `themeSnapshot` (setting `data-theme`, `data-motion`, and `data-surface` on `documentElement` plus Tier 2 CSS custom properties), injects the themed CSS, materializes the contained static ES module graph into iframe-local `blob:` URLs appending sanitized `//# sourceURL=plugin://<plugin_id>/<module_path>` comments for DevTools stack traces and breakpoints (and handles lazy dynamic `import("./...")` calls through host RPC `plugin.loadModuleGraph`, capped at `24 MiB` / `512` files per session and revoking all module `blob:` URLs on unmount), and injects a frozen capability context (`frontend/plugin-host/sandbox_context.js`) exposing `context.ui` (all seven safe-DOM namespaces: `components`, `dom`, `overlays`, `pointerDrag`, `selection`, `shortcuts`, `theme`), `context.shell` (including `createIcon`, `isModalOpen`, `isContextMenuOpen`, and `registerCommand`), `windowContext.windowShell` (for `window` surfaces, deduplicating and microtask-coalescing repeated `setTitle`/`setSubtitle`/`setIcon`/`setDirty`/`setHeaderBadge`/`setHeaderActions` RPCs, plus `launchParams`, `onBeforeClose`, `onExternalFileDrop`, `onCaptureCloseState`, `startDrag`, and `registerDropTarget`), `context.files`, `context.log`, `context.previews`, `context.secrets`, `context.settings`, `context.state`, `context.systemFs`, `context.thumbnails`, `context.transport`, and `context.signal`, all backed exclusively by `plugin-bridge/1` RPC. For `nom_block` and `nom_entity` surfaces, the bootstrap also attaches automatic `#plugin-root` `ResizeObserver`/`MutationObserver` height reporting (`nom.reportHeight`), `nom.createIcon`, and `nom.onRegisterFocusTarget` (while preserving Core-callback stripping for `onCopyText` and `onOpenPluginSettings`).
   - **Coordinated In-Iframe Per-Window Drawers:** When an external `window` plugin calls `windowContext.windowShell.registerDrawerView("left" | "right" | "bottom", spec)`, the sandbox bootstrap renders the drawer panes inside the window's single sandboxed iframe (sharing in-memory JS state with its central canvas and applying the identical docked vs overlay container-width rules) while registering drawer descriptors over `plugin-bridge/1` (`windowShell.syncDrawers`) so the host `WindowShell` header renders native Left/Right/Bottom drawer toggle buttons and overflow `⋮` menu actions that dispatch `host:event` `"window:drawer-command"` back into the iframe.
4. **Versioned `plugin-bridge/1` Message Protocol (`frontend/plugin-host/iframe_rpc.js`, `frontend/plugin-host/iframe_rpc_methods.js`, `frontend/plugin-host/iframe_rpc_system_fs.js`):**
   - **Plugin -> Host (`rpc:request` & `sandbox:focus`):** Requests carry `{ protocol: "plugin-bridge/1", type: "rpc:request", id, method, params }` where `id` is a safe positive integer or non-empty string (`<= 64` chars), `method` is a declared allowlisted method (`<= 96` chars), and `params` is a plain JSON-compatible object validated against prototype-pollution keys (`__proto__`, `constructor`, `prototype`), nesting depth `<= MAX_RPC_DEPTH` (`16`), and serialized size `<= MAX_RPC_PAYLOAD_BYTES` (`1 MiB`). Interaction inside the iframe (`pointerdown` / `focusin`) emits `{ protocol: "plugin-bridge/1", type: "sandbox:focus" }` over `port2` so the host Tile Stage focuses the enclosing window immediately without requiring cross-origin DOM reads.
   - **Host Enforcement, Fail-Closed Live Authorization, Reverse-RPC Bounds, and Read-Only `.nom` Guards:** The host enforces per-frame sliding-window rate limits (`MAX_RPC_REQUESTS_PER_SECOND = 120`), concurrency caps (`MAX_INFLIGHT_RPC_REQUESTS = 32`), per-call timeouts (`DEFAULT_RPC_TIMEOUT_MS = 15_000`), **fail-closed live descriptor authorization** (`resolveLivePlugin()` + `isPluginActive(livePlugin)` across `sandbox.js`, `iframe_rpc.js`, `iframe_rpc_methods.js`, and `iframe_rpc_system_fs.js`, rejecting disabled/revoked plugins immediately with `plugin_disabled` or `permission_denied`), `vault_epoch` checks (`stale_vault_epoch`), and disposal checks (`plugin_unloaded`). On `nom_block` and `nom_entity` surfaces (`frontend/plugin-host/nom_views.js`), read-only `.nom` contexts (`currentNomContext.readOnly === true`) enforce a fail-closed mutation guard rejecting `nom.mutateBlock` and `nom.mutateFile` with `permission_denied` and suppressing `onInputBlock`/`onInputFile`/`onCommitInline`/`onCancelInline`/`onDirtyChange` (`false`). Unsolicited iframe-to-host control events and reverse-RPC responses (`frontend/plugin-host/iframe_host.js`) enforce payload depth/size bounds (`inspectUntrustedPayloadBounds`), sliding-window throttling (`MAX_SANDBOX_FOCUS_PER_SECOND = 20` per `1_000 ms` on `sandbox:focus` and `sandbox:shortcut`), and metadata-only `recordSecurityDenial` + rate-limited `plugin_sandbox.security_denied` warnings without retaining untrusted payloads. The host routes every allowlisted method (`settings.{get,set,setBatch,remove}`, `secrets.{get,set,has,delete,getStorageStatus}`, `log.event`, `log.batch`, `state.*`, `files.*` including `createRawTextFile`, `transport.*` including entity block/field patches, document version history, and change groups, `systemFs.*` with live permission re-checks, `openWithApp`/`openTerminal`/`setDefaultApp`/`mountDevice`/`unmountDevice`/`ejectDevice` `userActivation`+focus gating, and all fourteen mutating `system_fs:write`/`system_fs:trash` methods interactive focus gating, `shell.*`, `windowShell.*`, and surface-scoped `nom.*` including `nom.openExternalLink` / `file.openExternally`) strictly through that plugin's bound `ScopedPluginTransport`, `ScopedPluginSystemFsApi`, `WindowShellApi`, and guarded `ShellPluginApi`. Allowlisted `windowShell.*` methods cover `setTitle`, `setSubtitle`, `setIcon`, `setDirty`, `setHeaderActions`, `setHeaderBadge`, `setBeforeCloseGuardActive`, `setCaptureCloseStateActive`, `setDropTargetConfig`, `startTransferDrag`, `syncDrawers`, `focus`, `close`, and `getMetrics` (while `setDrawerOpen`, `activateDrawerView`, `onBeforeClose`, `onExternalFileDrop`, `onCaptureCloseState` via `host:capture-close-state` -> `sandbox:capture-close-state-result` for layout Undo state restore, `startDrag`, and `registerDropTarget` coordinate with the host lifecycle and transfer bridges); allowlisted `shell.*` methods cover `spawnWindow` (own window types, with `launchParams`), `focusWindow` (own windows), `closeWindow` (own windows), `getFocusedWindowId` (own windows), `getOpenWindows` (own windows), `getVaultSnapshot` (requires `file:read`), `openContextMenu` (automatically normalizing separators, flattening depth `> 4` leaves, stripping decorative separators under tight budgets, and folding excess top-level items into a `"More"` submenu before enforcing host-verified coordinate translation clamped strictly to the calling `<iframe>` bounding rect and the strict `32`-node / depth-`4` host ceiling, returning selections via host-only `"shell:context-menu-select"`), `openEntity`, `openExternalLink`, `openVaultFile`, `isModalOpen`, `isContextMenuOpen`, `notify`, `openSettings` (own sections), `closeSettings`, `copyText`, `emit`, `getPlatformCapabilities`, `getTheme`, `getVaultEpoch`, `registerAction`, `registerCommand`, `unregisterAction`, `unregisterCommand`, `showConfirm`, `showPrompt`, `showContextMenu`, and `showDialog`. `shell.emit` MUST reject all reserved topics (`RESERVED_SHELL_EVENT_TOPICS`, any `core:*` or `system-fs:*` prefix) AND external-forbidden topics (`"logging:changed"`, `"shell:command-run"`, `"shell:context-menu-select"`, `"shell:open-link"`) with `permission_denied`. Shell-admin and Core-only operations are absent from the allowlist and return `unknown_method`; missing permissions return `permission_denied`; cross-scope config writes return `config_scope_forbidden`; OCC conflicts preserve `expectedRevision` and `currentRevision` inside `revision_conflict`.
   - **Host -> Plugin (`rpc:response` & `host:event`):** Responses carry `{ protocol: "plugin-bridge/1", type: "rpc:response", id, ok: true, result }` or `{ protocol: "plugin-bridge/1", type: "rpc:response", id, ok: false, error: { code, message, expectedRevision?, currentRevision? } }`. Host push events (`{ protocol: "plugin-bridge/1", type: "host:event", event, payload }`) deliver:
     - `theme:changed`: carries `{ motion, theme, tokens }` where `theme` is `"dark" | "light"`, `motion` is `"system" | "reduce" | "no-preference"`, and `tokens` is the live Tier 2 CSS custom-property snapshot (`buildThemePayload` in `frontend/plugin-host/iframe_assets.js`). Inside the sandbox, `applyThemeSnapshot` MUST apply `data-theme` and `data-motion` onto the iframe `documentElement` (automatically activating `html[data-motion="reduce"]` rules inside the isolated document) and deliver `{ motion, theme, tokens }` to sandbox-local `context.shell.on("theme:changed", ...)` listeners.
     - `shell:command-run`: host-only invocation event carrying `{ commandId, context? }` dispatched solely by the host Command Palette or context-menu Action Registry to run the matching sandbox-local callback registered via `context.shell.registerCommand` or `context.shell.registerAction` (`STRAT-PLUGIN-023`). When triggered from a context menu, `context` is strictly permission-filtered (omitting `ownerData`, foreign `windowId`, foreign `selectedText`, and `file:read`-protected fields when `file:read` is absent).
     - `shell:context-menu-select`: host-only invocation event carrying `{ itemToken }` dispatched solely when the user activates an item supplied by that sandboxed frame's `context.shell.openContextMenu` call, invoking and clearing the sandbox-local callback map cleanly (also cleared on unmount or subsequent menu opens).
     - `resize` (`ResizeObserver`), `memory:trim` (invoked during host `trimAllPluginRuntimes()` to trim active sandbox thumbnail bindings and thumbnail pools and revoke unpinned `blob:` URLs), `window:focus`, `window:blur`, `window:drawer-command`, `window:external-file-drop`, `window:header-action`, `window:transfer-leave`, `window:transfer-complete`, `window:workspace-changed`, `shell:open-link`, `slot:action`, `slot:activate`, `nom:update`, `session-state:changed`, `session-state:flush`, `session-state:reset`, `vault:epoch`, `unmount`, dedicated transfer probe messages (`host:transfer-over`, `host:transfer-drop`), owner-scoped `"system-fs:job-progress"` (strictly when the owning plugin holds declared and approved `system_fs:read`, `system_fs:write`, or `system_fs:trash`, with `pluginId` stripped), and strictly permission-filtered `core:event` / `core:resync` deltas (`file:read` for entity/file/folder events, `settings:read` limited to own `plugin:<id>` or public `global`/`editor` scopes, declared+approved `system_fs:read` for `system_fs_changed`, never forwarding `logs_*` or `vault_registry_changed`).
5. **Crash Isolation, In-Place Retry Recovery, and Leak-Free Teardown:**
   - Unhandled `error` and `unhandledrejection` events and fatal initialization failures inside the sandbox send `{ protocol: "plugin-bridge/1", type: "plugin:error", fatal, message }`. Fatal crashes or handshake timeouts stop the RPC channel, close the port, clear synced drawers, revoke all commands registered by that frame, log a rate-limited `plugin_sandbox.error`, detach the iframe, and render an isolated safe-DOM alert card (`.plugin-sandbox-error-card`, `role="alert"`, `data-role="plugin-sandbox-error"`, built by `frontend/plugin-host/iframe_slots.js`) inside the plugin's existing wrapper without affecting the host Shell or sibling windows.
   - **In-Place `"Retry plugin"` and `handle.retry()` Recovery:** Every crash card mounted by `mountSandboxedPluginIframe` includes a safe-DOM `"Retry plugin"` button (`data-action="retry-sandbox-plugin"`) wired to `handle.retry()`. Invoking `handle.retry()` (via the button or host recovery code) MUST verify live lifecycle eligibility (`!disposed`, `!unmounting`, `isAlive()`, `isPluginActive()`, and `isCurrentEpoch()`, returning `Promise.resolve(false)` otherwise), stop any residual active channel, increment the monotonic `sessionGeneration` token (invalidating stale in-flight asset fetches, handshake timers, and port messages from prior attempts), construct a fresh `<iframe sandbox="allow-scripts">` inside the existing `.plugin-sandbox-host` wrapper without recreating the enclosing `WindowShell` or disturbing BSP tile geometry, invoke `options.onIframeReplaced(nextIframe)` so the Tile Stage updates its window-iframe focus map, and run a new authenticated `MessageChannel` handshake returning the refreshed `Promise<boolean>` readiness promise.
   - On window close, vault close, plugin disablement, or host disposal, the host sends `unmount` over `port1`, waits up to `DEFAULT_UNMOUNT_TIMEOUT_MS` (`120 ms`) for `sandbox:unmounted` (or notifies immediately on synchronous teardown), closes `port1`, navigates the iframe to `"about:blank"`, removes the `<iframe>` from the DOM, and disconnects all host listeners and observers.
6. **Remaining Trust Boundaries:** Browser `<iframe>` isolation prevents direct host DOM access, token theft, and direct Tauri IPC access, but does not prevent a trusted external plugin from misusing permissions explicitly granted by the user (such as `file:write` or approved `system_fs:*`) or presenting misleading UI inside its own sandboxed window.

### 5.10 Unified Action and Command Registration (`context.shell.registerAction` / `registerCommand`, `STRAT-PLUGIN-023`)

Both verified Core plugins (`frontend/shell/plugin_api.js`) and sandboxed External UI plugins (`frontend/plugin-host/sandbox_context.js`) MAY register user-invokable global commands (`Fast Switcher -> Commands`, opened via `Alt+Shift+P` or typing `>` in Fast Switcher) and typed contextual actions (merged into context menus by `frontend/shell/context_menu_resolver.js`) through `context.shell.registerAction(spec)` or `context.shell.registerCommand(spec)` without declaring additional manifest permissions:

1. **Action Specification and Synchronous Disposer:**
   - `spec` MUST be a plain object providing non-empty `id` (string), non-empty `title` (string), and callable `run: (actionContext?) => Promise<unknown> | unknown`, plus optional `contexts` (array of up to `8` standard context kinds such as `"global"`, `"nom-entity"`, `"nom-block"`, `"vault-file"`, `"vault-folder"`, `"text-input"`, `"workspace-surface"`, `"workspace-pill"`, `"window"`, `"graph-node"`, `"log-entry"`, `"bookmark"`, `"tag"`, or plugin-namespaced `<plugin_id>:<kind>`; defaults to `["global"]`), `routing` (`"focused_window" | "spawn_or_focus"` for host-routed idempotent multi-window commands), `slotId` (optional target `region window` slot ID used with `routing`), `shortLabel` (`<= 32` chars), `danger` (boolean), `menuGroup`, `menuOrder`, declarative `whenContext` (up to `8` primitive equality predicates evaluated synchronously on the host with zero async RPC), `category`, `description`, `icon`, `keywords`, `shortcut`, and Core-only dynamic callbacks (`when`, `isDisabled`, `isChecked`, `resolveLabel`).
   - **Host-Routed Idempotent Multi-Window Commands (`routing: "focused_window" | "spawn_or_focus"`):** When multiple tiled instances of a multi-window plugin register the same logical command ID with `routing`, the host deduplicates them into a single logical Command Palette entry (tracking active window-instance registrations so closing one window does not unregister the command while sibling instances remain mounted):
     - `routing: "focused_window"` dispatches invocation strictly to the currently focused tiled window instance belonging to the registering plugin (and optional `slotId`), performing no action if no matching window is focused.
     - `routing: "spawn_or_focus"` focuses an existing live window instance for the plugin's target `slotId` (preferring the currently focused matching window, or spawning a new instance of that slot when none is open) before dispatching invocation to that instance.
   - `context.shell.registerAction(spec)` and `context.shell.registerCommand(spec)` return a synchronous, idempotent disposer `() => void` that unregisters the action cleanly (returning a no-op disposer when the plugin context is already disposed or invalid).
2. **Host Registry Normalization, Namespace Isolation, and Caps (`frontend/shell/action_registry.js`, `frontend/shell/command_registry.js`):**
   - Core actions: `id` up to `128` chars (no C0/DEL control chars, no prototype keys `__proto__`, `constructor`, `prototype`), `title` up to `120` chars, `shortLabel` up to `32` chars, `category` up to `64` chars, `description` up to `200` chars, `icon` up to `48` chars, up to `12` `keywords` (`<= 48` chars each), `shortcut` up to `32` chars.
   - External actions over `plugin-bridge/1`:
     - Registered via RPC `"shell.registerAction"` or `"shell.registerCommand"` and removed via RPC `"shell.unregisterAction"` or `"shell.unregisterCommand"` (`frontend/plugin-host/iframe_rpc_methods.js`).
     - Host-side sanitization enforces `id` matching `/^[a-z0-9:_-]+$/` (`<= 64` chars), non-empty `title` (`<= 80` chars), `shortLabel` (`<= 32` chars), `menuGroup` (`<= 32` chars), `category` (`<= 40` chars), `description` (`<= 160` chars), `shortcut` (`<= 32` chars), `icon` (`<= 32` chars), up to `8` `contexts` (standard kinds or `<plugin_id>:*` only), up to `8` `whenContext` entries, and up to `8` `keywords` (`<= 32` chars each), stripping C0/DEL control characters.
     - **Automatic Namespace Prefixing:** Whenever an external plugin submits an `id` that does not already begin with `<plugin_id>:`, the host `ShellActionRegistry` MUST automatically prefix it as `<plugin_id>:<id>` so external plugins can never hijack built-in `shell:*` commands or collide with sibling plugins.
     - **Per-Plugin Registration Cap:** External plugins MUST be capped at `MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32` concurrent registered commands and contextual actions combined (`too_many_requests` on attempt `33`). Re-registering an existing ID from the same sandbox frame cleanly replaces the previous registration without consuming an additional slot.
     - **Permission-Filtered Context Delivery:** Both host-side `whenContext` evaluation and `"shell:command-run"` payload delivery MUST filter context data strictly by the receiving external plugin's permissions (stripping `entityId`, `relativePath`, `folderPath`, `directive`, `blockId`, and related vault fields when `file:read` is absent, stripping foreign `windowId` and foreign `selectedText`, and never exposing Core `ownerData` or DOM nodes).
3. **Host-Only Invocation Channel and Spoof-Blocking:**
   - Executing a registered external command or contextual action dispatches host-only `host:event` `"shell:command-run"` with `{ commandId, context? }` directly over that frame's authenticated `MessagePort`, invoking the plugin's sandbox-local `run(context)` callback and reporting uncaught synchronous or asynchronous errors through `plugin:error` (`fatal: false`).
   - External calls to `context.shell.emit("shell:command-run", ...)` MUST be rejected by the host RPC gate (`EXTERNAL_FORBIDDEN_SHELL_EVENT_TOPICS`) with `permission_denied`, preventing cross-frame or self-spoofed command invocations.
4. **Fault Isolation and Automatic Unload Revocation:**
   - Uncaught errors thrown or rejected by any Core or External action handler MUST be isolated from the App Shell and recorded via diagnostic logging without crashing the Command Palette or context menu.
   - Calling the returned disposer removes the action immediately (and sends `"shell.unregisterAction"` / `"shell.unregisterCommand"` for external frames). Unloading, disabling, reloading, or crashing a plugin MUST automatically revoke all actions owned by that plugin (`commandRegistry.unregisterPluginCommands(pluginId)` and per-frame RPC releaser teardown) with zero orphan Command Palette or context menu rows.

### 5.11 Cross-Window Typed Data Transfer (`STRAT-PLUGIN-024`)

Both verified Core plugins and sandboxed External UI plugins hosting `region window` slots MAY exchange typed data across tiled windows through `windowContext.windowShell.startDrag(pointerEvent, spec)` and `windowContext.windowShell.registerDropTarget(spec)` brokered by `frontend/shell/data_transfer.js` and `frontend/shared/data_transfer.js`:

1. **Typed Transfer Identifiers and Payload Bounds:**
   - Standard Shell transfer types are `"stratomicon/nom-blocks"`, `"stratomicon/nom-entities"`, `"stratomicon/system-fs-entries"`, `"stratomicon/vault-files"`, and `"text/plain"`. Custom plugin-defined transfer types MUST match `/^plugin:[a-z][a-z0-9-]{0,31}\/[a-z][a-z0-9._-]{0,63}$/`.
   - Each `startDrag` call and each `registerDropTarget` call accepts at most `MAX_TRANSFER_TYPES = 8` unique valid types; each window accepts at most `MAX_DROP_TARGETS_PER_WINDOW = 8` registered targets.
   - `hints` (`<= 16 KiB`), `samePluginMeta` (`<= 32 KiB`), and `payload` (`<= 256 KiB`) MUST be plain JSON-compatible structures deep-cloned with prototype-pollution keys (`__proto__`, `constructor`, `prototype`) stripped, nesting depth `<= 16`, cycle rejection, and recursive `Object.freeze`. `allowedEffects` is allowlisted to `"move"` and/or `"copy"` (default `["move"]`), and `thresholdPx` clamps to `0..48` (default `6`).
2. **Strict Default-Deny and Two-Stage Privacy:**
   - Any window that has not explicitly registered a matching drop target via `windowShell.registerDropTarget` MUST reject all drops. Any two active windows (same plugin or cross-plugin, Core or External) MAY negotiate whenever at least one offered type matches `accepts`.
   - During hover (`onDragOver`), targets receive a frozen `WindowTransferOffer` containing `{ allowedEffects, clientX, clientY, hints, isSamePlugin, isSameWindow, itemCount, localX, localY, requestedEffect, sessionId, sourcePluginId, sourceWindowId, types }` with NO `payload`; optional `samePluginMeta` MUST be omitted whenever `targetPluginId !== sourcePluginId`.
   - Only an explicit `{ accepted: true, effect?, label? }` (or `true`) evaluation authorizes delivery of the frozen `payload` inside `onDrop(transfer)`, and only an explicit `{ accepted: true, effect? }` (or `true`) return from `onDrop` commits an accepted `WindowTransferResult`. Thrown errors, timeouts, `false`, `null`, or missing `accepted: true` MUST fail closed. All vault or host filesystem mutations remain strictly governed by the executing plugin's own permissions.
3. **External Sandbox Bridge, Coordinate Parity, and Session Lifecycle:**
   - Inside `<iframe sandbox="allow-scripts">`, `frontend/plugin-host/sandbox_transfer.js` registers accepted types via `windowShell.setDropTargetConfig` and initiates outgoing drags via `windowShell.startTransferDrag`, streaming pointer updates over `sandbox:transfer-move`, drops over `sandbox:transfer-end`, and cancellations over `sandbox:transfer-cancel`.
   - Host probes dispatch `host:transfer-over` (`250 ms` fail-closed timeout, coalesced latest-wins) and `host:transfer-drop` (`15 s` fail-closed timeout) over the authenticated `MessagePort`, replying via `sandbox:transfer-over-result` and `sandbox:transfer-drop-result`, and sending `window:transfer-leave` and `window:transfer-complete` lifecycle notices.
   - External targets receive iframe-viewport coordinates (`clientX === localX`, `clientY === localY`) so `document.elementFromPoint(offer.clientX, offer.clientY)` and `getBoundingClientRect()` work identically to Core targets (which receive host-viewport `clientX`/`clientY` and window-body `localX`/`localY`).
   - At most one transfer session may be active host-wide (mutually exclusive with tile window drag and OS external file drops). Hovering an inactive Top Bar workspace pill (`[data-workspace-drop-target]`) switches workspaces after `450 ms` while retaining the source window without `inert` (`.is-transfer-keepalive-hidden`) so active pointer capture survives until drop or cancel. `Escape`, window blur, opening a host modal, `vault_epoch` change, plugin unload, or source/target disconnect MUST cancel or reject fail-closed.

### 5.12 Unified Host-Brokered Shell Clipboard (`STRAT-PLUGIN-025`)

Both verified Core plugins and sandboxed External UI plugins (as well as `.nom` entity/block handlers via `context.clipboard`) share one host-brokered typed clipboard (`frontend/shell/clipboard.js`, `frontend/shared/clipboard_model.js`) unified on the `STRAT-PLUGIN-024` transfer type vocabulary and synchronized with the native OS clipboard:

1. **Typed Internal Model and OS Clipboard Synchronization:**
   - The host holds at most one active `ClipboardItem` (`id`, monotonic `revision`, `effect: "copy" | "cut"`, `sourceOrigin: "internal" | "os"`, `sourcePluginId`, `sourceWindowId`, `vaultEpoch`, `preview`, `hints`, `samePluginMeta`, and one or more frozen `ClipboardData` instances: `TextClipboardData`, `VaultFilesClipboardData`, `SystemFsEntriesClipboardData`, `NomEntitiesClipboardData`, `NomBlocksClipboardData`, or `CustomPluginClipboardData`).
   - On write (`copy`/`cut`), when `syncToOs !== false`, the host checks `item.toOsFiles()` first (`SystemFsEntriesClipboardData` returns `1..=256` validated absolute local paths without NUL/C0/DEL/C1/`BiDi` controls or `..` traversal). When non-empty, the host writes the native OS file list via `write_clipboard_files` (`arboard 3.7.0` `CF_HDROP` on Windows and `text/uri-list` on Linux Wayland/X11, rejecting missing or non-file/non-directory paths fail-closed and returning `clipboard_write_failed` on Android). When native file-list writing is unavailable or returns `false` (HTTP mode, Android, missing path, or unsupported representation), the host falls back to mirroring `item.toOsText()` via `write_clipboard_text` (bounded `<= 1 MiB`, no NUL). After any successful OS write (file list or text), the host records the domain-separated SHA-256 fingerprint (`read_clipboard_fingerprint`) into `lastSyncedOsFingerprint` so returning focus via `syncFromOs()` suppresses self-write overwrites and preserves internal `effect: "cut"` and dual representations (such as `stratomicon/vault-files` paired with `stratomicon/system-fs-entries`).
   - On window focus (`syncFromOs`), the host polls metadata-only `read_clipboard_fingerprint` (`arboard 3.7.0` `file_list()` -> `get_text()` on desktop, `read_text` on Android; `MAX_CLIPBOARD_PATHS = 256`, `MAX_CLIPBOARD_TEXT_BYTES = 1 MiB`). When the OS fingerprint changes, the host updates `pendingOsInfo` (`sourceOrigin: "os"`) without eagerly transferring raw OS content into JavaScript memory; full OS bytes (`read_clipboard_snapshot`) hydrate lazily only when an authorized plugin calls `read()`, `resolvePasteMenu()`, or `executeAction()`.
   - Switching or closing a vault (`vaultEpoch` change) automatically invalidates vault-scoped internal clipboard entries (`stratomicon/vault-files`, `stratomicon/nom-entities`, `stratomicon/nom-blocks`) while preserving vault-independent items (`text/plain`, `stratomicon/system-fs-entries`).
2. **Permission Gating, Two-Stage Privacy, and Cut Consumption:**
   - Writing (`shell.clipboard.copy`, `cut`, `clear`, and `shell.copyText`) requires `clipboard:write`; reading or executing paste actions (`shell.clipboard.read`, `resolvePasteMenu`, `executeAction`) requires `clipboard:read`. External plugins MUST additionally hold hash-pinned user approval for those permissions (`STRAT-PLUGIN-012`), interactive focus (`isAuthorizedInteractive()`), and active `navigator.userActivation.isActive` for writes and reads.
   - Metadata inspection (`getInfo()`) and `"clipboard:changed"` events expose strictly non-sensitive `ClipboardInfo` (`{ effect, hasItem, hints, id, isSamePlugin, itemCount, preview, revision, sourceOrigin, sourcePluginId, sourceWindowId, types }`) with zero raw payload bytes. `samePluginMeta` is delivered in `read()` strictly when `callerPluginId === item.sourcePluginId`.
   - When a paste action succeeds against a `"cut"` item (`consumeCut`), the broker clears the active cut item (or converts it after consumption), emits `"clipboard:changed"`, and delivers `"clipboard:consumed"` strictly to the originating `sourcePluginId` so cross-window cut sources can finalize or clear visual `.is-clipboard-cut` indicators without exposing source metadata to other plugins. Cut writes MAY additionally attach bounded `cutKeys` (up to `256` unique non-empty strings, `<= 256` UTF-8 bytes each, zero control/BiDi chars) queried passively via `shell.clipboard.getCutState()` and observed via `shell.clipboard.onCutStateChange(cb)` (or `"clipboard:cut-changed"`), delivered strictly to the originating `sourcePluginId` (including newly opened sibling iframes via `host:init.initialClipboardCutState`) and automatically reset to `{ active: false, itemId: null, keys: [] }` on `consumeCut()`, superseding `write()`/`writeText()`, `clear()`, `clearVaultScoped()`, plugin unload, or external OS `syncFromOs()`.
3. **Registrable Contextual Paste Actions (`Paste as`) and Window Clipboard Targets:**
   - Active plugins MAY register contextual paste actions via `context.shell.clipboard.registerAction({ id, title, surfaceTypes, accepts, whenHints?, priority?, description?, icon?, run })` (capped at `MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN = 16` **plugin-scoped across all iframes/frames** owned by the same external plugin, automatically namespaced `<plugin_id>:<id>`, and revoked on unload).
   - Target surfaces call `resolvePasteMenu(surfaceContext)` (or synchronous `resolvePasteMenuSync(surfaceContext)` for zero-flicker context menus) to retrieve matching actions ordered by `priority` desc then `id`, and execute a chosen action via `executeAction(actionId, surfaceContext)` which hydrates the payload and invokes the owning plugin's handler (delivering `host:clipboard-action-run` over `plugin-bridge/1` for external action owners). External callers invoking `resolvePasteMenu`, `resolvePasteMenuSync`, or `executeAction` are strictly isolated to actions owned by their own `pluginId` (never listing or invoking Core or sibling-plugin paste actions), and `surfaceContext` MUST pass through `sanitizeExternalSurfaceContext` whenever either the caller or the target action owner is non-Core.
   - Window plugins MAY register focused-window Cut/Copy/Paste dispatch handlers via `windowShell.registerClipboardTarget({ accepts?, onCopy?, onCut?, onPaste?, priority? })` (capped at `MAX_CLIPBOARD_TARGETS_PER_WINDOW = 8`). Built-in Shell commands (`shell:clipboard-copy`, `shell:clipboard-cut`, `shell:clipboard-paste`, `shell:clipboard-paste-as`, `shell:clipboard-clear`) route through the focused window's registered clipboard target (dispatched via `host:clipboard-target-op` over `plugin-bridge/1` for sandboxed external iframes).
4. **External `<iframe>` Parity and Spoof-Blocking:**
   - `plugin-bridge/1` bridges `shell.clipboard.{getInfo,copy,cut,read,clear,registerAction,unregisterAction,resolvePasteMenu,executeAction}` and `windowShell.setClipboardTargetConfig`, forwarding `"clipboard:changed"` (metadata-only) and source-restricted `"clipboard:consumed"` as host events while rejecting external `shell.emit("clipboard:*", ...)` with `permission_denied`.

### 5.13 Central Thumbnails, `thumbnail_provider` Manifest Block, and Tier B Previews (`STRAT-PLUGIN-026`)

Stratomicon provides a unified central visual thumbnail and Tier B structured file preview service accessible to all active Core plugins, sandboxed External UI plugins, `.nom` handlers, and file handlers through `context.thumbnails` and `context.previews`:

1. **Discrete Size Buckets and Deterministic Precedence:**
   - All visual thumbnail requests target one of four discrete buckets (`sm = 64px`, `md = 256px`, `lg = 512px`, `xl = 1024px`). Invalid bucket tokens fail with `invalid_thumbnail_bucket`.
   - For any eligible non-`.nom` file, active WASM `thumbnail_provider` plugins matching the file's extension or MIME type take precedence over the host OS thumbnail backend (`priority` desc, Core over External, lexicographically smallest `<plugin_id>`). Desktop `system` file requests match only providers declaring `supports_system_files true`.
   - When no plugin provider matches (or a matching provider is disabled or unapproved for WASM), Stratomicon delegates to the native host OS thumbnail backend (Linux freedesktop `.thumbnailer` descriptors with primary-first MIME alias fallback + read-only XDG cache lookups, Windows Shell `IShellItemImageFactory` STA worker, Android `ThumbnailPlugin.kt`).
2. **Sandboxed WASM `thumbnail_provider` Execution Contract (ABI v2):**
   - Thumbnail WASM invocations reuse `WasmEngine` ABI v2 with thumbnail sandbox budgets (`WasmSandboxLimits::for_thumbnail()`: `32 MiB` linear memory, `25_000_000` fuel units, `32 MiB` file read, `64 KiB` input cap, `6 MiB` output cap) and stream the single target file read-only through `stratomicon_host::{file_size, read_file_slice}` (never exposing sibling files or arbitrary paths).
   - Host request JSON payload: `{ "format": "png", "maxEdgePx": number, "mimeType": string }`.
   - Guest JSON `result` returns either:
     - `{ "status": "unsupported" }` (cleanly signals unsupported format without erroring);
     - `{ "status": "ok", "format": "png", "bytesBase64": "<base64 PNG>", "sourceWidth"?: u32, "sourceHeight"?: u32 }`; or
     - `{ "status": "ok", "format": "rgba", "bytesBase64": "<base64 W*H*4 RGBA>", "width": u32, "height": u32, "sourceWidth"?: u32, "sourceHeight"?: u32 }` (encoded deterministically by the host pure-Rust PNG encoder).
   - Host validates PNG magic bytes, CRC32 checksums, `IHDR` dimensions (`1..=2048px`), and per-bucket byte caps (`<= 2 MiB` for `sm`/`md`/`lg`, `<= 4 MiB` for `xl`) before caching or serving; invalid output fails strictly with `thumbnail_invalid_output`. Traps or guest errors fail strictly with `thumbnail_provider_failed`.
3. **Strict Error Propagation and Animated Safe Raster Preservation:**
   - Operational failures (`thumbnail_os_backend_unavailable`, `thumbnail_os_backend_failed`, `thumbnail_provider_failed`, `thumbnail_timeout`, `thumbnail_invalid_output`, `thumbnail_too_large`) MUST propagate verbatim without silently falling back to WebView `<canvas>` downscaling or raw source bytes.
   - Multi-frame animated safe rasters (`image/gif`, animated `image/webp`, `image/apng`/`image/png` with `acTL` `num_frames > 1`; NEVER `image/svg+xml` or HTML/XHTML) report `animated: true`. When callers pass `preserveAnimation: true`, the host serves the validated animated raster stream so animations continue playing natively.
4. **Permission Gating, `context.thumbnails` / `context.previews`, and `plugin-bridge/1` Parity:**
   - Vault targets (`{ kind: "vault", relativePath }`) require manifest `file:read` and enforce `core.excluded_paths` (fail-closed `path_excluded`, zero existence oracle) and `vault_epoch`.
   - Desktop `system` targets (`{ kind: "system", path }`) require declared and hash-pinned approved `system_fs:read`, are strictly excluded from HTTP and MCP, reject symlinks/traversal/control bytes, and mint bounded 512-entry LRU capability tokens served on `stratomicon-plugin://thumb/system/<token>` (WebView-only CORS, `Cache-Control: no-store`, revoked automatically on plugin disable, permission revoke, or vault change).
   - Sandboxed External `<iframe sandbox="allow-scripts">` plugins access identical `context.thumbnails.{request, bindImage, createPool, trimMemory}` and `context.previews.inspect` APIs over `plugin-bridge/1` RPCs `"thumbnails.request"` (forwarding optional `cacheBustToken`) and `"previews.inspect"`. Because external iframes run with `connect-src 'none'`, the host returns bounded base64 payloads which the sandbox materializes into local `blob:` URLs revoked on `result.release()`, binding disposal, LRU eviction, pool disposal, and `trimMemory()`.
5. **Bounded Singleflight Thumbnail Pools (`context.thumbnails.createPool`) and Host `memory:trim` Propagation:**
   - Both Core plugins and sandboxed External `<iframe>` plugins expose `context.thumbnails.createPool({ maxConcurrent?, maxEntries? })` returning a frozen `PluginThumbnailPool` (`acquire`, `prefetch`, `bindImage`, `trimMemory`, `getStats`, `dispose`).
   - `maxConcurrent` clamps strictly to `1..=8` (default `4`, staying well below `MAX_INFLIGHT_RPC_REQUESTS = 32`); `maxEntries` clamps strictly to `16..=512` (default `128`).
   - Pool entries key canonically on `(targetKind, path/grantToken, size, preserveAnimation, cacheBustToken)`, deduplicate concurrent callers via singleflight (upgrading queued `"low"` prefetch work to `"high"` when joined by a visible caller and cancelling the underlying load only when all joined callers abort), schedule `"high"` requests strictly ahead of `"low"` prefetch work, maintain an `O(1)` ref-counted LRU cache that evicts oldest unpinned (`refCount === 0`) entries first while invoking `result.release()` deterministically (never evicting actively pinned entries while mounted), and support `IntersectionObserver`-backed `pool.bindImage(...)` pinning/unpinning with `visibilitychange` restoration.
   - Host `trimAllPluginRuntimes()` trims Core thumbnail bindings/pools directly and propagates `host:event` `"memory:trim"` to all active external plugin iframes, where the sandbox runtime trims all active bindings and pools (evicting unpinned entries, cancelling pending `"low"` prefetch queues, and revoking owned `blob:` URLs). All pools dispose automatically on `context.signal` abort or iframe unmount.

### 5.14 Isolated Per-Plugin Secret Storage (`context.secrets`, `STRAT-PLUGIN-027`)

Plugins needing passwords, API tokens, or credentials MUST store them strictly through `context.secrets` rather than inside `.nom` vault files, `settings.json`, `<vault>/.stratomicon/config.nom`, or `workspace_state.json`:

1. **Permissions and Independent Approvals:**
   - Secret access splits into two host-privileged permissions (`is_host_privileged() == true`, `RiskLevel::High`): `secrets:read` (`get`, `has`, `getStorageStatus`) and `secrets:write` (`set`, `delete`, `getStorageStatus`).
   - Verified Core plugins permanently hold declared `secrets:*` permissions. External plugins MUST receive explicit hash-pinned user approval (`permissions_sha256`); any package change revokes approval until re-approved.
   - `secrets:write` MUST NEVER imply `secrets:read`, and `secrets:read` MUST NEVER imply `secrets:write`.
2. **Strict Per-Plugin Isolation and Anti-Spoofing:**
   - Host code binds `pluginId` immutably when constructing `context.secrets` (`frontend/plugin-host/sandbox_secrets.js`) and inside `plugin-bridge/1` (`secrets.{set,get,has,delete,getStorageStatus}`); any `pluginId` field sent inside iframe RPC parameters MUST be ignored.
   - `stratomicon-core` derives the OS keyring account key strictly from the verified active `plugin_id` under the dedicated `"plugin"` `HostSecretStore` namespace (disjoint from `"webdav"`):
     - `Vault` scope (default, requires open vault): `v1:plugin:<plugin_id>:vault:<vault_token>:<key>` (where `<vault_token>` is the canonical vault ID or SHA-256 hash of the canonical vault path).
     - `Device` scope: `v1:plugin:<plugin_id>:device:<key>`.
   - Keys MUST match `^[a-z0-9][a-z0-9._-]{0,63}$` with zero `..`, `:`, `/`, `\`, or whitespace (`plugin_secret_invalid_input`). Because `<plugin_id>` obeys `[a-z][a-z0-9-]{0,31}` and keys forbid `:`, the mapping is strictly injective and no plugin can address, read, overwrite, or delete another plugin's secrets or host WebDAV credentials.
   - Secret values MUST be non-empty UTF-8 up to `4_096` bytes with zero NUL, CR, or LF bytes (`plugin_secret_invalid_input`).
3. **Cross-OS Persistence, Bounded Zero-Disk Emergency Fallback, and Redaction:**
   - `stratomicon-app` backs `HostSecretStore` with the native OS keyring across Windows (Credential Manager), Linux (Freedesktop Secret Service over pure-Rust `crypto-rust`), and Android (`AndroidKeyStore` AES-256-GCM + atomic `0600` `noBackupFilesDir` files).
   - When the OS keyring is unavailable, locked, disabled, or rejects platform blob size limits, `PluginSecretService` MUST degrade explicitly to a zero-disk RAM session store bounded at `MAX_SESSION_SECRETS_PER_PLUGIN = 64` and `MAX_TOTAL_SESSION_SECRETS = 512` (`plugin_secret_limit_exceeded`), return `CredentialStorageStatus { backend: "session_memory", fallbackActive: true, persistent: false, fallbackReason }`, emit a sanitized `WARN` event (`plugin.secrets.keyring_fallback`), never write secrets to disk, and track failed deletes (`pending_delete_keys`) so deleted secrets never resurrect before unlock.
   - All secret values are wrapped in `SecretString` (redacted `Debug`, zeroed on drop), registered with `LogStore` dynamic redaction, and cleared from RAM caches on shutdown (`CoreApi::wipe_all_credential_caches`).
4. **Transport Boundary and Off-Lock `CoreBridge` Execution:**
   - The five commands (`plugin_set_secret`, `plugin_get_secret`, `plugin_has_secret`, `plugin_delete_secret`, `plugin_secret_storage_status`) are exposed strictly over Tauri IPC and MUST remain excluded from both `stratomicon-server` HTTP REST and MCP `2026-07-28`. `wasmi` ABI v2 remains unchanged.
   - `CoreBridge` (`crates/stratomicon-protocol/src/bridge/{plugins,sync}.rs`) executes all OS keyring and WebDAV credential I/O off the `CoreApi` mutex lock (`prepare_plugin_secret_*` and `prepare_*_webdav_*` validate authorization and capture handles under lock before running `HostSecretStore` / network I/O off-lock) so slow OS keyring dialogs never stall concurrent vault reads or UI mutations.
5. **Static Authoring Linter Coverage (`stratomicon-plugin-cli`, `strat-plugin check`):**
   - `crates/stratomicon-plugin-cli/src/js_css_lint.rs` enforces host-parity CSS/JS/`STRAT-UI` and repository hygiene checks prior to packaging: hardcoded `#hex` / color functions (`css_hardcoded_hex_color`, `css_hardcoded_color_function`), `!important` (`css_forbidden_important`), `z-index > 1200` / `calc(...)` (`css_z_index_exceeded`), retired `html[data-density]` / `:root[data-density]` (`css_removed_host_density`), forbidden JS DOM sinks / `eval` / `new Function` / string timers / `javascript:` URLs / `console.*` / `window.__TAURI__` / forbidden browser APIs / `export * from` / remote or escaping imports / circular ES-module imports, `vendor/THIRD_PARTY_NOTICES.json` SHA-256 + approved SPDX checks, and Stage 8 hygiene (LF, UTF-8, single EOF newline, zero trailing whitespace, symlinks, `.nomp`/stray `config.nom`, and unsafe raw DOM `node:assert/strict` checks `hygiene_unsafe_dom_assert`).

## 6. Compatibility and Migration Notes (`plugin_spec 0.5.0`)

`STRAT-PLUGIN` (`plugin_spec 0.5.0`) is a clean pre-1.0 manifest wire bump over `plugin_spec 0.4.0` with zero legacy compatibility shims:

1. **Manifest Wire Cut (`plugin_spec 0.5.0`) and Per-Slot `ui_slot` Entrypoints:** Every `plugin.nom` MUST declare `plugin_spec 0.5.0`; manifests declaring `plugin_spec 0.4.0` fail cleanly with `UnsupportedPluginSpec`. `ui_slot` gains optional `entry "<path>.js|.mjs"` and `styles "<path>.css"` fields allowing multi-slot plugins to declare slot-scoped entry modules and stylesheets or omit the top-level `ui` block entirely (while requiring every declared `ui_slot` to have either a root `ui` block or its own `entry`, failing with `ManifestMissingField("entry")` otherwise). `file_handler.window_slot` and `link_handler.window_slot` accept slots with per-slot `entry` even without a root `ui` block and resolve `ui_entry`/`ui_styles` from the slot before falling back to root `ui`. `.nomp` archive structure, `stratomicon-plugin-sha256-v1` digests, `STRAT-CONFIG` unified settings buckets (`config_section.storage_bucket`), declarative `.nom` views (`view_spec 0.1.0`), and Host-Guest WASM ABI v2 remain unchanged.
2. **Adopting Multi-Window Primitives (`shell.mountWindowSlot`, `windowShell.registerStateProvider`, Host-Routed Commands):**
   - Plugins hosting `region window` slots SHOULD use `shell.mountWindowSlot(slotId, handlers)` for declarative per-window lifecycle management and `windowShell.registerStateProvider({ capture, restore, reset? })` for structured per-window state capture/restore.
   - Multi-window plugins registering window-scoped commands SHOULD pass `routing: "focused_window"` or `routing: "spawn_or_focus"` (with optional `slotId`) to `context.shell.registerCommand` / `registerAction` so the host deduplicates Command Palette entries across open instances and routes invocations deterministically.
3. **Optional Core Plugin Parity (`app-media`, `app-gallery`, `app-table`) and Block-Field Projection:** Optional Core plugins (`origin core`, `required false`) compile rulesets with `(RulesetOrigin::External, plugin.id)` and require `<plugin_id>::<noun>` directives on `entity_handler` / `block_handler` (matching ADR-0001). Bundled `app-media` is optional (`required false`, directives `app-media::image` and `app-media::video`, `file_handler.window_slot viewer`, `placement none`, no Ribbon icon); vault image browsing and import live in optional Core `app-gallery` (`requires app-media`, `window_mode single`, `placement top`); and optional Core `app-table` (`required false`, zero WASM, zero `ui_slot`, `permissions file:read`) delivers `app-table::table` (static Markdown/header-less tables) and `app-table::query` (embedded live query tables with `view_ref`, `$self` links, and `select_block_fields`). Declarative views gain purely additive optional `column.block_directive` (`VaultQuery.select_block_fields` / `EntityQueryHit.block_fields`), and `NomPluginContext` gains read-only lifecycle-scoped `onEvent`. Existing `.nom` documents containing pre-split unprefixed `image`, legacy `app-images_image`, or pre-rename `app-images::image` / `app-images::video` blocks remain Layer-1-valid and lossless in Raw `.nom` mode (`NOM-EXT-001`), and may be migrated to `app-media::image` or `app-media::video` by renaming the block directive.
4. **Adopting `context.shell.registerCommand`:**
   - Plugins adding Command Palette actions SHOULD call `const dispose = context.shell.registerCommand({ id, title, category, keywords, run })` during `activate()` or window mount and invoke `dispose()` on teardown (the host also revokes remaining commands automatically on unload).
   - External plugins MAY pass short local IDs (for example `"run-report"`); the host automatically scopes them under `<plugin_id>:run-report` in the Command Palette while delivering the original local `commandId` back inside `"shell:command-run"`.
5. **Adopting `motion` Propagation:**
   - Existing `context.shell.on("theme:changed", ({ theme, tokens }) => ...)` listeners remain compatible; payloads additionally carry `motion` (`"system" | "reduce" | "no-preference"`).
   - Plugins relying on `stratomicon-ui` `.skit-*` components automatically honor `html[data-motion="reduce"]` inside sandboxed iframes with zero custom code.
6. **Ensuring Clean `"Retry plugin"` Recovery:**
   - External plugin entry modules SHOULD make `activate(context)` idempotent across fresh iframe mounts so clicking `"Retry plugin"` on a crash card (or calling `handle.retry()`) re-initializes the window cleanly in place without relying on stale state from the terminated frame.
7. **Adopting Cross-Window Typed Data Transfer (`STRAT-PLUGIN-024`):**
   - Window plugins initiating drags SHOULD call `await windowContext.windowShell.startDrag(pointerEvent, { types, allowedEffects, preview, hints, samePluginMeta, payload })` on primary `pointerdown` and rely on the resolved `WindowTransferResult` (`{ accepted, cancelled, effect, targetWindowId }`).
   - Window plugins accepting drops MUST opt in via `const dispose = windowContext.windowShell.registerDropTarget({ accepts, onDragOver, onDrop, onDragLeave })`, inspect only `offer.hints` / `offer.types` during `onDragOver`, and perform real mutations inside `onDrop` using their own scoped permissions.
8. **Host Module Reference Updates *(Informative)*:** Frontend host module paths were reorganized into layered directories without altering plugin runtime APIs (`frontend/shared/data_transfer.js`, `frontend/plugin-host/{sandbox,sandbox_modules,sandbox_transfer,iframe_host,iframe_rpc,iframe_rpc_methods,iframe_assets,iframe_slots,sandbox_bootstrap,sandbox_context,lazy_runtime,nom_views,file_views}.js`, `frontend/shell/{data_transfer,file_routing,link_routing,plugins,command_registry}.js`, and `frontend/transport/plugin_assets.js`).

## Appendix A: Error Codes and Normative Rule ID Index

### A.1 Plugin Runtime Error Codes (`STRAT-PLUGIN-ERR-001`)

Layer 1 `plugin.nom` decoding errors preserve underlying [NOM Base Appendix A.1 (`NOM-ERR-001`)](nom-base-spec.md#a1-base-error-codes-nom-err-001) codes inside `ManifestNomBase`. Ruleset compile errors reuse [STRAT-RULESET Appendix A.1 (`STRAT-RULESET-ERR-001`)](strat-ruleset-spec.md#a1-ruleset-compile-error-codes-strat-ruleset-err-001). Plugin runtime error variants and stable transport wire codes are defined below:

| Variant | Wire Code | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- | :--- |
| `ArchiveTooLarge` | `plugin_archive_too_large` | `.nomp` archive exceeds `MAX_ARCHIVE_FILE_BYTES` (`32 MiB`). | `STRAT-PLUGIN-008` |
| `AssetNotFound` | `plugin_asset_not_found` | Requested asset path does not exist inside the plugin package. | `STRAT-PLUGIN-007`, `STRAT-PLUGIN-016` |
| `AssetTooLarge` | `plugin_asset_too_large` | Requested asset exceeds `MAX_PLUGIN_ASSET_BYTES` (`4 MiB`) or caller cap. | `STRAT-PLUGIN-006`, `STRAT-PLUGIN-008`, `STRAT-PLUGIN-016` |
| `CorePluginHashMismatch` | `core_plugin_hash_mismatch` | Core plugin package SHA-256 digest does not match compile-time whitelist. | `STRAT-PLUGIN-010` |
| `CorePluginNotWhitelisted` | `core_plugin_not_whitelisted` | Core plugin candidate ID is absent from the verified Core whitelist. | `STRAT-PLUGIN-010` |
| `DuplicatePluginId` | `duplicate_plugin_id` | Ambiguous winning package tie or external plugin colliding with an existing plugin ID. | `STRAT-PLUGIN-009` |
| `HostPermissionApprovalRequired` | `host_permission_approval_required` | Active plugin declared a host-privileged permission (`clipboard:*`, `system_fs:*`, `system_devices:*`, or `os:launch`) lacking hash-pinned user approval. | `STRAT-PLUGIN-012`, `STRAT-PLUGIN-013` |
| `InvalidArchive` | `invalid_plugin_archive` | `.nomp` ZIP violates subset, codec, symlink, case-collision, root `plugin.nom`, or CRC-32 rules. | `STRAT-PLUGIN-008` |
| `InvalidCommandName` | `invalid_plugin_command` | Requested or declared WASM command/hook name is invalid or undeclared. | `STRAT-PLUGIN-005`, `STRAT-PLUGIN-017`, `STRAT-PLUGIN-018` |
| `InvalidDirectiveNamespace` | `invalid_plugin_directive_namespace` | External or optional Core (`required false`) `entity_handler` or `block_handler` `directive` does not start with `<plugin_id>::`. | `STRAT-PLUGIN-005`, `STRAT-PLUGIN-019` |
| `InvalidIdentifier` | `invalid_plugin_identifier` | `<plugin_id>` fails `[a-z][a-z0-9-]{0,31}` or equals reserved `"core"`. | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-010` |
| `InvalidRelativePath` | `invalid_plugin_relative_path` | Relative asset, UI, WASM, or ruleset path violates containment, extension, or excluded-dir rules. | `STRAT-PLUGIN-005`, `STRAT-PLUGIN-007` |
| `InvalidVersion` | `invalid_plugin_version` | Manifest `version` fails strict `SemVer 2.0.0` or `MAX_VERSION_BYTES`. | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-009` |
| `Io` | `plugin_io_error` | Filesystem I/O failure while scanning or reading a plugin package. | `STRAT-PLUGIN-003`, `STRAT-PLUGIN-009` |
| `ManifestDuplicateBlock` | `manifest_duplicate_block` | Duplicate singleton Top-Level Block (`ui`, `wasm`, or `sync`) in `plugin.nom`. | `STRAT-PLUGIN-005` |
| `ManifestDuplicateField` | `manifest_duplicate_field` | Duplicate direct Field inside `plugin` or one Top-Level Block. | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-005` |
| `ManifestFileTooLarge` | `manifest_file_too_large` | Raw `plugin.nom` exceeds `MAX_MANIFEST_BYTES` (`256 KiB`). | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-006` |
| `ManifestInvalidEntity` | `manifest_invalid_entity` | Root Entity directive of `plugin.nom` is not exact `"plugin"`. | `STRAT-PLUGIN-004` |
| `ManifestInvalidValue` | `manifest_invalid_value` | Directive argument has wrong token form, arity, enum/bool/int value, duplicate logical ID/path/section, or invalid cross-field rule. | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-005`, `STRAT-PLUGIN-011` |
| `ManifestLimitExceeded` | `manifest_limit_exceeded` | Manifest block count, permission count, or string scalar length exceeds `STRAT-PLUGIN-006` bounds. | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-005`, `STRAT-PLUGIN-006` |
| `ManifestMaxDepthExceeded` | `manifest_max_depth_exceeded` | Nested Sub-Block encountered inside a Top-Level Block (`depth > MAX_MANIFEST_DEPTH`). | `STRAT-PLUGIN-005`, `STRAT-PLUGIN-006` |
| `ManifestMissingField` | `manifest_missing_field` | Required direct Entity Field or Top-Level Block Field omitted. | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-005` |
| `ManifestNomBase` | `manifest_nom_base_error` | Layer 1 `NOM Base 1.0.0` lexical, structural, ID, timestamp, or bound error in `plugin.nom`. | `STRAT-PLUGIN-004` |
| `ManifestUnexpectedDirective` | `manifest_unexpected_directive` | Unrecognized Field or Top-Level Block directive in `plugin.nom`. | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-005` |
| `OriginMismatch` | `plugin_origin_mismatch` | Origin contradicts scan tier, external plugin uses Core-only features, or `set_external_wasm_approval` targets a Core plugin. | `STRAT-PLUGIN-004`, `STRAT-PLUGIN-009`, `STRAT-PLUGIN-012` |
| `PermissionDenied` | `plugin_permission_denied` | Active plugin lacks a required capability permission for the requested action. | `STRAT-PLUGIN-013`, `STRAT-PLUGIN-017` |
| `PluginDisabled` | `plugin_disabled` | Target plugin is currently inactive under user preference or trust policy. | `STRAT-PLUGIN-012`, `STRAT-PLUGIN-016` |
| `PluginNotFound` | `plugin_not_found` | Requested `<plugin_id>` is not registered. | `STRAT-PLUGIN-009`, `STRAT-PLUGIN-012` |
| `RegistryLimitExceeded` | `plugin_registry_limit_exceeded` | Registered plugin count exceeds `MAX_REGISTERED_PLUGINS` or scanned entries exceed `MAX_DISCOVERED_PACKAGES`. | `STRAT-PLUGIN-006`, `STRAT-PLUGIN-009` |
| `RequiredPluginCannotBeDisabled` | `required_plugin_cannot_be_disabled` | Attempt to disable a mandatory (`required true`) Core plugin. | `STRAT-PLUGIN-012` |
| `RulesetFileNotFound` | `plugin_ruleset_not_found` | Declared `ruleset_file.path` is missing from the plugin package. | `STRAT-PLUGIN-009`, `STRAT-PLUGIN-014` |
| `RulesetFileTooLarge` | `plugin_ruleset_too_large` | Declared `ruleset_file` exceeds `MAX_RULESET_FILE_BYTES` (`256 KiB`). | `STRAT-PLUGIN-006`, `STRAT-PLUGIN-009`, `STRAT-PLUGIN-014` |
| `RulesetInvalidUtf8` | `plugin_ruleset_invalid_utf8` | Declared `ruleset_file` does not decode as valid UTF-8. | `STRAT-PLUGIN-009`, `STRAT-PLUGIN-014` |
| `SeedFileNotFound` | `plugin_seed_not_found` | Declared `vault_seed.source` is missing from the Core plugin package. | `STRAT-PLUGIN-009`, `STRAT-PLUGIN-019` |
| `SeedFileTooLarge` | `plugin_seed_too_large` | Declared `vault_seed` exceeds `MAX_SEED_FILE_BYTES` (`256 KiB`). | `STRAT-PLUGIN-006`, `STRAT-PLUGIN-009`, `STRAT-PLUGIN-019` |
| `SeedInvalidUtf8` | `plugin_seed_invalid_utf8` | Declared `vault_seed` does not decode as valid UTF-8. | `STRAT-PLUGIN-009`, `STRAT-PLUGIN-019` |
| `UnsupportedPluginSpec` | `unsupported_plugin_spec` | Missing, wrong-form, or non-`0.5.0` `plugin_spec` Field in `plugin.nom`. | `STRAT-PLUGIN-004` |
| `UnsupportedViewSpec` | `unsupported_view_spec` | Missing, wrong-form, or non-`0.1.0` `view_spec` Field in a declarative view `.nom` file. | `STRAT-PLUGIN-021` |
| `ViewDuplicateBlock` | `view_duplicate_block` | Duplicate singleton `source` block inside a declarative view `.nom` file. | `STRAT-PLUGIN-021` |
| `ViewDuplicateField` | `view_duplicate_field` | Duplicate direct field inside a declarative view entity or block. | `STRAT-PLUGIN-021` |
| `ViewFileNotFound` | `plugin_view_not_found` | Declared `view_file.path` is missing from the plugin package. | `STRAT-PLUGIN-009`, `STRAT-PLUGIN-021` |
| `ViewFileTooLarge` | `plugin_view_too_large` | Declared `view_file` exceeds `MAX_VIEW_FILE_BYTES` (`256 KiB`). | `STRAT-PLUGIN-006`, `STRAT-PLUGIN-021` |
| `ViewInvalidEntity` | `view_invalid_entity` | Root entity directive of a declarative view file is not exact `"view"`. | `STRAT-PLUGIN-021` |
| `ViewInvalidUtf8` | `plugin_view_invalid_utf8` | Declared `view_file` does not decode as valid UTF-8. | `STRAT-PLUGIN-009`, `STRAT-PLUGIN-021` |
| `ViewInvalidValue` | `view_invalid_value` | Declarative view field failed allowlist (`view_type`, `renderer`, `action`), path, or cross-field checks. | `STRAT-PLUGIN-021` |
| `ViewLimitExceeded` | `view_limit_exceeded` | Declarative view columns, filters, sorts, actions, group order, or scalar lengths exceeded bounds. | `STRAT-PLUGIN-021` |
| `ViewMaxDepthExceeded` | `view_max_depth_exceeded` | Nested sub-block exceeded `MAX_VIEW_DEPTH` (`3`) inside a declarative view file. | `STRAT-PLUGIN-021` |
| `ViewMissingField` | `view_missing_field` | Required declarative view field or block (`id`, `title`, `view_type`, `source`, `column`, `group_by`) was omitted. | `STRAT-PLUGIN-021` |
| `ViewNomBase` | `view_nom_base_error` | Layer 1 `NOM Base 1.0.0` lexical, structural, ID, timestamp, or bound error in a declarative view file. | `STRAT-PLUGIN-021` |
| `ViewUnexpectedDirective` | `view_unexpected_directive` | Unrecognized directive appeared in a declarative view file. | `STRAT-PLUGIN-021` |
| `WasmApprovalRequired` | `wasm_approval_required` | External WASM plugin lacks hash-pinned user approval. | `STRAT-PLUGIN-012`, `STRAT-PLUGIN-018` |
| `WasmArtifactMissing` | `wasm_artifact_missing` | Declared `.wasm` binary is missing from the plugin package. | `STRAT-PLUGIN-011`, `STRAT-PLUGIN-018` |
| `WasmDisabled` | `wasm_disabled` | Global WASM execution kill-switch (`plugins.wasm_enabled`) is off. | `STRAT-PLUGIN-012`, `STRAT-PLUGIN-018` |
| `WasmExecutionFailed` | `wasm_execution_failed` | Guest module failed validation, attempted disallowed host imports (outside `stratomicon_host::{file_size, read_file_slice}`), returned unsupported `abiVersion != 2`, trapped, exhausted fuel, or returned malformed ABI JSON. | `STRAT-PLUGIN-018` |
| `WasmModuleTooLarge` | `wasm_module_too_large` | `.wasm` binary exceeds `WasmSandboxLimits::max_module_bytes`. | `STRAT-PLUGIN-018` |
| `WasmNotDeclared` | `wasm_not_declared` | Command or hook targeted a plugin with no `wasm` block. | `STRAT-PLUGIN-018` |
| `WasmPayloadTooLarge` | `wasm_payload_too_large` | Serialized WASM request or response exceeded `max_input_bytes` or `max_output_bytes`. | `STRAT-PLUGIN-018` |
| `WasmRuntimeUnavailable` | `wasm_runtime_unavailable` | `wasm-runtime` Cargo feature is compiled out in this build. | `STRAT-PLUGIN-018` |

### A.2 Normative Rule ID Index (`STRAT-PLUGIN-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `STRAT-PLUGIN-001` | Normative Conventions, Dependencies, and Rule Identifiers | [Section 1.2](#12-normative-conventions-dependencies-and-rule-identifiers-strat-plugin-001) |
| `STRAT-PLUGIN-002` | Conformance Roles | [Section 1.3](#13-conformance-roles-strat-plugin-002) |
| `STRAT-PLUGIN-003` | Runtime-Only Equal Package Model: Directory and `.nomp` | [Section 1.4](#14-runtime-only-equal-package-model-directory-and-nomp-strat-plugin-003) |
| `STRAT-PLUGIN-004` | Entity Framing, Identifiers, and Direct Header Fields | [Section 2.1](#21-entity-framing-identifiers-and-direct-header-fields-strat-plugin-004) |
| `STRAT-PLUGIN-005` | Top-Level Manifest Blocks | [Section 2.2](#22-top-level-manifest-blocks-strat-plugin-005) |
| `STRAT-PLUGIN-006` | Normative Manifest Schema Reference and Bounds | [Section 2.3](#23-normative-manifest-schema-reference-and-bounds-strat-plugin-006) |
| `STRAT-PLUGIN-007` | Canonical Package Layout and Relative Path Rules | [Section 3.1](#31-canonical-package-layout-and-relative-path-rules-strat-plugin-007) |
| `STRAT-PLUGIN-008` | `.nomp` ZIP Container Subset and Security Bounds | [Section 3.2](#32-nomp-zip-container-subset-and-security-bounds-strat-plugin-008) |
| `STRAT-PLUGIN-009` | Discovery, `SemVer 2.0.0` Precedence, and Origin Isolation | [Section 3.3](#33-discovery-semver-200-precedence-and-origin-isolation-strat-plugin-009) |
| `STRAT-PLUGIN-010` | Canonical SHA-256 Digest and Core Plugin Whitelist | [Section 3.4](#34-canonical-sha-256-digest-and-core-plugin-whitelist-strat-plugin-010) |
| `STRAT-PLUGIN-011` | Execution Model, Technical Isolation, Code Auditability, and Risk Levels | [Section 4.1](#41-execution-model-technical-isolation-code-auditability-and-risk-levels-strat-plugin-011) |
| `STRAT-PLUGIN-012` | Trust Policy, Hash-Pinned External WASM Approval, and Lifecycle Status | [Section 4.2](#42-trust-policy-hash-pinned-external-wasm-approval-and-lifecycle-status-strat-plugin-012) |
| `STRAT-PLUGIN-013` | Capability Permissions and Defense-in-Depth Enforcement | [Section 4.3](#43-capability-permissions-and-defense-in-depth-enforcement-strat-plugin-013) |
| `STRAT-PLUGIN-014` | `STRAT-RULESET 0.5.0` Delivery and Active-Plugin-Only Recompilation | [Section 5.1](#51-strat-ruleset-050-delivery-and-active-plugin-only-recompilation-strat-plugin-014) |
| `STRAT-PLUGIN-015` | `STRAT-CONFIG` Unified Settings Ownership and `config_section` Declarations | [Section 5.2](#52-strat-config-unified-settings-ownership-and-config_section-declarations-strat-plugin-015) |
| `STRAT-PLUGIN-016` | App Shell UI, Asset Delivery, and Four-Stage File Routing | [Section 5.3](#53-app-shell-ui-asset-delivery-and-four-stage-file-routing-strat-plugin-016) |
| `STRAT-PLUGIN-017` | Declarative Sync Rules and Programmatic Sync Hooks | [Section 5.4](#54-declarative-sync-rules-and-programmatic-sync-hooks-strat-plugin-017) |
| `STRAT-PLUGIN-018` | Sandboxed WASM Runtime and Host-Guest ABI v2 | [Section 5.5](#55-sandboxed-wasm-runtime-and-host-guest-abi-v2-strat-plugin-018) |
| `STRAT-PLUGIN-019` | `.nom` Entity/Block Handlers and Core Vault Seeds | [Section 5.6](#56-nom-entityblock-handlers-and-core-vault-seeds-strat-plugin-019) |
| `STRAT-PLUGIN-020` | Disposable Per-Vault Plugin Session State | [Section 5.7](#57-disposable-per-vault-plugin-session-state-strat-plugin-020) |
| `STRAT-PLUGIN-021` | Zero-Code Declarative `.nom` Views | [Section 5.8](#58-zero-code-declarative-nom-views-strat-plugin-021) |
| `STRAT-PLUGIN-022` | Isolated External UI `<iframe>` Sandbox and `plugin-bridge/1` RPC Protocol | [Section 5.9](#59-isolated-external-ui-iframe-sandbox-and-plugin-bridge1-rpc-protocol-strat-plugin-022) |
| `STRAT-PLUGIN-023` | Unified Command Palette Registration (`context.shell.registerCommand`) | [Section 5.10](#510-unified-command-palette-registration-contextshellregistercommand-strat-plugin-023) |
| `STRAT-PLUGIN-024` | Cross-Window Typed Data Transfer | [Section 5.11](#511-cross-window-typed-data-transfer-strat-plugin-024) |
| `STRAT-PLUGIN-025` | Unified Host-Brokered Shell Clipboard | [Section 5.12](#512-unified-host-brokered-shell-clipboard-strat-plugin-025) |
| `STRAT-PLUGIN-026` | Central Thumbnails, `thumbnail_provider` Manifest Block, and Tier B Previews | [Section 5.13](#513-central-thumbnails-thumbnail_provider-manifest-block-and-tier-b-previews-strat-plugin-026) |
| `STRAT-PLUGIN-027` | Isolated Per-Plugin Secret Storage (`context.secrets`) | [Section 5.14](#514-isolated-per-plugin-secret-storage-contextsecrets-strat-plugin-027) |
| `STRAT-PLUGIN-ERR-001` | Plugin Runtime Error Codes | [Appendix A.1](#a1-plugin-runtime-error-codes-strat-plugin-err-001) |
| `STRAT-PLUGIN-TRACE-001` | Normative Rule ID Index | [Appendix A.2](#a2-normative-rule-id-index-strat-plugin-trace-001) |

## Appendix B: Canonical Worked Examples and Core `plugin` Ruleset *(Informative)*

All examples below conform byte-for-byte to `NOM Base 1.0.0` Canonical Serialization (`NOM-SER-002`).

### B.1 Mandatory Core Shell UI Plugin (`app-docs`)

```text
NOM 1.0.0

plugin 4bAsE1mN9p 2026-12-25T00:00:00Z {
    plugin_spec 0.5.0
    id app-docs
    name "Documents"
    version 0.10.0
    description "Mandatory core multi-window document workspace providing per-window file explorer, search, .nom block and raw editing, version history, backlinks, outgoing links, and blocks outline."
    origin core
    required true
    permissions clipboard:read clipboard:write file:read file:write settings:read settings:write
    global_read_domains core editor global history
    global_write_domains editor history

    ui ui-main 2026-12-25T00:00:00Z {
        entry "ui/app-docs.js"
        styles "ui/app-docs.css"
    }

    ui_slot slot-documents 2026-12-25T00:00:00Z {
        id documents
        region window
        title "Documents"
        icon documents
        window_mode multi
        capabilities nom_entity_host vault_file_host
        default true
        order 10
    }

    ui_slot slot-editor-settings 2026-12-25T00:00:00Z {
        id editor
        region settings
        title "Editor"
        order 20
    }

    ruleset_file rs-document 2026-12-06T00:00:00Z {
        path "rulesets/document.nom"
    }

    entity_handler eh-document 2026-12-06T00:00:00Z {
        directive document
        tag_name stratomicon-document-view
        priority 100
    }

    block_handler bh-text 2026-12-06T00:00:00Z {
        directive text
        applies_to document template
        tag_name stratomicon-text-block
        priority 100
    }

    vault_seed seed-welcome 2026-12-06T00:00:00Z {
        source "assets/starter/Welcome to Stratomicon.nom"
        target "Welcome to Stratomicon.nom"
    }
}
```

### B.2 Optional Core Multi-Window File-Handler and WASM Plugin (`app-pdf`)

```text
NOM 1.0.0

plugin 7pDfApP100 2026-12-27T00:00:00Z {
    plugin_spec 0.5.0
    id app-pdf
    name "PDF viewer"
    version 0.10.0
    description "Optional core multi-window PDF viewer, WASM metadata inspector, and single-PDF toolkit (extract, remove, split, rotate, reorder, metadata)."
    origin core
    permissions clipboard:write file:read file:write settings:read settings:write sync:rules wasm:execute

    file_handler fh-pdf 2026-12-27T00:00:00Z {
        extensions ".pdf"
        mime_types "application/pdf"
        priority 100
        mode view
        window_slot viewer
    }

    ui ui-main 2026-12-27T00:00:00Z {
        entry "ui/app-pdf.js"
        tag_name stratomicon-pdf-viewer
        styles "ui/app-pdf.css"
    }

    ui_slot slot-viewer 2026-12-27T00:00:00Z {
        id viewer
        region window
        title "PDF viewer"
        icon file-text
        window_mode multi
        placement none
        min_width 360
        min_height 260
        order 22
    }

    wasm wasm-main 2026-12-27T00:00:00Z {
        path "pdf_toolkit.wasm"
        mode optional
        commands inspect_pdf plan_pdf_transform
    }

    sync sync-main 2026-12-27T00:00:00Z {
        strategy binary_atomic
        on_conflict keep_both
        watch_external_changes reload
        memory_authority disk_first
    }
}
```

### B.3 External Multi-Window Plugin With Ruleset and Config Section Metadata (`board-view`)

```text
NOM 1.0.0

plugin 9bRdVw3kLm 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id board-view
    name "Board view"
    version 0.1.0
    description "Displays structured cards in multi-window tiles with opt-in per-window drawers, declarative ruleset, and device-local UI state."
    origin external
    permissions file:read settings:read settings:write

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board-view.js"
        styles "ui/board-view.css"
    }

    ui_slot slot-window 2026-12-06T00:00:00Z {
        id board-main
        region window
        title "Board view"
        icon columns
        window_mode multi
        min_width 320
        min_height 220
        order 40
    }

    ui_slot slot-settings 2026-12-06T00:00:00Z {
        id board-settings
        region settings
        title "Board view"
        order 50
    }

    ruleset_file rs-board 2026-12-06T00:00:00Z {
        path "rulesets/board.nom"
    }

    config_section cfg-ui 2026-12-06T00:00:00Z {
        section ui
        storage_bucket device
        description "Device-local board view default drawer and compact layout preferences."
    }
}
```

### B.4 Core `plugin` Manifest Ruleset (`STRAT-RULESET 0.5.0`)

```text
NOM 1.0.0

ruleset 5pLgNmRs04 2026-12-24T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.5.0
    namespace core
    description "Core STRAT-PLUGIN 0.5.0 (plugin_spec 0.5.0) manifest schema for plugin.nom."

    entity_rule ent-plugin 2026-12-24T00:00:00Z {
        directive plugin
        description "Stratomicon runtime plugin manifest entity."
        blocks closed
        allow_block block_handler 0 64
        allow_block config_section 0 8
        allow_block entity_handler 0 32
        allow_block file_handler 0 32
        allow_block link_handler 0 8
        allow_block ruleset_file 0 16
        allow_block sync 0 1
        allow_block thumbnail_provider 0 16
        allow_block ui 0 1
        allow_block ui_slot 0 32
        allow_block vault_seed 0 32
        allow_block view_file 0 32
        allow_block wasm 0 1
        unknown_fields reject
        max_blocks 256
        max_stmts 256
        field plugin_spec {
            name plugin_spec
            cardinality 1 1
            arg 1 {
                type enum
                values 0.5.0
            }
        }
        field id {
            name id
            cardinality 1 1
            arg 1 {
                type ident
                length 1 32
            }
        }
        field name {
            name name
            cardinality 1 1
            arg 1 {
                type string
                length 1 128
            }
        }
        field version {
            name version
            cardinality 1 1
            arg 1 {
                type semver
            }
        }
        field origin {
            name origin
            cardinality 1 1
            arg 1 {
                type enum
                values core external
            }
        }
        field description {
            name description
            cardinality 0 1
            arg 1 {
                type string
                length 1 512
            }
        }
        field required {
            name required
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field requires {
            name requires
            cardinality 0 1
            arg rest {
                type ident
                length 1 32
                min_args 1
                max_args 16
            }
        }
        field permissions {
            name permissions
            cardinality 0 1
            arg rest {
                type enum
                values clipboard:read clipboard:write file:read file:write log:manage log:read network:external os:launch secrets:read secrets:write settings:read settings:write sync:manage sync:rules system_devices:manage system_devices:read system_fs:read system_fs:trash system_fs:write wasm:execute
                min_args 1
                max_args 32
            }
        }
        field global-read-domains {
            name global_read_domains
            cardinality 0 1
            arg rest {
                type ident
                length 1 32
                min_args 1
                max_args 8
            }
        }
        field global-write-domains {
            name global_write_domains
            cardinality 0 1
            arg rest {
                type ident
                length 1 32
                min_args 1
                max_args 8
            }
        }
    }

    block_rule blk-ui 2026-12-24T00:00:00Z {
        directive ui
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 8
        field entry {
            name entry
            cardinality 1 1
            arg 1 {
                type string
                length 4 256
            }
        }
        field styles {
            name styles
            cardinality 0 1
            arg 1 {
                type string
                length 5 256
            }
        }
        field tag_name {
            name tag_name
            cardinality 0 1
            arg 1 {
                type ident
                length 3 64
            }
        }
    }

    block_rule blk-ui-slot 2026-12-24T00:00:00Z {
        directive ui_slot
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 20
        field id {
            name id
            cardinality 1 1
            arg 1 {
                type ident
                length 1 64
            }
        }
        field region {
            name region
            cardinality 1 1
            arg 1 {
                type enum
                values ribbon_action settings top_bar window
            }
        }
        field title {
            name title
            cardinality 1 1
            arg 1 {
                type string
                length 1 128
            }
        }
        field entry {
            name entry
            cardinality 0 1
            arg 1 {
                type string
                length 4 256
            }
        }
        field styles {
            name styles
            cardinality 0 1
            arg 1 {
                type string
                length 5 256
            }
        }
        field icon {
            name icon
            cardinality 0 1
            arg 1 {
                type ident
                length 1 64
            }
        }
        field tag_name {
            name tag_name
            cardinality 0 1
            arg 1 {
                type ident
                length 3 64
            }
        }
        field window_mode {
            name window_mode
            cardinality 0 1
            arg 1 {
                type enum
                values multi single
                default multi
            }
        }
        field placement {
            name placement
            cardinality 0 1
            arg 1 {
                type enum
                values bottom none top
                default top
            }
        }
        field capabilities {
            name capabilities
            cardinality 0 1
            arg rest {
                type enum
                values nom_entity_host vault_file_host
                min_args 1
                max_args 8
            }
        }
        field min_width {
            name min_width
            cardinality 0 1
            arg 1 {
                type int
                range 180 1600
                default 280
            }
        }
        field min_height {
            name min_height
            cardinality 0 1
            arg 1 {
                type int
                range 140 1200
                default 180
            }
        }
        field default {
            name default
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field order {
            name order
            cardinality 0 1
            arg 1 {
                type int
                range 0 4294967295
                default 100
            }
        }
    }

    block_rule blk-file-handler 2026-12-06T00:00:00Z {
        directive file_handler
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 8
        field extensions {
            name extensions
            cardinality 0 1
            arg rest {
                type string
                min_args 1
                max_args 64
                length 2 33
            }
        }
        field mime_types {
            name mime_types
            cardinality 0 1
            arg rest {
                type string
                min_args 1
                max_args 64
                length 3 128
            }
        }
        field priority {
            name priority
            cardinality 0 1
            arg 1 {
                type int
                range 0 4294967295
                default 100
            }
        }
        field mode {
            name mode
            cardinality 0 1
            arg 1 {
                type enum
                values edit view
                default view
            }
        }
        field window_slot {
            name window_slot
            cardinality 0 1
            arg 1 {
                type ident
                length 1 64
            }
        }
    }

    block_rule blk-link-handler 2026-12-27T00:00:00Z {
        directive link_handler
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 4
        field targets {
            name targets
            cardinality 1 1
            arg rest {
                type enum
                values url local_path
                min_args 1
                max_args 2
            }
        }
        field priority {
            name priority
            cardinality 0 1
            arg 1 {
                type int
                range 0 4294967295
                default 100
            }
        }
        field window_slot {
            name window_slot
            cardinality 1 1
            arg 1 {
                type ident
                length 1 64
            }
        }
    }

    block_rule blk-wasm 2026-12-06T00:00:00Z {
        directive wasm
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 8
        field path {
            name path
            cardinality 1 1
            arg 1 {
                type string
                length 6 256
            }
        }
        field mode {
            name mode
            cardinality 1 1
            arg 1 {
                type enum
                values optional required
            }
        }
        field commands {
            name commands
            cardinality 0 1
            arg rest {
                type ident
                min_args 1
                max_args 64
                length 1 64
            }
        }
        field hooks {
            name hooks
            cardinality 0 1
            arg rest {
                type enum
                values on_external_change on_file_read on_sync_conflict
                min_args 1
                max_args 3
            }
        }
    }

    block_rule blk-sync 2026-12-06T00:00:00Z {
        directive sync
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 8
        field strategy {
            name strategy
            cardinality 0 1
            arg 1 {
                type enum
                values binary_atomic ignore structured_custom text_line_merge
                default binary_atomic
            }
        }
        field on_conflict {
            name on_conflict
            cardinality 0 1
            arg 1 {
                type enum
                values delegate_plugin keep_both local_wins remote_wins
                default keep_both
            }
        }
        field watch_external_changes {
            name watch_external_changes
            cardinality 0 1
            arg 1 {
                type enum
                values delegate_plugin prompt reload
                default reload
            }
        }
        field memory_authority {
            name memory_authority
            cardinality 0 1
            arg 1 {
                type enum
                values disk_first memory_first plugin_decide
                default disk_first
            }
        }
    }

    block_rule blk-ruleset-file 2026-12-06T00:00:00Z {
        directive ruleset_file
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 4
        field path {
            name path
            cardinality 1 1
            arg 1 {
                type string
                length 5 256
            }
        }
    }

    block_rule blk-config-section 2026-12-06T00:00:00Z {
        directive config_section
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 8
        field section {
            name section
            cardinality 1 1
            arg 1 {
                type ident
                length 1 30
            }
        }
        field storage_bucket {
            name storage_bucket
            cardinality 0 1
            arg 1 {
                type enum
                values device vault_local vault_shared
                default device
            }
        }
        field auto_form {
            name auto_form
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field settings_title {
            name settings_title
            cardinality 0 1
            arg 1 {
                type string
                length 1 128
            }
        }
        field settings_order {
            name settings_order
            cardinality 0 1
            arg 1 {
                type int
                range 0 4294967295
                default 100
            }
        }
        field description {
            name description
            cardinality 0 1
            arg 1 {
                type string
                length 1 512
            }
        }
    }

    block_rule blk-entity-handler 2026-12-06T00:00:00Z {
        directive entity_handler
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 8
        field directive {
            name directive
            cardinality 1 1
            arg 1 {
                type ident
                length 1 64
            }
        }
        field tag_name {
            name tag_name
            cardinality 1 1
            arg 1 {
                type ident
                length 3 64
            }
        }
        field priority {
            name priority
            cardinality 0 1
            arg 1 {
                type int
                range 0 4294967295
                default 100
            }
        }
    }

    block_rule blk-block-handler 2026-12-06T00:00:00Z {
        directive block_handler
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 8
        field directive {
            name directive
            cardinality 1 1
            arg 1 {
                type ident
                length 1 64
            }
        }
        field applies_to {
            name applies_to
            cardinality 0 1
            arg rest {
                type any_scalar
                min_args 1
                max_args 64
            }
        }
        field tag_name {
            name tag_name
            cardinality 1 1
            arg 1 {
                type ident
                length 3 64
            }
        }
        field priority {
            name priority
            cardinality 0 1
            arg 1 {
                type int
                range 0 4294967295
                default 100
            }
        }
    }

    block_rule blk-vault-seed 2026-12-06T00:00:00Z {
        directive vault_seed
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 4
        field source {
            name source
            cardinality 1 1
            arg 1 {
                type string
                length 5 256
            }
        }
        field target {
            name target
            cardinality 1 1
            arg 1 {
                type string
                length 5 256
            }
        }
    }

    block_rule blk-view-file 2026-12-24T00:00:00Z {
        directive view_file
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 4
        field path {
            name path
            cardinality 1 1
            arg 1 {
                type string
                length 5 256
            }
        }
    }

    block_rule blk-thumbnail-provider 2026-12-28T00:00:00Z {
        directive thumbnail_provider
        applies_to plugin
        sub_blocks closed
        unknown_fields reject
        max_stmts 8
        field extensions {
            name extensions
            cardinality 0 1
            arg rest {
                type string
                min_args 1
                max_args 64
                length 2 33
            }
        }
        field mime_types {
            name mime_types
            cardinality 0 1
            arg rest {
                type string
                min_args 1
                max_args 64
                length 3 128
            }
        }
        field wasm_command {
            name wasm_command
            cardinality 1 1
            arg 1 {
                type ident
                length 1 64
            }
        }
        field priority {
            name priority
            cardinality 0 1
            arg 1 {
                type int
                range 0 4294967295
                default 100
            }
        }
        field supports_system_files {
            name supports_system_files
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
    }
}
```
