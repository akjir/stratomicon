# Stratomicon Plugin Architecture Specification

**Version:** 0.36.0
**Status:** Active (manifest wire header `plugin_spec 0.5.0`)
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Entity Directive:** `plugin`

`STRAT-PLUGIN` defines how Stratomicon plugins are authored, packaged, verified, isolated, and integrated with `NOM Base 1.0.0`, `STRAT-RULESET`, `STRAT-CONFIG`, the Tile App Shell, `.nom` handlers, file/link/thumbnail routing, desktop host APIs, sync contracts, and `wasmi` ABI v2.

| Quick Reference | Normative Anchor |
| :--- | :--- |
| **Manifest Wire Version** | `plugin_spec 0.5.0` (root `plugin` entity over `NOM 1.0.0`; zero legacy shims) |
| **Normative Rule IDs** | `STRAT-PLUGIN-001` through `STRAT-PLUGIN-028`, `STRAT-PLUGIN-ERR-001`, `STRAT-PLUGIN-TRACE-001` |
| **Primary Crates & Modules** | `crates/stratomicon-plugin/`, `crates/stratomicon-plugin-cli/`, `crates/stratomicon-core/`, `crates/stratomicon-protocol/`, `crates/stratomicon-server/`, `crates/stratomicon-app/`, `frontend/plugin-host/`, `frontend/shell/` |
| **Companion Specifications** | [NOM Base](nom-base-spec.md), [STRAT-RULESET](strat-ruleset-spec.md), [STRAT-CONFIG](strat-config-spec.md), [UI Framework](strat-ui-framework-spec.md), [UI Kit](strat-ui-kit-spec.md), [Logging](strat-logging-spec.md), [Server & MCP](strat-server-mcp-spec.md) |
| **Companion Guides & Contracts** | [Plugin Capabilities](../guides/plugin-capabilities-overview.md), [Plugin Development](../guides/plugins.md), [Shell & Plugin API Reference](../guides/shell-and-plugin-api-reference.md), [`plugin-api-overview.md`](../contracts/plugin-api-overview.md) |
| **Package Formats & Integrity** | Unpacked directory and `.nomp` ZIP archive (`stratomicon-plugin-sha256-v1` parity, zero temp extraction) |
| **Runtime Isolation Models** | `DataModelOnly` (declarative `.nom`), `IframeSandbox` (`<iframe sandbox="allow-scripts">` + `plugin-bridge/1`), `WasmSandbox` (`wasmi` ABI v2), `CoreIntegrated` (compile-time SHA-256 whitelist) |
| **Host Policy & Server Guards** | Hash-pinned External approvals (`wasm_sha256`, `permissions_sha256`); embedded HTTP policy lock (`409 plugin_policy_locked_by_app`); MCP excluded from policy/host/secret mutations |

## 1. Scope, Conformance, and Runtime-Only Plugin Model

### 1.1 Design Principles

1. **First-Class `NOM Base 1.0.0` Manifests:** Every `plugin.nom` is a `NOM 1.0.0` `plugin` entity decoded strictly by `stratomicon-library` with zero bespoke lexers or legacy shims.
2. **Fail-Closed Security Manifests:** `plugin.nom` enforces a closed block set and rejects unknown fields, unknown blocks, duplicate singleton blocks, unsafe relative paths, and unverified origin claims at load time.
3. **Runtime-Only Transport Independence:** `stratomicon-plugin` has zero dependencies on Tauri, `axum`, `SQLite`, or `stratomicon-core`; no plugin is compiled into core runtime logic.
4. **Equal Directory and `.nomp` Parity:** Unpacked directories and `.nomp` ZIP archives share one read-only interface, identical `stratomicon-plugin-sha256-v1` digests, identical `SemVer 2.0.0` precedence, and zero temporary disk extraction.
5. **Strict Namespace Alignment:** `<plugin_id>` obeys `[a-z][a-z0-9-]{0,31}` (zero `_`, never `"core"`), guaranteeing collision-free ownership across `STRAT-RULESET` (`<plugin_id>::*`) and `STRAT-CONFIG` (`plugin:<plugin_id>`).
6. **Active-Plugin-Only Capability Activation:** Inactive, unapproved, or rejected plugins never serve UI assets, route files/links, provide thumbnails, contribute sync rules, run WASM, or activate rulesets.

### 1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-PLUGIN-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, `OPTIONAL`) follow `NOM-META-001` in [NOM Base](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

Normative dependencies:

- **[NOM Base 1.0.0](nom-base-spec.md):** `NOM-COMPAT-001`, `NOM-MODEL-001`..`003`, `NOM-LEX-001`..`003`, `NOM-GRAM-001`..`002`, `NOM-ID-001`..`002`, `NOM-TYPE-001`, `NOM-VAL-001`..`002`, `NOM-ERR-001`.
- **[STRAT-RULESET 0.5.0](strat-ruleset-spec.md):** `STRAT-RULESET-003`, `008`, `010`, `011`, `016` (active-plugin-only compilation, primitive token forms, namespace prefix isolation).
- **[STRAT-CONFIG](strat-config-spec.md):** `STRAT-CONFIG-005`, `007`..`010`, `012` (`global:plugins` trust policy, hash-pinned approvals, isolated `plugin:<id>` spaces, Global Store ACLs, byte quotas).
- **[UI Framework](strat-ui-framework-spec.md):** Three-region Tile App Shell, single vs multi-window lifecycle, per-window `WindowShell` drawers, Core-only `placement bottom`, entity-blind `nom_entity_host`/`vault_file_host` routing, `context.ui`, `?v=<sha12>` URLs, and lazy handler teardown.
- **[Diagnostic Logging](strat-logging-spec.md):** Core-only `log:read`/`log:manage`, verified `PLUGIN:<id>` attribution, rate limiting, and secret redaction.

