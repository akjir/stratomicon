---
name: wt-campaign
description: Autonomously executes a large decomposed task as an ordered sequence of isolated wt/<slug> worktree packages (/wt-task + /wt-merge) with parallel disjoint subagents, OOM-isolated verification barriers, per-package 2-pass audits, commit-time minor version bumps, docs/skills sync, and a final full workspace E2E gate. Triggered by /wt-campaign [<goal or plan>] or escalated from /wt-task when a task splits into multiple packages.
---

# Autonomous Multi-Package Worktree Workflow (`/wt-campaign`)

Trigger: `/wt-campaign [<goal or plan>]` or escalation from [wt-task](../wt-task/SKILL.md) Step 2 for `2..=6` ordered packages.

Combines [autonomous-campaign](../autonomous-campaign/SKILL.md) ([wave-blueprints.md](../autonomous-campaign/references/wave-blueprints.md)) with sequential [wt-task](../wt-task/SKILL.md) + [wt-merge](../wt-merge/SKILL.md) landings for atomic, version-bumped commits + Cargo GC on `main`.

## 1. Authorization and Guardrails
- **One-shot approval:** Present `Package 1..N` (order, scope, risks, verification) once and wait for approval. Skip ONLY if the user already approved the breakdown and autonomous execution (e.g. after `/wt-task` plan review).
- **Git scope:** Authorizes local auto-commits on each `wt/<pkg-slug>` and local `/wt-merge <pkg-slug>` onto `main` (with [commit/SKILL.md](../commit/SKILL.md) Step 2 bumps). NEVER run `git push` unless explicitly requested.
- **Hard boundaries & OOM:** Follow [autonomous-campaign](../autonomous-campaign/SKILL.md) Sec 1: `verify.sh --memory-cap` (`14G` scoped/merge, `16G` final; raw `systemd-run` fallback), edit-only Rust writers, `CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}"`, zero premature bumps.
- **Title lifecycle (`--prefix WTC`):** Sync via `scripts/wt.sh title ... --prefix WTC` (`analyze` -> `WTC: ANALYZE: <Title>`, `draft` -> `WTC: DRAFT: <Title>`, `building` -> `WTC: BUILDING: <Title>`, `review` -> `WTC: REVIEW: <Title>`, `merging` -> `WTC: MERGING: <Title>`, `clear` -> `<Title>` with zero open worktrees).
- **Convergence (`P-CONVERGENCE`):** Cap per-package audit fixes and merge repairs at `2` passes. On blocker or unapproved design/security/dep decision: run `rollback-main`, keep `wt/<pkg-slug>`, run `title review --prefix WTC --slug <pkg-slug>` (`WTC: REVIEW: <Title>`), and report (on user decision/resume, switch back to `title building --prefix WTC --slug <pkg-slug>`).

## 2. Phase 0: Preflight & Package Decomposition
- **Title first:** Run `scripts/wt.sh title analyze --prefix WTC --fallback "<campaign title>"` (upgrades `WT:*` -> `WTC: ANALYZE:`). On cancel before package worktrees exist, run `title clear` (or `discard <initial-slug>` if empty).
- **Orient & preflight:** Run `python3 -B scripts/agent-orient.py`, confirm clean `main`, `scripts/wt.sh list`, `systemd-run`, `which chromium`, `rustup target list --installed`, and load domain skills.
- **Escalation from `/wt-task`:** Reuse an empty initial worktree if its slug matches Package 1 and base equals `main`; else `discard <initial-slug>` and re-arm `title analyze --prefix WTC` (or `title building --prefix WTC` if already approved).
- **Decompose & draft approval (`2..=6` packages):** Order along the dependency DAG (foundations/contracts -> core -> UI/plugins -> CLI/SDK + docs/skills) with kebab-case `<pkg-slug>`, deliverables, and pinned contracts. Run `scripts/wt.sh title draft --prefix WTC` (`WTC: DRAFT: <Title>`) before presenting the breakdown (loop `analyze` <-> `draft` on revisions; skip `draft` pause only when already approved after `/wt-task` plan review). Publish `update_steps`.

## 3. Per-Package Loop (Sequential `Package 1` -> `Package N`)
1. **Mark building & create worktree:** Run `scripts/wt.sh title building --prefix WTC --fallback "<Package Title>"` (`WTC: BUILDING: <Title>`) and `scripts/wt.sh create <pkg-slug> --prefix WTC --state building` from clean `main`.
2. **TDD implementation:** Orient with `agent-orient.py` inside `<worktree>`. Edit directly or split across `2..=3` disjoint `self` subagents (edit-only Rust, `4G`-capped JS, `7-10 min` watchdog -> wrap-up before kill). Kill subagents, reconcile cross-boundary notes, then verify:
   ```bash
   cd "<worktree>" && CARGO_TARGET_DIR="../stratomicon-wt/.target" CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 360 bash scripts/verify.sh --changed --since main --memory-cap 14G
   ```
3. **Commit 1 & 2-pass audit:** Run [wt-task](../wt-task/SKILL.md) Steps 4-6 inside `<worktree>` (`--audit-diff main...HEAD`, max `2` fix rounds, Auto-Commit 2 if edited + `--audit-diff HEAD~1..HEAD`; keep `WTC: BUILDING:` until local merge).
4. **Local merge into `main`:** Run [wt-merge](../wt-merge/SKILL.md) Mode 3 without `push` (inside the autonomous campaign loop, skip Mode 3's `--require-review` gate and pass `--prefix WTC` on `title merging`/`review`: `title merging --prefix WTC --slug <pkg-slug>` -> `merge-squash` -> `bump-versions.py --staged --json` + `--apply` -> `verify.sh --changed --mode merge --memory-cap 14G` -> commit -> `cleanup`).
5. **Re-arm & advance:** Re-arm `scripts/wt.sh title building --prefix WTC` right after `cleanup` (covers next package and Step 4 final gate) and mark the package `done` in `update_steps`.

## 4. Final Package Sync & Full Workspace Gate (on Clean `main`)
- **Final-package sync:** Before the final merge, check `AGENTS.md` (`< 24 KB`), `docs/codebase-map.md` (`< 40 KB`), `README.md` (`< 130`L), `check-rules.py --scope docs`, `sync-{api-overview,plugin-api}.py --check`, `impact-scope.py --verify-coverage`, and `agent-orient.py --changed`.
- **Final `16G` gate:** Verify `manage_subagents list`, `manage_task list`, and `scripts/wt.sh list` are empty, then run (omit `--e2e` if Chromium absent, `--cross` if Windows target absent):
  ```bash
  CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 900 bash scripts/verify.sh --full --cross --e2e --memory-cap 16G
  systemd-run --user --scope -p MemoryMax=14G -- env RUSTDOCFLAGS="-D warnings" CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-10}" timeout 300 cargo doc --workspace --no-deps --quiet
  python3 -B scripts/sync-api-overview.py --check && python3 -B scripts/sync-plugin-api.py --check && python3 -B scripts/impact-scope.py --verify-coverage && git diff --check && git status -sb
  ```
- **Report:** Write `campaign_report.md`, run `scripts/wt.sh title clear`, mark `update_steps` `done`, and report `main` ready for `git push origin main`.
