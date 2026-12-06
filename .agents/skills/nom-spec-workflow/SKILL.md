---
name: nom-spec-workflow
description: Spec-Driven TDD for NOM Base, STRAT-RULESET, and STRAT-DOCUMENT specs. Activate when editing .nom specs, rulesets, Layer 1 parser/serializer, inline links, IDs, templates, or the SQLite index.
---

# `.nom` Spec-Driven Workflow

## 1. Boundaries & Spec Discipline
- **Locked Base Specs:** `docs/specs/nom-base-spec-1.0.0.md` and `docs/specs/nom-sync-spec-1.0.0.md` are locked `1.0.0` baselines; confirm explicitly before any normative change.
- **Entity-Blind Core:** Never hardcode concrete entity or block names inside `stratomicon-core` or `stratomicon-protocol`. Concrete schemas live in active plugin `STRAT-RULESET 0.5.0` `.nom` files (such as `plugins/core/app-base/rulesets/document.nom` governed by `docs/specs/strat-document-spec-0.1.0.md`).
- **Open Boundary Gate (`AGENTS.md` Sec 7):** Inline formatting beyond (`bold`, `italic`, `code`, `links`) and domain schemas beyond `STRAT-DOCUMENT 0.1.0` require user confirmation recorded in `docs/` before coding.
- **Spec Clarity:** Keep specs concise, deterministic, and focused on format semantics (encoding, tokens, IDs, blocks, inline, templates, bounds, errors, SQLite parity); omit internal Rust paths and `AGENTS.md` rule IDs.

## 2. Codebase Map
- **Rust (`rust-standards`):** Enforce `.agents/skills/rust-standards/SKILL.md`; check every `MAX_*` before `(N+1)` (`P-BOUND-ALLOC`).
  - `crates/stratomicon-library/src/{nom_base,nom_id,identifier,time,base64,sha256}.rs` (Layer 1 parser/serializer, Base62 IDs, canonical `NOM-ADDR-001` addresses)
  - `crates/stratomicon-core/src/{ruleset/,inline,model,error}.rs` (active-plugin `STRAT-RULESET 0.5.0` compiler/validator/introspector, link extractor)
  - `crates/stratomicon-core/src/{vault/,index/,api/}.rs` (entity-blind vault I/O, `rayon` rule-blind `SQLite` v3 index; rebuilding `.stratomicon/index.sqlite3` from `.nom` reproduces identical state)
- **Frontend (`javascript-standards`):** Enforce `.agents/skills/javascript-standards/SKILL.md` in `frontend/nom_plugin_views.js` and `plugins/core/app-base/ui/`; separate stored `.nom` syntax from rendered display text.

## 3. TDD Steps (`P-TDD-FIRST`)
1. **Inspect:** Read relevant ranges of `docs/specs/nom-base-spec-1.0.0.md`, `docs/specs/strat-ruleset-spec-0.5.0.md`, `docs/specs/strat-document-spec-0.1.0.md`, and `docs/architecture.md`.
2. **Red:** Add/update tests (`crates/stratomicon-core/`, `crates/stratomicon-library/`, plus `tests/frontend/` if UI) for round-trips, path-independent ID survival across moves/renames, SQLite rebuild parity, and `M-*` negative/bound cases; confirm failure via `cargo test -p stratomicon-core` (and `node --test`).
3. **Green & Refactor:** Minimal fix per `AGENTS.md`/`rust-standards`; update `NOM`/`INDEX` diagnostic logs.
4. **Sync & Verify:** Update affected specs, `docs/architecture.md`, `AGENTS.md` (`update-documentation`); run `/verify-spec <spec-path>` on normative edits; run `scripts/verify.sh`.
