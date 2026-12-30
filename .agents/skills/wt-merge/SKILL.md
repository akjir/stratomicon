---
name: wt-merge
description: Lists, automatically rebases on conflict, squash-merges (single or autonomous sequential batch via all), version-bumps, runs automated impact-scoped merge verification (or full pre-push verification when push is requested), commits, and cleans up local wt/<slug> worktrees into main with automatic Cargo GC (rolling back main cleanly to HEAD on failure), or discards them safely. Triggered by /wt-merge [list | all [push] | <slug> [push] | discard <slug>].
---

# Worktree Merge and Cleanup Workflow (`/wt-merge`)

Trigger: `/wt-merge [list | all [push] | <slug> [push] | discard <slug>]`.

Invoking `/wt-merge <slug>` is the explicit instruction to squash-merge local branch `wt/<slug>` into `main` (automatically rebasing `wt/<slug>` onto `main` inside its worktree if conflicts occur), apply commit-time architectural minor version bumps, run automated impact-scoped verification (`scripts/verify.sh --changed --mode merge`) for local merges or full workspace verification (`scripts/verify.sh --push`) when `push` is specified, commit cleanly on `main`, delete the temporary worktree and local `wt/<slug>` branch, and automatically prune stale Cargo target-dir artifacts. Invoking `/wt-merge all [push]` autonomously discovers strictly `WT: MERGE: <Title>` merge-ready `wt/*` worktrees via `scripts/wt.sh ready-list` (excluding `WTC: MERGE:` campaigns, active `WT:`/`WTC:` tasks, `WT(C): MERGE: RUN:` merges, running, dirty, or unbound worktrees) and executes that full flow sequentially 1-by-1 without follow-up questions while keeping both the batch runner and each originating conversation title synchronized.
- Never push any `wt/<slug>` branch to any remote.
- Never touch or delete branches outside the `wt/` prefix (enforced by `scripts/wt.sh`).
- Keep the primary `main` checkout clean between merges; never leave ad-hoc uncommitted edits (such as `/learn` skill or doc tweaks) on `main` while `wt/*` worktrees are active (when applying `/learn` updates while `wt/*` worktrees exist, check `scripts/wt.sh list` and confirm whether to commit them directly on `main` or place them inside the active `wt/<slug>` worktree).
- On verification failure or staging-guard failure, immediately restore `main` cleanly back to HEAD via `scripts/wt.sh rollback-main` (never edit production code directly on `main`). For non-fundamental verification failures, repair and commit inside `<worktree>` (`wt/<slug>`) and continue the merge automatically (max `2` passes); stop and ask the user (or record the blocker and continue in Mode 4 `all`) only for fundamental architectural, contract, security, dependency, or UX changes (running `scripts/wt.sh title ready --slug <slug>`, adding `--origin-only` in Mode 4, to restore `WT: MERGE: <Title>` from `WT: MERGE: RUN: <Title>`, or `WTC: MERGE: <Title>` on `/wt-campaign` conversations; never clear to base `<Title>` while the worktree remains open).
- **Conversation title lifecycle:** At the start of Mode 3 (`<slug> [push]`), run `scripts/wt.sh title merging --slug <slug>` to set `WT: MERGE: RUN: <Title>` (preserving `WTC: MERGE: RUN: <Title>` on `/wt-campaign` conversations, on both the current conversation and any recorded originating conversation; silent no-op outside Antigravity). On any Mode 3 early abort or `rollback-main` where `wt/<slug>` stays open, restore `WT: MERGE: <Title>` (or `WTC: MERGE: <Title>` on `/wt-campaign` conversations) via `scripts/wt.sh title ready --slug <slug>`. When `scripts/wt.sh cleanup <slug>` (Mode 3 Step 6) or `scripts/wt.sh discard <slug>` (Mode 2) succeeds, it automatically strips any leading `WT:`, `WT: MERGE:`, `WT: MERGE: RUN:`, `WTC:`, `WTC: MERGE:`, or `WTC: MERGE: RUN:` prefix back to `<Title>` (leaving unrelated titles unchanged). In Mode 4 (`all [push]`), the batch runner manages its own `WT: MERGE: RUN:` title across the entire run and passes `--origin-only` on per-item `title` and `cleanup` calls so each originating conversation transitions `WT(C): MERGE:` -> `WT(C): MERGE: RUN:` -> `<Title>` (or back to `WT(C): MERGE:` on blocker) independently without prematurely clearing the runner or binding the runner ID to branch config. If a merge or discard concludes without invoking `cleanup` or `discard` (for example, the branch was already removed), run `scripts/wt.sh title clear`.

