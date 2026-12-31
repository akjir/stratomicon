---
name: red
description: Adversarial 5-pillar audit (security, stability, speed, readability, efficiency) for Stratomicon crates, frontend, and Core plugins. Triggered by /red [all|changed|<path...>].
---

# Red Team Audit & Hardening Workflow

Trigger: `/red`, `/red all`, `/red changed`, or `/red <path...>`. Enforce `AGENTS.md`, [rust-standards](../rust-standards/SKILL.md), [javascript-standards](../javascript-standards/SKILL.md), [UI & logging](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md), and `docs/specs/*.md`.

## 1. Scope & Domain-Sliced Dispatch
Run `python3 -B scripts/agent-orient.py` on target paths first (plus `python3 -B scripts/check-rules.py --audit-diff HEAD` on `/red changed`).
- **Small scope (`1..=3` files):** Audit directly (or `1` `research` subagent) focused strictly on those files.
- **Multi-file / dir / `changed`:** Expand to `.rs`, `.js`, `.css`, `.html`, `plugin.nom` (skip `target/`, `build/`, `gen/`, `.wasm`). For `changed`, collect non-deleted tracked (`git diff --name-only --diff-filter=d HEAD`) + untracked (`git ls-files --others --exclude-standard`); stop if empty.
- **Domain slices:** Partition into cohesive domain slices (`<= 6` concurrent `research` subagents, `Model: "inherit"`, `8 min` watchdog -> `60s` wrap-up `send_message` before kill). Read external files only to verify contracts.
- **Full workspace (`/red`, `/red all`):** Use bounded bottom-up domain waves (never 1 subagent per file; wait and clean up per wave):
  - **Wave 1:** `library`/`ruleset`/`plugin`/`app-pdf/wasm`; `core` (storage/mutation/config/logging); `core` (`sync/` + `api/sync*`) + `protocol`.
  - **Wave 2:** `server` + `app` (`src/`, `build.rs`, `tauri.conf.json`); `frontend/{transport,shared,tiling,shell,declarative,app.js}`; `frontend/{plugin-host,views,stratomicon-ui,styles,index.html}`.
  - **Wave 3:** `plugins/core/{app-docs,app-table}/`; `plugins/core/{app-graph,app-gallery,app-media,app-pdf/ui,app-log,app-sync}/`.

## 2. Five-Pillar Audit (Subagent Rules)
- **Security (Rust & transport):** Crate DAG, `CoreApi`/`transport/` isolation, `P-IO-ISOLATION`, `open_verified_file()`, `CorePluginWhitelist`, Core-only `bottom`/`log:*`, `PluginTrustPolicy`, MCP exclusions, loopback auth, `409`, `core.excluded_paths`, WebDAV/Android TLS, `.nom` `MAX_*`.
- **Security (Frontend & sandbox):** `stratomicon-plugin://` `403`, `/sandbox` CSP allowlist, plus [rust-standards security](../rust-standards/references/security-and-testing.md) and [javascript-standards security](../javascript-standards/references/security-checklist.md).
- **Stability:** `CoreVaultPhase`/SQLite teardown, `CoreBridge` unwinds, `FileChunkStream` truncation, listener/timer/observer/SSE/ObjectURL/`/system-file/<token>`/WebVTT disposal, post-`await` disposed/`vault_epoch`/unload guards, and `M-*` rigor.
- **Speed & Memory:** [Rust perf](../rust-standards/references/performance-and-memory.md), [JS perf](../javascript-standards/references/performance-and-testing.md), lazy video facades, `observeTileVisibility` + `trimMemory()`, `contain: layout paint`, zero `backdrop-filter`/layout transitions.
- **Readability, UI & Efficiency:** Layout, `P-NO-DEAD-CODE`, `P-NO-IGNORE`, DRY reuse, plus [UI & logging](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md). Ignore file length, bounded loops, 4th-level indent, cohesive loops `> 25`L, dispatchers `> 40`L, or boilerplate docs.
- **Output contract:** ONLY `"SECURE"` (zero nitpicks) OR `[Security|Stability|Speed|Readability|Efficiency] <file>:<lines> | <Rule IDs> | <Trigger/Defect>`.

## 3. Report, Approval & Remediation
- **Pragmatic boundary:** Bounded required allocations (`P-BOUND-ALLOC`, `Cow::Owned`, `OsString`, `format!` errors) = `"SECURE"`. Flag only unbounded DoS/OOM, thrashing, leaks, or avoidable waste.
- **Approval gate:** If all clean, report **"SECURE"** and stop. Else present one bottom-up **Audit Report & Remediation Plan** (`library` -> `plugins/core/`) and **wait for explicit user approval**.
- **Remediation:** Fix `1..=2` files directly; for `3+` use disjoint `self` subagents (`P-SUBAGENT-ISOLATION`, edit-only Rust + parent Cargo barrier). Per fix: Red `M-*` test -> Green & Refactor + logs -> `scripts/verify.sh --changed --memory-cap 14G`.
- **Convergence (`P-CONVERGENCE`):** Cap at **3 passes** (Pass 2+ = Security/Stability/regressions). After 2 hits in one subsystem, fix root invariants + one `<= 5 min` `--audit-diff` check. Finish with `scripts/verify.sh --changed --mode merge --memory-cap 14G` (`--e2e` for UI); never commit.
