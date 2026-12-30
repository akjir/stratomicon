---
name: wt-campaign
description: Autonomously executes a large decomposed task as an ordered sequence of isolated wt/<slug> worktree packages (/wt-task + /wt-merge) with parallel disjoint subagents, OOM-isolated verification barriers, per-package 2-pass audits, commit-time minor version bumps, docs/skills sync, and a final full workspace E2E gate. Triggered by /wt-campaign [<goal or plan>] or escalated from /wt-task when a task splits into multiple packages.
---

# Autonomous Multi-Package Worktree Workflow (`/wt-campaign`)

Trigger: `/wt-campaign [<goal or plan>]` or escalation from `/wt-task` Step 2 when a task decomposes into `2..=6` ordered work packages.

Follows the autonomous execution, OOM-isolation, and wave-coordination discipline of `.agents/skills/autonomous-campaign/SKILL.md` (and [wave-blueprints.md](../autonomous-campaign/references/wave-blueprints.md)), while landing each package sequentially through `.agents/skills/wt-task/SKILL.md` and `.agents/skills/wt-merge/SKILL.md` so `main` receives clean, atomic, version-bumped, verified commits with automatic Cargo GC between packages.

## 1. Authorization and Non-Negotiable Guardrails
- **One-shot approval gate:** Present the decomposed package plan (`Package 1..N`, dependency order, scope, risks, and verification plan) once and wait for approval before mutating code. Skip the approval pause ONLY when the user has already approved the package breakdown and explicitly authorized autonomous end-to-end execution (for example after `/wt-task` plan review).
- **Scoped Git authorization:** Approved `/wt-campaign` execution authorizes local-only `/wt-task` auto-commits on each `wt/<pkg-slug>` branch and local `/wt-merge <pkg-slug>` squash-merges (including commit-time `scripts/bump-versions.py --staged --apply` bumps) onto `main`. NEVER run `git push` unless the user explicitly requested `push`.
- **Hard project boundaries:** Never modify Category 1 Public Standards (`docs/specs/nom-base-spec.md`, `docs/specs/nom-sync-spec.md`) without explicit confirmation; never add external crates, frontend packages, or vendored assets (`P-MINIMAL-DEPS`); preserve frozen public contracts (`CoreApi`, 7-namespace `frontend/stratomicon-ui/`, 19-method `WindowShellApi`, `plugin-api-contract.json`) unless intentionally updating all contract layers; never bump existing crate, plugin, or spec versions prematurely inside `wt/<slug>` worktrees.
- **Linux OOM and anti-hang isolation:** Wrap every heavy command in `systemd-run --user --scope -p MemoryMax=... -- timeout ...` (`4G` targeted `node --test`, `12G..14G` `cargo` / `scripts/verify.sh --changed`, `16G` final `scripts/verify.sh --full --cross --e2e`) with bounded `CARGO_BUILD_JOBS` and `NotificationTimeoutSeconds`. Never run concurrent `cargo` builds across parallel subagents; keep parallel Rust subagents edit-only. Never pass raw DOM/mock elements or cyclic graphs directly to `node:assert/strict` `equal`/`deepEqual`.
- **Conversation title lifecycle:** Keep the Antigravity conversation title synchronized with the `WTC:` prefix via `scripts/wt.sh title ... --prefix WTC` (`WTC: <Title>` while active across planning, package work, and the final verification gate; `WTC: MERGE: <Title>` when a package is ready to merge or stopped on a blocker/rollback with an open worktree; `WTC: MERGE: RUN: <Title>` while merging a package; and `<Title>` once the campaign finishes cleanly or is cancelled/discarded with no open worktree; silent no-op outside Antigravity).
- **Bounded convergence (`P-CONVERGENCE`):** Cap per-package audit remediation and merge auto-repair to max `2` passes. If `2` passes fail in the same subsystem or require an unapproved architectural/security/dependency decision, roll back `main` via `scripts/wt.sh rollback-main`, keep the failing `wt/<pkg-slug>` intact, restore `WTC: MERGE: <Title>` via `scripts/wt.sh title ready --prefix WTC --slug <pkg-slug>`, and report the exact blocker.

## 2. Phase 0: Preflight and Package Decomposition
1. **Sync conversation title first:** Immediately run `scripts/wt.sh title active --prefix WTC --fallback "<concise campaign title>"` so the conversation title displays `WTC: <Title>` (switching any `WT:` prefix from an escalated `/wt-task` to `WTC:`). If the user cancels during plan review before creating package worktrees, run `scripts/wt.sh title clear` (or `scripts/wt.sh discard <initial-slug>` when an empty initial worktree existed).
2. **Preflight on clean `main`:** Check `git status -sb` (primary `main` must be clean), `scripts/wt.sh list`, `systemd-run --user --scope -p MemoryMax=512M -- true`, `which chromium`, `rustup target list --installed`, and load relevant domain skills (`rust-standards`, `javascript-standards`, `stratomicon-dev-workflow`, `nom-spec-workflow`, `update-documentation`).
3. **Escalation from `/wt-task`:** If started after `/wt-task` Step 1 already created an empty initial worktree:
   - Reuse that worktree as Package 1 if its slug matches Package 1 and its base equals `main`, OR
   - Discard the empty initial worktree via `scripts/wt.sh discard <initial-slug>` before creating Package 1, then immediately re-apply `scripts/wt.sh title active --prefix WTC --fallback "<concise campaign title>"` because `discard` clears the prefix.
