# Mode 4: `all [push]` (Autonomous Sequential Batch Merge)

Load when `/wt-merge all` or `/wt-merge all push` is invoked. Modeled on `.agents/skills/autonomous-campaign/SKILL.md` and `.agents/skills/wt-campaign/SKILL.md`: merges strictly `WT: MERGE: <Title>` ready `wt/*` worktrees one after another without follow-up questions while excluding `WTC: MERGE:` campaigns, active `WT:`/`WTC:` tasks, `WT(C): MERGE: RUN:` merges, empty-base prefixes, running conversations, and unbound/dirty worktrees, isolating OOM blast radius, and keeping every conversation title accurate.

## Autonomous Guardrails
- Never call `ask_question` or pause for approval mid-batch. Decide unambiguous mechanical conflicts and repairs autonomously within `AGENTS.md`; on any fundamental architectural, contract, security, dependency, or UX ambiguity, roll back `main`, leave that worktree intact, restore its originating conversation to `WT: MERGE:`, record the blocker, and continue to the next queued worktree.
- Execute strictly sequentially (`1` worktree at a time; never run overlapping merges or concurrent `cargo` builds).
- Wrap heavy verification runs (`scripts/verify.sh --changed --since main`, `scripts/verify.sh --changed --mode merge`, `scripts/verify.sh --push`) in `systemd-run --user --scope -p MemoryMax=... --` on Linux hosts where `systemd-run --user --scope` is available, always with bounded `CARGO_BUILD_JOBS`, OS `timeout`, and `NotificationTimeoutSeconds`.

## Procedure

1. **Preflight and Fail-Closed Queue Snapshot (Before Mutating Runner Title):**
   - Verify primary checkout is on `main` and clean (`git branch --show-current` equals `main` and `git status --porcelain` is empty). If not, report the blocker and abort without modifying any conversation titles.
   - **Only if `push`:** Verify `git remote get-url origin` succeeds before mutating anything; abort cleanly if missing.
   - Run `scripts/wt.sh ready-list --porcelain` (BEFORE calling `scripts/wt.sh title merging` so a self-owned `WT: MERGE:` branch is still recognized as `ready`).
   - Collect all `ready` rows in their deterministic oldest-tip-first order (strictly `WT: MERGE: <Title>` with non-empty base title and `RUN_STATE_IDLE`; `WTC: MERGE:` campaign branches are skipped as `conversation_campaign`) and retain all `skip` rows with their exact reasons. Record if the current conversation ID itself owns any queued slug (`self_owned_slug`) via `git config --get-all "branch.wt/<slug>.antigravityConversationId"`.
   - If `0` worktrees are `ready`: run `scripts/wt.sh ready-list` for readable output, report all skipped worktrees and reasons, and stop without modifying any conversation title.

2. **Mark Batch Runner Running and Publish Checklist:**
   - Run `scripts/wt.sh title merging --fallback "Merge all ready worktrees"` so the batch runner conversation displays `WT: MERGE: RUN: <Batch Title>`.
   - Publish a live checklist via `update_steps` containing one step per queued `<slug>` plus a final verification/report step.

