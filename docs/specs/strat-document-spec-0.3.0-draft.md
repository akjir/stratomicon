# Stratomicon Document and Template Entity Specification (Working Draft)

**Version:** 0.3.0-draft
**Status:** Working Draft (extends `STRAT-DOC 0.2.0`; delivered by mandatory Core plugin `app-docs` on top of [NOM Base 1.0.0](nom-base-spec-1.0.0.md), [NOM Sync 1.0.0](nom-sync-spec-1.0.0.md), [STRAT-RULESET 0.5.0](strat-ruleset-spec-0.5.0.md), and [STRAT-PLUGIN 0.5.0-draft](strat-plugin-spec-0.5.0-draft.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec-1.0.0.md))
**Entity Directives:** `document`, `template`

This working draft updates **Stratomicon Document (`STRAT-DOC 0.2.0`)** to expand the mandatory `namespace core` `STRAT-DOC` building block set to eight `app-docs` core blocks (`text`, `heading`, `properties`, `checklist`, `callout`, `code`, `list`, `divider`) while keeping optional domain blocks such as images (`app-images::image`, delivered by optional Core plugin `app-images`) and future optional blocks (such as `table`) owned by optional Core or External plugins under strict external-plugin namespace parity (`namespace <plugin_id>`, `<plugin_id>::<noun>` directive).

`STRAT-DOC` continues to be delivered declaratively via `plugins/core/app-docs/rulesets/document.nom` and vanilla Web Component UI handlers (`entity_handler` and `block_handler`). `stratomicon-core` and `stratomicon-protocol` MUST remain strictly entity-blind and MUST NOT hardcode `document`, `template`, or any concrete building block type.

## 1. Delta from `STRAT-DOC 0.2.0` (`STRAT-DOC-012`)

All normative rules from [STRAT-DOC 0.2.0](strat-document-spec-0.2.0.md) (`STRAT-DOC-001` through `STRAT-DOC-011`, `document` and `template` entity schemas, the six prior `app-docs` core blocks `text`/`heading`/`properties`/`checklist`/`callout`/`code`, `STRAT-DOC-007` minimal inline formatting, `STRAT-DOC-008` template instantiation, `STRAT-DOC-009` sync authoring, `STRAT-DOC-010` SQLite index parity, and `STRAT-DOC-011` layered validation) remain unchanged with the following architectural changes:

1. **Mandatory Core Block Set (`STRAT-DOC-005`):** Eight `app-docs` blocks (`text`, `heading`, `properties`, `checklist`, `callout`, `code`, `list`, `divider`) are registered under `namespace core` by mandatory Core (`required true`). Section 3.7 (`image` block under `namespace core`) of `STRAT-DOC 0.2.0` is superseded by Optional Core plugin ownership below. Mandatory Core `app-docs` registers ten vanilla Web Component handlers under `STRAT-PLUGIN 0.4.0`: `stratomicon-document-view` and `stratomicon-template-view` (`entity_handler`), plus `stratomicon-text-block`, `stratomicon-heading-block`, `stratomicon-properties-block`, `stratomicon-checklist-block`, `stratomicon-callout-block`, `stratomicon-code-block`, `stratomicon-list-block`, and `stratomicon-divider-block` (`block_handler`).
2. **Optional Core Block Plugin Parity (Blueprint for `app-images`, `table`, and Future Blocks):**
   - Optional Core plugins (`origin core`, `required false`) that contribute `.nom` blocks MUST follow the exact same rules as External plugins (`STRAT-PLUGIN 0.5.0-draft`, ADR-0001): their rulesets compile with `(RulesetOrigin::External, plugin_id)`, declare `namespace <plugin_id>`, and prefix all block directives as `<plugin_id>::<noun>`.
   - `app-images` (`origin core`, `required false`) ships `plugins/core/app-images/rulesets/image.nom` (`namespace app-images`, `directive app-images::image`, `applies_to *`, fields `src`, `alt`, `caption`, `align`, `width`, `backdrop`) and registers `block_handler bh-image` -> `<stratomicon-image-block>` (`nom.onRegisterCardChrome("framed")`, existing vault image picker only, resting `Open` via `shell.openVaultFile`).
   - Authoring UIs (`app-docs`) strip the `<plugin_id>::` prefix in display labels (for example `"Image"` for `app-images::image`) whenever unambiguous across active rules, appending `(<plugin_id>)` only when two active plugins share the same local noun.