4. **Decompose into `2..=6` ordered packages:**
   - Order packages strictly along the dependency DAG (foundations/contracts -> runtime/core primitives -> consumers/dogfooding/templates -> CLI/SDK/tooling + docs/skills sync) so each package branches from a verified `main` containing prior packages.
   - Assign each package a short kebab-case `<pkg-slug>`, explicit deliverable boundaries, and pinned cross-package contracts.
5. **Publish live checklist:** Call `update_steps` with Preflight, each Package `1..N`, and the Final Full Verification Gate.

## 3. Per-Package Worktree Loop (Sequential `Package 1` -> `Package N`)
Execute each package completely and land it on `main` before starting the next package:

1. **Create worktree:** Run `scripts/wt.sh title active --prefix WTC --fallback "<Package Title>"` and `scripts/wt.sh create <pkg-slug> --prefix WTC` from latest clean `main`.
2. **Implement with strict TDD (`P-TDD-FIRST`):**
   - For narrow packages, implement directly inside `<worktree>`.
   - For multi-module packages, partition work into `2..=3` strictly disjoint `self` subagents (`Write Set` allowlist per subagent, zero file overlap, edit-only Rust subagents with zero `cargo` calls, JS subagents verifying targeted tests under `MemoryMax=4G`, mandatory `Cross-Boundary Notes` handoff, and a `7-10 min` `schedule` watchdog -> `send_message` wrap-up before killing).
   - Kill completed subagents, cancel active watchdogs, reconcile cross-boundary notes (types, contract sync via `scripts/sync-api-overview.py --write` / `scripts/sync-plugin-api.py --write`, docs/SVGs), and run one memory-capped scoped barrier inside `<worktree>` in a separate turn after all edits complete:
     ```bash
     cd "<worktree>" && systemd-run --user --scope -p MemoryMax=14G -- env CARGO_TARGET_DIR="../stratomicon-wt/.target" CARGO_BUILD_JOBS=10 timeout 360 bash scripts/verify.sh --changed --since main
     ```
3. **Auto-Commit 1 (`/wt-task` Step 4):** Verify branch equals `wt/<pkg-slug>`, enforce the artifact/secret staging guard, and commit concisely (`P-LANG-RULES`, no version bumps).
4. **Two-Pass Diff Audit (`/wt-task` Step 5):**
   - Run `timeout 60 python3 -B scripts/check-rules.py --audit-diff main...HEAD`.
   - Adversarially inspect changed hunks for security, trust boundaries, bounds/TOCTOU, algorithmic complexity, resource/ObjectURL disposal, and `vault_epoch`/unload races.
   - Apply minimal surgical fixes + TDD regression tests (max `2` rounds), re-verify in a separate turn, and create Auto-Commit 2 if files changed (followed by `--audit-diff HEAD~1..HEAD`).
5. **Merge into `main` (`/wt-merge <pkg-slug>`, local only):**
   - Follow `.agents/skills/wt-merge/SKILL.md` Mode 3 without `push`: `scripts/wt.sh title ready --prefix WTC --slug <pkg-slug>` (`WTC: MERGE: <Title>`) -> `scripts/wt.sh title merging --prefix WTC --slug <pkg-slug>` (`WTC: MERGE: RUN: <Title>`) -> `merge-squash` -> dry-run then `--apply` `python3 -B scripts/bump-versions.py --staged` (separate turn before verification) -> memory-capped `scripts/verify.sh --changed --mode merge`.
   - On non-fundamental merge failures (such as stale version-mirror assertions), run `scripts/wt.sh rollback-main`, fix and verify inside `<worktree>`, commit on `wt/<pkg-slug>`, and re-run squash + bump + merge verification (max `2` passes).
   - Stage with artifact/secret guard, commit on `main` with the `Versions:` trailer, run `scripts/wt.sh cleanup <pkg-slug>` (reclaiming stale Cargo artifacts automatically between packages), and immediately re-arm `scripts/wt.sh title active --prefix WTC` so the conversation stays marked `WTC: <Title>` for remaining packages and through the Phase 5 Final Workspace Gate.
6. **Advance progress:** Mark the package `done` and the next step `in_progress` via `update_steps` with a 1-2 sentence status update.

## 4. Final Package Docs, SVGs, and Skills Sync
In the final package (before its commit and `/wt-merge`):
1. Run drift checks: `wc -c AGENTS.md` (`< 24,000`), `wc -l README.md` (`< 130`), `python3 -B scripts/sync-api-overview.py --check`, `python3 -B scripts/sync-plugin-api.py --check`, `python3 -B scripts/impact-scope.py --verify-coverage`, and grep for any deleted/renamed symbols or stale module/test counts.
2. Synchronize `docs/codebase-map.md`, triggered `docs/assets/*.svg` (Sec 1.1 matrix), touched Category 2/3 specs and guides, and `.agents/skills/` references (encoding genuinely reusable invariants without bloating `AGENTS.md`).

## 5. Final Phase 6 Workspace Gate and Report (on Clean `main`)
1. Confirm `manage_subagents list`, `manage_task list`, and `scripts/wt.sh list` are all empty.
2. Run the full workspace gate inside `systemd-run --user --scope -p MemoryMax=16G`:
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
   (Omit `--e2e` only if Chromium is unavailable; omit `--cross` only if Windows target is unavailable.)
3. Write a concise `campaign_report.md` artifact summarizing landed commits, bumped versions, hardening fixes, synced docs/skills, and the verification matrix; run `scripts/wt.sh title clear` to strip `WTC:` back to `<Title>`; mark all `update_steps` `done`; and inform the user that `main` is clean and ready for `git push origin main` (or push only if explicitly authorized).
