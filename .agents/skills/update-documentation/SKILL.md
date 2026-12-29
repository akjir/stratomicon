---
name: update-documentation
description: Maintains AGENTS.md, docs/ (architecture, specs, guides, decisions, visual SVGs under docs/assets/), spec versioning, and root README.md/CHANGELOG.md (if present). Activate when authoring, editing, or updating specs/docs, or changing crates, .nom, sync, plugins, config, logs, events, UI, or transport.
---

# Updating Documentation

## 1. SSOT Map
Consult `docs/spec-governance.md` for the authoritative classification of every file under `docs/`, and `docs/codebase-map.md` for the module index, Section 1.1 SVG Ownership & Change-Trigger Matrix, and Section 1.2 Crates, Plugins, and Specs Version Matrix.

| Location | Authoritative Scope |
| :--- | :--- |
| `AGENTS.md` | Engineering/TDD/layout/security/logging/testing (`P-*`, `M-*`) rules and high-level crate/plugin boundaries (`< 24,000` bytes; no file inventories or duplicated spec prose). |
| `docs/spec-governance.md` | Central three-tier stability policy and complete document classification matrix; sync when adding, removing, or reclassifying any file under `docs/`. |
| `docs/architecture.md` & `docs/codebase-map.md` | Vision, crate/storage/transport architecture, open boundaries (`architecture.md`), module index, vertical-slice checklists, SVG trigger matrix, and crates/plugins/specs version matrix (`codebase-map.md`; mirror current manifests and specs and sync bumped versions strictly during `/commit`, `/wt-merge`, or `/release`). |
| `docs/specs/*.md` & `docs/contracts/` | Category 1/2 normative specs (`nom-base`, `nom-sync`, `strat-ruleset`, `strat-plugin`, `strat-document`, `strat-config`, `strat-ui-kit`, `strat-server-mcp`), Category 3 living specs (`strat-core-state-events`, `strat-logging`, `strat-ui-framework`, `strat-ui-design`), and machine-readable `api-contract.json` -> `api-overview.md` (`scripts/sync-api-overview.py`). |
| `docs/guides/*.md`, `docs/decisions/*.md`, `docs/assets/*.svg` | Non-expert visual guides, plugin/UI-kit/API references (`shell-and-plugin-api-reference.md`), ADRs, and living visual architecture SVG diagrams. |
| Root `README.md`, `CHANGELOG.md`, `stratomicon.code-workspace` | Root entry point (`< 130`L), user-facing release history (`changelog-updater`), and VS Code settings/tasks/exclusions (enforced by `scripts/check-rules.py`). |

## 2. Three-Tier Governance & Spec Versioning (`P-SPEC-VERSION`)
See `docs/spec-governance.md` for the authoritative category table of all `docs/` files:
- **Category 1 (Public Standards)** (`NOM Base`, `NOM Sync`) require explicit user confirmation and full backward-compatibility and migration review before modification.
- **Category 2 (Extension Contracts)** (`STRAT-RULESET`, `STRAT-DOC`, `STRAT-CONFIG`, `STRAT-PLUGIN`, `STRAT-SERVER-MCP`, `STRAT-UI-KIT`) require updated contract tests and explicit migration notes when changed.
- **Category 3 (Internal Architecture)** (`strat-core-state-events`, `strat-logging`, `strat-ui-framework`, `strat-ui-design`, `docs/architecture.md`, `docs/codebase-map.md`, `docs/spec-governance.md`, `docs/guides/*`, `docs/decisions/*`) are flexible living documentation updated directly alongside code refactors without `/verify-spec`.

