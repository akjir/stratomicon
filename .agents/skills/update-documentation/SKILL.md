---
name: update-documentation
description: Maintains AGENTS.md, docs/ (architecture, specs, guides, decisions), spec draft/final lifecycle, and root README.md/CHANGELOG.md (if present). Activate when authoring, editing, or finalizing specs/docs, or changing crates, .nom, plugins, config, logs, events, UI, or transport.
---

# Updating Documentation

## 1. SSOT Map
| Doc | Authoritative Scope |
| :--- | :--- |
| `AGENTS.md` | Engineering/TDD/layout/security/logging/testing (`P-*`, `M-*`) rules + high-level crate/plugin boundaries. Keep well below `24,000` bytes; no file inventories or duplicated spec prose. |
| `docs/architecture.md` | Vision, core principles, platform scope, workspace crate boundaries, storage/transport overview, implementation baselines, open design boundaries. |
| `docs/codebase-map.md` | Docs/crate/module index and vertical-slice checklists; sync when modules, crates, scripts, or harnesses move. |
| `docs/spec-governance.md` | Authoritative three-tier documentation stability classification (Category 1: Public Standards, Category 2: Extension Contracts, Category 3: Internal Architecture) and governance rules; sync when adding, removing, or reclassifying docs under `docs/`. |
| `docs/specs/nom-base-spec-1.0.0.md` | Universal Layer 1 `NOM Base 1.0.0` grammar, four-level AST, Base62 IDs, UTC revisions, `deleted` tombstones, canonical addressing, resource bounds, serialization. |
| `docs/specs/nom-sync-spec-1.0.0.md` | `NOM Sync 1.0.0` revision advancement, tombstone retention/expiry, active tombstone protection, and six-step deterministic reconciliation. |
| `docs/specs/strat-ruleset-spec-0.5.0.md` | Declarative `STRAT-RULESET 0.5.0` Layer 2 meta-schema, 13 primitives, namespace isolation, deterministic compilation, `check_ruleset`, pure validation, Schema Introspection. |
| `docs/specs/strat-plugin-spec-0.3.0.md` (+ `0.4.0-draft`) | `STRAT-PLUGIN` `NOM 1.0.0` `plugin.nom`, `ruleset_file`, `entity_handler`, `block_handler`, Core-only `vault_seed`, `config_section`, SemVer precedence, dir/`.nomp`, `stratomicon-plugin-sha256-v1`, `CorePluginWhitelist`, risk/trust, desktop host perms, `STRAT-PLUGIN-019` precedence, file routing, sync contracts, `wasmi` ABI v2 + LRU cache, `vendor/` governance. |
| `docs/specs/strat-document-spec-0.1.0.md` (+ `0.2.0-draft`) | `STRAT-DOC` `document`/`template` entities, six core default blocks (`text`, `heading`, `properties`, `checklist`, `callout`, `code`), `STRAT-DOC-008` template instantiation, canonical `NOM-ADDR-001` inline links, and `app-base` seeds/components. |
| `docs/specs/strat-config-spec-0.8.0.md` (+ `0.9.0-draft`) | `STRAT-CONFIG` three-tier `config.nom` schema (`app.restore_workspace_state` per-vault `local_only`), plugin `config:read`/`config:write` mediation, file-handling overrides, embedded server options. |
| `docs/specs/strat-core-state-events-spec-0.1.0.md` (+ `0.2.0-draft`) | Single-vault state (`CoreVaultPhase`, `vault_epoch`, `close_vault`), `EventBus`, `CoreEventEnvelope`, IPC/SSE replay, `reconcile_external_file_change`, `SQLite` v5 `FTS5`, `trim_memory`, `workspace_state.json`. |
| `docs/specs/strat-logging-spec-0.1.0.md` (+ `0.2.0-draft`) | Structured log format, tags, secret redaction, per-plugin rate limiting, `7`-day/`5`-file per-stream retention, Clear/Disable deletion, `app-log` contract. |
| `docs/specs/strat-ui-framework-spec-0.1.0.md` (+ `0.2.0-draft`) | 7-region vanilla App Shell, active-plugin side/bottom-panel scoping, `ribbon_bottom`, `app-base`, `stratomicon-plugin://`, `transport.js`, `context.ui`, `context.state`. |
| `docs/specs/strat-ui-design-spec-0.1.0-draft.md` | Independent visual design language (`STRAT-UI-*`): three-tier CSS tokens (`frontend/styles/tokens.css`), Dark/Light neutral surface planes and semantic signals, WCAG contrast matrix, typography, concentric geometry, depth/z-index tiers, states, motion, monochrome icons, shared primitives, and entity-blind `.nom` block card archetypes (Framed Block Card standard). |
| `docs/specs/strat-ui-kit-spec-0.1.0-draft.md` | Built-in `stratomicon-ui` (`STRAT-UIKIT-*`, `context.ui` v`1.0.0`): deeply frozen eight-namespace plugin UI library, safe-DOM hardening, `.skit-*` stylesheet conformance, and plugin extension model. |
| `docs/specs/strat-server-mcp-spec-0.2.0.md` (+ `0.3.0-draft`) | `stratomicon-server` HTTP/SSE API (`/api/*`, `/api/workspace-state*`, `Range`/`304`), stateless MCP `2026-07-28` JSON-RPC 2.0 (Streamable HTTP and `stdio`), security controls, CLI flags, env vars. |
| `docs/guides/plugins.md` | Reference plugin layouts, WASM build/test commands, `.nomp` packaging, and manual verification guides (`pdf`, `mock-external`). |
| `docs/guides/ui-kit.md` | Practical plugin UI kit developer guide and custom-element extension recipes for `context.ui`. |
| `docs/decisions/` (on demand) | Architecture Decision Records (ADRs) created when open design boundaries lock. |
| `README.md` (root, if present) | Entry point (`< 130`L): features, platforms (`Windows`, `Linux`, `Android`), build/run commands, `docs/` links (no internal symbol lists). |
| `CHANGELOG.md` (root, if present) | Keep a Changelog user-facing release history maintained via `changelog-updater`. |
| `stratomicon.code-workspace` | VS Code workspace settings, `rust-analyzer` linked projects and non-glob exclusions, tasks, and debug launches; sync when crates, Core plugins, excluded WASM crates, `vendor/` dirs, scripts, binaries, or CLI/env flags change (enforced by `scripts/check-rules.py`). |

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
