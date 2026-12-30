---
name: autonomous-campaign
description: Executes a time-boxed, zero-question autonomous multi-agent campaign across Stratomicon to optimize architecture, performance/memory, UI usability/coherence, stability, security, provable bugs, documentation, diagrams, and skills with OOM-isolated barriers and full E2E verification. Triggered by /autonomous-campaign [hours=<H>] [scope=<all|rust|frontend|plugins|path...>] or requests for long-running unattended multi-agent optimization runs.
---

# Autonomous Multi-Agent Campaign Workflow (`/autonomous-campaign`)

Trigger: `/autonomous-campaign [hours=<H>] [scope=<all|rust|frontend|plugins|path...>]` or any user request for a long-running, unattended, multi-goal improvement run with no follow-up questions and a strict time cap.

Load [references/wave-blueprints.md](references/wave-blueprints.md) before dispatching subagents for ready-to-use 8-slice audit partitions, disjoint Rust/frontend/plugin write sets, subagent guardrails, and barrier commands.

## 1. Non-Negotiable Autonomous Boundaries
- **Zero follow-up questions:** Never call `ask_question` or pause for approval. Decide autonomously in line with `AGENTS.md`, `rust-standards`, `javascript-standards`, `stratomicon-dev-workflow`, `nom-spec-workflow`, and `update-documentation`.
- **Hard project guardrails (steer around cleanly, never violate):**
  - Never modify Category 1 Public Standards (`docs/specs/nom-base-spec.md`, `docs/specs/nom-sync-spec.md`) or alter `NOM Base 1.0.0` / `NOM Sync 1.0.0` wire semantics.
  - Never add external crates, frontend packages, or vendored assets (`P-MINIMAL-DEPS`).
  - Preserve public contracts (`CoreApi` signatures, frozen 7-namespace `frontend/stratomicon-ui/`, 19-method `WindowShellApi`, and `docs/contracts/{api-contract,plugin-api-contract}.json` unless intentionally updating all contract layers).
  - Never run `git commit`, `git push`, or `scripts/bump-versions.py --apply` unless the user explicitly authorized committing; leave a clean, verified working tree ready for `/commit`.
- **Crash and OOM blast-radius protection:** On Linux hosts sharing Antigravity's `OOMPolicy=stop` scope, wrap every heavy command in `systemd-run --user --scope -p MemoryMax=... -- timeout ...` (`4G` targeted `node --test`, `6G` full frontend suite, `12G..14G` `cargo` with bounded `CARGO_BUILD_JOBS`, `16G` `scripts/verify.sh --full --cross --e2e`). Never invoke `cargo` concurrently across parallel subagents; keep parallel Rust write subagents strictly edit-only and run one parent Cargo verification barrier per wave. Never pass raw DOM/mock trees or cyclic graphs to `node:assert/strict` `equal`/`deepEqual`.
- **Bounded convergence (`P-CONVERGENCE`):** Cap audit-remediate execution to one main remediation pass plus one diff-scoped Pass 2 confirmation sweep. If 2 passes hit defects in the same subsystem, enforce one central root invariant instead of branching patches.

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
1. Load `rust-standards`, `javascript-standards`, `stratomicon-dev-workflow`, `update-documentation`, and `changelog-updater`, plus `docs/codebase-map.md`.
2. In one command, check: `date +%s`, `nproc`, `free -h`, `systemd-run --user --scope -p MemoryMax=512M -- true`, `which chromium`, `rustup target list --installed`, `git status -sb`, `git log -n 10 --oneline`, `wc -c AGENTS.md`, `python3 -B scripts/check-rules.py`, and `tsc --noEmit -p jsconfig.json && tsc --noEmit -p jsconfig.strict.json`.
3. If the working tree already has uncommitted edits, record `git diff --name-only` as baseline paths so you never overwrite unrelated user work and can distinguish campaign diffs cleanly.
4. Publish the campaign checklist via `update_steps`.

### Phase 1: Parallel Domain-Scoped Discovery Audit
1. Partition the target scope into up to 8 balanced domain slices (see [references/wave-blueprints.md](references/wave-blueprints.md) Sec 1) instead of spawning one agent per file.
2. Launch parallel read-only `research` subagents (`Model: "inherit"`) covering all 6 goals: (1) Architecture, (2) Performance & memory, (3) UI usability/responsiveness/visual coherence, (4) Stability, (5) Security, (6) Provable bugs.
3. Cap each auditor to its top `15-18` line-verified findings (`[BUG|SECURITY|STABILITY|PERF|UI|ARCH] <path>:<lines> | proof | fix + test`) with zero nitpicks.
4. Set an `8 min` `schedule` watchdog. On expiry, send a `send_message` instructing still-scanning auditors to emit already-verified findings within `60s`, then kill finished subagents immediately as they complete.

### Phase 2: Synthesis and Cross-Wave Contract Pinning
1. Prioritize verified findings in order: Security -> Provable Bugs -> Stability -> Performance & Memory -> UI Usability/Coherence -> Cohesive Architecture Splits (splitting only genuine multi-responsibility monoliths `>~800`L prod / `>~300`L JS closure, never arbitrary line splits).
2. Pin every cross-wave shared contract explicitly before launching writers:
   - Exact Rust helper signatures exported by an upstream crate (for example `stratomicon-library`) and consumed by a sibling subagent (`stratomicon-server`/`stratomicon-app`).
   - Exact CSS tokens, icon IDs, or helper signatures added in Frontend Wave 2 and relied on by Core Plugin Wave 3.
   - Any disposable schema bump (`INDEX_SCHEMA_VERSION`) or dead-wrapper removal whose callers span subagent boundaries.