Rules for all specifications under `docs/specs/`:
1. **Single stable file, zero `-draft` files:** Every file in `docs/specs/` MUST match `docs/specs/<nom|strat>-<topic>-spec.md` with zero version suffixes and zero `-draft` files.
2. **Minimum version `0.10.0` and non-draft headers:** Every spec MUST declare an exact SemVer `**Version:** X.Y.Z` header `>= 0.10.0` (new specs start at `0.10.0`), a non-draft title, and a non-draft `**Status:**` header.
3. **Direct edits and commit-time minor increment:** Edit existing specs directly in place during tasks without bumping their version prematurely on `wt/<slug>` branches. At `/commit` or `/wt-merge` time, `scripts/bump-versions.py` increments every modified existing spec by `+1` minor (`X.Y.0` -> `X.(Y+1).0`) and synchronizes `docs/codebase-map.md` Section 1.2 (identical to crates and plugins).
4. **Matrix sync for new or removed specs:** Whenever a spec file is added or removed, update both `docs/codebase-map.md` Section 1.2 and `docs/spec-governance.md` Section 4 (enforced by `scripts/check-rules.py`).

## 3. Sync & Formatting
1. Place all descriptive documentation under `docs/` (`architecture.md`, `codebase-map.md`, `spec-governance.md`, `specs/*.md`, `guides/*.md`, `decisions/*.md` on demand); only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` when present stay outside `docs/`. Update only the authoritative doc per contract; cross-link siblings instead of duplicating prose, and keep `docs/spec-governance.md` synchronized whenever documents under `docs/` are added, removed, or reclassified.
2. Check `wc -c AGENTS.md` (< `24,000` bytes); preserve `AGENTS.md` Sec 7 open boundaries unless user confirms.
3. Run `/verify-spec <spec-filepath>` (`spec-verification-loop`) on normative Category 1/2 edits under `docs/specs/` when verifying specification consistency.
4. **Post-Rename and Migration Sweep:** After renaming, merging, or retiring any spec, doc, or rule ID, run a repo-wide grep across `AGENTS.md`, `README.md`, `docs/` (including `docs/codebase-map.md` Sections 5-6 and `docs/assets/*.svg`), `.agents/`, `scripts/`, `crates/`, `frontend/`, `plugins/`, and `tests/` for the retired names/IDs, and verify zero broken relative `.md` links across `docs/` and `.agents/`.
5. **Formatting (`P-LANG-RULES`):** Follow `AGENTS.md` hygiene (`##`/`###`/`####` headings, no `---` outside frontmatter, avoid `—`, `:---` tables with `\|`, GitHub alerts `> [!NOTE]`/`> [!IMPORTANT]`, backticks for paths/symbols/commands/flags/directives, copy-paste shell blocks, generic placeholders `https://cloud.example.com`/`example-user`/`vault`).

## 4. Visual Architecture Diagrams (`docs/assets/*.svg`) Maintenance
1. **Trigger Check on Every Structural Change:** Before finishing any task that edits crates, `.nom` format/rulesets, `MutationCoordinator`, `SQLite` index, `config.nom`, WebDAV sync, plugin runtime/sandbox, Tile App Shell, `WindowShell`, or `frontend/stratomicon-ui/`, consult the **Ownership & Change-Trigger Matrix** in `docs/codebase-map.md` (Section 1.1) and update every affected `docs/assets/*.svg` in the same change set.
2. **Cohesive Style & Accessibility:** Keep `viewBox="0 0 1200 <H>"`, matching dark `STRAT-UI` canvas (`#0d1117` outer canvas, `#161b22`/`#12171f` cards, `#5e9ff8` blue, `#46be8a` green, `#e3aa4f` amber, `#b589ff` purple, `#e46868` danger, `#e8edf4`/`#93a1b5` inks), native font stacks, `role="img"`, `aria-labelledby="title desc"`, and non-empty `<title id="title">` + `<desc id="desc">`.
3. **Security & Automated Enforcement:** Never include `<script>`, `<foreignObject>`, inline `on*` event attributes, `javascript:`, or remote `http://`/`https://` URLs (outside the standard SVG XML namespace). Register every added or removed diagram in `docs/codebase-map.md`, `docs/spec-governance.md`, and at least one active doc under `docs/`; run `python3 scripts/check-rules.py` (or `scripts/verify.sh`) to verify XML syntax, non-orphan embedding, trigger-path existence, and matrix parity.
