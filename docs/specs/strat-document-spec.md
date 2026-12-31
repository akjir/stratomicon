# Stratomicon Document and Template Entity Specification

**Version:** 0.16.0
**Status:** Active (delivered by mandatory Core plugin `app-docs` on top of [NOM Base 1.0.0](nom-base-spec.md), [NOM Sync 1.0.0](nom-sync-spec.md), [STRAT-RULESET](strat-ruleset-spec.md), and [STRAT-PLUGIN](strat-plugin-spec.md); wire headers `doc_spec 0.1.0` and `template_spec 0.1.0`)
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Entity Directives:** `document`, `template`

This specification defines **Stratomicon Document (`STRAT-DOC`)**, specifying `document` and `template` entities, seven mandatory `namespace core` `app-docs` Top-Level building blocks (`text`, `heading`, `properties`, `list`, `callout`, `code`, `divider`), optional `document.aliases` lookup names, template default folder/title patterns and client-side placeholder expansion, fixed-block and locked-structure semantics over `NOM Base 1.0.0` header attributes (`fixed=top`, `fixed=bottom`, `fixed=lock`, `fixed=all`), canonical forward-link stub creation, minimal inline formatting (`bold`, `italic`, `strikethrough`, `highlight`, `code`, internal and external `links`), and strict external-plugin namespace parity (`namespace <plugin_id>`, `<plugin_id>::<noun>`) for optional Core domain blocks such as media (`app-media::image`, `app-media::video`) and static/query tables (`app-table::table`, `app-table::query`), while preserving `doc_spec 0.1.0` and `template_spec 0.1.0` entity wire headers.

`STRAT-DOC` is delivered declaratively as a `STRAT-RULESET` schema file (`plugins/core/app-docs/rulesets/document.nom`, `ruleset_spec 0.5.0`) and vanilla Web Component UI handlers (`entity_handler` and `block_handler` under `STRAT-PLUGIN`, manifest `plugin_spec 0.4.0`) inside the mandatory Core plugin `app-docs`. `stratomicon-core` and `stratomicon-protocol` MUST remain strictly entity-blind and MUST NOT hardcode `document`, `template`, or any concrete building block type so external plugins have full architectural parity.

## Table of Contents

