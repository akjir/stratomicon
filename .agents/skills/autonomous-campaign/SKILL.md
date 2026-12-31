---
name: autonomous-campaign
description: Executes a time-boxed, zero-question autonomous multi-agent campaign across Stratomicon to optimize architecture, performance/memory, UI usability/coherence, stability, security, provable bugs, documentation, diagrams, and skills with OOM-isolated barriers and full E2E verification. Triggered by /autonomous-campaign [hours=<H>] [scope=<all|rust|frontend|plugins|path...>] or requests for long-running unattended multi-agent optimization runs.
---

# Autonomous Multi-Agent Campaign Workflow (`/autonomous-campaign`)

Trigger: `/autonomous-campaign [hours=<H>] [scope=<all|rust|frontend|plugins|path...>]` or any request for a long-running, unattended, multi-goal improvement run with no follow-up questions and a strict time cap.

Load [references/wave-blueprints.md](references/wave-blueprints.md) before dispatching subagents for 8-slice audit partitions, disjoint Rust/frontend/plugin write sets, subagent contracts, and memory-capped barrier commands.

## 1. Non-Negotiable Autonomous Boundaries
- **Zero follow-up questions:** Never call `ask_question` or pause for approval. Decide autonomously within `AGENTS.md`, `rust-standards`, `javascript-standards`, `stratomicon-dev-workflow` (including [core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md)), `nom-spec-workflow`, and `update-documentation`.
- **Hard project guardrails:**
  - Never modify Category 1 Public Standards (`docs/specs/nom-base-spec.md`, `docs/specs/nom-sync-spec.md`) or alter `NOM Base 1.0.0` / `NOM Sync 1.0.0` wire semantics.
  - Never add external crates, frontend packages, or vendored assets (`P-MINIMAL-DEPS`).
  - Preserve public contracts (`CoreApi`, frozen 7-namespace / `25`-builder `frontend/stratomicon-ui/`, `19`-method `WindowShellApi`, `docs/contracts/{api-contract,plugin-api-contract}.json` unless intentionally updating all contract layers).
  - Never run `git commit`, `git push`, or `scripts/bump-versions.py --apply` unless explicitly authorized; leave a clean, verified working tree ready for `/commit`.
- **Linux OOM & assertion blast-radius protection (Single Source of Truth):** Wrap every heavy command in `systemd-run --user --scope -p MemoryMax=... -- timeout ...` (`4G` targeted `node --test`, `6G` full frontend suite / `scripts/verify.sh --fast`, `8G` Chromium E2E, `12G..14G` `cargo` / `--changed` with bounded `CARGO_BUILD_JOBS`, `16G` `--full --cross --e2e`). Keep parallel Rust write subagents strictly edit-only (one parent Cargo barrier per wave). Always project DOM/mock nodes and cyclic graphs to booleans/primitives before `node:assert/strict` `equal`/`deepEqual`.
- **Bounded convergence (`P-CONVERGENCE`):** Cap audit-remediate execution to one main remediation pass plus one diff-scoped Pass 2 sweep. If 2 passes hit defects in the same subsystem, enforce one unified root invariant instead of branching patches.

## 2. Time-Budget Allocation (Default `5h`, Strictly Enforced)
Record `START_EPOCH=$(date +%s)` in Phase 0 and track elapsed wall-clock time at every phase gate against budget `B` (default `5h`):

