# Stratomicon Ruleset Meta-Specification

**Version:** 0.11.0
**Status:** Active (Layer 2 Meta-Specification on top of [NOM Base 1.0.0](nom-base-spec.md); wire header `ruleset_spec 0.5.0`)
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Meta-Entity Directive:** `ruleset`

This specification defines the declarative **Stratomicon Ruleset (`STRAT-RULESET`)** Layer 2 meta-schema and pure validation contract on top of [NOM Base 1.0.0](nom-base-spec.md) (retaining the `ruleset_spec 0.5.0` wire header). It is domain-neutral and implementation-agnostic, specifying active-plugin-only ruleset activation, the `ruleset` `NOM 1.0.0` entity format (`entity_rule`, `block_rule`, `sub_block_rule`, `field`, `any_field`, `arg`), the fixed regex-free primitive type system, namespace isolation with double-colon (`::`) prefixing, deterministic conflict-free compilation, resource bounds, and the read-only Layer 2 validation pipeline.

Concrete domain entity and block schemas, plugin packaging and ruleset delivery ([`STRAT-PLUGIN`](strat-plugin-spec.md)), inline markup parsing, search or query indexing, `NOM-SYNC-017` block-internal merge handlers, schema exporters, and user interface rendering are strictly outside this specification and belong to downstream consumers and companion specifications.

## Table of Contents

