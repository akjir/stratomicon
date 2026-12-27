# Stratomicon Ruleset Meta-Specification (Working Draft)

**Version:** 0.6.0-draft
**Status:** Working Draft (extends `STRAT-RULESET 0.5.0`; Layer 2 Meta-Specification on top of [NOM Base 1.0.0](nom-base-spec-1.0.0.md))
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec-1.0.0.md))
**Meta-Entity Directive:** `ruleset`

This working draft updates **Stratomicon Ruleset (`STRAT-RULESET 0.5.0`)** to use double-colon (`::`) namespace qualification (`<namespace>::<local>`) instead of underscore (`_`) prefixing for External (and Optional Core external-parity) directives while retaining the `ruleset_spec 0.5.0` wire header.

All unchanged normative rules from [STRAT-RULESET 0.5.0](strat-ruleset-spec-0.5.0.md) (`STRAT-RULESET-001` to `STRAT-RULESET-004`, `STRAT-RULESET-006` to `STRAT-RULESET-009`, `STRAT-RULESET-011` to `STRAT-RULESET-016`, and Appendix A) remain in effect with the deltas below.

## 1. Delta From `STRAT-RULESET 0.5.0`

### 1.1 Lowercase Target Directives (`STRAT-RULESET-005`)

Every rule directive and target reference (`directive`, `allow_block`, `sub_block`, `applies_to`, `parent`) accepts a lowercase `NOM Base 1.0.0` `<directive_name>` matching `<lower-seg>` or `<lower-seg>::<lower-seg>` (`1..=64` ASCII bytes total, where `<lower-seg>` matches `[a-z][a-z0-9_-]*`, rejecting single `:`, leading or trailing `::`, and `:::`).

- `directive <name>` on `entity_rule`, `block_rule`, and `sub_block_rule` checks reserved `"NOM"`, `"deleted"`, and `"ruleset"` first (`ReservedDirective`), then lowercase directive syntax (`InvalidMetaArgument`), then namespace ownership under `STRAT-RULESET-010` (`InvalidDirectiveNamespace`).
- `allow_block`, `sub_block`, `applies_to`, and `parent` accept both unprefixed Core directives (`document`, `file_handler`) and qualified external directives (`app-images::image`, `task-tracker::task`) alongside `*` where permitted.

### 1.2 Namespace Identifiers and `::` Prefix Enforcement (`STRAT-RULESET-010`)

1. **Namespace Identifier Syntax (`<namespace>`):**
   - MUST match `[a-z][a-z0-9-]{0,31}` (`1..=32` lowercase ASCII bytes; digits and hyphens `-` allowed; underscores `_` and colons `:` forbidden). Both the declared `namespace` Field and host `verified_namespace` MUST satisfy this syntax (`NamespaceMismatch`).
   - `"core"` is bound exclusively to `origin == Core` (`NamespaceMismatch` otherwise).
2. **Directive Qualification Rules:**
   - **`origin == Core` (`namespace == "core"`):** `entity_rule`, `block_rule`, and `sub_block_rule` `directive` values MUST be unprefixed (`[a-z][a-z0-9_-]{0,63}`, containing zero `::`) and MUST NOT equal reserved `"NOM"`, `"deleted"`, or `"ruleset"`. Declaring any `::`-qualified directive under `origin == Core` MUST fail with `InvalidDirectiveNamespace`.
   - **`origin == External` (`namespace == <plugin_id>`):**
     - Define a **validly prefixed directive** for `verified_namespace` as `<verified_namespace>::` followed by `[a-z][a-z0-9_-]*` (`total <= 64` bytes; for example `app-images::image`, `acme-ext::item_ref`; rejecting `acme_card`, `acme::`, `acme::0`, `acme::a::b`, or `core::card`).
     - Every `entity_rule` and `block_rule` `directive` MUST be a validly prefixed directive for `verified_namespace` (`InvalidDirectiveNamespace` on violation).
     - An External `sub_block_rule` `directive` MAY omit the `<verified_namespace>::` prefix (a **plugin-private** `sub_block_rule`) if and only if it contains **zero** `::` (matching `[a-z][a-z0-9_-]{0,63}`) AND satisfies all three inductive rooting conditions from `STRAT-RULESET 0.5.0` Section 4.1 (`parent` excludes `*`; every parent is either validly prefixed for `verified_namespace` or a sibling `sub_block_rule` in `verified_namespace`; every path reaches at least one validly prefixed directive for `verified_namespace`).
     - Any External `sub_block_rule` declaring a foreign `<other>::<local>` directive MUST fail Stage 5 rooting with `InvalidDirectiveNamespace` (never classified as plugin-private).

## 2. Backward Compatibility and Migration Notes (`0.5.0` to `0.6.0`)

- `NOM Base 1.0.0` (`NOM-LEX-003`, `NOM-GRAM-002`) directly adds optional single-`::` qualification to `<directive_name>` so qualified directives parse and round-trip losslessly under `NOM 1.0.0`.
- `ruleset_spec 0.5.0` wire headers remain unchanged.
- Existing External and Optional Core rulesets using `<plugin_id>_<noun>` (such as `app-images_image`, `task-tracker_task`, `mock-external_config`) fail compilation with `InvalidDirectiveNamespace` until updated to `<plugin_id>::<noun>` (`app-images::image`, `task-tracker::task`, `mock-external::config`).
- Vault `.nom` files authored with older `<plugin_id>_<noun>` directives remain Layer-1-valid (`NOM-EXT-001`) and render as unrecognized read-only blocks in Display mode until updated in Raw `.nom` mode.

## Appendix A: Canonical Worked Example *(Informative)*

```text
NOM 1.0.0

ruleset 4aCmErUl01 2026-12-27T12:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme-ext
    description "External plugin ruleset using :: namespace qualification."

    block_rule blk-card 2026-12-27T12:00:00Z {
        directive acme-ext::card
        applies_to document
        sub_blocks closed
        sub_block item 0 64
        field title {
            name title
            cardinality 1 1
            arg 1 {
                type string
                length 1 128
            }
        }
    }

    sub_block_rule sub-item 2026-12-27T12:00:00Z {
        directive item
        parent acme-ext::card
        field label {
            name label
            cardinality 1 1
            arg 1 {
                type string
                length 1 128
            }
        }
    }
}
```
