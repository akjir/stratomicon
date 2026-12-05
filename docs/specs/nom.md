# Stratomicon `.nom` Format Specification (Draft v0.1)

This document defines the Draft v0.1 `.nom` plain-text format, path-independent identifier rules, inline syntax, building blocks, template semantics, and SQLite cache contract used by Stratomicon.

Status: **Draft v0.1**. The syntax uses a custom brace-block grammar informed by *podoxide* (newline-terminated directives without semicolons). Grammar revisions before v1.0, ID/link notation extensions beyond Draft v0.1, and inline formatting beyond the minimal set (`bold`, `italic`, `code`, `links`) remain explicitly open.

## 1. File Encoding and Lexical Rules

- Encoding: UTF-8 plain text with LF (`\n`) line endings in canonical output; parser accepts both LF and CRLF (`\r\n`).
- Maximum file size: `1,048,576` bytes (1 MiB).
- Comments: `#` outside quoted strings starts a comment through end of line.
- Punctuation tokens: `{`, `}`.
- Statement termination: Each directive statement terminates at a line break (`\n` or `\r\n`) or the closing `}` of its enclosing block. Semicolons (`;`) are not part of `.nom` syntax and are rejected outside quoted strings.
- Quoted strings: delimited by `"..."`.
  - Supported escapes: `\\`, `\"`, `\n`, `\r`, `\t`.
  - Unknown escapes and unescaped ASCII control bytes (`< 0x20` or `0x7F`) are rejected.
  - Maximum token length: `65,536` bytes.
- Bare tokens: ASCII `[A-Za-z0-9_-]+` (used for keywords, block types, booleans `true`/`false`, and unsigned integers).

## 2. Stable Path-Independent Identifiers and Filename Titles

Every document and every building block carries a stable identifier independent of filesystem paths:

- Pattern: `1` to `64` ASCII bytes starting with `[a-z0-9]` followed by `[a-z0-9_-]*`.
- Moving or renaming a `.nom` file inside the vault changes only its relative filesystem path and displayed title. All interlinks pointing to its document ID or block ID remain valid and resolve live to the updated filename.

### Document Title Derivation and Filename Validation

A `.nom` document's title is derived exclusively from its filename stem (the base filename without the trailing `.nom` extension). For example, `notes/Welcome to Stratomicon.nom` has the displayed title `Welcome to Stratomicon`.

Cross-platform relative vault paths and `.nom` filenames enforce these validation rules:

- Required file extension: `.nom` with a non-empty, non-whitespace stem.
- Permitted stem characters: spaces, uppercase and lowercase letters, Unicode characters, and safe punctuation (for example `Welcome to Stratomicon.nom` or `Meeting (Q4).nom`).
- Rejected path and filename patterns: empty or whitespace-only stems or segments, `/`, `\`, `:`, `*`, `?`, `"`, `<`, `>`, `|`, ASCII control bytes (`< 0x20` or `0x7F`), NUL bytes, hidden `.`-prefixed segments (such as `.hidden` or `.stratomicon`), and traversal segments (`.` and `..`).

## 3. Document Grammar

Each `.nom` file contains exactly one top-level `document` block:

```nom
document "doc-welcome" {
    kind "note"
    template "tpl-note"
    tags "guide" "core"

    block "blk-props" properties {
        status "active"
        owner "[[doc-core-design|Core architecture]]"
    }

    block "blk-heading" heading {
        level 1
        text "Overview"
        numbered true
        continuous true
    }

    block "blk-intro" text {
        body "Use **bold**, *italic*, `code`, and [[doc-task-move-test]] in any field."
    }

    block "blk-steps" checklist {
        item true "Inspect canonical `.nom` files on disk"
        item false "Move [[doc-task-move-test]] and verify interlinks survive"
    }

    block "blk-note" callout {
        tone "info"
        heading "Disposable cache"
        body "Delete `.stratomicon/index.sqlite3` at any time and rebuild from `.nom`."
    }

    block "blk-open-tasks" query {
        heading "Open tasks"
        filter_template "tpl-task"
        filter_property "status" "open"
        limit 20
    }
}
```

### Document-Level Directives

- `kind "<note|template>"` (required): marks either a regular note document or a reusable template document.
- `template "<template_id>"` (optional): ID of the template used to create this document.
- `tags "<tag1>" "<tag2>" ...` (optional): zero or more normalized tag strings.

#### Legacy `title` Directive Compatibility

Canonical `.nom` files do not contain a `title` directive because the filename stem defines the document title. For backward compatibility with older vault files on disk:

- Parsers accept and ignore a legacy `title "<string>"` directive inside `document { ... }` after validating single quoted string argument syntax.
- Canonical serialization always omits `title`.

### Building Blocks

Format: `block "<block_id>" <block_type> { ... }`

Built-in block types:

