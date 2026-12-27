---
name: nom-spec-workflow
description: Spec-Driven TDD for NOM Base, STRAT-RULESET, and STRAT-DOCUMENT specs. Activate when editing .nom specs, rulesets, Layer 1 parser/serializer, inline links, IDs, templates, or the SQLite index.
---

# `.nom` Spec-Driven Workflow

## 1. Boundaries & Spec Discipline
- **Draft-Only Spec Versioning (`P-SPEC-DRAFT`):** Follow `docs/spec-governance.md`. Category 1 (`NOM Base`, `NOM Sync`) and Category 2 (`STRAT-RULESET`, `STRAT-DOCUMENT`) finalized specs are immutable. Create every new Category 1/2 spec or spec version as `docs/specs/<namespace>-<topic>-spec-<X.Y.Z>-draft.md` (`nom` or `strat`) and make ALL spec edits exclusively in `-draft` files (at most one final per spec family alongside zero or more distinct drafts, for example `1.4.0`, `1.4.1-draft`, `1.5.0-draft`). Finalize only on explicit confirmation by removing `-draft` and deleting the superseded final version (follow `update-documentation`).
- **Locked Category 1 Base Specs:** `docs/specs/nom-base-spec-1.0.0.md` and `docs/specs/nom-sync-spec-1.0.0.md` are Category 1 Public Standards (`1.0.0` baselines); confirm explicitly and conduct full backward-compatibility and migration review before creating any normative `-draft` revision.
- **Entity-Blind Core & Optional Core Parity:** Never hardcode concrete entity or block names inside `stratomicon-core` or `stratomicon-protocol`. Concrete schemas live in active plugin `STRAT-RULESET 0.5.0` `.nom` files. Only mandatory Core `app-docs` (`required true`) owns unprefixed `namespace core` directives (`document`, `template`, and the 7 core blocks `text`/`heading`/`properties`/`callout`/`code`/`list`/`divider`); every Optional Core (`required false`, e.g., `app-images`, `app-table`) and External block/entity plugin MUST use `namespace <plugin_id>` and `<plugin_id>::<noun>` directives compiled under `(RulesetOrigin::External, plugin_id)`, and degrade to non-editable Display fallback cards when disabled while staying lossless in Raw `.nom` mode.
- **Open Boundary Gate (`AGENTS.md` Sec 7):** Inline formatting beyond (`bold`, `italic`, `strikethrough`, `highlight`, `code`, `links`) and domain schemas beyond `STRAT-DOCUMENT 0.2.0` require user confirmation recorded in `docs/` before coding.
- **Spec Clarity:** Keep specs concise, deterministic, and focused on format semantics (encoding, tokens, IDs, blocks, inline, templates, bounds, errors, SQLite parity); omit internal Rust paths and `AGENTS.md` rule IDs.

## 2. Codebase Map
- **Rust (`rust-standards`):** Enforce `.agents/skills/rust-standards/SKILL.md`; check every `MAX_*` before `(N+1)` (`P-BOUND-ALLOC`).
  - `crates/stratomicon-library/src/{nom_base/,nom_id.rs,identifier.rs,semver.rs,time/,base64.rs,sha256.rs}` (Layer 1 parser/serializer, Base62 IDs, SemVer 2.0.0, canonical `NOM-ADDR-001` addresses)
  - `crates/stratomicon-ruleset/src/` (pure `STRAT-RULESET 0.5.0` compiler/validator/introspector)
  - `crates/stratomicon-core/src/{nom/,error.rs}` (entity-blind Layer 1 domain contracts, `NOM-ADDR-001` inline link parser, `NOM Sync 1.0.0` writer)
  - `crates/stratomicon-core/src/{storage/vault/,storage/index/,api/}` (entity-blind vault I/O, `rayon` rule-blind `SQLite` v6 `FTS5` index; rebuilding `.stratomicon/index.sqlite3` from `.nom` reproduces identical state)
- **Frontend (`javascript-standards`):** Enforce `.agents/skills/javascript-standards/SKILL.md` in `frontend/plugin-host/nom_views.js` and `plugins/core/app-docs/ui/`; separate stored `.nom` syntax from rendered display text.

## 3. TDD Steps (`P-TDD-FIRST`)
1. **Inspect:** Read relevant ranges of `docs/specs/nom-base-spec-1.0.0.md`, `docs/specs/nom-sync-spec-1.0.0.md`, `docs/specs/strat-ruleset-spec-0.5.0.md`, `docs/specs/strat-document-spec-0.2.0.md` (and any active `strat-document-spec-*-draft.md`), and `docs/architecture.md`.
2. **Red:** Add/update tests (`crates/stratomicon-core/`, `crates/stratomicon-library/`, plus `tests/frontend/` if UI) for round-trips, path-independent ID survival across moves/renames, SQLite rebuild parity, and `M-*` negative/bound cases; confirm failure via `cargo test -p stratomicon-core` (and `node --test`).
3. **Green & Refactor:** Minimal fix per `AGENTS.md`/`rust-standards`; update `NOM`/`INDEX` diagnostic logs.
4. **Sync & Verify:** Update affected `*-draft.md` specs (never edit finalized specs in place), `docs/architecture.md`, `AGENTS.md` (`update-documentation`); run `/verify-spec <draft-spec-path>` on normative edits; when bundled `plugins/core/*/rulesets/*.nom`, `plugin.nom`, `assets/starter/*.nom`, or `views/*.nom` changed, ensure `stratomicon-plugin`, `stratomicon-core`, and `stratomicon-server` (`mcp_efficiency_and_hardening::`) pass (auto-included by `scripts/verify.sh --changed`); run full `scripts/verify.sh` at completion.
