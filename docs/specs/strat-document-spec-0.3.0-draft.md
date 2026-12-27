# Stratomicon Document and Template Entity Specification (Working Draft)

**Version:** 0.3.0-draft
**Status:** Working Draft (extends `STRAT-DOC 0.2.0`; delivered by mandatory Core plugin `app-docs` on top of [NOM Base 1.0.0](nom-base-spec-1.0.0.md), [NOM Sync 1.0.0](nom-sync-spec-1.0.0.md), [STRAT-RULESET 0.5.0](strat-ruleset-spec-0.5.0.md), and [STRAT-PLUGIN 0.5.0-draft](strat-plugin-spec-0.5.0-draft.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec-1.0.0.md))
**Entity Directives:** `document`, `template`

This working draft updates **Stratomicon Document (`STRAT-DOC 0.2.0`)** to define seven mandatory `namespace core` `STRAT-DOC` building blocks (`text`, `heading`, `properties`, `callout`, `code`, `list`, `divider`) by replacing the legacy flat `checklist` block with a unified heterogeneous `list` block supporting bullet, ordered, and checkable (`unchecked` / `checked`) items mixed freely at nesting depths `0..=6`, add an optional direct `aliases` lookup field on `document` entities, and keep optional domain blocks such as images (`app-images::image`, delivered by optional Core plugin `app-images`) and static/query tables (`app-table::table` and `app-table::query`, delivered by optional Core plugin `app-table`) owned by optional Core or External plugins under strict external-plugin namespace parity (`namespace <plugin_id>`, `<plugin_id>::<noun>` directive).

`STRAT-DOC` continues to be delivered declaratively via `plugins/core/app-docs/rulesets/document.nom` and vanilla Web Component UI handlers (`entity_handler` and `block_handler`). `stratomicon-core` and `stratomicon-protocol` MUST remain strictly entity-blind and MUST NOT hardcode `document`, `template`, or any concrete building block type.

## 1. Delta from `STRAT-DOC 0.2.0` (`STRAT-DOC-012`)

All normative rules from [STRAT-DOC 0.2.0](strat-document-spec-0.2.0.md) (`STRAT-DOC-001` through `STRAT-DOC-011`, `document` and `template` entity schemas, the retained `app-docs` core blocks `text`/`heading`/`properties`/`callout`/`code`, `STRAT-DOC-007` minimal inline formatting, `STRAT-DOC-008` template instantiation, `STRAT-DOC-009` sync authoring, `STRAT-DOC-010` SQLite index parity, and `STRAT-DOC-011` layered validation) remain unchanged with the following architectural changes:

