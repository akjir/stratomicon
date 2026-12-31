---
name: autonomous-campaign
description: Executes a time-boxed, zero-question autonomous multi-agent campaign across Stratomicon to optimize architecture, performance/memory, UI usability/coherence, stability, security, provable bugs, documentation, diagrams, and skills with OOM-isolated barriers and full E2E verification. Triggered by /autonomous-campaign [hours=<H>] [scope=<all|rust|frontend|plugins|path...>] or requests for long-running unattended multi-agent optimization runs.
---

# Autonomous Multi-Agent Campaign Workflow (`/autonomous-campaign`)

Trigger: `/autonomous-campaign [hours=<H>] [scope=<all|rust|frontend|plugins|path...>]` or any unattended time-boxed multi-goal optimization run.

Load [references/wave-blueprints.md](references/wave-blueprints.md) before dispatching subagents for 8-slice audits, disjoint write sets, subagent contracts, and barrier commands.

## 1. Non-Negotiable Boundaries & Linux OOM Isolation (Raw Fallback SSOT)
- **Zero follow-up questions:** Never call `ask_question` or pause. Decide autonomously within `AGENTS.md`, `rust-standards`, `javascript-standards`, `stratomicon-dev-workflow`, `nom-spec-workflow`, and `update-documentation`.
- **Hard guardrails:** Never modify Category 1 specs (`nom-base`, `nom-sync`), add external deps (`P-MINIMAL-DEPS`), break public contracts (`CoreApi`, `stratomicon-ui`, `WindowShellApi`, `docs/contracts/*.json`), or run `git commit`/`push`/`bump-versions.py --apply` ([commit](../commit/SKILL.md)).
- **Primary OOM isolation (`verify.sh --memory-cap`):** Prefer `scripts/verify.sh --memory-cap <limit>` (`6G` `--fast`, `14G` `--changed`/`--mode merge`, `16G` `--full --cross --e2e`, plus `--fail-fast`/`--summary-json`).
- **Raw `systemd-run` fallback (SSOT):** Wrap raw heavy `cargo`/`node` commands in `systemd-run --user --scope -p MemoryMax=... -- timeout ...` (`4G` `node --test`, `8G` E2E, `14G` raw `cargo` with `CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}"`).
- **Edit-only Rust & safe assertions:** Keep parallel Rust writers edit-only with one parent Cargo barrier; follow [javascript-standards](../javascript-standards/SKILL.md) Sec 4 for `node:assert/strict`.
- **Convergence (`P-CONVERGENCE`):** Run one main remediation pass plus one diff-scoped Pass 2 sweep; after 2 hits in one subsystem, enforce a unified root invariant centrally.

## 2. Time-Budget Allocation (Default `5h`)
Record `START_EPOCH=$(date +%s)` in Phase 0 and enforce elapsed gates against budget `B`:

| Phase | Goal | Target Budget | Hard Cutoff Rule |
| :--- | :--- | :--- | :--- |
| 0. Preflight | `agent-orient.py`, hardware, `systemd-run`, baseline rules/`tsc` | `<= 3 min` | Abort if baseline is broken beyond quick triage |
| 1. Discovery | 8 domain `research` subagents across 6 goals | `<= 12%` (cap `10m`) | Watchdog at `8 min` -> `60s` wrap-up `send_message` |
| 2. Synthesis | Deduplicate findings, pin cross-wave contracts, order waves | `<= 5%` | Drop nitpicks and speculative rewrites |
| 3. Execution | Disjoint TDD waves: Rust -> Frontend -> Core Plugins | `<= 55%` | Stop starting new waves at `72%` of `B` |
| 4. Pass 2 + E2E | `--audit-diff`, 2 diff-only verifiers, E2E, 1 fix sweep | `<= 12%` | Watchdog at `5 min`; max 1 targeted fix round |
| 5. Docs & Skills | Sync `docs/`, `docs/assets/*.svg`, `AGENTS.md`, `README.md`, skills | `<= 8%` | Run `--scope docs`; keep byte/line caps |
| 6. Final Gate | `verify.sh --full --cross --e2e --memory-cap 16G`, `cargo doc` | `<= 8%` | Must begin with at least `20 min` remaining |

At `70%` of `B`, skip optional refactors and advance to Phase 4 -> Phase 5 -> Phase 6.

## 3. Seven-Phase Execution Procedure
- **Phase 0 (Preflight):** Run `python3 -B scripts/agent-orient.py` (`--paths` if scoped) and load single-read `docs/codebase-map.md` (`< 40 KB`). Check host (`nproc`, `free -h`, `systemd-run`, `chromium`, `rustup`), `git status -sb`, `check-rules.py`, and dual `tsc`; publish `update_steps`.
- **Phase 1 (8-Slice Audit):** Launch up to 8 `research` subagents ([wave-blueprints.md](references/wave-blueprints.md) Sec 1) across all 6 goals + [UI & logging](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md). Cap at `15-18` findings (`8 min` watchdog -> `60s` wrap-up).
- **Phase 2 (Synthesis):** Prioritize Security -> Bugs -> Stability -> Perf/Memory -> UI -> Cohesive Splits (`>~800`L prod / `>~300`L JS closure). Pin upstream Rust exports, Wave 2 UI helpers/tokens for Wave 3, and any `INDEX_SCHEMA_VERSION` bump.
- **Phase 3 (Disjoint TDD Waves, [references/wave-blueprints.md](references/wave-blueprints.md) Sec 2-3):**
  - **Wave 1 (Rust, 3-4 edit-only writers):** Zero `cargo` inside subagents. Parent kills writers, runs `cargo fmt`, rebuilds `pdf_toolkit.wasm` if changed, and runs the Wave 1 barrier.
  - **Wave 2 (Frontend, 3 writers):** Each runs touched tests under `MemoryMax=4G` and reports cross-boundary mirrors. Parent reconciles and runs `scripts/verify.sh --fast --memory-cap 6G`.
  - **Wave 3 (Core Plugins, 2-3 writers):** Keep `app-docs/`, `app-table/`, and other Core plugins disjoint (never share `styles.test.mjs`). Parent runs `scripts/verify.sh --fast --memory-cap 6G` + `impact-scope.py --verify-coverage`.
- **Phase 4 (Pass 2 + E2E):** Run `scripts/check-rules.py --audit-diff HEAD`. In parallel: dispatch 2 `5 min`-capped diff-only `research` verifiers (Rust + Frontend/Plugins) and run Chromium E2E if UI/shell/plugins changed. Apply max 1 surgical fix sweep (`P-CONVERGENCE`).
- **Phase 5 (Docs & Skills):** Run `agent-orient.py --changed`, `impact-scope.py --changed --format json`, and drift checks. Dispatch `DocSync-A` (`AGENTS.md`, `README.md`, `docs/`, SVGs) and `DocSync-B` (`.agents/skills/`); apply [changelog-updater](../changelog-updater/SKILL.md) if needed.
- **Phase 6 (Final Gate):** Confirm `manage_subagents list` and `manage_task list` are empty, run the `16G` gate (`verify.sh --full --cross --e2e --memory-cap 16G`, `cargo doc -D warnings`, sync checks, `git diff --check`), write `campaign_report.md`, and report tree ready for `/commit`.
