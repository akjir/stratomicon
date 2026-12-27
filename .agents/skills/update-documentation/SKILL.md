---
name: update-documentation
description: Maintains AGENTS.md, docs/ (architecture, specs, guides, decisions, visual SVGs under docs/assets/), spec draft/final lifecycle, and root README.md/CHANGELOG.md (if present). Activate when authoring, editing, or finalizing specs/docs, or changing crates, .nom, sync, plugins, config, logs, events, UI, or transport.
---

# Updating Documentation

## 1. SSOT Map
Consult `docs/spec-governance.md` for the authoritative classification of every file under `docs/`, and `docs/codebase-map.md` for the module index, Section 1.1 SVG Ownership & Change-Trigger Matrix, and Section 1.2 Crates and Plugins Version Matrix.

| Location | Authoritative Scope |
| :--- | :--- |
| `AGENTS.md` | Engineering/TDD/layout/security/logging/testing (`P-*`, `M-*`) rules and high-level crate/plugin boundaries (`< 24,000` bytes; no file inventories or duplicated spec prose). |
| `docs/spec-governance.md` | Central three-tier stability policy and complete document classification matrix; sync when adding, removing, or reclassifying any file under `docs/`. |
| `docs/architecture.md` & `docs/codebase-map.md` | Vision, crate/storage/transport architecture, open boundaries (`architecture.md`), module index, vertical-slice checklists, SVG trigger matrix, and crates/plugins version matrix (`codebase-map.md`; mirror current manifests and sync bumped crate/plugin versions strictly during `/commit` or `/release`). |
| `docs/specs/*.md` & `docs/contracts/` | Category 1/2 normative specs (`nom-base`, `nom-sync`, `strat-ruleset`, `strat-plugin`, `strat-document`, `strat-config`, `strat-ui-kit`, `strat-server-mcp`), Category 3 living specs (`strat-core-state-events`, `strat-logging`, `strat-ui-framework`, `strat-ui-design`), and machine-readable `api-contract.json` -> `api-overview.md` (`scripts/sync-api-overview.py`). |
| `docs/guides/*.md`, `docs/decisions/*.md`, `docs/assets/*.svg` | Non-expert visual guides, plugin/UI-kit/API references (`shell-and-plugin-api-reference.md`), ADRs, and living visual architecture SVG diagrams. |
| Root `README.md`, `CHANGELOG.md`, `stratomicon.code-workspace` | Root entry point (`< 130`L), user-facing release history (`changelog-updater`), and VS Code settings/tasks/exclusions (enforced by `scripts/check-rules.py`). |

## 2. Three-Tier Governance & Spec Lifecycle (`P-SPEC-DRAFT`)
See `docs/spec-governance.md` for the authoritative category table of all `docs/` files:
- **Category 1 (Public Standards)** (`NOM Base`, `NOM Sync`) and **Category 2 (Extension Contracts)** (`STRAT-RULESET`, `STRAT-DOC`, `STRAT-CONFIG`, `STRAT-PLUGIN`, `STRAT-SERVER-MCP`, `STRAT-UI-KIT`) MUST follow the strict draft lifecycle below.
- **Category 3 (Internal Architecture)** (`strat-core-state-events`, `strat-logging`, `strat-ui-framework`, `strat-ui-design`, `docs/architecture.md`, `docs/codebase-map.md`, `docs/spec-governance.md`, `docs/guides/*`, `docs/decisions/*`) are flexible living documentation and MAY be updated directly alongside code refactors without a formal spec lifecycle or `/verify-spec` pass (while retaining valid `docs/specs/` filename and `Version`/`Status` headers for files stored under `docs/specs/`).

