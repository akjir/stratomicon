# NOM Base Format Specification (Working Draft)

**Version:** 1.0.0-draft
**Status:** Working draft (NOM Base format only)
**File Extension:** `.nom`
**Character Encoding:** UTF-8

This working draft defines the universal, rule-blind **NOM Base** (`1.0.0`) plain-text data format. It is strictly implementation-agnostic and specifies only the foundational format grammar, four-level structural model, versioned Entity headers, optional header flags, Top-Level Block `created`/`modified` revision fields, universal identifiers and canonical addressing, resource bounds, canonical serialization, Top-Level Block synchronization boundary, and the extensibility contract for higher-level specifications.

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
  - [7. Sync Boundary, Revision Model, and Reconciliation Contract](#7-sync-boundary-revision-model-and-reconciliation-contract)
- [Part C: Separation of NOM Base and Entity Specifications](#part-c-separation-of-nom-base-and-entity-specifications)
  - [8. Layering, Graceful Degradation, and Extension Boundaries](#8-layering-graceful-degradation-and-extension-boundaries)
- [Appendix A: Base Error Index and Rule ID Index](#appendix-a-base-error-index-and-rule-id-index)
- [Appendix B: Open Design Decisions Before v1.0 Freeze *(Informative)*](#appendix-b-open-design-decisions-before-v10-freeze-informative)

## 1. Scope, Terminology, and Conformance

`NOM` is a deterministic, line-oriented, brace-block plain-text format designed for human readability, machine-readable structured data, path-independent addressing, and block-level synchronization across collections of `.nom` files (referred to as a **Vault**).

This specification is organized into three normative parts:

| Part | Guiding Question | Scope |
| :--- | :--- | :--- |
| [Part A: NOM Base Model and Syntax](#part-a-nom-base-model-and-syntax) (Sections 2 to 6) | Which `.nom` byte sequences are structurally valid, what four-level node tree and canonical addresses do they denote, and how are they serialized deterministically? | Four-level hierarchy, versioned Entity headers, header flags, lexical tokens, security filtering, rule-blind grammar, universal IDs, colon-chained addressing, base bounds, and canonical output |
| [Part B: Base-Level Synchronization and Revisions](#part-b-base-level-synchronization-and-revisions) (Section 7) | What is the atomic sync boundary inside a `.nom` file, how do `created` and `modified` revisions behave, and how do conflicting Top-Level Blocks reconcile deterministically? | Top-Level Block sync unit, mandatory `created`/`modified` UTC revision rules, rule-blind default reconciliation, and transport/storage independence |
| [Part C: Separation of NOM Base and Entity Specifications](#part-c-separation-of-nom-base-and-entity-specifications) (Section 8) | How does `NOM Base` stay independent of concrete entity schemas while guaranteeing interoperability and graceful degradation? | Layer 1 vs. Layer 2 responsibility split, graceful degradation for unknown directives/flags/versions, and extension constraints |

### 1.1 Purpose, Scope, and Design Principles

1. **Four-Level Base Model:** Syntactically, every non-comment statement in a `.nom` file is a **Directive**. Semantically, `NOM Base` distinguishes exactly four levels (**File**, **Entity**, **Block**, **Field**) recognized solely by `{ ... }` brace nesting without external schema knowledge. There is no separate `Item` construct: repeatable or structured sub-units are represented either as Fields or as recursively nested Blocks.
2. **Uniform Fixed Prefixes with Open Extensions:**
   - Every **Entity** header begins with `<directive> <id> <version>` followed by zero or more optional header flags before `{`.
   - Every **Block** header (both Top-Level Blocks and nested Sub-Blocks) begins with `<directive> <id>` followed by zero or more optional header flags before `{`.
   - Every **Top-Level Block** (direct Block child of the Entity) always carries the mandatory base Fields `created` and `modified`. Nested Sub-Blocks do not carry these base Fields.
   - All optional header flags and all remaining directives/Fields are defined solely by external Entity Specifications.
3. **Rule-Blind Parsing and Graceful Degradation:** A conforming Base Reader parses, validates structural invariants, resolves canonical addresses, and round-trips any valid `.nom` file without knowing the semantics of any specific Entity, Block, flag, or Entity version.
4. **Single-Pass Linear Grammar:** Conforming scanners and parsers tokenize and parse `.nom` files in a single `O(N)` linear pass without regular expressions or backtracking.
5. **Two-Layer Validation:**
   - **Layer 1 (NOM Base, Mandatory):** UTF-8 and control/BiDi security filtering, lexical tokens, `NOM <version>` header, four-level `{ ... }` framing, Entity `<version>` syntax, node ID syntax and scope uniqueness, Top-Level Block `created`/`modified` presence and syntax, and base resource bounds.
   - **Layer 2 (External Entity Specifications, Layered):** Concrete Entity, Block, flag, and Field vocabularies, supported Entity version semantics, required domain fields, value types, nesting constraints, cross-node references, and entity-specific merge strategies.
6. **No Empty Directives:** Field directives with zero arguments are rejected (`MissingDirectiveArgument`). Optional absent values MUST be omitted rather than written as bare directive names.
7. **Strict Entity Neutrality:** This specification defines zero concrete entity types. Each entity type (such as `document`, `template`, `ruleset`, or any other domain or meta-schema entity) is defined in its own separate specification.

### 1.2 Normative Conventions and Rule Identifiers

#### Normative and Informative Text (`NOM-META-001`)

The key words `MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL` in this document are to be interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) and [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals.

Normative sections remain binding in full even where declarative statements do not repeat uppercase BCP 14 keywords. Sections marked `*(Informative)*` and `[OPEN DECISION]` notes clarify intent or track unresolved choices and do not override normative rules.

#### Stable Rule Identifiers (`NOM-META-002`)

Cohesive normative rules carry chapter-independent identifiers of the form `NOM-<AREA>-<NNN>` (for example, `NOM-LEX-001` or `NOM-SYNC-002`), indexed in [Appendix A.2](#a2-normative-rule-id-index-nom-trace-001):

- Moving or renumbering sections in future revisions MUST NOT alter locked Rule IDs once v1.0 freezes, and Rule IDs MUST NOT be reassigned to unrelated semantics.
- Error index entries ([Appendix A.1](#a1-base-error-codes-nom-err-001)) and future conformance test suites reference Rule IDs alongside section links.

### 1.3 Conformance Roles

#### Role Obligations (`NOM-CONF-001`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role without weakening mandatory checks, error codes, or bounds:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Base Reader (Parser)** | Decode a `.nom` UTF-8 byte stream into the four-level base tree without storage side effects, external schema dependencies, or wall-clock mutations. | Sections 1 to 5; Appendix A.1 |
| **Canonical Serializer** | Emit a decoded base tree in byte-exact canonical `NOM 1.0.0` UTF-8 form and validate output resource bounds before publication. | Sections 2, 4, 5, 6; Appendix A.1 |
| **Vault Address Resolver** | Enforce vault-wide Entity ID uniqueness across a collection of `.nom` files and resolve `<entity_id>[:<block_id>]*` addresses independently of filesystem paths or Entity Specifications. | All **Base Reader** sections, plus Section 4.2 to 4.3 |
| **Reconciler** | Reconcile concurrent `.nom` snapshots purely at the Top-Level Block boundary using `created`/`modified` UTC revisions, an optional common baseline `B`, and deterministic tie-breaking. | All **Base Reader** and **Canonical Serializer** sections, plus Section 7 |
| **Entity-Spec Validator *(Extension Role)*** | Apply one or more external Layer 2 Entity Specifications (keyed by `<entity_directive>` and `<entity_version>`) on top of valid Layer 1 base trees while preserving graceful degradation for unrecognized entities. | All **Base Reader** sections, plus Section 8 |

### 1.4 Version Headers and Compatibility Contract

#### Version Handling Contract (`NOM-COMPAT-001`)

`NOM` separates base format versioning from entity-schema versioning across two explicit version positions:

1. **Base Format Version (`NOM <version>` at Depth `0`):** Every conforming `.nom` file MUST start at depth `0` with the header Field `NOM <version>` (preceded only by optional blank lines and `#` comments). For this specification, `<version>` is the unquoted bare word `1.0.0`:

| Initial Depth-`0` Statement | Required Behavior | Storage Effect During Load | Normative Reference |
| :--- | :--- | :--- | :--- |
| `NOM 1.0.0` (exact case, single unquoted argument) | Parse directly under [Part A](#part-a-nom-base-model-and-syntax). | None (strictly read-only) | [Section 3.4](#34-rule-blind-structural-framing-nom-gram-001), [Section 5.1](#51-base-value-primitives-nom-type-001) |
| Empty/comment-only input, first statement not `NOM <version>`, or bare `NOM` with zero arguments | Reject with `MissingVersionHeader`. | None | [Section 5.2](#52-validation-contract-and-deterministic-error-precedence-nom-val-001) |
| Any `<version>` other than unquoted `1.0.0` (including quoted `"1.0.0"`, unknown versions, or extra header arguments) | Reject with `UnsupportedVersion`. | None | [Section 5.1](#51-base-value-primitives-nom-type-001) |

2. **Entity Specification Version (`<entity_version>` on Entity Header):** Every Entity header MUST declare an unquoted semantic version `<MAJOR>.<MINOR>.<PATCH>` immediately after `<entity_id>`.
   - **Layer 1 (Base Reader):** Validates only syntactic `<MAJOR>.<MINOR>.<PATCH>` conformance (`InvalidVersion` if quoted or malformed) and preserves the version verbatim without checking whether any specific Entity version is supported.
   - **Layer 2 (Entity-Spec Validator):** Uses `(<entity_directive>, <entity_version>)` to select and enforce the corresponding external Entity Specification, allowing entity schemas to evolve independently of `NOM 1.0.0`.

> [!NOTE]
> Header keyword casing (`NOM 1.0.0` vs. lowercase `nom 1.0.0`) is tracked in [Appendix B (OD-04)](#appendix-b-open-design-decisions-before-v10-freeze-informative). This draft uses `NOM 1.0.0` verbatim.

### 1.5 Introductory Base Example *(Informative)*

The following domain-neutral example illustrates all four base levels (`File`, versioned `Entity` with optional flag, Top-Level `Block` with optional flag plus mandatory `created` and `modified` Fields, nested `Sub-Block` with optional flag and no base timestamps, and `Field` statements) using abstract placeholder directive names:

```text
NOM 1.0.0

# Level 1: Single Entity root node (<directive> <id> <version> [<flag>...] {)
entity_type alpha 1.0.0 pinned {
    label "Example"

    # Level 2 (Top-Level Block): sync unit with mandatory created and modified Fields
    block_type intro featured {
        created 2026-12-05 11:30:00
        modified 2026-12-05 12:00:00
        summary "Rule-blind NOM Base format."

        # Level 2 (nested Sub-Block): <directive> <id> [<flag>...] {, no base created/modified
        sub_type part-1 locked {
            value "Nested blocks replace a separate Item level."
            rank 1
        }
    }

    block_type link_set {
        created 2026-12-05 12:05:00
        modified 2026-12-05 12:05:00
        target alpha:intro:part-1
    }
}
```

Canonical addresses present in this file:

- `alpha` (Entity, version `1.0.0`, flags `[pinned]`)
- `alpha:intro` (Top-Level Block, sync unit, flags `[featured]`)
- `alpha:intro:part-1` (Nested Sub-Block, flags `[locked]`, synced as part of `alpha:intro`)
- `alpha:link_set` (Top-Level Block, sync unit, flags `[]`)

## Part A: NOM Base Model and Syntax

Part A defines which UTF-8 byte sequences are valid `NOM 1.0.0` base files, the four-level node tree and canonical addresses they denote, base validation bounds, and canonical byte serialization. Part A rules depend neither on wall-clock time `now`, nor on filesystem paths, nor on any external Entity Specification.

## 2. Four-Level Base Model and Invariants

### 2.1 Processing Stages: Decoding, Extension Validation, Addressing, and Mutation (`NOM-MODEL-001`)

Implementations MUST keep the four processing stages below strictly distinct:

| Stage | Purpose | Mutates Stored Bytes or Revisions? | Governing Sections |
| :--- | :--- | :--- | :--- |
| **1. Base Decoding (Layer 1)** | Validate UTF-8/security rules, parse the four-level tree, verify Entity version syntax, header framing, ID syntax, sibling uniqueness, Top-Level Block `created`/`modified` presence and syntax, and base resource bounds. | **No.** Strictly deterministic, path-independent, rule-blind, and wall-clock-free. | [Sections 2 to 5](#2-four-level-base-model-and-invariants) |
| **2. Entity-Spec Validation (Layer 2, Optional)** | Validate a decoded base tree against the external Entity Specification matching `(<entity_directive>, <entity_version>)` when available. | **No.** Read-only validation; unrecognized entities, flags, or versions degrade gracefully without Layer 1 errors. | [Section 8](#8-layering-graceful-degradation-and-extension-boundaries) |
| **3. Vault Address Resolution** | Verify vault-wide Entity ID uniqueness across `.nom` files and resolve `<entity_id>[:<block_id>]*` addresses. | **No.** Never writes `.nom` files or synthesizes replacement IDs. | [Section 4](#4-universal-identifiers-and-canonical-addressing) |
| **4. Mutation and Reconciliation** | Apply edits or reconcile concurrent snapshots, preserve `created`, advance enclosing Top-Level Block `modified` revisions, validate complete candidates, and emit canonical bytes. | **Yes.** Produces updated bytes only after full validation succeeds. | [Sections 6 and 7](#6-canonical-base-serialization) |

A conforming Base Reader MUST NEVER generate missing IDs, synthesize missing `created`/`modified` timestamps, repair malformed versions, discard unrecognized directives or header flags, advance `modified`, or modify storage during loading.

### 2.2 The Four Semantic Levels (`NOM-MODEL-002`)

Syntactically, every non-empty, non-comment statement in a `.nom` file is a **Directive**. Semantically, `NOM Base` partitions every valid `.nom` file into exactly four levels determined solely by `{ ... }` brace nesting:

| Level | Term | Cardinality and Syntax Form | Mandatory ID and Uniqueness Scope | Mandatory Base Fields | Independent Sync Unit? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0` | **File** | Physical UTF-8 `.nom` file; begins with `NOM 1.0.0`, followed by **exact cardinality `1` Entity**. | None (file container only) | `NOM 1.0.0` (header Field) | **No** (file container only) |
| `1` | **Entity** | Single root block node: `<entity_directive> <entity_id> <entity_version> [<flag>...] { ... }`. Contains Fields and Top-Level Blocks. | **Yes.** Unique vault-wide across all `.nom` files in the same Vault. | None (version is in header) | **No** (container for Top-Level Blocks; see [OD-02](#appendix-b-open-design-decisions-before-v10-freeze-informative)) |
| `2a` | **Top-Level Block** | Direct Block child of Entity (depth `1` inside Entity): `<block_directive> <block_id> [<flag>...] { ... }`. Contains Fields and nested Sub-Blocks. | **Yes.** Unique among direct Block children of the Entity. | `created <utc-timestamp>` and `modified <utc-timestamp>` | **Yes** (sole atomic base sync unit) |
| `2b` | **Nested Sub-Block** | Block nested inside another Block (depth `>= 2` inside Entity): `<block_directive> <block_id> [<flag>...] { ... }`. Contains Fields and further nested Sub-Blocks. | **Yes.** Unique among direct Block children of its immediate parent Block. | None (no base `created` or `modified`) | **No** (syncs as part of its enclosing Top-Level Block) |
| `3` | **Field** | Single-line key-value statement without `{ ... }`: `<field_name> <arg1> [<arg2> ...]` at File (header only), Entity, or Block level. | **No.** | None | **No** (belongs to its enclosing Top-Level Block or Entity) |

**Elimination of a Separate Item Concept:** `NOM Base` defines no separate `Item` level. Higher-level Entity Specifications express repeatable or structured sub-units either as repeatable Fields (`<field_name> <args...>`) or as recursively nested Sub-Blocks (`<block_directive> <block_id> [<flag>...] { ... }`).

### 2.3 Decoded Base Tree and Structural Equality (`NOM-MODEL-003`)

A decoded `NOM 1.0.0` file maps losslessly to a four-level base tree:

- **`FileNode`:** `(nomVersion, entity)` where `nomVersion == "1.0.0"` and `entity` is a single `EntityNode`.
- **`EntityNode`:** `(directive, id, version, flags, children)` where `version` is the decoded `<MAJOR>.<MINOR>.<PATCH>` Entity Specification version, `flags` is an ordered list of zero or more unquoted header flag tokens, and `children` is an ordered list of child statements (`FieldNode` or Top-Level `BlockNode`).
- **`BlockNode`:** `(directive, id, flags, depth, created, modified, children)` where `flags` is an ordered list of zero or more unquoted header flag tokens, `depth >= 1` (`depth == 1` denotes a Top-Level Block with mandatory normalized UTC instants `created` and `modified`; `depth >= 2` denotes a nested Sub-Block with `created = absent` and `modified = absent`), and `children` is an ordered list of child statements (`FieldNode` or nested `BlockNode`).
- **`FieldNode`:** `(name, arguments)` where `arguments` is a non-empty ordered list of `ArgumentToken` values (`BareWord(raw)` or `QuotedString(decoded)`).

**Structural Equality:** Two `.nom` representations denote equal base trees when their decoded `FileNode` models are identical, ignoring:

- `#` comments and blank lines;
- horizontal whitespace count (`' '` and `'\t'`) outside quoted strings;
- line ending style (`LF` vs. `CRLF`);
- input string quote style (`"..."` vs. `'...'`, if single-quoted strings are enabled) once decoded to exact Unicode scalar sequences without Unicode normalization (`NFC` or `NFD`);
- equivalent timestamp shorthands (`YYYY-MM-DD` vs. `YYYY-MM-DD 00:00:00`, `HH:MM` vs. `HH:MM:00`) on Top-Level Block `created` and `modified` Fields;
- input position of `created` and `modified` relative to other direct Fields inside a Top-Level Block (since `created` and `modified` are base metadata extracted into canonical leading positions on serialization).

Header `flags` order and statement order among non-base Fields and Blocks ARE significant at the base layer and MUST be preserved unless an external Entity Specification explicitly defines canonical reordering.

## 3. Lexical Syntax and Structural Grammar

### 3.1 Character Encoding and Security Filtering (`NOM-LEX-001`)

- Every `.nom` file MUST be a valid UTF-8 byte sequence.
- Conforming scanners MUST reject ill-formed UTF-8 byte sequences, a leading UTF-8 BOM (`U+FEFF`), null bytes (`U+0000`), ASCII C0 control characters (`U+0001` to `U+001F`, except `U+0009` `HT`, `U+000A` `LF`, and `U+000D` `CR` where permitted below), ASCII `DEL` (`U+007F`), C1 control characters (`U+0080` to `U+009F`), and Unicode Bidirectional override and isolate controls (`U+202A` to `U+202E` and `U+2066` to `U+2069`) **anywhere** in the byte stream (headers, directives, quoted strings, and `#` comments) with `UnexpectedToken`.
- Preserve legitimate Unicode directional marks (`U+200E` `LRM`, `U+200F` `RLM`, `U+061C` `ALM`) inside quoted strings and `#` comments for valid RTL text.
- Scanners MUST respect UTF-8 code-point boundaries at all times.

### 3.2 Whitespace, Line Terminators, and Comments (`NOM-LEX-002`)

- **Horizontal Whitespace:** Outside quoted strings and comments, only ASCII Space (`U+0020`, `' '`) and ASCII Horizontal Tab (`U+0009`, `'\t'`) separate tokens on a line. Reject any non-ASCII Unicode whitespace (such as `U+00A0` NBSP) outside quoted strings and comments with `UnexpectedToken`. Inside `#` comments, non-ASCII Unicode whitespace is valid comment text (subject to `NOM-LEX-001`).
- **Line Terminators:** Every block header, field directive, and closing brace is terminated by `LF` (`\n`) or `CRLF` (`\r\n`), with `EOF` also accepted on the final closing `}` line or on a trailing empty/comment line. Reject standalone `CR` (`\r`) not immediately followed by `LF` outside escaped `\r` inside `"..."` with `UnexpectedToken`. Ignore blank lines (containing only optional horizontal whitespace and an optional `#` comment) anywhere in the input.
- **Comments:** `#` (`U+0023`) outside a quoted string starts a line or inline comment extending to (excluding) the next `LF`, `CRLF`, or `EOF`. A `#` immediately following a bare word terminates that bare word and starts a comment. `#` inside quoted strings is literal content. Multi-line block comments do not exist. Comments remain subject to `NOM-LEX-001` UTF-8, control, and BiDi checks.

### 3.3 Delimiters, Directive Names, and Argument Lexical Forms (`NOM-LEX-003`)

#### Reserved Punctuation

Outside quoted strings, five ASCII characters carry syntactic meaning: `{` (opens block), `}` (closes block), `#` (starts comment), `"` (delimits double-quoted string), and `'` (delimits single-quoted literal string; see [OD-04](#appendix-b-open-design-decisions-before-v10-freeze-informative)). Semicolons (`;`) are NOT statement terminators; a `;` outside quotes is part of a bare word.

#### Directive Names (Entity, Block, and Field Names)

The leading token of every statement is a **Directive Name**:

- MUST be an unquoted bare word (`InvalidDirectiveName` if quoted or malformed).
- **Start character:** ASCII letter (`a-z`, `A-Z`) or underscore (`_`).
- **Continuation characters:** ASCII letters (`a-z`, `A-Z`), digits (`0-9`), underscore (`_`), or hyphen (`-`).
- **Case sensitivity:** Exact case-sensitive ASCII match (`NOM` differs from `nom`; `created` differs from `Created`; `modified` differs from `Modified`).

#### Argument Lexical Forms

Arguments following a directive name take one of three lexical forms. A quote opening or closing mid-token without separating horizontal whitespace (such as `foo"bar"` or `"foo"bar`) MUST fail with `UnexpectedToken`:

1. **Bare Word (Unquoted Token):** One or more contiguous UTF-8 characters excluding `' '`, `'\t'`, `\r`, `\n`, disallowed controls and BiDi overrides/isolates (`NOM-LEX-001`), non-ASCII Unicode whitespace, and `{`, `}`, `#`, `"`, `'`. Used for versions (`1.0.0`), node IDs, header flags, canonical addresses (`A:B:C`), timestamps (`2026-12-05`, `12:00:00`), keywords, booleans, and numbers.
2. **Double-Quoted String (`"..."`):** Enclosed in `"`. May contain horizontal whitespace, `#`, `{`, `}`, and `'`. Raw unescaped `\r`, `\n`, or `EOF` before the closing `"` MUST fail with `UnterminatedString`. Backslash (`\`) introduces one of five escape sequences:
   - `\"` -> `U+0022` (`"`), `\\` -> `U+005C` (`\`), `\n` -> `U+000A` (`LF`), `\r` -> `U+000D` (`CR`), `\t` -> `U+0009` (`HT`).
   - Any other backslash escape sequence MUST fail with `InvalidEscapeSequence`.
3. **Single-Quoted String (`'...'`, *Provisional, see OD-04*):** Enclosed in `'`. Literal single-line string where `\` and `"` are literal characters with zero escape processing. Raw `\r`, `\n`, or `EOF` before the closing `'` MUST fail with `UnterminatedString`.

### 3.4 Rule-Blind Structural Framing (`NOM-GRAM-001`)

The Base Reader classifies every statement solely by brace presence and current nesting depth without consulting any external Entity Specification:

1. **Brace Classification (Rule-Blind):**
   - Statement ending with `{` at **depth `0`** (after the version header) -> **Entity** (Level 1).
   - Statement ending with `{` at **depth `>= 1`** -> **Block** (Level 2; depth `1` inside Entity is a **Top-Level Block**, depth `>= 2` is a nested **Sub-Block**).
   - Statement without `{` -> **Field** (Level 3).
2. **Depth `0` (File Level) Invariants:**
   - First non-empty, non-comment statement MUST be the version header Field `NOM <version>` (`MissingVersionHeader` / `UnsupportedVersion`).
   - Exactly **one** Entity block MUST follow (`MissingEntity` if zero entities exist before `EOF`; `MultipleEntities` if a second `{` block opens at depth `0`).
   - Any other Field directive at depth `0` after the initial `NOM` header (including a second `NOM` line) MUST fail with `UnexpectedRootDirective`.
   - Any `}` at depth `0` MUST fail with `UnexpectedClosingBrace`.
3. **Entity Header Framing (Depth `0` -> Body Depth `1`):**
   - Syntax: `<entity_directive> <entity_id> <entity_version> [<flag>...] {` on a single physical line.
   - Mandatory fixed prefix:
     1. `<entity_directive>`: valid unquoted Directive Name (`InvalidDirectiveName` otherwise).
     2. `<entity_id>`: valid unquoted `<entity_id>` (`InvalidBlockHeader` if missing; `InvalidIdentifier` if quoted or malformed).
     3. `<entity_version>`: valid unquoted `<MAJOR>.<MINOR>.<PATCH>` SemVer token (`InvalidBlockHeader` if missing; `InvalidVersion` if quoted or malformed).
   - Optional trailing flags (`[<flag>...]`): zero or more unquoted `<header-flag>` bare words before `{` (`InvalidBlockHeader` if quoted; total header tokens after `<entity_directive>` bounded by `MAX_ARGS_PER_STMT`). Semantics and allowed flag names belong exclusively to the matching external Entity Specification.
4. **Block Header Framing (Depth `>= 1`, Both Top-Level Blocks and Nested Sub-Blocks):**
   - Syntax: `<block_directive> <block_id> [<flag>...] {` on a single physical line.
   - Mandatory fixed prefix:
     1. `<block_directive>`: valid unquoted Directive Name (`InvalidDirectiveName` otherwise).
     2. `<block_id>`: valid unquoted `<block_id>` (`InvalidBlockHeader` if missing; `InvalidIdentifier` if quoted or malformed).
   - Optional trailing flags (`[<flag>...]`): zero or more unquoted `<header-flag>` bare words before `{` (`InvalidBlockHeader` if quoted; total header tokens after `<block_directive>` bounded by `MAX_ARGS_PER_STMT`). Semantics and allowed flag names belong exclusively to the matching external Entity Specification.
5. **Brace Delimiter and Nesting Rules (Entity and Block Levels):**
   - `{` MUST be separated from the preceding token by at least one horizontal whitespace character (`InvalidBlockHeader` if attached, such as `block_type intro{`).
   - Only optional horizontal whitespace and an optional `#` comment may follow `{` before the line terminator, or follow `}` before the line terminator or `EOF` (`UnexpectedToken` if non-comment tokens follow `{` or `}`, forbidding single-line `{ ... }` blocks).
   - Reaching `EOF` while open block depth `> 0` MUST fail with `UnclosedBlock`.
   - Opening `{` at `depth == MAX_NESTING_DEPTH` MUST fail with `LimitExceeded` (after checking attached `{` -> `InvalidBlockHeader`).
6. **Top-Level Block Mandatory Fields vs. Nested Sub-Blocks:**
   - Every Top-Level Block (depth `1` inside the Entity) MUST declare exactly one `created <utc-timestamp>` Field and exactly one `modified <utc-timestamp>` Field before its closing `}` (`MissingRequiredDirective` if either is omitted; `DuplicateDirective` if either is repeated).
   - Nested Sub-Blocks (depth `>= 2` inside the Entity) do NOT carry base `created` or `modified` Fields.
7. **Field Framing:**
   - Syntax: `<field_name> <arg1> [<arg2> ...]` (`1..=MAX_ARGS_PER_STMT` arguments).
   - A standalone identifier with zero arguments and no opening `{` MUST fail with `MissingDirectiveArgument`.

### 3.5 Formal Base Grammar (EBNF) (`NOM-GRAM-002`)

```ebnf
(* Level 0: File Container *)
file             = { empty-line } version-header { empty-line } entity-block
                   [ { empty-line } trailing-empty ] ;

version-header   = ws* "NOM" ws+ nom-version ws* [ comment ] newline ;
nom-version      = "1.0.0" ;

(* Level 1: Single Entity Root Node *)
entity-block     = ws* directive-name ws+ entity-id ws+ semver { ws+ header-flag } ws+ "{" ws* [ comment ] newline
                   { empty-line | entity-member }
                   ws* "}" ws* [ comment ] ( newline | eof ) ;

entity-member    = field-stmt | block-node ;

(* Level 2: Recursive Block Node (Top-Level Block at depth 1; Sub-Block at depth 2..MAX_NESTING_DEPTH) *)
block-node       = ws* directive-name ws+ block-id { ws+ header-flag } ws+ "{" ws* [ comment ] newline
                   { empty-line | block-member }
                   ws* "}" ws* [ comment ] newline ;

block-member     = field-stmt | block-node ;

(* Level 3: Single-Line Field Statement *)
field-stmt       = ws* directive-name ws+ argument { ws+ argument } ws* [ comment ] newline ;

(* Identifiers, Versions, Header Flags, and Lexical Tokens *)
directive-name   = dir-start { dir-continue } ;
dir-start        = "a".."z" | "A".."Z" | "_" ;
dir-continue     = dir-start | "0".."9" | "-" ;

semver           = semver-int "." semver-int "." semver-int ;
semver-int       = "0" | ( "1".."9" { "0".."9" } ) ;

(* Distinct non-terminals permit independent Entity vs. Block ID constraints under OD-01 *)
entity-id        = node-id ;
block-id         = node-id ;
node-id          = id-char { id-char } ;
id-char          = ? any UTF-8 scalar valid under NOM-LEX-001 except
                     ' ', '\t', '\r', '\n', non-ASCII Unicode whitespace,
                     '{', '}', '"', '\'', '#', ':', '[', ']', '|' ? ;

(* Provisional header flag form; charset refinement tracked in OD-04 *)
header-flag      = bare-word ;

argument         = double-string | single-string | bare-word ;

bare-word        = bare-char { bare-char } ;
bare-char        = ? any UTF-8 scalar valid under NOM-LEX-001 except
                     ' ', '\t', '\r', '\n', non-ASCII Unicode whitespace,
                     '{', '}', '"', '\'', '#' ? ;

double-string    = '"' { double-char | escape-seq } '"' ;
double-char      = ? any UTF-8 scalar valid under NOM-LEX-001 except '"', '\\', '\r', '\n' ? ;
escape-seq       = "\\" ( '"' | "\\" | "n" | "r" | "t" ) ;

single-string    = "'" { single-char } "'" ;
single-char      = ? any UTF-8 scalar valid under NOM-LEX-001 except '\'', '\r', '\n' ? ;

(* Whitespace & Comments *)
empty-line       = ws* [ comment ] newline ;
trailing-empty   = ws* [ comment ] eof ;
comment          = "#" { ? any UTF-8 scalar valid under NOM-LEX-001 except '\r', '\n' ? } ;
ws               = " " | "\t" ;
newline          = "\n" | "\r\n" ;
```

## 4. Universal Identifiers and Canonical Addressing

### 4.1 Node Identifier Syntax and Immutability (`NOM-ID-001`)

Every **Entity** (Level 1) and every **Block** (Level 2) MUST carry an explicit identifier (`<entity_id>` or `<block_id>`) immediately following its directive name:

- **Lexical Form:** Unquoted bare word of `1..=MAX_ID_LENGTH` (`64`) UTF-8 bytes (or shorter / fixed-length ASCII formats per scope if locked under [OD-01](#appendix-b-open-design-decisions-before-v10-freeze-informative)).
- **Forbidden Characters:** MUST NOT contain whitespace (ASCII or Unicode), disallowed controls or BiDi overrides/isolates (`NOM-LEX-001`), lexical delimiters (`{`, `}`, `"`, `'`, `#`), or reserved canonical addressing / delimiter characters (`:`, `[`, `]`, `|`).
- **Comparison:** Exact, case-sensitive unsigned UTF-8 byte equality (`A` and `a` are distinct identifiers unless restricted under [OD-01](#appendix-b-open-design-decisions-before-v10-freeze-informative)).
- **Read-Only Preservation:** Loading a valid `.nom` file MUST preserve all existing Entity IDs and Block IDs verbatim and MUST NOT auto-generate or rewrite identifiers during parsing.
- **Lifetime Immutability:** An Entity's `<entity_id>` and a Block's `<block_id>` remain stable across edits, file moves, renames, and synchronization.

> [!IMPORTANT]
> **[OPEN DECISION OD-01: ID Generation Policy and Shorter Block IDs]**
> Because `<entity_id>` is vault-wide while `<block_id>` is sibling-local, generated Block IDs can be significantly shorter than Entity IDs (reducing canonical address length while preserving collision safety). Whether `NOM 1.0.0` mandates generated IDs, keeps the grammar permissive with shorter generated defaults, or uses a hybrid Entity/Block policy remains open in [Appendix B (OD-01)](#appendix-b-open-design-decisions-before-v10-freeze-informative).

### 4.2 Uniqueness Scopes (`NOM-ID-002`)

Identifier uniqueness is enforced at two distinct scopes:

1. **Entity Scope (Vault-Wide):** Within a Vault, no two `.nom` files may declare the same `<entity_id>`. Vault-level resolution MUST detect duplicate Entity IDs deterministically (`DuplicateEntityId`).
2. **Block Scope (Sibling-Local):** Within a single parent node (the Entity or a parent Block), every direct child Block MUST have a unique `<block_id>` (`DuplicateIdentifier` on duplicate sibling Block IDs, regardless of whether the two sibling Blocks share the same `<block_directive>` or use different directive names).
   - Identical Block IDs under **different** parent nodes (different Entities, parent-vs-child nesting, or cousin sub-trees) are valid and unambiguous.

### 4.3 Canonical Node Addressing (`NOM-ADDR-001`)

Every Entity and Block in a Vault has a unique, deterministic, rule-independent **Canonical Node Address** formed by joining its ancestor IDs from the root Entity down to the target node with `:` (`U+003A`):

```ebnf
node-address = entity-id { ":" block-id } ;
```

Because `:` is forbidden inside every `<entity_id>` and `<block_id>` (`NOM-ID-001`), splitting a `<node-address>` on `:` yields a unique path from Entity to target node in `O(L)` time:

| Canonical Address | Target Node | Validity Rule |
| :--- | :--- | :--- |
| `A` | Entity `A` | Valid if exactly one `.nom` file in the Vault has Entity ID `A`. |
| `A:A` | Top-Level Block `A` inside Entity `A` | Valid. Entity ID and child Block ID may reuse the same string. |
| `A:A:A` | Sub-Block `A` inside Top-Level Block `A` inside Entity `A` | Valid. Parent and child Block IDs may reuse the same string. |
| `B:A:A` | Sub-Block `A` inside Top-Level Block `A` inside Entity `B` | Valid simultaneously with `A:A:A` and uniquely distinguishable. |
| Two files both declaring `<dir> A <ver> { ... }` | Ambiguous Entity `A` | **Invalid** (`DuplicateEntityId`). |
| Two sibling blocks `<dir1> A { ... }` and `<dir2> A { ... }` under the same parent | Ambiguous sibling `A` | **Invalid** (`DuplicateIdentifier`). |

**Invariants of Canonical Addressing:**

1. **Filesystem Path Independence:** Moving or renaming a `.nom` file within a Vault changes only its filesystem path; canonical addresses targeting its Entity or Blocks remain valid.
2. **Directive-Type and Version Independence:** Canonical addresses contain only IDs, never directive names, header flags, or versions. Extending or upgrading Entity Specifications never invalidates existing addresses.
3. **Rule-Blind Resolution:** Any conforming Vault Address Resolver resolves every valid `<node-address>` purely from `NOM Base` Level 1 / Level 2 structure without knowing any Entity Specification.

## 5. Base Primitives, Validation, and Resource Bounds

### 5.1 Base Value Primitives (`NOM-TYPE-001`)

To remain rule-blind, `NOM Base` interprets only the minimal primitives required for file/entity versioning and Top-Level Block timestamps; all other Field arguments and header flags remain preserved as typed lexical tokens (`BareWord` or `QuotedString`) for external Entity Specifications:

- **Unicode Scalar Length Measurement:** Whenever a character-length bound applies to decoded string content, measure length in **decoded Unicode scalar values** (`U+0000..U+10FFFF` excluding UTF-16 surrogates `U+D800..U+DFFF`) without applying `NFC`/`NFD` normalization. Byte-size limits (`MAX_FILE_BYTES`, `MAX_TOKEN_BYTES`, `MAX_ID_LENGTH`, `MAX_VERSION_LENGTH`) measure raw UTF-8 bytes.
- **Semantic Version (`<semver>`):** Unquoted bare word `<MAJOR>.<MINOR>.<PATCH>` (`<= MAX_VERSION_LENGTH = 32` ASCII bytes) where each segment is a canonical non-negative ASCII integer (`0` or `[1-9][0-9]*` without leading zeros). Used by `NOM <version>` (restricted to `1.0.0`) and Entity `<entity_version>` (any syntactically valid `<MAJOR>.<MINOR>.<PATCH>` at Layer 1).
- **UTC Timestamp (`<utc-timestamp>`, used by Top-Level Block `created` and `modified`):** Proleptic Gregorian ISO-8601 UTC instant written as `1` or `2` unquoted bare words:
  - `YYYY-MM-DD` (defaults clock to `00:00:00`), or
  - `YYYY-MM-DD HH:MM[:SS]` (omitted `:SS` defaults to `:00`).
  - Valid calendar range: `0001-01-01 00:00:00` through `9999-12-31 23:59:59` UTC inclusive, honoring proleptic Gregorian leap-year rules (`divisible by 4`, except century years not `divisible by 400`). Parsing performs zero time-zone conversion. Quoted leading tokens, malformed dates/clocks, extra arguments, or out-of-range instants MUST fail with `InvalidTimestamp` (or `UnexpectedToken` on `>= 3` arguments).

### 5.2 Validation Contract and Deterministic Error Precedence (`NOM-VAL-001`)

A conforming Base Reader MUST reject invalid `.nom` input deterministically with a structured error code ([Appendix A.1](#a1-base-error-codes-nom-err-001)) and 1-based line/column span, evaluating checks in this exact precedence order:

1. **Stage 1: File Size and Lexical/Security Gate:** Check `MAX_FILE_BYTES` before reading byte `MAX_FILE_BYTES + 1` (`LimitExceeded`). Validate UTF-8 encoding, leading BOM prohibition, null bytes, standalone `CR`, disallowed C0/C1 controls, Unicode BiDi overrides/isolates, non-ASCII horizontal whitespace outside quotes/comments, mid-token attached quotes (`UnexpectedToken`), string termination (`UnterminatedString`), escape sequences (`InvalidEscapeSequence`), and `MAX_TOKEN_BYTES` (`LimitExceeded`).
2. **Stage 2: Structural Framing and Base Bounds Gate:** Enforce `MAX_LINE_COUNT`, `MAX_NESTING_DEPTH`, `MAX_BLOCKS_PER_FILE`, `MAX_STMTS_PER_BLOCK`, and `MAX_ARGS_PER_STMT` **before** scanning or allocating the `(N+1)`-th element (`LimitExceeded`). Verify `NOM <version>` (`MissingVersionHeader` / `UnsupportedVersion`), single root Entity (`MissingEntity` / `MultipleEntities`), depth-0 root directive prohibition (`UnexpectedRootDirective`), directive name syntax (`InvalidDirectiveName`), attached `{` and mandatory header argument counts and unquoted `<header-flag>` forms (`InvalidBlockHeader`), unmatched `}` (`UnexpectedClosingBrace`), trailing tokens after `{` or `}` (`UnexpectedToken`), zero-argument Fields (`MissingDirectiveArgument`), and unclosed blocks at `EOF` (`UnclosedBlock`).
3. **Stage 3: Base Identity, Entity Version, and Top-Level Block Timestamp Checks:** Validate `<entity_id>` and `<block_id>` syntax and `MAX_ID_LENGTH` (`InvalidIdentifier` / `LimitExceeded`), `<entity_version>` syntax and `MAX_VERSION_LENGTH` (`InvalidVersion` / `LimitExceeded`), sibling-local Block ID uniqueness (`DuplicateIdentifier`), and Top-Level Block mandatory singleton `created` and `modified` Fields (`DuplicateDirective`, `InvalidTimestamp`, and `MissingRequiredDirective` upon closing `}`).
4. **Stage 4: Vault-Wide and Layer 2 Checks (Outside Single-File Base Parsing):**
   - Vault Address Resolver enforces vault-wide Entity ID uniqueness (`DuplicateEntityId`).
   - Entity-Spec Validators (when an external Entity Specification matches `(<entity_directive>, <entity_version>)`) apply Layer 2 semantic checks without altering Stage 1 to 3 verdicts.

### 5.3 Base Resource Bounds (`NOM-VAL-002`)

Enforce every resource bound below **before** allocating the `(N+1)`-th element (`LimitExceeded` on violation). Values below are provisional draft limits for `NOM 1.0.0` (tunable prior to v1.0 freeze; external Entity Specifications MAY tighten bounds further, never relax base ceilings):

| Bound Name | Draft Limit | Scope and Counting Rule |
| :--- | :--- | :--- |
| `MAX_FILE_BYTES` | `4_194_304` (`4 MiB`) | Maximum input or canonical serialized `.nom` file size in UTF-8 bytes. |
| `MAX_LINE_COUNT` | `65_536` | Maximum physical lines per `.nom` file (input or canonical output). |
| `MAX_NESTING_DEPTH` | `8` | Maximum open `{ ... }` brace nesting depth (`0` File, `1` Entity, `2` Top-Level Block, `3..8` nested Sub-Blocks). |
| `MAX_BLOCKS_PER_FILE` | `4_096` | Maximum total Block nodes inside a single Entity (Top-Level Blocks plus all nested Sub-Blocks). |
| `MAX_STMTS_PER_BLOCK` | `2_048` | Maximum direct child statements (Fields + direct child Blocks) inside an Entity or any Block. |
| `MAX_ARGS_PER_STMT` | `64` | Maximum arguments on a single Field directive statement, or header tokens after `<directive_name>` before `{` on an Entity or Block header. |
| `MAX_ID_LENGTH` | `64` | Maximum UTF-8 byte length of any `<entity_id>` or `<block_id>` (see [OD-01](#appendix-b-open-design-decisions-before-v10-freeze-informative) for shorter Block ID formats). |
| `MAX_VERSION_LENGTH` | `32` | Maximum ASCII byte length of `<entity_version>` (`<MAJOR>.<MINOR>.<PATCH>`). |
| `MAX_TOKEN_BYTES` | `65_536` (`64 KiB`) | Maximum raw UTF-8 byte length of a single bare-word or quoted string token. |

## 6. Canonical Base Serialization

### 6.1 Canonical Serialization Contract (`NOM-SER-001`)

Two independently implemented Canonical Serializers MUST emit **byte-for-byte identical UTF-8 output and identical SHA-256 digests** for the same decoded base tree (under identical Layer 2 ordering rules, when present):

- Re-parsing canonical output MUST reproduce an equal base tree (`NOM-MODEL-003`) with identical IDs, Entity version, header flags, canonical addresses, `created` instants, and `modified` revisions.
- Validate the complete serialized byte stream against all `NOM-VAL-002` bounds before publication. If canonical escaping or indentation causes any bound to be exceeded, fail with `LimitExceeded` without truncating data.

### 6.2 Byte-Level Formatting (`NOM-SER-002`)

Every Canonical Serializer MUST obey these exact byte-level rules:

1. **UTF-8, Comments, and Line Terminators:**
   - Encode in UTF-8 **without** a BOM.
   - Emit **zero `#` comments** anywhere in canonical output.
   - Terminate every line (including the final Entity closing `}`) with a single `LF` (`\n`), with zero trailing spaces (`0x20`) or tabs (`0x09`).
2. **Headers and Blank-Line Placement:**
   - Emit `NOM 1.0.0\n` at byte offset `0` with zero preceding blank lines.
   - Emit exactly one blank line (`\n`) between `NOM 1.0.0` and the root Entity header `<entity_directive> <entity_id> <entity_version>[ <flag>...] {`.
   - Emit every Block header as `<block_directive> <block_id>[ <flag>...] {`.
   - Inside the Entity body, precede every Top-Level Block with exactly one blank line when preceded by an Entity-level Field or another Top-Level Block (zero leading blank line immediately after the Entity opening `{`, zero trailing blank line immediately before the Entity closing `}`).
   - Emit zero blank lines inside Block bodies.
3. **Indentation and Single-Space Separation:**
   - Indent with **`4` ASCII spaces (`0x20`) per open brace depth** (`0` spaces for `NOM 1.0.0` and Entity header/closer; `4` spaces for Entity children and Top-Level Block headers/closers; `8` spaces for Top-Level Block children; `4 * depth` for nested Sub-Blocks). Never emit `\t` for indentation.
   - Separate every token (directive name, node ID, version, header flags, opening `{`, arguments) by **exactly `1` ASCII space (`0x20`)**. Perform zero dynamic column alignment.
4. **String Escaping and Timestamp Precision:**
   - Emit all `QuotedString` arguments using double quotes `"..."`, escaping **only** `"` (`\"`), `\` (`\\`), `LF` (`\n`), `CR` (`\r`), and `HT` (`\t`), emitting all other decoded Unicode scalar values unescaped without Unicode normalization.
   - Emit `BareWord` arguments and `<header-flag>` tokens verbatim.
   - Emit Top-Level Block `created` and `modified` UTC timestamps uniformly as **`YYYY-MM-DD HH:MM:SS`** (`19` ASCII characters, zero-padded seconds).

### 6.3 Statement and Flag Order Preservation (`NOM-SER-003`)

- Inside every Top-Level Block, Canonical Serialization MUST emit `created YYYY-MM-DD HH:MM:SS` first and `modified YYYY-MM-DD HH:MM:SS` second, followed by all remaining Fields and nested Sub-Blocks in declared order.
- At the base layer, Canonical Serialization MUST preserve the declared order of header `<flag>` tokens, direct Entity Fields, Top-Level Blocks, nested Sub-Blocks, and non-base Block Fields.
- An external Entity Specification MAY define a deterministic canonical order for header flags, non-base Fields, or Blocks within its own entity type; when no such specification applies, declared order is authoritative.

## Part B: Base-Level Synchronization and Revisions

Part B defines the universal synchronization boundary, `created`/`modified` revision rules, and deterministic rule-blind reconciliation semantics at the format level, independent of any concrete storage engine or network protocol.

## 7. Sync Boundary, Revision Model, and Reconciliation Contract

### 7.1 Top-Level Block Sync Boundary (`NOM-SYNC-001`)

Synchronization inside a `.nom` file operates strictly at the **Top-Level Block** boundary (Level 2a nodes that are direct Block children of the Level 1 Entity):

- **File (Level 0):** Container unit for storage or transport, NOT the merge granularity. Concurrent edits to distinct Top-Level Blocks inside the same `.nom` file reconcile cleanly without whole-file overwrite.
- **Entity (Level 1):** Container holding Entity version, Entity header flags, direct Entity-level Fields, and Top-Level Blocks (see [OD-02](#appendix-b-open-design-decisions-before-v10-freeze-informative) regarding Entity-level metadata and Top-Level Block order).
- **Top-Level Block (Level 2a, depth `1` inside Entity):** The sole atomic base sync unit, identified uniquely within its Entity by `<block_id>` (canonically `<entity_id>:<block_id>`).
- **Nested Sub-Blocks (Level 2b, depth `>= 2` inside Entity) and Fields (Level 3):** Never synchronized independently at the base layer. Every Field and Sub-Block belongs to its enclosing Top-Level Block.

### 7.2 The `created` and `modified` Revision Elements (`NOM-SYNC-002`)

Every Top-Level Block carries two mandatory base UTC timestamp Fields (`NOM-TYPE-001`):

1. **Mandatory Singleton Presence on Top-Level Blocks:**
   - `created <utc-timestamp>`: Required (`1` per Top-Level Block). Records the immutable UTC creation instant of the Top-Level Block. Ordinary edits MUST NOT alter `created`.
   - `modified <utc-timestamp>`: Required (`1` per Top-Level Block). Records the latest UTC revision instant of the Top-Level Block.
   - Omitting either `created` or `modified` inside a Top-Level Block fails with `MissingRequiredDirective`; repeating either fails with `DuplicateDirective`.
2. **Sub-Tree Revision Bubbling:** Any mutation to a Top-Level Block's header `<flag>` list, any direct Field of the Top-Level Block, OR any addition, edit, flag change, reordering, or removal of a nested Sub-Block (at any nesting depth) inside that Top-Level Block MUST advance the enclosing Top-Level Block's `modified` UTC revision:
   - **Initial Creation:** Set `created = now_utc` and `modified = created`.
   - **Local Mutation Revision:**
     ```text
     new_modified = max(now_utc, previous_modified + 1 second, created)
     ```
     (failing with `InvalidTimestamp` on overflow past `9999-12-31 23:59:59` UTC).
   - **Deterministic Merge Revision (When Merged Payload Differs From Greatest Input):**
     ```text
     merged_modified = max_{X in Inputs}(X.modified) + 1 second
     ```
     computed strictly without wall-clock `now` so concurrent merges across devices remain commutative and convergent.
   - **Idempotence:** If a merged Top-Level Block payload equals the greatest existing input version's payload, preserve that input's `modified` timestamp unchanged.
3. **Absence on Nested Sub-Blocks:** Nested Sub-Blocks (depth `>= 2` inside Entity) carry no base `created` or `modified` Fields. They are never tracked as independent sync revisions; all changes within them bubble strictly to the enclosing Top-Level Block's `modified` Field.

### 7.3 Rule-Blind Default Block Reconciliation (`NOM-SYNC-003`)

Given an optional common baseline `B`, local file `L`, and remote file `R` sharing the same `<entity_id>`, a conforming Reconciler merges each Top-Level Block ID `<block_id>` present in `B`, `L`, or `R` commutatively (`merge(B, L, R) == merge(B, R, L)`):

1. **Three-Way Fast Paths (When `B` Contains `<block_id>`):**
   - If `L[id]` and `R[id]` have equal normalized sub-tree payloads (`NOM-MODEL-003`, excluding `modified`), keep the version with the greater `modified` (or equal).
   - Else if `L[id]`'s payload equals `B[id]`'s payload, accept `R[id]` (or remove if absent in `R`; see [OD-03](#appendix-b-open-design-decisions-before-v10-freeze-informative)).
   - Else if `R[id]`'s payload equals `B[id]`'s payload, accept `L[id]` (or remove if absent in `L`; see [OD-03](#appendix-b-open-design-decisions-before-v10-freeze-informative)).
2. **One-Sided Additions (`id` Absent in `B`, Present on Exactly One Side):** Preserve the newly added Top-Level Block automatically.
3. **True Concurrent Modification (`L[id] != R[id]`, Both Differ From `B[id]` or `B` Absent):**
   - **With Applicable Entity-Spec Merge Rule:** Delegate block-internal merging to the strategy defined by the active external Entity Specification for `<block_directive>` (preserving `created` from `B` when present, or from winning block `W` when `B` is absent).
   - **Rule-Blind Base Fallback (Graceful Degradation / Default):** Select the winning Top-Level Block deterministically and commutatively:
     1. Later `modified` UTC timestamp wins.
     2. At equal `modified`, compare the canonical serialized UTF-8 bytes of the Top-Level Block (including its directive name, header flags, `created`, remaining Fields, and nested Sub-Blocks) **excluding** the `modified` Field line (`NOM-SER-002`); the lexicographically greater unsigned UTF-8 byte sequence wins.
     Input order `(L, R)` vs. `(R, L)` MUST NEVER influence winner selection.

> [!NOTE]
> Handling of concurrent edits to Entity version/flags/direct Fields, Top-Level Block reordering, and baseline-free block deletions is tracked in [Appendix B (OD-02 and OD-03)](#appendix-b-open-design-decisions-before-v10-freeze-informative).

### 7.4 Transport and Storage Independence (`NOM-SYNC-004`)

- Reconciliation is a pure, side-effect-free function over decoded snapshots `(B, L, R)` producing either a validated canonical `NOM 1.0.0` candidate or a structured conflict/error outcome.
- This specification imposes no requirement on how a host system implements local file locking, atomic disk writes, baseline persistence, or network transport protocols. Those bindings belong to separate transport/storage profiles external to `NOM Base`.

## Part C: Separation of NOM Base and Entity Specifications

Part C defines the contract between `NOM Base` (Layer 1) and all higher-level Entity Specifications (Layer 2).

## 8. Layering, Graceful Degradation, and Extension Boundaries

### 8.1 NOM Base vs. External Entity Specifications (`NOM-EXT-001`)

| Concern | Layer 1: NOM Base (This Specification) | Layer 2: External Entity Specifications (Separate Documents) |
| :--- | :--- | :--- |
| **Encoding, Security & Lexical Tokens** | Defined normatively (`NOM-LEX-001` to `NOM-LEX-003`). | Inherited unchanged. |
| **Four-Level Hierarchy & Header Prefixes** | Defined normatively (`NOM-MODEL-002`, `NOM-GRAM-001`): `NOM <version>`, Entity `<name> <id> <version> [<flag>...]`, Block `<name> <id> [<flag>...]`. | Defines concrete Entity, Block, flag, and Field vocabularies, Entity version semantics, and permitted nesting shapes. |
| **Identifiers & Canonical Addressing** | Defined normatively (`NOM-ID-001` to `NOM-ADDR-001`). | Inherited unchanged; may specify reference syntax pointing to `<node-address>` values. |
| **Field Types & Cardinality** | Preserves header flags and Field tokens (`BareWord` / `QuotedString`); enforces only `NOM <version>`, `<entity_version>`, and Top-Level Block `created`/`modified`. | Defines required/optional domain Fields, header flags, multiplicity, value types, inline syntax, defaults, and cross-node invariants. |
| **Resource Bounds** | Defines absolute base ceilings (`NOM-VAL-002`). | May tighten bounds per Entity, Block, or Field. |
| **Synchronization** | Top-Level Block boundary, `created`/`modified` bubbling, three-way fast paths, and deterministic fallback (`NOM-SYNC-001` to `NOM-SYNC-003`). | May define specialized block-internal merge rules for specific `<block_directive>` types. |

Each concrete entity type (such as `document`, `template`, `ruleset`, or any other domain or meta-schema entity) is specified in its own Layer 2 document and NEVER hardcoded into Layer 1.

### 8.2 Graceful Degradation (`NOM-EXT-002`)

Any conforming Base Reader, Canonical Serializer, Vault Address Resolver, or Reconciler MUST process any Layer-1-valid `.nom` file even when no Layer 2 Entity Specification is available for its `(<entity_directive>, <entity_version>)`, header flags, or `<block_directive>` names:

- Parsing MUST succeed without dropping unknown directives, header flags, Blocks, or Fields.
- Canonical node addresses (`<entity_id>[:<block_id>]*`) MUST resolve identically regardless of whether Layer 2 specifications are loaded.
- Canonical serialization MUST round-trip the complete base tree (including Entity version and header flags) losslessly.
- Reconciliation MUST fall back cleanly to rule-blind Top-Level Block merging (`NOM-SYNC-003`).

### 8.3 Extension Constraints (`NOM-EXT-003`)

Every external Layer 2 Entity Specification conforming to `NOM 1.0.0` MUST obey these non-negotiable invariants:

1. **No Syntax Forking:** MUST NOT alter lexical delimiters, escape rules, comment rules, line terminators, fixed header prefixes (`<name> <id> <version>` on Entity; `<name> <id>` on Block), or the four-level `{ ... }` structural grammar.
2. **No Security or Bound Weakening:** MUST NOT accept byte sequences rejected by `NOM-LEX-001` or exceed any `NOM-VAL-002` base ceiling.
3. **No Address Incompatibility:** MUST NOT permit `<entity_id>` or `<block_id>` values violating `NOM-ID-001` or introduce alternative addressing that breaks `<entity_id>[:<block_id>]*` uniqueness (`NOM-ID-002`, `NOM-ADDR-001`).
4. **No Sync-Boundary Violation:** MUST NOT redefine the base sync boundary away from Top-Level Blocks or alter Top-Level Block `created`/`modified` revision semantics (`NOM-SYNC-001`, `NOM-SYNC-002`).

## Appendix A: Base Error Index and Rule ID Index

### A.1 Base Error Codes (`NOM-ERR-001`)

Conforming Base Readers and Serializers MUST report structured error codes paired with 1-based line and column coordinates:

| Error Code | Summary Meaning | Authoritative Rule IDs |
| :--- | :--- | :--- |
| `MissingVersionHeader` | Empty/comment-only file, first depth-`0` statement is not `NOM <version>`, or bare `NOM` with zero arguments. | `NOM-COMPAT-001`, `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnsupportedVersion` | Initial `NOM <version>` specifies a version other than unquoted `1.0.0`, quotes the version, or supplies extra arguments. | `NOM-COMPAT-001`, `NOM-TYPE-001` |
| `InvalidVersion` | Entity `<entity_version>` is quoted or is not a valid unquoted `<MAJOR>.<MINOR>.<PATCH>` semantic version. | `NOM-COMPAT-001`, `NOM-TYPE-001`, `NOM-VAL-001` |
| `MissingEntity` | Valid `NOM 1.0.0` header is not followed by an Entity block before `EOF`. | `NOM-MODEL-002`, `NOM-GRAM-001` |
| `MultipleEntities` | More than one Entity block is opened at depth `0` in the same `.nom` file. | `NOM-MODEL-002`, `NOM-GRAM-001` |
| `UnexpectedRootDirective` | Any Field directive at depth `0` after the initial `NOM <version>` header (including a duplicate `NOM` line). | `NOM-GRAM-001`, `NOM-VAL-001` |
| `InvalidDirectiveName` | Quoted or malformed leading directive identifier (`[^a-zA-Z_]` start or disallowed character). | `NOM-LEX-003`, `NOM-VAL-001` |
| `InvalidBlockHeader` | Attached `{` without whitespace, missing `<entity_id>` / `<entity_version>` on Entity, missing `<block_id>` on Block, or quoted `<header-flag>` token. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `InvalidIdentifier` | Quoted `<entity_id>`/`<block_id>` or identifier containing forbidden delimiters (`:`, `{`, `}`, `"`, `'`, `#`, `[`, `]`, `|`) or invalid characters. | `NOM-ID-001`, `NOM-VAL-001` |
| `MissingDirectiveArgument` | Standalone Field directive with zero arguments and no opening `{`. | `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnexpectedToken` | Invalid UTF-8, leading BOM, null/C0/C1 control char, BiDi override/isolate, standalone `CR`, non-ASCII horizontal whitespace outside quotes/comments, attached mid-token quote, trailing non-comment tokens after `{`/`}`, or `>= 3` arguments on `created`/`modified`. | `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-TYPE-001` |
| `UnterminatedString` | Quoted string reaches raw `\r`, `\n`, or `EOF` before its closing quote. | `NOM-LEX-003` |
| `InvalidEscapeSequence` | Unknown backslash escape sequence inside `"..."` outside `\"`, `\\`, `\n`, `\r`, `\t`. | `NOM-LEX-003` |
| `UnclosedBlock` | `EOF` reached while open brace nesting depth `> 0`. | `NOM-GRAM-001` |
| `UnexpectedClosingBrace` | `}` encountered at depth `0`. | `NOM-GRAM-001` |
| `DuplicateIdentifier` | Two direct child Blocks under the same parent (Entity or parent Block) declare the same `<block_id>`. | `NOM-ID-002`, `NOM-VAL-001` |
| `DuplicateEntityId` | Two `.nom` files in the same Vault declare the same vault-wide `<entity_id>`. | `NOM-ID-002`, `NOM-VAL-001` |
| `DuplicateDirective` | Repeated base singleton Field (`created` or `modified`) inside the same Top-Level Block. | `NOM-SYNC-002`, `NOM-VAL-001` |
| `MissingRequiredDirective` | Top-Level Block closes without declaring both mandatory `created` and `modified` Fields. | `NOM-GRAM-001`, `NOM-SYNC-002`, `NOM-VAL-001` |
| `InvalidTimestamp` | Malformed, quoted, or out-of-range UTC `<utc-timestamp>` on Top-Level Block `created` or `modified` (or revision overflow past `9999-12-31 23:59:59`). | `NOM-TYPE-001`, `NOM-SYNC-002` |
| `LimitExceeded` | Any base `MAX_*` bound in `NOM-VAL-002` is exceeded on input, merge, or canonical output. | `NOM-VAL-002`, `NOM-SER-001` |

### A.2 Normative Rule ID Index (`NOM-TRACE-001`)

| Rule ID | Normative Rule Title | Authoritative Section |
| :--- | :--- | :--- |
| `NOM-META-001` | Normative and Informative Text | [Section 1.2](#normative-and-informative-text-nom-meta-001) |
| `NOM-META-002` | Stable Rule Identifiers | [Section 1.2](#stable-rule-identifiers-nom-meta-002) |
| `NOM-CONF-001` | Role Obligations | [Section 1.3](#role-obligations-nom-conf-001) |
| `NOM-COMPAT-001` | Version Handling Contract | [Section 1.4](#version-handling-contract-nom-compat-001) |
| `NOM-MODEL-001` | Processing Stages: Decoding, Extension Validation, Addressing, and Mutation | [Section 2.1](#21-processing-stages-decoding-extension-validation-addressing-and-mutation-nom-model-001) |
| `NOM-MODEL-002` | The Four Semantic Levels | [Section 2.2](#22-the-four-semantic-levels-nom-model-002) |
| `NOM-MODEL-003` | Decoded Base Tree and Structural Equality | [Section 2.3](#23-decoded-base-tree-and-structural-equality-nom-model-003) |
| `NOM-LEX-001` | Character Encoding and Security Filtering | [Section 3.1](#31-character-encoding-and-security-filtering-nom-lex-001) |
| `NOM-LEX-002` | Whitespace, Line Terminators, and Comments | [Section 3.2](#32-whitespace-line-terminators-and-comments-nom-lex-002) |
| `NOM-LEX-003` | Delimiters, Directive Names, and Argument Lexical Forms | [Section 3.3](#33-delimiters-directive-names-and-argument-lexical-forms-nom-lex-003) |
| `NOM-GRAM-001` | Rule-Blind Structural Framing | [Section 3.4](#34-rule-blind-structural-framing-nom-gram-001) |
| `NOM-GRAM-002` | Formal Base Grammar (EBNF) | [Section 3.5](#35-formal-base-grammar-ebnf-nom-gram-002) |
| `NOM-ID-001` | Node Identifier Syntax and Immutability | [Section 4.1](#41-node-identifier-syntax-and-immutability-nom-id-001) |
| `NOM-ID-002` | Uniqueness Scopes | [Section 4.2](#42-uniqueness-scopes-nom-id-002) |
| `NOM-ADDR-001` | Canonical Node Addressing | [Section 4.3](#43-canonical-node-addressing-nom-addr-001) |
| `NOM-TYPE-001` | Base Value Primitives | [Section 5.1](#51-base-value-primitives-nom-type-001) |
| `NOM-VAL-001` | Validation Contract and Deterministic Error Precedence | [Section 5.2](#52-validation-contract-and-deterministic-error-precedence-nom-val-001) |
| `NOM-VAL-002` | Base Resource Bounds | [Section 5.3](#53-base-resource-bounds-nom-val-002) |
| `NOM-SER-001` | Canonical Serialization Contract | [Section 6.1](#61-canonical-serialization-contract-nom-ser-001) |
| `NOM-SER-002` | Byte-Level Formatting | [Section 6.2](#62-byte-level-formatting-nom-ser-002) |
| `NOM-SER-003` | Statement and Flag Order Preservation | [Section 6.3](#63-statement-and-flag-order-preservation-nom-ser-003) |
| `NOM-SYNC-001` | Top-Level Block Sync Boundary | [Section 7.1](#71-top-level-block-sync-boundary-nom-sync-001) |
| `NOM-SYNC-002` | The `created` and `modified` Revision Elements | [Section 7.2](#72-the-created-and-modified-revision-elements-nom-sync-002) |
| `NOM-SYNC-003` | Rule-Blind Default Block Reconciliation | [Section 7.3](#73-rule-blind-default-block-reconciliation-nom-sync-003) |
| `NOM-SYNC-004` | Transport and Storage Independence | [Section 7.4](#74-transport-and-storage-independence-nom-sync-004) |
| `NOM-EXT-001` | NOM Base vs. External Entity Specifications | [Section 8.1](#81-nom-base-vs-external-entity-specifications-nom-ext-001) |
| `NOM-EXT-002` | Graceful Degradation | [Section 8.2](#82-graceful-degradation-nom-ext-002) |
| `NOM-EXT-003` | Extension Constraints | [Section 8.3](#83-extension-constraints-nom-ext-003) |
| `NOM-ERR-001` | Base Error Codes | [Appendix A.1](#a1-base-error-codes-nom-err-001) |
| `NOM-TRACE-001` | Normative Rule ID Index | [Appendix A.2](#a2-normative-rule-id-index-nom-trace-001) |

## Appendix B: Open Design Decisions Before v1.0 Freeze *(Informative)*

These four base-format questions remain open before promoting this draft into the normative `NOM 1.0.0` specification:

### OD-01: Node ID Format, Shorter Block IDs, and Generation Policy

Entity IDs are **vault-wide** across potentially thousands of files created offline, whereas Block IDs are strictly **sibling-local** under one parent (`<= 2_048` siblings). Generated Block IDs can therefore be much shorter than Entity IDs, keeping colon-chained addresses compact:

| Scope | Candidate Generated Base62 Length | Key Space | Concurrent 2-Device Same-Parent Collision | Example Address (`Entity:Block:SubBlock`) |
| :--- | :--- | :--- | :--- | :--- |
| `<entity_id>` (Vault-wide) | `10` chars (`<6xRandom><4xTime>`) | `56.8B` / sec (`8.39e17` total) | `~1 in 56.8B` (same second) | `8jKaCdOkD2` |
| `<block_id>` (Sibling-local) | `6` chars (`<6xRandom>` or `<4xRandom><2xTime>`) | `56.8B` (`14.8M` / sec if timed) | `~1 in 56.8B` (pure random) | `8jKaCdOkD2:4x9p2m:7pQr9m` (24 chars) |
| `<block_id>` (Sibling-local, compact) | `5` chars (`<5xRandom>`) | `916M` | `~1 in 916M` | `8jKaCdOkD2:4x9p2:7pQr9` (22 chars) |
| `<block_id>` (Sibling-local, ultra-short) | `4` chars (`<4xRandom>`) | `14.8M` | `~1 in 14.8M` | `8jKaCdOkD2:4x9p:7pQr` (20 chars) |

Policy options to choose from:

| Option | Rule | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **A. Free Valid String + Shorter Generated Defaults *(Current Draft)*** | Parser accepts any valid unquoted ID (`1..=64` bytes, no whitespace or reserved delimiters); authoring tools generate e.g. 10-char Base62 for Entities and 4 to 6-char Base62 for Blocks by default. | Hand-authored `.nom` files, specifications, and readable anchors (`alpha:intro:part-1`) work natively while tool-created IDs stay short and collision-resistant. | Two offline users manually typing the same custom ID can collide on first sync. |
| **B. Mandatory Generated IDs (Asymmetric Lengths)** | `<entity_id>` MUST match e.g. `[0-9A-Za-z]{10}`; `<block_id>` MUST match a shorter fixed length such as `[0-9A-Za-z]{6}` (or `{4}`/`{5}`). | Guaranteed offline collision safety and compact fixed-width addresses; trivially URI-safe. | Manual authoring of human-readable IDs (`alpha:intro`) is disallowed. |
| **C. Hybrid Split (Generated Entity ID, Free Block ID)** | `<entity_id>` requires a fixed generated machine format (protecting the vault-wide namespace); `<block_id>` allows any valid sibling-scoped string (with short generated default in tools). | Eliminates vault-wide offline collisions while keeping per-file block anchors readable (`8jKaCdOkD2:intro`). | Two different ID grammars at the base layer. |

Additional sub-questions for OD-01:

- **Charset:** Restrict `<entity_id>` / `<block_id>` to safe ASCII (`[A-Za-z0-9._-]+`, excluding `/` and `\`) or allow arbitrary non-delimiter Unicode scalars?
- **Case Sensitivity:** Keep exact case-sensitive IDs (`A` != `a`, required for Base62) or restrict to lowercase?

### OD-02: Sync Revision Ownership for Entity Header, Direct Entity Fields, and Block Order

An Entity carries `<entity_version>`, optional header `<flag>` tokens, optional direct Entity-level Fields (outside any Top-Level Block), and an ordered sequence of Top-Level Blocks:

- **Entity Metadata (Version, Flags, Direct Fields):** If two copies concurrently modify Entity header flags, Entity version, or a direct Entity-level Field, determine how the conflict resolves:
  - *Choice 2A:* Permit an optional `modified <utc-timestamp>` Field directly on the Entity (tracking only Entity-level header/Fields and Top-Level Block order, never bumped by edits inside Top-Level Blocks).
  - *Choice 2B:* Keep Entity without a base `modified` Field (reconciling direct Entity metadata strictly via 3-way baseline `B` plus deterministic byte tie-break, or advising Entity Specifications to place mutable metadata inside Top-Level Blocks).
- **Top-Level Block Order:** Determine whether concurrent reordering of Top-Level Blocks resolves via an Entity-level revision or via deterministic three-way ordered-list merging.

### OD-03: Deleted Top-Level Blocks Without a Shared Baseline

- When a common baseline `B` is available (`B`, `L`, `R` all present), deleting a Top-Level Block on one side while untouched on the other resolves cleanly via three-way diffing without storing tombstones in `.nom`.
- **Open question:** When reconciling without a shared baseline `B`, should `NOM Base` remain tombstone-free (relying on external baselines or explicit conflict surfacing) or reserve an optional base deletion-record mechanism?

### OD-04: Remaining Lexical and Validation Refinements

1. **Header casing:** Confirm uppercase `NOM 1.0.0` (as drafted) vs. lowercase `nom 1.0.0`.
2. **Header flag token syntax:** Confirm `<header-flag>` as general unquoted `bare-word` (current draft) vs. identifier-only `[a-zA-Z_][a-zA-Z0-9_-]*` vs. allowing quoted header arguments.
3. **Single-quoted strings (`'...'`):** Confirm whether literal single-quoted strings `'...'` are included in the base lexer or double-quoted `"..."` strings only.
4. **Timestamp ordering (`modified < created`):** Decide whether a Top-Level Block with `modified < created` is rejected at Layer 1 (`InvalidTimestamp`) or accepted verbatim on read-only load (with local mutations enforcing `modified >= created`).
5. **Sub-Block `created`/`modified` Field names:** Confirm whether `created` and `modified` inside nested Sub-Blocks are merely ignored by `NOM Base` (treated as ordinary Layer 2 Fields, current draft) or reserved/forbidden at Layer 1.
