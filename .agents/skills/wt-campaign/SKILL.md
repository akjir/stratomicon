---
name: wt-campaign
description: Autonomously executes a large decomposed task as an ordered sequence of isolated wt/<slug> worktree packages (/wt-task + /wt-merge) with parallel disjoint subagents, OOM-isolated verification barriers, per-package 2-pass audits, commit-time minor version bumps, docs/skills sync, and a final full workspace E2E gate. Triggered by /wt-campaign [<goal or plan>] or escalated from /wt-task when a task splits into multiple packages.
---

# Autonomous Multi-Package Worktree Workflow (`/wt-campaign`)

Trigger: `/wt-campaign [<goal or plan>]` or escalation from [wt-task](../wt-task/SKILL.md) Step 2 when a task decomposes into `2..=6` ordered work packages.

Combines the autonomous execution, OOM-isolation, and wave-coordination discipline of [autonomous-campaign](../autonomous-campaign/SKILL.md) (and [wave-blueprints.md](../autonomous-campaign/references/wave-blueprints.md)) with sequential [wt-task](../wt-task/SKILL.md) + [wt-merge](../wt-merge/SKILL.md) landings so `main` receives atomic, version-bumped, verified commits with automatic Cargo GC between packages.

## 1. Authorization and Non-Negotiable Guardrails
- **One-shot approval gate:** Present `Package 1..N` (order, scope, risks, verification plan) once and wait for approval before mutating code. Skip the pause ONLY if the user already approved the breakdown and authorized autonomous execution (for example after `/wt-task` plan review).
- **Scoped Git authorization:** Authorizes local-only auto-commits on each `wt/<pkg-slug>` and local `/wt-merge <pkg-slug>` squash-merges (with commit-time `scripts/bump-versions.py --staged --apply`) onto `main`. NEVER run `git push` unless explicitly requested.
- **Hard boundaries & OOM isolation:** Enforce all hard boundaries and Linux OOM/assertion guardrails in [autonomous-campaign](../autonomous-campaign/SKILL.md) Sec 1 (`systemd-run --user --scope -p MemoryMax=... -- timeout ...`: `4G` targeted `node --test`, `14G` `scripts/verify.sh --changed`, `16G` final `--full --cross --e2e`; edit-only parallel Rust subagents; primitive projection before `node:assert/strict`; no premature version bumps in worktrees).
- **Title lifecycle (`--prefix WTC`):** Keep Antigravity synchronized via `scripts/wt.sh title ... --prefix WTC` (`active` -> `WTC: <Title>` across planning, packages, and final gate; `ready` -> `WTC: MERGE: <Title>` on merge-ready/blocker; `merging` -> `WTC: MERGE: RUN: <Title>`; `clear` -> `<Title>` on completion/cancellation with zero open worktrees).
- **Bounded convergence (`P-CONVERGENCE`):** Cap per-package audit remediation and merge auto-repair to max `2` passes. On blocker or unapproved architectural/security/dependency decision, run `scripts/wt.sh rollback-main`, keep `wt/<pkg-slug>` intact, run `scripts/wt.sh title ready --prefix WTC --slug <pkg-slug>`, and report the blocker.

## 2. Phase 0: Preflight and Package Decomposition
1. **Sync title first:** Run `scripts/wt.sh title active --prefix WTC --fallback "<concise campaign title>"` (upgrades any `WT:` prefix to `WTC:`). On cancellation before creating package worktrees, run `scripts/wt.sh title clear` (or `scripts/wt.sh discard <initial-slug>` if an empty initial worktree existed).
2. **Preflight on clean `main`:** Verify clean `git status -sb`, `scripts/wt.sh list`, `systemd-run --user --scope -p MemoryMax=512M -- true`, `which chromium`, `rustup target list --installed`, and load relevant domain skills (`rust-standards`, `javascript-standards`, `stratomicon-dev-workflow`, `nom-spec-workflow`, `update-documentation`).
3. **Escalation from `/wt-task`:** Reuse an empty initial worktree if its slug matches Package 1 and base equals `main`; otherwise `scripts/wt.sh discard <initial-slug>` and immediately re-run `scripts/wt.sh title active --prefix WTC --fallback "<concise campaign title>"`.
4. **Decompose (`2..=6` packages):** Order strictly along the dependency DAG (foundations/contracts -> core/runtime -> consumers/UI/plugins -> CLI/SDK + docs/skills sync) with kebab-case `<pkg-slug>`, explicit deliverables, and pinned cross-package contracts.
5. **Publish checklist:** Call `update_steps` with Preflight, `Package 1..N`, and the Final Workspace Gate.