| Phase | Goal | Target Budget | Hard Cutoff Rule |
| :--- | :--- | :--- | :--- |
| 0. Preflight | Hardware, `systemd-run`, toolchain, baseline rules/`tsc`, dirty-tree check | `<= 3 min` | Abort if baseline is broken beyond quick triage |
| 1. Discovery Audit | 8 domain-scoped read-only `research` subagents across 6 goals | `<= 12%` (cap `10 min`) | Watchdog at `8 min` -> `60s` wrap-up `send_message` |
| 2. Synthesis | Deduplicate findings, pin cross-wave contracts, order waves | `<= 5%` | Skip low-value nitpicks and speculative rewrites |
| 3. Execution Waves | Disjoint TDD waves: Rust -> Frontend -> Core Plugins | `<= 55%` | Stop starting new waves at `72%` of `B` |
| 4. Pass 2 + E2E | `--audit-diff`, 2 diff-only `research` verifiers, Chromium E2E, 1 fix sweep | `<= 12%` | Watchdog at `5 min`; max 1 targeted fix round |
| 5. Docs & Skills | Sync `docs/`, `docs/assets/*.svg`, `AGENTS.md`, `README.md`, `.agents/skills/` | `<= 8%` | Run drift grep first; preserve byte/line caps |
| 6. Final Gate | `verify.sh --full --cross --e2e`, `cargo doc -D warnings`, report artifact | `<= 8%` | Must begin with at least `20 min` remaining |

If elapsed time reaches `70%` of `B` before a remaining execution wave starts, drop optional architectural splits and proceed directly to Phase 4 -> Phase 5 -> Phase 6 so the campaign always finishes verified before the deadline.

## 3. Seven-Phase Execution Procedure

### Phase 0: Preflight and Baseline
1. Load `rust-standards`, `javascript-standards`, `stratomicon-dev-workflow` (+ [core-plugin-ui-and-logging.md](../stratomicon-dev-workflow/references/core-plugin-ui-and-logging.md)), `update-documentation`, `changelog-updater`, and `docs/codebase-map.md`.
2. In one command, check: `date +%s`, `nproc`, `free -h`, `systemd-run --user --scope -p MemoryMax=512M -- true`, `which chromium`, `rustup target list --installed`, `git status -sb`, `git log -n 10 --oneline`, `wc -c AGENTS.md`, `python3 -B scripts/check-rules.py`, and `tsc --noEmit -p jsconfig.json && tsc --noEmit -p jsconfig.strict.json`.
3. If the working tree already has uncommitted edits, record `git diff --name-only` as baseline paths so unrelated user work is never overwritten.
4. Publish the campaign checklist via `update_steps`.

### Phase 1: Parallel Domain-Scoped Discovery Audit
1. Partition scope into up to 8 balanced domain slices ([references/wave-blueprints.md](references/wave-blueprints.md) Sec 1).
2. Launch parallel read-only `research` subagents (`Model: "inherit"`) covering all 6 goals: Architecture, Performance/memory, UI usability/responsiveness/visual coherence (`STRAT-UI-017..019` + `stratomicon-ui` adoption across `frontend/views/` and plugins), Stability, Security (including pervasive diagnostic logging), and Provable bugs.
3. Cap each auditor to its top `15-18` line-verified findings (`[BUG|SECURITY|STABILITY|PERF|UI|ARCH] <path>:<lines> | proof | fix + test`).
4. Set an `8 min` `schedule` watchdog -> `60s` wrap-up `send_message` on expiry; kill finished subagents immediately.

### Phase 2: Synthesis and Cross-Wave Contract Pinning
1. Prioritize verified findings: Security -> Provable Bugs -> Stability -> Performance & Memory -> UI Usability/Coherence -> Cohesive Architecture Splits (only genuine multi-responsibility monoliths `>~800`L prod / `>~300`L JS closure).
2. Pin every cross-wave contract before launching writers: exact Rust helpers exported upstream, exact CSS tokens/`stratomicon-ui` builders/helpers added in Frontend Wave 2 for Core Plugin Wave 3, and any disposable schema bump (`INDEX_SCHEMA_VERSION`) or removed wrapper spanning boundaries.

