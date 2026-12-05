# NOM Base Format Specification (Working Draft)

**Version:** 1.0.0-draft
**Status:** Working draft (NOM Base format only; all base design decisions locked)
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

`NOM` is a deterministic, line-oriented, brace-block plain-text format designed for human readability, machine-readable structured data, path-independent addressing, and block-level synchronization across collections of `.nom` files (referred to as a **Vault**).

This specification is organized into three normative parts:

| Part | Guiding Question | Scope |
| :--- | :--- | :--- |
| [Part A: NOM Base Model and Syntax](#part-a-nom-base-model-and-syntax) (Sections 2 to 6) | Which `.nom` byte sequences are structurally valid, what four-level node tree and canonical addresses do they denote, and how are they serialized deterministically? | Four-level hierarchy, versioned Entity headers, identifier-only header flags, root `deleted` block, lexical security filtering, single-pass grammar, Base62 Entity IDs, safe-ASCII Block IDs, colon-chained addressing, base bounds, and canonical output |
| [Part B: Base-Level Synchronization and Revisions](#part-b-base-level-synchronization-and-revisions) (Section 7) | What are the sync boundaries inside a `.nom` file, how do `created`/`modified` revisions, block ordering, and `deleted` tombstones behave, and how do concurrent copies reconcile? | Top-Level Block content sync, Entity metadata and block-order sync, `deleted <days>` tombstone retention and expiry pruning, `DeletionConflict`, rule-blind fallback, and transport/storage independence |
| [Part C: Separation of NOM Base and Entity Specifications](#part-c-separation-of-nom-base-and-entity-specifications) (Section 8) | How does `NOM Base` stay independent of concrete entity schemas while guaranteeing interoperability and graceful degradation? | Layer 1 vs. Layer 2 responsibility split, graceful degradation for unknown directives/flags/versions, and extension constraints |

### 1.1 Purpose, Scope, and Design Principles

1. **Four-Level Base Model:** Syntactically, every non-comment statement in a `.nom` file is a **Directive**. Semantically, `NOM Base` distinguishes four levels (**File**, **Entity**, **Block**, **Field**) recognized solely by `{ ... }` brace nesting without external schema knowledge, plus one reserved root `deleted` tombstone block at the end of every file. There is no separate `Item` construct: repeatable or structured sub-units are represented either as Fields or as recursively nested Blocks.
2. **Uniform Fixed Prefixes with Open Extensions:**
   - Every **File** starts with `NOM 1.0.0`, followed by exact cardinality `1` **Entity**, followed by exact cardinality `1` root `deleted <retention_days> { ... }` block.
   - Every **Entity** header begins with `<directive> <entity_id> <entity_version>` followed by zero or more optional identifier-only header flags before `{`, and always carries mandatory `created` and `modified` UTC Fields (`modified >= created`).
   - Every **Block** header (both Top-Level Blocks and nested Sub-Blocks) begins with `<directive> <block_id>` followed by zero or more optional identifier-only header flags before `{`.
   - Every **Top-Level Block** (direct Block child of the Entity) always carries mandatory `created` and `modified` UTC Fields (`modified >= created`). Nested Sub-Blocks carry no base `created`/`modified` semantics.
   - All optional header flags and all remaining directives/Fields are defined solely by external Entity Specifications.
3. **Rule-Blind Parsing and Graceful Degradation:** A conforming Base Reader parses, validates structural invariants, resolves canonical addresses, and round-trips any valid `.nom` file without knowing the semantics of any specific Entity, Block, flag, or Entity version.
4. **Single-Pass Linear Grammar:** Conforming scanners and parsers tokenize and parse `.nom` files in a single `O(N)` linear pass without regular expressions or backtracking.
5. **Two-Layer Validation:**
   - **Layer 1 (NOM Base, Mandatory):** UTF-8 and control/BiDi security filtering, lexical tokens, `NOM 1.0.0` header, single Entity and trailing `deleted <days>` framing, Entity `<version>` syntax, Base62 `<entity_id>` and safe-ASCII `<block_id>` validation, scope uniqueness, Entity and Top-Level Block `created`/`modified` presence and `modified >= created` ordering, and base resource bounds.
   - **Layer 2 (External Entity Specifications, Layered):** Concrete Entity, Block, flag, and Field vocabularies, supported Entity version semantics, required domain fields, value types, nesting constraints, cross-node references, and entity-specific merge strategies.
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
| **Base Reader (Parser)** | Decode a `.nom` UTF-8 byte stream into the four-level base tree and `deleted` block without storage side effects, external schema dependencies, or wall-clock pruning. | Sections 1 to 5; Appendix A.1 |
| **Canonical Serializer** | Emit a decoded base model in byte-exact canonical `NOM 1.0.0` UTF-8 form and validate output resource bounds before publication. | Sections 2, 4, 5, 6; Appendix A.1 |
| **Vault Address Resolver** | Enforce vault-wide Entity ID uniqueness across a collection of `.nom` files and resolve `<entity_id>[:<block_id>]*` addresses independently of filesystem paths or Entity Specifications. | All **Base Reader** sections, plus Section 4.2 to 4.3 |
| **Reconciler** | Reconcile concurrent `.nom` snapshots across Entity metadata/block order, Top-Level Block contents, and `deleted` tombstones using `created`/`modified` UTC revisions, an optional common baseline `B`, and deterministic tie-breaking. | All **Base Reader** and **Canonical Serializer** sections, plus Section 7; Appendix A.2 |
| **Entity-Spec Validator *(Extension Role)*** | Apply one or more external Layer 2 Entity Specifications (keyed by `<entity_directive>` and `<entity_version>`) on top of valid Layer 1 base trees while preserving graceful degradation for unrecognized entities. | All **Base Reader** sections, plus Section 8 |

### 1.4 Version Headers and Compatibility Contract

#### Version Handling Contract (`NOM-COMPAT-001`)

`NOM` separates base format versioning from entity-schema versioning across two explicit version positions:

1. **Base Format Version (`NOM <version>` at Depth `0`):** Every conforming `.nom` file MUST start at depth `0` with the exact uppercase header Field `NOM <version>` (preceded only by optional blank lines and `#` comments). For this specification, `<version>` is the unquoted bare word `1.0.0`:

| Initial Depth-`0` Statement | Required Behavior | Storage Effect During Load | Normative Reference |
| :--- | :--- | :--- | :--- |
| `NOM 1.0.0` (exact uppercase `NOM`, single unquoted argument `1.0.0`) | Parse directly under [Part A](#part-a-nom-base-model-and-syntax). | None (strictly read-only) | [Section 3.4](#34-rule-blind-structural-framing-nom-gram-001), [Section 5.1](#51-base-value-primitives-nom-type-001) |
| Empty/comment-only input, first statement not `NOM <version>` (including lowercase `nom 1.0.0`), or bare `NOM` with zero arguments | Reject with `MissingVersionHeader`. | None | [Section 5.2](#52-validation-contract-and-deterministic-error-precedence-nom-val-001) |
| Any `<version>` other than unquoted `1.0.0` (including quoted `"1.0.0"`, unknown versions, or extra header arguments) | Reject with `UnsupportedVersion`. | None | [Section 5.1](#51-base-value-primitives-nom-type-001) |

2. **Entity Specification Version (`<entity_version>` on Entity Header):** Every Entity header MUST declare an unquoted semantic version `<MAJOR>.<MINOR>.<PATCH>` immediately after `<entity_id>`.
   - **Layer 1 (Base Reader):** Validates syntactic `<MAJOR>.<MINOR>.<PATCH>` conformance (`InvalidVersion` if quoted or malformed) and preserves the version verbatim without checking whether any specific Entity version is supported.
   - **Layer 2 (Entity-Spec Validator):** Uses `(<entity_directive>, <entity_version>)` to select and enforce the corresponding external Entity Specification, allowing entity schemas to evolve independently of `NOM 1.0.0`.

### 1.5 Introductory Base Example *(Informative)*

The following domain-neutral example illustrates a complete canonical `NOM 1.0.0` file: uppercase `NOM 1.0.0` header, single versioned `Entity` (10-char Base62 ID, optional flag, mandatory `created`/`modified`), two Top-Level Blocks (safe-ASCII IDs, optional flag, mandatory `created`/`modified`), a nested Sub-Block (safe-ASCII ID, optional flag, no base timestamps), and the mandatory trailing `deleted` block:

```text
NOM 1.0.0

# Level 1: Single Entity root node (<directive> <entity_id> <version> [<flag>...] {)
entity_type 8jKaCdOkD2 1.0.0 pinned {
    created 2026-12-05 09:00:00
    modified 2026-12-05 12:05:00
    label "Example"

    # Level 2a (Top-Level Block): sync unit with mandatory created and modified Fields
    block_type intro featured {
        created 2026-12-05 11:30:00
        modified 2026-12-05 12:00:00
        summary "Rule-blind NOM Base format."

        # Level 2b (nested Sub-Block): <directive> <block_id> [<flag>...] {, no base timestamps
        sub_type part-1 locked {
            value "Nested blocks replace a separate Item level."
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
- `8jKaCdOkD2:intro` (Top-Level Block, sync unit, flags `[featured]`)
- `8jKaCdOkD2:intro:part-1` (Nested Sub-Block, flags `[locked]`, synced as part of `8jKaCdOkD2:intro`)
- `8jKaCdOkD2:4x9p2m` (Top-Level Block, sync unit, flags `[]`)

## Part A: NOM Base Model and Syntax

Part A defines which UTF-8 byte sequences are valid `NOM 1.0.0` base files, the four-level node tree and `deleted` model they denote, base validation bounds, and canonical byte serialization. Part A rules depend neither on wall-clock time `now`, nor on filesystem paths, nor on any external Entity Specification.

## 2. Four-Level Base Model and Invariants

### 2.1 Processing Stages: Decoding, Extension Validation, Addressing, and Mutation (`NOM-MODEL-001`)

Implementations MUST keep the four processing stages below strictly distinct:

| Stage | Purpose | Mutates Stored Bytes or Revisions? | Governing Sections |
| :--- | :--- | :--- | :--- |
| **1. Base Decoding (Layer 1)** | Validate UTF-8/security rules, parse the four-level tree and `deleted` block, verify Entity version syntax, Base62 `<entity_id>`, safe-ASCII `<block_id>`, sibling/tombstone uniqueness, Entity and Top-Level Block `created`/`modified` (`modified >= created`), and base resource bounds. | **No.** Strictly deterministic, path-independent, rule-blind, and wall-clock-free (never prunes expired `deleted` records). | [Sections 2 to 5](#2-four-level-base-model-and-invariants) |
| **2. Entity-Spec Validation (Layer 2, Optional)** | Validate a decoded base tree against the external Entity Specification matching `(<entity_directive>, <entity_version>)` when available. | **No.** Read-only validation; unrecognized entities, flags, or versions degrade gracefully without Layer 1 errors. | [Section 8](#8-layering-graceful-degradation-and-extension-boundaries) |
| **3. Vault Address Resolution** | Verify vault-wide Entity ID uniqueness across `.nom` files and resolve `<entity_id>[:<block_id>]*` addresses. | **No.** Never writes `.nom` files or synthesizes replacement IDs. | [Section 4](#4-universal-identifiers-and-canonical-addressing) |
| **4. Mutation, Reconciliation, and Save** | Apply edits or reconcile concurrent snapshots, advance Entity or Top-Level Block `modified`, record/prune `deleted` tombstones on save, validate complete candidates, and emit canonical bytes. | **Yes.** Produces updated bytes only after full validation succeeds. | [Sections 6 and 7](#6-canonical-base-serialization) |

A conforming Base Reader MUST NEVER generate missing IDs, synthesize missing `created`/`modified` timestamps, prune expired `deleted` entries, repair malformed versions, discard unrecognized directives or header flags, advance `modified`, or modify storage during loading.

### 2.2 The Four Semantic Levels and Root `deleted` Block (`NOM-MODEL-002`)

Syntactically, every non-empty, non-comment statement in a `.nom` file is a **Directive**. Semantically, `NOM Base` partitions every valid `.nom` file into four hierarchical levels plus one reserved root `deleted` block at the end of the file:

| Level | Term | Cardinality and Syntax Form | Mandatory ID and Uniqueness Scope | Mandatory Base Fields | Sync Role |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0` | **File** | Physical UTF-8 `.nom` file: `NOM 1.0.0`, followed by **exact cardinality `1` Entity**, followed by **exact cardinality `1` `deleted` block**. | None (file container only) | `NOM 1.0.0` (header Field) | File container only |
| `1` | **Entity** | Single root data block: `<entity_directive> <entity_id> <entity_version> [<flag>...] { ... }` (`<entity_directive>` != `deleted`). Contains direct Entity Fields and Top-Level Blocks. | **Yes.** 10-char Base62 `<entity_id>`, unique vault-wide across all `.nom` files. | `created <utc-timestamp>` and `modified <utc-timestamp>` (`modified >= created`) | Entity `modified` tracks Entity version, Entity flags, direct Entity Fields, and Top-Level Block ordering only (never Top-Level Block content edits). |
| `2a` | **Top-Level Block** | Direct Block child of Entity (depth `1` inside Entity): `<block_directive> <block_id> [<flag>...] { ... }`. Contains Fields and nested Sub-Blocks. | **Yes.** Safe-ASCII `<block_id>` (`1..=64`), unique among direct Block children of the Entity and disjoint from `deleted`. | `created <utc-timestamp>` and `modified <utc-timestamp>` (`modified >= created`) | **Primary content sync unit** (reconciled independently per `<block_id>`). |
| `2b` | **Nested Sub-Block** | Block nested inside another Block (depth `>= 2` inside Entity): `<block_directive> <block_id> [<flag>...] { ... }`. Contains Fields and further nested Sub-Blocks. | **Yes.** Safe-ASCII `<block_id>` (`1..=64`), unique among direct Block children of its immediate parent Block. | None (`created`/`modified` ignored by `NOM Base` as ordinary Layer 2 Fields) | Syncs as part of its enclosing Top-Level Block. |
| `3` | **Field** | Single-line key-value statement without `{ ... }`: `<field_name> <arg1> [<arg2> ...]` at File (header only), Entity, Block, or `deleted` level. | **No.** | None | Belongs to its enclosing Entity, Top-Level Block, or `deleted` block. |
| `0` (trailing) | **`deleted` Block** | Mandatory trailing root block: `deleted <retention_days> { ... }` (`1..=3650`, default `30`). Contains `0..=4_096` `block <block_id> <utc-timestamp>` records. | None (references deleted Top-Level Block `<block_id>`s) | Explicit `<retention_days>` in header | Tracks recent Top-Level Block deletions across offline/baseline-free sync until retention expiry on save. |

**Elimination of a Separate Item Concept:** `NOM Base` defines no separate `Item` level. Higher-level Entity Specifications express repeatable or structured sub-units either as repeatable Fields (`<field_name> <args...>`) or as recursively nested Sub-Blocks (`<block_directive> <block_id> [<flag>...] { ... }`).

### 2.3 Decoded Base Tree and Structural Equality (`NOM-MODEL-003`)

A decoded `NOM 1.0.0` file maps losslessly to a normalized base model:

- **`FileNode`:** `(nomVersion, entity, deleted)` where `nomVersion == "1.0.0"`, `entity` is a single `EntityNode`, and `deleted` is a single `DeletedBlock`.
- **`EntityNode`:** `(directive, id, version, flags, created, modified, fields, blocks)` where:
  - `id` is a 10-char Base62 `<entity_id>`;
  - `version` is a `<MAJOR>.<MINOR>.<PATCH>` Entity Specification version;
  - `flags` is an ordered list of unique identifier-only header flags;
  - `created` and `modified` are normalized UTC instants (`modified >= created`);
  - `fields` is the ordered list of non-base direct Entity `FieldNode`s;
  - `blocks` is the ordered list of Top-Level `BlockNode`s (preserving logical reading/declaration order).
- **`BlockNode`:** `(directive, id, flags, depth, created, modified, children)` where:
  - `id` is a safe-ASCII `<block_id>` (`[A-Za-z0-9_-]{1,64}`);
  - `flags` is an ordered list of unique identifier-only header flags;
  - `depth >= 1` (`depth == 1` denotes a Top-Level Block with mandatory normalized UTC instants `created` and `modified` satisfying `modified >= created`; `depth >= 2` denotes a nested Sub-Block with `created = absent` and `modified = absent`, where any `created`/`modified` Field inside `children` is preserved verbatim as an ordinary `FieldNode`);
  - `children` is the ordered list of non-base child statements (`FieldNode` or nested `BlockNode`).
- **`FieldNode`:** `(name, arguments)` where `arguments` is a non-empty ordered list of `ArgumentToken` values (`BareWord(raw)` or `QuotedString(decoded)`).
- **`DeletedBlock`:** `(retentionDays, records)` where `retentionDays` is an integer in `1..=3650` and `records` is a map/list of unique `(blockId, deletedAtUtc)` entries sorted by ascending ASCII `blockId`.

**Structural Equality:** Two `.nom` representations denote equal base models when their decoded `FileNode` models are identical, ignoring:

- `#` comments and blank lines;
- horizontal whitespace count (`' '` and `'\t'`) outside `"..."`;
- line ending style (`LF` vs. `CRLF`);
- equivalent timestamp shorthands (`YYYY-MM-DD` vs. `YYYY-MM-DD 00:00:00`, `HH:MM` vs. `HH:MM:00`) on Entity `created`/`modified`, Top-Level Block `created`/`modified`, and `deleted` record timestamps;
- input position of base `created` and `modified` relative to other direct Fields inside the Entity or a Top-Level Block;
- input declaration order of `block` entries inside `deleted` (canonically sorted by ascending ASCII `<block_id>`).

Header `flags` order, Top-Level Block order inside the Entity, and statement order among non-base Fields and Sub-Blocks ARE significant at the base layer and MUST be preserved unless an external Entity Specification explicitly defines canonical reordering for non-base Fields or Sub-Blocks.

## 3. Lexical Syntax and Structural Grammar

### 3.1 Character Encoding and Security Filtering (`NOM-LEX-001`)

- Every `.nom` file MUST be a valid UTF-8 byte sequence.
- Conforming scanners MUST reject ill-formed UTF-8 byte sequences, a leading UTF-8 BOM (`U+FEFF`), null bytes (`U+0000`), ASCII C0 control characters (`U+0001` to `U+001F`, except `U+0009` `HT`, `U+000A` `LF`, and `U+000D` `CR` where permitted below), ASCII `DEL` (`U+007F`), C1 control characters (`U+0080` to `U+009F`), and Unicode Bidirectional override and isolate controls (`U+202A` to `U+202E` and `U+2066` to `U+2069`) **anywhere** in the byte stream (headers, directives, quoted strings, and `#` comments) with `UnexpectedToken`.
- Preserve legitimate Unicode directional marks (`U+200E` `LRM`, `U+200F` `RLM`, `U+061C` `ALM`) inside quoted strings and `#` comments for valid RTL text.
- Scanners MUST respect UTF-8 code-point boundaries at all times.

### 3.2 Whitespace, Line Terminators, and Comments (`NOM-LEX-002`)

- **Horizontal Whitespace:** Outside `"..."` strings and `#` comments, only ASCII Space (`U+0020`, `' '`) and ASCII Horizontal Tab (`U+0009`, `'\t'`) separate tokens on a line. Reject any non-ASCII Unicode whitespace (such as `U+00A0` NBSP) outside strings and comments with `UnexpectedToken`. Inside `#` comments, non-ASCII Unicode whitespace is valid comment text (subject to `NOM-LEX-001`).
- **Line Terminators:** Every block header, field directive, and closing brace is terminated by `LF` (`\n`) or `CRLF` (`\r\n`), with `EOF` also accepted on the final closing `}` line of the trailing `deleted` block or on a trailing empty/comment line. Reject standalone `CR` (`\r`) not immediately followed by `LF` outside escaped `\r` inside `"..."` with `UnexpectedToken`. Ignore blank lines (containing only optional horizontal whitespace and an optional `#` comment) anywhere in the input.
- **Comments:** `#` (`U+0023`) outside `"..."` starts a line or inline comment extending to (excluding) the next `LF`, `CRLF`, or `EOF`. A `#` immediately following a bare word terminates that bare word and starts a comment. `#` inside `"..."` is literal content. Multi-line block comments do not exist. Comments remain subject to `NOM-LEX-001` UTF-8, control, and BiDi checks.

### 3.3 Delimiters, Directive Names, and Argument Lexical Forms (`NOM-LEX-003`)

#### Reserved Punctuation

Outside `"..."`, exactly **four** ASCII characters carry syntactic meaning: `{` (`U+007B`, opens block), `}` (`U+007D`, closes block), `#` (`U+0023`, starts comment), and `"` (`U+0022`, delimits double-quoted string). Single quotes (`'`) are NOT string delimiters and semicolons (`;`) are NOT statement terminators; both are ordinary bare-word characters outside `"..."`.

#### Directive Names and Header Flags

The leading token of every statement (`<directive_name>`) and every optional header flag (`<header_flag>`) follow the identical identifier syntax:

- MUST be an unquoted bare word (`InvalidDirectiveName` for malformed statement names; `InvalidBlockHeader` for malformed or quoted header flags).
- **Start character:** ASCII letter (`a-z`, `A-Z`) or underscore (`_`).
- **Continuation characters:** ASCII letters (`a-z`, `A-Z`), digits (`0-9`), underscore (`_`), or hyphen (`-`).
- **Case sensitivity:** Exact case-sensitive ASCII match (`NOM` differs from `nom`; `created` differs from `Created`; `modified` differs from `Modified`; `deleted` differs from `Deleted`).

#### Argument Lexical Forms

Arguments following a directive name take one of two lexical forms. A `"` opening or closing mid-token without separating horizontal whitespace (such as `foo"bar"` or `"foo"bar`) MUST fail with `UnexpectedToken`:

1. **Bare Word (Unquoted Token):** One or more contiguous UTF-8 characters excluding `' '`, `'\t'`, `\r`, `\n`, disallowed controls and BiDi overrides/isolates (`NOM-LEX-001`), non-ASCII Unicode whitespace, and `{`, `}`, `#`, `"`. Used for versions (`1.0.0`), Entity IDs, Block IDs, header flags, retention day counts, canonical addresses (`8jKaCdOkD2:intro:part-1`), timestamps (`2026-12-05`, `12:00:00`), keywords, booleans, and numbers.
2. **Double-Quoted String (`"..."`):** Enclosed in `"`. May contain horizontal whitespace, `#`, `{`, `}`, and `'`. Raw unescaped `\r`, `\n`, or `EOF` before the closing `"` MUST fail with `UnterminatedString`. Backslash (`\`) introduces one of five escape sequences:
   - `\"` -> `U+0022` (`"`), `\\` -> `U+005C` (`\`), `\n` -> `U+000A` (`LF`), `\r` -> `U+000D` (`CR`), `\t` -> `U+0009` (`HT`).
   - Any other backslash escape sequence MUST fail with `InvalidEscapeSequence`.

### 3.4 Rule-Blind Structural Framing (`NOM-GRAM-001`)

The Base Reader classifies every statement solely by brace presence, root position, and nesting depth without consulting any external Entity Specification:

1. **Depth `0` (File Level) Sequence:**
   - **Statement 1 (Mandatory Version Header):** Must be exact uppercase `NOM 1.0.0` (`MissingVersionHeader` / `UnsupportedVersion`).
   - **Root Block 1 (Mandatory Single Entity):** Must be an Entity block `<entity_directive> <entity_id> <entity_version> [<flag>...] { ... }` where `<entity_directive> != "deleted"` (`MissingEntity` if `EOF` or `deleted` appears before an Entity).
   - **Root Block 2 (Mandatory Trailing `deleted` Block):** Must be `deleted <retention_days> { ... }` (`MissingDeletedBlock` if `EOF` follows the Entity; `MultipleEntities` if a second non-`deleted` block opens at depth `0`).
   - **Trailing Root Restrictions:** After the closing `}` of `deleted`, only blank lines and `#` comments are permitted until `EOF` (`DuplicateDirective` on a second `deleted` block, `MultipleEntities` on another block, `UnexpectedRootDirective` on any root Field after the initial `NOM` header).
   - Any `}` at depth `0` MUST fail with `UnexpectedClosingBrace`.
2. **Entity Header Framing (Root Block 1, Depth `0` -> Body Depth `1`):**
   - Syntax: `<entity_directive> <entity_id> <entity_version> [<flag>...] {` on one physical line.
   - Mandatory fixed prefix:
     1. `<entity_directive>`: valid unquoted Directive Name (`InvalidDirectiveName` otherwise; cannot be `deleted`).
     2. `<entity_id>`: valid unquoted 10-char Base62 `[0-9A-Za-z]{10}` (`InvalidBlockHeader` if missing; `InvalidIdentifier` if quoted or malformed).
     3. `<entity_version>`: valid unquoted `<MAJOR>.<MINOR>.<PATCH>` SemVer token (`InvalidBlockHeader` if missing; `InvalidVersion` if quoted or malformed).
   - Optional trailing flags (`[<flag>...]`): zero or more unique unquoted identifier-only `<header_flag>` tokens (`[a-zA-Z_][a-zA-Z0-9_-]*`) before `{` (`InvalidBlockHeader` if quoted, malformed, or duplicated on the same header; total header tokens after `<entity_directive>` bounded by `MAX_ARGS_PER_STMT`).
   - Mandatory body Fields: MUST declare exact cardinality `1` `created <utc-timestamp>` and exact cardinality `1` `modified <utc-timestamp>` with `modified >= created` (`MissingRequiredDirective` if absent; `DuplicateDirective` if repeated; `InvalidTimestamp` if malformed or `modified < created`).
3. **Block Header Framing (Depth `>= 1` Inside Entity, Top-Level Blocks and Nested Sub-Blocks):**
   - Syntax: `<block_directive> <block_id> [<flag>...] {` on one physical line.
   - Mandatory fixed prefix:
     1. `<block_directive>`: valid unquoted Directive Name (`InvalidDirectiveName` otherwise).
     2. `<block_id>`: valid unquoted safe-ASCII `[A-Za-z0-9_-]{1,64}` (`InvalidBlockHeader` if missing; `InvalidIdentifier` if quoted or malformed; `LimitExceeded` if `> 64` bytes).
   - Optional trailing flags (`[<flag>...]`): zero or more unique unquoted identifier-only `<header_flag>` tokens (`[a-zA-Z_][a-zA-Z0-9_-]*`) before `{` (`InvalidBlockHeader` if quoted, malformed, or duplicated; total header tokens after `<block_directive>` bounded by `MAX_ARGS_PER_STMT`).
   - **Top-Level Block body (depth `1` inside Entity):** MUST declare exact cardinality `1` `created <utc-timestamp>` and exact cardinality `1` `modified <utc-timestamp>` with `modified >= created` (`MissingRequiredDirective`, `DuplicateDirective`, `InvalidTimestamp`).
   - **Nested Sub-Block body (depth `>= 2` inside Entity):** Carries no mandatory base Fields; any `created` or `modified` Field inside a Sub-Block is ignored by `NOM Base` and preserved verbatim as an ordinary Layer 2 Field.
4. **Root `deleted` Block Framing (Root Block 2, Depth `0` -> Body Depth `1`):**
   - Syntax: `deleted <retention_days> {` on one physical line, zero or more `block <block_id> <utc-timestamp>` lines, and `}` on its own logical line.
   - `<retention_days>` MUST be explicitly written (never omitted/implicit): unquoted canonical positive integer in `1..=3650` (`InvalidBlockHeader` if omitted or extra header arguments exist; `InvalidNumber` if quoted, `0`, signed, leading-zero, or non-integer; `LimitExceeded` if raw length `> 24` or value `> 3650`).
   - Nested `{ ... }` blocks inside `deleted` MUST fail with `UnexpectedBlock`.
   - Any Field inside `deleted` whose directive name is not `block` MUST fail with `UnknownDirective`.
   - Each `block` entry takes `<block_id>` (`InvalidIdentifier` / `LimitExceeded`) followed by `<utc-timestamp>` (`1..2` unquoted tokens; `UnexpectedToken` on `1` arg or `>= 4` args; `InvalidTimestamp` if timestamp is quoted or malformed).
   - Maximum `MAX_DELETED_RECORDS` (`4_096`) `block` entries (`LimitExceeded` on the 4,097th entry).
5. **Brace Delimiter and Nesting Rules (All Blocks):**
   - `{` MUST be separated from the preceding token by at least one horizontal whitespace character (`InvalidBlockHeader` if attached, such as `block_type intro{` or `deleted 30{`).
   - Only optional horizontal whitespace and an optional `#` comment may follow `{` before the line terminator, or follow `}` before the line terminator or `EOF` (`UnexpectedToken` if non-comment tokens follow `{` or `}`, forbidding single-line `{ ... }` blocks).
   - Reaching `EOF` while open block depth `> 0` MUST fail with `UnclosedBlock`.
   - Opening `{` inside an Entity at `depth == MAX_NESTING_DEPTH` MUST fail with `LimitExceeded` (after checking attached `{` -> `InvalidBlockHeader`).
6. **Field Framing:**
   - Syntax: `<field_name> <arg1> [<arg2> ...]` (`1..=MAX_ARGS_PER_STMT` arguments).
   - A standalone identifier with zero arguments and no opening `{` MUST fail with `MissingDirectiveArgument`.

### 3.5 Formal Base Grammar (EBNF) (`NOM-GRAM-002`)

```ebnf
(* Level 0: File Container *)
file             = { empty-line } version-header
                   { empty-line } entity-block
                   { empty-line } deleted-block
                   [ { empty-line } trailing-empty ] ;

version-header   = ws* "NOM" ws+ nom-version ws* [ comment ] newline ;
nom-version      = "1.0.0" ;

(* Level 1: Single Entity Root Node (directive-name != "deleted") *)
entity-block     = ws* directive-name ws+ entity-id ws+ semver { ws+ header-flag } ws+ "{" ws* [ comment ] newline
                   { empty-line | entity-member }
                   ws* "}" ws* [ comment ] newline ;

entity-member    = field-stmt | block-node ;

(* Level 2: Recursive Block Node (Top-Level Block at depth 1; Sub-Block at depth 2..MAX_NESTING_DEPTH) *)
block-node       = ws* directive-name ws+ block-id { ws+ header-flag } ws+ "{" ws* [ comment ] newline
                   { empty-line | block-member }
                   ws* "}" ws* [ comment ] newline ;

block-member     = field-stmt | block-node ;

(* Trailing Root Deleted Block (Depth 0 -> Depth 1, no nested blocks) *)
deleted-block    = ws* "deleted" ws+ retention-days ws+ "{" ws* [ comment ] newline
                   { empty-line | deleted-entry }
                   ws* "}" ws* [ comment ] ( newline | eof ) ;

deleted-entry    = ws* "block" ws+ block-id ws+ utc-timestamp ws* [ comment ] newline ;
retention-days   = "1".."9" { digit } ; (* value 1..=3650 *)

(* Level 3: Single-Line Field Statement *)
field-stmt       = ws* directive-name ws+ argument { ws+ argument } ws* [ comment ] newline ;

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

utc-timestamp    = date [ ws+ clock ] ;
date             = digit digit digit digit "-" digit digit "-" digit digit ;
clock            = digit digit ":" digit digit [ ":" digit digit ] ;
digit            = "0".."9" ;

argument         = double-string | bare-word ;

bare-word        = bare-char { bare-char } ;
bare-char        = ? any UTF-8 scalar valid under NOM-LEX-001 except
                     ' ', '\t', '\r', '\n', non-ASCII Unicode whitespace,
                     '{', '}', '"', '#' ? ;

double-string    = '"' { double-char | escape-seq } '"' ;
double-char      = ? any UTF-8 scalar valid under NOM-LEX-001 except '"', '\\', '\r', '\n' ? ;
escape-seq       = "\\" ( '"' | "\\" | "n" | "r" | "t" ) ;

(* Whitespace & Comments *)
empty-line       = ws* [ comment ] newline ;
trailing-empty   = ws* [ comment ] eof ;
comment          = "#" { ? any UTF-8 scalar valid under NOM-LEX-001 except '\r', '\n' ? } ;
ws               = " " | "\t" ;
newline          = "\n" | "\r\n" ;
```

## 4. Universal Identifiers and Canonical Addressing

### 4.1 Hybrid Node Identifiers and Entity ID Generation (`NOM-ID-001`)

`NOM Base` uses a hybrid identifier design tailored to each scope's collision profile:

1. **Entity Identifier (`<entity_id>`, Vault-Wide, Mandatory Generated Base62):**
   - **Base62 Alphabet:** The `62` ASCII alphanumeric characters in canonical index order `0..61`:
     `0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz` (`0-9`, `A-Z`, `a-z`).
   - **Syntax:** Exact 10-character unquoted Base62 bare word matching `[0-9A-Za-z]{10}` (`InvalidIdentifier` if quoted or malformed).
   - **Generation Algorithm (`<6xBase62Random><4xBase62Time>`):** Generate a new `<entity_id>` ONLY when creating a new Entity (never during read-only loading):
     1. **6-Character Cryptographic Random Segment (`<6xBase62Random>`):** Select `6` independent characters uniformly at random from the 62-character Base62 alphabet using a cryptographically secure random number generator (`62^6 = 56,800,235,584` combinations).
     2. **4-Character Rolling UTC Seconds Segment (`<4xBase62Time>`):** Compute `unixUtcSeconds = floor(nowUtcMilliseconds / 1000)` and `timeValue = unixUtcSeconds mod 14776336` (`62^4 = 14,776,336`, spanning a rolling ~171-day cycle at 1-second resolution). Encode `timeValue` in Base62 as `4` characters, most significant digit first, left-padded with `0`.
     3. **Concatenation and Uniqueness Check:** Concatenate `<6xBase62Random><4xBase62Time>`. Reject any candidate already present in the Vault and retry until unique.
2. **Block Identifier (`<block_id>`, Sibling-Local, Safe ASCII):**
   - **Syntax:** Unquoted bare word of `1..=MAX_BLOCK_ID_LENGTH` (`64`) ASCII bytes matching `[A-Za-z0-9_-]{1,64}` (`InvalidIdentifier` if quoted or containing any character outside `[A-Za-z0-9_-]`, including `.`, `/`, `\`, `:`, whitespace, or non-ASCII; `LimitExceeded` if `> 64` bytes).
   - **Case Sensitivity:** Exact case-sensitive ASCII byte equality (`Intro` and `intro`, or `4x9p2m` and `4X9p2m`, are distinct IDs).
   - **Authoring Defaults:** Authoring tools SHOULD generate compact collision-resistant Base62 `<block_id>` values (for example, `6` random Base62 characters, avoiding collisions with existing siblings and retained `deleted` records) when creating blocks automatically, while hand-authored files and Layer 2 Entity Specifications may use any valid `[A-Za-z0-9_-]{1,64}` token (or tighten `<block_id>` further per Entity Specification).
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

Every Entity and Block in a Vault has a unique, deterministic, rule-independent **Canonical Node Address** formed by joining its ancestor IDs from the root Entity down to the target node with `:` (`U+003A`):

```ebnf
node-address = entity-id { ":" block-id } ;
```

Because `:` is forbidden inside both `<entity_id>` and `<block_id>` (`NOM-ID-001`), splitting a `<node-address>` on `:` yields a unique path from Entity to target node in `O(L)` time:

| Canonical Address | Target Node | Validity Rule |
| :--- | :--- | :--- |
| `8jKaCdOkD2` | Entity `8jKaCdOkD2` | Valid if exactly one `.nom` file in the Vault has Entity ID `8jKaCdOkD2`. |
| `8jKaCdOkD2:intro` | Top-Level Block `intro` inside Entity `8jKaCdOkD2` | Valid. |
| `8jKaCdOkD2:intro:intro` | Sub-Block `intro` inside Top-Level Block `intro` | Valid. Parent and child Block IDs may reuse the same string. |
| `4x9p2mOkD2:intro:intro` | Sub-Block `intro` inside Entity `4x9p2mOkD2` | Valid simultaneously with `8jKaCdOkD2:intro:intro` and uniquely distinguishable. |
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

- **Unicode Scalar Length Measurement:** Whenever a character-length bound applies to decoded string content, measure length in **decoded Unicode scalar values** (`U+0000..U+10FFFF` excluding UTF-16 surrogates `U+D800..U+DFFF`) without applying `NFC`/`NFD` normalization. Byte-size limits (`MAX_FILE_BYTES`, `MAX_TOKEN_BYTES`, `MAX_BLOCK_ID_LENGTH`, `MAX_VERSION_LENGTH`) measure raw UTF-8 bytes.
- **Semantic Version (`<semver>`):** Unquoted bare word `<MAJOR>.<MINOR>.<PATCH>` (`<= MAX_VERSION_LENGTH = 32` ASCII bytes) where each segment is a canonical non-negative ASCII integer (`0` or `[1-9][0-9]*` without leading zeros). Used by `NOM <version>` (restricted to `1.0.0`) and Entity `<entity_version>` (any syntactically valid `<MAJOR>.<MINOR>.<PATCH>` at Layer 1).
- **Retention Days (`<retention_days>`):** Unquoted canonical positive ASCII integer (`[1-9][0-9]*`, no sign, no leading zeros) in `1..=MAX_DELETED_RETENTION_DAYS` (`3_650`; raw token length `<= MAX_NUMBER_LENGTH = 24`). Used exclusively on the root `deleted <retention_days> {` header (`InvalidNumber` if quoted, `0`, signed, leading-zero, or non-integer; `LimitExceeded` if raw length `> 24` or value `> 3_650`).
- **UTC Timestamp (`<utc-timestamp>`):** Proleptic Gregorian ISO-8601 UTC instant written as `1` or `2` unquoted bare words, used by Entity `created`/`modified`, Top-Level Block `created`/`modified`, and `deleted` `block` records:
  - `YYYY-MM-DD` (defaults clock to `00:00:00`), or
  - `YYYY-MM-DD HH:MM[:SS]` (omitted `:SS` defaults to `:00`).
  - Valid calendar range: `0001-01-01 00:00:00` through `9999-12-31 23:59:59` UTC inclusive, honoring proleptic Gregorian leap-year rules (`divisible by 4`, except century years not `divisible by 400`). Parsing performs zero time-zone conversion. Quoted leading tokens, malformed dates/clocks, or out-of-range instants MUST fail with `InvalidTimestamp` (`UnexpectedToken` on excess arguments).

### 5.2 Validation Contract and Deterministic Error Precedence (`NOM-VAL-001`)

A conforming Base Reader MUST reject invalid `.nom` input deterministically with a structured error code ([Appendix A.1](#a1-base-error-codes-nom-err-001)) and 1-based line/column span, evaluating checks in this exact precedence order:

1. **Stage 1: File Size and Lexical/Security Gate:** Check `MAX_FILE_BYTES` before reading byte `MAX_FILE_BYTES + 1` (`LimitExceeded`). Validate UTF-8 encoding, leading BOM prohibition, null bytes, standalone `CR`, disallowed C0/C1 controls, Unicode BiDi overrides/isolates, non-ASCII horizontal whitespace outside `"..."`/comments, mid-token attached `"` (`UnexpectedToken`), string termination (`UnterminatedString`), escape sequences (`InvalidEscapeSequence`), and `MAX_TOKEN_BYTES` (`LimitExceeded`).
2. **Stage 2: Structural Framing and Base Bounds Gate:** Enforce `MAX_LINE_COUNT`, `MAX_NESTING_DEPTH`, `MAX_BLOCKS_PER_FILE`, `MAX_STMTS_PER_BLOCK` (and `MAX_DELETED_RECORDS` inside `deleted`), and `MAX_ARGS_PER_STMT` **before** scanning or allocating the `(N+1)`-th element (`LimitExceeded`). Verify exact `NOM 1.0.0` (`MissingVersionHeader` / `UnsupportedVersion`), root sequence of exact `1` Entity (`MissingEntity` / `MultipleEntities`) followed by exact `1` `deleted <retention_days>` block (`MissingDeletedBlock` / `DuplicateDirective`), depth-0 root directive prohibition (`UnexpectedRootDirective`), directive name syntax (`InvalidDirectiveName`), attached `{`, header argument counts, unique identifier-only `<header_flag>` tokens (`InvalidBlockHeader`), forbidden nested blocks inside `deleted` (`UnexpectedBlock`), allowed `block` directive inside `deleted` (`UnknownDirective`), unmatched `}` (`UnexpectedClosingBrace`), trailing tokens after `{` or `}` (`UnexpectedToken`), zero-argument Fields (`MissingDirectiveArgument`), and unclosed blocks at `EOF` (`UnclosedBlock`).
3. **Stage 3: Base Identity, Version, Retention, and Timestamp Invariants:** Validate 10-char Base62 `<entity_id>` and safe-ASCII `<block_id>` (`InvalidIdentifier` / `LimitExceeded`), `<entity_version>` (`InvalidVersion` / `LimitExceeded`), `<retention_days>` (`InvalidNumber` / `LimitExceeded`), mandatory singleton `created` and `modified` with `modified >= created` on both the Entity and every Top-Level Block (`DuplicateDirective`, `InvalidTimestamp`, `MissingRequiredDirective` upon closing `}`), `deleted` entry timestamps (`InvalidTimestamp`), and intra-file sibling and live-vs-`deleted` Block ID uniqueness (`DuplicateIdentifier`).
4. **Stage 4: Vault-Wide and Layer 2 Checks (Outside Single-File Base Parsing):**
   - Vault Address Resolver enforces vault-wide Entity ID uniqueness (`DuplicateEntityId`).
   - Entity-Spec Validators (when an external Entity Specification matches `(<entity_directive>, <entity_version>)`) apply Layer 2 semantic checks without altering Stage 1 to 3 verdicts.

### 5.3 Base Resource Bounds (`NOM-VAL-002`)

Enforce every resource bound below **before** allocating the `(N+1)`-th element (`LimitExceeded` on violation). External Entity Specifications MAY tighten bounds further, never relax base ceilings:

| Bound Name | Limit | Scope and Counting Rule |
| :--- | :--- | :--- |
| `MAX_FILE_BYTES` | `4_194_304` (`4 MiB`) | Maximum input or canonical serialized `.nom` file size in UTF-8 bytes. |
| `MAX_LINE_COUNT` | `65_536` | Maximum physical lines per `.nom` file (input or canonical output). |
| `MAX_NESTING_DEPTH` | `8` | Maximum open `{ ... }` brace nesting depth inside the Entity (`0` File, `1` Entity, `2` Top-Level Block, `3..8` nested Sub-Blocks). |
| `MAX_BLOCKS_PER_FILE` | `4_096` | Maximum total Block nodes inside the Entity (Top-Level Blocks plus all nested Sub-Blocks). |
| `MAX_STMTS_PER_BLOCK` | `2_048` | Maximum direct child statements (Fields + direct child Blocks) inside the Entity or any Block. |
| `MAX_DELETED_RECORDS` | `4_096` | Maximum `block` tombstone entries inside the root `deleted` block. |
| `MAX_DELETED_RETENTION_DAYS` | `3_650` | Maximum `<retention_days>` integer on `deleted <retention_days> {` (`1..=3650`, default `30`). |
| `MAX_ARGS_PER_STMT` | `64` | Maximum arguments on a single Field directive statement, or header tokens after `<directive_name>` before `{` on an Entity or Block header. |
| `MAX_BLOCK_ID_LENGTH` | `64` | Maximum ASCII byte length of any `<block_id>` (`1..=64`). (`<entity_id>` is fixed at exactly `10` ASCII bytes.) |
| `MAX_VERSION_LENGTH` | `32` | Maximum ASCII byte length of `<entity_version>` (`<MAJOR>.<MINOR>.<PATCH>`). |
| `MAX_NUMBER_LENGTH` | `24` | Maximum raw ASCII characters in a base integer token (`<retention_days>`). |
| `MAX_TOKEN_BYTES` | `65_536` (`64 KiB`) | Maximum raw UTF-8 byte length of a single bare-word or quoted string token. |

## 6. Canonical Base Serialization

### 6.1 Canonical Serialization Contract (`NOM-SER-001`)

Two independently implemented Canonical Serializers MUST emit **byte-for-byte identical UTF-8 output and identical SHA-256 digests** for the same decoded base model (under identical Layer 2 ordering rules, when present):

- Re-parsing canonical output MUST reproduce an equal base model (`NOM-MODEL-003`) with identical Entity ID, Block IDs, Entity version, header flags, canonical addresses, `created`/`modified` timestamps, and `deleted` state.
- Validate the complete serialized byte stream against all `NOM-VAL-002` bounds before publication. If canonical escaping or indentation causes any bound to be exceeded, fail with `LimitExceeded` without truncating data.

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
   - Emit zero blank lines inside Block bodies or inside `deleted`.
   - Emit exactly one blank line (`\n`) between the Entity's closing `}` and the mandatory trailing `deleted <retention_days> {` header. Always emit `deleted <retention_days> {\n...\n}\n` even when `0` entries exist.
3. **Indentation and Single-Space Separation:**
   - Indent with **`4` ASCII spaces (`0x20`) per open brace depth** (`0` spaces at depth `0` for `NOM 1.0.0`, Entity header/closer, and `deleted` header/closer; `4` spaces for Entity children, Top-Level Block headers/closers, and `deleted` entries; `8` spaces for Top-Level Block children; `4 * depth` for nested Sub-Blocks). Never emit `\t` for indentation.
   - Separate every token (directive name, ID, version, retention days, header flags, opening `{`, arguments) by **exactly `1` ASCII space (`0x20`)**. Perform zero dynamic column alignment.
4. **String Escaping and Timestamp Precision:**
   - Emit all `QuotedString` arguments using double quotes `"..."`, escaping **only** `"` (`\"`), `\` (`\\`), `LF` (`\n`), `CR` (`\r`), and `HT` (`\t`), emitting all other decoded Unicode scalar values unescaped without Unicode normalization.
   - Emit `BareWord` arguments and `<header_flag>` tokens verbatim.
   - Emit all base UTC timestamps (Entity `created`/`modified`, Top-Level Block `created`/`modified`, and `deleted` entry timestamps) uniformly as **`YYYY-MM-DD HH:MM:SS`** (`19` ASCII characters, zero-padded seconds).

### 6.3 Statement and Flag Order Preservation (`NOM-SER-003`)

- **Inside the Entity:** Emit `created YYYY-MM-DD HH:MM:SS` first, `modified YYYY-MM-DD HH:MM:SS` second, then remaining direct Entity Fields in declared order, then Top-Level Blocks in declared logical order.
- **Inside each Top-Level Block:** Emit `created YYYY-MM-DD HH:MM:SS` first, `modified YYYY-MM-DD HH:MM:SS` second, then all remaining Fields and nested Sub-Blocks in declared order.
- **Inside `deleted`:** Always emit `block <block_id> YYYY-MM-DD HH:MM:SS` entries sorted by ascending ASCII `<block_id>`.
- **Header Flags and Layer 2 Overrides:** Preserve declared `<header_flag>` order and non-base Field/Sub-Block order at the base layer. An external Entity Specification MAY define a deterministic canonical order for header flags or non-base Fields/Sub-Blocks within its own entity type; Top-Level Block order remains user/sync-ordered unless explicitly overridden by a Layer 2 Entity Specification.

## Part B: Base-Level Synchronization and Revisions

Part B defines the synchronization boundaries, `created`/`modified` revision rules, `deleted` tombstone lifecycle, and deterministic reconciliation pipeline at the format level, independent of any concrete storage engine or network protocol.

## 7. Sync Boundaries, Revisions, Tombstones, and Reconciliation

### 7.1 Dual Sync Granularity: Entity Metadata/Order vs. Top-Level Block Content (`NOM-SYNC-001`)

Synchronization inside a `.nom` file operates cleanly across three decoupled layers within the single Entity file:

1. **Top-Level Block Content (Level 2a, Primary Content Sync Unit):** Each Top-Level Block is reconciled independently by `<block_id>` using its own `created` and `modified` timestamps. Nested Sub-Blocks (Level 2b) and Block Fields (Level 3) belong strictly to their enclosing Top-Level Block.
2. **Entity-Level Metadata and Top-Level Block Order (Level 1):** The Entity's `<entity_version>`, header flags, direct Entity Fields, and the logical sequence of Top-Level Blocks are tracked by the Entity's own `created` and `modified` timestamps.
   - **Strict Isolation Invariant:** Editing content, flags, Fields, or nested Sub-Blocks **inside** an existing Top-Level Block MUST NOT advance Entity `modified`. Conversely, reordering Top-Level Blocks or editing direct Entity Fields advances Entity `modified` and MUST NOT advance any Top-Level Block's `modified`.
3. **Tombstone Container (`deleted <retention_days> { ... }`):** Tracks recently deleted Top-Level Block IDs and deletion timestamps across devices without advancing live block revisions.

### 7.2 The `created` and `modified` Revision Elements (`NOM-SYNC-002`)

Both the **Entity** and every **Top-Level Block** carry mandatory singleton `created` and `modified` UTC timestamp Fields satisfying `modified >= created` (`NOM-TYPE-001`):

1. **Creation:** When creating a new Entity or Top-Level Block, set `created = now_utc` and `modified = created`. Ordinary edits MUST NEVER alter `created`.
2. **Entity-Level Mutation Bubbling:** Any change to `<entity_version>`, Entity header flags, direct Entity Fields, or the ordering of existing Top-Level Blocks MUST advance Entity `modified`:
   ```text
   new_modified = max(now_utc, previous_modified + 1 second, created)
   ```
3. **Top-Level Block Sub-Tree Mutation Bubbling:** Any change to a Top-Level Block's header flags, direct Fields, or any nested Sub-Block (including Sub-Block flags, Fields, additions, removals, or reordering at any nesting depth) MUST advance that enclosing Top-Level Block's `modified`:
   ```text
   new_modified = max(now_utc, previous_modified + 1 second, created)
   ```
   (Overflow past `9999-12-31 23:59:59` UTC MUST fail with `InvalidTimestamp`.)
4. **Deterministic Merge Revision (Clock-Free):** Whenever reconciliation produces a merged Entity-level state or Top-Level Block payload that differs from the greatest existing input version's payload, compute without reading wall-clock `now`:
   ```text
   merged_modified = max_{X in Inputs}(X.modified) + 1 second
   ```
   **Idempotence:** If the merged payload equals the greatest existing input version's payload, preserve that input's `modified` timestamp unchanged.
5. **Sub-Block Neutrality:** Nested Sub-Blocks carry no base `created` or `modified` tracking; any `created` or `modified` Field inside a Sub-Block is treated strictly as ordinary Layer 2 data.

### 7.3 The `deleted` Tombstone Lifecycle and Save-Time Expiry Pruning (`NOM-SYNC-003`)

Every `.nom` file ends with `deleted <retention_days> { ... }` (`1..=3650`, default `30` on newly created files):

1. **Recording a Top-Level Block Deletion:** When a live Top-Level Block `<block_id>` is deleted, remove the live block from the Entity and insert `block <block_id> <deleted_at>` into `deleted`, where:
   ```text
   deleted_at = max(now_utc, block.modified + 1 second)
   ```
   (and advance Entity `modified` because the Entity's block list changed).
2. **Save-Time Expiry Pruning (Never on Read-Only Load):**
   - Read-only loading (`NOM-MODEL-001`) MUST preserve all `deleted` records verbatim regardless of age.
   - During save / mutation / sync publication at captured instant `now_utc`, remove every entry in `deleted` satisfying:
     ```text
     now_utc - deleted_at >= retention_days * 86_400 seconds
     ```
     (retaining entries where `deleted_at > now_utc` or `now_utc - deleted_at < retention_days * 86_400`).
   - Once an entry has expired and been removed from `deleted`, any older offline copy still carrying that Top-Level Block is no longer suppressed by a tombstone and reconciles as a newly added block during future synchronization.
3. **No ID Reuse Against Active Tombstones:** Authoring tools creating a new Top-Level Block MUST NOT assign a `<block_id>` currently present in `deleted` (and any manual reuse of a tombstoned `<block_id>` requires removing it from `deleted` first; simultaneous presence fails with `DuplicateIdentifier`).

### 7.4 Deterministic Reconciliation Pipeline (`NOM-SYNC-004`)

Given an optional common baseline `B`, local snapshot `L`, and remote snapshot `R`, a conforming Reconciler executes the six commutative steps below (`merge(B, L, R) == merge(B, R, L)`):

1. **Step 1: Identity Gate:** Verify `L.entity.id == R.entity.id` (and `B.entity.id == L.entity.id` when `B` is present). Abort without modifying storage with `EntityMismatch` if Entity IDs differ.
2. **Step 2: Tombstone Combination and `DeletionConflict` Screening:**
   - **Retention Days:** Reconcile `retentionDays` via three-way baseline `B` (`L == R -> L`, `L == B -> R`, `R == B -> L`); on concurrent divergence or absent `B`, take `max(L.retentionDays, R.retentionDays)` (fail-safe: never shorten retention silently).
   - **Combined Tombstones:** Union `L.deleted.records` and `R.deleted.records` by `<block_id>`, keeping the later UTC `deleted_at` when both sides contain the same `<block_id>`. When `B` contains a Top-Level Block `<block_id>` absent from one side's live blocks and absent from that side's `deleted` (for example, after expiry or external edit), evaluate presence conservatively: if untouched on the surviving side relative to `B` and not expired, synthesize its deletion record; if modified on the surviving side, classify as `DeletionConflict`.
   - **Live vs. Tombstone Screening:** For every `<block_id>` live on one side (`S`) and present in the opposing side's `deleted` (`T`):
     - If `B` contains `<block_id>` and `S[id]`'s normalized payload (excluding `modified`) equals `B[id]`'s payload -> deletion wins cleanly (discard live copy, retain tombstone).
     - Else if `B` is absent and `S[id].modified <= T.deleted_at` -> deletion wins cleanly (discard live copy, retain tombstone).
     - Otherwise (live block was edited relative to `B`, newly created relative to `B`, or `S[id].modified > T.deleted_at` without `B`) -> classify as **`DeletionConflict`** and withhold publication until explicit user resolution:
       - **`Delete`:** Remove live block, retain tombstone with `deleted_at = max(now_utc, S[id].modified + 1s, T.deleted_at + 1s)`.
       - **`Keep`:** Retain live block with `modified = max(now_utc, S[id].modified + 1s, T.deleted_at + 1s)` and remove `<block_id>` from `deleted`.
3. **Step 3: Entity Metadata Reconciliation (`version`, `flags`, Direct Fields):**
   - Compare `(version, flags, direct_fields)` across `(B, L, R)` (excluding `created` and `modified`).
   - Apply three-way fast paths when `B` is present (`L == R -> L`, `L == B -> R`, `R == B -> L`).
   - On true concurrent Entity metadata divergence (or `B` absent), select Entity metadata winner `W_E` by:
     1. Later Entity `modified` UTC timestamp.
     2. Equal Entity `modified`: lexicographically greater unsigned UTF-8 bytes of the canonical Entity header + direct Fields (excluding Entity `modified` and Top-Level Blocks).
   - Keep `Entity.created` from `B` when present, else from `W_E`.
4. **Step 4: Independent Surviving Top-Level Block Content Reconciliation:**
   - For each surviving Top-Level Block `<block_id>` present on only one side (including blocks whose prior tombstone already expired and was pruned): preserve verbatim.
   - For each surviving Top-Level Block `<block_id>` present on both `L` and `R`:
     - Apply three-way fast paths when `B` contains `<block_id>` (`L == R`, `L == B -> R`, `R == B -> L`, comparing normalized sub-tree payloads excluding `modified`).
     - On true concurrent modification (both differ from `B[id]`, or `B` absent):
       - **With Active Layer 2 Entity-Spec Merge Rule:** Delegate block-internal merging to the external Entity Specification's strategy for `<block_directive>` (preserving `created` from `B` or winner `W`).
       - **Rule-Blind Base Fallback (Graceful Degradation / Default):** Select winning block `W` by:
         1. Later block `modified` UTC timestamp.
         2. Equal block `modified`: lexicographically greater unsigned UTF-8 bytes of the canonical Top-Level Block (directive name, `<block_id>`, header flags, `created`, remaining Fields, and nested Sub-Blocks) **excluding** the `modified` Field line (`NOM-SER-002`).
     - Assign block `modified` via `NOM-SYNC-002` Step 4 (idempotent reuse or clock-free `max(inputs) + 1s`).
5. **Step 5: Surviving Top-Level Block Order Reconciliation (3-Way Winner-Anchored List Merge):**
   - Let `S` be the set of surviving live Top-Level Block IDs after Steps 2 and 4.
   - When `B` is present, let `B_shared`, `L_shared`, and `R_shared` be the relative orders of IDs in `B ∩ S` as listed in `B`, `L`, and `R` respectively:
     - If `L_shared == R_shared`: base order is `L_shared`.
     - Else if `L_shared == B_shared`: base order is `R_shared` (only R reordered).
     - Else if `R_shared == B_shared`: base order is `L_shared` (only L reordered).
     - Else (true concurrent reorder): select winning order `W_ord` by later Entity `modified`, breaking ties by lexicographically greater ordered ID list (`L.order` vs. `R.order`), and take `W_ord` filtered to `S`.
   - When `B` is absent: select winning order `W_ord` by later Entity `modified` (tie-breaking by lexicographically greater ordered ID list) and filter to `S`.
   - Append all surviving IDs in `S` not yet placed (newly added blocks) sorted deterministically by ascending `(block.created, block_id)`.
   - Assign final `Entity.modified` via `NOM-SYNC-002` Step 4 by comparing final `(version, flags, direct_fields, block_order)` against the greatest existing input Entity (never bumping `Entity.modified` solely because Top-Level Block content changed).
6. **Step 6: Save-Time Pruning and Complete Candidate Validation:**
   - On publication/save, prune expired `deleted` records per `NOM-SYNC-003` Step 2.
   - Validate the complete canonical output against `NOM-VAL-001` and `NOM-VAL-002` before writing bytes; abort without mutation on any error or unresolved `DeletionConflict`.

### 7.5 Transport and Storage Independence (`NOM-SYNC-005`)

- Reconciliation is a pure, side-effect-free function over decoded snapshots `(B, L, R)` producing either a validated canonical `NOM 1.0.0` candidate or a structured conflict/error outcome.
- This specification imposes no requirement on how a host system implements local file locking, atomic disk writes, baseline persistence, or network transport protocols. Those bindings belong to separate transport/storage profiles external to `NOM Base`.

## Part C: Separation of NOM Base and Entity Specifications

Part C defines the contract between `NOM Base` (Layer 1) and all higher-level Entity Specifications (Layer 2).

## 8. Layering, Graceful Degradation, and Extension Boundaries

### 8.1 NOM Base vs. External Entity Specifications (`NOM-EXT-001`)

| Concern | Layer 1: NOM Base (This Specification) | Layer 2: External Entity Specifications (Separate Documents) |
| :--- | :--- | :--- |
| **Encoding, Security & Lexical Tokens** | Defined normatively (`NOM-LEX-001` to `NOM-LEX-003`; double-quoted strings only). | Inherited unchanged. |
| **Four-Level Hierarchy, Prefixes & `deleted`** | Defined normatively (`NOM-MODEL-002`, `NOM-GRAM-001`): `NOM 1.0.0`, Entity `<name> <entity_id> <version> [<flag>...]`, Block `<name> <block_id> [<flag>...]`, trailing `deleted <days>`. | Defines concrete Entity, Block, flag, and Field vocabularies, Entity version semantics, and permitted nesting shapes. |
| **Identifiers & Canonical Addressing** | Defined normatively (`NOM-ID-001` to `NOM-ADDR-001`): 10-char Base62 `<entity_id>`, safe-ASCII `[A-Za-z0-9_-]{1,64}` `<block_id>`, `<entity_id>[:<block_id>]*`. | Inherited unchanged; may tighten `<block_id>` constraints and specify reference syntax targeting `<node-address>` values. |
| **Field Types & Cardinality** | Preserves header flags and Field tokens (`BareWord` / `QuotedString`); enforces `NOM 1.0.0`, `<entity_version>`, Entity and Top-Level Block `created`/`modified` (`modified >= created`), and `deleted` entries. Ignores `created`/`modified` inside Sub-Blocks. | Defines required/optional domain Fields, header flags, multiplicity, value types, inline syntax, defaults, and cross-node invariants. |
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
2. **No Security or Bound Weakening:** MUST NOT accept byte sequences rejected by `NOM-LEX-001` or exceed any `NOM-VAL-002` base ceiling.
3. **No Address Incompatibility:** MUST NOT permit `<entity_id>` or `<block_id>` values violating `NOM-ID-001` or introduce alternative addressing that breaks `<entity_id>[:<block_id>]*` uniqueness (`NOM-ID-002`, `NOM-ADDR-001`).
4. **No Sync-Boundary Violation:** MUST NOT redefine base sync boundaries, violate Entity vs. Top-Level Block `modified` isolation, or alter `created`/`modified` (`modified >= created`) or `deleted` tombstone semantics (`NOM-SYNC-001` to `NOM-SYNC-004`).

## Appendix A: Base Error Index, Sync Outcomes, and Rule ID Index

### A.1 Base Error Codes (`NOM-ERR-001`)

Conforming Base Readers and Serializers MUST report structured error codes paired with 1-based line and column coordinates:

| Error Code | Summary Meaning | Authoritative Rule IDs |
| :--- | :--- | :--- |
| `MissingVersionHeader` | Empty/comment-only file, first depth-`0` statement is not uppercase `NOM <version>`, or bare `NOM` with zero arguments. | `NOM-COMPAT-001`, `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnsupportedVersion` | Initial `NOM <version>` specifies a version other than unquoted `1.0.0`, quotes the version, or supplies extra arguments. | `NOM-COMPAT-001`, `NOM-TYPE-001` |
| `InvalidVersion` | Entity `<entity_version>` is quoted or is not a valid unquoted `<MAJOR>.<MINOR>.<PATCH>` semantic version. | `NOM-COMPAT-001`, `NOM-TYPE-001`, `NOM-VAL-001` |
| `MissingEntity` | Valid `NOM 1.0.0` header is not followed by an Entity block before `deleted` or `EOF`. | `NOM-MODEL-002`, `NOM-GRAM-001` |
| `MultipleEntities` | More than one Entity block (or another non-`deleted` block) is opened at depth `0` in the same `.nom` file. | `NOM-MODEL-002`, `NOM-GRAM-001` |
| `MissingDeletedBlock` | Entity block is not followed by the mandatory trailing root `deleted <retention_days> { ... }` block before `EOF`. | `NOM-MODEL-002`, `NOM-GRAM-001` |
| `UnexpectedRootDirective` | Any Field directive at depth `0` after the initial `NOM 1.0.0` header (including a duplicate `NOM` line). | `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnexpectedBlock` | Nested `{ ... }` block opened inside `deleted`, where nested blocks are forbidden. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnknownDirective` | Any Field inside `deleted` whose directive name is not `block`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `InvalidDirectiveName` | Quoted or malformed leading directive identifier (`[^a-zA-Z_]` start or disallowed character). | `NOM-LEX-003`, `NOM-VAL-001` |
| `InvalidBlockHeader` | Attached `{` without whitespace, missing `<entity_id>`/`<entity_version>` on Entity, missing `<block_id>` on Block, missing/extra header args on `deleted`, or quoted/malformed/duplicate `<header_flag>`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `InvalidIdentifier` | Quoted or malformed 10-char Base62 `<entity_id>`, or quoted/malformed safe-ASCII `[A-Za-z0-9_-]` `<block_id>`. | `NOM-ID-001`, `NOM-VAL-001` |
| `InvalidNumber` | Quoted, `0`, signed, leading-zero, or non-integer `<retention_days>` on `deleted`. | `NOM-TYPE-001`, `NOM-VAL-001` |
| `MissingDirectiveArgument` | Standalone Field directive with zero arguments and no opening `{`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnexpectedToken` | Invalid UTF-8, leading BOM, null/C0/C1 control char, BiDi override/isolate, standalone `CR`, non-ASCII horizontal whitespace outside `"..."`/comments, attached mid-token `"`, trailing non-comment tokens after `{`/`}`, or wrong argument count on `created`/`modified`/`deleted block`. | `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-TYPE-001` |
| `UnterminatedString` | Double-quoted string reaches raw `\r`, `\n`, or `EOF` before its closing `"`. | `NOM-LEX-003` |
| `InvalidEscapeSequence` | Unknown backslash escape sequence inside `"..."` outside `\"`, `\\`, `\n`, `\r`, `\t`. | `NOM-LEX-003` |
| `UnclosedBlock` | `EOF` reached while open brace nesting depth `> 0`. | `NOM-GRAM-001` |
| `UnexpectedClosingBrace` | `}` encountered at depth `0`. | `NOM-GRAM-001` |
| `DuplicateIdentifier` | Duplicate sibling `<block_id>` under the same parent, duplicate `<block_id>` inside `deleted`, or live Top-Level Block colliding with a `deleted` entry. | `NOM-ID-002`, `NOM-VAL-001` |
| `DuplicateEntityId` | Two `.nom` files in the same Vault declare the same vault-wide `<entity_id>`. | `NOM-ID-002`, `NOM-VAL-001` |
| `DuplicateDirective` | Repeated base singleton (`created` or `modified` inside the Entity or same Top-Level Block, or repeated root `deleted` block). | `NOM-GRAM-001`, `NOM-SYNC-002`, `NOM-VAL-001` |
| `MissingRequiredDirective` | Entity or Top-Level Block closes without declaring both mandatory `created` and `modified` Fields. | `NOM-GRAM-001`, `NOM-SYNC-002`, `NOM-VAL-001` |
| `InvalidTimestamp` | Malformed, quoted, or out-of-range UTC `<utc-timestamp>` on `created`/`modified`/`deleted block`, `modified < created` on Entity or Top-Level Block, or revision overflow past `9999-12-31 23:59:59`. | `NOM-TYPE-001`, `NOM-SYNC-002`, `NOM-VAL-001` |
| `LimitExceeded` | Any base `MAX_*` bound in `NOM-VAL-002` is exceeded on input, merge, or canonical output. | `NOM-VAL-002`, `NOM-SER-001` |

### A.2 Synchronization Outcomes (`NOM-ERR-002`)

These outcomes represent synchronization conflicts rather than malformed `.nom` syntax; while unresolved, publication is withheld:

| Outcome Code | Summary Meaning | Authoritative Rule IDs |
| :--- | :--- | :--- |
| `EntityMismatch` | Reconciler inputs carry different `<entity_id>` values (`L.entity.id != R.entity.id` or `B.entity.id != L.entity.id`). | `NOM-SYNC-004` |
| `DeletionConflict` | A modified live Top-Level Block conflicts with an opposing non-expired `deleted` record; requires explicit `Delete` or `Keep` resolution. | `NOM-SYNC-003`, `NOM-SYNC-004` |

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