3. **Sequential Per-Worktree Loop (`1..N`):**
   For each queued `<slug>` in order:
   1. **Live TOCTOU Re-Check:** Verify primary `main` is clean and re-check live readiness via `scripts/wt.sh ready-list --slug <slug> --allow-current-merging --porcelain`. If status is no longer `ready` (for example, another conversation started `/wt-task continue` mid-batch), record `<slug>` as skipped with the live reason, update `update_steps`, and continue to the next item.
   2. **Mark Originating Conversation Merging:** Run `scripts/wt.sh title merging --slug <slug> --origin-only` so `<slug>`'s originating conversation(s) switch from `WT: MERGE:` to `WT: MERGE: RUN:` while the batch runner keeps `WT: MERGE: RUN: <Batch Title>` and is never recorded in `branch.wt/<slug>.antigravityConversationId`.
   3. **Squash-Merge, Rebase, Bump, Verify, and Commit (Mode 3 Steps 2 to 5 in [SKILL.md](../SKILL.md), Local Gate):**
      - Run `scripts/wt.sh merge-squash <slug>`. On conflict, execute Mode 3 Step 2 automatic rebase, conflict resolution, bidirectional post-rebase semantic drift check (`main...HEAD`), and OOM-isolated `<worktree>` verification (`scripts/verify.sh --changed --since main`, max `2` bounded passes).
      - If the squashed diff is empty or `wt/<slug>` has `0` commits ahead after rebase: do not auto-discard; ensure `main` is clean, run `scripts/wt.sh title ready --slug <slug> --origin-only`, record `<slug>` as blocked (`already on main; run /wt-merge discard <slug>`), and continue to the next item.
      - Preview `python3 -B scripts/bump-versions.py --staged`, verify behavioral changes, then run `--apply` (rebuilding `plugins/core/app-pdf/pdf_toolkit.wasm` when `stratomicon-pdf-toolkit` bumped) in a separate turn before verification.
      - Run OOM-isolated local merge verification on `main`:
        ```bash
        systemd-run --user --scope -p MemoryMax=14G -- env CARGO_BUILD_JOBS=10 timeout 360 bash scripts/verify.sh --changed --mode merge
        ```
        (Omit `systemd-run --user --scope -p MemoryMax=14G --` on platforms without `systemd-run`.)
      - **On verification or staging-guard failure:** Immediately run `scripts/wt.sh rollback-main`. For unambiguous mechanical failures, apply minimal repair + verify + commit strictly inside `<worktree>` and retry from `merge-squash` (max `2` passes). On fundamental architectural, contract, security, dependency, or UX choices, staging-guard violations, or after `2` failed passes: abort any active rebase in `<worktree>`, ensure `scripts/wt.sh rollback-main` succeeded, run `scripts/wt.sh title ready --slug <slug> --origin-only` so originating conversation(s) return to `WT: MERGE:`, keep `wt/<slug>` intact, record `<slug>` and the exact failure, update `update_steps`, and continue to the next queued worktree.
      - On green verification: enforce the Mode 3 Step 5 artifact/secret staging guard and commit on `main` (with `Versions:` trailer when bumped).
   4. **Cleanup Worktree and Strip Originating Title:**
      - Run `scripts/wt.sh cleanup <slug> --origin-only`. This removes `../stratomicon-wt/<slug>`, deletes local `wt/<slug>`, strips originating conversation(s) back to `<Title>`, and runs automatic Cargo GC while the batch runner keeps `WT: MERGE: RUN: <Batch Title>`.
   5. Mark the item step `done` in `update_steps` with a 1-sentence status note before starting the next item.

4. **Single Pre-Push Verification and Push (Only if `push` and at least `1` Commit Landed):**
   - Run one OOM-isolated full pre-push gate on `main`:
     ```bash
     systemd-run --user --scope -p MemoryMax=16G -- env CARGO_BUILD_JOBS=10 timeout 900 bash scripts/verify.sh --push
     ```
   - On green exit, run `git push origin main` (the managed `pre-push` hook reuses `build/.verify-stamp`). If `--push` or `git push` fails, report the exact failure without reverting already-landed local commits on `main`.

5. **Finalize Runner Title and Report:**
   - Restore or clear the batch runner conversation title cleanly: if the runner conversation itself owned a queued branch (`self_owned_slug`) that ended blocked and remains open, run `scripts/wt.sh title ready --slug <self_owned_slug>`; if the runner conversation originally carried `WT:` or `WTC:` for an unqueued active worktree that remains open, run `scripts/wt.sh title active`; otherwise run `scripts/wt.sh title clear` to strip `WT: MERGE: RUN:` back to `<Batch Title>` (each blocked originating conversation retains its own `WT: MERGE:` prefix).
   - Run `scripts/wt.sh ready-list` and `git status -sb` to capture any remaining worktrees or tasks that became ready mid-batch.
   - Mark all `update_steps` `done` and report concisely:
     - Merged items (`slug`, `main` commit `git log -n 1 --oneline`, bumped versions, rebase/repair notes)
     - Blocked items (`slug`, exact conflict/verification reason, confirmation that `main` is clean and `wt/<slug>` stays intact with `WT: MERGE:`)
     - Skipped items (initial and mid-batch skips with exact reasons, plus any newly ready worktrees)
     - Push result (when `push` was requested) and final `git status -sb`.
