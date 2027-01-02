---
name: autonomous-campaign
description: Executes a time-boxed, zero-question autonomous multi-agent campaign across Stratomicon to optimize architecture, performance/memory, UI usability/coherence, stability, security, provable bugs, documentation, diagrams, and skills with OOM-isolated barriers and full E2E verification. Triggered by /autonomous-campaign [hours=<H>] [scope=<all|rust|frontend|plugins|path...>] or requests for long-running unattended multi-agent optimization runs.
---

# Autonomous Multi-Agent Campaign (`/autonomous-campaign`)

Trigger: `/autonomous-campaign [hours=<H>] [scope=<all|rust|frontend|plugins|path...>]` or unattended time-boxed multi-goal runs. Load [references/wave-blueprints.md](references/wave-blueprints.md) before dispatching subagents.

## 1. Boundaries & Linux OOM Isolation (Raw Fallback SSOT)
- **Autonomous scope:** Never pause or ask questions; decide within `AGENTS.md` and domain skills. Never modify Category 1 specs (`nom-base`, `nom-sync`), add external deps (`P-MINIMAL-DEPS`), break public contracts (`CoreApi`, `stratomicon-ui`, `WindowShellApi`, `docs/contracts/*.json`), or commit/push/bump versions ([commit](../commit/SKILL.md)).
- **OOM isolation:** Prefer `scripts/verify.sh --memory-cap <limit>` (`6G` `--fast`, `14G` `--changed`/`--mode merge`, `16G` `--full --cross --e2e`, plus `--fail-fast`/`--summary-json`). Raw fallback (SSOT): `systemd-run --user --scope -p MemoryMax=... -- timeout ...` (`4G` `node --test`, `8G` E2E, `14G` raw `cargo` with `CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}"`).
- **Rust writers, safe assertions & convergence:** Keep parallel Rust writers edit-only with one parent Cargo barrier; follow [javascript-standards](../javascript-standards/SKILL.md) Sec 4 for `node:assert/strict`. Cap at 1 main remediation pass + 1 diff-scoped Pass 2 sweep (`P-CONVERGENCE`).

## 2. Time Budget (Default `5h`)
Record `START_EPOCH=$(date +%s)` in Phase 0 and enforce elapsed gates against budget `B` (at `70%` of `B`, advance to Phase 4 -> 5 -> 6):

| Phase | Goal | Budget | Hard Cutoff |
| :--- | :--- | :--- | :--- |
| 0. Preflight | `agent-orient.py --brief`, host check, baseline rules/`tsc` | `<= 3m` | Abort on broken baseline |
| 1. Discovery | 8 `research` slices across 6 goals | `<= 12%` (`<= 10m`) | `8m` watchdog -> `60s` wrap-up |
| 2. Synthesis | Deduplicate, pin contracts, order waves | `<= 5%` | Drop nitpicks/speculation |
| 3. Execution | Disjoint TDD waves: Rust -> Frontend -> Plugins | `<= 55%` | No new waves past `72%` of `B` |
| 4. Pass 2 + E2E | `--audit-diff`, 2 diff verifiers, E2E, 1 fix sweep | `<= 12%` | `5m` watchdog; max 1 fix round |
| 5. Docs & Skills | Sync `docs/`, SVGs, `AGENTS.md`, `README.md`, skills | `<= 8%` | `--scope docs`; enforce caps |
| 6. Final Gate | `verify.sh --full --cross --e2e --memory-cap 16G`, `cargo doc` | `<= 8%` | Start with `>= 20m` left |

## 3. Seven-Phase Procedure
- **Phase 0 (Preflight):** Orient via `python3 -B scripts/agent-orient.py --brief` (`--paths`, `--symbols <file...>`, `--tests <path...>`) + single-read `docs/codebase-map.md` (`< 40 KB`). Check host (`nproc`, `free -h`, `systemd-run`, `chromium`, `rustup`), `git status -sb`, `check-rules.py`, and dual `tsc`; publish `update_steps`.
- **Phase 1 (8-Slice Audit):** Launch up to 8 `research` subagents ([wave-blueprints.md](references/wave-blueprints.md) Sec 1) using `agent-orient.py --symbols` before reading large files; cap at `15-18` line-verified findings (`8m` watchdog -> `60s` wrap-up).
- **Phase 2 (Synthesis):** Prioritize Security -> Bugs -> Stability -> Perf/Memory -> UI -> Cohesive Splits (`>~800`L prod / `>~300`L JS closure). Pin upstream Rust exports, Wave 2 UI helpers/tokens for Wave 3, and any `INDEX_SCHEMA_VERSION` bump.
- **Phase 3 (Disjoint TDD Waves, [wave-blueprints.md](references/wave-blueprints.md) Sec 2-3):**
  - **Wave 1 (Rust, 3-4 edit-only writers):** Zero `cargo` in subagents. Parent kills writers, runs `cargo fmt`, rebuilds `pdf_toolkit.wasm` if changed, runs the Wave 1 barrier, and optionally profiles memory via `scripts/run-scale-benchmarks.sh --profile ci --rss`.
  - **Wave 2 (Frontend, 3 writers):** Run mapped tests (`agent-orient.py --tests`) under `MemoryMax=4G`; report cross-boundary mirrors. Parent runs `scripts/verify.sh --fast --memory-cap 6G`.
  - **Wave 3 (Core Plugins, 2-3 writers):** Keep `app-docs/`, `app-table/`, and other Core plugins disjoint (never share `styles.test.mjs`). Parent runs `scripts/verify.sh --fast --memory-cap 6G` + `impact-scope.py --verify-coverage`.
- **Phase 4 (Pass 2 + E2E):** Run `check-rules.py --audit-diff HEAD`, 2 `5m`-capped diff-only `research` verifiers, and Chromium E2E if UI/shell/plugins changed. Max 1 surgical fix sweep (`P-CONVERGENCE`).
- **Phase 5 (Docs & Skills):** Run `agent-orient.py --changed --brief`, `impact-scope.py --changed --format json`, and drift checks. Dispatch `DocSync-A` (`AGENTS.md`, `README.md`, `docs/`, SVGs) and `DocSync-B` (`.agents/skills/`); apply [changelog-updater](../changelog-updater/SKILL.md) if needed.
- **Phase 6 (Final Gate):** Confirm `manage_subagents list` and `manage_task list` are empty, run the `16G` gate ([wave-blueprints.md](references/wave-blueprints.md) Sec 3), write `campaign_report.md`, and report tree ready for `/commit`.