1. **Mandatory Core Block Set (`STRAT-DOC-005`):** Seven `app-docs` blocks (`text`, `heading`, `properties`, `callout`, `code`, `list`, `divider`) are registered under `namespace core` by mandatory Core (`required true`). Section 3.4 (`checklist` block) of `STRAT-DOC 0.2.0` is removed and superseded by the unified heterogeneous `list` block below; Section 3.7 (`image` block under `namespace core`) of `STRAT-DOC 0.2.0` is superseded by Optional Core plugin ownership below. Mandatory Core `app-docs` registers nine vanilla Web Component handlers under `STRAT-PLUGIN 0.4.0`: `stratomicon-document-view` and `stratomicon-template-view` (`entity_handler`), plus `stratomicon-text-block`, `stratomicon-heading-block`, `stratomicon-properties-block`, `stratomicon-callout-block`, `stratomicon-code-block`, `stratomicon-list-block`, and `stratomicon-divider-block` (`block_handler`).
2. **Optional Core Block Plugin Parity (`app-images`, `app-table`, and Future Blocks):**
   - Optional Core plugins (`origin core`, `required false`) that contribute `.nom` blocks MUST follow the exact same rules as External plugins (`STRAT-PLUGIN 0.5.0-draft`, ADR-0001): their rulesets compile with `(RulesetOrigin::External, plugin_id)`, declare `namespace <plugin_id>`, and prefix all block directives as `<plugin_id>::<noun>`.
   - `app-images` (`origin core`, `required false`) ships `plugins/core/app-images/rulesets/image.nom` (`namespace app-images`, `directive app-images::image`, `applies_to *`, fields `src`, `alt`, `caption`, `align`, `width`, `backdrop`) and registers `block_handler bh-image` -> `<stratomicon-image-block>` (`nom.onRegisterCardChrome("framed")`, existing vault image picker only, resting `Open` via `shell.openVaultFile`).
   - `app-table` (`origin core`, `required false`, zero WASM, zero `ui_slot`, `permissions file:read`) ships `plugins/core/app-table/rulesets/table.nom` (`namespace app-table`) declaring two `applies_to *` blocks (`sub_blocks closed`, `unknown_fields preserve`):
     - `app-table::table` (`block_handler bh-table` -> `<stratomicon-table-block>`): static Markdown/Obsidian-style table with optional `caption`, optional `header` (`cardinality 0 1`, `1..=64` cells; omitted for header-less tables such as two-column infoboxes), optional `align` (`left | center | right`, omitted when all columns are `left`), and `0..=512` `row` statements (`1..=64` cells). Cell strings support full `STRAT-DOC-007` inline formatting and canonical `[[...]]` interlinks, fresh unsaved empty blocks expand in Edit mode to Obsidian's default `2` columns by (`1` header + `1` body row), and resting view renders a Canonical Framed Block Card (`nom.onRegisterCardChrome("framed")`) with one-click Markdown copy.
     - `app-table::query` (`block_handler bh-query` -> `<stratomicon-query-table-block>`): embedded live vault query table (`caption`, optional `view_ref` `<plugin_id>:<view_id>`, `target entities | blocks`, `entity_type`, `block_type`, `path_prefix`, `links_to`/`linked_from` supporting `self`/`$self` or 10-char Base62 entity IDs, `0..=16` `where` filters, `0..=32` `column` declarations with `<block_directive>.<field>` projection such as `properties.typ`, `0..=4` `sort` clauses, and `limit 1..=200`). Executes entity-blind `VaultQuery` (with `select_block_fields`) in resting view, renders clickable entity navigation, sorting, quick filter, pagination, and Markdown copy, and refreshes via lifecycle-scoped `NomPluginContext.onEvent`.
   - Authoring UIs (`app-docs`) strip the `<plugin_id>::` prefix in display labels (for example `"Image"` for `app-images::image`, `"Table"` for `app-table::table`, `"Query"` for `app-table::query`) whenever unambiguous across active rules, appending `(<plugin_id>)` only when two active plugins share the same local noun.
3. **Disabled Optional Block Degradation (`STRAT-DOC-006`):**
   - When an optional Core or External block plugin (such as `app-images`) is disabled, its ruleset and `block_handler` are excluded from active compilation and the Add block bar.
   - Existing `.nom` blocks using that directive (such as `app-images::image`) remain Layer-1-valid, indexed, and synced (`NOM-EXT-001`), and MUST be **strictly non-processable in visual Display mode**: the workspace displays a read-only notice card (`"Plugin disabled"` / `"Dependency missing"` with `"Open plugin settings"` and read-only field summary), refuses click-to-edit and programmatic `startInlineEdit`, and omits `"Edit block"` from the block context menu. Users may still inspect or edit the block losslessly in Raw `.nom` mode.
4. **Canonical Forward-Link Workflow and Importer Contract (`STRAT-DOC-007`, [ADR-0003](../decisions/0003-forward-link-workflow.md)):**
   - Stored `.nom` text MUST NOT introduce a separate unresolved or planned title-link syntax; every inline interlink stays a canonical `NOM-ADDR-001` Base62 address (`[[<node_address>[|<label>]]]`).
   - Authoring UIs (`app-docs`) support forward linking via one-click stub-entity creation in `[[` autocomplete: selecting `Create "<title>"` persists a minimal valid `document` entity (`doc_spec 0.1.0`, zero blocks, bare titles targeting vault root `<title>.nom`, explicit `folder/<title>` targeting `folder/<title>.nom`) via `create_entity` without navigating away, then inserts `[[<entity_id>]]`.
   - Vault importers encountering unresolved wikilink targets MUST materialize deduplicated minimal `document` stub entities via `create_entity` in a first pass and emit canonical `[[<entity_id>[|<label>]]]` interlinks in a second pass.
   - Links targeting deleted or absent Base62 IDs remain non-destructive broken-link indicators (`.nom-link-broken`, reporting `<entity_id> (missing)` when unlabeled) without recreating or reusing deleted IDs.
