---
name: nom-spec-workflow
description: Spec-Driven TDD for NOM Base, STRAT-RULESET, and STRAT-DOCUMENT specs. Activate when editing .nom specs, rulesets, Layer 1 parser/serializer, inline links, IDs, templates, or the SQLite index.
---

# `.nom` Spec-Driven Workflow

## 1. Boundaries & Spec Discipline
- **Spec Versioning (`P-SPEC-VERSION`):** Follow `docs/spec-governance.md`. Every specification lives at a single stable file `docs/specs/<nom|strat>-<topic>-spec.md` with exact SemVer `**Version:** X.Y.Z` `>= 0.10.0` and zero `-draft` files. Edit specs directly during tasks (never bump `**Version:**` prematurely on `wt/<slug>` branches); existing specs increment by `+1` minor strictly at `/commit` or `/wt-merge` time via `scripts/bump-versions.py` (follow `update-documentation`).
- **Locked Category 1 Base Specs:** `docs/specs/nom-base-spec.md` (`1.0.0`) and `docs/specs/nom-sync-spec.md` (`1.0.0`) are Category 1 Public Standards; confirm explicitly with the user and conduct full backward-compatibility and migration review before editing them.
- **Entity-Blind Core & Optional Core Parity:** Never hardcode concrete entity or block names inside `stratomicon-core` or `stratomicon-protocol`. Concrete schemas live in active plugin `STRAT-RULESET` (`ruleset_spec 0.5.0`) `.nom` files. Only mandatory Core `app-docs` (`required true`) owns unprefixed `namespace core` directives (`document`, `template`, and the 7 core blocks `text`/`heading`/`properties`/`callout`/`code`/`list`/`divider`); every Optional Core (`required false`, e.g., `app-media`, `app-table`) and External block/entity plugin MUST use `namespace <plugin_id>` and `<plugin_id>::<noun>` directives compiled under `(RulesetOrigin::External, plugin_id)`, and degrade to non-editable Display fallback cards when disabled while staying lossless in Raw `.nom` mode.
- **Open Boundary Gate (`AGENTS.md` Sec 7):** Inline formatting beyond (`bold`, `italic`, `strikethrough`, `highlight`, `code`, `links`) and domain schemas beyond `STRAT-DOC` require user confirmation recorded in `docs/` before coding.
- **Spec Clarity:** Keep specs concise, deterministic, and focused on format semantics (encoding, tokens, IDs, blocks, inline, templates, bounds, errors, SQLite parity); omit internal Rust paths and `AGENTS.md` rule IDs.

## 2. Codebase Map
- **Rust (`rust-standards`):** Enforce `.agents/skills/rust-standards/SKILL.md`; check every `MAX_*` before `(N+1)` (`P-BOUND-ALLOC`).
  - `crates/stratomicon-library/src/{nom_base/,nom_id.rs,identifier.rs,semver.rs,time/,base64.rs,sha256.rs}` (Layer 1 parser/serializer, Base62 IDs, SemVer 2.0.0, canonical `NOM-ADDR-001` addresses)
  - `crates/stratomicon-ruleset/src/` (pure `STRAT-RULESET 0.5.0` compiler/validator/introspector)
  - `crates/stratomicon-core/src/{nom/,error.rs}` (entity-blind Layer 1 domain contracts, `NOM-ADDR-001` inline link parser, `NOM Sync 1.0.0` writer)
  - `crates/stratomicon-core/src/{storage/vault/,storage/index/,api/}` (entity-blind vault I/O, `rayon` rule-blind `SQLite` v8 `FTS5` + XMP tag index with `INDEX_SCHEMA_VERSION = 8`, `vault_file_metadata`/`vault_file_tags` XMP tables, and `relative_path_lower` covering index `idx_entities_relative_path_lower`; rebuilding `.stratomicon/index.sqlite3` from `.nom` reproduces identical state)
- **Frontend (`javascript-standards`):** Enforce `.agents/skills/javascript-standards/SKILL.md` in `frontend/plugin-host/nom_views.js` and `plugins/core/app-docs/ui/`; separate stored `.nom` syntax from rendered display text.

## 3. TDD Steps (`P-TDD-FIRST`)
1. **Inspect:** Read relevant ranges of `docs/specs/nom-base-spec.md`, `docs/specs/nom-sync-spec.md`, `docs/specs/strat-ruleset-spec.md`, `docs/specs/strat-document-spec.md`, and `docs/architecture.md`.
2. **Red:** Add/update tests (`crates/stratomicon-core/`, `crates/stratomicon-library/`, plus `tests/frontend/` if UI) for round-trips, path-independent ID survival across moves/renames, SQLite rebuild parity, and `M-*` negative/bound cases; confirm failure via `cargo test -p stratomicon-core` (and `node --test`).
3. **Green & Refactor:** Minimal fix per `AGENTS.md`/`rust-standards`; update `NOM`/`INDEX` diagnostic logs.
4. **Sync & Verify:** Update affected `docs/specs/*.md`, `docs/architecture.md`, and `AGENTS.md` (`update-documentation`); run `/verify-spec <spec-path>` on normative edits; when bundled `plugins/core/*/rulesets/*.nom`, `plugin.nom`, `assets/starter/*.nom`, or `views/*.nom` changed, ensure `stratomicon-plugin`, `stratomicon-core`, and `stratomicon-server` (`mcp_efficiency_and_hardening::`) pass (auto-included by `scripts/verify.sh --changed`); run full `scripts/verify.sh` at completion.