- [1. Scope, Conformance, and Activation Model](#1-scope-conformance-and-activation-model)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions, Base Dependency, and Rule Identifiers (`STRAT-RULESET-001`)](#12-normative-conventions-base-dependency-and-rule-identifiers-strat-ruleset-001)
  - [1.3 Conformance Roles (`STRAT-RULESET-002`)](#13-conformance-roles-strat-ruleset-002)
  - [1.4 Active-Plugin-Only Activation and Trust Origins (`STRAT-RULESET-003`)](#14-active-plugin-only-activation-and-trust-origins-strat-ruleset-003)
- [2. Ruleset Entity Format (`ruleset`)](#2-ruleset-entity-format-ruleset)
  - [2.1 Ruleset Framing and Direct Header Fields (`STRAT-RULESET-004`)](#21-ruleset-framing-and-direct-header-fields-strat-ruleset-004)
  - [2.2 Top-Level Rule Blocks: `entity_rule`, `block_rule`, `sub_block_rule` (`STRAT-RULESET-005`)](#22-top-level-rule-blocks-entity_rule-block_rule-sub_block_rule-strat-ruleset-005)
  - [2.3 Field and Argument Definitions: `field`, `any_field`, `arg` (`STRAT-RULESET-006`)](#23-field-and-argument-definitions-field-any_field-arg-strat-ruleset-006)
  - [2.4 Normative Meta-Schema Reference (`STRAT-RULESET-007`)](#24-normative-meta-schema-reference-strat-ruleset-007)
- [3. Primitive Value Types and Constraints](#3-primitive-value-types-and-constraints)
  - [3.1 Token-Form-Aware Primitive Type System (`STRAT-RULESET-008`)](#31-token-form-aware-primitive-type-system-strat-ruleset-008)
  - [3.2 Value Constraints and Effective Defaults (`STRAT-RULESET-009`)](#32-value-constraints-and-effective-defaults-strat-ruleset-009)
- [4. Namespacing, Compilation, and Resource Bounds](#4-namespacing-compilation-and-resource-bounds)
  - [4.1 Namespace Identifiers and `::` Prefix Enforcement (`STRAT-RULESET-010`)](#41-namespace-identifiers-and--prefix-enforcement-strat-ruleset-010)
  - [4.2 Deterministic Ruleset Compilation, Authoring Checks, and Conflict Rejection (`STRAT-RULESET-011`)](#42-deterministic-ruleset-compilation-authoring-checks-and-conflict-rejection-strat-ruleset-011)
  - [4.3 Meta-Resource Bounds (`STRAT-RULESET-012`)](#43-meta-resource-bounds-strat-ruleset-012)
- [5. Pure Validation Pipeline and Diagnostic Contract](#5-pure-validation-pipeline-and-diagnostic-contract)
  - [5.1 Validation Signature and Purity Invariants (`STRAT-RULESET-013`)](#51-validation-signature-and-purity-invariants-strat-ruleset-013)
  - [5.2 Deterministic Tree Evaluation Order (`STRAT-RULESET-014`)](#52-deterministic-tree-evaluation-order-strat-ruleset-014)
  - [5.3 Structured Diagnostics and Severity Rules (`STRAT-RULESET-015`)](#53-structured-diagnostics-and-severity-rules-strat-ruleset-015)
- [6. Downstream Consumer Boundary and Graceful Degradation (`STRAT-RULESET-016`)](#6-downstream-consumer-boundary-and-graceful-degradation-strat-ruleset-016)
- [Appendix A: Error Codes, Diagnostic Codes, and Rule ID Index](#appendix-a-error-codes-diagnostic-codes-and-rule-id-index)
  - [A.1 Ruleset Compile Error Codes (`STRAT-RULESET-ERR-001`)](#a1-ruleset-compile-error-codes-strat-ruleset-err-001)
  - [A.2 Layer 2 Validation Diagnostic Codes (`STRAT-RULESET-ERR-002`)](#a2-layer-2-validation-diagnostic-codes-strat-ruleset-err-002)
  - [A.3 Normative Rule ID Index (`STRAT-RULESET-TRACE-001`)](#a3-normative-rule-id-index-strat-ruleset-trace-001)
- [Appendix B: Canonical Worked Examples *(Informative)*](#appendix-b-canonical-worked-examples-informative)
  - [B.1 Core Ruleset With an Open Entity and Representative Block Patterns](#b1-core-ruleset-with-an-open-entity-and-representative-block-patterns)
  - [B.2 Valid Target `record` File Conforming to B.1](#b2-valid-target-record-file-conforming-to-b1)
  - [B.3 External Plugin Ruleset Extending `record` With Plugin-Private Sub-Blocks](#b3-external-plugin-ruleset-extending-record-with-plugin-private-sub-blocks)
- [Appendix C: Backward Compatibility and Migration Notes *(Informative)*](#appendix-c-backward-compatibility-and-migration-notes-informative)

## 1. Scope, Conformance, and Activation Model

`STRAT-RULESET` defines a domain-neutral, purely declarative Layer 2 schema and validation model expressed directly in valid `NOM 1.0.0` files. A conforming host engine compiles active `ruleset` entities into immutable in-memory validation plans and validates arbitrary Layer-1-valid `.nom` files against those plans without generating or executing runtime code or bytecode.

### 1.1 Design Principles

1. **Strict Domain Neutrality:** `STRAT-RULESET` defines zero concrete domain entities or domain blocks. It has no knowledge of the schemas, indexes, or applications built on top of it.
2. **Pure Declarative Validation:** Rulesets declare structure, cardinalities, token-form-aware primitive types, value bounds, and unknown-member policies. Rulesets contain zero executable code, zero regular expressions, zero layout or presentation instructions, zero indexing instructions, and zero synchronization merge logic.
3. **Table-Driven Evaluation Without Runtime Codegen:** Conforming engines compile `ruleset` `.nom` files into compact, read-only in-memory validation tables (`O(N)` linear evaluation, safe for concurrent validation across multiple files) rather than emitting runtime code or bytecode.
4. **Active-Plugin-Only Activation:** Only rulesets supplied by active, verified plugins (`Core` or `External`) enter the compiled registry. Disabled plugins, unapproved plugins, and ordinary vault `.nom` files never activate validation rules.
5. **Flat Rule Definitions, Full Base Depth:** `entity_rule`, `block_rule`, and `sub_block_rule` sit flat at `depth == 2` inside a `ruleset`, capping every valid `ruleset` file at `depth <= 4` while validating target `.nom` files across the full `NOM Base` nesting range (`depth 0..=8`), including self-recursive sub-blocks.
6. **Non-Blocking Layer 2 Separation and Zero Silent Shadowing:** Layer 2 diagnostics never fail Layer 1 decoding, never block `NOM Sync` reconciliation, and never mutate storage or inject defaults during validation. Core rulesets own unprefixed directives; External (and Optional Core external-parity) rulesets must prefix non-local directives with `<namespace>::`; overlapping rule targets fail deterministically at compile time.

### 1.2 Normative Conventions, Base Dependency, and Rule Identifiers (`STRAT-RULESET-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

This specification depends normatively on `NOM 1.0.0` ([NOM Base](nom-base-spec.md)), specifically:

- Processing stage separation and read-only load neutrality ([`NOM-MODEL-001`](nom-base-spec.md#21-processing-stages-nom-model-001));
- Four-level decoded base model (`FileNode`, `EntityNode`, `BlockNode`, `FieldNode`) and `BareWord` vs. `QuotedString` preservation ([`NOM-MODEL-002`](nom-base-spec.md#22-four-level-base-model-and-optional-deleted-block-nom-model-002), [`NOM-MODEL-003`](nom-base-spec.md#23-decoded-base-tree-and-structural-equality-nom-model-003));
- Directive names, identifier syntax, and canonical addressing ([`NOM-LEX-003`](nom-base-spec.md#33-delimiters-directive-names-and-argument-forms-nom-lex-003), [`NOM-ID-001`](nom-base-spec.md#41-hybrid-identifiers-and-entity-id-generation-nom-id-001), [`NOM-ADDR-001`](nom-base-spec.md#43-canonical-node-addressing-nom-addr-001));
- Base UTC timestamps and Unicode scalar length measurement ([`NOM-TYPE-001`](nom-base-spec.md#51-base-value-primitives-nom-type-001));
- Validation coordinates, base resource ceilings, and Layer 2 extension constraints ([`NOM-VAL-001`](nom-base-spec.md#52-validation-contract-and-error-reporting-nom-val-001), [`NOM-VAL-002`](nom-base-spec.md#53-base-resource-bounds-nom-val-002), [`NOM-EXT-001`](nom-base-spec.md#7-layering-graceful-degradation-and-extension-constraints-nom-ext-001)).

Cohesive normative rules carry chapter-independent identifiers of the form `STRAT-RULESET-*`, indexed in [Appendix A.3](#a3-normative-rule-id-index-strat-ruleset-trace-001). Moving or renumbering sections MUST NOT alter locked Rule IDs, and Rule IDs MUST NOT be reassigned to unrelated semantics.

### 1.3 Conformance Roles (`STRAT-RULESET-002`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role without weakening mandatory checks, error codes, or bounds:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Ruleset Compiler** | Validate active plugin `ruleset` `FileNode`s against the fixed meta-schema (both full active-registry `compile(...)` and isolated single-file authoring `check_ruleset(...)`), enforce origin/namespace isolation, bounds, and conflict rejection, and build an immutable `CompiledRegistry`. | `NOM Base` **Base Reader** (`NOM-CONF-001`); Sections 1.2 to 1.4, 2, 3, 4; Appendix A.1 |
| **Schema Validator** | Evaluate any Layer-1-valid domain `FileNode` against a `CompiledRegistry` in a pure, read-only pass and emit deterministic `ValidationReport` diagnostics (`Appendix A.2`) while preserving graceful degradation. | `NOM Base` **Base Reader** (`NOM-CONF-001`); Sections 1.2, 1.3, 2.2, 2.3, 3, 4.1 (plugin-private binding scope), 4.3 (`MAX_URL_BYTES`, `MAX_DIAGNOSTICS_PER_FILE`), 5, 6; Appendix A.2 |
| **Schema Introspector *(Optional)*** | Expose read-only compiled entity, block, sub-block, field, argument, constraint, and default descriptors to downstream consumers (such as generic editors, scaffolding factories, or schema exporters). | **Ruleset Compiler**; Section 6 |

This specification fulfills the **Entity-Spec Validator** extension role defined in `NOM-CONF-001`.

### 1.4 Active-Plugin-Only Activation and Trust Origins (`STRAT-RULESET-003`)

To minimize attack surface, schema drift, and unintended activation of draft files, rulesets MUST become active exclusively through verified, active plugins:

1. **Permitted Origins:** The Ruleset Compiler accepts inputs tagged with exactly two host-verified origins:
   - **`Core`:** Supplied by an active, verified first-party Core plugin with host-assigned `verified_namespace = "core"`.
   - **`External`:** Supplied by an active, verified External plugin with host-assigned `verified_namespace = <plugin_id>`.
2. **Inactive Plugin Exclusion and Packaging Boundary:** How plugins package, declare, verify, enable, or unload ruleset files is specified externally in [`STRAT-PLUGIN`](strat-plugin-spec.md). Hosts MUST NOT pass rulesets from inactive, disabled, or unapproved plugins to `compile(...)`. When active plugin membership changes at runtime, the host MUST recompile the active registry strictly from currently active plugins.
3. **Vault File Non-Activation:** Ordinary `.nom` files stored inside user vault directories MUST NOT be activated in the `CompiledRegistry`, even when their root Entity directive is `ruleset`. A host MAY invoke the Ruleset Compiler's isolated authoring check (`check_ruleset(...)`, `STRAT-RULESET-011`) to display Appendix A.1 authoring diagnostics when a user edits a `ruleset` `.nom` file, without activating it globally.
4. **Storage Independence:** The Ruleset Compiler operates strictly on explicit in-memory `(origin, verified_namespace, file_node)` tuples passed by the host and MUST NOT read the filesystem, plugin archives, or network directly.

## 2. Ruleset Entity Format (`ruleset`)

Every ruleset is a valid `NOM 1.0.0` file whose root Entity directive is `ruleset`.

### 2.1 Ruleset Framing and Direct Header Fields (`STRAT-RULESET-004`)

A conforming `ruleset` `FileNode` MUST satisfy all `NOM Base 1.0.0` rules plus the following meta-framing constraints:

1. **Root Entity Directive:** `file_node.entity.directive` MUST equal `"ruleset"`. Any other root directive passed to `compile(...)` or `check_ruleset(...)` MUST fail immediately with `InvalidRulesetEntity` without inspecting the body. `ruleset` entities and Top-Level Rule Blocks MUST NOT declare `NOM Base 1.0.0` header attributes (`InvalidMetaArgument`); during domain validation (`validate`), Entity and Top-Level Block header attributes on target domain `.nom` files are preserved transparently without emitting Layer 2 diagnostics.
2. **Optional `deleted` Tombstones:** If `file_node.deleted` is non-empty (for example after `NOM Sync` tombstone recording), the Ruleset Compiler MUST accept and ignore `file_node.deleted`.
3. **Direct Entity Fields (`depth == 1`):** All direct Entity Fields precede Top-Level Blocks per `NOM-GRAM-001`. Only the four fields below are permitted; any unknown direct Field MUST fail with `UnknownMetaDirective`, and any duplicate direct Field MUST fail with `DuplicateMetaField`:

| Field Name | Cardinality | Argument Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `ruleset_spec` | `1..=1` (Required) | 1 `BareWord` | MUST equal exact `"0.5.0"`. Missing field, wrong arity, wrong token form, or any other value MUST fail with `UnsupportedRulesetSpec`. |
| `version` | `1..=1` (Required) | 1 `BareWord` | Valid strict SemVer 2.0.0 (`STRAT-RULESET-008`). Missing field MUST fail with `MissingMetaField`; wrong arity, wrong token form, or invalid syntax MUST fail with `InvalidMetaArgument`. |
| `namespace` | `1..=1` (Required) | 1 `BareWord` | Valid `<namespace>` (`STRAT-RULESET-010`). Missing field, wrong arity, wrong token form, invalid `<namespace>` syntax, invalid host `verified_namespace`, origin mismatch (`STRAT-RULESET-010`), or mismatch against host `verified_namespace` MUST fail with `NamespaceMismatch`. |
| `description` | `0..=1` (Optional) | 1 `QuotedString` | Plain-text ruleset summary (`1..=512` Unicode scalars; `InvalidMetaArgument` if wrong arity, wrong token form, or empty `""`; `LimitExceeded` if `> 512` scalars). |

4. **Reserved Directives:** No rule in any `ruleset` (Core or External) MAY declare `directive` equal to exact `"NOM"`, `"deleted"`, or `"ruleset"` (`ReservedDirective`). When `directive` carries 1 `BareWord` argument, this check MUST run before lowercase directive syntax (`STRAT-RULESET-005`) and namespace prefix (`STRAT-RULESET-010`) validation so `"NOM"` deterministically fails with `ReservedDirective`.
5. **General Meta-Field Error Partition:** Across Sections 2.1 to 2.3 and Section 3.2:
   - Omitting any required meta-Field other than `ruleset_spec` (`UnsupportedRulesetSpec`) or `namespace` (`NamespaceMismatch`) MUST fail with `MissingMetaField`.
   - Wrong argument count, wrong Layer 1 token form, unparseable scalar value, empty `description` `""`, or malformed lowercase target directive syntax (excluding reserved `"NOM"`) MUST fail with `InvalidMetaArgument` (except single-argument `default` literals violating slot type or constraints, which fail with `InvalidRuleConstraint`).
   - Exceeding any compile-time `STRAT-RULESET-012` bound or declaring a rule ceiling above `NOM-VAL-002` or `MAX_URL_BYTES` MUST fail with `LimitExceeded`.
   - Any other semantically invalid or contradictory rule or slot constraint within those ceilings MUST fail with `InvalidRuleConstraint`.

### 2.2 Top-Level Rule Blocks: `entity_rule`, `block_rule`, `sub_block_rule` (`STRAT-RULESET-005`)

Inside `ruleset { ... }`, every Top-Level Block (`depth == 2` body, carrying `<block_id>` and `<modified_utc>` per `NOM-MODEL-002`) MUST use one of exactly three directives: `entity_rule`, `block_rule`, or `sub_block_rule`. Any other Top-Level Block directive MUST fail with `UnknownMetaDirective`.

The Top-Level Block's `<block_id>` serves strictly as the rule's stable `NOM Base` sync and diagnostic identifier (`rule_id`), independent of the target `.nom` directive declared via `directive <name>`. This guarantees that an `entity_rule`, `block_rule`, and `sub_block_rule` sharing the same target directive name never collide under `NOM-ID-002`.

#### Common Direct Fields (`depth == 2`) Across All Three Rule Blocks

Any unknown or duplicate singleton Field inside a rule block MUST fail with `UnknownMetaDirective` or `DuplicateMetaField`; omitting a required Field MUST fail with `MissingMetaField`.

Every rule directive and target reference (`directive`, `allow_block`, `sub_block`, `applies_to`, `parent`) accepts a lowercase `NOM Base 1.0.0` `<directive_name>` matching `<lower-seg>` or `<lower-seg>::<lower-seg>` (`1..=64` ASCII bytes total, where `<lower-seg>` matches `[a-z][a-z0-9_-]*`, rejecting single `:`, leading or trailing `::`, and `:::`).

- `directive <name>` *(Required, `1..=1`, 1 `BareWord`)*: Checked first against reserved `"NOM"`, `"deleted"`, `"ruleset"` (`ReservedDirective`, `STRAT-RULESET-004`), then against lowercase `<directive_name>` syntax (`<lower-seg>` or `<lower-seg>::<lower-seg>`, `InvalidMetaArgument` if malformed), then against `STRAT-RULESET-010` namespace ownership rules (`InvalidDirectiveNamespace`).
- `description "<text>"` *(Optional, `0..=1`, 1 `QuotedString`, `1..=512` scalars)*: Plain-text documentation for downstream consumers (`InvalidMetaArgument` if wrong arity, wrong form, or empty `""`; `LimitExceeded` if `> 512` scalars).
- `unknown_fields <policy>` *(Optional, `0..=1`, 1 `BareWord`: `preserve` | `warn` | `reject`; default `preserve`)*: Action taken when a target node contains a direct Field matching neither a named `field` nor `any_field`.
- `max_stmts <n>` *(Optional, `0..=1`, 1 `BareWord` `int`, `1..=2_048`)*: Tightens `NOM-VAL-002` `MAX_STMTS_PER_BLOCK` for matching target nodes (`LimitExceeded` if `> 2_048`; `InvalidRuleConstraint` if `< 1`).

#### `entity_rule` Additional Direct Fields

- `blocks <mode>` *(Required, `1..=1`, 1 `BareWord`: `open` | `closed`)*:
  - `open`: Accepts any Top-Level Block governed by an active `block_rule` matching this Entity (including wildcard `*`), plus any `allow_block` cardinality limits declared here.
  - `closed`: Accepts ONLY Top-Level Block directives explicitly listed in `allow_block` on this `entity_rule`.
- `allow_block <block_directive> <min> <max>` *(Optional, `0..=MAX_SUB_BLOCK_REFS_PER_RULE`, 3 `BareWord`s: lowercase `<directive_name>` accepting both unprefixed Core and `::`-qualified External directives, `int`, `int`)*: Declares an allowed Top-Level Block directive and required/maximum occurrence count (`0 <= min <= max`, `1 <= max <= 2_048`, bounded by `NOM-VAL-002` `MAX_STMTS_PER_BLOCK`; `LimitExceeded` if `max > 2_048` or `> MAX_SUB_BLOCK_REFS_PER_RULE` entries; `InvalidRuleConstraint` if `min < 0`, `max < 1`, or `min > max`). Duplicate `<block_directive>` entries within the same `entity_rule` MUST fail with `DuplicateBlockRef`.
- `unknown_blocks <policy>` *(Optional, `0..=1`, 1 `BareWord`: `preserve` | `warn` | `reject`; default `preserve`)*:
  - When `blocks open`: governs Top-Level Blocks that have neither a matching active `block_rule` nor an explicit `allow_block` entry on this `entity_rule` (for example blocks created by a currently disabled plugin).
  - When `blocks closed`: unlisted Top-Level Blocks ALWAYS emit `DisallowedBlock` (`Error`); `unknown_blocks` is forbidden on `blocks closed` (`InvalidRuleConstraint`).
- `max_blocks <n>` *(Optional, `0..=1`, 1 `BareWord` `int`, `1..=4_096`)*: Tightens `NOM-VAL-002` `MAX_BLOCKS_PER_FILE` (counting total Top-Level plus Nested Sub-Blocks inside the Entity; `LimitExceeded` if `> 4_096`; `InvalidRuleConstraint` if `< 1`).

#### `block_rule` Additional Direct Fields

- `applies_to <target1> [<target2> ...]` *(Required, `1..=1`, `1..=64` unique `BareWord`s)*: Target Entity directive(s) to which this Top-Level Block attaches. Each token is either exact `*` (universal Top-Level Block usable in any `blocks open` Entity) or a lowercase `<directive_name>` (unprefixed Core such as `document` or `::`-qualified External such as `task-tracker::task`). Mixing `*` with explicit directive names, or duplicating a target name, MUST fail with `InvalidRuleConstraint`.
- `sub_blocks <mode>` *(Optional, `0..=1`, 1 `BareWord`: `open` | `closed`; default `closed`)*: Governs Nested Sub-Blocks inside this Top-Level Block identically to `entity_rule.blocks`.
- `sub_block <sub_directive> <min> <max>` *(Optional, `0..=MAX_SUB_BLOCK_REFS_PER_RULE`, 3 `BareWord`s: lowercase `<directive_name>` accepting unprefixed Core and `::`-qualified External directives, `int`, `int`)*: Declares an allowed direct child Sub-Block directive and occurrence bounds (`0 <= min <= max`, `1 <= max <= 2_048`; `LimitExceeded` if `max > 2_048` or `> MAX_SUB_BLOCK_REFS_PER_RULE` entries; `InvalidRuleConstraint` if `min < 0`, `max < 1`, or `min > max`). Duplicate `<sub_directive>` entries within the same rule MUST fail with `DuplicateBlockRef`.
- `unknown_sub_blocks <policy>` *(Optional, `0..=1`, 1 `BareWord`: `preserve` | `warn` | `reject`; default `preserve`)*: Permitted ONLY when `sub_blocks open` (`InvalidRuleConstraint` if specified when effective `sub_blocks` is `closed`, whether explicit or by default); governs direct child Sub-Blocks with neither a matching active `sub_block_rule` nor an explicit `sub_block` entry on this rule.

#### `sub_block_rule` Additional Direct Fields

- `parent <parent1> [<parent2> ...]` *(Required, `1..=1`, `1..=64` unique `BareWord`s)*: Enclosing Block or Sub-Block directive(s) under which this Nested Sub-Block attaches (either single `*` or one or more lowercase `<directive_name>`s, unprefixed Core or `::`-qualified External; mixing `*` with explicit names or duplicates MUST fail with `InvalidRuleConstraint`). A `sub_block_rule` MAY list its own `directive` in `parent` for self-recursive nesting bounded by `NOM Base` `MAX_NESTING_DEPTH = 8`.
- `sub_blocks`, `sub_block`, and `unknown_sub_blocks`: Identical syntax and semantics to `block_rule`.

#### Child Sub-Blocks (`depth == 3`) Inside Any Rule Block

`entity_rule`, `block_rule`, and `sub_block_rule` permit ONLY two child Sub-Block directives (`depth == 3` body): `field` (`0..=MAX_FIELDS_PER_RULE`) and `any_field` (`0..=1`). Any other child Sub-Block directive MUST fail with `UnknownMetaDirective`, and more than one `any_field` MUST fail with `DuplicateWildcardField`.

### 2.3 Field and Argument Definitions: `field`, `any_field`, `arg` (`STRAT-RULESET-006`)

#### Named Field Rule (`field <field_rule_id> { ... }`, `depth == 3`)

Defines validation for every statement inside the enclosing Entity, Block, or Sub-Block whose `<field_name>` equals `name`:

- `name <field_name>` *(Required, `1..=1`, 1 `BareWord`)*: Valid `<directive_name>` (`NOM-LEX-003`). Duplicate `name` values across sibling `field` blocks within the same parent rule MUST fail with `DuplicateFieldRule`.
- `cardinality <min> <max>` *(Required, `1..=1`, 2 `BareWord` `int`s)*: Exact allowed occurrence count of this Field within one target parent (`0 <= min <= max`, `1 <= max <= 2_048`; `LimitExceeded` if `max > 2_048`; `InvalidRuleConstraint` if `min < 0`, `max < 1`, or `min > max`).
- `description "<text>"` *(Optional, `0..=1`, 1 `QuotedString`, `1..=512` scalars)*: Plain-text field documentation (`InvalidMetaArgument` if wrong arity, wrong form, or empty `""`; `LimitExceeded` if `> 512` scalars).
- Child Sub-Blocks (`depth == 4` body): One or more `arg` Sub-Blocks as specified below (any other child Sub-Block directive MUST fail with `UnknownMetaDirective`).

#### Wildcard Field Rule (`any_field <wildcard_id> { ... }`, `depth == 3`)

Matches any Field statement inside the enclosing Entity, Block, or Sub-Block whose `<field_name>` did not match a sibling named `field` rule (for example open key-value attribute blocks):

- `cardinality <min> <max>` *(Required, `1..=1`, 2 `BareWord` `int`s)*: Allowed total count of wildcard-matched Field statements (`0 <= min <= max`, `1 <= max <= 2_048`; `LimitExceeded` if `max > 2_048`; `InvalidRuleConstraint` if `min < 0`, `max < 1`, or `min > max`).
- `unique_keys <bool>` *(Optional, `0..=1`, 1 `BareWord`: `true` | `false`; default `false`)*: When `true`, two wildcard-matched statements inside the same parent node MUST NOT share the same `<field_name>` (`DuplicateFieldKey`).
- `description "<text>"` *(Optional, `0..=1`, 1 `QuotedString`, `1..=512` scalars)*: Plain-text wildcard field documentation (`InvalidMetaArgument` if wrong arity, wrong form, or empty `""`; `LimitExceeded` if `> 512` scalars).
- Child Sub-Blocks (`depth == 4` body): One or more `arg` Sub-Blocks as specified below (any other child Sub-Block directive MUST fail with `UnknownMetaDirective`).

#### Argument Slot Rule (`arg <slot_id> { ... }`, `depth == 4`)

Every `field` and `any_field` MUST contain at least one `arg` Sub-Block (`MissingArgRule` if zero). No nested Sub-Blocks are permitted inside `arg` (any nested Sub-Block opens `depth == 5 > MAX_RULE_FILE_DEPTH` and MUST fail with `LimitExceeded` per `STRAT-RULESET-012`).

The `<block_id>` of each `arg` Sub-Block MUST be either:

1. **Fixed Positional Slot (`1..=64`):** Unquoted decimal integer `1` through `64` without leading zeros (`1`, `2`, ..., `64`). Regardless of declaration order inside `field` or `any_field`, fixed slots MUST form a contiguous set `1..=k` (`k >= 0`) with zero gaps (`NonContiguousArgSlots`).
2. **Variadic Tail Slot (`rest`):** Exact `<block_id>` `rest`, matching zero or more trailing arguments starting at position `k + 1`.

Any other `<block_id>` on an `arg` Sub-Block MUST fail with `InvalidArgSlot`. Because `NOM-ID-002` forbids duplicate sibling `<block_id>`s, each slot is automatically unique.

**Slot Compatibility Rules:**

- **Required `arg rest` Bounds (`MissingMetaField`):** `arg rest` MUST declare both `min_args <min>` and `max_args <max>` (`MissingMetaField` if either is omitted).
- **Ceiling Bound (`LimitExceeded`):** On `arg rest`, `max_args > 64` or `k + max_args > 64` relaxes `NOM-VAL-002` `MAX_ARGS_PER_STMT` and MUST fail with `LimitExceeded`.
- **Semantic Compatibility (`InvalidRuleConstraint` on violation):**
  - **Minimum One Argument (`NOM-GRAM-001`):** A Field statement always carries at least `1` argument. Therefore:
    - Fixed `arg 1` MUST NOT declare `optional true`.
    - When `k == 0` (only `arg rest` is present), `arg rest` MUST declare `min_args >= 1`.
  - **Optional Fixed Suffix (No `arg rest`):** When `arg rest` is absent and fixed `arg i` declares `optional true`, every fixed `arg j` with `j > i` MUST also declare `optional true`.
  - **Fixed Prefix Plus `arg rest`:** When `arg rest` is present:
    - Every fixed `arg 1..=k` MUST have `optional false` (omitted or explicit `false`).
    - `arg rest` bounds MUST satisfy `0 <= min_args <= max_args` and `max_args >= 1`.
    - `arg rest` MUST NOT declare `optional` or `default`.

**Direct Fields Inside `arg <slot_id> { ... }` (`depth == 4`):**

- `type <primitive>` *(Required, `1..=1`, 1 `BareWord`)*: One of the 13 primitive types in `STRAT-RULESET-008` (`MissingMetaField` if omitted; `InvalidMetaArgument` if wrong arity, wrong form, or unrecognized type name).
- `optional <bool>` *(Optional, `0..=1`, 1 `BareWord`: `true` | `false`; default `false`)*: Fixed slots `2..=64` only.
- `min_args <n>` and `max_args <n>` *(Required on `arg rest` via `MissingMetaField`, forbidden on fixed slots via `InvalidRuleConstraint`; `1` `BareWord` `int`)*: Inclusive count bounds for variadic tail arguments.
- `range <min> <max>` *(Optional, `0..=1`, 2 `BareWord`s)*: Numeric inclusive bounds (`int` or `float` only; `STRAT-RULESET-009`).
- `length <min> <max>` *(Optional, `0..=1`, 2 `BareWord` `int`s)*: Inclusive length bounds (`string`, `ident`, or `url` only; `STRAT-RULESET-009`).
- `values <v1> [<v2> ...]` *(Required on `enum` via `MissingMetaField`, forbidden on all other types via `InvalidRuleConstraint`; `1..=64` unique `BareWord`s)*: Closed enum set (`STRAT-RULESET-009`).
- `default <value>` *(Optional, `0..=1`, 1 token matching `type`)*: Fixed slots only; subject to `STRAT-RULESET-009`.
- `description "<text>"` *(Optional, `0..=1`, 1 `QuotedString`, `1..=512` scalars)*: Plain-text argument documentation (`InvalidMetaArgument` if wrong arity, wrong form, or empty `""`; `LimitExceeded` if `> 512` scalars).

Any unknown, duplicate, or missing required Field inside `field`, `any_field`, or `arg` MUST fail with `UnknownMetaDirective`, `DuplicateMetaField`, or `MissingMetaField`.

### 2.4 Normative Meta-Schema Reference (`STRAT-RULESET-007`)

The table below summarizes the complete legal containment tree of a `STRAT-RULESET 0.5.0` file (strict maximum `depth == 4`):

| `depth` | Node Directive | Required Fields | Optional Fields | Allowed Child Sub-Blocks |
| :--- | :--- | :--- | :--- | :--- |
| `1` | `ruleset` *(Entity)* | `ruleset_spec`, `version`, `namespace` | `description` | `entity_rule`, `block_rule`, `sub_block_rule` *(Top-Level Blocks)* |
| `2` | `entity_rule` | `directive`, `blocks` | `description`, `allow_block` *(repeatable)*, `unknown_blocks` *(if `open`)*, `unknown_fields`, `max_blocks`, `max_stmts` | `field`, `any_field` (`0..=1`) |
| `2` | `block_rule` | `directive`, `applies_to` | `description`, `sub_blocks`, `sub_block` *(repeatable)*, `unknown_sub_blocks` *(if `open`)*, `unknown_fields`, `max_stmts` | `field`, `any_field` (`0..=1`) |
| `2` | `sub_block_rule` | `directive`, `parent` | `description`, `sub_blocks`, `sub_block` *(repeatable)*, `unknown_sub_blocks` *(if `open`)*, `unknown_fields`, `max_stmts` | `field`, `any_field` (`0..=1`) |
| `3` | `field` | `name`, `cardinality` | `description` | `arg` (`1..=64`) |
| `3` | `any_field` | `cardinality` | `unique_keys`, `description` | `arg` (`1..=64`) |
| `4` | `arg` | `type` (plus `values` if `enum`; `min_args`, `max_args` if `rest`) | `optional`, `range`, `length`, `default`, `description` | None |

## 3. Primitive Value Types and Constraints

### 3.1 Token-Form-Aware Primitive Type System (`STRAT-RULESET-008`)

Every primitive type pins its required Layer 1 token form (`BareWord` or `QuotedString`, `NOM-MODEL-003`) and validates in single-pass `O(L)` time without regular expressions. A token with the wrong Layer 1 token form (for example `"true"` instead of `true`, or bare `Example` instead of `"Example"`) MUST emit `InvalidTokenForm`; a token with the right form that fails value parsing MUST emit `InvalidFieldValue`.

| Primitive Type | Required Layer 1 Token Form | Exact Lexical and Semantic Rule (`O(L)`) |
| :--- | :--- | :--- |
| `bool` | `BareWord` | Exact lowercase ASCII `true` or `false`. |
| `int` | `BareWord` | Signed 64-bit decimal integer (`-9223372036854775808..=9223372036854775807`) matching `0` or `[-]?[1-9][0-9]*`. Rejects `+`, leading zeros (`01`, `-0`), underscores, and non-decimal bases. |
| `float` | `BareWord` | Finite IEEE-754 `f64` decimal matching `[-]? (0 \| [1-9][0-9]*) ('.' [0-9]+)? ([eE] [+-]? [0-9]+)?`. Rejects `NaN`, `inf`, `-inf`, `+1.0`, `.5`, `1.`, and leading zeros (`01.5`). |
| `string` | `QuotedString` | Any decoded Layer-1-valid UTF-8 string (including empty `""`). |
| `ident` | `BareWord` | Valid `<directive_name>` matching `[a-zA-Z_][a-zA-Z0-9_-]{0,63}` (`NOM-LEX-003`). |
| `enum` | `BareWord` | Exact case-sensitive ASCII byte match against the slot's declared `values` list. |
| `utc_timestamp` | `BareWord` | Exact 20-byte proleptic Gregorian UTC instant `YYYY-MM-DDTHH:MM:SSZ` (`0001-01-01T00:00:00Z..=9999-12-31T23:59:59Z`, `NOM-TYPE-001`). |
| `date` | `BareWord` | Exact 10-byte proleptic Gregorian date `YYYY-MM-DD` (`0001-01-01..=9999-12-31`, `month` `01..=12`, `day` `01..=days_in_month(year, month)` with Gregorian leap years). |
| `semver` | `BareWord` | Strict SemVer 2.0.0 (`1..=128` ASCII bytes): `MAJOR.MINOR.PATCH` (`0` or `[1-9][0-9]*`, each fitting in `u64`), optional `-prerelease` (dot-separated non-empty `[0-9A-Za-z-]+`; any all-digit identifier `[0-9]+` MUST match `0` or `[1-9][0-9]*` without leading zeros), optional `+build` (dot-separated non-empty `[0-9A-Za-z-]+`). |
| `entity_id` | `BareWord` | Exact 10-char Base62 bare word matching `[0-9A-Za-z]{10}` (`NOM-ID-001`). |
| `node_address` | `BareWord` | Valid canonical address `<entity_id>[:<block_id>]*` (`0..=7` safe-ASCII `<block_id>` segments of `1..=64` bytes, `NOM-ADDR-001`). |
| `url` | `QuotedString` | Decoded UTF-8 URL (`<= MAX_URL_BYTES` = `2_048` bytes) starting with exact lowercase `http://` or `https://`; authority (substring after scheme up to first `/`, `?`, `#`, or end of string) MUST NOT contain `@` (userinfo forbidden) and MUST consist of a non-empty host (either bracketed `[...]` with non-empty interior or unbracketed host free of `:`, `[`, `]`) plus optional `:<port>` (`1..=5` ASCII digits without leading zeros representing `1..=65535`; bare `:` forbidden); entire URL MUST NOT contain ASCII whitespace or control bytes (`0x00..=0x20`, `0x7F`) or `\`. |
| `any_scalar` | `BareWord` or `QuotedString` | Any Layer-1-valid `BareWord` or `QuotedString` token (never emits `InvalidTokenForm` or `InvalidFieldValue`). |

### 3.2 Value Constraints and Effective Defaults (`STRAT-RULESET-009`)

The Ruleset Compiler MUST enforce the constraint compatibility matrix below on every `arg` slot after verifying `type` (`MissingMetaField` if `type` is omitted; `MissingMetaField` if `values` is omitted on `enum`; `InvalidMetaArgument` if a constraint field has wrong arity, wrong Layer 1 token form, or unparseable scalar bounds on an applicable type; `LimitExceeded` if `values` exceeds `MAX_ENUM_VALUES` or `length` `max` exceeds its table ceiling `65_534`/`64`/`2_048`; `InvalidRuleConstraint` if a constraint is forbidden for `type` or `arg rest`, `min > max`, `min` is below its table lower bound, `values` contains duplicates, or a single-argument `default` violates `type`, token form, or active `range`/`length`/`values`):

| Primitive Type | `range <min> <max>` | `length <min> <max>` | `values <v1> ...` | `default <val>` |
| :--- | :--- | :--- | :--- | :--- |
| `bool` | Forbidden | Forbidden | Forbidden | Optional (valid `bool`) |
| `int` | Optional (`i64`, `min <= max`) | Forbidden | Forbidden | Optional (valid `int` within `range`) |
| `float` | Optional (finite `f64`, `min <= max`) | Forbidden | Forbidden | Optional (finite `f64` within `range`) |
| `string` | Forbidden | Optional (Unicode scalars, `0 <= min <= max <= 65_534`) | Forbidden | Optional (`QuotedString` within `length`) |
| `ident` | Forbidden | Optional (ASCII bytes, `1 <= min <= max <= 64`) | Forbidden | Optional (`BareWord` `ident` within `length`) |
| `enum` | Forbidden | Forbidden | **Required** (`1..=64` unique `BareWord`s) | Optional (`BareWord` in `values`) |
| `utc_timestamp` | Forbidden | Forbidden | Forbidden | Optional (valid `utc_timestamp`) |
| `date` | Forbidden | Forbidden | Forbidden | Optional (valid `date`) |
| `semver` | Forbidden | Forbidden | Forbidden | Optional (valid `semver`) |
| `entity_id` | Forbidden | Forbidden | Forbidden | Forbidden |
| `node_address` | Forbidden | Forbidden | Forbidden | Forbidden |
| `url` | Forbidden | Optional (UTF-8 bytes, `1 <= min <= max <= 2_048`) | Forbidden | Optional (valid `url` within `length`) |
| `any_scalar` | Forbidden | Forbidden | Forbidden | Forbidden |

**Constraint Evaluation Rules:**

1. **`range`:** Inclusive comparison (`min <= value <= max`, using exact `i64` arithmetic for `int` and IEEE-754 numeric ordering for `float`). Violations emit `ValueOutOfRange`.
2. **`length`:** For `string`, measures decoded Unicode scalar values (`U+0000..=U+10FFFF` excluding surrogates) without `NFC`/`NFD` normalization (`NOM-TYPE-001`). For `ident` and `url`, measures raw UTF-8 byte length. Violations emit `ValueLengthOutOfBounds`.
3. **`values`:** Exact case-sensitive ASCII membership test. Violations emit `InvalidEnumValue`.
4. **`default` Read-Only Semantics:** The compiler validates that every `default` literal satisfies its slot's `type` and all active constraints (`range`, `length`, `values`). During validation, the Schema Validator MUST NOT insert `default` values into `FileNode` or mutate storage (`NOM-MODEL-001`). Downstream consumers MAY read `default` via Schema Introspection as the effective value of omitted optional fields (`cardinality 0 1`) or omitted optional positional arguments, or as initial scaffolding values when authoring new nodes.

## 4. Namespacing, Compilation, and Resource Bounds

### 4.1 Namespace Identifiers and `::` Prefix Enforcement (`STRAT-RULESET-010`)

To eliminate cross-plugin directive collisions inside shared `.nom` files (such as open container entities) while staying strictly inside `NOM-LEX-003` (`<segment>` or `<segment>::<segment>`):

1. **Namespace Identifier Syntax (`<namespace>`):**
   - MUST match `[a-z][a-z0-9-]{0,31}` (`1..=32` lowercase ASCII bytes; digits and hyphens `-` allowed; underscores `_` and colons `:` **forbidden**). Both the declared `namespace` Field and any host-supplied `verified_namespace` MUST satisfy this syntax (`NamespaceMismatch`).
   - Because `:` is forbidden inside `<namespace>`, splitting any qualified directive on `::` unambiguously extracts `(namespace, local_name)` and prevents overlap between namespaces such as `acme` and `acme-ext`.
   - `"core"` is bound exclusively to `origin == Core`: an `origin == Core` input MUST hold `verified_namespace == "core"` (and declared `namespace == "core"`), and an `origin == External` input MUST NOT hold `verified_namespace == "core"` (or declared `namespace == "core"`). Any violation MUST fail with `NamespaceMismatch`.
2. **Directive Qualification Rules:**
   - **`origin == Core` (`namespace == "core"`):** `entity_rule`, `block_rule`, and `sub_block_rule` `directive` values MUST NOT equal reserved `"NOM"`, `"deleted"`, or `"ruleset"` (`ReservedDirective`), MUST be unprefixed (`[a-z][a-z0-9_-]{0,63}`, containing zero `::`), and MUST fail with `InvalidDirectiveNamespace` if declaring any `::`-qualified directive. Unprefixed directives are reserved for mandatory `Core`.
   - **`origin == External` (`namespace == <plugin_id>`, including Optional Core plugins with `required false`):**
     - Define a **validly prefixed directive** for `verified_namespace` as `<verified_namespace>::` followed by `[a-z][a-z0-9_-]*` (`total <= 64` bytes; for example `app-images::image`, `acme-ext::item_ref`; rejecting `acme_card`, `acme::`, `acme::0`, `acme::a::b`, or `core::card`).
     - Every `entity_rule` and `block_rule` `directive` MUST be a validly prefixed directive for `verified_namespace`. Violations MUST fail compilation with `InvalidDirectiveNamespace`.
     - An External `sub_block_rule` `directive` MAY omit the `<verified_namespace>::` prefix (a **plugin-private** `sub_block_rule`) if and only if it contains **zero** `::` (matching `[a-z][a-z0-9_-]{0,63}`) AND all three conditions hold within the same `verified_namespace`:
       1. `parent` does NOT contain `*`;
       2. Every directive `p` listed in `parent` is either a validly prefixed directive for `verified_namespace` OR is the `directive` of a `sub_block_rule` declared in the same `verified_namespace` (including self-recursion as in [Appendix B.3](#b3-external-plugin-ruleset-extending-record-with-plugin-private-sub-blocks));
       3. There exists a directed path of one or more `parent` edges within `verified_namespace` from this `sub_block_rule` to at least one validly prefixed directive for `verified_namespace` (inductively rooting every plugin-private sub-block tree under a prefixed parent and rejecting unrooted cycles).
     - Any External `sub_block_rule` declaring a foreign `<other>::<local>` directive MUST fail Stage 5 rooting with `InvalidDirectiveNamespace` (never classified as plugin-private).
     - Every other External `sub_block_rule` `directive` MUST be a validly prefixed directive for `verified_namespace` (`InvalidDirectiveNamespace` on violation).
     - **Plugin-Private Binding Scope:** A plugin-private unprefixed External `sub_block_rule` attaches strictly to enclosing parent rules owned by the same `verified_namespace` (`parent_owner_ns == verified_namespace`), preventing cross-plugin collisions when two plugins define identical local sub-block names (such as `item` or `detail`) inside their own prefixed block trees. Core and validly prefixed External `sub_block_rule`s attach to any matching parent regardless of parent owner namespace.

### 4.2 Deterministic Ruleset Compilation, Authoring Checks, and Conflict Rejection (`STRAT-RULESET-011`)

The Ruleset Compiler exposes two pure, deterministic operations:

```text
compile(inputs: List<(Origin, VerifiedNamespace, FileNode)>)
    -> Ok(CompiledRegistry) | Err(CompileError)

check_ruleset(file_node: FileNode, expected: Option<(Origin, VerifiedNamespace)>)
    -> Ok(()) | Err(List<CompileError>)
```

Every `CompileError` MUST report `(ruleset_entity_id?, rule_block_id?, line, column, code, message)` where `code` is an exact code from [Appendix A.1](#a1-ruleset-compile-error-codes-strat-ruleset-err-001), `line` and `column` are 1-based UTF-8 byte coordinates from the decoded `FileNode` span (`(1, 1)` for registry-level errors, `DuplicateRulesetId`, or in-memory models without spans), and `message` is a concise factual English description.

- **`check_ruleset(...)` (Isolated Single-File Authoring Check):** Validates a single `ruleset` `FileNode` in deterministic file traversal order against `STRAT-RULESET-004` to `STRAT-RULESET-010` and `STRAT-RULESET-012`, followed by intra-file plugin-private rooting, intra-file conflict rejection, and intra-file closed-parent checks (`STRAT-RULESET-011` invariants 3 and 4), without activating the ruleset in any registry. If `file_node.entity.directive != "ruleset"`, returns a single `InvalidRulesetEntity` error and stops without inspecting the body. When `expected` is `Some((origin, verified_namespace))`, enforces valid `<namespace>` syntax, origin binding (`Core` iff `"core"`), and `namespace == verified_namespace` (`NamespaceMismatch`). When `expected` is `None`, validates `<namespace>` syntax (`STRAT-RULESET-010`), infers `Origin::Core` when `namespace == "core"` and `Origin::External` otherwise, and verifies all applicable directive prefix and intra-file plugin-private rooting rules against that declared `namespace`. Emits strictly Appendix A.1 (`STRAT-RULESET-ERR-001`) error codes, stopping without appending when a `(MAX_DIAGNOSTICS_PER_FILE + 1)`-th error would be recorded.

A conforming `compile(...)` implementation MUST execute the deterministic pipeline below and satisfy all six invariants:

1. **Input-Order Independence and Deterministic Stage Order:** Execute stages strictly in order:
   1. Enforce `len(inputs) <= MAX_ACTIVE_RULESETS` before allocating element `N + 1` (`LimitExceeded` with `ruleset_entity_id = None`, `rule_block_id = None`, `(1, 1)`).
   2. Sort all input tuples deterministically by `(origin_rank(Core=0, External=1), verified_namespace, file_node.entity.id)` (unsigned ASCII byte order) **before** meta-schema validation.
   3. Check duplicate `file_node.entity.id` across the sorted list (`DuplicateRulesetId`, reporting `(entity_id, None, 1, 1)` on the first duplicate encountered).
   4. Validate each sorted ruleset in order against single-ruleset meta-schema rules (`STRAT-RULESET-004` to `STRAT-RULESET-009`, `STRAT-RULESET-012`, and `STRAT-RULESET-010` `<namespace>` plus `entity_rule`/`block_rule` prefix checks), failing on the earliest error in file traversal order (short-circuiting body checks on `InvalidRulesetEntity`).
   5. Verify `STRAT-RULESET-010` External `sub_block_rule` prefix and plugin-private inductive rooting across all active inputs sharing each `verified_namespace` (in sorted ruleset and rule declaration order).
   6. Enforce intra-ruleset and cross-ruleset conflict rejection (Invariant 3) and closed-parent protection (Invariant 4) in sorted ruleset and rule declaration order.
   Any permutation of the same input set MUST yield an identical `CompiledRegistry` or identical `CompileError`.
2. **Duplicate Ruleset Identity Rejection:** Two active inputs sharing the same `file_node.entity.id` MUST fail with `DuplicateRulesetId` at Stage 3.
3. **Zero Silent Directive Shadowing (Intra-Ruleset and Cross-Ruleset):**
   - Two `entity_rule`s (within the same ruleset or across active inputs) declaring the same `directive` MUST fail with `DuplicateEntityRule`.
   - Two `block_rule`s (within the same ruleset or across active inputs) declaring the same `directive` whose `applies_to` target sets overlap (including `*` overlapping with `*` or any explicit Entity directive) MUST fail with `DuplicateBlockRule`.
   - Two `sub_block_rule`s (within the same ruleset or across active inputs) declaring the same `directive` MUST fail with `DuplicateSubBlockRule` whenever both rules can match the same `(parent_owner_ns, parent_directive)` pair (where a plugin-private unprefixed External `sub_block_rule` matches only `parent_owner_ns == self.namespace`, Core and validly prefixed External `sub_block_rule`s match any `parent_owner_ns`, and `*` overlaps any `parent_directive` within its owner scope).
4. **Closed-Parent Protection:**
   - If any `block_rule` explicitly names an active `entity_rule` in `applies_to` whose `blocks` mode is `closed` and that `entity_rule` does not list `block_rule.directive` in `allow_block`, compilation MUST fail with `ClosedParentExtensionForbidden`.
   - If any `sub_block_rule` explicitly names an active parent `block_rule` or `sub_block_rule` in `parent` (within that `sub_block_rule`'s matching `parent_owner_ns` scope) whose `sub_blocks` mode is `closed` and that parent rule does not list `sub_block_rule.directive` in `sub_block`, compilation MUST fail with `ClosedParentExtensionForbidden`.
   - Universal `*` targets simply do not attach to `blocks closed` entities or `sub_blocks closed` parents.
5. **Graceful Unmatched Optional Targets:** If a `block_rule`'s `applies_to` (or a `sub_block_rule`'s `parent`) references a directive that has no active target rule loaded (for example an optional companion plugin is inactive), compilation MUST succeed and retain that rule as dormant until its target becomes active.
6. **Atomic Failure:** On any `CompileError`, compilation MUST withhold publication of a partial registry and return the offending `CompileError`.

### 4.3 Meta-Resource Bounds (`STRAT-RULESET-012`)

Implementations MUST enforce every bound below before allocating element `N + 1`. No ruleset constraint MAY relax any `NOM Base` `NOM-VAL-002` ceiling (`LimitExceeded` during compilation):

| Bound Name | Limit | Scope and Counting Rule | Violation Behavior |
| :--- | :--- | :--- | :--- |
| `MAX_ACTIVE_RULESETS` | `256` | Maximum active `ruleset` inputs compiled into one `CompiledRegistry`. | Compile: `LimitExceeded` |
| `MAX_RULES_PER_RULESET` | `128` | Maximum total Top-Level Rule Blocks (`entity_rule` + `block_rule` + `sub_block_rule`) in one `ruleset` file. | Compile: `LimitExceeded` |
| `MAX_FIELDS_PER_RULE` | `128` | Maximum named `field` Sub-Blocks inside one `entity_rule`, `block_rule`, or `sub_block_rule`. | Compile: `LimitExceeded` |
| `MAX_SUB_BLOCK_REFS_PER_RULE` | `64` | Maximum `allow_block` entries on one `entity_rule` or `sub_block` entries on one `block_rule` / `sub_block_rule`. | Compile: `LimitExceeded` |
| `MAX_ENUM_VALUES` | `64` | Maximum values in one `enum` `values` directive. | Compile: `LimitExceeded` |
| `MAX_RULE_FILE_DEPTH` | `4` | Maximum open-brace `depth` inside any `ruleset` file (`0` File, `1` `ruleset`, `2` `*_rule`, `3` `field`/`any_field`, `4` `arg`). | Compile: `LimitExceeded` |
| `MAX_DESCRIPTION_SCALARS` | `512` | Maximum Unicode scalar values in any `description` string inside a `ruleset`. | Compile: `LimitExceeded` |
| `MAX_URL_BYTES` | `2_048` | Maximum decoded UTF-8 byte length of a `url` primitive value. | Compile: `LimitExceeded` on `length` `max > 2_048`, `InvalidRuleConstraint` on `default > 2_048` bytes; Validate: `InvalidFieldValue` |
| `MAX_DIAGNOSTICS_PER_FILE` | `256` | Maximum diagnostics collected in one `ValidationReport` or one `check_ruleset(...)` error list. | Stop without appending element `257` (sets `ValidationReport.truncated = true` in `validate(...)`; never emits `LimitExceeded`) |

## 5. Pure Validation Pipeline and Diagnostic Contract

### 5.1 Validation Signature and Purity Invariants (`STRAT-RULESET-013`)

Layer 2 validation is defined as a pure, read-only function over a Layer-1-valid `FileNode`:

```text
validate(file_node: FileNode, registry: CompiledRegistry) -> ValidationReport
```

Every conforming Schema Validator MUST guarantee:

1. **Read-Only Purity:** Zero disk, network, or ambient wall-clock access; zero mutations to `file_node` or `registry`; zero default injection into `file_node`.
2. **Thread-Safe Reentrancy:** `CompiledRegistry` is immutable after compilation so `validate(...)` executes safely in parallel across multiple files.
3. **Layer 1 Decoupling:** Layer 2 diagnostics (`Error` or `Warning`) MUST NOT cause a Layer-1-valid `.nom` file to fail `NOM Base` decoding, canonical serialization, canonical addressing, or `NOM Sync` reconciliation.
4. **Determinism:** Equal `(file_node, registry)` inputs ALWAYS produce identical `ValidationReport` results in identical diagnostic order.

### 5.2 Deterministic Tree Evaluation Order (`STRAT-RULESET-014`)

Given a Layer-1-valid `file_node` and `registry`, evaluate in strict input traversal order. If a `(MAX_DIAGNOSTICS_PER_FILE + 1)`-th diagnostic would be emitted while `len(diagnostics) == MAX_DIAGNOSTICS_PER_FILE`, set `truncated = true` and stop evaluation immediately without appending element `257` (reaching exact count `256` with no additional diagnostic leaves `truncated = false`):

1. **Entity Rule Lookup:**
   - If `file_node.entity.directive == "ruleset"`: return `entity_status = MetaRuleset` with zero diagnostics (`truncated = false`). Meta-schema authoring validation of `ruleset` files belongs exclusively to the Ruleset Compiler's `check_ruleset(...)` (`STRAT-RULESET-011`, Appendix A.1) so `ValidationDiagnostic.code` remains strictly scoped to Appendix A.2.
   - Otherwise, look up `entity_rule` matching `file_node.entity.directive`.
   - If no active `entity_rule` matches: return `entity_status = UnrecognizedEntity` with zero diagnostics (`NOM-EXT-001` graceful degradation).
2. **Entity Limits and Direct Fields (`depth == 1`):**
   - If `entity_rule.max_stmts` is set and `len(fields) + len(blocks) > max_stmts`: emit `MaxStatementsExceeded` (`Error`) at `<entity_id>`.
   - If `entity_rule.max_blocks` is set and total live blocks (Top-Level plus all Nested Sub-Blocks) `> max_blocks`: emit `MaxBlocksExceeded` (`Error`) at `<entity_id>`.
   - Validate `entity.fields` in declared order using the **Field Matching Algorithm** below (Steps 1 to 4 per `FieldNode`, followed by Step 5 field and `any_field` cardinality checks).
3. **Top-Level Blocks (`depth == 2`):**
   - Track occurrence counts per `<block_directive>` across `entity.blocks`.
   - For each Top-Level Block `b` in declared order:
     - **If `entity_rule.blocks == closed`:**
       - If `b.directive` is NOT in `entity_rule.allow_block`: emit `DisallowedBlock` (`Error`) at `<entity_id>:<b.id>` and skip child validation of `b`.
       - Otherwise, look up active `block_rule` matching `(entity.directive, b.directive)` (explicit `applies_to` match only; `*` never attaches to `blocks closed`). If found, validate `b` recursively (Step 4); if no `block_rule` is loaded, preserve `b` with zero extra diagnostics.
     - **If `entity_rule.blocks == open`:**
       - Look up active `block_rule` matching `(entity.directive, b.directive)` (explicit target or `*`).
       - If found: validate `b` recursively (Step 4).
       - Else if `b.directive` IS explicitly listed in `entity_rule.allow_block`: preserve `b` with zero `UnknownBlock` diagnostic (`allow_block` takes precedence over `unknown_blocks`, while still counting `b` toward `allow_block` cardinality).
       - Else (neither active `block_rule` nor `allow_block` entry): apply `entity_rule.unknown_blocks`:
         - `preserve`: emit nothing.
         - `warn`: emit `UnknownBlock` (`Warning`) at `<entity_id>:<b.id>`.
         - `reject`: emit `UnknownBlock` (`Error`) at `<entity_id>:<b.id>`.
   - After visiting all Top-Level Blocks, evaluate every `allow_block <dir> <min> <max>` in `entity_rule` declaration order:
     - If `count(dir) < min`: emit `MissingRequiredBlock` (`Error`) at `<entity_id>`.
     - If `count(dir) > max`: emit `TooManyBlocks` (`Error`) at `<entity_id>`.
4. **Recursive Block and Sub-Block Validation (`depth 2..=8`):**
   - For a Block or Sub-Block `node` matched by `rule` (`block_rule` or `sub_block_rule`, with owning namespace `rule.namespace`) at canonical address `addr`:
     - If `rule.max_stmts` is set and `len(node.children) > max_stmts`: emit `MaxStatementsExceeded` (`Error`) at `addr`.
     - Track direct child Sub-Block occurrence counts per `<sub_directive>` across `node.children`.
     - Iterate `node.children` in declared order (preserving declared traversal order across mixed fields and sub-blocks):
       - For each direct `FieldNode`, execute Steps 1 to 4 of the **Field Matching Algorithm** below.
       - For each direct child `BlockNode` `child` at `child_addr = addr:<child.id>`:
         - **If `rule.sub_blocks == closed`:**
           - If `child.directive` is NOT in `rule.sub_block`: emit `DisallowedSubBlock` (`Error`) at `child_addr` and skip child validation of `child`.
           - Otherwise, look up active `sub_block_rule` matching `(rule.namespace, node.directive, child.directive)` per `STRAT-RULESET-010` and `STRAT-RULESET-011` (explicit `parent` match only; `*` never attaches under `sub_blocks closed`). If found, validate `child` recursively at `child_addr`; if none is loaded, preserve `child` with zero extra diagnostics.
         - **If `rule.sub_blocks == open`:**
           - Look up active `sub_block_rule` matching `(rule.namespace, node.directive, child.directive)` per `STRAT-RULESET-010` and `STRAT-RULESET-011` (explicit `parent` target or `*`).
           - If found: validate `child` recursively at `child_addr`.
           - Else if `child.directive` IS explicitly listed in `rule.sub_block`: preserve `child` with zero `UnknownSubBlock` diagnostic (`sub_block` takes precedence over `unknown_sub_blocks`, while still counting `child` toward `sub_block` cardinality).
           - Else (neither active `sub_block_rule` nor `sub_block` entry): apply `rule.unknown_sub_blocks`:
             - `preserve`: emit nothing.
             - `warn`: emit `UnknownSubBlock` (`Warning`) at `child_addr`.
             - `reject`: emit `UnknownSubBlock` (`Error`) at `child_addr`.
     - After visiting all children of `node`, execute Step 5 of the **Field Matching Algorithm** (`field` cardinalities in rule declaration order, then `any_field` cardinality if present), followed by every `sub_block <dir> <min> <max>` in `rule` declaration order:
       - If `count(dir) < min`: emit `MissingRequiredSubBlock` (`Error`) at `addr`.
       - If `count(dir) > max`: emit `TooManySubBlocks` (`Error`) at `addr`.

#### Field Matching Algorithm (Shared by Entity, Block, and Sub-Block)

For each direct `FieldNode` `f` in declared order:

1. **Named Match First:** Look up a sibling `field` rule with `name == f.name`. If found, increment its count and proceed to Step 4.
2. **Wildcard Fallback:** If no named `field` matches and `any_field` is present, match `f` against `any_field`:
   - Increment `wildcard_count`.
   - If `any_field.unique_keys == true` and `f.name` was already matched by `any_field` within this parent node, emit `DuplicateFieldKey` (`Error`), then continue to Step 4.
3. **Unknown Field Policy:** If neither named `field` nor `any_field` matches:
   - `preserve`: emit nothing.
   - `warn`: emit `UnknownField` (`Warning`).
   - `reject`: emit `UnknownField` (`Error`).
4. **Argument Validation (when matched by `field` or `any_field`):**
   - Compute `[min_allowed, max_allowed]` from the matched rule's `arg` slots:
     - Without `arg rest` (fixed slots `1..=k`, `k >= 1`): `min_allowed` = count of fixed slots with `optional == false`; `max_allowed = k`.
     - With `arg rest` (fixed slots `1..=k`, `k >= 0`): `min_allowed = k + rest.min_args`; `max_allowed = k + rest.max_args`.
   - Check total argument count `len(f.arguments)` against `[min_allowed, max_allowed]`:
     - If `< min_allowed`: emit `TooFewArguments` (`Error`).
     - If `> max_allowed`: emit `TooManyArguments` (`Error`).
   - For each present argument `i` (`1..=min(len(f.arguments), max_allowed)`), map `i` to fixed `arg i` (if `i <= k`) or `arg rest` (if `i > k`) and evaluate a sequential 3-stage gate (stopping at the first failure for argument `i` so each argument emits at most one diagnostic):
     1. **Token Form:** Verify required Layer 1 token form (`BareWord` vs. `QuotedString`); on mismatch, emit `InvalidTokenForm` (`Error`).
     2. **Primitive Parsing or Enum Membership:** For `enum`, verify exact membership in `values` (`InvalidEnumValue`, `Error`); for all other constrained primitives, verify lexical and semantic parsing (`InvalidFieldValue`, `Error`).
     3. **Active Value Constraints:** Verify `range` (`ValueOutOfRange`, `Error`) or `length` (`ValueLengthOutOfBounds`, `Error`) if declared on the slot.
5. **Cardinality Check (after all direct fields, and for Blocks/Sub-Blocks all children, of the parent node are scanned, in rule declaration order):**
   - For each named `field`: emit `MissingRequiredField` (`Error`) if `count < min`, or `TooManyFields` (`Error`) if `count > max`.
   - For `any_field` (if present): emit `MissingRequiredField` (`Error`) if `wildcard_count < min`, or `TooManyFields` (`Error`) if `wildcard_count > max`.

### 5.3 Structured Diagnostics and Severity Rules (`STRAT-RULESET-015`)

`ValidationReport` MUST expose:

- **`entity_status`:** `Matched { ruleset_id, rule_id }` | `MetaRuleset` | `UnrecognizedEntity`.
- **`diagnostics`:** Ordered list of `ValidationDiagnostic` entries (`0..=MAX_DIAGNOSTICS_PER_FILE`), each containing:
  - `severity`: `Error` | `Warning`
  - `code`: Exact diagnostic code from [Appendix A.2](#a2-layer-2-validation-diagnostic-codes-strat-ruleset-err-002)
  - `address`: Canonical node address `<entity_id>[:<block_id>]*` (`NOM-ADDR-001`)
  - `field_name`: Optional `<field_name>` (present for named `field` cardinality diagnostics and all Field-statement or argument diagnostics: `UnknownField`, `DuplicateFieldKey`, `TooFewArguments`, `TooManyArguments`, `InvalidTokenForm`, `InvalidFieldValue`, `ValueOutOfRange`, `ValueLengthOutOfBounds`, `InvalidEnumValue`; absent (`None`) for `any_field` cardinality diagnostics and Block/Entity diagnostics)
  - `arg_index`: Optional 1-based argument index (present ONLY for per-argument diagnostics: `InvalidTokenForm`, `InvalidFieldValue`, `ValueOutOfRange`, `ValueLengthOutOfBounds`, `InvalidEnumValue`; absent (`None`) for Field-level arity (`TooFewArguments`, `TooManyArguments`) and all other diagnostics)
  - `line`, `column`: 1-based UTF-8 byte coordinates from the decoded `FileNode` span (anchored to the offending argument token for per-argument diagnostics, Field statement for Field-level diagnostics, offending child Block/Sub-Block header for `DisallowedBlock`, `UnknownBlock`, `DisallowedSubBlock`, `UnknownSubBlock`, or enclosing Entity/Block header for cardinality and `max_stmts`/`max_blocks` diagnostics; `(1, 1)` when validating in-memory models without spans)
  - `ruleset_id`, `rule_id`: Originating active `ruleset` `<entity_id>` and `<block_id>` of the `entity_rule`, `block_rule`, or `sub_block_rule` evaluating the node
  - `message`: Concise factual English description
- **`truncated`:** Boolean, `true` if and only if at least one additional diagnostic existed beyond `MAX_DIAGNOSTICS_PER_FILE`.

When `entity_status` is `Matched`, a `FileNode` is **Layer 2 conformant** against `registry` if and only if `diagnostics` contains zero entries with `severity == Error` and `truncated == false` (`Warning` entries never mark a file non-conformant). `UnrecognizedEntity` indicates graceful degradation with no active `entity_rule`, and `MetaRuleset` indicates that meta-schema conformance MUST be checked via `check_ruleset(...)` rather than `validate(...)`.

## 6. Downstream Consumer Boundary and Graceful Degradation (`STRAT-RULESET-016`)

1. **Strict Scope Separation:** `STRAT-RULESET 0.5.0` governs exclusively declarative schema definition, active-plugin compilation, and read-only validation. Downstream processing of validated data belongs strictly to external components and companion specifications:
   - **Concrete Domain Schemas** are delivered as `ruleset` `.nom` files through active plugins ([`STRAT-PLUGIN`](strat-plugin-spec.md)), never hardcoded into the `STRAT-RULESET` engine.
   - **Indexing and Query Engines** consume validated `FileNode` trees independently of the ruleset validator.
   - **Inline Markup and Link Extraction** are evaluated by downstream consumers on `string` field values.
   - **Block-Internal Synchronization Merges (`NOM-SYNC-017`)** are registered separately from schema validation.
   - **Presentation, Editing, and Schema Export** bind to `(entity_directive, block_directive)` independently and MAY query the optional **Schema Introspector** role for field lists, types, constraints, descriptions, and default scaffolding values.
2. **Graceful Degradation (`NOM-EXT-001`):** Disabling a plugin removes its rulesets from `CompiledRegistry`. Existing `.nom` files containing entities or blocks from that plugin remain Layer-1-valid, continue to address and synchronize cleanly, and degrade gracefully (`UnrecognizedEntity` or `unknown_blocks preserve`) without data loss.

## Appendix A: Error Codes, Diagnostic Codes, and Rule ID Index

### A.1 Ruleset Compile Error Codes (`STRAT-RULESET-ERR-001`)

| Compile Error Code | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- |
| `InvalidRulesetEntity` | Root Entity directive is not `ruleset`. | `STRAT-RULESET-004` |
| `UnsupportedRulesetSpec` | Missing, wrong-arity, wrong-form, or non-`0.5.0` `ruleset_spec` Field. | `STRAT-RULESET-004` |
| `NamespaceMismatch` | Missing, wrong-arity, wrong-form, or invalid `namespace` Field, invalid `verified_namespace`, `Core` without `"core"`, `External` claiming `"core"`, or `namespace != verified_namespace`. | `STRAT-RULESET-003`, `STRAT-RULESET-004`, `STRAT-RULESET-010` |
| `ReservedDirective` | Rule attempts to define reserved directive `NOM`, `deleted`, or `ruleset`. | `STRAT-RULESET-004`, `STRAT-RULESET-005`, `STRAT-RULESET-010` |
| `InvalidDirectiveNamespace` | External rule violates `<verified_namespace>_` prefix or inductive plugin-private rooting rules. | `STRAT-RULESET-010` |
| `UnknownMetaDirective` | Unrecognized Field or Sub-Block directive inside a `ruleset` file within `MAX_RULE_FILE_DEPTH`. | `STRAT-RULESET-004` to `STRAT-RULESET-007` |
| `DuplicateMetaField` | Singleton meta-Field declared more than once in its enclosing block. | `STRAT-RULESET-004` to `STRAT-RULESET-006` |
| `MissingMetaField` | Required meta-Field (`version`, `directive`, `blocks`, `applies_to`, `parent`, `name`, `cardinality`, `type`, `min_args`, `max_args`, `values`) omitted. | `STRAT-RULESET-004` to `STRAT-RULESET-007`, `STRAT-RULESET-009` |
| `InvalidMetaArgument` | Wrong token form, arity, scalar value, empty `description`, or malformed lowercase target directive syntax in a meta-Field argument. | `STRAT-RULESET-004` to `STRAT-RULESET-009` |
| `DuplicateFieldRule` | Two sibling `field` blocks declare the same `name`. | `STRAT-RULESET-006` |
| `DuplicateWildcardField` | More than one `any_field` block declared inside the same rule. | `STRAT-RULESET-005`, `STRAT-RULESET-006` |
| `DuplicateBlockRef` | Duplicate `<directive>` in `allow_block` or `sub_block` references within the same rule. | `STRAT-RULESET-005` |
| `MissingArgRule` | `field` or `any_field` contains zero `arg` Sub-Blocks. | `STRAT-RULESET-006` |
| `InvalidArgSlot` | `arg` `<block_id>` is neither decimal `1..=64` (no leading zeros) nor `rest`. | `STRAT-RULESET-006` |
| `NonContiguousArgSlots` | Fixed `arg` slots do not form contiguous `1..=k`. | `STRAT-RULESET-006` |
| `InvalidRuleConstraint` | Illegal or contradictory rule/slot constraint within ceilings (for example `range` on `string`, `min > max`, `optional true` on `arg 1`, `default` violating `type`/`range`/`length`/`values`, `unknown_blocks` with `blocks closed`, `unknown_sub_blocks` with effective `sub_blocks closed`, or `*` mixed with explicit targets). | `STRAT-RULESET-004` to `STRAT-RULESET-006`, `STRAT-RULESET-009` |
| `DuplicateRulesetId` | Two active `ruleset` inputs declare the same `<entity_id>`. | `STRAT-RULESET-011` |
| `DuplicateEntityRule` | Two `entity_rule`s (intra-ruleset or cross-ruleset) declare the same `directive`. | `STRAT-RULESET-011` |
| `DuplicateBlockRule` | Two `block_rule`s (intra-ruleset or cross-ruleset) declare the same `directive` with overlapping `applies_to` targets. | `STRAT-RULESET-011` |
| `DuplicateSubBlockRule` | Two `sub_block_rule`s (intra-ruleset or cross-ruleset) declare the same `directive` and can match the same `(parent_owner_ns, parent_directive)` pair. | `STRAT-RULESET-010`, `STRAT-RULESET-011` |
| `ClosedParentExtensionForbidden` | `block_rule` or `sub_block_rule` explicitly targets a `blocks closed` Entity or `sub_blocks closed` parent that does not allow it. | `STRAT-RULESET-011` |
| `LimitExceeded` | Any compile-time `STRAT-RULESET-012` bound exceeded or rule ceiling attempts to relax `NOM-VAL-002` or `MAX_URL_BYTES`. | `STRAT-RULESET-004` to `STRAT-RULESET-006`, `STRAT-RULESET-009`, `STRAT-RULESET-012` |

### A.2 Layer 2 Validation Diagnostic Codes (`STRAT-RULESET-ERR-002`)

| Diagnostic Code | Default Severity | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- | :--- |
| `UnknownField` | `Warning` or `Error` | Field matches neither a named `field` nor `any_field` under `warn` or `reject` policy. | `STRAT-RULESET-014`, `STRAT-RULESET-015` |
| `MissingRequiredField` | `Error` | Field (or `any_field`) occurrence count is below `cardinality` minimum. | `STRAT-RULESET-014` |
| `TooManyFields` | `Error` | Field (or `any_field`) occurrence count exceeds `cardinality` maximum. | `STRAT-RULESET-014` |
| `DuplicateFieldKey` | `Error` | Repeated `<field_name>` matched by `any_field` with `unique_keys true`. | `STRAT-RULESET-006`, `STRAT-RULESET-014` |
| `TooFewArguments` | `Error` | Field has fewer arguments than required by its `arg` slots. | `STRAT-RULESET-006`, `STRAT-RULESET-014` |
| `TooManyArguments` | `Error` | Field has more arguments than permitted by its `arg` slots. | `STRAT-RULESET-006`, `STRAT-RULESET-014` |
| `InvalidTokenForm` | `Error` | Argument uses `QuotedString` where `BareWord` is required, or `BareWord` where `QuotedString` is required. | `STRAT-RULESET-008`, `STRAT-RULESET-014` |
| `InvalidFieldValue` | `Error` | Argument has correct token form but fails primitive parsing (`bool`, `int`, `float`, `ident`, `utc_timestamp`, `date`, `semver`, `entity_id`, `node_address`, `url`). | `STRAT-RULESET-008`, `STRAT-RULESET-014` |
| `ValueOutOfRange` | `Error` | Parsed `int` or `float` falls outside inclusive `range <min> <max>`. | `STRAT-RULESET-009`, `STRAT-RULESET-014` |
| `ValueLengthOutOfBounds` | `Error` | `string` scalar count or `ident`/`url` byte length falls outside `length <min> <max>`. | `STRAT-RULESET-009`, `STRAT-RULESET-014` |
| `InvalidEnumValue` | `Error` | `enum` bare word is not present in declared `values`. | `STRAT-RULESET-009`, `STRAT-RULESET-014` |
| `DisallowedBlock` | `Error` | Top-Level Block directive is not listed in `allow_block` on a `blocks closed` Entity. | `STRAT-RULESET-005`, `STRAT-RULESET-014` |
| `UnknownBlock` | `Warning` or `Error` | Top-Level Block has no matching active `block_rule` or `allow_block` entry under `warn` or `reject` policy on a `blocks open` Entity. | `STRAT-RULESET-005`, `STRAT-RULESET-014` |
| `MissingRequiredBlock` | `Error` | Top-Level Block directive count is below `allow_block` minimum. | `STRAT-RULESET-014` |
| `TooManyBlocks` | `Error` | Top-Level Block directive count exceeds `allow_block` maximum. | `STRAT-RULESET-014` |
| `DisallowedSubBlock` | `Error` | Nested Sub-Block directive is not listed in `sub_block` on a `sub_blocks closed` parent. | `STRAT-RULESET-005`, `STRAT-RULESET-014` |
| `UnknownSubBlock` | `Warning` or `Error` | Nested Sub-Block has no matching active `sub_block_rule` or `sub_block` entry under `warn` or `reject` policy on a `sub_blocks open` parent. | `STRAT-RULESET-005`, `STRAT-RULESET-014` |
| `MissingRequiredSubBlock` | `Error` | Nested Sub-Block directive count is below `sub_block` minimum. | `STRAT-RULESET-014` |
| `TooManySubBlocks` | `Error` | Nested Sub-Block directive count exceeds `sub_block` maximum. | `STRAT-RULESET-014` |
| `MaxBlocksExceeded` | `Error` | Total live blocks inside Entity exceed `entity_rule.max_blocks`. | `STRAT-RULESET-005`, `STRAT-RULESET-014` |
| `MaxStatementsExceeded` | `Error` | Direct statements inside Entity, Block, or Sub-Block exceed `max_stmts`. | `STRAT-RULESET-005`, `STRAT-RULESET-014` |

### A.3 Normative Rule ID Index (`STRAT-RULESET-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `STRAT-RULESET-001` | Normative Conventions, Base Dependency, and Rule Identifiers | [Section 1.2](#12-normative-conventions-base-dependency-and-rule-identifiers-strat-ruleset-001) |
| `STRAT-RULESET-002` | Conformance Roles | [Section 1.3](#13-conformance-roles-strat-ruleset-002) |
| `STRAT-RULESET-003` | Active-Plugin-Only Activation and Trust Origins | [Section 1.4](#14-active-plugin-only-activation-and-trust-origins-strat-ruleset-003) |
| `STRAT-RULESET-004` | Ruleset Framing and Direct Header Fields | [Section 2.1](#21-ruleset-framing-and-direct-header-fields-strat-ruleset-004) |
| `STRAT-RULESET-005` | Top-Level Rule Blocks: `entity_rule`, `block_rule`, `sub_block_rule` | [Section 2.2](#22-top-level-rule-blocks-entity_rule-block_rule-sub_block_rule-strat-ruleset-005) |
| `STRAT-RULESET-006` | Field and Argument Definitions: `field`, `any_field`, `arg` | [Section 2.3](#23-field-and-argument-definitions-field-any_field-arg-strat-ruleset-006) |
| `STRAT-RULESET-007` | Normative Meta-Schema Reference | [Section 2.4](#24-normative-meta-schema-reference-strat-ruleset-007) |
| `STRAT-RULESET-008` | Token-Form-Aware Primitive Type System | [Section 3.1](#31-token-form-aware-primitive-type-system-strat-ruleset-008) |
| `STRAT-RULESET-009` | Value Constraints and Effective Defaults | [Section 3.2](#32-value-constraints-and-effective-defaults-strat-ruleset-009) |
| `STRAT-RULESET-010` | Namespace Identifiers and `::` Prefix Enforcement | [Section 4.1](#41-namespace-identifiers-and--prefix-enforcement-strat-ruleset-010) |
| `STRAT-RULESET-011` | Deterministic Ruleset Compilation, Authoring Checks, and Conflict Rejection | [Section 4.2](#42-deterministic-ruleset-compilation-authoring-checks-and-conflict-rejection-strat-ruleset-011) |
| `STRAT-RULESET-012` | Meta-Resource Bounds | [Section 4.3](#43-meta-resource-bounds-strat-ruleset-012) |
| `STRAT-RULESET-013` | Validation Signature and Purity Invariants | [Section 5.1](#51-validation-signature-and-purity-invariants-strat-ruleset-013) |
| `STRAT-RULESET-014` | Deterministic Tree Evaluation Order | [Section 5.2](#52-deterministic-tree-evaluation-order-strat-ruleset-014) |
| `STRAT-RULESET-015` | Structured Diagnostics and Severity Rules | [Section 5.3](#53-structured-diagnostics-and-severity-rules-strat-ruleset-015) |
| `STRAT-RULESET-016` | Downstream Consumer Boundary and Graceful Degradation | [Section 6](#6-downstream-consumer-boundary-and-graceful-degradation-strat-ruleset-016) |
| `STRAT-RULESET-ERR-001` | Ruleset Compile Error Codes | [Appendix A.1](#a1-ruleset-compile-error-codes-strat-ruleset-err-001) |
| `STRAT-RULESET-ERR-002` | Layer 2 Validation Diagnostic Codes | [Appendix A.2](#a2-layer-2-validation-diagnostic-codes-strat-ruleset-err-002) |
| `STRAT-RULESET-TRACE-001` | Normative Rule ID Index | [Appendix A.3](#a3-normative-rule-id-index-strat-ruleset-trace-001) |

## Appendix B: Canonical Worked Examples *(Informative)*

All examples below use domain-neutral fictional directives and conform to canonical `NOM 1.0.0` formatting (`NOM-SER-002`).

### B.1 Core Ruleset With an Open Entity and Representative Block Patterns

This fictional Core ruleset defines an open container entity (`record`) and four Top-Level Block patterns exercising named fields, variadic arguments (`arg rest`), wildcard key-value fields (`any_field` with `unique_keys`), multi-argument repeatable fields, enums, ranges, lengths, dates, floats, URLs, and canonical addresses:

```text
NOM 1.0.0

ruleset 9kLmNpQrSt 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    description "Domain-neutral core ruleset demonstrating entity, field, and block patterns."

    entity_rule ent-record 2026-12-05T12:00:00Z {
        directive record
        description "Open container entity accepting registered top-level blocks."
        blocks open
        unknown_blocks preserve
        unknown_fields warn
        max_blocks 512
        field schema-ver {
            name version
            cardinality 0 1
            arg 1 {
                type semver
                default 1.0.0
            }
        }
        field category {
            name category
            cardinality 0 1
            arg 1 {
                type enum
                values primary archive
                default primary
            }
        }
        field source {
            name source
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
        field labels {
            name labels
            cardinality 0 1
            arg rest {
                type string
                min_args 1
                max_args 64
                length 1 64
            }
        }
    }

    block_rule blk-section 2026-12-05T12:00:00Z {
        directive section
        applies_to record
        unknown_fields preserve
        field rank {
            name rank
            cardinality 1 1
            arg 1 {
                type int
                range 1 6
                default 1
            }
        }
        field title {
            name title
            cardinality 1 1
            arg 1 {
                type string
            }
        }
        field active {
            name active
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
    }

    block_rule blk-attributes 2026-12-05T12:00:00Z {
        directive attributes
        applies_to record
        max_stmts 256
        any_field entry {
            cardinality 0 256
            unique_keys true
            arg 1 {
                type string
            }
        }
    }

    block_rule blk-entries 2026-12-05T12:00:00Z {
        directive entries
        applies_to record
        max_stmts 256
        unknown_fields preserve
        field item {
            name item
            cardinality 0 256
            arg 1 {
                type bool
                default false
            }
            arg 2 {
                type string
            }
        }
    }

    block_rule blk-reference 2026-12-05T12:00:00Z {
        directive reference
        applies_to record
        unknown_fields preserve
        field target {
            name target
            cardinality 1 1
            arg 1 {
                type node_address
            }
        }
        field link {
            name link
            cardinality 0 1
            arg 1 {
                type url
            }
        }
        field reviewed {
            name reviewed
            cardinality 0 1
            arg 1 {
                type date
            }
        }
        field weight {
            name weight
            cardinality 0 1
            arg 1 {
                type float
                range 0.0 1.0
                default 0.5
            }
        }
    }
}
```

### B.2 Valid Target `record` File Conforming to B.1

```text
NOM 1.0.0

record 8jKaCdOkD2 2026-12-05T12:05:00Z {
    version 1.0.0
    category primary
    source 7pQr9mK2Lx
    labels "alpha" "reference"

    attributes b-attr 2026-12-05T12:00:00Z {
        owner "Team A"
        region "eu-central"
    }

    section b-sec1 2026-12-05T12:01:00Z {
        rank 1
        title "Introduction"
        active true
    }

    entries b-list 2026-12-05T12:02:00Z {
        item true "Verify base framing"
        item false "Validate layer 2 constraints"
    }

    reference b-ref1 2026-12-05T12:03:00Z {
        target 7pQr9mK2Lx:b-sec1
        link "https://example.com/spec"
        reviewed 2026-12-05
        weight 0.75
    }
}
```

### B.3 External Plugin Ruleset Extending `record` With Plugin-Private Sub-Blocks

A fictional active External plugin (`verified_namespace = "acme"`) extends Core's open `record` entity with a `::`-qualified Top-Level Block `acme::card` and inductively rooted, self-recursive plugin-private `detail` Sub-Blocks:

```text
NOM 1.0.0

ruleset 3tTmPqR8Wz 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme
    description "Fictional external plugin ruleset extending record with nested sub-blocks."

    block_rule blk-card 2026-12-05T12:00:00Z {
        directive acme::card
        applies_to record
        sub_blocks closed
        sub_block detail 0 64
        unknown_fields preserve
        field state {
            name state
            cardinality 1 1
            arg 1 {
                type enum
                values open active closed
                default open
            }
        }
        field deadline {
            name deadline
            cardinality 0 1
            arg 1 {
                type date
            }
        }
        field related {
            name related
            cardinality 0 32
            arg 1 {
                type node_address
            }
        }
    }

    sub_block_rule sub-detail 2026-12-05T12:00:00Z {
        directive detail
        parent acme::card detail
        sub_blocks closed
        sub_block detail 0 32
        field complete {
            name complete
            cardinality 1 1
            arg 1 {
                type bool
                default false
            }
        }
        field label {
            name label
            cardinality 1 1
            arg 1 {
                type string
                length 1 256
            }
        }
    }
}
```

## Appendix C: Backward Compatibility and Migration Notes *(Informative)*

- `NOM Base 1.0.0` (`NOM-LEX-003`, `NOM-GRAM-002`) directly supports optional single-`::` qualification on `<directive_name>` so qualified directives parse and round-trip losslessly under `NOM 1.0.0`.
- `ruleset_spec 0.5.0` wire headers remain unchanged.
- Existing External and Optional Core rulesets using legacy `<plugin_id>_<noun>` directives (such as `app-images_image`, `task-tracker_task`, `mock-external_config`) fail compilation with `InvalidDirectiveNamespace` until updated to `<plugin_id>::<noun>` (`app-images::image`, `task-tracker::task`, `mock-external::config`).
- Vault `.nom` files authored with older `<plugin_id>_<noun>` directives remain Layer-1-valid (`NOM-EXT-001`) and render as unrecognized read-only blocks in Display mode until updated in Raw `.nom` mode.