5. **Inline Formatting Expansion (`~~strikethrough~~`, `==highlight==`), Nested Links, External Links, Explicit Labels, and `NOM-LEX-003` Property Keys (`STRAT-DOC-007`):**
   - **Strikethrough (`~~...~~`) and Highlight (`==...==`):** Extends the `STRAT-DOC-007` minimal inline set to (`bold`, `italic`, `strikethrough`, `highlight`, `code`, `links`) while keeping `NOM Base 1.0.0` storage unchanged:
     - `~~text~~`: Non-empty strikethrough span closed by `~~` (rendered as `<del>`). Single `~` never triggers formatting; unclosed or empty `~~~~` stays literal `~~`.
     - `==text==`: Non-empty highlight span closed by an exact `==` pair (rendered as `<mark class="nom-highlight">` using Tier 2 `--warn-soft` and inherited text ink). Both opening and closing `==` MUST be exact two-character runs (never part of `===` or longer) and MUST be flanked internally by non-whitespace scalars so prose equality expressions (`a == 1 and b == 2`, `a === b`, `====`) remain literal plain text.
     - Authoring UIs (`app-docs`) expose `Strikethrough` (`Ctrl+Shift+X`) and `Highlight` (`Ctrl+Shift+H`) alongside `Bold`, `Italic`, `Code`, and `Link` in the inline formatting toolbar and editor context menu.
   - **Links Inside Formatting Containers (`**...**`, `*...*`, `~~...~~`, `==...==`):** Formatted spans hold bounded non-formatting child spans (depth `1`, cumulative outer plus child cap `MAX_INLINE_SPANS = 512`), supporting nested canonical `[[...]]` interlinks and external links while keeping inline code (`` `...` ``) strictly verbatim and disallowing cross-nesting across formatting delimiters. Unclosed or empty `**` / `~~` / `==` delimiters consume literally. Core SQLite indexing (`extract_plain_text_and_links`) MUST extract nested `[[...]]` interlinks into `links` and strip formatting delimiters into clean `FTS5` plain text.
   - **External Links (`url` and `local_path`):** Single-pass `O(N)` inline parsing recognizes validated `url` links (`[label](http(s)://...)` and bare `http(s)://...`, `<= 2048` UTF-8 bytes, no `@` userinfo, controls, backslashes, or `BiDi`) and validated `local_path` links (`[label](file:///...)`, bare `file:///...`, and explicit `[label](/abs/path)`, `[label](~/path)`, `[label](C:/path)` / `[label](C:\path)`, rejecting `..` traversal, UNC prefixes `//`/`\\`, non-local `file://host/...`, controls, and `BiDi`, and never autolinking bare `/foo/bar` prose). Activation routes through the Shell's authoritative `shell.openExternalLink(kind, target, options)` and local per-device `link-handling` overrides (`STRAT-CONFIG 0.10.0-draft`, `STRAT-PLUGIN 0.5.0-draft`), with OS local-path handling strictly reveal-only in the OS file manager (never executing files).
   - **Explicit Interlink Labels:** When a canonical interlink supplies an explicit label (`[[<entity_id>:<block_id>|<label>]]`), visual renderers MUST display `<label>` verbatim without appending ` :<block_id>` (preserving ` :<block_id>` only for unlabeled block links and retaining `<entity_id>:<block_id>` on element tooltips).
   - **Property Key Validation (`NOM-LEX-003`):** Visual `properties` block editors validate field keys against full `NOM-LEX-003` directive syntax (`[a-zA-Z_][a-zA-Z0-9_-]*`, optional single `::`, `1..=64` ASCII bytes), matching `stratomicon-library::is_valid_directive_name`.
6. **Document Entity Aliases (`STRAT-DOC-003`):**
   - Extends `document` (`ent-document`, documents only; `template` omits `aliases`) with optional direct entity field `aliases` (`cardinality 0 1`, `arg rest` of `1..=64` `QuotedString` values, each `1..=128` Unicode scalars; omitted completely when empty per `NOM-GRAM-001`). See Section 3.