- `text`: `body "<inline-text>"`
- `heading`: structural section heading (`H1` to `H6`) with optional hierarchical numbering:
  ```nom
  block "blk-intro" heading {
      level 1
      text "Overview"
      numbered true
      continuous true
  }
  ```
  - `level <1..=6>` (required): integer `1` through `6` (analogous to `H1`..`H6`). Values below `1` or above `6` are rejected.
  - `text "<inline-text>"` (required): heading text supporting inline formatting and interlinks.
  - `numbered <true|false>` (optional): defaults to `false`.
  - `continuous <true|false>` (optional): defaults to `true`.
  - Numbering rules (`H1` to `H3` only; `H4` to `H6` are never numbered):
    - Walk blocks in document order maintaining counters `[c1, c2, c3] = [0, 0, 0]`.
    - When `numbered` is `false`, or `level < 1`, or `level > 3`, no number is displayed and counters remain unchanged.
    - `level == 1`: `c1 = if continuous { c1 + 1 } else { 1 }`; `c2 = 0`; `c3 = 0`; formatted as `"{c1}."` (for example `1.`, `2.`, `3.`).
    - `level == 2`: `c2 = if continuous { c2 + 1 } else { 1 }`; `c3 = 0`; formatted as `"{c1}.{c2}"` (for example `1.1`, `1.2`).
    - `level == 3`: `c3 = if continuous { c3 + 1 } else { 1 }`; formatted as `"{c1}.{c2}.{c3}"` (for example `1.1.1`, `1.1.2`).
  - Canonical serialization:
    - Always emit `level <n>` and `text "<escaped>"`.
    - Emit `numbered true` when `numbered == true`.
    - Emit `continuous <true|false>` when `numbered == true` or `continuous == false` (guaranteeing lossless round-trips while keeping unnumbered default headings concise).
- `properties`: ordered key-value directives `<key> "<inline-text>"`
- `checklist`: ordered `item <true|false> "<inline-text>"`
- `callout`: `tone "<info|note|warn>"`, `heading "<inline-text>"`, `body "<inline-text>"`
- `query`: live SQLite query block with optional `heading "<inline-text>"`, `filter_kind "<note|template>"`, `filter_template "<id>"`, `filter_tag "<tag>"`, `filter_property "<key>" "<value>"`, and `limit <1..200>`

Unknown block types parse into a lossless custom block representation (`keyword` plus string arguments), participate in interlink extraction, and round-trip through canonical serialization.

### Parser Bounds

- Maximum nesting depth: `2` (`document` containing `block`).
- Maximum blocks per document: `512`.
- Maximum statements per block: `256`.
- Maximum arguments per statement: `32`.
- Maximum inline spans per field: `512`.

## 4. Inline Formatting and Interlinks

The Draft v0.1 inline parser implements only the fixed minimal inline set in a single `O(N)` pass (any additional inline formatting beyond this set remains open):

- Bold: `**text**`
- Italic: `*text*`
- Code: `` `text` ``
- Interlink:
  - `[[document-id]]`
  - `[[document-id#block-id]]`
  - `[[document-id|Display label]]`
  - `[[document-id#block-id|Display label]]`

Interlinks are extracted from every building block text, heading, property, checklist, callout, query heading, and custom block argument (never from a document `title` directive, as document titles derive from the `.nom` filename stem). Stored `.nom` syntax remains strictly separated from rendered UI text.

## 5. Templates

Templates are standard `.nom` files with `kind "template"` (by convention placed under `templates/`). Creating a new document from a template records `template "<template-id>"` (supporting `query` blocks with `filter_template`) and clones its starter building blocks with independent per-document block IDs (stripping a leading `tpl-` prefix when that produces a valid lowercase identifier).

Documents are independent after creation:

- Every document (both notes and templates) can freely add, edit, reorder (`Up`/`Down`), duplicate, and delete its own building blocks without template edit locks.
- Modifying or saving a template affects only the template `.nom` file itself and never automatically modifies or restructures existing documents.

## 6. SQLite Cache Contract

- Location: `<vault>/.stratomicon/index.sqlite3`.
- Role: Strictly disposable local index for search, outgoing links, incoming backlinks, tag/property filtering, and `query` blocks.
- Source of truth: Canonical `.nom` files on disk. Deleting the SQLite database and rebuilding from `.nom` files via parallel `rayon` parsing reproduces identical state.

## 7. Diagnostics, Faulty Raw Saves, and Resilient Indexing

- **Structured diagnostics (`NomDiagnostic`):** Single-pass lexing and parsing preserve exact byte spans converted to 1-based line/column and UTF-16 offset coordinates (`code`, `message`, `start_line`, `start_column`, `end_line`, `end_column`, `start_offset`, `end_offset`) for editor highlighting across ASCII, Unicode, surrogate pairs, and CRLF inputs.
- **Faulty raw saves (`save_raw_nom_file` / `validate_raw_nom`):** Raw `.nom` editing evaluates diagnostics live without writing to disk and persists changes strictly through explicit save actions. Saving a `.nom` file with syntax, validation, or duplicate-ID errors writes exact raw text to disk (`RawNomSaveResult::Invalid`), excludes it from `SQLite` until repaired, and emits `CoreEvent::VaultFileChanged` (`Modified`) rather than `DocumentDeleted`. Repairing and saving returns `RawNomSaveResult::Valid` and re-indexes the document in `SQLite`.
- **Configurable formatting on save:** When `section "editor"` sets `auto_format true` (default), saving valid raw `.nom` runs a deterministic single-pass quote-aware and comment-preserving formatter indented with `tab_width` spaces (`1..=8`, default `4`), normalizing spacing outside quotes, splitting inline `{`/`}` delimiters, enforcing blank lines between top-level blocks, and writing LF line endings with a single trailing newline. When `auto_format false`, valid raw `.nom` saves preserve exact submitted source text. Structured document creation and saves also honor `editor.tab_width`.
- **Resilient vault indexing and opening:** Parallel `rayon` vault rebuilds deterministically skip malformed `.nom` files and duplicate-ID `.nom` files after the first lexicographical path, preserving exact rebuild parity between live editing and full rebuilds. Unindexed `.nom` files remain visible in `list_vault_files` (`is_nom = true`, `document_id = None`), can be moved or renamed via `move_vault_file`, and classify as `OpenedVaultFile::InvalidNom` on `open_vault_file` so the workspace opens them directly in locked Raw mode with their error range highlighted.
