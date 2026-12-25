# Stratomicon Document and Template Entity Specification

**Version:** 0.2.0
**Status:** Final (extends `STRAT-DOC 0.1.0`; delivered by Core plugin `app-docs` on top of [NOM Base 1.0.0](nom-base-spec-1.0.0.md), [NOM Sync 1.0.0](nom-sync-spec-1.0.0.md), [STRAT-RULESET 0.5.0](strat-ruleset-spec-0.5.0.md), and [STRAT-PLUGIN 0.4.0](strat-plugin-spec-0.4.0.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec-1.0.0.md))
**Entity Directives:** `document`, `template`

This specification extends **Stratomicon Document (`STRAT-DOC 0.1.0`)** with the sixth core Top-Level building block (`code`) for verbatim monospace code snippets with an optional language label and UI copy-to-clipboard action, while preserving backwards compatibility with `doc_spec 0.1.0` and `template_spec 0.1.0`.

`STRAT-DOC` is delivered declaratively as a `STRAT-RULESET 0.5.0` schema file (`plugins/core/app-docs/rulesets/document.nom`) and vanilla Web Component UI handlers (`entity_handler` and `block_handler` under `STRAT-PLUGIN 0.4.0`, manifest `plugin_spec 0.4.0`) inside the mandatory Core plugin `app-docs`. `stratomicon-core` and `stratomicon-protocol` MUST remain strictly entity-blind and MUST NOT hardcode `document`, `template`, or any concrete building block type so external plugins have full architectural parity.

## Table of Contents

