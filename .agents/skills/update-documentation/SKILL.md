---
name: update-documentation
description: Maintains AGENTS.md, docs/ (architecture, specs, guides, decisions, visual SVGs under docs/assets/), spec versioning, and root README.md/CHANGELOG.md (if present). Activate when authoring, editing, or updating specs/docs, or changing crates, .nom, sync, plugins, config, logs, events, UI, or transport.
---

# Updating Documentation

## 1. Orientation & SSOT Map
- **Orient first:** Run `python3 -B scripts/agent-orient.py --changed --brief` (or `--slice svg`, `--paths <files>`) and `scripts/impact-scope.py --changed --format json` to detect `triggered_svgs` (`docs/codebase-map.md` Sec 1.1) and impacted docs.
- **Directory rule:** All descriptive docs live under `docs/`; only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` stay outside `docs/`.

| Location | Authoritative Scope |
| :--- | :--- |
| `AGENTS.md` | Engineering/TDD/security/logging/testing rules and high-level boundaries (`< 24 KB`; zero file inventories or duplicated spec prose). |
| `docs/spec-governance.md` | Three-tier stability policy and complete `docs/` classification matrix; sync on doc adds, removals, or reclassifications. |
| `docs/architecture.md` | Vision, crate/storage/transport architecture, and open boundaries (`AGENTS.md` Sec 7). |
| `docs/codebase-map.md` | Single-read (`< 40 KB`) module index, Quick-Reference tables, Sec 1.1 SVG triggers, Sec 1.2 Version Matrix (no manual TOCs or prose walls). |
| `docs/specs/*.md`, `docs/contracts/` | Category 1/2 normative specs, Category 3 living specs, and `api-contract.json` / `plugin-api-contract.json` -> generated overviews. |
| `docs/guides/*.md`, `docs/decisions/*.md`, `docs/assets/*.svg` | Guides, plugin/UI-kit/API references, ADRs, and visual architecture SVGs. |
| `README.md`, `CHANGELOG.md`, `stratomicon.code-workspace` | Root entry (`< 130`L), user changelog ([changelog-updater](../changelog-updater/SKILL.md)), and workspace config. |

## 2. Three-Tier Governance & Spec Versioning (`P-SPEC-VERSION`)
- **Category 1 (Public Standards):** `nom-base-spec.md`, `nom-sync-spec.md` require explicit user confirmation and migration review.
- **Category 2 (Extension Contracts):** `strat-{ruleset,document,config,plugin,server-mcp,ui-kit}-spec.md` require contract tests and migration notes.
- **Category 3 (Internal Architecture):** `strat-{core-state-events,logging,ui-framework,ui-design}-spec.md`, `architecture.md`, `codebase-map.md`, `spec-governance.md`, `guides/*`, `decisions/*` update directly with refactors (no `/verify-spec` required).
- **Stable spec files:** Every spec lives at `docs/specs/<nom|strat>-<topic>-spec.md` (`**Version:** X.Y.Z >= 0.10.0`, non-draft title/status, zero `-draft`). Commit-time bumps follow [commit/SKILL.md](../commit/SKILL.md) Step 2.
- **Matrix parity:** Sync `docs/codebase-map.md` Sec 1.2 and `docs/spec-governance.md` Sec 4 whenever a spec is added or removed.

## 3. Authoring, Sync & Verification
- **SSOT & readability:** Update only the authoritative doc; cross-link instead of duplicating prose walls. Use top Quick-Reference tables instead of manual TOCs and keep bullets concise.
- **Caps & boundaries:** Verify `wc -c AGENTS.md` (`< 24 KB`), `wc -l README.md` (`< 130`), `wc -c docs/codebase-map.md` (`< 40 KB`); preserve `AGENTS.md` Sec 7 open boundaries unless confirmed.
- **Spec loop:** Run `/verify-spec <spec>` ([spec-verification-loop](../spec-verification-loop/SKILL.md)) on normative Category 1/2 edits.
- **Rename sweep:** After renames/retirements, grep `AGENTS.md`, `README.md`, `docs/`, `.agents/`, `scripts/`, `crates/`, `frontend/`, `plugins/`, and `tests/`, and verify zero broken relative `.md` links.
- **Executable spec fixtures:** Before pruning or renaming headings or fenced blocks in `docs/specs/*.md`, grep `crates/` and `tests/` for that spec filename so spec-driven tests (e.g., `api_plugins.rs` parsing `strat-plugin-spec.md` Appendix B.4) stay intact.
- **Formatting (`P-LANG-RULES`):** Use `##`/`###`/`####`, zero `---` outside YAML frontmatter, avoid em-dashes, `:---` tables with `\|`, GitHub alerts, backticks for code/paths/flags, and generic placeholders (`https://cloud.example.com`, `example-user`, `vault`).
- **Automated gate:** Run `python3 -B scripts/check-rules.py --scope docs` (`--explain <CODE>` / `--json` on failures) plus `scripts/sync-{api-overview,plugin-api}.py --check` when contracts changed.

## 4. Visual Architecture Diagrams (`docs/assets/*.svg`)
- **Trigger check:** Consult `agent-orient.py --slice svg` / `impact-scope.py` `triggered_svgs` and update every affected SVG in the same change set.
- **Style & a11y:** Keep `viewBox="0 0 1200 <H>"`, dark `STRAT-UI` palette (`#0d1117`, `#161b22`/`#12171f`, `#5e9ff8`, `#46be8a`, `#e3aa4f`, `#b589ff`, `#e46868`, `#e8edf4`/`#93a1b5`), native fonts, `role="img"`, `aria-labelledby="title desc"`, `<title>`, and `<desc>`.
- **Security & registration:** Forbid `<script>`, `<foreignObject>`, inline `on*`, `javascript:`, and remote URLs (outside SVG XML namespace). Register added/removed SVGs in `codebase-map.md`, `spec-governance.md`, and at least one active doc.
