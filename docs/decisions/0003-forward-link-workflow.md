# ADR-0003: Forward-Link Workflow and Canonical Stub-Entity Pattern

**Status:** Accepted
**Date:** 2026-12-27
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))
**Related Specifications:** [NOM Base 1.0.0](../specs/nom-base-spec-1.0.0.md), [NOM Sync 1.0.0](../specs/nom-sync-spec-1.0.0.md), [STRAT-DOC 0.2.0](../specs/strat-document-spec-0.2.0.md), [STRAT-DOC 0.3.0-draft](../specs/strat-document-spec-0.3.0-draft.md)

## 1. Context

Knowledge authoring frequently uses forward links: linking from an active note to a concept or document that does not yet exist. In filename-addressed Markdown tools (such as Obsidian), `[[Future Topic]]` works directly because links store target titles or relative paths.

Stratomicon stores path-independent 10-character Base62 addresses (`[[<entity_id>[:<block_id>]*[|<label>]]]`, `NOM-ADDR-001`, `STRAT-DOC-007`) so moving or renaming any `.nom` file never breaks incoming references. Two architectural options were evaluated for unresolved targets during interactive authoring and future vault imports:

1. **Option A: Explicit unresolved/planned link syntax** (for example `[[?Future Topic]]` or `[[planned:Future Topic]]`) stored inline in `.nom` text until materialized later.
2. **Option B: One-click stub-entity creation** in `[[` autocomplete and deterministic two-pass stub creation in importers, emitting ordinary canonical `[[<entity_id>]]` links immediately.

Option A introduces significant architectural costs:
- Breaks the `NOM-ADDR-001` / `STRAT-DOC-007` invariant that every stored `.nom` interlink is an immutable Base62 node address.
- Requires vault-wide file rewrites across every referencing `.nom` file when a planned target is later materialized, causing `NOM Sync 1.0.0` conflicts and split-brain entity IDs when multiple offline devices materialize the same target independently.
- Re-introduces cross-platform case-sensitivity and duplicate-title matching ambiguities.
- Forces parallel unresolved-link indexing, querying, and materialization paths across entity-blind `stratomicon-core`, `SQLite` v6 `links`, `stratomicon-protocol`, and `stratomicon-server` (HTTP and MCP).

## 2. Decision

Stratomicon adopts **Option B (Canonical Stub-Entity Creation)** as the sole pattern for unresolved forward-link targets across interactive editors, importers, and MCP clients:

1. **Single Canonical Link Syntax:** Stored `.nom` text MUST NOT introduce an unresolved or planned title-link syntax. Every stored interlink remains a canonical `NOM-ADDR-001` Base62 address (`[[<entity_id>[:<block_id>]*[|<label>]]]`).
2. **Canonical Stub Entity Representation:** A stub entity is an ordinary minimal Layer-1 and Layer-2 valid `document` entity (`doc_spec 0.1.0`, zero blocks -> `blockCount == 0`, no special `stub` field or marker). Stub entities are immediately discoverable through standard queries (`block_count == 0`), backlinks, outgoing links, Search, Quick Switcher, and MCP tools, and inherit full rename/move immunity.
3. **Interactive `[[` Autocomplete (`app-docs`):**
   - In Display inline editing (including `Ctrl+L` on selected text) and Raw `.nom` edit mode, typing an unresolved `[[<query>` appends a one-click (and keyboard `Enter`/`Tab`) `Create "<title>"` action after matching existing entities (pre-selected at index `0` when zero existing entities match).
   - Bare `[[Title` always targets the vault root (`<Title>.nom`). Explicit `[[folder/Title` targets `<folder>/<Title>.nom`, `[[/Title` targets `<Title>.nom`, and an optional trailing `.nom` suffix is stripped.
   - Cross-platform segment validation (`validateVaultFolderName`, `validateEntityFilenameTitle`, total path `<= 1024` UTF-8 bytes), exact existing Base62 ID suppression, case-insensitive path collision suppression against existing entities and vault files, read-only input guards, async double-submit locking, and stale-input guards apply unconditionally.
   - Triggering stub creation invokes `CoreApi::create_entity` with a minimal scaffolded `document`, applies the incremental catalog delta without navigating away or closing the active inline editor, and inserts `[[<new_entity_id>]]` at the caret.
4. **Canonical Two-Pass Importer Contract:** Future Markdown, Obsidian, or external vault importers encountering unresolved wikilinks (`[[Target]]`, `[[folder/Target]]`, `[[Target|Alias]]`) MUST resolve them deterministically in two passes:
   - **Pass 1 (Stub Materialization):** Normalize and deduplicate unresolved target paths (defaulting bare titles to vault root unless configured otherwise), validate cross-platform `.nom` paths, and create minimal valid `document` stub entities (`doc_spec 0.1.0`, zero blocks) via `CoreApi::create_entity` so every target receives a vault-unique Base62 `<entity_id>`.
   - **Pass 2 (Canonical Link Emission):** Emit canonical `[[<entity_id>]]` (or `[[<entity_id>|<alias>]]` when an explicit display label was present) into every referencing `.nom` file. Importers MUST NOT emit unresolved title syntax into `.nom` files.
5. **Deleted and Broken Targets:** Existing links pointing to deleted or absent Base62 IDs (`[[<deleted_id>]]`) remain non-destructive `.nom-link-broken` chips displaying `<entity_id> (missing)` (or custom label) and reporting an unresolved-target notice on click. Authoring tools MUST NOT synthesize or reuse deleted Base62 IDs automatically.
6. **One-Click Stub-to-Template Hydration (`app-docs`, `STRAT-DOC-008`):**
   - Opening any empty non-template `.nom` stub (`block_count == 0`, not in Raw view, no active OCC conflict) when at least one compatible template exists displays an inline `.stub-template-bar` in both Display and Edit modes with up to `6` compatible quick-pick template chips (showing `default_folder/` hints when declared) plus `"Apply template..."` (also available in the Display-mode workspace context menu).
   - Clicking a prompt-free chip applies the template in one click (cloning blocks with fresh disjoint Base62 IDs, expanding placeholders while skipping entire `code` blocks, merging tags, and setting `template` provenance); clicking a prompt-bearing chip opens the `"Apply template..."` dialog pre-selected to that template with `"Move to <folder>/"` and `"Expand placeholders"` options.
   - When the chosen template defines a non-empty `default_folder` different from the stub's current folder and free of destination path collisions (checked case-insensitively across entities and vault files within the `1024`-byte path bound), `app-docs` moves the stub to `<default_folder>/<filename>.nom` via `CoreApi::move_entity`, expanding `{{folder}}` against the destination folder, preserving the stub's Base62 ID and all incoming backlinks, switching to Edit mode, and focusing the first editable block. On collision or move failure, blocks still persist safely in place without overwriting the colliding file.

## 3. Consequences

### Positive
- Zero changes to `NOM Base 1.0.0`, `NOM Sync 1.0.0`, `stratomicon-core`, `SQLite` index schema, `stratomicon-protocol`, or `stratomicon-server` (HTTP and MCP).
- Instant backlink graph participation and move/rename immunity from the moment a forward link is created.
- Zero vault-wide link-rewriting migrations and zero planned-link sync split-brain across offline WebDAV devices.
- Single, predictable rule for `app-docs`, external plugins, future importers, and AI/MCP clients.

### Trade-offs
- Forward-linking creates a small empty `.nom` stub file on disk immediately rather than deferring file creation until the target is opened. Users can identify unpopulated stubs naturally by `block_count == 0` and delete or move them freely without breaking the `.nom` format.