- [1. Scope, Conformance, and Decoupled Ownership](#1-scope-conformance-and-decoupled-ownership)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-DOC-001`)](#12-normative-conventions-dependencies-and-rule-identifiers-strat-doc-001)
  - [1.3 Conformance Roles (`STRAT-DOC-002`)](#13-conformance-roles-strat-doc-002)
- [2. Entity Formats (`document` and `template`)](#2-entity-formats-document-and-template)
  - [2.1 `document` Entity Schema (`STRAT-DOC-003`)](#21-document-entity-schema-strat-doc-003)
  - [2.2 `template` Entity Schema (`STRAT-DOC-004`)](#22-template-entity-schema-strat-doc-004)
- [3. Core Default Building Blocks (`STRAT-DOC-005`)](#3-core-default-building-blocks-strat-doc-005)
  - [3.1 `text` Block](#31-text-block)
  - [3.2 `heading` Block](#32-heading-block)
  - [3.3 `properties` Block](#33-properties-block)
  - [3.4 `checklist` Block](#34-checklist-block)
  - [3.5 `callout` Block](#35-callout-block)
  - [3.6 `code` Block](#36-code-block)
  - [3.7 `image` Block (`app-images`)](#37-image-block-app-images)
- [4. Lossless Preservation, Inline Syntax, and Instantiation](#4-lossless-preservation-inline-syntax-and-instantiation)
  - [4.1 Lossless Preservation and External Plugin Extension (`STRAT-DOC-006`)](#41-lossless-preservation-and-external-plugin-extension-strat-doc-006)
  - [4.2 Minimal Inline Formatting and `NOM-ADDR-001` Interlinks (`STRAT-DOC-007`)](#42-minimal-inline-formatting-and-nom-addr-001-interlinks-strat-doc-007)
  - [4.3 Client-Side Template Instantiation (`STRAT-DOC-008`)](#43-client-side-template-instantiation-strat-doc-008)
- [5. Sync Authoring, Universal Indexing, and Validation Boundary](#5-sync-authoring-universal-indexing-and-validation-boundary)
  - [5.1 Sync-Aware Authoring (`STRAT-DOC-009`)](#51-sync-aware-authoring-strat-doc-009)
  - [5.2 Universal Disposable `SQLite` Index Parity (`STRAT-DOC-010`)](#52-universal-disposable-sqlite-index-parity-strat-doc-010)
  - [5.3 Layered Validation Policy and Schema Introspection (`STRAT-DOC-011`)](#53-layered-validation-policy-and-schema-introspection-strat-doc-011)
- [Appendix A: Normative Rule ID Index (`STRAT-DOC-TRACE-001`)](#appendix-a-normative-rule-id-index-strat-doc-trace-001)
- [Appendix B: Canonical Core Ruleset and Worked Examples *(Informative)*](#appendix-b-canonical-core-ruleset-and-worked-examples-informative)
  - [B.1 Canonical Core Ruleset (`plugins/core/app-docs/rulesets/document.nom`)](#b1-canonical-core-ruleset-pluginscoreapp-docsrulesetsdocumentnom)
  - [B.2 Canonical `document` Example](#b2-canonical-document-example)
  - [B.3 Canonical `template` Example](#b3-canonical-template-example)
  - [B.4 External Plugin Block Extension Example](#b4-external-plugin-block-extension-example)

## 1. Scope, Conformance, and Decoupled Ownership

`STRAT-DOC 0.2.0` specifies how Stratomicon represents structured knowledge notes and templates in canonical `NOM Base 1.0.0` files without coupling the core storage, sync, or protocol layers to concrete domain types.

### 1.1 Design Principles

1. **Zero Core Hardcoding:** `document`, `template`, and the six core default blocks are defined strictly via a `STRAT-RULESET 0.5.0` schema file and `STRAT-PLUGIN 0.4.0` UI handlers in `app-docs`. The core vault engine knows only `NOM Base 1.0.0` entities, regular files, and folders.
2. **Filename-Stem Titles:** Document and template display titles come strictly from the `.nom` filename stem (without `.nom`). Neither `document` nor `template` defines a `title` field. Moving or renaming a file changes its display title without breaking path-independent Base62 IDs or interlinks.
3. **Open Extensible Containers:** Both `document` and `template` declare `blocks open`, `unknown_blocks preserve`, and `unknown_fields preserve`. Any active external plugin MAY contribute prefixed blocks (`<plugin_id>_*`) and nested sub-blocks into documents and templates.
4. **Minimal Inline Formatting:** Rich inline syntax stays strictly within the fixed minimal set (`**bold**`, `*italic*`, `` `code` ``, and `[[<node_address>[|<label>]]]`), keeping stored `.nom` text separate from rendered display labels. Verbatim `code` blocks bypass inline display formatting.
5. **No Embedded Database Queries:** Direct `SQLite` query blocks are intentionally excluded from `STRAT-DOC`.

### 1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-DOC-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec-1.0.0.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

This specification depends normatively on:

- **[NOM Base 1.0.0](nom-base-spec-1.0.0.md):** `NOM-COMPAT-001`, `NOM-MODEL-001` to `NOM-MODEL-003`, `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-ID-001`, `NOM-ID-002`, `NOM-ADDR-001`, `NOM-TYPE-001`, `NOM-VAL-002`, `NOM-SER-001`, `NOM-SER-002`, and `NOM-EXT-001`.
- **[NOM Sync 1.0.0](nom-sync-spec-1.0.0.md):** `NOM-SYNC-003`, `NOM-SYNC-005`, `NOM-SYNC-007`, and `NOM-SYNC-008`.
- **[STRAT-RULESET 0.5.0](strat-ruleset-spec-0.5.0.md):** `STRAT-RULESET-003` to `STRAT-RULESET-016`.
- **[STRAT-PLUGIN 0.4.0](strat-plugin-spec-0.4.0.md):** `STRAT-PLUGIN-004`, `STRAT-PLUGIN-005`, `STRAT-PLUGIN-014`, `STRAT-PLUGIN-016`, and `STRAT-PLUGIN-019`.

Cohesive normative rules carry chapter-independent identifiers of the form `STRAT-DOC-*`, indexed in [Appendix A](#appendix-a-normative-rule-id-index-strat-doc-trace-001).

### 1.3 Conformance Roles (`STRAT-DOC-002`)

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Core Schema Provider (`app-docs` Ruleset)** | Ship a valid `STRAT-RULESET 0.5.0` schema (`namespace core`) defining `document`, `template`, and the six core blocks. | Sections 1.2, 2, 3, 4.1, 5.3 |
| **Document / Template Authoring UI (`app-docs` UI)** | Render and edit `document`, `template`, and core blocks via `STRAT-PLUGIN 0.4.0` handlers, instantiate templates client-side, preserve unknown members losslessly, and fall back to generic `ActiveSchema` UI for plugin types without custom handlers. | Sections 1.2, 2, 3, 4, 5.1, 5.3 |
| **Universal Core Engine (`stratomicon-core`)** | Execute rule-blind `NOM Base 1.0.0` storage, `NOM Sync 1.0.0` revision/tombstone maintenance, `STRAT-RULESET 0.5.0` validation and introspection, `NOM-ADDR-001` inline/reference link extraction, and universal `SQLite` indexing without hardcoding `STRAT-DOC` directives. | Sections 1.2, 4.1, 4.2, 5 |

## 2. Entity Formats (`document` and `template`)

### 2.1 `document` Entity Schema (`STRAT-DOC-003`)

A conforming `document` `.nom` file is a valid `NOM 1.0.0` file whose root Entity directive is `document`:

- **Root Header:** `document <10-char Base62 entity_id> <modified_utc> {` (`NOM-MODEL-002`, `NOM-ID-001`).
- **Display Title:** Derived strictly from the `.nom` filename stem (for example `projects/Core architecture.nom` -> `Core architecture`). A `title` directive MUST NOT be required or generated by authoring tools.
- **Container Policy:** `blocks open`, `unknown_blocks preserve`, `unknown_fields preserve`, `max_blocks 512`, `max_stmts 544`.
- **Direct Entity Fields (`depth == 1`, preceding all Top-Level Blocks):**

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `doc_spec` | `1..=1` (Required) | 1 `BareWord` (`enum`) | MUST equal exact `0.1.0`. |
| `template` | `0..=1` (Optional) | 1 `BareWord` (`entity_id`) | 10-char Base62 `<entity_id>` referencing the `template` Entity used to instantiate this document. Omit when created blank. |
| `tags` | `0..=1` (Optional) | `1..=64` `QuotedString`s (`arg rest`) | Each tag MUST be `1..=64` Unicode scalars. Omit the `tags` statement completely when the document has zero tags (`NOM-GRAM-001`). |

### 2.2 `template` Entity Schema (`STRAT-DOC-004`)

A conforming `template` `.nom` file is a valid `NOM 1.0.0` file whose root Entity directive is `template`:

- **Root Header:** `template <10-char Base62 entity_id> <modified_utc> {` (`NOM-MODEL-002`, `NOM-ID-001`).
- **Display Title:** Derived strictly from the `.nom` filename stem (for example `templates/Task.nom` -> `Task`).
- **Container Policy:** `blocks open`, `unknown_blocks preserve`, `unknown_fields preserve`, `max_blocks 512`, `max_stmts 544`.
- **Direct Entity Fields (`depth == 1`, preceding all Top-Level Blocks):**

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `template_spec` | `1..=1` (Required) | 1 `BareWord` (`enum`) | MUST equal exact `0.1.0`. |
| `target_entity` | `0..=1` (Optional) | 1 `BareWord` (`ident`, `1..=64` bytes) | Target root Entity directive instantiated from this template (effective default `document`). |
| `description` | `0..=1` (Optional) | 1 `QuotedString` (`1..=512` scalars) | Concise plain-text template summary for template pickers and MCP consumers. |
| `tags` | `0..=1` (Optional) | `1..=64` `QuotedString`s (`arg rest`) | Starter tags (`1..=64` scalars each) copied to instantiated entities. Omit when empty. |

## 3. Core Default Building Blocks (`STRAT-DOC-005`)

All six core default blocks are Top-Level Blocks (`depth == 2` body, `<directive> <block_id> <modified_utc> { ... }`) registered under `namespace core` with `applies_to document template` and `sub_blocks closed`. External plugins wishing to allow their blocks inside both documents and templates SHOULD declare `applies_to document template` (or `applies_to *`).

### 3.1 `text` Block

Standard rich-text paragraph block (`unknown_fields preserve`, `max_stmts 16`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `body` | `1..=1` (Required) | 1 `QuotedString` (`string`, default `""`) | Paragraph text supporting `STRAT-DOC-007` inline formatting and interlinks (bounded by `NOM-VAL-002` `MAX_TOKEN_BYTES`). |

### 3.2 `heading` Block

Structural section heading block (`H1` to `H6`) with optional decimal numbering (`unknown_fields preserve`, `max_stmts 16`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `level` | `1..=1` (Required) | 1 `BareWord` (`int`, `range 1 6`, default `2`) | Heading level `1` (`H1`) through `6` (`H6`). |
| `text` | `1..=1` (Required) | 1 `QuotedString` (`string`, `length 0 1024`, default `""`) | Heading text supporting `STRAT-DOC-007` inline formatting and interlinks. |
| `numbered` | `0..=1` (Optional) | 1 `BareWord` (`bool`, default `false`) | Enables hierarchical decimal numbering (`1`, `1.1`, `1.1.1`) in UI presentation for `H1` to `H3` only; `H4` to `H6` never display decimal numbers. |
| `continuous` | `0..=1` (Optional) | 1 `BareWord` (`bool`, default `true`) | When `true`, continues counters from preceding numbered headings; when `false`, resets numbering at `level` to `1`. |

Canonical authoring writers SHOULD omit `numbered` when `false` and omit `continuous` when `true`.

### 3.3 `properties` Block

Ordered key-value metadata block (`sub_blocks closed`, `max_stmts 256`):

| Rule Kind | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `any_field` (`unique_keys true`) | `0..=256` | 1 `QuotedString` (`string`) | Each property statement `<key> "<value>"` uses a unique `NOM-LEX-003` `<directive_name>` key (`1..=64` ASCII bytes) and a `QuotedString` value supporting `STRAT-DOC-007` inline formatting and interlinks. |

### 3.4 `checklist` Block

Ordered checkable task list block (`unknown_fields preserve`, `max_stmts 256`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `item` | `0..=256` (Repeatable) | 2 args: `arg 1` `BareWord` (`bool`, default `false`), `arg 2` `QuotedString` (`string`) | `item true "<text>"` marks a completed item; `item false "<text>"` marks an open item. Item text supports `STRAT-DOC-007` inline formatting and interlinks. |

### 3.5 `callout` Block

Highlighted callout block with semantic tone (`unknown_fields preserve`, `max_stmts 16`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `tone` | `1..=1` (Required) | 1 `BareWord` (`enum`: `info` \| `note` \| `warn`, default `info`) | Semantic visual highlight tone. |
| `heading` | `0..=1` (Optional) | 1 `QuotedString` (`string`, `length 0 512`, default `""`) | Optional callout heading supporting `STRAT-DOC-007` inline formatting and interlinks. Omit when blank. |
| `body` | `1..=1` (Required) | 1 `QuotedString` (`string`, default `""`) | Callout body text supporting `STRAT-DOC-007` inline formatting and interlinks. |

### 3.6 `code` Block

Verbatim monospace code snippet block with an optional language label (`unknown_fields preserve`, `max_stmts 16`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `language` | `0..=1` (Optional) | 1 `QuotedString` (`string`, `length 0 64`, default `""`) | Optional programming or markup language label (for example `"rust"`, `"C++"`, `"bash"`). Authoring writers SHOULD omit `language` when blank. |
| `body` | `1..=1` (Required) | 1 `QuotedString` (`string`, default `""`) | Verbatim code content preserved byte-for-byte via `NOM Base 1.0.0` string escaping (`\n`, `\r`, `\t`, `\"`, `\\`, bounded by `NOM-VAL-002` `MAX_TOKEN_BYTES`). |

Authoring UIs MUST render `code.body` strictly verbatim in monospace (`<pre><code>` via `textContent`) without applying `STRAT-DOC-007` inline formatting or `[[...]]` interlink parsing, MUST display `language` only when non-empty, MUST reject Layer-1-invalid string values (`MAX_TOKEN_BYTES = 65_536` serialized bytes including surrounding quotes and escapes, C0/C1 controls, BOM, BiDi overrides, or unpaired UTF-16 surrogates per `NOM-LEX-001` and `NOM-VAL-002`) before autosaving, and SHOULD present resting `code` blocks using the Framed Block Card layout (`nom.onRegisterCardChrome("framed")`, single outer border, flush `--surface` header strip, `--surface-alt` verbatim code surface) with a copy-to-clipboard button (disabled when `body` is empty; invoking `shell.copyText` in both Display and Edit resting states without opening inline edit mode, showing transient `"Copied"` feedback cleared on component disconnect).

The mandatory Core plugin `app-docs` registers eight vanilla Web Component handlers under `STRAT-PLUGIN 0.4.0`: `stratomicon-document-view` and `stratomicon-template-view` (`entity_handler`), plus `stratomicon-text-block`, `stratomicon-heading-block`, `stratomicon-properties-block`, `stratomicon-checklist-block`, `stratomicon-callout-block`, and `stratomicon-code-block` (`block_handler`).

### 3.7 `image` Block (`app-images`)

Embedded vault image block provided by the mandatory Core plugin `app-images` (`plugins/core/app-images/rulesets/image.nom`, `namespace core`, `applies_to *`, `sub_blocks closed`, `unknown_fields preserve`, `max_stmts 16`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `src` | `1..=1` (Required) | 1 `QuotedString` (`string`, `length 0 512`, default `""`) | Vault-relative path to the embedded image file (empty string permitted while selecting an image). |
| `alt` | `0..=1` (Optional) | 1 `QuotedString` (`string`, `length 0 512`, default `""`) | Optional alternative text for accessibility. Authoring writers SHOULD omit when blank. |
| `caption` | `0..=1` (Optional) | 1 `QuotedString` (`string`, `length 0 512`, default `""`) | Optional figure caption displayed below the image. Authoring writers SHOULD omit when blank. |
| `align` | `0..=1` (Optional) | 1 `BareWord` (`enum`: `left` \| `center` \| `right`, default `center`) | Horizontal alignment inside the block frame. |
| `width` | `0..=1` (Optional) | 1 `BareWord` (`enum`: `auto` \| `small` \| `medium` \| `full`, default `auto`) | Rendered width preset inside the block frame. |
| `backdrop` | `0..=1` (Optional) | 1 `BareWord` (`enum`: `auto` \| `checkerboard` \| `dark` \| `light`, default `auto`) | Preview backdrop surface behind transparent images. |

The mandatory Core plugin `app-images` registers `<stratomicon-image-block>` (`block_handler` for directive `image`, `applies_to *`), rendering images strictly through an `<img>` element (never raw inline SVG DOM injection), using the Framed Block Card layout (`nom.onRegisterCardChrome("framed")`) at rest and preserving all unrecognized fields (`NOM-EXT-001`) across edits.

## 4. Lossless Preservation, Inline Syntax, and Instantiation

### 4.1 Lossless Preservation and External Plugin Extension (`STRAT-DOC-006`)

1. **Unknown Fields:** Because `document`, `template`, and core blocks set `unknown_fields preserve`, authoring UIs MUST retain any unrecognized direct Entity fields and unrecognized direct Block fields verbatim (preserving exact `BareWord` vs. `QuotedString` token forms per `NOM-MODEL-003`) when editing known fields.
2. **Unknown and Plugin Blocks:** Authoring UIs MUST preserve any unrecognized or external-plugin Top-Level Block (including its `<block_id>`, `<modified_utc>`, child fields, and recursive Nested Sub-Blocks up to `depth == 8`) across edits, reordering, and saves.
3. **Graceful Degradation (`NOM-EXT-001`, `STRAT-RULESET-016`):** When a plugin supplying a custom `entity_rule`, `block_rule`, `entity_handler`, or `block_handler` is disabled, existing `.nom` files remain Layer-1-valid, continue to index and synchronize, and render via the workspace's schema-driven or lossless Layer 1 view without data loss.

### 4.2 Minimal Inline Formatting and `NOM-ADDR-001` Interlinks (`STRAT-DOC-007`)

String values parsed for rich display and link indexing (excluding verbatim `code.body` in UI presentation) follow a single-pass `O(N)` linear scanner bounded by `MAX_INLINE_SPANS = 512` spans per field string (any remainder after span `511` emits as a single plain-text tail span):

| Syntax | Rendered Role | Exact Rule |
| :--- | :--- | :--- |
| `**text**` | Bold | Non-empty inner span closed by `**` on the same string; unclosed `**` stays literal plain text. |
| `*text*` | Italic | Non-empty inner span opened by single `*` (not `**`) and closed by `*`; unclosed `*` stays literal plain text. |
| `` `code` `` | Inline code | Non-empty literal code span enclosed in single backticks; unclosed `` ` `` stays literal plain text. |
| `[[<node_address>]]` | Canonical interlink | `<node_address>` MUST satisfy `NOM-ADDR-001` (`<10-char Base62 entity_id>[:<block_id>]*`, `0..=7` safe-ASCII `<block_id>` segments, `<= 465` bytes). Rejects legacy `#` separators, newlines, nested `[[`, or invalid IDs as literal plain text. |
| `[[<node_address>\|<label>]]` | Labeled interlink | Same `<node_address>` rules plus non-blank trimmed explicit display label `<label>` after the first `\|`. |

**Display vs. Storage Separation:** Stored `.nom` text ALWAYS holds immutable Base62 `<node_address>` values. When `|<label>` is omitted, UI renderers resolve the target entity's current filename-stem title from the disposable `SQLite` index (falling back to `<node_address>` when unresolved). Renaming or moving a target `.nom` file updates rendered labels automatically without mutating referencing `.nom` files.

### 4.3 Client-Side Template Instantiation (`STRAT-DOC-008`)

Because `stratomicon-core` is strictly entity-blind, instantiating a new entity from a `template` is performed by the authoring client (`app-docs` UI, external plugin, or MCP client) using `get_entity`, `get_active_schema`, and `create_entity`:

1. Read the source `template` `FileNode` via `get_entity(template_id)`.
2. Determine `target_directive` from the template's `target_entity` direct field (falling back to `"document"` when absent or not a valid `NOM-LEX-003` directive name).
3. Scaffold initial direct fields for `target_directive` from `ActiveSchema` defaults (omitting template-only metadata fields `template_spec`, `target_entity`, and `description`):
   - When `target_directive` is `"document"`, set `doc_spec 0.1.0` and `template <template_entity_id>`.
   - Copy ordered `tags` from `template.tags` when non-empty.
4. Clone every Top-Level Block from `template.blocks` in declared order (preserving all core blocks, external plugin blocks, exact `ArgumentToken` forms, unknown fields, and recursive Nested Sub-Blocks):
   - Allocate a fresh sibling-unique 6-character Base62 `<block_id>` (`NOM-ID-001` / `NOM-ID-002`) for each cloned Top-Level Block so instantiated blocks never inherit template block IDs (`tpl-*` or otherwise), and set `modified = null` so `CoreApi::create_entity` stamps `now_utc`.
5. Call `CoreApi::create_entity` with `{ directive: target_directive, relative_path, title, fields, blocks }`. Core allocates a vault-unique 10-char Base62 `<entity_id>`, stamps `now_utc` on the Entity and every Top-Level Block, validates against active `STRAT-RULESET 0.5.0` rules, persists canonical `NOM 1.0.0`, and indexes the new entity.

## 5. Sync Authoring, Universal Indexing, and Validation Boundary

### 5.1 Sync-Aware Authoring (`STRAT-DOC-009`)

Every save of a `document` or `template` (or any other vault entity) passes through `stratomicon-core`'s universal rule-blind `NOM Sync 1.0.0` Sync-Aware Writer:

- **Strict Isolation (`NOM-SYNC-003`, `NOM-SYNC-005`):** Editing a single Top-Level Block's payload advances ONLY that block's `<modified_utc>` (`max(now_utc, prev + 1s)`). Editing direct Entity fields or adding, removing, or reordering Top-Level Blocks advances ONLY `Entity.modified`. Unchanged units preserve `<modified_utc>` verbatim.
- **Tombstones (`NOM-SYNC-007`, `NOM-SYNC-008`):** Removing a Top-Level Block records `block <block_id> <deleted_at>` in `deleted`, where `<deleted_at> = max(now_utc, block.modified + 1 second)` (`NOM-SYNC-007` #3, failing with `InvalidTimestamp` on timestamp overflow). Active Tombstone Protection (`NOM-SYNC-008` #5) forbids reusing an active tombstoned `<block_id>` or stripping its active tombstone. Every save prunes expired tombstones using effective `sync.tombstone_retention_days` (`1..=3650`, default `30` days in `STRAT-CONFIG 0.9.0`) without advancing `Entity.modified`.
- **Identity Immutability (`NOM-SYNC-003` #3):** In-place structured saves (`save_entity`) and ID-bound raw saves (`save_raw_nom`) MUST reject attempts to mutate `<entity_id>` (`EntityIdMismatch`) or `<entity_directive>` (`EntityDirectiveMismatch`).

### 5.2 Universal Disposable `SQLite` Index Parity (`STRAT-DOC-010`)

`stratomicon-core` indexes `document`, `template`, and all other Layer-1-valid `.nom` files identically into disposable `<vault>/.stratomicon/index.sqlite3` (`INDEX_SCHEMA_VERSION = 6`, bounded by `MAX_VAULT_FILES = 250_000` and `MAX_SEARCH_RESULTS = 200`) using chunked `rayon` parallel scanning:

- **`entities`:** `(id, relative_path, directive, title_plain, modified, block_count, file_mtime_ns, file_size_bytes)` enforcing vault-wide Base62 `<entity_id>` uniqueness (`NOM-ID-002`).
- **`entity_fields`:** Direct Entity fields (`doc_spec`, `template`, `tags`, `template_spec`, `target_entity`, `description`, and any external plugin Entity field), bounded per file (`MAX_INDEXED_ENTITY_FIELDS = 256`).
- **`blocks` and `block_fields`:** Top-Level Blocks and recursive Nested Sub-Blocks with projected plain text and field rows (`MAX_INDEXED_BLOCK_FIELDS_PER_FILE = 8_192`, `MAX_INDEXED_VALUE_BYTES = 1_024` UTF-8-safe search truncation without altering disk `.nom` files).
- **`entity_search_fts`:** `FTS5` trigram search table indexing lowercased `relative_path`, `title_plain`, `directive`, and single-copy untruncated entity/block body text (`MAX_FTS_BODY_BYTES = 131_072` per entity). Short 1-2 character queries search pre-lowercased columns so Unicode case-folding matches consistently with `FTS5` trigram queries.
- **`links`:** Outgoing links and incoming backlinks (`MAX_INDEXED_LINKS_PER_FILE = 2_048`) extracted uniformly without hardcoding block names:
  1. `Inline` links: every `[[<node_address>[|<label>]]]` in any `QuotedString` field across Entity, Top-Level Blocks, and Nested Sub-Blocks (performed rule-blindly across all blocks at Layer 1, independent of UI verbatim rendering of `code.body`);
  2. `FieldRef` links: every `BareWord` argument whose active `STRAT-RULESET 0.5.0` slot type is `entity_id` or `node_address` (automatically indexing `document.template`, `acme_card.related`, etc.).
- Deleting `.stratomicon/index.sqlite3` and rebuilding from `.nom` files on disk MUST reproduce identical index state.

### 5.3 Layered Validation Policy and Schema Introspection (`STRAT-DOC-011`)

- **Structured Authoring Writes (`create_entity`, `save_entity`):** When the active `CompiledRegistry` contains a matching `entity_rule` (`EntityValidationStatus::Matched`), Layer 2 `ValidationReport` errors (`severity == Error` or `truncated == true`) MUST reject the structured write (`SchemaValidationFailed`), preventing malformed plugin or MCP mutations. `Warning` diagnostics and `UnrecognizedEntity` (when `app-docs` or an external plugin is disabled) remain permitted.
- **Raw Authoring, Reads, Indexing, and Sync:** `open_vault_file`, `get_entity`, `validate_raw_nom`, ID-bound `save_raw_nom` (for existing entities), path-bound `save_raw_nom_file` (for repairing Layer-1-invalid `.nom` files), `SQLite` indexing, and `NOM Sync` MUST stay strictly Layer-1-gated and non-blocking on Layer 2 diagnostics (`STRAT-RULESET-013`). `ValidationReport` is returned alongside loaded entities and raw validation results so editors highlight schema violations without locking Raw mode (only hard Layer 1 or `DuplicateEntityId` errors lock Raw mode).
- **Schema Introspection:** Active `CompiledRegistry` rules are exposed read-only via `CoreApi` -> `stratomicon-protocol` (`ActiveSchemaDto`) -> Tauri IPC (`get_active_schema`), HTTP (`GET /api/schema`), MCP (`stratomicon://schema`), and `frontend/transport.js` so UIs and AI agents dynamically discover `document`, `template`, core blocks, and any active external plugin schemas.

## Appendix A: Normative Rule ID Index (`STRAT-DOC-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `STRAT-DOC-001` | Normative Conventions, Dependencies, and Rule Identifiers | [Section 1.2](#12-normative-conventions-dependencies-and-rule-identifiers-strat-doc-001) |
| `STRAT-DOC-002` | Conformance Roles | [Section 1.3](#13-conformance-roles-strat-doc-002) |
| `STRAT-DOC-003` | `document` Entity Schema | [Section 2.1](#21-document-entity-schema-strat-doc-003) |
| `STRAT-DOC-004` | `template` Entity Schema | [Section 2.2](#22-template-entity-schema-strat-doc-004) |
| `STRAT-DOC-005` | Core Default Building Blocks | [Section 3](#3-core-default-building-blocks-strat-doc-005) |
| `STRAT-DOC-006` | Lossless Preservation and External Plugin Extension | [Section 4.1](#41-lossless-preservation-and-external-plugin-extension-strat-doc-006) |
| `STRAT-DOC-007` | Minimal Inline Formatting and `NOM-ADDR-001` Interlinks | [Section 4.2](#42-minimal-inline-formatting-and-nom-addr-001-interlinks-strat-doc-007) |
| `STRAT-DOC-008` | Client-Side Template Instantiation | [Section 4.3](#43-client-side-template-instantiation-strat-doc-008) |
| `STRAT-DOC-009` | Sync-Aware Authoring | [Section 5.1](#51-sync-aware-authoring-strat-doc-009) |
| `STRAT-DOC-010` | Universal Disposable `SQLite` Index Parity | [Section 5.2](#52-universal-disposable-sqlite-index-parity-strat-doc-010) |
| `STRAT-DOC-011` | Layered Validation Policy and Schema Introspection | [Section 5.3](#53-layered-validation-policy-and-schema-introspection-strat-doc-011) |
| `STRAT-DOC-TRACE-001` | Normative Rule ID Index | [Appendix A](#appendix-a-normative-rule-id-index-strat-doc-trace-001) |

## Appendix B: Canonical Core Ruleset and Worked Examples *(Informative)*

All examples below conform byte-for-byte to `NOM Base 1.0.0` Canonical Serialization (`NOM-SER-002`).

### B.1 Canonical Core Ruleset (`plugins/core/app-docs/rulesets/document.nom`)

```text
NOM 1.0.0

ruleset 4dOcRmRs01 2026-12-09T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace core
    description "Core STRAT-DOC schema defining document, template, and default building blocks."

    entity_rule ent-document 2026-12-06T00:00:00Z {
        directive document
        description "Open structured knowledge document entity with filename-stem title."
        blocks open
        unknown_blocks preserve
        unknown_fields preserve
        max_blocks 512
        max_stmts 544
        field doc-spec {
            name doc_spec
            cardinality 1 1
            description "STRAT-DOC entity schema version."
            arg 1 {
                type enum
                values 0.1.0
                default 0.1.0
            }
        }
        field template {
            name template
            cardinality 0 1
            description "Optional Base62 entity ID of the template that instantiated this document."
            arg 1 {
                type entity_id
            }
        }
        field tags {
            name tags
            cardinality 0 1
            description "Optional ordered document tags."
            arg rest {
                type string
                min_args 1
                max_args 64
                length 1 64
            }
        }
    }

    entity_rule ent-template 2026-12-06T00:00:00Z {
        directive template
        description "Reusable open entity template defining starter fields and building blocks."
        blocks open
        unknown_blocks preserve
        unknown_fields preserve
        max_blocks 512
        max_stmts 544
        field template-spec {
            name template_spec
            cardinality 1 1
            description "STRAT-DOC template schema version."
            arg 1 {
                type enum
                values 0.1.0
                default 0.1.0
            }
        }
        field target-entity {
            name target_entity
            cardinality 0 1
            description "Target root entity directive produced when instantiating this template."
            arg 1 {
                type ident
                length 1 64
                default document
            }
        }
        field description {
            name description
            cardinality 0 1
            description "Optional plain-text summary of this template."
            arg 1 {
                type string
                length 1 512
            }
        }
        field tags {
            name tags
            cardinality 0 1
            description "Optional starter tags copied into instantiated entities."
            arg rest {
                type string
                min_args 1
                max_args 64
                length 1 64
            }
        }
    }

    block_rule blk-text 2026-12-06T00:00:00Z {
        directive text
        applies_to document template
        description "Rich-text paragraph building block."
        sub_blocks closed
        unknown_fields preserve
        max_stmts 16
        field body {
            name body
            cardinality 1 1
            description "Paragraph content supporting bold, italic, code, and canonical interlinks."
            arg 1 {
                type string
                default ""
            }
        }
    }

    block_rule blk-heading 2026-12-06T00:00:00Z {
        directive heading
        applies_to document template
        description "Structural section heading block (H1 to H6) with optional H1 to H3 decimal numbering."
        sub_blocks closed
        unknown_fields preserve
        max_stmts 16
        field level {
            name level
            cardinality 1 1
            description "Heading level from 1 (H1) through 6 (H6)."
            arg 1 {
                type int
                range 1 6
                default 2
            }
        }
        field text {
            name text
            cardinality 1 1
            description "Heading text supporting inline formatting and interlinks."
            arg 1 {
                type string
                length 0 1024
                default ""
            }
        }
        field numbered {
            name numbered
            cardinality 0 1
            description "Enables hierarchical decimal numbering for H1 to H3."
            arg 1 {
                type bool
                default false
            }
        }
        field continuous {
            name continuous
            cardinality 0 1
            description "Continues numbering from preceding headings when true; resets to 1 when false."
            arg 1 {
                type bool
                default true
            }
        }
    }

    block_rule blk-properties 2026-12-06T00:00:00Z {
        directive properties
        applies_to document template
        description "Ordered unique key-value metadata block."
        sub_blocks closed
        max_stmts 256
        any_field entry {
            cardinality 0 256
            unique_keys true
            description "Named property entry whose value supports inline formatting and interlinks."
            arg 1 {
                type string
                default ""
            }
        }
    }

    block_rule blk-checklist 2026-12-06T00:00:00Z {
        directive checklist
        applies_to document template
        description "Ordered checkable item list block."
        sub_blocks closed
        unknown_fields preserve
        max_stmts 256
        field item {
            name item
            cardinality 0 256
            description "Single checkable item pairing completion state with inline-formatted text."
            arg 1 {
                type bool
                default false
            }
            arg 2 {
                type string
                default ""
            }
        }
    }

    block_rule blk-callout 2026-12-06T00:00:00Z {
        directive callout
        applies_to document template
        description "Highlighted callout block with semantic tone, optional heading, and body."
        sub_blocks closed
        unknown_fields preserve
        max_stmts 16
        field tone {
            name tone
            cardinality 1 1
            description "Semantic tone (info, note, or warn)."
            arg 1 {
                type enum
                values info note warn
                default info
            }
        }
        field heading {
            name heading
            cardinality 0 1
            description "Optional callout heading."
            arg 1 {
                type string
                length 0 512
                default ""
            }
        }
        field body {
            name body
            cardinality 1 1
            description "Callout body supporting inline formatting and interlinks."
            arg 1 {
                type string
                default ""
            }
        }
    }

    block_rule blk-code 2026-12-09T00:00:00Z {
        directive code
        applies_to document template
        description "Verbatim monospace code block with optional language label."
        sub_blocks closed
        unknown_fields preserve
        max_stmts 16
        field language {
            name language
            cardinality 0 1
            description "Optional programming or markup language label."
            arg 1 {
                type string
                length 0 64
                default ""
            }
        }
        field body {
            name body
            cardinality 1 1
            description "Verbatim code snippet rendered without inline formatting or interlink parsing."
            arg 1 {
                type string
                default ""
            }
        }
    }
}
```

### B.2 Canonical `document` Example

```text
NOM 1.0.0

document 4wElC0mE1a 2026-12-09T12:00:00Z {
    doc_spec 0.1.0
    template 7tPlN0tE1a
    tags "guide" "core"

    properties b1pR0p 2026-12-06T12:00:00Z {
        status "active"
        architecture "[[5cOrEdEs1g|Core architecture]]"
    }

    heading b2hEd1 2026-12-06T12:00:00Z {
        level 2
        text "Overview"
        numbered true
    }

    text b3tXt1 2026-12-06T12:00:00Z {
        body "All canonical knowledge lives in plain-text `.nom` files. See [[5cOrEdEs1g:b2sUm1|Architecture summary]]."
    }

    code b4cOd1 2026-12-09T12:00:00Z {
        language "rust"
        body "fn main() {\n    println!(\"Hello Stratomicon\");\n}"
    }

    checklist b5cHk1 2026-12-06T12:00:00Z {
        item true "Inspect canonical `.nom` source in Raw mode"
        item false "Move [[6tSkMv01aB]] to a new folder without breaking links"
    }

    callout b6cAl1 2026-12-06T12:00:00Z {
        tone info
        heading "Disposable SQLite cache"
        body "Delete and rebuild `.stratomicon/index.sqlite3` from `.nom` files at any time."
    }
}
```

### B.3 Canonical `template` Example

```text
NOM 1.0.0

template 8tPlT4sK1b 2026-12-06T12:00:00Z {
    template_spec 0.1.0
    target_entity document
    description "Starter layout for a structured task document."
    tags "task"

    properties tpl-props 2026-12-06T12:00:00Z {
        status "open"
        priority "medium"
        project "[[5cOrEdEs1g]]"
    }

    checklist tpl-steps 2026-12-06T12:00:00Z {
        item false "Define acceptance criteria"
    }

    text tpl-notes 2026-12-06T12:00:00Z {
        body "Additional context and interlinks."
    }
}
```

### B.4 External Plugin Block Extension Example

An external plugin with `<plugin_id> = acme` extends both `document` and `template` via `rulesets/acme.nom` (`STRAT-RULESET 0.5.0`) and optional `block_handler` (`STRAT-PLUGIN 0.4.0`) with zero changes to `stratomicon-core`:

```text
NOM 1.0.0

document 9kLmNpQrSt 2026-12-06T12:05:00Z {
    doc_spec 0.1.0

    text intro1 2026-12-06T12:05:00Z {
        body "Project milestone tracker."
    }

    acme_card card01 2026-12-06T12:05:00Z {
        state active
        deadline 2026-12-31
        related 5cOrEdEs1g:b2sUm1
        detail d1 {
            complete false
            label "Ship external plugin block support"
        }
    }
}
```