## Mode 1: `list` (or No Arguments)
1. Run `scripts/wt.sh list`.
2. If `list` was requested, or 0 or more than 1 `wt/*` worktree exists, print the output and stop without mutating anything.
3. If no arguments were passed and exactly 1 `wt/*` worktree exists, run `scripts/wt.sh status <slug>`, present the summary, and ask the user to confirm merging `<slug>` before mutating `main`.

## Mode 2: `discard <slug>`
1. Inspect `scripts/wt.sh status <slug>` (when the branch exists) so the removed work is visible in the report.
2. Run `scripts/wt.sh discard <slug>` (this also strips any leading `WT:`/`WTC:` lifecycle prefix from the current and originating conversation titles once the branch is removed).
3. If the worktree has uncommitted files, `scripts/wt.sh` exits non-zero and lists them; ask the user for explicit confirmation before running `scripts/wt.sh discard <slug> --force`. Never touch `main`.

## Mode 3: `<slug> [push]` (Squash-Merge into `main`, Verify, Commit, Cleanup)
1. **Mark Merge Running and Remote Check:**
   - Run `scripts/wt.sh title merging --slug <slug>` immediately when starting Mode 3 so the conversation title updates to `WT: MERGE: RUN: <Title>`.
   - **Only if `push`:** Verify `git remote get-url origin` succeeds; if `origin` is missing, restore `WT: MERGE: <Title>` via `scripts/wt.sh title ready --slug <slug>` and abort before mutating anything.
