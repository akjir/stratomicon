# Stratomicon Document and Template Entity Specification (Working Draft)

**Version:** 0.3.0-draft
**Status:** Working Draft (extends `STRAT-DOC 0.2.0`; delivered by mandatory Core plugin `app-docs` on top of [NOM Base 1.0.0](nom-base-spec-1.0.0.md), [NOM Sync 1.0.0](nom-sync-spec-1.0.0.md), [STRAT-RULESET 0.5.0](strat-ruleset-spec-0.5.0.md), and [STRAT-PLUGIN 0.5.0-draft](strat-plugin-spec-0.5.0-draft.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec-1.0.0.md))
**Entity Directives:** `document`, `template`

This working draft updates **Stratomicon Document (`STRAT-DOC 0.2.0`)** to keep mandatory `namespace core` `STRAT-DOC` strictly scoped to `document`, `template`, and the six mandatory `app-docs` core blocks (`text`, `heading`, `properties`, `checklist`, `callout`, `code`). Domain-specific optional blocks such as images (`app-images::image`, delivered by optional Core plugin `app-images`) and future optional blocks (such as `table`) are owned by optional Core or External plugins under strict external-plugin namespace parity (`namespace <plugin_id>`, `<plugin_id>::<noun>` directive).

`STRAT-DOC` continues to be delivered declaratively via `plugins/core/app-docs/rulesets/document.nom` and vanilla Web Component UI handlers (`entity_handler` and `block_handler`). `stratomicon-core` and `stratomicon-protocol` MUST remain strictly entity-blind and MUST NOT hardcode `document`, `template`, or any concrete building block type.

## 1. Delta from `STRAT-DOC 0.2.0` (`STRAT-DOC-012`)

All normative rules from [STRAT-DOC 0.2.0](strat-document-spec-0.2.0.md) (`STRAT-DOC-001` through `STRAT-DOC-011`, `document` and `template` entity schemas, the six mandatory `app-docs` core blocks `text`/`heading`/`properties`/`checklist`/`callout`/`code`, `STRAT-DOC-007` minimal inline formatting, `STRAT-DOC-008` template instantiation, `STRAT-DOC-009` sync authoring, `STRAT-DOC-010` SQLite index parity, and `STRAT-DOC-011` layered validation) remain unchanged with the following architectural changes:

1. **Mandatory Core Block Set (`STRAT-DOC-005`):** Only the six `app-docs` blocks (`text`, `heading`, `properties`, `checklist`, `callout`, `code`) are registered under `namespace core` by mandatory Core (`required true`). Section 3.7 (`image` block under `namespace core`) of `STRAT-DOC 0.2.0` is superseded by Optional Core plugin ownership below.
2. **Optional Core Block Plugin Parity (Blueprint for `app-images`, `table`, and Future Blocks):**
   - Optional Core plugins (`origin core`, `required false`) that contribute `.nom` blocks MUST follow the exact same rules as External plugins (`STRAT-PLUGIN 0.5.0-draft`, ADR-0001): their rulesets compile with `(RulesetOrigin::External, plugin_id)`, declare `namespace <plugin_id>`, and prefix all block directives as `<plugin_id>::<noun>`.
   - `app-images` (`origin core`, `required false`) ships `plugins/core/app-images/rulesets/image.nom` (`namespace app-images`, `directive app-images::image`, `applies_to *`, fields `src`, `alt`, `caption`, `align`, `width`, `backdrop`) and registers `block_handler bh-image` -> `<stratomicon-image-block>` (`nom.onRegisterCardChrome("framed")`, existing vault image picker only, resting `Open` via `shell.openVaultFile`).
   - Authoring UIs (`app-docs`) strip the `<plugin_id>::` prefix in display labels (for example `"Image"` for `app-images::image`) whenever unambiguous across active rules, appending `(<plugin_id>)` only when two active plugins share the same local noun.
3. **Disabled Optional Block Degradation (`STRAT-DOC-006`):**
   - When an optional Core or External block plugin (such as `app-images`) is disabled, its ruleset and `block_handler` are excluded from active compilation and the Add block bar.
   - Existing `.nom` blocks using that directive (such as `app-images::image`) remain Layer-1-valid, indexed, and synced (`NOM-EXT-001`), and MUST be **strictly non-processable in visual Display mode**: the workspace displays a read-only notice card (`"Plugin disabled"` / `"Dependency missing"` with `"Open plugin settings"` and read-only field summary), refuses click-to-edit and programmatic `startInlineEdit`, and omits `"Edit block"` from the block context menu. Users may still inspect or edit the block losslessly in Raw `.nom` mode.

## 2. Backward Compatibility and Migration Notes (`0.2.0` to `0.3.0`)

- `doc_spec 0.1.0` and `template_spec 0.1.0` entity headers remain unchanged.
- Existing `.nom` files authored under `STRAT-DOC 0.2.0` containing unprefixed `image <block_id> <utc> { ... }` blocks remain 100% Layer-1-valid and preserved losslessly across reads, saves, indexing, and sync (`NOM-EXT-001`). They render as unrecognized read-only blocks in visual Display mode until updated to `app-images::image` in Raw `.nom` mode.
- New image blocks inserted by `app-docs` (when `app-images` is active) or copied via `app-gallery` (`Copy .nom block`) emit canonical `app-images::image` blocks.

## Appendix A: Optional Core `app-images::image` Ruleset Example *(Informative)*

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