7. **Template Defaults, Placeholder Expansion, and Apply-to-Existing (`STRAT-DOC-004`, `STRAT-DOC-008`):**
   - Extends `template` (`ent-template`) with optional direct entity fields `default_folder` and `title_pattern`, defines deterministic single-pass `{{...}}` placeholder and `{{prompt:...}}` expansion during client-side instantiation (skipping entire verbatim `code` blocks), and specifies non-destructive template application and one-click stub hydration on existing entities. See Section 4.

## 2. Additional Mandatory Core Building Blocks (`STRAT-DOC-005`)

Both new core default blocks are Top-Level Blocks (`depth == 2` body, `<directive> <block_id> <modified_utc> { ... }`) registered under `namespace core` in `plugins/core/app-docs/rulesets/document.nom` with `applies_to document template`, `sub_blocks closed`, and `unknown_fields preserve`.

### 2.1 `list` Block

Unified heterogeneous list block mixing bullet, ordered, and checkable (`unchecked` / `checked`) items freely across up to seven visual nesting levels (`depth 0..=6`) without consuming additional `document`/`template` `max_blocks` slots (`sub_blocks closed`, `unknown_fields preserve`, `max_stmts 272`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `item` | `0..=256` (Repeatable) | 3 args: `arg 1` `BareWord` (`int`, `range 0 6`, default `0`), `arg 2` `BareWord` (`enum`: `bullet` \| `ordered` \| `unchecked` \| `checked`, default `bullet`), `arg 3` `QuotedString` (`string`, default `""`) | `item <depth> <kind> "<text>"` records one list item at nesting depth `0` (top level) through `6` (maximum nested depth) with per-item kind (`bullet`, `ordered`, `unchecked`, or `checked`). Item text supports `STRAT-DOC-007` inline formatting and canonical interlinks (bounded by `NOM-VAL-002` `MAX_TOKEN_BYTES`). |

**Normative Authoring and Rendering Rules:**

1. **Deterministic Skipped-Depth Display Clamping:** When rendering a `list` block authored in Raw `.nom` or via MCP whose item depth jumps by more than `1` relative to the preceding item (or starts above `0`), UI renderers MUST clamp the displayed nesting depth to `min(6, prev_effective_depth + 1)` (with `prev_effective_depth = -1` before item `0`) without mutating the stored `.nom` AST unless the user edits the block.
2. **Per-Depth Ordered Counter and Marker Cycling:** Each effective nesting depth maintains an independent sequential counter for contiguous `ordered` siblings: nested child items of any kind MUST NOT reset a parent depth's counter, while any non-ordered sibling (`bullet`, `unchecked`, `checked`) at the same depth MUST reset that depth's ordered counter so a subsequent `ordered` run restarts at `1`. Ordered markers cycle by `depth % 3` (`decimal` `1.`, `lower-alpha` `a.`, `lower-roman` `i.`) with `tabular-nums`; bullet markers cycle `•`, `◦`, `▪` by `depth % 3`.
3. **Interactive Resting Checkboxes and Visual Hierarchy:** Resting `list` blocks SHOULD use the Borderless Prose archetype (matching `text`) with identical Display and Edit coordinates (zero layout shift), aligned marker slots, subtle vertical indent guides for `depth > 0`, strikethrough + muted ink + `--success-soft` highlight for `checked` rows, and live clickable checkboxes in both Display and Edit resting modes (toggling `unchecked` <-> `checked` optimistically without opening inline edit mode and reverting on save failure).
4. **Tree Preservation and Editing:** Indenting (`Tab`) and outdenting (`Shift+Tab`) in the inline editor MUST keep contiguous deeper descendants attached to the shifted item within `0..=6`, MUST ignore IME composition keystrokes, MUST support per-row kind switching (`Bullet` / `Numbered` / `Task`), `Shift+Enter` kind inheritance (`checked` spawning `unchecked`), quick-add controls (`+ Bullet`, `+ Numbered`, `+ Task`), uniform subtree promotion on parent removal, the `256`-item ceiling, and lossless preservation of unrecognized extra fields and sub-blocks (`NOM-EXT-001`).

### 2.2 `divider` Block

Horizontal visual section divider (`sub_blocks closed`, `unknown_fields preserve`, `max_stmts 16`):

- Declares zero required or named fields. Canonical serialization (`NOM-SER-002`) emits an empty Top-Level Block with zero body statements (`divider <block_id> <modified_utc> {` followed on the next line by a matching indented `}`).
- Authoring UIs MUST render a semantic horizontal rule (`<hr>`) in resting Display and Edit modes using identical borderless vertical/horizontal metrics (zero layout shift), MUST preserve unrecognized extra fields losslessly (`NOM-EXT-001`), and SHOULD persist newly added zero-field closed blocks immediately without opening an empty inline text editor while still allowing click/keyboard selection in Edit mode to access block actions (`Up`, `Down`, `Duplicate`, `Remove`, `:blockId` copy link).

## 3. Document Entity `aliases` Field (`STRAT-DOC-003`)

Direct Entity field (`depth == 1`, preceding Top-Level Blocks) declared on `ent-document` in `plugins/core/app-docs/rulesets/document.nom` (not declared on `ent-template` and never copied during `STRAT-DOC-008` template instantiation):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `aliases` | `0..=1` (Optional) | `1..=64` `QuotedString`s (`arg rest`) | Each alias MUST contain `1..=128` Unicode scalars (bounded to `<= 512` UTF-8 bytes, staying below `MAX_INDEXED_VALUE_BYTES = 1_024` without truncation). Omit the `aliases` statement completely when the document has zero aliases (`NOM-GRAM-001`). |

**Normative Authoring, Indexing, and Lookup Rules:**

1. **Filename-Stem Title Invariant Preserved:** `aliases` provides secondary lookup names (for example `"Rat von Alkara"` for `Alkara Verteidigungsrat.nom`, or `"Space Marines"` for `Adeptus Astartes.nom`) and MUST NOT replace the `.nom` filename stem as the document's canonical display title.
2. **Authoring Normalization and Preservation:** Authoring UIs MUST trim leading and trailing whitespace on entered aliases, MUST NOT split aliases on commas or colons (allowing entries such as `"Alkara, Rat von"` or `"English Original: Space Marines"` verbatim), MUST reject empty values, values exceeding `128` Unicode scalars, Layer-1-invalid control/BiDi characters (`NOM-LEX-001`), or lists exceeding `64` aliases, SHOULD deduplicate case-insensitively while preserving first-entered casing, and MUST preserve all other direct fields, unknown fields, and blocks losslessly (`NOM-EXT-001`). Updating `aliases` via `CoreApi::set_entity_field` / `remove_entity_field` advances only `Entity.modified` without modifying unchanged block timestamps (`NOM-SYNC-003`).
3. **Universal Indexing and External-Entity Parity:** Because `aliases` is a standard direct Entity field, `stratomicon-core` indexes every argument token rule-blindly into `entity_fields`, attaches it to `EntitySummary.fields`, exposes it to `VaultQuery`, and includes it in `entity_search_fts` with full `SQLite` rebuild parity (`STRAT-DOC-010`) and zero core hardcoding. Any external plugin entity that declares a direct `aliases` field with `QuotedString` arguments receives the same Quick Switcher and interlink autocomplete lookup behavior in `app-docs`.
4. **Quick Switcher and `[[` Autocomplete Lookup (`STRAT-DOC-007`):**
   - Quick Switcher and `[[` interlink autocomplete MUST match queries case-insensitively against `aliases` alongside filename-stem titles, IDs, and paths, ranking exact and prefix alias matches directly below exact and prefix title matches and surfacing the matched alias label in the result row (`aka <alias>`).
   - `[[` trigger detection MUST treat `:` as a block deep-link separator (`[[<entity_id>:<block_query>`) only when the prefix before `:` is a valid 10-character Base62 `<entity_id>` (`NOM-ID-001`), so alias queries containing colons remain entity lookups.
   - Selecting an alias-matched candidate in `[[` autocomplete MUST insert the canonical unlabeled interlink `[[<entity_id>]]` by default (`Enter` or `Tab`) so rendered labels track live filename renames, and SHOULD support `Shift+Enter` or `Shift+Click` to insert a labeled interlink `[[<entity_id>|<matched_alias>]]` (sanitizing `[`, `]`, `|`, line breaks, and control characters so `NOM-ADDR-001` framing stays valid, and falling back to canonical `[[<entity_id>]]` if sanitization leaves an empty label).

## 4. Template Defaults, Placeholder Expansion, and Apply-to-Existing (`STRAT-DOC-004`, `STRAT-DOC-008`)

### 4.1 Optional `template` Default Path and Title Fields (`STRAT-DOC-004`)

Extends `ent-template` in `plugins/core/app-docs/rulesets/document.nom` with two optional direct Entity fields (`depth == 1`, omitted completely when empty per `NOM-GRAM-001`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `default_folder` | `0..=1` (Optional) | 1 `QuotedString` (`string`, `length 1 256`) | Optional vault-relative destination folder prefix (for example `"tasks"` or `"journal/{{year}}/{{month}}"`). Expanded values MUST normalize to safe vault-relative segments (rejecting `.`, `..`, NUL, controls, `BiDi`, and forbidden OS filename characters). |
| `title_pattern` | `0..=1` (Optional) | 1 `QuotedString` (`string`, `length 1 200`) | Optional starter filename-stem pattern (for example `"{{date}}"` or `"{{date}} - {{prompt:Topic}}"`), expanded before cross-platform filename validation. |

Both `default_folder` and `title_pattern` are template-only metadata fields and MUST be omitted from the instantiated entity's direct fields alongside `template_spec`, `target_entity`, and `description`.

### 4.2 Deterministic Client-Side Placeholder Expansion (`STRAT-DOC-008`)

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
   - Expanded strings MUST satisfy Layer 1 lexical safety (`NOM-LEX-001`, `NOM-VAL-002` `MAX_TOKEN_BYTES`) before persistence; expanded tags exceeding `64` scalars or becoming empty are omitted cleanly.

### 4.3 Applying a Template to an Existing Entity and Stub Hydration (`STRAT-DOC-008`, [ADR-0003](../decisions/0003-forward-link-workflow.md))

Authoring clients (`app-docs`) support applying any compatible `template` (`target_entity == active_entity.directive`) to an already-existing `.nom` entity, with streamlined one-click hydration for empty / forward-link stub entities (`block_count == 0`):

1. **Identity and Metadata Preservation:** Applying a template MUST preserve `entity.id`, `entity.directive`, `aliases`, incoming backlinks, and unrecognized direct fields (`NOM-EXT-001`).
2. **Fresh Block IDs and Tombstone Safety (`NOM-SYNC-008`):** Every cloned Top-Level Block MUST receive a fresh sibling-unique 6-character Base62 `<block_id>` disjoint from all live block IDs (at any depth) and all active `deleted` tombstones in the target entity, with `modified = null`.
3. **Insertion Modes:** Clients default to non-destructive `append` (adding cloned blocks after existing blocks), MAY omit the insertion-mode selector when `block_count == 0`, and MAY offer `prepend` (before existing blocks) and explicit `replace` (replacing existing blocks so `NOM Sync` records proper tombstones for removed blocks) on non-empty entities.
4. **Tags and Provenance:** Starter `tags` (after optional placeholder expansion) merge into existing tags with deduplication when enabled. Direct field `template <template_id>` is set ONLY when the target entity schema supports `template` (`entity_id`) and the target entity does not already declare `template`.
5. **One-Click Empty-Stub Bar (`block_count == 0`):** When an open non-template `.nom` entity has zero blocks, no active OCC conflict, is not in Raw `.nom` view, and at least one compatible template exists, `app-docs` displays an inline template bar in both Display and Edit modes featuring up to `6` compatible quick-pick template chips (with optional `default_folder/` hints) plus `"Apply template..."`. Clicking a prompt-free quick chip applies the template immediately; clicking a quick chip containing `{{prompt:...}}` variables opens the `"Apply template..."` dialog pre-selected to that template. After persisting blocks, the client switches to Edit mode and focuses the first editable applied block (`{{cursor}}` block when editable, otherwise the first editable block skipping `divider` and unrecognized/disabled blocks).
6. **Target Folder Relocation (`default_folder`) and Collision Fallback:** When the applied template declares a valid `default_folder` that differs from the entity's current folder, applying the template moves the entity to `<expanded_default_folder>/<filename>.nom` via OCC-guarded `CoreApi::move_entity` (enabled by default on one-click chips and default-checked in the `"Apply template..."` dialog, where the user can uncheck it), expanding `{{folder}}` against the effective destination folder. Because interlinks store immutable Base62 IDs (`NOM-ADDR-001`), relocation preserves the entity's ID and all incoming backlinks without rewriting referring notes. If a case-insensitive path collision exists across indexed entities or vault files, if the destination exceeds `1024` UTF-8 bytes, or if the move fails, the client MUST still persist the applied template blocks in place without overwriting the colliding file and report an informative notice.
7. **Atomic Save and Undo:** Block persistence executes via a single OCC-guarded `save_entity` mutation (`NOM-SYNC-003`) so undo history (`Ctrl+Z`) reverts the applied template blocks in one step.

## 5. Backward Compatibility and Migration Notes (`0.2.0` to `0.3.0`)

- `doc_spec 0.1.0` and `template_spec 0.1.0` entity headers remain unchanged.
- `divider`, optional `document.aliases`, and optional `template.default_folder` / `template.title_pattern` are strictly additive under `namespace core`.
- Existing templates without `{{...}}` placeholders behave identically to `STRAT-DOC 0.2.0`, and literal `{{...}}` tokens inside `code` blocks or unrecognized names remain unchanged.
- **Pre-1.0 breaking replacement (`checklist` -> `list`):** `STRAT-DOC 0.3.0-draft` removes `blk-checklist` and `<stratomicon-checklist-block>` without a compatibility shim. Existing `.nom` files authored under `STRAT-DOC 0.1.0` or `0.2.0` containing `checklist <block_id> <utc> { item <bool> "<text>" }` blocks remain 100% Layer-1-valid and preserved losslessly across reads, saves, indexing, and sync (`NOM-EXT-001`), rendering as unrecognized read-only blocks in visual Display mode until updated in Raw `.nom` mode to `list <block_id> <utc> { item 0 unchecked|checked "<text>" }`.
- Existing `.nom` files authored under `STRAT-DOC 0.2.0` containing unprefixed `image <block_id> <utc> { ... }` blocks remain 100% Layer-1-valid and preserved losslessly across reads, saves, indexing, and sync (`NOM-EXT-001`). They render as unrecognized read-only blocks in visual Display mode until updated to `app-images::image` in Raw `.nom` mode.
- New image blocks inserted by `app-docs` (when `app-images` is active) or copied via `app-gallery` (`Copy .nom block`) emit canonical `app-images::image` blocks.
- Forward-link stub creation uses standard `doc_spec 0.1.0` `document` entities and canonical `NOM-ADDR-001` interlinks, requiring zero `.nom` format or `SQLite` index migration.
- Inline syntax remains 100% stored inside existing `NOM Base 1.0.0` quoted string fields with zero file format migration; vaults with existing `**[[...]]**`, `~~[[...]]~~`, or `==[[...]]==` links gain indexed backlinks and clean plain-text search automatically on save or SQLite index rebuild.

## Appendix A: Canonical `aliases`, `list`, and `divider` Examples *(Informative)*

```text
NOM 1.0.0

document 4wElC0mE1a 2026-12-27T12:00:00Z {
    doc_spec 0.1.0
    aliases "Rat von Alkara" "Space Marines"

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

    list b9lSt2 2026-12-27T12:00:00Z {
        item 0 ordered "Sequential step 1: **Initialize** (`init --force`)"
        item 1 bullet "Validate `config.nom` against [[5cOrEdEs1g|Core architecture]]"
        item 1 bullet "Verify TLS certificate chain"
        item 0 ordered "Sequential step 2: **Start sync stream**"
        item 1 ordered "Validate protocol handshake"
        item 2 ordered "Verify SHA-256 block digest"
        item 0 bullet "Intervening bullet resets the depth-0 ordered counter"
        item 0 ordered "New ordered run starts at 1."
    }
}
```

## Appendix B: Optional Core `app-images::image` Ruleset Example *(Informative)*

```text
NOM 1.0.0

ruleset 6iMgRmRs01 2026-12-27T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace app-images
    description "Optional Core image embed block schema provided by app-images."

    block_rule blk-image 2026-12-27T00:00:00Z {
        directive app-images::image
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

## Appendix C: Optional Core `app-table::table` and `app-table::query` Examples *(Informative)*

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
