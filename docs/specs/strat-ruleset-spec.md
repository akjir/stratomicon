# Stratomicon Ruleset Meta-Specification

**Version:** 0.14.0
**Status:** Active (Layer 2 Meta-Specification on top of [NOM Base 1.0.0](nom-base-spec.md); wire header `ruleset_spec 0.5.0`)
**Base Format Dependency:** `NOM 1.0.0` ([NOM Base](nom-base-spec.md))
**Meta-Entity Directive:** `ruleset`

Defines the declarative, domain-neutral **Stratomicon Ruleset (`STRAT-RULESET`)** Layer 2 meta-schema and pure read-only validation contract over [NOM Base 1.0.0](nom-base-spec.md).

## Quick Reference

| Aspect | Value |
| :--- | :--- |
| Wire header | `ruleset_spec 0.5.0` (root entity directive `ruleset`) |
| Rule ID range | `STRAT-RULESET-001`..`STRAT-RULESET-016`, `STRAT-RULESET-ERR-001`, `STRAT-RULESET-ERR-002`, `STRAT-RULESET-TRACE-001` |
| Primary crate | `crates/stratomicon-ruleset/` (Rank 1 pure library; depends on `stratomicon-library` only) |
| Primitive types | 13 regex-free `O(L)` types (`bool`, `int`, `float`, `string`, `ident`, `enum`, `utc_timestamp`, `date`, `semver`, `entity_id`, `node_address`, `url`, `any_scalar`) |
| Core entry points | `compile(...) -> CompiledRegistry`, `check_ruleset(...)`, `validate(file_node, registry) -> ValidationReport` |
| Live examples | [`document.nom`](../../plugins/core/app-docs/rulesets/document.nom), [`media.nom`](../../plugins/core/app-media/rulesets/media.nom), [`table.nom`](../../plugins/core/app-table/rulesets/table.nom) |
| Companion docs | [NOM Base](nom-base-spec.md), [STRAT-PLUGIN](strat-plugin-spec.md), [STRAT-DOC](strat-document-spec.md), [STRAT-CONFIG](strat-config-spec.md) |

## 1. Scope, Conformance, and Activation Model

Conforming engines compile active `ruleset` entities into immutable validation tables and validate Layer-1-valid `.nom` files without runtime codegen or bytecode.

Domain schemas, plugin packaging ([STRAT-PLUGIN](strat-plugin-spec.md)), inline markup, indexing, `NOM-SYNC-017` merge handlers, exporters, and UI rendering live outside this spec.

### 1.1 Design Principles

1. **Strict Domain Neutrality:** Defines zero concrete domain entities or blocks.
2. **Pure Declarative Validation:** Declares structure, cardinalities, token-form-aware types, bounds, and unknown-member policies with zero executable code, regexes, UI layout, indexing, or sync merge logic.
3. **Table-Driven `O(N)` Evaluation:** Compiles into immutable, thread-safe read-only validation tables.
4. **Active-Plugin-Only Activation:** Only rulesets from active, verified plugins enter `CompiledRegistry`; disabled plugins and vault `.nom` files never activate rules.
5. **Flat Rules, Full Target Depth:** `entity_rule`, `block_rule`, and `sub_block_rule` sit flat at `depth == 2`, capping `ruleset` files at `depth <= 4` while validating target files across `depth 0..=8` (including self-recursive sub-blocks).
6. **Non-Blocking Layer 2 & Zero Shadowing:** Diagnostics never fail Layer 1 decoding, block `NOM Sync`, or mutate storage. Core owns unprefixed directives; External (and Optional Core parity) rulesets prefix non-local directives with `<namespace>::`; overlaps fail deterministically at compile time.

### 1.2 Normative Conventions, Base Dependency, and Rule Identifiers (`STRAT-RULESET-001`)

