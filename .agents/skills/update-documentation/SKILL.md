---
name: update-documentation
description: Maintains AGENTS.md, docs/ (architecture, specs, guides, decisions), and root README.md/CHANGELOG.md (if present). Activate when editing docs or changing crates, .nom, plugins, config, logs, events, UI, or transport.
---

# Updating Documentation

## 1. SSOT Map
| Doc | Authoritative Scope |
| :--- | :--- |
| `AGENTS.md` | Engineering/TDD/layout/security/logging/testing (`P-*`, `M-*`) rules + high-level crate/plugin boundaries. Keep well below `24,000` bytes; no file inventories or duplicated spec prose. |
| `docs/architecture.md` | Vision, core principles, platform scope, workspace crate boundaries, storage/transport overview, implementation baselines, open design boundaries. |
| `docs/codebase-map.md` | Docs/crate/module index and vertical-slice checklists; sync when modules, crates, scripts, or harnesses move. |
| `docs/specs/nom-base-spec-1.0.0.md` | Universal Layer 1 `NOM Base 1.0.0` grammar, four-level AST, Base62 IDs, UTC revisions, `deleted` tombstones, canonical addressing, resource bounds, serialization. |
| `docs/specs/strat-ruleset-spec-0.5.0.md` | Declarative `STRAT-RULESET 0.5.0` Layer 2 meta-schema, 13 primitives, namespace isolation, deterministic compilation, `check_ruleset`, pure validation, Schema Introspection. |
| `docs/specs/strat-plugin-spec-0.3.0.md` | `STRAT-PLUGIN 0.3.0` `NOM 1.0.0` `plugin.nom`, `ruleset_file`, `entity_handler`, `block_handler`, Core-only `vault_seed`, `config_section`, SemVer precedence, dir/`.nomp`, `stratomicon-plugin-sha256-v1`, `CorePluginWhitelist`, risk/trust, `STRAT-PLUGIN-019` precedence, file routing, sync contracts, `wasmi` ABI v1. |
| `docs/specs/strat-document-spec-0.1.0.md` | `STRAT-DOC 0.1.0` `document`/`template` entities, five core default blocks (`text`, `heading`, `properties`, `checklist`, `callout`), `STRAT-DOC-008` template instantiation, canonical `NOM-ADDR-001` inline links, and `app-base` seeds/components. |
| `docs/specs/strat-config-spec-0.8.0.md` | `STRAT-CONFIG 0.8.0` three-tier `config.nom` schema, plugin `config:read`/`config:write` mediation, file-handling overrides, embedded server options. |
| `docs/specs/core-state-events.md` | Single-vault state (`CoreVaultPhase`, `vault_epoch`, `close_vault`), `EventBus`, `CoreEventEnvelope`, IPC/SSE replay, `reconcile_external_file_change`. |
| `docs/specs/logging.md` | Structured log format, tags, redaction, `7`-day/`5`-file retention, Clear/Disable deletion, `app-log` contract. |
| `docs/specs/ui-framework.md` | 7-region vanilla App Shell, active-plugin side/bottom-panel scoping, `ribbon_bottom`, `app-base`, `stratomicon-plugin://`, `transport.js`. |
| `docs/specs/server-mcp.md` | `stratomicon-server` HTTP/SSE API, MCP JSON-RPC 2.0 (Streamable HTTP and `stdio`), security controls, CLI flags, env vars. |
| `docs/guides/plugins.md` | Reference plugin layouts, WASM build/test commands, `.nomp` packaging, and manual verification guides (`pdf`, `mock-external`). |
| `docs/decisions/` (on demand) | Architecture Decision Records (ADRs) created when open design boundaries lock. |
| `README.md` (root, if present) | Entry point (`< 130`L): features, platforms (`Windows`, `Linux`, `Android`), build/run commands, `docs/` links (no internal symbol lists). |
| `CHANGELOG.md` (root, if present) | Keep a Changelog user-facing release history maintained via `changelog-updater`. |

## 2. Sync & Formatting
1. Place all descriptive documentation under `docs/` (`architecture.md`, `codebase-map.md`, `specs/*.md`, `guides/*.md`, `decisions/*.md` on demand); only `AGENTS.md`, `.agents/skills/`, and root `README.md`/`CHANGELOG.md` when present stay outside `docs/`. Update only the authoritative doc per contract; cross-link siblings instead of duplicating prose.
2. Check `wc -c AGENTS.md` (< `24,000` bytes); preserve `AGENTS.md` Sec 7 open boundaries unless user confirms.
3. Run `/verify-spec <filepath>` (`spec-verification-loop`) after substantial normative `docs/specs/*.md` edits.
4. **Formatting (`P-LANG-RULES`):** Follow `AGENTS.md` hygiene (`##`/`###`/`####` headings, no `---` outside frontmatter, avoid `—`, `:---` tables with `\|`, GitHub alerts `> [!NOTE]`/`> [!IMPORTANT]`, backticks for paths/symbols/commands/flags/directives, copy-paste shell blocks, generic placeholders `https://cloud.example.com`/`example-user`/`vault`).