3. **Disabled Optional Block Degradation (`STRAT-DOC-006`):**
   - When an optional Core or External block plugin (such as `app-images`) is disabled, its ruleset and `block_handler` are excluded from active compilation and the Add block bar.
   - Existing `.nom` blocks using that directive (such as `app-images::image`) remain Layer-1-valid, indexed, and synced (`NOM-EXT-001`), and MUST be **strictly non-processable in visual Display mode**: the workspace displays a read-only notice card (`"Plugin disabled"` / `"Dependency missing"` with `"Open plugin settings"` and read-only field summary), refuses click-to-edit and programmatic `startInlineEdit`, and omits `"Edit block"` from the block context menu. Users may still inspect or edit the block losslessly in Raw `.nom` mode.
4. **Canonical Forward-Link Workflow and Importer Contract (`STRAT-DOC-007`, [ADR-0003](../decisions/0003-forward-link-workflow.md)):**
   - Stored `.nom` text MUST NOT introduce a separate unresolved or planned title-link syntax; every inline interlink stays a canonical `NOM-ADDR-001` Base62 address (`[[<node_address>[|<label>]]]`).
   - Authoring UIs (`app-docs`) support forward linking via one-click stub-entity creation in `[[` autocomplete: selecting `Create "<title>"` persists a minimal valid `document` entity (`doc_spec 0.1.0`, zero blocks, bare titles targeting vault root `<title>.nom`, explicit `folder/<title>` targeting `folder/<title>.nom`) via `create_entity` without navigating away, then inserts `[[<entity_id>]]`.
   - Vault importers encountering unresolved wikilink targets MUST materialize deduplicated minimal `document` stub entities via `create_entity` in a first pass and emit canonical `[[<entity_id>[|<label>]]]` interlinks in a second pass.
   - Links targeting deleted or absent Base62 IDs remain non-destructive broken-link indicators (`.nom-link-broken`, reporting `<entity_id> (missing)` when unlabeled) without recreating or reusing deleted IDs.
5. **Inline Formatting Nesting, External Links, Explicit Labels, and `NOM-LEX-003` Property Keys (`STRAT-DOC-007`):**
   - **Links Inside Emphasis (`**...**` and `*...*`):** Bold and italic spans hold bounded non-formatting child spans (depth `1`, cumulative outer plus child cap `MAX_INLINE_SPANS = 512`), supporting nested canonical `[[...]]` interlinks and external links while keeping inline code (`` `...` ``) strictly verbatim and disallowing bold/italic cross-nesting. Unclosed or empty `**` delimiters consume `**` literally. Core SQLite indexing (`extract_plain_text_and_links`) MUST extract nested `[[...]]` interlinks into `links` and clean plain text into `FTS5`.
   - **External Links (`url` and `local_path`):** Single-pass `O(N)` inline parsing recognizes validated `url` links (`[label](http(s)://...)` and bare `http(s)://...`, `<= 2048` UTF-8 bytes, no `@` userinfo, controls, backslashes, or `BiDi`) and validated `local_path` links (`[label](file:///...)`, bare `file:///...`, and explicit `[label](/abs/path)`, `[label](~/path)`, `[label](C:/path)` / `[label](C:\path)`, rejecting `..` traversal, UNC prefixes `//`/`\\`, non-local `file://host/...`, controls, and `BiDi`, and never autolinking bare `/foo/bar` prose). Activation routes through the Shell's authoritative `shell.openExternalLink(kind, target, options)` and local per-device `link-handling` overrides (`STRAT-CONFIG 0.10.0-draft`, `STRAT-PLUGIN 0.5.0-draft`), with OS local-path handling strictly reveal-only in the OS file manager (never executing files).
   - **Explicit Interlink Labels:** When a canonical interlink supplies an explicit label (`[[<entity_id>:<block_id>|<label>]]`), visual renderers MUST display `<label>` verbatim without appending ` :<block_id>` (preserving ` :<block_id>` only for unlabeled block links and retaining `<entity_id>:<block_id>` on element tooltips).
   - **Property Key Validation (`NOM-LEX-003`):** Visual `properties` block editors validate field keys against full `NOM-LEX-003` directive syntax (`[a-zA-Z_][a-zA-Z0-9_-]*`, optional single `::`, `1..=64` ASCII bytes), matching `stratomicon-library::is_valid_directive_name`.

## 2. Additional Mandatory Core Building Blocks (`STRAT-DOC-005`)

Both new core default blocks are Top-Level Blocks (`depth == 2` body, `<directive> <block_id> <modified_utc> { ... }`) registered under `namespace core` in `plugins/core/app-docs/rulesets/document.nom` with `applies_to document template`, `sub_blocks closed`, and `unknown_fields preserve`.

### 2.1 `list` Block