### Phase 3: Sequenced Disjoint Execution Waves (Strict TDD)
Execute waves sequentially by dependency order with parallel disjoint `self` subagents inside each wave ([references/wave-blueprints.md](references/wave-blueprints.md) Sec 2-3):
1. **Wave 1 (Rust Backend, 3-4 edit-only subagents):** Zero `cargo` inside subagents (static checks only). **Wave 1 Barrier (parent):** Kill completed subagents, `cargo fmt --all`, rebuild `pdf_toolkit.wasm` via `scripts/build-plugin-wasm.sh` when `app-pdf/wasm/` changed, then run memory-capped workspace Clippy, tests, and Windows cross-Clippy (if installed).
2. **Wave 2 (Frontend Shell, Plugin-Host, Views & CSS, 3 disjoint subagents):** `frontend/views/` may import `shared/` and `stratomicon-ui/` (`25` builders) directly per `FRONTEND_LAYER_ALLOWED_DEPS`. Each subagent verifies touched tests under `MemoryMax=4G` and reports `Cross-Boundary Items Outside Write Set`. **Wave 2 Barrier (parent):** Reconcile mirrors, then run memory-capped `scripts/verify.sh --fast` (parallel non-Rust Static + Scripts + Frontend gate, including `check-rules.py`, `tsc` standard + strict, and all `tests/frontend/*.test.mjs` suites).
3. **Wave 3 (Core Plugins, 2-3 disjoint subagents):** Keep `app-docs/`, `app-table/`, and remaining Core plugins (`app-graph`, `app-gallery`, `app-media`, `app-pdf/ui`, `app-log`, `app-sync`) strictly disjoint; never touch `tests/frontend/styles.test.mjs` concurrently. **Wave 3 Barrier (parent):** Run memory-capped `scripts/verify.sh --fast` plus `python3 -B scripts/impact-scope.py --verify-coverage`.

### Phase 4: Pass 2 Diff-Scoped Hardening and Live Chromium E2E
1. Run `python3 -B scripts/check-rules.py --audit-diff HEAD` (or baseline ref) and inspect every cue.
2. In parallel: spawn 2 time-capped (`5 min` watchdog) diff-only `research` verifiers (one Rust, one Frontend/Plugins) strictly for provable Security, Stability, Concurrency, Disposal, Logging, or Regression defects; and when Chromium is installed and UI/shell/plugin code changed, build `stratomicon-server` and run `node scripts/run-frontend-e2e.mjs` under `MemoryMax=8G`.
3. Apply one surgical fix + regression-test sweep and verify touched targets; never run a third full rescan (`P-CONVERGENCE`).

### Phase 5: Documentation, Visual SVGs, Workspace Config, and Skills Sync
1. Run automated drift checks across `AGENTS.md`, `README.md`, `docs/`, `.agents/`, and `stratomicon.code-workspace` (`SQLite v*`/`INDEX_SCHEMA_VERSION`, JS/test counts, `sync-api-overview.py --check`, `sync-plugin-api.py --check`).
2. Dispatch 2 disjoint sync subagents: `DocSync-A` (`AGENTS.md` `< 24,000` bytes, `README.md` `< 130` lines, `docs/{architecture,codebase-map,spec-governance}.md`, touched Category 2/3 specs/guides, triggered `docs/assets/*.svg`) and `DocSync-B` (`.agents/skills/**`, lean progressive disclosure, zero stale facts).
3. Apply `changelog-updater` only if root `CHANGELOG.md` exists and user-visible behavior changed vs the latest release tag.

### Phase 6: Final Full Verification Gate and Report
1. Confirm `manage_subagents list` and `manage_task list` are empty.
2. Run the `MemoryMax=16G` final gate ([references/wave-blueprints.md](references/wave-blueprints.md) Sec 3: `scripts/verify.sh --full --cross --e2e`, `cargo doc -D warnings`, `sync-api-overview.py --check`, `sync-plugin-api.py --check`, `git diff --check`, `git status -s`).
3. Write a concise `campaign_report.md` artifact grouped by all 6 goals, Docs/Skills updates, and verification results; mark all checklist steps `done`; report that the tree is ready for `/commit`.