2. **Pre-Flight and Squash-Merge:**
   - Run `scripts/wt.sh merge-squash <slug>`. This enforces: primary repo is on `main` and completely clean, `wt/<slug>` exists with no upstream tracking branch, the worktree is clean, and at least 1 commit is ahead of `main`; then executes `git merge --squash wt/<slug>`.
   - **If conflicts occur (automatic worktree rebase and resolution):** `scripts/wt.sh merge-squash` restores `main` cleanly (`git reset --merge` and `git clean -fd`) and lists the conflicting files while keeping `wt/<slug>` intact in `<worktree>`. Automatically resolve conflicts inside `<worktree>` before retrying the squash-merge:
     1. Run `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase main`.
     2. On each rebase conflict stop, inspect unmerged paths via `git -C "<worktree>" diff --name-only --diff-filter=U` and review both `main` and `wt/<slug>` changes.
     3. Edit each conflicted file in `<worktree>` to preserve both `main` and `wt/<slug>` behavior, documentation, and tests cleanly, verify zero conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) remain, stage resolved files with `git -C "<worktree>" add <paths>`, and continue via `timeout 60 env GIT_EDITOR=true git -C "<worktree>" rebase --continue` (or `git -C "<worktree>" rebase --skip` if a rebased commit becomes empty). Repeat until the rebase completes.
     4. **Ambiguity safety guard:** If a conflict involves genuinely incompatible architectural, contract, or behavioral choices that cannot be resolved unambiguously without user input (or if rebase fails unexpectedly), run `git -C "<worktree>" rebase --abort`, run `scripts/wt.sh title ready --slug <slug>`, leave `main` clean and `wt/<slug>` intact, and stop to report the conflicting options to the user.
     5. **Post-rebase semantic drift check and automated verification inside `<worktree>` (before touching `main`):**
        - When `wt/<slug>` removes or renames directives, fields, handlers, or APIs, grep newly landed files in `orig_base..main` inside `<worktree>` for those removed/renamed identifiers so non-conflicting semantic drift (such as newly added callers or tests on `main` still targeting a removed directive) is fixed in `<worktree>` before verification.
        - Once `<worktree>` is clean after rebase (`git -C "<worktree>" status --short` is empty), run automated scoped verification inside `<worktree>` (if shared `../stratomicon-wt/.target` reuses stale binaries or collides with concurrent Rust worktrees, `touch` the affected crate's `src/lib.rs` / `tests/integration.rs` or run with `unset CARGO_TARGET_DIR` to use the worktree-local gitignored `build/cargo`):
        ```bash
        cd "<worktree>" && CARGO_TARGET_DIR="../stratomicon-wt/.target" timeout 300 scripts/verify.sh --changed --since main
        ```
     6. **Bounded rebase-fallout repair (max 2 passes, strictly inside `<worktree>`):** If Step 2.5 fails due to unambiguous rebase-integration fallout (missing import, merged union type mismatch, missing callback forwarding in a newly landed file), fix it minimally inside `<worktree>`, commit the fix on `wt/<slug>` (preserving the Step 5 staging guard), and re-run Step 2.5. If it still fails after 2 passes or requires design choices, run `scripts/wt.sh title ready --slug <slug>`, stop without mutating `main`, and report the failure with `wt/<slug>` intact.
     7. Once Step 2.5 passes with clean `<worktree>`, re-run `scripts/wt.sh merge-squash <slug>` on `main` and proceed directly to Step 3 (if `wt/<slug>` is now 0 commits ahead of `main` because `main` already includes all changes, run `scripts/wt.sh title ready --slug <slug>`, stop without mutating `main`, and ask whether to run `/wt-merge discard <slug>`).
   - **If the squashed diff is empty (`git diff --cached --quiet`):** Run `scripts/wt.sh title ready --slug <slug>`, stop without creating an empty commit on `main`, inform the user, and ask whether to run `/wt-merge discard <slug>`.
3. **Architectural Minor Version Bump (Commit Time Only):**
   - Inspect the squashed diff on `main` (`git status --porcelain` and `git diff --cached --stat`).
   - Preview `python3 scripts/bump-versions.py --staged` first (dry-run) and verify every detected crate, plugin, or spec has behavioral or contract changes (not comment/formatting-only edits), then run with `--apply` (passing `--exclude`/`--crates`/`--plugins`/`--specs`/`--all-workspace` as needed). This deterministically applies `.agents/skills/commit/SKILL.md` Step 2 (`X.Y.0` -> `X.(Y+1).0` for modified existing crates, plugins, and `docs/specs/*.md` specifications, syncing manifests, spec headers, `docs/codebase-map.md` Section 1.2, and version-mirror assertions, and emitting the `Versions: ...` trailer). Rebuild PDF WASM via `scripts/build-plugin-wasm.sh` when `stratomicon-pdf-toolkit` bumped. Skip bumps for non-spec documentation, comment, formatting, or test-only changes.
   - Complete all version-bump edits before running verification (never invoke `scripts/verify.sh` in the same parallel tool turn as `edit_file` or `bump-versions.py`).
4. **Automated Verification on `main` (Impact-Scoped for Local Merge, Full Gate Before Push):**
   - **Without `push` (fast, deterministic local merge gate):** Run automated impact-scoped verification covering the squashed diff plus Step 3 version-bump edits (Cargo reverse-DAG `fmt`/`clippy`/`--no-default-features`/`doc`/`test`, platform-triggered cross-target Clippy on impacted crates, `tsc`, JS ES-module reverse-import tests, version-matrix/contract/SVG rules, and affected script tests; quiet failure-only output by default):
     ```bash
     timeout 300 scripts/verify.sh --changed --mode merge
     ```
   - **With `push` (complete pre-push workspace gate):** Run the full workspace suite once before pushing to `origin` (reusing `build/.verify-stamp` if the exact tree already passed, and checking unpushed commits for cross-target Clippy):
     ```bash
     timeout 900 scripts/verify.sh --push
     ```
   - **On non-zero exit (mandatory clean rollback, then bounded auto-repair vs escalation):**
     1. Do **not** commit on `main` and do **not** remove the worktree or `wt/<slug>`. Immediately run `scripts/wt.sh rollback-main` to restore `main` cleanly to HEAD (preserving gitignored `build/` and `target/`).
     2. **Fundamental-change escalation guard:** If resolving the failure requires a fundamental architectural, contract, security-boundary, dependency, or UX decision (or if `2` bounded auto-repair passes have already failed), run `scripts/wt.sh title ready --slug <slug>` to downgrade `WT: MERGE: RUN:` back to `WT: MERGE:`, stop without mutating `main`, report the exact verification failure and conflicting choices, and leave `wt/<slug>` intact in `../stratomicon-wt/<slug>`.
     3. **Non-fundamental auto-repair (max `2` passes, strictly inside `<worktree>`):** If the failure is an unambiguous mechanical or verification issue (for example cross-target Clippy warnings, unused imports, rustdoc warnings, formatting diffs, rule-check wiring, stale version-mirror assertions, or minor merge/test fallout):
        - For stale version-bump assertions caused by Step 3 (outside `<worktree>`), grep the unquoted SemVer string (`X\.Y\.Z`, not `"X\.Y\.Z"`, which misses JSON-escaped literals like `\"version\":\"X.Y.Z\"`) across `crates/` and `plugins/` so every stale mirror is identified in one pass.
        - Apply the minimal fix strictly inside `<worktree>` (`../stratomicon-wt/<slug>`), verify the failed gate directly inside `<worktree>`, and commit the fix on `wt/<slug>` (preserving the Step 5 staging guard and never applying premature minor version bumps inside `<worktree>`).
        - Once `<worktree>` is clean, automatically repeat Steps 2 to 4 on `main` and proceed directly to Steps 5 to 8 without requiring the user to invoke `/wt-task continue` or re-run `/wt-merge`.
5. **Stage and Commit on `main`:**
   - Run `git add -A`, then inspect `git status --short` and `git diff --cached --stat`.
   - Enforce the exact artifact/secret staging guard from `.agents/skills/commit/SKILL.md` Step 4 (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`, `.stratomicon/`, `*.sqlite3`, `settings.json`, vault or global `config.nom` outside `plugins/**/rulesets/`, `.env`, private keys, credentials). If violated, immediately run `scripts/wt.sh rollback-main` and `scripts/wt.sh title ready --slug <slug>`, keep `wt/<slug>` intact, and report the offending paths.
   - Choose a concise factual imperative English subject (`P-LANG-RULES`). When Step 3 bumped versions, include all bumped crate, plugin, and specification versions in the commit body (`Versions: ...`).
   - Run `git commit -m "<subject>"` (with `-m "<body-line>"` when versions changed).
6. **Cleanup Temp Worktree, Local Branch, and Stale Cargo Cache (Only After Commit Succeeds):**
   - Run `scripts/wt.sh cleanup <slug>`. This verifies `main` is clean, removes `../stratomicon-wt/<slug>`, prunes worktrees, deletes local branch `wt/<slug>`, strips any leading `WT:`/`WTC:` lifecycle prefix from the current and originating conversation titles, and automatically runs safe stale Cargo target-dir GC (`scripts/cargo-gc.py`) preserving third-party dependency caches and active builds.
7. **Push (Only if `push`):**
   - Run `git push origin main` (never push `wt/<slug>`). If the managed local `pre-push` hook (`scripts/wt.sh install-hooks`) is installed, re-running `scripts/verify.sh --push` inside the hook reuses `build/.verify-stamp` if Step 4 already verified the exact committed tree (or runs the full gate once if commits landed locally before push).
8. **Report:**
   - Report `git log -n 1 --oneline`, resolved rebase conflicts or Step 4 worktree auto-repairs (if any), bumped versions (if any), verification mode executed, cleanup/GC confirmation, `git status -sb`, and `scripts/wt.sh list`.

## Mode 4: `all [push]` (Autonomous Sequential Batch Merge)
Modeled on `.agents/skills/autonomous-campaign/SKILL.md` and `.agents/skills/wt-campaign/SKILL.md`: merges strictly `WT: MERGE: <Title>` ready `wt/*` worktrees one after another without follow-up questions while excluding `WTC: MERGE:` campaigns, active `WT:`/`WTC:` tasks, `WT(C): MERGE: RUN:` merges, empty-base prefixes, running conversations, and unbound/dirty worktrees, isolating OOM blast radius, and keeping every conversation title accurate.

- **Autonomous guardrails:**
  - Never call `ask_question` or pause for approval mid-batch. Decide unambiguous mechanical conflicts and repairs autonomously within `AGENTS.md`; on any fundamental architectural, contract, security, dependency, or UX ambiguity, roll back `main`, leave that worktree intact, restore its originating conversation to `WT: MERGE:`, record the blocker, and continue to the next queued worktree.
  - Execute strictly sequentially (`1` worktree at a time; never run overlapping merges or concurrent `cargo` builds).
  - Wrap heavy verification runs (`scripts/verify.sh --changed --since main`, `scripts/verify.sh --changed --mode merge`, `scripts/verify.sh --push`) in `systemd-run --user --scope -p MemoryMax=... --` on Linux hosts where `systemd-run --user --scope` is available, always with bounded `CARGO_BUILD_JOBS`, OS `timeout`, and `NotificationTimeoutSeconds`.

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
   3. **Squash-Merge, Rebase, Bump, Verify, and Commit (Mode 3 Steps 2 to 5, Local Gate):**
      - Run `scripts/wt.sh merge-squash <slug>`. On conflict, execute Mode 3 Step 2 automatic rebase, conflict resolution, post-rebase semantic drift check, and OOM-isolated `<worktree>` verification (`scripts/verify.sh --changed --since main`, max `2` bounded passes).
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