Strict lifecycle for **Category 1** and **Category 2** specs under `docs/specs/`:
1. **Uniform naming and `-draft` creation:** Every file in `docs/specs/` MUST match `docs/specs/<namespace>-<topic>-spec-<X.Y.Z>[-draft].md` (`<namespace>` is `nom` or `strat`, SemVer without leading `v`). Create every new Category 1/2 specification or spec version as `docs/specs/<namespace>-<topic>-spec-<X.Y.Z>-draft.md` (header `**Version:** <X.Y.Z>-draft` and draft `**Status:**`). When revising an existing finalized Category 1/2 spec, copy from the current final into `<namespace>-<topic>-spec-<next-X.Y.Z>-draft.md`. Never create a new Category 1/2 spec version directly as a final file.
2. **Draft-only edits (immutable finals):** Make ALL Category 1/2 specification edits exclusively in `*-draft.md` files. Never edit a finalized Category 1/2 spec (`<namespace>-<topic>-spec-<X.Y.Z>.md`) in place; open a new `-draft` version or edit an existing `-draft` for the target version instead. Category 1 changes require full backward-compatibility and migration review; Category 2 changes require contract test updates and explicit migration notes.
3. **Cardinality:** Each spec family (`<namespace>-<topic>-spec`) allows **at most one** final version and **zero or more** parallel `-draft` versions with distinct `<X.Y.Z>` numbers (for example `1.4.0`, `1.4.1-draft`, and `1.5.0-draft`). Never keep both `<family>-<X.Y.Z>.md` and `<family>-<X.Y.Z>-draft.md` for the same version.
4. **Finalization (explicit user confirmation only):**
   - Run `/verify-spec <draft-filepath>` (`spec-verification-loop`) before finalizing normative Category 1/2 changes.
   - Rename `docs/specs/<family>-<X.Y.Z>-draft.md` to `docs/specs/<family>-<X.Y.Z>.md`, strip `-draft` from `**Version:** <X.Y.Z>` and any `(Working Draft)` title suffix, and update `**Status:**` to final or baseline.
   - Remove the superseded final version (`docs/specs/<family>-<old-X.Y.Z>.md`) so only one final remains (Git history retains older versions). Keep independent parallel `-draft` files intact (for example `1.5.0-draft` remains when `1.4.1-draft` finalizes to `1.4.1`).
   - Update non-spec references (`AGENTS.md`, `docs/spec-governance.md`, `docs/architecture.md`, `docs/codebase-map.md`, `docs/guides/*.md`, `.agents/skills/*`) and affected open `-draft` specs to reference the new final; never edit finalized Category 1/2 sibling specs in place.

## 3. Sync & Formatting
1. Place all descriptive documentation under `docs/` (`architecture.md`, `codebase-map.md`, `spec-governance.md`, `specs/*.md`, `guides/*.md`, `decisions/*.md` on demand); only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` when present stay outside `docs/`. Update only the authoritative doc per contract; cross-link siblings instead of duplicating prose, and keep `docs/spec-governance.md` synchronized whenever documents under `docs/` are added, removed, or reclassified.
2. Check `wc -c AGENTS.md` (< `24,000` bytes); preserve `AGENTS.md` Sec 7 open boundaries unless user confirms.
3. Run `/verify-spec <draft-filepath>` (`spec-verification-loop`) on normative Category 1/2 `docs/specs/*-draft.md` edits and before finalizing a Category 1/2 draft.
4. **Formatting (`P-LANG-RULES`):** Follow `AGENTS.md` hygiene (`##`/`###`/`####` headings, no `---` outside frontmatter, avoid `—`, `:---` tables with `\|`, GitHub alerts `> [!NOTE]`/`> [!IMPORTANT]`, backticks for paths/symbols/commands/flags/directives, copy-paste shell blocks, generic placeholders `https://cloud.example.com`/`example-user`/`vault`).

## 4. Visual Architecture Diagrams (`docs/assets/*.svg`) Maintenance
1. **Trigger Check on Every Structural Change:** Before finishing any task that edits crates, `.nom` format/rulesets, `MutationCoordinator`, `SQLite` index, `config.nom`, WebDAV sync, plugin runtime/sandbox, Tile App Shell, `WindowShell`, or `frontend/stratomicon-ui/`, consult the **Ownership & Change-Trigger Matrix** in `docs/codebase-map.md` (Section 1.1) and update every affected `docs/assets/*.svg` in the same change set.
2. **Cohesive Style & Accessibility:** Keep `viewBox="0 0 1200 <H>"`, matching dark `STRAT-UI` canvas (`#0d1117` outer canvas, `#161b22`/`#12171f` cards, `#5e9ff8` blue, `#46be8a` green, `#e3aa4f` amber, `#b589ff` purple, `#e46868` danger, `#e8edf4`/`#93a1b5` inks), native font stacks, `role="img"`, `aria-labelledby="title desc"`, and non-empty `<title id="title">` + `<desc id="desc">`.
3. **Security & Automated Enforcement:** Never include `<script>`, `<foreignObject>`, inline `on*` event attributes, `javascript:`, or remote `http://`/`https://` URLs (outside the standard SVG XML namespace). Register every added or removed diagram in `docs/codebase-map.md`, `docs/spec-governance.md`, and at least one active doc under `docs/`; run `python3 scripts/check-rules.py` (or `scripts/verify.sh`) to verify XML syntax, non-orphan embedding, trigger-path existence, and matrix parity.
