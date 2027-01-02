---
name: nom-spec-workflow
description: Spec-Driven TDD for NOM Base, STRAT-RULESET, and STRAT-DOCUMENT specs. Activate when editing .nom specs, rulesets, Layer 1 parser/serializer, inline links, IDs, templates, or the SQLite index.
---

# `.nom` Spec-Driven Workflow

## 1. Orientation & Boundaries
- **Orient first:** Run `python3 -B scripts/agent-orient.py --slice nom-block` (plus `--paths <files> --brief`, `--symbols`, `--tests`) to locate specs, rulesets, index modules, tests, and SVG triggers.
- **Spec versioning (`P-SPEC-VERSION`):** Keep single stable `docs/specs/<nom|strat>-<topic>-spec.md` (`**Version:** X.Y.Z >= 0.10.0`, zero `-draft`). Edit directly without premature bumps; commit-time bumps follow [commit/SKILL.md](../commit/SKILL.md) Step 2.
- **Category 1 lock:** `nom-base-spec.md` (`1.0.0`) and `nom-sync-spec.md` (`1.0.0`) require explicit user confirmation and migration review before modification.
- **Entity-blind core:** Never hardcode entity/block names in `stratomicon-core` or `stratomicon-protocol`; schemas live in plugin `STRAT-RULESET` (`ruleset_spec 0.5.0`) `.nom` files.
- **Optional Core parity:** Only mandatory Core `app-docs` (`required true`) owns unprefixed `namespace core` (`document`, `template`, and the 7 core blocks `text`/`heading`/`properties`/`callout`/`code`/`list`/`divider`).
- **Prefixed blocks:** Optional Core (`required false`, e.g. `app-media`, `app-table`) and External plugins MUST use `namespace <plugin_id>` / `<plugin_id>::<noun>` (`RulesetOrigin::External`), staying read-only in Display and lossless in Raw `.nom` when disabled.
- **Open boundary & spec clarity:** Confirm in `docs/` before adding inline formats beyond (`bold`, `italic`, `strikethrough`, `highlight`, `code`, `links`) or schemas beyond `STRAT-DOC` (`AGENTS.md` Sec 7). Keep specs focused on format semantics (omit internal Rust paths and rule IDs).

## 2. Codebase Map
- **`stratomicon-library` (`crates/stratomicon-library/src/`):** `nom_base/`, `nom_id.rs`, `identifier.rs`, `semver.rs`, `time/`, `base64.rs`, `sha256.rs` (Layer 1 parser/serializer, Base62 IDs, `NOM-ADDR-001`).
- **`stratomicon-ruleset` (`crates/stratomicon-ruleset/src/`):** Pure `STRAT-RULESET 0.5.0` compiler, validator, and introspector.
- **`stratomicon-core` (`crates/stratomicon-core/src/`):** `nom/`, `error.rs`, `storage/vault/`, `storage/index/` (`schema.rs` owns `INDEX_SCHEMA_VERSION`, `FTS5`, XMP tables, `idx_entities_relative_path_lower`). Rebuilding `.stratomicon/index.sqlite3` from `.nom` reproduces identical state.
- **Frontend:** `frontend/plugin-host/nom_views.js` and `plugins/core/app-docs/ui/` MUST separate stored `.nom` syntax from rendered display text.

## 3. TDD Steps (`P-TDD-FIRST`)
1. **Inspect:** Range-read `docs/specs/{nom-base,nom-sync,strat-ruleset,strat-document}-spec.md` and `docs/architecture.md`.
2. **Red:** Add tests (`stratomicon-library`, `stratomicon-core`, `tests/frontend/` if UI) for round-trips, ID survival across moves/renames, SQLite rebuild parity, and `M-*` bounds (`MAX_*` before `(N+1)`). Confirm failure.
3. **Green & Refactor:** Implement per [rust-standards](../rust-standards/SKILL.md) / [javascript-standards](../javascript-standards/SKILL.md) and update `NOM`/`INDEX` logs ([core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md)).
4. **Sync & Verify:** Sync docs (`update-documentation`); run `/verify-spec <spec>` on normative Category 1/2 edits; run `scripts/verify.sh --changed --mode merge --memory-cap 14G` (auto-covers `plugin`/`core`/`server` `mcp_efficiency_and_hardening` on bundled `.nom` edits).