Ordered or unordered list block supporting up to seven visual nesting levels (`depth 0..=6`) without consuming additional `document`/`template` `max_blocks` slots (`sub_blocks closed`, `unknown_fields preserve`, `max_stmts 272`):

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `style` | `1..=1` (Required) | 1 `BareWord` (`enum`: `unordered` \| `ordered`, default `unordered`) | Marker style applied to the list tree (`<ul>` bullets or `<ol>` hierarchical numbering). |
| `item` | `0..=256` (Repeatable) | 2 args: `arg 1` `BareWord` (`int`, `range 0 6`, default `0`), `arg 2` `QuotedString` (`string`, default `""`) | `item <depth> "<text>"` records one list item at nesting depth `0` (top level) through `6` (maximum nested depth). Item text supports `STRAT-DOC-007` inline formatting and canonical interlinks (bounded by `NOM-VAL-002` `MAX_TOKEN_BYTES`). |

**Normative Authoring and Rendering Rules:**

1. **Deterministic Skipped-Depth Display Clamping:** When rendering a `list` block authored in Raw `.nom` or via MCP whose item depth jumps by more than `1` relative to the preceding item (or starts above `0`), UI renderers MUST clamp the displayed nesting depth to `min(6, prev_effective_depth + 1)` (with `prev_effective_depth = -1` before item `0`) to emit valid nested `<ul>`/`<ol>` DOM trees, without mutating the stored `.nom` AST unless the user edits the block.
2. **Tree Preservation and Editing:** Indenting (`Tab`) and outdenting (`Shift+Tab`) in the inline editor MUST keep contiguous deeper descendants attached to the shifted item within `0..=6`, MUST ignore IME composition keystrokes, MUST enforce the `256`-item ceiling, and MUST preserve all unrecognized extra fields and sub-blocks losslessly (`NOM-EXT-001`).
3. **Resting Presentation:** Resting `list` blocks SHOULD use the Borderless Prose archetype (matching `text` and `checklist`) with identical Display and Edit coordinates (zero layout shift), cycling unordered markers (`disc`, `circle`, `square`) and ordered markers (`decimal`, `lower-alpha`, `lower-roman`) with `tabular-nums`.

### 2.2 `divider` Block

Horizontal visual section divider (`sub_blocks closed`, `unknown_fields preserve`, `max_stmts 16`):

- Declares zero required or named fields. Canonical serialization (`NOM-SER-002`) emits an empty Top-Level Block with zero body statements (`divider <block_id> <modified_utc> {` followed on the next line by a matching indented `}`).
- Authoring UIs MUST render a semantic horizontal rule (`<hr>`) in resting Display and Edit modes using identical borderless vertical/horizontal metrics (zero layout shift), MUST preserve unrecognized extra fields losslessly (`NOM-EXT-001`), and SHOULD persist newly added zero-field closed blocks immediately without opening an empty inline text editor while still allowing click/keyboard selection in Edit mode to access block actions (`Up`, `Down`, `Duplicate`, `Remove`, `:blockId` copy link).

## 3. Backward Compatibility and Migration Notes (`0.2.0` to `0.3.0`)

- `doc_spec 0.1.0` and `template_spec 0.1.0` entity headers remain unchanged.
- `list` and `divider` are strictly additive mandatory Core blocks under `namespace core`; all existing `STRAT-DOC 0.1.0` and `0.2.0` documents remain 100% conformant with zero migration required.
- Existing `.nom` files authored under `STRAT-DOC 0.2.0` containing unprefixed `image <block_id> <utc> { ... }` blocks remain 100% Layer-1-valid and preserved losslessly across reads, saves, indexing, and sync (`NOM-EXT-001`). They render as unrecognized read-only blocks in visual Display mode until updated to `app-images::image` in Raw `.nom` mode.
- New image blocks inserted by `app-docs` (when `app-images` is active) or copied via `app-gallery` (`Copy .nom block`) emit canonical `app-images::image` blocks.
- Forward-link stub creation uses standard `doc_spec 0.1.0` `document` entities and canonical `NOM-ADDR-001` interlinks, requiring zero `.nom` format or `SQLite` index migration.
- Inline syntax remains 100% stored inside existing `NOM Base 1.0.0` quoted string fields with zero file format migration; vaults with existing `**[[...]]**` links gain indexed backlinks automatically on save or SQLite index rebuild.

## Appendix A: Canonical `list` and `divider` Examples *(Informative)*

```text
NOM 1.0.0

document 4wElC0mE1a 2026-12-27T12:00:00Z {
    doc_spec 0.1.0

    list b7lSt1 2026-12-27T12:00:00Z {
        style unordered
        item 0 "Review [[5cOrEdEs1g|Core architecture]]"
        item 1 "Check **Layer 1** `NOM Base` bounds"
        item 2 "Verify `SQLite` rebuild parity"
        item 0 "Test ordered and nested rendering"
    }

    divider b8dIv1 2026-12-27T12:00:00Z {
    }

    list b9lSt2 2026-12-27T12:00:00Z {
        style ordered
        item 0 "Draft specification"
        item 1 "Run ruleset and UI tests"
        item 0 "Review diff"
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
