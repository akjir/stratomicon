---
name: wt-campaign
description: Autonomously executes a large decomposed task as an ordered sequence of isolated wt/<slug> worktree packages (/wt-task + /wt-merge) with parallel disjoint subagents, OOM-isolated verification barriers, per-package 2-pass audits, commit-time minor version bumps, docs/skills sync, and a final full workspace E2E gate. Triggered by /wt-campaign [<goal or plan>] or escalated from /wt-task when a task splits into multiple packages.
---

# Autonomous Multi-Package Worktree Workflow (`/wt-campaign`)

Trigger: `/wt-campaign [<goal or plan>]` or escalation from [wt-task](../wt-task/SKILL.md) Step 2 (`2..=6` ordered packages). Combines [autonomous-campaign](../autonomous-campaign/SKILL.md) ([wave-blueprints.md](../autonomous-campaign/references/wave-blueprints.md)) with sequential [wt-task](../wt-task/SKILL.md) + [wt-merge](../wt-merge/SKILL.md) landings.

## 1. Authorization and Guardrails
- **One-shot approval:** Present `Package 1..N` (order, scope, risks, verification) once and wait (skip only if already approved after `/wt-task` plan review).
- **Git & OOM:** Authorizes local auto-commits on `wt/<pkg-slug>` and local `/wt-merge <pkg-slug>` onto `main` (with [commit/SKILL.md](../commit/SKILL.md) Step 2 bumps); NEVER `git push` unless asked. Enforce [autonomous-campaign](../autonomous-campaign/SKILL.md) Sec 1 (`verify.sh --memory-cap`, edit-only Rust writers, `CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}"`, zero premature bumps).
- **Title lifecycle (`--prefix WTC`):** Sync via `scripts/wt.sh title ... --prefix WTC` (`analyze`/`draft`/`building`/`review`/`merging` -> `WTC: <STATE>: <Title>`, `clear` -> `<Title>` when zero worktrees remain).
- **Convergence (`P-CONVERGENCE`):** Cap audit fixes and merge repairs at `2` passes. On blocker or unapproved design/security/dep choice: run `rollback-main`, keep `wt/<pkg-slug>`, run `title review --prefix WTC --slug <pkg-slug>`, and report (switch back to `title building --prefix WTC --slug <pkg-slug>` on resume).

## 2. Phase 0: Preflight & Package Decomposition
- **Title & orient:** Run `scripts/wt.sh title analyze --prefix WTC --fallback "<campaign title>"`, `python3 -B scripts/agent-orient.py --brief` (`--symbols`, `--tests`), confirm clean `main`, `scripts/wt.sh list`, `systemd-run`, `which chromium`, `rustup target list --installed`, and load domain skills. On cancel before worktrees exist, run `title clear` (or `discard <initial-slug>` if empty).
- **Escalation from `/wt-task`:** Reuse an empty initial worktree if its slug matches Package 1 and base equals `main`; else `discard <initial-slug>` and re-arm `title analyze --prefix WTC` (or `title building --prefix WTC` if approved).
- **Decompose & approve (`2..=6` packages):** Order along the dependency DAG (foundations/contracts -> core -> UI/plugins -> CLI/SDK + docs/skills) with kebab-case `<pkg-slug>`, deliverables, and pinned contracts. Run `scripts/wt.sh title draft --prefix WTC` before presenting (loop `analyze` <-> `draft` on revisions; skip pause if already approved). Publish `update_steps`.

## 3. Per-Package Loop (`Package 1` -> `Package N`)
1. **Create worktree:** Run `scripts/wt.sh title building --prefix WTC --fallback "<Package Title>"` and `scripts/wt.sh create <pkg-slug> --prefix WTC --state building` from clean `main`.
2. **TDD implementation:** Orient via `agent-orient.py --brief` / `--symbols` / `--tests` inside `<worktree>`. Edit directly or split across `2..=3` disjoint `self` subagents (edit-only Rust, `4G`-capped JS, `7-10m` watchdog -> wrap-up before kill). Kill subagents, reconcile mirrors, profile scale/memory via `scripts/run-scale-benchmarks.sh --profile ci --rss` if applicable, then verify:
   ```bash
   cd "<worktree>" && CARGO_TARGET_DIR="../stratomicon-wt/.target" CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 360 bash scripts/verify.sh --changed --since main --memory-cap 14G
   ```
3. **Commit & 2-pass audit:** Run [wt-task](../wt-task/SKILL.md) Steps 4-6 inside `<worktree>` (`--audit-diff main...HEAD`, max `2` fix rounds, Auto-Commit 2 + `--audit-diff HEAD~1..HEAD`; keep `WTC: BUILDING:` until local merge).
4. **Local merge into `main`:** Run [wt-merge](../wt-merge/SKILL.md) Mode 3 without `push` (skip `--require-review` inside the loop; pass `--prefix WTC`: `title merging` -> `merge-squash` -> `bump-versions.py --staged --json` + `--apply` -> `verify.sh --changed --mode merge --memory-cap 14G` -> commit -> `cleanup`).
5. **Re-arm & advance:** Re-arm `scripts/wt.sh title building --prefix WTC` right after `cleanup` and mark the package `done` in `update_steps`.

## 4. Final Package Sync & Full Workspace Gate (on Clean `main`)
- **Final-package sync:** Before the final merge, check `AGENTS.md` (`< 24 KB`), `docs/codebase-map.md` (`< 40 KB`), `README.md` (`< 130`L), `check-rules.py --scope docs`, `sync-{api-overview,plugin-api}.py --check`, `impact-scope.py --verify-coverage`, and `agent-orient.py --changed --brief`.
- **Final `16G` gate:** Confirm `manage_subagents list`, `manage_task list`, and `scripts/wt.sh list` are empty, run the Phase 6 gate ([wave-blueprints.md](../autonomous-campaign/references/wave-blueprints.md) Sec 3; omit `--e2e` / `--cross` if unavailable), write `campaign_report.md`, run `scripts/wt.sh title clear`, mark `update_steps` `done`, and report `main` ready for `git push origin main`.
