# Stratomicon Document and Template Entity Specification

**Version:** 0.21.0
**Status:** Active (delivered by mandatory Core plugin `app-docs` on top of [NOM Base 1.0.0](nom-base-spec.md), [NOM Sync 1.0.0](nom-sync-spec.md), [STRAT-RULESET](strat-ruleset-spec.md), and [STRAT-PLUGIN](strat-plugin-spec.md); wire headers `doc_spec 0.1.0` and `template_spec 0.1.0`)
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Entity Directives:** `document`, `template`

Defines **Stratomicon Document (`STRAT-DOC`)**: `document` and `template` entities, 7 mandatory `namespace core` building blocks, optional Core external-parity blocks, minimal inline formatting, client-side template instantiation and placeholders, fixed-block structure locking, and entity-blind indexing/validation boundaries.

## Quick Reference

| Aspect | Value |
| :--- | :--- |
| Wire versions | `doc_spec 0.1.0`, `template_spec 0.1.0`, `ruleset_spec 0.5.0`, `plugin_spec 0.5.0` |
| Rule ID range | `STRAT-DOC-001`..`STRAT-DOC-013`, `STRAT-DOC-TRACE-001` |
| Primary plugins | `plugins/core/app-docs/` (mandatory Core); `app-infobox/`, `app-media/`, `app-table/` (optional Core parity) |
| Core blocks (`namespace core`) | `text`, `heading`, `properties`, `list`, `callout`, `code`, `divider` |
| Optional Core blocks | `app-infobox::infobox`, `app-media::image`, `app-media::video`, `app-media::audio`, `app-table::table`, `app-table::query` |
| Live rulesets | [`document.nom`](../../plugins/core/app-docs/rulesets/document.nom), [`infobox.nom`](../../plugins/core/app-infobox/rulesets/infobox.nom), [`media.nom`](../../plugins/core/app-media/rulesets/media.nom), [`table.nom`](../../plugins/core/app-table/rulesets/table.nom) |
| Companion docs | [NOM Base](nom-base-spec.md), [NOM Sync](nom-sync-spec.md), [STRAT-RULESET](strat-ruleset-spec.md), [STRAT-PLUGIN](strat-plugin-spec.md), [ADR-0001](../decisions/0001-plugin-tiers-and-vendored-assets.md), [ADR-0003](../decisions/0003-forward-link-workflow.md) |

## 1. Scope, Conformance, and Decoupled Ownership

`STRAT-DOC` is delivered declaratively via `plugins/core/app-docs/rulesets/document.nom` (`ruleset_spec 0.5.0`) and vanilla Web Component UI handlers (`entity_handler`, `block_handler` under `plugin_spec 0.5.0`) in `app-docs`.

`stratomicon-core` and `stratomicon-protocol` MUST remain strictly entity-blind and MUST NOT hardcode `document`, `template`, or any block type.

### 1.1 Design Principles

1. **Zero Core Hardcoding:** `document`, `template`, and the 7 mandatory blocks live purely in `app-docs` (`namespace core`). Optional domain blocks (`app-infobox::*`, `app-media::*`, `app-table::*`) live in Optional Core plugins under identical external-plugin parity.
2. **Filename-Stem Titles:** Display titles derive strictly from the `.nom` filename stem (without `.nom`); neither `document` nor `template` defines a `title` field. Moving/renaming updates titles without breaking Base62 IDs or interlinks. Optional `document.aliases` add secondary lookup names.
3. **Open Extensible Containers:** Both `document` and `template` declare `blocks open`, `unknown_blocks preserve`, and `unknown_fields preserve`, allowing any active Optional Core or External plugin to contribute `<plugin_id>::<noun>` blocks and sub-blocks.
4. **Minimal Inline Formatting:** Fixed set (`**bold**`, `*italic*`, `~~strikethrough~~`, `==highlight==`, `` `code` ``, canonical `[[<node_address>[|<label>]]]`, validated `url`/`local_path`), keeping stored `.nom` text separate from rendered display labels. Verbatim `code` blocks skip inline display formatting.
5. **No Raw SQL in Documents:** Raw `SQLite` SQL is forbidden inside `.nom` files; declarative query blocks (`app-table::query`) run strictly through entity-blind `VaultQuery`.

### 1.2 Normative Conventions, Dependencies, and Rule Identifiers (`STRAT-DOC-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

Normative dependencies:

- **[NOM Base 1.0.0](nom-base-spec.md):** `NOM-COMPAT-001`, `NOM-MODEL-001`..`003`, `NOM-LEX-001`..`003`, `NOM-GRAM-001`, `NOM-ID-001`, `NOM-ID-002`, `NOM-ADDR-001`, `NOM-TYPE-001`, `NOM-VAL-002`, `NOM-SER-001`, `NOM-SER-002`, `NOM-EXT-001`.
- **[NOM Sync 1.0.0](nom-sync-spec.md):** `NOM-SYNC-003`, `NOM-SYNC-005`, `NOM-SYNC-007`, `NOM-SYNC-008`.
- **[STRAT-RULESET](strat-ruleset-spec.md):** `STRAT-RULESET-003`..`016`.
- **[STRAT-PLUGIN](strat-plugin-spec.md):** `STRAT-PLUGIN-004`, `STRAT-PLUGIN-005`, `STRAT-PLUGIN-014`, `STRAT-PLUGIN-016`, `STRAT-PLUGIN-019`.