Rule IDs `STRAT-PLUGIN-*` are chapter-independent and indexed in [Appendix A.2](#a2-normative-rule-id-index-strat-plugin-trace-001). Renumbering sections MUST NOT alter locked Rule IDs.

### 1.3 Conformance Roles (`STRAT-PLUGIN-002`)

Implementations MUST satisfy every normative section assigned to each claimed role without weakening bounds, error codes, or security checks:

| Role | Responsibility | Required Sections |
| :--- | :--- | :--- |
| **Manifest Reader** | Decode `plugin.nom` `FileNode`; verify `plugin_spec 0.5.0`, `<plugin_id>`, direct fields, closed blocks, path rules, namespaces, and cross-field invariants without disk I/O. | `NOM-CONF-001`; Sec 1.2..1.4, 2, 3.1; App A.1 |
| **Package Loader** | Discover directories and `.nomp` archives, enforce ZIP bounds, resolve `SemVer 2.0.0` precedence, compute `stratomicon-plugin-sha256-v1`, verify Core whitelist, read bounded files without temp extraction. | Manifest Reader; Sec 3; App A.1 |
| **Trust & Policy Engine** | Classify four-axis trust profile and `RiskLevel`, evaluate `PluginTrustPolicy` with hash-pinned approvals, lock `required` Core plugins, enforce capabilities, apply atomic reloads. | Package Loader; Sec 4; App A.1 |
| **Ecosystem Integrator** | Compile active-only `STRAT-RULESET` registries, mediate `STRAT-CONFIG`, route vault files/links/thumbnails, dispatch `.nom` handlers and Core seeds, serve contained UI assets, bridge sync contracts. | Trust Engine; `STRAT-RULESET-002`; `STRAT-CONFIG-002`; Sec 5.1..5.4, 5.6..5.14; App A.1 |
| **WASM Sandbox Host *(Optional)*** | Execute declared commands, thumbnail renderers, and sync hooks in fuel/memory-bounded `wasmi` ABI v2 with streaming file slice imports and bounded LRU module caching. | Trust Engine; Sec 5.4, 5.5, 5.13; App A.1 |

### 1.4 Runtime-Only Equal Package Model: Directory and `.nomp` (`STRAT-PLUGIN-003`)

Two package formats MUST be supported identically across Windows, Linux, and Android:

1. **Unpacked Directory (`PluginPackageFormat::Directory`):** `<plugins-dir>/<folder>/` containing a regular, non-symlink `plugin.nom` at exact root.
2. **Packaged Archive (`PluginPackageFormat::Archive`):** `<plugins-dir>/<name>.nomp` (`application/vnd.stratomicon.plugin+zip`), a bounded PKWARE ZIP containing `plugin.nom` at archive root.
3. **Virtual Package Parity:** Packing a valid directory yields a `.nomp` with the identical `stratomicon-plugin-sha256-v1` digest; extracting a valid `.nomp` yields the identical directory digest. Hosts MUST read all package files in bounded memory without temporary disk extraction, and apply identical validation, policy, routing, asset serving, and WASM execution to both formats.
4. **In-Memory Synthetic Format (`PluginPackageFormat::Inline`):** Test harnesses MAY register validated in-memory manifests with optional inline WASM and rulesets (`package_sha256 = None`).

## 2. `plugin` Entity Format (`plugin.nom`)

### 2.1 Entity Framing, Identifiers, and Direct Header Fields (`STRAT-PLUGIN-004`)

A conforming `plugin.nom` MUST satisfy all `NOM Base 1.0.0` rules plus:

- **Raw Size Bound:** Raw UTF-8 input MUST NOT exceed `MAX_MANIFEST_BYTES` (`262_144` bytes / `256 KiB`), checked pre-parse (`ManifestFileTooLarge`).
- **Base Header & Entity Framing:** Statement 1 MUST be `NOM 1.0.0` (Layer 1 failures wrap in `ManifestNomBase` with 1-based `(line, column)`). Root directive MUST equal `"plugin"` (`ManifestInvalidEntity`). Neither root `plugin` nor Top-Level Blocks MAY carry `NOM Base 1.0.0` header attributes (`ManifestInvalidValue`). Optional `file_node.deleted` tombstones MUST be accepted and ignored (`NOM-MODEL-001`).
- **Canonical `<plugin_id>`:** `1..=32` ASCII bytes (`MAX_PLUGIN_ID_BYTES = 32`), matching `[a-z][a-z0-9-]{0,31}` (zero `_`), and `!= "core"` (`InvalidIdentifier`). Identity ALWAYS comes from `plugin.nom`, never folder or `.nomp` filenames.
- **Closed Direct Fields (`depth == 1`):** Only the 11 fields below are legal (`ManifestUnexpectedDirective` for unknown, `ManifestDuplicateField` for repeats):

| Field Name | Card. | Arg Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `plugin_spec` | `1..=1` | 1 `BareWord` | Exact `0.5.0`; missing, wrong form, or other value fails `UnsupportedPluginSpec`. |
| `id` | `1..=1` | 1 `BareWord` | `[a-z][a-z0-9-]{0,31}`, `!= "core"`. Missing -> `ManifestMissingField("id")`; invalid -> `InvalidIdentifier`. |
| `name` | `1..=1` | 1 `QuotedString` | Non-blank display name, `1..=128` Unicode scalars (`ManifestMissingField`, `ManifestInvalidValue`, `ManifestLimitExceeded`). |
| `version` | `1..=1` | 1 `BareWord` | Strict `SemVer 2.0.0`, `1..=128` ASCII bytes (`ManifestMissingField`, `InvalidVersion`). |
| `origin` | `1..=1` | 1 `BareWord` | Exact `core` or `external`, verified against scan tier (`STRAT-PLUGIN-009`). |
| `description` | `0..=1` | 1 `QuotedString` | Concise English text, `1..=512` scalars when present (empty -> `ManifestInvalidValue`; `> 512` -> `ManifestLimitExceeded`). |
| `required` | `0..=1` | 1 `BareWord` (`bool`) | Default `false`. `required true` on `origin external` fails `OriginMismatch`; combining `required true` with `wasm { mode required }` or `requires` fails `ManifestInvalidValue`. |
| `requires` | `0..=1` | `1..=16` unique `BareWord`s | Hard prerequisites (`<= MAX_MANIFEST_DEPENDENCIES = 16`, `ManifestLimitExceeded`). Valid `<plugin_id>` (`InvalidIdentifier`), not `"core"`, not self, no repeats (`ManifestInvalidValue`). Forbidden when `required true`. |
| `permissions` | `0..=1` | `1..=32` unique `BareWord`s | Closed allowlist: `cache:read`, `cache:write`, `clipboard:read`, `clipboard:write`, `file:read`, `file:write`, `log:manage`, `log:read`, `network:external`, `os:launch`, `secrets:read`, `secrets:write`, `settings:read`, `settings:write`, `sync:manage`, `sync:rules`, `system_devices:manage`, `system_devices:read`, `system_fs:read`, `system_fs:trash`, `system_fs:write`, `wasm:execute`. Enforce `<= MAX_MANIFEST_PERMISSIONS = 32` (`ManifestLimitExceeded`) first; duplicates/unknowns/quoted forms fail `ManifestInvalidValue`. Core-only permissions (`log:read`, `log:manage`, `sync:manage`) on External fail `OriginMismatch`. `cache:read` and `cache:write` are standard non-host-privileged permissions. |
| `global_read_domains` | `0..=1` | `1..=8` unique `BareWord`s | Core-only (`OriginMismatch` on External); requires `settings:read`. Allowlist: `app`, `core`, `editor`, `global`, `history`, `logging`, `sync`, `thumbnails`. Never grants `plugins`/`vaults` or cross-plugin access. |
| `global_write_domains` | `0..=1` | `1..=8` unique `BareWord`s | Core-only (`OriginMismatch` on External); requires `settings:write`. Allowlist: `editor`, `history`, `logging`, `sync`. Never grants `plugins`/`vaults` or cross-plugin access. |

### 2.2 Top-Level Manifest Blocks (`STRAT-PLUGIN-005`)

Every Top-Level Block (`depth == 2`, unique sibling `<block_id>` and `<modified_utc>`) MUST use one of 13 closed directives: `ui`, `ui_slot`, `file_handler`, `link_handler`, `thumbnail_provider`, `entity_handler`, `block_handler`, `wasm`, `sync`, `ruleset_file`, `config_section`, `vault_seed`, or `view_file`:

- Unrecognized block or field directives fail `ManifestUnexpectedDirective`.
- Nested sub-blocks (`depth > MAX_MANIFEST_DEPTH`) fail `ManifestMaxDepthExceeded`.
- Duplicate fields fail `ManifestDuplicateField`; duplicate singleton blocks (`ui`, `wasm`, `sync`) fail `ManifestDuplicateBlock`.

#### 1. `ui` *(Singleton `0..=1`)*
- `entry "<path>"` *(Req)*: Relative path (`STRAT-PLUGIN-007`) ending `.js`/`.mjs` (case-insensitive).
- `styles "<path>"` *(Opt)*: Relative path ending `.css`.
- `tag_name <tag>` *(Opt)*: `[a-z][a-z0-9-]*-[a-z0-9-]*[a-z0-9]` (`3..=64` bytes). Required when declaring `file_handler` blocks with zero `ui_slot` blocks (`ManifestMissingField("tag_name")`).

#### 2. `ui_slot` *(Repeatable `0..=32`, `MAX_MANIFEST_UI_SLOTS`)*
- `id <slot_id>` *(Req)*: `[a-z][a-z0-9_-]{0,63}`, unique within manifest.
- `region <region>` *(Req)*: `window` | `top_bar` | `ribbon_action` | `settings`.
- `title "<label>"` *(Req)*: Non-blank Sentence-case string (`1..=128` scalars).
- `entry "<path>"` *(Opt)* / `styles "<path>"` *(Opt)*: Per-slot `.js`/`.mjs` or `.css` overrides (`STRAT-PLUGIN-007`). Every `ui_slot` MUST have either root `ui` or its own `entry` (`ManifestMissingField("entry")`).
- `icon <token>` *(Opt)* (`[a-z][a-z0-9_-]{0,63}`), `tag_name <tag>` *(Opt)* (`3..=64` bytes), `order <u32>` *(Opt, default `100`)*, `default <bool>` *(Opt, default `false`)*.
- `window_mode single | multi` *(Opt, default `multi`, `region == window` only)*.
- `placement top | bottom | none` *(Opt, default `top`, `window` or `ribbon_action` only)*: `bottom` is **Core-only** (`OriginMismatch` on External).
- `capabilities <cap...>` *(Opt, `1..=8` unique `BareWord`s, `window` only)*: Closed allowlist `nom_entity_host`, `vault_file_host`.
- `min_width <int>` (`180..=1600`, default `280`) and `min_height <int>` (`140..=1200`, default `180`) *(Opt, `window` only)*.

#### 3. `file_handler` *(Repeatable `0..=32`, `MAX_MANIFEST_FILE_HANDLERS`)*
- `extensions "<ext>"...` *(Opt, `1..=64`)*: Leading `.` + `1..=32` ASCII `[a-zA-Z0-9_+-]` (normalized lowercase; forbids `.nom` and duplicates).
- `mime_types "<mime>"...` *(Opt, `1..=64`)*: `type/subtype` (`3..=128` bytes, ASCII `[a-z0-9.+_-]`, normalized lowercase). At least one of `extensions` or `mime_types` required (`ManifestMissingField("extensions")`).
- `priority <u32>` *(Opt, default `100`)*, `mode view | edit` *(Opt, default `view`)*.
- `window_slot <slot_id>` *(Opt)*: Must reference a declared `region window` `ui_slot` in the same manifest; requires slot `entry` or root `ui` (`ManifestMissingField("ui")`). Resolves `ui_entry`/`ui_styles` from slot before falling back to root `ui`.

#### 3a. `link_handler` *(Repeatable `0..=8`, `MAX_MANIFEST_LINK_HANDLERS`)*
- `targets <t...>` *(Req, `1..=2` unique `BareWord`s)*: `url` and/or `local_path`.
- `window_slot <slot_id>` *(Req)*: Must reference a declared `region window` `ui_slot` (requires slot `entry` or root `ui`).
- `priority <u32>` *(Opt, default `100`)*.

#### 4. `wasm` *(Singleton `0..=1`)*
- `path "<path>"` *(Req)*: Relative path (`STRAT-PLUGIN-007`) ending `.wasm`, outside excluded dirs.
- `mode optional | required` *(Req, `ManifestMissingField("wasm.mode")`)*.
- `commands <cmd...>` *(Opt, `1..=64` unique `BareWord`s)*: `[a-z][a-z0-9_-]{0,63}` (`InvalidCommandName`).
- `hooks <hook...>` *(Opt, `1..=3` unique `BareWord`s)*: `on_file_read`, `on_external_change`, `on_sync_conflict`.

#### 5. `sync` *(Singleton `0..=1`)*
- `strategy`: `binary_atomic` *(default)* | `text_line_merge` | `structured_custom` | `ignore`.
- `on_conflict`: `keep_both` *(default)* | `local_wins` | `remote_wins` | `delegate_plugin`.
- `watch_external_changes`: `reload` *(default)* | `prompt` | `delegate_plugin`.
- `memory_authority`: `disk_first` *(default)* | `memory_first` | `plugin_decide`.

#### 6. `ruleset_file` *(Repeatable `0..=16`, `MAX_MANIFEST_RULESETS`)*
- `path "<path>"` *(Req)*: Unique relative `.nom` path (`!= plugin.nom`, outside excluded dirs; recommended `rulesets/<name>.nom`).

#### 7. `config_section` *(Repeatable `0..=8`, `MAX_MANIFEST_CONFIG_SECTIONS`)*
- `section <name>` *(Req)*: Unique `[a-z][a-z0-9-]{0,29}` (`1..=30` bytes, zero `_`, yielding `<= 64`-byte `<plugin_id>::<section>`).
- `storage_bucket device | vault_local | vault_shared` *(Opt, default `device`)*: Default bucket for `auto_form` / `createConfigForm` UI without limiting per-key `context.settings` bucket selection.
- `description "<text>"` *(Opt, `1..=512` scalars)*.
- `auto_form <bool>` *(Opt, default `false`)*: Registers a zero-JS Host Settings tab using `createConfigForm` (skipped if a `region settings` `ui_slot` claims the section); requires `settings:read`, `settings:write`, and `>= 1` `ruleset_file` (`ManifestInvalidValue`).
- `settings_title "<text>"` *(Opt, `1..=128` scalars)* and `settings_order <u32>` *(Opt)*.

#### 8. `entity_handler` *(Repeatable `0..=32`, `MAX_MANIFEST_ENTITY_HANDLERS`)* & 9. `block_handler` *(Repeatable `0..=64`, `MAX_MANIFEST_BLOCK_HANDLERS`)*
Both require a root `ui` block (`ManifestMissingField("ui")`):
- `directive <name>` *(Req)*: `<seg>` or `<seg>::<seg>` (`1..=64` bytes, `<seg> = [a-z][a-z0-9_-]*`, forbids `"NOM"`, `"deleted"`, `"ruleset"`). External AND optional Core (`required false`) MUST prefix `<plugin_id>::` (`InvalidDirectiveNamespace`); only mandatory Core (`required true`) may omit prefix.
- `tag_name <tag>` *(Req)*: Valid lowercase custom element tag (`3..=64` bytes).
- `priority <u32>` *(Opt, default `100`)*.
- `applies_to <target...>` *(`block_handler` only, Opt, `1..=64` unique `BareWord`s, default `*`)*: Either single `*` or explicit `<seg>`/`<seg>::<seg>` targets; mixing `*` with explicit names or overlapping `(directive, applies_to)` fails `ManifestInvalidValue`.

#### 10. `vault_seed` *(Repeatable Core-only `0..=32`, `MAX_MANIFEST_VAULT_SEEDS`)*
Declaring on `origin external` fails `OriginMismatch`:
- `source "<path>"` *(Req)*: Unique relative `.nom` package path (`!= plugin.nom`, outside excluded dirs).
- `target "<vault_path>"` *(Req)*: Unique (ASCII case-folded) vault-relative `.nom` path (`1..=256` bytes, no traversal, hidden segments, control/BiDi chars, or reserved Windows names).

#### 11. `view_file` *(Repeatable `0..=32`, `MAX_MANIFEST_VIEWS`)*
- `path "<path>"` *(Req)*: Unique relative `.nom` package path (`!= plugin.nom`, outside excluded dirs). Does not require `ui` and preserves `DeclarativeOnly` classification.

#### 12. `thumbnail_provider` *(Repeatable `0..=16`, `MAX_MANIFEST_THUMBNAIL_PROVIDERS`)*
Requires `wasm` block (`ManifestMissingField("wasm")`), `wasm:execute`, and `wasm_command` present in `wasm.commands`:
- `extensions "<ext>"...` / `mime_types "<mime>"...` *(At least one required, `1..=64` each, forbids `.nom`)*.
- `wasm_command <cmd>` *(Req)*: `[a-z][a-z0-9_-]{0,63}` declared in `wasm.commands` (`InvalidCommandName`).
- `priority <u32>` *(Opt, default `100`)*; `supports_system_files <bool>` *(Opt, default `false`)*: Opt-in for desktop out-of-vault `system` file thumbnails over single-file streaming WASM handles.

### 2.3 Normative Manifest Schema Reference and Bounds (`STRAT-PLUGIN-006`)

| `depth` | Directive | Card. | Required Fields | Optional Fields |
| :--- | :--- | :--- | :--- | :--- |
| `1` | `plugin` *(Entity)* | `1..=1` | `plugin_spec`, `id`, `name`, `version`, `origin` | `description`, `required`, `requires`, `permissions`, `global_read_domains`, `global_write_domains` |
| `2` | `ui` | `0..=1` | `entry` (+ `tag_name` if file-handler-only) | `styles`, `tag_name` |
| `2` | `ui_slot` | `0..=32` | `id`, `region`, `title` (+ `entry` if no root `ui`) | `entry`, `styles`, `icon`, `tag_name`, `window_mode`, `placement`, `capabilities`, `min_width`, `min_height`, `default`, `order` |
| `2` | `file_handler` | `0..=32` | `extensions` and/or `mime_types` | `extensions`, `mime_types`, `priority`, `mode`, `window_slot` |
| `2` | `link_handler` | `0..=8` | `targets`, `window_slot` | `priority` |
| `2` | `thumbnail_provider` | `0..=16` | `wasm_command` + (`extensions` and/or `mime_types`) | `extensions`, `mime_types`, `priority`, `supports_system_files` |
| `2` | `entity_handler` | `0..=32` | `directive`, `tag_name` | `priority` |
| `2` | `block_handler` | `0..=64` | `directive`, `tag_name` | `applies_to`, `priority` |
| `2` | `wasm` | `0..=1` | `path`, `mode` | `commands`, `hooks` |
| `2` | `sync` | `0..=1` | None | `strategy`, `on_conflict`, `watch_external_changes`, `memory_authority` |
| `2` | `ruleset_file` | `0..=16` | `path` | None |
| `2` | `config_section` | `0..=8` | `section` | `storage_bucket`, `auto_form`, `settings_title`, `settings_order`, `description` |
| `2` | `vault_seed` *(Core)* | `0..=32` | `source`, `target` | None |
| `2` | `view_file` | `0..=32` | `path` | None |

Conforming implementations MUST enforce all bounds before allocating element `N + 1`:

| Bound Constant | Limit | Scope | Error |
| :--- | :--- | :--- | :--- |
| `MAX_MANIFEST_BYTES` | `262_144` (`256 KiB`) | Raw UTF-8 `plugin.nom` | `ManifestFileTooLarge` |
| `MAX_MANIFEST_DEPTH` | `2` | Max brace depth (`0` File, `1` `plugin`, `2` Block) | `ManifestMaxDepthExceeded` |
| `MAX_PLUGIN_ID_BYTES` | `32` | `<plugin_id>` ASCII bytes | `InvalidIdentifier` |
| `MAX_VERSION_BYTES` | `128` | `version` `SemVer 2.0.0` ASCII bytes | `InvalidVersion` |
| `MAX_MANIFEST_NAME_SCALARS` | `128` | `plugin.name`, `ui_slot.title` scalars | `ManifestLimitExceeded` |
| `MAX_MANIFEST_DESCRIPTION_SCALARS` | `512` | `plugin.description`, `config_section.description` scalars | `ManifestLimitExceeded` |
| `MAX_MANIFEST_DEPENDENCIES` | `16` | `plugin.requires` entries | `ManifestLimitExceeded` |
| `MAX_MANIFEST_PERMISSIONS` | `32` | `plugin.permissions` entries | `ManifestLimitExceeded` |
| `MAX_MANIFEST_UI_SLOTS` | `32` | `ui_slot` blocks | `ManifestLimitExceeded` |
| `MAX_MANIFEST_FILE_HANDLERS` | `32` | `file_handler` blocks | `ManifestLimitExceeded` |
| `MAX_MANIFEST_LINK_HANDLERS` | `8` | `link_handler` blocks | `ManifestLimitExceeded` |
| `MAX_MANIFEST_THUMBNAIL_PROVIDERS` | `16` | `thumbnail_provider` blocks | `ManifestLimitExceeded` |
| `MAX_MANIFEST_ENTITY_HANDLERS` | `32` | `entity_handler` blocks | `ManifestLimitExceeded` |
| `MAX_MANIFEST_BLOCK_HANDLERS` | `64` | `block_handler` blocks | `ManifestLimitExceeded` |
| `MAX_MANIFEST_HANDLER_TARGETS` | `64` | `block_handler.applies_to` entries | `ManifestLimitExceeded` |
| `MAX_MANIFEST_RULESETS` | `16` | `ruleset_file` blocks | `ManifestLimitExceeded` |
| `MAX_MANIFEST_CONFIG_SECTIONS` | `8` | `config_section` blocks | `ManifestLimitExceeded` |
| `MAX_MANIFEST_VAULT_SEEDS` | `32` | `vault_seed` blocks (Core-only) | `ManifestLimitExceeded` |
| `MAX_MANIFEST_VIEWS` | `32` | `view_file` blocks | `ManifestLimitExceeded` |
| `MAX_PLUGIN_ASSET_PATH_BYTES` | `256` | Relative manifest/asset path UTF-8 bytes | `InvalidRelativePath` |
| `MAX_RULESET_FILE_BYTES` | `262_144` (`256 KiB`) | Single `ruleset_file` `.nom` | `RulesetFileTooLarge` |
| `MAX_SEED_FILE_BYTES` | `262_144` (`256 KiB`) | Single `vault_seed` `.nom` | `SeedFileTooLarge` |
| `MAX_VIEW_FILE_BYTES` | `262_144` (`256 KiB`) | Single `view_file` `.nom` | `ViewFileTooLarge` |
| `MAX_PLUGIN_ASSET_BYTES` | `4_194_304` (`4 MiB`) | Single served plugin asset | `AssetTooLarge` |
| `MAX_REGISTERED_PLUGINS` | `128` | Total plugins in `PluginRegistry` | `RegistryLimitExceeded` |
| `MAX_DISCOVERED_PACKAGES` | `512` | Direct child entries scanned (`4 * MAX_REGISTERED_PLUGINS`) | `RegistryLimitExceeded` |

## 3. Package Layout, `.nomp` Container, Discovery, and Integrity

### 3.1 Canonical Package Layout and Relative Path Rules (`STRAT-PLUGIN-007`)

```text
<package-root>/
├── plugin.nom              # Required NOM 1.0.0 manifest (`plugin_spec 0.5.0`) at exact root
├── rulesets/<name>.nom     # Optional STRAT-RULESET 0.5.0 files (`ruleset_file`)
├── views/<name>.nom        # Optional zero-code declarative views (`view_file`)
├── ui/<entry>.js|.css      # Optional vanilla ES modules & CSS (`ui` / `ui_slot`)
├── vendor/                 # Optional offline third-party assets + THIRD_PARTY_NOTICES.json + licenses
├── <module>.wasm           # Optional compiled wasm32-unknown-unknown binary (`wasm`)
├── assets/                 # Optional static icons, starter seeds, or data files
└── README.md / LICENSE     # Optional metadata (hashed in package digest)
```

- **Exact Root Manifest:** `plugin.nom` MUST sit at exact `<package-root>/plugin.nom`; nested wrapper folders inside `.nomp` fail `InvalidArchive`.
- **Excluded Development Trees:** `PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS` (`node_modules`, `target`, `tests`, `wasm`), hidden dot-entries, symlinks, and `*.nomp` files MUST be excluded identically from `.nomp` archives and `stratomicon-plugin-sha256-v1` hashing.
- **Vendored Assets (`vendor/`):** Offline third-party assets MUST include `vendor/THIRD_PARTY_NOTICES.json` (`name`, `version`, GPL-3.0-compatible `spdxLicense`, `licenseFile`, `https://` `sourceUrl`, lowercase SHA-256 digests). Files under `vendor/` are hashed, packed, and bounded by `MAX_PLUGIN_ASSET_BYTES` (`4 MiB`) and `MAX_ARCHIVE_ENTRIES` (`512`).
- **Relative Path Validation (`normalize_plugin_relative_path`):** Every manifest or asset path MUST be `1..=256` UTF-8 bytes with zero leading/trailing whitespace, leading `/`/`./`/`\`, trailing `/`/`\`, `\`/`:`/`//`, `.`/`..`/hidden segments, NUL, C0/DEL/C1 controls, or BiDi scalars (`InvalidRelativePath`). Declared runtime paths MUST NOT start with `PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS`.
- **Symlink & Case-Collision Rejection (`package/directory.rs`):** Directory readers MUST reject symlinked package roots and symlink/escaping targets via `symlink_metadata`/`O_NOFOLLOW`/Windows reparse checks (`InvalidRelativePath`), and reject ASCII case-colliding paths (`InvalidArchive`) for Linux/Windows parity.

### 3.2 `.nomp` ZIP Container Subset and Security Bounds (`STRAT-PLUGIN-008`)

- **Regular File & Codec Subset:** Reject symlinks/directories/special files, encrypted entries, split/multi-disk archives, ZIP64 sentinels (`0xFFFF`/`0xFFFF_FFFF`), and codecs outside `Stored` (`0`) and `Deflate` (`8`) (`InvalidArchive`).
- **Central Directory Integrity:** Every entry MUST be UTF-8, obey `STRAT-PLUGIN-007`, reject POSIX symlinks (`S_IFLNK` `0xA000`), reject duplicate paths after ASCII lowercase folding, have zero sizes on directory entries, and contain root `plugin.nom` (`InvalidArchive`).
- **Pre-Allocation & ZIP-Bomb Caps:**
  - `MAX_ARCHIVE_FILE_BYTES`: `33_554_432` (`32 MiB`, `ArchiveTooLarge`), verified pre-read.
  - `MAX_ARCHIVE_ENTRIES`: `512` (`InvalidArchive`), verified pre-alloc.
  - `MAX_ARCHIVE_UNCOMPRESSED_BYTES`: `67_108_864` (`64 MiB`, `InvalidArchive`) cumulative cap.
  - Streaming reads MUST bound decompression with `Read::take(max_bytes + 1)`, verify local-vs-central header parity, and verify exact uncompressed byte length and IEEE CRC-32 (`AssetTooLarge` or `InvalidArchive`).

### 3.3 Discovery, `SemVer 2.0.0` Precedence, and Origin Isolation (`STRAT-PLUGIN-009`)

1. **Direct Child Classification:** Scan direct children in ascending path order: skip symlinks; directories containing regular non-symlink `plugin.nom` load as `Directory`; regular `*.nomp` files load as `Archive`; ignore others. Missing plugin directories yield zero plugins.
2. **Declared Ruleset & Seed Verification:** Every declared `ruleset_file.path` and Core `vault_seed.source` MUST exist as a regular contained file within `MAX_RULESET_FILE_BYTES` / `MAX_SEED_FILE_BYTES` (`256 KiB`) and valid UTF-8 (`RulesetFileNotFound`/`TooLarge`/`InvalidUtf8`, `SeedFileNotFound`/`TooLarge`/`InvalidUtf8`).
3. **Exclusion Patterns (`STRATOMICON_DISABLE_APP_PLUGINS`):** Core loading supports exact IDs, trailing-`*` prefixes, and `@required` (`EXCLUDE_REQUIRED_CORE_PLUGINS`) before duplicate and whitelist checks, allowing skeleton App Shell mode without mandatory Core plugins while keeping optional Core and External plugins active.
4. **Version & Format Precedence:** Within a directory, highest `SemVer 2.0.0` (Sec 11 rules; build metadata ignored) wins; on equal version, `Directory` overrides `.nomp`. During resilient external discovery, non-security-violating packages strictly older than a loaded winner are ignored at `Debug` (`plugins.external.version_ignored`); standalone broken, corrupt, hijack, newer-broken, or tied candidates are skipped without blocking siblings, logged at `Error` (`plugins.external.candidate_failed`), and surfaced in `RuntimeStatus::external_plugin_errors`. Strict loaders reject winning ties with `DuplicatePluginId`.
5. **Strict Origin Isolation:** External candidates declaring `origin core` or Core-only features (`required true`, `placement bottom`, `vault_seed`, `global_read_domains`, `global_write_domains`, `log:read`, `log:manage`, `sync:manage`) MUST fail `OriginMismatch`, and MUST NEVER override any Core plugin ID (`DuplicatePluginId`). Core candidates declaring `origin external` fail `OriginMismatch` (whitelist-verified Core loads check whitelist/SHA-256 first so dropped external files record `core_plugin_not_whitelisted` without aborting verified Core siblings).
6. **Desktop Dev Checkouts (`--dev-plugin`, `MAX_DEV_PLUGIN_DIRS = 4`):** Desktop builds (disabled on Android) MAY configure up to `MAX_DEV_PLUGIN_DIRS` (`4`) non-symlink checkout directories (`CoreApi::configure_dev_plugin_dirs`), failing closed on invalid/duplicate/`> 4` roots. Dev roots filter to canonical runtime files (`PackOptions { canonical_runtime_only: true }`), require `origin external`, never override Core IDs, override matching vault external plugins, activate even while `allow_external` is `false` or vault is closed, persist across vault switches in-session, and set `devMode: true`.

### 3.4 Canonical SHA-256 Digest and Core Plugin Whitelist (`STRAT-PLUGIN-010`)

- **Digest Format (`stratomicon-library` `sha256`):** Domain prefix `stratomicon-plugin-sha256-v1\n`, followed by every non-hidden regular runtime file (excluding `PLUGIN_PACKAGE_EXCLUDED_TOP_DIRS`, symlinks, `*.nomp`) sorted in ascending ASCII byte order by normalized forward-slash relative path, framed as `<relative_path_utf8>\0` + `u64_be(byte_length)` + `<raw_file_bytes>`. Directories and `.nomp` archives packed by `scripts/pack-plugin.sh` MUST yield identical 64-char lowercase hex digests.
- **Compile-Time Core Whitelist (`stratomicon-app`):** `crates/stratomicon-app/build.rs` hashes the static Core allowlist (`app-docs`, `app-gallery`, `app-graph`, `app-log`, `app-media`, `app-pdf`, `app-screenshot`, `app-sync`, `app-table`) into `core_plugins/whitelist.rs` and embeds runtime files into `core_plugins/bundle.rs`.
- **Fail-Closed Verification:** `CoreApi::configure_core_plugins_dir_verified` checks digests via `constant_time_eq_bytes`, rejecting unknown IDs (`core_plugin_not_whitelisted`) and tampered files (`core_plugin_hash_mismatch`) into `CorePluginLoadReport::rejected` (`ERROR` under `PLUGIN`) while loading intact Core siblings.

## 4. Risk Model, Trust Policy, Lifecycle, and Capabilities

### 4.1 Execution Model, Technical Isolation, Code Auditability, and Risk Levels (`STRAT-PLUGIN-011`)

Every plugin MUST be classified deterministically along four orthogonal axes (`PluginTrustProfile`) without conflating auditability with runtime isolation:

| Plugin Category | `executionModel` | `isolationLevel` | `codeAuditability` | `trustRequirement` |
| :--- | :--- | :--- | :--- | :--- |
| **Verified Core** (`origin core`) | `core_integrated` | `none` | `declarative_data`, `inspectable_script`, `opaque_binary`, or `mixed_script_and_opaque_wasm` | `built_in_trusted` |
| **Declarative-only External** (no JS UI, no `wasm`) | `declarative_only` | `data_model_only` | `declarative_data` | `minimal_data_only` (or `explicit_user_trust` if host perms declared) |
| **External WASM-only** (`wasm`, no JS UI) | `wasm_sandbox` | `wasm_sandbox` | `opaque_binary` | `explicit_wasm_opt_in` (+ host approval if declared) |
| **External JS UI** (`ui`/`ui_slot`/`entity_handler`/`block_handler`, +/- `wasm`) | `isolated_iframe_context` | `iframe_sandbox` | `inspectable_script` or `mixed_script_and_opaque_wasm` | `explicit_user_trust` (+ hash-pinned WASM opt-in if `wasm`) |

External JS UI plugins MUST always report `isolated_iframe_context` / `iframe_sandbox` even when also declaring `wasm`. UI disclosures MUST note that trusted external plugins can still misuse granted permissions or render deceptive UI inside their own panel.

Automatic `RiskLevel` classification:

| `RiskLevel` | `risk_category` | `risk_label` | Condition |
| :--- | :--- | :--- | :--- |
| `Low` | `declarative_only` | `Low` | No `wasm`, no JS UI (`ui`/`ui_slot`/`entity_handler`/`block_handler`/`link_handler`), zero host-privileged perms (`clipboard:*`, `secrets:*`, `system_fs:*`, `system_devices:*`, `os:launch`). |
| `Medium` | `inspectable_script` | `Medium` | Core plugin with JS UI, no `wasm`, zero host-privileged perms. |
| `Medium` | `isolated_ui_context` | `Medium (Sandboxed UI)` | External plugin with JS UI, no `wasm`, zero host-privileged perms. |
| `High` | `isolated_ui_and_opaque_wasm` | `High (Sandboxed UI + WASM)` | External plugin with JS UI + `wasm`, zero host-privileged perms. |
| `High` | `opaque_wasm` | `High (WASM)` | `wasm` without host-privileged perms (Core or WASM-only External). |
| `High` | `host_access` | `High (Host access)` | Host-privileged perms without `wasm`. |
| `High` | `opaque_wasm_and_host_access` | `High (WASM + host)` | Both `wasm` and host-privileged perms. |

`wasm.mode` semantics:
- `optional` (`WasmMode::Optional`): Degrades to `ActiveWithoutWasm` when global WASM is off, `.wasm` missing, or `wasm:execute` omitted.
- `required` (`WasmMode::Required`): Auto-disables (`DisabledByWasm` or `PendingWasmApproval`) when WASM cannot run; forbidden with `required true` (`ManifestInvalidValue`).
- No `wasm` block reports `WasmMode::None` (`"none"`).

### 4.2 Trust Policy, Hash-Pinned External WASM Approval, and Lifecycle Status (`STRAT-PLUGIN-012`)

Trust state persists strictly in local JSON buckets (`device` / `vault_local` `settings.json`, host-only `global:plugins`, never `vault_shared`). In embedded desktop server mode (`ServerHostMode::Embedded`), HTTP policy mutations MUST reject with `409` `plugin_policy_locked_by_app` (logging `server.plugin_policy.locked_by_app` at `WARN`).

1. **Global WASM Kill-Switch (`global:plugins.wasm_enabled`, `device` only, default `true`):** Controls WASM across all plugins.
2. **External Opt-In (`global:plugins.allow_external`, `device`/`vault_local`, default `false`):** External vault plugins stay `DisabledByExternalPolicy` until enabled via `role="alertdialog"` security confirmation distinguishing declarative, sandboxed-iframe JS, and WASM risks. Re-enabling a disabled external JS UI plugin in Settings also requires explicit confirmation.
3. **Per-Plugin Enablement (`policies.<id>.enabled`, default `true`):** Non-required Core and External plugins toggle cleanly (`Disabled`, `HTTP 403` on assets). Mandatory Core (`required true`) MUST reject disablement with `RequiredPluginCannotBeDisabled`.
4. **Hash-Pinned External WASM Approval (`wasm_approved`, `wasm_sha256`, `wasm_approved_at`):** External-only (`OriginMismatch` on Core). Pins full canonical `package_sha256` via constant-time comparison; any runtime file edit reverts effective approval to `false` (`PendingWasmApproval`). Exposed explicitly as `wasmApproved` on `PluginDescriptor`.
5. **Host-Permission Governance (`approved_permissions`, `permissions_sha256`, `permissions_approved_at`):**
   - Applies to `clipboard:*`, `secrets:*`, `system_fs:*`, `system_devices:*`, `os:launch`.
   - **Verified Core:** Permanently holds manifest-declared host permissions (read-only in Settings; `set_plugin_host_permissions` rejects Core with `OriginMismatch`).
   - **External:** Never activates host permissions silently; requires explicit hash-pinned approval (`package_sha256` change revokes all approvals). `system_fs:write` implies `system_fs:read` (when declared); `system_devices:manage` implies `system_devices:read` (when declared); `secrets:write` and `secrets:read` NEVER imply each other. Approval changes reload UI live and cancel revoked desktop watchers.
6. **Deterministic Lifecycle Evaluation Order (`PluginTrustPolicy::evaluate_lifecycle`):**
   1. `!required` and disabled -> `active = false`, `Disabled`.
   2. `External` and `!allow_external` -> `active = false`, `DisabledByExternalPolicy`.
   3. `wasm_access`: `None` -> `Active`; `Optional` -> `Active` / `PendingWasmApproval` / `ActiveWithoutWasm` (base `active = true`); `Required` -> `Active` (`active = true`) / `PendingWasmApproval` / `DisabledByWasm` (`active = false`).
   4. **Dependency Fixed-Point (`requires`):** Iteratively deactivate any base-active plugin whose `requires` includes a missing or inactive `<plugin_id>` until convergence (breaking mutual cycles by deactivating all participants). Deactivated dependents report `active = false`, `DisabledByDependency`, and `missingDependencies` while preserving persisted `enabled`.
7. **Resilient External & Atomic Dev Reload (`CoreApi::reload_external_plugins`):** Exposed on Tauri IPC and HTTP `POST /api/plugins/reload` (excluded from MCP). Stages vault external plugins resiliently and `--dev-plugin` checkouts atomically before mutating registry; fatal errors log `plugins.external.reload_failed` at `Error` and preserve prior state. Success evicts stale WASM cache entries, recompiles `CompiledRegistry`, reconciles desktop watchers, and emits `CoreEvent::PluginsChanged`. Desktop `--dev-plugin` runs a `300 ms`-debounced `notify` watcher skipping `.git/`/hidden/dev trees without locking `CoreApi` inside OS callbacks.
8. **In-Memory Dev Session Trust (`--dev-trust-host-permissions`):** Approvals for `dev_mode == true` plugins NEVER persist to or inherit from `settings.json`; they live strictly in memory keyed by `(plugin_id, canonical_root)`, survive live `package_sha256` edits during the session, report `devTrustActive: true`, and reset on process exit.

### 4.3 Capability Permissions and Defense-in-Depth Enforcement (`STRAT-PLUGIN-013`)

Every permission MUST be enforced in Rust (`stratomicon-plugin` / `CoreApi`) and mirrored by frontend capability proxies (`sandbox.js`, `iframe_host.js`, `iframe_rpc*.js`, `plugins.js`) with live descriptor re-verification (`getLivePluginDescriptor` / `resolveLivePlugin`) on every invocation:

| Permission | Origin Scope | Backend Gate | Frontend Sandbox Gate | Capability |
| :--- | :--- | :--- | :--- | :--- |
| `settings:read` | Core / Ext | `plugin_settings_get`, WASM `"settings"` | `context.settings.{get,getAll,watch}` | Own `plugin:<id>` + public `global`/`editor` + Core `global_read_domains` (`STRAT-CONFIG-010`, zero cross-plugin). |
| `settings:write` | Core / Ext | `plugin_settings_{set,set_batch,remove}`, WASM `"settingsMutations"` | `context.settings.{set,setBatch,remove}` | Own `plugin:<id>` across all 3 buckets within quotas + Core `global_write_domains` (zero cross-plugin). |
| `file:read` | Core / Ext | `plugin_read_vault_file_base64`, `plugin_resolve_vault_file_handle`, WASM file slice imports | `openVaultFile`, list/read entities/files/tags/history, URL resolvers | Read vault `.nom` entities, files, tags, history, thumbnails, previews. |
| `file:write` | Core / Ext *(import Core Tauri only)* | `plugin_*` file/folder/tag CRUD, `MutationCoordinator` | `context.files.*`, entity/folder/tag mutations | Mutate vault files/folders (`MAX_VAULT_BINARY_BYTES`, forbids `.nom` on binary create). |
| `clipboard:read` | Core built-in / Ext approved | Effective host perm + OS clipboard snapshot | `shell.clipboard.{read,resolvePasteMenu,executeAction}`, `registerClipboardTarget` | Read active internal/OS `ClipboardPayload` and run paste actions. |
| `clipboard:write` | Core built-in / Ext approved | Effective host perm + OS clipboard write | `shell.copyText`, `shell.clipboard.{copy,cut,clear}` | Write typed items or UTF-8 text (External requires `requireExternalLaunchActivation`). |
| `secrets:read` | Core built-in / Ext approved (Tauri IPC only) | `plugin_{get,has}_secret`, `plugin_secret_storage_status` | `context.secrets.{get,has,getStorageStatus}` | Read/check own plugin secrets (never implied by `secrets:write`). |
| `secrets:write` | Core built-in / Ext approved (Tauri IPC only) | `plugin_{set,delete}_secret`, `plugin_secret_storage_status` | `context.secrets.{set,delete,getStorageStatus}` | Write/delete own plugin secrets (never implied by `secrets:read`). |
| `system_fs:read` | Core built-in / Ext approved (Desktop Tauri IPC) | `require_plugin_host_permission` + read/watch/job cmds | `context.systemFs` read/watch/`cancelJob`/`onJobProgress` | Places, disk space, list, stat, measure, search, recents, owner-isolated watches (`core:fs:changed`). |
| `system_fs:write` | Core built-in / Ext approved (implies `read`) | `require_plugin_host_permission` + write/archive/chmod cmds | `context.systemFs` write/archive/extract/chmod | Create files/dirs/symlinks, rename, copy, move, delete, compress, extract, permissions. |
| `system_fs:trash` | Core built-in / Ext approved | `require_plugin_host_permission` + trash cmds | `context.systemFs.{trashEntries,listTrash,restoreTrashEntries,emptyTrash}` | Move to/list/restore/empty OS Trash. |
| `system_devices:read` | Core built-in / Ext approved | `require_plugin_host_permission` + device read/watch | `context.systemFs.{listDevices,watchDevices,unwatchDevices}` | Removable device inventory and owner-isolated hotplug (`core:devices:changed`). |
| `system_devices:manage` | Core built-in / Ext approved (implies `read`) | `require_plugin_host_permission` + mount/unmount/eject | `context.systemFs.{mountDevice,unmountDevice,ejectDevice}` | Mount/unmount/eject removable media (rejects protected/fixed drives; busy -> `system_fs_device_busy`). |
| `os:launch` | Core built-in / Ext approved | `require_plugin_host_permission` + launch cmds | `context.systemFs.{listOpenWithApps,openWithApp,setDefaultApp,openTerminal}` | Enumerate apps, open with app, set Linux default, launch terminal. |
| `sync:rules` | Core / Ext | `sync_rules_for`, `plugin_get_sync_rules_for`, `invoke_sync_hook` | `pluginGetSyncRulesFor` | Contribute/query sync rules and run sync hooks. |
| `sync:manage` | **Core-only** (`OriginMismatch`) | WebDAV sync config, probe, trigger, conflicts | `app-sync` transport methods | Manage WebDAV sync and multi-device conflicts. |
| `wasm:execute` | Core / Ext approved | `invoke_command`, `invoke_sync_hook`, `inspect_wasm_plugin_info` | `invokePluginCommand` (own `pluginId` pinned) | Execute declared WASM commands and hooks. |
| `log:read` / `log:manage` | **Core-only** (`OriginMismatch`) | `plugin_get_logs` / `plugin_clear_logs` | `app-log` transport methods | Read/clear unified diagnostic logs and bridge diagnostics. |
| `network:external` | Core / Ext | Reserved manifest token | *(none)* | Declared external-network intent marker (iframes enforce `connect-src 'none'`). |
| *(none)* | Core / Ext | `plugin_log_event` (`128/s`), `plugin_system_fs_get_capabilities` | `context.log.*`, `context.systemFs.getCapabilities` | Emit `PLUGIN:<id>` logs and inspect desktop capabilities. |

#### Desktop `system_fs` Security, Progress Streaming, and Anti-DoS Bounds
- **Transport exclusion:** `stratomicon-server` HTTP and MCP MUST NOT expose `system_fs:*`, `system_devices:*`, `os:launch`, or `secrets:*` (`system_fs_unavailable` on Android, all-false capabilities on HTTP). MCP is also excluded from plugin enablement, external opt-in, WASM/host approvals, and file/link-handling overrides ([Server & MCP](strat-server-mcp-spec.md)).
- **Interactive & activation gates (`iframe_rpc_system_fs.js`):** Non-Core `openWithApp`, `openTerminal`, `setDefaultApp`, `mountDevice`, `unmountDevice`, and `ejectDevice` enforce `requireExternalLaunchActivation` (per-frame `isAuthorizedInteractive` + active `navigator.userActivation.isActive`). All 14 mutating `system_fs:write`/`system_fs:trash` RPCs require per-frame `isAuthorizedInteractive()`.
- **Watcher lifecycle & ownership:** `cancel_job` enforces job ownership; `core:fs:changed` and `core:devices:changed` isolate by `ownerPluginId` (stripped before delivery) and revoke all owned watchers on `VaultClosed`, plugin disablement, external disablement, or permission revocation.
- **Opt-in job progress (`stratomicon://system-fs-job-progress`):** Cancelable ops (`copyEntries`, `moveEntries`, `deletePermanently`, `compressEntries`, `searchDirectory`, `extractArchive`, `measureDirectorySize`, `setPermissions`) stream progress off-lock only when given non-empty `options.jobId`: `50 ms` intermediate throttle, immediate phase transitions (`scanning` -> `running` -> `completed` | `cancelled` | `failed`), no symlink pre-scans, indeterminate fallback beyond `MAX_TREE_OPERATIONS`, `currentPath` sanitized and clamped to `MAX_PROGRESS_PATH_BYTES = 1_024`, delivered strictly to active owning plugins with approved `system_fs:*` (`pluginId` stripped).

| Desktop `system_fs` Bound | Limit | Desktop `system_fs` Bound | Limit |
| :--- | :--- | :--- | :--- |
| `MAX_SYSTEM_PATH_BYTES` | `4_096` | `MAX_MEASURE_HARDLINK_TRACK` | `65_536` |
| `MAX_ACTIVE_WATCHES` / `MAX_ACTIVE_DEVICE_WATCHES` | `64` / `64` | `MAX_TREE_OPERATIONS` | `100_000` |
| `MAX_CONCURRENT_JOBS` | `64` | `MAX_TRASH_ENTRIES` | `2_000` |
| `MAX_DIR_ENTRIES` / `MAX_BATCH_PATHS` | `10_000` / `10_000` | `MAX_OPEN_WITH_APPS` | `32` |
| `MAX_SEARCH_RESULTS` | `2_000` | `MAX_ARCHIVE_ENTRIES` / `MAX_ARCHIVE_DEPTH` | `20_000` / `64` |
| `MAX_MEASURE_DIRS` / `MAX_MEASURE_ENTRIES` | `50_000` / `250_000` | `MAX_ARCHIVE_INPUT_BYTES` / `MAX_ARCHIVE_EXTRACT_BYTES` | `512 MiB` / `512 MiB` |
| `MAX_PROGRESS_PATH_BYTES` | `1_024` | `MAX_VAULT_BINARY_BYTES` (vault binary writes) | Host binary cap |

## 5. Ecosystem Integration: Rulesets, Configuration, UI, Routing, Sync, and WASM

### 5.1 `STRAT-RULESET 0.5.0` Delivery and Active-Plugin-Only Recompilation (`STRAT-PLUGIN-014`)

1. **Packaging & Reading:** Plugins declare `0..=16` (`MAX_MANIFEST_RULESETS`) `.nom` files via `ruleset_file`, read directly from Directory/`.nomp` within `MAX_RULESET_FILE_BYTES` (`256 KiB`) and valid UTF-8.
2. **Verified Namespace Binding:** Mandatory Core (`origin core`, `required true`) compiles as `(RulesetOrigin::Core, "core")`; optional Core (`required false`) AND External plugins compile identically as `(RulesetOrigin::External, plugin.id)` enforcing `<plugin_id>::<noun>` parity.
3. **Active-Only Recompilation:** `CoreApi` recompiles `CompiledRegistry` strictly from `active == true` plugins on Core config, vault open/close, external reload, or trust/policy changes.
4. **Failure Resilience:** Broken or namespace-mismatched external rulesets log an `ERROR` under `PLUGIN` and fall back cleanly to active Core rulesets alone without publishing a partial broken registry (`STRAT-RULESET-011`). Disabling a plugin removes its rulesets immediately; existing `.nom` files degrade losslessly (`NOM-EXT-001`).

### 5.2 `STRAT-CONFIG` Unified Settings Ownership and `config_section` Declarations (`STRAT-PLUGIN-015`)

1. **Own Space (`plugin:<plugin_id>`):** Every active plugin owns `plugin:<plugin_id>` across `device`, `vault_local`, and `vault_shared` with strictly zero cross-plugin read/write access (`ConfigScopeForbidden`).
2. **Global Store ACLs (`global:<domain>`):** All plugins with `settings:read` may read `global` and `editor`; Core plugins may additionally declare `global_read_domains` and `global_write_domains` (never mutating `plugins`/`vaults`).
3. **Optional `config_section` Metadata:** Up to `8` declarations bind `storage_bucket` (`device` default) and optional zero-JS `auto_form true` Host Settings tabs without restricting per-key bucket choice via `context.settings`.
4. **Quotas, Live Guards, & Epoch:** External quotas cap at `MAX_EXTERNAL_SYNCED_PLUGIN_BYTES` (`16 KiB` `vault_shared`) and `MAX_EXTERNAL_LOCAL_PLUGIN_BYTES` (`64 KiB` local JSON). Live descriptor guards (`getLivePluginDescriptor`) re-check active status and permissions on every `settings.*` call; vault writes enforce `expected_vault_epoch` (`StaleVaultEpoch`).
5. **Reactive Watching (`context.settings.watch`):** Available identically in Core, handlers, and External iframes; enforces `settings:read` and readable ACLs, subscribes to `core:settings:changed` + `core:resync`, microtask-coalesces bursts, drops stale generations/`vaultEpoch`, delivers frozen maps + `{ bucket, keys, reason, scope, vaultEpoch }`, and auto-disposes on `signal`/unmount.

### 5.3 App Shell UI, Asset Delivery, and Four-Stage File Routing (`STRAT-PLUGIN-016`)

1. **Asset Delivery Containment, MIME Downgrade, CORS, and Conditional Caching:**
   - Tauri `stratomicon-plugin://plugins/<plugin_id>/<asset_path>` and HTTP `GET /api/plugins/<plugin_id>/assets/<asset_path>` validate `<plugin_id>` and `<asset_path>`, reject excluded unhashed paths (`node_modules`, `target`, `tests`, `wasm`, `*.nomp`), return `403` (`plugin_disabled`) for inactive plugins, `404` for missing assets, and `413` above `MAX_PLUGIN_ASSET_BYTES` (`4 MiB`).
   - Metadata resolves before body reads so `If-None-Match` (`ETag`, RFC 9110 weak comparison) returns `304 Not Modified` with zero body I/O, and single-range `Range: bytes=...` returns `206`/`416` with `Accept-Ranges: bytes`.
   - Untrusted raw routes (`/vault/*`, `/system-file/*`, `/api/files/raw/*`) MUST downgrade JS MIME types (`.js`/`.mjs`) to `text/plain; charset=utf-8` + `X-Content-Type-Options: nosniff` (preserving `text/javascript` strictly on `/plugins/*` and `--frontend-dir`).
   - Tauri `stratomicon-plugin://` serves `OPTIONS` preflights (`204`, `GET, HEAD, OPTIONS`, `Range, If-None-Match`) and grants CORS strictly to Tauri WebView origins (`tauri://localhost`, `http(s)://tauri.localhost`) and plugin self-origins (`stratomicon-plugin://localhost`, `http(s)://stratomicon-plugin.localhost`), rejecting `"null"`, `"*"`, external origins, and loopback HTTP ports. `tauri.conf.json` CSP permits the three plugin-protocol origins symmetrically.
   - On Linux WebKitGTK (whose GStreamer media pipeline rejects custom URI schemes), `stratomicon-app` lazily starts a loopback-only `127.0.0.1:0` media streamer (`get_media_stream_origin`, `http://127.0.0.1:<port>/media/<44-char-session>/(system-file/<token>|vault/<path>)`) restricted to `GET`/`HEAD`, exact `Host`, `video/*`/`audio/*` MIME types, constant-time session verification, vault/grant re-verification, and `O(1)` `64 KiB` streaming chunks; runtime CSP appends `http://127.0.0.1:*` strictly to `media-src` on Linux only.
2. **Tile Shell Slots & Multi-Window Primitives:** `ui_slot` covers `window`, `top_bar`, `ribbon_action`, and `settings` with optional per-slot `entry`/`styles`, `window_mode`, `placement`, `capabilities`, and `min_width`/`min_height` ([UI Framework](strat-ui-framework-spec.md)). Multi-window plugins use `shell.mountWindowSlot(slotId, handlers)` and `windowShell.registerStateProvider(provider)` for zero-boilerplate lifecycle and per-window state persistence.
3. **Four-Stage Non-`.nom` File Routing & Grant Revocation:**
   1. Native `.nom` files ALWAYS resolve to `FileDispatchResult::NativeNom`.
   2. Local `device` `global:file-handling` overrides (`external`, `none`, or active `plugin:<id>`) win over automatic routing.
   3. Automatic active resolution (`PluginRegistry::resolve_file_handler`) orders by: (a) highest `priority`, (b) `Core` over `External`, (c) lexicographically smallest `<plugin_id>`. A winning `file_handler.window_slot` routes `shell.openVaultFile` directly to `<plugin_id>:<slot_id>` (reusing `findWindowForVaultFile` unless `newWindow: true`); omitting `window_slot` routes to `vault_file_host`; `external_open` launches OS directly without focusing `vault_file_host`.
   4. Unmatched files fall back to UTF-8 `RawText` (`<= MAX_RAW_TEXT_FILE_BYTES = 2_097_152` / `2 MiB`) or `BinaryUnsupported`.
   5. **Deterministic `/system-file/<token>` Grant Revocation & Media URL Pool Validation:** Desktop `shell.openSystemFile` grants (`frontend/shell/file_routing.js`) MUST revoke prior/unused tokens (`revokeSystemFileGrant`) on sibling navigation (`step_system_file_grant_sibling`), target switches, error fallbacks, window close, or plugin teardown. `context.files.createMediaUrlPool` (`PluginMediaUrlSource`) supports optional `maxBase64Bytes` (enforcing both pre-decode character ceiling and decoded byte length) and `validateDecodedBytes(bytes, payloadMime)` magic-byte verification to block active HTML/XHTML/XML/JS and unverified SVG blobs (downgrading active MIME types to `application/octet-stream` when no validator is provided). Core `app-gallery` Settings links directly to `Settings -> Vault & storage` (`vault_storage`) for vault exclusions, image tag storage, thumbnails, and disposable cache controls.
4. **Registrable External Link Routing (`link_handler` & `shell.openExternalLink`):**
   - `CoreApi::list_link_handlers` / `set_link_handler` manage `link-handling` overrides (`external`, `none`, `plugin:<id>`).
   - `shell.openExternalLink(kind, target, options)` stops on `"none"`, dispatches `"plugin:<id>"` to matching `link_handler.window_slot` (`onOpenLink` or host-only `shell:open-link`), or launches validated `http(s)://` URLs / reveal-only local paths via OS.
   - Non-Core calls over `plugin-bridge/1` (`shell.openExternalLink`, `nom.openExternalLink`) enforce `requireExternalLaunchActivation`; OS `"external"` launches without approved `os:launch` MUST show a host confirm dialog naming plugin + exact target (failing closed if unavailable).

### 5.4 Declarative Sync Rules and Programmatic Sync Hooks (`STRAT-PLUGIN-017`)

1. **Rule Resolution (`PluginRegistry::sync_rules_for`):** `.nom` always uses core text defaults (`TextLineMerge`, `MemoryFirst`, `KeepBoth`, `Prompt`). Non-`.nom` files use the winning active file-handler's `sync` block when it holds `sync:rules`, else core binary defaults (`BinaryAtomic`, `DiskFirst`, `KeepBoth`, `Reload`). `CoreApi::plugin_get_sync_rules_for` requires `sync:rules`.
2. **Hook Delegation (`invoke_sync_hook`):** When rules specify `delegate_plugin` or `plugin_decide`, `invoke_sync_hook` requires active plugin, `sync:rules`, `wasm:execute`, declared membership in `wasm.hooks`, and executable WASM policy.
3. **Typed Decision & Fallback:** Guests return `SyncDecision` (`AcceptLocal`, `AcceptRemote`, `KeepBoth`, `MergedContent(Vec<u8>)`, `DeferToUser { reason }`); errors/traps/disabled WASM fall back deterministically to `DeferToUser` or `KeepBoth`.

### 5.5 Sandboxed WASM Runtime and Host-Guest ABI v2 (`STRAT-PLUGIN-018`)

Pure-Rust `WasmiEngine` (`wasm-runtime` feature, portable across Windows/Linux/Android, zero arbitrary FS/net/process imports):

| `WasmSandboxLimits` / Runtime Constant | Default Limit |
| :--- | :--- |
| `max_module_bytes` / `max_input_bytes` / `max_output_bytes` | `8_388_608` (`8 MiB`) / `8_388_608` (`8 MiB`) / `1_048_576` (`1 MiB`) |
| `max_memory_bytes` / `max_fuel` | `16_777_216` (`16 MiB`) / `5_000_000` instructions |
| `max_file_read_bytes` / `MAX_WASM_FILE_SLICE_BYTES` | `33_554_432` (`32 MiB`) / `65_536` (`64 KiB`) |
| `MAX_GUEST_ERROR_BYTES` | `512` bytes (control/BiDi sanitized, UTF-8 boundary) |
| `DEFAULT_MAX_CACHED_WASM_MODULES` (LRU cache) | `32` desktop / `8` Android, keyed by `(plugin_id, package_sha256, rel_path)` |
| `WASM_ABI_VERSION` | `2` (ABI v1 rejected with `WasmExecutionFailed`) |

- **Single-Flight Cold Compilation, Zero-Copy Output, & Cache Eviction:** `WasmiEngine` coordinates cold cache misses per `WasmModuleCacheKey` using single-flight locking (`Mutex` + `Condvar` with strict deadlock-free `in_flight -> module_cache` lock ordering) so concurrent callers compile each binary once. Guest output decoding (`read_packed_guest_output_slice`) borrows the packed response slice directly from guest linear memory into `serde_json::from_slice` with zero intermediate heap copy. Disablement, reload, policy revocation, or `CoreApi::trim_memory` evicts affected/all cached modules immediately.
- **Host Imports (`"stratomicon_host"`):**
  - `file_size() -> i64`: Bound file size (`>= 0`) or `-1` if none.
  - `read_file_slice(offset: i64, dst_ptr: i32, len: i32) -> i32`: Reads up to `min(len, MAX_WASM_FILE_SLICE_BYTES)` into guest linear memory; returns bytes read (`>= 0`), `0` at EOF/`len == 0`, `-1` (`HOST_ERR_NO_FILE`), `-2` (`HOST_ERR_INVALID_ARGS`), or `-3` (`HOST_ERR_IO_OR_LIMIT`).
- **Guest Exports:** `memory`, `stratomicon_alloc(len) -> ptr`, optional `stratomicon_dealloc(ptr, len)`, `stratomicon_plugin_info() -> (ptr<<32)|len` (`abiVersion == 2`), `stratomicon_invoke(ptr, len) -> (ptr<<32)|len`, optional `stratomicon_sync_hook(ptr, len) -> (ptr<<32)|len`.
- **Off-Lock Mediation (`prepare_plugin_command` / `commit_plugin_command`):** `CoreBridge` runs WASM off the `CoreApi` lock:
  - `file:read`: Binds contained non-symlink `WasmFileInput::File(PathBuf)` (`OpenedScopedFile::open`); legacy `"fileBytesBase64"` removed.
  - `settings:read`: Injects read-only `"settings"` `{ own: { effective, buckets }, global }` under `STRAT-CONFIG-010`.
  - `settings:write`: Validates and applies `"settingsMutations"` (`<= 64` entries) to own `plugin:<id>` during `commit_plugin_command` after verifying unchanged `vault_epoch`, constant-time `package_sha256`, and active `wasm:execute`.
  - `cache:read`: When input passes bounded `"cacheKeys"` (`<= 16` validated keys, deduplicated) and optional `"cacheScope"` (`"persistent"` default or `"temp"`), host prefetches own partition entries off-lock into `"cache"` after header-size verification up to `MAX_WASM_CACHE_PREFETCH_TOTAL_BYTES` (`2 MiB`) cumulative across prefetched entries (`CacheEntryTooLarge` if exceeded without mutating stored entries).
  - `cache:write`: Validates and decodes all `"cacheMutations"` (`<= 16` put/delete entries) fail-closed before committing settings or cache writes strictly to own `plugin:<id>` partition during `commit_plugin_command` after verifying unchanged `vault_epoch`, constant-time `package_sha256`, and active `wasm:execute`.
  - `"logs"` (`<= 32` entries, `<= 24` fields) sanitize under `PLUGIN:<plugin_id>`.

### 5.6 `.nom` Entity/Block Handlers and Core Vault Seeds (`STRAT-PLUGIN-019`)

1. **Deterministic Dispatch:**
   - `resolve_entity_handler(entity_directive)`: (a) highest `priority`, (b) `Core` over `External`, (c) smallest `<plugin_id>`.
   - `resolve_block_handler(entity_directive, block_directive)`: (a) explicit `applies_to` over `*`, (b) highest `priority`, (c) `Core` over `External`, (d) smallest `<plugin_id>`.
   - `resolveInactiveEntityHandler` / `resolveInactiveBlockHandler` reuse identical precedence strictly for read-only fallback notices (never mounting inactive code); disabled-plugin blocks stay read-only in Display mode and lossless in Raw `.nom` mode (`NOM-EXT-001`).
2. **Synchronous Teardown & In-Place Theme:** `nom_views.js` mounts elements with frozen `{ handler, log, nom, onEvent, pluginId, resolveAssetUrl, settings, signal, transport, ui }` (where `onEvent` is scoped to `core:*`, `index:rebuilt`, `vault:opened`) and tracks lazy modules (`lazy_runtime.js`). On disable/reload/unload, host MUST synchronously abort and dispose all mounted views (`signal.abort()` -> `disconnectedCallback()`) BEFORE invoking `disposePluginRuntime()`; background `visibilitychange` and vault close call `trimPluginMemory()`. Theme updates propagate in place via `handle.update({ ...nomContext, theme })` preserving editor focus/caret.
3. **Zero-Exfiltration Sandboxed Render Realms (4 Defense Layers):**
   - **Document CSP:** `<meta http-equiv="Content-Security-Policy">` denying `default-src`/`img-src`/`media-src`/`connect-src`/`object-src`/`frame-src`/`base-uri`/`form-action 'none'` (`script-src` `'self'` + plugin protocol; `font-src 'self'`).
   - **Upstream Tag Hardening:** Forbid `img`, `image`, `iframe`, `object`, `embed`, `audio`, `video`, `source`, `link`, `meta`, `script`, `form`, `input`, `base`.
   - **Host Linear Sanitization & ID Scoping:** Parse via inert `DOMParser` (`image/svg+xml`, bounded `text/html` fallback only for `<foreignObject>` unclosed HTML5 `<br>`/`<hr>`), enforce element allowlist, strip `on*`/external URLs/non-local `<funciri>` `url(...)`, decode CSS escapes and strip `@import`/`@font-face`/`url(...)`/`image-set(...)` to a bounded fixed point (drop `<style>` on non-convergence), and namespace internal `id`/fragment/`aria-*` refs uniquely per mount.
   - **Shadow DOM Encapsulation:** Mount sanitized SVG inside an open `ShadowRoot` so SVG `<style>`/`@keyframes` never leak into Light DOM.
4. **Core Vault Seeds (`read_active_core_vault_seeds`):** Returns `(plugin_id, source, target, raw_nom)` strictly from active Core plugins in `(plugin_id, target)` order, Layer-1-validated before empty-vault seeding.

### 5.7 Disposable Per-Vault Plugin Session State (`STRAT-PLUGIN-020`)

Active UI plugins store disposable non-synced per-vault state in `<LOCAL_APP_DATA>/vaults/<vault_id>/state/workspace.json` via `context.state` (0 extra permissions):

- **Active Gate & Isolation:** `CoreApi::plugin_{get,save,clear}_workspace_state` verifies active status (`PluginNotFound`/`PluginDisabled`); frontend pins `<plugin_id>` to verified caller.
- **Bounds:** `version >= 1`, depth `<= 16`, zero NUL bytes; `MAX_CORE_PLUGIN_STATE_BYTES` (`256 KiB`), `MAX_EXTERNAL_PLUGIN_STATE_BYTES` (`64 KiB`), `MAX_WORKSPACE_STATE_PLUGINS` (`128`), `MAX_WORKSPACE_STATE_FILE_BYTES` (`1 MiB`). Violations return `WorkspaceStateTooLarge` or `WorkspaceStateInvalidPayload`.
- **Lifecycle & Safety:** Disabling/uninstalling preserves saved slices; multi-window plugins use `windowShell.registerStateProvider`; restore failures call `resetToDefault()` and clear only the failing plugin's slice. NEVER store secrets, tokens, or unsaved buffers (`STRAT-CONFIG-013`).

### 5.8 Zero-Code Declarative `.nom` Views (`STRAT-PLUGIN-021`)

Pure declarative `view_file` definitions conform to `NOM Base 1.0.0` without JS/WASM:

- **Trust Preservation:** Keeps `DeclarativeOnly`, `RiskLevel::Low`, `DataModelOnly`, `DeclarativeData`, `MinimalDataOnly`.
- **Closed `view` Schema (`view_spec 0.1.0`, `MAX_VIEW_DEPTH = 3`, zero header attributes):**
  - Root `view` (`depth 1`): `view_spec 0.1.0`, unique `id`, `title` (`<= 128`), `view_type table | list | board`, opt `icon`, `order` (default `100`), `page_size` (`1..=200`, default `50`), `description` (`<= 512`), board-only `group_by` (req for `board`, forbidden else) and `group_order` (`1..=32`).
  - Singleton `source` (`depth 2`, req): opt `target entities | blocks` (default `entities`), `entity_type`, `block_type`, `path_prefix`, `0..=16` `filter` sub-blocks (`MAX_VIEW_FILTERS = 16`: `field`, `op` in `eq|neq|gt|gte|lt|lte|contains|in|exists|missing`, `value`/`values <= 64`, opt `block_directive`, `case_sensitive`), `0..=4` `sort` sub-blocks (`MAX_VIEW_SORTS = 4`: `by` in `field|title|modified|path|position|incoming_link_count`, `field`, opt `block_directive`, `direction asc | desc`).
  - Repeatable `column` (`depth 2`, `1..=32` unique `(block_directive, field)`): `field`, opt `block_directive` (`entities` target + non-builtin fields only), `label`, `renderer text | badge | date | link | boolean | number`, opt `sortable` (default `true`).
  - Repeatable `action` (`depth 2`, `0..=16`): Closed `kind` (`open_entity`, `create_entity`, `set_entity_field` via OCC); scripts/expressions forbidden.
- **Query Compilation & Diagnostics:** `compile_declarative_view_query` maps direct fields/`group_by` to `select_fields` and `column.block_directive` to `select_block_fields` (`<= MAX_QUERY_SELECT_BLOCK_DIRECTIVES = 16`, returned on `EntityQueryHit.block_fields`), excluding built-in metadata keys. Missing/oversized/non-UTF-8 `view_file` fails discovery (`ViewFileNotFound`/`TooLarge`/`InvalidUtf8`); schema errors or duplicate IDs record non-crashing `DeclarativeViewDiagnostic` entries while valid views remain sorted by `(order, id)`.

### 5.9 Isolated External UI `<iframe>` Sandbox and `plugin-bridge/1` RPC Protocol (`STRAT-PLUGIN-022`)

Every external JS UI plugin (windows, Top Bar, Settings, `.nom` handlers, file handlers) MUST execute inside a dedicated isolated `<iframe>` managed by `frontend/plugin-host/iframe_host.js`.

1. **Zero Main-Realm Execution & Asset Fetching:** The host MUST NEVER `import()` external scripts in the main realm or attach external `<link data-plugin-style>` to `document.head`. Effective slot assets resolve as `slot.entry ?? manifest.ui?.entry` and `slot.styles ?? manifest.ui?.styles`, fetched host-side within `MAX_PLUGIN_SANDBOX_ASSET_BYTES` (`4 MiB`), enforcing `http:`/`https:`/`stratomicon-plugin:` allowlists and rejecting URL credentials and protocol-relative URLs.
2. **Mandatory Sandbox Attributes, Restrictive CSP, & Zero-Reparent Tiling:**
   - Every external `<iframe>` MUST carry `sandbox="allow-scripts" referrerpolicy="no-referrer"` (forbidding `allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-forms`, `allow-modals`, `allow-pointer-lock`, and `iframe.srcdoc`).
   - Under Tauri, frames load immutable `/sandbox` (`GET`/`HEAD` only, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, zero CORS) emitting HTTP CSP:
     `default-src 'none'; script-src 'sha256-<static_loader_digest>' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'`
   - HTTP/browser fallback loads a host `blob:` HTML bootstrap (revoked on handshake/teardown) with equivalent `<meta>` SHA-256 CSP (zero `'unsafe-inline'` scripts, zero `'unsafe-eval'`).
   - **Slim Non-Window Bootstrap & Byte-Bounded Host Caches:** `buildSandboxFrameDocument` / `buildSandboxBootstrapScriptSource` cache separate full (`window`) and slim non-`"window"` bootstrap documents (`top_bar`, `settings`, `nom_block`, `nom_entity`, `file_handler`, `background`), omitting `WindowShell` drawer and transfer controllers from non-window iframes to cut parse time and JS heap usage. Host-side plugin asset text, rewritten module, and module graph caches (`frontend/plugin-host/iframe_assets.js`) use `ByteBoundedLruMap` bounded at `8 MiB` per cache (`MAX_PLUGIN_ASSET_TEXT_CACHE_BYTES`, `MAX_PLUGIN_MODULE_GRAPH_CACHE_BYTES`, `MAX_PLUGIN_REWRITTEN_MODULE_CACHE_BYTES`).
   - Flat zero-reparent BSP projection (`.tile-stage-windows`) hides background workspaces with `visibility: hidden; inert = true` so splits, swaps, maximize, and workspace switches NEVER reload an iframe.
3. **Authenticated `MessageChannel` Handshake & In-Frame Runtime:**
   - Host passes a fresh 128-bit CSPRNG `#nonce=<hex>` and verifies `event.source === iframe.contentWindow`, `event.origin === "null"`, `protocol === "plugin-bridge/1"`, and exact `nonce`.
   - Tauri `/sandbox` runs stage-1 `sandbox:loader-ready` -> single-use `host:bootstrap` (`baseStyles`, `bootstrapSource`); verified `sandbox:ready` triggers `host:init` transferring `MessageChannel.port2` (`entrySource`, `entryPath`, rewritten `entryModules`, `stylesSource`, `uiKitStylesSource`, `themeSnapshot: { theme, motion, tokens }`, `windowId`, metrics, sanitized handler context, descriptor snapshot) and detaches the global `message` listener.
   - Bootstrap applies `data-theme`/`data-motion`/`data-surface` + Tier 2 tokens, materializes contained `.js`/`.mjs` graphs into `blob:` URLs (`//# sourceURL=plugin://<id>/<path>`, lazy `import()` via `plugin.loadModuleGraph`, capped at `24 MiB` / `512` files, revoked on unmount), injects frozen `context.{ui,shell,cache,files,log,previews,secrets,settings,state,systemFs,thumbnails,transport,signal}` + `windowShell` (microtask-coalesced header RPCs + local drawers synced via `windowShell.syncDrawers`), and attaches `ResizeObserver` height reporting on `.nom` surfaces.
4. **`plugin-bridge/1` Enforcement, Live Authorization, & Security Bounds:**
   - **Envelope & Limits:** `rpc:request` validates `id <= 64`, allowlisted `method <= 96`, plain `params` rejecting `__proto__`/`constructor`/`prototype`, depth `<= MAX_RPC_DEPTH` (`16`), size `<= MAX_RPC_PAYLOAD_BYTES` (`1 MiB`), `MAX_RPC_REQUESTS_PER_SECOND = 120`, `MAX_INFLIGHT_RPC_REQUESTS = 32`, `DEFAULT_RPC_TIMEOUT_MS = 15_000`, `vault_epoch` (`stale_vault_epoch`), and disposal (`plugin_unloaded`). Reverse-RPC and control messages enforce `inspectUntrustedPayloadBounds` and `MAX_SANDBOX_FOCUS_PER_SECOND = 20` / `1_000 ms` on `sandbox:focus` and `sandbox:shortcut`, logging metadata-only `plugin_sandbox.security_denied` without retaining untrusted payloads.
   - **Per-Frame `isAuthorizedInteractive` (`iframe_slots.js`):** Checks frame liveness (`!disposed`, `!handle.isDisposed()`), DOM visibility (attached, `!hidden`, no hidden/inert ancestor), Settings exclusivity (`surface === "settings"` requires no overlay modal + active own Settings tab), `!isModalOpen()` for other surfaces, exact `boundWindowId`/`frameId`/visible non-inert `.tile-window` + `focusedWindowId === boundWindowId` for `surface === "window"`, and `activeElement === iframeElement` for `surface === "top_bar"`.
   - **Fail-Closed `requireExternalLaunchActivation` (`iframe_rpc_methods.js`):** Non-Core `shell.openSystemFile`, `shell.openExternalLink`, `nom.openExternalLink`, `file.openExternally`, `open_file_externally`, `transport.openFileExternally`, `copyText`, clipboard reads/writes, and `systemFs` launch/mount ops MUST require BOTH per-frame `isAuthorizedInteractive()` AND active `navigator.userActivation.isActive`.
   - **Live Descriptor URL & Settings Guards:** `resolveLivePlugin()` / `getLivePluginDescriptor()` (`sandbox.js`, `iframe_rpc*.js`) MUST re-verify active status and permissions on every asset/vault/thumbnail URL helper, `settings.*`, `transport.*`, and `systemFs.*` call, failing closed immediately with `plugin_disabled` or `permission_denied`.
   - **Read-Only `.nom` Guard (`nom_views.js`):** While `currentNomContext.readOnly === true`, `nom.mutateBlock` and `nom.mutateFile` MUST reject with `permission_denied`, and input/commit/cancel/dirty callbacks return `false`.
   - **Reserved Shell Event Blocking:** `shell.emit` MUST reject with `permission_denied` all `RESERVED_SHELL_EVENT_PREFIXES` (`clipboard:`, `core:`, `logging:`, `memory:`, `nom:`, `session-state:`, `shell:`, `slot:`, `system-fs:`, `vault:`, `window:`), `RESERVED_SHELL_EVENT_TOPICS` (`file-handlers:changed`, `index:rebuilt`, `link-handlers:changed`, `plugins:changed`, `settings:changed`, `theme:changed`, `workspace:changed`), and `EXTERNAL_FORBIDDEN_SHELL_EVENT_TOPICS` (`logging:changed`, `shell:command-run`, `shell:context-menu-select`, `shell:open-link`).
   - **Allowlisted RPC Surfaces:** Covers `cache.*`, `settings.*`, `secrets.*`, `log.{event,batch}`, `state.*`, `files.*`, `transport.*`, `systemFs.*`, `thumbnails.request`, `previews.inspect`, `plugin.loadModuleGraph`, `windowShell.*` (`setTitle`, `setSubtitle`, `setIcon`, `setDirty`, `setHeaderActions`, `setHeaderBadge`, `setBeforeCloseGuardActive`, `setCaptureCloseStateActive`, `setDropTargetConfig`, `setClipboardTargetConfig`, `startTransferDrag`, `syncDrawers`, `focus`, `close`, `getMetrics`, `state.{load,save}`), `shell.*` (`spawnWindow`, `focusWindow`, `closeWindow`, `getFocusedWindowId`, `getOpenWindows`, `getVaultSnapshot`, `openContextMenu` [clamped to iframe rect, `<= 32` nodes / depth `<= 4`, returns via host-only `shell:context-menu-select`], `openEntity`, `openExternalLink`, `openSystemFile`, `openVaultFile`, `isModalOpen`, `isContextMenuOpen`, `notify`, `openSettings`, `closeSettings`, `copyText`, `clipboard.*`, `emit`, `getPlatformCapabilities`, `getTheme`, `getVaultEpoch`, `registerAction`/`Command`, `unregisterAction`/`Command`, `showConfirm`, `showPrompt`, `showContextMenu`, `showDialog`), and surface-scoped `nom.*` / `file.openExternally`. Disallowed methods return `unknown_method`; OCC conflicts preserve `expectedRevision`/`currentRevision` in `revision_conflict`.
   - **Host Push Events (`host:event`):** Delivers `theme:changed` (`{ motion, theme, tokens }`), host-only `shell:command-run` (permission-filtered context), host-only `shell:context-menu-select`, `shell:open-link`, `resize`, `memory:trim`, `window:{focus,blur,drawer-command,external-file-drop,header-action,transfer-leave,transfer-complete,workspace-changed}`, `slot:{action,activate}`, `nom:update`, `session-state:{changed,flush,reset}`, `vault:epoch`, `unmount`, `host:transfer-{over,drop}`, owner-scoped `system-fs:job-progress` (`pluginId` stripped), and permission-filtered `core:event`/`core:resync` (never `logs_*`, `sync_*`, `vault_registry_changed`).
5. **Crash Isolation, `"Retry plugin"` Recovery, & Teardown:**
   - Fatal crashes or handshake timeouts stop RPC, revoke commands/drawers, log `plugin_sandbox.error`, detach the iframe, and render an isolated `.plugin-sandbox-error-card` (`role="alert"`) with a `"Retry plugin"` button wired to `handle.retry()`.
   - `handle.retry()` checks live eligibility (`!disposed`, `!unmounting`, `isAlive()`, `isPluginActive()`, `isCurrentEpoch()`), increments monotonic `sessionGeneration`, mounts a fresh iframe inside `.plugin-sandbox-host` without disturbing `WindowShell`/BSP layout, calls `onIframeReplaced`, and runs a new handshake.
   - Teardown sends `unmount`, waits `<= DEFAULT_UNMOUNT_TIMEOUT_MS` (`120 ms`) for `sandbox:unmounted`, closes `port1`, navigates to `"about:blank"`, removes the iframe, and disconnects all observers.

### 5.10 Unified Action and Command Registration (`context.shell.registerAction` / `registerCommand`, `STRAT-PLUGIN-023`)

1. **Specification & Host-Routed Multi-Window Commands:** `spec` requires `{ id, title, run }` plus optional `contexts` (`<= 8` standard or `<plugin_id>:*`, default `["global"]`), `routing` (`"focused_window"` | `"spawn_or_focus"`), `slotId`, `shortLabel` (`<= 32`), `danger`, `menuGroup`, `menuOrder`, declarative `whenContext` (`<= 8` primitive predicates), `category`, `description`, `icon`, `keywords`, `shortcut`, and Core-only callbacks (`when`, `isDisabled`, `isChecked`, `resolveLabel`). Host-routed multi-window commands deduplicate across instances and dispatch to the focused matching window (`focused_window`) or focus/spawn a target slot (`spawn_or_focus`). Returns a synchronous idempotent disposer.
2. **Bounds, Prefixing, & Context Filtering:**
   - Core bounds: `id <= 128`, `title <= 120`, `shortLabel <= 32`, `category <= 64`, `description <= 200`, `icon <= 48`, `<= 12` keywords (`<= 48`), `shortcut <= 32`.
   - External bounds (`shell.registerAction`/`Command` RPC): `id` `/^[a-z0-9:_-]+$/` (`<= 64`, auto-prefixed `<plugin_id>:` if absent), `title <= 80`, `shortLabel <= 32`, `menuGroup <= 32`, `category <= 40`, `description <= 160`, `shortcut <= 32`, `icon <= 32`, `<= 8` `contexts`/`whenContext`/`keywords` (`<= 32`), combined cap `MAX_COMMANDS_PER_EXTERNAL_PLUGIN = 32` (`too_many_requests`).
   - Host filters `whenContext` and `shell:command-run` payloads by caller permissions (stripping vault fields without `file:read`, foreign `windowId`/`selectedText`, and Core `ownerData`).
3. **Spoof-Blocking & Cleanup:** Host dispatches `shell:command-run` strictly over the frame's `MessagePort`; `shell.emit("shell:command-run", ...)` MUST fail `permission_denied`. Uncaught handler errors are isolated and logged; unload/disable/crash auto-revokes all owned actions.

### 5.11 Cross-Window Typed Data Transfer (`STRAT-PLUGIN-024`)

1. **Types, Multi-Selection Payloads, & Bounds:** Standard types: `"stratomicon/nom-blocks"`, `"stratomicon/nom-entities"`, `"stratomicon/system-fs-entries"`, `"stratomicon/vault-files"`, `"text/plain"`. Custom types: `/^plugin:[a-z][a-z0-9-]{0,31}\/[a-z][a-z0-9._-]{0,63}$/`. Caps: `MAX_TRANSFER_TYPES = 8` per drag/target, `MAX_DROP_TARGETS_PER_WINDOW = 8`, `MAX_TRANSFER_ENTRIES = 256` per multi-entry batch, `hints <= 16 KiB`, `samePluginMeta <= 32 KiB`, combined `payload` + optional `dataByType` `<= 256 KiB` (plain JSON, depth `<= 16`, prototype keys stripped, `dataByType` keys restricted to offered `types`, frozen), `allowedEffects` in `["move", "copy"]`, `thresholdPx` `0..48` (default `6`). When `itemCount` or `preview.count` is omitted on a multi-entry drag (`entries`, `paths`, `entities`, `blocks`), the Shell infers `itemCount` and sets `preview.count` automatically so the ghost pill displays the multi-selection count.
2. **Default-Deny, Two-Stage Privacy, & Inbound OS Bridge:** Windows without a matching `registerDropTarget` reject all drops. `onDragOver` receives frozen `WindowTransferOffer` (`sourceOrigin: "internal" | "os"`) with NO `payload` or `dataByType` and strips `samePluginMeta` when `targetPluginId !== sourcePluginId`. Only explicit `{ accepted: true }` from `onDragOver` delivers frozen `payload` / `dataByType` to `onDrop`, and only explicit `{ accepted: true }` from `onDrop` commits; errors/timeouts fail closed. On desktop Tauri, inbound OS file drags (`tauri://drag-{enter,over,leave,drop}`) bridge through `registerDropTarget` for targets accepting `"stratomicon/system-fs-entries"` (`sourceOrigin: "os"`, `sourcePluginId: "os"`, `requestedEffect: "copy"`, withholding raw OS paths during `onDragOver` and caching `enter` count across path-less `over` events), falling back seamlessly to `windowShell.onExternalFileDrop` (with iframe-local `localX`/`localY` when coordinates are finite) when no `registerDropTarget` accepts the drop.
3. **External Bridge & Session Lifecycle:** `sandbox_transfer.js` syncs targets via `windowShell.setDropTargetConfig` and streams drags via `windowShell.startTransferDrag` / `sandbox:transfer-{move,end,cancel}`. Host probes use `host:transfer-over` (`250 ms` timeout) and `host:transfer-drop` (`15 s` timeout) with iframe-viewport coordinates (`clientX === localX`, `clientY === localY`). At most 1 host-wide session runs at once; workspace pill hover switches after `450 ms` keeping the source alive (`.is-transfer-keepalive-hidden`); `Escape`, blur, modals, `vault_epoch` change, unload, or disconnect cancel fail-closed.

### 5.12 Unified Host-Brokered Shell Clipboard (`STRAT-PLUGIN-025`)

1. **Typed Model & OS Sync:** Host holds at most one active `ClipboardItem` (`copy` | `cut`, `internal` | `os`, frozen `ClipboardData` variants). On write (`syncToOs !== false`), `toOsFiles()` (`1..=256` validated paths, `MAX_CLIPBOARD_PATHS = 256`) tries `write_clipboard_files` (`arboard 3.7.0` `CF_HDROP` / `text/uri-list`; Android returns `clipboard_write_failed`), falling back to `toOsText()` via `write_clipboard_text` (`<= MAX_CLIPBOARD_TEXT_BYTES = 1 MiB`, no NUL). Host records SHA-256 fingerprint (`read_clipboard_fingerprint`) to suppress self-overwrite on focus (`syncFromOs`); external OS changes hydrate lazily only on authorized read/paste. `vaultEpoch` change clears vault-scoped entries while preserving `text/plain` and `stratomicon/system-fs-entries`.
2. **Permissions, Two-Stage Privacy, & Cut State:** Writes require `clipboard:write`; reads/paste actions require `clipboard:read` (External requires hash-pinned approval + `requireExternalLaunchActivation`). `getInfo()` and `clipboard:changed` omit raw payloads; `samePluginMeta` returns only to `sourcePluginId`. `consumeCut` notifies strictly `sourcePluginId` via `clipboard:consumed`; `cutKeys` (`<= 256` strings `<= 256` bytes) are strictly `sourcePluginId`-private via `getCutState()` / `onCutStateChange()` and auto-reset on consumption, overwrite, clear, unload, or external OS sync.
3. **Contextual `Paste as` Actions & Window Targets:** `registerAction` caps External at `MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN = 16` plugin-scoped across all frames (auto-prefixed `<plugin_id>:` and revoked on unload). External `resolvePasteMenu`, `resolvePasteMenuSync`, and `executeAction` isolate callers strictly to own registered actions and sanitize `surfaceContext` via `sanitizeExternalSurfaceContext`. `registerClipboardTarget` caps at `MAX_CLIPBOARD_TARGETS_PER_WINDOW = 8`, routing `shell:clipboard-{copy,cut,paste,paste-as,clear}` (via `host:clipboard-target-op` in iframes). `shell.emit("clipboard:*")` MUST fail `permission_denied`.

### 5.13 Central Thumbnails, `thumbnail_provider` Manifest Block, and Tier B Previews (`STRAT-PLUGIN-026`)

1. **Buckets & Precedence:** Discrete buckets `sm` (`64px`), `md` (`256px`), `lg` (`512px`), `xl` (`1024px`) (`invalid_thumbnail_bucket` otherwise). Active WASM `thumbnail_provider` plugins take precedence over native OS thumbnailers (`priority` desc, `Core` over `External`, smallest `<plugin_id>`); desktop `system` requests match only `supports_system_files true`.
2. **WASM ABI v2 Contract:** Uses `WasmSandboxLimits::for_thumbnail()` (`32 MiB` RAM, `25_000_000` fuel, `32 MiB` file read, `64 KiB` input, `6 MiB` output) with read-only single-file streaming. Input: `{ "format": "png", "maxEdgePx": number, "mimeType": string }`. Output: `{ "status": "unsupported" }`, `{ "status": "ok", "format": "png", "bytesBase64", ... }`, or `{ "status": "ok", "format": "rgba", "bytesBase64", "width", "height", ... }` (host PNG-encoded). Host verifies PNG magic, CRC-32, `IHDR` `1..=2048px`, and byte caps (`<= 2 MiB` `sm`/`md`/`lg`, `<= 4 MiB` `xl`; `thumbnail_invalid_output` on failure; traps -> `thumbnail_provider_failed`).
3. **Strict Errors & Animated Rasters:** Operational errors (`thumbnail_os_backend_unavailable`, `thumbnail_os_backend_failed`, `thumbnail_provider_failed`, `thumbnail_timeout`, `thumbnail_invalid_output`, `thumbnail_too_large`) propagate verbatim with zero silent fallback. Multi-frame safe rasters (`image/gif`, animated `image/webp`, APNG `acTL > 1`; never SVG/HTML) set `animated: true` and stream natively when `preserveAnimation: true`.
4. **Permissions, Bridge Parity, & Bounded Pools:** Vault targets require `file:read` (`core.excluded_paths` -> `path_excluded`); desktop `system` targets require approved `system_fs:read` (Tauri desktop only, `512`-entry LRU grant tokens on `stratomicon-plugin://thumb/system/<token>`, WebView-only CORS, `no-store`). External iframes use `thumbnails.request` / `previews.inspect` RPCs -> local `blob:` URLs. `createPool({ maxConcurrent, maxEntries })` clamps `1..=8` (default `4`) and `16..=512` (default `128`), deduplicates via singleflight, prioritizes `"high"` over `"low"`, evicts oldest unpinned entries first, trims on host `memory:trim`, and auto-disposes on `signal` abort/unmount.

### 5.14 Isolated Per-Plugin Secret Storage (`context.secrets`, `STRAT-PLUGIN-027`)

1. **Independent Permissions:** `secrets:read` and `secrets:write` are host-privileged (`RiskLevel::High`). Core holds declared grants permanently; External requires independent hash-pinned approvals (`secrets:write` NEVER implies `secrets:read`, and vice versa).
2. **Injective Per-Plugin Isolation:** Host binds `pluginId` immutably (`sandbox_secrets.js`, `secrets.*` RPC ignores iframe `pluginId`). OS keyring keys live in disjoint `"plugin"` namespace: `v1:plugin:<plugin_id>:vault:<vault_token>:<key>` or `v1:plugin:<plugin_id>:device:<key>`. Keys match `^[a-z0-9][a-z0-9._-]{0,63}$` (zero `..`, `:`, `/`, `\`, whitespace); values are `1..=4_096` UTF-8 bytes with zero NUL/CR/LF (`plugin_secret_invalid_input`).
3. **OS Persistence, Zero-Disk Fallback, & Redaction:** Backed by Windows Credential Manager, Linux Freedesktop Secret Service (`crypto-rust`), and Android `AndroidKeyStore`. When unavailable/locked, degrades explicitly to zero-disk RAM bounded at `MAX_SESSION_SECRETS_PER_PLUGIN = 64` and `MAX_TOTAL_SESSION_SECRETS = 512` (`plugin_secret_limit_exceeded`), returning `fallbackActive: true, persistent: false`, logging `plugin.secrets.keyring_fallback` (`WARN`), and tracking `pending_delete_keys`. Values use `SecretString`, register with `LogStore` redaction, and clear on shutdown (`wipe_all_credential_caches`).
4. **Transport & Off-Lock `CoreBridge`:** Tauri IPC only (`plugin_{set,get,has,delete}_secret`, `plugin_secret_storage_status`; excluded from HTTP and MCP). `CoreBridge` executes keyring I/O off the `CoreApi` mutex lock.
5. **Static Authoring Linter (`strat-plugin check`):** `crates/stratomicon-plugin-cli/src/js_css_lint.rs` enforces CSS (`css_hardcoded_hex_color`, `css_hardcoded_color_function`, `css_forbidden_important`, `css_z_index_exceeded`, `css_removed_host_density`), JS security/import/cycle rules, `vendor/THIRD_PARTY_NOTICES.json` SHA-256 + SPDX checks, and Stage 8 hygiene (LF, UTF-8, single EOF newline, zero trailing whitespace, no symlinks/`.nomp`/`config.nom`/`settings.nom`, `hygiene_unsafe_dom_assert`).

### 5.15 Isolated Per-Plugin Cache Storage (`context.cache`, `STRAT-PLUGIN-028`)

1. **Permissions & Sandboxing:** `cache:read` and `cache:write` are standard non-host-privileged permissions (Core and External). Host pins `pluginId` immutably (`frontend/plugin-host/sandbox_cache.js`, `plugin-bridge/1` `cache.{clear,delete,get,list,put,stats}` RPCs ignore any iframe-supplied `pluginId`). Zero cross-plugin reads, writes, listings, or clears exist.
2. **OS-Native Partitioning:** Entries store strictly outside synced vault data via `CacheRuntime` (`crates/stratomicon-core/src/cache/`) inside `<LOCAL_CACHE>/vaults/<vault_id>/plugins/<plugin_id>/` (`scope: "persistent"`) and `<LOCAL_TEMP>/<session_id>/vaults/<vault_id>/plugins/<plugin_id>/` (`scope: "temp"`, purged on clean exit plus stale-session GC on startup).
3. **Keys, Bounds, & Quotas:** Keys match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` with zero `..` and zero Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1..9`, `LPT1..9`). Optional `contentType` is a bare ASCII `type/subtype` (`<= 128` bytes, zero control chars). Files persist atomically as `<sha256(key)>.entry` envelopes with symlink/containment checks. Caps: `8 MiB` Core / `2 MiB` External per entry (`cache_entry_too_large`), `128 MiB` Core / `32 MiB` External per-plugin partition (`1_024` entries/namespace), `256 MiB` vault persistent total and `128 MiB` vault session-temp total (`cache_quota_exceeded`), LRU eviction to `90%` hysteresis. Invalid Base64 payloads reject with `invalid_binary_content`.
4. **Epoch & Transport Parity:** Mutating calls (`put`, `delete`, `clear`) guard against stale `expectedVaultEpoch` (`stale_vault_epoch`). Exposed over Tauri IPC and opt-in HTTP (`/api/plugins/cache/*`, `/api/cache/{stats,clear}`), and excluded from MCP.

## 6. Compatibility and Current Wire Baseline (`plugin_spec 0.5.0`)

`STRAT-PLUGIN` (`plugin_spec 0.5.0`) is a clean pre-1.0 manifest baseline with zero legacy `0.4.0` shims:

- **Wire Header & Per-Slot Entrypoints:** Every `plugin.nom` MUST declare `plugin_spec 0.5.0` (`UnsupportedPluginSpec` otherwise). `ui_slot` supports optional `entry`/`styles` overrides (allowing multi-slot plugins to omit root `ui` when every slot declares `entry`); `file_handler.window_slot` and `link_handler.window_slot` resolve slot assets before falling back to root `ui`.
- **Multi-Window, Cache, & Action Primitives:** Adopt `shell.mountWindowSlot`, `windowShell.registerStateProvider`, `context.cache` (`cache:read`/`cache:write`), `routing: "focused_window" | "spawn_or_focus"` commands, `startDrag`/`registerDropTarget`, `shell.clipboard`, and idempotent `activate(context)` for in-place `"Retry plugin"` recovery.
- **Storage Clean-Cut Migration Note:** Per-vault disposable state moved to `<LOCAL_APP_DATA>/vaults/<vault_id>/state/workspace.json`, synced per-plugin `vault_shared` settings moved to `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom` (`settings_spec 1.0.0`), and plugins requiring disposable disk caching MUST use `context.cache` (`cache:read`/`cache:write`) rather than direct filesystem I/O.
- **Optional Core Parity & Block Projection:** Optional Core plugins (`app-media`, `app-gallery`, `app-table`) follow strict external-plugin namespace parity (`<plugin_id>::<noun>`, `RulesetOrigin::External`). Declarative views support `column.block_directive` -> `VaultQuery.select_block_fields`; legacy unprefixed/pre-rename blocks stay Layer-1-valid and lossless in Raw `.nom` mode (`NOM-EXT-001`).
- **Unchanged Wire Contracts:** `.nomp` layout, `stratomicon-plugin-sha256-v1`, `STRAT-CONFIG` storage buckets, `view_spec 0.1.0`, and `wasmi` ABI v2 remain stable.

## Appendix A: Error Codes and Normative Rule ID Index

### A.1 Plugin Runtime Error Codes (`STRAT-PLUGIN-ERR-001`)

- Layer 1 `plugin.nom` errors wrap [NOM Base (`NOM-ERR-001`)](nom-base-spec.md#a1-base-error-codes-nom-err-001) in `ManifestNomBase`.
- Ruleset errors reuse [STRAT-RULESET (`STRAT-RULESET-ERR-001`)](strat-ruleset-spec.md#a1-ruleset-compile-error-codes-strat-ruleset-err-001).
- Embedded `stratomicon-server` HTTP policy mutations return `409` `plugin_policy_locked_by_app`.

| Variant | Wire Code | Summary Meaning | Rules |
| :--- | :--- | :--- | :--- |
| `ArchiveTooLarge` | `plugin_archive_too_large` | `.nomp` archive exceeds `MAX_ARCHIVE_FILE_BYTES` (`32 MiB`). | `STRAT-PLUGIN-008` |
| `CacheEntryTooLarge` (`CoreError`) | `cache_entry_too_large` | Cache payload or WASM cache prefetch exceeds per-entry (`8 MiB` Core / `2 MiB` External) or prefetch (`2 MiB`) cap. | `018`, `028` |
| `CacheInvalidInput` (`CoreError`) | `cache_invalid_input` | Invalid cache key, prefix, scope, content type, or malformed WASM cache JSON type. | `018`, `028` |
| `CacheQuotaExceeded` (`CoreError`) | `cache_quota_exceeded` | Partition quota or entry limit exceeded after LRU eviction. | `018`, `028` |
| `InvalidBinaryContent` (`CoreError`) | `invalid_binary_content` | Strict RFC 4648 Base64 decode failure on binary file or cache write payload. | `018`, `028` |
| `AssetNotFound` | `plugin_asset_not_found` | Requested asset path does not exist inside the package. | `007`, `016` |
| `AssetTooLarge` | `plugin_asset_too_large` | Requested asset exceeds `MAX_PLUGIN_ASSET_BYTES` (`4 MiB`) or caller cap. | `006`, `008`, `016` |
| `CorePluginHashMismatch` | `core_plugin_hash_mismatch` | Core plugin SHA-256 digest does not match compile-time whitelist. | `STRAT-PLUGIN-010` |
| `CorePluginNotWhitelisted` | `core_plugin_not_whitelisted` | Core plugin candidate ID is absent from verified Core whitelist. | `STRAT-PLUGIN-010` |
| `DuplicatePluginId` | `duplicate_plugin_id` | Ambiguous winning package tie or external plugin colliding with an existing ID. | `STRAT-PLUGIN-009` |
| `HostPermissionApprovalRequired` | `host_permission_approval_required` | Active plugin declared a host-privileged perm (`clipboard:*`, `secrets:*`, `system_fs:*`, `system_devices:*`, `os:launch`) lacking hash-pinned approval. | `012`, `013`, `027` |
| `InvalidArchive` | `invalid_plugin_archive` | `.nomp` ZIP violates subset, codec, symlink, case-collision, root `plugin.nom`, or CRC-32 rules. | `STRAT-PLUGIN-008` |
| `InvalidCommandName` | `invalid_plugin_command` | Requested or declared WASM command/hook name is invalid or undeclared. | `005`, `017`, `018` |
| `InvalidDirectiveNamespace` | `invalid_plugin_directive_namespace` | External or optional Core (`required false`) handler `directive` does not start with `<plugin_id>::`. | `005`, `019` |
| `InvalidIdentifier` | `invalid_plugin_identifier` | `<plugin_id>` fails `[a-z][a-z0-9-]{0,31}` or equals `"core"`. | `004`, `010` |
| `InvalidRelativePath` | `invalid_plugin_relative_path` | Relative asset, UI, WASM, or ruleset path violates containment, extension, or excluded-dir rules. | `005`, `007` |
| `InvalidVersion` | `invalid_plugin_version` | Manifest `version` fails strict `SemVer 2.0.0` or `MAX_VERSION_BYTES`. | `004`, `009` |
| `Io` | `plugin_io_error` | Filesystem I/O failure while scanning or reading a plugin package. | `003`, `009` |
| `ManifestDuplicateBlock` | `manifest_duplicate_block` | Duplicate singleton Top-Level Block (`ui`, `wasm`, `sync`) in `plugin.nom`. | `STRAT-PLUGIN-005` |
| `ManifestDuplicateField` | `manifest_duplicate_field` | Duplicate direct Field inside `plugin` or one Top-Level Block. | `004`, `005` |
| `ManifestFileTooLarge` | `manifest_file_too_large` | Raw `plugin.nom` exceeds `MAX_MANIFEST_BYTES` (`256 KiB`). | `004`, `006` |
| `ManifestInvalidEntity` | `manifest_invalid_entity` | Root Entity directive of `plugin.nom` is not exact `"plugin"`. | `STRAT-PLUGIN-004` |
| `ManifestInvalidValue` | `manifest_invalid_value` | Wrong token form, arity, enum/bool/int value, duplicate logical ID/path/section, or cross-field error. | `004`, `005`, `011` |
| `ManifestLimitExceeded` | `manifest_limit_exceeded` | Block count, permission count, or string scalar length exceeds `STRAT-PLUGIN-006` bounds. | `004`, `005`, `006` |
| `ManifestMaxDepthExceeded` | `manifest_max_depth_exceeded` | Nested Sub-Block encountered (`depth > MAX_MANIFEST_DEPTH`). | `005`, `006` |
| `ManifestMissingField` | `manifest_missing_field` | Required direct Entity Field or Top-Level Block Field omitted. | `004`, `005` |
| `ManifestNomBase` | `manifest_nom_base_error` | Layer 1 `NOM Base 1.0.0` error in `plugin.nom`. | `STRAT-PLUGIN-004` |
| `ManifestUnexpectedDirective` | `manifest_unexpected_directive` | Unrecognized Field or Top-Level Block directive in `plugin.nom`. | `004`, `005` |
| `OriginMismatch` | `plugin_origin_mismatch` | Origin contradicts scan tier, external uses Core-only features, or Core targeted by external-only approval. | `004`, `009`, `012` |
| `PermissionDenied` | `plugin_permission_denied` | Active plugin lacks a required capability permission. | `013`, `017` |
| `PluginDisabled` | `plugin_disabled` | Target plugin is inactive under user preference or trust policy. | `012`, `016` |
| `PluginNotFound` | `plugin_not_found` | Requested `<plugin_id>` is not registered. | `009`, `012` |
| `RegistryLimitExceeded` | `plugin_registry_limit_exceeded` | Registered plugins exceed `MAX_REGISTERED_PLUGINS` or entries exceed `MAX_DISCOVERED_PACKAGES`. | `006`, `009` |
| `RequiredPluginCannotBeDisabled` | `required_plugin_cannot_be_disabled` | Attempt to disable a mandatory (`required true`) Core plugin. | `STRAT-PLUGIN-012` |
| `RulesetFileNotFound` | `plugin_ruleset_not_found` | Declared `ruleset_file.path` missing from package. | `009`, `014` |
| `RulesetFileTooLarge` | `plugin_ruleset_too_large` | Declared `ruleset_file` exceeds `MAX_RULESET_FILE_BYTES` (`256 KiB`). | `006`, `009`, `014` |
| `RulesetInvalidUtf8` | `plugin_ruleset_invalid_utf8` | Declared `ruleset_file` is not valid UTF-8. | `009`, `014` |
| `SeedFileNotFound` | `plugin_seed_not_found` | Declared `vault_seed.source` missing from Core package. | `009`, `019` |
| `SeedFileTooLarge` | `plugin_seed_too_large` | Declared `vault_seed` exceeds `MAX_SEED_FILE_BYTES` (`256 KiB`). | `006`, `009`, `019` |
| `SeedInvalidUtf8` | `plugin_seed_invalid_utf8` | Declared `vault_seed` is not valid UTF-8. | `009`, `019` |
| `UnsupportedPluginSpec` | `unsupported_plugin_spec` | Missing, wrong-form, or non-`0.5.0` `plugin_spec` in `plugin.nom`. | `STRAT-PLUGIN-004` |
| `UnsupportedViewSpec` | `unsupported_view_spec` | Missing, wrong-form, or non-`0.1.0` `view_spec` in declarative view. | `STRAT-PLUGIN-021` |
| `ViewDuplicateBlock` | `view_duplicate_block` | Duplicate singleton `source` block in declarative view. | `STRAT-PLUGIN-021` |
| `ViewDuplicateField` | `view_duplicate_field` | Duplicate direct field in declarative view entity or block. | `STRAT-PLUGIN-021` |
| `ViewFileNotFound` | `plugin_view_not_found` | Declared `view_file.path` missing from package. | `009`, `021` |
| `ViewFileTooLarge` | `plugin_view_too_large` | Declared `view_file` exceeds `MAX_VIEW_FILE_BYTES` (`256 KiB`). | `006`, `021` |
| `ViewInvalidEntity` | `view_invalid_entity` | Root entity directive of declarative view is not exact `"view"`. | `STRAT-PLUGIN-021` |
| `ViewInvalidUtf8` | `plugin_view_invalid_utf8` | Declared `view_file` is not valid UTF-8. | `009`, `021` |
| `ViewInvalidValue` | `view_invalid_value` | Declarative view field failed allowlist, path, or cross-field checks. | `STRAT-PLUGIN-021` |
| `ViewLimitExceeded` | `view_limit_exceeded` | Declarative view columns, filters, sorts, actions, group order, or scalars exceeded bounds. | `STRAT-PLUGIN-021` |
| `ViewMaxDepthExceeded` | `view_max_depth_exceeded` | Nested sub-block exceeded `MAX_VIEW_DEPTH` (`3`) in declarative view. | `STRAT-PLUGIN-021` |
| `ViewMissingField` | `view_missing_field` | Required declarative view field or block omitted. | `STRAT-PLUGIN-021` |
| `ViewNomBase` | `view_nom_base_error` | Layer 1 `NOM Base 1.0.0` error in declarative view. | `STRAT-PLUGIN-021` |
| `ViewUnexpectedDirective` | `view_unexpected_directive` | Unrecognized directive in declarative view. | `STRAT-PLUGIN-021` |
| `WasmApprovalRequired` | `wasm_approval_required` | External WASM plugin lacks hash-pinned user approval. | `012`, `018` |
| `WasmArtifactMissing` | `wasm_artifact_missing` | Declared `.wasm` binary missing from package. | `011`, `018` |
| `WasmDisabled` | `wasm_disabled` | Global WASM kill-switch (`plugins.wasm_enabled`) is off. | `012`, `018` |
| `WasmExecutionFailed` | `wasm_execution_failed` | Invalid module, disallowed imports, `abiVersion != 2`, trap, fuel exhaustion, or invalid ABI JSON. | `STRAT-PLUGIN-018` |
| `WasmModuleTooLarge` | `wasm_module_too_large` | `.wasm` binary exceeds `max_module_bytes`. | `STRAT-PLUGIN-018` |
| `WasmNotDeclared` | `wasm_not_declared` | Command or hook targeted a plugin with no `wasm` block. | `STRAT-PLUGIN-018` |
| `WasmPayloadTooLarge` | `wasm_payload_too_large` | Serialized WASM request/response exceeded `max_input_bytes` or `max_output_bytes`. | `STRAT-PLUGIN-018` |
| `WasmRuntimeUnavailable` | `wasm_runtime_unavailable` | `wasm-runtime` Cargo feature is compiled out. | `STRAT-PLUGIN-018` |

### A.2 Normative Rule ID Index (`STRAT-PLUGIN-TRACE-001`)

| Rule ID | Title | Section |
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
| `STRAT-PLUGIN-023` | Unified Action and Command Registration (`context.shell.registerAction` / `registerCommand`) | [Section 5.10](#510-unified-action-and-command-registration-contextshellregisteraction--registercommand-strat-plugin-023) |
| `STRAT-PLUGIN-024` | Cross-Window Typed Data Transfer | [Section 5.11](#511-cross-window-typed-data-transfer-strat-plugin-024) |
| `STRAT-PLUGIN-025` | Unified Host-Brokered Shell Clipboard | [Section 5.12](#512-unified-host-brokered-shell-clipboard-strat-plugin-025) |
| `STRAT-PLUGIN-026` | Central Thumbnails, `thumbnail_provider` Manifest Block, and Tier B Previews | [Section 5.13](#513-central-thumbnails-thumbnail_provider-manifest-block-and-tier-b-previews-strat-plugin-026) |
| `STRAT-PLUGIN-027` | Isolated Per-Plugin Secret Storage (`context.secrets`) | [Section 5.14](#514-isolated-per-plugin-secret-storage-contextsecrets-strat-plugin-027) |
| `STRAT-PLUGIN-028` | Isolated Per-Plugin Cache Storage (`context.cache`) | [Section 5.15](#515-isolated-per-plugin-cache-storage-contextcache-strat-plugin-028) |
| `STRAT-PLUGIN-ERR-001` | Plugin Runtime Error Codes | [Appendix A.1](#a1-plugin-runtime-error-codes-strat-plugin-err-001) |
| `STRAT-PLUGIN-TRACE-001` | Normative Rule ID Index | [Appendix A.2](#a2-normative-rule-id-index-strat-plugin-trace-001) |

## Appendix B: Minimal Manifest Skeletons and Live References *(Informative)*

Authoritative live manifests in this repository demonstrate every manifest block in production:

- **Mandatory Core workspace (`ui_slot`, `ruleset_file`, `entity_handler`, `block_handler`, `vault_seed`, Global Store ACLs):** [`plugins/core/app-docs/plugin.nom`](../../plugins/core/app-docs/plugin.nom)
- **Optional Core file handler + WASM ABI v2 + `sync`:** [`plugins/core/app-pdf/plugin.nom`](../../plugins/core/app-pdf/plugin.nom)
- **External sandboxed multi-window UI (`origin external`, `config_section`):** [`plugins/examples/mock-external/plugin.nom`](../../plugins/examples/mock-external/plugin.nom)
- **Zero-code declarative views (`ruleset_file` + `view_file`):** [`plugins/examples/task-tracker/plugin.nom`](../../plugins/examples/task-tracker/plugin.nom)

Minimal External multi-window + ruleset + config skeleton (`NOM 1.0.0`, `plugin_spec 0.5.0`):

```text
NOM 1.0.0

plugin 9bRdVw3kLm 2026-12-24T00:00:00Z {
    plugin_spec 0.5.0
    id board-view
    name "Board view"
    version 0.1.0
    origin external
    permissions file:read settings:read settings:write

    ui_slot slot-window 2026-12-24T00:00:00Z {
        id board-main
        region window
        title "Board view"
        entry "ui/board-view.js"
        styles "ui/board-view.css"
        window_mode multi
    }

    ruleset_file rs-board 2026-12-24T00:00:00Z {
        path "rulesets/board.nom"
    }

    config_section cfg-ui 2026-12-24T00:00:00Z {
        section ui
        storage_bucket device
        auto_form true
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
                values cache:read cache:write clipboard:read clipboard:write file:read file:write log:manage log:read network:external os:launch secrets:read secrets:write settings:read settings:write sync:manage sync:rules system_devices:manage system_devices:read system_fs:read system_fs:trash system_fs:write wasm:execute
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