- [1. Scope, Conformance, and Decoupled Ownership](#1-scope-conformance-and-decoupled-ownership)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-DOC-001`)](#12-normative-conventions-dependencies-and-rule-identifiers-strat-doc-001)
  - [1.3 Conformance Roles (`STRAT-DOC-002`)](#13-conformance-roles-strat-doc-002)
- [2. Entity Formats (`document` and `template`)](#2-entity-formats-document-and-template)
  - [2.1 `document` Entity Schema and `aliases` (`STRAT-DOC-003`)](#21-document-entity-schema-and-aliases-strat-doc-003)
  - [2.2 `template` Entity Schema (`STRAT-DOC-004`)](#22-template-entity-schema-strat-doc-004)
- [3. Core Default Building Blocks (`STRAT-DOC-005`) and Optional Core Parity (`STRAT-DOC-012`)](#3-core-default-building-blocks-strat-doc-005-and-optional-core-parity-strat-doc-012)
  - [3.1 `text` Block](#31-text-block)
  - [3.2 `heading` Block](#32-heading-block)
  - [3.3 `properties` Block](#33-properties-block)
  - [3.4 `list` Block](#34-list-block)
  - [3.5 `callout` Block](#35-callout-block)
  - [3.6 `code` Block](#36-code-block)
  - [3.7 `divider` Block](#37-divider-block)
  - [3.8 Optional Core Block Plugin Parity (`app-media`, `app-table`, `STRAT-DOC-012`)](#38-optional-core-block-plugin-parity-app-media-app-table-strat-doc-012)
- [4. Lossless Preservation, Inline Syntax, Instantiation, and Fixed Blocks](#4-lossless-preservation-inline-syntax-instantiation-and-fixed-blocks)
  - [4.1 Lossless Preservation, External Extension, and Disabled-Block Degradation (`STRAT-DOC-006`)](#41-lossless-preservation-external-extension-and-disabled-block-degradation-strat-doc-006)
  - [4.2 Minimal Inline Formatting, External Links, and Forward-Link Workflow (`STRAT-DOC-007`)](#42-minimal-inline-formatting-external-links-and-forward-link-workflow-strat-doc-007)
  - [4.3 Client-Side Template Instantiation, Placeholders, and Apply-to-Existing (`STRAT-DOC-008`)](#43-client-side-template-instantiation-placeholders-and-apply-to-existing-strat-doc-008)
  - [4.4 Fixed Blocks and Locked Document Structure (`STRAT-DOC-013`)](#44-fixed-blocks-and-locked-document-structure-strat-doc-013)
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
  - [B.5 Optional Core `app-media::image` Ruleset Example](#b5-optional-core-app-mediaimage-ruleset-example)
  - [B.6 Optional Core `app-table::table` and `app-table::query` Examples](#b6-optional-core-app-tabletable-and-app-tablequery-examples)
  - [B.7 Fixed Template and Document Examples](#b7-fixed-template-and-document-examples)
- [Appendix C: Backward Compatibility and Migration Notes *(Informative)*](#appendix-c-backward-compatibility-and-migration-notes-informative)

## 1. Scope, Conformance, and Decoupled Ownership

`STRAT-DOC` specifies how Stratomicon represents structured knowledge notes and templates in canonical `NOM Base 1.0.0` files without coupling the core storage, sync, or protocol layers to concrete domain types.

### 1.1 Design Principles

1. **Zero Core Hardcoding:** `document`, `template`, and the seven mandatory `app-docs` core default blocks are defined strictly via a `STRAT-RULESET` schema file and `STRAT-PLUGIN` UI handlers in `app-docs`. Optional domain blocks (`app-media::image`, `app-media::video`, `app-table::table`, `app-table::query`) live in Optional Core plugins under identical external-plugin parity. The core vault engine knows only `NOM Base 1.0.0` entities, regular files, and folders.
2. **Filename-Stem Titles:** Document and template display titles come strictly from the `.nom` filename stem (without `.nom`). Neither `document` nor `template` defines a `title` field. Moving or renaming a file changes its display title without breaking path-independent Base62 IDs or interlinks. Optional `document.aliases` provide secondary lookup names without replacing filename-stem titles.
3. **Open Extensible Containers:** Both `document` and `template` declare `blocks open`, `unknown_blocks preserve`, and `unknown_fields preserve`. Any active Optional Core or External plugin MAY contribute qualified blocks (`<plugin_id>::<noun>`) and nested sub-blocks into documents and templates.
4. **Minimal Inline Formatting:** Rich inline syntax stays strictly within the fixed minimal set (`**bold**`, `*italic*`, `~~strikethrough~~`, `==highlight==`, `` `code` ``, canonical `[[<node_address>[|<label>]]]` interlinks, and validated external `url`/`local_path` links), keeping stored `.nom` text separate from rendered display labels. Verbatim `code` blocks bypass inline display formatting.
5. **No Raw SQL in Documents:** Direct `SQLite` SQL syntax is forbidden inside `.nom` files; declarative query blocks such as `app-table::query` execute strictly through entity-blind `VaultQuery`.

### 1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-DOC-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

This specification depends normatively on:

- **[NOM Base 1.0.0](nom-base-spec.md):** `NOM-COMPAT-001`, `NOM-MODEL-001` to `NOM-MODEL-003`, `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-ID-001`, `NOM-ID-002`, `NOM-ADDR-001`, `NOM-TYPE-001`, `NOM-VAL-002`, `NOM-SER-001`, `NOM-SER-002`, and `NOM-EXT-001`.
- **[NOM Sync 1.0.0](nom-sync-spec.md):** `NOM-SYNC-003`, `NOM-SYNC-005`, `NOM-SYNC-007`, and `NOM-SYNC-008`.
- **[STRAT-RULESET](strat-ruleset-spec.md):** `STRAT-RULESET-003` to `STRAT-RULESET-016`.
- **[STRAT-PLUGIN](strat-plugin-spec.md):** `STRAT-PLUGIN-004`, `STRAT-PLUGIN-005`, `STRAT-PLUGIN-014`, `STRAT-PLUGIN-016`, and `STRAT-PLUGIN-019`.

Cohesive normative rules carry chapter-independent identifiers of the form `STRAT-DOC-*`, indexed in [Appendix A](#appendix-a-normative-rule-id-index-strat-doc-trace-001).

### 1.3 Conformance Roles (`STRAT-DOC-002`)

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Core Schema Provider (`app-docs` Ruleset)** | Ship a valid `STRAT-RULESET` schema (`namespace core`, `ruleset_spec 0.5.0`) defining `document`, `template`, and the seven mandatory core blocks. | Sections 1.2, 2, 3, 4.1, 5.3 |
| **Document / Template Authoring UI (`app-docs` UI)** | Render and edit `document`, `template`, and core blocks via `STRAT-PLUGIN` handlers, instantiate and apply templates client-side, enforce `STRAT-DOC-013` fixed-block and locked-structure semantics in visual Edit mode, support forward-link stub creation and alias lookup, degrade disabled optional blocks to read-only cards, preserve unknown members losslessly, and fall back to generic `ActiveSchema` UI for active plugin types without custom handlers. | Sections 1.2, 2, 3, 4, 5.1, 5.3 |
| **Universal Core Engine (`stratomicon-core`)** | Execute rule-blind `NOM Base 1.0.0` storage, `NOM Sync 1.0.0` revision/tombstone maintenance, `STRAT-RULESET` validation and introspection, `NOM-ADDR-001` inline/reference link extraction, and universal `SQLite` indexing without hardcoding `STRAT-DOC` directives. | Sections 1.2, 4.1, 4.2, 5 |

## 2. Entity Formats (`document` and `template`)

### 2.1 `document` Entity Schema and `aliases` (`STRAT-DOC-003`)

A conforming `document` `.nom` file is a valid `NOM 1.0.0` file whose root Entity directive is `document`:

- **Root Header:** `document <10-char Base62 entity_id> <modified_utc> [<header-attr>...] {` (`NOM-MODEL-002`, `NOM-ID-001`, optional sorted `key=value` header attributes such as `fixed=all` per `STRAT-DOC-013`).
- **Display Title:** Derived strictly from the `.nom` filename stem (for example `projects/Core architecture.nom` -> `Core architecture`). A `title` directive MUST NOT be required or generated by authoring tools.
- **Container Policy:** `blocks open`, `unknown_blocks preserve`, `unknown_fields preserve`, `max_blocks 512`, `max_stmts 544`.
- **Direct Entity Fields (`depth == 1`, preceding all Top-Level Blocks):**

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `doc_spec` | `1..=1` (Required) | 1 `BareWord` (`enum`) | MUST equal exact `0.1.0`. |
| `template` | `0..=1` (Optional) | 1 `BareWord` (`entity_id`) | 10-char Base62 `<entity_id>` referencing the `template` Entity used to instantiate this document. Omit when created blank. |
| `tags` | `0..=1` (Optional) | `1..=64` `QuotedString`s (`arg rest`) | Each tag MUST be `1..=256` UTF-8 bytes (supporting hierarchical `#tag/subtag` paths up to depth `32`, unified with XMP image tags; additive widening from `64` preserves full backward compatibility). Omit the `tags` statement completely when the document has zero tags (`NOM-GRAM-001`). |
| `aliases` | `0..=1` (Optional) | `1..=64` `QuotedString`s (`arg rest`) | Documents only (`template` omits `aliases`, never copied during `STRAT-DOC-008` template instantiation). Each alias MUST contain `1..=128` Unicode scalars (bounded to `<= 512` UTF-8 bytes, staying below `MAX_INDEXED_VALUE_BYTES = 1_024` without truncation). Omit completely when empty (`NOM-GRAM-001`). |

**Normative `aliases` Authoring, Indexing, and Lookup Rules:**

1. **Filename-Stem Title Invariant Preserved:** `aliases` provides secondary lookup names (for example `"Rat von Alkara"` for `Alkara Verteidigungsrat.nom`, or `"Space Marines"` for `Adeptus Astartes.nom`) and MUST NOT replace the `.nom` filename stem as the document's canonical display title.
2. **Authoring Normalization and Preservation:** Authoring UIs MUST trim leading and trailing whitespace on entered aliases, MUST NOT split aliases on commas or colons (allowing entries such as `"Alkara, Rat von"` or `"English Original: Space Marines"` verbatim), MUST reject empty values, values exceeding `128` Unicode scalars, Layer-1-invalid control/BiDi characters (`NOM-LEX-001`), or lists exceeding `64` aliases, SHOULD deduplicate case-insensitively while preserving first-entered casing, and MUST preserve all other direct fields, unknown fields, and blocks losslessly (`NOM-EXT-001`). Updating `aliases` via `CoreApi::set_entity_field` / `remove_entity_field` advances only `Entity.modified` without modifying unchanged block timestamps (`NOM-SYNC-003`).
3. **Universal Indexing and External-Entity Parity:** Because `aliases` is a standard direct Entity field, `stratomicon-core` indexes every argument token rule-blindly into `entity_fields`, attaches it to `EntitySummary.fields`, exposes it to `VaultQuery`, and includes it in `entity_search_fts` with full `SQLite` rebuild parity (`STRAT-DOC-010`) and zero core hardcoding. Any external plugin entity that declares a direct `aliases` field with `QuotedString` arguments receives the same Quick Switcher and interlink autocomplete lookup behavior in `app-docs`.
4. **Quick Switcher and `[[` Autocomplete Lookup (`STRAT-DOC-007`):**
   - Quick Switcher and `[[` interlink autocomplete MUST match queries case-insensitively against `aliases` alongside filename-stem titles, IDs, and paths, ranking exact and prefix alias matches directly below exact and prefix title matches and surfacing the matched alias label in the result row (`aka <alias>`).
   - `[[` trigger detection MUST treat `:` as a block deep-link separator (`[[<entity_id>:<block_query>`) only when the prefix before `:` is a valid 10-character Base62 `<entity_id>` (`NOM-ID-001`), so alias queries containing colons remain entity lookups.
   - Selecting an alias-matched candidate in `[[` autocomplete MUST insert the canonical unlabeled interlink `[[<entity_id>]]` by default (`Enter` or `Tab`) so rendered labels track live filename renames, and SHOULD support `Shift+Enter` or `Shift+Click` to insert a labeled interlink `[[<entity_id>|<matched_alias>]]` (sanitizing `[`, `]`, `|`, line breaks, and control characters so `NOM-ADDR-001` framing stays valid, and falling back to canonical `[[<entity_id>]]` if sanitization leaves an empty label).

### 2.2 `template` Entity Schema (`STRAT-DOC-004`)

A conforming `template` `.nom` file is a valid `NOM 1.0.0` file whose root Entity directive is `template`:

- **Root Header:** `template <10-char Base62 entity_id> <modified_utc> [<header-attr>...] {` (`NOM-MODEL-002`, `NOM-ID-001`, optional sorted `key=value` header attributes such as `fixed=all` copied to instantiated entities per `STRAT-DOC-013`).
- **Display Title:** Derived strictly from the `.nom` filename stem (for example `templates/Task.nom` -> `Task`).
- **Container Policy:** `blocks open`, `unknown_blocks preserve`, `unknown_fields preserve`, `max_blocks 512`, `max_stmts 544`.
- **Direct Entity Fields (`depth == 1`, preceding all Top-Level Blocks):**

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `template_spec` | `1..=1` (Required) | 1 `BareWord` (`enum`) | MUST equal exact `0.1.0`. |
| `target_entity` | `0..=1` (Optional) | 1 `BareWord` (`ident`, `1..=64` bytes) | Target root Entity directive instantiated from this template (effective default `document`). |
| `description` | `0..=1` (Optional) | 1 `QuotedString` (`1..=512` scalars) | Concise plain-text template summary for template pickers and MCP consumers. |
| `tags` | `0..=1` (Optional) | `1..=64` `QuotedString`s (`arg rest`) | Starter tags (`1..=256` UTF-8 bytes each, up to depth `32`) copied to instantiated entities. Omit when empty. |
| `default_folder` | `0..=1` (Optional) | 1 `QuotedString` (`string`, `length 1 256`) | Optional vault-relative destination folder prefix (for example `"tasks"` or `"journal/{{year}}/{{month}}"`). Expanded values MUST normalize to safe vault-relative segments (rejecting `.`, `..`, NUL, controls, `BiDi`, and forbidden OS filename characters). Omit when empty. |
| `title_pattern` | `0..=1` (Optional) | 1 `QuotedString` (`string`, `length 1 200`) | Optional starter filename-stem pattern (for example `"{{date}}"` or `"{{date}} - {{prompt:Topic}}"`), expanded before cross-platform filename validation. Omit when empty. |

Both `default_folder` and `title_pattern` are template-only metadata fields and MUST be omitted from the instantiated entity's direct fields alongside `template_spec`, `target_entity`, and `description`.

## 3. Core Default Building Blocks (`STRAT-DOC-005`) and Optional Core Parity (`STRAT-DOC-012`)

All seven mandatory core default blocks (`text`, `heading`, `properties`, `list`, `callout`, `code`, `divider`) are Top-Level Blocks (`depth == 2` body, `<directive> <block_id> <modified_utc> { ... }`) registered under `namespace core` in `plugins/core/app-docs/rulesets/document.nom` with `applies_to document template` and `sub_blocks closed`. Optional Core and External plugins wishing to allow their blocks inside both documents and templates SHOULD declare `applies_to document template` (or `applies_to *`).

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
| `any_field` (`unique_keys true`) | `0..=256` | 1 `QuotedString` (`string`) | Each property statement `<key> "<value>"` uses a unique `NOM-LEX-003` `<directive_name>` key (`[a-zA-Z_][a-zA-Z0-9_-]*`, optional single `::`, `1..=64` ASCII bytes, matching `stratomicon-library::is_valid_directive_name`) and a `QuotedString` value supporting `STRAT-DOC-007` inline formatting and interlinks. |

### 3.4 `list` Block

Unified heterogeneous list block mixing bullet, ordered, and checkable (`unchecked` / `checked`) items freely across up to seven visual nesting levels (`depth 0..=6`) without consuming additional `document`/`template` `max_blocks` slots (`sub_blocks closed`, `unknown_fields preserve`, `max_stmts 272`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `item` | `0..=256` (Repeatable) | 3 args: `arg 1` `BareWord` (`int`, `range 0 6`, default `0`), `arg 2` `BareWord` (`enum`: `bullet` \| `ordered` \| `unchecked` \| `checked`, default `bullet`), `arg 3` `QuotedString` (`string`, default `""`) | `item <depth> <kind> "<text>"` records one list item at nesting depth `0` (top level) through `6` (maximum nested depth) with per-item kind (`bullet`, `ordered`, `unchecked`, or `checked`). Item text supports `STRAT-DOC-007` inline formatting and canonical interlinks (bounded by `NOM-VAL-002` `MAX_TOKEN_BYTES`). |

**Normative Authoring and Rendering Rules:**

1. **Deterministic Skipped-Depth Display Clamping:** When rendering a `list` block authored in Raw `.nom` or via MCP whose item depth jumps by more than `1` relative to the preceding item (or starts above `0`), UI renderers MUST clamp the displayed nesting depth to `min(6, prev_effective_depth + 1)` (with `prev_effective_depth = -1` before item `0`) without mutating the stored `.nom` AST unless the user edits the block.
2. **Per-Depth Ordered Counter and Marker Cycling:** Each effective nesting depth maintains an independent sequential counter for contiguous `ordered` siblings: nested child items of any kind MUST NOT reset a parent depth's counter, while any non-ordered sibling (`bullet`, `unchecked`, `checked`) at the same depth MUST reset that depth's ordered counter so a subsequent `ordered` run restarts at `1`. Ordered markers cycle by `depth % 3` (`decimal` `1.`, `lower-alpha` `a.`, `lower-roman` `i.`) with `tabular-nums`; bullet markers cycle `•`, `◦`, `▪` by `depth % 3`.
3. **Interactive Resting Checkboxes and Visual Hierarchy:** Resting `list` blocks SHOULD use the Borderless Prose archetype (matching `text`) with identical Display and Edit coordinates (zero layout shift), aligned marker slots, subtle vertical indent guides for `depth > 0`, strikethrough + muted ink + `--success-soft` highlight for `checked` rows, and live clickable checkboxes in both Display and Edit resting modes (toggling `unchecked` <-> `checked` optimistically without opening inline edit mode and reverting on save failure).
4. **Tree Preservation and Editing:** Indenting (`Tab`) and outdenting (`Shift+Tab`) in the inline editor MUST keep contiguous deeper descendants attached to the shifted item within `0..=6`, MUST ignore IME composition keystrokes, MUST support per-row kind switching (`Bullet` / `Numbered` / `Task`), `Shift+Enter` kind inheritance (`checked` spawning `unchecked`), quick-add controls (`+ Bullet`, `+ Numbered`, `+ Task`), uniform subtree promotion on parent removal, the `256`-item ceiling, and lossless preservation of unrecognized extra fields and sub-blocks (`NOM-EXT-001`).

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

The mandatory Core plugin `app-docs` registers nine vanilla Web Component handlers under `STRAT-PLUGIN` (`plugin_spec 0.4.0`): `stratomicon-document-view` and `stratomicon-template-view` (`entity_handler`), plus `stratomicon-text-block`, `stratomicon-heading-block`, `stratomicon-properties-block`, `stratomicon-callout-block`, `stratomicon-code-block`, `stratomicon-list-block`, and `stratomicon-divider-block` (`block_handler`).

### 3.7 `divider` Block

Horizontal visual section divider (`sub_blocks closed`, `unknown_fields preserve`, `max_stmts 16`):

- Declares zero required or named fields. Canonical serialization (`NOM-SER-002`) emits an empty Top-Level Block with zero body statements (`divider <block_id> <modified_utc> {` followed on the next line by a matching indented `}`).
- Authoring UIs MUST render a semantic horizontal rule (`<hr>`) in resting Display and Edit modes using identical borderless vertical/horizontal metrics (zero layout shift), MUST preserve unrecognized extra fields losslessly (`NOM-EXT-001`), and SHOULD persist newly added zero-field closed blocks immediately without opening an empty inline text editor while still allowing click/keyboard selection in Edit mode to access block actions (`Up`, `Down`, `Remove`, `:blockId` copy link).

### 3.8 Optional Core Block Plugin Parity (`app-media`, `app-table`, `STRAT-DOC-012`)

Optional Core plugins (`origin core`, `required false`) that contribute `.nom` blocks MUST follow the exact same rules as External plugins ([`STRAT-PLUGIN`](strat-plugin-spec.md), [ADR-0001](../decisions/0001-plugin-tiers-and-vendored-assets.md)): their rulesets compile with `(RulesetOrigin::External, plugin_id)`, declare `namespace <plugin_id>`, and prefix all block directives as `<plugin_id>::<noun>`.

- **`app-media::image` and `app-media::video` (`app-media`, `origin core`, `required false`):** Ships `plugins/core/app-media/rulesets/media.nom` (`namespace app-media`, `applies_to *`, `sub_blocks closed`, `unknown_fields preserve`, `max_stmts 16`) declaring two media blocks:
  - `app-media::image` (`block_handler bh-image` -> `<stratomicon-image-block>`; fields `src`, `alt`, `caption`, `align`, `width`, `backdrop`): renders images strictly through `<img>` (never raw inline SVG DOM injection) in a Canonical Framed Block Card (`nom.onRegisterCardChrome("framed")`) with an existing-vault picker without inline import, resting `Open` via `shell.openVaultFile`, and lossless `NOM-EXT-001` preservation.
  - `app-media::video` (`block_handler bh-video` -> `<stratomicon-video-block>`; fields `src`, `caption`, `align`, `width`, `backdrop`, `loop`, `muted`, `poster`, `start`, `end`): renders supported vault videos (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.mkv`) inside a Canonical Framed Block Card as a lightweight click-to-load poster facade (using optional `poster` vault image or central `context.thumbnails` with zero eager `<video>` preloading), mounts `<video controls playsinline preload="metadata">` on user play click with optional `start`/`end` offset clamping (`0..=86400` seconds) and single-active-video playback per document, includes a searchable vault video picker, resting `Open` via `shell.openVaultFile`, and lossless `NOM-EXT-001` preservation.
- **`app-table::table` and `app-table::query` (`app-table`, `origin core`, `required false`, zero WASM, zero `ui_slot`, `permissions file:read`):** Ships `plugins/core/app-table/rulesets/table.nom` (`namespace app-table`) declaring two `applies_to *` blocks (`sub_blocks closed`, `unknown_fields preserve`):
  - `app-table::table` (`block_handler bh-table` -> `<stratomicon-table-block>`): static Markdown/Obsidian-style table with optional `caption`, optional `header` (`cardinality 0 1`, `1..=64` cells; omitted for header-less tables such as two-column infoboxes), optional `align` (`left | center | right`, omitted when all columns are `left`), and `0..=512` `row` statements (`1..=64` cells). Cell strings support full `STRAT-DOC-007` inline formatting and canonical `[[...]]` interlinks, fresh unsaved empty blocks expand in Edit mode to `2` columns by (`1` header + `1` body row), and resting view renders a Canonical Framed Block Card (`nom.onRegisterCardChrome("framed")`) with one-click Markdown copy.
  - `app-table::query` (`block_handler bh-query` -> `<stratomicon-query-table-block>`): embedded live vault query table (`caption`, optional `view_ref` `<plugin_id>:<view_id>`, `target entities | blocks`, `entity_type`, `block_type`, `path_prefix`, `links_to`/`linked_from` supporting `self`/`$self` or 10-char Base62 entity IDs, `0..=16` `where` filters, `0..=32` `column` declarations with `<block_directive>.<field>` projection such as `properties.typ`, `0..=4` `sort` clauses, and `limit 1..=200`). Executes entity-blind `VaultQuery` (with `select_block_fields`) in resting view, renders clickable entity navigation, sorting, quick filter, pagination, and Markdown copy, and refreshes via lifecycle-scoped `NomPluginContext.onEvent`.
- **Display Labels:** Authoring UIs (`app-docs`) strip the `<plugin_id>::` prefix in display labels (for example `"Image"` for `app-media::image`, `"Video"` for `app-media::video`, `"Table"` for `app-table::table`, `"Query"` for `app-table::query`) whenever unambiguous across active rules, appending `(<plugin_id>)` only when two active plugins share the same local noun.

## 4. Lossless Preservation, Inline Syntax, Instantiation, and Fixed Blocks

### 4.1 Lossless Preservation, External Extension, and Disabled-Block Degradation (`STRAT-DOC-006`)

1. **Unknown Fields:** Because `document`, `template`, and core blocks set `unknown_fields preserve`, authoring UIs MUST retain any unrecognized direct Entity fields and unrecognized direct Block fields verbatim (preserving exact `BareWord` vs. `QuotedString` token forms per `NOM-MODEL-003`) when editing known fields.
2. **Unknown and Plugin Blocks:** Authoring UIs MUST preserve any unrecognized or external-plugin Top-Level Block (including its `<block_id>`, `<modified_utc>`, child fields, and recursive Nested Sub-Blocks up to `depth == 8`) across edits, reordering, and saves.
3. **Disabled Optional Block Degradation (`NOM-EXT-001`, `STRAT-RULESET-016`):**
   - When an optional Core or External block plugin (such as `app-media` or `app-table`) is disabled, its ruleset and `block_handler` are excluded from active compilation and the Add block bar.
   - Existing `.nom` blocks using that directive (such as `app-media::image`) remain Layer-1-valid, indexed, and synced (`NOM-EXT-001`), and MUST be **strictly non-processable in visual Display mode**: the workspace displays a read-only notice card (`"Plugin disabled"` / `"Dependency missing"` with `"Open plugin settings"` and read-only field summary), refuses click-to-edit and programmatic `startInlineEdit`, and omits `"Edit block"` from the block context menu. Users may still inspect or edit the block losslessly in Raw `.nom` mode.

### 4.2 Minimal Inline Formatting, External Links, and Forward-Link Workflow (`STRAT-DOC-007`)

String values parsed for rich display and link indexing (excluding verbatim `code.body` in UI presentation) follow a single-pass `O(N)` linear scanner bounded by `MAX_INLINE_SPANS = 512` spans per field string (cumulative outer plus depth-1 nested child spans; any remainder after span `511` emits as a single plain-text tail span):

| Syntax | Rendered Role | Exact Rule |
| :--- | :--- | :--- |
| `**text**` | Bold | Non-empty inner span closed by `**` on the same string; unclosed or empty `****` stays literal plain text. |
| `*text*` | Italic | Non-empty inner span opened by single `*` (not `**`) and closed by `*`; unclosed `*` stays literal plain text. |
| `~~text~~` | Strikethrough | Non-empty strikethrough span closed by `~~` (rendered as `<del>`). Single `~` never triggers formatting; unclosed or empty `~~~~` stays literal `~~`. |
| `==text==` | Highlight | Non-empty highlight span closed by an exact `==` pair (rendered as `<mark class="nom-highlight">` using Tier 2 `--warn-soft` and inherited text ink). Both opening and closing `==` MUST be exact two-character runs (never part of `===` or longer) and MUST be flanked internally by non-whitespace scalars so prose equality expressions (`a == 1 and b == 2`, `a === b`, `====`) remain literal plain text. |
| `` `code` `` | Inline code | Non-empty literal code span enclosed in single backticks (strictly verbatim; never parses nested links or formatting); unclosed `` ` `` stays literal plain text. |
| `[[<node_address>]]` | Canonical interlink | `<node_address>` MUST satisfy `NOM-ADDR-001` (`<10-char Base62 entity_id>[:<block_id>]*`, `0..=7` safe-ASCII `<block_id>` segments, `<= 465` bytes). Rejects legacy `#` separators, newlines, nested `[[`, or invalid IDs as literal plain text. |
| `[[<node_address>\|<label>]]` | Labeled interlink | Same `<node_address>` rules plus non-blank trimmed explicit display label `<label>` after the first `\|`. Visual renderers MUST display `<label>` verbatim without appending ` :<block_id>` (preserving ` :<block_id>` only for unlabeled block links and retaining `<entity_id>:<block_id>` on element tooltips). |
| External `url` link | External URL | `[label](http(s)://...)` and bare `http(s)://...` (`<= 2048` UTF-8 bytes, no `@` userinfo, controls, backslashes, or `BiDi`). |
| External `local_path` link | Local path (reveal-only) | `[label](file:///...)`, bare `file:///...`, and explicit `[label](/abs/path)`, `[label](~/path)`, `[label](C:/path)` / `[label](C:\path)` (rejecting `..` traversal, UNC prefixes `//`/`\\`, non-local `file://host/...`, controls, and `BiDi`, and never autolinking bare `/foo/bar` prose). |

- **Authoring Controls:** Authoring UIs (`app-docs`) expose `Strikethrough` (`Ctrl+Shift+X`) and `Highlight` (`Ctrl+Shift+H`) alongside `Bold`, `Italic`, `Code`, and `Link` in the inline formatting toolbar and editor context menu.
- **Links Inside Formatting Containers (`**...**`, `*...*`, `~~...~~`, `==...==`):** Formatted spans hold bounded non-formatting child spans (depth `1`, cumulative outer plus child cap `MAX_INLINE_SPANS = 512`), supporting nested canonical `[[...]]` interlinks and external links while keeping inline code (`` `...` ``) strictly verbatim and disallowing cross-nesting across formatting delimiters. Core SQLite indexing (`extract_plain_text_and_links`) MUST extract nested `[[...]]` interlinks into `links` and strip formatting delimiters into clean `FTS5` plain text.
- **External Link Routing:** Activation of `url` and `local_path` links routes through the Shell's authoritative `shell.openExternalLink(kind, target, options)` and local per-device `link-handling` overrides ([`STRAT-CONFIG`](strat-config-spec.md), [`STRAT-PLUGIN`](strat-plugin-spec.md)), with OS local-path handling strictly reveal-only in the OS file manager (never executing files).
- **Display vs. Storage Separation:** Stored `.nom` text ALWAYS holds immutable Base62 `<node_address>` values. When `|<label>` is omitted, UI renderers resolve the target entity's current filename-stem title from the disposable `SQLite` index (falling back to `<node_address>` when unresolved). Renaming or moving a target `.nom` file updates rendered labels automatically without mutating referencing `.nom` files.
- **Canonical Forward-Link Workflow and Importer Contract ([ADR-0003](../decisions/0003-forward-link-workflow.md)):**
  - Stored `.nom` text MUST NOT introduce a separate unresolved or planned title-link syntax; every inline interlink stays a canonical `NOM-ADDR-001` Base62 address (`[[<node_address>[|<label>]]]`).
  - Authoring UIs (`app-docs`) support forward linking via one-click stub-entity creation in `[[` autocomplete: selecting `Create "<title>"` persists a minimal valid `document` entity (`doc_spec 0.1.0`, zero blocks, bare titles targeting vault root `<title>.nom`, explicit `folder/<title>` targeting `folder/<title>.nom`) via `create_entity` without navigating away, then inserts `[[<entity_id>]]`.
  - Vault importers encountering unresolved wikilink targets MUST materialize deduplicated minimal `document` stub entities via `create_entity` in a first pass and emit canonical `[[<entity_id>[|<label>]]]` interlinks in a second pass.
  - Links targeting deleted or absent Base62 IDs remain non-destructive broken-link indicators (`.nom-link-broken`, reporting `<entity_id> (missing)` when unlabeled) without recreating or reusing deleted IDs.

### 4.3 Client-Side Template Instantiation, Placeholders, and Apply-to-Existing (`STRAT-DOC-008`)

Because `stratomicon-core` is strictly entity-blind, instantiating a new entity from a `template` is performed by the authoring client (`app-docs` UI, external plugin, or MCP client) using `get_entity`, `get_active_schema`, and `create_entity`:

1. Read the source `template` `FileNode` via `get_entity(template_id)`.
2. Determine `target_directive` from the template's `target_entity` direct field (falling back to `"document"` when absent or not a valid `NOM-LEX-003` directive name).
3. Scaffold initial direct fields for `target_directive` from `ActiveSchema` defaults (omitting template-only metadata fields `template_spec`, `target_entity`, `description`, `default_folder`, and `title_pattern`):
   - When `target_directive` is `"document"`, set `doc_spec 0.1.0` and `template <template_entity_id>`.
   - Copy ordered `tags` from `template.tags` when non-empty (after optional placeholder expansion).
4. Clone every Top-Level Block from `template.blocks` in declared order (preserving all core blocks, external plugin blocks, header `attributes` such as `fixed=top` / `fixed=bottom` / `fixed=lock`, exact `ArgumentToken` forms, unknown fields, and recursive Nested Sub-Blocks):
   - Allocate a fresh sibling-unique 6-character Base62 `<block_id>` (`NOM-ID-001` / `NOM-ID-002`) for each cloned Top-Level Block so instantiated blocks never inherit template block IDs (`tpl-*` or otherwise), and set `modified = null` so `CoreApi::create_entity` stamps `now_utc`.
5. Copy `template.entity.attributes` (including `fixed=all` when declared) losslessly onto the creation request and call `CoreApi::create_entity` with `{ attributes, directive: target_directive, relative_path, title, fields, blocks }`. Core allocates a vault-unique 10-char Base62 `<entity_id>`, stamps `now_utc` on the Entity and every Top-Level Block, validates against active `STRAT-RULESET` rules, persists canonical `NOM 1.0.0`, and indexes the new entity.

#### Deterministic Client-Side Placeholder Expansion

Client-side template instantiation and template application expand `{{...}}` tokens using a deterministic single-pass `O(N)` linear scanner (no backtracking regexes) without mutating the source `template` file:

1. **Built-In Placeholders:** Local system calendar time is used for human-facing date/time tokens; strict UTC is used for `{{utc}}`:
   - `{{title}}`: Instantiated or target entity filename-stem title.
   - `{{date}}`: Local calendar date `YYYY-MM-DD`.
   - `{{time}}`: Local 24-hour time `HH:MM`.
   - `{{datetime}}`: Local `YYYY-MM-DD HH:MM`.
   - `{{utc}}`: Strict `NOM-TYPE-001` UTC timestamp `YYYY-MM-DDTHH:MM:SSZ`.
   - `{{year}}`, `{{month}}`, `{{day}}`: Zero-padded local `YYYY`, `MM`, `DD`.
   - `{{weekday}}`: English local weekday name (`Monday` through `Sunday`).
   - `{{week}}`: ISO-8601 week identifier `YYYY-Www`.
   - `{{date+Nd}}` / `{{date-Nd}}`: Local `YYYY-MM-DD` offset by `+N` or `-N` calendar days (`1 <= N <= 3650`).
   - `{{folder}}`: Normalized vault-relative parent folder of the instantiated or target entity (`""` at vault root).
   - `{{template}}`: Filename-stem title of the source template entity.
   - `{{cursor}}`: Expands to `""`; authoring UIs SHOULD focus the first cloned block that contained `{{cursor}}` when opening the instantiated entity in Edit mode.
2. **Custom Prompt Variables (`{{prompt:<label>}}`, `{{prompt:<label>|<default>}}`):**
   - Clients scan `default_folder`, `title_pattern`, starter `tags`, and eligible block/sub-block `QuotedString` fields in declaration order, extracting unique prompt variables keyed by trimmed `<label>` (`1..=64` Unicode scalars, capped at `MAX_TEMPLATE_PROMPTS = 32`).
   - Repeated occurrences of the same `<label>` prompt the user once and substitute the entered value everywhere. If no user value is supplied (such as headless or declarative instantiation), `<default>` (or `""`) is substituted.
3. **Escaping, Verbatim `code` Exemption, and Bounds:**
   - Prefixing with a single backslash (`\{{...}}`) emits literal `{{...}}` without expanding.
   - Unrecognized `{{...}}` tokens remain literal plain text.
   - Expansion applies to `QuotedString` arguments across cloned Top-Level Blocks, recursive Nested Sub-Blocks (up to depth `8`), and starter `tags`.
   - Verbatim `code` blocks (`block.directive == "code"`, all fields including `language` and `body`) MUST NOT expand `{{...}}` placeholders or extract `{{prompt:...}}` variables, preserving `STRAT-DOC-005` verbatim snippet semantics.
   - Authoring UIs MAY offer an optional toggle (enabled by default) to disable placeholder expansion when applying a template to an existing entity.
   - Expanded strings MUST satisfy Layer 1 lexical safety (`NOM-LEX-001`, `NOM-VAL-002` `MAX_TOKEN_BYTES`) before persistence; expanded tags exceeding `256` scalars or becoming empty are omitted cleanly.

#### Applying a Template to an Existing Entity and Stub Hydration ([ADR-0003](../decisions/0003-forward-link-workflow.md))

Authoring clients (`app-docs`) support applying any compatible `template` (`target_entity == active_entity.directive`) to an already-existing `.nom` entity, with streamlined one-click hydration for empty / forward-link stub entities (`block_count == 0`):

1. **Identity and Metadata Preservation:** Applying a template MUST preserve `entity.id`, `entity.directive`, `aliases`, incoming backlinks, and unrecognized direct fields (`NOM-EXT-001`).
2. **Fresh Block IDs and Tombstone Safety (`NOM-SYNC-008`):** Every cloned Top-Level Block MUST receive a fresh sibling-unique 6-character Base62 `<block_id>` disjoint from all live block IDs (at any depth) and all active `deleted` tombstones in the target entity, with `modified = null`.
3. **Insertion Modes:** Clients default to non-destructive `append` (adding cloned blocks after existing blocks), MAY omit the insertion-mode selector when `block_count == 0`, and MAY offer `prepend` (before existing blocks) and explicit `replace` (replacing existing blocks so `NOM Sync` records proper tombstones for removed blocks) on non-empty entities.
4. **Tags and Provenance:** Starter `tags` (after optional placeholder expansion) merge into existing tags with deduplication when enabled. Direct field `template <template_id>` is set ONLY when the target entity schema supports `template` (`entity_id`) and the target entity does not already declare `template`.
5. **One-Click Empty-Stub Bar (`block_count == 0`):** When an open non-template `.nom` entity has zero blocks, no active OCC conflict, is not in Raw `.nom` view, and at least one compatible template exists, `app-docs` displays an inline template bar in both Display and Edit modes featuring up to `6` compatible quick-pick template chips (with optional `default_folder/` hints) plus `"Apply template..."`. Clicking a prompt-free quick chip applies the template immediately; clicking a quick chip containing `{{prompt:...}}` variables opens the `"Apply template..."` dialog pre-selected to that template. After persisting blocks, the client switches to Edit mode and focuses the first editable applied block (`{{cursor}}` block when editable, otherwise the first editable block skipping `divider` and unrecognized/disabled blocks).
6. **Target Folder Relocation (`default_folder`) and Collision Fallback:** When the applied template declares a valid `default_folder` that differs from the entity's current folder, applying the template moves the entity to `<expanded_default_folder>/<filename>.nom` via OCC-guarded `CoreApi::move_entity` (enabled by default on one-click chips and default-checked in the `"Apply template..."` dialog, where the user can uncheck it), expanding `{{folder}}` against the effective destination folder. Because interlinks store immutable Base62 IDs (`NOM-ADDR-001`), relocation preserves the entity's ID and all incoming backlinks without rewriting referring notes. If a case-insensitive path collision exists across indexed entities or vault files, if the destination exceeds `1024` UTF-8 bytes, or if the move fails, the client MUST still persist the applied template blocks in place without overwriting the colliding file and report an informative notice.
7. **Atomic Save and Undo:** Block persistence executes via a single OCC-guarded `save_entity` mutation (`NOM-SYNC-003`) so undo history (`Ctrl+Z`) reverts the applied template blocks in one step.
8. **Interaction with Fixed Blocks (`STRAT-DOC-013`):** Template application respects existing target fixed constraints and propagates template `fixed` attributes deterministically per `STRAT-DOC-013` #5.

### 4.4 Fixed Blocks and Locked Document Structure (`STRAT-DOC-013`)

`STRAT-DOC` assigns first-party visual-authoring layout protection semantics to the unprefixed `NOM Base 1.0.0` header attribute key `fixed` (`NOM-MODEL-002`, `NOM-LEX-003`). `stratomicon-core`, `stratomicon-ruleset`, and `NOM Sync 1.0.0` remain strictly rule-blind to `fixed` values; enforcement lives purely in authoring UIs (`app-docs`) while preserving lossless round-tripping across storage, sync, MCP, and Raw `.nom` editing.

#### 1. Recognized Values and Lossless Extension Safety

| Target Node | Attribute | Visual Edit Mode Meaning (Non-`template` Entities) |
| :--- | :--- | :--- |
| Root Entity (`depth == 1`) | `fixed=all` | Locks the entity's Top-Level Block layout: adding, inserting, pasting, moving, dragging, cutting, or removing Top-Level Blocks is forbidden. Content inside supported Top-Level Blocks remains editable. |
| Top-Level Block (`depth == 2`) | `fixed=top` | Pins the block in the top zone: the block cannot be moved, dragged, cut, or removed, and no block may be inserted or moved into any gap above it (`gap <= i`). |
| Top-Level Block (`depth == 2`) | `fixed=bottom` | Pins the block in the bottom zone: the block cannot be moved, dragged, cut, or removed, and no block may be inserted or moved into any gap below it (`gap >= i + 1`). |
| Top-Level Block (`depth == 2`) | `fixed=lock` | Locks the block in place: the block cannot be moved, dragged, cut, or removed, while free blocks may still be inserted or moved into allowed gaps above (`gap == i`) and below (`gap == i + 1`). |

- **Unrecognized Values and Other Attributes (`NOM-EXT-001`):** Any unrecognized `fixed` value (for example `fixed=future_mode`) and any other Entity or Top-Level Block header attribute (such as `<plugin_id>::<key>=<value>`) MUST NOT trigger an error, MUST be treated as unconstrained by `STRAT-DOC-013`, and MUST be preserved losslessly across edits, template instantiation, and saves.
- **Content Remains Editable:** Neither entity `fixed=all` nor block `fixed=top | bottom | lock` prevents editing field values inside supported Top-Level Blocks, renaming the entity file, editing tags or aliases, or copying block content, interlinks, or blocks.

#### 2. Deterministic Gap and Zone Geometry

For a non-`template` entity with `N` ordered Top-Level Blocks `B[0 .. N - 1]` and `N + 1` insertion gaps `gap 0 .. N` (where `gap k` inserts immediately before `B[k]`, `gap 0` precedes `B[0]`, and `gap N` appends after `B[N - 1]`):

- When `entity.attributes.fixed == "all"`, the allowed insertion gap set is **empty**.
- Otherwise:
  - `min_allowed_gap = max({ i + 1 | 0 <= i < N and B[i].attributes.fixed == "top" } U { 0 })`.
  - `max_allowed_gap = min({ i | 0 <= i < N and B[i].attributes.fixed == "bottom" } U { N })`.
  - An insertion gap `g` (`0 <= g <= N`) is **allowed** if and only if `min_allowed_gap <= g <= max_allowed_gap`.
- **Contradictory Raw `.nom` Fail-Closed Rule:** If a file hand-edited in Raw `.nom` or synced externally places a `fixed=bottom` block before a `fixed=top` block so that `min_allowed_gap > max_allowed_gap`, the allowed gap set is empty (`0` allowed gaps); authoring UIs MUST fail closed on insertions without crashing and allow Raw `.nom` repair.
- **Empty Middle Zone Between `top` and `bottom`:** When `B[0 .. k - 1]` are `fixed=top` and `B[k .. N - 1]` are `fixed=bottom`, `min_allowed_gap == k == max_allowed_gap`, leaving exact `gap k` open for inserting blocks between the fixed header and fixed footer.
- **Default Append and Workspace Paste Target:** When at least one insertion gap is allowed (`min_allowed_gap <= max_allowed_gap`), default bottom-bar block addition (`Add block:`) and untargeted workspace block paste (`Ctrl+V`) MUST insert at `max_allowed_gap` (the end of the editable zone, directly above any `fixed=bottom` suffix). When zero gaps are allowed, bottom-bar block addition is hidden and untargeted block insertion is rejected.

#### 3. Move, Drag, Delete, and Clipboard Rules (Non-`template` Entities)

- **Deletion and Cut:** A Top-Level Block `B[i]` may be removed or cut if and only if `entity.attributes.fixed != "all"` and `B[i].attributes.fixed` is NOT in `{ "top", "bottom", "lock" }`. Post-commit clipboard cut removal MUST re-verify this invariant before deleting `B[i]`.
- **Move and Drag Reorder:** Moving `B[source]` to target index `dest` (`0 <= source < N`, `0 <= dest < N`, `dest != source`) is permitted if and only if:
  1. `entity.attributes.fixed != "all"` and `B[source].attributes.fixed` is NOT in `{ "top", "bottom", "lock" }`; and
  2. The resulting insertion gap `g = (dest < source) ? dest : dest + 1` satisfies `min_allowed_gap <= g <= max_allowed_gap`.
  Drag controllers MUST clamp visual drop indicators to `[min_allowed_gap, max_allowed_gap]` and omit drag handles on immovable blocks.
- **Copy and Paste:** Copying a fixed block (`Ctrl+C`, context menu, or block toolbar) MUST remain allowed. When pasting blocks (`stratomicon/nom-blocks`) into a non-`template` entity, authoring UIs MUST validate the target insertion gap against `min_allowed_gap <= g <= max_allowed_gap` and MUST strip the `fixed` header attribute from pasted copies (preserving all other header attributes) so pasted blocks do not accidentally create undeletable or zone-trapping blocks.

#### 4. Template Authoring vs. Document Enforcement and Raw `.nom` Escape Hatch

- **`template` Entities Are Blueprint Authors:** When `entity.directive == "template"`, authoring UIs MUST NOT restrict adding, inserting, moving, dragging, cutting, pasting, or removing blocks, and MUST expose full Edit-mode controls to set, change, and clear `entity.attributes.fixed = "all"` and per-block `fixed = top | bottom | lock` attributes.
- **One-Way Lock on Non-`template` Entities:** On non-`template` entities in visual Edit mode, authoring UIs MAY allow setting `fixed` (`top`, `bottom`, or `lock`) on a currently unfixed block when `entity.attributes.fixed != "all"`, and MUST NOT provide a visual Edit-mode unlock control to remove or alter an already-set `fixed` constraint (`entity.attributes.fixed == "all"` or block `fixed=top | bottom | lock`).
- **Raw `.nom` Escape Hatch:** Users can always inspect, add, modify, or remove `fixed` header attributes in Raw `.nom` mode (or via MCP/direct file edit), and undo recent local saves via standard document history (`Ctrl+Z`).
- **Display Mode Hygiene:** Resting Display (read-only) mode MUST NOT clutter prose with edit-only lock toolbars; Edit mode surfaces subtle fixed indicators (`Pinned top`, `Pinned bottom`, `Locked`, `Structure locked`) and disables disallowed toolbar, gutter, and context-menu actions.

#### 5. Template Instantiation, Save-as-Template, and Apply-to-Existing Transfer

- **Create from Template (`STRAT-DOC-008`) and Save as Template:** Both workflows MUST copy `entity.attributes` (including `fixed=all`) and every Top-Level Block's `attributes` (including `fixed=top | bottom | lock`) losslessly to the newly created entity or template.
- **Apply Template to Existing Entity:**
  1. If the target entity already declares `fixed=all`, template application MUST be rejected in visual UI.
  2. If the target entity is empty (`blocks.length == 0`) or `mode == "replace"` on a target with zero fixed blocks, cloned template blocks keep their `fixed` attributes verbatim and `template.entity.attributes` (including `fixed=all`) is merged onto the target entity (preserving existing target `entity.attributes` keys not overwritten by the template and enforcing `NOM-VAL-002` `MAX_HEADER_ATTRS = 16`).
  3. If the target entity contains any fixed block (`fixed=top | bottom | lock`), `mode == "replace"` MUST be rejected.
  4. On a non-empty target entity (`blocks.length > 0`) under `mode == "append"` or `mode == "prepend"`, cloned blocks MUST be inserted at `max_allowed_gap` (`append`) or `min_allowed_gap` (`prepend`, rejected when `min_allowed_gap > max_allowed_gap`), `template.entity.attributes.fixed == "all"` MUST NOT be copied onto the target entity, and incoming `fixed=top` / `fixed=bottom` attributes on inserted blocks MUST be stripped (while retaining `fixed=lock` and non-`fixed` attributes) so pre-existing blocks are never trapped retroactively.

## 5. Sync Authoring, Universal Indexing, and Validation Boundary

### 5.1 Sync-Aware Authoring (`STRAT-DOC-009`)

Every save of a `document` or `template` (or any other vault entity) passes through `stratomicon-core`'s universal rule-blind `NOM Sync 1.0.0` Sync-Aware Writer:

- **Strict Isolation (`NOM-SYNC-003`, `NOM-SYNC-005`):** Editing a single Top-Level Block's payload or header `attributes` (such as `fixed`) advances ONLY that block's `<modified_utc>` (`max(now_utc, prev + 1s)`). Editing Entity header `attributes` (such as `fixed=all`), direct Entity fields, or adding, removing, or reordering Top-Level Blocks advances ONLY `Entity.modified`. Unchanged units preserve `<modified_utc>` verbatim.
- **Tombstones (`NOM-SYNC-007`, `NOM-SYNC-008`):** Removing a Top-Level Block records `block <block_id> <deleted_at>` in `deleted`, where `<deleted_at> = max(now_utc, block.modified + 1 second)` (`NOM-SYNC-007` #3, failing with `InvalidTimestamp` on timestamp overflow). Active Tombstone Protection (`NOM-SYNC-008` #5) forbids reusing an active tombstoned `<block_id>` or stripping its active tombstone. Every save prunes expired tombstones using effective `sync.tombstone_retention_days` (`1..=3650`, default `30` days in `STRAT-CONFIG 0.9.0`) without advancing `Entity.modified`.
- **Identity Immutability (`NOM-SYNC-003` #3):** In-place structured saves (`save_entity`) and ID-bound raw saves (`save_raw_nom`) MUST reject attempts to mutate `<entity_id>` (`EntityIdMismatch`) or `<entity_directive>` (`EntityDirectiveMismatch`).

### 5.2 Universal Disposable `SQLite` Index Parity (`STRAT-DOC-010`)

`stratomicon-core` indexes `document`, `template`, and all other Layer-1-valid `.nom` files identically into disposable `<app_local_data_dir>/vaults/<vault_id>/index.sqlite3` (`INDEX_SCHEMA_VERSION = 7`, bounded by `MAX_VAULT_FILES = 250_000` and `MAX_SEARCH_RESULTS = 200`) using chunked `rayon` parallel scanning:

- **`entities`:** `(id, relative_path, relative_path_lower, directive, title_plain, modified, block_count, file_mtime_ns, file_size_bytes)` enforcing vault-wide Base62 `<entity_id>` uniqueness (`NOM-ID-002`) and backed by the covering `idx_entities_relative_path_lower` index for case-insensitive path lookups.
- **`entity_fields`:** Direct Entity fields (`doc_spec`, `template`, `tags`, `aliases`, `template_spec`, `target_entity`, `description`, `default_folder`, `title_pattern`, and any external plugin Entity field), bounded per file (`MAX_INDEXED_ENTITY_FIELDS = 256`).
- **`blocks` and `block_fields`:** Top-Level Blocks and recursive Nested Sub-Blocks with projected plain text and field rows (`MAX_INDEXED_BLOCK_FIELDS_PER_FILE = 8_192`, `MAX_INDEXED_VALUE_BYTES = 1_024` UTF-8-safe search truncation without altering disk `.nom` files).
- **`entity_search_fts`:** `FTS5` trigram search table indexing lowercased `relative_path`, `title_plain`, `directive`, and single-copy untruncated entity/block body text (`MAX_FTS_BODY_BYTES = 131_072` per entity). Short 1-2 character queries search pre-lowercased columns so Unicode case-folding matches consistently with `FTS5` trigram queries.
- **`links`:** Outgoing links and incoming backlinks (`MAX_INDEXED_LINKS_PER_FILE = 2_048`) extracted uniformly without hardcoding block names:
  1. `Inline` links: every `[[<node_address>[|<label>]]]` in any `QuotedString` field across Entity, Top-Level Blocks, and Nested Sub-Blocks (performed rule-blindly across all blocks at Layer 1, independent of UI verbatim rendering of `code.body`);
  2. `FieldRef` links: every `BareWord` argument whose active `STRAT-RULESET 0.5.0` slot type is `entity_id` or `node_address` (automatically indexing `document.template`, `acme_card.related`, etc.).
- **WAL-coherent caches, subgraph queries, and safe off-lock rebuilds:** Stats and vault link-graph totals use `PRAGMA data_version`-keyed WAL-coherent caches, global and local `N`-hop link-graph queries filter and limit edges directly in `SQLite`, and `CoreBridge::repair_index` full-rebuild escalations execute staging rebuilds off the writer lock with RAII panic-unwind cleanup guards. Deleting `index.sqlite3` and rebuilding from `.nom` files on disk MUST reproduce identical index state.

### 5.3 Layered Validation Policy and Schema Introspection (`STRAT-DOC-011`)

- **Structured Authoring Writes (`create_entity`, `save_entity`):** When the active `CompiledRegistry` contains a matching `entity_rule` (`EntityValidationStatus::Matched`), Layer 2 `ValidationReport` errors (`severity == Error` or `truncated == true`) MUST reject the structured write (`SchemaValidationFailed`), preventing malformed plugin or MCP mutations. `Warning` diagnostics and `UnrecognizedEntity` (when `app-docs` or an external plugin is disabled) remain permitted.
- **Raw Authoring, Reads, Indexing, and Sync:** `open_vault_file`, `get_entity`, `validate_raw_nom`, ID-bound `save_raw_nom` (for existing entities), path-bound `save_raw_nom_file` (for repairing Layer-1-invalid `.nom` files), `SQLite` indexing, and `NOM Sync` MUST stay strictly Layer-1-gated and non-blocking on Layer 2 diagnostics (`STRAT-RULESET-013`). `ValidationReport` is returned alongside loaded entities and raw validation results so editors highlight schema violations without locking Raw mode (only hard Layer 1 or `DuplicateEntityId` errors lock Raw mode).
- **Schema Introspection:** Active `CompiledRegistry` rules are exposed read-only via `CoreApi` -> `stratomicon-protocol` (`ActiveSchemaDto`) -> Tauri IPC (`get_active_schema`), HTTP (`GET /api/schema`), MCP (`stratomicon://schema`), and `frontend/transport.js` so UIs and AI agents dynamically discover `document`, `template`, core blocks, and any active external plugin schemas.

## Appendix A: Normative Rule ID Index (`STRAT-DOC-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `STRAT-DOC-001` | Normative Conventions, Dependencies, and Rule Identifiers | [Section 1.2](#12-normative-conventions-dependencies-and-rule-identifiers-strat-doc-001) |
| `STRAT-DOC-002` | Conformance Roles | [Section 1.3](#13-conformance-roles-strat-doc-002) |
| `STRAT-DOC-003` | `document` Entity Schema and `aliases` | [Section 2.1](#21-document-entity-schema-and-aliases-strat-doc-003) |
| `STRAT-DOC-004` | `template` Entity Schema | [Section 2.2](#22-template-entity-schema-strat-doc-004) |
| `STRAT-DOC-005` | Core Default Building Blocks | [Section 3](#3-core-default-building-blocks-strat-doc-005-and-optional-core-parity-strat-doc-012) |
| `STRAT-DOC-006` | Lossless Preservation, External Extension, and Disabled-Block Degradation | [Section 4.1](#41-lossless-preservation-external-extension-and-disabled-block-degradation-strat-doc-006) |
| `STRAT-DOC-007` | Minimal Inline Formatting, External Links, and Forward-Link Workflow | [Section 4.2](#42-minimal-inline-formatting-external-links-and-forward-link-workflow-strat-doc-007) |
| `STRAT-DOC-008` | Client-Side Template Instantiation, Placeholders, and Apply-to-Existing | [Section 4.3](#43-client-side-template-instantiation-placeholders-and-apply-to-existing-strat-doc-008) |
| `STRAT-DOC-009` | Sync-Aware Authoring | [Section 5.1](#51-sync-aware-authoring-strat-doc-009) |
| `STRAT-DOC-010` | Universal Disposable `SQLite` Index Parity | [Section 5.2](#52-universal-disposable-sqlite-index-parity-strat-doc-010) |
| `STRAT-DOC-011` | Layered Validation Policy and Schema Introspection | [Section 5.3](#53-layered-validation-policy-and-schema-introspection-strat-doc-011) |
| `STRAT-DOC-012` | Optional Core Block Plugin Parity | [Section 3.8](#38-optional-core-block-plugin-parity-app-media-app-table-strat-doc-012) |
| `STRAT-DOC-013` | Fixed Blocks and Locked Document Structure | [Section 4.4](#44-fixed-blocks-and-locked-document-structure-strat-doc-013) |
| `STRAT-DOC-TRACE-001` | Normative Rule ID Index | [Appendix A](#appendix-a-normative-rule-id-index-strat-doc-trace-001) |

## Appendix B: Canonical Core Ruleset and Worked Examples *(Informative)*

All examples below conform byte-for-byte to `NOM Base 1.0.0` Canonical Serialization (`NOM-SER-002`).

### B.1 Canonical Core Ruleset (`plugins/core/app-docs/rulesets/document.nom`)

```text
NOM 1.0.0

ruleset 4dOcRmRs01 2026-12-27T00:00:00Z {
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
                length 1 256
            }
        }
        field aliases {
            name aliases
            cardinality 0 1
            description "Optional ordered alternate lookup names for Quick Switcher and interlink autocomplete."
            arg rest {
                type string
                min_args 1
                max_args 64
                length 1 128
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
                length 1 256
            }
        }
        field default-folder {
            name default_folder
            cardinality 0 1
            description "Optional default vault folder path for instantiated entities."
            arg 1 {
                type string
                length 1 256
            }
        }
        field title-pattern {
            name title_pattern
            cardinality 0 1
            description "Optional starter filename pattern with template placeholders."
            arg 1 {
                type string
                length 1 200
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

    block_rule blk-list 2026-12-27T00:00:00Z {
        directive list
        applies_to document template
        description "Hierarchical list block mixing bullet, ordered, and checkable items."
        sub_blocks closed
        unknown_fields preserve
        max_stmts 272
        field item {
            name item
            cardinality 0 256
            description "Single list item pairing nesting depth (0 to 6), item kind (bullet, ordered, unchecked, checked), and inline-formatted text."
            arg 1 {
                type int
                range 0 6
                default 0
            }
            arg 2 {
                type enum
                values bullet ordered unchecked checked
                default bullet
            }
            arg 3 {
                type string
                default ""
            }
        }
    }

    block_rule blk-divider 2026-12-27T00:00:00Z {
        directive divider
        applies_to document template
        description "Horizontal visual section divider."
        sub_blocks closed
        unknown_fields preserve
        max_stmts 16
    }
}
```

### B.2 Canonical `document` Example

```text
NOM 1.0.0

document 4wElC0mE1a 2026-12-27T12:00:00Z {
    doc_spec 0.1.0
    template 7tPlN0tE1a
    tags "guide" "core"
    aliases "Rat von Alkara" "Space Marines"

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

    list b7lSt1 2026-12-27T12:00:00Z {
        item 0 unchecked "**Unpack hardware** and verify serial number `SN-2026-X`"
        item 1 unchecked "Check accessory kit (*manual*, `power cable`, ~~adapter v1~~)"
        item 1 checked "Inspect chassis for transport damage"
        item 0 unchecked "**Connect network and power** (`VLAN 10`)"
        item 1 ordered "Plug primary uplink cable into **Port 1** (`eth0`, `10 Gbps`)"
        item 1 ordered "Plug redundant uplink cable into **Port 2** (`eth1`, `10 Gbps`)"
        item 0 checked "Initial power-on test passed (==GREEN==)"
    }

    divider b8dIv1 2026-12-27T12:00:00Z {
    }

    callout b6cAl1 2026-12-06T12:00:00Z {
        tone info
        heading "Disposable SQLite cache"
        body "Delete and rebuild local `index.sqlite3` from `.nom` files at any time."
    }
}
```

### B.3 Canonical `template` Example

```text
NOM 1.0.0

template 8tPlT4sK1b 2026-12-27T12:00:00Z {
    template_spec 0.1.0
    target_entity document
    description "Starter layout for a structured task document."
    tags "task"
    default_folder "tasks/{{year}}"
    title_pattern "{{date}} - {{prompt:Topic}}"

    properties tpl-props 2026-12-06T12:00:00Z {
        status "open"
        priority "medium"
        project "[[5cOrEdEs1g]]"
    }

    list tpl-steps 2026-12-27T12:00:00Z {
        item 0 unchecked "Define acceptance criteria"
    }

    text tpl-notes 2026-12-06T12:00:00Z {
        body "Additional context and interlinks."
    }
}
```

### B.4 External Plugin Block Extension Example

An external plugin with `<plugin_id> = acme` extends both `document` and `template` via `rulesets/acme.nom` (`STRAT-RULESET`) and optional `block_handler` (`STRAT-PLUGIN`) with zero changes to `stratomicon-core`:

```text
NOM 1.0.0

document 9kLmNpQrSt 2026-12-27T12:05:00Z {
    doc_spec 0.1.0

    text intro1 2026-12-06T12:05:00Z {
        body "Project milestone tracker."
    }

    acme::card card01 2026-12-27T12:05:00Z {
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

### B.5 Optional Core `app-media::image` Ruleset Example

```text
NOM 1.0.0

ruleset 6iMgRmRs01 2026-12-27T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace app-media
    description "Optional Core image embed block schema provided by app-media."

    block_rule blk-image 2026-12-27T00:00:00Z {
        directive app-media::image
        applies_to *
        description "Embedded vault image block with alt text, caption, alignment, width preset, and preview backdrop."
        sub_blocks closed
        unknown_fields preserve
        max_stmts 16
        field src {
            name src
            cardinality 1 1
            arg 1 {
                type string
                length 0 512
                default ""
            }
        }
        field alt {
            name alt
            cardinality 0 1
            arg 1 {
                type string
                length 0 512
                default ""
            }
        }
        field caption {
            name caption
            cardinality 0 1
            arg 1 {
                type string
                length 0 512
                default ""
            }
        }
        field align {
            name align
            cardinality 0 1
            arg 1 {
                type enum
                values center left right
                default center
            }
        }
        field width {
            name width
            cardinality 0 1
            arg 1 {
                type enum
                values auto full medium small
                default auto
            }
        }
        field backdrop {
            name backdrop
            cardinality 0 1
            arg 1 {
                type enum
                values auto checkerboard dark light
                default auto
            }
        }
    }
}
```

### B.6 Optional Core `app-table::table` and `app-table::query` Examples

```text
NOM 1.0.0

document 4sEkAlK001 2026-12-27T12:00:00Z {
    doc_spec 0.1.0

    app-table::table b1tBl1 2026-12-27T12:00:00Z {
        caption "System worlds"
        header "World" "Type" "Population"
        align left center right
        row "[[4pLnAlK001|Alkara Prime]]" "**Hive world**" "4.2B"
        row "Vela IV" "*Gas giant*" "0"
    }

    app-table::table b2iNf1 2026-12-27T12:00:00Z {
        align left right
        row "Sector" "[[4sEkAlK001|Alkara]]"
        row "Status" "Active"
    }

    app-table::query b3qRy1 2026-12-27T12:00:00Z {
        caption "Linked planets"
        target entities
        entity_type document
        links_to self
        where properties.typ eq "Planet"
        column title "Planet" left link
        column properties.typ "Type" center badge
        column properties.population "Population" right number
        sort properties.population desc
        limit 50
    }
}
```

### B.7 Fixed Template and Document Examples

Pinned-header and pinned-footer template (free editable middle zone between `tpl-meta` and `tpl-actions`):

```text
NOM 1.0.0

template 8tPlFxEd01 2026-12-30T00:00:00Z {
    template_spec 0.1.0
    target_entity document
    description "Meeting note with pinned metadata header and action footer."

    properties tpl-meta 2026-12-30T00:00:00Z fixed=top {
        date "{{date}}"
        attendees ""
    }

    text tpl-notes 2026-12-30T00:00:00Z {
        body "{{cursor}}"
    }

    list tpl-actions 2026-12-30T00:00:00Z fixed=bottom {
        item 0 unchecked "Follow-up actions"
    }
}
```

Locked-structure form document (`fixed=all`; block contents editable, layout immutable outside Raw `.nom`):

```text
NOM 1.0.0

document 9dOcLkEd01 2026-12-30T00:00:00Z fixed=all {
    doc_spec 0.1.0
    template 8tPlLkEd02

    properties p1a2b3 2026-12-30T00:00:00Z {
        owner "Team Core"
        status "draft"
    }

    text b4c5d6 2026-12-30T00:00:00Z {
        body "Editable summary text inside a fixed layout."
    }
}
```

## Appendix C: Backward Compatibility and Migration Notes *(Informative)*

- `doc_spec 0.1.0` and `template_spec 0.1.0` entity headers remain unchanged.
- `divider`, optional `document.aliases`, and optional `template.default_folder` / `template.title_pattern` are strictly additive under `namespace core`.
- Existing templates without `{{...}}` placeholders behave identically, and literal `{{...}}` tokens inside `code` blocks or unrecognized names remain unchanged.
- **Pre-1.0 breaking replacement (`checklist` -> `list`):** `blk-checklist` and `<stratomicon-checklist-block>` are removed without a compatibility shim. Existing `.nom` files authored under earlier revisions containing `checklist <block_id> <utc> { item <bool> "<text>" }` blocks remain 100% Layer-1-valid and preserved losslessly across reads, saves, indexing, and sync (`NOM-EXT-001`), rendering as unrecognized read-only blocks in visual Display mode until updated in Raw `.nom` mode to `list <block_id> <utc> { item 0 unchecked|checked "<text>" }`.
- Existing `.nom` files containing legacy unprefixed `image <block_id> <utc> { ... }` or pre-rename `app-images::image` / `app-images::video` blocks remain 100% Layer-1-valid and preserved losslessly across reads, saves, indexing, and sync (`NOM-EXT-001`). They render as unrecognized read-only blocks in visual Display mode until updated to `app-media::image` or `app-media::video` in Raw `.nom` mode.
- New media blocks inserted by `app-docs` (when `app-media` is active) or copied via `app-gallery` (`Copy .nom block`) emit canonical `app-media::image` and `app-media::video` blocks.
- Forward-link stub creation uses standard `doc_spec 0.1.0` `document` entities and canonical `NOM-ADDR-001` interlinks, requiring zero `.nom` format or `SQLite` index migration.
- Inline syntax remains 100% stored inside existing `NOM Base 1.0.0` quoted string fields with zero file format migration; vaults with existing `**[[...]]**`, `~~[[...]]~~`, or `==[[...]]==` links gain indexed backlinks and clean plain-text search automatically on save or SQLite index rebuild.
- `STRAT-DOC-013` `fixed` attributes (`fixed=all`, `fixed=top`, `fixed=bottom`, `fixed=lock`) are strictly additive `NOM Base 1.0.0` header attributes with zero `doc_spec` / `template_spec` version bump and zero `SQLite` index migration; existing documents and templates without `fixed` attributes behave identically.
