# NOM Base Format Specification

**Version:** 1.0.0
**Status:** Final (NOM Base 1.0.0)
**File Extension:** `.nom`
**Character Encoding:** UTF-8

This specification defines the universal, rule-blind **NOM Base** (`1.0.0`) plain-text data format. It is implementation-agnostic and specifies the format grammar, four-level structural model, Base62 Entity IDs, safe-ASCII sibling Block IDs, header `modified` UTC timestamps and optional rule-blind `key=value` header attributes on sync units, optional trailing `deleted` tombstones, canonical addressing, resource bounds, canonical serialization, and Layer 2 extension boundaries.

Synchronization semantics (revision advancement, tombstone retention and expiry pruning, and deterministic reconciliation) are specified in the companion [NOM Synchronization Specification](nom-sync-spec.md). Concrete entity schemas (for example `document`, `template`, or `ruleset`), entity-level schema versioning, field types, and inline syntax are out of scope here and defined in separate Layer 2 Entity Specifications.

## Table of Contents

- [1. Scope, Conformance, and Versioning](#1-scope-conformance-and-versioning)
  - [1.1 Design Principles](#11-design-principles)
  - [1.2 Normative Conventions and Rule Identifiers (`NOM-META-001`)](#12-normative-conventions-and-rule-identifiers-nom-meta-001)
  - [1.3 Conformance Roles (`NOM-CONF-001`)](#13-conformance-roles-nom-conf-001)
  - [1.4 Base Format Version Header (`NOM-COMPAT-001`)](#14-base-format-version-header-nom-compat-001)
  - [1.5 Introductory Example *(Informative)*](#15-introductory-example-informative)
- [2. Four-Level Base Model](#2-four-level-base-model)
  - [2.1 Processing Stages (`NOM-MODEL-001`)](#21-processing-stages-nom-model-001)
  - [2.2 Four-Level Base Model and Optional `deleted` Block (`NOM-MODEL-002`)](#22-four-level-base-model-and-optional-deleted-block-nom-model-002)
  - [2.3 Decoded Base Tree and Structural Equality (`NOM-MODEL-003`)](#23-decoded-base-tree-and-structural-equality-nom-model-003)
- [3. Lexical Syntax and Structural Grammar](#3-lexical-syntax-and-structural-grammar)
  - [3.1 Character Encoding and Security Filtering (`NOM-LEX-001`)](#31-character-encoding-and-security-filtering-nom-lex-001)
  - [3.2 Whitespace, Line Terminators, and Comments (`NOM-LEX-002`)](#32-whitespace-line-terminators-and-comments-nom-lex-002)
  - [3.3 Delimiters, Directive Names, and Argument Forms (`NOM-LEX-003`)](#33-delimiters-directive-names-and-argument-forms-nom-lex-003)
  - [3.4 Rule-Blind Structural Framing (`NOM-GRAM-001`)](#34-rule-blind-structural-framing-nom-gram-001)
  - [3.5 Formal Base Grammar (EBNF) (`NOM-GRAM-002`)](#35-formal-base-grammar-ebnf-nom-gram-002)
- [4. Universal Identifiers and Canonical Addressing](#4-universal-identifiers-and-canonical-addressing)
  - [4.1 Hybrid Identifiers and Entity ID Generation (`NOM-ID-001`)](#41-hybrid-identifiers-and-entity-id-generation-nom-id-001)
  - [4.2 Uniqueness Scopes (`NOM-ID-002`)](#42-uniqueness-scopes-nom-id-002)
  - [4.3 Canonical Node Addressing (`NOM-ADDR-001`)](#43-canonical-node-addressing-nom-addr-001)
- [5. Primitives, Validation, and Resource Bounds](#5-primitives-validation-and-resource-bounds)
  - [5.1 Base Value Primitives (`NOM-TYPE-001`)](#51-base-value-primitives-nom-type-001)
  - [5.2 Validation Contract and Error Reporting (`NOM-VAL-001`)](#52-validation-contract-and-error-reporting-nom-val-001)
  - [5.3 Base Resource Bounds (`NOM-VAL-002`)](#53-base-resource-bounds-nom-val-002)
- [6. Canonical Base Serialization](#6-canonical-base-serialization)
  - [6.1 Canonical Serialization Contract (`NOM-SER-001`)](#61-canonical-serialization-contract-nom-ser-001)
  - [6.2 Byte-Level Formatting and Order Preservation (`NOM-SER-002`)](#62-byte-level-formatting-and-order-preservation-nom-ser-002)
- [7. Layering, Graceful Degradation, and Extension Constraints (`NOM-EXT-001`)](#7-layering-graceful-degradation-and-extension-constraints-nom-ext-001)
- [Appendix A: Error Codes and Rule ID Index](#appendix-a-error-codes-and-rule-id-index)
  - [A.1 Base Error Codes (`NOM-ERR-001`)](#a1-base-error-codes-nom-err-001)
  - [A.2 Normative Rule ID Index (`NOM-TRACE-001`)](#a2-normative-rule-id-index-nom-trace-001)
- [Appendix B: Minimal Canonical Examples *(Informative)*](#appendix-b-minimal-canonical-examples-informative)

## 1. Scope, Conformance, and Versioning

`NOM` is a deterministic, line-oriented, brace-block plain-text format for human readability, machine-readable structured data, path-independent addressing, and block-level synchronization across a collection of `.nom` files (a **Vault**, independent of directory layout).

### 1.1 Design Principles

1. **Four-Level Rule-Blind Model:** Every statement (excluding closing `}` lines, blank lines, and `#` comments) begins with an unquoted **Directive** name. Semantically, `NOM Base` classifies nodes into four kinds (**File**, **Entity**, **Block**, **Field**) plus an optional trailing root `deleted` block solely from brace presence, root position, and `{ ... }` open-brace depth, without external schema knowledge.
2. **Fixed Positional Headers With Optional Rule-Blind Attributes:** Entity and Top-Level Block headers carry fixed positional metadata (`<directive> <id> <modified_utc>`) followed by zero or more optional, rule-blind `key=value` bare-word attributes before `{`. Nested Sub-Block headers carry `<directive> <id> {` with zero header attributes. There are zero reserved Field names inside Entity or Block bodies (`depth` `1..=8`).
3. **Single-Pass Linear Grammar:** Conforming lexers and parsers run in a single `O(N)` linear pass with ASCII byte dispatch outside `"..."` strings and `#` comments, without regular expressions or backtracking.
4. **Two-Layer Separation:** **Layer 1 (`NOM Base`)** validates encoding, syntax, framing, IDs, header timestamps, uniqueness, and resource bounds. **Layer 2 (External Entity Specifications)** defines concrete directives, schema versioning Fields, domain types, inline syntax, and domain constraints.
5. **No Empty Directives:** Field statements with zero arguments are rejected (`MissingDirectiveArgument`); omit absent optional Fields.
6. **Strict Entity Neutrality:** `NOM Base` defines zero concrete entity types.

### 1.2 Normative Conventions and Rule Identifiers (`NOM-META-001`)

The key words `MUST`, `MUST NOT`, `REQUIRED`, `SHALL`, `SHALL NOT`, `SHOULD`, `SHOULD NOT`, `RECOMMENDED`, `NOT RECOMMENDED`, `MAY`, and `OPTIONAL` in this document are interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) and [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals. Sections marked `*(Informative)*` do not override normative rules.

Cohesive normative rules carry chapter-independent identifiers of the form `NOM-<AREA>-<NNN>`, indexed in [Appendix A.2](#a2-normative-rule-id-index-nom-trace-001). Moving or renumbering sections MUST NOT alter locked Rule IDs, and Rule IDs MUST NOT be reassigned to unrelated semantics.

### 1.3 Conformance Roles (`NOM-CONF-001`)

An implementation conforms to one or more roles below and MUST satisfy every normative section assigned to each claimed role without weakening mandatory checks, error codes, or bounds:

| Role | Responsibility | Required Normative Sections |
| :--- | :--- | :--- |
| **Base Reader (Parser)** | Decode a single `.nom` UTF-8 byte stream into the base tree and optional `deleted` list without storage side effects, external schema dependencies, or wall-clock access. | Sections 1.2 to 1.4, 2, 3, 4.1, 4.2 (intra-file), 5, 7 (graceful degradation); Appendix A.1 |
| **Canonical Serializer** | Validate a base model and emit byte-exact canonical `NOM 1.0.0` UTF-8 output satisfying all validation rules and bounds before publication. | Sections 1.2 to 1.4, 2, 3, 4.1, 4.2 (intra-file), 5, 6, 7 (graceful degradation); Appendix A.1 |
| **Vault Address Resolver** | Enforce vault-wide Entity ID uniqueness across `.nom` files and resolve `<entity_id>[:<block_id>]*` addresses independently of paths or Entity Specifications. | All **Base Reader** sections, plus Section 4.2 (vault-wide) and Section 4.3 |
| **Entity-Spec Validator *(Extension Role)*** | Apply external Layer 2 Entity Specifications on top of valid Layer 1 base trees while preserving graceful degradation for unrecognized entities. | All **Base Reader** sections, plus Section 7 |

Synchronization and reconciliation roles are specified in [NOM Synchronization Specification](nom-sync-spec.md).

### 1.4 Base Format Version Header (`NOM-COMPAT-001`)

Every conforming `.nom` file MUST begin at `depth == 0` with the exact uppercase Field `NOM 1.0.0` (preceded only by optional blank lines and `#` comments). Encoding, lexical, and `NOM-VAL-002` bound checks apply while scanning Statement 1 (`NOM-VAL-001`); once Statement 1 is lexically well-formed (or `EOF` is reached with zero statements), the Base Reader MUST enforce:

| Initial `depth == 0` Statement | Required Behavior | Storage Effect During Load |
| :--- | :--- | :--- |
| `NOM 1.0.0` (exact uppercase `NOM`, single unquoted argument `1.0.0`) | Parse under Sections 2 to 5. | None (read-only) |
| Empty/comment-only input, first statement not Field `NOM` (including lowercase `nom` or block `NOM ... {`), or bare `NOM` with zero arguments | Reject with `MissingVersionHeader`. | None |
| Field `NOM` with any argument other than unquoted `1.0.0` or `2..=MAX_ARGS_PER_STMT` arguments | Reject with `UnsupportedVersion` (`LimitExceeded` if tokens exceed `MAX_ARGS_PER_STMT`). | None |

Entity schema versioning (for example `version 1.0.0`) is a Layer 2 concern expressed as a regular direct Entity Field rather than in `NOM Base`.

### 1.5 Introductory Example *(Informative)*

The following domain-neutral input illustrates a valid `NOM 1.0.0` file (informative `#` comments are stripped by [Canonical Base Serialization](#6-canonical-base-serialization)):

```text
NOM 1.0.0

# Single Entity root node (body depth 1): <directive> <entity_id> <modified_utc> {
entity_type 8jKaCdOkD2 2026-12-05T12:05:00Z {
    version 1.0.0
    label "Example"

    # Top-Level Block (body depth 2): sync unit with header modified timestamp and optional header attribute
    block_type intro 2026-12-05T12:00:00Z pin=top {
        summary "Rule-blind NOM Base format."

        # Nested Sub-Block (body depth 3): no base timestamp
        sub_type part-1 {
            value "Nested blocks model structured sub-units."
            rank 1
        }
    }

    block_type 4x9p2m 2026-12-05T12:05:00Z {
        target 8jKaCdOkD2:intro:part-1
    }
}

# Optional trailing root tombstone block (omitted in canonical output when empty)
deleted {
    block old-sec 2026-12-05T11:50:00Z
}
```

Canonical addresses present in this file: `8jKaCdOkD2`, `8jKaCdOkD2:intro`, `8jKaCdOkD2:intro:part-1`, and `8jKaCdOkD2:4x9p2m`.

## 2. Four-Level Base Model

### 2.1 Processing Stages (`NOM-MODEL-001`)

Implementations MUST keep four processing stages distinct:

1. **Base Decoding (Layer 1, Read-Only):** Validate UTF-8/security rules, parse the base tree and optional `deleted` block, verify IDs, header UTC timestamps, intra-file uniqueness, and resource bounds. Deterministic, path-independent, rule-blind, and wall-clock-free.
2. **Entity-Spec Validation (Layer 2, Read-Only, Optional):** Apply matching external Layer 2 Entity Specifications without mutating storage or failing Layer 1 decoding on unrecognized directives.
3. **Vault Address Resolution (Read-Only):** Verify vault-wide Entity ID uniqueness and resolve `<entity_id>[:<block_id>]*` addresses against live nodes.
4. **Mutation, Reconciliation, and Save (Write):** Apply edits or [NOM Sync](nom-sync-spec.md) reconciliation, validate complete candidates against all Layer 1 rules and bounds, and emit canonical bytes.

A conforming Base Reader MUST NOT generate missing IDs, synthesize missing timestamps, prune `deleted` entries, discard unrecognized directives, advance `modified`, or mutate storage during loading.

### 2.2 Four-Level Base Model and Optional `deleted` Block (`NOM-MODEL-002`)

`NOM Base` uses a single depth coordinate, **`depth`** (`0..=8`), defined as the number of enclosing open `{ ... }` blocks:

| `depth` | Node Kind | Syntax Form and Cardinality | Mandatory ID and Scope | Header Timestamp |
| :--- | :--- | :--- | :--- | :--- |
| `0` | **File** | `NOM 1.0.0`, exact cardinality `1` Entity, optional cardinality `0..=1` trailing `deleted` block. | None | None |
| `0` (header) / `1` (body) | **Entity** | `<entity_directive> <entity_id> <modified_utc> [attr ...] { ... }` (`<entity_directive> != "deleted"`). Direct Fields precede Top-Level Blocks. | 10-char Base62 `<entity_id>`, unique vault-wide. | Mandatory `<modified_utc>` (+ `0..=16` `key=value` attrs) |
| `1` (header) / `2` (body) | **Top-Level Block** | `<block_directive> <block_id> <modified_utc> [attr ...] { ... }`. Direct Block child of Entity; primary content sync unit. | Safe-ASCII `<block_id>` (`1..=64`), unique among Top-Level Blocks and disjoint from `deleted`. | Mandatory `<modified_utc>` (+ `0..=16` `key=value` attrs) |
| `2..=7` (header) / `3..=8` (body) | **Nested Sub-Block** | `<block_directive> <block_id> { ... }`. Block nested inside another Block; syncs as part of its Top-Level Block. | Safe-ASCII `<block_id>` (`1..=64`), unique among direct child Blocks of its immediate parent. | None (header attrs forbidden) |
| `0`, `1..=8` | **Field** | Single-line `<field_name> <arg1> [<arg2> ...]` without `{`. Zero reserved Field names inside Entity or Block bodies (`depth` `1..=8`); `depth 0` permits only `NOM 1.0.0`, and `deleted` permits only `block`. | None | None |
| `0` (header) / `1` (body) | **`deleted` Block** *(Optional)* | Trailing root `deleted { ... }` containing `0..=MAX_DELETED_RECORDS` `block <block_id> <deleted_at_utc>` lines. | References tombstoned Top-Level `<block_id>`s. | Per-entry `<deleted_at_utc>` |

Higher-level Entity Specifications express repeatable or structured sub-units as repeatable Fields or recursively nested Sub-Blocks.

### 2.3 Decoded Base Tree and Structural Equality (`NOM-MODEL-003`)

A decoded `NOM 1.0.0` file maps losslessly to a normalized base model:

- **`FileNode`:** `(nomVersion, entity, deleted)` where `nomVersion == "1.0.0"`, `entity` is one `EntityNode`, and `deleted` is a sorted list of unique `(blockId, deletedAtUtc)` entries ordered by ascending unsigned ASCII byte order of `blockId` (empty list whether `deleted` was absent or empty).
- **`EntityNode`:** `(directive, id, modified, attributes, fields, blocks)` where `directive` is a valid `<directive_name>` with `directive != "deleted"`, `id` is a 10-char Base62 `<entity_id>`, `modified` is a valid UTC instant (`NOM-TYPE-001`), `attributes` is a map of `0..=MAX_HEADER_ATTRS` unique `(attrKey, attrValue)` header pairs sorted by ascending unsigned ASCII byte order of `attrKey`, `fields` is the ordered list of direct Entity `FieldNode`s, and `blocks` is the ordered list of Top-Level `BlockNode`s.
- **`BlockNode`:** `(directive, id, modified, attributes, children)` where `directive` is a valid `<directive_name>`, `id` is a safe-ASCII `<block_id>`, `modified` is a mandatory valid UTC instant (`NOM-TYPE-001`) on Top-Level Blocks (`depth == 2` body) and absent on Nested Sub-Blocks (`depth` `3..=8` body), `attributes` is a map of `0..=MAX_HEADER_ATTRS` unique `(attrKey, attrValue)` header pairs sorted by ascending unsigned ASCII byte order of `attrKey` on Top-Level Blocks and strictly empty on Nested Sub-Blocks, and `children` is the ordered list of child `FieldNode`s and nested `BlockNode`s.
- **`FieldNode`:** `(name, arguments)` where `name` is a valid `<directive_name>` and `arguments` is a non-empty ordered list of `BareWord(raw)` or `QuotedString(decoded)` tokens.

**Layer 1 Structural Equality:** Two `.nom` representations denote equal base models when their decoded `FileNode` values are identical, ignoring:

- `#` comments and blank lines;
- horizontal whitespace (`' '` and `'\t'`) outside `"..."`;
- raw `HT` (`U+0009`) vs. escaped `\t` inside `"..."` (both decode to `U+0009`);
- line ending style (`LF` vs. `CRLF`, and presence or absence of a trailing newline at `EOF`);
- absent `deleted` block vs. empty `deleted` block;
- input declaration order of `header-attr` pairs within the same Entity or Top-Level Block header (sorted by ascending unsigned ASCII byte order of `<attr-key>`);
- input declaration order of `block` entries inside `deleted` (sorted by ascending unsigned ASCII byte order of `<block_id>`).

Token forms (`BareWord` vs. `QuotedString`), Entity and Top-Level Block `attributes` key-value pairs, direct Entity Field order, Top-Level Block order, and statement order inside every Block ARE significant at Layer 1 and MUST be preserved by Base Readers and Canonical Serializers.

## 3. Lexical Syntax and Structural Grammar

### 3.1 Character Encoding and Security Filtering (`NOM-LEX-001`)

- Every `.nom` file MUST be a valid UTF-8 byte sequence; scanners MUST respect UTF-8 code-point boundaries.
- A Base Reader MUST reject ill-formed UTF-8, UTF-8 BOM (`U+FEFF`), null (`U+0000`), ASCII C0 controls (`U+0001..=U+001F`, except `HT` `U+0009`, `LF` `U+000A`, and `CR` `U+000D` where allowed below), ASCII `DEL` (`U+007F`), C1 controls (`U+0080..=U+009F`), and Unicode BiDi override/isolate controls (`U+202A..=U+202E`, `U+2066..=U+2069`) **anywhere** in the stream (code, quoted strings, and `#` comments) with `UnexpectedToken`.
- A Base Reader MUST accept Unicode directional marks (`U+200E` `LRM`, `U+200F` `RLM`, `U+061C` `ALM`) inside `"..."` strings and `#` comments, preserving them verbatim in decoded `QuotedString` values.

### 3.2 Whitespace, Line Terminators, and Comments (`NOM-LEX-002`)

- **Horizontal Whitespace:** Outside `"..."` strings and `#` comments, ONLY ASCII space (`0x20`) and ASCII tab (`0x09`) separate tokens on a line. Any non-ASCII byte (`>= 0x80`) outside `"..."` strings and `#` comments MUST fail with `UnexpectedToken`.
- **Line Terminators:** Lines end with `LF` (`\n`), `CRLF` (`\r\n`), or `EOF`. Outside `"..."` (including inside `#` comments), standalone `CR` (`\r` not followed by `\n`) MUST fail with `UnexpectedToken`. Base Readers MUST ignore blank lines (optional horizontal whitespace plus optional `#` comment) anywhere in the input.
- **Comments:** `#` (`U+0023`) outside `"..."` starts a comment through (excluding) the next `LF`, `CRLF`, or `EOF`. A `#` outside `"..."` does not require preceding whitespace: it terminates an adjacent bare word and is valid immediately after a closing `"`, `{`, or `}`. `#` inside `"..."` is literal content. Multi-line comments do not exist.

### 3.3 Delimiters, Directive Names, and Argument Forms (`NOM-LEX-003`)

- **Reserved Punctuation:** Outside `"..."`, exactly four ASCII characters have syntactic meaning: `{`, `}`, `#`, and `"`. Single quotes (`'`) and semicolons (`;`) are ordinary bare-word characters outside `"..."`.
- **Directive Names (`<directive_name>`):** Unquoted ASCII bare word of `1..=MAX_IDENTIFIER_LENGTH` (`64`) bytes matching `<ident-seg>` or `<ident-seg>::<ident-seg>` where `<ident-seg>` matches `[a-zA-Z_][a-zA-Z0-9_-]*` (at most one `::` namespace separator; single `:`, leading or trailing `::`, and `:::` are invalid), exact case-sensitive (`NOM` differs from `nom`; `deleted` differs from `Deleted`). After optional leading horizontal whitespace, a statement starting with `{`, `"`, or a bare word not matching this pattern MUST fail with `InvalidDirectiveName`; an unquoted leading bare word longer than `64` bytes MUST fail with `LimitExceeded`.
- **Argument Lexical Forms:** An opening `"` immediately following a bare word or closing `"` without separating whitespace, or a closing `"` immediately followed by any byte other than `' '`, `'\t'`, `\r`, `\n`, `#`, or `EOF`, MUST fail with `UnexpectedToken`:
  1. **Bare Word:** One or more contiguous printable ASCII bytes (`0x21..=0x7E`) excluding `{`, `}`, `"`, `#`. Used for versions, IDs, UTC timestamps, header attributes, canonical addresses, keywords, booleans, and numbers.
  2. **Double-Quoted String (`"..."`):** Enclosed in `"`. Contains zero or more valid UTF-8 scalars subject to `NOM-LEX-001` (including `' '`, raw `HT` `U+0009`, non-ASCII Unicode, `#`, `{`, `}`, `'`). Any raw `\r`, raw `\n`, or `EOF` before the closing `"` MUST fail with `UnterminatedString` (including immediately after `\`). Backslash (`\`) introduces one of five escapes: `\"` (`"`), `\\` (`\`), `\n` (`LF`), `\r` (`CR`), `\t` (`HT`). Any other escape MUST fail with `InvalidEscapeSequence`.
- **Header Attributes (`<header-attr>`, Entity and Top-Level Blocks Only):** Optional unquoted `BareWord` tokens of the exact form `<attr-key>=<attr-value>` placed after `<modified_utc>` and before `{` on Entity and Top-Level Block headers:
  - `<attr-key>` MUST contain `1..=MAX_IDENTIFIER_LENGTH` (`64`) ASCII bytes matching `<lower-seg>` or `<lower-seg>::<lower-seg>`, where `<lower-seg>` matches `[a-z][a-z0-9_-]*` (at most one `::` namespace separator; lowercase ASCII only; single `:`, leading or trailing `::`, and `:::` are invalid).
  - `<attr-value>` MUST contain `1..=MAX_HEADER_ATTR_VALUE_LENGTH` (`64`) ASCII bytes matching `[0-9A-Za-z._-]+` (excluding `=`, quotes, whitespace, colons, braces, `#`, and non-ASCII bytes).
  - Keys MUST be unique within a single header. Quoted attribute tokens, missing `=`, multiple `=`, empty key or value, duplicate keys, or invalid key/value syntax within length bounds MUST fail with `InvalidBlockHeader`; exceeding `MAX_HEADER_ATTRS` (`16`) attributes on one header, `<attr-key>` `> 64` bytes, or `<attr-value>` `> 64` bytes MUST fail with `LimitExceeded`.

### 3.4 Rule-Blind Structural Framing (`NOM-GRAM-001`)

The Base Reader classifies every statement solely by brace presence, root position, and `depth` (`0..=8`):

1. **File Root (`depth == 0`):**
   - Statement 1 MUST be Field `NOM 1.0.0` (`MissingVersionHeader` / `UnsupportedVersion`).
   - Root Block 1 MUST be one Entity block `<entity_directive> <entity_id> <modified_utc> { ... }` with `<entity_directive> != "deleted"`.
   - Root Block 2 is an optional trailing `deleted { ... }` block.
   - Missing Entity, a second Entity, a second `deleted` block, any root Field after `NOM 1.0.0`, an Entity named `deleted`, or `}` at `depth == 0` MUST fail with `InvalidStructure`.
2. **Entity (`depth == 0` header, `depth == 1` body):**
   - Header: `<entity_directive> <entity_id> <modified_utc> [header_attr ...] {` on one physical line (`2` mandatory positional tokens followed by `0..=MAX_HEADER_ATTRS` unique `<header-attr>` tokens before `{`; fewer than `2` tokens or malformed/duplicate header attributes MUST fail with `InvalidBlockHeader`, and more than `MAX_HEADER_ATTRS` attributes MUST fail with `LimitExceeded`).
   - Body: zero or more direct Entity Fields, followed by zero or more Top-Level Blocks. Any direct Field appearing after a Top-Level Block MUST fail with `InvalidStructure`.
3. **Blocks Inside Entity:**
   - **Top-Level Block (`depth == 1` header, `depth == 2` body):** `<block_directive> <block_id> <modified_utc> [header_attr ...] {` (`2` mandatory positional tokens followed by `0..=MAX_HEADER_ATTRS` unique `<header-attr>` tokens before `{`; fewer than `2` tokens or malformed/duplicate header attributes MUST fail with `InvalidBlockHeader`, and more than `MAX_HEADER_ATTRS` attributes MUST fail with `LimitExceeded`).
   - **Nested Sub-Block (`depth` `2..=7` header, `depth` `3..=8` body):** `<block_directive> <block_id> {` (exact `1` header token after `<block_directive>` before `{`; zero header attributes permitted; any other token count MUST fail with `InvalidBlockHeader`).
   - Block bodies contain zero or more Fields and nested Sub-Blocks in any order.
4. **Optional `deleted` Block (`depth == 0` header, `depth == 1` body):**
   - Header: `deleted {` (`0` tokens between `deleted` and `{`; any header token MUST fail with `InvalidBlockHeader`).
   - Body: zero or more `block <block_id> <deleted_at_utc>` lines (exact `2` arguments after `block`; wrong non-zero argument count within `1..=MAX_ARGS_PER_STMT` MUST fail with `UnexpectedToken`, zero arguments MUST fail with `MissingDirectiveArgument`).
   - Nested `{ ... }` blocks or non-`block` Fields inside `deleted` MUST fail with `InvalidStructure`.
5. **Brace and Field Rules:**
   - A statement starting (after optional leading horizontal whitespace) with `{` or `"` MUST fail with `InvalidDirectiveName`.
   - `{` MUST be separated from the preceding bare word by horizontal whitespace (`InvalidBlockHeader` if attached, such as `intro{` or `deleted{`).
   - Only horizontal whitespace and a `#` comment MAY follow `{` or `}` before line end or `EOF` (`UnexpectedToken` otherwise; single-line `{ ... }` blocks are forbidden; stray `}` on a Field line MUST fail with `UnexpectedToken`).
   - Opening `{` at `depth == MAX_NESTING_DEPTH` (`8`) MUST fail with `LimitExceeded`. Reaching `EOF` with `depth > 0` MUST fail with `UnclosedBlock`.
   - Field statement `<field_name> <arg1> [<arg2> ...]` requires `1..=MAX_ARGS_PER_STMT` arguments; zero arguments without `{` MUST fail with `MissingDirectiveArgument` (except Statement 1 `NOM`, which MUST fail with `MissingVersionHeader`).

### 3.5 Formal Base Grammar (EBNF) (`NOM-GRAM-002`)

EBNF notation: `{ X }` = zero or more, `[ X ]` = optional, `n * X` = exact `n` repetitions, `"a".."z"` = inclusive ASCII byte range, `? ... ?` = prose terminal; string literals use C-style escapes (`\n`, `\r`, `\t`, `\\`). Semantic constraints beyond context-free syntax (`depth <= 8`, `<entity_directive> != "deleted"`, unique IDs, valid calendar timestamps, and `NOM-VAL-002` bounds) are enforced by `NOM-GRAM-001`, `NOM-ID-002`, `NOM-TYPE-001`, and `NOM-VAL-002`.

```ebnf
(* File Container: depth 0 *)
file           = { empty-line } version-header
                 { empty-line } entity-block
                 [ newline { empty-line } deleted-block ]
                 ( eof | ( newline { empty-line } [ trailing-empty ] eof ) ) ;

version-header = { ws } "NOM" ws { ws } "1.0.0" { ws } [ comment ] newline ;

(* Entity: header depth 0, body depth 1; directive-name != "deleted" *)
entity-block   = { ws } directive-name ws { ws } entity-id ws { ws } utc-timestamp
                 { ws { ws } header-attr }
                 ws { ws } "{" { ws } [ comment ] newline
                 { empty-line | field-stmt }
                 { empty-line | top-block-node }
                 { ws } "}" { ws } [ comment ] ;

(* Top-Level Block: header depth 1, body depth 2 *)
top-block-node = { ws } directive-name ws { ws } block-id ws { ws } utc-timestamp
                 { ws { ws } header-attr }
                 ws { ws } "{" { ws } [ comment ] newline
                 { empty-line | block-member }
                 { ws } "}" { ws } [ comment ] newline ;

(* Nested Sub-Block: header depth 2..7, body depth 3..8 *)
sub-block-node = { ws } directive-name ws { ws } block-id
                 ws { ws } "{" { ws } [ comment ] newline
                 { empty-line | block-member }
                 { ws } "}" { ws } [ comment ] newline ;

block-member   = field-stmt | sub-block-node ;

(* Optional Trailing Deleted Block: header depth 0, body depth 1 *)
deleted-block  = { ws } "deleted" ws { ws } "{" { ws } [ comment ] newline
                 { empty-line | deleted-entry }
                 { ws } "}" { ws } [ comment ] ;

deleted-entry  = { ws } "block" ws { ws } block-id ws { ws } utc-timestamp
                 { ws } [ comment ] newline ;

(* Field Statement *)
field-stmt     = { ws } directive-name ws { ws } argument { ws { ws } argument }
                 { ws } [ comment ] newline ;

(* Lexical Tokens *)
directive-name = ident-seg [ "::" ident-seg ] ; (* 1..=64 ASCII bytes *)
ident-seg      = dir-start { dir-continue } ;
dir-start      = "a".."z" | "A".."Z" | "_" ;
dir-continue   = dir-start | "0".."9" | "-" ;

entity-id      = 10 * base62-char ;
base62-char    = "0".."9" | "A".."Z" | "a".."z" ;

block-id       = block-id-char { block-id-char } ; (* 1..=64 ASCII bytes *)
block-id-char  = "0".."9" | "A".."Z" | "a".."z" | "_" | "-" ;

utc-timestamp  = 4 * digit "-" 2 * digit "-" 2 * digit
                 "T" 2 * digit ":" 2 * digit ":" 2 * digit "Z" ;
digit          = "0".."9" ;

header-attr    = attr-key "=" attr-value ;
attr-key       = lower-seg [ "::" lower-seg ] ; (* 1..=64 ASCII bytes *)
lower-seg      = lower-start { lower-continue } ;
lower-start    = "a".."z" ;
lower-continue = "a".."z" | "0".."9" | "_" | "-" ;
attr-value     = attr-val-char { attr-val-char } ; (* 1..=64 ASCII bytes *)
attr-val-char  = "0".."9" | "A".."Z" | "a".."z" | "." | "_" | "-" ;

argument       = double-string | bare-word ;

bare-word      = bare-char { bare-char } ;
bare-char      = ? any printable ASCII byte 0x21..=0x7E except '{', '}', '"', '#' ? ;

double-string  = '"' { double-char | escape-seq } '"' ;
double-char    = ? any UTF-8 scalar valid under NOM-LEX-001 except '"', '\\', '\r', '\n' ? ;
escape-seq     = "\\" ( '"' | "\\" | "n" | "r" | "t" ) ;

empty-line     = { ws } [ comment ] newline ;
trailing-empty = ( ws { ws } [ comment ] ) | comment ;
comment        = "#" { ? any UTF-8 scalar valid under NOM-LEX-001 except '\r', '\n' ? } ;
ws             = " " | "\t" ;
newline        = "\n" | "\r\n" ;
eof            = ? end of UTF-8 byte stream ? ;
```

## 4. Universal Identifiers and Canonical Addressing

### 4.1 Hybrid Identifiers and Entity ID Generation (`NOM-ID-001`)

1. **Entity Identifier (`<entity_id>`, Vault-Wide):**
   - **Syntax:** Exact 10-character unquoted Base62 bare word matching `[0-9A-Za-z]{10}` (`InvalidIdentifier` if quoted or malformed). Case-sensitive exact ASCII equality.
   - **Generation:** Generate ONLY when creating a new Entity (never during read-only loading). Select `10` independent characters uniformly at random from the 62-character Base62 alphabet (`0-9`, `A-Z`, `a-z`; `62^10 ≈ 8.39 × 10^17`, ~59.5 bits of entropy) using a cryptographically secure random number generator. Reject any candidate already present in the Vault and retry until unique.
2. **Block Identifier (`<block_id>`, Sibling-Local):**
   - **Syntax:** Unquoted bare word of `1..=MAX_IDENTIFIER_LENGTH` (`64`) ASCII bytes matching `[0-9A-Za-z_-]{1,64}` (`InvalidIdentifier` if quoted or containing disallowed characters; `LimitExceeded` if unquoted length `> 64`). Case-sensitive exact ASCII equality.
   - **Authoring Defaults:** Authoring tools SHOULD generate compact random Base62 `<block_id>` values (for example `6` random Base62 characters, avoiding collisions with existing siblings and active `deleted` entries); hand-authored files and Layer 2 specs MAY use any valid `[0-9A-Za-z_-]{1,64}` token.
3. **Immutability:** Loading a valid `.nom` file MUST preserve all existing `<entity_id>` and `<block_id>` values verbatim. Identifiers remain immutable across edits, file moves, renames, and synchronization.

### 4.2 Uniqueness Scopes (`NOM-ID-002`)

1. **Entity Scope (Vault-Wide):** Two `.nom` files in the same Vault MUST NOT declare the same `<entity_id>` (`DuplicateEntityId`).
2. **Block Scope (Sibling-Local and Tombstone Disjointness):**
   - Direct child Blocks of the same parent MUST have unique `<block_id>` values regardless of `<block_directive>` (`DuplicateIdentifier`).
   - Top-Level Block IDs MUST be disjoint from `deleted` entries, and `deleted` entries MUST have unique `<block_id>` values (`DuplicateIdentifier`).
   - Reusing the same `<block_id>` under different parents (different Entities, parent vs. child, or cousin sub-trees) is valid and unambiguous.

### 4.3 Canonical Node Addressing (`NOM-ADDR-001`)

Every live Entity and Block in a Vault has a unique **Canonical Node Address** formed by joining ancestor IDs from root Entity to target node with `:` (`U+003A`):

```ebnf
node-address = entity-id { ":" block-id } ; (* 0..=7 block-id segments *)
```

Because `:` is forbidden in both `<entity_id>` and `<block_id>`, splitting on `:` resolves a node path in `O(L)` time in address byte length (`<= 465` bytes) independently of filesystem paths, directive names, or Layer 2 specifications:

- `8jKaCdOkD2` resolves to Entity `8jKaCdOkD2`.
- `8jKaCdOkD2:intro:part-1` resolves to Sub-Block `part-1` inside Top-Level Block `intro`.
- Malformed syntax (`8jKaCdOkD2:`, `8jKaCdOkD2::intro`, `bad_id`) MUST fail with `InvalidIdentifier`; a `<block_id>` segment `> 64` bytes or `> 7` `<block_id>` segments MUST fail with `LimitExceeded`.
- Valid addresses targeting absent nodes or tombstoned entries in `deleted` MUST resolve to **not found** (tombstones are never live targets).

## 5. Primitives, Validation, and Resource Bounds

### 5.1 Base Value Primitives (`NOM-TYPE-001`)

`NOM Base` interprets only one structured value primitive beyond `NOM 1.0.0`, preserving all other Field tokens as `BareWord` or `QuotedString`:

- **UTC Timestamp (`<utc-timestamp>`):** Used for Entity and Top-Level Block `<modified_utc>` headers and `deleted` `<deleted_at_utc>` entries. Exact 20-byte unquoted bare word `YYYY-MM-DDTHH:MM:SSZ` (exact uppercase `T` and `Z`) representing a proleptic Gregorian UTC instant in `0001-01-01T00:00:00Z..=9999-12-31T23:59:59Z` (`month` `01..=12`, `day` `01..=days_in_month(year, month)` with standard Gregorian leap years, `hour` `00..=23`, `minute` `00..=59`, `second` `00..=59`). Fractional seconds, leap second `60`, numeric timezone offsets, space-separated forms, and date/minute shorthands MUST be rejected (`InvalidTimestamp` if quoted, malformed, or out of range). All timestamp arithmetic uses uniform `86_400`-second days without leap seconds.
- **Byte vs. Scalar Length Measurement:** Every `MAX_*` length bound in `NOM Base` measures raw UTF-8 bytes. When a Layer 2 Entity Specification defines a character-length bound on decoded string content, it MUST measure decoded Unicode scalar values (`U+0000..=U+10FFFF` excluding surrogates) without `NFC`/`NFD` normalization.

### 5.2 Validation Contract and Error Reporting (`NOM-VAL-001`)

A conforming Base Reader MUST reject invalid `.nom` input with an error code from [Appendix A.1](#a1-base-error-codes-nom-err-001) and 1-based `(line, column)` coordinates:

- **Coordinates:** `line` starts at `1` and increments after each `LF` or `CRLF`; `column` is the 1-based **UTF-8 byte offset** within the current line. Pre-scan `MAX_FILE_BYTES` and in-memory Serializer errors report `(1, 1)`. EOF errors (`UnclosedBlock`, empty or comment-only `MissingVersionHeader`, missing-Entity `InvalidStructure`, and EOF `UnterminatedString`) report EOF `(line, column)` (which is `(1, 1)` on an empty stream). `DuplicateEntityId` (Vault Address Resolver) reports the conflicting Entity header `(line, column)` alongside its file identity.
- **Single-Pass Failure and Precedence:** Implementations MUST enforce `MAX_FILE_BYTES` before reading byte `4_194_305` and every `NOM-VAL-002` bound before allocating element `N + 1` (`LimitExceeded`), scanning forward in a single `O(N)` pass and failing at the earliest invalid byte, token, or statement. Encoding, lexical, and bound checks (`NOM-LEX-001` to `NOM-LEX-003`, `NOM-VAL-002`) apply as bytes and tokens are scanned; once Statement 1 is lexically well-formed (or `EOF` is reached with zero statements), enforce exact `MissingVersionHeader` / `UnsupportedVersion` checks (`NOM-COMPAT-001`) before general structural checks. When a single malformed token or line violates multiple syntax or framing rules simultaneously, a Base Reader MAY reject with any applicable error code from Appendix A.1 and accurate `(line, column)`.

### 5.3 Base Resource Bounds (`NOM-VAL-002`)

Implementations MUST enforce every bound below **before** allocating element `N + 1` (`LimitExceeded` on violation). Layer 2 Entity Specifications MAY tighten bounds and MUST NOT relax them:

| Bound Name | Limit | Scope and Counting Rule |
| :--- | :--- | :--- |
| `MAX_FILE_BYTES` | `4_194_304` (`4 MiB`) | Maximum input or canonical serialized `.nom` file size in UTF-8 bytes. |
| `MAX_NESTING_DEPTH` | `8` | Maximum open-brace `depth` (`0` File, `1` Entity/`deleted` body, `2` Top-Level Block body, `3..=8` Nested Sub-Block bodies; at most `7` Block levels inside the Entity). |
| `MAX_BLOCKS_PER_FILE` | `4_096` | Maximum total Block nodes inside the Entity (Top-Level Blocks plus all Nested Sub-Blocks). |
| `MAX_STMTS_PER_BLOCK` | `2_048` | Maximum direct child statements (Fields and direct child Blocks) inside the Entity or any Block. Does not apply to `deleted`. |
| `MAX_DELETED_RECORDS` | `4_096` | Maximum `block` tombstone entries inside `deleted`. |
| `MAX_ARGS_PER_STMT` | `64` | Maximum tokens following `<directive_name>` on any statement line before `{`, `#`, or line end. |
| `MAX_HEADER_ATTRS` | `16` | Maximum `key=value` header attributes on one Entity or Top-Level Block header (`0` permitted on Nested Sub-Blocks and `deleted`). |
| `MAX_HEADER_ATTR_VALUE_LENGTH` | `64` | Maximum raw ASCII byte length of a `<header-attr>` value (`1..=64`). |
| `MAX_IDENTIFIER_LENGTH` | `64` | Maximum raw ASCII byte length of any `<directive_name>`, `<block_id>`, or `<header-attr>` key (`1..=64`). (`<entity_id>` is fixed at `10` bytes; `<utc-timestamp>` is fixed at `20` bytes.) |
| `MAX_TOKEN_BYTES` | `65_536` (`64 KiB`) | Maximum raw UTF-8 byte length of a single bare-word or double-quoted string token (including enclosing `"`). |

## 6. Canonical Base Serialization

### 6.1 Canonical Serialization Contract (`NOM-SER-001`)

Two independently implemented Canonical Serializers MUST emit **byte-for-byte identical UTF-8 output** for the same decoded `FileNode`:

- Re-parsing canonical output MUST reproduce an equal `FileNode` (`NOM-MODEL-003`).
- Before publication, the serializer MUST validate the complete in-memory model against all Layer 1 rules (`nomVersion == "1.0.0"`, valid directive names with `entity.directive != "deleted"`, valid IDs and intra-file uniqueness/disjointness, valid UTC timestamps, mandatory `modified` on Entity and Top-Level Blocks and absent on Nested Sub-Blocks, valid `0..=MAX_HEADER_ATTRS` `<attr-key>=<attr-value>` header attributes on Entity and Top-Level Blocks and empty `attributes` on Nested Sub-Blocks, non-empty Field argument lists, lexically valid `BareWord` tokens, and `QuotedString` values free of `NOM-LEX-001` forbidden scalars, with `\n`, `\r`, and `\t` escaped per `NOM-SER-002`) and validate the complete serialized UTF-8 output against all `NOM-VAL-002` bounds. On any failure (including `LimitExceeded` when escaping or indentation exceeds `MAX_TOKEN_BYTES` or `MAX_FILE_BYTES`), the serializer MUST fail with the applicable Appendix A.1 error code at `(1, 1)` without partial output or truncation.

### 6.2 Byte-Level Formatting and Order Preservation (`NOM-SER-002`)

1. **Encoding, Comments, and Terminators:** UTF-8 without BOM; zero `#` comments; single `LF` (`\n`) terminator on every line (including the final closing `}`); zero trailing spaces or tabs.
2. **Indentation and Token Spacing:** Indent every line with `4 * depth` ASCII spaces (`0x20`) where block headers and matching `}` sit at their enclosing `depth` and body statements sit at `depth + 1` (`0` spaces at `depth 0`, `4` at `depth 1`, `8` at `depth 2`, up to `32` at `depth 8`). Never emit `\t` for indentation. Separate tokens by exactly `1` ASCII space (`0x20`) with zero column alignment.
3. **Blank-Line Placement:**
   - Emit `NOM 1.0.0\n` at byte offset `0`, followed by one blank line (`\n`), then the Entity header.
   - Inside the Entity body, precede every Top-Level Block with one blank line (`\n`) ONLY when preceded by a direct Entity Field or another Top-Level Block (zero blank line immediately after `{`, zero blank line immediately before `}`).
   - Emit zero blank lines inside Top-Level Block bodies, Nested Sub-Block bodies, or `deleted`.
   - When `deleted` is empty (`0` entries), omit the `deleted` block completely. When non-empty, emit one blank line (`\n`) after the Entity's closing `}`, followed by `deleted {\n`, sorted `block <block_id> <deleted_at_utc>\n` lines, and `}\n`.
4. **Escaping and Order Preservation:**
   - Emit `QuotedString` values inside `"..."`, escaping only `\"`, `\\`, `\n`, `\r`, `\t`, emitting all other valid Unicode scalars unescaped without normalization. Emit `BareWord` values verbatim and all base UTC timestamps as `YYYY-MM-DDTHH:MM:SSZ`.
   - Emit Entity and Top-Level Block `attributes` (when non-empty) sorted by ascending unsigned ASCII byte order of `<attr-key>`, formatted as ` <attr-key>=<attr-value>` immediately after `<modified_utc>` and before ` {`. When `attributes` is empty, emit `<directive> <id> <modified_utc> {` verbatim.
   - Preserve token forms (`BareWord` vs. `QuotedString`), direct Entity Field order, Top-Level Block order, and Block child order verbatim. Sort `deleted` entries by ascending unsigned ASCII byte order of `<block_id>`. Layer 2 canonical field-ordering rules (if any) apply strictly at Layer 2 and MUST NOT alter Layer 1 structural equality.

## 7. Layering, Graceful Degradation, and Extension Constraints (`NOM-EXT-001`)

- **Responsibility Split:** `NOM Base` (Layer 1) owns encoding, security filtering, lexical syntax, four-level `{ ... }` framing, hybrid IDs, canonical addressing, header `<modified_utc>` and rule-blind `key=value` header-attribute syntax, optional `deleted` syntax, base bounds, and canonical serialization. External Entity Specifications (Layer 2) define concrete Entity/Block/Field vocabularies, concrete header-attribute keys/values (unprefixed keys reserved for core specifications; `<namespace>::<local>` keys for external extensions), entity schema version Fields, value types, decoded scalar bounds, defaults, inline syntax, and cross-node invariants.
- **Graceful Degradation:** Every Base Reader, Vault Address Resolver, and Canonical Serializer MUST respectively parse, address, and losslessly round-trip (within `NOM-VAL-002` output bounds) any Layer-1-valid `.nom` file even when no Layer 2 specification is loaded for its `<entity_directive>`, `<block_directive>`, `<field_name>`, or `<header-attr>` keys and values.
- **Extension Constraints:** Every Layer 2 Entity Specification conforming to `NOM 1.0.0` MUST NOT:
  1. Alter or relax Layer 1 encoding, security filtering, lexical syntax, header framing, base UTC timestamps, or the four-level `{ ... }` structure (`NOM-LEX-001` to `NOM-GRAM-002`, `NOM-TYPE-001`).
  2. Relax any `NOM-VAL-002` resource ceiling (Layer 2 specs MAY tighten bounds).
  3. Break `<entity_id>` / `<block_id>` syntax, uniqueness scopes, or `<entity_id>[:<block_id>]*` canonical addressing (`NOM-ID-001` to `NOM-ADDR-001`).
  4. Alter Layer 1 structural equality (`NOM-MODEL-003`), canonical serialization (`NOM-SER-001`, `NOM-SER-002`), or [NOM Sync](nom-sync-spec.md) boundaries and determinism when participating in synchronization.

## Appendix A: Error Codes and Rule ID Index

### A.1 Base Error Codes (`NOM-ERR-001`)

A Canonical Serializer (`NOM-SER-001`) reuses every applicable code below at `(1, 1)` when validating in-memory models or canonical output (all codes except the five stream- or vault-only codes: `MissingVersionHeader`, `UnterminatedString`, `InvalidEscapeSequence`, `UnclosedBlock`, and `DuplicateEntityId`).

| Error Code | Summary Meaning | Authoritative Rules |
| :--- | :--- | :--- |
| `MissingVersionHeader` | Empty/comment-only input, first lexically valid statement is not Field `NOM` (including lowercase `nom` or block `NOM ... {`), or bare `NOM` with zero arguments. | `NOM-COMPAT-001`, `NOM-GRAM-001`, `NOM-VAL-001` |
| `UnsupportedVersion` | Initial `NOM` Field specifies an argument other than unquoted `1.0.0`, extra arguments (within `MAX_ARGS_PER_STMT`), or in-memory `nomVersion != "1.0.0"`. | `NOM-COMPAT-001`, `NOM-GRAM-001` |
| `UnexpectedToken` | Invalid UTF-8, `U+FEFF`, disallowed C0/C1/DEL control, BiDi override/isolate, standalone `CR`, non-ASCII byte outside `"..."`/comments, attached `"`, trailing tokens after `{`/`}`, stray `}` on a Field line, wrong non-zero arg count on `deleted` `block`, or invalid in-memory `BareWord`/`QuotedString`. | `NOM-LEX-001` to `NOM-LEX-003`, `NOM-GRAM-001` |
| `UnterminatedString` | Double-quoted string reaches raw `\r`, raw `\n`, or `EOF` before closing `"` (including after `\`). | `NOM-LEX-003` |
| `InvalidEscapeSequence` | Unsupported backslash escape inside `"..."` outside `\"`, `\\`, `\n`, `\r`, `\t`. | `NOM-LEX-003` |
| `InvalidDirectiveName` | Line starting with `{`, `"`, or a malformed leading directive name not matching `<ident-seg> [ "::" <ident-seg> ]` (`<ident-seg> = [a-zA-Z_][a-zA-Z0-9_-]*`). | `NOM-LEX-003`, `NOM-GRAM-001` |
| `InvalidBlockHeader` | Attached `{` without horizontal whitespace, wrong positional header token count on Entity (`< 2`), Top-Level Block (`< 2`), Nested Sub-Block (`!= 1`), or `deleted` (`!= 0`), malformed/quoted/duplicate `<header-attr>`, non-empty in-memory `attributes` on a Nested Sub-Block, or mismatched in-memory `modified` presence. | `NOM-LEX-003`, `NOM-GRAM-001`, `NOM-SER-001` |
| `InvalidStructure` | Unmatched `}` at `depth == 0`, missing or multiple Entities, root Field after `NOM 1.0.0`, Entity named `deleted`, direct Entity Field after a Top-Level Block, duplicate `deleted` block, or nested block / non-`block` Field inside `deleted`. | `NOM-MODEL-002`, `NOM-GRAM-001` |
| `UnclosedBlock` | `EOF` reached while `depth > 0`. | `NOM-GRAM-001` |
| `MissingDirectiveArgument` | Standalone Field directive with zero arguments and no opening `{`, or empty in-memory Field argument list. | `NOM-GRAM-001` |
| `InvalidIdentifier` | Quoted or malformed 10-char Base62 `<entity_id>`, safe-ASCII `<block_id>`, or `<node-address>`. | `NOM-ID-001`, `NOM-ADDR-001` |
| `InvalidTimestamp` | Quoted, malformed, or out-of-range `YYYY-MM-DDTHH:MM:SSZ` UTC timestamp (or revision timestamp overflow in `NOM Sync`). | `NOM-TYPE-001` |
| `DuplicateIdentifier` | Duplicate sibling `<block_id>`, duplicate `<block_id>` in `deleted`, or live Top-Level Block colliding with `deleted`. | `NOM-ID-002` |
| `DuplicateEntityId` | Two `.nom` files in the same Vault declare the same `<entity_id>`. | `NOM-ID-002`, `NOM-ADDR-001` |
| `LimitExceeded` | Any `NOM-VAL-002` bound (or max `<node-address>` depth `7`) exceeded on input, lookup, or canonical output. | `NOM-ADDR-001`, `NOM-VAL-002` |

### A.2 Normative Rule ID Index (`NOM-TRACE-001`)

| Rule ID | Normative Rule Title | Section |
| :--- | :--- | :--- |
| `NOM-META-001` | Normative Conventions and Rule Identifiers | [Section 1.2](#12-normative-conventions-and-rule-identifiers-nom-meta-001) |
| `NOM-CONF-001` | Conformance Roles | [Section 1.3](#13-conformance-roles-nom-conf-001) |
| `NOM-COMPAT-001` | Base Format Version Header | [Section 1.4](#14-base-format-version-header-nom-compat-001) |
| `NOM-MODEL-001` | Processing Stages | [Section 2.1](#21-processing-stages-nom-model-001) |
| `NOM-MODEL-002` | Four-Level Base Model and Optional `deleted` Block | [Section 2.2](#22-four-level-base-model-and-optional-deleted-block-nom-model-002) |
| `NOM-MODEL-003` | Decoded Base Tree and Structural Equality | [Section 2.3](#23-decoded-base-tree-and-structural-equality-nom-model-003) |
| `NOM-LEX-001` | Character Encoding and Security Filtering | [Section 3.1](#31-character-encoding-and-security-filtering-nom-lex-001) |
| `NOM-LEX-002` | Whitespace, Line Terminators, and Comments | [Section 3.2](#32-whitespace-line-terminators-and-comments-nom-lex-002) |
| `NOM-LEX-003` | Delimiters, Directive Names, and Argument Forms | [Section 3.3](#33-delimiters-directive-names-and-argument-forms-nom-lex-003) |
| `NOM-GRAM-001` | Rule-Blind Structural Framing | [Section 3.4](#34-rule-blind-structural-framing-nom-gram-001) |
| `NOM-GRAM-002` | Formal Base Grammar (EBNF) | [Section 3.5](#35-formal-base-grammar-ebnf-nom-gram-002) |
| `NOM-ID-001` | Hybrid Identifiers and Entity ID Generation | [Section 4.1](#41-hybrid-identifiers-and-entity-id-generation-nom-id-001) |
| `NOM-ID-002` | Uniqueness Scopes | [Section 4.2](#42-uniqueness-scopes-nom-id-002) |
| `NOM-ADDR-001` | Canonical Node Addressing | [Section 4.3](#43-canonical-node-addressing-nom-addr-001) |
| `NOM-TYPE-001` | Base Value Primitives | [Section 5.1](#51-base-value-primitives-nom-type-001) |
| `NOM-VAL-001` | Validation Contract and Error Reporting | [Section 5.2](#52-validation-contract-and-error-reporting-nom-val-001) |
| `NOM-VAL-002` | Base Resource Bounds | [Section 5.3](#53-base-resource-bounds-nom-val-002) |
| `NOM-SER-001` | Canonical Serialization Contract | [Section 6.1](#61-canonical-serialization-contract-nom-ser-001) |
| `NOM-SER-002` | Byte-Level Formatting and Order Preservation | [Section 6.2](#62-byte-level-formatting-and-order-preservation-nom-ser-002) |
| `NOM-EXT-001` | Layering, Graceful Degradation, and Extension Constraints | [Section 7](#7-layering-graceful-degradation-and-extension-constraints-nom-ext-001) |
| `NOM-ERR-001` | Base Error Codes | [Appendix A.1](#a1-base-error-codes-nom-err-001) |
| `NOM-TRACE-001` | Normative Rule ID Index | [Appendix A.2](#a2-normative-rule-id-index-nom-trace-001) |

## Appendix B: Minimal Canonical Examples *(Informative)*

### B.1 Minimal Empty Entity File

```text
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T09:00:00Z {
}
```

### B.2 Entity With Direct Fields, Top-Level Blocks, Nested Sub-Block, and Tombstones

```text
NOM 1.0.0

entity_type 8jKaCdOkD2 2026-12-05T12:10:00Z {
    version 1.0.0
    category "reference"

    block_type intro 2026-12-05T11:30:00Z pin=top {
        text "First Top-Level Block."
        comment c1 {
            author "Alice"
            created 2026-12-05T11:30:00Z
            body "Any body Field name belongs to Layer 2."
        }
    }

    block_type 4x9p2m 2026-12-05T12:00:00Z {
        ref 8jKaCdOkD2:intro:c1
    }
}

deleted {
    block 7pQr9m 2026-12-05T12:08:00Z
    block old-block 2026-12-05T12:10:00Z
}
```
