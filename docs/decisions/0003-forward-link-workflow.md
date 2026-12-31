# ADR-0003: Forward-Link Workflow and Canonical Stub-Entity Pattern

**Status:** Accepted
**Date:** 2026-12-27
**Category:** Internal Architecture (Flexible) ([Specification Governance](../spec-governance.md))
**Related Specifications:** [NOM Base 1.0.0](../specs/nom-base-spec.md), [NOM Sync 1.0.0](../specs/nom-sync-spec.md), [STRAT-DOC](../specs/strat-document-spec.md)

## 1. Context

Forward-linking references notes that do not yet exist. Unlike filename-addressed Markdown tools (`[[Future Topic]]`), Stratomicon stores path-independent 10-char Base62 addresses (`[[<entity_id>[:<block_id>]*[|<label>]]]`, `NOM-ADDR-001`, `STRAT-DOC-007`) so moves/renames never break links.

Two options were evaluated for unresolved targets:
1. **Option A (Planned-link syntax):** Store unresolved syntax (e.g. `[[?Future Topic]]`) inline until materialized.
2. **Option B (Canonical stub-entity creation):** One-click stub creation in `[[` autocomplete and deterministic two-pass stub creation in importers, emitting ordinary `[[<entity_id>]]` immediately.

Option A carries high architectural costs:
- Breaks `NOM-ADDR-001` / `STRAT-DOC-007` (every stored interlink must be an immutable Base62 address).
- Requires vault-wide rewrites on materialization, causing `NOM Sync 1.0.0` conflicts and offline split-brain IDs.
- Re-introduces cross-platform case-sensitivity and duplicate-title ambiguities.
- Forces parallel unresolved-link pipelines across `stratomicon-core`, `SQLite` `links`, `stratomicon-protocol`, and `stratomicon-server` (HTTP/MCP).

## 2. Decision

Stratomicon adopts **Option B (Canonical Stub-Entity Creation)** across editors, importers, and MCP clients:

### 2.1 Canonical Syntax & Stub Representation
- **Single Link Syntax:** Stored `.nom` text MUST keep canonical `NOM-ADDR-001` Base62 addresses (`[[<entity_id>[:<block_id>]*[|<label>]]]`) with zero unresolved title syntax.
- **Stub Entity:** An ordinary minimal Layer-1/Layer-2 valid `document` (`doc_spec 0.1.0`, `blockCount == 0`, zero special `stub` marker), immediately participating in queries (`block_count == 0`), backlinks, Search, Quick Switcher, MCP tools, and move/rename immunity.

### 2.2 Interactive `[[` Autocomplete (`app-docs`)
- In Display editing (including `Ctrl+L`) and Raw `.nom` mode, unresolved `[[<query>` appends a one-click (`Enter`/`Tab`) `Create "<title>"` action (pre-selected at index `0` when zero entities match).
- Path resolution: `[[Title` and `[[/Title` target `<Title>.nom`; `[[folder/Title` targets `<folder>/<Title>.nom`; optional trailing `.nom` is stripped.
- Guards: cross-platform segment validation (`<= 1024` UTF-8 bytes), existing Base62 ID and case-insensitive collision suppression across entities/files, read-only guards, async submit lock, and stale-input checks.
- Calls `CoreApi::create_entity`, applies the catalog delta in place without closing the inline editor, and inserts `[[<new_entity_id>]]`.

### 2.3 Two-Pass Importer Contract & Broken Links
- **Pass 1:** Importers normalize/deduplicate unresolved targets (bare titles default to vault root), validate `.nom` paths, and create minimal `document` stubs via `CoreApi::create_entity` for unique Base62 IDs.
- **Pass 2:** Emit `[[<entity_id>]]` (or `[[<entity_id>|<alias>]]`) into referencing `.nom` files; NEVER emit unresolved title syntax.
- **Deleted Targets:** Missing IDs stay non-destructive `.nom-link-broken` chips (`<entity_id> (missing)`) with click notice; tools MUST NOT synthesize or reuse deleted Base62 IDs.

### 2.4 One-Click Stub-to-Template Hydration (`app-docs`, `STRAT-DOC-008`)
- Empty non-template stubs (`block_count == 0`, non-Raw, no OCC conflict) show an inline `.stub-template-bar` (Display/Edit) with up to `6` quick-pick template chips (with `default_folder/` hints) plus `"Apply template..."`.
- Prompt-free chips apply in one click (fresh disjoint Base62 IDs, placeholder expansion skipping `code` blocks, tag merge, `template` provenance); prompt-bearing chips open `"Apply template..."` with `"Move to <folder>/"` and `"Expand placeholders"`.
- If a different, collision-free `default_folder` fits within `1024` bytes, `app-docs` moves the stub via `CoreApi::move_entity`, expands `{{folder}}` for the destination, preserves the Base62 ID/backlinks, switches to Edit mode, and focuses the first editable block; on collision/failure, blocks save safely in place.

## 3. Consequences

### Positive
- Zero changes to `NOM Base 1.0.0`, `NOM Sync 1.0.0`, `stratomicon-core`, `SQLite` schema, `stratomicon-protocol`, or `stratomicon-server`.
- Immediate backlink graph participation and move/rename immunity on creation.
- Zero vault-wide link-rewriting migrations or offline WebDAV split-brain conflicts.
- One uniform rule across `app-docs`, external plugins, importers, and MCP clients.

### Trade-offs
- Forward-linking creates a small empty `.nom` stub immediately; unpopulated stubs remain easy to filter (`block_count == 0`), move, or delete.