### Phase 3: Sequenced Disjoint Execution Waves (Strict TDD)
Execute waves sequentially by dependency order so downstream tests run against verified upstream contracts, with parallel disjoint `self` subagents inside each wave (see [references/wave-blueprints.md](references/wave-blueprints.md) Sec 2-3):
1. **Wave 1 (Rust Backend, 3-4 disjoint edit-only subagents):**
   - Forbid `cargo` inside subagents; allow only zero-Cargo checks (`rustfmt --edition 2021 --check`, `python3 -B scripts/check-rules.py --paths ...`, `git diff --check`).
   - Include the Rust `1.101` / strict-Clippy checklist and `P-TEST-MIRROR` requirements in every brief.
   - **Wave 1 Barrier (parent):** Kill completed subagents, run `cargo fmt --all`, rebuild `plugins/core/app-pdf/pdf_toolkit.wasm` via `scripts/build-plugin-wasm.sh` whenever `app-pdf/wasm/` changed (before workspace tests so `build.rs` embeds the fresh hash), then run memory-capped `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace -q`, and `cargo clippy --workspace --all-targets --target x86_64-pc-windows-gnu -- -D warnings` (if installed). Fix all failures before starting Wave 2.
2. **Wave 2 (Frontend Shell, Plugin-Host, Views & CSS, 3 disjoint subagents):**
   - Require every subagent to verify its touched tests under `systemd-run --user --scope -p MemoryMax=4G -- timeout 60 node --test --test-force-exit --test-timeout=30000 ...` and report a `Cross-Boundary Items Outside Write Set` list (i18n mirrors, shared tokens, cross-suite assertions).
   - **Wave 2 Barrier (parent):** Reconcile all reported cross-boundary mirrors, then run memory-capped `check-rules.py`, `tsc` (standard + strict), and all `tests/frontend/*.test.mjs` suites.
3. **Wave 3 (Core Plugins, 2-3 disjoint subagents):**
   - Keep `plugins/core/app-docs/`, `plugins/core/app-table/`, and the remaining Core plugins (`app-graph`, `app-gallery`, `app-images`, `app-pdf/ui`, `app-log`, `app-sync`) strictly disjoint; never touch `tests/frontend/styles.test.mjs` concurrently across subagents.
   - **Wave 3 Barrier (parent):** Run memory-capped `check-rules.py`, `tsc` (standard + strict), all `tests/frontend/*.test.mjs` suites, and `python3 -B scripts/impact-scope.py --verify-coverage`.

### Phase 4: Pass 2 Diff-Scoped Hardening and Live Chromium E2E
1. Run `python3 -B scripts/check-rules.py --audit-diff HEAD` (or against recorded baseline ref) and inspect every emitted cue.
2. In parallel:
   - Spawn 2 time-capped (`5 min` watchdog) read-only `research` verifiers inspecting ONLY the campaign's `git diff` (one Rust, one Frontend/Plugins) strictly for provable Security, Stability, Concurrency, Disposal, or Regression defects (zero nitpicks).
   - When Chromium is installed and UI/shell/plugin code changed, build `stratomicon-server` and run `node scripts/run-frontend-e2e.mjs` under `systemd-run --user --scope -p MemoryMax=8G`.
3. Apply one surgical fix + regression-test sweep for all confirmed Pass 2 defects and verify touched Rust/JS targets. Do not run a third full rescan (`P-CONVERGENCE`).

### Phase 5: Documentation, Visual SVGs, Workspace Config, and Skills Sync
1. Run an automated drift grep across `AGENTS.md`, `README.md`, `docs/`, `.agents/`, and `stratomicon.code-workspace` for stale schema versions (`SQLite v*`, `INDEX_SCHEMA_VERSION`), JS/test file counts, split or deleted module paths, and `scripts/sync-api-overview.py --check`.
2. Dispatch 2 disjoint sync subagents:
   - `DocSync-A`: `AGENTS.md` (keep `< 24,000` bytes), `README.md` (keep `< 130` lines), `docs/{architecture,codebase-map,spec-governance}.md`, touched Category 2/3 `docs/specs/*.md` and `docs/guides/*.md`, and every triggered `docs/assets/*.svg` per `docs/codebase-map.md` Sec 1.1 (zero Category 1 edits, zero premature version bumps).
   - `DocSync-B`: `.agents/skills/**` (update stale counts/versions/paths and encode genuinely new, reusable engineering invariants without bloating `AGENTS.md`).
3. Apply `changelog-updater` only if root `CHANGELOG.md` exists and user-visible behavior changed vs the latest release tag.

### Phase 6: Final Full Verification Gate and Report
1. Confirm `manage_subagents list` is empty and `manage_task list` has no active timers.
2. Run the full workspace gate inside `systemd-run --user --scope -p MemoryMax=16G`:
   - `scripts/verify.sh --full --cross --e2e` (omit `--e2e` only if Chromium is absent; omit `--cross` only if Windows target is absent)
   - `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --quiet`
   - `python3 -B scripts/sync-api-overview.py --check`
   - `git diff --check` and `git status -s` (confirm zero build artifacts, zero manifest warnings, zero stray untracked files)
3. Write a concise structured `campaign_report.md` artifact grouped by all 6 goals, Docs/Skills updates, and the exact verification table, mark all checklist steps `done`, and deliver a brief factual final summary noting the working tree is ready for `/commit`.