Normative keywords (`MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, `OPTIONAL`) follow `NOM-META-001` in [NOM Base Section 1.2](nom-base-spec.md#12-normative-conventions-and-rule-identifiers-nom-meta-001). Sections marked `*(Informative)*` do not override normative rules.

Normative `NOM 1.0.0` ([NOM Base](nom-base-spec.md)) dependencies:

- Processing stages & read-only neutrality (`NOM-MODEL-001`), decoded model & token-form preservation (`NOM-MODEL-002`, `NOM-MODEL-003`).
- Directive names, IDs, addressing (`NOM-LEX-003`, `NOM-ID-001`, `NOM-ADDR-001`), UTC timestamps & scalar length (`NOM-TYPE-001`).
- Validation coordinates, base bounds, and extension constraints (`NOM-VAL-001`, `NOM-VAL-002`, `NOM-EXT-001`).

Locked Rule IDs (`STRAT-RULESET-*`) are indexed in [Appendix A.3](#a3-normative-rule-id-index-strat-ruleset-trace-001) and MUST NOT be altered or reassigned when sections move.

### 1.3 Conformance Roles (`STRAT-RULESET-002`)

Fulfills the `NOM-CONF-001` **Entity-Spec Validator** role:

| Role | Responsibility | Required Sections |
| :--- | :--- | :--- |
| **Ruleset Compiler** | Validate active `ruleset` `FileNode`s (`compile` and isolated `check_ruleset`), enforce origin/namespace isolation, bounds, and conflict rejection, and produce immutable `CompiledRegistry`. | `NOM Base` Base Reader; 1.2..1.4, 2, 3, 4; Appendix A.1 |
| **Schema Validator** | Evaluate any Layer-1-valid `FileNode` against `CompiledRegistry` in a pure read-only pass, emitting deterministic `ValidationReport` (`Appendix A.2`) with graceful degradation. | `NOM Base` Base Reader; 1.2, 1.3, 2.2, 2.3, 3, 4.1 (private scope), 4.3 (`MAX_URL_BYTES`, `MAX_DIAGNOSTICS_PER_FILE`), 5, 6; Appendix A.2 |
| **Schema Introspector *(Optional)*** | Expose read-only compiled entity, block, sub-block, field, arg, constraint, and default descriptors to downstream consumers. | **Ruleset Compiler**; 6 |

### 1.4 Active-Plugin-Only Activation and Trust Origins (`STRAT-RULESET-003`)

1. **Permitted Origins:** The compiler accepts host-verified `(origin, verified_namespace, file_node)` tuples with two origins:
   - **`Core`:** Verified mandatory first-party Core plugin with `verified_namespace = "core"`.
   - **`External`:** Verified External (or Optional Core external-parity) plugin with `verified_namespace = <plugin_id>`.
2. **Inactive Plugin Exclusion:** Plugin packaging/delivery belongs to [STRAT-PLUGIN](strat-plugin-spec.md). Hosts MUST exclude inactive, disabled, or unapproved plugins from `compile(...)` and recompile whenever active plugin membership changes.
3. **Vault File Non-Activation:** Vault `.nom` files MUST NOT enter `CompiledRegistry`, even with root directive `ruleset`. Hosts MAY call `check_ruleset(...)` (`STRAT-RULESET-011`) for authoring diagnostics.
4. **Storage Independence:** The compiler operates strictly on in-memory tuples with zero filesystem, archive, or network access.

## 2. Ruleset Entity Format (`ruleset`)

### 2.1 Ruleset Framing and Direct Header Fields (`STRAT-RULESET-004`)

1. **Root Directive & Header Attributes:**
   - `file_node.entity.directive` MUST equal `"ruleset"` (else immediate `InvalidRulesetEntity` without scanning body).
   - `ruleset` entities and Top-Level Rule Blocks MUST NOT declare `NOM Base` header attributes (`InvalidMetaArgument`); during domain `validate`, target attributes pass through silently.
2. **Optional `deleted` Tombstones:** Compiler MUST accept and ignore non-empty `file_node.deleted`.
3. **Direct Entity Fields (`depth == 1`, preceding Top-Level Blocks):** Unknown direct fields fail with `UnknownMetaDirective`; duplicates fail with `DuplicateMetaField`:

| Field Name | Cardinality | Arg Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `ruleset_spec` | `1..=1` | 1 `BareWord` | MUST equal `"0.5.0"`. Missing, wrong arity/form, or other value -> `UnsupportedRulesetSpec`. |
| `version` | `1..=1` | 1 `BareWord` | Strict SemVer 2.0.0 (`STRAT-RULESET-008`). Missing -> `MissingMetaField`; bad form/arity/syntax -> `InvalidMetaArgument`. |
| `namespace` | `1..=1` | 1 `BareWord` | Valid `<namespace>` (`STRAT-RULESET-010`). Missing, bad form/arity/syntax, invalid `verified_namespace`, origin mismatch, or `namespace != verified_namespace` -> `NamespaceMismatch`. |
| `description` | `0..=1` | 1 `QuotedString` | `1..=512` Unicode scalars (`InvalidMetaArgument` on bad arity/form/empty `""`; `LimitExceeded` if `> 512`). |

4. **Reserved Directives:** No rule may declare `directive` equal to `"NOM"`, `"deleted"`, or `"ruleset"` (`ReservedDirective`). For 1-`BareWord` `directive`, check this BEFORE lowercase syntax (`STRAT-RULESET-005`) and prefix (`STRAT-RULESET-010`) so `"NOM"` deterministically returns `ReservedDirective`.
5. **Meta-Field Error Partition (Sections 2.1..2.3, 3.2):**
   - Missing required meta-Field (except `ruleset_spec` -> `UnsupportedRulesetSpec`, `namespace` -> `NamespaceMismatch`) -> `MissingMetaField`.
   - Wrong arity, wrong Layer 1 token form, unparseable scalar, empty `description` `""`, or malformed lowercase target directive (excluding `"NOM"`) -> `InvalidMetaArgument` (except single-arg `default` violating slot type/constraints -> `InvalidRuleConstraint`).
   - Exceeding compile-time `STRAT-RULESET-012` bounds or relaxing `NOM-VAL-002` / `MAX_URL_BYTES` -> `LimitExceeded`.
   - Contradictory or disallowed rule/slot constraint within ceilings -> `InvalidRuleConstraint`.

### 2.2 Top-Level Rule Blocks: `entity_rule`, `block_rule`, `sub_block_rule` (`STRAT-RULESET-005`)

Every Top-Level Block (`depth == 2`) inside `ruleset` MUST use `entity_rule`, `block_rule`, or `sub_block_rule` (else `UnknownMetaDirective`). Its `<block_id>` serves strictly as `rule_id` for sync/diagnostics, independent of `directive <name>` so same-named entity/block/sub-block rules never collide (`NOM-ID-002`).

Every target directive reference (`directive`, `allow_block`, `sub_block`, `applies_to`, `parent`) accepts lowercase `<directive_name>`: `<lower-seg>` or `<lower-seg>::<lower-seg>` (`1..=64` ASCII bytes, `<lower-seg>` = `[a-z][a-z0-9_-]*`; rejects `:`, leading/trailing `::`, `:::`).

#### Common Direct Fields (`depth == 2`)

| Field | Card. | Arg Form | Normative Rule |
| :--- | :--- | :--- | :--- |
| `directive` | `1..=1` | 1 `BareWord` | Checked in order: reserved (`ReservedDirective`) -> lowercase syntax (`InvalidMetaArgument`) -> namespace ownership (`STRAT-RULESET-010`, `InvalidDirectiveNamespace`). |
| `description` | `0..=1` | 1 `QuotedString` | `1..=512` scalars (`InvalidMetaArgument` if empty/wrong; `LimitExceeded` if `> 512`). |
| `unknown_fields` | `0..=1` | 1 `BareWord` | `preserve` \| `warn` \| `reject` (default `preserve`) for unmatched direct fields. |
| `max_stmts` | `0..=1` | 1 `BareWord` `int` | `1..=2_048` (`LimitExceeded` if `> 2_048`; `InvalidRuleConstraint` if `< 1`). |

#### Rule-Specific Direct Fields (`depth == 2`)

| Rule Block | Field | Card. | Arg Form | Normative Rule |
| :--- | :--- | :--- | :--- | :--- |
| `entity_rule` | `blocks` | `1..=1` | 1 `BareWord` | `open` (accepts active matching `block_rule` + `allow_block`) or `closed` (ONLY `allow_block` directives). |
| `entity_rule` | `allow_block` | `0..=64` | 3 `BareWord`s (`<dir> <min> <max>`) | Allowed Top-Level Block + count (`0 <= min <= max`, `1 <= max <= 2_048`; `LimitExceeded` if `> 2_048` or `> 64` entries; `InvalidRuleConstraint` if `min < 0`/`max < 1`/`min > max`; `DuplicateBlockRef` on duplicate `<dir>`). |
| `entity_rule` | `unknown_blocks` | `0..=1` | 1 `BareWord` | `preserve` \| `warn` \| `reject` (default `preserve`). Allowed ONLY with `blocks open` (`InvalidRuleConstraint` on `blocks closed`). |
| `entity_rule` | `max_blocks` | `0..=1` | 1 `BareWord` `int` | `1..=4_096` total live Top-Level + Nested Sub-Blocks (`LimitExceeded` if `> 4_096`; `InvalidRuleConstraint` if `< 1`). |
| `block_rule` | `applies_to` | `1..=1` | `1..=64` unique `BareWord`s | `*` (any `blocks open` entity) or lowercase `<directive_name>`s. Mixing `*` with names or duplicates -> `InvalidRuleConstraint`. |
| `sub_block_rule` | `parent` | `1..=1` | `1..=64` unique `BareWord`s | `*` or enclosing Block/Sub-Block `<directive_name>`s (may include own `directive` for self-recursion bounded by `MAX_NESTING_DEPTH = 8`). Mixing `*`/duplicates -> `InvalidRuleConstraint`. |
| `block_rule` & `sub_block_rule` | `sub_blocks` | `0..=1` | 1 `BareWord` | `open` \| `closed` (default `closed`). Same semantics as `entity_rule.blocks`. |
| `block_rule` & `sub_block_rule` | `sub_block` | `0..=64` | 3 `BareWord`s (`<dir> <min> <max>`) | Direct child Sub-Block + count (`0 <= min <= max`, `1 <= max <= 2_048`; `DuplicateBlockRef` on duplicate `<dir>`). |
| `block_rule` & `sub_block_rule` | `unknown_sub_blocks` | `0..=1` | 1 `BareWord` | `preserve` \| `warn` \| `reject` (default `preserve`). Allowed ONLY when `sub_blocks open` (`InvalidRuleConstraint` when effective `sub_blocks` is `closed`). |
| `block_rule` & `sub_block_rule` | `embed_blocks` | `0..=1` | 1 `BareWord` (`bool`) | `true` \| `false` (default `false`). When `true`, direct child blocks that do not match an active `sub_block_rule` resolve against active Top-Level `block_rule`s for the enclosing Entity (bounded to embed depth `1`, forbidding self-embedding). Allowed ONLY when `sub_blocks open` (`InvalidRuleConstraint` when effective `sub_blocks` is `closed`). |

Child Sub-Blocks (`depth == 3`): ONLY `field` (`0..=128`) and `any_field` (`0..=1`; second fails with `DuplicateWildcardField`); other directives fail with `UnknownMetaDirective`.

### 2.3 Field and Argument Definitions: `field`, `any_field`, `arg` (`STRAT-RULESET-006`)

#### Named `field` and Wildcard `any_field` (`depth == 3`)

- **`field <id>`:** Requires `name <field_name>` (1 `BareWord`, valid `NOM-LEX-003`; duplicate sibling `name` -> `DuplicateFieldRule`) and `cardinality <min> <max>` (2 `BareWord` `int`s, `0 <= min <= max`, `1 <= max <= 2_048`; `LimitExceeded` if `> 2_048`, `InvalidRuleConstraint` otherwise); optional `description`.
- **`any_field <id>`:** Matches statements not matching a sibling named `field`. Requires `cardinality <min> <max>` (same bounds); optional `unique_keys <bool>` (default `false`; duplicate matched keys -> `DuplicateFieldKey`) and `description`.
- Both MUST contain `>= 1` `arg` Sub-Block (`depth == 4`; zero -> `MissingArgRule`; non-`arg` -> `UnknownMetaDirective`). Nested Sub-Blocks inside `arg` open `depth == 5 > MAX_RULE_FILE_DEPTH` -> `LimitExceeded`.

#### Argument Slot Rule (`arg <slot_id>`, `depth == 4`)

- **Slot `<block_id>`:** Either fixed decimal `1..=64` (no leading zeros; MUST form contiguous `1..=k` with zero gaps -> `NonContiguousArgSlots`) or variadic `rest` (matches trailing args from `k + 1`). Any other ID -> `InvalidArgSlot`.
- **Required `arg rest` fields:** MUST declare `min_args` and `max_args` (`MissingMetaField`). `max_args > 64` or `k + max_args > 64` -> `LimitExceeded`.
- **Slot Compatibility (`InvalidRuleConstraint` on violation):**
  - `NOM-GRAM-001` requires `>= 1` arg per statement: fixed `arg 1` MUST NOT set `optional true`; if `k == 0`, `arg rest` MUST set `min_args >= 1`.
  - Without `arg rest`: if fixed `arg i` sets `optional true`, every fixed `arg j > i` MUST also set `optional true`.
  - With `arg rest`: every fixed `arg 1..=k` MUST have `optional false`; `arg rest` MUST satisfy `0 <= min_args <= max_args`, `max_args >= 1`, and MUST NOT declare `optional` or `default`.
- **Direct Fields Inside `arg`:**
  - Required: `type` (`BareWord`, 13 primitives in `STRAT-RULESET-008`), plus `values <v1>...` (`1..=64` unique `BareWord`s, `enum` only) and `min_args`/`max_args` (`int`, `rest` only).
  - Optional: `optional` (`bool`, fixed `2..=64`), `range <min> <max>` (`int`/`float`), `length <min> <max>` (`string`/`ident`/`url`), `default <val>` (fixed slots), `description` (`1..=512` scalars).

### 2.4 Normative Meta-Schema Reference (`STRAT-RULESET-007`)

Legal containment tree of `STRAT-RULESET 0.5.0` (strict max `depth == 4`):

| `depth` | Node Directive | Required Fields | Optional Fields | Allowed Child Sub-Blocks |
| :--- | :--- | :--- | :--- | :--- |
| `1` | `ruleset` *(Entity)* | `ruleset_spec`, `version`, `namespace` | `description` | `entity_rule`, `block_rule`, `sub_block_rule` *(Top-Level)* |
| `2` | `entity_rule` | `directive`, `blocks` | `description`, `allow_block` *(rep.)*, `unknown_blocks` *(if `open`)*, `unknown_fields`, `max_blocks`, `max_stmts` | `field`, `any_field` (`0..=1`) |
| `2` | `block_rule` | `directive`, `applies_to` | `description`, `sub_blocks`, `sub_block` *(rep.)*, `unknown_sub_blocks` *(if `open`)*, `embed_blocks` *(if `open`)*, `unknown_fields`, `max_stmts` | `field`, `any_field` (`0..=1`) |
| `2` | `sub_block_rule` | `directive`, `parent` | `description`, `sub_blocks`, `sub_block` *(rep.)*, `unknown_sub_blocks` *(if `open`)*, `embed_blocks` *(if `open`)*, `unknown_fields`, `max_stmts` | `field`, `any_field` (`0..=1`) |
| `3` | `field` | `name`, `cardinality` | `description` | `arg` (`1..=64`) |
| `3` | `any_field` | `cardinality` | `unique_keys`, `description` | `arg` (`1..=64`) |
| `4` | `arg` | `type` (`+ values` if `enum`; `+ min_args, max_args` if `rest`) | `optional`, `range`, `length`, `default`, `description` | None |

## 3. Primitive Value Types and Constraints

### 3.1 Token-Form-Aware Primitive Type System (`STRAT-RULESET-008`)

Each primitive pins its Layer 1 token form (`NOM-MODEL-003`) and validates in single-pass `O(L)` without regexes. Wrong token form emits `InvalidTokenForm`; right form failing value parsing emits `InvalidFieldValue`.

| Primitive | Token Form | Exact Lexical and Semantic Rule (`O(L)`) |
| :--- | :--- | :--- |
| `bool` | `BareWord` | Exact lowercase ASCII `true` or `false`. |
| `int` | `BareWord` | Signed 64-bit decimal (`i64::MIN..=i64::MAX`) matching `0` or `[-]?[1-9][0-9]*`. Rejects `+`, leading zeros (`01`, `-0`), `_`, non-decimal. |
| `float` | `BareWord` | Finite IEEE-754 `f64` matching `[-]? (0 \| [1-9][0-9]*) ('.' [0-9]+)? ([eE] [+-]? [0-9]+)?`. Rejects `NaN`, `inf`, `-inf`, `+1.0`, `.5`, `1.`, `01.5`. |
| `string` | `QuotedString` | Any decoded Layer-1-valid UTF-8 string (including `""`). |
| `ident` | `BareWord` | `<directive_name>` matching `[a-zA-Z_][a-zA-Z0-9_-]{0,63}` (`NOM-LEX-003`). |
| `enum` | `BareWord` | Exact case-sensitive ASCII match in declared `values`. |
| `utc_timestamp` | `BareWord` | Exact 20-byte proleptic Gregorian `YYYY-MM-DDTHH:MM:SSZ` (`0001-01-01T00:00:00Z..=9999-12-31T23:59:59Z`, `NOM-TYPE-001`). |
| `date` | `BareWord` | Exact 10-byte proleptic Gregorian `YYYY-MM-DD` (`0001-01-01..=9999-12-31`, valid leap-year days). |
| `semver` | `BareWord` | Strict SemVer 2.0.0 (`1..=128` ASCII B): `MAJOR.MINOR.PATCH` (`u64`, no leading zeros), optional `-prerelease` (dot-separated `[0-9A-Za-z-]+`, numeric IDs without leading zeros), optional `+build` (`[0-9A-Za-z-]+`). |
| `entity_id` | `BareWord` | Exact 10-char Base62 `[0-9A-Za-z]{10}` (`NOM-ID-001`). |
| `node_address` | `BareWord` | Canonical `<entity_id>[:<block_id>]*` (`0..=7` safe-ASCII `1..=64` B segments, `NOM-ADDR-001`). |
| `url` | `QuotedString` | Decoded UTF-8 URL (`<= MAX_URL_BYTES = 2_048` B) starting with lowercase `http://` or `https://`; authority forbids `@` (userinfo), requires non-empty host (bracketed `[...]` or unbracketed without `:`, `[`, `]`) + optional `:<port>` (`1..=65535`, no leading zeros, no bare `:`); forbids `0x00..=0x20`, `0x7F`, `\`. |
| `any_scalar` | `BareWord` or `QuotedString` | Any Layer-1-valid scalar token (never emits `InvalidTokenForm` or `InvalidFieldValue`). |

### 3.2 Value Constraints and Effective Defaults (`STRAT-RULESET-009`)

Compiler constraint error partition after verifying `type`:

- Missing `values` on `enum` -> `MissingMetaField`; bad arity/form/scalar on applicable constraint -> `InvalidMetaArgument`.
- `values > 64` or `length` `max` above table ceiling (`65_534`/`64`/`2_048`) -> `LimitExceeded`.
- Forbidden constraint for `type` or `arg rest`, `min > max`, `min` below lower bound, duplicate `values`, or invalid `default` -> `InvalidRuleConstraint`.

| Primitive | `range <min> <max>` | `length <min> <max>` | `values <v1> ...` | `default <val>` |
| :--- | :--- | :--- | :--- | :--- |
| `bool` | Forbidden | Forbidden | Forbidden | Optional (valid `bool`) |
| `int` | Optional (`i64`, `min <= max`) | Forbidden | Forbidden | Optional (`int` in `range`) |
| `float` | Optional (finite `f64`, `min <= max`) | Forbidden | Forbidden | Optional (finite `f64` in `range`) |
| `string` | Forbidden | Optional (scalars, `0 <= min <= max <= 65_534`) | Forbidden | Optional (`QuotedString` in `length`) |
| `ident` | Forbidden | Optional (ASCII B, `1 <= min <= max <= 64`) | Forbidden | Optional (`BareWord` `ident` in `length`) |
| `enum` | Forbidden | Forbidden | **Required** (`1..=64` unique `BareWord`s) | Optional (`BareWord` in `values`) |
| `utc_timestamp` | Forbidden | Forbidden | Forbidden | Optional (valid `utc_timestamp`) |
| `date` | Forbidden | Forbidden | Forbidden | Optional (valid `date`) |
| `semver` | Forbidden | Forbidden | Forbidden | Optional (valid `semver`) |
| `entity_id` | Forbidden | Forbidden | Forbidden | Forbidden |
| `node_address` | Forbidden | Forbidden | Forbidden | Forbidden |
| `url` | Forbidden | Optional (UTF-8 B, `1 <= min <= max <= 2_048`) | Forbidden | Optional (valid `url` in `length`) |
| `any_scalar` | Forbidden | Forbidden | Forbidden | Forbidden |

- **`range`:** Inclusive (`i64` exact / IEEE-754 `f64`) -> `ValueOutOfRange`.
- **`length`:** `string` counts Unicode scalars without normalization (`NOM-TYPE-001`); `ident`/`url` count UTF-8 bytes -> `ValueLengthOutOfBounds`.
- **`values`:** Case-sensitive ASCII membership -> `InvalidEnumValue`.
- **`default` Read-Only Semantics:** Validated at compile time; validator MUST NOT inject defaults into `FileNode` (`NOM-MODEL-001`). Downstream introspectors MAY use `default` as effective values for omitted optional fields/args or authoring scaffolds.

## 4. Namespacing, Compilation, and Resource Bounds

### 4.1 Namespace Identifiers and `::` Prefix Enforcement (`STRAT-RULESET-010`)

1. **Namespace Syntax (`<namespace>`):** `[a-z][a-z0-9-]{0,31}` (`1..=32` lowercase ASCII bytes; `-` allowed; `_` and `:` forbidden). Applies to both declared `namespace` and host `verified_namespace` (`NamespaceMismatch`). `"core"` binds exclusively to `Origin::Core` (`Core` iff `"core"`, else `NamespaceMismatch`).
2. **Core Qualification (`origin == Core`):** Rule `directive` MUST NOT be reserved (`ReservedDirective`) and MUST be unprefixed (`[a-z][a-z0-9_-]{0,63}`, zero `::`; `::` fails with `InvalidDirectiveNamespace`).
3. **External Qualification (`origin == External`, including Optional Core `required false`):**
   - **Validly prefixed directive:** `<verified_namespace>::[a-z][a-z0-9_-]*` (`<= 64` B total, for example `app-media::image`; rejects `acme_card`, `acme::`, `acme::0`, `acme::a::b`, `core::card`).
   - Every `entity_rule` and `block_rule` `directive` MUST be validly prefixed (`InvalidDirectiveNamespace`).
   - An External `sub_block_rule` MAY omit the prefix (**plugin-private**) iff it contains zero `::` (`[a-z][a-z0-9_-]{0,63}`) AND within the same `verified_namespace`:
     1. `parent` does NOT contain `*`;
     2. Every `p` in `parent` is either validly prefixed for `verified_namespace` OR a `sub_block_rule` in the same `verified_namespace` (allowing self-recursion);
     3. A directed path of `parent` edges within `verified_namespace` reaches at least one validly prefixed directive for `verified_namespace` (rejecting unrooted cycles).
   - Foreign `<other>::<local>` on External `sub_block_rule` fails Stage 5 with `InvalidDirectiveNamespace`.
   - **Plugin-Private Binding Scope:** Unprefixed plugin-private `sub_block_rule`s attach strictly to parent rules owned by the same `verified_namespace` (`parent_owner_ns == verified_namespace`), preventing local-name collisions across plugins. Core and validly prefixed External `sub_block_rule`s attach to any matching parent regardless of owner.

### 4.2 Deterministic Ruleset Compilation, Authoring Checks, and Conflict Rejection (`STRAT-RULESET-011`)

```text
compile(inputs: List<(Origin, VerifiedNamespace, FileNode)>) -> Ok(CompiledRegistry) | Err(CompileError)
check_ruleset(file_node: FileNode, expected: Option<(Origin, VerifiedNamespace)>) -> Ok(()) | Err(List<CompileError>)
```

- **`CompileError`:** `(ruleset_entity_id?, rule_block_id?, line, column, code, message)` using exact [Appendix A.1](#a1-ruleset-compile-error-codes-strat-ruleset-err-001) codes and 1-based UTF-8 byte coordinates (`(1, 1)` for registry errors, `DuplicateRulesetId`, or spanless models).
- **`check_ruleset(...)`:**
  - Validates one `ruleset` in traversal order against `STRAT-RULESET-004`..`010`, `012`, plus intra-file plugin-private rooting, conflicts, and closed-parent checks without global activation.
  - Non-`ruleset` returns one `InvalidRulesetEntity`. When `expected` is `None`, infers `Core` iff `namespace == "core"` else `External`. Stops before error `257` (`MAX_DIAGNOSTICS_PER_FILE`).

**Deterministic `compile(...)` Pipeline (6 Stages):**

| Stage | Action & Invariant |
| :--- | :--- |
| 1. Count cap | Enforce `len(inputs) <= MAX_ACTIVE_RULESETS` (`256`) before allocating (`LimitExceeded`, `None`, `(1, 1)`). |
| 2. Canonical sort | Sort inputs by `(origin_rank(Core=0, External=1), verified_namespace, entity.id)` (unsigned ASCII) before validation so any permutation yields identical output. |
| 3. ID uniqueness | Reject duplicate `file_node.entity.id` across sorted inputs (`DuplicateRulesetId`, `(entity_id, None, 1, 1)`). |
| 4. Per-file checks | Validate each sorted ruleset (`STRAT-RULESET-004`..`009`, `012`, `<namespace>`, `entity_rule`/`block_rule` prefixes), failing on earliest traversal error (short-circuiting on `InvalidRulesetEntity`). |
| 5. Sub-block rooting | Verify External `sub_block_rule` prefixes and inductive plugin-private rooting across all active inputs per `verified_namespace`. |
| 6. Conflicts & closed parents | Enforce zero shadowing and closed-parent protection in sorted declaration order (rules below). Atomic failure: withhold partial registry on any error. |

- **Zero Silent Directive Shadowing (Intra- and Cross-Ruleset):**
  - Duplicate `entity_rule` `directive` -> `DuplicateEntityRule`.
  - Duplicate `block_rule` `directive` with overlapping `applies_to` (`*` overlaps `*` and any explicit directive) -> `DuplicateBlockRule`.
  - Duplicate `sub_block_rule` `directive` able to match the same `(parent_owner_ns, parent_directive)` (`*` overlaps any parent within owner scope) -> `DuplicateSubBlockRule`.
- **Closed-Parent Protection:** Explicit `applies_to` targeting a `blocks closed` `entity_rule` without an `allow_block` entry, or explicit `parent` targeting a `sub_blocks closed` parent (in owner scope) without a `sub_block` entry -> `ClosedParentExtensionForbidden`. Universal `*` targets simply do not attach to closed parents.
- **Dormant Optional Targets:** Referencing an unloaded optional target compiles cleanly and remains dormant until that target activates.

### 4.3 Meta-Resource Bounds (`STRAT-RULESET-012`)

Enforce before allocating element `N + 1`; no ruleset may relax `NOM-VAL-002` ceilings:

| Bound Name | Limit | Scope & Counting Rule | Violation |
| :--- | :--- | :--- | :--- |
| `MAX_ACTIVE_RULESETS` | `256` | Active `ruleset` inputs in one `CompiledRegistry`. | Compile: `LimitExceeded` |
| `MAX_RULES_PER_RULESET` | `128` | Total Top-Level Rule Blocks per `ruleset`. | Compile: `LimitExceeded` |
| `MAX_FIELDS_PER_RULE` | `128` | Named `field` Sub-Blocks per rule. | Compile: `LimitExceeded` |
| `MAX_SUB_BLOCK_REFS_PER_RULE` | `64` | `allow_block` or `sub_block` entries per rule. | Compile: `LimitExceeded` |
| `MAX_ENUM_VALUES` | `64` | Values in one `enum` `values` directive. | Compile: `LimitExceeded` |
| `MAX_RULE_FILE_DEPTH` | `4` | Max open-brace depth in a `ruleset` (`0` File..`4` `arg`). | Compile: `LimitExceeded` |
| `MAX_DESCRIPTION_SCALARS` | `512` | Max Unicode scalars in any ruleset `description`. | Compile: `LimitExceeded` |
| `MAX_URL_BYTES` | `2_048` | Max decoded UTF-8 bytes of a `url` value. | Compile: `LimitExceeded` (`length > 2_048`) / `InvalidRuleConstraint` (`default`); Validate: `InvalidFieldValue` |
| `MAX_DIAGNOSTICS_PER_FILE` | `256` | Max entries in one `ValidationReport` or `check_ruleset` list. | Stop before element `257` (`truncated = true` in `validate`; never `LimitExceeded`) |

## 5. Pure Validation Pipeline and Diagnostic Contract

### 5.1 Validation Signature and Purity Invariants (`STRAT-RULESET-013`)

```text
validate(file_node: FileNode, registry: CompiledRegistry) -> ValidationReport
```

1. **Read-Only Purity:** Zero disk, network, or clock access; zero mutations to `file_node` or `registry`; zero default injection.
2. **Thread-Safe Reentrancy:** Immutable `CompiledRegistry` supports concurrent parallel file validation.
3. **Layer 1 Decoupling:** Layer 2 diagnostics never fail `NOM Base` decoding, canonical serialization, addressing, or `NOM Sync`.
4. **Determinism:** Equal `(file_node, registry)` always produce identical `ValidationReport` diagnostics in identical order.

### 5.2 Deterministic Tree Evaluation Order (`STRAT-RULESET-014`)

Evaluate in strict input traversal order. If a 257th diagnostic would emit at `len == 256`, set `truncated = true` and stop immediately (exact `256` with no 257th keeps `truncated = false`):

1. **Entity Lookup:**
   - `directive == "ruleset"` -> `entity_status = MetaRuleset`, zero diagnostics (`check_ruleset` handles meta validation).
   - No matching active `entity_rule` -> `entity_status = UnrecognizedEntity`, zero diagnostics (`NOM-EXT-001`).
2. **Entity Limits & Direct Fields (`depth == 1`):**
   - Check `entity_rule.max_stmts` (`len(fields) + len(blocks)`) -> `MaxStatementsExceeded` at `<entity_id>`.
   - Check `entity_rule.max_blocks` (all live Top-Level + Nested Sub-Blocks) -> `MaxBlocksExceeded` at `<entity_id>`.
   - Run **Field Matching Algorithm** Steps 1..4 over `entity.fields`, then Step 5 cardinalities.
3. **Top-Level Blocks (`depth == 2`):**
   - Count occurrences per `<block_directive>`. For each block `b` in order:
     - **`blocks closed`:** If `b.directive` not in `allow_block` -> `DisallowedBlock` (`Error`) at `<entity_id>:<b.id>` (skip children). Else look up explicit `block_rule` (no `*`) and recurse (Step 4) if present.
     - **`blocks open`:** Look up active `block_rule` (explicit or `*`) -> recurse (Step 4); else if in `allow_block` -> preserve without `UnknownBlock`; else apply `unknown_blocks` (`preserve` / `warn` -> `Warning` / `reject` -> `Error` as `UnknownBlock`).
   - After all blocks, check `allow_block` cardinalities in rule declaration order -> `MissingRequiredBlock` / `TooManyBlocks` at `<entity_id>`.
4. **Recursive Block & Sub-Block Validation (`depth 2..=8`):**
   - For matched `node` (`rule`, owning namespace `rule.namespace`) at `addr`:
     - Check `rule.max_stmts` (`len(node.children)`) -> `MaxStatementsExceeded` at `addr`.
     - Iterate `node.children` in declared order: run Field Steps 1..4 on direct `FieldNode`s.
     - For each direct child `BlockNode` `child` at `addr:<child.id>`, apply `sub_blocks`: `closed` -> `DisallowedSubBlock` or explicit owner-scoped `sub_block_rule`; `open` -> matching `sub_block_rule` (explicit/`*`), else if `embed_blocks == true` reject self-embedding (`DisallowedSubBlock`) and resolve an active Top-Level `block_rule` permitted by the enclosing `entity_rule` (rejecting nested embed depth `> 1` with `DisallowedSubBlock`), else `sub_block` entry, else `unknown_sub_blocks` (`UnknownSubBlock`).
     - After all children, run Field Step 5 (`field` cardinalities, then `any_field`), then check `sub_block` cardinalities -> `MissingRequiredSubBlock` / `TooManySubBlocks` at `addr`.

#### Field Matching Algorithm (Entity, Block, and Sub-Block)

1. **Named Match First:** Match sibling `field` with `name == f.name`, increment count -> Step 4.
2. **Wildcard Fallback:** Match `any_field`, increment `wildcard_count`; if `unique_keys == true` and key repeated in parent -> `DuplicateFieldKey` (`Error`), then Step 4.
3. **Unknown Field Policy:** `preserve` (silent), `warn` (`UnknownField` `Warning`), or `reject` (`UnknownField` `Error`).
4. **Argument Validation:** Compute `[min_allowed, max_allowed]` (no `rest`: required fixed count..`k`; with `rest`: `k + min_args`..`k + max_args`). Emit `TooFewArguments` / `TooManyArguments` on arity mismatch. For each arg `i` in `1..=min(len, max_allowed)` mapped to `arg i` or `arg rest`, stop at first failure across 3 gates:
   1. Token form (`BareWord` vs `QuotedString`) -> `InvalidTokenForm`.
   2. Enum membership (`InvalidEnumValue`) or primitive parse (`InvalidFieldValue`).
   3. `range` (`ValueOutOfRange`) or `length` (`ValueLengthOutOfBounds`).
5. **Cardinality Check (after parent's direct fields/children, in rule order):** Named `field`s then `any_field` -> `MissingRequiredField` (`count < min`) or `TooManyFields` (`count > max`).

### 5.3 Structured Diagnostics and Severity Rules (`STRAT-RULESET-015`)

`ValidationReport` exposes `entity_status` (`Matched { ruleset_id, rule_id }` | `MetaRuleset` | `UnrecognizedEntity`), `truncated: bool`, and ordered `diagnostics` (`0..=256`):

| Field | Semantics |
| :--- | :--- |
| `severity`, `code` | `Error` \| `Warning`; exact code from [Appendix A.2](#a2-layer-2-validation-diagnostic-codes-strat-ruleset-err-002). |
| `address` | Canonical `<entity_id>[:<block_id>]*` (`NOM-ADDR-001`). |
| `field_name` | Present for named `field` cardinality and all Field/arg diagnostics (`UnknownField`, `DuplicateFieldKey`, `TooFewArguments`, `TooManyArguments`, `InvalidTokenForm`, `InvalidFieldValue`, `ValueOutOfRange`, `ValueLengthOutOfBounds`, `InvalidEnumValue`); `None` for `any_field` cardinality and Block/Entity diagnostics. |
| `arg_index` | 1-based index ONLY for per-arg diagnostics (`InvalidTokenForm`, `InvalidFieldValue`, `ValueOutOfRange`, `ValueLengthOutOfBounds`, `InvalidEnumValue`); `None` for arity and all others. |
| `line`, `column` | 1-based UTF-8 byte coordinates anchored to offending arg token, field statement, child block header (`Disallowed*`/`Unknown*`), or enclosing header (cardinality/`max_*`); `(1, 1)` if spanless. |
| `ruleset_id`, `rule_id`, `message` | Originating active ruleset `<entity_id>`, rule `<block_id>`, and concise factual English description. |

When `Matched`, a `FileNode` is **Layer 2 conformant** iff zero `Error` diagnostics exist and `truncated == false` (`Warning` never marks non-conformance).

## 6. Downstream Consumer Boundary and Graceful Degradation (`STRAT-RULESET-016`)

1. **Strict Scope Separation:** Concrete schemas arrive via active plugins ([STRAT-PLUGIN](strat-plugin-spec.md)); indexing/querying, inline markup/links, `NOM-SYNC-017` block merges, and UI/export live downstream and may read optional **Schema Introspector** descriptors.
2. **Graceful Degradation (`NOM-EXT-001`):** Disabling a plugin drops its rulesets from `CompiledRegistry`; existing `.nom` files stay Layer-1-valid, addressable, and syncable (`UnrecognizedEntity` or `unknown_blocks preserve`).

## Appendix A: Error Codes, Diagnostic Codes, and Rule ID Index

### A.1 Ruleset Compile Error Codes (`STRAT-RULESET-ERR-001`)

| Compile Error Code | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- |
| `InvalidRulesetEntity` | Root Entity directive is not `ruleset`. | `STRAT-RULESET-004` |
| `UnsupportedRulesetSpec` | Missing, wrong-arity, wrong-form, or non-`0.5.0` `ruleset_spec` Field. | `STRAT-RULESET-004` |
| `NamespaceMismatch` | Missing, wrong-arity/form, or invalid `namespace`, invalid `verified_namespace`, `Core` without `"core"`, `External` claiming `"core"`, or `namespace != verified_namespace`. | `STRAT-RULESET-003`, `004`, `010` |
| `ReservedDirective` | Rule defines reserved directive `NOM`, `deleted`, or `ruleset`. | `STRAT-RULESET-004`, `005`, `010` |
| `InvalidDirectiveNamespace` | Core rule uses `::`, or External rule violates `<verified_namespace>::` prefix or inductive plugin-private rooting. | `STRAT-RULESET-010` |
| `UnknownMetaDirective` | Unrecognized Field or Sub-Block directive inside a `ruleset` within `MAX_RULE_FILE_DEPTH`. | `STRAT-RULESET-004`..`007` |
| `DuplicateMetaField` | Singleton meta-Field declared more than once in enclosing block. | `STRAT-RULESET-004`..`006` |
| `MissingMetaField` | Required meta-Field (`version`, `directive`, `blocks`, `applies_to`, `parent`, `name`, `cardinality`, `type`, `min_args`, `max_args`, `values`) omitted. | `STRAT-RULESET-004`..`007`, `009` |
| `InvalidMetaArgument` | Wrong token form, arity, scalar value, empty `description`, or malformed lowercase target directive in meta-Field arg. | `STRAT-RULESET-004`..`009` |
| `DuplicateFieldRule` | Two sibling `field` blocks declare the same `name`. | `STRAT-RULESET-006` |
| `DuplicateWildcardField` | More than one `any_field` block inside the same rule. | `STRAT-RULESET-005`, `006` |
| `DuplicateBlockRef` | Duplicate `<directive>` in `allow_block` or `sub_block` within the same rule. | `STRAT-RULESET-005` |
| `MissingArgRule` | `field` or `any_field` contains zero `arg` Sub-Blocks. | `STRAT-RULESET-006` |
| `InvalidArgSlot` | `arg` `<block_id>` is neither decimal `1..=64` (no leading zeros) nor `rest`. | `STRAT-RULESET-006` |
| `NonContiguousArgSlots` | Fixed `arg` slots do not form contiguous `1..=k`. | `STRAT-RULESET-006` |
| `InvalidRuleConstraint` | Contradictory or illegal constraint within ceilings (`range` on `string`, `min > max`, `optional true` on `arg 1`, invalid `default`, `unknown_blocks` with `closed`, `*` mixed with names). | `STRAT-RULESET-004`..`006`, `009` |
| `DuplicateRulesetId` | Two active `ruleset` inputs share `<entity_id>`. | `STRAT-RULESET-011` |
| `DuplicateEntityRule` | Two `entity_rule`s (intra- or cross-ruleset) declare the same `directive`. | `STRAT-RULESET-011` |
| `DuplicateBlockRule` | Two `block_rule`s declare the same `directive` with overlapping `applies_to`. | `STRAT-RULESET-011` |
| `DuplicateSubBlockRule` | Two `sub_block_rule`s declare the same `directive` and can match the same `(parent_owner_ns, parent_directive)`. | `STRAT-RULESET-010`, `011` |
| `ClosedParentExtensionForbidden` | `block_rule` or `sub_block_rule` explicitly targets a `closed` parent that does not allow it. | `STRAT-RULESET-011` |
| `LimitExceeded` | Compile-time `STRAT-RULESET-012` bound exceeded or ceiling attempts to relax `NOM-VAL-002` or `MAX_URL_BYTES`. | `STRAT-RULESET-004`..`006`, `009`, `012` |

### A.2 Layer 2 Validation Diagnostic Codes (`STRAT-RULESET-ERR-002`)

| Diagnostic Code | Severity | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- | :--- |
| `UnknownField` | `Warning` \| `Error` | Field matches neither named `field` nor `any_field` under `warn`/`reject`. | `STRAT-RULESET-014`, `015` |
| `MissingRequiredField` | `Error` | Field (or `any_field`) count below `cardinality` min. | `STRAT-RULESET-014` |
| `TooManyFields` | `Error` | Field (or `any_field`) count above `cardinality` max. | `STRAT-RULESET-014` |
| `DuplicateFieldKey` | `Error` | Repeated `<field_name>` under `any_field` with `unique_keys true`. | `STRAT-RULESET-006`, `014` |
| `TooFewArguments` | `Error` | Fewer args than required by `arg` slots. | `STRAT-RULESET-006`, `014` |
| `TooManyArguments` | `Error` | More args than allowed by `arg` slots. | `STRAT-RULESET-006`, `014` |
| `InvalidTokenForm` | `Error` | `QuotedString` where `BareWord` required, or vice versa. | `STRAT-RULESET-008`, `014` |
| `InvalidFieldValue` | `Error` | Correct token form but fails primitive parse. | `STRAT-RULESET-008`, `014` |
| `ValueOutOfRange` | `Error` | Parsed `int`/`float` outside inclusive `range`. | `STRAT-RULESET-009`, `014` |
| `ValueLengthOutOfBounds` | `Error` | `string` scalars or `ident`/`url` bytes outside `length`. | `STRAT-RULESET-009`, `014` |
| `InvalidEnumValue` | `Error` | `enum` bare word not in `values`. | `STRAT-RULESET-009`, `014` |
| `DisallowedBlock` | `Error` | Top-Level Block not in `allow_block` on `blocks closed` Entity. | `STRAT-RULESET-005`, `014` |
| `UnknownBlock` | `Warning` \| `Error` | Top-Level Block without active `block_rule` or `allow_block` under `warn`/`reject`. | `STRAT-RULESET-005`, `014` |
| `MissingRequiredBlock` | `Error` | Top-Level Block count below `allow_block` min. | `STRAT-RULESET-014` |
| `TooManyBlocks` | `Error` | Top-Level Block count above `allow_block` max. | `STRAT-RULESET-014` |
| `DisallowedSubBlock` | `Error` | Nested Sub-Block not in `sub_block` on `sub_blocks closed` parent. | `STRAT-RULESET-005`, `014` |
| `UnknownSubBlock` | `Warning` \| `Error` | Nested Sub-Block without active `sub_block_rule` or `sub_block` under `warn`/`reject`. | `STRAT-RULESET-005`, `014` |
| `MissingRequiredSubBlock` | `Error` | Nested Sub-Block count below `sub_block` min. | `STRAT-RULESET-014` |
| `TooManySubBlocks` | `Error` | Nested Sub-Block count above `sub_block` max. | `STRAT-RULESET-014` |
| `MaxBlocksExceeded` | `Error` | Total live blocks exceed `entity_rule.max_blocks`. | `STRAT-RULESET-005`, `014` |
| `MaxStatementsExceeded` | `Error` | Direct statements exceed `max_stmts`. | `STRAT-RULESET-005`, `014` |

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

Production rulesets in this repo:

- Core: [`plugins/core/app-docs/rulesets/document.nom`](../../plugins/core/app-docs/rulesets/document.nom) (`namespace core`)
- Optional Core: [`media.nom`](../../plugins/core/app-media/rulesets/media.nom) (`namespace app-media`), [`table.nom`](../../plugins/core/app-table/rulesets/table.nom) (`namespace app-table`)

### B.1 Core Ruleset Pattern (Open Entity, Variadic `arg rest`, Wildcard `any_field`)

```text
NOM 1.0.0

ruleset 9kLmNpQrSt 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    description "Domain-neutral core ruleset demonstrating key patterns."

    entity_rule ent-record 2026-12-05T12:00:00Z {
        directive record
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
}
```

### B.2 External Plugin Ruleset Extending `record` With Self-Recursive Private Sub-Blocks

```text
NOM 1.0.0

ruleset 3tTmPqR8Wz 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme
    description "External ruleset with :: prefix and rooted plugin-private sub-blocks."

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

- `NOM Base 1.0.0` (`NOM-LEX-003`, `NOM-GRAM-002`) natively supports single-`::` `<directive_name>` qualification; `ruleset_spec 0.5.0` headers remain unchanged.
- External and Optional Core rulesets using legacy `<plugin_id>_<noun>` fail compilation with `InvalidDirectiveNamespace` until migrated to `<plugin_id>::<noun>`.
- Existing vault `.nom` files using legacy `<plugin_id>_<noun>` stay Layer-1-valid (`NOM-EXT-001`) and render read-only in Display mode until updated in Raw `.nom` mode.
