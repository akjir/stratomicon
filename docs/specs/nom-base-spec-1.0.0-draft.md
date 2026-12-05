# NOM Base Format Specification (Working Draft)

**Version:** 1.0.0-draft
**Status:** Working draft (NOM Base format only; standalone candidate for 1.0.0 freeze)
**File Extension:** `.nom`
**Character Encoding:** UTF-8

This working draft defines the universal, rule-blind **NOM Base** (`1.0.0`) plain-text data format. It is strictly implementation-agnostic and specifies only the foundational format grammar, four-level structural model, mandatory Base62 Entity IDs and safe-ASCII sibling Block IDs, versioned Entity headers, identifier-only header flags, mandatory Entity and Top-Level Block `created`/`modified` timestamps, the root `deleted` tombstone block, canonical addressing, resource bounds, canonical serialization, deterministic reconciliation, and the extensibility contract for higher-level specifications.

Every concrete entity type (for example, `document`, `template`, `ruleset`, or other custom entities) defines its own separate specification built on top of `NOM Base`. Entity-specific directives, header flags, field types, inline syntax, and domain semantics are explicitly out of scope here.

## Table of Contents

- [1. Scope, Terminology, and Conformance](#1-scope-terminology-and-conformance)
  - [1.1 Purpose, Scope, and Design Principles](#11-purpose-scope-and-design-principles)
  - [1.2 Normative Conventions and Rule Identifiers](#12-normative-conventions-and-rule-identifiers)
  - [1.3 Conformance Roles](#13-conformance-roles)
  - [1.4 Version Headers and Compatibility Contract](#14-version-headers-and-compatibility-contract)
  - [1.5 Introductory Base Example *(Informative)*](#15-introductory-base-example-informative)
- [Part A: NOM Base Model and Syntax](#part-a-nom-base-model-and-syntax)
  - [2. Four-Level Base Model and Invariants](#2-four-level-base-model-and-invariants)
  - [3. Lexical Syntax and Structural Grammar](#3-lexical-syntax-and-structural-grammar)
  - [4. Universal Identifiers and Canonical Addressing](#4-universal-identifiers-and-canonical-addressing)
  - [5. Base Primitives, Validation, and Resource Bounds](#5-base-primitives-validation-and-resource-bounds)
  - [6. Canonical Base Serialization](#6-canonical-base-serialization)
- [Part B: Base-Level Synchronization and Revisions](#part-b-base-level-synchronization-and-revisions)
  - [7. Sync Boundaries, Revisions, Tombstones, and Reconciliation](#7-sync-boundaries-revisions-tombstones-and-reconciliation)
- [Part C: Separation of NOM Base and Entity Specifications](#part-c-separation-of-nom-base-and-entity-specifications)
  - [8. Layering, Graceful Degradation, and Extension Boundaries](#8-layering-graceful-degradation-and-extension-boundaries)
- [Appendix A: Base Error Index, Sync Outcomes, and Rule ID Index](#appendix-a-base-error-index-sync-outcomes-and-rule-id-index)
- [Appendix B: Minimal Canonical Examples *(Informative)*](#appendix-b-minimal-canonical-examples-informative)

## 1. Scope, Terminology, and Conformance

`NOM` is a deterministic, line-oriented, brace-block plain-text format designed for human readability, machine-readable structured data, path-independent addressing, and block-level synchronization across collections of `.nom` files (referred to as a **Vault**, independent of directory layout).

This specification is organized into three normative parts:

| Part | Guiding Question | Scope |
| :--- | :--- | :--- |
| [Part A: NOM Base Model and Syntax](#part-a-nom-base-model-and-syntax) (Sections 2 to 6) | Which `.nom` byte sequences are structurally valid, what four-level node tree and canonical addresses do they denote, and how are they serialized deterministically? | Four-level hierarchy, versioned Entity headers, identifier-only header flags, root `deleted` block, lexical security filtering, single-pass grammar, Base62 Entity IDs, safe-ASCII Block IDs, colon-chained addressing, base bounds, and canonical output |
| [Part B: Base-Level Synchronization and Revisions](#part-b-base-level-synchronization-and-revisions) (Section 7) | What are the sync boundaries inside a `.nom` file, how do `created`/`modified` revisions, block ordering, and `deleted` tombstones behave, and how do concurrent copies reconcile? | Top-Level Block content sync, Entity metadata and block-order sync, `deleted <days>` tombstone retention and expiry pruning, `DeletionConflict`, rule-blind fallback, and transport/storage independence |
| [Part C: Separation of NOM Base and Entity Specifications](#part-c-separation-of-nom-base-and-entity-specifications) (Section 8) | How does `NOM Base` stay independent of concrete entity schemas while guaranteeing interoperability and graceful degradation? | Layer 1 vs. Layer 2 responsibility split, graceful degradation for unknown directives/flags/versions, and extension constraints |

### 1.1 Purpose, Scope, and Design Principles

1. **Four-Level Base Model:** Syntactically, every non-comment statement in a `.nom` file is a **Directive**. Semantically, `NOM Base` distinguishes four node kinds (**File**, **Entity**, **Block**, **Field**) recognized solely by `{ ... }` brace nesting without external schema knowledge, plus one reserved root `deleted` tombstone block at the end of every file. Repeatable or structured sub-units are represented either as Fields or as recursively nested Sub-Blocks.
2. **Uniform Fixed Prefixes with Open Extensions:**
   - Every **File** starts with `NOM 1.0.0`, followed by exact cardinality `1` **Entity**, followed by exact cardinality `1` root `deleted <retention_days> { ... }` block.
   - Every **Entity** header begins with `<entity_directive> <entity_id> <entity_version>` followed by zero or more optional identifier-only header flags before `{`, and always carries mandatory `created` and `modified` UTC Fields (`modified >= created`).
   - Every **Block** header (both Top-Level Blocks and nested Sub-Blocks) begins with `<block_directive> <block_id>` followed by zero or more optional identifier-only header flags before `{`.
   - Every **Top-Level Block** (direct Block child of the Entity) always carries mandatory `created` and `modified` UTC Fields (`modified >= created`). Nested Sub-Blocks carry no base `created`/`modified` semantics.
   - All optional header flags and all remaining directives and Fields are defined solely by external Entity Specifications.
3. **Rule-Blind Parsing and Graceful Degradation:** A conforming Base Reader parses, validates structural invariants, resolves canonical addresses, and round-trips any valid `.nom` file without knowing the semantics of any specific Entity, Block, flag, or Entity version.
4. **Single-Pass Linear Grammar:** Conforming scanners and parsers tokenize and parse `.nom` files in a single `O(N)` linear pass without regular expressions or backtracking.
5. **Two-Layer Validation:**
   - **Layer 1 (NOM Base, Mandatory):** UTF-8 and control/BiDi security filtering, lexical tokens, `NOM 1.0.0` header, single Entity and trailing `deleted <days>` framing, Entity `<version>` syntax, Base62 `<entity_id>` and safe-ASCII `<block_id>` validation, scope uniqueness, Entity and Top-Level Block `created`/`modified` presence and `modified >= created` ordering, and base resource bounds.
   - **Layer 2 (External Entity Specifications, Layered):** Concrete Entity, Block, flag, and Field vocabularies, supported Entity version semantics, required domain fields, value types, nesting constraints, cross-node references, and entity-specific block-internal merge strategies.
6. **No Empty Directives:** Field directives with zero arguments are rejected (`MissingDirectiveArgument`). Optional absent values MUST be omitted rather than written as bare directive names.
7. **Strict Entity Neutrality:** This specification defines zero concrete entity types. Each entity type (such as `document`, `template`, `ruleset`, or any other domain or meta-schema entity) is defined in its own separate specification.

### 1.2 Normative Conventions and Rule Identifiers

#### Normative and Informative Text (`NOM-META-001`)

The key words `MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL` in this document are to be interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) and [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals.

Normative sections remain binding in full even where declarative statements do not repeat uppercase BCP 14 keywords. Sections marked `*(Informative)*` clarify intent or illustrate behavior and do not override normative rules.

#### Stable Rule Identifiers (`NOM-META-002`)

Cohesive normative rules carry chapter-independent identifiers of the form `NOM-<AREA>-<NNN>` (for example, `NOM-LEX-001` or `NOM-SYNC-002`), indexed in [Appendix A.3](#a3-normative-rule-id-index-nom-trace-001):

- Moving or renumbering sections in future revisions MUST NOT alter locked Rule IDs once v1.0 freezes, and Rule IDs MUST NOT be reassigned to unrelated semantics.
- Error index entries ([Appendix A.1](#a1-base-error-codes-nom-err-001)), sync outcomes ([Appendix A.2](#a2-synchronization-outcomes-nom-err-002)), and future conformance test suites reference Rule IDs alongside section links.

### 1.3 Conformance Roles

#### Role Obligations (`NOM-CONF-001`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role without weakening mandatory checks, error codes, or bounds:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Base Reader (Parser)** | Decode a single `.nom` UTF-8 byte stream into the four-level base tree and `deleted` block without storage side effects, external schema dependencies, or wall-clock pruning. | Sections 1 to 3, Section 4.1, Section 4.2 (intra-file rules), Section 5; Appendix A.1 |
| **Canonical Serializer** | Validate a base model and emit byte-exact canonical `NOM 1.0.0` UTF-8 output satisfying all base validation and resource bounds before publication. | Sections 1.2, 1.4, 2, 3, 4.1, 4.2 (intra-file rules), 5, 6; Appendix A.1 |
| **Vault Address Resolver** | Enforce vault-wide Entity ID uniqueness across a collection of `.nom` files and resolve `<entity_id>[:<block_id>]*` addresses independently of filesystem paths or Entity Specifications. | All **Base Reader** sections, plus Section 4.2 (vault-wide) and Section 4.3 |
| **Reconciler** | Reconcile concurrent `.nom` snapshots across Entity metadata/block order, Top-Level Block contents, and `deleted` tombstones using `created`/`modified` UTC revisions, an optional common baseline `B`, an explicit `now_utc` instant, and deterministic tie-breaking. | All **Base Reader** and **Canonical Serializer** sections, plus Section 7 and Section 8.2; Appendix A.2 |
| **Entity-Spec Validator *(Extension Role)*** | Apply one or more external Layer 2 Entity Specifications (keyed by `<entity_directive>` and `<entity_version>`) on top of valid Layer 1 base trees while preserving graceful degradation for unrecognized entities. | All **Base Reader** sections, plus Section 8 |

### 1.4 Version Headers and Compatibility Contract

#### Version Handling Contract (`NOM-COMPAT-001`)

`NOM` separates base format versioning from entity-schema versioning across two explicit version positions:

1. **Base Format Version (`NOM <version>` at Open-Brace Depth `0`):** Every conforming `.nom` file MUST start at open-brace depth `0` with the exact uppercase header Field `NOM <version>` (preceded only by optional blank lines and `#` comments). For this specification, `<version>` is the unquoted bare word `1.0.0`:

| Initial Depth-`0` Statement | Required Behavior | Storage Effect During Load | Normative Reference |
| :--- | :--- | :--- | :--- |
| `NOM 1.0.0` (exact uppercase `NOM`, single unquoted argument `1.0.0`) | Parse directly under [Part A](#part-a-nom-base-model-and-syntax). | None (strictly read-only) | [Section 3.4](#34-rule-blind-structural-framing-nom-gram-001), [Section 5.1](#51-base-value-primitives-nom-type-001) |
| Empty/comment-only input, first statement not Field `NOM <version>` (including lowercase `nom 1.0.0` or block `NOM ... {`), or bare `NOM` with zero arguments | Reject with `MissingVersionHeader`. | None | [Section 5.2](#52-validation-contract-and-deterministic-error-precedence-nom-val-001) |
| Field `NOM` with any `<version>` other than unquoted `1.0.0` (including quoted `"1.0.0"`, unknown versions, or `2..=64` total arguments) | Reject with `UnsupportedVersion` (`LimitExceeded` if argument count exceeds `MAX_ARGS_PER_STMT`). | None | [Section 5.1](#51-base-value-primitives-nom-type-001), [Section 5.3](#53-base-resource-bounds-nom-val-002) |

2. **Entity Specification Version (`<entity_version>` on Entity Header):** Every Entity header MUST declare an unquoted semantic version `<MAJOR>.<MINOR>.<PATCH>` immediately after `<entity_id>`.
   - **Layer 1 (Base Reader):** Validates syntactic `<MAJOR>.<MINOR>.<PATCH>` conformance (`InvalidVersion` if quoted or malformed; `LimitExceeded` if unquoted length `> MAX_VERSION_LENGTH`) and preserves the version string verbatim without checking whether any specific Entity version is supported.
   - **Layer 2 (Entity-Spec Validator):** Uses `(<entity_directive>, <entity_version>)` to select and enforce the corresponding external Entity Specification, allowing entity schemas to evolve independently of `NOM 1.0.0`.

### 1.5 Introductory Base Example *(Informative)*

The following domain-neutral example illustrates a complete valid `NOM 1.0.0` input file (with informative `#` comments and blank lines inside blocks that [Canonical Base Serialization](#6-canonical-base-serialization) removes; see [Appendix B](#appendix-b-minimal-canonical-examples-informative) for byte-exact canonical outputs):

```text
NOM 1.0.0

# Single Entity root node: <entity_directive> <entity_id> <entity_version> [<flag>...] {
entity_type 8jKaCdOkD2 1.0.0 pinned {
    created 2026-12-05 09:00:00
    modified 2026-12-05 12:05:00
    label "Example"

    # Top-Level Block (block-depth 1, body brace-depth 2): sync unit with created and modified
    block_type intro featured {
        created 2026-12-05 11:30:00
        modified 2026-12-05 12:00:00
        summary "Rule-blind NOM Base format."

        # Nested Sub-Block (block-depth 2, body brace-depth 3): no base timestamps
        sub_type part-1 locked {
            value "Nested blocks model structured sub-units."
            rank 1
        }
    }

    block_type 4x9p2m {
        created 2026-12-05 12:05:00
        modified 2026-12-05 12:05:00
        target 8jKaCdOkD2:intro:part-1
    }
}

# Mandatory trailing root tombstone block with explicit retention days (1..=3650, default 30)
deleted 30 {
    block old-sec 2026-12-05 11:50:00
}
```

Canonical addresses present in this file:

- `8jKaCdOkD2` (Entity, version `1.0.0`, flags `[pinned]`)
- `8jKaCdOkD2:intro` (Top-Level Block, block-depth `1`, sync unit, flags `[featured]`)
- `8jKaCdOkD2:intro:part-1` (Nested Sub-Block, block-depth `2`, flags `[locked]`, synced as part of `8jKaCdOkD2:intro`)
- `8jKaCdOkD2:4x9p2m` (Top-Level Block, block-depth `1`, sync unit, flags `[]`)

## Part A: NOM Base Model and Syntax

Part A defines which UTF-8 byte sequences are valid `NOM 1.0.0` base files, the four-level node tree and `deleted` model they denote, base validation bounds, and canonical byte serialization. Part A rules depend neither on wall-clock time `now_utc`, nor on filesystem paths, nor on any external Entity Specification.

## 2. Four-Level Base Model and Invariants

### 2.1 Processing Stages: Decoding, Extension Validation, Addressing, and Mutation (`NOM-MODEL-001`)

Implementations MUST keep the four processing stages below strictly distinct:

| Stage | Purpose | Mutates Stored Bytes or Revisions? | Governing Sections |
| :--- | :--- | :--- | :--- |
| **1. Base Decoding (Layer 1)** | Validate UTF-8/security rules, parse the four-level tree and `deleted` block, verify Entity version syntax, Base62 `<entity_id>`, safe-ASCII `<block_id>`, sibling/tombstone uniqueness, Entity and Top-Level Block `created`/`modified` (`modified >= created`), and base resource bounds. | **No.** Strictly deterministic, path-independent, rule-blind, and wall-clock-free (never prunes expired `deleted` records). | [Sections 2 to 5](#2-four-level-base-model-and-invariants) |
| **2. Entity-Spec Validation (Layer 2, Optional)** | Validate a decoded base tree against the external Entity Specification matching `(<entity_directive>, <entity_version>)` when available. | **No.** Read-only validation; unrecognized entities, flags, or versions degrade gracefully without Layer 1 errors. | [Section 8](#8-layering-graceful-degradation-and-extension-boundaries) |
| **3. Vault Address Resolution** | Verify vault-wide Entity ID uniqueness across `.nom` files and resolve `<entity_id>[:<block_id>]*` addresses against live nodes. | **No.** Never writes `.nom` files or synthesizes replacement IDs. | [Section 4](#4-universal-identifiers-and-canonical-addressing) |
| **4. Mutation, Reconciliation, and Save** | Apply edits or reconcile concurrent snapshots, advance Entity or Top-Level Block `modified`, record/prune `deleted` tombstones on save, validate complete candidates, and emit canonical bytes. | **Yes.** Produces updated bytes only after full validation succeeds. | [Sections 6 and 7](#6-canonical-base-serialization) |

A conforming Base Reader MUST NEVER generate missing IDs, synthesize missing `created`/`modified` timestamps, prune expired `deleted` entries, repair malformed versions, discard unrecognized directives or header flags, advance `modified`, or modify storage during loading.

### 2.2 The Four Semantic Levels and Root `deleted` Block (`NOM-MODEL-002`)

Syntactically, every non-empty, non-comment statement in a `.nom` file is a **Directive**. Semantically, `NOM Base` partitions every valid `.nom` file into four node kinds plus one reserved root `deleted` block at the end of the file.

`NOM Base` distinguishes **open-brace depth** (`brace_depth`, `0..=8`, counting enclosing `{ ... }` blocks) from **Block nesting depth** (`block_depth`, `1..=7`, counting Block levels inside the Entity, where `block_depth == body_brace_depth - 1`):

| Semantic Level | Term | Cardinality, Syntax Form, and Nesting Depth | Mandatory ID and Uniqueness Scope | Mandatory Base Fields | Sync Role |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0` | **File** | Physical UTF-8 `.nom` file (`brace_depth == 0`): `NOM 1.0.0`, followed by **exact cardinality `1` Entity**, followed by **exact cardinality `1` `deleted` block**. | None (file container only) | `NOM 1.0.0` (header Field) | File container only |
| `1` | **Entity** | Single root data block (header at `brace_depth == 0`, body at `brace_depth == 1`): `<entity_directive> <entity_id> <entity_version> [<flag>...] { ... }` (`<entity_directive> != "deleted"`). Contains direct Entity Fields and Top-Level Blocks. | **Yes.** 10-char Base62 `<entity_id>`, unique vault-wide across all `.nom` files. | `created <utc-timestamp>` and `modified <utc-timestamp>` (`modified >= created`) | Entity `modified` tracks Entity version, Entity flags, direct Entity Fields, and the Entity's Top-Level Block list (additions, removals, and ordering), never Top-Level Block content edits. |
| `2a` | **Top-Level Block** | Direct Block child of Entity (`block_depth == 1`; header at `brace_depth == 1`, body at `brace_depth == 2`): `<block_directive> <block_id> [<flag>...] { ... }`. Contains Fields and nested Sub-Blocks. | **Yes.** Safe-ASCII `<block_id>` (`1..=64`), unique among direct Block children of the Entity and disjoint from `deleted`. | `created <utc-timestamp>` and `modified <utc-timestamp>` (`modified >= created`) | **Primary content sync unit** (reconciled independently per `<block_id>`). |
| `2b` | **Nested Sub-Block** | Block nested inside another Block (`block_depth` in `2..=7`; header at `brace_depth == block_depth`, body at `brace_depth == block_depth + 1` in `3..=8`): `<block_directive> <block_id> [<flag>...] { ... }`. Contains Fields and further nested Sub-Blocks. | **Yes.** Safe-ASCII `<block_id>` (`1..=64`), unique among direct Block children of its immediate parent Block. | None (`created`/`modified` treated by `NOM Base` as ordinary Layer 2 Fields) | Syncs as part of its enclosing Top-Level Block. |
| `3` | **Field** | Single-line key-value statement without `{ ... }`: `<field_name> <arg1> [<arg2> ...]` at File (`NOM 1.0.0`), Entity, Block, or `deleted` level. | **No.** | None | Belongs to its enclosing Entity, Top-Level Block, or `deleted` block. |
| `0` (trailing) | **`deleted` Block** | Mandatory trailing root block (header at `brace_depth == 0`, body at `brace_depth == 1`): `deleted <retention_days> { ... }` (`1..=3650`, default `30`). Contains `0..=4_096` `block <block_id> <utc-timestamp>` records. | None (references deleted Top-Level Block `<block_id>`s) | Explicit `<retention_days>` in header | Tracks recent Top-Level Block deletions across offline/baseline-free sync until retention expiry. |

**Structured Sub-Units:** Higher-level Entity Specifications express repeatable or structured sub-units either as repeatable Fields (`<field_name> <args...>`) or as recursively nested Sub-Blocks (`<block_directive> <block_id> [<flag>...] { ... }`).

### 2.3 Decoded Base Tree and Structural Equality (`NOM-MODEL-003`)

A decoded `NOM 1.0.0` file maps losslessly to a normalized base model:

- **`FileNode`:** `(nomVersion, entity, deleted)` where `nomVersion == "1.0.0"`, `entity` is a single `EntityNode`, and `deleted` is a single `DeletedBlock`.
- **`EntityNode`:** `(directive, id, version, flags, created, modified, fields, blocks)` where:
  - `directive` is a valid `<directive_name>` other than `"deleted"`;
  - `id` is a 10-char Base62 `<entity_id>`;
  - `version` is a `<MAJOR>.<MINOR>.<PATCH>` Entity Specification version string;
  - `flags` is an ordered list of unique identifier-only header flags;
  - `created` and `modified` are normalized UTC instants (`modified >= created`);
  - `fields` is the ordered list of non-base direct Entity `FieldNode`s;
  - `blocks` is the ordered list of Top-Level `BlockNode`s (preserving logical reading/declaration order).
- **`BlockNode`:** `(directive, id, flags, blockDepth, created, modified, children)` where:
  - `directive` is a valid `<directive_name>`;
  - `id` is a safe-ASCII `<block_id>` (`[A-Za-z0-9_-]{1,64}`);
  - `flags` is an ordered list of unique identifier-only header flags;
  - `blockDepth` is an integer in `1..=7` (`blockDepth == 1` denotes a Top-Level Block with body at `brace_depth == 2` and mandatory normalized UTC instants `created` and `modified` satisfying `modified >= created`; `blockDepth` in `2..=7` denotes a nested Sub-Block with body at `brace_depth == blockDepth + 1` and `created = absent`, `modified = absent`, where any `created`/`modified` Field inside `children` is preserved verbatim as an ordinary `FieldNode`);
  - `children` is the ordered list of non-base child statements (`FieldNode` or nested `BlockNode`).
- **`FieldNode`:** `(name, arguments)` where `arguments` is a non-empty ordered list of `ArgumentToken` values (`BareWord(raw)` or `QuotedString(decoded)`).
- **`DeletedBlock`:** `(retentionDays, records)` where `retentionDays` is an integer in `1..=3650` and `records` is a map/list of unique `(blockId, deletedAtUtc)` entries sorted by ascending ASCII `blockId`.

**Layer 1 Structural Equality:** Two `.nom` representations denote equal base models when their decoded `FileNode` models are identical, ignoring:

- `#` comments and blank lines;
- leading, trailing, and inter-token horizontal whitespace (`' '` and `'\t'`) outside `"..."`;
- raw `HT` (`U+0009`) vs. escaped `\t` inside `"..."` (both decode to `U+0009`);
- line ending style (`LF` vs. `CRLF`, and presence or absence of a final trailing newline after the closing `}` of `deleted`);
- equivalent timestamp shorthands (`YYYY-MM-DD` vs. `YYYY-MM-DD 00:00:00`, `HH:MM` vs. `HH:MM:00`) on Entity `created`/`modified`, Top-Level Block `created`/`modified`, and `deleted` record timestamps;
- input position of base `created` and `modified` relative to other direct Fields and child Blocks inside the Entity or a Top-Level Block;
- input interleaving of direct Entity Fields relative to Top-Level Blocks (because `EntityNode` separates `fields` and `blocks`);
- input declaration order of `block` entries inside `deleted` (canonically sorted by ascending ASCII `<block_id>`).

Header `flags` order, Top-Level Block order inside the Entity, and statement order among non-base Fields and Sub-Blocks inside a Block ARE significant at Layer 1 and MUST be preserved by Base Readers, Canonical Serializers, and rule-blind Reconcilers. Layer 2 canonical reordering rules (if defined by an external Entity Specification per [Section 6.3](#63-statement-and-flag-order-preservation-nom-ser-003)) apply strictly at Layer 2 and MUST NOT alter Layer 1 structural equality or Layer 1 tie-breaking bytes.

## 3. Lexical Syntax and Structural Grammar

### 3.1 Character Encoding and Security Filtering (`NOM-LEX-001`)

- Every `.nom` file MUST be a valid UTF-8 byte sequence.
- Conforming scanners MUST reject ill-formed UTF-8 byte sequences, any UTF-8 BOM (`U+FEFF`), null bytes (`U+0000`), ASCII C0 control characters (`U+0001` to `U+001F`, except `U+0009` `HT`, `U+000A` `LF`, and `U+000D` `CR` where permitted below), ASCII `DEL` (`U+007F`), C1 control characters (`U+0080` to `U+009F`), and Unicode Bidirectional override and isolate controls (`U+202A` to `U+202E` and `U+2066` to `U+2069`) **anywhere** in the byte stream (headers, directives, quoted strings, and `#` comments) with `UnexpectedToken`.
- Preserve legitimate Unicode directional marks (`U+200E` `LRM`, `U+200F` `RLM`, `U+061C` `ALM`) inside quoted strings and `#` comments for valid RTL text.
- Scanners MUST respect UTF-8 code-point boundaries at all times.

### 3.2 Whitespace, Line Terminators, and Comments (`NOM-LEX-002`)

- **Horizontal Whitespace:** Outside `"..."` strings and `#` comments, only ASCII Space (`U+0020`, `' '`) and ASCII Horizontal Tab (`U+0009`, `'\t'`) separate tokens on a line. Reject any non-ASCII Unicode whitespace outside strings and comments with `UnexpectedToken`, where **non-ASCII Unicode whitespace** is normatively defined as every Unicode scalar value `> U+007F` carrying Unicode property `White_Space=Yes` (`U+0085` [also C1], `U+00A0`, `U+1680`, `U+2000..U+200A`, `U+2028`, `U+2029`, `U+202F`, `U+205F`, `U+3000`). Inside `#` comments and `"..."` strings, non-ASCII Unicode whitespace (other than C1 `U+0085`) is valid content subject to `NOM-LEX-001`.
- **Line Terminators:** Physical lines are terminated by `LF` (`\n`), `CRLF` (`\r\n`), or `EOF` (so a final line at `EOF` requires no trailing newline; structural framing in `NOM-GRAM-001` rejects incomplete files at `EOF` with exact structural error codes). Outside `"..."` (including inside `#` comments), reject any standalone `CR` (`\r`) not immediately followed by `LF` with `UnexpectedToken`. Inside `"..."`, any raw unescaped `\r` (standalone or part of `CRLF`), raw `\n`, or `EOF` before the closing `"` MUST fail with `UnterminatedString` (`NOM-LEX-003`). Ignore blank lines (containing only optional horizontal whitespace and an optional `#` comment) anywhere in the input.
- **Comments:** `#` (`U+0023`) outside `"..."` starts a line or inline comment extending to (excluding) the next `LF`, `CRLF`, or `EOF`. A `#` immediately following a bare word, quoted string, `{`, or `}` without intervening whitespace terminates the preceding token (if a bare word) and starts a comment. `#` inside `"..."` is literal content. Multi-line block comments do not exist. Comments remain subject to `NOM-LEX-001` and standalone `CR` checks.

### 3.3 Delimiters, Directive Names, and Argument Lexical Forms (`NOM-LEX-003`)

#### Reserved Punctuation

Outside `"..."`, exactly **four** ASCII characters carry syntactic meaning: `{` (`U+007B`, opens block), `}` (`U+007D`, closes block), `#` (`U+0023`, starts comment), and `"` (`U+0022`, delimits double-quoted string). Single quotes (`'`) are NOT string delimiters and semicolons (`;`) are NOT statement terminators; both are ordinary bare-word characters outside `"..."`.

#### Directive Names and Header Flags

The leading token of every statement (`<directive_name>`) and every optional header flag (`<header_flag>`) follow the identical identifier syntax:

- MUST be an unquoted bare word (`InvalidDirectiveName` for missing, quoted, or malformed leading statement names; `InvalidBlockHeader` for quoted or malformed header flags).
- **Start character:** ASCII letter (`a-z`, `A-Z`) or underscore (`_`).
- **Continuation characters:** ASCII letters (`a-z`, `A-Z`), digits (`0-9`), underscore (`_`), or hyphen (`-`).
- **Case sensitivity:** Exact case-sensitive ASCII match (`NOM` differs from `nom`; `created` differs from `Created`; `modified` differs from `Modified`; `deleted` differs from `Deleted`).

#### Argument Lexical Forms

Arguments following a directive name take one of two lexical forms. An opening `"` immediately following a bare word or closing `"` without separating horizontal whitespace (such as `foo"bar"` or `"foo""bar"`), or a closing `"` immediately followed by any byte other than `' '`, `'\t'`, `\r`, `\n`, `#`, or `EOF` (such as `"foo"bar`, `"foo"{`, or `"foo"}`), MUST fail with `UnexpectedToken`:

1. **Bare Word (Unquoted Token):** One or more contiguous UTF-8 characters excluding `' '`, `'\t'`, `\r`, `\n`, disallowed controls, `U+FEFF`, and BiDi overrides/isolates (`NOM-LEX-001`), non-ASCII Unicode whitespace (`NOM-LEX-002`), and `{`, `}`, `#`, `"`. Used for versions (`1.0.0`), Entity IDs, Block IDs, header flags, retention day counts, canonical addresses (`8jKaCdOkD2:intro:part-1`), timestamps (`2026-12-05`, `12:00:00`), keywords, booleans, and numbers.
2. **Double-Quoted String (`"..."`):** Enclosed in `"`. May contain `' '`, raw `HT` (`U+0009`), non-ASCII Unicode whitespace (excluding C1 `U+0085`), `#`, `{`, `}`, and `'`. Raw unescaped `\r` (whether standalone or followed by `\n`), raw `\n`, or `EOF` before the closing `"` MUST fail with `UnterminatedString`, including when immediately preceded by a backslash (`\` followed by raw `\r`, `\n`, or `EOF` fails with `UnterminatedString`). Backslash (`\`) followed by any other scalar introduces one of five escape sequences:
   - `\"` -> `U+0022` (`"`), `\\` -> `U+005C` (`\`), `\n` -> `U+000A` (`LF`), `\r` -> `U+000D` (`CR`), `\t` -> `U+0009` (`HT`).
   - Any other backslash escape sequence MUST fail with `InvalidEscapeSequence`.

### 3.4 Rule-Blind Structural Framing (`NOM-GRAM-001`)

The Base Reader classifies every statement solely by brace presence, root position, and open-brace nesting depth without consulting any external Entity Specification:

1. **Open-Brace Depth `0` (File Level) Sequence:**
   - **Statement 1 (Mandatory Version Header):** Must be exact uppercase Field `NOM 1.0.0` (`MissingVersionHeader` if input is empty/comment-only, first statement is not Field `NOM`, or `NOM` has zero arguments; `UnsupportedVersion` if Field `NOM` has any argument other than unquoted `1.0.0` or `2..=64` total arguments).
   - **Root Block 1 (Mandatory Single Entity):** Must be an Entity block `<entity_directive> <entity_id> <entity_version> [<flag>...] { ... }` where `<entity_directive> != "deleted"` (`MissingEntity` if `EOF` or a `deleted` block appears before an Entity; `UnexpectedRootDirective` if any root Field appears after Statement 1).
   - **Root Block 2 (Mandatory Trailing `deleted` Block):** Must be `deleted <retention_days> { ... }` (`MissingDeletedBlock` if `EOF` follows the Entity; `MultipleEntities` if a second non-`deleted` block opens at depth `0`; `UnexpectedRootDirective` if any root Field appears).
   - **Trailing Root Restrictions:** After the closing `}` of `deleted`, only blank lines and `#` comments are permitted until `EOF` (`DuplicateDirective` on a second `deleted` block, `MultipleEntities` on another block, `UnexpectedRootDirective` on any root Field).
   - Any `}` at open-brace depth `0` MUST fail with `UnexpectedClosingBrace`.
2. **Entity Header Framing (Root Block 1, Header at `brace_depth == 0`, Body at `brace_depth == 1`):**
   - Syntax: `<entity_directive> <entity_id> <entity_version> [<flag>...] {` on one physical line.
   - Mandatory fixed prefix:
     1. `<entity_directive>`: valid unquoted Directive Name (`InvalidDirectiveName` otherwise; cannot be `deleted`; `NOM` is NOT RECOMMENDED as an Entity directive name).
     2. `<entity_id>`: valid unquoted 10-char Base62 `[0-9A-Za-z]{10}` (`InvalidBlockHeader` if missing; `InvalidIdentifier` if quoted or malformed).
     3. `<entity_version>`: valid unquoted `<MAJOR>.<MINOR>.<PATCH>` SemVer token (`InvalidBlockHeader` if missing; `InvalidVersion` if quoted or malformed; `LimitExceeded` if unquoted length `> MAX_VERSION_LENGTH`).
   - Optional trailing flags (`[<flag>...]`): zero or more unique unquoted identifier-only `<header_flag>` tokens (`[a-zA-Z_][a-zA-Z0-9_-]*`) before `{` (`InvalidBlockHeader` if quoted, malformed, or duplicated on the same header; total header tokens after `<entity_directive>` before `{` bounded by `MAX_ARGS_PER_STMT`, allowing up to `62` flags).
   - Mandatory body Fields: MUST declare exact cardinality `1` `created <utc-timestamp>` and exact cardinality `1` `modified <utc-timestamp>` with `modified >= created` (`MissingRequiredDirective` if absent on closing `}`; `DuplicateDirective` if repeated; `UnexpectedToken` on excess args; `InvalidTimestamp` if malformed or `modified < created`).
3. **Block Header Framing (Inside Entity, Header at `brace_depth` `1..=7`, Body at `brace_depth` `2..=8`):**
   - Syntax: `<block_directive> <block_id> [<flag>...] {` on one physical line.
   - Mandatory fixed prefix:
     1. `<block_directive>`: valid unquoted Directive Name (`InvalidDirectiveName` otherwise). `NOM Base` imposes no reserved base block directive names inside the Entity (Blocks are syntactically distinguished from Fields by `{`), though Layer 2 specifications SHOULD avoid naming Blocks `created`, `modified`, `deleted`, or `NOM`.
     2. `<block_id>`: valid unquoted safe-ASCII `[A-Za-z0-9_-]{1,64}` (`InvalidBlockHeader` if missing; `InvalidIdentifier` if quoted or malformed; `LimitExceeded` if unquoted length `> MAX_BLOCK_ID_LENGTH`).
   - Optional trailing flags (`[<flag>...]`): zero or more unique unquoted identifier-only `<header_flag>` tokens (`[a-zA-Z_][a-zA-Z0-9_-]*`) before `{` (`InvalidBlockHeader` if quoted, malformed, or duplicated; total header tokens after `<block_directive>` before `{` bounded by `MAX_ARGS_PER_STMT`, allowing up to `63` flags).
   - **Top-Level Block (`block_depth == 1`, header at `brace_depth == 1`, body at `brace_depth == 2`):** MUST declare exact cardinality `1` `created <utc-timestamp>` and exact cardinality `1` `modified <utc-timestamp>` with `modified >= created` (`MissingRequiredDirective`, `DuplicateDirective`, `UnexpectedToken`, `InvalidTimestamp`).
   - **Nested Sub-Block (`block_depth` in `2..=7`, header at `brace_depth == block_depth`, body at `brace_depth == block_depth + 1` in `3..=8`):** Carries no mandatory base Fields; any `created` or `modified` Field inside a Sub-Block is ignored by `NOM Base` and preserved verbatim as an ordinary Layer 2 Field.
4. **Root `deleted` Block Framing (Root Block 2, Header at `brace_depth == 0`, Body at `brace_depth == 1`):**
   - Syntax: `deleted <retention_days> {` on one physical line, zero or more `block <block_id> <utc-timestamp>` lines, and `}` on its own logical line.
   - `<retention_days>` MUST be explicitly written (never omitted/implicit): unquoted canonical positive integer in `1..=3650` (`InvalidBlockHeader` if omitted or extra header arguments exist; `InvalidNumber` if quoted, `0`, signed, leading-zero, or non-integer; `LimitExceeded` if unquoted raw length `> MAX_NUMBER_LENGTH` or integer value `> MAX_DELETED_RETENTION_DAYS`).
   - Nested `{ ... }` blocks inside `deleted` MUST fail with `UnexpectedBlock`.
   - Any Field inside `deleted` whose directive name is not `block` MUST fail with `UnknownDirective`.
   - Each `block` entry takes `<block_id>` (`InvalidIdentifier` / `LimitExceeded`) followed by `<utc-timestamp>` (`1..2` unquoted tokens; `MissingDirectiveArgument` on `0` args; `UnexpectedToken` on `1` arg or `>= 4` args; `InvalidTimestamp` if any timestamp token is quoted or malformed).
   - Maximum `MAX_DELETED_RECORDS` (`4_096`) `block` entries (`LimitExceeded` on the 4,097th entry; `MAX_STMTS_PER_BLOCK` does not apply to `deleted`).
5. **Brace Delimiter and Nesting Rules (All Blocks):**
   - A statement line starting directly with `{` (no leading directive name) MUST fail with `InvalidDirectiveName`.
   - `{` MUST be separated from the preceding token by at least one horizontal whitespace character (`InvalidBlockHeader` if attached to a bare word, such as `block_type intro{`, `deleted 30{`, or `foo{bar`; `"foo"{` already fails in Stage 1 with `UnexpectedToken`).
   - Only optional horizontal whitespace and an optional `#` comment may follow `{` before the line terminator, or follow `}` before the line terminator or `EOF` (`UnexpectedToken` if non-comment tokens follow `{` or `}`, forbidding single-line `{ ... }` blocks; a `}` appearing after tokens on a Field line also fails with `UnexpectedToken`).
   - Opening `{` inside an Entity when already at `brace_depth == MAX_NESTING_DEPTH` (`8`) MUST fail with `LimitExceeded` (after checking attached `{` -> `InvalidBlockHeader`).
   - Reaching `EOF` while `brace_depth > 0` MUST fail with `UnclosedBlock`.
6. **Field Framing:**
   - Syntax: `<field_name> <arg1> [<arg2> ...]` (`1..=MAX_ARGS_PER_STMT` arguments).
   - A standalone identifier with zero arguments and no opening `{` MUST fail with `MissingDirectiveArgument` (except at depth `0` Statement 1 where bare `NOM` fails with `MissingVersionHeader`, and at depth `0` after Statement 1 where any root Field fails with `UnexpectedRootDirective`).

### 3.5 Formal Base Grammar (EBNF) (`NOM-GRAM-002`)

This grammar uses ISO EBNF notation (`{ X }` = zero or more `X`; `[ X ]` = optional `X`; `? ... ?` = prose terminal). Structural invariants beyond context-free syntax (such as `brace_depth <= 8`, `<entity_directive> != "deleted"`, unique flags/IDs, `retention-days <= 3650`, mandatory `created`/`modified`, and `NOM-VAL-002` bounds) are enforced normatively by `NOM-GRAM-001`, `NOM-ID-002`, and `NOM-VAL-001` to `NOM-VAL-002`.

```ebnf
(* Level 0: File Container *)
file             = { empty-line } version-header
                   { empty-line } entity-block
                   { empty-line } deleted-block
                   ( eof | ( newline { empty-line } [ trailing-empty ] eof ) ) ;

version-header   = { ws } "NOM" ws { ws } nom-version { ws } [ comment ] newline ;
nom-version      = "1.0.0" ;

(* Level 1: Single Entity Root Node (directive-name != "deleted", body brace-depth 1) *)
entity-block     = { ws } directive-name ws { ws } entity-id ws { ws } semver
                   { ws { ws } header-flag } ws { ws } "{" { ws } [ comment ] newline
                   { empty-line | entity-member }
                   { ws } "}" { ws } [ comment ] newline ;

entity-member    = field-stmt | block-node ;

(* Level 2: Recursive Block Node
   Top-Level Block: block-depth 1, header brace-depth 1, body brace-depth 2
   Nested Sub-Block: block-depth 2..7, header brace-depth 2..7, body brace-depth 3..8 *)
block-node       = { ws } directive-name ws { ws } block-id
                   { ws { ws } header-flag } ws { ws } "{" { ws } [ comment ] newline
                   { empty-line | block-member }
                   { ws } "}" { ws } [ comment ] newline ;

block-member     = field-stmt | block-node ;

(* Trailing Root Deleted Block (header brace-depth 0, body brace-depth 1, no nested blocks) *)
deleted-block    = { ws } "deleted" ws { ws } retention-days ws { ws } "{" { ws } [ comment ] newline
                   { empty-line | deleted-entry }
                   { ws } "}" { ws } [ comment ] ;

deleted-entry    = { ws } "block" ws { ws } block-id ws { ws } utc-timestamp { ws } [ comment ] newline ;
retention-days   = "1".."9" { digit } ; (* value 1..=3650 *)

(* Level 3: Single-Line Field Statement *)
field-stmt       = { ws } directive-name ws { ws } argument { ws { ws } argument } { ws } [ comment ] newline ;

(* Identifiers, Versions, Header Flags, Timestamps, and Lexical Tokens *)
directive-name   = dir-start { dir-continue } ;
header-flag      = directive-name ;
dir-start        = "a".."z" | "A".."Z" | "_" ;
dir-continue     = dir-start | "0".."9" | "-" ;

semver           = semver-int "." semver-int "." semver-int ;
semver-int       = "0" | ( "1".."9" { digit } ) ;

entity-id        = base62-random base62-time ;
base62-random    = base62-char base62-char base62-char base62-char base62-char base62-char ;
base62-time      = base62-char base62-char base62-char base62-char ;
base62-char      = "0".."9" | "A".."Z" | "a".."z" ;

block-id         = block-id-char { block-id-char } ; (* 1..=64 ASCII bytes *)
block-id-char    = "0".."9" | "A".."Z" | "a".."z" | "_" | "-" ;

utc-timestamp    = date [ ws { ws } clock ] ;
date             = digit digit digit digit "-" digit digit "-" digit digit ;
clock            = digit digit ":" digit digit [ ":" digit digit ] ;
digit            = "0".."9" ;

argument         = double-string | bare-word ;

bare-word        = bare-char { bare-char } ;
bare-char        = ? any UTF-8 scalar valid under NOM-LEX-001 except
                     ' ', '\t', '\r', '\n', non-ASCII Unicode whitespace (NOM-LEX-002),
                     '{', '}', '"', '#' ? ;

double-string    = '"' { double-char | escape-seq } '"' ;
double-char      = ? any UTF-8 scalar valid under NOM-LEX-001 except '"', '\\', '\r', '\n' ? ;
escape-seq       = "\\" ( '"' | "\\" | "n" | "r" | "t" ) ;

(* Whitespace, Comments, and Stream End *)
empty-line       = { ws } [ comment ] newline ;
trailing-empty   = ( ws { ws } [ comment ] ) | comment ;
comment          = "#" { ? any UTF-8 scalar valid under NOM-LEX-001 except '\r', '\n' ? } ;
ws               = " " | "\t" ;
newline          = "\n" | "\r\n" ;
eof              = ? end of UTF-8 byte stream ? ;
```

## 4. Universal Identifiers and Canonical Addressing

### 4.1 Hybrid Node Identifiers and Entity ID Generation (`NOM-ID-001`)

`NOM Base` uses a hybrid identifier design tailored to each scope's collision profile:

1. **Entity Identifier (`<entity_id>`, Vault-Wide, Mandatory Generated Base62):**
   - **Base62 Alphabet:** The `62` ASCII alphanumeric characters in canonical index order `0..61` (matching ascending ASCII order):
     `0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz` (`0-9`, `A-Z`, `a-z`).
   - **Syntax:** Exact 10-character unquoted Base62 bare word matching `[0-9A-Za-z]{10}` (`InvalidIdentifier` if quoted or malformed).
   - **Generation Algorithm (`<6xBase62Random><4xBase62Time>`):** Generate a new `<entity_id>` ONLY when creating a new Entity (never during read-only loading):
     1. **6-Character Cryptographic Random Segment (`<6xBase62Random>`):** Select `6` independent characters uniformly at random from the 62-character Base62 alphabet using a cryptographically secure random number generator (`62^6 = 56,800,235,584` combinations).
     2. **4-Character Rolling UTC Seconds Segment (`<4xBase62Time>`):** Compute `unixUtcSeconds = floor(nowUtcMilliseconds / 1000)` and non-negative Euclidean modulo `timeValue = ((unixUtcSeconds % 14776336) + 14776336) % 14776336` (`62^4 = 14,776,336`, spanning a rolling ~171-day cycle at 1-second resolution). Encode `timeValue` in Base62 as `4` characters, most significant digit first, left-padded with `0`.
     3. **Concatenation and Uniqueness Check:** Concatenate `<6xBase62Random><4xBase62Time>`. Reject any candidate already present in the Vault and retry until unique.
2. **Block Identifier (`<block_id>`, Sibling-Local, Safe ASCII):**
   - **Syntax:** Unquoted bare word of `1..=MAX_BLOCK_ID_LENGTH` (`64`) ASCII bytes matching `[A-Za-z0-9_-]{1,64}` (`InvalidIdentifier` if quoted or containing any character outside `[A-Za-z0-9_-]`, including `.`, `/`, `\`, `:`, whitespace, or non-ASCII; `LimitExceeded` if unquoted length `> 64` bytes).
   - **Case Sensitivity:** Exact case-sensitive ASCII byte equality (`Intro` and `intro`, or `4x9p2m` and `4X9p2m`, are distinct IDs).
   - **Authoring Defaults:** Authoring tools SHOULD generate compact collision-resistant Base62 `<block_id>` values (for example, `6` random Base62 characters, avoiding collisions with existing siblings and active `deleted` records) when creating blocks automatically, while hand-authored files and Layer 2 Entity Specifications may use any valid `[A-Za-z0-9_-]{1,64}` token (or tighten `<block_id>` further per Entity Specification).
3. **Read-Only Preservation and Lifetime Immutability:**
   - Loading a valid `.nom` file MUST preserve every existing `<entity_id>` and `<block_id>` verbatim and MUST NOT auto-generate or rewrite identifiers during parsing.
   - Both `<entity_id>` and `<block_id>` remain immutable across edits, file moves, renames, and synchronization.

### 4.2 Uniqueness Scopes (`NOM-ID-002`)

Identifier uniqueness is enforced at two distinct scopes:

1. **Entity Scope (Vault-Wide):** Within a Vault, no two `.nom` files may declare the same `<entity_id>`. Vault-level resolution MUST detect duplicate Entity IDs deterministically (`DuplicateEntityId`).
2. **Block Scope (Sibling-Local + Tombstone Disjointness):**
   - Within a single parent node (the Entity or a parent Block), every direct child Block MUST have a unique `<block_id>` (`DuplicateIdentifier` on duplicate sibling Block IDs, regardless of `<block_directive>`).
   - At Top-Level Block scope (direct children of the Entity), `<block_id>` MUST be unique across the union of live Top-Level Blocks and `deleted` records (`DuplicateIdentifier` if a `<block_id>` appears twice in `deleted` or simultaneously as a live Top-Level Block and a `deleted` entry).
   - Identical Block IDs under **different** parent nodes (different Entities, parent-vs-child nesting, or cousin sub-trees) are valid and unambiguous.

### 4.3 Canonical Node Addressing (`NOM-ADDR-001`)

Every live Entity and Block in a Vault has a unique, deterministic, rule-independent **Canonical Node Address** formed by joining its ancestor IDs from the root Entity down to the target node with `:` (`U+003A`):

```ebnf
node-address = entity-id { ":" block-id } ; (* 0..=7 block-id segments *)
```

Because `:` is forbidden inside both `<entity_id>` and `<block_id>` (`NOM-ID-001`), splitting a `<node-address>` on `:` yields a unique path from Entity to target node in `O(L)` time:

| Canonical Address | Target Node | Validity and Resolution Rule |
| :--- | :--- | :--- |
| `8jKaCdOkD2` | Entity `8jKaCdOkD2` | Valid; resolves if exactly one `.nom` file in the Vault declares Entity ID `8jKaCdOkD2`. |
| `8jKaCdOkD2:intro` | Top-Level Block `intro` inside Entity `8jKaCdOkD2` | Valid; resolves if `intro` is a live Top-Level Block of Entity `8jKaCdOkD2`. |
| `8jKaCdOkD2:intro:intro` | Sub-Block `intro` inside Top-Level Block `intro` | Valid; parent and child Block IDs may reuse the same string. |
| `4x9p2mOkD2:intro:intro` | Sub-Block `intro` inside Entity `4x9p2mOkD2` | Valid simultaneously with `8jKaCdOkD2:intro:intro` and uniquely distinguishable. |
| `8jKaCdOkD2:` or `8jKaCdOkD2::intro` or `bad_id` | Malformed address syntax | **Invalid** (`InvalidIdentifier`; `LimitExceeded` if a `<block_id>` segment exceeds `64` bytes or segment count exceeds `7` `<block_id>` segments). |
| Valid `<node-address>` targeting a missing node or a tombstoned Top-Level Block in `deleted` | Absent or tombstoned node | Valid syntax; resolves to **not found** (tombstoned records in `deleted` are never live targets). |
| Two files both declaring `<dir> 8jKaCdOkD2 <ver> { ... }` | Ambiguous Entity `8jKaCdOkD2` | **Invalid** (`DuplicateEntityId`). |
| Two sibling blocks `<dir1> A { ... }` and `<dir2> A { ... }` under the same parent | Ambiguous sibling `A` | **Invalid** (`DuplicateIdentifier`). |
| Live Top-Level Block `A` and `deleted` entry `block A <ts>` in the same file | Live/tombstone collision `A` | **Invalid** (`DuplicateIdentifier`). |

**Invariants of Canonical Addressing:**

1. **Filesystem Path Independence:** Moving or renaming a `.nom` file within a Vault changes only its filesystem path; canonical addresses targeting its Entity or Blocks remain valid.
2. **Directive-Type and Version Independence:** Canonical addresses contain only IDs, never directive names, header flags, or versions. Extending or upgrading Entity Specifications never invalidates existing addresses.
3. **Rule-Blind Resolution:** Any conforming Vault Address Resolver resolves every valid `<node-address>` purely from `NOM Base` without knowing any Entity Specification.

## 5. Base Primitives, Validation, and Resource Bounds

### 5.1 Base Value Primitives (`NOM-TYPE-001`)

To remain rule-blind, `NOM Base` interprets only the minimal primitives required for file/entity versioning, timestamps, and retention days; all other Field arguments and header flags remain preserved as typed lexical tokens (`BareWord` or `QuotedString`) for external Entity Specifications:

- **Byte vs. Scalar Length Measurement:** Every length bound defined in `NOM Base` (`MAX_FILE_BYTES`, `MAX_TOKEN_BYTES`, `MAX_BLOCK_ID_LENGTH`, `MAX_VERSION_LENGTH`, `MAX_NUMBER_LENGTH`) measures raw UTF-8 bytes. When an external Layer 2 Entity Specification defines a character-length bound on decoded string content, it MUST measure **decoded Unicode scalar values** (`U+0000..U+10FFFF` excluding UTF-16 surrogates `U+D800..U+DFFF`) without applying `NFC`/`NFD` normalization.
- **Semantic Version (`<semver>`):** Unquoted bare word `<MAJOR>.<MINOR>.<PATCH>` (`<= MAX_VERSION_LENGTH = 32` ASCII bytes) where each segment is a canonical non-negative ASCII decimal digit string (`0` or `[1-9][0-9]*` without leading zeros). Segments are validated and preserved as canonical strings bounded only by `MAX_VERSION_LENGTH` (not truncated to fixed 32-bit or 64-bit integers). Used by `NOM <version>` (restricted to `1.0.0`) and Entity `<entity_version>` (any syntactically valid `<MAJOR>.<MINOR>.<PATCH>` at Layer 1).
- **Retention Days (`<retention_days>`):** Unquoted canonical positive ASCII integer (`[1-9][0-9]*`, no sign, no leading zeros) in `1..=MAX_DELETED_RETENTION_DAYS` (`3_650`, 1 to 4 ASCII digits; pre-parse raw byte ceiling `MAX_NUMBER_LENGTH = 24`). Used exclusively on the root `deleted <retention_days> {` header (`InvalidNumber` if quoted; `LimitExceeded` if unquoted raw length `> 24`; `InvalidNumber` if `0`, signed, leading-zero, or non-integer; `LimitExceeded` if value `> 3_650`).
- **UTC Timestamp (`<utc-timestamp>`):** Proleptic Gregorian calendar UTC instant written as `1` or `2` unquoted bare words (space/tab-separated; ISO-8601 `T` separator, `Z`, numeric zone offsets, fractional seconds, and leap second `60` are rejected), used by Entity `created`/`modified`, Top-Level Block `created`/`modified`, and `deleted` `block` records:
  - `YYYY-MM-DD` (defaults clock to `00:00:00`), or
  - `YYYY-MM-DD HH:MM[:SS]` (omitted `:SS` defaults to `:00`).
  - Valid calendar range: `0001-01-01 00:00:00` through `9999-12-31 23:59:59` UTC inclusive (`month` `01..=12`, `day` `01..=days_in_month(year, month)`, `hour` `00..=23`, `minute` `00..=59`, `second` `00..=59`), honoring proleptic Gregorian leap-year rules (`divisible by 4`, except century years not `divisible by 400`). Parsing performs zero time-zone conversion, and all timestamp arithmetic uses uniform `86_400`-second days without leap seconds. Any quoted timestamp token, malformed date/clock, or out-of-range instant MUST fail with `InvalidTimestamp`.

### 5.2 Validation Contract and Deterministic Error Precedence (`NOM-VAL-001`)

A conforming Base Reader MUST reject invalid `.nom` input deterministically with a structured error code ([Appendix A.1](#a1-base-error-codes-nom-err-001)) paired with 1-based `(line, column)` coordinates:

- **Coordinate Definition:** `line` is the 1-based physical line number (`1` initially, incremented by `1` after each `LF` or `CRLF`); `column` is the 1-based **UTF-8 byte offset** within the current physical line (well-defined even on ill-formed UTF-8 bytes).
- **Anchor Coordinates:** Pre-scan `MAX_FILE_BYTES` rejection and empty-file `MissingVersionHeader` report `(1, 1)`. EOF-triggered errors (`UnclosedBlock`, `MissingEntity` at EOF, `MissingDeletedBlock` at EOF, EOF `UnterminatedString`) report the EOF `(line, column)`. Block-closure errors (`MissingRequiredDirective`, `modified < created` `InvalidTimestamp`) report the closing `}` `(line, column)`. `DuplicateEntityId` reports the conflicting Entity header coordinates alongside its file identity. In-memory Canonical Serializer errors without an input byte stream report `(1, 1)`.

Validation executes in a single forward `O(N)` pass, failing at the **earliest invalid byte, token, statement, or closing `}`**. When multiple rules apply to the same byte, token, or statement, evaluate checks in this exact precedence order:

1. **Pre-Scan Gate (`MAX_FILE_BYTES`):** Reject inputs exceeding `MAX_FILE_BYTES` (`4_194_304` bytes) with `LimitExceeded` before reading or buffering byte `4_194_305`.
2. **Stage 1: Streaming Lexical, Security, and Token-Bound Gate:** Enforce `MAX_LINE_COUNT` before starting line `65_537` and `MAX_TOKEN_BYTES` before reading byte `65_537` of any bare-word or quoted string token (`LimitExceeded`). Validate UTF-8 encoding, `U+FEFF` prohibition, null bytes, disallowed C0/C1 controls, Unicode BiDi overrides/isolates, standalone `CR` outside `"..."`, non-ASCII Unicode whitespace outside `"..."`/comments, and attached `"` (`UnexpectedToken`); raw `\r`/`\n`/`EOF` before closing `"` (`UnterminatedString`); and backslash escapes (`InvalidEscapeSequence`).
3. **Stage 2: Structural Framing and Statement-Bound Gate (Per Statement):** Enforce `MAX_ARGS_PER_STMT` before scanning token `65` after `<directive_name>` (`LimitExceeded`). Then verify:
   - Statement 1 `NOM 1.0.0` (`MissingVersionHeader` / `UnsupportedVersion`);
   - unmatched `}` at open-brace depth `0` (`UnexpectedClosingBrace`);
   - depth-`0` root sequence (`MissingEntity`, `MultipleEntities`, `MissingDeletedBlock`, `DuplicateDirective`, `UnexpectedRootDirective`);
   - leading directive name syntax (`InvalidDirectiveName`, including lines starting directly with `{` or `"`);
   - attached `{` without preceding horizontal whitespace (`InvalidBlockHeader`);
   - nested `{ ... }` block inside `deleted` (`UnexpectedBlock`), or `brace_depth == MAX_NESTING_DEPTH` inside Entity (`LimitExceeded`), or `MAX_BLOCKS_PER_FILE` / `MAX_STMTS_PER_BLOCK` / `MAX_DELETED_RECORDS` before allocating element `N + 1` (`LimitExceeded`);
   - trailing non-comment tokens after `{` or `}`, or stray `}` on a Field line (`UnexpectedToken`);
   - block header required argument count and unique identifier-only `<header_flag>` tokens (`InvalidBlockHeader`);
   - non-`block` Field inside `deleted` (`UnknownDirective`);
   - zero-argument Field (`MissingDirectiveArgument`);
   - unclosed blocks at `EOF` (`UnclosedBlock`).
4. **Stage 3: Base Identity, Version, Retention, Timestamp, and Intra-File Uniqueness Gate:**
   - `<entity_id>`: exact 10-char Base62 bare word (`InvalidIdentifier`).
   - `<block_id>`: unquoted bare word (`InvalidIdentifier` if quoted), length `<= MAX_BLOCK_ID_LENGTH` (`LimitExceeded`), safe-ASCII charset `[A-Za-z0-9_-]` (`InvalidIdentifier`).
   - `<entity_version>`: unquoted bare word (`InvalidVersion` if quoted), length `<= MAX_VERSION_LENGTH` (`LimitExceeded`), `<MAJOR>.<MINOR>.<PATCH>` syntax (`InvalidVersion`).
   - `<retention_days>`: unquoted bare word (`InvalidNumber` if quoted), length `<= MAX_NUMBER_LENGTH` (`LimitExceeded`), canonical positive integer `[1-9][0-9]*` (`InvalidNumber`), value `<= MAX_DELETED_RETENTION_DAYS` (`LimitExceeded`).
   - Entity and Top-Level Block `created`/`modified` Fields: check duplicate singleton first (`DuplicateDirective`), then argument count (`UnexpectedToken` on `>= 3` args), then unquoted valid UTC timestamp (`InvalidTimestamp`).
   - `deleted` `block` entries: check argument count (`UnexpectedToken` on `1` arg or `>= 4` args), then `<block_id>` (`InvalidIdentifier` / `LimitExceeded`), then unquoted valid UTC timestamp (`InvalidTimestamp`).
   - Intra-file Block ID uniqueness on each Block header and `deleted` `block` entry (`DuplicateIdentifier`).
   - On Entity or Top-Level Block closing `}`: verify both `created` and `modified` are present (`MissingRequiredDirective`), then `modified >= created` (`InvalidTimestamp`).
5. **Stage 4: Vault-Wide and Layer 2 Checks (Outside Single-File Base Decoding):**
   - Vault Address Resolver enforces vault-wide Entity ID uniqueness (`DuplicateEntityId`) and resolves `<node-address>` targets.
   - Entity-Spec Validators (when an external Entity Specification matches `(<entity_directive>, <entity_version>)`) apply Layer 2 semantic checks without altering Stage 1 to 3 verdicts.

### 5.3 Base Resource Bounds (`NOM-VAL-002`)

Enforce every resource bound below **before** allocating the `(N+1)`-th element (`LimitExceeded` on violation). External Entity Specifications MAY tighten bounds further, never relax base ceilings:

| Bound Name | Limit | Scope and Counting Rule |
| :--- | :--- | :--- |
| `MAX_FILE_BYTES` | `4_194_304` (`4 MiB`) | Maximum input or canonical serialized `.nom` file size in UTF-8 bytes. |
| `MAX_LINE_COUNT` | `65_536` | Maximum physical lines per `.nom` file (input or canonical output), including blank and comment lines, counted as `(count of LF/CRLF terminators) + (1 if non-empty bytes follow the final terminator, else 0)`. |
| `MAX_NESTING_DEPTH` | `8` | Maximum open `{ ... }` brace nesting depth (`0` File, `1` Entity body or `deleted` body, `2` Top-Level Block body, `3..=8` nested Sub-Block bodies; at most `7` Block levels inside the Entity). |
| `MAX_BLOCKS_PER_FILE` | `4_096` | Maximum total Block nodes inside the Entity (Top-Level Blocks plus all nested Sub-Blocks). |
| `MAX_STMTS_PER_BLOCK` | `2_048` | Maximum direct child statements (base `created`/`modified` Fields, non-base Fields, and direct child Blocks) inside the Entity or any Block inside the Entity. Does not apply to the root `deleted` block. |
| `MAX_DELETED_RECORDS` | `4_096` | Maximum `block` tombstone entries inside the root `deleted` block. |
| `MAX_DELETED_RETENTION_DAYS` | `3_650` | Maximum `<retention_days>` integer on `deleted <retention_days> {` (`1..=3650`, default `30`). |
| `MAX_ARGS_PER_STMT` | `64` | Maximum arguments on any Field statement, or header tokens following `<directive_name>` before `{` or line end on `NOM`, Entity, Block, or `deleted` headers. |
| `MAX_BLOCK_ID_LENGTH` | `64` | Maximum raw ASCII byte length of any `<block_id>` (`1..=64`). (`<entity_id>` is fixed at exactly `10` ASCII bytes.) |
| `MAX_VERSION_LENGTH` | `32` | Maximum raw ASCII byte length of `<entity_version>` (`<MAJOR>.<MINOR>.<PATCH>`). |
| `MAX_NUMBER_LENGTH` | `24` | Maximum raw ASCII byte length of a base integer token (`<retention_days>`) before integer parsing. |
| `MAX_TOKEN_BYTES` | `65_536` (`64 KiB`) | Maximum raw UTF-8 byte length of a single bare-word token or double-quoted string token (including the two enclosing `"` bytes on quoted strings). |

## 6. Canonical Base Serialization

### 6.1 Canonical Serialization Contract (`NOM-SER-001`)

Two independently implemented Canonical Serializers MUST emit **byte-for-byte identical UTF-8 output** for the same decoded base model:

- Re-parsing canonical output MUST reproduce an equal base model (`NOM-MODEL-003`) with identical Entity ID, Block IDs, Entity version, header flags, canonical addresses, `created`/`modified` timestamps, and `deleted` state.
- Before publication, the Canonical Serializer MUST validate both the input model and the complete serialized UTF-8 byte stream against **all `NOM-VAL-001` and `NOM-VAL-002` rules** (rejecting invalid in-memory values such as disallowed control characters, invalid `BareWord` characters, duplicate IDs, or `modified < created` with their corresponding `NOM-ERR-001` code, and failing with `LimitExceeded` without truncating data if canonical escaping or indentation causes any `NOM-VAL-002` bound to be exceeded).

### 6.2 Byte-Level Formatting (`NOM-SER-002`)

Every Canonical Serializer MUST obey these exact byte-level rules:

1. **UTF-8, Comments, and Line Terminators:**
   - Encode in UTF-8 **without** a BOM.
   - Emit **zero `#` comments** anywhere in canonical output.
   - Terminate every line (including the final closing `}` of `deleted`) with a single `LF` (`\n`), with zero trailing spaces (`0x20`) or tabs (`0x09`).
2. **Root Layout and Blank-Line Placement:**
   - Emit `NOM 1.0.0\n` at byte offset `0` with zero preceding blank lines.
   - Emit exactly one blank line (`\n`) between `NOM 1.0.0` and the root Entity header `<entity_directive> <entity_id> <entity_version>[ <flag>...] {`.
   - Inside the Entity body, precede every Top-Level Block with exactly one blank line (`\n`) (zero leading blank line immediately after `{`, zero trailing blank line immediately before `}`).
   - Emit **zero blank lines** inside Top-Level Block bodies, inside nested Sub-Block bodies, or inside `deleted`.
   - Emit exactly one blank line (`\n`) between the Entity's closing `}` and the mandatory trailing `deleted <retention_days> {` header. Always emit the `deleted` block even when empty: `deleted <retention_days> {\n}\n` for `0` entries (zero blank lines inside).
3. **Indentation and Single-Space Separation:**
   - Indent every line with **`4 * open_brace_depth` ASCII spaces (`0x20`)**, where each block's header and matching closing `}` sit at the enclosing `open_brace_depth` and its body statements sit at `open_brace_depth + 1` (`0` spaces at depth `0` for `NOM 1.0.0`, Entity header/closer, and `deleted` header/closer; `4` spaces at depth `1` for direct Entity Fields, Top-Level Block headers/closers, and `deleted` entries; `8` spaces at depth `2` for Top-Level Block children and first-level Sub-Block headers/closers; `12..=32` spaces at depths `3..=8` for deeper Sub-Block bodies). Never emit `\t` for indentation.
   - Separate every token (directive name, ID, version, retention days, header flags, opening `{`, arguments) by **exactly `1` ASCII space (`0x20`)**. Perform zero dynamic column alignment.
4. **String Escaping and Timestamp Precision:**
   - Emit all `QuotedString` arguments using double quotes `"..."`, escaping **only** `"` (`\"`), `\` (`\\`), `LF` (`\n`), `CR` (`\r`), and `HT` (`\t`), emitting all other decoded Unicode scalar values unescaped without Unicode normalization.
   - Emit `BareWord` arguments and `<header_flag>` tokens verbatim.
   - Emit all base UTC timestamps (Entity `created`/`modified`, Top-Level Block `created`/`modified`, and `deleted` entry timestamps) uniformly as **`YYYY-MM-DD HH:MM:SS`** (`19` ASCII characters, zero-padded seconds).

### 6.3 Statement and Flag Order Preservation (`NOM-SER-003`)

- **Inside the Entity:** Emit `created YYYY-MM-DD HH:MM:SS` first, `modified YYYY-MM-DD HH:MM:SS` second, then remaining direct Entity Fields in declared order, then Top-Level Blocks in declared logical order.
- **Inside each Top-Level Block:** Emit `created YYYY-MM-DD HH:MM:SS` first, `modified YYYY-MM-DD HH:MM:SS` second, then all remaining Fields and nested Sub-Blocks in declared order.
- **Inside each Nested Sub-Block:** Emit all Fields and further nested Sub-Blocks in declared order.
- **Inside `deleted`:** Always emit `block <block_id> YYYY-MM-DD HH:MM:SS` entries sorted by ascending ASCII `<block_id>`.
- **Header Flags and Layer 2 Ordering:** Layer 1 canonical serialization preserves declared `<header_flag>` order, direct Entity Field order, Top-Level Block order, and Block child order verbatim. An external Layer 2 Entity Specification MAY define a deterministic canonical order for header flags or non-base Fields/Sub-Blocks applied during Layer 2 normalization (never altering Layer 1 structural equality or Layer 1 reconciliation tie-breaking); Top-Level Block order remains user/sync-ordered unless an Entity Specification explicitly specifies a derived deterministic order and disables manual reordering for that entity type.

## Part B: Base-Level Synchronization and Revisions

Part B defines the synchronization boundaries, `created`/`modified` revision rules, `deleted` tombstone lifecycle, and deterministic reconciliation pipeline at the format level, independent of any concrete storage engine or network protocol.

## 7. Sync Boundaries, Revisions, Tombstones, and Reconciliation

### 7.1 Dual Sync Granularity: Entity Metadata/Order vs. Top-Level Block Content (`NOM-SYNC-001`)

Synchronization inside a `.nom` file operates across three decoupled layers within the single Entity file:

1. **Top-Level Block Content (Level 2a, Primary Content Sync Unit):** Each Top-Level Block is reconciled independently by `<block_id>` using its own `created` and `modified` timestamps. Nested Sub-Blocks (Level 2b) and Block Fields (Level 3) belong strictly to their enclosing Top-Level Block.
2. **Entity-Level Metadata and Top-Level Block List (Level 1):** The Entity's `<entity_version>`, header flags, direct Entity Fields, and the ordered list of live Top-Level Block IDs (additions, removals, and reordering) are tracked by the Entity's own `created` and `modified` timestamps.
   - **Strict Isolation Invariant:** Editing content, flags, Fields, or nested Sub-Blocks **inside** an existing Top-Level Block MUST NOT advance Entity `modified`. Conversely, editing direct Entity metadata or adding, removing, or reordering Top-Level Blocks advances Entity `modified` and MUST NOT advance any other live Top-Level Block's `modified`.
3. **Tombstone Container (`deleted <retention_days> { ... }`):** Tracks recently deleted Top-Level Block IDs and deletion timestamps across devices. Changing `<retention_days>` or save-time expiry pruning of `deleted` entries MUST NOT advance Entity `modified` or any live Top-Level Block's `modified`.

### 7.2 The `created` and `modified` Revision Elements (`NOM-SYNC-002`)

Both the **Entity** and every **Top-Level Block** carry mandatory singleton `created` and `modified` UTC timestamp Fields satisfying `modified >= created` (`NOM-TYPE-001`). Any timestamp advancement (`+ 1 second`) that overflows `9999-12-31 23:59:59` UTC MUST fail with `InvalidTimestamp`.

1. **Creation:** When creating a new Entity or Top-Level Block, set `created = now_utc` and `modified = created`. Ordinary edits MUST NEVER alter `created`.
2. **Entity-Level Mutation Bubbling:** Any change to `<entity_version>`, Entity header flags, direct Entity Fields, or the Entity's ordered list of Top-Level Blocks (adding, removing, or reordering Top-Level Blocks) MUST advance Entity `modified`:
   ```text
   new_modified = max(now_utc, previous_modified + 1 second, created)
   ```
3. **Top-Level Block Sub-Tree Mutation Bubbling:** Any change to a Top-Level Block's `<block_directive>`, header flags, direct Fields, or any nested Sub-Block (including Sub-Block directives, flags, Fields, additions, removals, or reordering at any nesting depth) MUST advance that enclosing Top-Level Block's `modified`:
   ```text
   new_modified = max(now_utc, previous_modified + 1 second, created)
   ```
4. **Deterministic Merge Revision (Clock-Free):** Given reconciled inputs `{L, R}` (either the two Entity states or the two versions of a surviving Top-Level Block present in both `L` and `R`), let `M = max(L.modified, R.modified)` and let `merged_state` be the reconciled normalized state (`(version, flags, direct_fields, created, block_order)` for the Entity; `(directive, id, flags, created, children)` for a Top-Level Block):
   - **Idempotence and Unchanged-Winner Preservation:** If every input `X in {L, R}` satisfying `X.modified == M` has the same normalized state as `merged_state` AND `M >= merged_state.created`, preserve `M` unchanged without reading wall-clock time.
   - **Divergence or Synthesis Advancement:** Otherwise, set without reading wall-clock time:
     ```text
     merged_modified = max(M + 1 second, merged_state.created)
     ```
5. **Sub-Block Neutrality:** Nested Sub-Blocks carry no base `created` or `modified` tracking; any `created` or `modified` Field inside a Sub-Block is treated strictly as ordinary Layer 2 data.

### 7.3 The `deleted` Tombstone Lifecycle and Save-Time Expiry Pruning (`NOM-SYNC-003`)

Every `.nom` file ends with `deleted <retention_days> { ... }` (`1..=3650`, default `30` on newly created files):

1. **Recording a Top-Level Block Deletion:** When a live Top-Level Block `<block_id>` is deleted, remove the live block from the Entity, advance Entity `modified` (`NOM-SYNC-002` Step 2), and insert `block <block_id> <deleted_at>` into `deleted`, where:
   ```text
   deleted_at = max(now_utc, block.modified + 1 second)
   ```
   (failing with `InvalidTimestamp` if `block.modified + 1 second` overflows `9999-12-31 23:59:59` UTC).
2. **Expiry Condition and Save-Time Pruning (Never on Read-Only Load):**
   - Read-only loading (`NOM-MODEL-001`) MUST preserve all `deleted` records verbatim regardless of age.
   - At explicit instant `now_utc`, a `deleted` entry is **expired** if and only if (in proleptic Gregorian UTC seconds on uniform `86_400`-second days):
     ```text
     now_utc - deleted_at >= retention_days * 86_400 seconds
     ```
     and **active (non-expired)** otherwise (including when `deleted_at > now_utc`).
   - During save, mutation, or sync publication at `now_utc`, remove every expired entry from `deleted` without advancing Entity or Block `modified`.
   - Once an entry has expired (or been pruned from `deleted`), any older offline copy still carrying that Top-Level Block is no longer suppressed by a tombstone and reconciles as a newly added block during synchronization.
3. **No ID Reuse Against Active Tombstones:** Authoring tools creating a new Top-Level Block MUST NOT assign a `<block_id>` currently present in `deleted` (manual reuse of a tombstoned `<block_id>` requires removing it from `deleted` first; simultaneous presence fails with `DuplicateIdentifier`).

### 7.4 Deterministic Reconciliation Pipeline (`NOM-SYNC-004`)

Reconciliation is a pure function:

```text
reconcile(B?, L, R, now_utc, resolutions?) -> Reconciled(FileNode) | EntityMismatch | DeletionConflict(block_ids) | Error
```

Given an optional common baseline `B`, local snapshot `L`, remote snapshot `R`, explicit UTC instant `now_utc`, and optional user conflict resolutions `resolutions`, a conforming Reconciler executes the six commutative steps below (`reconcile(B, L, R, now_utc, resolutions) == reconcile(B, R, L, now_utc, resolutions)`):

1. **Step 1: Identity Gate:**
   - Verify `L.entity.id == R.entity.id` and `L.entity.directive == R.entity.directive` (and matching `B.entity.id` and `B.entity.directive` when `B` is present). Abort without modifying storage with `EntityMismatch` if either differs.
2. **Step 2: Retention, Active Tombstone Combination, and `DeletionConflict` Screening:**
   - **Retention Days:** Reconcile `retentionDays` via three-way baseline `B` (`L == R -> L`, `L == B -> R`, `R == B -> L`); on concurrent divergence or absent `B`, take `max(L.retentionDays, R.retentionDays)` (fail-safe: never shorten retention silently).
   - **Active Tombstone Filtering:** Using the reconciled `retentionDays` and `now_utc`, discard expired tombstones from `L.deleted` and `R.deleted` per `NOM-SYNC-003` Step 2 so expired tombstones neither delete live blocks nor trigger `DeletionConflict`.
   - **Combined Active Tombstones:** Union the active tombstones of `L` and `R` by `<block_id>`, keeping the later UTC `deleted_at` when both sides contain the same `<block_id>`. If a block present in `B` is absent from one side's live blocks and absent from its active `deleted` records (for example after expiry pruning), do not synthesize a tombstone: the surviving side's live block is preserved per `NOM-SYNC-003` Step 2.
   - **Live vs. Active Tombstone Screening:** For every `<block_id>` live on one side (`S`) and present in the opposing side's active `deleted` (`T`, with timestamp `T.deleted_at`):
     1. If `B` is present, `B.deleted` contains `<block_id>` with `B.deleted[id] == T.deleted_at`, and `S[id].modified > T.deleted_at` -> live block wins cleanly (opposing side did not issue a newer deletion; retain `S[id]` and remove `<block_id>` from combined `deleted`).
     2. Else if `B` contains live `<block_id>`, `S[id]`'s normalized content `(directive, id, flags, children)` equals `B[id]`'s normalized content, AND `S[id].modified <= T.deleted_at` -> deletion wins cleanly (discard live copy, retain tombstone `T`).
     3. Else if `B` is absent AND `S[id].modified <= T.deleted_at` -> deletion wins cleanly (discard live copy, retain tombstone `T`).
     4. Otherwise -> `<block_id>` is in **`DeletionConflict`**:
        - If `resolutions` supplies a decision for `<block_id>`:
          - **`Delete`:** Discard live copy and retain tombstone with `deleted_at = max(now_utc, S[id].modified + 1s, T.deleted_at + 1s)` (`InvalidTimestamp` on overflow).
          - **`Keep`:** Retain live copy with `modified = max(now_utc, S[id].modified + 1s, T.deleted_at + 1s)` (`InvalidTimestamp` on overflow) and remove `<block_id>` from combined `deleted`.
        - If `resolutions` lacks a decision for one or more conflicting `<block_id>`s: finish screening all blocks, withhold publication, and return `DeletionConflict` listing **all** unresolved conflicting `<block_id>`s sorted by ascending ASCII `<block_id>`.
3. **Step 3: Entity Metadata Reconciliation (`version`, `flags`, Direct Fields):**
   - Entity metadata uses whole-metadata reconciliation (no Layer 2 direct-Field merge hook). Compare `meta = (version, flags, direct_fields)` across `L` and `R` (and `B` when present), excluding `created` and `modified`:
     - If `L.meta == R.meta`: keep `L.meta`. Set `Entity.created` to `B.entity.created` when `B` is present; else to `L.entity.created` if `L.entity.modified > R.entity.modified`, `R.entity.created` if `R.entity.modified > L.entity.modified`, or `min(L.entity.created, R.entity.created)` if equal.
     - Else if `B` is present and `L.meta == B.meta`: keep `R.meta` and `B.entity.created`.
     - Else if `B` is present and `R.meta == B.meta`: keep `L.meta` and `B.entity.created`.
     - Else (concurrent divergence, or `B` absent with `L.meta != R.meta`): select Entity metadata winner `W_E` by:
       1. Later `Entity.modified` UTC timestamp.
       2. Equal `Entity.modified`: lexicographically greater unsigned UTF-8 bytes of the canonical `NOM-SER-002` serialization of the Entity with `blocks = []` and the `modified` Field line omitted (from the depth-`0` header through and including the depth-`0` closing `}\n`, using base declared order without Layer 2 reordering).
       Keep `W_E.meta`, and set `Entity.created` to `B.entity.created` when `B` is present, else `W_E.entity.created`.
4. **Step 4: Independent Surviving Top-Level Block Content Reconciliation:**
   - For each surviving Top-Level Block `<block_id>` present on only one side (including blocks kept via `Keep` resolution or surviving after tombstone expiry): preserve verbatim (with the `Keep`-updated `modified` if resolved in Step 2).
   - For each surviving Top-Level Block `<block_id>` present on both `L` and `R`, let `payload = (directive, id, flags, children)` (excluding `created` and `modified`):
     - **Fast paths:**
       - If `L[id].payload == R[id].payload`: keep `L[id].payload`. Set `block.created` to `B[id].created` if `B` contains live `<block_id>`, else from the side with later `block.modified` (tie-breaking with `min(L[id].created, R[id].created)`).
       - Else if `B` contains live `<block_id>` and `L[id].payload == B[id].payload`: keep `R[id].payload` and `B[id].created`.
       - Else if `B` contains live `<block_id>` and `R[id].payload == B[id].payload`: keep `L[id].payload` and `B[id].created`.
     - **Concurrent modification (both differ from `B[id]`, or `B` lacks live `<block_id>` and `L[id].payload != R[id].payload`):**
       - First determine rule-blind winner `W` by:
         1. Later `block.modified` UTC timestamp.
         2. Equal `block.modified`: lexicographically greater unsigned UTF-8 bytes of the canonical `NOM-SER-002` serialization of the Top-Level Block at open-brace depth `1` (4-space header through and including the 4-space closing `}\n`), omitting the `modified` Field line and using base declared order without Layer 2 reordering.
       - Preserve `block.created` from `B[id]` if `B` contains live `<block_id>`, else from `W`.
       - **With Active Layer 2 Entity-Spec Merge Rule:** If an active external Entity Specification defines a block-internal merge rule for `<block_directive>` AND `L[id].directive == R[id].directive`, delegate payload merging to that rule (`NOM-EXT-003` Step 5).
       - **Rule-Blind Base Fallback (Default / Directive Mismatch / Graceful Degradation):** Keep `W`'s payload.
     - Assign final `block.modified` via `NOM-SYNC-002` Step 4.
5. **Step 5: Surviving Top-Level Block Order Reconciliation:**
   - Let `S` be the set of surviving live Top-Level Block IDs after Steps 2 and 4 (`S ⊆ L ∪ R`). For any snapshot `X`, let `X_S` denote the ordered list of IDs in `X.entity.blocks` filtered to `S`.
   - Define `compare_order(A, C)` as element-by-element unsigned ASCII lexicographical comparison of ordered `<block_id>` lists (at the first index where `A[i] != C[i]`, compare unsigned ASCII bytes; if one list is a strict prefix of the other, the longer list is greater).
   - Select `base_order`:
     1. If `L_S == R_S`: `base_order = L_S`.
     2. Else if `B` is present: let `L_reordered = ((L_S filtered to B) != (B_S filtered to L))` and `R_reordered = ((R_S filtered to B) != (B_S filtered to R))`:
        - If `R_reordered` and not `L_reordered`: `base_order = R_S` (only `R` reordered).
        - Else if `L_reordered` and not `R_reordered`: `base_order = L_S` (only `L` reordered).
        - Else if not `L_reordered` and not `R_reordered`:
          - If `L_S` contains all IDs in `S` and `R_S` does not: `base_order = L_S` (preserves `L`'s exact positions for newly added or kept blocks).
          - Else if `R_S` contains all IDs in `S` and `L_S` does not: `base_order = R_S` (preserves `R`'s exact positions for newly added or kept blocks).
          - Else: select winner `W_ord` by later `Entity.modified` (tie-breaking by greater `compare_order(L_S, R_S)`), and set `base_order = W_ord_S`.
        - Else (both `L` and `R` reordered): select winner `W_ord` by later `Entity.modified` (tie-breaking by greater `compare_order(L_S, R_S)`), and set `base_order = W_ord_S`.
     3. Else (`B` absent and `L_S != R_S`): select winner `W_ord` by later `Entity.modified` (tie-breaking by greater `compare_order(L_S, R_S)`), and set `base_order = W_ord_S`.
   - Construct `final_order` from `base_order` by appending all remaining IDs in `S` not yet placed in `base_order`, sorted deterministically by ascending `(block.created, block_id)` (guaranteeing `final_order` is always a permutation of all IDs in `S`).
   - Assign final `Entity.modified` via `NOM-SYNC-002` Step 4 using normalized Entity state `(version, flags, direct_fields, created, final_order)` (never bumping `Entity.modified` solely because Top-Level Block content changed).
6. **Step 6: Complete Candidate Validation:**
   - Validate the complete reconciled `FileNode` and its canonical serialized UTF-8 output against all `NOM-VAL-001` and `NOM-VAL-002` rules before publication; abort without mutation on any error (for example `LimitExceeded` if combined blocks exceed `MAX_BLOCKS_PER_FILE` or canonical bytes exceed `MAX_FILE_BYTES`).

### 7.5 Transport and Storage Independence (`NOM-SYNC-005`)

- Reconciliation is a pure, side-effect-free function over explicit inputs `(B?, L, R, now_utc, resolutions?)` producing either a validated canonical `NOM 1.0.0` candidate or a structured conflict/error outcome.
- This specification imposes no requirement on how a host system implements local file locking, atomic disk writes, baseline persistence, or network transport protocols. Those bindings belong to separate transport/storage profiles external to `NOM Base`.

## Part C: Separation of NOM Base and Entity Specifications

Part C defines the contract between `NOM Base` (Layer 1) and all higher-level Entity Specifications (Layer 2).

## 8. Layering, Graceful Degradation, and Extension Boundaries

### 8.1 NOM Base vs. External Entity Specifications (`NOM-EXT-001`)

| Concern | Layer 1: NOM Base (This Specification) | Layer 2: External Entity Specifications (Separate Documents) |
| :--- | :--- | :--- |
| **Encoding, Security & Lexical Tokens** | Defined normatively (`NOM-LEX-001` to `NOM-LEX-003`; double-quoted strings only). | Inherited unchanged. |
| **Four-Level Hierarchy, Prefixes & `deleted`** | Defined normatively (`NOM-MODEL-002`, `NOM-GRAM-001`): `NOM 1.0.0`, Entity `<name> <entity_id> <version> [<flag>...]`, Block `<name> <block_id> [<flag>...]`, trailing `deleted <days>`. | Defines concrete Entity, Block, flag, and Field vocabularies, Entity version semantics, and permitted nesting shapes. |
| **Identifiers & Canonical Addressing** | Defined normatively (`NOM-ID-001` to `NOM-ADDR-001`): 10-char Base62 `<entity_id>`, safe-ASCII `[A-Za-z0-9_-]{1,64}` `<block_id>`, `<entity_id>[:<block_id>]*` (`0..=7` block segments). | Inherited unchanged; may tighten `<block_id>` constraints and specify reference syntax targeting `<node-address>` values. |
| **Field Types & Cardinality** | Preserves header flags and Field tokens (`BareWord` / `QuotedString`); enforces `NOM 1.0.0`, `<entity_version>`, Entity and Top-Level Block `created`/`modified` (`modified >= created`), and `deleted` entries. Ignores `created`/`modified` inside Sub-Blocks. | Defines required/optional domain Fields, header flags, multiplicity, value types, decoded Unicode scalar length bounds, inline syntax, defaults, and cross-node invariants. |
| **Resource Bounds** | Defines absolute base ceilings (`NOM-VAL-002`). | May tighten bounds per Entity, Block, or Field. |
| **Synchronization** | Dual Entity/Top-Level Block sync, block-order merge, `deleted <days>` tombstones, `DeletionConflict`, and deterministic fallback (`NOM-SYNC-001` to `NOM-SYNC-004`). | May define specialized block-internal merge rules for specific `<block_directive>` types. |

Each concrete entity type (such as `document`, `template`, `ruleset`, or any other domain or meta-schema entity) is specified in its own Layer 2 document and NEVER hardcoded into Layer 1.

### 8.2 Graceful Degradation (`NOM-EXT-002`)

Any conforming Base Reader, Canonical Serializer, Vault Address Resolver, or Reconciler MUST process any Layer-1-valid `.nom` file even when no Layer 2 Entity Specification is available for its `(<entity_directive>, <entity_version>)`, header flags, or `<block_directive>` names:

- Parsing MUST succeed without dropping unknown directives, header flags, Blocks, or Fields.
- Canonical node addresses (`<entity_id>[:<block_id>]*`) MUST resolve identically regardless of whether Layer 2 specifications are loaded.
- Canonical serialization MUST round-trip the complete base model (including Entity version, header flags, block order, and `deleted` block) losslessly.
- Reconciliation MUST fall back cleanly to rule-blind Entity, block-order, Top-Level Block, and tombstone merging (`NOM-SYNC-004`).

### 8.3 Extension Constraints (`NOM-EXT-003`)

Every external Layer 2 Entity Specification conforming to `NOM 1.0.0` MUST obey these non-negotiable invariants:

1. **No Syntax Forking:** MUST NOT alter lexical delimiters (`{`, `}`, `#`, `"`), escape rules, comment rules, line terminators, fixed header prefixes, trailing `deleted <days>` framing, or the four-level `{ ... }` structural grammar.
2. **No Security or Bound Weakening:** MUST NOT accept byte sequences rejected by `NOM-LEX-001` to `NOM-LEX-002` or exceed any `NOM-VAL-002` base ceiling.
3. **No Address Incompatibility:** MUST NOT permit `<entity_id>` or `<block_id>` values violating `NOM-ID-001` or introduce alternative addressing that breaks `<entity_id>[:<block_id>]*` uniqueness (`NOM-ID-002`, `NOM-ADDR-001`).
4. **No Sync-Boundary Violation:** MUST NOT redefine base sync boundaries, violate Entity vs. Top-Level Block `modified` isolation, alter `created`/`modified` (`modified >= created`) or `deleted` tombstone semantics, or inject Layer 2 reordering into Layer 1 structural equality or Layer 1 byte tie-breaking (`NOM-SYNC-001` to `NOM-SYNC-004`).
5. **Deterministic Layer 2 Merge Rules:** Any Layer 2 block-internal merge rule defined for a `<block_directive>` MUST be pure, deterministic, clock-free, commutative (`merge_block(B, L, R) == merge_block(B, R, L)`), idempotent (`merge_block(B, X, X) == X`), preserve `<block_id>` and `created`, and produce a `BlockNode` conforming to `NOM-VAL-001` and `NOM-VAL-002`.

## Appendix A: Base Error Index, Sync Outcomes, and Rule ID Index

### A.1 Base Error Codes (`NOM-ERR-001`)

Conforming Base Readers, Canonical Serializers, and Vault Address Resolvers MUST report structured error codes paired with 1-based `(line, column)` coordinates (`column` in UTF-8 bytes; see `NOM-VAL-001`):

| Error Code | Summary Meaning | Authoritative Rule IDs |
| :--- | :--- | :--- |
| `MissingVersionHeader` | Empty/comment-only file, first depth-`0` statement is not uppercase Field `NOM <version>`, or bare `NOM` with zero arguments. | `NOM-COMPAT-001`, `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnsupportedVersion` | Initial Field `NOM <version>` specifies a version other than unquoted `1.0.0`, quotes the version, or supplies `2..=64` total arguments. | `NOM-COMPAT-001`, `NOM-TYPE-001`, `NOM-VAL-001` |
| `InvalidVersion` | Entity `<entity_version>` is quoted or is not a valid unquoted `<MAJOR>.<MINOR>.<PATCH>` semantic version. | `NOM-COMPAT-001`, `NOM-TYPE-001`, `NOM-VAL-001` |
| `MissingEntity` | Valid `NOM 1.0.0` header is not followed by an Entity block before `deleted` or `EOF`. | `NOM-MODEL-002`, `NOM-GRAM-001`, `NOM-VAL-001` |
| `MultipleEntities` | More than one Entity block (or another non-`deleted` block) is opened at depth `0` in the same `.nom` file. | `NOM-MODEL-002`, `NOM-GRAM-001`, `NOM-VAL-001` |
| `MissingDeletedBlock` | Entity block is not followed by the mandatory trailing root `deleted <retention_days> { ... }` block before `EOF`. | `NOM-MODEL-002`, `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnexpectedRootDirective` | Any Field directive at depth `0` after the initial `NOM 1.0.0` header (including a duplicate `NOM` line). | `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnexpectedBlock` | Nested `{ ... }` block opened inside `deleted`, where nested blocks are forbidden. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnknownDirective` | Any Field inside `deleted` whose directive name is not `block`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `InvalidDirectiveName` | Missing, quoted, or malformed leading directive identifier (`[^a-zA-Z_]` start, disallowed character, or line starting directly with `{` or `"`). | `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-VAL-001` |
| `InvalidBlockHeader` | Attached `{` without whitespace after a bare word, missing `<entity_id>`/`<entity_version>` on Entity, missing `<block_id>` on Block, missing/extra header args on `deleted`, or quoted/malformed/duplicate `<header_flag>`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `InvalidIdentifier` | Quoted or malformed 10-char Base62 `<entity_id>`, quoted or malformed safe-ASCII `[A-Za-z0-9_-]` `<block_id>`, or malformed `<node-address>` syntax. | `NOM-ID-001`, `NOM-ADDR-001`, `NOM-VAL-001` |
| `InvalidNumber` | Quoted, `0`, signed, leading-zero, or non-integer `<retention_days>` on `deleted`. | `NOM-TYPE-001`, `NOM-VAL-001` |
| `MissingDirectiveArgument` | Standalone Field directive with zero arguments and no opening `{`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnexpectedToken` | Invalid UTF-8, `U+FEFF`, null/C0/C1 control char, BiDi override/isolate, standalone `CR` outside `"..."`, non-ASCII Unicode whitespace outside `"..."`/comments, attached `"`, trailing non-comment tokens after `{`/`}`, stray `}` on a Field line, or wrong argument count on `created`/`modified`/`deleted block`. | `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-TYPE-001`, `NOM-VAL-001` |
| `UnterminatedString` | Double-quoted string reaches raw `\r`, raw `\n`, or `EOF` before its closing `"` (including immediately after `\`). | `NOM-LEX-002`, `NOM-LEX-003`, `NOM-VAL-001` |
| `InvalidEscapeSequence` | Unknown backslash escape sequence inside `"..."` outside `\"`, `\\`, `\n`, `\r`, `\t`. | `NOM-LEX-003`, `NOM-VAL-001` |
| `UnclosedBlock` | `EOF` reached while open brace nesting depth `> 0`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnexpectedClosingBrace` | `}` encountered at open-brace depth `0`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `DuplicateIdentifier` | Duplicate sibling `<block_id>` under the same parent, duplicate `<block_id>` inside `deleted`, or live Top-Level Block colliding with a `deleted` entry. | `NOM-ID-002`, `NOM-VAL-001` |
| `DuplicateEntityId` | Two `.nom` files in the same Vault declare the same vault-wide `<entity_id>`. | `NOM-ID-002`, `NOM-ADDR-001`, `NOM-VAL-001` |
| `DuplicateDirective` | Repeated base singleton (`created` or `modified` inside the Entity or same Top-Level Block, or repeated root `deleted` block). | `NOM-GRAM-001`, `NOM-SYNC-002`, `NOM-VAL-001` |
| `MissingRequiredDirective` | Entity or Top-Level Block closes without declaring both mandatory `created` and `modified` Fields. | `NOM-GRAM-001`, `NOM-SYNC-002`, `NOM-VAL-001` |
| `InvalidTimestamp` | Malformed, quoted, or out-of-range UTC `<utc-timestamp>` on `created`/`modified`/`deleted block`, `modified < created` on Entity or Top-Level Block, or revision/tombstone timestamp overflow past `9999-12-31 23:59:59`. | `NOM-TYPE-001`, `NOM-SYNC-002`, `NOM-SYNC-003`, `NOM-SYNC-004`, `NOM-VAL-001` |
| `LimitExceeded` | Any base `MAX_*` bound in `NOM-VAL-002` (or max `<node-address>` depth `7`) is exceeded on input, lookup, merge, or canonical output. | `NOM-ADDR-001`, `NOM-VAL-002`, `NOM-SER-001`, `NOM-SYNC-004` |

### A.2 Synchronization Outcomes (`NOM-ERR-002`)

These outcomes represent synchronization conflicts rather than malformed `.nom` syntax; while unresolved, publication is withheld:

| Outcome Code | Summary Meaning | Authoritative Rule IDs |
| :--- | :--- | :--- |
| `EntityMismatch` | Reconciler inputs differ in `<entity_id>` or `<entity_directive>` across `(B?, L, R)`. | `NOM-SYNC-004` |
| `DeletionConflict` | One or more live Top-Level Blocks conflict with opposing active (non-expired) `deleted` records; returns all unresolved conflicting `<block_id>`s in ascending ASCII order and requires explicit `Delete` or `Keep` resolution. | `NOM-SYNC-003`, `NOM-SYNC-004` |

### A.3 Normative Rule ID Index (`NOM-TRACE-001`)

| Rule ID | Normative Rule Title | Authoritative Section |
| :--- | :--- | :--- |
| `NOM-META-001` | Normative and Informative Text | [Section 1.2](#normative-and-informative-text-nom-meta-001) |
| `NOM-META-002` | Stable Rule Identifiers | [Section 1.2](#stable-rule-identifiers-nom-meta-002) |
| `NOM-CONF-001` | Role Obligations | [Section 1.3](#role-obligations-nom-conf-001) |
| `NOM-COMPAT-001` | Version Handling Contract | [Section 1.4](#version-handling-contract-nom-compat-001) |
| `NOM-MODEL-001` | Processing Stages: Decoding, Extension Validation, Addressing, and Mutation | [Section 2.1](#21-processing-stages-decoding-extension-validation-addressing-and-mutation-nom-model-001) |
| `NOM-MODEL-002` | The Four Semantic Levels and Root `deleted` Block | [Section 2.2](#22-the-four-semantic-levels-and-root-deleted-block-nom-model-002) |
| `NOM-MODEL-003` | Decoded Base Tree and Structural Equality | [Section 2.3](#23-decoded-base-tree-and-structural-equality-nom-model-003) |
| `NOM-LEX-001` | Character Encoding and Security Filtering | [Section 3.1](#31-character-encoding-and-security-filtering-nom-lex-001) |
| `NOM-LEX-002` | Whitespace, Line Terminators, and Comments | [Section 3.2](#32-whitespace-line-terminators-and-comments-nom-lex-002) |
| `NOM-LEX-003` | Delimiters, Directive Names, and Argument Lexical Forms | [Section 3.3](#33-delimiters-directive-names-and-argument-lexical-forms-nom-lex-003) |
| `NOM-GRAM-001` | Rule-Blind Structural Framing | [Section 3.4](#34-rule-blind-structural-framing-nom-gram-001) |
| `NOM-GRAM-002` | Formal Base Grammar (EBNF) | [Section 3.5](#35-formal-base-grammar-ebnf-nom-gram-002) |
| `NOM-ID-001` | Hybrid Node Identifiers and Entity ID Generation | [Section 4.1](#41-hybrid-node-identifiers-and-entity-id-generation-nom-id-001) |
| `NOM-ID-002` | Uniqueness Scopes | [Section 4.2](#42-uniqueness-scopes-nom-id-002) |
| `NOM-ADDR-001` | Canonical Node Addressing | [Section 4.3](#43-canonical-node-addressing-nom-addr-001) |
| `NOM-TYPE-001` | Base Value Primitives | [Section 5.1](#51-base-value-primitives-nom-type-001) |
| `NOM-VAL-001` | Validation Contract and Deterministic Error Precedence | [Section 5.2](#52-validation-contract-and-deterministic-error-precedence-nom-val-001) |
| `NOM-VAL-002` | Base Resource Bounds | [Section 5.3](#53-base-resource-bounds-nom-val-002) |
| `NOM-SER-001` | Canonical Serialization Contract | [Section 6.1](#61-canonical-serialization-contract-nom-ser-001) |
| `NOM-SER-002` | Byte-Level Formatting | [Section 6.2](#62-byte-level-formatting-nom-ser-002) |
| `NOM-SER-003` | Statement and Flag Order Preservation | [Section 6.3](#63-statement-and-flag-order-preservation-nom-ser-003) |
| `NOM-SYNC-001` | Dual Sync Granularity: Entity Metadata/Order vs. Top-Level Block Content | [Section 7.1](#71-dual-sync-granularity-entity-metadataorder-vs-top-level-block-content-nom-sync-001) |
| `NOM-SYNC-002` | The `created` and `modified` Revision Elements | [Section 7.2](#72-the-created-and-modified-revision-elements-nom-sync-002) |
| `NOM-SYNC-003` | The `deleted` Tombstone Lifecycle and Save-Time Expiry Pruning | [Section 7.3](#73-the-deleted-tombstone-lifecycle-and-save-time-expiry-pruning-nom-sync-003) |
| `NOM-SYNC-004` | Deterministic Reconciliation Pipeline | [Section 7.4](#74-deterministic-reconciliation-pipeline-nom-sync-004) |
| `NOM-SYNC-005` | Transport and Storage Independence | [Section 7.5](#75-transport-and-storage-independence-nom-sync-005) |
| `NOM-EXT-001` | NOM Base vs. External Entity Specifications | [Section 8.1](#81-nom-base-vs-external-entity-specifications-nom-ext-001) |
| `NOM-EXT-002` | Graceful Degradation | [Section 8.2](#82-graceful-degradation-nom-ext-002) |
| `NOM-EXT-003` | Extension Constraints | [Section 8.3](#83-extension-constraints-nom-ext-003) |
| `NOM-ERR-001` | Base Error Codes | [Appendix A.1](#a1-base-error-codes-nom-err-001) |
| `NOM-ERR-002` | Synchronization Outcomes | [Appendix A.2](#a2-synchronization-outcomes-nom-err-002) |
| `NOM-TRACE-001` | Normative Rule ID Index | [Appendix A.3](#a3-normative-rule-id-index-nom-trace-001) |

## Appendix B: Minimal Canonical Examples *(Informative)*

### B.1 Minimal Empty Entity File

```text
NOM 1.0.0

entity_type 8jKaCdOkD2 1.0.0 {
    created 2026-12-05 09:00:00
    modified 2026-12-05 09:00:00
}

deleted 30 {
}
```

### B.2 Entity With Header Flags, Top-Level Blocks, Nested Sub-Block, and Tombstones

```text
NOM 1.0.0

entity_type 8jKaCdOkD2 1.0.0 pinned readonly {
    created 2026-12-05 09:00:00
    modified 2026-12-05 12:10:00
    category "reference"

    block_type intro {
        created 2026-12-05 09:00:00
        modified 2026-12-05 11:30:00
        text "First Top-Level Block."
        comment c1 {
            author "Alice"
            created 2026-12-05 11:30:00
            body "Sub-Block created Field is ordinary Layer 2 data."
        }
    }

    block_type 4x9p2m featured {
        created 2026-12-05 12:00:00
        modified 2026-12-05 12:00:00
        ref 8jKaCdOkD2:intro:c1
    }
}

deleted 90 {
    block 7pQr9m 2026-12-05 12:08:00
    block old-block 2026-12-05 12:10:00
}
```