Normative rules carry chapter-independent `STRAT-DOC-*` identifiers indexed in [Appendix A](#appendix-a-normative-rule-id-index-strat-doc-trace-001).

### 1.3 Conformance Roles (`STRAT-DOC-002`)

| Role | Responsibility | Required Sections |
| :--- | :--- | :--- |
| **Core Schema Provider (`app-docs` Ruleset)** | Ship valid `STRAT-RULESET` schema (`namespace core`, `ruleset_spec 0.5.0`) defining `document`, `template`, and 7 mandatory core blocks. | 1.2, 2, 3, 4.1, 5.3 |
| **Authoring UI (`app-docs` UI)** | Render/edit `document`, `template`, and core blocks via `STRAT-PLUGIN` handlers; instantiate/apply templates; enforce `STRAT-DOC-013` fixed locks in visual Edit mode; support forward-link stubs and alias lookup; degrade disabled blocks to read-only cards; preserve unknown members; fall back to `ActiveSchema` UI for handlerless active types. | 1.2, 2, 3, 4, 5.1, 5.3 |
| **Universal Core Engine (`stratomicon-core`)** | Execute rule-blind `NOM Base 1.0.0` storage, `NOM Sync 1.0.0` writer/tombstones, `STRAT-RULESET` validation/introspection, `NOM-ADDR-001` link extraction, and universal `SQLite` indexing without hardcoding `STRAT-DOC`. | 1.2, 4.1, 4.2, 5 |

## 2. Entity Formats (`document` and `template`)

### 2.1 `document` Entity Schema and `aliases` (`STRAT-DOC-003`)

- **Root Header:** `document <10-char Base62 entity_id> <modified_utc> [<header-attr>...] {` (`NOM-MODEL-002`, `NOM-ID-001`, optional sorted `key=value` attributes such as `fixed=all` per `STRAT-DOC-013`).
- **Display Title:** `.nom` filename stem only (for example `projects/Core architecture.nom` -> `Core architecture`). Authoring tools MUST NOT require or emit a `title` directive.
- **Container Policy:** `blocks open`, `unknown_blocks preserve`, `unknown_fields preserve`, `max_blocks 512`, `max_stmts 544`.

Direct Entity Fields (`depth == 1`, preceding all Top-Level Blocks):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `doc_spec` | `1..=1` | 1 `BareWord` (`enum`) | MUST equal exact `0.1.0`. |
| `template` | `0..=1` | 1 `BareWord` (`entity_id`) | 10-char Base62 `<entity_id>` of instantiating `template`. Omit when blank. |
| `tags` | `0..=1` | `1..=64` `QuotedString`s (`arg rest`) | Each tag `1..=256` UTF-8 bytes (hierarchical `#tag/subtag` up to depth `32`, unified with XMP tags). Omit statement when zero tags (`NOM-GRAM-001`). |
| `aliases` | `0..=1` | `1..=64` `QuotedString`s (`arg rest`) | Documents only (`template` omits `aliases`, never copied on instantiation). Each `1..=128` Unicode scalars (`<= 512` UTF-8 bytes, under `MAX_INDEXED_VALUE_BYTES = 1_024`). Omit when empty. |

**Normative `aliases` Rules:**

1. **Title Invariant:** `aliases` provides secondary lookup names (for example `"Rat von Alkara"` or `"Space Marines"`) without replacing filename-stem titles.
2. **Authoring & Preservation:**
   - Trim outer whitespace; do NOT split on commas or colons; reject empty values, `> 128` scalars, `NOM-LEX-001` control/BiDi chars, or `> 64` aliases.
   - Deduplicate case-insensitively keeping first casing; preserve other fields/blocks (`NOM-EXT-001`).
   - Edits via `set_entity_field` / `remove_entity_field` advance only `Entity.modified` (`NOM-SYNC-003`).
3. **Universal Indexing Parity:** `stratomicon-core` indexes `aliases` rule-blindly into `entity_fields`, `EntitySummary.fields`, `VaultQuery`, and `entity_search_fts` with full `SQLite` rebuild parity (`STRAT-DOC-010`). External entities declaring `aliases` receive identical lookup behavior in `app-docs`.
4. **Quick Switcher & `[[` Lookup (`STRAT-DOC-007`):**
   - Match case-insensitively against `aliases` alongside titles, IDs, and paths; rank exact/prefix alias matches directly below exact/prefix title matches; show `aka <alias>`.
   - Treat `:` in `[[` trigger as a block deep-link separator (`[[<entity_id>:<block_query>`) ONLY when the prefix before `:` is a valid 10-char Base62 `<entity_id>` (`NOM-ID-001`), keeping colon-containing alias queries as entity lookups.
   - `Enter`/`Tab` inserts canonical unlabeled `[[<entity_id>]]`; `Shift+Enter`/`Shift+Click` SHOULD insert labeled `[[<entity_id>|<matched_alias>]]` (sanitizing `[`, `]`, `|`, newlines, and controls; falling back to `[[<entity_id>]]` if blank).

### 2.2 `template` Entity Schema (`STRAT-DOC-004`)

- **Root Header:** `template <10-char Base62 entity_id> <modified_utc> [<header-attr>...] {` (optional `fixed=all` copied to instantiated entities per `STRAT-DOC-013`).
- **Display Title:** `.nom` filename stem only (for example `templates/Task.nom` -> `Task`).
- **Container Policy:** `blocks open`, `unknown_blocks preserve`, `unknown_fields preserve`, `max_blocks 512`, `max_stmts 544`.

Direct Entity Fields (`depth == 1`, preceding all Top-Level Blocks):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `template_spec` | `1..=1` | 1 `BareWord` (`enum`) | MUST equal exact `0.1.0`. |
| `target_entity` | `0..=1` | 1 `BareWord` (`ident`, `1..=64` B) | Target root Entity directive (effective default `document`). |
| `description` | `0..=1` | 1 `QuotedString` (`1..=512` scalars) | Concise plain-text summary for pickers and MCP. |
| `tags` | `0..=1` | `1..=64` `QuotedString`s (`arg rest`) | Starter tags (`1..=256` UTF-8 bytes each, depth `<= 32`) copied to instances. Omit when empty. |
| `default_folder` | `0..=1` | 1 `QuotedString` (`1..=256` scalars) | Optional vault-relative folder prefix (for example `"journal/{{year}}/{{month}}"`). Expanded segments MUST reject `.`, `..`, NUL, controls, BiDi, and forbidden OS chars. Omit when empty. |
| `title_pattern` | `0..=1` | 1 `QuotedString` (`1..=200` scalars) | Optional starter filename-stem pattern (for example `"{{date}} - {{prompt:Topic}}"`), expanded before filename validation. Omit when empty. |

Template-only metadata (`template_spec`, `target_entity`, `description`, `default_folder`, `title_pattern`) MUST be omitted from instantiated entities' direct fields.

## 3. Core Default Building Blocks (`STRAT-DOC-005`) and Optional Core Parity (`STRAT-DOC-012`)

All 7 mandatory blocks (`text`, `heading`, `properties`, `list`, `callout`, `code`, `divider`) are Top-Level Blocks (`depth == 2`, `<directive> <block_id> <modified_utc> { ... }`) in [`document.nom`](../../plugins/core/app-docs/rulesets/document.nom) (`namespace core`, `applies_to document template`, `sub_blocks closed`).

Optional Core and External plugins SHOULD declare `applies_to document template` or `applies_to *`.

`app-docs` registers 9 vanilla Web Component handlers (`plugin_spec 0.5.0`): `stratomicon-document-view` and `stratomicon-template-view` (`entity_handler`), plus `stratomicon-{text,heading,properties,callout,code,list,divider}-block` (`block_handler`).

### 3.1 `text` Block

Paragraph block (`unknown_fields preserve`, `max_stmts 16`):

| Field | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `body` | `1..=1` | 1 `QuotedString` (`string`, default `""`) | Paragraph text supporting `STRAT-DOC-007` inline formatting and interlinks (bounded by `MAX_TOKEN_BYTES`). |

### 3.2 `heading` Block

Section heading (`H1`..`H6`) with optional decimal numbering (`unknown_fields preserve`, `max_stmts 16`):

| Field | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `level` | `1..=1` | 1 `BareWord` (`int`, `range 1 6`, default `2`) | Heading level `1` (`H1`)..`6` (`H6`). |
| `text` | `1..=1` | 1 `QuotedString` (`string`, `length 0 1024`, default `""`) | Heading text supporting `STRAT-DOC-007` inline formatting and interlinks. |
| `numbered` | `0..=1` | 1 `BareWord` (`bool`, default `false`) | Enables hierarchical decimal numbering (`1`, `1.1`, `1.1.1`) for `H1`..`H3` only (`H4`..`H6` never numbered). |
| `continuous` | `0..=1` | 1 `BareWord` (`bool`, default `true`) | `true` continues preceding counters; `false` resets counter at `level` to `1`. |

Canonical writers SHOULD omit `numbered` when `false` and `continuous` when `true`.

### 3.3 `properties` Block

Ordered unique key-value metadata block (`sub_blocks closed`, `max_stmts 256`):

| Rule Kind | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `any_field` (`unique_keys true`) | `0..=256` | 1 `QuotedString` (`string`) | `<key> "<value>"` with unique `NOM-LEX-003` `<directive_name>` key (`[a-zA-Z_][a-zA-Z0-9_-]*`, optional single `::`, `1..=64` ASCII bytes) and inline-formatted value. |

### 3.4 `list` Block

Heterogeneous list mixing bullet, ordered, and checkable items across nesting depths `0..=6` (`sub_blocks closed`, `unknown_fields preserve`, `max_stmts 272`):

| Field | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `item` | `0..=256` | `arg 1` `BareWord` (`int`, `range 0 6`, default `0`); `arg 2` `BareWord` (`enum`: `bullet` \| `ordered` \| `unchecked` \| `checked`, default `bullet`); `arg 3` `QuotedString` (`string`, default `""`) | `item <depth> <kind> "<text>"`. Text supports `STRAT-DOC-007` inline formatting and interlinks (bounded by `MAX_TOKEN_BYTES`). |

**Normative Authoring & Rendering Rules:**

1. **Skipped-Depth Display Clamping:** Clamp displayed depth to `min(6, prev_effective_depth + 1)` (with `prev_effective_depth = -1` before item `0`) without mutating stored `.nom` AST unless edited.
2. **Per-Depth Ordered Counters & Markers:**
   - Each depth tracks an independent sequential counter for contiguous `ordered` siblings; deeper children do NOT reset parent counters, while any non-ordered sibling at the same depth resets it to `1`.
   - Markers cycle by `depth % 3`: ordered `1.` / `a.` / `i.` (`tabular-nums`); bullet `•` / `◦` / `▪`.
3. **Interactive Resting Checkboxes:** Borderless Prose archetype (zero Display/Edit layout shift), indent guides for `depth > 0`, strikethrough + muted ink + `--success-soft` on `checked` rows, and live clickable checkboxes in Display and Edit resting states (optimistic toggle reverting on save failure).
4. **Tree Editing:** `Tab` / `Shift+Tab` shifts contiguous deeper descendants within `0..=6` and ignores IME composition. Supports kind switch (`Bullet`/`Numbered`/`Task`), `Shift+Enter` kind inheritance (`checked` -> `unchecked`), quick-add controls, subtree promotion on delete, `256`-item ceiling, and `NOM-EXT-001` preservation.

### 3.5 `callout` Block

Highlighted callout with semantic tone (`unknown_fields preserve`, `max_stmts 16`):

| Field | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `tone` | `1..=1` | 1 `BareWord` (`enum`: `info` \| `note` \| `warn`, default `info`) | Semantic visual highlight tone. |
| `heading` | `0..=1` | 1 `QuotedString` (`string`, `length 0 512`, default `""`) | Optional inline-formatted heading. Omit when blank. |
| `body` | `1..=1` | 1 `QuotedString` (`string`, default `""`) | Inline-formatted callout body. |

### 3.6 `code` Block

Verbatim monospace code block (`unknown_fields preserve`, `max_stmts 16`):

| Field | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `language` | `0..=1` | 1 `QuotedString` (`string`, `length 0 64`, default `""`) | Optional language label (`"rust"`, `"C++"`, `"bash"`). Omit when blank. |
| `body` | `1..=1` | 1 `QuotedString` (`string`, default `""`) | Verbatim text preserved via `NOM Base` escapes (`\n`, `\r`, `\t`, `\"`, `\\`; bounded by `MAX_TOKEN_BYTES = 65_536`). |

- Render `code.body` strictly verbatim (`<pre><code>` via `textContent`), bypassing `STRAT-DOC-007` formatting and `[[...]]` links.
- Show `language` only when non-empty; reject `NOM-LEX-001`/`NOM-VAL-002` invalid values (serialized `> 65_536` bytes, controls, BOM, BiDi, unpaired UTF-16 surrogates) before autosaving.
- Resting presentation SHOULD use Canonical Framed Block Card (`nom.onRegisterCardChrome("framed")`, flush `--surface` header, `--surface-alt` code surface) with a copy button (`shell.copyText`, disabled when empty, works in Display/Edit resting modes without opening inline edit, clears transient `"Copied"` timer on disconnect).

### 3.7 `divider` Block

Horizontal visual divider (`sub_blocks closed`, `unknown_fields preserve`, `max_stmts 16`):

- Declares zero fields; canonical serialization emits an empty block (`divider <block_id> <modified_utc> {\n}`).
- Renders `<hr>` with identical Display/Edit borderless metrics, preserves unknown fields (`NOM-EXT-001`), persists immediately on creation without opening a text editor, and allows Edit-mode selection for block actions (`Up`, `Down`, `Remove`, `:blockId` copy link).

### 3.8 Optional Core Block Plugin Parity (`app-infobox`, `app-media`, `app-table`, `STRAT-DOC-012`)

Optional Core plugins (`origin core`, `required false`) defining `.nom` blocks MUST compile as `(RulesetOrigin::External, plugin_id)`, declare `namespace <plugin_id>`, and prefix directives `<plugin_id>::<noun>` ([STRAT-PLUGIN](strat-plugin-spec.md), [ADR-0001](../decisions/0001-plugin-tiers-and-vendored-assets.md)).

| Plugin & Block | Ruleset & Handler | Schema & Behavior Summary |
| :--- | :--- | :--- |
| `app-infobox::infobox` | [`infobox.nom`](../../plugins/core/app-infobox/rulesets/infobox.nom) (`namespace app-infobox`, `applies_to *`, zero WASM/slots); `bh-infobox` -> `<stratomicon-infobox-block>` | Structured wiki infobox card: direct top-level queryable `any_field` rows (`0..=128` unique keys, `1..=32` `string` values per row, `VaultQuery` and `app-table::query` projectable) plus plugin-private sub-blocks `header` (`title`, `subtitle`, `badge`, `badge_tone`, `layout`, `accent`), `slot` (`placement`, `caption`, `sub_blocks open`, `embed_blocks true`, hosting active Core or sandboxed External plugin blocks via `nom.mountChildBlock`), `section` (`title`, `collapsed`), and `labels` (UTF-8 display overrides). Preserves `fixed=top` attributes and unknown members (`NOM-EXT-001`). |
| `app-media::image` | [`media.nom`](../../plugins/core/app-media/rulesets/media.nom) (`namespace app-media`, `applies_to *`, `max_stmts 16`); `bh-image` -> `<stratomicon-image-block>` | Fields: `src` (`1..=1`), `alt`, `caption`, `align` (`center\|left\|right`), `width` (`auto\|full\|medium\|small`), `backdrop` (`auto\|checkerboard\|dark\|light`). Strict `<img>` rendering (no inline SVG DOM), Framed Block Card, vault picker (no inline import), resting `Open` (`shell.openVaultFile`), `NOM-EXT-001` preservation. |
| `app-media::video` | [`media.nom`](../../plugins/core/app-media/rulesets/media.nom); `bh-video` -> `<stratomicon-video-block>` | Fields: `src`, `caption`, `align`, `width`, `backdrop`, `loop`, `muted`, `poster`, `start`, `end` (`0..=86400`s). Click-to-load poster facade (optional `poster` or `context.thumbnails`, zero eager `<video>`), mounts `<video controls playsinline preload="metadata">` on click, single-active playback per document, `.mp4`/`.webm`/`.mov`/`.m4v`/`.ogv`/`.mkv`/`.wmv`/`.avi`/`.mpg`/`.mpeg`/`.3gp`/`.rm`. |
| `app-media::audio` | [`media.nom`](../../plugins/core/app-media/rulesets/media.nom); `bh-audio` -> `<stratomicon-audio-block>` | Fields: `src`, `caption`, `align`, `width`, `loop`, `muted`, `start`, `end` (`0..=86400`s). Click-to-load audio facade (zero eager `<audio>`), mounts `<audio controls preload="metadata">` on click, shares single-active playback coordination per document with video blocks, `.mp3`/`.wav`/`.ogg`/`.opus`/`.flac`/`.m4a`/`.aac`. |
| `app-table::table` | [`table.nom`](../../plugins/core/app-table/rulesets/table.nom) (`namespace app-table`, `applies_to *`, zero WASM/slots, `file:read`); `bh-table` -> `<stratomicon-table-block>` | Optional `caption`, optional `header` (`0..=1`, `1..=64` cells; omitted for header-less tables), optional `align` (`left\|center\|right`), `0..=512` `row`s (`1..=64` cells). Full `STRAT-DOC-007` inline syntax per cell; fresh empty block opens as `2` cols x (`1` header + `1` row); Framed Block Card with Markdown copy. |
| `app-table::query` | [`table.nom`](../../plugins/core/app-table/rulesets/table.nom); `bh-query` -> `<stratomicon-query-table-block>` | Live vault query table: `caption`, optional `view_ref` (`<plugin_id>:<view_id>`), `target` (`entities\|blocks`), `entity_type`, `block_type`, `path_prefix`, `links_to`/`linked_from` (`self`/`$self`/Base62 ID), `0..=16` `where`, `0..=32` `column` (`<block>.<field>` projection), `0..=4` `sort`, `limit 1..=200`. Executes `VaultQuery` (`select_block_fields`), supports sort/filter/pagination/Markdown copy, refreshes via `onEvent`. |

- **Display Labels:** `app-docs` strips `<plugin_id>::` in UI labels (`"Infobox"`, `"Image"`, `"Video"`, `"Audio"`, `"Table"`, `"Query"`) when unambiguous across active rules, appending `(<plugin_id>)` only on local-noun collisions.

## 4. Lossless Preservation, Inline Syntax, Instantiation, and Fixed Blocks

### 4.1 Lossless Preservation, External Extension, and Disabled-Block Degradation (`STRAT-DOC-006`)

1. **Unknown Fields:** Authoring UIs MUST preserve unrecognized direct Entity and Block fields verbatim (keeping `BareWord` vs `QuotedString` per `NOM-MODEL-003`).
2. **Unknown & Plugin Blocks:** Authoring UIs MUST preserve unrecognized or external Top-Level Blocks (`<block_id>`, `<modified_utc>`, child fields, recursive Nested Sub-Blocks up to `depth == 8`) across edits, reorders, and saves.
3. **Disabled Optional Block Degradation (`NOM-EXT-001`, `STRAT-RULESET-016`):**
   - Disabling an optional Core or External block plugin excludes its ruleset and `block_handler` from compilation and the Add block bar.
   - Existing blocks remain Layer-1-valid, indexed, and synced, and MUST degrade to read-only cards in visual Display mode (`"Plugin disabled"` / `"Dependency missing"`, `"Open plugin settings"`, read-only field summary), refusing click-to-edit, `startInlineEdit`, and `"Edit block"` menu items while staying editable in Raw `.nom` mode.

### 4.2 Minimal Inline Formatting, External Links, and Forward-Link Workflow (`STRAT-DOC-007`)

String values parsed for display and link indexing (excluding verbatim `code.body` in UI) use a single-pass `O(N)` scanner capped at `MAX_INLINE_SPANS = 512` cumulative outer + depth-1 child spans per string (remainder after span `511` emits as one plain-text tail):

| Syntax | Role | Exact Rule |
| :--- | :--- | :--- |
| `**text**` | Bold | Non-empty span closed by `**`; unclosed or `****` stays literal. |
| `*text*` | Italic | Non-empty span opened by single `*` (not `**`) and closed by `*`; unclosed stays literal. |
| `~~text~~` | Strikethrough | Non-empty span closed by `~~` (`<del>`); single `~`, unclosed, or `~~~~` stays literal. |
| `==text==` | Highlight | Non-empty span closed by exact `==` (`<mark class="nom-highlight">`, Tier 2 `--warn-soft`). Must be exact 2-char runs (never `===`+) flanked internally by non-whitespace scalars so `a == 1 and b == 2` stays literal. |
| `` `code` `` | Inline code | Non-empty literal code span (strictly verbatim; zero nested links or formatting); unclosed stays literal. |
| `[[<node_address>]]` | Canonical interlink | `<node_address>` MUST satisfy `NOM-ADDR-001` (`<10-char Base62 entity_id>[:<block_id>]*`, `0..=7` safe-ASCII segments, `<= 465` B). Rejects `#`, newlines, nested `[[`, or invalid IDs as plain text. |
| `[[<node_address>\|<label>]]` | Labeled interlink | Same `<node_address>` plus non-blank trimmed `<label>` after first `\|`. Display `<label>` verbatim without appending ` :<block_id>` (keep ` :<block_id>` only for unlabeled block links; keep `<entity_id>:<block_id>` on tooltips). |
| External `url` | External URL | `[label](http(s)://...)` and bare `http(s)://...` (`<= 2048` UTF-8 B, no `@` userinfo, controls, `\`, or BiDi). |
| External `local_path` | Local path (reveal-only) | `[label](file:///...)`, bare `file:///...`, `[label](/abs/path)`, `[label](~/path)`, `[label](C:/path)` / `[label](C:\path)` (rejects `..`, UNC `//`/`\\`, remote `file://host/...`, controls, BiDi; never autolinks bare `/foo/bar`). |

- **Authoring Controls:** Expose `Strikethrough` (`Ctrl+Shift+X`) and `Highlight` (`Ctrl+Shift+H`) alongside `Bold`, `Italic`, `Code`, and `Link`.
- **Nested Links in Formatting:** `**...**`, `*...*`, `~~...~~`, and `==...==` permit depth-1 non-formatting children (canonical `[[...]]` and external links), keeping `` `code` `` verbatim and forbidding cross-nested formatting. Core `extract_plain_text_and_links` indexes nested `[[...]]` links and strips formatting delimiters for `FTS5`.
- **External Link Routing:** Route `url` and `local_path` activations via `shell.openExternalLink(kind, target, options)` honoring device `link-handling` overrides ([STRAT-CONFIG](strat-config-spec.md), [STRAT-PLUGIN](strat-plugin-spec.md)); `local_path` is strictly reveal-only (never executes files).
- **Display vs. Storage:** Stored `.nom` always holds immutable Base62 `<node_address>`. Omitted `|<label>` resolves live filename-stem titles from `SQLite` (falling back to `<node_address>`), so file renames/moves update labels automatically without editing referencing files.
- **Canonical Forward-Link Workflow ([ADR-0003](../decisions/0003-forward-link-workflow.md)):**
  - Never introduce unresolved title-link syntax in `.nom`; every interlink stays canonical `NOM-ADDR-001`.
  - `[[` autocomplete offers `Create "<title>"` to persist a minimal `document` (`doc_spec 0.1.0`, zero blocks; bare title at root `<title>.nom`, `folder/<title>` at `folder/<title>.nom`) via `create_entity` without navigating away, then inserts `[[<entity_id>]]`.
  - Importers materialize deduplicated stub `document` entities in pass 1 and emit canonical `[[<entity_id>[|<label>]]]` links in pass 2.
  - Links to deleted/absent IDs render non-destructively (`.nom-link-broken`, `<entity_id> (missing)`) without recreating or reusing deleted IDs.

### 4.3 Client-Side Template Instantiation, Placeholders, and Apply-to-Existing (`STRAT-DOC-008`)

Authoring clients (`app-docs`, external plugins, MCP) instantiate templates via `get_entity`, `get_active_schema`, and `create_entity`:

1. Read source `template` via `get_entity(template_id)`.
2. Resolve `target_directive` from `template.target_entity` (default `"document"` if absent or invalid `NOM-LEX-003` name).
3. Scaffold direct fields for `target_directive` from `ActiveSchema` defaults, omitting template-only fields (`template_spec`, `target_entity`, `description`, `default_folder`, `title_pattern`). For `"document"`, set `doc_spec 0.1.0` and `template <template_entity_id>`. Copy non-empty `tags` after optional placeholder expansion.
4. Clone every Top-Level Block in order (preserving header `attributes` such as `fixed=*`, `ArgumentToken` forms, unknown fields, and Nested Sub-Blocks), allocating a fresh sibling-unique 6-char Base62 `<block_id>` and setting `modified = null`.
5. Copy `template.entity.attributes` (including `fixed=all`) and call `CoreApi::create_entity` (`{ attributes, directive, relative_path, title, fields, blocks }`).

#### Deterministic Client-Side Placeholder Expansion

Single-pass `O(N)` linear scanner (no backtracking regexes) expanding `{{...}}` without mutating the source `template`:

| Placeholder | Expansion Rule |
| :--- | :--- |
| `{{title}}`, `{{folder}}`, `{{template}}` | Target filename-stem title, normalized vault-relative parent folder (`""` at root), and source template filename-stem title. |
| `{{date}}`, `{{time}}`, `{{datetime}}` | Local system `YYYY-MM-DD`, 24-hour `HH:MM`, and `YYYY-MM-DD HH:MM`. |
| `{{year}}`, `{{month}}`, `{{day}}`, `{{weekday}}`, `{{week}}` | Zero-padded local `YYYY`, `MM`, `DD`, English weekday (`Monday`..`Sunday`), ISO-8601 week (`YYYY-Www`). |
| `{{utc}}` | Strict `NOM-TYPE-001` UTC timestamp `YYYY-MM-DDTHH:MM:SSZ`. |
| `{{date+Nd}}` / `{{date-Nd}}` | Local `YYYY-MM-DD` offset by `+N` or `-N` calendar days (`1 <= N <= 3650`). |
| `{{cursor}}` | Expands to `""`; UIs SHOULD focus the first cloned block containing `{{cursor}}` in Edit mode. |
| `{{prompt:<label>}}` / `{{prompt:<label>\|<default>}}` | Scanned in declaration order across `default_folder`, `title_pattern`, starter `tags`, and eligible block/sub-block `QuotedString` fields; unique by trimmed `<label>` (`1..=64` scalars, cap `MAX_TEMPLATE_PROMPTS = 32`); falls back to `<default>` or `""` when headless. |

- **Escaping & Scope:** `\{{...}}` emits literal `{{...}}`; unrecognized tokens stay literal; expansion covers `QuotedString` fields across blocks/sub-blocks (`depth <= 8`) and starter `tags`. UIs MAY offer an expansion toggle (default on) when applying to existing entities.
- **`code` Exemption & Bounds:** Verbatim `code` blocks (`directive == "code"`, including `language` and `body`) MUST NOT expand placeholders or extract prompts. Expanded strings MUST satisfy `NOM-LEX-001` / `MAX_TOKEN_BYTES`; empty or `> 256`-scalar expanded tags are omitted.

#### Applying a Template to an Existing Entity and Stub Hydration ([ADR-0003](../decisions/0003-forward-link-workflow.md))

1. **Preservation:** Preserve `entity.id`, `entity.directive`, `aliases`, backlinks, and unknown fields (`NOM-EXT-001`).
2. **Fresh IDs & Tombstone Safety (`NOM-SYNC-008`):** Assign fresh sibling-unique 6-char Base62 `<block_id>` disjoint from all live blocks (any depth) and active `deleted` tombstones; set `modified = null`.
3. **Insertion Modes:** Default non-destructive `append`; MAY omit mode selector when `block_count == 0`; MAY offer `prepend` and explicit `replace` (recording `NOM Sync` tombstones for removed blocks) on non-empty entities.
4. **Tags & Provenance:** Merge deduplicated starter `tags` when enabled; set `template <template_id>` ONLY if the schema supports `template` (`entity_id`) and the target does not already declare one.
5. **Empty-Stub Bar (`block_count == 0`):**
   - Shown on open non-template entities with `0` blocks, no OCC conflict, not in Raw mode, and `>= 1` compatible template: up to `6` quick-pick template chips (with optional `default_folder/` hints) plus `"Apply template..."`.
   - Prompt-free chips apply immediately; prompted chips pre-select the dialog. After save, enter Edit mode focusing `{{cursor}}` or the first editable block (skipping `divider`/unknown/disabled).
6. **Target Folder Relocation (`default_folder`):**
   - Moves entity via OCC-guarded `move_entity` to `<expanded_default_folder>/<filename>.nom` when different (default on for chips and dialog, uncheckable in dialog), expanding `{{folder}}` against destination.
   - On case-insensitive collision, path `> 1024` UTF-8 bytes, or move failure, persist blocks in place and show a notice.
7. **Atomic Save & Fixed Interaction:** Persist via one OCC-guarded `save_entity` (`Ctrl+Z` single-step undo) respecting `STRAT-DOC-013` #5.

### 4.4 Fixed Blocks and Locked Document Structure (`STRAT-DOC-013`)

`STRAT-DOC` assigns visual-authoring layout protection to unprefixed `NOM Base 1.0.0` header attribute `fixed` (`NOM-MODEL-002`, `NOM-LEX-003`). `stratomicon-core`, `stratomicon-ruleset`, and `NOM Sync 1.0.0` stay rule-blind and round-trip attributes losslessly.

#### 1. Recognized Values and Extension Safety

| Target Node | Attribute | Visual Edit Mode Meaning (Non-`template` Entities) |
| :--- | :--- | :--- |
| Root Entity (`depth == 1`) | `fixed=all` | Locks Top-Level Block layout: adding, inserting, pasting, moving, dragging, cutting, or removing blocks is forbidden. Block contents remain editable. |
| Top-Level Block (`depth == 2`) | `fixed=top` | Pins block in top zone: cannot move, drag, cut, or remove; no block may be inserted or moved above it (`gap <= i`). |
| Top-Level Block (`depth == 2`) | `fixed=bottom` | Pins block in bottom zone: cannot move, drag, cut, or remove; no block may be inserted or moved below it (`gap >= i + 1`). |
| Top-Level Block (`depth == 2`) | `fixed=lock` | Locks block in place: cannot move, drag, cut, or remove; free blocks may still insert/move into allowed gaps above (`gap == i`) and below (`gap == i + 1`). |

- **Lossless Extensions (`NOM-EXT-001`):** Unrecognized `fixed` values and other header attributes (`<plugin_id>::<key>=<value>`) MUST be treated as unconstrained without error and preserved losslessly.
- **Content Editable:** `fixed=*` never blocks editing field values, renaming files, editing tags/aliases, or copying content, links, or blocks.

#### 2. Deterministic Gap and Zone Geometry

For `N` Top-Level Blocks `B[0 .. N - 1]` and `N + 1` gaps `0 .. N` (`gap k` precedes `B[k]`, `gap N` appends after `B[N - 1]`):

- If `entity.attributes.fixed == "all"`, the allowed gap set is **empty**.
- Otherwise:
  - `min_allowed_gap = max({ i + 1 | 0 <= i < N and B[i].attributes.fixed == "top" } U { 0 })`
  - `max_allowed_gap = min({ i | 0 <= i < N and B[i].attributes.fixed == "bottom" } U { N })`
  - Gap `g` (`0 <= g <= N`) is allowed iff `min_allowed_gap <= g <= max_allowed_gap`.
- **Contradictory Raw `.nom` Fail-Closed:** If `fixed=bottom` precedes `fixed=top` (`min_allowed_gap > max_allowed_gap`), `0` gaps are allowed; fail closed on insertions without crashing so Raw `.nom` can repair.
- **Empty Middle Zone:** If `B[0 .. k - 1]` are `fixed=top` and `B[k .. N - 1]` are `fixed=bottom`, `min_allowed_gap == k == max_allowed_gap`, leaving `gap k` open.
- **Default Append & Paste:** Bottom-bar `Add block:` and untargeted `Ctrl+V` paste insert at `max_allowed_gap` (directly above any `fixed=bottom` suffix). When zero gaps exist, hide `Add block:` and reject untargeted insertions.

#### 3. Move, Drag, Delete, and Clipboard Rules (Non-`template`)

- **Delete & Cut:** Allowed on `B[i]` iff `entity.attributes.fixed != "all"` and `B[i].attributes.fixed` is NOT in `{ "top", "bottom", "lock" }` (re-verified post-commit on cut).
- **Move & Drag:** Moving `B[source]` to `dest` (`dest != source`) is allowed iff `B[source]` is movable AND resulting gap `g = (dest < source) ? dest : dest + 1` satisfies `min_allowed_gap <= g <= max_allowed_gap`. Clamp drag indicators to `[min_allowed_gap, max_allowed_gap]` and omit drag handles on immovable blocks.
- **Copy & Paste:** Copying fixed blocks is allowed. Pasting `stratomicon/nom-blocks` into non-`template` entities MUST validate target gap against `[min_allowed_gap, max_allowed_gap]` and MUST strip `fixed` from pasted copies (preserving other attributes).

#### 4. Template Authoring vs. Enforcement and Raw `.nom` Escape Hatch

- **`template` Entities:** Never restrict block layout operations; expose Edit-mode controls to set, change, and clear `entity.attributes.fixed = "all"` and per-block `fixed = top | bottom | lock`.
- **One-Way Lock on Non-`template`:** Visual Edit mode MAY allow setting `fixed` on an unfixed block when `entity.attributes.fixed != "all"`, and MUST NOT offer a visual unlock control for an existing `fixed` lock.
- **Escape Hatch & Display Hygiene:** Raw `.nom` mode (or MCP/direct edit) can always inspect/modify/remove `fixed`, and `Ctrl+Z` undoes local saves. Display mode omits lock toolbars; Edit mode shows subtle badges (`Pinned top`, `Pinned bottom`, `Locked`, `Structure locked`) and disables forbidden actions.

#### 5. Template Instantiation, Save-as-Template, and Apply-to-Existing Transfer

- **Create from Template & Save as Template:** Copy `entity.attributes` and block `attributes` losslessly.
- **Apply Template to Existing Entity:**
  1. Reject if target already declares `fixed=all`.
  2. If target is empty (`blocks.length == 0`) or `mode == "replace"` with zero fixed blocks, keep cloned block `fixed` attributes and merge `template.entity.attributes` (including `fixed=all`, preserving non-overwritten target attributes within `MAX_HEADER_ATTRS = 16`).
  3. Reject `mode == "replace"` if target contains any fixed block (`top | bottom | lock`).
  4. On non-empty targets under `append` (`max_allowed_gap`) or `prepend` (`min_allowed_gap`, rejected when `min_allowed_gap > max_allowed_gap`), do NOT copy `fixed=all` and strip incoming `fixed=top` / `fixed=bottom` from inserted blocks (retaining `fixed=lock` and non-`fixed` attributes).

## 5. Sync Authoring, Universal Indexing, and Validation Boundary

### 5.1 Sync-Aware Authoring (`STRAT-DOC-009`)

Every save passes through `stratomicon-core`'s rule-blind `NOM Sync 1.0.0` Sync-Aware Writer:

- **Strict Isolation (`NOM-SYNC-003`, `NOM-SYNC-005`):** Editing one Top-Level Block's payload or header `attributes` advances ONLY that block's `<modified_utc>` (`max(now_utc, prev + 1s)`). Editing Entity `attributes`, direct fields, or block list order advances ONLY `Entity.modified`; unchanged units keep `<modified_utc>`.
- **Tombstones (`NOM-SYNC-007`, `NOM-SYNC-008`):** Removing a block records `block <block_id> <deleted_at>` (`max(now_utc, block.modified + 1s)`; `InvalidTimestamp` on overflow). Active Tombstone Protection forbids reusing tombstoned IDs or stripping active tombstones.
- **Tombstone Pruning:** Saves prune expired tombstones using `sync.tombstone_retention_days` (`1..=3650`, default `30`, [STRAT-CONFIG](strat-config-spec.md)) without advancing `Entity.modified`.
- **Identity Immutability (`NOM-SYNC-003` #3):** `save_entity` and ID-bound `save_raw_nom` reject mutating `<entity_id>` (`EntityIdMismatch`) or `<entity_directive>` (`EntityDirectiveMismatch`).

### 5.2 Universal Disposable `SQLite` Index Parity (`STRAT-DOC-010`)

`stratomicon-core` indexes all Layer-1-valid `.nom` files identically into disposable `<app_local_data_dir>/vaults/<vault_id>/index.sqlite3` (`INDEX_SCHEMA_VERSION = 9`, `MAX_VAULT_FILES = 250_000`, `MAX_SEARCH_RESULTS = 200`) via chunked `rayon` parallel scans:

| Table | Purpose & Bounds |
| :--- | :--- |
| `entities` | `(id, relative_path, relative_path_lower, directive, title_plain, modified, block_count, file_mtime_ns, file_size_bytes, revision, validation_*)`, vault-wide Base62 `<entity_id>` uniqueness (`NOM-ID-002`), covering `idx_entities_relative_path_lower`. |
| `entity_fields` | Direct Entity fields (`doc_spec`, `template`, `tags`, `aliases`, `template_spec`, `target_entity`, `description`, `default_folder`, `title_pattern`, external fields), capped at `MAX_INDEXED_ENTITY_FIELDS = 256` per file. |
| `blocks` & `block_fields` | Top-Level Blocks and recursive Nested Sub-Blocks with projected plain text and typed values (`MAX_INDEXED_BLOCK_FIELDS_PER_FILE = 8_192`, `MAX_INDEXED_VALUE_BYTES = 1_024` search truncation without modifying `.nom`). |
| `entity_search_fts` | `FTS5` trigram table over lowercased `relative_path`, `title_plain`, `directive`, and untruncated body text (`MAX_FTS_BODY_BYTES = 131_072`). 1-2 char queries scan pre-lowercased columns for Unicode case-folding parity. |
| `links` | Outgoing links and backlinks (`MAX_INDEXED_LINKS_PER_FILE = 2_048`): (1) `Inline` `[[<node_address>[|<label>]]]` across all `QuotedString` fields (rule-blind at Layer 1); (2) `FieldRef` `BareWord` args typed `entity_id` or `node_address` in active `STRAT-RULESET 0.5.0`. |

- **Coherent caches & rebuild parity:** Stats and graph totals use `PRAGMA data_version` WAL-coherent caches; link-graph queries filter/limit in `SQLite`; `CoreBridge::repair_index` full-rebuild escalations stage off-lock with RAII unwind cleanup. Deleting `index.sqlite3` and rebuilding from `.nom` MUST yield identical index state.

### 5.3 Layered Validation Policy and Schema Introspection (`STRAT-DOC-011`)

- **Structured Writes (`create_entity`, `save_entity`):** When active `CompiledRegistry` matches (`EntityValidationStatus::Matched`), Layer 2 `Error` diagnostics or `truncated == true` MUST reject the write (`SchemaValidationFailed`). `Warning` diagnostics and `UnrecognizedEntity` (when plugin is disabled) stay permitted.
- **Raw, Read, Index, Sync:** `open_vault_file`, `get_entity`, `validate_raw_nom`, `save_raw_nom`, `save_raw_nom_file`, `SQLite` indexing, and `NOM Sync` stay Layer-1-gated and non-blocking on Layer 2 diagnostics (`STRAT-RULESET-013`). Only Layer 1 or `DuplicateEntityId` errors lock Raw mode.
- **Schema Introspection:** Active `CompiledRegistry` rules expose read-only via `CoreApi` -> `ActiveSchemaDto` -> Tauri IPC (`get_active_schema`), HTTP (`GET /api/schema`), MCP (`stratomicon://schema`), and `frontend/transport/index.js`.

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
| `STRAT-DOC-012` | Optional Core Block Plugin Parity | [Section 3.8](#38-optional-core-block-plugin-parity-app-infobox-app-media-app-table-strat-doc-012) |
| `STRAT-DOC-013` | Fixed Blocks and Locked Document Structure | [Section 4.4](#44-fixed-blocks-and-locked-document-structure-strat-doc-013) |
| `STRAT-DOC-TRACE-001` | Normative Rule ID Index | [Appendix A](#appendix-a-normative-rule-id-index-strat-doc-trace-001) |

## Appendix B: Canonical Core Ruleset Skeleton and Worked Examples *(Informative)*

All examples conform to `NOM Base 1.0.0` Canonical Serialization (`NOM-SER-002`).

### B.1 Canonical Core Ruleset Skeleton

- **Core ruleset:** [`plugins/core/app-docs/rulesets/document.nom`](../../plugins/core/app-docs/rulesets/document.nom) (`ent-document`, `ent-template`, and 7 mandatory `blk-*` blocks).
- **Optional Core rulesets:** [`infobox.nom`](../../plugins/core/app-infobox/rulesets/infobox.nom), [`media.nom`](../../plugins/core/app-media/rulesets/media.nom), and [`table.nom`](../../plugins/core/app-table/rulesets/table.nom).

Canonical `NOM 1.0.0` structure excerpt from `document.nom`:

```text
NOM 1.0.0

ruleset 4dOcRmRs01 2026-12-27T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace core
    description "Core STRAT-DOC schema defining document, template, and default building blocks."

    entity_rule ent-document 2026-12-06T00:00:00Z {
        directive document
        blocks open
        unknown_blocks preserve
        unknown_fields preserve
        max_blocks 512
        max_stmts 544
        field doc-spec {
            name doc_spec
            cardinality 1 1
            arg 1 {
                type enum
                values 0.1.0
                default 0.1.0
            }
        }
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
        body "All canonical knowledge lives in `.nom` files. See [[5cOrEdEs1g:b2sUm1|Architecture summary]]."
    }

    code b4cOd1 2026-12-09T12:00:00Z {
        language "rust"
        body "fn main() {\n    println!(\"Hello Stratomicon\");\n}"
    }

    list b7lSt1 2026-12-27T12:00:00Z {
        item 0 unchecked "**Unpack hardware** (`SN-2026-X`)"
        item 1 ordered "Plug uplink into **Port 1** (`eth0`)"
        item 0 checked "Initial power-on test passed (==GREEN==)"
    }

    divider b8dIv1 2026-12-27T12:00:00Z {
    }

    callout b6cAl1 2026-12-06T12:00:00Z {
        tone info
        heading "Disposable SQLite cache"
        body "Delete and rebuild `index.sqlite3` from `.nom` files at any time."
    }
}
```

### B.3 Canonical `template` and Fixed-Block Examples

Pinned-header/footer template (`fixed=top`, editable middle `{{cursor}}`, `fixed=bottom`):

```text
NOM 1.0.0

template 8tPlFxEd01 2026-12-30T00:00:00Z {
    template_spec 0.1.0
    target_entity document
    description "Meeting note with pinned header and footer."
    tags "meeting"
    default_folder "notes/{{year}}"
    title_pattern "{{date}} - {{prompt:Topic}}"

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

Locked-structure document (`fixed=all`; block contents editable, layout immutable outside Raw `.nom`):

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

### B.4 Optional Core and External Plugin Block Examples

```text
NOM 1.0.0

document 4sEkAlK001 2026-12-27T12:00:00Z {
    doc_spec 0.1.0

    app-media::image b0iMg1 2026-12-27T12:00:00Z {
        src "assets/diagram.png"
        caption "System overview"
        align center
        width medium
    }

    app-table::table b1tBl1 2026-12-27T12:00:00Z {
        caption "System worlds"
        header "World" "Type" "Population"
        align left center right
        row "[[4pLnAlK001|Alkara Prime]]" "**Hive world**" "4.2B"
    }

    app-table::query b3qRy1 2026-12-27T12:00:00Z {
        caption "Linked planets"
        target entities
        entity_type document
        links_to self
        where properties.typ eq "Planet"
        column title "Planet" left link
        column properties.typ "Type" center badge
        sort properties.population desc
        limit 50
    }

    acme::card card01 2026-12-27T12:05:00Z {
        state active
        related 5cOrEdEs1g:b2sUm1
        detail d1 {
            complete false
            label "External plugin block example"
        }
    }
}
```

## Appendix C: Current Baseline *(Informative)*

- **Stable wire headers:** `doc_spec 0.1.0` and `template_spec 0.1.0` are unchanged; `divider`, `document.aliases`, `template.default_folder`, `template.title_pattern`, nested formatting links, forward-link stubs, and `STRAT-DOC-013` `fixed` attributes are strictly additive with zero `.nom` format migration.
- **Unified `list` block (pre-1.0 clean cut):** `checklist` (`blk-checklist`) is replaced by `list` without a compatibility shim; legacy `checklist` blocks remain Layer-1-valid (`NOM-EXT-001`) and render read-only until updated in Raw `.nom` mode.
- **Namespaced media blocks:** Legacy unprefixed `image` or pre-rename `app-images::*` blocks remain Layer-1-valid and read-only (`NOM-EXT-001`); new media blocks emit `app-media::image`, `app-media::video`, and `app-media::audio`.
- **Parity contract:** All optional Core (`app-infobox`, `app-media`, `app-table`) and External block plugins compile identically under `namespace <plugin_id>` and degrade to read-only cards when disabled.