## 3. Per-Package Worktree Loop (Sequential `Package 1` -> `Package N`)
Complete and land each package onto `main` before starting the next:

1. **Create worktree:** Run `scripts/wt.sh title active --prefix WTC --fallback "<Package Title>"` and `scripts/wt.sh create <pkg-slug> --prefix WTC` from clean `main`.
2. **Implement with strict TDD (`P-TDD-FIRST`):**
   - Implement directly for narrow packages, or partition multi-module packages into `2..=3` strictly disjoint `self` subagents (`Write Set` allowlist, edit-only Rust subagents, `4G`-capped JS subagents, `Cross-Boundary Notes` handoff, `7-10 min` `schedule` watchdog -> `send_message` wrap-up before killing).
   - Kill completed subagents, cancel watchdogs, reconcile cross-boundary notes (`sync-api-overview.py --write`, `sync-plugin-api.py --write`, types, docs/SVGs), and run one scoped barrier inside `<worktree>` in a separate turn:
     ```bash
     cd "<worktree>" && systemd-run --user --scope -p MemoryMax=14G -- env CARGO_TARGET_DIR="../stratomicon-wt/.target" CARGO_BUILD_JOBS=10 timeout 360 bash scripts/verify.sh --changed --since main
     ```
3. **Auto-Commit 1 & Two-Pass Diff Audit:** Execute [wt-task](../wt-task/SKILL.md) Steps 4 to 6 inside `<worktree>` (`--audit-diff main...HEAD`, security/logging/UI/perf/disposal checks, max `2` bounded fix rounds, Auto-Commit 2 if modified + `--audit-diff HEAD~1..HEAD`).
4. **Local Merge into `main`:** Execute [wt-merge](../wt-merge/SKILL.md) Mode 3 without `push`, passing `--prefix WTC` on `title ready` and `title merging` (`merge-squash` -> `bump-versions.py --staged` dry-run then `--apply` -> `MemoryMax=14G` `scripts/verify.sh --changed --mode merge` -> commit with `Versions:` trailer -> `scripts/wt.sh cleanup <pkg-slug>`). On non-fundamental merge failures, run `rollback-main`, repair/commit inside `<worktree>`, and retry (max `2` passes). Immediately after `cleanup`, re-arm `scripts/wt.sh title active --prefix WTC` so the title stays `WTC: <Title>` through remaining packages and the final gate.
5. **Advance progress:** Update `update_steps` with a 1-2 sentence status note.

## 4. Final Package Docs, SVGs, and Skills Sync
In the final package (before its commit and `/wt-merge`):
1. Run drift checks: `wc -c AGENTS.md` (`< 24,000`), `wc -l README.md` (`< 130`), `python3 -B scripts/sync-api-overview.py --check`, `python3 -B scripts/sync-plugin-api.py --check`, `python3 -B scripts/impact-scope.py --verify-coverage`, and grep for deleted/renamed symbols or stale schema/module/test counts.
2. Sync `docs/codebase-map.md`, triggered `docs/assets/*.svg` (Sec 1.1 matrix), touched Category 2/3 specs/guides, and `.agents/skills/` references (without bloating `AGENTS.md`).

## 5. Final Workspace Gate and Report (on Clean `main`)
1. Confirm `manage_subagents list`, `manage_task list`, and `scripts/wt.sh list` are empty.
2. Run the OOM-isolated full gate (`MemoryMax=16G`, omitting `--e2e` only if Chromium is absent and `--cross` only if Windows target is absent):
   ```bash
   systemd-run --user --scope -p MemoryMax=16G -- env CARGO_BUILD_JOBS=10 bash -c '
   set -euo pipefail
   timeout 900 bash scripts/verify.sh --full --cross --e2e
   timeout 300 env RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --quiet
   python3 -B scripts/sync-api-overview.py --check
   python3 -B scripts/sync-plugin-api.py --check
   python3 -B scripts/impact-scope.py --verify-coverage
   git diff --check
   git status -sb
   '
   ```
3. Write a concise `campaign_report.md` artifact (landed commits, bumped versions, hardening fixes, synced docs/skills, verification table), run `scripts/wt.sh title clear`, mark all `update_steps` `done`, and report that `main` is clean and ready for `git push origin main` (push only if explicitly authorized).
